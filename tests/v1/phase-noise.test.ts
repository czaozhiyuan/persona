import assert from 'node:assert/strict';
import test from 'node:test';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { createAnalysisSweepRunner } from '../../src/engine/v1/analysis-sweep';
import { defaultPhase } from '../../src/engine/v1/phase-noise';
import type { AnalysisConfiguration, PhaseInput, PhaseSettings } from '../../src/model/v1/analysis';
import type { ComponentDefinition, Project } from '../../src/model/v1/types';
import { createProjectStore } from '../../src/state/v1/project-store';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';

const ref = (id: string, portId: string) => ({ instancePath: [id], portId });
const stage = (id: string, noise: PhaseInput) => ({ input: ref(id, 'IN'), output: ref(id, 'OUT'), noise });
const white: PhaseInput = { kind: 'white' }, ideal: PhaseInput = { kind: 'ideal' };
const known = (dbcHz: number): PhaseInput => ({ kind: 'measured', points: [{ offsetHz: 1000, dbcHz }] });
function project(second = false, nf = 25): Project {
  const amp = (id: string, gain: number, noise: number): ComponentDefinition => ({
    kind: 'component', id, name: id, ports: [{ id: 'IN', type: 'RF', direction: 'in' }, { id: 'OUT', type: 'RF', direction: 'out' }],
    transfers: [{ kind: 'rf', fromPortId: 'IN', toPortId: 'OUT', gainDb: { kind: 'fixed', value: gain }, nfDb: { kind: 'fixed', value: noise } }],
  });
  const defs = [amp('first', 12, nf), ...(second ? [amp('second', 6, 25)] : [])];
  return { id: 'phase', name: 'Phase', rootModuleDefinitionId: 'root', componentDefinitions: defs,
    moduleDefinitions: [{ kind: 'module', id: 'root', name: 'Root', ports: [], instances: defs.map(d => ({ id: d.id, definitionId: d.id, name: d.name })),
      connections: second ? [{ id: 'wire', from: { instanceId: 'first', portId: 'OUT' }, to: { instanceId: 'second', portId: 'IN' } }] : [] }],
    namedLinks: [{ id: 'test', name: 'test', from: ref('first', 'IN'), to: ref(second ? 'second' : 'first', 'OUT') }] };
}
const thermal: PhaseSettings = { ...defaultPhase, source: { kind: 'thermal' }, stages: [stage('first', white)] };
function config(phaseNoise: PhaseSettings): AnalysisConfiguration {
  return { id: 'phase', name: 'Phase', modelId: 'ssb-phase', modelVersion: '1', frequencyGHz: 2, offsetHz: 1000,
    phaseNoise, excitation: { inputPowerDbm: 0 }, observations: ['phase-total', 'phase-added', 'phase-source', 'phase-am-pm']
      .map(metricId => ({ metricId, target: { kind: 'link', linkId: 'test' } })) };
}
const run = (p: Project, c: AnalysisConfiguration) => solveAnalysisPoint(p, c).results.map(r => r.result);
function value(r: ReturnType<typeof run>[number]) { assert.equal(r.status, 'ok'); return r.value; }
const near = (a: number, b: number) => assert.ok(Math.abs(a-b) < 1e-7, a + ' vs ' + b);

test('290 K, 0 dBm, NF 25 dB reproduces all three conventions and unity NF is an explicit zero', () => {
  const r = run(project(), config(thermal));
  near(value(r[0]), -151.985487151); near(value(r[1]), -151.999242509); near(value(r[3]), -148.975187194);
  const unity = run(project(false, 0), config(thermal)); assert.equal(unity[1].status, 'log-zero'); near(value(unity[0]), value(unity[2]));
  const unknown = run(project(), config({ ...thermal, stages: [] }));
  assert.equal(unknown[0].status, 'missing'); assert.equal(unknown[1].status, 'missing'); assert.equal(unknown[2].status, 'ok');
});

