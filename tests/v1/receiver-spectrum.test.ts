import assert from 'node:assert/strict';
import test from 'node:test';
import { builtInDefinitions } from '../../src/library/v1/built-in';
import type { ComponentDefinition, Project } from '../../src/model/v1/types';
import type { ParameterValue } from '../../src/model/v1/parameters';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import { runSpectrumGraph } from '../../src/engine/v1/spectrum-run';
import { rfStatistics, type OpticalField } from '../../src/engine/v1/signal-spectrum';
import type { SpectrumLine } from '../../src/engine/v1/discrete-fourier';
import type { SpectrumRun } from '../../src/engine/v1/spectrum-device';
import type { WaveformBand } from '../../src/engine/v1/rf-waveform';

const g = 1e9, root = 'root', carrierHz = 193.1e12, a = Math.sqrt(.001);
const f = (value:number) => ({kind:'fixed' as const,value});
const ep = (id:string,portId:string) => ({instancePath:[id],portId});
const line = (frequencyHz:number,re:number,im=0):SpectrumLine => ({frequencyHz,amplitude:{re,im}});
const field = (lines:SpectrumLine[], polarization='X', coherenceId='laser'):OpticalField => ({lines,polarization,coherenceId,carrierHz});
const two = [field([line(60*g,a),line(70*g,a)])];
const pdOut = ep('pd','RF_OUT'), ampOut = ep('amp','RF_OUT');
function project(pdSettings:Record<string,ParameterValue>={}, ampSettings?:Record<string,ParameterValue>):Project {
  const ids = ['laser','pd',...(ampSettings ? ['rf-amplifier'] : [])];
  const definitions = ids.map(n=>builtInDefinitions.find(d=>d.id==='library-'+n) as ComponentDefinition);
  return {id:'square-law',name:'PD',rootModuleDefinitionId:root,componentDefinitions:definitions,
    moduleDefinitions:[{id:root,name:root,kind:'module',ports:[],instances:ids.map((n,i)=>({
      id:['laser','pd','amp'][i], name:n, definitionId:'library-'+n,parameterOverrides:[{},pdSettings,ampSettings][i]})),
      connections:[{id:'opt',from:{instanceId:'laser',portId:'OPT_OUT'},to:{instanceId:'pd',portId:'OPT_IN'}},
        ...(ampSettings ? [{id:'rf',from:{instanceId:'pd',portId:'RF_OUT'},to:{instanceId:'amp',portId:'RF_IN'}}] : [])]}]};
}
function run(p:Project, fields:OpticalField[], waveform?:WaveformBand) {
  return runSpectrumGraph(parseProjectJson(serializeProjectJson(p)),{
    sources:[{endpoint:ep('laser','OPT_OUT'),signal:{type:'OPTICAL',reference:{plane:'laser'},fields}}],
    observations:[pdOut,...(p.moduleDefinitions[0].instances.length===3 ? [ampOut] : [])],waveform});
}
const near = (x:number,y:number,tol=1e-12) => assert.ok(Math.abs(x-y)<=tol, x+' vs '+y);
function rf(r:SpectrumRun,i=0) {
  const s = r.observations[i]?.signal;
  assert.ok(s,JSON.stringify(r.diagnostics));assert.equal(s.type,'RF');return s;
}
function power(r:SpectrumRun,i=0) {
  const s=rfStatistics(rf(r,i));assert.equal(s.status,'ok');return s.value;
}
function dc(r:SpectrumRun) {
  const result=r.detections![0].reading.meanCurrentA;assert.equal(result.availability,'available');return result.value;
}
const dbm = (w:number) => 10*Math.log10(w)+30;

test('two coherent 1 mW lines give the specified currents and loaded power in both passive receivers', () => {
  const outputs = ['external50','parallel50'].map(receiver => {
    const r=run(project({receiver}),two,{maxHz:10*g,sampleCount:128});assert.deepEqual(r.diagnostics,[]);
    near(dc(r),.0016);const ac=r.detections![0].reading.intrinsicAcCurrentA;assert.equal(ac.status,'ok');
    assert.deepEqual(ac.value.map(l=>l.frequencyHz),[-10*g,10*g]);near(2*ac.value[1].amplitude.re,.0016);
    const s=power(r);assert.equal(s.dcV,0);assert.equal(s.tones.length,1);near(s.totalPowerW,s.tones[0].powerW);
    assert.match(rf(r).phaseModel!,/零相位/);
    const wave=r.observations[0].waveform!;
    near(wave.meanLoadedPowerW,s.totalPowerW);
    near(wave.voltageV.reduce((n,v)=>n+v*v/50,0)/wave.voltageV.length,s.totalPowerW);
    near(wave.dtS,4/10e9/128);return dbm(s.totalPowerW);
  });
  near(outputs[0],-11.938200260,.000001);near(outputs[1],-17.958800173,.000001);near(outputs[0]-outputs[1],6.020599913,.000001);
});

