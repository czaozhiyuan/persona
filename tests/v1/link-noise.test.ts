import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createLinkBudget } from '../../src/engine/v1/link-budget';
import { builtInDefinitions } from '../../src/library/v1/built-in';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { sourceThermalPsd } from '../../src/engine/v1/link-noise';
import type { BudgetMetric } from '../../src/engine/v1/budget-metric';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import type { ComponentDefinition, Project } from '../../src/model/v1/types';
import type { Detector } from '../../src/engine/v1/receiver-response';

const f = (value: number) => ({ kind:'fixed' as const, value });
const ref = (id: string, portId: string) => ({ instancePath:[id],portId });
function setup(pd: Partial<Detector> = {}, options: { photo?:number; k?:number; rin?:number } = {}): Project {
  const base = parseProjectJson(readFileSync(new URL('../../examples/v1-mzm-dml.json',import.meta.url),'utf8'));
  const { photo=.001, k=.005, rin=-150 } = options;
  return { ...base, componentDefinitions:base.componentDefinitions.map(d => {
    if (d.id === 'library-dml' || d.id === 'library-laser') return { ...d, ports:d.ports.map(p => !p.opticalEmitter ? p :
      { ...p,opticalEmitter:{ ...p.opticalEmitter,rinDbHz:f(rin) } }) };
    if (d.id !== 'library-pd') return d;
    return { ...d,transfers:d.transfers!.map(t => t.kind === 'oe' ? { ...t,darkCurrent:f(0),terminationK:f(290),addedNoisePsd:f(0),...pd } : t) };
  }),instanceSettings:base.instanceSettings!.map(s => s.instancePath[0] !== 'dml' ? s : { ...s,
    parameterOverrides:{ ...s.parameterOverrides,mode:'measured',power:f(10*Math.log10(photo/.8*1000)),slope:f(k) } }) };
}
function measured(p: Project, bandwidth = 1e3, measurementNoisePsd?:number, linkId = 'dml-link', inputPowerDbm = -20) {
  const project = parseProjectJson(serializeProjectJson(p));
  const point = createLinkBudget(project).calculateNamedLink(project.namedLinks!.find(l=>l.id===linkId)!,
    {frequencyGHz:1,inputPowerDbm,noiseBandwidthHz:bandwidth,measurementNoisePsd});
  assert.equal(point.kind,'conversion'); assert.ok(point.noise);
  return { point, noise:point.noise };
}
function n(metric: BudgetMetric) { assert.equal(metric.availability,'available'); return metric.value; }
function close(actual:number,expected:number) { assert.ok(Math.abs(actual-expected)<=Math.max(1e-35,Math.abs(expected)*1e-8), `${actual} vs ${expected}`); }
const term = (report: ReturnType<typeof measured>['noise'], prefix:string) => report.contributions.find(t=>t.name.startsWith(prefix))!;

test('one-sided DML PSD and NF through the normal project, analysis, receiver and bandwidth entry points', () => {
  const p = setup(), { point,noise } = measured(p,1e3,3e-19);
  close(n(point.gainDb),-20); assert.equal(point.status,'valid'); close(n(point.nfDb),27.103170729);
  close(n(noise.addedPsd),2.0509323685e-20); close(n(noise.totalPsd),2.0549362506e-20);
  close(n(noise.inputPsd),n(noise.totalPsd)*100);
  close(n(term(noise,'外部测量').outputPsd),3e-19);
  close(n(noise.totalPsd),noise.contributions.filter(c=>c.category!=='receiver').reduce((sum,c)=>sum+n(c.outputPsd),0));
  const ten = measured(p,1e4,8e-15).noise;
  close(n(noise.totalPsd),n(ten.totalPsd)); close(10*Math.log10(n(ten.integratedPower!)/n(noise.integratedPower!)),10);
  const doubled = measured(setup({}, {photo:.002})).noise;
  close(n(term(doubled,'光源 RIN').outputPsd),4*n(term(noise,'光源 RIN').outputPsd));
  close(n(term(doubled,'散粒').outputPsd),2*n(term(noise,'散粒').outputPsd));
  const external = measured(setup({receiver:'external50'})).noise;
  close(n(term(external,'散粒').outputPsd),4*n(term(noise,'散粒').outputPsd));
  assert.ok(!term(external,'内部 50')); assert.equal(term(noise,'内部 50').temperatureK,290);
  const warm = measured(setup({terminationK:f(320)})).noise;
  close(n(term(warm,'内部 50').psd),1.380649e-23*320);
  close(n(term(warm,'输入参考').outputPsd),n(term(noise,'输入参考').outputPsd));
  const target = {kind:'link' as const,linkId:'dml-link'};
  const config = { id:'noise',name:'噪声',modelId:'link-budget',modelVersion:'1',frequencyGHz:1,
    excitation:{inputPowerDbm:-20,noiseBandwidthHz:1e3},observations:['noise-figure','noise-output-psd','noise-power','noise-output-psd'].map(metricId=>({metricId,target})) };
  const result=solveAnalysisPoint(p,config); assert.deepEqual(result.diagnostics,[]);
  assert.deepEqual(result.results[1],result.results[3]); assert.equal(result.results[0].result.status,'ok');
  close(result.results[0].result.value,27.103170729);
});

