import { formatMetric } from '../../src/workbench/v1/budgets/format-metric';
import { formatNumber } from '../../src/workbench/v1/format-number';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { calculateDcBudget } from '../../src/engine/v1/dc-budget';
import { createLinkBudget } from '../../src/engine/v1/link-budget';
import { createOpticalBudget } from '../../src/engine/v1/optical-budget';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';

for (const name of ['system', 'analog']) {
  test('built-in ' + name + ' example has complete budgets and saved observations', () => {
    const project = parseProjectJson(readFileSync(new URL('../../examples/v1-' + name + '.json', import.meta.url), 'utf8'));
    assert.deepEqual(parseProjectJson(serializeProjectJson(project)), project);
    assert.deepEqual(calculateDcBudget(project).diagnostics, []);
    const budget = createLinkBudget(project);
    const optical = createOpticalBudget(project);
    assert.equal(project.namedLinks?.length, 5);
    for (const link of project.namedLinks!) {
      const path = budget.resolveNamedLink(link, link.trial);
      assert.equal(path.status, 'resolved', link.name);
      if (link.trial?.inputPowerDbm !== undefined) {
        const point = budget.calculateNamedLink(link, link.trial);
        assert.equal(point.status, 'valid', link.name);
        assert.equal(point.nfDb.availability, 'available');
        assert.equal(point.distortion?.iip3.availability, 'available');
        assert.equal(point.distortion?.inBand.availability, 'available');
      } else if (name === 'analog') {
        const point = optical.calculateDigitalPath(path.trace, link.channelId);
        assert.ok(point);
        assert.equal(point.status, 'valid');
        assert.deepEqual(point.digitalReceiver?.margin,
          { availability: 'available', unit: 'dB', value: link.name === '离散线' ? 17 : 19 });
      } else {
        assert.equal(optical.calculateSourcePath(path.trace, link.trial?.opticalSources).status, 'valid');
      }
    }
    assert.equal(project.analyses?.length, 3);
    for (const config of project.analyses!) {
      assert.ok(config.observations.length > 0);
      assert.deepEqual(solveAnalysisPoint(project, config).diagnostics, []);
    }
  });
}

test('DML intercept uses the local RF input and cascades through the optical conversion only once', () => {
  const data = JSON.parse(readFileSync(new URL('../../examples/v1-analog.json', import.meta.url), 'utf8'));
  const route = data.project.componentDefinitions.find((d: { iconKey: string }) => d.iconKey === 'dml').transfers[0];
  function calculate(frequencyGHz = 1.5, inputPowerDbm = -20) {
    const project = parseProjectJson(JSON.stringify(data));
    const link = project.namedLinks!.find(l => l.name === 'L下行')!;
    const point = createLinkBudget(project).calculateNamedLink(link, { ...link.trial, frequencyGHz, inputPowerDbm });
    assert.equal(point.kind, 'conversion');
    assert.equal(point.gainDb.availability, 'available');
    return point.distortion!;
  }
  const d = calculate();
  assert.equal(d.stages.length, 2);
  assert.equal(d.iip3.availability, 'available');
  const expected = -10 * Math.log10(10 ** (-11.11 / 10) + 10 ** ((-13.95880017344 - 13) / 10));
  assert.equal(formatMetric(d.iip3), '11 dBm');
  assert.equal(formatMetric(d.inBand), '55.25 dB');
  assert.ok(Math.abs(d.iip3.value - expected) < 1e-8);
  assert.equal(d.inBand.availability, 'available');
  assert.ok(Math.abs(d.inBand.value - 55.24859) < 1e-4);

  route.iip3Dbm = { kind: 'rfCurve', points: [[1, 10], [2, 14]] };
  route.inputP1Dbm = { kind: 'rfCurve', points: [[1, -4], [2, -2]] };
  assert.deepEqual(calculate().stages[0].iip3, { availability: 'available', unit: 'dBm', value: 12 });
  assert.deepEqual(calculate().stages[0].p1, { availability: 'available', unit: 'dBm', value: -3 });
  assert.equal(calculate(2.1).iip3.availability, 'unavailable');
  assert.equal(calculate(1.5, -3).iip3.availability, 'unavailable');
  delete route.inputP1Dbm;
  assert.equal(calculate().iip3.availability, 'available');
  delete route.iip3Dbm;
  assert.equal(calculate().iip3.availability, 'unavailable');
  assert.equal(calculate().density.availability, 'unavailable');
  route.iip3Dbm = { kind: 'parameter', parameterId: 'slope' };
  assert.throws(() => calculate(), /dBm/);
});

test('read-only values round after scaling and preserve small signals, units and special states', () => {
  assert.deepEqual([1.005, -28.9588, -0, 0, 4.0038821e-21, -0.000123456].map(formatNumber),
    ['1.01', '-28.96', '0', '0', '4e-21', '-1.23e-4']);
  assert.equal(formatMetric({ availability: 'available', value: 0.00561985, unit: 'V' }), '5.62 mV');
  assert.equal(formatMetric({ availability: 'available', value: 0.123456, unit: 'ratio' }), '12.35%');
  assert.equal(formatMetric({ availability: 'available', value: -Infinity, unit: 'dBm' }), '−∞ dBm');
  assert.equal(formatMetric({ availability: 'unavailable', reason: '未设置', unit: 'dBm' }), '不可用');
});
