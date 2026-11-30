import { createPathNames } from './path-names';
import { cascadeNoise, rfNoiseStage, type LinkNoise, type NoiseStage } from './link-noise';
import { conversionNoise } from './conversion-noise';
import type { OpticalChannelId } from '../../model/v1/channels';
import { loadedResponse } from './receiver-response';
import { dmlEmission, dmlReception, loadedOpticalGain } from './dml-response';
import { dmlWorkingPoint, mzmBias, mzmResponse } from './modulator-working-point';
import type { DmlMode } from '../../model/v1/device';
import type { NamedLink } from '../../model/v1/topology';
import type { EndpointRef, Project } from '../../model/v1/types';
import { addGain, budgetValue, checkInputRating, logZero, unavailable } from './budget-metric';
import type { BudgetMetric, InputRatingCheck } from './budget-metric';
import { resolveEmpiricalValue } from './empirical-value';
import { createOpticalBudgetForGraph, photocurrent } from './optical-budget';
import type { OpticalBudget, OpticalSource } from './optical-budget';
import { createPathResolver } from './path-resolver';
import type { PathResult, PathTrace } from './path-resolver';
import { selectOpticalSource } from './optical-supply';
import { chooseRouteChannel } from './path-search';
import { DEFAULT_RF_INPUT_POWER_DBM, isRfFrequency, resolveRfStage } from './rf-budget';
import type { RfBudgetInput } from './rf-budget';
import type { SignalGraph, SignalPort } from './signal-graph';

export type ConversionBudgetInput = RfBudgetInput & { opticalSources?: readonly OpticalSource[] };

type ConversionSegment = {
  noiseStage: NoiseStage;
  eoEdgeIndex: number;
  oeEdgeIndex: number;
  pdInput: EndpointRef;
  channelId?: OpticalChannelId;
  eoOutput: EndpointRef;
  transmitter: { kind: 'mzm'; vPi: BudgetMetric<'V'>; slope: BudgetMetric<'W/V'>; bias: BudgetMetric<'deg'> } | ({ kind: 'dml'; mode?: DmlMode; receivedPeak: BudgetMetric<'W'>;
    loadedResponse: BudgetMetric<'V/W'> } & ReturnType<typeof dmlEmission>);
  responsivity: BudgetMetric<'A/W'>;
  modulationDepth: BudgetMetric<'ratio'>;
  averageCurrent: BudgetMetric<'A'>;
  inputRating?: InputRatingCheck;
  extrapolated: boolean;
  optical?: OpticalBudget;
  pdPowerDbm: BudgetMetric<'dBm'>;
  gainDb: BudgetMetric<'dB'>;
  rfOutputDbm: BudgetMetric<'dBm'>;
};

type ExternalRfStage = ReturnType<typeof resolveRfStage> & {
  edgeIndex: number;
  input: EndpointRef;
  output: EndpointRef;
  powerDbm: BudgetMetric<'dBm'>;
  rating?: InputRatingCheck;
};

type Diagnostic = {
  code: Exclude<PathResult['status'], 'resolved'> | 'invalid_frequency' | 'incomplete_conversion'
    | 'optical_supply' | 'missing_gain' | 'noise_limit';
  reason: string;
  endpoint?: EndpointRef;
};

export function loadedVoltages(power: BudgetMetric<'dBm'>) {
  if (power.availability === 'unavailable') return { vpk: unavailable('V', power.reason, power.failure), vrms: unavailable('V', power.reason, power.failure), vpp: unavailable('V', power.reason, power.failure) };
  const rms = Math.sqrt(50 * 10 ** ((power.value - 30) / 10));
  return { vpk: budgetValue('V', Math.SQRT2 * rms), vrms: budgetValue('V', rms), vpp: budgetValue('V', 2 * Math.SQRT2 * rms) };
}

