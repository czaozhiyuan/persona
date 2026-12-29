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
