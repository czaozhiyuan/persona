import type { OpticalSource } from '../../model/v1/topology';
import type { AnalysisConfiguration, AnalysisExcitation, AnalysisObservation, ObservationTarget, ParameterBinding, PointOverride } from '../../model/v1/analysis';
import { resolveOpticalChannel } from '../../model/v1/channels';
import type { EndpointRef, PortType, Project } from '../../model/v1/types';
import { supportsDirection } from '../../model/v1/types';
import { analysisInputs, analysisPointSnapshot, describeAnalysisParameter, listAnalysisParameters } from './analysis-parameters';
import { budgetValue, type BudgetMetric } from './budget-metric';
import { readRing, ringResponse } from './microring';
import { SpectrumError, squaredMagnitude } from './discrete-fourier';
import { resolveHierarchy } from './hierarchy';
import { createLinkBudget, type LinkBudgetPoint } from './link-budget';
import { createOpticalBudget, type OpticalBudget } from './optical-budget';
import { distortionMethod } from './distortion-budget';
import { prepareDsbDispersion } from './dsb-dispersion';
import { runSpectrumGraph } from './spectrum-run';
import { signalPortKey } from './signal-graph';
import { portAnalysisId, portMetrics, portRequest, preparePortReading } from './port-observation';
import { fieldAnalysisId, prepareFieldReading } from './field-reading';
import type { SpectrumRun } from './spectrum-device';
import { preparePhaseNoise } from './phase-noise';
import { isRfFrequency } from './rf-budget';
import { simulationFailure, simulationValue } from './simulation-physics';
import type { PhaseContribution, SimulationFailureStatus, SimulationReference, SimulationResult, SimulationUnit } from './simulation-physics';

export type ResultMetadata = {
  id: string; name: string; unit: SimulationUnit; shape: 'scalar' | 'curve' | 'spectrum';
  domain: string; portType: PortType; reference: SimulationReference; diagnostics: readonly SimulationFailureStatus[];
};
type InputProblem = { failure: SimulationFailureStatus; reason: string };
type Evaluation = (BudgetMetric | InputProblem) & { phaseContributions?: readonly PhaseContribution[] };
export type AnalysisSettings = Pick<AnalysisConfiguration, 'frequencyGHz' | 'customWavelengthNm' | 'offsetHz' | 'phaseNoise' | 'spectrum'> &
  { observations?: AnalysisConfiguration['observations']; fieldRun?: SpectrumRun };
export type AnalysisModel = {
  id: string; name: string; version: string; capabilities: readonly string[];
  ports: readonly { role: 'input' | 'output'; type: PortType; description: string }[];
  parameters: typeof listAnalysisParameters;
  results: readonly ResultMetadata[];
  prepare: (project: Project, excitation: AnalysisExcitation, settings: AnalysisSettings) =>
    (metricId: string, target: ObservationTarget) => Evaluation;
};

const statuses = ['missing', 'unsupported', 'outside-domain', 'numerical-failure'] as const;
const metric = (id: string, name: string, unit: SimulationUnit, domain: string, portType: PortType, reference: SimulationReference): ResultMetadata =>
  ({ id, name, unit, domain, portType, reference, shape: 'scalar', diagnostics: statuses });
