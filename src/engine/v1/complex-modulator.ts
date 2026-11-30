import type { NumericUnit } from '../../model/v1/parameters';
import { opticalResponse, phasor, quantity } from './coherent-devices';
import { convolveLines, conjugate, finite, mergeLines, multiply, SpectrumError, type Complex, type SpectrumLine } from './discrete-fourier';
import { opticalLineAtReference, rfStatistics } from './signal-spectrum';
import { resolveEmpiricalValue } from './empirical-value';
import type { ResolvedInstance } from './hierarchy';
import type { Transfer } from '../../model/v1/device';
import { mzmBias } from './modulator-working-point';
import { limitOpticalSidebands } from './spectrum-limits';
import type { DeviceEvaluation, DeviceSignal, SpectrumDeviceModel, SpectrumPort } from './spectrum-device';

const dc = (re: number): SpectrumLine => ({ frequencyHz: 0, amplitude: { re, im: 0 } });
const scale = (lines: readonly SpectrumLine[], factor: Complex) =>
  lines.map(l => ({ ...l, amplitude: multiply(l.amplitude, factor) }));
const ref = (parameterId: string) => ({ kind: 'parameter' as const, parameterId });
const value = (ctx: DeviceEvaluation, id: string, unit: NumericUnit, hz?: number) =>
  quantity(ctx, unit, ref(id), undefined, hz === undefined ? undefined : hz / 1e9);
const length = (a: Complex) => Math.hypot(a.re, a.im);
type Product = (left: SpectrumLine[], right: SpectrumLine[]) => SpectrumLine[];

function rfPort(id: string, instance: ResolvedInstance): SpectrumPort {
  const r = resolveEmpiricalValue('ohm', ref(id === 'RF_IN' ? 'impedance' : 'impedance' + id.slice(2)), {}, instance);
  if (r.availability !== 'available') throw new SpectrumError(r.failure ?? 'missing', r.reason, id);
  if (r.value <= 0) throw new SpectrumError('outside-domain', 'RF 端口需要正的参考阻抗。', id);
  return { id, type: 'RF', role: 'in', optionalZero: { type: 'RF', reference: { plane: '悬空 RF 的理想零电压', impedanceOhm: r.value }, lines: [] } };
}
function arm(ctx: DeviceEvaluation, id: string, index: number, driveScale: number, biasDeg: number,
  weight: number, order: number, product: Product, primaryVpi: Extract<Transfer, { kind: 'eo' }>['vPi']) {
  const rf = ctx.inputs.get(id);
  if (rf?.type !== 'RF' || !rf.lines) throw new SpectrumError('missing', '缺少 RF 输入。', id);
  if (ctx.connectedInputs?.has(id) && rf.reference.impedanceOhm !== value(ctx, id === 'RF_IN' ? 'impedance' : 'impedance' + index, 'ohm'))
    throw new SpectrumError('outside-domain', '输入波形的加载参考阻抗与电极端口不一致。', id);
  const vPi = index === 2 && ctx.instance.parameters.has('vPi2') ? ref('vPi2') : primaryVpi;
  const ac: SpectrumLine[] = [];
  let staticTurns = biasDeg / 360, depthBound = 0;
  for (const { frequencyHz, amplitude } of mergeLines(rf.lines)) {
    if (frequencyHz < 0) continue;
    const halfWave = quantity(ctx, 'V', vPi, undefined, frequencyHz / 1e9);
    if (halfWave <= 0) throw new SpectrumError('outside-domain', '电驱音调的单臂 Vπ 须大于零。', id);
    const response = 10 ** (value(ctx, 'response' + index, 'dB', frequencyHz) / 20);
    const angle = value(ctx, 'phase' + index, 'deg', frequencyHz);
    const k = finite(Math.PI * driveScale * response / halfWave);
    if (frequencyHz === 0) {
      if (angle % 180 !== 0) throw new SpectrumError('outside-domain', '实电压的直流响应须为实数。', id);
      staticTurns += k * amplitude.re * phasor(angle / 360).re / (2 * Math.PI);
    } else {
      const coefficient = multiply(multiply(amplitude, phasor(angle / 360)), { re: k, im: 0 });
      ac.push({ frequencyHz, amplitude: coefficient }, { frequencyHz: -frequencyHz, amplitude: conjugate(coefficient) });
      depthBound += 2 * length(coefficient);
    }
  }
  let term = [dc(1)], sum = term;
  // The real phase x(t) is bounded by the sum of tone peaks. Taylor's integral
  // remainder for exp(i*x) is at most M^(N+1)/(N+1)! uniformly in time.
  let remainder = depthBound;
  for (let n = 1; n <= order && ac.length; n++) {
    term = scale(product(term, ac), { re: 0, im: 1 / n });
    sum = mergeLines([...sum, ...term]);
    remainder *= depthBound / (n + 1);
  }
  const error = depthBound === 0 ? 0 : finite(remainder + 8 * Number.EPSILON * (order + 1) * Math.exp(depthBound));
  return { lines: scale(sum, multiply(phasor(staticTurns), { re: weight, im: 0 })), error: weight * error };
}

