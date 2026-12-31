import { useRef, useState } from 'react';
import type { Project } from '../../../model/v1/types';
import { formatNumber as fmt, resultText, type SweepTask } from './figure-data';
import { exportFigure } from './figure-export';
import { PhaseDetails } from './phase-settings';
import {
  cellAxis,
  colorFor,
  scalarColor,
  colorRange,
  gridCsv,
  portGridMetadata,
  pendingFill,
  zeroFill,
  nonPositiveFill,
  type Scale,
} from './grid-data';

export type GridRun = {
  task: SweepTask;
  key: string;
  project: Project;
  xLabel: string;
  yLabel: string;
  metric: string;
  unit: string;
};
const left = 78,
  top = 62,
  width = 430,
  height = 254;
const tick = (i: number, n: number) => i === 0 || i === n - 1 || (n > 4 && i === Math.floor(n / 2));

export function GridFigure({
  run,
  title,
  colorScale,
  xScale,
  yScale,
  stale,
}: {
  run: GridRun;
  title: string;
  colorScale: Scale;
  xScale: Scale;
  yScale: Scale;
  stale: boolean;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [row, setRow] = useState(0),
    [column, setColumn] = useState(0);
  const [direction, setDirection] = useState<'row' | 'column'>('row');
  const [error, setError] = useState('');
  const { task } = run,
    { xs, ys } = task.grid;
  if (!ys) return null;
  // A stale result can have nonpositive samples even after a new logarithmic grid is configured.
  const xMode = xScale === 'log' && xs.every((x) => x > 0) ? 'log' : 'linear';
  const yMode = yScale === 'log' && ys.every((y) => y > 0) ? 'log' : 'linear';
  const xCells = cellAxis(xs, xMode),
    yCells = cellAxis(ys, yMode);
  const result = (i: number, j: number) => task.points[j * xs.length + i]?.results[0]?.result;
  const selected = result(column, row);
  const range = colorRange(
    task.points.map((p) => p.results[0]?.result),
    colorScale,
  );
  const rowSlice = direction === 'row';
  const slice = (rowSlice ? xCells : yCells).map((c) => ({
    ...c,
    r: rowSlice ? result(c.i, row) : result(column, c.i),
  }));
  const sliceRange = colorRange(
    slice.map((s) => s.r),
    'linear',
  );
  const chartTop = 415,
    chartHeight = 95;
  const projectY = (value: number) => {
    if (!sliceRange || sliceRange.min === sliceRange.max) return chartTop + chartHeight / 2;
    const factor = Math.max(Math.abs(sliceRange.min), Math.abs(sliceRange.max));
    return (
      chartTop +
      chartHeight *
        (1 - (value / factor - sliceRange.min / factor) / (sliceRange.max / factor - sliceRange.min / factor))
    );
  };
  let drawing = false;
  const path = slice
    .map((s) => {
      if (s.r?.status !== 'ok') {
        drawing = false;
        return '';
      }
      const command = drawing ? 'L' : 'M';
      drawing = true;
      return command + (left + s.center * width) + ' ' + projectY(s.r.value);
    })
    .join(' ');
  const xName = run.xLabel + ' (' + task.control.unit + ')';
  const yName = run.yLabel + ' (' + task.secondControl!.unit + ')';
  const metric = run.metric + ' (' + run.unit + ')';
  const xText = 'X = ' + fmt(xs[column]) + ' ' + task.control.unit;
  const yText = 'Y = ' + fmt(ys[row]) + ' ' + task.secondControl!.unit;
  const status =
    (stale ? '已过期 · ' : '') +
    (task.status === 'complete' || task.points.length === task.total ? '已完成' : '未完成') +
    ' · ' +
    task.points.length +
    ' / ' +
    task.total;
  const cursor = selected
    ? selected.status + ' · ' + resultText(selected) + (selected.status === 'ok' ? ' ' + selected.unit : '')
    : '未计算';
  const meta = {
    ...portGridMetadata(task),
    project: task.input.project.id,
    revision: task.input.revision,
    task: task.taskId,
    status: task.status,
    stale,
    definition: task.input.definition,
    xControl: task.control,
    yControl: task.secondControl,
    completed: task.points.length,
    xs,
    ys,
    xMode,
    yMode,
    colorScale,
    range,
    row: ys[row],
    column: xs[column],
    slice: direction,
  };
  function select(i: number, j: number) {
    setColumn(i);
    setRow(j);
  }
  return (
    <section aria-label="二维热力图" className="figure-results">
      <div className="figure-tools">
        <label>
          切片方向
          <select value={direction} onChange={(e) => setDirection(e.target.value as typeof direction)}>
            <option value="row">行 · 固定 Y</option>
            <option value="column">列 · 固定 X</option>
          </select>
        </label>
        <label>
          行（固定 Y）
          <select value={row} onChange={(e) => setRow(Number(e.target.value))}>
            {ys.map((n, i) => (
              <option key={i} value={i}>
                {fmt(n)} {task.secondControl!.unit}
              </option>
            ))}
          </select>
        </label>
        <label>
          列（固定 X）
          <select value={column} onChange={(e) => setColumn(Number(e.target.value))}>
            {xs.map((n, i) => (
              <option key={i} value={i}>
                {fmt(n)} {task.control.unit}
              </option>
            ))}
          </select>
        </label>
        {(['PNG', 'SVG', 'CSV'] as const).map((kind) => (
          <button
            key={kind}
            onClick={async () => {
              try {
                setError('');
                await exportFigure(svg.current!, title, kind, () => gridCsv(task, stale, run.unit));
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
              }
            }}
          >
            导出热力图 {kind}
          </button>
        ))}
      </div>
      <p>{status}</p>
      <p aria-label="格点游标">
        {xText} · {yText} · {cursor}
      </p>
      <PhaseDetails terms={selected?.phaseContributions}/>
      {error && <p role="alert">{error}</p>}
      <svg
        ref={svg}
        className="figure-svg"
        viewBox="0 0 735 570"
        role="img"
        aria-label={title + ' · 热力图及切片'}
        fontFamily="system-ui, sans-serif"
        fontSize="12"
        fill="#223549"
      >
        <metadata>{JSON.stringify(meta)}</metadata>
        <defs>
          <pattern id="failed-grid-cell" width="7" height="7" patternUnits="userSpaceOnUse">
            <rect width="7" height="7" fill="#fff9ef" />
            <path d="M-1 1L1 -1M0 7L7 0M6 8L8 6" stroke="#985f34" />
          </pattern>
        </defs>
        <rect width="735" height="570" fill="white" />
        <text x="18" y="23" fontSize="16" fontWeight="600">
          {title} · {metric}
        </text>
        <text x="18" y="43">
          {status}　 Y · {yName} · {yMode === 'log' ? '对数' : '线性'}
        </text>
        {yCells.map((y) =>
          xCells.map((x) => {
            const r = result(x.i, y.i);
            return (
              <rect
                key={y.i + '/' + x.i}
                data-cell={x.i + ',' + y.i}
                data-status={r?.status ?? 'not-computed'}
                x={left + x.lo * width}
                y={top + (1 - y.hi) * height}
                width={(x.hi - x.lo) * width}
                height={(y.hi - y.lo) * height}
                fill={colorFor(r, range, colorScale)}
                stroke="#ffffff"
                strokeWidth=".35"
                onPointerEnter={() => select(x.i, y.i)}
                onClick={() => select(x.i, y.i)}
              />
            );
          }),
        )}
        {yCells.map(
          (c, i) =>
            tick(i, yCells.length) && (
              <text key={i} x={left - 5} y={top + (1 - c.center) * height + 4} textAnchor="end">
                {fmt(c.v)}
              </text>
            ),
        )}
        {xCells.map(
          (c, i) =>
            tick(i, xCells.length) && (
              <text key={i} x={left + c.center * width} y={top + height + 16} textAnchor="middle">
                {fmt(c.v)}
              </text>
            ),
        )}
        <text x={left + width / 2} y="355" textAnchor="middle">
          X · {xName} · {xMode === 'log' ? '对数' : '线性'}
        </text>
        {(() => {
          const x = xCells.find((c) => c.i === column)!,
            y = yCells.find((c) => c.i === row)!;
          return (
            <rect
              x={left + x.lo * width}
              y={top + (1 - y.hi) * height}
              width={(x.hi - x.lo) * width}
              height={(y.hi - y.lo) * height}
              fill="none"
              stroke="#151b21"
              strokeWidth="2"
              pointerEvents="none"
            />
          );
        })()}
        <text x="537" y="77">
          {metric}
        </text>
        <text x="537" y="96">
          {colorScale === 'log' ? '正值对数色阶' : '线性色阶'}
        </text>
        {range ? (
          <>
            {Array.from({ length: 32 }, (_, i) => {
              const u = i / 31,
                signed = range.min < 0 && range.max > 0;
              const v =
                colorScale === 'log'
                  ? Math.exp((1 - u) * Math.log(range.min) + u * Math.log(range.max))
                  : signed
                    ? u < 0.5
                      ? (1 - 2 * u) * range.min
                      : (2 * u - 1) * range.max
                    : (1 - u) * range.min + u * range.max;
              return (
                <rect
                  key={i}
                  x="537"
                  y={109 + (31 - i) * 2.8}
                  width="20"
                  height="3"
                  fill={scalarColor(v, range, colorScale)}
                />
              );
            })}
            <text x="563" y="119">
              {fmt(range.max)}
            </text>
            <text x="563" y="197">
              {fmt(range.min)}
            </text>
            {range.min < 0 && range.max > 0 && (
              <text x="563" y="159">
                0
              </text>
            )}
          </>
        ) : (
          <text x="537" y="130">
            无色阶数据
          </text>
        )}
        {[
          [pendingFill, '未计算'],
          ['url(#failed-grid-cell)', '无效 / 缺失'],
          [zeroFill, '−∞（零功率）'],
          ...(colorScale === 'log' ? [[nonPositiveFill, '非正值（色阶外）']] : []),
        ].map(([fill, label], i) => (
          <g key={label}>
            <rect x="537" y={217 + 20 * i} width="16" height="13" fill={fill} />
            <text x="561" y={228 + 20 * i}>
              {label}
            </text>
          </g>
        ))}
        <text x="18" y="390" fontSize="14" fontWeight="600">
          {rowSlice ? '行切片 · ' + yText : '列切片 · ' + xText}　{metric}
        </text>
        <path d={'M' + left + ' ' + chartTop + 'v' + chartHeight + 'h' + width} fill="none" stroke="#8a9ba8" />
        {sliceRange && (
          <>
            <text x={left - 5} y={projectY(sliceRange.max) + 4} textAnchor="end">
              {fmt(sliceRange.max)}
            </text>
            {sliceRange.max !== sliceRange.min && (
              <text x={left - 5} y={projectY(sliceRange.min) + 4} textAnchor="end">
                {fmt(sliceRange.min)}
              </text>
            )}
          </>
        )}
        <path d={path} fill="none" stroke="#086775" strokeWidth="2" />
        {slice.map((c, i) => (
          <g key={c.i}>
            {c.r?.status === 'ok' && (
              <circle cx={left + c.center * width} cy={projectY(c.r.value)} r="2.4" fill="#086775" />
            )}
            {c.r?.status === 'log-zero' && (
              <text x={left + c.center * width} y={chartTop + chartHeight - 2} textAnchor="middle" fill={zeroFill}>
                −∞
              </text>
            )}
            {tick(i, slice.length) && (
              <text x={left + c.center * width} y="527" textAnchor="middle">
                {fmt(c.v)}
              </text>
            )}
          </g>
        ))}
        <text x={left + width / 2} y="552" textAnchor="middle">
          {rowSlice ? xName : yName}
        </text>
      </svg>
    </section>
  );
}