const gain = metric('gain', 'Gain', 'dB', 'RF 小信号', 'RF', { plane: '加载输入至输出', impedanceOhm: 50, powerBasis: 'per-tone' });
const rfPower = metric('rf-output-power', 'RF 输出功率', 'dBm', 'RF 单音', 'RF', { plane: '加载输出', impedanceOhm: 50, powerBasis: 'per-tone' });
const opticalPower = metric('optical-power', '光功率', 'dBm', '标准光通道', 'OPTICAL', { plane: '光端口' });
const current = metric('pd-current', 'PD 平均电流', 'A', '光电探测', 'OPTICAL', { plane: '探测器光输入' });
const slope = metric('modulation-slope', '光功率调制斜率', 'W/V', '加载电压小信号导数', 'OPTICAL', { plane: '调制器光输出' });
const depth = metric('modulation-depth', '调制深度', 'ratio', '基波光功率峰值与平均值之比', 'OPTICAL', { plane: '调制器光输出' });
const inputReference = { plane: '链路加载输入', impedanceOhm: 50, powerBasis: 'per-tone' as const };
export const isLocalDistortion = (id: string) => id === 'local-input-p1db' || id === 'local-input-iip3';
const localReference = { ...inputReference, plane: '所选器件的加载 RF 输入' };
const distortionMetrics = [
  metric('local-input-p1db','局部输入 P1dB（单音）','dBm','RF 或 DML 声明的单音输入压缩点；理想无记忆 MZM 求 2J₁(m)/m = 10^(−1/20) 首个正根，Pin=(mVπ/π)²/(2R)','RF',localReference),
  metric('local-input-iip3','局部输入 IIP3（每音）','dBm','等幅小信号双音；RF 或 DML 声明的输入截点或理想 MZM 每音 4Vπ²/(π²R) W','RF',localReference),
  metric('cascade-iip3','级联输入 IIP3（每音）','dBm',distortionMethod,'RF',inputReference),
  metric('iip3-total','IIP3 对应双音总输入功率','dBm',distortionMethod,'RF',{...inputReference,powerBasis:'total'}),
  metric('sfdr3-density','SFDR3 密度','dB·Hz^(2/3)','(2/3)·(IIP3每音,dBm − Nin,dBm/Hz)，Nin 来自含源输入折算总噪声 PSD','RF',inputReference),
  metric('sfdr3-band','带内 SFDR3','dB','SFDR3 密度减去 (2/3)·10log₁₀(B/1Hz)，假设带内白噪声','RF',inputReference),
];
const noiseMetrics = [
  metric('noise-figure', '噪声系数 NF', 'dB', 'T0 = 290 K，单边 PSD', 'RF', { plane: '加载输入至输出', impedanceOhm: 50 }),
  metric('noise-output-psd', '含源总输出噪声 PSD', 'W/Hz', '单边 PSD', 'RF', { plane: '加载输出', impedanceOhm: 50 }),
  metric('noise-added-psd', 'DUT 附加噪声 PSD', 'W/Hz', '单边 PSD', 'RF', { plane: '加载输出', impedanceOhm: 50 }),
  metric('noise-input-psd', '输入折算总噪声 PSD', 'W/Hz', '单边 PSD', 'RF', { plane: '加载输入', impedanceOhm: 50 }),
  metric('noise-power', '带内总噪声功率', 'W', '等效噪声带宽内白噪声积分', 'RF', { plane: '加载输出', impedanceOhm: 50 }),
];
const absent = (reason: string): InputProblem => ({ failure: 'missing', reason });
const unsupported = (reason: string): InputProblem => ({ failure: 'unsupported', reason });
const same = (a: EndpointRef, b: EndpointRef) => a.portId === b.portId && JSON.stringify(a.instancePath) === JSON.stringify(b.instancePath);

function opticalReading(budget: OpticalBudget, metricId: string): Evaluation {
  if (budget.pathIssue) return { failure: budget.pathIssue.failure ?? (budget.pathIssue.status === 'feedback_loop' ? 'unsupported' : 'missing'), reason: budget.pathIssue.reason };
  return metricId === opticalPower.id ? budget.powerDbm : budget.averageCurrent ?? unsupported('此端口没有光电探测模型。');
}

