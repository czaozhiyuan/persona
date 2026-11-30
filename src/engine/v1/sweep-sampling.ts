export const maxSweepPoints = 4096;
export const maxSweepReadings = 65536;

export type SweepSampling =
  | { mode: 'list'; values: readonly number[] }
  | { mode: 'linear' | 'log'; start: number; stop: number; count: number }
  | { mode: 'linear'; start: number; stop: number; step: number }
  | { mode: 'log'; start: number; stop: number; ratio: number };

function checkCount(n: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > maxSweepPoints)
    throw new Error(`扫描点数应为 1 至 ${maxSweepPoints} 的整数。`);
}

/** Step grids stop at their last in-range sample. A logarithmic step is a multiplicative ratio. */
export function sweepValues(sampling: SweepSampling): number[] {
  if (sampling.mode === 'list') {
    checkCount(sampling.values.length);
    if (!Array.from(sampling.values).every(Number.isFinite)) throw new Error('扫描列表须全部为有限数值。');
    return [...sampling.values];
  }
  const { start, stop, mode } = sampling;
  if (mode !== 'linear' && mode !== 'log') throw new Error('未知的扫描采样模式。');
  const hasCount = 'count' in sampling, hasStep = 'step' in sampling, hasRatio = 'ratio' in sampling;
  if (Number(hasCount) + Number(hasStep) + Number(hasRatio) !== 1 || (mode === 'log' ? hasStep : hasRatio))
    throw new Error('扫描范围须指定一种采样方式：点数、线性步进或对数倍率。');
  if (!Number.isFinite(start) || !Number.isFinite(stop)) throw new Error('扫描起止值须为有限数值。');
  if (mode === 'log' && Math.min(start, stop) <= 0) throw new Error('对数扫描的起止值须为正数。');
  const a = mode === 'log' ? Math.log(start) : start;
  const b = mode === 'log' ? Math.log(stop) : stop;
  let values: number[];
  if ('count' in sampling) {
    const { count } = sampling;
    checkCount(count);
    if ((count === 1) !== (start === stop)) throw new Error('单点范围的点数应为 1，不同起止值至少需要两个点。');
    values = Array.from({ length: count }, (_, i) => {
      if (i === 0) return start;
      if (i === count - 1) return stop;
      const t = i / (count - 1);
      const span = b - a;
      const x = Number.isFinite(span) ? a + span * t : a * (1 - t) + b * t;
      return mode === 'log' ? Math.exp(x) : x;
    });
  } else if (sampling.mode === 'log') {
    const { ratio } = sampling;
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio === 1 || (start !== stop && (ratio > 1) !== (stop > start)))
      throw new Error('对数步进倍率须为正且不等于 1，并与扫描方向一致。');
    values = [start];
    while (values[values.length - 1] !== stop) {
      const previous = values[values.length - 1];
      const factor = ratio ** values.length;
      // Beyond the normal range of the factor, the scaled sample can still be representable.
      const next = Number.isFinite(factor) && factor >= 2 ** -1022 ? start * factor : previous * ratio;
      const tolerance = Math.min(2 * Number.EPSILON * stop, Math.abs(next - previous) / 2);
      const x = Math.abs(next - stop) <= tolerance ? stop : next;
      if (ratio > 1 ? x > stop : x < stop) break;
      if (x === previous) throw new Error('扫描倍率超出数值精度。');
      checkCount(values.length + 1);
      values.push(x);
    }
  } else {
    const step = sampling.step;
    if (!Number.isFinite(step) || step === 0 || (start !== stop && Math.sign(step) !== Math.sign(stop - start)))
      throw new Error('扫描步进须为非零有限数，且与扫描方向一致。');
    const span = b - a;
    const intervals = Number.isFinite(span) ? span / step : b / step - a / step;
    const nearest = Math.round(intervals);
    const endsOnGrid = Math.abs(nearest - intervals) <= 8 * Number.EPSILON * Math.max(1, intervals);
    const count = 1 + (endsOnGrid ? nearest : Math.floor(intervals));
    checkCount(count);
    values = Array.from({ length: count }, (_, i) => {
      if (i === 0) return start;
      if (endsOnGrid && i === count - 1) return stop;
      const offset = i * step;
      return Number.isFinite(offset) ? a + offset : (a / step + i) * step;
    });
  }
  if (values.some((x, i) => !Number.isFinite(x) || (i > 0 && (stop > start ? x <= values[i - 1] : x >= values[i - 1]))))
    throw new Error('扫描步进超出数值精度，无法生成不同的有限采样点。');
  return values;
}
