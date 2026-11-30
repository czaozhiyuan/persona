import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { budgetValue, type BudgetMetric } from '../../src/engine/v1/budget-metric';
import { cascadeNoise, photodetectorNoise, thermalPsd, sourceThermalPsd } from '../../src/engine/v1/link-noise';
import { dsbResponse } from '../../src/engine/v1/dsb-dispersion';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { parseProjectJson } from '../../src/storage/v1/project-json';
import { loadedResponse } from '../../src/engine/v1/receiver-response';
import { loadedSinePower, loadedSineVoltage, logarithmicValue, opticalFieldPower, simulationConstants,
  simulationFailure, simulationValue } from '../../src/engine/v1/simulation-physics';
import type { SimulationResult } from '../../src/engine/v1/simulation-physics';
import { opticalMeanPower, rfStatistics } from '../../src/engine/v1/signal-spectrum';

type Input = { value: number | number[]; unit: string };
type Expected = { value: number; unit: string; tolerance: string };
type Vector = { id: string; classification: 'legacy-formula' | 'physical-reference'; source: string; domain: string;
  receiver: string; constants: string; notes: string; inputs: Record<string, Input>; expected: Record<string, Expected> };
type Fixture = { vectors: Vector[]; constantSets: Record<string, Record<string, { value: number; unit: string }>>;
  tolerances: Record<string, { kind: 'relative' | 'absolute'; limit: number }> };
const fixture: Fixture = JSON.parse(readFileSync(new URL('./fixtures/simulation-reference.json', import.meta.url), 'utf8'));

const db = (linear: number) => 10 * Math.log10(linear);
const linear = (dbValue: number) => 10 ** (dbValue / 10);
const scalar = (v: Vector, key: string) => {
  const value = v.inputs[key].value;
  assert.equal(typeof value, 'number');
  return value as number;
};
const array = (v: Vector, key: string) => {
  const value = v.inputs[key].value;
  assert.ok(Array.isArray(value));
  return value;
};

// This reconstruction intentionally uses the archive constants and assumptions only in tests.
function historicalPoint(v: Vector): Record<string, number> {
  const get = (key: string) => scalar(v, key);
  const constants = fixture.constantSets[v.constants];
  if (v.id === 'legacy-mzm' || v.id === 'legacy-dml') {
    const r = get('resistance'), rho = get('rho'), kT = constants.kB.value * get('temperature');
    const noiseFigure = (gain: number, dc: number, rinFactor: number) => {
      const shot = 2 * constants.q.value * dc;
      const rin = dc ** 2 * linear(get('rin')) * rinFactor;
      return db(1 + (kT + (shot + rin) * r / 4) / (gain * kT));
    };
    if (v.id === 'legacy-dml') {
      const transmission = linear(-get('loss'));
      const power = get('slope') * (get('bias') - get('threshold')) / 1000;
      const dc = rho * power * transmission;
      const gain = (get('slope') * rho * transmission / 2) ** 2;
      return { power: 1000 * power, dc: 1000 * dc, gain: db(gain), nf: noiseFigure(gain, dc, 0.5) };
    }
    const maxPower = linear(get('laser') - get('maxTransmissionLoss') - get('extraLoss')) / 1000;
    const phase = get('bias') * Math.PI / 180, vpi = get('vPi');
    const pdPower = maxPower * (1 + Math.cos(phase)) / 2, dc = rho * pdPower;
    const gain = (maxPower * Math.PI * r * rho * Math.sin(phase) / (4 * vpi)) ** 2;
    const nf = noiseFigure(gain, dc, 1), iip3 = db(4000 * vpi ** 2 / (Math.PI ** 2 * r));
    return { pdPower: pdPower * 1000, dc: dc * 1000, gain: db(gain), nf, sfdr: 2 * (174 + iip3 - nf) / 3,
      p1dB: -0.4 + 20 * Math.log10(vpi), iip3 };
  }
  if (v.id === 'legacy-cascade') {
    const [g1, g2, g3] = array(v, 'gains').map(linear);
    const [f1, f2, f3] = array(v, 'nfs').map(linear);
    const [p1, p2, p3] = array(v, 'iips').map(linear);
    return { gain: db(g1 * g2 * g3), nf: db(f1 + (f2 - 1) / g1 + (f3 - 1) / (g1 * g2)),
      iip3: db(1 / (1 / p1 + g1 / p2 + g1 * g2 / p3)) };
  }
  if (v.id === 'legacy-phase-noise') return { sum: db(array(v, 'levels').map(linear).reduce((a, b) => a + b)) };
  assert.equal(v.id, 'legacy-dispersion');
  const lambda = get('wavelength') * 1e-9, dispersion = get('dispersion') * 1e-6, length = get('length') * 1000;
  return { firstNull: Math.sqrt(constants.c.value / (2 * lambda ** 2 * dispersion * length)) / 1e9 };
}