function prepareLink(project: Project, excitation: AnalysisExcitation, { frequencyGHz }: AnalysisSettings) {
  const calculator = createLinkBudget(project);
  const cache = new Map<string, LinkBudgetPoint>();
  return (metricId: string, target: ObservationTarget): Evaluation => {
    if (target.kind !== 'link') return unsupported('链路模型需要稳定链路 ID。');
    const link = project.namedLinks?.find(l => l.id === target.linkId);
    if (!link?.from || !link.to) return absent('所选链路或其端点已不存在。');
    if (frequencyGHz === undefined) return absent('缺少分析频率。');
    if (!Number.isFinite(frequencyGHz)) return { failure: 'numerical-failure', reason: '频率不是有限数值。' };
    if (!isRfFrequency(frequencyGHz)) return { failure: 'outside-domain', reason: '已有预算适用于 0–67 GHz。' };
    if (!isLocalDistortion(metricId) && excitation.inputPowerDbm === undefined && (metricId === gain.id || metricId === rfPower.id || metricId === depth.id || !excitation.opticalSources?.length))
      return absent('请显式提供激励。');
    let point = cache.get(link.id);
    if (!point) {
      point = calculator.calculateNamedLink(link, { ...excitation, frequencyGHz });
      cache.set(link.id, point);
    }
    if (point.kind === 'unresolved') return { failure: ['not_rf','feedback_loop'].includes(point.pathIssue.status) ? 'unsupported' : 'missing', reason: point.pathIssue.reason };
    if (distortionMetrics.some(m => m.id === metricId)) {
      const d = point.distortion;
      if (!d) return absent('没有适用的失真路径。');
      if (isLocalDistortion(metricId)) {
        const stage = target.endpoint ? d.stages.find(s => same(s.input,target.endpoint!))
          : d.stages.length === 1 ? d.stages[0] : undefined;
        if (!stage) return unsupported('请选择路径中的一个器件 RF 输入参考面。');
        const value = metricId === 'local-input-p1db' ? stage.p1 : stage.iip3;
        return value === 'ideal' ? unsupported('显式理想三阶线性级，IIP3 为 ∞。') : value;
      }
      if (target.endpoint && !same(target.endpoint,link.from)) return unsupported('级联失真指标折算至链路 RF 输入。');
      if (metricId === 'cascade-iip3') return d.iip3;
      if (metricId === 'iip3-total') return d.total;
      return metricId === 'sfdr3-density' ? d.density : d.inBand;
    }
    if (noiseMetrics.some(m => m.id === metricId)) {
      if (target.endpoint && !same(target.endpoint, link.to)) return unsupported('噪声预算绑定到链路终点。');
      if (metricId === 'noise-figure') return point.nfDb;
      const noise = point.noise;
      if (!noise) return absent('缺少完整噪声路径。');
      if (metricId === 'noise-output-psd') return noise.totalPsd;
      if (metricId === 'noise-added-psd') return noise.addedPsd;
      if (metricId === 'noise-input-psd') return noise.inputPsd;
      return noise.integratedPower ?? absent('请设置等效噪声带宽。');
    }
    if (metricId === gain.id || metricId === rfPower.id) {
      if (target.endpoint && !same(target.endpoint, link.to)) return unsupported('链路输出指标的端口须对应链路终点。');
      if (point.kind === 'conversion' && point.diagnostics.some(d => d.code === 'incomplete_conversion')) return unsupported('所选链路没有完整的射频转换段。');
      return metricId === gain.id ? point.gainDb : point.powerDbm;
    }
    if (point.kind !== 'conversion') return unsupported('所选链路没有光电转换段。');
    const endpoint = target.endpoint;
    if (!endpoint) return absent('请选择要观测的光端口。');
    if (metricId === slope.id || metricId === depth.id) {
      const segment = point.segments.find(s => same(s.eoOutput, endpoint));
      if (segment) return metricId === slope.id ? segment.transmitter.slope : segment.modulationDepth;
      if (point.partialDml && same(point.partialDml.output, endpoint))
        return metricId === slope.id ? point.partialDml.emission.slope : point.partialDml.emission.modulationDepth;
      return unsupported('请选择此链路的调制器光输出。');
    }
    const spans = [...point.segments, ...(point.continuousWave ? [point.continuousWave] : [])];
    if (metricId === current.id) {
      const detector = spans.find(s => same(s.pdInput, endpoint));
      return detector?.averageCurrent ?? unsupported('观测端口不是此路径上的探测器输入。');
    }
    const optics = [...spans.map(s => s.optical), point.partialDml?.optical];
    for (const budget of optics) {
      const stage = budget?.stages.find(s => same(s.endpoint, endpoint));
      if (stage) return stage.powerDbm;
    }
    const detector = point.segments.find(s => same(s.pdInput, endpoint));
    return detector?.pdPowerDbm ?? unsupported('观测端口未出现在此链路的光路上。');
  };
}

const dsbDomain = '理想无啁啾、小信号双边带强度调制、线性色散与直接探测';
const dsbPlane = { plane: '相对于同一 RF 链路无色散时的基波响应' };
const phaseDomain = '同频、小信号、相位传递为 1、噪声独立';
const phasePlane = { plane: '相对于加载 RF 输出载波', impedanceOhm: 50, powerBasis: 'per-tone' } as const;