test('single CW, orthogonal polarizations and unknown source phases have distinct current and RF outcomes', () => {
  const x=field([line(0,a)]), y=field([line(10*g,a)],'Y');
  for (const fields of [[x],[x,y],[]]) {
    const r=run(project(),fields,{});assert.deepEqual(r.diagnostics,[]);near(dc(r),fields.length*.0008);
    assert.deepEqual(rf(r).lines,[]);assert.deepEqual(r.observations[0].waveform!.voltageV,[0]);
  }
  const r=run(project(),[x,{...y,polarization:'X',coherenceId:'independent'}]);
  assert.ok(r.diagnostics.some(d=>d.status==='unsupported'));assert.equal(r.observations.length,0);near(dc(r),.0016);
  assert.equal(r.detections![0].reading.intrinsicAcCurrentA.status,'unsupported');
});

test('same-difference field pairs cancel or reinforce before power, and common phase leaves the RF invariant', () => {
  function read(last:number,phase:number) {
    return run(project(),[field([-1,0,1].map((n,i)=>line(n*g,a*(i===2?last:1)*Math.cos(phase),a*(i===2?last:1)*Math.sin(phase))))]);
  }
  const plus=read(1,0),minus=read(-1,0),rotated=read(-1,1.117);
  near(dc(minus),.0024);near(power(plus).tones[0].peakV,.16);assert.deepEqual(power(minus).tones.map(t=>t.frequencyHz),[2*g]);
  near(power(minus).tones[0].peakV,.08);near(power(rotated).totalPowerW,power(minus).totalPowerW);
  const selective=run(project(),[field([line(-g,a),line(0,a),line(g,0,a)])]);
  near(power(selective).tones[0].peakV,.08*Math.sqrt(2));
});

test('positive and negative nonuniform beat frequencies receive the correct complex PD and RF responses once', () => {
  const curve=(points:[number,number][])=>({kind:'rfCurve' as const,points});
  const p=project({response:f(-6)}, { gain:curve([[0,-1],[1,0],[4,6],[10,-12]]),rfPhase:curve([[0,0],[1,30],[4,120],[10,240]]) });
  const fields=[field([line(0,a),line(1*g,a),line(4*g,a)])];
  const r=run(p,fields,{minHz:1*g,maxHz:3*g});assert.deepEqual(r.diagnostics,[]);
  for(const [hz,gain,deg] of [[g,0,30],[3*g,4,90],[4*g,6,120]]) {
    const amplitude=rf(r,1).lines!.find(l=>l.frequencyHz===hz)!.amplitude;
    const modulus=.04*10**((gain-6)/20);near(amplitude.re,modulus*Math.cos(deg*Math.PI/180));
    near(amplitude.im,modulus*Math.sin(deg*Math.PI/180));
  }
  assert.equal(power(r,1).tones.length,3);assert.match(rf(r,1).phaseModel!,/展开相位/);
  near(r.observations[1].waveform!.meanLoadedPowerW,power(r,1).tones.slice(0,2).reduce((v,t)=>v+t.powerW,0));
  const outside=run(project({}, {gain:curve([[0,0],[3,0]])}),fields);
  assert.equal(outside.observations.length,1);assert.ok(outside.diagnostics.some(d=>d.status==='outside-domain' && d.reason.includes('4 GHz')));
  const empty=run(p,fields,{minHz:7*g,maxHz:9*g});near(empty.observations[1].waveform!.meanLoadedPowerW,0);
  const clipped=run(project({}, {inputP1:f(-12)}),two);
  assert.ok(clipped.diagnostics.some(d=>d.status==='outside-domain'&&d.reason.includes('P1dB')));
  assert.deepEqual(run(project({receiver:'parallel50'}, {inputP1:f(-12)}),two).diagnostics,[]);
});

test('active C(f) is already loaded and remains usable when responsivity is unknown', () => {
  const p=project({receiver:'active50',loadedGain:f(40),response:f(-18),responsivity:f(.4)});
  const r=run(p,two);near(dc(r),.0008);near(dbm(power(r).totalPowerW),-11.938200260,1e-6);
  const noRho = {...p,componentDefinitions:p.componentDefinitions.map(d=>({...d,transfers:d.transfers?.map(t=>t.kind==='oe'?{...t,responsivity:undefined}:t)}))};
  const active=run(noRho,two);near(power(active).totalPowerW,power(r).totalPowerW);
  assert.equal(active.detections![0].reading.meanCurrentA.availability,'unavailable');
  const limited={...p,componentDefinitions:p.componentDefinitions.map(d=>d.id!=='library-pd'?d:{...d,ports:d.ports.map(port=>port.id==='OPT_IN'?
    {...port,inputRating:{unit:'dBm' as const,max:1}}:port)})};
  assert.ok(run(limited,two).diagnostics.some(d=>d.status==='outside-domain'&&d.portId==='OPT_IN'));
});

