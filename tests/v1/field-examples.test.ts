import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import { runSpectrumGraph } from '../../src/engine/v1/spectrum-run';
import type { Project } from '../../src/model/v1/types';

const root = 'examples/field/';
const reference = JSON.parse(readFileSync(root + 'reference.json', 'utf8'));
const example = (name: string) => parseProjectJson(readFileSync(root + name + '.json', 'utf8'));
const endpoint = (id: string) => ({ instancePath: [id], portId: 'RF_OUT' });
const fixed = (value: number) => ({ kind: 'fixed' as const, value });
const db = (ratio: number) => 10 * Math.log10(ratio);
const near = (value: number, target: number, limit: number) =>
  assert.ok(Math.abs(value - target) <= limit, `${value} vs ${target}, tolerance ${limit}`);

function receiver(project: Project, id = 'pd') {
  const run = runSpectrumGraph(parseProjectJson(serializeProjectJson(project)), { sources: [], observations: [endpoint(id)] });
  assert.deepEqual(run.diagnostics, []);
  const observation = run.observations[0];
  assert.equal(observation.signal.type, 'RF');
  const signal = observation.signal;
  return {
    drive: run.devices.find(d => d.rfDrive)?.rfDrive,
    tones: observation.rfPower!.tones,
    line(hz: number) {
      const tone = observation.rfPower!.tones.find(t => Math.abs(t.frequencyHz - hz) <= 1);
      assert.ok(tone, 'Missing target at ' + hz);
      const amplitude = signal.lines!.find(l => l.frequencyHz === tone.frequencyHz)!.amplitude;
      return { ...tone, angle: Math.atan2(amplitude.im, amplitude.re) * 180 / Math.PI, re: amplitude.re };
    }
  };
}

function settings(p: Project, id: string, overrides: Record<string, number>): Project {
  return { ...p, instanceSettings: [{ instancePath: [id], parameterOverrides:
    Object.fromEntries(Object.entries(overrides).map(([name, value]) => [name, fixed(value)])) }] };
}

test('reopened multiplier and mixer examples match independent periodic integration and converge when widened', () => {
  const gain = receiver(example('small-signal'));
  near(db(gain.line(1e9).powerW / gain.drive!.totalPowerW), reference.quadratureGainDb, .01);
  for (const n of [2, 4, 8]) {
    const p = example('times-' + n), normal = receiver(p), expect = reference.harmonics[n];
    const target = normal.line(n * 1e9);
    near(db(target.powerW / expect.powerW), 0, .05);
    near(target.angle, expect.phaseDeg, .01);
    near(normal.drive!.totalPowerW, expect.driveW, 1e-12);
    const others = normal.tones.filter(t => t.frequencyHz !== target.frequencyHz);
    const largest = others.reduce((a, b) => a.powerW > b.powerW ? a : b);
    near(largest.frequencyHz, expect.spurGHz * 1e9, 1);
    near(db(target.powerW / largest.powerW), expect.suppressionDb, .05);
    const wide = receiver(settings(p, 'mod', { sidebandOrder: 52, fieldBandwidth: 75 }));
    near(db(wide.line(n * 1e9).powerW / target.powerW), 0, .02);
  }
  const p = example('rf-lo'), normal = receiver(p);
  assert.deepEqual(normal.drive!.ports.map(p => p.impedanceOhm), [50, 75]);
  for (const n of [2, 8]) {
    const target = normal.line(n * 1e9), expect = reference.mix[n];
    near(db(target.powerW / expect.powerW), 0, .05);
    near(target.angle, expect.phaseDeg, .01);
    const wide = receiver(settings(p, 'mod', { sidebandOrder: 36, fieldBandwidth: 180 }));
    near(db(wide.line(n * 1e9).powerW / target.powerW), 0, .02);
  }
});

test('coherent optical sidebands and detection reproduce the DSB null and the single-sideband beat', () => {
  const c = 299792458, carrier = c / (1550 * 1e-9);
  function spacing(p: Project, hz: number, lengthKm: number): Project {
    const shifts = p.moduleDefinitions[0].instances.filter(i => i.id === 'upper' || i.id === 'lower');
    return { ...p, instanceSettings: [
      { instancePath: ['fiber'], parameterOverrides: { lengthKm: fixed(lengthKm) } },
      ...shifts.map(i => ({ instancePath: [i.id], parameterOverrides:
        { wavelength: fixed(c / (carrier + (i.id === 'upper' ? hz : -hz)) / 1e-9) } }))
    ] };
  }
  for (const type of ['dsb', 'ssb']) {
    const p = example('fiber-' + type);
    for (const hz of [10e9, 19747115399, 25e9]) {
      for (const km of [0, 10]) {
        const observed = receiver(spacing(p, hz, km)).line(hz).powerW;
        const expected = reference.fibers[type][hz][km].powerW;
        if (expected / .001 < 1e-15) assert.ok(observed / .001 < 1e-14);
        else near(db(observed / expected), 0, .05);
      }
    }
  }
  // Measure the zero from signed beat-voltage samples straddling the analytic prediction.
  const p = example('fiber-dsb'), middle = 19747115399, step = 1000;
  const low = receiver(spacing(p, middle - step, 10)).line(middle - step).re;
  const high = receiver(spacing(p, middle + step, 10)).line(middle + step).re;
  assert.ok(low > 0 && high < 0);
  near(middle - step + 2 * step * low / (low - high), reference.nullHz, 1000);
});