test('active receiver coverage controls double counting; missing sources and zero gain retain useful partial readings', () => {
  const bare = measured(setup({receiver:'active50',loadedGain:f(20),activeNoiseCoverage:undefined}));
  assert.equal(bare.point.gainDb.availability,'available'); assert.equal(bare.point.nfDb.availability,'unavailable');
  const composite = measured(setup({receiver:'active50',loadedGain:f(20),activeNoiseCoverage:'complete',addedNoisePsd:f(1e-19)})).noise;
  assert.equal(composite.contributions.filter(x=>x.category==='dut').length,1); close(n(composite.addedPsd),1e-19);
  const separated = measured(setup({receiver:'active50',loadedGain:f(20),activeNoiseCoverage:'electronics',addedNoisePsd:f(1e-19),noiseTransimpedance:f(25)})).noise;
  close(n(separated.addedPsd),1e-19+4.005441585e-21+1.25e-20); assert.ok(!term(separated,'内部 50'));
  const missing = measured(setup({darkCurrent:undefined})).noise;
  assert.equal(missing.nfDb.availability,'unavailable'); close(n(term(missing,'光源 RIN').outputPsd),1.25e-20);
  const zero = measured(setup({}, {k:0})).noise;
  assert.equal(zero.nfDb.availability,'unavailable'); assert.equal(zero.nfDb.failure,'outside-domain'); close(n(zero.totalPsd),n(zero.addedPsd));
  const {noise:mzm} = measured(setup(),1,undefined,'mzm-link');
  const photo = 0.005547126174; close(n(term(mzm,'光源 RIN').currentPsd!),1e-15*photo**2);
});

test('physical three-stage cross-domain chain reproduces the A1 Friis reference and transports each contribution once', () => {
  const middleGain=10**(-23/10), nf=10**(35/10);
  const p=setup({receiver:'active50',loadedGain:f(20),activeNoiseCoverage:'complete',addedNoisePsd:f((nf-1)*middleGain*sourceThermalPsd)},
    {k:Math.sqrt(middleGain)/20});
  const amp=(id:string,gain:number,nf:number):ComponentDefinition=>({id,name:id,kind:'component',
    ports:[{id:'IN',type:'RF',direction:'in'},{id:'OUT',type:'RF',direction:'out'}],
    transfers:[{kind:'rf',fromPortId:'IN',toPortId:'OUT',gainDb:f(gain),nfDb:f(nf)}]});
  const wire=(id:string,a:string,from:string,b:string,to:string)=>({id,from:{instanceId:a,portId:from},to:{instanceId:b,portId:to}});
  const cascaded:Project={...p,componentDefinitions:[...p.componentDefinitions,amp('pre',15,8),amp('post',20,6)],
    namedLinks:[{id:'dml-link',name:'整链',from:ref('pre','IN'),to:ref('post','OUT')}],
    moduleDefinitions:p.moduleDefinitions.map(m=>({...m,instances:[...m.instances,{id:'pre',name:'pre',definitionId:'pre'},{id:'post',name:'post',definitionId:'post'}],
      connections:[...m.connections!,wire('input','pre','OUT','dml','RF_IN'),wire('output','pd2','RF_OUT','post','IN')]}))};
  const {point,noise}=measured(cascaded, 1000, undefined, 'dml-link', -35);
  assert.equal(point.segments[0].extrapolated, false); close(n(point.gainDb),12); close(n(point.nfDb),20.972130154);
  assert.equal(noise.contributions.filter(t=>t.category==='source').length,1);
  const pre=noise.contributions.find(t=>t.endpoint.instancePath[0]==='pre'&&t.category==='dut')!;
  close(n(pre.outputPsd)/n(pre.psd),middleGain*100);
  const post=noise.contributions.find(t=>t.endpoint.instancePath[0]==='post'&&t.category==='dut')!;
  close(n(post.outputPsd),n(post.psd));
});

