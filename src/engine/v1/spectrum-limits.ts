import { finite, mergeLines, SpectrumError, spectrumResult, squaredMagnitude } from './discrete-fourier';
import type { SpectrumLine } from './discrete-fourier';

export type SidebandTerm = SpectrumLine & { order: number };
export type SpectrumLimits = {
  maxOrder: number; maxAbsOffsetHz: number; maxLines: number; absoluteErrorPowerW: number;
};

/** Limit one coherent optical mode. Unenumerated tail power must be supplied by its generator. */
export function limitOpticalSidebands(terms: readonly SidebandTerm[], limits: SpectrumLimits, tailPowerBoundW?: number) {
  return spectrumResult(() => {
    if (!Number.isSafeInteger(limits.maxOrder) || limits.maxOrder < 0 || !Number.isSafeInteger(limits.maxLines) || limits.maxLines < 0
      || finite(limits.maxAbsOffsetHz) < 0 || finite(limits.absoluteErrorPowerW) < 0
      || (tailPowerBoundW !== undefined && finite(tailPowerBoundW) < 0)) {
      throw new SpectrumError('outside-domain', '阶数和谱线数须为非负整数，频宽及绝对误差功率须非负。');
    }
    const accepted: SpectrumLine[] = [], discarded: SpectrumLine[] = [];
    const orders = new Set<number>();
    for (const term of terms) {
      if (!Number.isSafeInteger(term.order)) throw new SpectrumError('outside-domain', '边带阶数须为有符号安全整数。');
      if (Math.abs(term.order) > limits.maxOrder) {
        orders.add(term.order);
        discarded.push(term);
      } else accepted.push(term);
    }
    const inBand: SpectrumLine[] = [];
    let bandwidthDropped = 0;
    for (const line of mergeLines(accepted)) {
      if (Math.abs(line.frequencyHz) <= limits.maxAbsOffsetHz) inBand.push(line);
      else { bandwidthDropped++; discarded.push(line); }
    }
    inBand.sort((a, b) => squaredMagnitude(b.amplitude) - squaredMagnitude(a.amplitude) || a.frequencyHz - b.frequencyHz);
    const lineLimitDropped = Math.max(inBand.length - limits.maxLines, 0);
    for (const line of inBand.slice(limits.maxLines)) discarded.push(line);
    const lines = inBand.slice(0, limits.maxLines).sort((a, b) => a.frequencyHz - b.frequencyHz);
    // Different orders can land at the same frequency; measure the coherent residual.
    const discardedPowerW = finite(mergeLines(discarded).reduce((sum, l) => sum + squaredMagnitude(l.amplitude), 0));
    const errorBoundW = tailPowerBoundW === 0 ? discardedPowerW : tailPowerBoundW === undefined ? undefined
      : finite((Math.sqrt(discardedPowerW) + Math.sqrt(tailPowerBoundW)) ** 2);
    const convergence: 'unknown-tail' | 'converged' | 'target-not-met' = errorBoundW === undefined ? 'unknown-tail'
      : errorBoundW <= limits.absoluteErrorPowerW ? 'converged' : 'target-not-met';
    return { lines, unit: '√W' as const, method: 'absolute-field-residual-power',
      discardedPowerW, droppedOrders: [...orders].sort((a, b) => a - b), bandwidthDropped, lineLimitDropped,
      ...(errorBoundW === undefined ? {} : { errorBoundW }), convergence };
  });
}
