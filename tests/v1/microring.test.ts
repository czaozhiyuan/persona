import assert from 'node:assert/strict';
import test from 'node:test';
import { builtInDefinitions } from '../../src/library/v1/built-in';
import type { ComponentDefinition, Project } from '../../src/model/v1/types';
import { resolveHierarchy } from '../../src/engine/v1/hierarchy';
import { invalidRingPort, readRing, ringFigureOffsets, ringResponse, ringScanOffsets, ringUndersampled } from '../../src/engine/v1/microring';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { runSpectrumGraph } from '../../src/engine/v1/spectrum-run';
import { opticalBeatSpectrum } from '../../src/engine/v1/signal-spectrum';
import { createAnalysisSweepRunner } from '../../src/engine/v1/analysis-sweep';
import { createProjectStore } from '../../src/state/v1/project-store';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';

const laser = builtInDefinitions.find(d => d.id === 'library-laser')!;
const ringPath = ['box', 'ring'];
const output = (portId: string) => ({ instancePath: ['box'], portId });
const fixed = (value: number) => ({ kind: 'fixed' as const, value });
const hz = 299792458 / (1550 * 1e-9);
function fixture(dual: boolean, settings: Record<string, number>) {
  const ring = builtInDefinitions.find(d => d.id === (dual ? 'library-ring-add-drop' : 'library-ring-all-pass'))!;
  assert.equal(ring.kind, 'component');
  const p: Project = {
    id: 'ring-test', name: '光滤波', rootModuleDefinitionId: 'root', componentDefinitions: [laser, ring],
    moduleDefinitions: [{
id: 'root', kind: 'module', name: 'Root', ports: [], instances: [
        { id: 'laser', definitionId: laser.id, name: 'CW' }, { id: 'box', definitionId: 'box', name: '滤波单元' }],
      connections: [{ id: 'wire', from: { instanceId: 'laser', portId: 'OPT_OUT' }, to: { instanceId: 'box', portId: 'IN' } }]
},
    {
id: 'box', kind: 'module', name: '滤波单元', ports: ring.ports, instances: [{ id: 'ring', definitionId: ring.id, name: '微环' }],
      portMappings: ring.ports.map(p => ({ portId: p.id, target: { instanceId: 'ring', portId: p.id } }))
}],
    instanceSettings: [{ instancePath: ringPath, parameterOverrides: Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, fixed(v)])) }]
  };
  return parseProjectJson(serializeProjectJson(p));
}
const localRing = (p: Project) => readRing(resolveHierarchy(p).resolveInstance(ringPath)!);

test('Figure resolves every observed ring linewidth independent of series order', () => {
  const wide = localRing(fixture(true,{a:1,r1:.8,r2:.8}));
  const narrow = localRing(fixture(true,{a:1,r1:.9999,r2:.9999,tuning:23.987}));
  const coarse = ringScanOffsets(wide);
  assert.ok(ringUndersampled(narrow,coarse));
  const offsets = ringFigureOffsets([wide,narrow]);
  assert.deepEqual(offsets,ringFigureOffsets([narrow,wide]));
  assert.deepEqual(offsets,ringFigureOffsets([wide,narrow,narrow]));
  for (const ring of [wide,narrow]) {
    assert.equal(ringUndersampled(ring,offsets),false);
    for (const order of [-1,0,1]) {
      const center = ring.tuningGHz + order * ring.fsrGHz;
      assert.ok(offsets.includes(center));
      assert.ok(offsets.filter(f => Math.abs(f-center) <= ring.linewidthGHz!/2).length >= 15);
    }
  }
});

