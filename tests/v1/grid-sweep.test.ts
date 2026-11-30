import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analysisPointSnapshot } from '../../src/engine/v1/analysis-parameters';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { createAnalysisSweepRunner, type SweepAxis } from '../../src/engine/v1/analysis-sweep';
import type { AnalysisConfiguration, ParameterBinding } from '../../src/model/v1/analysis';
import type { Project } from '../../src/model/v1/types';
import { groupModule } from '../../src/state/v1/group-module';
import { createProjectStore } from '../../src/state/v1/project-store';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import { defaultFigure, prepareFigure } from '../../src/workbench/v1/figure/figure-data';
import { cellAxis, colorFor, colorRange, gridCsv, pendingFill } from '../../src/workbench/v1/figure/grid-data';

const example = (name = 'v1-mzm-dml') =>
  parseProjectJson(readFileSync(new URL('../../examples/' + name + '.json', import.meta.url), 'utf8'));
const bind = (instancePath: string[], parameterId: string) => ({ instancePath, parameterId });
const parameter = (binding: ParameterBinding) => ({ kind: 'parameter' as const, binding });
const list = (...values: number[]) => ({ mode: 'list' as const, values });
const fixed = (value: number) => ({ kind: 'fixed' as const, value });
const bias = bind(['mzm'], 'biasDeg'),
  power = bind(['laser'], 'power');
const analysis: AnalysisConfiguration = {
  id: 'grid',
  name: 'MZM',
  modelId: 'link-budget',
  modelVersion: '1',
  frequencyGHz: 1,
  excitation: { inputPowerDbm: 0 },
  observations: [{ metricId: 'gain', target: { kind: 'link', linkId: 'mzm-link' } }],
};
const x = { axis: parameter(bias), sampling: { mode: 'linear' as const, start: 0, stop: 180, count: 11 } };
const y = { axis: parameter(power), sampling: { mode: 'linear' as const, start: 11, stop: 23, count: 13 } };

test('143 MZM cells match independent points and 1D sweeps in both directions', async () => {
  const project = example(),
    store = createProjectStore(project),
    before = store.getSnapshot();
  const runner = createAnalysisSweepRunner(store);
  const task = runner.start({ analysis, ...x, second: y });
  await task.done;
  assert.equal(task.status, 'complete');
  assert.equal(task.points.length, 143);
  for (const point of task.points) {
    const o = [
      { binding: bias, value: fixed(point.x) },
      { binding: power, value: fixed(point.y!) },
    ];
    assert.deepEqual(point.results, solveAnalysisPoint(project, analysis, o).results);
  }
  for (const row of [0, 6, 12]) {
    const baseline = analysisPointSnapshot(project, [{ binding: power, value: fixed(task.grid.ys![row]) }]).snapshot;
    const one = createAnalysisSweepRunner(createProjectStore(baseline));
    const line = one.start({ analysis, ...x });
    await line.done;
    assert.deepEqual(
      line.points.map((p) => p.results),
      task.points.slice(row * 11, row * 11 + 11).map((p) => p.results),
    );
    one.dispose();
  }
  for (const col of [0, 5, 10]) {
    const baseline = analysisPointSnapshot(project, [{ binding: bias, value: fixed(task.grid.xs[col]) }]).snapshot;
    const one = createAnalysisSweepRunner(createProjectStore(baseline));
    const line = one.start({ analysis, ...y });
    await line.done;
    assert.deepEqual(
      line.points.map((p) => p.results),
      task.points.filter((_, i) => i % 11 === col).map((p) => p.results),
    );
    one.dispose();
  }
  const reference = task.points[6 * 11 + 5].results[0].result;
  assert.ok(reference.status === 'ok' && Math.abs(reference.value + 21.196241572) < 1e-6);
  assert.equal(before, store.getSnapshot());
  runner.dispose();
});