const rfInput = { plane: 'RF input', impedanceOhm: 50, powerBasis: 'per-tone' } as const;
const opticalInput = { plane: 'detector optical input' };
function value(result: SimulationResult, unit: string) {
  assert.equal(result.unit, unit);
  assert.ok(result.reference.plane && result.method);
  assert.equal(result.status, 'ok');
  return result.value;
}

function physicalPoint(v: Vector): Record<string, number> {
  const get = (key: string) => scalar(v, key);
  switch (v.id) {
    case 'physical-noise-parallel': {
      assert.equal(get('load'), 50);
      const numeric = (m: BudgetMetric) => { assert.equal(m.availability, 'available'); return m.value; };
      const { shot, rin } = photodetectorNoise(budgetValue('A',get('photo')), budgetValue('A',get('dark')),
        budgetValue('ratio',10 ** (get('rin') / 10)), budgetValue('ohm',get('z')));
      const endpoint = { instancePath:['pd'], portId:'RF_OUT' };
      const noise = cascadeNoise([{ gainDb: budgetValue('dB',get('gain')), terms: [
        {name:'Shot',endpoint,...shot}, {name:'RIN',endpoint,...rin},
        {name:'Termination',endpoint,psd:thermalPsd(budgetValue('K',get('temperature')))},
      ] }], {instancePath:['tx'],portId:'RF_IN'},endpoint);
      return { shot:numeric(shot.currentPsd), rin:numeric(rin.currentPsd), shotOut:numeric(shot.psd), rinOut:numeric(rin.psd),
        kT:sourceThermalPsd, added:numeric(noise.addedPsd), total:numeric(noise.totalPsd), nf:numeric(noise.nfDb) };
    }
    case 'physical-dsb-dispersion': {
      const point = dsbResponse(get('dispersion') * get('length'), get('wavelength'), 0);
      assert.equal(point.firstNull.availability, 'available');
      return { firstNull: point.firstNull.value };
    }
    case 'physical-mzm-parallel':
    case 'physical-mzm-external':
    case 'physical-dml': {
      const project = parseProjectJson(readFileSync(new URL('../../examples/v1-mzm-dml.json', import.meta.url), 'utf8'));
      const isDml = v.id === 'physical-dml', tx = isDml ? 'dml' : 'mzm', rx = isDml ? 'pd2' : 'pd1';
      const set = (id: string, parameterId: string, value: number | string) => ({ binding: { instancePath: [id], parameterId },
        value: typeof value === 'number' ? { kind: 'fixed' as const, value } : value });
      const overrides = [set(rx, 'receiver', v.receiver), set(rx, 'responsivity', get('rho')), ...(isDml
        ? ['slopeEfficiency','biasCurrent','thresholdCurrent','currentDrive'].map(key => set(tx, key, get(key)))
        : [set('laser', 'power', get('laser')), set(tx, 'intrinsicLoss', get('maxLoss')), set(tx, 'biasDeg', get('bias')), set(tx, 'vPi', get('vPi'))])];
      const obs = (metricId: string, id?: string, portId?: string) => ({ metricId,
        target: { kind: 'link' as const, linkId: tx + '-link', ...(id && portId && { endpoint: { instancePath: [id], portId } }) } });
      const point = solveAnalysisPoint(project, { id: 'point', name: tx, modelId: 'link-budget', modelVersion: '1', frequencyGHz: 1,
        excitation: { inputPowerDbm: -10 }, observations: [obs('gain'), obs('optical-power', rx, 'OPT_IN'),
          obs('pd-current', rx, 'OPT_IN'), obs('modulation-slope', tx, 'OPT_OUT')] }, overrides);
      assert.deepEqual(point.diagnostics, []);
      const [gain, power, dc, slope] = point.results.map(r => r.result);
      return { gain: value(gain, 'dB'), power: 10 ** ((value(power, 'dBm') - 30) / 10), dc: value(dc, 'A'),
        ...(isDml && { slope: value(slope, 'W/V') }) };
    }
    case 'loaded-rf': {
      const input = { ...rfInput, impedanceOhm: get('inputR') };
      const output = { ...rfInput, plane: 'RF output', impedanceOhm: get('outputR') };
      const peakPower = value(loadedSinePower(get('peak'), 'Vpk', input), 'W');
      const outPower = loadedSinePower(get('peak'), 'Vpk', output);
      assert.deepEqual(outPower.reference, output);
      return { dbm: value(logarithmicValue(get('power'), 'watts-to-dBm', input), 'dBm'), peakPower,
        peakDbm: value(logarithmicValue(peakPower, 'watts-to-dBm', input), 'dBm'),
        rms: value(loadedSineVoltage(get('power'), 'Vrms', input), 'Vrms'),
        vpk: value(loadedSineVoltage(get('power'), 'Vpk', input), 'Vpk'),
        vpp: value(loadedSineVoltage(get('power'), 'Vpp', input), 'Vpp'), outPower: value(outPower, 'W') };
    }
    case 'optical-field':
      return { power: value(opticalFieldPower(get('real'), get('imaginary'), opticalInput), 'W'),
        fieldDb: value(logarithmicValue(get('fieldRatio'), 'amplitude-ratio', opticalInput), 'dB'),
        powerDb: value(logarithmicValue(get('powerRatio'), 'power-ratio', opticalInput), 'dB') };
    case 'equal-tones': {
      const total = { ...rfInput, powerBasis: 'total' } as const;
      return { perToneDbm: value(logarithmicValue(get('perTone'), 'watts-to-dBm', rfInput), 'dBm'),
        totalDbm: value(logarithmicValue(get('count') * get('perTone'), 'watts-to-dBm', total), 'dBm') };
    }
    case 'passive-parallel':
    case 'passive-external':
    case 'active-loaded': {
      const mode = v.receiver;
      assert.ok(mode === 'external50' || mode === 'parallel50' || mode === 'active50');
      const fixed = (n: number) => ({ kind: 'fixed' as const, value: n });
      const active = mode === 'active50' ? { loadedGain: fixed(get('loadedGain')), responseDb: fixed(get('responseDb')) } : {};
      const response = loadedResponse({ kind: 'oe', fromPortId: 'pd', toPortId: 'out', receiver: mode, ...active },
        undefined, budgetValue('A/W', get('rho')), v.inputs.frequency && get('frequency'));
      assert.equal(response.availability, 'available');
      return { response: response.value };
    }
    case 'one-sided-density':
      return { absolutePsd: value(logarithmicValue(get('psd'), 'W/Hz-to-dBm/Hz', rfInput), 'dBm/Hz'),
        relativePsd: value(logarithmicValue(get('psd') / get('carrier'), 'relative-PSD-to-dBc/Hz', rfInput), 'dBc/Hz'),
        integrated: get('psd') * get('bandwidth') };
    case 'coherent-fourier': {
      const amplitude = Math.sqrt(get('opticalPower'));
      const field = (sign: number) => ({ carrierHz: get('carrier'), polarization: 'x', coherenceId: 'laser',
        lines: [{ frequencyHz: 0, amplitude: { re: sign * amplitude, im: 0 } }] });
      const sum = (...signs: number[]) => value(opticalMeanPower({ reference: opticalInput, fields: signs.map(field) }), 'W');
      const reference = { ...rfInput, impedanceOhm: get('resistance') };
      const rf = rfStatistics({ reference, lines: [-1, 1].map(sign => ({
        frequencyHz: sign * get('tone'), amplitude: { re: get('peak') / 2, im: 0 } })) });
      assert.equal(rf.status, 'ok');
      return { single: sum(1), inPhase: sum(1, 1), opposed: sum(1, -1),
        rfDbm: value(logarithmicValue(rf.value.totalPowerW, 'watts-to-dBm', reference), 'dBm') };
    }
    case 'zero-field': {
      const power = value(opticalFieldPower(get('real'), get('imaginary'), opticalInput), 'W');
      assert.equal(logarithmicValue(power, 'watts-to-dBm', opticalInput).status, 'log-zero');
      return { power };
    }
    default: throw new Error(`Unknown physical reference ${v.id}`);
  }
}