test('active optical routes keep their gain and known PD components while excluding a complete NF', () => {
  const p=setup(), def:ComponentDefinition={kind:'component',id:'edfa',name:'EDFA',ports:[{id:'IN',type:'OPTICAL',direction:'in'},{id:'OUT',type:'OPTICAL',direction:'out'}],
    transfers:[{kind:'optical',fromPortId:'IN',toPortId:'OUT',gainDb:f(2),noiseRole:'active'}]};
  const trial:Project={...p,componentDefinitions:[...p.componentDefinitions,def],
    moduleDefinitions:p.moduleDefinitions.map(m=>({...m,instances:[...m.instances,{id:'edfa',name:'EDFA',definitionId:'edfa'}],
      connections:[...m.connections!.map(c=>c.id==='dml-pd'?{...c,to:{instanceId:'edfa',portId:'IN'}}:c),
        {id:'span',from:{instanceId:'edfa',portId:'OUT'},to:{instanceId:'pd2',portId:'OPT_IN'}}]}))};
  const {point,noise}=measured(trial); close(n(point.gainDb),-16);
  assert.equal(point.nfDb.availability,'unavailable'); assert.match(point.nfDb.reason,/edfa.*ASE/);
  assert.equal(term(noise,'散粒').outputPsd.availability,'available');
});

function noiseObservations(project: Project, linkId: string, inputPowerDbm: number, frequencyGHz = 1) {
  return solveAnalysisPoint(project, { id: 'test', name: 'Test', modelId: 'link-budget', modelVersion: '1',
    frequencyGHz, excitation: { inputPowerDbm, noiseBandwidthHz: 1000 },
    observations: ['noise-figure', 'noise-output-psd', 'noise-added-psd', 'noise-input-psd', 'noise-power']
      .map(metricId => ({ metricId, target: { kind: 'link', linkId } })) });
}

test('a drive outside the small-signal domain preserves detector estimates and invalidates whole-link observations', () => {
  const project = setup();
  const { point, noise } = measured(project, 1000, undefined, 'dml-link', 0);
  assert.equal(point.status, 'partial');
  assert.equal(point.segments[0].extrapolated, true);
  close(n(point.segments[0].modulationDepth), 1.264911064);
  assert.match(point.diagnostics.find(d => d.code === 'noise_limit')!.reason, /小信号/);
  close(n(term(noise,'散粒').psd), 4.005441585e-21);
  assert.ok(noiseObservations(project, 'dml-link', 0).results.every(r => r.result.status === 'outside-domain'));
  assert.ok(noiseObservations(project, 'dml-link', -20).results.every(r => r.result.status === 'ok'));
});

