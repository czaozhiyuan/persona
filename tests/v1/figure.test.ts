import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAnalysisSweepRunner } from '../../src/engine/v1/analysis-sweep';
import { groupModule } from '../../src/state/v1/group-module';
import { removeTopologyInstance } from '../../src/state/v1/remove-topology-object';
import { createProjectStore } from '../../src/state/v1/project-store';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import {
  defaultFigure,
  describeRun,
  prepareFigure,
  plottedY,
  seriesFor,
  csvFor,
  type FigureConfig,
} from '../../src/workbench/v1/figure/figure-data';

const example = () =>
  parseProjectJson(readFileSync(new URL('../../examples/v1-project.json', import.meta.url), 'utf8'));
const roundTrip = (p: ReturnType<typeof example>) => parseProjectJson(serializeProjectJson(p));
const pd = { instancePath: ['RX_A', 'pd'], portId: 'IN' };

test('saved figure references track grouping, remain distinct from a captured comparison, and report deletion', async () => {
  const original = example();
  const cfg = defaultFigure(original.namedLinks!.find((l) => l.id === 'full'));
  cfg.scanParameters = [{ instancePath: pd.instancePath, parameterId: 'responsivity' }];
  cfg.figure = { ...cfg.figure, axis: 'parameter', grid: 'list', list: '1, 0, -1, 2' };
  cfg.observations = [
    { metricId: 'gain', target: { kind: 'link', linkId: 'full' } },
    { metricId: 'pd-current', target: { kind: 'link', linkId: 'full', endpoint: pd } },
  ];
  const runner = createAnalysisSweepRunner(createProjectStore(original));
  const t = runner.start(prepareFigure(cfg).definition);
  await t.done;
  const capture = {
    id: 1,
    taskId: t.taskId,
    revision: 0,
    time: 'sample',
    axisLabel: '响应度',
    names: ['Gain', 'PD 平均电流'],
    project: t.input.project,
    analysis: t.input.definition.analysis,
    controls: cfg.figure,
  };
  const run = describeRun(t, capture);
  const gain = t.points.map((p) => p.results[0].result);
  assert.deepEqual(
    gain.map((r) => r.status),
    ['ok', 'log-zero', 'outside-domain', 'ok']
  );
  assert.equal(plottedY(gain[1], -160), -160);
  assert.equal(plottedY(gain[2], -160), undefined);
  const series = seriesFor([run]);
  const csv = csvFor(series, { current: run, stale: true, retained: [run] });
  assert.match(csv, /"stale","true"/);
  assert.match(csvFor(series, { current: run, stale: false, retained: [] }), /"current","false"/);
  assert.match(csvFor(series, { stale: true, retained: [run] }), /"comparison","true"/);
  assert.match(csv, /"0","gain","dB","","log-zero"/);
  assert.match(csv, /"-1","gain","dB","","outside-domain"/);
  assert.match(csv, /"0","pd-current","A","0","ok"/);
  const project = roundTrip({ ...original, analyses: [{ ...cfg, figure: { ...cfg.figure, comparisons: [capture] } }] });
  const grouped = roundTrip(groupModule(project, [['RX_A'], ['RX_B']], '组合', 'new-group', 'new-def'));
  const saved = grouped.analyses![0] as FigureConfig;
  assert.deepEqual(saved.scanParameters![0].instancePath, ['new-group', 'RX_A', 'pd']);
  assert.deepEqual(saved.observations[1].target.endpoint!.instancePath, ['new-group', 'RX_A', 'pd']);
  const historical = saved.figure.comparisons![0];
  assert.deepEqual(historical.analysis.scanParameters![0].instancePath, ['RX_A', 'pd']);
  assert.equal('analyses' in historical.project, false);
  assert.equal('layout' in historical.project, false);
  const live = createAnalysisSweepRunner(createProjectStore(grouped));
  const moved = live.start(prepareFigure(saved).definition);
  await moved.done;
  assert.deepEqual(
    moved.points.map((p) => p.results[0].result.status),
    gain.map((r) => r.status)
  );
  const deleted = roundTrip(removeTopologyInstance(grouped, 'new-def', 'RX_A'));
  const invalid = createAnalysisSweepRunner(createProjectStore(deleted));
  assert.throws(() => invalid.start(prepareFigure(deleted.analyses![0] as FigureConfig).definition), /不存在/);
  runner.dispose();
  live.dispose();
  invalid.dispose();
});

test('figure controls preserve real x values and reject an invalid logarithmic display before running', () => {
  const p = example(),
    cfg = defaultFigure(p.namedLinks!.find((l) => l.id === 'full'));
  cfg.figure = { ...cfg.figure, grid: 'list', scale: 'log', list: '1, 2, 10' };
  assert.deepEqual(prepareFigure(cfg).definition.sampling, { mode: 'list', values: [1, 2, 10] });
  cfg.figure.list = '1,0,10';
  assert.throws(() => prepareFigure(cfg), /对数横轴/);
});
