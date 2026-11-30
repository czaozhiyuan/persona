import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createConversionBudget } from '../../src/engine/v1/conversion-budget';
import { createAnalysisSweepRunner } from '../../src/engine/v1/analysis-sweep';
import { createProjectStore } from '../../src/state/v1/project-store';
import { analysisModels, solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import type { BudgetMetric } from '../../src/engine/v1/budget-metric';
import type { ParameterValue } from '../../src/model/v1/parameters';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import type { Project } from '../../src/model/v1/types';

const example = () => parseProjectJson(readFileSync(new URL('../../examples/v1-mzm-dml.json', import.meta.url), 'utf8'));
const f = (value: number) => ({ kind: 'fixed' as const, value });
function change(project: Project, id: string, values: Record<string, ParameterValue>) {
  return { ...project, instanceSettings: project.instanceSettings!.map(s => s.instancePath[0] !== id ? s :
    { ...s, parameterOverrides: { ...s.parameterOverrides, ...values } }) };
}
function calculate(project: Project, id = 'mzm') {
  return createConversionBudget(project).calculateNamedLink(project.namedLinks!.find(l => l.id === id + '-link')!,
    { frequencyGHz: 1, inputPowerDbm: -10 });
}
function number(m: BudgetMetric) { assert.equal(m.availability, 'available'); return m.value; }
function near(actual: number, expected: number) { assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} vs ${expected}`); }

test('MZM average power, signed slope and normalized depth follow the same phase through both extrema', () => {
  const base = example(), maxW = 10 ** (-1.8);
  for (const [deg, fraction, sine] of [[60,0.75,Math.sqrt(3)/2],[-60,0.75,-Math.sqrt(3)/2],[0,1,0],[180,0,0]]) {
    const point = calculate(change(base, 'mzm', { biasDeg: f(deg) }));
    const seg = point.segments[0];
    assert.equal(seg.transmitter.kind, 'mzm');
    near(10 ** ((number(seg.pdPowerDbm) - 30) / 10), maxW * fraction);
    near(number(seg.averageCurrent), maxW * fraction * 0.7);
    near(number(seg.transmitter.slope), -maxW * Math.PI * sine / 10);
    if (sine === 0) assert.equal(number(point.gainDb), -Infinity);
    else near(number(point.gainDb), 20 * Math.log10(maxW * Math.PI * Math.abs(sine) * 17.5 / 10));
    if (fraction === 0) {
      assert.equal(seg.modulationDepth.availability, 'unavailable');
      assert.equal(seg.modulationDepth.failure, 'outside-domain');
    } else near(number(seg.modulationDepth), Math.PI * 0.1 * Math.abs(sine) / (10 * fraction));
  }
});

test('nonpositive Vpi affects only RF linearization; missing bias is located separately from source power', () => {
  const base = example();
  for (const invalid of [0,-1]) {
    const project = parseProjectJson(serializeProjectJson(change(base, 'mzm', { vPi: f(invalid) })));
    const point = calculate(project);
    assert.equal(point.gainDb.availability, 'unavailable');
    assert.equal(point.gainDb.failure, 'outside-domain');
    assert.deepEqual(point.diagnostics.find(d => d.code === 'missing_gain')?.endpoint?.instancePath, ['mzm']);
    near(number(point.segments[0].averageCurrent), 0.005547126174);
    assert.equal(calculate(project, 'dml').gainDb.availability, 'available');
  }
  const project = { ...base, instanceSettings: base.instanceSettings!.filter(s => s.instancePath[0] !== 'mzm'),
    componentDefinitions: base.componentDefinitions.map(d => d.id !== 'library-mzm' ? d : { ...d,
      parameters: d.parameters!.map(p => p.id !== 'biasDeg' ? p : { ...p, defaultValue: undefined }) }) };
  const point = calculate(project);
  assert.deepEqual(point.diagnostics.find(d => d.code === 'missing_gain')?.endpoint?.instancePath, ['mzm']);
  assert.equal(point.segments[0].pdPowerDbm.availability, 'unavailable');
  assert.equal(point.segments[0].optical!.stages[0].powerDbm.availability, 'available');
});

test('DML current-mode threshold and drive stay distinct from measured settings and independent mean power', () => {
  const base = example();
  for (const bias of [0.009,0.01]) {
    const seg = calculate(change(base, 'dml', { biasCurrent: f(bias) }), 'dml').segments[0];
    for (const m of [seg.gainDb, seg.pdPowerDbm, seg.averageCurrent]) {
      assert.equal(m.availability, 'unavailable'); assert.equal(m.failure, 'outside-domain');
      assert.match(m.reason, /Ith/);
    }
  }
  const noDrive = { ...base, instanceSettings: base.instanceSettings!.map(s => {
    if (s.instancePath[0] !== 'dml') return s;
    const { currentDrive, ...other } = s.parameterOverrides!;
    return { ...s, parameterOverrides: other };
  }) };
  const missing = calculate(noDrive, 'dml').segments[0];
  assert.equal(missing.gainDb.availability, 'unavailable');
  assert.match(missing.gainDb.reason, /gIV/);
  near(number(missing.averageCurrent), 0.00276);
  near(number(calculate(change(noDrive,'dml',{mode:'direct50'}),'dml').gainDb), number(calculate(base,'dml').gainDb));
  const project = change(base,'dml',{mode:'measured',power:f(0),slope:f(0.01),biasCurrent:f(0)});
  const seg = calculate(project,'dml').segments[0];
  near(number(seg.pdPowerDbm), 0);
  near(number(seg.gainDb), 20 * Math.log10(0.01 * 25 * 0.8));
});

function observeDml(project: Project, linkId = 'dml-link') {
  const endpoint = (instance: string, portId: string) => ({ instancePath: [instance], portId });
  const obs = (metricId: string, port?: ReturnType<typeof endpoint>) => ({ metricId,
    target: { kind: 'link' as const, linkId, endpoint: port } });
  return solveAnalysisPoint(parseProjectJson(serializeProjectJson(project)), { id: 'test', name: 'DML',
    modelId: 'link-budget', modelVersion: '1', frequencyGHz: 1, excitation: { inputPowerDbm: -10 }, observations: [
      obs('gain'), obs('modulation-slope', endpoint('dml','OPT_OUT')), obs('optical-power', endpoint('pd2','OPT_IN')),
      obs('pd-current', endpoint('pd2','OPT_IN')),
    ] });
}

test('an explicit mode binding without a value reports a missing working point on every dependent metric', () => {
  const project = example();
  const input: Project = { ...project, componentDefinitions: project.componentDefinitions.map(d => d.id !== 'library-dml' ? d : { ...d,
    parameters: d.parameters!.map(p => p.id === 'mode' && p.kind === 'enum' ? { ...p, options: ['current','direct50'], defaultValue: undefined } : p) }),
    instanceSettings: project.instanceSettings!.map(s => {
      if (s.instancePath[0] !== 'dml') return s;
      const { mode, ...remaining } = s.parameterOverrides!;
      return { ...s, parameterOverrides: remaining };
    }) };
  const point = observeDml(input);
  assert.deepEqual(point.results.map(r => r.result.status), ['missing','missing','missing','missing']);
  assert.ok(point.diagnostics.every(d => /DML.*模式/.test(d.reason) && d.location.includes('dml-link')));
});

test('shared DML output uses the selected RF edge and rejects ambiguous optical-only readings in either order', () => {
  const project = example();
  const link = project.namedLinks!.find(l => l.id === 'dml-link')!;
  for (const secondFirst of [false,true]) {
    const input: Project = { ...project, namedLinks: [...project.namedLinks!, { ...link, id: 'second', from: { instancePath: ['dml'], portId: 'RF_IN2' } }],
      componentDefinitions: project.componentDefinitions.map(d => {
        if (d.id !== 'library-dml') return d;
        const route = d.transfers![0]; assert.equal(route.kind, 'dml');
        const second = { ...route, fromPortId: 'RF_IN2', biasCurrent: f(0.069) };
        return { ...d, ports: [...d.ports, { id:'RF_IN2', type:'RF', direction:'in' }],
          transfers: secondFirst ? [second,route] : [route,second] };
      }) };
    for (const [id, watts] of [['dml-link',0.00345], ['second',0.00885]] as const) {
      const point = observeDml(input,id);
      assert.deepEqual(point.diagnostics, []);
      const [gain,slope,power,dc] = point.results.map(r => r.result);
      assert.equal(gain.status,'ok'); assert.equal(slope.status,'ok'); assert.equal(power.status,'ok'); assert.equal(dc.status,'ok');
      near(gain.value, 20 * Math.log10(.003 * .8 * 25)); near(slope.value, .003);
      near(10 ** ((power.value - 30) / 10), watts); near(dc.value, watts * .8);
    }
    const port = solveAnalysisPoint(input, { id:'port', name:'局部', modelId:'optical-port', modelVersion:'1',
      excitation:{ opticalSources:[{endpoint:{instancePath:['dml'],portId:'OPT_OUT'}}] },
      observations:[{metricId:'optical-power', target:{kind:'port',endpoint:{instancePath:['pd2'],portId:'OPT_IN'}}}] });
    assert.equal(port.results[0].result.status, 'missing');
    assert.match(port.diagnostics[0].reason, /多.*DML.*转换/);
  }
});

test('optical-only readings distinguish unmatched DML channels from ordinary emitters and explicit port injections', () => {
  const base = example();
  for (const multiple of [false, true]) {
    const project: Project = { ...base, componentDefinitions: base.componentDefinitions.map(d => {
      if (d.id !== 'library-dml') return d;
      const route = d.transfers![0]; assert.equal(route.kind, 'dml');
      const first = { ...route, channelIds: ['DWDM_CH28'] as const };
      const second = { ...route, channelIds: ['DWDM_CH30'] as const, fromPortId: 'RF_IN2', biasCurrent: f(.069) };
      return { ...d, ports: multiple ? [...d.ports, {id:'RF_IN2',type:'RF',direction:'in'}] : d.ports,
        transfers: multiple ? [second,first] : [first] };
    }) };
    const run = (channelId: 'DWDM_CH28' | 'DWDM_CH29' | 'DWDM_CH30', powerDbm?: number, emitter = 'dml') => {
      const endpoint = {instancePath:[emitter],portId:'OPT_OUT'};
      const target = emitter === 'dml' ? {instancePath:['pd2'],portId:'OPT_IN'} : endpoint;
      return solveAnalysisPoint(parseProjectJson(serializeProjectJson(project)), {
        id:'port',name:'局部',modelId:'optical-port',modelVersion:'1',excitation:{opticalSources:[{endpoint,channelId,powerDbm}]},
        observations:(emitter === 'dml' ? ['optical-power','pd-current'] : ['optical-power']).map(metricId => ({
          metricId,target:{kind:'port',endpoint:target}
        }))
      });
    };
    for (const channel of ['DWDM_CH28', 'DWDM_CH29', 'DWDM_CH30'] as const) {
      const reading = run(channel);
      if (channel === 'DWDM_CH29' || (channel === 'DWDM_CH30' && !multiple)) {
        assert.deepEqual(reading.results.map(r => r.result.status), ['outside-domain', 'outside-domain']);
        assert.ok(reading.diagnostics.every(d => d.reason.includes(channel) && d.reason.includes('DML')));
      } else {
        const [power, dc] = reading.results.map(r => r.result);
        assert.equal(power.status,'ok'); assert.equal(dc.status,'ok');
        const watts = channel === 'DWDM_CH28' ? .00345 : .00885;
        near(10 ** ((power.value - 30) / 10), watts); near(dc.value, .8 * watts);
      }
    }
    const injected = run('DWDM_CH29', 0).results[0].result;
    assert.equal(injected.status,'ok'); near(injected.value,0);
    const ordinary = run('DWDM_CH29', undefined, 'laser').results[0].result;
    assert.equal(ordinary.status,'ok'); near(ordinary.value,17);
  }
});

test('generic one-dimensional scans resolve MZM bias and DML drive and retain both modulation metrics per point', async () => {
  const project = example(), store = createProjectStore(project), runner = createAnalysisSweepRunner(store);
  const before = store.getSnapshot();
  for (const [id, parameterId, values] of [['mzm','biasDeg',[0,90,180]], ['dml','currentDrive',[.01,.02,.04]]] as const) {
    const binding = {instancePath:[id],parameterId};
    const analysis = {id:'scan',name:id,modelId:'link-budget',modelVersion:'1',scanParameters:[binding],
      frequencyGHz:1,excitation:{inputPowerDbm:-10},observations:['modulation-slope','modulation-depth'].map(metricId => ({
        metricId,target:{kind:'link' as const,linkId:id+'-link',endpoint:{instancePath:[id],portId:'OPT_OUT'}}
      }))};
    const run = runner.start({analysis, axis:{kind:'parameter',binding}, sampling:{mode:'list',values}});
    await run.done;
    assert.equal(run.status,'complete'); assert.deepEqual(run.points.map(p => p.x),values);
    for (const point of run.points) {
      const check = solveAnalysisPoint(project,analysis,[{binding,value:f(point.x)}]);
      assert.deepEqual(point.results,check.results);
      const [slope,depth] = point.results.map(x => x.result);
      assert.equal(slope.status,'ok');
      if (id === 'dml') {
        near(slope.value, .15 * point.x); assert.equal(depth.status,'ok'); near(depth.value, .1 * slope.value / .00345);
      } else if (point.x === 180) {
        assert.equal(slope.value,0); assert.equal(depth.status,'outside-domain');
      } else {
        assert.equal(depth.status,'ok'); near(depth.value, point.x === 0 ? 0 : .1 * Math.PI / 5);
      }
    }
  }
  runner.dispose(); assert.equal(store.getSnapshot(),before);
});

test('selectors expose units, controllable parameters and independent metrics after JSON reopening', () => {
  const p = example(), model = analysisModels.find(m => m.id === 'link-budget')!;
  const units = model.parameters(p).filter(item => item.binding.instancePath[0] === 'dml' && item.parameter.kind === 'numeric')
    .map(item => [item.parameter.id, item.parameter.kind === 'numeric' ? item.parameter.unit : '', item.scannable]);
  for (const [id, unit] of [['currentDrive','A/V'], ['slopeEfficiency','W/A'], ['biasCurrent','A'], ['thresholdCurrent','A']]) {
    assert.ok(units.some(entry => entry[0] === id && entry[1] === unit && entry[2]));
  }
  const config = { id:'test', name:'DML', modelId:model.id, modelVersion:model.version, frequencyGHz:1,
    excitation:{inputPowerDbm:-10}, observations:['modulation-depth','modulation-slope'].map(metricId => ({
      metricId, target:{kind:'link' as const, linkId:'dml-link',endpoint:{instancePath:['dml'],portId:'OPT_OUT'}}
    })) };
  const changed = change(p,'dml',{currentDrive:f(0.04)});
  const results = solveAnalysisPoint(parseProjectJson(serializeProjectJson(changed)), config).results.map(x => x.result);
  assert.equal(results[0].status,'ok'); assert.equal(results[1].status,'ok');
  near(results[0].value, 0.006 * 0.1 / 0.00345);
  near(results[1].value, 0.006);
});