for (const v of fixture.vectors) {
  test(`${v.classification}: ${v.id}`, () => {
    assert.ok(v.source && v.domain && v.receiver && v.notes && fixture.constantSets[v.constants]);
    const actual = v.classification === 'legacy-formula' ? historicalPoint(v) : physicalPoint(v);
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(v.expected).sort());
    for (const [key, expected] of Object.entries(v.expected)) {
      const { kind, limit } = fixture.tolerances[expected.tolerance];
      const tolerance = kind === 'absolute' ? limit : Math.abs(expected.value) * limit;
      assert.ok(Math.abs(actual[key] - expected.value) <= tolerance,
        `${key}: ${actual[key]} vs ${expected.value} ${expected.unit} (tolerance ${tolerance})`);
    }
  });
}

test('production constants and reference temperature are independent of the legacy constants', () => {
  const { kB, q, c, T0 } = fixture.constantSets.SI;
  assert.deepEqual(simulationConstants, { boltzmannJPerK: kB.value, elementaryChargeC: q.value,
    speedOfLightMPerS: c.value, noiseReferenceTemperatureK: T0.value });
});

test('exact zero and unavailable results keep distinct statuses through JSON', () => {
  const meta = { unit: 'W' as const, reference: rfInput, method: 'loaded-sine' };
  const results = [loadedSinePower(0, 'Vpp', rfInput), logarithmicValue(0, 'watts-to-dBm', rfInput),
    loadedSinePower(undefined, 'Vpk', rfInput), simulationFailure(meta, 'unsupported', 'Unavailable model'),
    loadedSineVoltage(-1, 'Vrms', rfInput), simulationValue(meta, NaN)];
  assert.deepEqual(results.map(r => r.status), ['ok', 'log-zero', 'missing', 'unsupported', 'outside-domain', 'numerical-failure']);
  assert.deepEqual(JSON.parse(JSON.stringify(results)), results);
  assert.equal(loadedSinePower(1, 'Vrms', { ...rfInput, impedanceOhm: 0 }).status, 'outside-domain');
  assert.equal(logarithmicValue(Infinity, 'watts-to-dBm', rfInput).status, 'numerical-failure');
  const invalid = loadedSineVoltage(1, 'Vpk', { ...rfInput, impedanceOhm: Infinity });
  assert.equal(invalid.status, 'numerical-failure');
  assert.deepEqual(JSON.parse(JSON.stringify(invalid)), invalid);
});
