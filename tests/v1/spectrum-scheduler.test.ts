import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ComponentDefinition, EndpointRef, ModuleDefinition, PortDefinition, Project } from '../../src/model/v1/types';
import type { NumericParameter } from '../../src/model/v1/parameters';
import { spectrumDeviceModels, type DeviceEvaluation, type DeviceSignal, type SpectrumDeviceModel, type SpectrumRequest } from '../../src/engine/v1/spectrum-device';
import { runSpectrumGraph } from '../../src/engine/v1/spectrum-run';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';

const port = (id: string, direction: PortDefinition['direction'], type: PortDefinition['type']='OPTICAL'): PortDefinition => ({id,direction,type});
const component = (id: string, ...ports: PortDefinition[]): ComponentDefinition => ({id,name:id,kind:'component',ports});
const slot = (id: string, definitionId: string) => ({id,name:id,definitionId});
const ep = (instancePath: string[],portId: string): EndpointRef => ({instancePath,portId});
const pin = (instanceId:string,portId:string) => ({instanceId,portId});
const wire = (id:string,a:string,p:string,b:string,q:string) => ({id,from:pin(a,p),to:pin(b,q)});
const fixed = (value:number) => ({kind:'fixed' as const,value});
const gainParameter: NumericParameter = {id:'gain',name:'gain',kind:'numeric',unit:'ratio',valueKind:'fixed',defaultValue:fixed(1),overridable:true};
const optical = (re:number): DeviceSignal => ({type:'OPTICAL',reference:{plane:'port'},
  fields:[{carrierHz:193e12,polarization:'x',coherenceId:'source',lines:[{frequencyHz:0,amplitude:{re,im:0}}]}]});
const rf = (re:number): DeviceSignal => ({type:'RF',reference:{plane:'loaded',impedanceOhm:50},
  lines:re ? [{frequencyHz:0,amplitude:{re,im:0}}] : []});
const read = (s:DeviceSignal) => s.type === 'OPTICAL' ? s.fields![0].lines[0].amplitude.re : s.lines![0]?.amplitude.re ?? 0;
function model(id:string, ports:SpectrumDeviceModel['ports'], evaluate:SpectrumDeviceModel['evaluate']): SpectrumDeviceModel {
  return {id,version:'test-1',matches:instance=>instance.definition.id===id,ports,evaluate};
}
const input = (id:string,type:'RF'|'OPTICAL'='OPTICAL') => ({id,type,role:'in' as const});
const output = (id:string,type:'RF'|'OPTICAL'='OPTICAL') => ({id,type,role:'out' as const});
const source = {endpoint:ep(['s'],'out'),signal:optical(1)};
const request = {sources:[source],observations:[ep(['j'],'out')]};
const splitter = model('split',()=>[input('in'),output('a'),output('b')],({inputs})=>{
  const half = optical(read(inputs.get('in')!)/Math.sqrt(2));
  return new Map([['a',half],['b',half]]);
});
const join = model('join',()=>[input('a'),input('b'),output('out')],({inputs})=>
  new Map([['out',optical((read(inputs.get('a')!)+read(inputs.get('b')!))/Math.sqrt(2))]]));
const makeProject = (definitions: ComponentDefinition[], root: ModuleDefinition, extra: ModuleDefinition[]=[]): Project => ({
  id:'p',name:'test',rootModuleDefinitionId:root.id,componentDefinitions:definitions,moduleDefinitions:[root,...extra],
});
function branched(nested:boolean) {
  const terminals = [port('in','bidirectional'),port('out','bidirectional')];
  const definitions = [component('src',port('out','out')),component('split',port('in','in'),port('a','out'),port('b','out')),
    {...component('gain',...terminals),parameters:[gainParameter]},component('join',port('a','in'),port('b','in'),port('out','out'))];
  const branch = nested ? 'card':'gain';
  const root: ModuleDefinition = {id:'root',name:'root',kind:'module',ports:[],
    instances:[slot('j','join'),slot('s','src'),slot('a',branch),slot('b',branch),slot('sp','split')],
    connections:[wire('a','s','out','sp','in'),wire('b','sp','a','a','in'),wire('c','sp','b','b','in'),
      wire('d','a','out','j','a'),wire('e','b','out','j','b')]};
  const card: ModuleDefinition = {id:'card',name:'card',kind:'module',ports:terminals,instances:[slot('inside','gain')],
    parameters:[gainParameter],parameterMappings:[{parameterId:'gain',target:{instanceId:'inside',parameterId:'gain'}}],
    portMappings:['in','out'].map(portId=>({portId,target:pin('inside',portId)}))};
  return {...makeProject(definitions,root,nested ? [card]:[]),instanceSettings:[
    {instancePath:['a'],parameterOverrides:{gain:fixed(.5)}},{instancePath:['b'],parameterOverrides:{gain:fixed(1)}}]};
}

