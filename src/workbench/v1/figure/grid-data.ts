import { listAnalysisParameters } from '../../../engine/v1/analysis-parameters';
import type { SimulationResult } from '../../../engine/v1/simulation-physics';
import type { FigureAxisControls } from '../../../model/v1/analysis';
import type { SweepTask } from './figure-data';

export type Scale = FigureAxisControls['scale'];

/** Midpoints in display coordinates delimit unequal cells; the cursor stays at the actual sample. */
export function cellAxis(values: readonly number[], scale: Scale) {
  const entries = values
    .map((v, i) => ({ v, i, coordinate: scale === 'log' ? Math.log10(v) : v }))
    .sort((a, b) => a.coordinate - b.coordinate);
  const min = entries[0].coordinate,
    max = entries[entries.length - 1].coordinate;
  const span = max - min;
  const coordinates = entries.map((e) =>
    min === max
      ? 0
      : Number.isFinite(span)
        ? (e.coordinate - min) / span
        : (e.coordinate / 2 - min / 2) / (max / 2 - min / 2),
  );
  const first = coordinates[0],
    last = coordinates[coordinates.length - 1];
  const left = first - (coordinates.length === 1 ? 0.5 : (coordinates[1] - first) / 2);
  const right = last + (coordinates.length === 1 ? 0.5 : (last - coordinates[coordinates.length - 2]) / 2);
  const project = (v: number) => (v - left) / (right - left);
  return entries.map(({ v, i }, j) => ({
    v,
    i,
    center: project(coordinates[j]),
    lo: j ? project((coordinates[j - 1] + coordinates[j]) / 2) : 0,
    hi: j + 1 < coordinates.length ? project((coordinates[j] + coordinates[j + 1]) / 2) : 1,
  }));
}

export function colorRange(results: readonly (SimulationResult | undefined)[], scale: Scale) {
  const values = results.flatMap((r) => (r?.status === 'ok' && (scale === 'linear' || r.value > 0) ? [r.value] : []));
  if (!values.length) return;
  return { min: Math.min(...values), max: Math.max(...values) };
}

export const pendingFill = '#e3e8ef',
  zeroFill = '#41265b',
  nonPositiveFill = '#786b60';
export function colorFor(r: SimulationResult | undefined, range: ReturnType<typeof colorRange>, scale: Scale) {
  if (!r) return pendingFill;
  if (r.status === 'log-zero') return zeroFill;
  if (r.status !== 'ok') return 'url(#failed-grid-cell)';
  if (!range || (scale === 'log' && r.value <= 0)) return nonPositiveFill;
  return scalarColor(r.value, range, scale);
}
export function scalarColor(value: number, range: { min: number; max: number }, scale: Scale) {
  const { min, max } = range;
  const signed = min < 0 && max > 0;
  const norm = (v: number) => (scale === 'log' ? Math.log10(v) : v / (Math.max(Math.abs(min), Math.abs(max)) || 1));
  const t =
    max === min
      ? 0.5
      : signed
        ? 0.5 + (0.5 * value) / (value < 0 ? -min : max)
        : (norm(value) - norm(min)) / (norm(max) - norm(min));
  const a = signed && t < 0.5 ? [31, 89, 148] : [239, 245, 244];
  const b = signed ? (t < 0.5 ? [239, 245, 244] : [168, 49, 38]) : [14, 98, 117];
  const u = signed ? (t < 0.5 ? 2 * t : 2 * t - 1) : t;
  return 'rgb(' + a.map((c, i) => Math.round(c + (b[i] - c) * u)).join(',') + ')';
}

export function portGridMetadata(task:SweepTask) {
  if(!task.input.definition.analysis.spectrum)return {};
  return {parameters:listAnalysisParameters(task.input.project).filter(p=>p.value!==undefined).map(({binding,origin,value})=>({binding,origin,value})),
    diagnostics:task.points.flatMap(p=>p.diagnostics.map(d=>({x:p.x,y:p.y,...d}))),method:task.points[0]?.results[0]?.result.method,
    reference:task.points[0]?.results[0]?.result.reference};
}
export function gridCsv(task: SweepTask, stale: boolean, unit: string) {
  const { xs, ys } = task.grid;
  const phase = task.input.definition.analysis.modelId === 'ssb-phase';
  const q = (row: unknown[]) => row.map((v) => '"' + String(v ?? '').replaceAll('"', '""') + '"').join(',');
  const rows = [
    q([
      'task',
      'run_status',
      'stale',
      'x',
      'x_unit',
      'y',
      'y_unit',
      'metric',
      'unit',
      'value',
      'status',
      'reason',
      'conditions',
      ...(phase ? ['ssb_contributions_dBc_per_Hz'] : []),
    ]),
  ];
  const def = task.input.definition;
  const conditions = JSON.stringify({
    revision: task.input.revision,
    project: task.input.project.id,
    definition: def,
    xControl: task.control,
    yControl: task.secondControl,
    ...portGridMetadata(task),
  });
  for (const [j, y] of ys!.entries())
    for (const [i, x] of xs.entries()) {
      const r = task.points[j * xs.length + i]?.results[0]?.result;
      rows.push(
        q([
          task.taskId,
          task.status,
          stale,
          x,
          task.control.unit,
          y,
          task.secondControl!.unit,
          def.analysis.observations[0].metricId,
          unit,
          r?.status === 'ok' ? r.value : r?.status === 'log-zero' ? '-Infinity' : '',
          r?.status ?? 'not-computed',
          r && 'reason' in r ? r.reason : '',
          i === 0 && j === 0 ? conditions : '',
            ...(phase ? [r?.phaseContributions ? JSON.stringify(r.phaseContributions) : ''] : []),
        ]),
      );
    }
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}
