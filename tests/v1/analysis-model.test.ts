import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { AnalysisConfiguration, AnalysisObservation, ParameterBinding } from '../../src/model/v1/analysis';
import type { EndpointRef, Project } from '../../src/model/v1/types';
import { analysisModels, solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { describeAnalysisParameter } from '../../src/engine/v1/analysis-parameters';
import { createLinkBudget } from '../../src/engine/v1/link-budget';
import { resolveHierarchy } from '../../src/engine/v1/hierarchy';
import { createProjectStore } from '../../src/state/v1/project-store';
import { groupModule } from '../../src/state/v1/group-module';
import { planDissolveModule } from '../../src/state/v1/dissolve-module';
import { moveInstance } from '../../src/state/v1/reparent-instance';
import { pasteTopologyObjects } from '../../src/state/v1/instantiate-module';
import { removeTopologyInstance } from '../../src/state/v1/remove-topology-object';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';

const example = () => parseProjectJson(readFileSync(new URL('../../examples/v1-project.json', import.meta.url), 'utf8'));
const fixed = (value: number) => ({ kind: 'fixed' as const, value });
const pd: EndpointRef = { instancePath: ['RX_A', 'pd'], portId: 'IN' };
const parameter = (instancePath: readonly string[], parameterId: string): ParameterBinding => ({ instancePath, parameterId });
const obs = (metricId: string, endpoint?: EndpointRef, linkId = 'full'): AnalysisObservation =>
  ({ metricId, target: { kind: 'link', linkId, ...(endpoint && { endpoint }) } });
const config: AnalysisConfiguration = { id: 'point', name: '单点', modelId: 'link-budget', modelVersion: '1',
  frequencyGHz: 2, excitation: { inputPowerDbm: -5 },
  observations: [obs('gain'), obs('rf-output-power'), obs('optical-power', pd), obs('pd-current', pd)] };
const run = (project: Project, override: Partial<AnalysisConfiguration> = {}) => solveAnalysisPoint(project, { ...config, ...override });
const roundTrip = (p: Project) => parseProjectJson(serializeProjectJson(p));

test('cross-enclosure analysis reads the same four physical quantities as the existing budget', () => {
  const project = example();
  const link = project.namedLinks!.find(l => l.id === 'full')!;
  const budget = createLinkBudget(project).calculateNamedLink(link, { frequencyGHz: 2, inputPowerDbm: -5 });
  assert.equal(budget.kind, 'conversion');
  assert.equal(budget.nfDb.availability, 'unavailable');
  const point = run(project);
  const withoutCanvas = Object.defineProperty({ ...project }, 'layout', {
    get() { throw new Error('A physical calculation read the canvas layout'); },
  });
  assert.deepEqual(run(withoutCanvas), point);
  assert.deepEqual(point.diagnostics, []);
  const expected = [budget.gainDb, budget.powerDbm, budget.segments[0].pdPowerDbm, budget.segments[0].averageCurrent];
  point.results.forEach(({ observation, result }, i) => {
    const exact = expected[i];
    assert.equal(exact.availability, 'available');
    assert.equal(result.status, 'ok');
    assert.equal(result.value, exact.value);
    assert.equal(result.unit, exact.unit);
    assert.deepEqual(observation, config.observations[i]);
    assert.ok(result.reference.plane && result.method);
  });
  assert.equal(run(project, { excitation: undefined }).results.every(r => r.result.status === 'missing'), true);
  assert.equal(run(project, { frequencyGHz: 68 }).results[0].result.status, 'outside-domain');
  assert.equal(run(project, { excitation: { inputPowerDbm: NaN } }).results[0].result.status, 'numerical-failure');
  assert.equal(run(project, { observations: [obs('unregistered')] }).diagnostics[0].status, 'unsupported');
  const unknown = { ...config, modelVersion: 'later' };
  assert.equal(example().analyses, undefined);
  const reopening = roundTrip({ ...project, analyses: [unknown] });
  assert.deepEqual(reopening.analyses, [unknown]);
  assert.equal(solveAnalysisPoint(reopening, unknown).diagnostics[0].location, unknown.id);
  assert.throws(() => parseProjectJson(serializeProjectJson(reopening).replace('"observations"', '"computedSamples":[], "observations"')), /未知字段/);
});

test('point overrides resolve the real multi-level owner, leave history untouched and isolate repeated instances', () => {
  const project = example();
  const tx = project.moduleDefinitions.find(m => m.id === 'tx')!;
  const insertion = tx.parameters!.find(p => p.id === 'insertionLoss')!;
  assert.equal(insertion.kind, 'numeric');
  const input = { ...project, moduleDefinitions: project.moduleDefinitions.map(m => m.id !== 'system' ? m : {
    ...m, parameters: [{ ...insertion, id: 'rootLoss', defaultValue: fixed(4) }],
    parameterMappings: [{ parameterId: 'rootLoss', target: { instanceId: 'TX_A', parameterId: 'insertionLoss' } }],
  }) };
  const store = createProjectStore(input);
  const before = store.getSnapshot();
  const saved = serializeProjectJson(before.project);
  const root = parameter([], 'rootLoss'), childA = parameter(['TX_A', 'mzm'], 'insertionLoss'), childB = parameter(['TX_B', 'mzm'], 'insertionLoss');
  const registry = analysisModels[0].parameters(input);
  const find = (binding: ParameterBinding) => registry.find(p => JSON.stringify(p.binding) === JSON.stringify(binding))!;
  assert.deepEqual(find(childA).origin, root);
  assert.equal(find(childA).mapped, true);
  assert.deepEqual(find(childA).value, fixed(4));
  assert.deepEqual(find(childB).origin, parameter(['TX_B'], 'insertionLoss'));
  assert.equal(find(root).parameter.kind, 'numeric');
  assert.equal(find(root).scannable, true);
  const shadowed = solveAnalysisPoint(before.project, config, [{ binding: childA, value: fixed(6) }]);
  assert.equal(shadowed.results.length, 0);
  assert.match(shadowed.diagnostics[0].reason, /上级映射/);
  assert.deepEqual(shadowed.diagnostics[0].origin, root);
  const original = run(input).results[0].result;
  const changed = solveAnalysisPoint(input, { ...config, scanParameters: [root] }, [{ binding: root, value: fixed(7) }]).results[0].result;
  assert.equal(original.status, 'ok'); assert.equal(changed.status, 'ok');
  assert.ok(Math.abs(changed.value - original.value + 6) < 1e-9);
  assert.deepEqual(solveAnalysisPoint(input, config, [{ binding: parameter(['TX_B'], 'insertionLoss'), value: fixed(12) }]).results, run(input).results);
  assert.equal(serializeProjectJson(before.project), saved);
  assert.equal(store.getSnapshot(), before);
  assert.equal(store.getSnapshot().canUndo, false);
  const invalid = solveAnalysisPoint(input, config, [{ binding: root, value: fixed(-1) }]);
  assert.equal(invalid.diagnostics[0].status, 'outside-domain');
});

const laser: EndpointRef = { instancePath: ['box','laser'], portId: 'out' };
const detector: EndpointRef = { instancePath: ['box','pd'], portId: 'in' };
const power = parameter(laser.instancePath, 'power');
const direct: AnalysisConfiguration = { id:'direct',name:'局部光功率',modelId:'optical-port',modelVersion:'1',
  observations:[{ metricId:'optical-power',target:{kind:'port',endpoint:detector}}, {metricId:'pd-current',target:{kind:'port',endpoint:detector}}],
  scanParameters:[power], excitation:{opticalSources:[{endpoint:laser}]} };
const linkConfig: AnalysisConfiguration = { ...config, id:'linked', observations:[obs('optical-power',detector,'local')] };
function hierarchyProject(): Project {
  const slot = (id:string,definitionId:string) => ({id,name:'同名',definitionId});
  const project:Project = { id:'nested',name:'层级',rootModuleDefinitionId:'system',
    componentDefinitions:[{id:'laser',kind:'component',name:'光源',ports:[{id:'out',type:'OPTICAL',direction:'out',opticalEmitter:{powerDbm:{kind:'parameter',parameterId:'power'}}}],
      parameters:[{id:'power',name:'光功率',kind:'numeric',unit:'dBm',valueKind:'fixed',overridable:true,defaultValue:fixed(0)}]},
      {id:'detector',kind:'component',name:'PD',ports:[{id:'in',type:'OPTICAL',direction:'in'},{id:'out',type:'RF',direction:'out'}],
        transfers:[{kind:'oe',fromPortId:'in',toPortId:'out',responsivity:fixed(0.8),receiver:'external50'}]}],
    moduleDefinitions:[{id:'system',name:'系统',kind:'module',ports:[],instances:[slot('box','box'),slot('twin','box'),slot('destination','dest')]},
      {id:'box',name:'共享模块',kind:'module',ports:[],instances:[slot('laser','laser'),slot('pd','detector')],connections:[{id:'fiber',from:{instanceId:'laser',portId:'out'},to:{instanceId:'pd',portId:'in'}}]},
      {id:'dest',name:'容器',kind:'module',ports:[],instances:[]}],
    namedLinks:[{id:'local',name:'由光源到探测器',from:laser,to:{instancePath:detector.instancePath,portId:'out'},via:[{scopePath:['box'],connectionId:'fiber'}]}],
    instanceSettings:[{instancePath:['box','laser'],parameterOverrides:{power:fixed(2)}}],analyses:[direct,linkConfig] };
  return roundTrip(project);
}

test('group, dissolve, hierarchy move and deletion carry bindings for ports, sources and scan parameters', () => {
  const p = hierarchyProject();
  const base = solveAnalysisPoint(p,direct);
  assert.equal(base.results[0].result.status,'ok'); assert.equal(base.results[0].result.value,2);
  const source = (x:Project) => describeAnalysisParameter(resolveHierarchy(x),x.analyses![0].scanParameters![0])!;
  assert.equal(source(p).sourceKind,'instance-override');
  const grouped = groupModule(p,[laser.instancePath,detector.instancePath],'分组','group','group-def');
  const check = (q:Project,path:string[]) => {
    const reopened=roundTrip(q), c=reopened.analyses![0];
    assert.deepEqual(c.scanParameters![0].instancePath,[...path,'laser']);
    assert.deepEqual(c.excitation!.opticalSources![0].endpoint.instancePath,[...path,'laser']);
    assert.deepEqual(c.observations[0].target.endpoint!.instancePath,[...path,'pd']);
    assert.deepEqual(solveAnalysisPoint(reopened,c).results.map(r => r.result.status==='ok' && r.result.value),base.results.map(r=>r.result.status==='ok' && r.result.value));
  };
  check(grouped,['box','group']);
  const dissolved=planDissolveModule(grouped,['box','group']);
  assert.ok(dissolved.ok, !dissolved.ok && dissolved.message || '');
  check(dissolved.project,['box']);
  const moved=moveInstance(p,['box'],['destination']);
  check(moved,['destination','box']);
  const renamed:Project={...p,instanceSettings:[...p.instanceSettings!,{instancePath:['box','pd'],name:'新名称'}]};
  check(renamed,['box']);
  const missing=roundTrip(removeTopologyInstance(p,'system','box'));
  assert.deepEqual(missing.analyses![0],direct);
  assert.equal(solveAnalysisPoint(missing,direct).diagnostics[0].status,'missing');
  assert.equal(solveAnalysisPoint(missing,{...direct,scanParameters:undefined}).results[0].result.status,'missing');
});

test('paste duplicates only self-contained configurations, including stable link IDs and required wires', () => {
  const original=hierarchyProject();
  const external={...direct,id:'external',excitation:{opticalSources:[{endpoint:{...laser,instancePath:['twin','laser']}}]}};
  const snapshot={...original,analyses:[...original.analyses!,external]};
  let serial=0;
  const pasted=roundTrip(pasteTopologyObjects(snapshot,snapshot,[{path:laser.instancePath,id:'new-laser'},{path:detector.instancePath,id:'new-pd'}],
    ['destination'],()=> 'generated-'+(++serial)));
  const configs=pasted.analyses!;
  assert.equal(configs.length,5);
  assert.deepEqual(configs.slice(0,3),snapshot.analyses);
  assert.deepEqual(configs[3].scanParameters![0],parameter(['destination','new-laser'],'power'));
  assert.deepEqual(configs[3].excitation!.opticalSources![0].endpoint.instancePath,['destination','new-laser']);
  const copiedLink=pasted.namedLinks![1], target=configs[4].observations[0].target;
  assert.equal(target.kind,'link'); assert.equal(target.linkId,copiedLink.id);
  assert.notEqual(copiedLink.id,'local');
  const dest=pasted.moduleDefinitions.find(m=>m.id==='dest')!;
  assert.deepEqual(copiedLink.via,[{scopePath:['destination'],connectionId:dest.connections![0].id}]);
  for(const c of configs.slice(3)) assert.deepEqual(solveAnalysisPoint(pasted,c).diagnostics,[]);
});

test('local detector returns genuine zeros, missing responsivity and typed interpolation or numeric failures separately', () => {
  const p=hierarchyProject();
  const zero:Project={...p,componentDefinitions:p.componentDefinitions.map(d=>d.id!=='detector'?d:{...d,
    transfers:[{kind:'oe',fromPortId:'in',toPortId:'out',responsivity:fixed(0),receiver:'external50'}]})};
  const v=solveAnalysisPoint(zero,direct).results[1].result;
  assert.equal(v.status,'ok'); assert.equal(v.value,0);
  const missing:Project={...p,componentDefinitions:p.componentDefinitions.map(d=>d.id!=='detector'?d:{...d,
    transfers:[{kind:'oe',fromPortId:'in',toPortId:'out',receiver:'external50'}]})};
  assert.equal(solveAnalysisPoint(missing,direct).results[1].result.status,'missing');
  const huge=solveAnalysisPoint(p,direct,[{binding:power,value:fixed(4000)}]).results[1].result;
  assert.equal(huge.status,'numerical-failure');
  const cross=example(), vPi=parameter(['TX_A','mzm'],'vPi');
  const outside=solveAnalysisPoint(cross,config,[{binding:vPi,value:{kind:'rfCurve',points:[[3,5],[4,5]]}}]);
  assert.equal(outside.results[0].result.status,'outside-domain');
  const dark = solveAnalysisPoint(cross, config, [{ binding: parameter(['RX_A', 'pd'], 'responsivity'), value: fixed(0) }]);
  assert.deepEqual(dark.results.map(r => r.result.status), ['log-zero', 'log-zero', 'ok', 'ok']);
  assert.deepEqual(JSON.parse(JSON.stringify(dark)), dark);
});

test('optical-port identifies an incompatible observation, a stale ID and an out-of-band source separately', () => {
  const project = example();
  const source = { instancePath: ['TX_A', 'laser'], portId: 'OUT' };
  function measure(endpoint: EndpointRef, channelId: 'DWDM_CH28' | 'DWDM_CH29' = 'DWDM_CH28') {
    const point = run(project, {
      modelId: 'optical-port', observations: [{ metricId: 'optical-power', target: { kind: 'port', endpoint } }],
      excitation: { opticalSources: [{ endpoint: source, channelId }] },
    });
    return point.results[0].result;
  }
  assert.equal(measure({ ...pd, portId: 'RF_OUT' }).status, 'unsupported');
  assert.equal(measure({ ...pd, portId: 'MISSING' }).status, 'missing');
  const allowed = measure(source);
  assert.equal(allowed.status, 'ok');
  assert.equal(allowed.value, 8.0102999566);
  assert.equal(measure(source, 'DWDM_CH29').status, 'outside-domain');
});

test('a channel mismatch on a connected route differs from disconnection or a valid wavelength conversion', () => {
  const original = hierarchyProject();
  const config = { ...direct, excitation: { opticalSources: [{ endpoint: laser, channelId: 'DWDM_CH28' as const }] } };
  const project: Project = { ...original, componentDefinitions: original.componentDefinitions.map(d => ({ ...d,
    ports: d.ports.map(p => p.type !== 'OPTICAL' ? p : { ...p, channelIds: d.id === 'laser' ? ['DWDM_CH28', 'DWDM_CH30'] : ['DWDM_CH30'] }) })) };
  const measure = (p: Project) => solveAnalysisPoint(p, config).results[0].result.status;
  assert.equal(measure(project), 'outside-domain');
  const clearRoute: Project = { ...project, namedLinks: [], moduleDefinitions: project.moduleDefinitions.map(m =>
    m.id === 'box' ? { ...m, connections: [] } : m) };
  assert.equal(measure(clearRoute), 'missing');
  const converted: Project = { ...clearRoute, componentDefinitions: [...project.componentDefinitions, {
    id: 'shift', name: '转换', kind: 'component', ports: [
      { id: 'in', type: 'OPTICAL', direction: 'in', channelIds: ['DWDM_CH28'] },
      { id: 'out', type: 'OPTICAL', direction: 'out', channelIds: ['DWDM_CH30'] }],
    transfers: [{ kind: 'wavelengthConversion', fromPortId: 'in', toPortId: 'out', fromChannelId: 'DWDM_CH28',
      toChannelId: 'DWDM_CH30', gainDb: fixed(0) }],
  }], moduleDefinitions: clearRoute.moduleDefinitions.map(m => m.id !== 'box' ? m : { ...m,
    instances: [...m.instances, { id: 'shift', name: '转换', definitionId: 'shift' }], connections: [
      { id: 'first', from: { instanceId: 'laser', portId: 'out' }, to: { instanceId: 'shift', portId: 'in' } },
      { id: 'last', from: { instanceId: 'shift', portId: 'out' }, to: { instanceId: 'pd', portId: 'in' } },
    ] }) };
  assert.equal(measure(converted), 'ok');
});
