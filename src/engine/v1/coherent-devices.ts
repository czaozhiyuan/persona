import type { FieldModelId } from '../../model/v1/types';
import type { NumericUnit } from '../../model/v1/parameters';
import { resolveOpticalChannel, type OpticalChannelId } from '../../model/v1/channels';
import { canonicalHz, finite, frequencyStepHz, mergeLines, multiply, SpectrumError, type Complex, type SpectrumLine } from './discrete-fourier';
import { resolveEmpiricalValue } from './empirical-value';
import { combineOpticalFields, opticalLineAtReference, type OpticalField } from './signal-spectrum';
import { simulationConstants } from './simulation-physics';
import { readRing, ringPortRoles, ringResponse } from './microring';
import type { DeviceEvaluation, DeviceSignal, SpectrumDeviceModel, SpectrumPort } from './spectrum-device';

type Light = Extract<DeviceSignal, { type: 'OPTICAL' }>;
type Context = DeviceEvaluation;
type Declaration = Parameters<typeof resolveEmpiricalValue>[1];
const c = simulationConstants.speedOfLightMPerS;
const zero: Light = { type: 'OPTICAL', reference: { plane: '未接光口（真空）' }, fields: [] };

export function channelLookup(ids: readonly string[]) {
  const centers = ids.flatMap(id => {
    const channel = resolveOpticalChannel(id);
    return channel ? [{ id: channel.id, hz: channel.frequencyTHz ? channel.frequencyTHz * 1e12 : c / (channel.wavelengthNm * 1e-9) }] : [];
  }).sort((a,b) => a.hz - b.hz);
  return (hz: number) => {
    // Allow the realized Fourier grid and floating-point rounding at an optical carrier.
    const tolerance = frequencyStepHz / 2 + 2 * Number.EPSILON * hz;
    let low = 0, high = centers.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (centers[mid].hz < hz - tolerance) low = mid + 1;
      else high = mid;
    }
    const center = centers[low];
    return center && Math.abs(center.hz - hz) <= tolerance ? center.id : undefined;
  };
}
export function quantity({ instance }: Context, unit: NumericUnit, ref: Declaration, channelId?: OpticalChannelId, frequencyGHz?: number) {
  if (ref?.kind === 'parameter') {
    const definition = instance.definition.parameters?.find(p => p.id === ref.parameterId);
    if (definition && (definition.kind !== 'numeric' || definition.unit !== unit))
      throw new SpectrumError('outside-domain', '模型参数 ' + ref.parameterId + ' 需要单位 ' + unit);
  }
  const metric = resolveEmpiricalValue(unit, ref, { channelId, frequencyGHz }, instance);
  if (metric.availability !== 'available') throw new SpectrumError(metric.failure ?? 'missing', metric.reason);
  return metric.value;
}
export function opticalResponse(ctx: Context, unit: 'dBm' | 'dB', ref: Declaration) {
  const value = ref?.kind === 'parameter' ? ctx.instance.parameters.get(ref.parameterId)?.value : ref;
  if (value && typeof value !== 'string' && value.kind === 'channelTable') {
    const lookup = channelLookup(Object.keys(value.values));
    return (hz: number) => {
      const channel = lookup(hz);
      if (!channel) throw new SpectrumError('missing', '通道表未包含实际光频率 ' + hz + ' Hz 对应的通道值。');
      return quantity(ctx,unit,ref,channel);
    };
  }
  const fixed = quantity(ctx,unit,ref);
  return () => fixed;
}
function scalar(ctx: Context, id: string, unit: NumericUnit) {
  return quantity(ctx, unit, { kind: 'parameter', parameterId: id });
}
function positive(value: number, name: string) {
  if (value <= 0) throw new SpectrumError('outside-domain', name + ' 须大于零。');
  return value;
}
function lossFactor(lossDb: number) {
  if (lossDb < 0) throw new SpectrumError('outside-domain', '无源模型的功率损耗须非负。');
  return 10 ** (-lossDb / 20);
}
export function phasor(turns: number): Complex {
  const t = finite(turns) % 1;
  if (t === 0) return { re: 1, im: 0 };
  if (Math.abs(t) === 0.5) return { re: -1, im: 0 };
  const angle = t * 2 * Math.PI;
  return { re: Math.cos(angle), im: Math.sin(angle) };
}
function output(ctx: Context, id: string, fields: readonly OpticalField[]): Light {
  return { type: 'OPTICAL', reference: { plane: [...ctx.instance.instancePath, id].join('/') }, fields };
}
function input(ctx: Context, id: string): OpticalField[] {
  const signal = ctx.inputs.get(id);
  if (signal?.type !== 'OPTICAL' || !signal.fields) throw new SpectrumError('missing', '缺少输入光场 ' + id);
  return signal.fields.map((f,i) => ({ ...f, coherenceId: f.coherenceId ?? JSON.stringify([ctx.instance.instancePath,id,i]) }));
}
function scale(fields: readonly OpticalField[], coefficient: Complex) {
  return fields.map(f => ({ ...f, lines: f.lines.map(line => ({ ...line, amplitude: multiply(line.amplitude, coefficient) })) }));
}
function routes(ctx: Context) {
  return ctx.instance.definition.kind === 'component' ? ctx.instance.definition.transfers ?? [] : [];
}
function source(ctx: Context) {
  const lambda = positive(scalar(ctx,'wavelength','nm'), '参考波长') * 1e-9;
  const carrierHz = c / lambda;
  const port = ctx.instance.definition.ports.find(p => p.id === 'OPT_OUT');
  if (port?.channelIds && !channelLookup(port.channelIds)(carrierHz))
    throw new SpectrumError('outside-domain', 'CW 载频 ' + carrierHz + ' Hz 不属于输出端口声明的通道 ' + port.channelIds.join('、') + '。', port.id);
  const power = opticalResponse(ctx, 'dBm', port?.opticalEmitter?.powerDbm)(carrierHz);
  const group = scalar(ctx, 'coherenceGroup','ratio');
  if (group < 0 || !Number.isSafeInteger(group)) throw new SpectrumError('outside-domain', '相干组须为非负整数。');
  const amplitude = multiply({ re: 10 ** ((power - 30) / 20), im: 0 }, phasor(scalar(ctx,'phase','deg') / 360));
  return output(ctx,'OPT_OUT',[{ carrierHz, polarization: 'X', coherenceId: group === 0 ? 'source:' + JSON.stringify(ctx.instance.instancePath)
    : 'group:' + group, lines: [{ frequencyHz: 0, amplitude }] }]);
}
function rfSource(ctx: Context): DeviceSignal {
  const resistance = positive(scalar(ctx,'impedance','ohm'),'参考阻抗');
  const lines: SpectrumLine[] = [];
  const tones = new Set<string>();
  for (const p of ctx.instance.definition.parameters ?? []) {
    const match = /^(tone[1-9]\d*)(Frequency|Power|Phase)$/.exec(p.id);
    if (match) tones.add(match[1]);
  }
  if (!tones.size) throw new SpectrumError('missing', 'RF 源至少需要一个音调。');
  for (const tone of tones) {
    const hz = positive(scalar(ctx,tone+'Frequency','GHz'),'音调频率') * 1e9;
    if (canonicalHz(hz) === 0) throw new SpectrumError('outside-domain', 'RF 音调低于当前频谱格点的分辨率。');
    const magnitude = Math.sqrt(resistance / 2) * 10 ** ((scalar(ctx,tone+'Power','dBm') - 30) / 20);
    const amplitude = multiply({ re: magnitude, im: 0 }, phasor(scalar(ctx,tone+'Phase','deg') / 360));
    lines.push({ frequencyHz: hz, amplitude }, { frequencyHz: -hz, amplitude: { re: amplitude.re, im: -amplitude.im } });
  }
  return { type: 'RF', reference: { plane: [...ctx.instance.instancePath,'RF_OUT'].join('/'), impedanceOhm: resistance }, lines: mergeLines(lines) };
}
function combinedOutput(ctx: Context, id: string, fields: readonly OpticalField[]) {
  const signal = output(ctx,id,fields);
  if (!fields.length) return signal;
  const combined = combineOpticalFields(signal, fields[0].carrierHz);
  if (combined.status !== 'ok') throw new SpectrumError(combined.status, combined.reason);
  const groups = combined.value.fields;
  if (new Set(groups.map(f => f.polarization)).size < groups.length)
    ctx.diagnose?.(id, '独立光源缺少相位关系；仅可确定各相干模式及平均功率，无法确定干涉或拍频。');
  return output(ctx,id,groups);
}
function scatter(ctx: Context, splitter: boolean) {
  const route = routes(ctx).find(t => t.kind === 'splitter');
  if (splitter && !route) throw new SpectrumError('missing', '缺少分路器传输定义。');
  const a = input(ctx,route?.fromPortId ?? 'IN_A');
  const b = splitter ? [] : input(ctx,'IN_B');
  const ratio = (route ? quantity(ctx,'%',route.firstPercent) : scalar(ctx,'firstPercent','%')) / 100;
  if (ratio < 0 || ratio > 1) throw new SpectrumError('outside-domain', '直通比例须在 0–100% 范围内。');
  const loss = lossFactor(route ? quantity(ctx,'dB',route.excessLossDb) : scalar(ctx,'excessLoss','dB'));
  const through = { re: loss * Math.sqrt(ratio), im: 0 }, cross = { re: 0, im: loss * Math.sqrt(1 - ratio) };
  const outputs = new Map<string, DeviceSignal>();
  for (const [id, fields] of [
    [route?.toPortId ?? 'OUT_A', [...scale(a, through), ...scale(b, cross)]],
    [route?.secondPortId ?? 'OUT_B', [...scale(a, cross), ...scale(b, through)]],
  ] as const) {
    outputs.set(id, combinedOutput(ctx,id,fields));
  }
  return outputs;
}
function propagate(ctx: Context, kind: 'phase' | 'delay' | 'attenuator' | 'fiber') {
  const route = routes(ctx).find(t => t.kind === 'optical' && t.fromPortId === 'OPT_IN' && t.toPortId === 'OPT_OUT');
  if (route?.kind !== 'optical') throw new SpectrumError('missing', '需要 OPT_IN → OPT_OUT 的光传输定义。');
  const fiber = route.fiber;
  if (kind === 'fiber' && !fiber) throw new SpectrumError('missing', '缺少光纤长度和色散定义。');
  const lengthM = fiber ? quantity(ctx,'km',fiber.lengthKm) * 1000 : 0;
  const lambda = fiber ? positive(scalar(ctx,'wavelength','nm'),'参考波长') * 1e-9 : 0;
  const beta2L = fiber ? -quantity(ctx,'ps/(nm·km)',fiber.dispersion) * 1e-6 * lambda ** 2 * lengthM / (2 * Math.PI * c) : 0;
  const f0 = fiber ? c / lambda : 0;
  const delayS = (kind === 'delay' ? scalar(ctx,'delay','ps') : fiber ? scalar(ctx,'groupDelay','ps') : 0) * 1e-12;
  if (delayS < 0 || lengthM < 0) throw new SpectrumError('outside-domain', '物理长度与群延时须非负。');
  const phaseTurns = kind === 'phase' ? scalar(ctx,'phase','deg') / 360 : fiber ? -scalar(ctx,'carrierPhase','deg') / 360 : 0;
  const gain = route.gainDb ? opticalResponse(ctx,'dB',route.gainDb) : () => 0;
  const loss = route.insertionLossDb ? opticalResponse(ctx,'dB',route.insertionLossDb) : () => 0;
  const fields = input(ctx,'OPT_IN').map(field => {
    const lines = field.lines.map(opticalLineAtReference(field)).map(line => {
      const absoluteHz = field.carrierHz + line.frequencyHz;
      const magnitude = lossFactor(loss(absoluteHz) - gain(absoluteHz));
      const detuning = fiber ? (field.carrierHz - f0) + line.frequencyHz : line.frequencyHz;
      const carrierTurns = kind === 'delay' ? -(field.carrierHz * delayS) % 1 : 0;
      const turns = phaseTurns + carrierTurns - (detuning * delayS) % 1 - (Math.PI * beta2L * detuning ** 2) % 1;
      return { ...line, amplitude: multiply(line.amplitude, multiply({ re: magnitude, im: 0 }, phasor(turns))) };
    });
    return { ...field, frequencyBasis: 'optical-grid' as const, lines };
  });
  return output(ctx, 'OPT_OUT', fields);
}

