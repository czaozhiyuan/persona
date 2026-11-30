import type { AnalysisConfiguration, SpectrumSettings } from '../../model/v1/analysis';
import type { EndpointRef } from '../../model/v1/types';
import type { AnalysisModel } from './analysis-model';
import { budgetValue, logZero, unavailable } from './budget-metric';
import { canonicalHz, frequencyStepHz, squaredMagnitude, SpectrumError } from './discrete-fourier';
import { combineOpticalFields, type OpticalSignal } from './signal-spectrum';
import { signalPortKey } from './signal-graph';
import { runSpectrumGraph } from './spectrum-run';
import type { SpectrumRun } from './spectrum-device';

export const portAnalysisId = 'port-spectrum';
export const defaultSpectrum: SpectrumSettings = {
  view: 'fixed',
  coordinate: 'offset',
  targetGHz: 10,
  bandEndGHz: 20,
  sidebandGHz: 10,
  referenceBasis: 'tone',
  referenceGHz: 10,
  samples: 256,
};
export const portMetrics = [
  ['rf-target', '目标 RF 谱线功率', 'dBm', 'RF', '单边加载功率，目标频率匹配已实现的 Fourier 格点'],
  ['rf-band', 'RF 频带功率', 'dBm', 'RF', '闭区间内各正频率谱线的加载功率之和；包含零时计入 DC'],
  ['rf-gain', '变频增益', 'dB', 'RF', '目标 RF 谱线功率 / 指定参考端口每音或总加载功率'],
  ['pd-dc', 'PD 平均光电流', 'A', 'RF', '来自实际探测器的平方律 DC'],
  ['optical-target', '目标光边带功率', 'dBm', 'OPTICAL', '目标光频率处各模式平均功率之和'],
  ['carrier-suppression', '载波抑制', 'dB', 'OPTICAL', '目标边带功率 / 参考载波功率'],
  ['side-suppression', '非目标边带抑制', 'dB', 'OPTICAL', '目标边带功率 / 最强非目标边带功率（排除载波和目标）'],
] as const;