test('DML measured slope with a composite receiver still needs P0 to establish the small-signal domain', () => {
  const active = setup({ receiver: 'active50', loadedGain: f(20), activeNoiseCoverage: 'complete', addedNoisePsd: f(1e-19) });
  const missing = parseProjectJson(serializeProjectJson({ ...active, componentDefinitions: active.componentDefinitions.map(d =>
    d.id !== 'library-dml' ? d : { ...d, parameters: d.parameters?.map(p => p.id === 'power' ? { ...p, defaultValue: undefined } : p) }),
    instanceSettings: active.instanceSettings!.map(s => s.instancePath[0] === 'dml' ? { ...s,
      parameterOverrides: Object.fromEntries(Object.entries(s.parameterOverrides!).filter(([key]) => key !== 'power')) } : s) }));
  const { point, noise } = measured(missing, 1000, undefined, 'dml-link', 0);
  const depth = point.segments[0].modulationDepth;
  assert.equal(depth.availability, 'unavailable');
  assert.match(depth.reason, /P0/);
  assert.equal(point.status, 'partial');
  close(n(point.gainDb), -20);
  close(n(term(noise, '有源接收器总附加噪声').psd), 1e-19);
  const observations = noiseObservations(missing, 'dml-link', 0);
  assert.deepEqual(observations.results.map(r => r.result.status), Array(5).fill('missing'));
  assert.ok(observations.diagnostics.every(d => d.reason === depth.reason));
  assert.ok(noiseObservations(active, 'dml-link', 0).results.every(r => r.result.status === 'outside-domain'));
  close(n(measured(active).point.nfDb), 33.9769257101);
});

test('a persisted passive fiber supports dispersion and noise observations on the same MZM link', () => {
  const base = setup();
  const fiber = builtInDefinitions.find(d => d.id === 'library-fiber') as ComponentDefinition;
  const target = { kind: 'link' as const, linkId: 'mzm-link' };
  const common = { name: 'MZM', modelVersion: '1', frequencyGHz: 1, excitation: { inputPowerDbm: -20, noiseBandwidthHz: 1000 } };
  const project = parseProjectJson(serializeProjectJson({ ...base, componentDefinitions: [...base.componentDefinitions, { ...fiber,
    transfers: fiber.transfers!.map(t => t.kind === 'optical' ? { ...t, noiseRole: 'passive' } : t) }],
    moduleDefinitions: base.moduleDefinitions.map(m => ({ ...m,
      instances: [...m.instances, { id: 'fiber', definitionId: fiber.id, name: 'Fiber',
        parameterOverrides: { lengthKm: f(10), dispersion: f(16), loss: f(0) } }],
      connections: [...m.connections!.map(c => c.id === 'mzm-pd' ? { ...c, to: { instanceId: 'fiber', portId: 'OPT_IN' } } : c),
        { id: 'fiber-pd', from: { instanceId: 'fiber', portId: 'OPT_OUT' }, to: { instanceId: 'pd1', portId: 'OPT_IN' } }] })),
    analyses: [
      { ...common, id: 'noise', modelId: 'link-budget', observations: ['noise-figure', 'noise-power'].map(metricId => ({ metricId, target })) },
      { ...common, id: 'dsb', modelId: 'dsb-imdd', customWavelengthNm: 1550, observations: [{ metricId: 'dsb-first-null', target }] }
    ] }));
  const [noise, dispersion] = project.analyses!.map(analysis => solveAnalysisPoint(project, analysis));
  assert.deepEqual([noise.diagnostics, dispersion.diagnostics], [[], []]);
  const first = dispersion.results[0].result;
  assert.equal(first.status, 'ok'); close(first.value, 19.747115399);
  const reference = measured(base, 1000, undefined, 'mzm-link');
  const expected = [n(reference.point.nfDb), n(reference.noise.integratedPower!)];
  noise.results.forEach(({ result }, index) => { assert.equal(result.status, 'ok'); close(result.value, expected[index]); });
});

