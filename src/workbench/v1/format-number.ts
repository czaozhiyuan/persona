// Only for read-only text. Inputs, plots' coordinates and data exports use the original numbers.
const decimal = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 2 });
const scientific = new Intl.NumberFormat('en-US', { notation: 'scientific', maximumFractionDigits: 2 });

export function formatNumber(value: number): string {
  if (value === 0) return '0';
  if (value === -Infinity) return '−∞';
  const magnitude = Math.abs(value);
  return magnitude < 0.01 || magnitude >= 1e21
    ? scientific.format(value).replace('E', 'e')
    : decimal.format(value);
}

// For the human-readable conditions panel only. Keep compact scientific notation as text.
export function displayJsonValue(_key: string, value: unknown) {
  if (typeof value !== 'number') return value;
  const text = formatNumber(value);
  return text.includes('e') || !Number.isFinite(value) ? text : Number(text);
}