type Settings = Pick<AnalysisConfiguration, 'observations' | 'spectrum'>;
export function portRequest(config: Settings, withWaveform = false) {
  const s = config.spectrum ?? defaultSpectrum;
  const refs = config.observations.flatMap((o) => (o.target.endpoint ? [o.target.endpoint] : []));
  if (s.reference) refs.push(s.reference);
  return {
    sources: [],
    observations: [...new Map(refs.map((ref) => [signalPortKey(ref), ref])).values()],
    ...(withWaveform && {
      waveform: { sampleCount: s.samples, ...(s.waveformMaxGHz !== undefined && { maxHz: s.waveformMaxGHz * 1e9 }) },
    }),
  };
}
export function opticalModes(signal: OpticalSignal, settings: SpectrumSettings) {
  const carrier = settings.carrierTHz === undefined ? signal.fields?.[0]?.carrierHz : settings.carrierTHz * 1e12;
  if (carrier === undefined && signal.fields?.length === 0) return { carrier: undefined, fields: [] };
  if (!carrier || !Number.isFinite(carrier) || carrier <= 0)
    throw new SpectrumError('outside-domain', '需要正的参考载频。');
  const groups = combineOpticalFields(signal, carrier);
  if (groups.status !== 'ok') throw new SpectrumError(groups.status, groups.reason);
  return { carrier, fields: groups.value.fields };
}
function opticalPowers(signal: OpticalSignal, settings: SpectrumSettings) {
  const { carrier, fields } = opticalModes(signal, settings);
  // Lines on the realized optical grid retain the fractional carrier displacement.
  const fraction = carrier === undefined ? 0 : carrier - Math.trunc(carrier);
  const powers = new Map<number, number>();
  for (const f of fields)
    for (const l of f.lines) {
      const key = canonicalHz(l.frequencyHz + fraction, 'optical');
      powers.set(key, (powers.get(key) ?? 0) + squaredMagnitude(l.amplitude));
    }
  return { powers, key: (offsetGHz: number) => canonicalHz(offsetGHz * 1e9 + fraction, 'optical') };
}
const dbPower = (w: number) => (w === 0 ? logZero('dBm') : budgetValue('dBm', 30 + 10 * Math.log10(w)));
function ratio(n: number, d: number) {
  if (!d) return unavailable('dB', '参考分母为零，功率比无有限定义。', 'outside-domain');
  return n === 0 ? logZero('dB') : budgetValue('dB', 10 * (Math.log10(n) - Math.log10(d)));
}
export function readPortMetric(run: SpectrumRun, s: SpectrumSettings, id: string, endpoint: EndpointRef) {
  const find = (ref: EndpointRef) => run.observations.find((o) => signalPortKey(o.endpoint) === signalPortKey(ref));
  const value = find(endpoint);
  const unit = portMetrics.find((metric) => metric[0] === id)?.[2] ?? 'W';
  if (id === 'pd-dc') {
    const reading =
      value?.detection ?? run.detections?.find((d) => signalPortKey(d.endpoint) === signalPortKey(endpoint))?.reading;
    if (reading) return reading.meanCurrentA;
  }
  const missing = (ref: EndpointRef) => {
    const d = run.diagnostics.find(
      (d) => d.portId === ref.portId && signalPortKey({ ...d, portId: d.portId }) === signalPortKey(ref)
    );
    return unavailable(
      unit,
      d?.reason ?? '观察端口没有有效结果：' + [...ref.instancePath, ref.portId].join('/'),
      d?.status ?? 'missing'
    );
  };
  if (!value) return missing(endpoint);
  try {
    if (value.signal.type === 'OPTICAL') {
      const { powers, key } = opticalPowers(value.signal, s);
      const target = key(s.sidebandGHz),
        carrier = key(0),
        side = powers.get(target) ?? 0;
      if (id === 'optical-target') return dbPower(side);
      if (target === carrier) return unavailable('dB', '目标边带须与载波分开。', 'outside-domain');
      if (id === 'carrier-suppression') return ratio(side, powers.get(carrier) ?? 0);
      if (id === 'side-suppression') {
        let largest = 0;
        for (const [f, p] of powers) if (f !== carrier && f !== target) largest = Math.max(largest, p);
        return ratio(side, largest);
      }
    }
    if (id === 'pd-dc') return value.detection?.meanCurrentA ?? unavailable('A', '该端口没有对应的 PD 本征直流读数。');
    const rf = value.rfPower;
    if (!rf) return unavailable(unit, '需要可观测的 RF 加载端口。', 'unsupported');
    const tone = (r: typeof rf, ghz: number) => {
      if (ghz < 0) throw new SpectrumError('outside-domain', '目标 RF 频率须非负。');
      const f = canonicalHz(ghz * 1e9);
      return f === 0 ? r.dcV ** 2 / r.reference.impedanceOhm : (r.tones.find((t) => t.frequencyHz === f)?.powerW ?? 0);
    };
    if (id === 'rf-target') return dbPower(tone(rf, s.targetGHz));
    if (id === 'rf-band') {
      if (s.targetGHz < 0 || s.bandEndGHz < s.targetGHz)
        throw new SpectrumError('outside-domain', 'RF 频带须满足 0 ≤ 起点 ≤ 终点。');
      return dbPower(
        rf.tones
          .filter((t) => t.frequencyHz >= s.targetGHz * 1e9 && t.frequencyHz <= s.bandEndGHz * 1e9)
          .reduce((total, t) => total + t.powerW, s.targetGHz === 0 ? tone(rf, 0) : 0)
      );
    }
    if (id === 'rf-gain') {
      if (!s.reference) return unavailable('dB', '请选择变频增益的 RF 输入参考。');
      const input = find(s.reference);
      if (!input) return missing(s.reference);
      if (!input.rfPower) return unavailable('dB', '参考端口须为加载 RF 信号。', 'unsupported');
      return ratio(
        tone(rf, s.targetGHz),
        s.referenceBasis === 'total' ? input.rfPower.totalPowerW : tone(input.rfPower, s.referenceGHz)
      );
    }
    return unavailable(unit, '指标与所选端口不匹配。', 'unsupported');
  } catch (e) {
    return unavailable(
      unit,
      e instanceof Error ? e.message : String(e),
      e instanceof SpectrumError ? e.status : 'numerical-failure'
    );
  }
}
export const preparePortReading: AnalysisModel['prepare'] = (project, _excitation, settings) => {
  let run = settings.fieldRun;
  return (metricId, target) => {
    if (target.kind !== 'port') return unavailable('W', '请选择端口。');
    const s = settings.spectrum ?? defaultSpectrum;
    run ??= runSpectrumGraph(
      project,
      portRequest({ spectrum: s, observations: settings.observations ?? [{ metricId, target }] })
    );
    return readPortMetric(run, s, metricId, target.endpoint);
  };
};
export const lineConvention = '确定性离散谱线，格点 ' + frequencyStepHz + ' Hz；精确零显示为 −∞ dBm。';
