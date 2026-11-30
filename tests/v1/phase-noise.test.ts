import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { createAnalysisSweepRunner } from '../../src/engine/v1/analysis-sweep';
import { builtInDefinitions } from '../../src/library/v1/built-in';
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

test('a downstream stage crossing its own RF compression point invalidates derived PM at and beyond that plane', () => {
  const base = project(true), fixed = (value:number) => ({kind:'fixed' as const,value});
  const p = {...base, componentDefinitions:base.componentDefinitions.map(d => ({...d,transfers:d.transfers!.map(t =>
    t.kind === 'rf' ? {...t,gainDb:fixed(7),nfDb:fixed(4),inputP1Dbm:fixed(3)} : t)}))};
  const c = config({...thermal,stages:[stage('first',white),stage('second',white)]});
  const apply = (pin:number, cfg=c) => run(p,{...cfg,excitation:{inputPowerDbm:pin}});
  near(value(apply(-6)[0]),-166.4929447376);
  for (const input of [-4,-3]) {
    const [total,added,source,amPm] = apply(input);
    for(const r of [total,added,amPm]) {assert.equal(r.status,'outside-domain');assert.match(r.reason,/second:IN.*压缩/);}
    assert.equal(source.status,'ok');assert.deepEqual(total.phaseContributions!.map(t=>t.status),['ok','ok','outside-domain']);
    assert.equal(total.phaseContributions![2].inputPowerDbm,input+7);
    near(value(apply(input,config({...defaultPhase,measuredTotal:known(-124).points}))[0]),-124);
  }
  const high = apply(3,config({...thermal,stages:[stage('first',known(-140)),stage('second',white)]}));
  assert.deepEqual(high[0].phaseContributions!.map(t=>t.status),['ok','ok','outside-domain']);
  const term = high[0].phaseContributions![2];
  assert.equal(term.status,'outside-domain'); assert.match(term.reason,/first:IN/);
  for (const residual of [white,ideal,known(-140)]) {
    const cfg = config({...thermal,stages:[stage('first',white),stage('second',residual)]});
    for (const pin of [-4,-3]) {
      const [total,added,source,amPm] = apply(pin,cfg);
      for (const r of [total,added,amPm]) {assert.equal(r.status,'outside-domain');assert.match(r.reason,/second:IN.*整链/);}
      assert.equal(source.status,'ok');assert.equal(total.phaseContributions![1].status,'ok');
      const local = total.phaseContributions![2];
      assert.equal(local.status,residual.kind==='white'?'outside-domain':residual.kind==='ideal'?'log-zero':'ok');
      if (local.status==='ok') assert.equal(local.value,-140);
    }
    assert.equal(apply(-6,cfg)[0].status,'ok');
  }
});