function twoModulators(shared: boolean, ideal: boolean, active: boolean) {
  const p = setup(active ? { receiver: 'active50', loadedGain: f(20), activeNoiseCoverage: 'complete', addedNoisePsd: f(1e-18) } : {});
  const splitter: ComponentDefinition = { kind: 'component', id: 'split', name: 'Splitter',
    ports: [{ id: 'in', type: 'OPTICAL', direction: 'in' }, ...['a','b'].map(id => ({ id, type: 'OPTICAL' as const, direction: 'out' as const }))],
    transfers: [{ kind: 'splitter', fromPortId: 'in', toPortId: 'a', secondPortId: 'b', firstPercent: f(50), excessLossDb: f(0) }] };
  const wire = (id: string, from: string, port: string, to: string, input: string) =>
    ({ id, from: { instanceId: from, portId: port }, to: { instanceId: to, portId: input } });
  const project: Project = { ...p, componentDefinitions: [...p.componentDefinitions.map(d => !ideal || d.id !== 'library-laser' ? d :
    { ...d, ports: d.ports.map(port => port.opticalEmitter ? { ...port, opticalEmitter: { ...port.opticalEmitter, rinDbHz: 'ideal' as const } } : port) }), splitter],
    namedLinks: [{ id: 'cascade', name: 'Cascade', from: ref('mzm','RF_IN'), to: ref('pd2','RF_OUT') }],
    instanceSettings: [...p.instanceSettings!, { ...p.instanceSettings!.find(s => s.instancePath[0] === 'mzm')!, instancePath: ['mzm2'] }],
    moduleDefinitions: p.moduleDefinitions.map(m => ({ ...m, instances: [...m.instances,
      { id: 'mzm2', name: 'MZM2', definitionId: 'library-mzm' }, { id: 'laser2', name: 'Laser2', definitionId: 'library-laser' },
      { id: 'split', name: 'Splitter', definitionId: 'split' }],
      connections: [wire('supply','laser','OPT_OUT','split','in'), wire('first','split','a','mzm','LASER_IN'),
        wire('second',shared ? 'split' : 'laser2',shared ? 'b' : 'OPT_OUT','mzm2','LASER_IN'),
        wire('detect1','mzm','OPT_OUT','pd1','OPT_IN'), wire('cascade','pd1','RF_OUT','mzm2','RF_IN'),
        wire('detect2','mzm2','OPT_OUT','pd2','OPT_IN')] })) };
  return parseProjectJson(serializeProjectJson(project));
}

test('RIN from the same emitter through two receivers requires a cross spectrum, including composite receivers', () => {
  for (const active of [false, true]) {
    const shared = twoModulators(true, false, active);
    const { point, noise } = measured(shared, 1000, undefined, 'cascade', -35);
    assert.equal(point.status, 'partial');
    assert.deepEqual(noise.limits.map(l => l.endpoint), [ref('laser', 'OPT_OUT')]);
    assert.match(noise.limits[0].reason, /相关噪声互谱/);
    const carriers = noise.contributions.filter(t => t.rinSource?.instancePath[0] === 'laser');
    assert.equal(carriers.length, 2);
    assert.ok(carriers.every(t => n(t.outputPsd) > 0));
    assert.ok(noiseObservations(shared, 'cascade', -35).results.every(r => r.result.status === 'unsupported'));
    for (const [same, ideal] of [[false, false], [true, true]]) {
      const control = twoModulators(same, ideal, active);
      assert.equal(measured(control, 1000, undefined, 'cascade', -35).point.status, 'valid');
    }
  }
});

test('negative RF stage NF has the same domain status in Friis, PSD and registered observations', () => {
  const project = parseProjectJson(readFileSync(new URL('../../examples/v1-project.json', import.meta.url), 'utf8'));
  const invalid = parseProjectJson(serializeProjectJson({ ...project, componentDefinitions: project.componentDefinitions.map(d => ({
    ...d, transfers: d.transfers?.map(t => t.kind === 'rf' ? { ...t, nfDb: f(-1) } : t) })) }));
  const link = invalid.namedLinks!.find(l => l.id === 'pure-rf')!;
  const point = createLinkBudget(invalid).calculateNamedLink(link, { frequencyGHz: 2, inputPowerDbm: -20 });
  assert.equal(point.kind, 'rf');
  assert.equal(point.status, 'partial');
  assert.equal(point.gainDb.availability, 'available');
  for (const metric of [point.nfDb, point.noise!.nfDb, point.noise!.addedPsd]) {
    assert.equal(metric.availability, 'unavailable');
    assert.equal(metric.failure, 'outside-domain');
    assert.match(metric.reason, /NF 小于零/);
  }
  assert.ok(noiseObservations(invalid, 'pure-rf', -20, 2).results.every(r => r.result.status === 'outside-domain'));
});
