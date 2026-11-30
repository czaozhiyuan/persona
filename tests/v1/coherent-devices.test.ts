import assert from 'node:assert/strict';
import test from 'node:test';
import { builtInDefinitions } from '../../src/library/v1/built-in';
import type { ComponentDefinition, Instance, Project } from '../../src/model/v1/types';
import type { Connection } from '../../src/model/v1/topology';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import { runSpectrumGraph } from '../../src/engine/v1/spectrum-run';
import type { DeviceSignal, SpectrumRequest, SpectrumRun } from '../../src/engine/v1/spectrum-device';
import { opticalBeatSpectrum, opticalMeanPower, rfStatistics } from '../../src/engine/v1/signal-spectrum';

const ep = (id: string, portId: string) => ({ instancePath: [id], portId });
const inst = (id: string, template: string, settings: Record<string, number> = {}): Instance => ({
  id, name: id, definitionId: 'library-' + template, parameterOverrides:
    Object.fromEntries(Object.entries(settings).map(([k,v]) => [k,{ kind: 'fixed', value: v }])) });
const wire = (id: string, source: string, out: string, target: string, input: string, lossDb?: number): Connection =>
  ({ id, from: { instanceId: source, portId: out }, to: { instanceId: target, portId: input }, lossDb });
function project(instances: Instance[], connections: Connection[]): Project {
  const used = new Set(instances.map(i => i.definitionId));
  return parseProjectJson(serializeProjectJson({ id: 'fields', name: 'Fields', rootModuleDefinitionId: 'root',
    componentDefinitions: builtInDefinitions.filter(d => d.kind === 'component' && used.has(d.id)) as readonly ComponentDefinition[],
    moduleDefinitions: [{ kind: 'module', id: 'root', name: 'Root', ports: [], instances, connections }] }));
}
const near = (v: number, expected: number, error=1e-12) => assert.ok(Math.abs(v-expected) <= error, v + ' vs ' + expected);
function signal(run: SpectrumRun, id: string, port: string) {
  const item = run.observations.find(v => v.endpoint.instancePath[0] === id && v.endpoint.portId === port);
  assert.ok(item, JSON.stringify(run.diagnostics)); return item.signal;
}
function light(run: SpectrumRun, id: string, port: string) {
  const s = signal(run,id,port); assert.equal(s.type, 'OPTICAL'); return s;
}
function power(run: SpectrumRun, id: string, port: string) {
  const result = opticalMeanPower(light(run,id,port)); assert.equal(result.status,'ok'); return result.value;
}
const lambda = 1550e-9, f0 = 299792458/lambda;
function interferometer(kind: 'optical-phase'|'optical-delay', value: number) {
  const p=project([inst('src','laser',{power:0}),inst('split','field-coupler'),inst('arm',kind,{[kind==='optical-phase'?'phase':'delay']:value}),
    inst('join','field-coupler')], [wire('a','src','OPT_OUT','split','IN_A'),wire('b','split','OUT_A','arm','OPT_IN'),
    wire('c','split','OUT_B','join','IN_B'),wire('d','arm','OPT_OUT','join','IN_A')]);
  const observations = [ep('split','OUT_A'),ep('split','OUT_B'),ep('join','OUT_A'),ep('join','OUT_B')];
  const result=runSpectrumGraph(p,{sources:[],observations}); assert.deepEqual(result.diagnostics,[]); return result;
}
test('two physical couplers conserve power and a half carrier cycle swaps the CW dark and bright outputs', () => {
  for (const [kind,value,expected] of [['optical-phase',0,0],['optical-phase',90,.0005],['optical-phase',180,.001],
    ['optical-delay',0,0],['optical-delay',1e12/(2*f0),.001]] as const) {
    const result=interferometer(kind,value);
    near(power(result,'split','OUT_A'),.0005); near(power(result,'split','OUT_B'),.0005);
    near(power(result,'join','OUT_A'),expected); near(power(result,'join','OUT_B'),.001-expected);
  }
});
test('splitter port convention and attenuation include optical wire and fiber losses exactly once', () => {
  const p=project([inst('laser','laser',{power:0}),inst('s','splitter'),inst('a','optical-attenuator',{gain:-3}),
    inst('f','fiber',{lengthKm:10,dispersion:0,loss:2})],[
    wire('1','laser','OPT_OUT','s','OPT_IN'),wire('2','s','OPT_OUT_1','a','OPT_IN'),wire('3','a','OPT_OUT','f','OPT_IN',4)]);
  const result=runSpectrumGraph(p,{sources:[],observations:[ep('s','OPT_OUT_1'),ep('s','OPT_OUT_2'),ep('a','OPT_OUT'),ep('f','OPT_IN'),ep('f','OPT_OUT')]});
  assert.deepEqual(result.diagnostics,[]);
  near(power(result,'s','OPT_OUT_1'),.0005); near(power(result,'s','OPT_OUT_2'),.0005);
  near(light(result,'s','OPT_OUT_2').fields![0].lines[0].amplitude.im,Math.sqrt(.0005));
  near(power(result,'a','OPT_OUT'),.0005*10**(-3/10));
  near(power(result,'f','OPT_IN'),.0005*10**(-7/10));
  near(power(result,'f','OPT_OUT'),.0005*10**(-9/10));
});
test('separate lasers keep independent mean powers and require a common phase reference for deterministic interference', () => {
  for (const group of [0,7]) {
    const p=project([inst('laser1','laser',{power:0,coherenceGroup:group}),inst('laser2','laser',{power:0,phase:90,coherenceGroup:group}),
      inst('combiner','field-coupler')],[wire('1','laser1','OPT_OUT','combiner','IN_A'),wire('2','laser2','OPT_OUT','combiner','IN_B')]);
    const result=runSpectrumGraph(p,{sources:[],observations:[ep('combiner','OUT_A'),ep('combiner','OUT_B')]});
    near(power(result,'combiner','OUT_A'),group ? 0 : .001);
    near(power(result,'combiner','OUT_B'),group ? .002 : .001);
    assert.equal(opticalBeatSpectrum(light(result,'combiner','OUT_B')).status, group ? 'ok' : 'unsupported');
    assert.equal(result.diagnostics.length,group ? 0 : 2);
    assert.ok(result.diagnostics.every(d=>d.status==='unsupported' && d.reason.includes('相位关系')));
  }
});
test('loaded multi-tone source and matched RF divider preserve phase, Fourier conjugacy and per-tone power', () => {
  for (const phase of [0,53,90]) {
    const p=project([inst('rf','rf-two-tones',{tone2Phase:phase,impedance:75}),inst('tee','rf-divider')],
      [wire('rf','rf','RF_OUT','tee','RF_IN')]);
    const r=runSpectrumGraph(p,{sources:[],observations:[ep('rf','RF_OUT'),ep('tee','RF_A'),ep('tee','RF_B')]});
    assert.deepEqual(r.diagnostics,[]);
    for (const [id,port,scale] of [['rf','RF_OUT',1],['tee','RF_A',.5],['tee','RF_B',.5]] as const) {
      const v=signal(r,id,port); assert.equal(v.type,'RF');
      assert.equal(v.reference.impedanceOhm,75);
      const stats=rfStatistics(v); assert.equal(stats.status,'ok');
      near(10*Math.log10(stats.value.totalPowerW*1000/scale),3.010299956639812);
      assert.deepEqual(stats.value.tones.map(t=>t.frequencyHz),[1e9,2e9]);
      for (const tone of stats.value.tones) near(tone.powerW,.001*scale);
      const amp=v.lines!.find(l=>l.frequencyHz===2e9)!.amplitude; near(Math.atan2(amp.im,amp.re),phase*Math.PI/180);
    }
  }
});
test('absolute delay and fixed physical fiber reference act on each Fourier line, including carrier and both sidebands', () => {
  const offsets = [-2e9,0,2e9], carrier = f0+1e9;
  const incoming: DeviceSignal = { type:'OPTICAL', reference:{plane:'source'}, fields:[{carrierHz:carrier,polarization:'X',coherenceId:'s',
    lines:offsets.map(frequencyHz=>({frequencyHz,amplitude:{re:1,im:0}}))}] };
  const sources: SpectrumRequest['sources']=[{endpoint:ep('s','OPT_OUT'),signal:incoming}];
  for (const D of [0,16,-16]) {
    const L=10, groupPs=17, delayPs=0.071;
    const p=project([inst('s','laser'),inst('d','optical-delay',{delay:delayPs}),
      inst('f','fiber',{dispersion:D,lengthKm:L,groupDelay:groupPs,carrierPhase:37})],[
        wire('1','s','OPT_OUT','d','OPT_IN'),wire('2','d','OPT_OUT','f','OPT_IN')]);
    const r=runSpectrumGraph(p,{sources,observations:[ep('d','OPT_OUT'),ep('f','OPT_OUT')]}); assert.deepEqual(r.diagnostics,[]);
    for (const [index,offset] of offsets.entries()) {
      const delayPhase=-2*Math.PI*(carrier+offset)*delayPs*1e-12;
      const omega=2*Math.PI*(carrier-f0+offset), beta2=-D*1e-6*lambda**2/(2*Math.PI*299792458);
      const fiberPhase=-37*Math.PI/180-groupPs*1e-12*omega-0.5*beta2*L*1000*omega**2;
      for (const [id,phase] of [['d',delayPhase],['f',delayPhase+fiberPhase]] as const) {
        const amp=light(r,id,'OPT_OUT').fields![0].lines[index].amplitude;
        near(amp.re,Math.cos(phase),1e-10); near(amp.im,Math.sin(phase),1e-10);
      }
    }
  }
});