export type ConversionBudget = {
  status: 'valid' | 'partial' | 'error';
  noise?: LinkNoise;
  frequencyGHz: number;
  gainDb: BudgetMetric<'dB'>;
  nfDb: BudgetMetric<'dB'>;
  powerDbm: BudgetMetric<'dBm'>;
  rfPorts: readonly { endpoint: EndpointRef; powerDbm: BudgetMetric<'dBm'> }[];
  segments: readonly ConversionSegment[];
  rfStages: readonly ExternalRfStage[];
  partialDml?: { output: EndpointRef; optical?: OpticalBudget; emission: ReturnType<typeof dmlEmission>; extrapolated: boolean };
  continuousWave?: { pdInput: EndpointRef; optical: OpticalBudget; responsivity: BudgetMetric<'A/W'>; averageCurrent: BudgetMetric<'A'> };
  diagnostics: readonly Diagnostic[];
};

const supplyFailure = {
  missing: '缺少到达调制器的供光路径。',
  ambiguous: '有多条供光路径到达调制器，请选择供光来源。',
  feedback_loop: '供光路径中存在反馈回路。',
  search_limit: '供光路径搜索超出资源上限。',
};


const beyondSmallSignal = (depth: BudgetMetric<'ratio'>) => depth.availability === 'available' && depth.value > 0.3;

