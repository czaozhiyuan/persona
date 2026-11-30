import type {
  AnalysisConfiguration,
  FigureComparison,
  FigureAxisControls,
  FigureSettings,
  ParameterBinding,
} from '../../../model/v1/analysis';
import { observationVisibilityKeys } from '../../../model/v1/analysis';
import { sweepGrid, type createAnalysisSweepRunner, type SweepAxis, type SweepDefinition } from '../../../engine/v1/analysis-sweep';
import { sweepValues, type SweepSampling } from '../../../engine/v1/sweep-sampling';
import { analysisModels, isLocalDistortion, type ResultMetadata } from '../../../engine/v1/analysis-model';
import type { SimulationResult } from '../../../engine/v1/simulation-physics';
import type { EndpointRef } from '../../../model/v1/types';
import type { NamedLink } from '../../../model/v1/topology';
import type { LinkOptions } from '../links/link-options';

export type FigureConfig = AnalysisConfiguration & { figure: FigureSettings };
export type SweepTask = ReturnType<ReturnType<typeof createAnalysisSweepRunner>['start']>;
export type FigureRun = {
  task: SweepTask;
  capture: FigureComparison;
  axis: string;
  names: string[];
  timestamp: string;
  parameters: { binding: ParameterBinding; value: unknown; unit?: string; origin: ParameterBinding }[];
};

export function describeRun(task: SweepTask, capture: FigureComparison): FigureRun {
  const model = analysisModels.find(
    (m) => m.id === capture.analysis.modelId && m.version === capture.analysis.modelVersion
  )!;
  const parameters = model
    .parameters(task.input.project)
    .filter((p) => p.value !== undefined)
    .map((p) => ({
      binding: p.binding,
      value: p.value,
      origin: p.origin,
      unit: p.parameter.kind === 'numeric' ? p.parameter.unit : undefined,
    }));
  return { task, capture, axis: capture.axisLabel, names: capture.names, timestamp: capture.time, parameters };
}
export const snapshotInfo = (run: FigureRun) => ({
  run: run.capture.id,
  task: run.capture.taskId,
  time: run.timestamp,
  revision: run.capture.revision,
  project: run.task.input.project.id,
  projectName: run.task.input.project.name,
  axis: run.axis,
  unit: run.task.control.unit,
  effective: run.task.control.effective,
  definition: run.task.input.definition,
  parameters: run.parameters,
  ...(run.capture.analysis.spectrum && {diagnostics:run.task.points.flatMap(p=>p.diagnostics.map(d=>({x:p.x,...d}))) }),
});
export const formatNumber = (n: number) => Number(n.toPrecision(7)).toString();
export const resultText = (r: SimulationResult) =>
  r.status === 'ok' ? formatNumber(r.value) : r.status === 'log-zero' ? '−∞（零功率）' : r.reason;
export function defaultFigure(link?: NamedLink): FigureConfig {
  return {
    id: crypto.randomUUID(),
    name: 'Figure 1',
    modelId: 'link-budget',
    modelVersion: '1',
    frequencyGHz: link?.trial?.frequencyGHz ?? 1,
    excitation: { inputPowerDbm: link?.trial?.inputPowerDbm ?? 0, opticalSources: link?.trial?.opticalSources, noiseBandwidthHz: link?.trial?.noiseBandwidthHz },
    observations: link ? [{ metricId: 'gain', target: { kind: 'link', linkId: link.id } }] : [],
    figure: {
      axis: 'frequencyGHz',
      grid: 'linear-count',
      start: '0',
      stop: '10',
      spacing: '11',
      list: '1, 2, 10',
      scale: 'linear',
      auto: false,
      hiddenMetrics: [],
    },
  };
}

function numeric(input: string) {
  if (!input.trim() || !Number.isFinite(Number(input))) throw new Error('采样值须为有限数值。');
  return Number(input);
}

function dimension(config: FigureConfig, f: FigureAxisControls, binding: ParameterBinding | undefined, label: string) {
  let sampling: SweepSampling;
  if (f.grid === 'list')
    sampling = {
      mode: 'list',
      values: f.list
        .trim()
        .split(/[\s,，;；]+/)
        .map(numeric),
    };
  else {
    const range = { start: numeric(f.start), stop: numeric(f.stop) },
      n = numeric(f.spacing);
    if (f.grid === 'linear-step') sampling = { mode: 'linear', ...range, step: n };
    else if (f.grid === 'log-ratio') sampling = { mode: 'log', ...range, ratio: n };
    else sampling = { mode: f.grid === 'linear-count' ? 'linear' : 'log', ...range, count: n };
  }
  const xs = sweepValues(sampling);
  if (f.scale === 'log' && xs.some((x) => x <= 0)) throw new Error(label === 'X' ? '对数横轴需要全部 X 值大于零。' : '对数纵轴需要全部 Y 值大于零。');
  let axis: SweepAxis;
  if (f.axis === 'parameter') {
    if (!binding) throw new Error('请选择 ' + label + ' 轴参数。');
    axis = { kind: 'parameter', binding };
  } else if (f.axis === 'opticalPowerDbm') {
    const source = config.excitation?.opticalSources?.[0];
    if (!source) throw new Error('请选择扫描光源。');
    axis = { kind: 'excitation', id: f.axis, endpoint: source.endpoint, channelId: source.channelId };
  } else axis = { kind: 'excitation', id: f.axis };
  return { axis, sampling };
}