function ringOutputs(ctx: Context) {
  const ring = readRing(ctx.instance);
  const outputs = new Map<string, OpticalField[]>([['THROUGH', []], ...(ring.dual ? [['DROP', []] as [string, OpticalField[]]] : [])]);
  for (const port of ring.dual ? ['IN','ADD'] : ['IN']) {
    for (const field of input(ctx,port)) {
      const lines = field.lines.map(opticalLineAtReference(field)).map(line => ({
        line, response: ringResponse(ring, ((field.carrierHz - ring.referenceHz) + line.frequencyHz) / 1e9),
      }));
      for (const [id,fields] of outputs) {
        const coefficient = id === 'THROUGH' ? (port === 'IN' ? 'through' : 'drop') : (port === 'IN' ? 'drop' : 'addThrough');
        fields.push({ ...field, frequencyBasis: 'optical-grid', lines: lines.map(({ line, response }) =>
          ({ ...line, amplitude: multiply(line.amplitude, response[coefficient]) })) });
      }
    }
  }
  return new Map([...outputs].map(([id,fields]) => [id, combinedOutput(ctx,id,fields)]));
}

const opticalIn = (id: string, optional = false): SpectrumPort => ({ id, type: 'OPTICAL', role: 'in', ...(optional && { optionalZero: zero }) });
const opticalOut = (id: string): SpectrumPort => ({ id, type: 'OPTICAL', role: 'out' });
const oneOutput = (id: string, value: DeviceSignal) => new Map([[id, value]]);
function model(kind: FieldModelId, ports: SpectrumDeviceModel['ports'], evaluate: SpectrumDeviceModel['evaluate']): SpectrumDeviceModel {
  return { id: kind, version: '1', matches: ({ definition }, sources) => definition.kind === 'component' && definition.fieldModel === kind && !sources.size,
    ports, evaluate };
}