test('split paths recombine once with both inputs; nested bidirectional mappings preserve independent parameter owners', () => {
  for (const nested of [false,true]) {
    const parameters: DeviceEvaluation['parameters'][number][] = [];
    const gain = model('gain',()=>[input('in'),output('out')],({inputs,parameters:params})=>{
      parameters.push(params[0]);
      const value=params[0].value; assert.ok(value && typeof value === 'object' && value.kind==='fixed');
      return new Map([['out',optical(read(inputs.get('in')!)*value.value)]]);
    });
    gain.internalFeedback = 'analytic';
    const calls:string[][]=[];
    const graph = branched(nested), before=JSON.stringify(graph);
    const result = runSpectrumGraph(graph,{...request,observations:[...request.observations,...request.observations,ep(['a'],'out')]},
      [...spectrumDeviceModels,splitter,gain,join], p=>calls.push([...p.device.instancePath]));
    assert.deepEqual(result.diagnostics,[]);
    assert.equal(calls.length,5); assert.deepEqual(calls.at(-1),['j']);
    assert.equal(result.observations.length,3);
    for(const item of result.observations.slice(0,2)) assert.ok(Math.abs(read(item.signal)-.75)<1e-12);
    assert.deepEqual(parameters.map(p=>[p.origin.instancePath,p.mapped,p.sourceKind]),[
      [['a'],nested,'instance-override'],[['b'],nested,'instance-override']]);
    assert.deepEqual(parameters.map(p=>p.binding.instancePath),nested ? [['a','inside'],['b','inside']] : [['a'],['b']]);
    assert.equal(JSON.stringify(graph),before);
  }
});

test('all optical/RF inputs are ready for a single multi-output evaluation; only declared optional RF defaults to zero', () => {
  const mix = component('mix',port('opt','in'),port('r1','in','RF'),port('r2','in','RF'),port('bias','in','RF'),
    port('supply','in','DC_POWER'),port('cmd','in','CONTROL'),port('up','out'),port('down','out'));
  const root:ModuleDefinition={id:'root',name:'root',kind:'module',ports:[],instances:[slot('m','mix'),slot('s','src')],
    connections:[wire('o','s','o','m','opt'),wire('a','s','a','m','r1'),wire('b','s','b','m','r2')]};
  const graph = makeProject([mix,component('src',port('o','out'),port('a','out','RF'),port('b','out','RF'))],root);
  const req:SpectrumRequest = {sources:[['o',optical(2)],['a',rf(3)],['b',rf(4)]].map(([p,s])=>
    ({endpoint:ep(['s'],p as string),signal:s as DeviceSignal})),observations:[ep(['m'],'up'),ep(['m'],'down')]};
  let count=0;
  const device=model('mix',()=>[input('opt'),input('r1','RF'),input('r2','RF'),{...input('bias','RF'),optionalZero:rf(0)},output('up'),output('down')],
    ({inputs})=>{ count++; assert.deepEqual([...inputs.values()].map(read),[2,3,4,0]); return new Map([['up',optical(9)],['down',optical(-1)]]); });
  const models = [...spectrumDeviceModels,device];
  const run = runSpectrumGraph(graph,{...req,observations:[...req.observations,ep(['m'],'bias')]},models);
  assert.deepEqual(run.diagnostics,[]); assert.deepEqual(run.observations.map(o=>read(o.signal)),[9,-1,0]); assert.equal(count,1);
  const broken = runSpectrumGraph({...graph,moduleDefinitions:[{...root,connections:root.connections!.slice(0,2)}]},req,models);
  assert.equal(count,1); assert.equal(broken.observations.length,0);
  assert.ok(broken.diagnostics.some(d=>d.instancePath[0]==='m' && d.portId==='r2' && d.status==='missing'));
});