test('two mapped child axes reject before replacement, independent instances and independent stimuli can run', async () => {
  const project = example('v1-project');
  const a = parameter(bind(['TX_A', 'mzm'], 'insertionLoss')),
    b = parameter(bind(['TX_B', 'mzm'], 'insertionLoss'));
  const loss = project.moduleDefinitions.find((m) => m.id === 'tx')!.parameters!.find((p) => p.id === 'insertionLoss')!;
  const mapped: Project = {
    ...project,
    moduleDefinitions: project.moduleDefinitions.map((m) =>
      m.id !== 'system'
        ? m
        : {
            ...m,
            parameters: [{ ...loss, id: 'rootLoss', defaultValue: fixed(4) } as typeof loss],
            parameterMappings: ['TX_A', 'TX_B'].map((instanceId) => ({
              parameterId: 'rootLoss',
              target: { instanceId, parameterId: 'insertionLoss' },
            })),
          },
    ),
  };
  const d = {
    analysis: { ...analysis, observations: [{ metricId: 'gain', target: { kind: 'link' as const, linkId: 'full' } }] },
    axis: a,
    sampling: list(2, 5),
    second: { axis: b, sampling: list(3, 6) },
  };
  const runner = createAnalysisSweepRunner(createProjectStore(mapped));
  const base = runner.start({ ...d, second: undefined });
  assert.throws(() => runner.start(d), /来源冲突.*rootLoss/);
  assert.equal(runner.current, base);
  await base.done;
  assert.equal(base.status, 'complete');
  runner.dispose();
  const independent = createAnalysisSweepRunner(createProjectStore(project));
  const both = independent.start(d);
  await both.done;
  assert.deepEqual(both.control.effective?.instancePath, ['TX_A']);
  assert.deepEqual(both.secondControl?.effective?.instancePath, ['TX_B']);
  assert.equal(both.points[0].results[0].result.status, 'ok');
  assert.notDeepEqual(both.points[0].results, both.points[1].results);
  assert.deepEqual(both.points[0].results, both.points[2].results);
  independent.dispose();
  const mzm = createAnalysisSweepRunner(createProjectStore(example()));
  const endpoint = { instancePath: ['laser'], portId: 'OPT_OUT' };
  const excitation: SweepAxis = { kind: 'excitation', id: 'opticalPowerDbm', endpoint };
  const withSource = { ...analysis, excitation: { inputPowerDbm: 0, opticalSources: [{ endpoint }] } };
  assert.throws(
    () => mzm.start({ analysis: withSource, ...y, second: { axis: excitation, sampling: list(3, 6) } }),
    /来源冲突/,
  );
  const mixed = mzm.start({ analysis: withSource, ...x, second: { axis: excitation, sampling: list(13, 17) } });
  await mixed.done;
  assert.equal(mixed.points[5].results[0].result.status, 'ok');
  assert.notDeepEqual(mixed.points[5].results, mixed.points[16].results);
  mzm.dispose();
});

test('grid limits, partial results, replacement and project revision remain isolated', async () => {
  const store = createProjectStore(example()),
    before = store.getSnapshot(),
    runner = createAnalysisSweepRunner(store);
  const d = { analysis, ...x, second: y },
    large = { mode: 'linear' as const, start: 1, stop: 65, count: 65 };
  const cancelled = runner.start(d, (p) => {
    if (p.completed === 7) cancelled.cancel();
  });
  assert.throws(() => runner.start({ ...d, sampling: large, second: { ...y, sampling: large } }), /4225.*4096/);
  assert.throws(() => runner.start({ ...d, sampling: list(1, 1) }), /唯一/);
  assert.throws(
    () =>
      runner.start({
        ...d,
        analysis: { ...analysis, observations: [...analysis.observations, ...analysis.observations] },
      }),
    /一个标量/,
  );
  await cancelled.done;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.points.length, 7);
  const csv = gridCsv(cancelled, false, 'dB');
  assert.equal(csv.match(/"not-computed"/g)?.length, 136);
  let replacement: typeof cancelled | undefined;
  const old = runner.start(d, () => {
    replacement = runner.start({ ...d, sampling: list(90), second: { ...y, sampling: list(17) } });
  });
  await old.done;
  assert.ok(replacement);
  await replacement.done;
  assert.equal(old.status, 'stale');
  assert.equal(old.points.length, 1);
  assert.equal(replacement.points.length, 1);
  assert.equal(store.getSnapshot(), before);
  store.commit(
    (p) => analysisPointSnapshot(p, [{ binding: bind(['mzm'], 'intrinsicLoss'), value: fixed(8) }]).snapshot,
  );
  assert.equal(replacement.status, 'stale');
  const updated = runner.start({ ...d, sampling: list(90), second: { ...y, sampling: list(17) } });
  await updated.done;
  assert.notDeepEqual(updated.points[0].results, replacement.points[0].results);
  runner.dispose();
});