export const analysisModels: readonly AnalysisModel[] = [{
  id: 'link-budget', name: '链路预算', version: '1', capabilities: ['rf-link', 'eo-oe-link'],
  ports: [{ role: 'input', type: 'RF', description: '链路单音激励' }, { role: 'output', type: 'RF', description: '加载输出' },
    { role: 'input', type: 'OPTICAL', description: '可观测的光输入和探测器' }],
  parameters: listAnalysisParameters, results: [gain, rfPower, opticalPower, current, slope, depth, ...noiseMetrics, ...distortionMetrics], prepare: prepareLink,
}, {
  id:portAnalysisId, name:'端口光电频谱', version:'1', capabilities:['field-spectrum'],
  ports:[{role:'output',type:'OPTICAL',description:'光场观察端口'},{role:'output',type:'RF',description:'加载 RF 观察端口'}],
  parameters:listAnalysisParameters, prepare:preparePortReading,
  results:portMetrics.map(([id,name,unit,type,rule])=>metric(id,name,unit,rule,type,{plane:rule})),
}, {
  id: fieldAnalysisId, name:'复光场调制', version:'1', capabilities:['field-spectrum'],
  ports:[{role:'output',type:'OPTICAL',description:'工程复光场观察端口'}], parameters:listAnalysisParameters, prepare:prepareFieldReading,
  results:[metric('field-power','平均光功率','W','复光场积分功率','OPTICAL',{plane:'观察光端口'}),
    metric('field-beat','光强拍频峰值','W','正频为双边 Fourier 系数模的两倍，直流为平均功率','OPTICAL',{plane:'观察光端口'})],
}, {
  id: 'optical-port', name: '局部光功率', version: '1', capabilities: ['optical-path'],
  ports: [{ role: 'input', type: 'OPTICAL', description: '指定光源' }, { role: 'output', type: 'OPTICAL', description: '观测光端口' }],
  parameters: listAnalysisParameters, results: [opticalPower, current],
  prepare(project, excitation) {
    const calculator = createOpticalBudget(project);
    return (metricId, target) => {
      if (target.kind !== 'port') return unsupported('光端口模型需要端口引用。');
      const sources = excitation.opticalSources ?? [];
      if (!sources.length) return absent('请指定一个光源。');
      if (sources.length !== 1) return unsupported('单路径光预算需要唯一的激励光源。');
      return opticalReading(calculator.calculateLocal({ source: sources[0], to: target.endpoint }), metricId);
    };
  },
}, {
  id: 'dsb-imdd', name: 'DSB IM-DD 色散', version: '1', capabilities: ['rf-link', 'chirp-free-small-signal-dsb-imdd'],
  ports: [{ role: 'input', type: 'RF', description: dsbDomain }, { role: 'output', type: 'RF', description: '直接探测输出' }],
  parameters: listAnalysisParameters, prepare: prepareDsbDispersion,
  results: [metric('dsb-amplitude', '归一化 RF 幅度 H', 'ratio', dsbDomain, 'RF', dsbPlane),
    metric('dsb-power', '归一化 RF 功率 |H|²', 'ratio', dsbDomain, 'RF', dsbPlane),
    metric('dsb-first-null', '首个衰落零点', 'GHz', dsbDomain, 'RF', dsbPlane),
    metric('dsb-link-gain', '含色散的 RF 链路增益', 'dB', dsbDomain, 'RF', gain.reference)],
}, {
  id: 'ssb-phase', name: 'SSB 相位噪声', version: '1', capabilities: ['rf-link', 'phase-noise'],
  ports: [{ role: 'input', type: 'RF', description: phaseDomain }, { role: 'output', type: 'RF', description: '加载输出载波' }],
  parameters: listAnalysisParameters, prepare: preparePhaseNoise,
  results: [metric('phase-total', '总 SSB PM', 'dBc/Hz', phaseDomain, 'RF', phasePlane),
    metric('phase-added', 'DUT 新增 SSB PM', 'dBc/Hz', phaseDomain, 'RF', phasePlane),
    metric('phase-source', '输入源 SSB PM', 'dBc/Hz', phaseDomain, 'RF', { ...phasePlane, plane: '相对于加载 RF 输入源载波' }),
    metric('phase-am-pm', '总白噪声 AM+PM / 载波', 'dB/Hz', '含标准源热噪声，等分 AM/PM 估计', 'RF', phasePlane)],
}, {
  id: 'microring', name: '微环局部复传输', version: '1', capabilities: ['optical-filter'],
  ports: [{ role: 'input', type: 'OPTICAL', description: 'IN 单位光场，ADD 保持真空' },
    { role: 'output', type: 'OPTICAL', description: 'THROUGH 或 DROP' }],
  parameters: listAnalysisParameters,
  results: [metric('ring-power','归一化透射功率','ratio','稳态复传输 |H|²','OPTICAL',{plane:'IN → 所选微环输出'}),
    metric('ring-phase','传输相位','deg','主值相位，零场处无定义','OPTICAL',{plane:'IN → 所选微环输出'})],
  prepare(project, _excitation, { frequencyGHz }) {
    const hierarchy = resolveHierarchy(project);
    return (id,target) => {
      if (target.kind !== 'port') return unsupported('请选择微环输出端口。');
      const instance = hierarchy.resolveInstance(target.endpoint.instancePath);
      if (!instance) return absent('微环实例已不存在。');
      if (frequencyGHz === undefined) return absent('请输入相对参考谐振的光频偏。');
      try {
        const ring = readRing(instance);
        const port = target.endpoint.portId;
        if (!instance.definition.ports.some(p => p.id === port)) return absent('观测端口已不存在：' + [...instance.instancePath,port].join('/'));
        if (port !== 'THROUGH' && !(ring.dual && port === 'DROP')) return unsupported('请选择 THROUGH 或 DROP。');
        const h = ringResponse(ring,frequencyGHz)[port === 'THROUGH' ? 'through' : 'drop'];
        if (id === 'ring-power') return budgetValue('ratio',squaredMagnitude(h));
        return h.re === 0 && h.im === 0 ? unsupported('零场没有确定相位。') : budgetValue('deg',Math.atan2(h.im,h.re)*180/Math.PI);
      } catch (e) {
        if (e instanceof SpectrumError) return {failure:e.status,reason:e.message};
        throw e;
      }
    };
  },
}];