test('locates unsupported devices, physical fanout and external feedback while independent source survives', () => {
  const gain = {...model('gain',()=>[input('in'),output('out')],({inputs})=>new Map([['out',inputs.get('in')!]])),internalFeedback:'analytic' as const};
  const graph = branched(false), root=graph.moduleDefinitions[0];
  const run = (connections: ModuleDefinition['connections'], models=[...spectrumDeviceModels,gain,splitter,join]) =>
    runSpectrumGraph({...graph,moduleDefinitions:[{...root,connections}]},{...request,observations:[source.endpoint,...request.observations]},models);
  const cycle = run([wire('r1','a','out','b','in'),wire('r2','b','out','a','in')]);
  assert.deepEqual(cycle.diagnostics.filter(d=>d.reason.includes('外部反馈')).map(d=>[d.instancePath[0],d.portId]).sort(),[['a','in'],['b','in']]);
  assert.equal(read(cycle.observations[0].signal),1);
  const fanout = run([...root.connections!.slice(0,2),wire('extra','sp','a','b','in'),...root.connections!.slice(3)]);
  assert.ok(fanout.diagnostics.some(d=>d.instancePath[0]==='sp' && d.portId==='a' && d.reason.includes('分光')));
  assert.equal(fanout.observations.length,1);
  const absent = run(root.connections,[...spectrumDeviceModels,splitter,join]);
  assert.ok(absent.diagnostics.some(d=>d.status==='unsupported' && d.instancePath[0]==='a'));
  assert.equal(absent.observations.length,1);
  assert.throws(()=>runSpectrumGraph(graph,{...request,limits:{maxInstances:2}}),/实例数超过预算/);
});

test('root ports are aliases; invalid excitations and broken port mappings remain local and traceable', () => {
  const pass = model('pass',()=>[input('in'),output('out')],({inputs})=>new Map([['out',inputs.get('in')!]]));
  const root:ModuleDefinition={id:'root',kind:'module',name:'root',
    ports:[port('drive','in'),port('result','out'),port('floating','in')],instances:[slot('p','pass')],
    portMappings:[{portId:'drive',target:pin('p','in')},{portId:'result',target:pin('p','out')}]};
  const graph=makeProject([component('pass',port('in','in'),port('out','out'))],root);
  const drive={endpoint:ep([],'drive'),signal:optical(2)};
  const req={sources:[drive],observations:[ep([],'result')]};
  const run = (sources:SpectrumRequest['sources'])=>runSpectrumGraph(graph,{...req,sources},[pass]);
  const good=run([drive,{...drive,endpoint:ep([],'floating')}]);
  assert.deepEqual(good.observations.map(o=>read(o.signal)),[2]);
  assert.ok(good.diagnostics.some(d=>d.portId==='floating' && d.reason.includes('映射')));
  const duplicate=run([drive,drive]);
  assert.equal(duplicate.observations.length,0);
  assert.ok(duplicate.diagnostics.some(d=>d.portId==='drive' && d.reason.includes('多个激励')));
  for (const sources of [[{...drive,signal:rf(1)}],[{...drive,endpoint:ep(['p'],'in')}]]) {
    const invalid=run(sources);
    assert.equal(invalid.observations.length,0);
    assert.ok(invalid.diagnostics.some(d=>d.status==='outside-domain'));
  }
  assert.throws(()=>runSpectrumGraph(graph,{...req,limits:{maxLines:1}},[pass]),/累计计算谱线数超过预算/);
  assert.throws(()=>runSpectrumGraph(graph,{...req,sources:[drive,drive],limits:{maxLines:1}},[pass]),/激励谱线数超过预算/);
});

test('optional inputs wired to failed sources stay missing and multi-output publication is atomic', () => {
  const s = component('src',port('out','out','RF'));
  const d = component('d',port('in','in','RF'),port('x','out'),port('y','out'));
  const root:ModuleDefinition={id:'root',kind:'module',name:'root',ports:[],instances:[slot('s','src'),slot('d','d')],
    connections:[wire('broken','s','out','d','in')]};
  const graph=makeProject([s,d],root);
  let calls=0;
  const partial=model('d',()=>[{...input('in','RF'),optionalZero:rf(0)},output('x'),output('y')],()=>{
    calls++; return new Map([['x',optical(1)]]);
  });
  const observations=[ep(['d'],'x'),ep(['d'],'y')];
  const run=(sources:SpectrumRequest['sources'])=>runSpectrumGraph(graph,{sources,observations},[...spectrumDeviceModels,partial]);
  assert.ok(run([]).diagnostics.some(e=>e.portId==='in' && e.status==='missing'));
  assert.equal(calls,0);
  const missing=run([{endpoint:ep(['s'],'out'),signal:rf(1)}]);
  assert.equal(calls,1); assert.equal(missing.observations.length,0);
  assert.ok(missing.diagnostics.some(e=>e.portId==='y' && e.status==='missing'));
});

