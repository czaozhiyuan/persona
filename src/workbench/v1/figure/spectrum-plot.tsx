import { useMemo, useRef, useState } from 'react';
import { exportFigure } from './figure-export';
import { formatNumber } from './figure-data';
import { displayTrace, type SpectrumFigure, type Trace } from './spectrum-data';

const colors = ['#2167a3', '#aa4b26', '#247467', '#854990', '#6d6a24'];
const exportMetadata = (value: unknown) =>
  JSON.stringify(value, (_key, item) => (item === -Infinity ? '-Infinity' : item));
const format = (n: number) => (n === -Infinity ? '−∞' : formatNumber(n));
export function SpectrumPlot({
  current,
  comparison,
  title,
  stale,
}: {
  current: SpectrumFigure;
  comparison: SpectrumFigure[];
  title: string;
  stale: boolean;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [choice, select] = useState(''),
    [channel, selectChannel] = useState(0),
    [index, setIndex] = useState(0),
    [error, setError] = useState('');
  const runs = useMemo(() => [current, ...comparison.filter((r) => r.time !== current.time)], [current, comparison]);
  const coordinate = current.summary.analysis.spectrum?.coordinate ?? 'offset';
  const all = useMemo(
    () =>
      runs.flatMap((r, i) =>
        r.traces.map((raw) => ({
          t: displayTrace(raw, coordinate),
          r,
          label: (i ? '对比' : '当前') + ' #' + r.id + ' · ' + raw.label,
        }))
      ),
    [runs, coordinate]
  );
  const key = (t: Trace) => [t.kind, t.xUnit, t.unit].join(' · ');
  const types = [...new Set(all.map((a) => key(a.t)))];
  const selectedType = all.find((a) => a.t.kind === choice);
  const active = selectedType ? key(selectedType.t) : types[0],
    displayed = all.filter((a) => key(a.t) === active);
  const chosen = displayed[channel] ?? displayed[0],
    cursor = chosen?.t.points[Math.min(index, chosen.t.points.length - 1)];
  let xmin = Infinity,
    xmax = -Infinity,
    ymin = Infinity,
    ymax = -Infinity;
  for (const { t } of displayed)
    for (const [x, y] of t.points) {
      xmin = Math.min(xmin, x);
      xmax = Math.max(xmax, x);
      if (Number.isFinite(y)) {
        ymin = Math.min(ymin, y);
        ymax = Math.max(ymax, y);
      }
    }
  if (!Number.isFinite(xmin)) {
    xmin = 0;
    xmax = 1;
  }
  if (xmin === xmax) {
    xmin -= 0.5;
    xmax += 0.5;
  }
  if (!Number.isFinite(ymin)) {
    ymin = -150;
    ymax = -140;
  }
  const floor = ymin - 10;
  if (displayed.some((a) => a.t.points.some((p) => p[1] === -Infinity))) ymin = floor;
  if (ymin === ymax) {
    ymin -= 1;
    ymax += 1;
  }
  const X = (x: number) => 84 + ((x - xmin) / (xmax - xmin)) * 612;
  const Y = (y: number) => 230 - (175 * ((y === -Infinity ? floor : y) - ymin)) / (ymax - ymin);
  const meta = {
    stale,
    view: active,
    series: displayed.map(({ t, r, label }) => ({
      label,
      kind: t.kind,
      xUnit: t.xUnit,
      unit: t.unit,
      method: t.method,
      time: r.time,
    })),
    runs: runs.map((r) => ({ time: r.time, project: r.project.id, ...r.summary })),
  };
  function csv() {
    const rows: unknown[][] = [
      ['role', 'series', 'kind', 'x', 'x_unit', 'value', 'unit', 'method', 'stale', 'snapshot'],
    ];
    for (const { t, r, label } of displayed) {
      const snapshot = exportMetadata({ time: r.time, ...r.summary });
      t.points.forEach(([x, y], i) =>
        rows.push([
          r === current ? 'current' : 'comparison',
          label,
          t.kind,
          x,
          t.xUnit,
          y === -Infinity ? '-Infinity' : y,
          t.unit,
          t.method,
          stale,
          i === 0 ? snapshot : '',
        ])
      );
      if (!t.points.length)
        rows.push([
          r === current ? 'current' : 'comparison',
          label,
          t.kind,
          '',
          t.xUnit,
          '',
          t.unit,
          t.method,
          stale,
          snapshot,
        ]);
    }
    if (rows.length === 1) rows.push(['current', title, active, '', '', '', '', '', stale, exportMetadata(meta)]);
    return rows.map((row) => row.map((v) => '"' + String(v ?? '').replaceAll('"', '""') + '"').join(',')).join('\r\n');
  }
  return (
    <section className="figure-results" aria-label="端口 Figure 结果">
      <div className="figure-tools">
        <label>
          显示图形
          <select
            value={active ?? ''}
            onChange={(e) => {
              select(all.find((a) => key(a.t) === e.target.value)!.t.kind);
              selectChannel(0);
              setIndex(0);
            }}
          >
            {types.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
        {(['PNG', 'SVG', 'CSV'] as const).map((k) => (
          <button
            key={k}
            onClick={() => {
              setError('');
              void exportFigure(svg.current!, title, k, csv).catch((e) => setError(String(e)));
            }}
          >
            导出 {k}
          </button>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      <svg
        ref={svg}
        className="figure-svg"
        viewBox="0 0 740 280"
        role="img"
        aria-label={active ?? '端口 Figure'}
        fontFamily="system-ui,sans-serif"
        fontSize="12"
      >
        <metadata>{exportMetadata(meta)}</metadata>
        <rect width="740" height="280" fill="white" />
        <text x="18" y="24" fontSize="16">
          {title} · {active}
          {stale && ' · 已过期'}
        </text>
        {[0, 0.25, 0.5, 0.75, 1].map((v) => (
          <g key={v} fill="#334155">
            <line x1="84" x2="696" y1={230 - 175 * v} y2={230 - 175 * v} stroke="#dbe2e9" />
            <text x="77" y={234 - 175 * v} textAnchor="end">
              {format(ymin + v * (ymax - ymin))}
            </text>
            <text x={84 + 612 * v} y="250" textAnchor="middle">
              {format(xmin + v * (xmax - xmin))}
            </text>
          </g>
        ))}
        {displayed.map(({ t, label }, j) => {
          const color = colors[j % colors.length];
          if (t.kind === '稳态波形')
            return (
              <polyline
                key={label + j}
                fill="none"
                stroke={color}
                strokeWidth="1.5"
                points={t.points.map(([x, y]) => X(x) + ',' + Y(y)).join(' ')}
              />
            );
          // Keep extrema in each display column. Exports and the cursor retain all original samples.
          const columns = new Map<number, [number, number]>();
          for (const [x, y] of t.points) {
            const col = Math.round(X(x)),
              v = Y(y),
              old = columns.get(col);
            columns.set(col, [Math.min(v, old?.[0] ?? v), Math.max(v, old?.[1] ?? v)]);
          }
          return (
            <path
              key={label + j}
              stroke={color}
              fill="none"
              strokeWidth="2"
              d={[...columns]
                .map(
                  ([x, [hi, lo]]) =>
                    'M' + x + ' 230V' + hi + 'M' + (x - 2) + ' ' + hi + 'h4M' + (x - 2) + ' ' + lo + 'h4'
                )
                .join(' ')}
            />
          );
        })}
        {cursor && <line x1={X(cursor[0])} x2={X(cursor[0])} y1="50" y2="230" stroke="#555" strokeDasharray="4 4" />}
        <text x="695" y="273" textAnchor="end">
          {chosen?.t.xUnit}
        </text>
        <text x="24" y="46">
          {chosen?.t.unit}
        </text>
      </svg>
      {chosen && (
        <div className="figure-tools">
          <label>
            游标曲线
            <select
              value={Math.max(0, displayed.indexOf(chosen))}
              onChange={(e) => {
                selectChannel(+e.target.value);
                setIndex(0);
              }}
            >
              {displayed.map(({ label }, i) => (
                <option key={i} value={i}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {cursor && (
            <label>
              游标采样
              <input
                type="range"
                min="0"
                max={chosen.t.points.length - 1}
                value={Math.min(index, chosen.t.points.length - 1)}
                onChange={(e) => setIndex(+e.target.value)}
              />
              {format(cursor[0])} {chosen.t.xUnit} · {format(cursor[1])} {chosen.t.unit}
            </label>
          )}
          {!chosen.t.points.length && <span>无谱线，功率为零。</span>}
        </div>
      )}
      {displayed.map(({ t, label }, i) => (
        <div key={i} style={{ color: colors[i % colors.length] }}>
          {label} · {t.displayMethod ?? t.method}
        </div>
      ))}
      <p>{current.summary.methods}</p>
      {current.summary.metrics.map((m, i) => (
        <p key={i}>
          {[...m.endpoint.instancePath, m.endpoint.portId].join('/')} · {m.label} ·{' '}
          {m.reading.availability === 'available' ? format(m.reading.value) + ' ' + m.reading.unit : m.reading.reason} ·{' '}
          {m.method}
        </p>
      ))}
      {current.displayDetails.map((line, i) => (
        <div key={i}>{line}</div>
      ))}
      {current.summary.diagnostics.map((d, i) => (
        <p role="alert" key={i}>
          {[...d.instancePath, d.portId].filter(Boolean).join('/')} · {d.status} · {d.reason}
        </p>
      ))}
    </section>
  );
}