export function opticalSourceProblem(hierarchy: ReturnType<typeof resolveHierarchy>, { endpoint, channelId }: OpticalSource): InputProblem | undefined {
  const definition = hierarchy.resolveInstance(endpoint.instancePath)?.definition;
  const port = definition?.ports.find(p => p.id === endpoint.portId);
  if (!port) return absent('光源引用失效：' + JSON.stringify(endpoint));
  if (port.type !== 'OPTICAL' || !supportsDirection(port.direction, definition?.kind === 'module' ? 'in' : 'out'))
    return unsupported('光源需要器件的光输出或模块的光输入端口：' + JSON.stringify(endpoint));
  if (channelId !== undefined && !resolveOpticalChannel(channelId)) return { failure: 'outside-domain', reason: '光源使用未知通道：' + channelId };
  if (channelId !== undefined && port.channelIds && !port.channelIds.includes(channelId))
    return { failure: 'outside-domain', reason: `通道 ${channelId} 超出光源端口声明范围：${JSON.stringify(endpoint)}` };
}

function excitationProblem(hierarchy: ReturnType<typeof resolveHierarchy>, excitation: AnalysisExcitation): Evaluation | undefined {
  if (excitation.inputPowerDbm !== undefined && !Number.isFinite(excitation.inputPowerDbm)) return { failure: 'numerical-failure', reason: '射频激励功率不是有限数值。' };
  for (const source of excitation.opticalSources ?? []) {
    const { powerDbm } = source;
    const problem = opticalSourceProblem(hierarchy, source);
    if (problem) return problem;
    if (powerDbm !== undefined && !Number.isFinite(powerDbm)) return { failure: 'numerical-failure', reason: '光源激励功率不是有限数值。' };
  }
}

export function observationMetadata(model: AnalysisModel, metadata: ResultMetadata, target: ObservationTarget) {
  return { unit: metadata.unit, reference: { ...metadata.reference, plane: metadata.reference.plane + ' ' + JSON.stringify(target) },
    method: model.id + '/' + model.version + '/' + metadata.id + (distortionMetrics.includes(metadata) ? ' · ' + metadata.domain : '') };
}

