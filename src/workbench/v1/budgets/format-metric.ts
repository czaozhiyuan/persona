import type { BudgetMetric } from '../../../engine/v1/budget-metric';
import { formatNumber } from '../format-number';

export function formatMetric(metric: BudgetMetric): string {
  if (metric.availability === 'unavailable') return '不可用';
  const { unit, value } = metric;
  if (unit === 'ratio') return formatNumber(value * 100) + '%';
  if (unit === 'V' || unit === 'A' || (unit === 'W' && value >= 1e-9 && value < 0.1)) {
    const magnitude = Math.abs(value);
    const [scale, prefix] = magnitude === 0 || magnitude >= 1 ? [1, ''] as const
      : magnitude >= 0.001 ? [1e3, 'm'] as const : [1e6, 'µ'] as const;
    return formatNumber(value * scale) + ' ' + prefix + unit;
  }
  return formatNumber(value) + ' ' + unit;
}