test('actual cell centers, constant color, invalid and uncomputed cells retain different meanings', async () => {
  for (const [mode, fraction] of [
    ['linear', 1 / 9],
    ['log', Math.log10(2)],
  ] as const) {
    const cells = cellAxis([10, 1, 2], mode);
    assert.deepEqual(
      cells.map((c) => c.i),
      [1, 2, 0],
    );
    assert.ok(Math.abs((cells[1].center - cells[0].center) / (cells[2].center - cells[0].center) - fraction) < 1e-12);
  }
  const runner = createAnalysisSweepRunner(createProjectStore(example()));
  const task = runner.start({
    analysis,
    axis: parameter(bind(['mzm'], 'vPi')),
    sampling: list(0, 5),
    second: { axis: { kind: 'excitation', id: 'inputPowerDbm' }, sampling: list(-10, 0, 10) },
  });
  await task.done;
  const results = task.points.map((p) => p.results[0].result);
  const range = colorRange(results, 'linear');
  assert.ok(range);
  assert.equal(range.min, range.max);
  assert.equal(results[0].status, 'outside-domain');
  assert.equal(results[1].status, 'ok');
  assert.equal(colorFor(results[0], range, 'linear'), 'url(#failed-grid-cell)');
  assert.equal(colorFor(undefined, range, 'linear'), pendingFill);
  assert.equal(colorFor(results[1], range, 'linear'), colorFor(results[5], range, 'linear'));
  assert.equal(colorRange(results, 'log'), undefined);
  runner.dispose();
});

test('saved grid follows grouping and JSON round-trip without computed samples', () => {
  const project = example(),
    cfg = defaultFigure(project.namedLinks![0]);
  cfg.scanParameters = [bias];
  cfg.figure = {
    ...cfg.figure,
    axis: 'parameter',
    second: {
      axis: 'parameter',
      grid: 'list',
      start: '1',
      stop: '2',
      spacing: '2',
      list: '11,17',
      scale: 'linear',
      binding: power,
      colorScale: 'log',
    },
  };
  const grouped = groupModule({ ...project, analyses: [cfg] }, [['mzm'], ['laser']], 'TX', 'tx-unit', 'tx-def');
  const json = serializeProjectJson(grouped),
    reopened = parseProjectJson(json).analyses![0];
  assert.deepEqual(reopened.scanParameters, [bind(['tx-unit', 'mzm'], 'biasDeg')]);
  assert.deepEqual(reopened.figure!.second!.binding, bind(['tx-unit', 'laser'], 'power'));
  assert.deepEqual(reopened.observations, cfg.observations);
  assert.equal(reopened.figure!.second!.colorScale, 'log');
  const prepared = prepareFigure({ ...reopened, figure: reopened.figure! });
  assert.equal(prepared.count, 22);
  assert.deepEqual(reopened, JSON.parse(JSON.stringify(grouped.analyses![0])));
  assert.ok(!('points' in reopened.figure!.second!));
});
