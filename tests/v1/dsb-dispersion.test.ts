import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analysisModels, solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { createAnalysisSweepRunner } from '../../src/engine/v1/analysis-sweep';
import { builtInDefinitions } from '../../src/library/v1/built-in';
import type { AnalysisConfiguration } from '../../src/model/v1/analysis';
import { resolveOpticalChannel } from '../../src/model/v1/channels';
import type { ComponentDefinition, Project } from '../../src/model/v1/types';
import { createProjectStore } from '../../src/state/v1/project-store';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';

const fixed = (value: number) => ({ kind: 'fixed' as const, value });
const link = { kind: 'link' as const, linkId: 'mzm-link' };
const config: AnalysisConfiguration = { id: 'dsb', name: '色散', modelId: 'dsb-imdd', modelVersion: '1',
  frequencyGHz: 5.125, customWavelengthNm: 1550, excitation: { inputPowerDbm: -10 },
  observations: ['dsb-amplitude', 'dsb-power', 'dsb-first-null', 'dsb-link-gain'].map(metricId => ({ metricId, target: link })) };
const template = builtInDefinitions.find(d => d.id === 'library-fiber')! as ComponentDefinition;
const from = (id: string, portId: string) => ({ instanceId: id, portId });
const base = () => parseProjectJson(readFileSync(new URL('../../examples/v1-mzm-dml.json', import.meta.url), 'utf8'));
function withFiber(spans: { length: number; dispersion: number; loss?: number }[]): Project {
  const p = base(), root = p.moduleDefinitions.find(m => m.id === p.rootModuleDefinitionId)!;
  const slots = spans.map((s, i) => ({ id: 'f' + i, definitionId: template.id, name: '光纤',
    parameterOverrides: { lengthKm: fixed(s.length), dispersion: fixed(s.dispersion), loss: fixed(s.loss ?? 0) } }));
  return { ...p, componentDefinitions: [...p.componentDefinitions, structuredClone(template)], analyses: [config],
    moduleDefinitions: p.moduleDefinitions.map(m => m !== root ? m : { ...m, instances: [...m.instances, ...slots],
      connections: [...m.connections!.filter(c => c.id !== 'mzm-pd'), ...slots.map((s, i) => ({
        id: 'input' + i, from: from(i ? slots[i - 1].id : 'mzm', 'OPT_OUT'), to: from(s.id, 'OPT_IN') })),
        { id: 'detector-fiber', from: from(slots.at(-1)!.id, 'OPT_OUT'), to: from('pd1', 'OPT_IN') }] }) };
}
const run = (p: Project, settings: Partial<AnalysisConfiguration> = {}) => solveAnalysisPoint(p, { ...config, ...settings }).results.map(r => r.result);
const value = (r: ReturnType<typeof run>[number]) => { assert.equal(r.status, 'ok'); return r.value; };
const near = (actual: number, expected: number, tolerance = 1e-10) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} versus ${expected}`);

test('the RF link uses exact c, signed amplitude and physical zeros; loss enters only the ordinary gain', () => {
  const p = withFiber([{ length: 10, dispersion: 16, loss: 2 }]);
  const [amp, power, first, gain] = run(p);
  near(value(first), 19.747115399, 1e-6);
  const phase = Math.PI * 16e-6 * (1550e-9) ** 2 * 10000 * (5.125e9) ** 2 / 299792458;
  near(value(amp), Math.cos(phase)); near(value(power), Math.cos(phase) ** 2);
  const baseline = run(p, { modelId: 'link-budget', observations: [{ metricId: 'gain', target: link }] });
  near(value(baseline[0]), -21.196241572 - 4, 1e-8);
  near(value(gain), value(baseline[0]) + 10 * Math.log10(value(power)));
  for (const order of [1, 3, 5]) {
    const atNull = run(p, { frequencyGHz: value(first) * Math.sqrt(order) });
    assert.equal(value(atNull[0]), 0); assert.equal(value(atNull[1]), 0); assert.equal(atNull[3].status, 'log-zero');
  }
  assert.ok(value(run(p, { frequencyGHz: value(first) + 0.000001 })[1]) > 0);
  assert.ok(value(run(p, { frequencyGHz: 25 })[0]) < 0);
  assert.equal(value(run(p, { frequencyGHz: 0 })[1]), 1);
  const reversed = run(withFiber([{ length: 10, dispersion: -16 }]));
  const lowerLoss = run(withFiber([{ length: 10, dispersion: 16 }]));
  assert.deepEqual(reversed.slice(0, 3), lowerLoss.slice(0, 3)); assert.deepEqual(lowerLoss.slice(0, 3), [amp, power, first]);
  for (const spans of [[{ length: 0, dispersion: 16 }], [{ length: 10, dispersion: 0 }],
    [{ length: 10, dispersion: 16 }, { length: 20, dispersion: -8 }]]) {
    const flat = run(withFiber(spans));
    assert.equal(value(flat[0]), 1); assert.equal(value(flat[1]), 1); assert.equal(flat[2].status, 'outside-domain');
  }
});

test('actual optical channel or explicit custom wavelength determines the null in the persisted analysis snapshot', () => {
  const p = withFiber([{ length: 10, dispersion: 16 }]);
  assert.equal(run(p, { customWavelengthNm: undefined })[0].status, 'missing');
  const laser = { instancePath: ['laser'], portId: 'OPT_OUT' };
  const recorded = { ...config, customWavelengthNm: undefined, excitation: { inputPowerDbm: -10,
    opticalSources: [{ endpoint: laser, channelId: 'DWDM_CH28' as const }] } };
  const reopened = parseProjectJson(serializeProjectJson({ ...p, analyses: [recorded] }));
  const expected = value(run(p)[2]) * 1550 / resolveOpticalChannel('DWDM_CH28')!.wavelengthNm;
  near(value(solveAnalysisPoint(reopened, reopened.analyses![0]).results[2].result), expected);
  const changed = { ...reopened, namedLinks: reopened.namedLinks!.map(l => l.id !== 'mzm-link' ? l : { ...l, channelId: 'CWDM_1311' as const }) };
  near(value(run(changed, { customWavelengthNm: undefined })[2]), value(run(p)[2]) * 1550 / 1311);
  near(value(run(p, { customWavelengthNm: 1310 })[2]), value(run(p)[2]) * 1550 / 1310);
  assert.equal(run(p, { customWavelengthNm: 0 })[0].status, 'outside-domain');
  assert.deepEqual(run(parseProjectJson(serializeProjectJson(p))), run(p));
});

test('normalized readings need an eligible RF path and fiber only downstream of modulation; other solvers stay separate', () => {
  const p = withFiber([{ length: 10, dispersion: 16 }]);
  assert.equal(run(base())[0].status, 'missing');
  assert.equal(run(p, { excitation: { inputPowerDbm: 20 } })[0].status, 'outside-domain');
  const filtered = { ...p, componentDefinitions: p.componentDefinitions.map(d => d.id !== template.id ? d : { ...d,
    transfers: d.transfers!.map(t => t.kind === 'optical' ? { ...t, channelIds: ['DWDM_CH28' as const] } : t) }) };
  assert.equal(run(filtered)[0].status, 'unsupported');
  const beforeModulation = { ...p, moduleDefinitions: p.moduleDefinitions.map(m => ({ ...m, connections: m.connections?.map(c => {
    if (c.id === 'input0') return { ...c, from: from('laser', 'OPT_OUT') };
    if (c.id === 'detector-fiber') return { ...c, to: from('mzm', 'LASER_IN') };
    if (c.to.instanceId === 'mzm' && c.to.portId === 'LASER_IN') return { ...c, from: from('mzm', 'OPT_OUT'), to: from('pd1', 'OPT_IN') };
    return c;
  }) })) };
  assert.equal(run(beforeModulation)[0].status, 'missing');
  assert.equal(run(p, { observations: [{ metricId: 'dsb-power', target: { kind: 'port', endpoint: { instancePath: ['pd1'], portId: 'RF_OUT' } } }] })[0].status, 'unsupported');
  for (const modelId of ['single-sideband', 'complex-field']) {
    const other = solveAnalysisPoint(p, { ...config, modelId });
    assert.equal(other.results.length, 0); assert.equal(other.diagnostics[0].status, 'unsupported');
  }
  for (const model of analysisModels.filter(m => m.id !== config.modelId))
    assert.ok(!model.results.some(r => r.id === 'dsb-power'));
});

test('a port-selected demux rejects DSB like an explicitly filtered transfer; a single-channel laser alone is allowed', () => {
  const p = withFiber([{ length: 10, dispersion: 16 }]);
  const channels = ['DWDM_CH28', 'DWDM_CH30'] as const;
  const laser = { instancePath: ['laser'], portId: 'OPT_OUT' };
  const settings = { customWavelengthNm: undefined, excitation: { inputPowerDbm: -10,
    opticalSources: [{ endpoint: laser, channelId: channels[0] }] } };
  assert.ok(run(p, settings).every(r => r.status === 'ok'));
  for (const explicit of [false, true]) {
    const demux: ComponentDefinition = { id: 'demux', name: 'Demux', kind: 'component',
      ports: [{ id: 'COM', type: 'OPTICAL', direction: 'in' },
        ...channels.map(id => ({ id, type: 'OPTICAL' as const, direction: 'out' as const, channelIds: [id] }))],
      transfers: channels.map(id => ({ kind: 'optical', fromPortId: 'COM', toPortId: id,
        insertionLossDb: fixed(1), ...(explicit && { channelIds: [id] }) })) };
    const filtered = { ...p, componentDefinitions: [...p.componentDefinitions, demux],
      moduleDefinitions: p.moduleDefinitions.map(m => m.id !== p.rootModuleDefinitionId ? m : { ...m,
        instances: [...m.instances, { id: 'demux1', definitionId: demux.id, name: 'Demux' }],
        connections: [...m.connections!.map(c => c.id === 'detector-fiber' ? { ...c, to: from('demux1', 'COM') } : c),
          { id: 'ch28-pd', from: from('demux1', channels[0]), to: from('pd1', 'OPT_IN') }] }) };
    const results = run(parseProjectJson(serializeProjectJson(filtered)), settings);
    assert.deepEqual(results.map(r => r.status), Array(4).fill('unsupported'));
  }
});

test('DSB checks the actual loaded drive on both sides of the base RF gain bandwidth', () => {
  const p = withFiber([{ length: 10, dispersion: 16 }]);
  for (const frequencyGHz of [67, 67.125]) {
    const high = run(p, { frequencyGHz, excitation: { inputPowerDbm: 20 } });
    assert.deepEqual(high.map(r => r.status), Array(4).fill('outside-domain'));
    const low = run(p, { frequencyGHz, excitation: { inputPowerDbm: -10 } });
    assert.deepEqual(low.map(r => r.status), ['ok', 'ok', 'ok', frequencyGHz === 67 ? 'ok' : 'outside-domain']);
  }
  const bounded: Project = { ...p, instanceSettings: p.instanceSettings!.map(s => s.instancePath[0] !== 'mzm' ? s : {
    ...s, parameterOverrides: { ...s.parameterOverrides, vPi: { kind: 'rfCurve', points: [[0, 5], [67, 5]] } },
  }) };
  const outside = run(parseProjectJson(serializeProjectJson(bounded)), { frequencyGHz: 67.125 });
  assert.ok(outside.every(r => r.status === 'outside-domain' && r.reason.includes('Vπ')));
});

test('generic frequency and length sweeps preserve sample coordinates and invalidate results on project edits', async () => {
  const store = createProjectStore(withFiber([{ length: 10, dispersion: 16 }]));
  const before = store.getSnapshot(), runner = createAnalysisSweepRunner(store);
  const frequency = runner.start({ analysis: config, axis: { kind: 'excitation', id: 'frequencyGHz' },
    sampling: { mode: 'linear', start: 19.5, stop: 20, step: 0.125 } });
  await frequency.done;
  assert.deepEqual(frequency.points.map(p => p.x), [19.5, 19.625, 19.75, 19.875, 20]);
  for (const p of frequency.points) assert.deepEqual(p.results.map(r => r.result), run(before.project, { frequencyGHz: p.x }));
  const binding = { instancePath: ['f0'], parameterId: 'lengthKm' };
  const length = runner.start({ analysis: config, axis: { kind: 'parameter', binding }, sampling: { mode: 'list', values: [0, 2.5, 10] } });
  await length.done;
  assert.equal(length.status, 'complete'); assert.equal(length.control.unit, 'km');
  assert.deepEqual(length.points.map(p => p.x), [0, 2.5, 10]);
  assert.equal(value(length.points[0].results[1].result), 1);
  near(value(length.points[1].results[2].result), value(length.points[2].results[2].result) * 2);
  assert.equal(store.getSnapshot(), before);
  assert.ok(store.commit(p => ({ ...p, instanceSettings: [...p.instanceSettings!, { instancePath: ['f0'], parameterOverrides: { lengthKm: fixed(40) } }],
    analyses: [{ ...config, customWavelengthNm: 1310 }] })).ok);
  assert.equal(length.status, 'stale');
  const saved = parseProjectJson(serializeProjectJson(store.getSnapshot().project));
  near(value(run(saved, saved.analyses![0])[2]), value(run(before.project)[2]) / 2 * 1550 / 1310);
  runner.dispose();
});
