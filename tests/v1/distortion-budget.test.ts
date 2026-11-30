import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { analysisPointSnapshot } from '../../src/engine/v1/analysis-parameters';
import { createAnalysisSweepRunner } from '../../src/engine/v1/analysis-sweep';
import { budgetValue, logZero, type BudgetMetric } from '../../src/engine/v1/budget-metric';
import { cascadeIntercept, mzm1dBDepth, mzmDistortion } from '../../src/engine/v1/distortion-budget';
import { createLinkBudget } from '../../src/engine/v1/link-budget';
import type { ComponentDefinition, Project } from '../../src/model/v1/types';
import type { AnalysisConfiguration } from '../../src/model/v1/analysis';
import { createProjectStore } from '../../src/state/v1/project-store';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';

const f = (value: number) => ({ kind: 'fixed' as const, value });
const ref = (id: string, portId: string) => ({ instancePath: [id], portId });
const local = (instanceId: string, portId: string) => ({ instanceId, portId });
const read = (v: BudgetMetric) => {
  assert.equal(v.availability, 'available');
  return v.value;
};
const close = (a: number, b: number, t = 1e-8) => assert.ok(Math.abs(a - b) < t, a + ' vs ' + b);
const mzm = () => parseProjectJson(readFileSync(new URL('../../examples/v1-mzm-dml.json', import.meta.url), 'utf8'));
const amplifier: ComponentDefinition = {
  id: 'amp',
  name: 'RF',
  kind: 'component',
  ports: [
    { id: 'IN', type: 'RF', direction: 'in' },
    { id: 'OUT', type: 'RF', direction: 'out' },
  ],
  parameters: [
    {
      id: 'intercept',
      name: 'IIP3',
      kind: 'numeric',
      unit: 'dBm',
      valueKind: 'rfValue',
      defaultValue: f(35),
      overridable: true,
    },
  ],
  transfers: [
    {
      kind: 'rf',
      fromPortId: 'IN',
      toPortId: 'OUT',
      gainDb: f(10),
      nfDb: f(3),
      iip3Dbm: { kind: 'parameter', parameterId: 'intercept' },
      inputP1Dbm: f(8),
    },
  ],
};
function mixed(): Project {
  const p = mzm();
  return {
    ...p,
    componentDefinitions: [
      ...p.componentDefinitions.map((d) => ({
        ...d,
        ports: d.ports.map((port) =>
          port.opticalEmitter
            ? { ...port, opticalEmitter: { ...port.opticalEmitter, rinDbHz: 'ideal' as const } }
            : port,
        ),
        transfers: d.transfers?.map((t) =>
          t.kind === 'oe' ? { ...t, darkCurrent: f(0), terminationK: f(290), addedNoisePsd: f(0) } : t,
        ),
      })),
      amplifier,
    ],
    moduleDefinitions: p.moduleDefinitions.map((d) =>
      d.id !== p.rootModuleDefinitionId
        ? d
        : {
            ...d,
            instances: [...d.instances, { id: 'amp', definitionId: 'amp', name: 'RF' }],
            connections: [
              ...(d.connections ?? []),
              { id: 'feed', from: local('amp', 'OUT'), to: local('mzm', 'RF_IN') },
            ],
          },
    ),
    namedLinks: [...p.namedLinks!, { id: 'mixed', name: 'RF + MZM', from: ref('amp', 'IN'), to: ref('pd1', 'RF_OUT') }],
  };
}
const config = (id: string): AnalysisConfiguration => ({
  id: 'dist',
  name: '失真',
  modelId: 'link-budget',
  modelVersion: '1',
  frequencyGHz: 1,
  excitation: { inputPowerDbm: -30, noiseBandwidthHz: 1 },
  observations: [{ metricId: 'cascade-iip3', target: { kind: 'link', linkId: id } }],
});

test('independent static quadrature finds fundamental compression and checks the two-tone intercept and slopes', () => {
  const n = 256,
    theta = Array.from({ length: n }, (_, i) => (2 * Math.PI * i) / n);
  function fundamental(m: number) {
    return (2 / n) * theta.reduce((sum, t) => sum + Math.sin(m * Math.cos(t)) * Math.cos(t), 0);
  }
  let lo = 0.5,
    hi = 1.2;
  for (let i = 0; i < 45; i++) {
    const m = (lo + hi) / 2;
    if (20 * Math.log10(fundamental(m) / m) > -1) lo = m;
    else hi = m;
  }
  close((lo + hi) / 2, mzm1dBDepth);
  close(mzm1dBDepth, 0.95045377865);
  const local = mzmDistortion(budgetValue('V', 5), budgetValue('deg', 90));
  close(read(local.p1), 13.595022665);
  close(read(local.legacyP1!), 13.579400087);
  close(read(local.iip3), 23.067302503);
  function tones(m: number) {
    let a = 0,
      c = 0;
    for (const x of theta)
      for (const y of theta) {
        const v = Math.sin(m * (Math.cos(x) + Math.cos(y)));
        a += v * Math.cos(x);
        c += v * Math.cos(2 * x - y);
      }
    return { fund: Math.abs(a), im3: Math.abs(c), pin: 10 * Math.log10((((m * 5) / Math.PI) ** 2 / (2 * 50)) * 1000) };
  }
  const small = tones(0.008),
    large = tones(0.016);
  close((20 * Math.log10(large.fund / small.fund)) / (large.pin - small.pin), 1, 0.001);
  close((20 * Math.log10(large.im3 / small.im3)) / (large.pin - small.pin), 3, 0.001);
  close(small.pin + 10 * Math.log10(small.fund / small.im3), read(local.iip3), 0.001);
});