export function prepareFigure(config: FigureConfig) {
  const { figure, ...analysis } = config;
  if (!analysis.observations.length) throw new Error('请至少选择一个 Y 指标。');
  if (figure.second && analysis.observations.length !== 1) throw new Error('二维扫描须选择一个标量指标。');
  const x = dimension(config, figure, config.scanParameters?.[0], 'X');
  const y = figure.second && dimension(config, figure.second, figure.second.binding, 'Y');
  const definition: SweepDefinition = { analysis, ...x, ...(y && { second: y }) };
  const grid = sweepGrid(definition);
  return { definition, count: grid.total, nx: grid.xs.length, ny: grid.ys?.length };
}

export function linkOpticalPort(options: LinkOptions, link?: NamedLink) {
  if (!link) return;
  const trace = options.resolveNamedLink(link).trace;
  const pd = trace?.conversions.find((edge) => edge.kind === 'oe');
  return pd && trace?.edges[pd.edgeIndex].from.ref;
}
export function observation(metric: ResultMetadata, modelId: string, linkId: string, endpoint?: EndpointRef) {
  return {
    metricId: metric.id,
    target:
      modelId === 'optical-port' || modelId === 'port-spectrum' || modelId === 'modulator-field' || modelId === 'microring'
        ? { kind: 'port' as const, endpoint: endpoint ?? { instancePath: [], portId: '' } }
        : { kind: 'link' as const, linkId, ...((metric.portType === 'OPTICAL' || isLocalDistortion(metric.id)) && { endpoint }) },
  };
}

export function seriesFor(runs: readonly FigureRun[]) {
  return runs.flatMap((run) => {
    const config = run.task.input.definition.analysis;
    const model = analysisModels.find((m) => m.id === config.modelId && m.version === config.modelVersion);
    const visibilityKeys = observationVisibilityKeys(config.modelId,config.observations);
    return config.observations.map((o, index) => {
      const meta = model!.results.find((m) => m.id === o.metricId)!;
      return {
        run,
        index,
        metric: o.metricId,
        visibilityKey: visibilityKeys[index],
        label: run.names[index],
        unit: meta.unit,
        id: run.capture.id + '/' + index,
        group: JSON.stringify([run.axis, run.task.control.unit, meta.unit]),
      };
    });
  });
}
export type FigureSeries = ReturnType<typeof seriesFor>[number];
export function valueAt(series: FigureSeries, index: number) {
  return series.run.task.points[index].results[series.index].result;
}
export function plottedY(r: SimulationResult, floor: number) {
  return r.status === 'log-zero' ? floor : r.status === 'ok' ? r.value : undefined;
}
export function csvFor(series: FigureSeries[], view: { current?: FigureRun; stale: boolean; retained: readonly FigureRun[] }) {
  const includePhase = series.some(s => s.run.capture.analysis.modelId === 'ssb-phase');
  const rows: string[] = [];
  const line = (items: unknown[]) =>
    rows.push(items.map((v) => '"' + String(v ?? '').replaceAll('"', '""') + '"').join(','));
  line([
    'project',
    'series',
    'role',
    'retained',
    'run',
    'task',
    'revision',
    'time',
    'x_axis',
    'x_unit',
    'x',
    'metric',
    'y_unit',
    'value',
    'status',
    'reason',
    'reference',
    'method',
    'conditions',
    'baseline_parameters',
    ...(includePhase ? ['ssb_contributions_dBc_per_Hz'] : []),
    ...(series.some(s=>s.run.capture.analysis.spectrum) ? ['diagnostics'] : []),
  ]);
  for (const s of series) {
    const info = snapshotInfo(s.run),
      conditions = JSON.stringify(info.definition);
    s.run.task.points.forEach((p, i) => {
      const r = valueAt(s, i);
      line([
        info.projectName,
        s.label,
        s.run === view.current ? (view.stale ? 'stale' : 'current') : 'comparison',
        view.retained.includes(s.run),
        info.run,
        info.task,
        info.revision,
        info.time,
        s.run.axis,
        info.unit,
        p.x,
        s.metric,
        r.unit,
        r.status === 'ok' ? r.value : '',
        r.status,
        'reason' in r ? r.reason : '',
        JSON.stringify(r.reference),
        r.method,
        conditions,
        i === 0 && s === series.find((first) => first.run === s.run) ? JSON.stringify(info.parameters) : '',
        ...(includePhase ? [r.phaseContributions ? JSON.stringify(r.phaseContributions) : ''] : []),
        ...(series.some(s=>s.run.capture.analysis.spectrum) ? [JSON.stringify(p.diagnostics)] : []),
      ]);
    });
  }
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}