test('linear fiber preserves sideband power and DSB fading appears in the detected beat only', () => {
  const p=project([inst('s','laser'),inst('f','fiber',{dispersion:16,lengthKm:10})],[wire('fiber','s','OPT_OUT','f','OPT_IN')]);
  const hz=16e9;
  for (const offsets of [[-hz,0,hz],[0,hz]]) {
    const field: DeviceSignal={type:'OPTICAL',reference:{plane:'modulator'},fields:[{carrierHz:f0,polarization:'X',coherenceId:'shared',
      lines:offsets.map(frequencyHz=>({frequencyHz,amplitude:{re:frequencyHz===0 ? 1 : .1,im:0}}))}]};
    const r=runSpectrumGraph(p,{sources:[{endpoint:ep('s','OPT_OUT'),signal:field}],observations:[ep('f','OPT_OUT')]});
    assert.deepEqual(r.diagnostics,[]);
    const out=light(r,'f','OPT_OUT');
    near(power(r,'f','OPT_OUT'),1+(offsets.length-1)*.01);
    const beat=opticalBeatSpectrum(out); assert.equal(beat.status,'ok');
    const amp=beat.value.lines.find(l=>l.frequencyHz===hz)!.amplitude;
    const normalized=(amp.re**2+amp.im**2)/((offsets.length-1)*.1)**2;
    near(normalized,offsets.length===3 ? Math.cos(Math.PI*16e-6*lambda**2*10000*hz**2/299792458)**2 : 1);
  }
});