test('arbitrary RF gain/intercept cascade uses input-referred watts and only explicitly ideal stages', () => {
  const stages = [15, -23, 20].map((n, i) => ({
    gain: budgetValue('dB', n),
    iip3: budgetValue('dBm', [35, 20, 35][i]),
  }));
  close(read(cascadeIntercept(stages.slice(0, 1))), 35);
  close(read(cascadeIntercept(stages.slice(0, 2))), 30 + 10 * Math.log10(1 / (1 / 10 ** 0.5 + 10 ** 1.5 / 0.1)));
  close(read(cascadeIntercept(stages)), 4.994971657);
  close(read(cascadeIntercept([...stages, { gain: budgetValue('dB', 0), iip3: 'ideal' }])), 4.994971657);
  assert.equal(cascadeIntercept([{ gain: logZero('dB'), iip3: 'ideal' }, ...stages]).availability, 'unavailable');
  assert.equal(cascadeIntercept([{ gain: budgetValue('dB', 0), iip3: 'ideal' }]).availability, 'unavailable');
});
test('named RF/MZM/PD chain preserves local references, SFDR bandwidth, registration, JSON and independent sweeping', async () => {
  const p = parseProjectJson(serializeProjectJson(mixed())),
    cfg = config('mixed');
  const ids = ['local-input-p1db', 'local-input-iip3', 'cascade-iip3', 'iip3-total', 'sfdr3-density', 'sfdr3-band'];
  cfg.observations = ids.map((metricId) => ({
    metricId,
    target: { kind: 'link', linkId: 'mixed', ...(metricId.startsWith('local') && { endpoint: ref('mzm', 'RF_IN') }) },
  }));
  const readPoint = (bandwidth: number) =>
    solveAnalysisPoint(p, { ...cfg, excitation: { ...cfg.excitation, noiseBandwidthHz: bandwidth } }).results.map(
      (r) => {
        assert.equal(r.result.status, 'ok', JSON.stringify(r.result));
        return r.result.value;
      },
    );
  const values = readPoint(1),
    kHz = readPoint(1000);
  const cross = 30 + 10 * Math.log10(1 / (1 / 10 ** 0.5 + 10 / ((4 * 25) / (Math.PI ** 2 * 50))));
  close(values[0], 13.595022665);
  close(values[1], 23.067302503);
  close(values[2], cross);
  close(values[3] - values[2], 10 * Math.log10(2));
  const chain = createLinkBudget(p).calculateNamedLink(p.namedLinks!.find((l) => l.id === 'mixed')!, {
    frequencyGHz: 1,
    inputPowerDbm: -30,
  });
  assert.equal(chain.kind, 'conversion');
  assert.ok(chain.noise);
  close(values[4], (2 / 3) * (cross - 10 * Math.log10(1000 * read(chain.noise.inputPsd))));
  close(values[5] - kHz[5], 20);
  const store = createProjectStore(p),
    before = store.getSnapshot(),
    runner = createAnalysisSweepRunner(store);
  const task = runner.start({
    analysis: cfg,
    axis: { kind: 'parameter', binding: { instancePath: ['amp'], parameterId: 'intercept' } },
    sampling: { mode: 'list', values: [10, 20] },
  });
  await task.done;
  assert.equal(task.status, 'complete');
  assert.notDeepEqual(task.points[0].results[2], task.points[1].results[2]);
  assert.equal(store.getSnapshot(), before);
  runner.dispose();
});
test('extrema, large-signal, unknown RF, active receiver and DML invalidate only corresponding metrics', () => {
  const p = mixed();
  const query = (p: Project, link: string, input = -30) => {
    const c = config(link);
    c.observations = ['gain', 'cascade-iip3', 'sfdr3-density', 'local-input-p1db'].map((metricId) => ({
      metricId,
      target: { kind: 'link', linkId: link, ...(metricId === 'local-input-p1db' && { endpoint: ref('mzm', 'RF_IN') }) },
    }));
    return solveAnalysisPoint(p, { ...c, excitation: { inputPowerDbm: input } }).results.map((i) => i.result);
  };
  for (const angle of [0, 180, 360]) {
    const z = analysisPointSnapshot(p, [
      { binding: { instancePath: ['mzm'], parameterId: 'biasDeg' }, value: f(angle) },
    ]).snapshot;
    const v = query(z, 'mixed');
    assert.equal(v[0].status, 'log-zero');
    assert.ok(v.slice(1).every((r) => r.status !== 'ok'));
  }
  for (const [p1, link, pin] of [
    [p, 'mixed', 13],
    [p, 'mzm-link', 20],
    [p, 'dml-link', -30],
  ] as const) {
    const v = query(p1, link, pin);
    assert.equal(v[0].status, 'ok');
    assert.notEqual(v[1].status, 'ok');
  }
  const active = analysisPointSnapshot(p, [
    { binding: { instancePath: ['pd1'], parameterId: 'receiver' }, value: 'active50' },
  ]).snapshot;
  assert.notEqual(query(active, 'mixed')[1].status, 'ok');
  const absent = {
    ...p,
    componentDefinitions: p.componentDefinitions.map((d) =>
      d.id !== 'amp' ? d : { ...d, transfers: d.transfers!.map((t) => ({ ...t, iip3Dbm: undefined })) },
    ),
  };
  const v = query(absent, 'mixed');
  assert.equal(v[1].status, 'missing');
  assert.equal(v[0].status, 'ok');
  assert.equal(v[3].status, 'ok');
});

