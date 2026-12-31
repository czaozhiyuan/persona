import { displayJsonValue } from '../format-number';
import { useMemo, useRef, useState } from 'react';
import { csvFor, formatNumber, plottedY, resultText, seriesFor, snapshotInfo, valueAt } from './figure-data';
import type { FigureRun, FigureSeries } from './figure-data';
import { exportFigure } from './figure-export';
import { PhaseDetails } from './phase-settings';

const colors = ['#2167a3', '#ac4f21', '#26816d', '#93488b', '#606e26', '#8a5835'];
const left = 100,
  right = 690,
  chartHeight = 245;
const extent = (values: number[]): [number, number] => {
  let lo = Infinity,
    hi = -Infinity;
  for (const v of values) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  return !values.length
    ? [0, 1]
    : lo === hi
      ? [lo - Math.max(1, Math.abs(lo) * 0.02), hi + Math.max(1, Math.abs(hi) * 0.02)]
      : [lo, hi];
};
const ticks = [0, 0.25, 0.5, 0.75, 1];
const words = (s: string) => s.match(/.{1,65}/gu) ?? [''];
const valueLabel = (s: FigureSeries, current?: FigureRun) =>
  (s.run === current ? '当前 ' : '对比 ') + '#' + s.run.capture.id + ' · ' + s.label;