function wdmPair(reverse: boolean, secondNm = 1351, restrict = false): Project {
  const base = project([inst('s1','laser',{power:0,wavelength:1311,coherenceGroup:1}),
    inst('s2','laser',{power:0,wavelength:secondNm,coherenceGroup:1}), inst('join','field-coupler'),inst('a','optical-attenuator')],
    [wire('1','s1','OPT_OUT','join',reverse ? 'IN_B' : 'IN_A'), wire('2','s2','OPT_OUT','join',reverse ? 'IN_A' : 'IN_B'),
      wire('3','join','OUT_A','a','OPT_IN')]);
  return parseProjectJson(serializeProjectJson({ ...base, componentDefinitions: base.componentDefinitions.map(d => {
    if (d.fieldModel === 'attenuator') return { ...d, parameters: d.parameters!.map(p => p.kind === 'numeric' && p.id === 'gain' ?
      { ...p, valueKind: 'opticalValue' as const } : p) };
    if (d.fieldModel === 'cw' && restrict) return { ...d, ports: d.ports.map(p => p.id === 'OPT_OUT' ? { ...p,channelIds:['CWDM_1311' as const] } : p) };
    return d;
  }), instanceSettings: [{ instancePath: ['a'], parameterOverrides: { gain: { kind: 'channelTable', values: {CWDM_1311:0,CWDM_1351:-20} } } }] }));
}
const wdmObservations = [ep('s1','OPT_OUT'),ep('s2','OPT_OUT'),ep('join','OUT_A'),ep('a','OPT_OUT')];
test('channel-table attenuation uses each physical line after a coherent merge in either arm order', () => {
  for (const reverse of [false,true]) {
    const result = runSpectrumGraph(wdmPair(reverse), { sources: [], observations: wdmObservations });
    assert.deepEqual(result.diagnostics, []);
    for (const [id, port, expected] of [['join','OUT_A',[.0005,.0005]],['a','OPT_OUT',[.0005,.000005]]] as const) {
      const [field] = light(result,id,port).fields!;
      assert.equal(field.lines.length,2);
      for (const [i,nm] of [1311,1351].entries()) {
        const line = field.lines.find(l => Math.abs(field.carrierHz + l.frequencyHz - 299792458/(nm*1e-9)) < 1)!;
        near(line.amplitude.re**2 + line.amplitude.im**2,expected[i]);
      }
    }
    near(power(result,'a','OPT_OUT'),.000505);
  }
  const unmapped = runSpectrumGraph(wdmPair(false,1331), { sources: [], observations: wdmObservations });
  assert.ok(unmapped.diagnostics.some(d => d.instancePath[0] === 'a' && d.status === 'missing' && /通道/.test(d.reason)));
  assert.ok(!unmapped.observations.some(o => o.endpoint.instancePath[0] === 'a'));
  near(power(unmapped,'join','OUT_A'),.001);
});
test('CW output validates its declared channel while unrestricted sources may use a custom wavelength', () => {
  const restricted = runSpectrumGraph(wdmPair(false,1351,true), { sources: [], observations: wdmObservations });
  assert.ok(restricted.diagnostics.some(d => d.instancePath[0] === 's2' && d.portId === 'OPT_OUT' &&
    d.status === 'outside-domain' && /1311/.test(d.reason)));
  assert.ok(!restricted.observations.some(o => o.endpoint.instancePath[0] === 's2'));
  near(power(restricted,'s1','OPT_OUT'),.001);
  const free = runSpectrumGraph(project([inst('cw','laser',{wavelength:1347.25,power:0})],[]), {sources:[],observations:[ep('cw','OPT_OUT')]});
  assert.deepEqual(free.diagnostics,[]);
  near(light(free,'cw','OPT_OUT').fields![0].carrierHz,299792458/(1347.25*1e-9),.1);
});
