import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import { analysisPointSnapshot } from '../../src/engine/v1/analysis-parameters';
import { runSpectrumGraph } from '../../src/engine/v1/spectrum-run';
import { defaultSpectrum, portRequest, readPortMetric } from '../../src/engine/v1/port-observation';
import { describeSpectrum, displayTrace } from '../../src/workbench/v1/figure/spectrum-data';
import { groupModule } from '../../src/state/v1/group-module';
import { planDissolveModule } from '../../src/state/v1/dissolve-module';
import { instantiateModule } from '../../src/state/v1/instantiate-module';
import { removeTopologyInstance } from '../../src/state/v1/remove-topology-object';
import { observationVisibilityKeys } from '../../src/model/v1/analysis';
import type { EndpointRef, Project } from '../../src/model/v1/types';
import { builtInDefinitions } from '../../src/library/v1/built-in';
import type { SpectrumRun } from '../../src/engine/v1/spectrum-device';

const sample = () =>
  parseProjectJson(readFileSync(new URL('../../examples/v1-dual-parallel-mzm.json', import.meta.url), 'utf8'));
const endpoint = (id: string, portId: string): EndpointRef => ({ instancePath: id.split('/'), portId });
const rf = endpoint('rf', 'RF_OUT'),
  pd = endpoint('pd', 'RF_OUT'),
  through = endpoint('ring', 'THROUGH');
const settings = { ...defaultSpectrum, reference: rf };
function observe(project: Project, extra: EndpointRef[] = []) {
  const request = portRequest(project.analyses![0], true);
  return runSpectrumGraph(project, { ...request, observations: [...request.observations, ...extra] });
}
function number(run: SpectrumRun, id: string, ref: EndpointRef, s = settings) {
  const metric = readPortMetric(run, s, id, ref);
  assert.equal(metric.availability, 'available', JSON.stringify(metric));
  return metric.value;
}
function modify(project: Project, instance: string, parameterId: string, n: number) {
  const point = analysisPointSnapshot(project, [
    { binding: { instancePath: [instance], parameterId }, value: { kind: 'fixed', value: n } },
  ]);
  assert.deepEqual(point.diagnostics, []);
  return point.snapshot;
}

test('the shared ring, detector and module ports observe a single physical solve and exact bins', () => {
  const project = sample(),
    run = observe(project, [endpoint('mod', 'OPT_OUT'), endpoint('mod/join', 'OUT_B')]);
  assert.deepEqual(run.diagnostics, []);
  assert.equal(portRequest(project.analyses![0]).observations.length, 4);
  assert.deepEqual(run.observations.at(-2)!.signal, run.observations.at(-1)!.signal);
  const single = runSpectrumGraph(project, { sources: [], observations: [pd] });
  assert.deepEqual(
    single.observations[0].rfPower,
    run.observations.find((o) => o.endpoint.portId === 'RF_OUT' && o.endpoint.instancePath[0] === 'pd')!.rfPower
  );
  const target = number(run, 'rf-target', pd);
  assert.equal(number(run, 'rf-target', pd, { ...settings, targetGHz: 10.003 }), -Infinity);
  assert.equal(number(run, 'rf-band', pd, { ...settings, bandEndGHz: 10 }), target);
  assert.ok(Math.abs(number(run, 'rf-gain', pd) - (target - number(run, 'rf-target', rf))) < 1e-10);
  assert.equal(readPortMetric(run, { ...settings, reference: undefined }, 'rf-gain', pd).availability, 'unavailable');
  assert.equal(readPortMetric(run, { ...settings, referenceGHz: 9 }, 'rf-gain', pd).availability, 'unavailable');
  const zero = number(run, 'optical-target', through, { ...settings, sidebandGHz: 10.003 });
  assert.equal(zero, -Infinity);
  for (const id of ['carrier-suppression', 'side-suppression']) assert.ok(Number.isFinite(number(run, id, through)));
  const changed = modify(project, 'cw', 'power', 3);
  assert.ok(Math.abs(number(observe(changed), 'pd-dc', pd) / number(run, 'pd-dc', pd) - 10 ** 0.3) < 1e-9);
  for (const [slot, key, n] of [
    ['mod', 'biasA', 115],
    ['ring', 'tuning', 0],
  ] as const)
    assert.ok(Math.abs(number(observe(modify(project, slot, key, n)), 'rf-target', pd) - target) > 1e-5);
  assert.equal(number(observe(modify(project, 'rf', 'tone1Frequency', 9.6)), 'rf-target', pd), -Infinity);
  const phase = observe(modify(project, 'rf', 'tone1Phase', 80));
  const curves = (r: SpectrumRun) => describeSpectrum(project, project.analyses![0], r, 1, 'now').traces;
  assert.notDeepEqual(
    curves(phase).find((t) => t.kind === '电压复相位')!.points,
    curves(run).find((t) => t.kind === '电压复相位')!.points
  );
  for (const coordinate of ['absolute', 'wavelength', 'offset'] as const) {
    const fig = describeSpectrum(
      project,
      { ...project.analyses![0], spectrum: { ...settings, coordinate } },
      run,
      1,
      'now'
    );
    const trace = displayTrace(fig.traces.find((t) => t.kind === '光谱线功率')!, coordinate);
    assert.equal(trace.unit, 'dBm');
    assert.equal(trace.xUnit, { absolute: 'THz', wavelength: 'nm', offset: 'GHz' }[coordinate]);
    assert.ok(trace.points.length > 1 && trace.points.every(([x], i) => !i || x > trace.points[i - 1][0]));
  }
});