export function FigurePlot({
  current,
  retained,
  scale,
  hidden,
  setHidden,
  title,
  stale,
}: {
  current?: FigureRun;
  retained: FigureRun[];
  scale: 'linear' | 'log';
  hidden: readonly string[];
  setHidden: (ids: string[]) => void;
  title: string;
  stale: boolean;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [view, setView] = useState({ span: 1, offset: 0 });
  const [cursor, setCursor] = useState<{ id: number; index: number }>();
  const [page, setPage] = useState(0);
  const [error, setError] = useState('');
  const runs = useMemo(
    () => [...(current ? [current] : []), ...retained.filter((r) => r !== current)],
    [current, retained]
  );
  const all = useMemo(() => seriesFor(runs), [runs]);
  const keyOf = (s: FigureSeries) => (s.run === current ? s.visibilityKey : s.id);
  // Expand legacy metric-wide selections before changing the visibility of an individual port.
  const hiddenKeys = new Set(hidden.flatMap(id => {
    const legacy = all.filter(s => s.run === current && s.metric === id && s.visibilityKey !== id);
    return legacy.length ? legacy.map(s => s.visibilityKey) : [id];
  }));
  const shown = all.filter(s => !hiddenKeys.has(keyOf(s)));
  const groups = new Map<string, FigureSeries[]>();
  for (const s of shown) {
    const list = groups.get(s.group) ?? [];
    list.push(s);
    groups.set(s.group, list);
  }
  const legend = shown.flatMap((s) =>
    words(valueLabel(s, current)).map((line, i) => ({ line, series: s, first: i === 0 }))
  );
  const header = 54 + legend.length * 19;
  const count = groups.size;
  const xTransform = (x: number) => (scale === 'log' ? Math.log10(x) : x);
  const bottom = header + count * chartHeight;
  const foot = runs.flatMap((run) =>
    words(
      '#' +
        run.capture.id +
        ' · ' +
        run.task.input.definition.analysis.modelId +
        '/' +
        run.task.input.definition.analysis.modelVersion +
        ' · ' +
        run.task.input.project.name +
        ' · r' +
        run.task.input.revision +
        ' · ' +
        run.timestamp
    )
  );
  const height = bottom + 48 + foot.length * 17;
  const color = (s: FigureSeries) => colors[all.indexOf(s) % colors.length];
  const selected = runs.find((run) => run.capture.id === cursor?.id) ?? current ?? runs[0];
  const index = Math.min(
    cursor && cursor.id === selected?.capture.id ? cursor.index : 0,
    (selected?.task.points.length ?? 1) - 1
  );
  const active = selected?.task.points[index];
  const tablePage = Math.min(page, Math.floor(((selected?.task.points.length ?? 1) - 1) / 25));
  function zoom(factor: number) {
    setView((v) => {
      const span = Math.min(4, Math.max(0.001, v.span * factor));
      return { span, offset: v.offset + (v.span - span) / 2 };
    });
  }
  if (!all.length) return null;
  return (
    <section className="figure-results" aria-label="Figure 结果">
      <div className="figure-tools">
        <b>{stale ? '上次运行（已过期）' : '扫描结果'}</b>
        <button onClick={() => zoom(0.6)}>放大</button>
        <button onClick={() => zoom(1 / 0.6)}>缩小</button>
        <button onClick={() => setView((v) => ({ ...v, offset: v.offset - v.span * 0.2 }))}>左移</button>
        <button onClick={() => setView((v) => ({ ...v, offset: v.offset + v.span * 0.2 }))}>右移</button>
        <button onClick={() => setView({ span: 1, offset: 0 })}>重置视图</button>
        {(['PNG', 'SVG', 'CSV'] as const).map((kind) => (
          <button
            key={kind}
            disabled={!shown.length}
            onClick={() => {
              setError('');
              void exportFigure(svg.current!, title, kind, () => csvFor(shown, { current, stale, retained })).catch((e) =>
                setError(String(e))
              );
            }}>
            导出 {kind}
          </button>
        ))}
      </div>
      <div className="figure-legend">
        {all.map((s) => (
          <label key={s.id}>
            <input
              type="checkbox"
              checked={!hiddenKeys.has(keyOf(s))}
              onChange={(e) =>
                setHidden(e.target.checked ? [...hiddenKeys].filter(id => id !== keyOf(s)) : [...hiddenKeys, keyOf(s)])
              }
            />
            {valueLabel(s, current)}
          </label>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      <svg
        ref={svg}
        className="figure-svg"
        role="img"
        aria-label="扫描曲线"
        viewBox={`0 0 750 ${height}`}
        fontFamily="system-ui, sans-serif"
        fontSize="13"
        fill="#23313f">
        <metadata>
          {JSON.stringify({
            scale,
            view,
            stale,
            logZero: '10 units below the minimum finite Y; -160 when all values are log-zero',
            series: shown.map((s) => ({
              run: s.run.capture.id,
              metric: s.metric,
              label: s.label,
              reference: valueAt(s, 0).reference,
              method: valueAt(s, 0).method,
            })),
            runs: runs.map(snapshotInfo),
          })}
        </metadata>
        <rect width="750" height={height} fill="white" />
        <text x="20" y="27" fontSize="18" fontWeight="bold">
          {title}
          {stale ? ' · 已过期' : ''}
        </text>
        {legend.map(({ line, series, first }, i) => (
          <g key={i}>
            {first && <line x1="22" x2="44" y1={46 + i * 19} y2={46 + i * 19} stroke={color(series)} strokeWidth="3" />}
            <text x="52" y={50 + i * 19}>
              {line}
            </text>
          </g>
        ))}
        {[...groups.values()].map((series, g) => {
          const top = header + g * chartHeight + 21,
            base = top + 151;
          const xs = series.flatMap((s) => s.run.task.points.map((p) => xTransform(p.x)).filter(Number.isFinite));
          const [xmin, xmax] = extent(xs),
            width = xmax - xmin;
          const x0 = xmin + view.offset * width,
            x1 = x0 + view.span * width;
          const sx = (n: number) => left + ((xTransform(n) - x0) / (x1 - x0)) * (right - left);
          let ymin = Infinity,
            ymax = -Infinity,
            zero = false;
          for (const s of series)
            s.run.task.points.forEach((_, i) => {
              const r = valueAt(s, i);
              if (r.status === 'ok') {
                ymin = Math.min(ymin, r.value);
                ymax = Math.max(ymax, r.value);
              }
              if (r.status === 'log-zero') zero = true;
            });
          const floor = Number.isFinite(ymin) ? ymin - 10 : -160;
          const [low, high] = extent([ymin, ymax, ...(zero ? [floor] : [])].filter(Number.isFinite));
          const sy = (v: number) => base - ((v - low) / (high - low)) * (base - top);
          const clip = 'figure-clip-' + g;
          const xlabel =
            series[0].run.axis + ' (' + series[0].run.task.control.unit + ')' + (scale === 'log' ? ' · 对数' : '');
          function read(clientX: number) {
            const rect = svg.current!.getBoundingClientRect(),
              pos = ((clientX - rect.left) / rect.width) * 750;
            let nearest = Infinity,
              hit: typeof cursor;
            for (const s of series)
              s.run.task.points.forEach((p, i) => {
                const x = sx(p.x),
                  dist = Math.abs(x - pos);
                if (x >= left && x <= right && dist < nearest) {
                  nearest = dist;
                  hit = { id: s.run.capture.id, index: i };
                }
              });
            if (hit) {
              setCursor(hit);
              setPage(Math.floor(hit.index / 25));
            }
          }
          return (
            <g key={series[0].group} data-plot-unit={series[0].unit}>
              <defs>
                <clipPath id={clip}>
                  <rect x={left - 2} y={top - 3} width={right - left + 4} height={base - top + 6} />
                </clipPath>
              </defs>
              <text x={left} y={top - 8} fontWeight="bold">
                {series[0].unit} ·{' '}
                {series
                  .map((s) => s.label)
                  .filter((v, i, a) => a.indexOf(v) === i)
                  .join(' / ')}
              </text>
              {ticks.map((t) => {
                const x = left + t * (right - left),
                  y = base - t * (base - top);
                return (
                  <g key={t}>
                    <line x1={left} x2={right} y1={y} y2={y} stroke="#dbe2e8" />
                    <text x={left - 8} y={y + 4} textAnchor="end">
                      {formatNumber(low + t * (high - low))}
                    </text>
                    <text x={x} y={base + 19} textAnchor="middle">
                      {formatNumber(scale === 'log' ? 10 ** (x0 + t * (x1 - x0)) : x0 + t * (x1 - x0))}
                    </text>
                  </g>
                );
              })}
              <line x1={left} x2={right} y1={base} y2={base} stroke="#607286" />
              <text
                x={(left + right) / 2}
                y={base + 39}
                textAnchor="middle"
                textLength={xlabel.length > 50 ? right - left : undefined}
                lengthAdjust="spacingAndGlyphs">
                {xlabel}
              </text>
              {zero && (
                <text x={left} y={base + 58}>
                  −∞（零功率）的绘图下限为 {formatNumber(floor)} {series[0].unit}
                </text>
              )}
              <g clipPath={`url(#${clip})`}>
                {series.map((s) => {
                  let line = '',
                    pen = false;
                  const marks: { x: number; y: number; i: number }[] = [];
                  const points = s.run.task.points;
                  points.forEach((p, i) => {
                    const y = plottedY(valueAt(s, i), floor),
                      x = sx(p.x);
                    if (y === undefined || !Number.isFinite(x)) {
                      pen = false;
                      return;
                    }
                    line += (pen ? 'L' : 'M') + x.toFixed(3) + ' ' + sy(y).toFixed(3) + ' ';
                    if (!pen || points.length <= 60) marks.push({ x, y: sy(y), i });
                    pen = true;
                  });
                  return (
                    <g key={s.id}>
                      <path
                        data-series={s.metric}
                        d={line}
                        fill="none"
                        stroke={color(s)}
                        strokeWidth="2"
                        strokeDasharray={s.run !== current ? '6 4' : undefined}
                      />
                      {marks.map((p) => (
                        <circle key={p.i} cx={p.x} cy={p.y} r="2.5" fill={color(s)} />
                      ))}
                    </g>
                  );
                })}
                {active && series.some((s) => s.run === selected) && Number.isFinite(sx(active.x)) && (
                  <line x1={sx(active.x)} x2={sx(active.x)} y1={top} y2={base} stroke="#5d6771" strokeDasharray="3 4" />
                )}
              </g>
              <rect
                x={left}
                y={top}
                width={right - left}
                height={base - top}
                fill="transparent"
                onPointerDown={(e) => read(e.clientX)}
              />
            </g>
          );
        })}
        {foot.map((s, i) => (
          <text key={i} x="20" y={bottom + 20 + i * 17} fontSize="12">
            {s}
          </text>
        ))}
      </svg>
      {selected && active && (
        <>
          <label>
            游标数据
            <select
              value={selected.capture.id}
              onChange={(e) => {
                setCursor({ id: Number(e.target.value), index: 0 });
                setPage(0);
              }}>
              {runs.map((r) => (
                <option key={r.capture.id} value={r.capture.id}>
                  {r === current ? '当前' : '对比'} #{r.capture.id}
                </option>
              ))}
            </select>
          </label>
          <label>
            采样点
            <input
              type="range"
              min={0}
              max={selected.task.points.length - 1}
              value={index}
              onChange={(e) => {
                const i = Number(e.target.value);
                setCursor({ id: selected.capture.id, index: i });
                setPage(Math.floor(i / 25));
              }}
            />
          </label>
          <p aria-label="游标读值">
            X = {formatNumber(active.x)} {selected.task.control.unit} ·{' '}
            {active.results
              .map(({ result }, i) => selected.names[i] + ' ' + resultText(result) + ' ' + result.unit)
              .join(' · ')}
          </p>
          <PhaseDetails terms={active.results[0]?.result.phaseContributions}/>
          <details>
            <summary>数值表（{selected.task.points.length} 点）</summary>
            <table>
              <thead>
                <tr>
                  <th>
                    {selected.axis} ({selected.task.control.unit})
                  </th>
                  {selected.names.map((n, i) => (
                    <th key={i}>
                      {n} ({active.results[i].result.unit})
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {selected.task.points.slice(tablePage * 25, tablePage * 25 + 25).map((p, i) => (
                  <tr key={i} aria-current={tablePage * 25 + i === index}>
                    <td>{formatNumber(p.x)}</td>
                    {p.results.map(({ result: r }, j) => (
                      <td key={j}>{resultText(r)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <button disabled={!tablePage} onClick={() => setPage(tablePage - 1)}>
              上一页
            </button>
            <button
              disabled={(tablePage + 1) * 25 >= selected.task.points.length}
              onClick={() => setPage(tablePage + 1)}>
              下一页
            </button>
          </details>
          <details>
            <summary>运行条件与参考面</summary>
            <pre>
              {JSON.stringify(
                {
                  ...snapshotInfo(selected),
                  readings: active.results.map((r) => ({
                    metric: r.observation.metricId,
                    reference: r.result.reference,
                    method: r.result.method,
                  })),
                },
                displayJsonValue,
                2
              )}
            </pre>
          </details>
        </>
      )}
    </section>
  );
}