test('measured source and residual add as independent densities, interpolate in log offset and never extrapolate', () => {
  const settings: PhaseSettings = { ...thermal, source: { kind: 'measured', points: [{offsetHz:100,dbcHz:-120},{offsetHz:10000,dbcHz:-140}] },
    stages: [stage('first', known(-140))] };
  const c = config(settings), p = project(), r = run(p, c);
  near(value(r[0]), -129.586073148); near(value(r[2]), -130); near(value(r[1]), -140);
  assert.equal(r[0].phaseContributions?.length,2); assert.equal(r[3].status,'unsupported');
  assert.equal(run(p, {...c, offsetHz:10})[0].status,'outside-domain');
  const explicit = run(p, config({...thermal, source:known(-130)}));
  near(value(explicit[0]), 10*Math.log10(10**-13 + 10**(-151.999242509/10)));
  const total = run(p,config({...settings, measuredTotal:known(-125).points}));
  assert.equal(value(total[0]),-125);assert.equal(total[0].phaseContributions!.length,1);assert.equal(total[1].status,'unsupported');
  for (const domain of ['correlated','multiple','conversion','nonlinear'] as const)
    assert.ok(run(p,config({...settings,domain})).every(r=>r.status==='unsupported'));
});

test('stage white PM uses the actual loaded stage input on a swept and reopened two-stage RF link', async () => {
  const c = config({ ...thermal, source: ideal, stages:[stage('first',ideal),stage('second',white)] });
  const p = parseProjectJson(serializeProjectJson({...project(true),analyses:[c]}));
  const runner = createAnalysisSweepRunner(createProjectStore(p));
  const power=runner.start({analysis:p.analyses![0],axis:{kind:'excitation',id:'inputPowerDbm'},sampling:{mode:'list',values:[-6,0,3]}});
  await power.done;
  for(const point of power.points) {
    const r=point.results[0].result;
    near(value(r),-151.999242509-12-point.x);assert.equal(r.phaseContributions![2].inputPowerDbm,12+point.x);
  }
  const frequency=runner.start({analysis:c,axis:{kind:'excitation',id:'offsetHz'},sampling:{mode:'list',values:[10,1000,50000]}});
  await frequency.done;assert.deepEqual(frequency.points.map(p=>value(p.results[0].result)),Array(3).fill(value(power.points[1].results[0].result)));
  const grid = runner.start({ analysis:{...c,observations:c.observations.slice(0,1)}, axis:{kind:'excitation',id:'inputPowerDbm'},
    sampling:{mode:'list',values:[-6,3]}, second:{axis:{kind:'excitation',id:'offsetHz'},sampling:{mode:'list',values:[100,10000]}} });
  await grid.done;
  assert.deepEqual(grid.points.map(p=>[p.x,p.y]),[[-6,100],[3,100],[-6,10000],[3,10000]]);
  for (const p of grid.points) near(value(p.results[0].result), -151.999242509 - 12 - p.x);
  runner.dispose();
});

test('an output measurement can stand alone; white estimates require their local carrier and NF', () => {
  const p = project(true);
  const incomplete = { ...p, componentDefinitions: p.componentDefinitions.map(d => d.id !== 'first' ? d : {
    ...d, transfers: d.transfers!.map(t => t.kind === 'rf' ? { ...t, gainDb: undefined, nfDb: undefined } : t),
  }) };
  const cfg = config({ ...thermal, stages: [stage('first', ideal), stage('second', white)] });
  assert.equal(run(incomplete, cfg)[0].status, 'missing');
  near(value(run(incomplete, { ...cfg, phaseNoise: { ...cfg.phaseNoise!, measuredTotal: known(-128).points } })[0]), -128);
  const duplicate = config({ ...thermal, stages: [stage('first', white), stage('first', ideal)] });
  assert.equal(run(project(), duplicate)[0].status, 'unsupported');
});