test('a wrong DROP direction invalidates the local model and Worker at the same nested port', () => {
  const p = fixture(true,{a:1,r1:.8,r2:.8});
  const reverseDrop = <T extends {id:string;direction:'in'|'out'|'bidirectional'}>(port:T) =>
    port.id === 'DROP' ? {...port,direction:'in' as const} : port;
  const changed = parseProjectJson(serializeProjectJson({...p,
    componentDefinitions:p.componentDefinitions.map(d=> d.fieldModel==='ring-add-drop' ? {...d,ports:d.ports.map(reverseDrop)} : d),
    moduleDefinitions:p.moduleDefinitions.map(d=>({...d,ports:d.ports.map(reverseDrop)})),
  }));
  assert.equal(invalidRingPort(changed.componentDefinitions.find(d=>d.fieldModel==='ring-add-drop')!)?.id,'DROP');
  const endpoints = ['THROUGH','DROP'].map(portId=>({instancePath:ringPath,portId}));
  const figure = solveAnalysisPoint(changed,{id:'saved',name:'saved',modelId:'microring',modelVersion:'1',frequencyGHz:0,
    observations:endpoints.map(endpoint=>({metricId:'ring-power',target:{kind:'port',endpoint}}))});
  for (const row of figure.results) {
    assert.equal(row.result.status,'outside-domain');
    assert.match(row.result.reason,/box\/ring\/DROP/);
  }
  const worker = runSpectrumGraph(changed,{sources:[],observations:endpoints});
  assert.equal(worker.observations.length,0);
  assert.ok(worker.diagnostics.some(d=>d.status==='outside-domain' && d.portId==='DROP' && d.instancePath.join('/')==='box/ring'));
});
const near = (a: number, b: number, e = 1e-11) => assert.ok(Math.abs(a - b) <= e, a + ' vs ' + b);
type C = { re: number; im: number };
const power = (v: C) => v.re * v.re + v.im * v.im;
const polar = (m: number, t: number) => ({ re: m * Math.cos(t), im: m * Math.sin(t) });
const add = (x: C, y: C) => ({ re: x.re + y.re, im: x.im + y.im });
function closeField(x: C, y: C) { near(x.re, y.re); near(x.im, y.im); }

// Sum the directly transmitted field and each separately circulated field, before squaring.
function paths(r1: number, r2: number, a: number, cycles: number) {
  let through = { re: r1, im: 0 }, drop = { re: 0, im: 0 };
  for (let n = 0; n < 900; n++) {
    const circulation = (r1 * r2 * a) ** n;
    through = add(through, polar(-(1 - r1 * r1) * r2 * a * circulation, -2 * Math.PI * cycles * (n + 1)));
    drop = add(drop, polar(-Math.sqrt((1 - r1 * r1) * (1 - r2 * r2) * a) * circulation, -2 * Math.PI * cycles * (n + .5)));
  }
  return { through, drop };
}

test('single and dual buses match independent circulating fields, including successive drop signs and both drive ports', () => {
  for (const dual of [false, true]) for (const a of [.72, 1]) {
    const r1 = .76, r2 = dual ? .81 : 1, ring = localRing(fixture(dual, { r1, a, ...(dual && { r2 }) }));
    for (let i = -199; i <= 199; i++) {
      const cycles = i / 100, result = ringResponse(ring, cycles * 100), reference = paths(r1, r2, a, cycles);
      closeField(result.through, reference.through); closeField(result.drop, reference.drop);
      closeField(result.addThrough, paths(r2, r1, a, cycles).through);
      const P = power(result.through) + power(result.drop);
      if (a === 1) near(P, 1, 1e-10); else assert.ok(P <= 1 + 1e-12);
    }
  }
});

test('critical coupling, lossless phase, extremely weak coupling and exact isolated or open buses stay finite', () => {
  const critical = localRing(fixture(false, { r1: .9, a: .9 }));
  near(power(ringResponse(critical, 0).through), 0, 1e-12);
  for (const r1 of [0, .9, 1 - Number.EPSILON, 1]) {
    const ring = localRing(fixture(false, { r1, a: 1 }));
    const a = ringResponse(ring, 0).through, b = ringResponse(ring, 25).through;
    near(power(a), 1); near(power(b), 1);
    if (r1 === 1) { closeField(a, { re: 1, im: 0 }); closeField(b, a); }
    else { near(a.re, -1); assert.ok(Math.abs(b.re - a.re) > .01); }
  }
  for (const [r1, r2, a] of [[1, 1, 1], [1, .7, .83], [.6, 1, .83], [0, 0, 0], [0, 0, 1], [1 - Number.EPSILON, 1 - Number.EPSILON, 1]]) {
    const ring = localRing(fixture(true, { r1, r2, a })), v = ringResponse(ring, 0);
    assert.ok(power(v.through) + power(v.drop) <= 1 + 1e-12); assert.ok(Number.isFinite(power(v.addThrough)));
    if (r1 === 1) closeField(v.through, { re: 1, im: 0 });
  }
});

