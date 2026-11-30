import { autocorrelateLines, canonicalHz, finite, mergeLines, multiply, SpectrumError, spectrumResult, squaredMagnitude } from './discrete-fourier';
import type { SpectrumLine } from './discrete-fourier';
import { simulationFailure, simulationValue } from './simulation-physics';
import type { SimulationReference, SimulationResult } from './simulation-physics';

export type OpticalField = {
  carrierHz: number; polarization: string; coherenceId?: string; lines: readonly SpectrumLine[];
  frequencyBasis?: 'optical-grid';
};
export type OpticalSignal = { reference: SimulationReference; fields?: readonly OpticalField[] };
export type RfSignal = { reference: { plane: string; impedanceOhm: number }; lines?: readonly SpectrumLine[]; phaseModel?: string };

function carrier(value: number) {
  if (finite(value) <= 0) throw new SpectrumError('outside-domain', '参考光载频须为正。');
  return value;
}

/** Resolve each term on the physical optical grid before coherent sums, order cuts or carrier changes. */
export function opticalLineAtReference(field: OpticalField, targetHz = field.carrierHz) {
  if (!field.polarization || field.coherenceId === '') throw new SpectrumError('missing', '需要偏振基标识及有效的相干参考标识。');
  const from = carrier(field.carrierHz), target = carrier(targetHz);
  const sourceOrigin = Math.trunc(from), targetOrigin = Math.trunc(target);
  const targetFraction = target - targetOrigin;
  return (line: SpectrumLine) => {
    const raw = line.rawHz ?? line.frequencyHz;
    const local = canonicalHz((field.frequencyBasis || line.frequencyBasis ? line.frequencyHz : raw) + (from - sourceOrigin), 'optical');
    const bin = canonicalHz(local + (sourceOrigin - targetOrigin));
    const frequencyHz = bin - targetFraction;
    if (frequencyHz + targetFraction !== bin) throw new SpectrumError('outside-domain', '该参考载频下的双精度频偏无法保留光谱格点。');
    return { frequencyHz, rawHz: finite(raw + (from - target)) || 0, frequencyBasis: 'optical-grid' as const, amplitude: line.amplitude };
  };
}

function groupedFields(fields: OpticalSignal['fields'], carrierHz = fields?.[0]?.carrierHz): OpticalField[] {
  if (!fields) throw new SpectrumError('missing', '缺少光场输入。');
  if (carrierHz === undefined) return [];
  carrier(carrierHz);
  const groups = new Map<string, { polarization: string; coherenceId?: string; lines: SpectrumLine[] }>();
  for (const [index, field] of fields.entries()) {
    const realize = opticalLineAtReference(field, carrierHz);
    // An undeclared phase is local to this field, even when carrier and polarization coincide.
    const key = JSON.stringify([field.polarization, field.coherenceId ?? index]);
    let group = groups.get(key);
    if (!group) {
      group = { polarization: field.polarization, ...(field.coherenceId && { coherenceId: field.coherenceId }), lines: [] };
      groups.set(key, group);
    }
    for (const line of field.lines) group.lines.push(realize(line));
  }
  return [...groups.values()].map(group => ({ ...group, carrierHz, frequencyBasis: 'optical-grid' as const,
    lines: mergeLines(group.lines) }))
    .filter(group => group.lines.length);
}

/** Modes may be propagated separately; each returned line amplitude is in sqrt(W). */
export function combineOpticalFields(signal: OpticalSignal, carrierHz: number) {
  return spectrumResult(() => {
    const reference = opticalReference(signal.reference);
    return { reference, unit: '√W' as const, method: 'coherent-mode-sum', fields: groupedFields(signal.fields, carrierHz) };
  });
}

function opticalReference(reference: SimulationReference) {
  if (reference.impedanceOhm !== undefined && finite(reference.impedanceOhm) <= 0) {
    throw new SpectrumError('outside-domain', '参考阻抗须为正。');
  }
  return reference;
}