test('one, two and three actual RF transfers resolve the fixture from each named link', () => {
  const gains = [15, -23, 20],
    ips = [35, 20, 35];
  const defs = gains.map((g, i) => ({
    ...amplifier,
    id: 'a' + i,
    transfers: [
      {
        kind: 'rf' as const,
        fromPortId: 'IN',
        toPortId: 'OUT',
        gainDb: f(g),
        iip3Dbm: f(ips[i]),
        nfDb: f([8, 35, 6][i]),
      },
    ],
  }));
  const project: Project = {
    id: 'rf',
    name: 'RF',
    rootModuleDefinitionId: 'system',
    componentDefinitions: defs,
    moduleDefinitions: [
      {
        kind: 'module',
        id: 'system',
        name: 'system',
        ports: [],
        instances: defs.map((d) => ({ id: d.id, name: d.id, definitionId: d.id })),
        connections: defs.slice(1).map((d, i) => ({ id: d.id, from: local(defs[i].id, 'OUT'), to: local(d.id, 'IN') })),
      },
    ],
    namedLinks: defs.map((d) => ({ id: d.id, name: d.id, from: ref('a0', 'IN'), to: ref(d.id, 'OUT') })),
  };
  const reopened = parseProjectJson(serializeProjectJson(project));
  const results = reopened.namedLinks!.map((link) => {
    const point = createLinkBudget(reopened).calculateNamedLink(link, { frequencyGHz: 1, inputPowerDbm: -30 });
    assert.equal(point.kind, 'rf');
    return read(point.distortion!.iip3);
  });
  close(results[0], 35);
  close(results[1], 30 + 10 * Math.log10(1 / (1 / 10 ** 0.5 + 10 ** 1.5 / 0.1)));
  close(results[2], 4.994971657);
});

test('MZM local compression and intercept survive a link ending at its optical output', () => {
  const original = mzm(),
    input = ref('mzm', 'RF_IN'),
    output = ref('mzm', 'OPT_OUT');
  const link = { id: 'eo-alone', name: 'MZM only', from: input, to: output };
  const project = parseProjectJson(serializeProjectJson({ ...original, namedLinks: [...original.namedLinks!, link] }));
  function readings(linkId: string, drive?: number, bias = 90) {
    return solveAnalysisPoint(
      project,
      {
        ...config(linkId),
        excitation: { inputPowerDbm: drive, noiseBandwidthHz: 1 },
        observations: ['local-input-p1db', 'local-input-iip3', 'cascade-iip3', 'sfdr3-density'].map((metricId) => ({
          metricId,
          target: { kind: 'link', linkId, ...(metricId.startsWith('local') && { endpoint: input }) },
        })),
      },
      [{ binding: { instancePath: ['mzm'], parameterId: 'biasDeg' }, value: f(bias) }],
    ).results.map((r) => r.result);
  }
  const local = readings(link.id, -30),
    full = readings('mzm-link', -30);
  for (const [i, expected] of [13.595022665, 23.067302503].entries()) {
    for (const result of [local[i], full[i], readings(link.id)[i]]) {
      assert.equal(result.status, 'ok');
      close(result.value, expected);
    }
  }
  assert.deepEqual(
    local.slice(2).map((r) => r.status),
    ['unsupported', 'unsupported'],
  );
  assert.deepEqual(
    readings(link.id, -30, 180)
      .slice(0, 2)
      .map((r) => r.status),
    ['unsupported', 'unsupported'],
  );
  const budget = createLinkBudget(project).calculateNamedLink(link, { frequencyGHz: 1, inputPowerDbm: -30 });
  assert.equal(budget.kind, 'conversion');
  assert.deepEqual(budget.distortion!.stages[0].output, output);
});