test('two adaptive resolutions measure adjacent FSRs and loaded FWHM of a sub-GHz ring', () => {
  const r = .9999, detuning = .27, fsr = 100, loop = r * r;
  const ring = localRing(fixture(true, { r1: r, r2: r, a: 1, fsr, tuning: detuning }));
  const independentHalf = (x: number) => (1 - loop) ** 2 / ((1 - loop) ** 2 + 4 * loop * Math.sin(Math.PI * x / fsr) ** 2);
  let lo = 0, hi = fsr / 2;
  for (let i = 0; i < 80; i++) { const x = (lo + hi) / 2; if (independentHalf(x) > .5) lo = x; else hi = x; }
  const reference = lo + hi; near(ring.linewidthGHz!, reference, 1e-11); assert.ok(reference < .01);
  near(ring.loadedQ!, (hz / 1e9 + detuning) / reference, .01);
  for (const density of [13, 29]) {
    const xs = ringScanOffsets(ring, density);
    const points = xs.map(x => ({ x, y: power(ringResponse(ring, x).drop) }));
    const peaks = [-1, 0, 1].map(order => points.filter(p => Math.abs(p.x - (detuning + fsr * order)) < fsr * .4).reduce((a, b) => a.y > b.y ? a : b));
    near(peaks[0].x + fsr, peaks[1].x, 1e-6); near(peaks[2].x - peaks[1].x, fsr, 1e-6); near(peaks[1].x, detuning);
    const flank = points.filter(p => p.x >= peaks[1].x);
    const i = flank.findIndex(p => p.y < .5); const left = flank[i - 1], right = flank[i];
    const half = left.x + (.5 - left.y) / (right.y - left.y) * (right.x - left.x);
    near(2 * (half - detuning) / reference, 1, .01);
  }
  assert.throws(() => ringScanOffsets(ring, 3), /采样密度/);
  assert.throws(() => ringResponse(ring, detuning + 201), /FSR/);
});

test('three coherent physical lines change a shared RF beat solely through phase, compared with direct square-law integration', () => {
  const offsets = [0, 1, 2], input = {
type: 'OPTICAL' as const, reference: { plane: 'source' }, fields: [{
carrierHz: hz, polarization: 'X', coherenceId: 'one',
      lines: offsets.map(f => ({ frequencyHz: f * 1e9, amplitude: { re: 1, im: 0 } }))
}]
};
  const results: number[] = [];
  for (const r of [1, .8]) {
    const p = fixture(false, { a: 1, r1: r, fsr: 10, tuning: .2 });
    const result = runSpectrumGraph(p, { sources: [{ endpoint: { instancePath: ['laser'], portId: 'OPT_OUT' }, signal: input }], observations: [output('THROUGH')] });
    assert.deepEqual(result.diagnostics, []); const signal = result.observations[0].signal; assert.equal(signal.type, 'OPTICAL');
    for (const line of signal.fields![0].lines) near(power(line.amplitude), 1);
    const beat = opticalBeatSpectrum(signal); assert.equal(beat.status, 'ok');
    const measured = beat.value.lines.find(l => l.frequencyHz === 1e9)!.amplitude;
    const coefficients = offsets.map(f => r === 1 ? { re: 1, im: 0 } : paths(r, 1, 1, (f - .2) / 10).through);
    let reference = { re: 0, im: 0 };
    for (let i = 0; i < 256; i++) {
      const t = i * 2 * Math.PI / 256; let E = { re: 0, im: 0 };
      coefficients.forEach((h, k) => { E = add(E, polar(Math.hypot(h.re, h.im), Math.atan2(h.im, h.re) + k * t)); });
      reference = add(reference, polar(power(E) / 256, -t));
    }
    closeField(measured, reference); results.push(Math.sqrt(power(measured)));
  }
  near(results[0], 2); assert.ok(Math.abs(results[1] - results[0]) > .1);
});

