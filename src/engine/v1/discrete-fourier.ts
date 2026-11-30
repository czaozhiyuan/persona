import type { SimulationFailureStatus } from './simulation-physics';

export type Complex = { re: number; im: number };
export type SpectrumLine = { frequencyHz: number; rawHz?: number; frequencyBasis?: 'optical-grid'; amplitude: Complex };
export type SpectrumResult<T> = { status: 'ok'; value: T } | { status: SimulationFailureStatus; reason: string };

export class SpectrumError extends Error {
  constructor(readonly status: SimulationFailureStatus, reason: string, readonly portId?: string) { super(reason); }
}

/** Convert kernel diagnostics into data at a worker or model boundary. */
export function spectrumResult<T>(operation: () => T): SpectrumResult<T> {
  try { return { status: 'ok', value: operation() }; }
  catch (error) {
    if (error instanceof SpectrumError) return { status: error.status, reason: error.message };
    throw error;
  }
}

export function finite(value: number) {
  if (!Number.isFinite(value)) throw new SpectrumError('numerical-failure', '频谱计算遇到非有限数值。');
  return value;
}

const complex = (re: number, im: number): Complex => ({ re: finite(re) || 0, im: finite(im) || 0 });
export const add = (a: Complex, b: Complex) => complex(a.re + b.re, a.im + b.im);
export const multiply = (a: Complex, b: Complex) => complex(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
export const conjugate = (a: Complex) => complex(a.re, -a.im);
export const squaredMagnitude = (a: Complex) => finite(a.re * a.re + a.im * a.im);

// Construction combines raw frequencies; observables use the realized Fourier series.
export const frequencyStepHz = 1 / 64;
export function canonicalHz(hz: number, basis: 'signed' | 'optical' = 'signed'): number {
  const tick = Math.round(Math.abs(finite(hz)) / frequencyStepHz);
  if (!Number.isSafeInteger(tick)) throw new SpectrumError('outside-domain', '频偏超出频率键的精确范围。');
  const key = Math.sign(hz) * tick * frequencyStepHz || 0;
  // Absolute optical frequencies are positive. Preserve their half-bin tie under integer-Hz translations.
  return basis === 'optical' && hz < 0 && hz - key === frequencyStepHz / 2 ? key + frequencyStepHz : key;
}

class LineSum {
  private readonly bins = new Map<number, SpectrumLine & { rawHz: number }>();

  put(raw: number, amplitude: Complex, frequencyHz = canonicalHz(raw), frequencyBasis?: SpectrumLine['frequencyBasis']) {
    const rawHz = finite(raw);
    canonicalHz(frequencyHz);
    const prior = this.bins.get(frequencyHz);
    const basis = frequencyBasis ?? prior?.frequencyBasis;
    this.bins.set(frequencyHz, { frequencyHz, rawHz: Math.min(prior?.rawHz ?? rawHz, rawHz) || 0,
      ...(basis && { frequencyBasis: basis }), amplitude: add(prior?.amplitude ?? { re: 0, im: 0 }, amplitude) });
  }

  lines() {
    return [...this.bins.values()].filter(l => l.amplitude.re !== 0 || l.amplitude.im !== 0)
      .sort((a, b) => a.frequencyHz - b.frequencyHz);
  }
}

/** Raw input terms acquire signed-frequency keys; previously realized lines keep their Fourier frequencies. */
export function mergeLines(lines: readonly SpectrumLine[]) {
  const sum = new LineSum();
  for (const line of lines) {
    sum.put(line.rawHz ?? line.frequencyHz, line.amplitude, realizedHz(line), line.frequencyBasis);
  }
  return sum.lines();
}

export function shiftLines(lines: readonly SpectrumLine[], shiftHz: number) {
  const opticalShift = canonicalHz(shiftHz, 'optical');
  const sum = new LineSum();
  for (const line of lines) {
    const raw = (line.rawHz ?? line.frequencyHz) + shiftHz;
    sum.put(raw, line.amplitude, line.frequencyBasis ? line.frequencyHz + opticalShift : canonicalHz(raw), line.frequencyBasis);
  }
  return sum.lines();
}

/** Fourier coefficients of the conjugated time-domain signal. */
export function conjugateLines(lines: readonly SpectrumLine[]) {
  return mergeLines(lines.map(l => ({ ...l, frequencyHz: -realizedHz(l), rawHz: -(l.rawHz ?? l.frequencyHz), amplitude: conjugate(l.amplitude) })));
}

function realizedHz(line: SpectrumLine) {
  // Converted optical fields can have a common fractional reference shift relative to the signed grid.
  const key = canonicalHz(line.frequencyHz);
  return line.rawHz === undefined && !line.frequencyBasis ? key : line.frequencyHz || 0;
}

export function convolveLines(left: readonly SpectrumLine[], right: readonly SpectrumLine[], maxProducts = 1_000_000) {
  const sum = new LineSum();
  if (!Number.isSafeInteger(maxProducts) || maxProducts < 0) throw new SpectrumError('outside-domain', '乘积运算预算须为非负安全整数。');
  const count = left.length * right.length;
  if (count > maxProducts) throw new SpectrumError('numerical-failure', `离散卷积需要 ${count} 次乘积，预算为 ${maxProducts}。`);
  for (const lines of [left, right]) for (const line of lines) canonicalHz(line.rawHz ?? line.frequencyHz);
  for (const x of left) for (const y of right) {
    const a = x.rawHz ?? x.frequencyHz, b = y.rawHz ?? y.frequencyHz, basis = x.frequencyBasis ?? y.frequencyBasis;
    // Mixing an already realized field translates its physical grid by the other operand's offset.
    const hz = basis ? (x.frequencyBasis ? x.frequencyHz : canonicalHz(a,'optical')) +
      (y.frequencyBasis ? y.frequencyHz : canonicalHz(b,'optical')) : canonicalHz(a + b);
    sum.put(a + b, multiply(x.amplitude, y.amplitude), hz, basis);
  }
  return sum.lines();
}

/** Coefficients of |s(t)|², including signed difference frequencies and DC. */
export function autocorrelateLines(lines: readonly SpectrumLine[], maxProducts = 1_000_000) {
  const field = lines.map(l => ({ frequencyHz: realizedHz(l), amplitude: l.amplitude }));
  const conjugated = field.map(l => ({ frequencyHz: -l.frequencyHz, amplitude: conjugate(l.amplitude) }));
  return convolveLines(field, conjugated, maxProducts);
}

/** Sample only the signed offset series; never sample the optical carrier. */
export function sampleFourier(lines: readonly SpectrumLine[], timeS: number): Complex {
  finite(timeS);
  if (!lines.length) return { re: 0, im: 0 };
  let low = Infinity, high = -Infinity;
  const frequencies = lines.map(line => {
    const hz = realizedHz(line);
    low = Math.min(low, hz);
    high = Math.max(high, hz);
    return hz;
  });
  // Factor out the common phase before multiplying by time so that far-rebased fields retain small beats.
  const origin = low > 0 ? low : high < 0 ? high : 0;
  function phaseAt(hz: number) {
    const phase = 2 * Math.PI * (finite(hz * timeS) % 1);
    return { re: Math.cos(phase), im: Math.sin(phase) };
  }
  let value = { re: 0, im: 0 };
  for (const [i, line] of lines.entries()) {
    value = add(value, multiply(line.amplitude, phaseAt(frequencies[i] - origin)));
  }
  return multiply(value, phaseAt(origin));
}