type PointDiagnostic = { status: SimulationFailureStatus; reason: string; location: string;
  binding?: ParameterBinding; origin?: ParameterBinding; observation?: AnalysisObservation };
export function solveAnalysisPoint(project: Project, config: AnalysisConfiguration, overrides: readonly PointOverride[] = [], fieldRun?: SpectrumRun) {
  const results: { observation: AnalysisObservation; result: SimulationResult }[] = [];
  const diagnostics: PointDiagnostic[] = [];
  const model = analysisModels.find(m => m.id === config.modelId && m.version === config.modelVersion);
  if (!model) {
    diagnostics.push({ status: 'unsupported', location: config.id, reason: '未知分析模型或版本：' + config.modelId + '/' + config.modelVersion });
    return { results, diagnostics };
  }
  const point = analysisPointSnapshot(analysisInputs(project), overrides);
  for (const d of point.diagnostics) diagnostics.push({ ...d, location: JSON.stringify(d.binding) });
  if (diagnostics.length) return { results, diagnostics };
  const hierarchy = resolveHierarchy(point.snapshot);
  for (const binding of config.scanParameters ?? []) {
    const info = describeAnalysisParameter(hierarchy, binding);
    if (!info || !info.scannable) diagnostics.push({ status: info ? 'unsupported' : 'missing', location: JSON.stringify(binding), binding, origin: info?.origin,
      reason: info?.mapped ? '参数受上级映射控制：' + JSON.stringify(info.origin) : '扫描绑定已失效或不支持标量扫描。' });
  }
  if (diagnostics.length) return { results, diagnostics };
  const excitation = config.excitation ?? {};
  const invalid = excitationProblem(hierarchy, excitation);
  if(model.id===portAnalysisId) {
    fieldRun ??= runSpectrumGraph(point.snapshot,portRequest(config));
    for(const d of fieldRun.diagnostics) diagnostics.push({status:d.status,reason:d.reason,location:[...d.instancePath,d.portId].filter(Boolean).join('/')});
  }
  const evaluate = model.prepare(point.snapshot, excitation, fieldRun ? {...config,fieldRun} : config);
  for (const observation of config.observations) {
    const { target, metricId } = observation;
    const location = JSON.stringify(target);
    const metadata = model.results.find(r => r.id === metricId);
    if (!metadata) {
      diagnostics.push({ status: 'unsupported', location, observation, reason: '未知指标：' + metricId });
      continue;
    }
    const meta = observationMetadata(model, metadata, target);
    const endpoint = target.endpoint;
    if(model.id===portAnalysisId && endpoint && fieldRun) {
      const signal=fieldRun.observations.find(o=>signalPortKey(o.endpoint)===signalPortKey(endpoint))?.signal;
      if(signal?.type==='RF')meta.reference.impedanceOhm=signal.reference.impedanceOhm;
      meta.method+=' · '+metadata.domain;
    }
    const port = endpoint && hierarchy.resolveInstance(endpoint.instancePath)?.definition.ports.find(p => p.id === endpoint.portId);
    // A ring validates all its required scattering ports, including stale selected outputs.
    const genericPort = model.id !== 'microring';
    const reading = invalid ?? (genericPort && endpoint && !port ? absent('观测端口已不存在。')
      : genericPort && port && port.type !== metadata.portType ? unsupported(`指标「${metadata.name}」需要 ${metadata.portType} 端口，当前是 ${port.type}。`)
      : evaluate(metricId, target));
    let result: SimulationResult;
    if (!('availability' in reading)) result = simulationFailure(meta, reading.failure, reading.reason);
    else if (reading.availability === 'unavailable') result = simulationFailure(meta, reading.failure ?? 'missing', reading.reason);
    else if (reading.value === -Infinity && (metadata.unit === 'dB' || metadata.unit === 'dBm' || metadata.unit === 'dBc/Hz')) result = { ...meta, status: 'log-zero' };
    else result = simulationValue(meta, reading.value);
    if ('phaseContributions' in reading && reading.phaseContributions) result.phaseContributions = reading.phaseContributions;
    results.push({ observation, result });
    if ('reason' in result) diagnostics.push({ status: result.status, reason: result.reason, location, observation });
  }
  return { results, diagnostics };
}