test('one-way module interfaces constrain the model flow through bidirectional child and cable ports', () => {
  const sourceModel=model('osc',()=>[output('wave')],()=>new Map([['wave',optical(1)]]));
  const sinkModel=model('sink',()=>[input('wave'),output('out')],({inputs})=>new Map([['out',inputs.get('wave')!]]));
  for (const inside of ['osc','sink']) for (const direction of ['in','out','bidirectional'] as const) {
    const card: ModuleDefinition={id:'card',name:'card',kind:'module',ports:[port('public',direction)],instances:[slot('inner',inside)],
      portMappings:[{portId:'public',target:pin('inner','wave')}]};
    const outside=inside==='osc' ? 'sink':'osc';
    const root: ModuleDefinition={id:'root',name:'root',kind:'module',ports:[],instances:[slot('a','card'),slot('b',outside),slot('ind','osc')],
      connections:[direction==='in' ? wire('link','b','wave','a','public') : wire('link','a','public','b','wave')]};
    const graph=makeProject([component('osc',port('wave','bidirectional')),component('sink',port('wave','bidirectional'),port('out','out'))],root,[card]);
    const to=ep(inside==='sink' ? ['a','inner'] : ['b'],'out');
    const cable={...root,connections:[],cableBundles:[{id:'cable',coreCount:1,cores:[{id:'core',a:{pin:1,endpoint:pin('a','public')},
      b:{pin:1,endpoint:pin('b','wave')}}]}]};
    for (const candidate of [graph,{...graph,moduleDefinitions:[cable,card]}]) {
      const result=runSpectrumGraph(parseProjectJson(serializeProjectJson(candidate)),{sources:[],observations:[ep(['ind'],'wave'),to]},[sourceModel,sinkModel]);
      const allowed=direction==='bidirectional' || direction===(inside==='osc' ? 'out':'in');
      assert.deepEqual(result.observations.map(o=>read(o.signal)),allowed ? [1,1] : [1],inside+' / '+direction);
      if (allowed) assert.deepEqual(result.diagnostics,[]);
      else assert.ok(result.diagnostics.some(d=>d.instancePath.join('/')==='a' && d.portId==='public' && d.reason.includes('方向')));
    }
  }
});

test('optional zero remains local to a floating input across nested mappings, with valid and failed upstream controls', () => {
  const device=model('biased',()=>[{...input('bias','RF'),optionalZero:rf(0)},output('out','RF')],({inputs})=>
    new Map([['out',rf(read(inputs.get('bias')!)+1)]]));
  const defs=[component('biased',port('bias','in','RF'),port('out','out','RF')),component('src',port('out','out','RF'))];
  const wrap=(id:string,child:string):ModuleDefinition=>({id,name:id,kind:'module',ports:defs[0].ports,instances:[slot('p',child)],
    portMappings:['bias','out'].map(portId=>({portId,target:pin('p',portId)}))});
  for (const nested of [false,true]) for (const mode of ['open','driven','failed']) {
    const root:ModuleDefinition={id:'root',name:'root',kind:'module',ports:[],instances:[slot('a',nested ? 'box':'biased'),
      ...(mode==='open' ? [] : [slot('s','src')])],connections:mode==='open' ? [] : [wire('feed','s','out','a','bias')]};
    const graph=makeProject(defs,root,nested ? [wrap('card','biased'),wrap('box','card')]:[]);
    const sources=mode==='driven' ? [{endpoint:ep(['s'],'out'),signal:rf(7)}] : [];
    const r=runSpectrumGraph(parseProjectJson(serializeProjectJson(graph)),{sources,observations:[ep(['a'],'out'),ep(['a'],'bias')]},
      [...spectrumDeviceModels,device]);
    assert.deepEqual(r.observations.map(o=>read(o.signal)),mode==='failed' ? [] : mode==='driven' ? [8,7] : [1,0]);
    if(mode==='failed') assert.ok(r.diagnostics.some(d=>d.portId==='bias' && d.status==='missing'));
    else assert.deepEqual(r.diagnostics,[]);
  }
});