test('stable port and reference identities survive grouping, ungrouping and copying', () => {
  const p = sample(),
    inside = p.analyses!.find((c) => c.id === 'inside')!;
  const project = {
    ...p,
    analyses: [
      {
        ...inside,
        figure: {
          ...inside.figure!,
          hiddenMetrics: [observationVisibilityKeys(inside.modelId, inside.observations)[1]],
        },
        spectrum: { ...settings, reference: endpoint('mod/divide', 'RF_IN') },
      },
    ],
  };
  const round = (p: Project) => parseProjectJson(serializeProjectJson(p));
  const grouped = round(groupModule(project, [['cw'], ['rf'], ['mod']], '发射机', 'tx', 'tx-def'));
  const moved = grouped.analyses![0];
  assert.deepEqual(moved.figure!.hiddenMetrics, [observationVisibilityKeys(moved.modelId, moved.observations)[1]]);
  assert.deepEqual(moved.spectrum!.reference!.instancePath, ['tx', 'mod', 'divide']);
  assert.deepEqual(moved.scanParameters![0].instancePath, ['tx', 'mod']);
  assert.deepEqual(moved.observations[0].target.endpoint!.instancePath, ['tx', 'mod']);
  const dissolved = planDissolveModule(grouped, ['tx']);
  assert.ok(dissolved.ok, (!dissolved.ok && dissolved.message) || '');
  assert.deepEqual(round(dissolved.project).analyses![0], project.analyses[0]);
  let ids = 0;
  const copied = round(instantiateModule(project, ['mod'], 'copy', 'copy', () => 'copy-' + ++ids));
  const clone = copied.analyses!.find((c) => c.id !== inside.id)!;
  assert.deepEqual(clone.spectrum!.reference!.instancePath, ['copy', 'divide']);
  assert.deepEqual(clone.scanParameters![0].instancePath, ['copy']);
  const deleted = round(removeTopologyInstance(copied, 'root', 'mod'));
  const original = deleted.analyses!.find((c) => c.id === inside.id)!;
  const failed = runSpectrumGraph(deleted, portRequest(original));
  const reading = readPortMetric(
    failed,
    original.spectrum!,
    'optical-target',
    original.observations[0].target.endpoint!
  );
  assert.equal(reading.availability, 'unavailable');
  if (reading.availability === 'unavailable') assert.match(reading.reason, /观察端口/);
});

test('a physically expanded dual parallel MZM retains every downstream complex line and target power', () => {
  const p = sample(),
    [root, mod] = p.moduleDefinitions;
  // Move each mapped default to its parent so the real dissolve command can forward the source.
  const lifted = {
    ...p,
    moduleDefinitions: [
      {
        ...root,
        parameters: mod.parameters,
        parameterMappings: mod.parameters!.map((c) => ({
          parameterId: c.id,
          target: { instanceId: 'mod', parameterId: c.id },
        })),
      },
      { ...mod, parameters: mod.parameters!.map((c) => ({ ...c, defaultValue: undefined })) },
    ],
  };
  const plan = planDissolveModule(lifted, ['mod']);
  assert.ok(plan.ok, (!plan.ok && plan.message) || '');
  const before = observe(p),
    after = observe(plan.project);
  assert.deepEqual(after.diagnostics, []);
  assert.deepEqual(after.observations, before.observations);
  assert.equal(number(after, 'rf-target', pd), number(before, 'rf-target', pd));
});

test('two-tone reference and total loaded power produce different conversion gains', () => {
  const p = sample(),
    original = p.componentDefinitions.find((d) => d.id === 'library-rf-tones')!;
  const two = builtInDefinitions.find((d) => d.id === 'library-rf-two-tones')!;
  const project = {
    ...p,
    componentDefinitions: p.componentDefinitions.map((d) => (d.id === original.id ? { ...two, id: d.id } : d)),
  };
  const run = observe(project);
  const perTone = number(run, 'rf-gain', pd),
    total = number(run, 'rf-gain', pd, { ...settings, referenceBasis: 'total' });
  const delta = 10 * Math.log10((1 + 10 ** -0.5) / 10 ** -0.5);
  assert.ok(Math.abs(perTone - total - delta) < 1e-9);
});

test('a saved independent noise budget retains its own reference plane, frequency and density units', () => {
  const project = parseProjectJson(readFileSync(new URL('../../examples/v1-project.json', import.meta.url), 'utf8'));
  const link = project.namedLinks!.find((l) => l.id === 'pure-rf')!;
  const trial = { frequencyGHz: 2, inputPowerDbm: -20 };
  const config = {
    ...sample().analyses![0],
    observations: [{ metricId: 'rf-target', target: { kind: 'port' as const, endpoint: link.to! } }],
  };
  const p = { ...project, namedLinks: [{ ...link, trial }] };
  const run = runSpectrumGraph(p, portRequest(config));
  const figure = describeSpectrum(p, config, run, 1, 'now');
  const density = figure.traces.find((t) => t.kind === '连续噪声 PSD');
  assert.ok(density, JSON.stringify(figure.summary.details));
  assert.equal(density.unit, 'dBm/Hz');
  assert.equal(density.points[0][0], 2);
  assert.ok(Number.isFinite(density.points[0][1]));
  assert.match(density.method, /单边/);
});
