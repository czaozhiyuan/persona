import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAnalysisSweepRunner, type SweepAxis } from '../../src/engine/v1/analysis-sweep';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { maxSweepPoints, maxSweepReadings, sweepValues, type SweepSampling } from '../../src/engine/v1/sweep-sampling';
import type { AnalysisConfiguration, ParameterBinding } from '../../src/model/v1/analysis';
import type { Project } from '../../src/model/v1/types';
import { createProjectStore } from '../../src/state/v1/project-store';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';

const example = () => parseProjectJson(readFileSync(new URL('../../examples/v1-project.json', import.meta.url), 'utf8'));
const pd = { instancePath: ['RX_A', 'pd'], portId: 'IN' };
const laser = { instancePath: ['TX_A', 'laser'], portId: 'OUT' };
const analysis: AnalysisConfiguration = {
  id: 'scan', name: '对照', modelId: 'link-budget', modelVersion: '1',
  frequencyGHz: 2, excitation: { inputPowerDbm: -5 },
  observations: ['gain', 'rf-output-power', 'optical-power', 'pd-current'].map((metricId, i) =>
    ({ metricId, target: { kind: 'link', linkId: 'full', ...(i >= 2 && { endpoint: pd }) } }))
};
const frequency: SweepAxis = { kind: 'excitation', id: 'frequencyGHz' };
const list = (...values: number[]): SweepSampling => ({ mode: 'list', values });
const fixed = (value: number) => ({ kind: 'fixed' as const, value });
const bind = (instancePath: readonly string[], parameterId: string): ParameterBinding => ({ instancePath, parameterId });

test('linear, log and list produce actual ascending, descending and nonuniform samples; invalid grids fail before solving', () => {
  assert.deepEqual(sweepValues({ mode: 'linear', start: 0, stop: 0.3, step: 0.1 }), [0, 0.1, 0.2, 0.3]);
  assert.deepEqual(sweepValues({ mode: 'linear', start: 1, stop: 0, step: -0.4 }), [1, 0.6, 0.19999999999999996]);
  assert.deepEqual(sweepValues({ mode: 'linear', start: 1, stop: 2, count: 5 }), [1, 1.25, 1.5, 1.75, 2]);
  for (const sampling of [{ mode: 'log', start: 100, stop: 1, count: 3 }, { mode: 'log', start: 100, stop: 1, ratio: 0.1 }] as const) {
    const xs = sweepValues(sampling);
    assert.equal(xs.length, 3); assert.equal(xs[0], 100); assert.equal(xs[2], 1); assert.ok(Math.abs(xs[1] - 10) < 1e-12);
  }
  assert.deepEqual(sweepValues({ mode: 'linear', start: -1e308, stop: 1e308, step: 1e308 }), [-1e308, 0, 1e308]);
  assert.deepEqual(sweepValues(list(2, 1.125, 1.125, 2.02)), [2, 1.125, 1.125, 2.02]);
  assert.deepEqual(sweepValues({ mode: 'linear', start: 0, stop: 0, count: 1 }), [0]);
  for (const sampling of [
    { mode: 'linear', start: 0, stop: 1, step: -1 }, { mode: 'linear', start: 1, stop: 0, step: 0 },
    { mode: 'log', start: -1, stop: 1, count: 2 }, { mode: 'log', start: 0, stop: 1, count: 2 },
    { mode: 'log', start: 1, stop: 100, ratio: 0.1 }, { mode: 'linear', start: 0, stop: 1, count: 1.5 },
    { mode: 'linear', start: 0, stop: maxSweepPoints, step: 1 }, list(1, NaN), list(),
    { mode: 'linear', start: 1e16, stop: 1e16 + 8, step: 0.5 },
  ] as const) assert.throws(() => sweepValues(sampling), /扫描|点数/);
});