/** Ensemble-average power: sum powers across mutually unknown phases and orthogonal modes. */
export function opticalMeanPower(signal: OpticalSignal): SimulationResult<'W'> {
  const meta = { reference: signal.reference, unit: 'W' as const, method: 'mean-optical-mode-power' };
  const result = spectrumResult(() => {
    const groups = groupedFields(signal.fields);
    let power = 0;
    for (const group of groups) for (const line of group.lines) power += squaredMagnitude(line.amplitude);
    return power;
  });
  return result.status === 'ok' ? simulationValue(meta, result.value) : simulationFailure(meta, result.status, result.reason);
}

/** Each coherent mode contributes its intensity spectrum; orthogonal modes add at the same electrical frequency. */
export function sumModeBeats(modes: readonly (OpticalField & { responsivity?: number })[], maxProducts = 1_000_000) {
  const seen = new Set<string>(), beats: SpectrumLine[] = [];
  for (const mode of modes) {
    if (seen.has(mode.polarization)) throw new SpectrumError('unsupported', '同偏振的多个光场没有共同相位参考，无法确定干涉频谱。');
    seen.add(mode.polarization);
    const lines = autocorrelateLines(mode.lines, maxProducts);
    maxProducts -= mode.lines.length ** 2;
    for (const line of lines) beats.push(mode.responsivity === undefined ? line :
      { ...line, amplitude: multiply(line.amplitude,{re:mode.responsivity,im:0}) });
  }
  return mergeLines(beats);
}

/** Intensity Fourier coefficients in W at the optical reference plane, before receiver responsivity. */
export function opticalBeatSpectrum(signal: OpticalSignal, maxProducts = 1_000_000) {
  return spectrumResult(() => {
    const reference = opticalReference(signal.reference);
    const groups = groupedFields(signal.fields);
    return { reference, unit: 'W' as const, method: 'intensity-autocorrelation', lines: sumModeBeats(groups,maxProducts) };
  });
}

/** Fourier coefficients are in loaded volts. Real signals require conjugate signed pairs. */
export function rfStatistics(signal: RfSignal) {
  return spectrumResult(() => {
    const resistance = finite(signal.reference.impedanceOhm);
    if (resistance <= 0) throw new SpectrumError('outside-domain', 'RF 负载阻抗须为正。');
    if (!signal.lines) throw new SpectrumError('missing', '缺少 RF 频谱输入。');
    const lines = mergeLines(signal.lines);
    const pairs = new Map(lines.map(l => [l.frequencyHz, l.amplitude]));
    const dc = pairs.get(0) ?? { re: 0, im: 0 };
    if (Math.abs(dc.im) > 1e-12 * Math.abs(dc.re)) throw new SpectrumError('outside-domain', '实 RF 信号的直流分量须为实数。');
    const tones: { frequencyHz: number; peakV: number; powerW: number }[] = [];
    let totalPowerW = finite(dc.re ** 2 / resistance);
    for (const { frequencyHz, amplitude } of lines) {
      if (frequencyHz === 0) continue;
      const other = pairs.get(-frequencyHz);
      if (!other || Math.hypot(amplitude.re - other.re, amplitude.im + other.im) > 1e-12 * Math.hypot(amplitude.re, amplitude.im)) {
        throw new SpectrumError('outside-domain', '实 RF 信号的正负频率系数须互为共轭。');
      }
      if (frequencyHz < 0) continue;
      const peakV = finite(2 * Math.hypot(amplitude.re, amplitude.im));
      const powerW = finite(2 * squaredMagnitude(amplitude) / resistance);
      tones.push({ frequencyHz, peakV, powerW });
      totalPowerW = finite(totalPowerW + powerW);
    }
    return { reference: { ...signal.reference, powerBasis: 'total' as const }, method: 'two-sided-loaded-fourier',
      dcV: dc.re, rmsV: finite(Math.sqrt(totalPowerW) * Math.sqrt(resistance)), totalPowerW, tones };
  });
}