test('saved nested settings drive both bus outputs and Figure sweeps with localized model errors', async () => {
  const p = fixture(true, { a: 1, r1: .8, r2: .8 });
  const observations = [output('THROUGH'), output('DROP')];
  const run = runSpectrumGraph(p, { sources: [], observations }); assert.deepEqual(run.diagnostics, []);
  const powers = run.observations.map(o => { assert.equal(o.signal.type, 'OPTICAL'); return o.signal.fields!.flatMap(f => f.lines).reduce((s, l) => s + power(l.amplitude), 0); });
  near(powers[0], 0); near(powers[1], 10 ** (-1.4));
  const store = createProjectStore(p), runner = createAnalysisSweepRunner(store);
  const task = runner.start({
analysis: {
id: 'local', name: '局部扫描', modelId: 'microring', modelVersion: '1', frequencyGHz: 0,
      observations: ['THROUGH', 'DROP'].map(portId => ({ metricId: 'ring-power', target: { kind: 'port', endpoint: { instancePath: ringPath, portId } } }))
},
    axis: { kind: 'parameter', binding: { instancePath: ringPath, parameterId: 'r1' } }, sampling: { mode: 'list', values: [.8, .9, 1] }
});
  await task.done; assert.equal(task.status, 'complete'); runner.dispose();
  near(task.points[0].results[1].result.status === 'ok' ? task.points[0].results[1].result.value : NaN, 1);
  near(task.points[2].results[0].result.status === 'ok' ? task.points[2].results[0].result.value : NaN, 1);
  const ring = p.componentDefinitions.find(d => d.fieldModel === 'ring-add-drop')!;
  const invalid: ComponentDefinition = { ...ring, parameters: [...ring.parameters!, { id: 'loadedQ', name: 'Q', unit: 'ratio', kind: 'numeric', valueKind: 'fixed', defaultValue: fixed(3) }] };
  const failed = runSpectrumGraph({ ...p, componentDefinitions: [laser, invalid] }, { sources: [], observations });
  assert.ok(failed.diagnostics.some(d => JSON.stringify(d.instancePath) === JSON.stringify(ringPath) && d.reason.includes('loadedQ')));
  assert.throws(() => fixture(false, { r1: 1.2 }), /r1|范围/);
});

test('coherent IN and ADD drives scatter into both nested output ports', () => {
  const base = fixture(true, { a: .93, r1: .77, r2: .86, fsr: 100 });
  const p = parseProjectJson(serializeProjectJson({
...base, moduleDefinitions: base.moduleDefinitions.map(d => d.id !== 'root' ? d : {
      ...d, instances: [...d.instances, { id: 'second', name: 'ADD laser', definitionId: laser.id }],
      connections: [...d.connections!, { id: 'add', from: { instanceId: 'second', portId: 'OPT_OUT' }, to: { instanceId: 'box', portId: 'ADD' } }]
})
}));
  const offset = 8e9;
  const sources = ['laser', 'second'].map((id, i) => ({
endpoint: { instancePath: [id], portId: 'OPT_OUT' }, signal: {
      type: 'OPTICAL' as const, reference: { plane: id }, fields: [{
carrierHz: hz, coherenceId: 'shared', polarization: 'X',
        lines: [{ frequencyHz: offset, amplitude: i ? { re: 0, im: 1 } : { re: 1, im: 0 } }]
}]
}
}));
  const run = runSpectrumGraph(p, { sources, observations: [output('THROUGH'), output('DROP')] });
  assert.deepEqual(run.diagnostics, []);
  const h1 = paths(.77, .86, .93, .08), h2 = paths(.86, .77, .93, .08);
  const j = (v: C) => ({ re: -v.im, im: v.re });
  const expected = [add(h1.through, j(h1.drop)), add(h1.drop, j(h2.through))];
  run.observations.forEach((o, i) => { assert.equal(o.signal.type, 'OPTICAL'); closeField(o.signal.fields![0].lines[0].amplitude, expected[i]); });
});