function evaluate(ctx: DeviceEvaluation, pm: boolean) {
  const light = ctx.inputs.get(pm ? 'OPT_IN' : 'LASER_IN');
  if (light?.type !== 'OPTICAL' || !light.fields) throw new SpectrumError('missing', '缺少输入光场。');
  const order = value(ctx, 'sidebandOrder', 'ratio'), maxLines = value(ctx, 'fieldLines', 'ratio');
  const halfWidth = value(ctx, 'fieldBandwidth', 'GHz') * 1e9, target = value(ctx, 'fieldError', 'W');
  if (!Number.isSafeInteger(order) || order < 0 || order > 128 || !Number.isSafeInteger(maxLines) || maxLines < 1 || halfWidth < 0 || target < 0)
    throw new SpectrumError('outside-domain', '调制展开阶数须为 0–128 的整数，线数为正整数，带宽与误差目标须非负。');
  let remaining = 1_000_000;
  const product: Product = (a, b) => {
    const result = convolveLines(a, b, remaining);
    remaining -= a.length * b.length;
    return result;
  };
  const mode = pm ? '单臂' : ctx.instance.parameters.get('driveMode')?.value;
  if (mode !== '单臂' && mode !== '差分推挽' && mode !== '双臂独立') throw new SpectrumError('missing', '请选择 MZM 驱动方式。');
  const dual = mode === '双臂独立', push = mode === '差分推挽';
  for (const pin of ctx.connectedInputs ?? []) {
    if (dual ? pin === 'RF_IN' : pin === 'RF1' || pin === 'RF2') throw new SpectrumError('outside-domain', '接线与所选驱动方式冲突：' + pin, pin);
  }
  const definition = ctx.instance.definition;
  const route = definition.kind === 'component' ? definition.transfers?.find(t => t.kind === 'eo' && t.fromPortId === 'RF_IN' &&
    t.supplyPortId === 'LASER_IN' && t.toPortId === 'OPT_OUT') : undefined;
  if (!pm && route?.kind !== 'eo') throw new SpectrumError('missing', 'MZM 需要声明 RF_IN、LASER_IN 到 OPT_OUT 的 EO 传输。');
  const eo = route?.kind === 'eo' ? route : undefined;
  const staticBias = eo && mzmBias(eo, ctx.instance).bias;
  if (staticBias?.availability === 'unavailable') throw new SpectrumError(staticBias.failure ?? 'missing', staticBias.reason);
  const bias = staticBias?.value ?? value(ctx, 'biasDeg', 'deg'), common = pm ? 0 : value(ctx, 'commonBias', 'deg');
  const primaryVpi = eo ? eo.vPi : ref('vPi');
  const er = ctx.instance.parameters.has('extinction') ? value(ctx, 'extinction', 'dB') : undefined;
  if (er !== undefined && er < 0) throw new SpectrumError('outside-domain', '消光比须非负。');
  const imbalance = er === undefined ? 0 : 10 ** (-er / 20), w = pm ? 1 : (1 + imbalance) / 2;
  const a = arm(ctx, dual ? 'RF1' : 'RF_IN', 1, push ? .5 : 1, common + bias, w, order, product, primaryVpi);
  const b = pm ? { lines: [], error: 0 } : mode === '单臂'
    ? { lines: scale([dc(1 - w)], phasor(common / 360)), error: 0 }
    : arm(ctx, dual ? 'RF2' : 'RF_IN', 2, push ? -.5 : 1, common, 1 - w, order, product, primaryVpi);
  const transfer = mergeLines([...a.lines, ...b.lines]);
  const loss = opticalResponse(ctx, 'dB', eo ? eo.insertionLossDb : ref('intrinsicLoss'));
  let errorNorm = 0, usedLines = 0;
  const fields = light.fields.map(field => {
    const incoming = mergeLines(field.lines.map(opticalLineAtReference(field))).map(l => {
      const il = loss(field.carrierHz + l.frequencyHz);
      if (il < 0) throw new SpectrumError('outside-domain', '无源调制器插损须非负。');
      return { ...l, amplitude: multiply(l.amplitude, { re: 10 ** (-il / 20), im: 0 }) };
    });
    const norm = incoming.reduce((sum, l) => sum + length(l.amplitude), 0);
    const lines = product(incoming, transfer).map(l => ({ ...l, order: 0 }));
    const limited = limitOpticalSidebands({ ...field, frequencyBasis: 'optical-grid', lines },
      { maxOrder: order, maxAbsOffsetHz: halfWidth, maxLines, absoluteErrorPowerW: target }, ((a.error + b.error) * norm) ** 2);
    if (limited.status !== 'ok') throw new SpectrumError(limited.status, limited.reason, 'OPT_OUT');
    errorNorm += Math.sqrt(limited.value.errorBoundW!);
    usedLines += limited.value.lines.length;
    if (usedLines > 100_000) throw new SpectrumError('numerical-failure', '调制器输出谱线超过运算预算。', 'OPT_OUT');
    return { ...field, frequencyBasis: 'optical-grid' as const, lines: limited.value.lines };
  });
  if (errorNorm ** 2 > target) throw new SpectrumError('numerical-failure',
    '调制频谱未收敛：场残差功率上界 ' + (errorNorm ** 2) + ' W，目标 ' + target + ' W。请增加阶数、内部半带宽或线数。', 'OPT_OUT');
  const ports = (dual ? ['RF1', 'RF2'] : ['RF_IN']).map(id => {
    const signal = ctx.inputs.get(id);
    if (signal?.type !== 'RF') throw new SpectrumError('missing', '缺少 RF 输入。', id);
    const stats = rfStatistics(signal);
    if (stats.status !== 'ok') throw new SpectrumError(stats.status, stats.reason, id);
    return { id, impedanceOhm: signal.reference.impedanceOhm, powerW: stats.value.totalPowerW };
  });
  ctx.reportDrive?.({ ports, totalPowerW: finite(ports.reduce((sum, p) => sum + p.powerW, 0)) });
  return new Map<string, DeviceSignal>([['OPT_OUT', { type: 'OPTICAL', reference: { plane: [...ctx.instance.instancePath, 'OPT_OUT'].join('/') }, fields }]]);
}

export const modulatorModels: SpectrumDeviceModel[] = (['mzm', 'pm'] as const).map(id => ({
  id, version: '1', matches: ({ definition }) => definition.kind === 'component' && definition.fieldModel === id,
  ports: instance => [{ id: id === 'pm' ? 'OPT_IN' : 'LASER_IN', type: 'OPTICAL', role: 'in' }, rfPort('RF_IN', instance),
  ...(id === 'mzm' ? [rfPort('RF1', instance), rfPort('RF2', instance)] : []), { id: 'OPT_OUT', type: 'OPTICAL', role: 'out' }],
  evaluate: ctx => evaluate(ctx, id === 'pm'),
}));