test('one solver handles frequency, RF and optical excitation and registered instance parameters without accumulating overlays', async () => {
  const store = createProjectStore(example()), before = store.getSnapshot(), runner = createAnalysisSweepRunner(store);
  const unchanged = serializeProjectJson(before.project);
  const local: AnalysisConfiguration = {
    ...analysis, modelId: 'optical-port',
    excitation: { opticalSources: [{ endpoint: laser, channelId: 'DWDM_CH28' }] },
    observations: [{ metricId: 'optical-power', target: { kind: 'port', endpoint: laser } }]
  };
  const xs = [1.5, 2, 2.25];
  const configs: { axis: SweepAxis; config: AnalysisConfiguration }[] = [
    { axis: frequency, config: analysis },
    { axis: { kind: 'excitation', id: 'inputPowerDbm' }, config: analysis },
    { axis: { kind: 'excitation', id: 'opticalPowerDbm', endpoint: laser, channelId: 'DWDM_CH28' }, config: local },
    ...[bind(laser.instancePath, 'power'), bind(['TX_A', 'mzm'], 'insertionLoss'), bind(['TX_A', 'mzm'], 'vPi')].map(binding =>
      ({ axis: { kind: 'parameter' as const, binding }, config: analysis })),
  ];
  for (const { axis, config } of configs) {
    const task = runner.start({ analysis: config, axis, sampling: list(...xs) });
    await task.done;
    assert.equal(task.status, 'complete'); assert.equal(task.failure, undefined);
    assert.deepEqual(task.points.map(p => p.x), xs);
    for (const point of task.points) {
      const x = point.x;
      const c = axis.kind === 'parameter' ? config : axis.id === 'frequencyGHz' ? { ...config, frequencyGHz: x }
        : axis.id === 'inputPowerDbm' ? { ...config, excitation: { inputPowerDbm: x } }
          : { ...config, excitation: { opticalSources: [{ endpoint: laser, channelId: 'DWDM_CH28' as const, powerDbm: x }] } };
      const expected = solveAnalysisPoint(before.project, c, task.control.effective ? [{ binding: task.control.effective, value: fixed(x) }] : []);
      assert.deepEqual(point.results, expected.results);
      assert.deepEqual(point.diagnostics, []);
    }
    if (axis.kind === 'excitation' && axis.id === 'inputPowerDbm') {
      assert.deepEqual(task.points.map(p => p.results[0].result), Array(3).fill(task.points[0].results[0].result));
      assert.notDeepEqual(task.points[0].results[1].result, task.points[2].results[1].result);
    }
  }
  assert.equal(store.getSnapshot(), before); assert.equal(serializeProjectJson(before.project), unchanged);
  runner.dispose();
});

test('a mapped child sweeps its actual source and reports both affected branches; an independent twin stays isolated', async () => {
  const original = example();
  const loss = original.moduleDefinitions.find(m => m.id === 'tx')!.parameters!.find(p => p.id === 'insertionLoss')!;
  assert.equal(loss.kind, 'numeric');
  const root = bind([], 'rootLoss'), child = bind(['TX_A', 'mzm'], 'insertionLoss');
  const project: Project = {
    ...original, moduleDefinitions: original.moduleDefinitions.map(m => m.id !== 'system' ? m : {
      ...m, parameters: [{ ...loss, id: root.parameterId, defaultValue: fixed(4) }],
      instances: m.instances.map(i => ['TX_A', 'TX_B'].includes(i.id) ? { ...i, name: '同名发送机' } : i),
      parameterMappings: ['TX_A', 'TX_B'].map(instanceId => ({ parameterId: 'rootLoss', target: { instanceId, parameterId: 'insertionLoss' } })),
    })
  };
  const store = createProjectStore(project), runner = createAnalysisSweepRunner(store);
  const task = runner.start({ analysis: { ...analysis, scanParameters: [child] }, axis: { kind: 'parameter', binding: child }, sampling: list(3, -1, 5) });
  await task.done;
  assert.deepEqual(task.control.effective, root);
  assert.deepEqual(task.control.affected, [root, bind(['TX_A'], 'insertionLoss'), bind(['TX_B'], 'insertionLoss'), child, bind(['TX_B', 'mzm'], 'insertionLoss')]);
  assert.deepEqual(task.points.map(p => p.results[0].result.status), ['ok', 'outside-domain', 'ok']);
  assert.ok(task.points[1].results.every(r => r.result.status === 'outside-domain'));
  assert.deepEqual(task.points[1].diagnostics[0].binding, root);
  const separate = createAnalysisSweepRunner(createProjectStore(original));
  const twin = separate.start({ analysis, axis: { kind: 'parameter', binding: bind(['TX_B', 'mzm'], 'insertionLoss') }, sampling: list(3, 9) });
  await twin.done;
  assert.deepEqual(twin.points[0].results, twin.points[1].results);
  assert.deepEqual(twin.control.affected, [bind(['TX_B'], 'insertionLoss'), bind(['TX_B', 'mzm'], 'insertionLoss')]);
  separate.dispose(); runner.dispose();
});

test('physical zero, missing excitation and isolated bad frequency are distinct from a failed task', async () => {
  const runner = createAnalysisSweepRunner(createProjectStore(example()));
  const d = { analysis, axis: frequency, sampling: list(1, 68, 2) };
  const task = runner.start(d); await task.done;
  assert.deepEqual(task.points.map(p => p.results[0].result.status), ['ok', 'outside-domain', 'ok']);
  const dark = runner.start({ ...d, axis: { kind: 'parameter', binding: bind(['RX_A', 'pd'], 'responsivity') }, sampling: list(0, 1) });
  await dark.done;
  assert.deepEqual(dark.points[0].results.map(r => r.result.status), ['log-zero', 'log-zero', 'ok', 'ok']);
  const current = dark.points[0].results[3].result;
  assert.equal(current.status, 'ok'); assert.equal(current.value, 0);
  const missing = runner.start({ ...d, analysis: { ...analysis, excitation: undefined } }); await missing.done;
  assert.equal(missing.points[0].results[0].result.status, 'missing');
  assert.throws(() => runner.start({ ...d, axis: { kind: 'parameter', binding: bind(['missing'], 'vPi') } }), /参数不存在/);
  assert.throws(() => runner.start({ ...d, analysis: { ...analysis, observations: [] } }), /指标/);
  assert.throws(() => runner.start({ ...d, analysis: { ...analysis, observations: Array(maxSweepReadings).fill(analysis.observations[0]) } }), /乘积/);
  assert.throws(() => runner.start({ ...d, analysis: { ...analysis, modelVersion: 'new' } }), /版本/);
  runner.dispose();
});