test('a missing MZM Vπ preserves direct measurements at both RF planes without validating extrapolated PM', () => {
  const p = parseProjectJson(readFileSync(new URL('../../examples/v1-mzm-dml.json', import.meta.url), 'utf8'));
  const fiber = builtInDefinitions.find(d => d.id === 'library-fiber') as ComponentDefinition;
  const complete: Project = { ...p, componentDefinitions: [...p.componentDefinitions, fiber],
    moduleDefinitions: p.moduleDefinitions.map(m => m.id !== p.rootModuleDefinitionId ? m : { ...m,
      instances: [...m.instances, { id:'fiber', name:'10 km', definitionId:fiber.id, parameterOverrides:{lengthKm:{kind:'fixed',value:10}} }],
      connections:[...m.connections!.map(c => c.id === 'mzm-pd' ? { ...c, to:{instanceId:'fiber',portId:'OPT_IN'} } : c),
        { id:'fiber-pd', from:{instanceId:'fiber',portId:'OPT_OUT'}, to:{instanceId:'pd1',portId:'OPT_IN'} }] }) };
  const incomplete = parseProjectJson(serializeProjectJson({ ...complete, componentDefinitions: complete.componentDefinitions.map(d =>
    d.id === 'library-mzm' ? { ...d, parameters:d.parameters?.map(param => param.id === 'vPi' ? {...param,defaultValue:undefined} : param) } : d) }));
  const cfg = config({ ...defaultPhase, source:known(-130), opticalWhiteProjection:true, stages:[
    {input:ref('mzm','RF_IN'),output:ref('pd1','RF_OUT'),noise:white}] });
  cfg.observations=cfg.observations.map(o => ({...o,target:{kind:'link',linkId:'mzm-link'}}));
  cfg.excitation={inputPowerDbm:-20};
  const total = { ...cfg, phaseNoise:{...defaultPhase, measuredTotal:known(-126).points} };
  for (const sample of [complete,incomplete]) {
    const r=run(sample,total);
    near(value(r[0]),-126);
    assert.match(r[0].phaseContributions![0].plane,/pd1:RF_OUT/);
    assert.match(r[0].phaseContributions![0].method,/实测输出总/);
    assert.ok(r.slice(1).every(item=>item.status==='unsupported'));
  }
  const [combined,added,source] = run(incomplete,cfg);
  near(value(source),-130); assert.match(source.phaseContributions![0].plane,/mzm:RF_IN/);
  assert.match(source.reference.plane,/加载 RF 输入源/);
  for (const r of [combined,added]) { assert.equal(r.status,'missing');assert.match(r.reason,/Vπ/); }
  const withoutDrive = run(incomplete,{...cfg,excitation:{}});
  near(value(withoutDrive[2]),-130);assert.equal(withoutDrive[1].status,'missing');
  near(value(run(incomplete,{...total,excitation:{}})[0]),-126);
  const unsupported = run(incomplete,{...total,phaseNoise:{...total.phaseNoise!,domain:'conversion'}});
  assert.equal(unsupported[0].status,'unsupported');
  assert.equal(run(incomplete,{...total,offsetHz:10})[0].status,'outside-domain');
  assert.equal(run(complete,{...total,excitation:{inputPowerDbm:20}})[0].status,'outside-domain');
});

test('normalized residuals need no absolute carrier; mixed calculations keep their measured contributions', () => {
  const p=project(true);
  const setup=(second:PhaseInput,source:PhaseInput=known(-130)) => {
    const input={...config({...defaultPhase,source,stages:[stage('first',known(-140)),stage('second',second)]}),excitation:{}};
    const reopened=parseProjectJson(serializeProjectJson({...p,analyses:[input]}));
    return run(reopened,reopened.analyses![0]);
  };
  const measured=setup(ideal);
  near(value(measured[0]),-129.586073148); near(value(measured[1]),-140); near(value(measured[2]),-130);
  assert.ok(measured[0].phaseContributions!.every(t=>t.inputPowerDbm===undefined));
  const mixed=setup(white);
  assert.equal(mixed[0].status,'missing');assert.equal(mixed[1].status,'missing');near(value(mixed[2]),-130);
  assert.deepEqual(mixed[0].phaseContributions!.map(t=>t.status),['ok','ok','missing']);
  const thermalSource=setup(ideal,{kind:'thermal'});
  assert.equal(thermalSource[0].status,'missing');near(value(thermalSource[1]),-140);assert.equal(thermalSource[2].status,'missing');
});

test('explicit source observations refer to the link input and output observations to its output', () => {
  const p=project(), base=config({...defaultPhase,source:known(-130),stages:[stage('first',known(-140))]});
  const read=(metricId:string,portId?:string)=>run(p,{...base,observations:[{metricId,target:{kind:'link',linkId:'test',...(portId&&{endpoint:ref('first',portId)})}}]})[0];
  for(const [id,port,other] of [['phase-source','IN','OUT'],['phase-total','OUT','IN'],['phase-added','OUT','IN']]) {
    near(value(read(id,port)),value(read(id)));assert.equal(read(id,other).status,'unsupported');
    assert.ok(read(id,port).reference.plane.includes(port));
  }
});
