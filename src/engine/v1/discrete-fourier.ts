import type { SimulationFailureStatus } from './simulation-physics';

export type Complex = { re: number; im: number };
export type SpectrumLine = { frequencyHz: number; rawHz?: number; amplitude: Complex };
export type SpectrumResult<T> = { status: 'ok'; value: T } | { status: SimulationFailureStatus; reason: string };

export class SpectrumError extends Error {
  constructor(readonly status: SimulationFailureStatus, reason: string) { super(reason); }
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

// A binary lattice keeps in-domain translations and sums exact after input quantization.
export const frequencyStepHz = 1 / 64;
export function canonicalHz(hz: number): number {
  const tick = Math.round(Math.abs(finite(hz)) / frequencyStepHz);
  if (!Number.isSafeInteger(tick)) throw new SpectrumError('outside-domain', '频偏超出频率键的精确范围。');
  return Math.sign(hz) * tick * frequencyStepHz || 0;
}

class LineSum {
  private readonly bins = new Map<number, SpectrumLine & { rawHz: number }>();

  put(hz: number, raw: number, amplitude: Complex) {
    const frequencyHz = canonicalHz(hz);
    const rawHz = finite(raw);
    const prior = this.bins.get(frequencyHz);
    this.bins.set(frequencyHz, { frequencyHz, rawHz: Math.min(prior?.rawHz ?? rawHz, rawHz) || 0,
      amplitude: add(prior?.amplitude ?? { re: 0, im: 0 }, amplitude) });
  }

  lines() {
    return [...this.bins.values()].filter(l => l.amplitude.re !== 0 || l.amplitude.im !== 0)
      .sort((a, b) => a.frequencyHz - b.frequencyHz);
  }
}

export function mergeLines(lines: readonly SpectrumLine[]) {
  const sum = new LineSum();
  for (const line of lines) sum.put(line.frequencyHz, line.rawHz ?? line.frequencyHz, line.amplitude);
  return sum.lines();
}

export function shiftLines(lines: readonly SpectrumLine[], shiftHz: number, rawShiftHz = shiftHz) {
  const shift = canonicalHz(shiftHz), sum = new LineSum();
  for (const line of lines) sum.put(canonicalHz(line.frequencyHz) + shift, (line.rawHz ?? line.frequencyHz) + rawShiftHz, line.amplitude);
  return sum.lines();
}

/** Fourier coefficients of the conjugated time-domain signal. */
export function conjugateLines(lines: readonly SpectrumLine[]) {
  return mergeLines(lines.map(l => ({ frequencyHz: -l.frequencyHz, rawHz: -(l.rawHz ?? l.frequencyHz), amplitude: conjugate(l.amplitude) })));
}

export function convolveLines(a: readonly SpectrumLine[], b: readonly SpectrumLine[], maxProducts = 1_000_000) {
  const left = mergeLines(a), right = mergeLines(b), sum = new LineSum();
  if (!Number.isSafeInteger(maxProducts) || maxProducts < 0) throw new SpectrumError('outside-domain', '乘积运算预算须为非负安全整数。');
  const count = left.length * right.length;
  if (count > maxProducts) throw new SpectrumError('numerical-failure', `离散卷积需要 ${count} 次乘积，预算为 ${maxProducts}。`);
  for (const x of left) for (const y of right) {
    sum.put(x.frequencyHz + y.frequencyHz, x.rawHz + y.rawHz, multiply(x.amplitude, y.amplitude));
  }
  return sum.lines();
}

/** Coefficients of |s(t)|², including signed difference frequencies and DC. */
export function autocorrelateLines(lines: readonly SpectrumLine[], maxProducts?: number) {
  return convolveLines(lines, conjugateLines(lines), maxProducts);
}

/** Sample only the signed offset series; never sample the optical carrier. */
export function sampleFourier(lines: readonly SpectrumLine[], timeS: number): Complex {
  finite(timeS);
  let value = { re: 0, im: 0 };
  for (const line of mergeLines(lines)) {
    const cycles = finite(line.frequencyHz * timeS) % 1;
    const phase = 2 * Math.PI * cycles;
    value = add(value, multiply(line.amplitude, { re: Math.cos(phase), im: Math.sin(phase) }));
  }
  return value;
}