export function createConversionPathBudget(graph: SignalGraph, { workingPointOutsideBand = false } = {}) {
  const { showPath } = createPathNames(graph.instances);
  const opticalBudget = createOpticalBudgetForGraph(graph);
  const instances = new Map(graph.instances.map(item => [JSON.stringify(item.instancePath), item]));

  function opticalSegment(trace: PathTrace, eoIndex: number, oeIndex: number, sources: readonly OpticalSource[]) {
    const eo = trace.edges[eoIndex];
    if (eo.source.kind === 'transfer' && eo.source.transfer.kind === 'dml') {
      const path = { steps: trace.steps.slice(eoIndex + 1, oeIndex + 1), edges: trace.edges.slice(eoIndex + 1, oeIndex) };
      const optical = opticalBudget.calculateSourcePath(path, sources, undefined, eo.source.transfer);
      return { optical, channelId: optical.stages.at(-1)?.channelId };
    }
    const terminal = eo.supply?.ref ?? eo.to.ref;
    const supply = trace.supplies.find(item => item.edgeIndex === eoIndex);
    if (supply?.status !== 'resolved') {
      const reason = supply?.channelPort ? chooseRouteChannel : supply ? supplyFailure[supply.status] : '未设置调制器供光。';
      return { problem: { code: 'optical_supply', endpoint: supply?.channelPort ?? terminal,
        reason: supply?.reason ?? reason } } as const;
    }
    const first = supply.path.steps[0];
    const source = selectOpticalSource(first, sources);
    if (!source) return { problem: { code: 'optical_supply', endpoint: first.port.ref, reason: '该光源有多项供光设置，请选择唯一的光通道。' } } as const;
    const optical = opticalBudget.calculateEoPath(supply.path, source, eo, trace.edges.slice(eoIndex + 1, oeIndex), sources);
    return { optical, channelId: optical.stages.at(-1)!.channelId };
  }

  return function calculate(path: PathResult, input: ConversionBudgetInput): ConversionBudget {
    const { frequencyGHz, inputPowerDbm, opticalSources = [] } = input;
    const rfPorts: { endpoint: EndpointRef; powerDbm: BudgetMetric<'dBm'> }[] = [];
    const diagnostics: Diagnostic[] = [];
    const segments: ConversionSegment[] = [];
    const rfStages: ExternalRfStage[] = [];
    const noiseStages: NoiseStage[] = [];

    function failed(problem: Diagnostic): ConversionBudget {
      return { status: 'error', frequencyGHz, gainDb: unavailable('dB', problem.reason), nfDb: unavailable('dB', problem.reason),
        powerDbm: unavailable('dBm', problem.reason), rfPorts, segments, rfStages, diagnostics: [problem] };
    }
    const inBand = isRfFrequency(frequencyGHz);
    const invalidFrequency = () => failed({ code: 'invalid_frequency', reason: '射频频率须在 0 至 67 GHz 范围内。' });
    if (!inBand && !(workingPointOutsideBand && Number.isFinite(frequencyGHz) && frequencyGHz > 0)) return invalidFrequency();
    let blocked: Diagnostic | undefined;
    if (path.status !== 'resolved') {
      blocked = { code: path.status, endpoint: path.endpoint, reason: path.reason };
      if (!path.trace) return failed(blocked);
      diagnostics.push(blocked);
    }
    const trace = path.trace!;
    const first = trace.steps[0];
    const firstConversion = trace.conversions[0];
    let continuousWave: ConversionBudget['continuousWave'];
    let partialDml: ConversionBudget['partialDml'];
    if (first.port.definition.type === 'OPTICAL' && firstConversion?.kind === 'oe') {
      const index = firstConversion.edgeIndex;
      const edge = trace.edges[index];
      const source = selectOpticalSource(first, opticalSources);
      if (!source) {
        block({ code: 'optical_supply', endpoint: first.port.ref, reason: '该光源有多项供光设置，请选择唯一的光通道。' });
      } else if (edge.source.kind === 'transfer' && edge.source.transfer.kind === 'oe') {
        const optical = opticalBudget.calculateOpticalPath({ steps: trace.steps.slice(0, index + 1), edges: trace.edges.slice(0, index) }, source, edge, opticalSources);
        const rho = resolveEmpiricalValue('A/W', edge.source.transfer.responsivity, { channelId: optical.stages.at(-1)?.channelId },
          instances.get(JSON.stringify(edge.from.ref.instancePath)));
        const averageCurrent = photocurrent(optical.powerDbm, rho);
        continuousWave = { pdInput: edge.from.ref, optical, responsivity: rho, averageCurrent };
        block({ code: 'incomplete_conversion', reason: '连续光未携带射频调制。' });
      }
    }
    const pairs = new Map<number, number>();
    for (const [i, eo] of trace.conversions.entries()) {
      const oe = trace.conversions[i + 1];
      if ((eo.kind === 'eo' || eo.kind === 'dml') && oe?.kind === 'oe') pairs.set(eo.edgeIndex, oe.edgeIndex);
    }
    function block(problem: Diagnostic) {
      blocked ??= problem;
      diagnostics.push(problem);
    }
    if (!blocked && (!pairs.size || pairs.size * 2 !== trace.conversions.length
      || first.port.definition.type !== 'RF' || trace.steps.at(-1)?.port.definition.type !== 'RF')) {
      block({ code: 'incomplete_conversion', reason: '跨域射频预算要求射频端点之间的电光—光电段完整。' });
    }

    let gainDb = budgetValue('dB', 0);
    const drive = inputPowerDbm ?? (first.port.definition.type === 'RF' ? DEFAULT_RF_INPUT_POWER_DBM : undefined);
    let powerDbm = drive === undefined ? unavailable('dBm', '未提供射频输入功率。')
      : drive === -Infinity ? logZero('dBm') : budgetValue('dBm', drive);

    function recordRfPower(port: SignalPort) {
      if (port.definition.type === 'RF') rfPorts.push({ endpoint: port.ref, powerDbm });
    }
    recordRfPower(first.port);
    for (let i = 0; i < trace.edges.length; i++) {
      const edge = trace.edges[i];
      const source = edge.source;
      if (source.kind !== 'transfer') {
        recordRfPower(edge.to);
        continue;
      }
      const oeIndex = pairs.get(i);
      if (oeIndex !== undefined) {
        const pdInput = trace.edges[oeIndex].from.ref;
        const { optical, channelId, problem } = opticalSegment(trace, i, oeIndex, opticalSources);
        if (problem) diagnostics.push(problem);
        const pdPowerDbm = optical?.powerDbm ?? unavailable('dBm', problem?.reason ?? '无法确定探测器输入光功率。');
        const receiver = trace.edges[oeIndex].source;
        if ((source.transfer.kind !== 'eo' && source.transfer.kind !== 'dml') || receiver.kind !== 'transfer' || receiver.transfer.kind !== 'oe') continue;
        const eoInput = edge.from.ref;
        const modulator = instances.get(JSON.stringify(eoInput.instancePath));
        const detector = instances.get(JSON.stringify(pdInput.instancePath));
        const pd = receiver.transfer;
        const query = { frequencyGHz, channelId };

        const rho = resolveEmpiricalValue('A/W', pd.responsivity, query, detector);
        const conversion = loadedResponse(pd, detector, rho, frequencyGHz);
        const averageCurrent = photocurrent(pdPowerDbm, rho);
        let transmitter: ConversionSegment['transmitter'];
        let gain: BudgetMetric<'dB'>;
        let modulationDepth: BudgetMetric<'ratio'>;
        let missingAt = pdInput;
        let largeDrive = false;
        if (source.transfer.kind === 'dml') {
          const { slope, mode, mean: derivedMean } = dmlWorkingPoint(source.transfer, modulator, query);
          const mean = optical?.stages[0]?.powerDbm ?? derivedMean ?? resolveEmpiricalValue('dBm', edge.to.definition.opticalEmitter?.powerDbm, query, modulator);
          const emission = dmlEmission(slope, powerDbm, mean);
          const received = dmlReception(emission, optical?.gainDb ?? unavailable('dB', problem!.reason), conversion);
          transmitter = { kind: 'dml', mode, ...emission, receivedPeak: received.receivedPeak, loadedResponse: conversion };
          modulationDepth = emission.modulationDepth;
          gain = received.gain;
          if (slope.availability === 'unavailable') missingAt = eoInput;
        } else {
          const vPi = resolveEmpiricalValue('V', source.transfer.vPi, query, modulator);
          const phase = mzmBias(source.transfer, modulator);
          const missingPower = unavailable('dBm', problem?.reason ?? '缺少调制器供光。');
          const response = mzmResponse(phase, vPi, loadedVoltages(powerDbm).vpk, optical?.mzm?.maxOutputPowerDbm ?? missingPower);
          transmitter = { kind: 'mzm', vPi, bias: phase.bias, slope: response.slope };
          modulationDepth = response.modulationDepth;
          largeDrive = response.largeDrive;
          gain = loadedOpticalGain(response.slope, optical?.mzm?.downstreamGainDb ?? unavailable('dB', problem?.reason ?? '缺少调制器供光。'), conversion);
          if (vPi.availability === 'unavailable' || vPi.value <= 0 || phase.bias.availability === 'unavailable') missingAt = eoInput;
          else if (conversion.availability === 'available' && pdPowerDbm.availability === 'unavailable') {
            missingAt = optical?.stages.find(stage => stage.powerDbm.availability === 'unavailable')?.endpoint ?? pdInput;
          }
        }
        if (gain.availability === 'unavailable') {
          const reason = `${showPath(missingAt.instancePath)} · ${gain.reason}`;
          gain = unavailable('dB', reason, gain.failure);
          diagnostics.push({ code: 'missing_gain', endpoint: missingAt, reason });
        }
        const extrapolated = largeDrive || beyondSmallSignal(modulationDepth);
        let limit: NoiseStage['limit'];
        if (modulationDepth.availability === 'unavailable') {
          limit = { endpoint: eoInput, failure: modulationDepth.failure ?? 'missing', reason: modulationDepth.reason };
        } else if (extrapolated) {
          limit = { endpoint: eoInput, failure: 'outside-domain', reason: '调制超出小信号范围，无法合成该工作点的整链噪声。' };
        }
        const noiseStage = { gainDb: gain, limit,
          terms: conversionNoise(pd, detector, pdInput, edge.to.ref, optical, averageCurrent, frequencyGHz,
          ref => instances.get(JSON.stringify(ref.instancePath))) };
        noiseStages.push(noiseStage);
        const inputRating = checkInputRating(eoInput, edge.from.definition.inputRating, powerDbm);
        gainDb = addGain(gainDb, gain);
        powerDbm = addGain(powerDbm, gain);
        segments.push({ eoEdgeIndex: i, oeEdgeIndex: oeIndex, eoOutput: edge.to.ref, pdInput, channelId, optical, pdPowerDbm, inputRating, noiseStage,
          transmitter, responsivity: rho, gainDb: gain, rfOutputDbm: powerDbm, modulationDepth, averageCurrent,
          extrapolated });
        i = oeIndex;
      } else if (source.transfer.kind === 'rf') {
        const instance = instances.get(JSON.stringify(edge.from.ref.instancePath));
        const values = resolveRfStage(source.transfer, instance, frequencyGHz);
        noiseStages.push(rfNoiseStage(edge.to.ref, values.gainDb, values.nfDb));
        const rating = checkInputRating(edge.from.ref, edge.from.definition.inputRating, powerDbm);
        gainDb = addGain(gainDb, values.gainDb);
        powerDbm = addGain(powerDbm, values.gainDb);
        rfStages.push({ edgeIndex: i, input: edge.from.ref, output: edge.to.ref, ...values, powerDbm, rating });
        if (values.gainDb.availability === 'unavailable') diagnostics.push({ code: 'missing_gain',
          endpoint: edge.from.ref, reason: values.gainDb.reason });
      } else if (source.transfer.kind === 'dml') {
        const { optical } = opticalSegment(trace, i, trace.edges.length, opticalSources);
        const instance = instances.get(JSON.stringify(edge.from.ref.instancePath));
        const { slope, mean: derivedMean } = dmlWorkingPoint(source.transfer, instance, { frequencyGHz });
        const mean = optical?.stages[0]?.powerDbm ?? derivedMean ?? resolveEmpiricalValue('dBm', edge.to.definition.opticalEmitter?.powerDbm, {}, instance);
        const emission = dmlEmission(slope, powerDbm, mean);
        partialDml = { output: edge.to.ref, optical, emission, extrapolated: beyondSmallSignal(emission.modulationDepth) };
        break;
      } else if (source.transfer.kind === 'eo' || source.transfer.kind === 'oe') {
        powerDbm = unavailable('dBm', '该转换没有匹配的电光—光电转换段。');
      }
      recordRfPower(trace.edges[i].to);
    }

    // A DSB analysis may use the transmitter working point above the RF budget bandwidth.
    if (!inBand) return invalidFrequency();
    if (blocked) {
      gainDb = unavailable('dB', blocked.reason);
      powerDbm = unavailable('dBm', blocked.reason);
    }
    const hasResults = !!partialDml || continuousWave?.optical.powerDbm.availability === 'available' || gainDb.availability === 'available' || segments.some(segment =>
      segment.optical && segment.optical.status !== 'error' || segment.gainDb.availability === 'available')
      || rfStages.some(stage => stage.gainDb.availability === 'available' || stage.nfDb.availability === 'available');
    if (blocked && noiseStages.length) noiseStages.push({ gainDb: unavailable('dB', blocked.reason), terms: [{ name: '不完整路径',
      endpoint: blocked.endpoint ?? trace.steps.at(-1)!.port.ref, psd: unavailable('W/Hz', blocked.reason) }] });
    const noise = noiseStages.length ? cascadeNoise(noiseStages, first.port.ref, trace.steps.at(-1)!.port.ref, input.noiseBandwidthHz, input.measurementNoisePsd) : undefined;
    for (const limit of noise?.limits ?? []) diagnostics.push({ code: 'noise_limit', endpoint: limit.endpoint, reason: limit.reason });
    const nfDb = blocked ? unavailable('dB', blocked.reason) : noise?.nfDb ?? unavailable('dB', '缺少完整的射频转换段。');
    const status = nfDb.availability === 'available' && powerDbm.availability === 'available' && gainDb.availability === 'available'
      ? 'valid' : hasResults ? 'partial' : 'error';
    return { status, frequencyGHz, gainDb, powerDbm, nfDb, noise, rfPorts, segments, rfStages, partialDml, continuousWave, diagnostics };
  };
}

export function createConversionBudget(project: Project) {
  const resolver = createPathResolver(project);
  const calculate = createConversionPathBudget(resolver.graph);
  function calculateNamedLink(link: NamedLink, input: ConversionBudgetInput) {
    const path = resolver.resolveNamedLink(link, {
      opticalSources: input.opticalSources?.map(source => ({ ...source.endpoint, channelId: source.channelId })),
    });
    return calculate(path, input);
  }
  return { calculateNamedLink };
}