function pm(n:number,beta:number) {
  const k=Math.abs(n);
  let term=1;
  for(let j=1;j<=k;j++) term*=beta/(2*j);
  let sum=term;
  for(let j=1;j<30;j++) {term*=-beta*beta/(4*j*(k+j));sum+=term;}
  return n<0 && k%2 ? -sum : sum;
}
test('wavelength-dependent responsivity preserves known DC and rejects an undefined cross-wavelength coefficient', () => {
  const p=project({responsivity:{kind:'channelTable',values:{DWDM_CH31:.4,DWDM_CH32:.8}}});
  const fields=[field([line(0,a),line(100*g,a)])];
  const r=run(p,fields);
  near(dc(r),.0012);assert.equal(r.observations.length,0);
  assert.equal(r.detections![0].reading.intrinsicAcCurrentA.status,'unsupported');
  const restricted={...p,componentDefinitions:p.componentDefinitions.map(d=>({...d,ports:d.ports.map(port=>d.id==='library-pd'&&port.id==='OPT_IN'
    ? {...port,channelIds:['DWDM_CH31' as const]} : port)}))};
  assert.ok(run(restricted,fields).diagnostics.some(d=>d.status==='outside-domain'&&d.portId==='OPT_IN'));
});
test('independent Jacobi–Anger PM vector converges to no RF; optical phase dispersion creates deterministic RF', () => {
  const beta=1.3;
  const runPm=(order:number,dispersion=0) => run(project(),[field(Array.from({length:2*order+1},(_,i)=>{
    const n=i-order, v=a*pm(n,beta), angle=dispersion*n*n;return line(n*g,v*Math.cos(angle),v*Math.sin(angle));
  }))]);
  const small=power(runPm(2)).totalPowerW,big=power(runPm(12)).totalPowerW;
  assert.ok(small>1e-8);assert.ok(big<1e-26);near(dc(runPm(12)),.0008);
  const r=runPm(12,.24);assert.ok(power(r).totalPowerW>1e-6);
  const sampleCount=512;let re=0,im=0;
  for(let k=0;k<sampleCount;k++) {
    const theta=2*Math.PI*k/sampleCount;let x=0,y=0;
    for(let n=-12;n<=12;n++) {const ang=n*theta+.24*n*n;x+=a*pm(n,beta)*Math.cos(ang);y+=a*pm(n,beta)*Math.sin(ang);}
    const voltage=40*(x*x+y*y);
    re+=voltage*Math.cos(theta)/sampleCount;im-=voltage*Math.sin(theta)/sampleCount;
  }
  const first=rf(r).lines!.find(l=>l.frequencyHz===g)!.amplitude;near(first.re,re);near(first.im,im);
});

test('a quasi-periodic display reports analytic long-time power independently of its finite sample window', () => {
  const r=run(project(),[field([line(0,a),line(g,a),line(Math.sqrt(2)*g,a)])],{sampleCount:64});
  const w=r.observations[0].waveform!;assert.equal(w.powerMethod,'analytic-long-time-average');
  near(w.meanLoadedPowerW,3*(.08**2)/(2*50));
  assert.ok(Math.abs(w.voltageV.reduce((s,v)=>s+v*v/50,0)/64-w.meanLoadedPowerW)>1e-8);
});

test('orthogonal polarizations form photocurrent beats using their own coherent-mode responsivities', () => {
  const p=project({responsivity:{kind:'channelTable',values:{DWDM_CH31:.4,DWDM_CH32:.4,DWDM_CH33:.8,DWDM_CH34:.8}}});
  const modes=[field([line(0,a)],'X'),field([line(200*g,a)],'Y')];
  const cw=run(p,modes);assert.deepEqual(cw.diagnostics,[]);near(dc(cw),.0012);assert.deepEqual(rf(cw).lines,[]);
  for (const sign of [1,-1]) {
    const r=run(p,[field([line(0,a),line(100*g,a)],'X'),field([line(200*g,a),line(300*g,sign*a)],'Y')]);
    assert.deepEqual(r.diagnostics,[]);near(dc(r),.0024);
    const ac=r.detections![0].reading.intrinsicAcCurrentA;assert.equal(ac.status,'ok');
    const peak=.0008+sign*.0016;
    near(2*ac.value[1].amplitude.re,peak);near(2*rf(r).lines![1].amplitude.re,50*peak);
    near(power(r).totalPowerW,peak**2*25);
  }
});

test('integer-period sample windows give exact mean power for odd counts and arbitrary single-tone phase', () => {
  for (const count of [8,9,15,17,31,37,129]) for (const deg of [0,49,90]) {
    const r=run(project({rfPhase:f(deg)}),two,{sampleCount:count});
    const w=r.observations[0].waveform!;const cycles=count*w.dtS*10*g;
    near(cycles,Math.round(cycles));assert.ok(cycles>=1 && cycles<=4);
    near(w.voltageV.reduce((sum,v)=>sum+v*v/50,0)/count,64e-6);
  }
});
