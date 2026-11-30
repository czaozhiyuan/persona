import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createLinkBudget } from '../../src/engine/v1/link-budget';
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
function measured(p: Project, bandwidth = 1e3, measurementNoisePsd?:number, linkId = 'dml-link') {
  const project = parseProjectJson(serializeProjectJson(p));
  const point = createLinkBudget(project).calculateNamedLink(project.namedLinks!.find(l=>l.id===linkId)!,
    {frequencyGHz:1,inputPowerDbm:-20,noiseBandwidthHz:bandwidth,measurementNoisePsd});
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
  const {point,noise}=measured(cascaded); close(n(point.gainDb),12); close(n(point.nfDb),20.972130154);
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