export const coherentDevices: SpectrumDeviceModel[] = [
  ...(['ring-all-pass','ring-add-drop'] as const).map(kind => ({
    ...model(kind, () => ringPortRoles(kind === 'ring-add-drop').map(p =>
      p.role === 'in' ? opticalIn(p.id, kind === 'ring-add-drop') : opticalOut(p.id)), ringOutputs), internalFeedback: 'analytic' as const,
  })),
  model('cw', () => [opticalOut('OPT_OUT')], ctx => oneOutput('OPT_OUT', source(ctx))),
  model('rf-tones', () => [{ id: 'RF_OUT', type: 'RF', role: 'out' }], ctx => oneOutput('RF_OUT', rfSource(ctx))),
  model('rf-divider', () => [{ id: 'RF_IN', type: 'RF', role: 'in' }, { id: 'RF_A', type: 'RF', role: 'out' },
    { id: 'RF_B', type: 'RF', role: 'out' }], ctx => {
    const rf = ctx.inputs.get('RF_IN');
    if (rf?.type !== 'RF' || !rf.lines) throw new SpectrumError('missing', '缺少 RF 输入。');
    const lines = rf.lines.map(l => ({ ...l, amplitude: multiply(l.amplitude, { re: Math.SQRT1_2, im: 0 }) }));
    return new Map(['RF_A','RF_B'].map(id => [id, { ...rf, reference: { ...rf.reference, plane: [...ctx.instance.instancePath,id].join('/') }, lines }]));
  }),
  model('splitter', ({ definition }) => {
    const route = definition.kind === 'component' && definition.transfers?.find(t => t.kind === 'splitter');
    if (!route) throw new SpectrumError('missing', '缺少分光器端口定义。');
    return [opticalIn(route.fromPortId), opticalOut(route.toPortId), opticalOut(route.secondPortId)];
  }, ctx => scatter(ctx,true)),
  model('coupler', () => [opticalIn('IN_A',true), opticalIn('IN_B',true), opticalOut('OUT_A'), opticalOut('OUT_B')], ctx => scatter(ctx,false)),
  ...(['phase','delay','attenuator','fiber'] as const).map(kind => model(kind, () => [opticalIn('OPT_IN'), opticalOut('OPT_OUT')],
    ctx => oneOutput('OPT_OUT',propagate(ctx,kind)))),
];
