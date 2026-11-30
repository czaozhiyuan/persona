import type { NumericUnit } from '../../model/v1/parameters';
import type { ResolvedInstance } from './hierarchy';
import { finite, SpectrumError, type Complex } from './discrete-fourier';
import { simulationConstants } from './simulation-physics';

export const isRing = (kind?: string) => kind === 'ring-all-pass' || kind === 'ring-add-drop';
const problem = (message: string) => new SpectrumError('outside-domain', message);

export function readRing(instance: ResolvedInstance) {
  const definition = instance.definition;
  if (definition.kind !== 'component' || !isRing(definition.fieldModel)) throw new SpectrumError('unsupported', '请选择微环器件。');
  const dual = definition.fieldModel === 'ring-add-drop';
  const derived = new Set(['q', 'loadedq', 'linewidth', 'linewidthghz', 'roundtripdelay', 'roundtripdelayps', 'resonancehz', 'resonanceghz']);
  for (const p of definition.parameters ?? []) {
    if (derived.has(p.id.toLowerCase()) || (!dual && p.id === 'r2')) throw problem('微环主参数冲突或重复定义派生量：' + p.id);
  }
  function value(id: string, unit: NumericUnit) {
    const p = definition.parameters?.find(p => p.id === id);
    const v = instance.parameters.get(id)?.value;
    if (!p || v === undefined) throw new SpectrumError('missing', '缺少微环参数 ' + id);
    if (p.kind !== 'numeric' || p.unit !== unit || typeof v === 'string' || v.kind !== 'fixed')
      throw problem('微环参数 ' + id + ' 需要标量 ' + unit);
    return finite(v.value);
  }
  const wavelength = value('wavelength', 'nm'), fsrGHz = value('fsr', 'GHz'), tuningGHz = value('tuning', 'GHz');
  if (wavelength <= 0 || fsrGHz <= 0) throw problem('参考谐振波长和 FSR 必须为正。');
  function ratio(id: string) {
    const v = value(id, 'ratio');
    if (v < 0 || v > 1) throw problem('微环场系数 ' + id + ' 须在 [0, 1] 内。');
    return v;
  }
  const referenceHz = finite(simulationConstants.speedOfLightMPerS / (wavelength * 1e-9));
  const resonanceHz = finite(referenceHz + tuningGHz * 1e9);
  if (resonanceHz <= 0) throw problem('调谐后的谐振频率必须为正。');
  const r1 = ratio('r1'), r2 = dual ? ratio('r2') : 1, a = ratio('a');
  const loop = a * r1 * r2;
  // Evaluate 1 - a*r1*r2 without cancellation in a high-finesse cavity.
  const gap = (1 - a) + a * (1 - r1) + a * r1 * (1 - r2);
  const half = gap / (2 * Math.sqrt(loop));
  const linewidthGHz = gap > 0 && half <= 1 && (r1 < 1 || r2 < 1) ? (2 / Math.PI) * fsrGHz * Math.asin(half) : undefined;
  return {
    dual, a, r1, r2, loop, gap, fsrGHz, referenceHz, resonanceHz, tuningGHz, linewidthGHz,
    loadedQ: linewidthGHz ? resonanceHz / (linewidthGHz * 1e9) : undefined
  };
}
export type Ring = ReturnType<typeof readRing>;

/** Offset is relative to the untuned reference. Symmetric half-roundtrips retain the alternating drop phase. */
export function ringResponse(ring: Ring, offsetGHz: number) {
  const { a, r1, r2, loop, gap, fsrGHz, tuningGHz } = ring;
  const cycles = finite((offsetGHz - tuningGHz) / fsrGHz);
  if (Math.abs(cycles) > 2 || ring.referenceHz + offsetGHz * 1e9 <= 0) throw problem('固定 FSR 模型适用于调谐中心 ±2 FSR 内的正光频率。');
  const one: Complex = { re: 1, im: 0 }, zero: Complex = { re: 0, im: 0 };
  if (r1 === 1 && r2 === 1) return { through: one, drop: zero, addThrough: one };
  const order = Math.round(cycles), halfAngle = Math.PI * (cycles - order);
  const sin = Math.sin(halfAngle), cos = Math.cos(halfAngle);
  const versine = 2 * sin * sin, sine = 2 * sin * cos;
  const re = gap + loop * versine, im = loop * sine;
  const denominator = re * re + im * im;
  function divide(x: number, y: number): Complex {
    return { re: (x * re + y * im) / denominator, im: (y * re - x * im) / denominator };
  }
  function direct(self: number, other: number) {
    if (self === 1) return one;
    const onResonance = a < 0.5 ? self - a * other : (self - other) + other * (1 - a);
    return divide(onResonance + a * other * versine, a * other * sine);
  }
  const k = -Math.sqrt((1 - r1) * (1 + r1) * (1 - r2) * (1 + r2) * a) * (order % 2 ? -1 : 1);
  return { through: direct(r1, r2), addThrough: direct(r2, r1), drop: divide(k * cos, -k * sin) };
}

/** Resolve three adjacent orders, keeping the sample count bounded even for sub-MHz linewidths. */
export function ringScanOffsets(ring: Ring, samplesPerWidth = 16) {
  if (!Number.isInteger(samplesPerWidth) || samplesPerWidth < 8 || samplesPerWidth > 64)
    throw problem('线宽采样密度须为 8–64 点。');
  const { tuningGHz, fsrGHz, linewidthGHz } = ring;
  const offsets = new Set<number>();
  for (const order of [-1, 0, 1]) {
    const center = tuningGHz + order * fsrGHz;
    for (let i = -16; i <= 16; i++) offsets.add(center + fsrGHz * i / 32);
    if (linewidthGHz) {
      if (center + linewidthGHz / samplesPerWidth === center || center - linewidthGHz / samplesPerWidth === center)
        throw problem('该频偏下数值精度不足以分辨线宽，请缩小频偏或增大耦合。');
      for (let i = -4 * samplesPerWidth; i <= 4 * samplesPerWidth; i++) {
        const delta = i * linewidthGHz / samplesPerWidth;
        if (Math.abs(delta) < fsrGHz / 2) offsets.add(center + delta);
      }
      for (let wing = 4 * linewidthGHz; wing < fsrGHz / 2; wing *= Math.SQRT2) {
        offsets.add(center - wing);
        offsets.add(center + wing);
      }
    }
  }
  return [...offsets].filter(x => ring.referenceHz + x * 1e9 > 0).sort((a, b) => a - b);
}
