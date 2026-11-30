import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createConversionBudget } from '../../src/engine/v1/conversion-budget';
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