test('cancellation, failure, supersession and project edits preserve input snapshots, JSON and undo history', async () => {
  const store = createProjectStore(example());
  assert.equal(store.commit(p => ({ ...p, name: '已有修改' })).ok, true);
  const runner = createAnalysisSweepRunner(store), before = store.getSnapshot();
  const json = serializeProjectJson(before.project);
  const xs = [1, 2, 3], d = { analysis: structuredClone(analysis), axis: frequency, sampling: { mode: 'list' as const, values: xs } };
  const progress: number[] = [];
  const a = runner.start(d, p => { progress.push(p.completed); if (p.completed === 1) a.cancel(); });
  xs[1] = 99; d.analysis.frequencyGHz = 65;
  await a.done;
  assert.equal(a.status, 'cancelled'); assert.equal(a.points.length, 1); assert.deepEqual(progress, [1]);
  assert.ok(Object.isFrozen(a.input.definition.analysis)); assert.ok(Object.isFrozen(a.input.project.componentDefinitions));
  assert.deepEqual(a.input.definition.sampling, { mode: 'list', values: [1, 2, 3] });
  assert.equal(a.input.definition.analysis.frequencyGHz, 2);
  const failed = runner.start(d, () => { throw new Error('progress callback failed'); }); await failed.done;
  assert.equal(failed.status, 'failed'); assert.equal(failed.failure, 'progress callback failed');
  let b: ReturnType<typeof runner.start> | undefined;
  const old = runner.start(d, () => { b = runner.start({ ...d, sampling: list(2.5) }); }); await old.done;
  assert.ok(b); await b.done;
  assert.equal(old.status, 'stale'); assert.equal(old.points.length, 1); assert.equal(b.status, 'complete');
  assert.equal(runner.current, b); assert.deepEqual(b.points.map(p => p.x), [2.5]);
  assert.equal(store.getSnapshot(), before); assert.equal(serializeProjectJson(before.project), json);
  store.selectInstance(['TX_A']); assert.equal(b.status, 'complete');
  store.commit(p => ({ ...p, name: '新修订' })); assert.equal(b.status, 'stale');
  const interrupted = runner.start(d, () => { store.undo(); }); await interrupted.done;
  assert.equal(interrupted.status, 'stale'); assert.equal(interrupted.points.length, 1);
  assert.equal(serializeProjectJson(store.getSnapshot().project), json);
  runner.dispose();
});

test('multiplicative grids keep exact endpoints in either direction and stop before off-grid bounds', () => {
  const grid = (start: number, stop: number, ratio: number) => sweepValues({ mode: 'log', start, stop, ratio });
  assert.deepEqual(grid(52, 65, 1.25), [52, 65]);
  assert.deepEqual(grid(5986, 2993, 0.5), [5986, 2993]);
  assert.deepEqual(grid(52, 64, 1.25), [52]);
  assert.deepEqual(grid(5986, 2994, 0.5), [5986]);
  assert.deepEqual(grid(52, 82, 1.25), [52, 65, 81.25]);
  assert.throws(() => grid(1, 2, 1.00001), /点数/);
  const extreme = grid(2 ** -1000, 2 ** 1000, 2 ** 500);
  assert.deepEqual(extreme, [2 ** -1000, 2 ** -500, 1, 2 ** 500, 2 ** 1000]);
});

test('an invalid optical excitation axis rejects before superseding a valid task', async () => {
  const runner = createAnalysisSweepRunner(createProjectStore(example()));
  const active = runner.start({ analysis, axis: frequency, sampling: list(1, 2) });
  const sourceScan = (endpoint: typeof laser, channelId: 'DWDM_CH28' | 'DWDM_CH29') => runner.start({
    analysis: { ...analysis, modelId: 'optical-port', observations: [{ metricId: 'optical-power', target: { kind: 'port', endpoint: laser } }],
      excitation: { opticalSources: [{ endpoint, channelId }] } },
    axis: { kind: 'excitation', id: 'opticalPowerDbm', endpoint, channelId }, sampling: list(1, 2),
  });
  assert.throws(() => sourceScan({ ...laser, portId: 'REMOVED' }, 'DWDM_CH28'), /光源引用失效/);
  assert.throws(() => sourceScan(pd, 'DWDM_CH28'), /光输出/);
  assert.throws(() => sourceScan(laser, 'DWDM_CH29'), /通道.*超出/);
  assert.equal(runner.current, active); assert.equal(active.status, 'running');
  await active.done;
  assert.equal(active.status, 'complete');
  const valid = sourceScan(laser, 'DWDM_CH28');
  await valid.done;
  assert.deepEqual(valid.points.map(p => p.results[0].result.status), ['ok', 'ok']);
  runner.dispose();
});
