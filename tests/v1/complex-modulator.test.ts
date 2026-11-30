import assert from 'node:assert/strict';
import test from 'node:test';
import { builtInDefinitions } from '../../src/library/v1/built-in';
import type { ComponentDefinition, Project } from '../../src/model/v1/types';
import type { ParameterValue } from '../../src/model/v1/parameters';
import { runSpectrumGraph } from '../../src/engine/v1/spectrum-run';
import type { OpticalField } from '../../src/engine/v1/signal-spectrum';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import { createAnalysisSweepRunner } from '../../src/engine/v1/analysis-sweep';
import { createProjectStore } from '../../src/state/v1/project-store';
import { solveAnalysisPoint } from '../../src/engine/v1/analysis-model';
import { nestedModulator } from './fixtures/nested-modulator';

const fixed = (value: number) => ({ kind: 'fixed' as const, value });
const close = (x: number, y: number, tol = 1e-10) => assert.ok(Math.abs(x - y) <= tol, `${x} vs ${y}, tolerance ${tol}`);
const ep = (instancePath: string[], portId: string) => ({ instancePath, portId });
const port = (instanceId: string, portId: string) => ({ instanceId, portId });
const out = ep(['mod'], 'OPT_OUT');
type Overrides = Record<string, ParameterValue>;
type Drive = { port: string; hz: number; peak: number; phase?: number; ohms?: number };
function graph(pm: boolean, params: Overrides = {}, drives: Drive[] = [], laserDbm = 0): Project {
  const kind = pm ? 'pm' : 'mzm', ids = ['laser', kind, 'rf-tones'];
  return {
    id: 'modulation', name: 'Field bench', rootModuleDefinitionId: 'root',
    componentDefinitions: ids.map(k => builtInDefinitions.find(d => d.id === 'library-' + k) as ComponentDefinition),
    moduleDefinitions: [{
      kind: 'module', id: 'root', name: 'bench', ports: [], instances: [
        { id: 'opt', name: 'CW', definitionId: 'library-laser', parameterOverrides: { power: fixed(laserDbm) } },
        { id: 'mod', name: 'mod', definitionId: 'library-' + kind, parameterOverrides: { intrinsicLoss: fixed(0), ...params } },
        ...drives.map((d, i) => ({
          id: 'tone' + i, name: 'tone' + i, definitionId: 'library-rf-tones', parameterOverrides: {
            impedance: fixed(d.ohms ?? 50), tone1Frequency: fixed(d.hz / 1e9), tone1Phase: fixed(d.phase ?? 0),
            tone1Power: fixed(10 * Math.log10(1000 * d.peak ** 2 / (2 * (d.ohms ?? 50))))
          }
        }))],
      connections: [{ id: 'cw', from: port('opt', 'OPT_OUT'), to: port('mod', pm ? 'OPT_IN' : 'LASER_IN') },
      ...drives.map((d, i) => ({ id: 'wire' + i, from: port('tone' + i, 'RF_OUT'), to: port('mod', d.port) }))]
    }]
  };
}
function result(p: Project) { return runSpectrumGraph(p, { sources: [], observations: [out] }); }
function field(p: Project) {
  const run = result(p);
  assert.deepEqual(run.diagnostics, []);
  const s = run.observations[0].signal; assert.equal(s.type, 'OPTICAL'); return s.fields![0];
}
const power = (f: OpticalField) => f.lines.reduce((s, l) => s + l.amplitude.re ** 2 + l.amplitude.im ** 2, 0);
test('nested output aliases preserve the failed driver and isolate independent outputs on the same module', () => {
  const project = parseProjectJson(serializeProjectJson(nestedModulator()));
  const analysis = project.analyses![0];
  for (const order of [2,28]) {
    const [empty,alias,direct,healthy] = solveAnalysisPoint(project,analysis,
      [{binding:analysis.scanParameters![0],value:fixed(order)}]).results.map(r => r.result);
    assert.equal(empty.status,'missing');
    assert.equal(healthy.status,'ok'); close(healthy.value,.001);
    assert.equal(alias.status,direct.status);
    if (order === 2) {
      assert.equal(alias.status,'numerical-failure'); assert.equal(direct.status,'numerical-failure');
      assert.equal(alias.reason,direct.reason); assert.match(alias.reason,/未收敛.*0\.0006704.*目标 1e-12 W/);
    } else { assert.equal(alias.status,'ok'); close(alias.value,.001); }
  }
});
const line = (f: OpticalField, n: number) => f.lines.find(l => l.frequencyHz === n * 1e9)?.amplitude ?? { re: 0, im: 0 };
// Independent periodic quadrature; all fixture tones are integer multiples of 1 GHz.
function coeff(fn: (t: number) => [number, number], n: number) {
  let re = 0, im = 0;
  for (let i = 0; i < 512; i++) {
    const t = 2 * Math.PI * i / 512, [a, b] = fn(t), c = Math.cos(n * t), s = Math.sin(n * t);
    re += a * c + b * s; im += b * c - a * s;
  }
  return { re: re / 512, im: im / 512 };
}
function at(f: OpticalField, t: number) {
  let re = 0, im = 0;
  for (const l of f.lines) {
    const angle = l.frequencyHz / 1e9 * t, c = Math.cos(angle), s = Math.sin(angle);
    re += l.amplitude.re * c - l.amplitude.im * s; im += l.amplitude.im * c + l.amplitude.re * s;
  }
  return [re, im];
}
const detected = (f: OpticalField, n: number) => coeff(t => { const [a, b] = at(f, t); return [a * a + b * b, 0] }, n);
const single = (depth: number, phase = 0): Drive => ({ port: 'RF_IN', hz: 1e9, peak: depth * 5 / Math.PI, phase });

test('DC transfer and finite extinction retain the declared maximum-transmission loss', () => {
  for (const [angle, fraction] of [[0, 1], [90, .5], [180, 0]]) {
    close(power(field(graph(false, { intrinsicLoss: fixed(5), biasDeg: fixed(angle) }))), .001 * 10 ** (-.5) * fraction, 1e-18);
  }
  const er = { extinction: fixed(24), intrinsicLoss: fixed(3) };
  const max = power(field(graph(false, { ...er, biasDeg: fixed(0) }))), min = power(field(graph(false, { ...er, biasDeg: fixed(180) })));
  close(max, .001 * 10 ** (-.3), 1e-17); close(10 * Math.log10(max / min), 24);
});
test('PM complex coefficients agree with periodic integration and preserve instantaneous and mean power', () => {
  for (const m of [.09, 1.7, 4.3]) {
    const f = field(graph(true, { sidebandOrder: fixed(38), biasDeg: fixed(27) }, [single(m, 39)]));
    for (let n = -8; n <= 8; n++) {
      const expected = coeff(t => {
        const phi = 27 * Math.PI / 180 + m * Math.cos(t + 39 * Math.PI / 180);
        return [Math.sqrt(.001) * Math.cos(phi), Math.sqrt(.001) * Math.sin(phi)]
      }, n);
      close(line(f, n).re, expected.re, 3e-13); close(line(f, n).im, expected.im, 3e-13);
    }
    close(power(f) / .001, 1, 1e-9);
    for (let i = 0; i < 64; i++) { const [a, b] = at(f, i / 10); close((a * a + b * b) / .001, 1, 1e-9); }
  }
  const under = result(graph(true, { sidebandOrder: fixed(2) }, [single(1.7)]));
  assert.equal(under.observations.length, 0); assert.ok(under.diagnostics.some(d => d.portId === 'OPT_OUT' && d.reason.includes('未收敛')));
  const narrow: Overrides[] = [{ fieldBandwidth: fixed(.5) }, { fieldLines: fixed(1) }];
  for (const limit of narrow) {
    assert.ok(result(graph(true, limit, [single(.4)])).diagnostics.some(d => d.reason.includes('未收敛')));
  }
});
test('square-law detection approaches A3 gain and separates common optical phase from intensity', () => {
  const tone = single(.009), params = { intrinsicLoss: fixed(5), biasDeg: fixed(90) };
  const f = field(graph(false, params, [tone], 17)), fundamental = detected(f, 1);
  const outputPeakV = 2 * Math.hypot(fundamental.re, fundamental.im) * .7 * 25;
  close(20 * Math.log10(outputPeakV / tone.peak), -21.196241572, .01);
  const push = field(graph(false, { biasDeg: fixed(180) }, [single(.8)]));
  for (let k = -8; k <= 8; k += 2) close((line(push, k).re ** 2 + line(push, k).im ** 2) / .001, 0, 1e-22);
  for (let k = 1; k <= 7; k += 2)close(Math.hypot(detected(push, k).re, detected(push, k).im) / .001, 0, 1e-11);
  assert.ok(Math.abs(detected(push, 2).re) > .00001);
  const one = field(graph(false, { biasDeg: fixed(180), driveMode: '单臂' }, [single(.8)]));
  for (let i = 0; i < 32; i++)close(Math.hypot(...at(one, i / 8)) ** 2, Math.hypot(...at(push, i / 8)) ** 2, 2e-13);
  assert.ok(Math.hypot(line(one, 0).re, line(one, 0).im) > 1e-4);
});
test('the registered MZM drives a square-law PD at quadrature and at extinction', () => {
  for (const [bias, depth] of [[90,.009],[180,.8]]) {
    const drive = single(depth), base = graph(false,{biasDeg:fixed(bias),intrinsicLoss:fixed(5)},[drive],17);
    const root = base.moduleDefinitions[0];
    const pd = builtInDefinitions.find(d => d.id === 'library-pd') as ComponentDefinition;
    const project = parseProjectJson(serializeProjectJson({...base,componentDefinitions:[...base.componentDefinitions,pd],
      moduleDefinitions:[{...root,instances:[...root.instances,{id:'pd',name:'PD',definitionId:pd.id,
        parameterOverrides:{receiver:'parallel50',responsivity:fixed(.7)}}], connections:[...root.connections!,
        {id:'detect',from:port('mod','OPT_OUT'),to:port('pd','OPT_IN')}]}]}));
    const run = runSpectrumGraph(project,{sources:[],observations:[ep(['pd'],'RF_OUT')],waveform:{sampleCount:32}});
    assert.deepEqual(run.diagnostics,[]);
    const tones = run.observations[0].rfPower!.tones;
    assert.equal(run.detections!.length,1); assert.ok(run.observations[0].waveform);
    const toneAt = (hz:number) => tones.find(t=>t.frequencyHz===hz)?.powerW ?? 0;
    if (bias===90) close(10*Math.log10(toneAt(1e9)/(drive.peak**2/100)),-21.196241572,.01);
    else {
      close(toneAt(1e9),0,1e-20);
      const maximumW = 10**((17-5-30)/10);
      const second = coeff(t => [.5 * maximumW * (1-Math.cos(depth*Math.cos(t))),0],2);
      const expected = (2 * second.re * .7 * 25)**2/100;
      close(toneAt(2e9),expected,expected * 1e-8);
    }
  }
});

test('independent arms retain both loads, complex RF response, beat products and coherent cancellation', () => {
  const curve = (a: number, b: number) => ({ kind: 'rfCurve' as const, points: [[1, a], [2, b]] as const });
  const params = {
    driveMode: '双臂独立', biasDeg: fixed(141), commonBias: fixed(13), vPi: curve(4, 6), vPi2: curve(8, 3),
    impedance1: fixed(50), impedance2: fixed(75), response2: curve(0, -6), phase2: curve(0, 31)
  };
  const drives = [{ port: 'RF1', hz: 1e9, peak: .7, phase: 18 }, { port: 'RF2', hz: 2e9, peak: .6, phase: 36, ohms: 75 }];
  const p = graph(false, params, drives), f = field(p);
  const expected = (t: number): [number, number] => {
    const a = 154 * Math.PI / 180 + Math.PI * .7 / 4 * Math.cos(t + 18 * Math.PI / 180);
    const b = 13 * Math.PI / 180 + Math.PI * .6 / 3 * 10 ** (-6 / 20) * Math.cos(2 * t + 67 * Math.PI / 180);
    return [(Math.cos(a) + Math.cos(b)) * Math.sqrt(.001) / 2, (Math.sin(a) + Math.sin(b)) * Math.sqrt(.001) / 2];
  };
  for (let k = -5; k <= 5; k++) {
    const z = coeff(expected, k); close(line(f, k).re, z.re, 1e-12); close(line(f, k).im, z.im, 1e-12);
    const target = coeff(t => { const [a, b] = expected(t); return [a * a + b * b, 0] }, k);
    close(detected(f, k).re, target.re, 1e-13); close(detected(f, k).im, target.im, 1e-13);
  }
  const drive = result(p).devices.find(d => d.modelId === 'mzm')!.rfDrive!;
  close(drive.totalPowerW, .7 ** 2 / 100 + .6 ** 2 / 150);
  assert.deepEqual(drive.ports.map(v => v.impedanceOhm), [50, 75]);
  const equal = [{ ...single(.8), port: 'RF1' }, { ...single(.8), port: 'RF2' }];
  const nullField = field(graph(false, { driveMode: '双臂独立', biasDeg: fixed(180) }, equal));
  close(power(nullField), 0, 1e-22);
  assert.ok(result(graph(false, { driveMode: '单臂' }, [equal[1]])).diagnostics.some(d => d.portId === 'RF2' && d.reason.includes('冲突')));
  assert.ok(result(graph(false, params, [{ ...drives[1], ohms: 50 }])).diagnostics.some(d => d.portId === 'RF2' && d.reason.includes('阻抗')));
});

test('two tones on one electrode generate mixed optical lines and converge toward direct phase integration', () => {
  const base = graph(true, {}, [single(.8, 13)]), root = base.moduleDefinitions[0];
  const two = builtInDefinitions.find(d => d.id === 'library-rf-two-tones') as ComponentDefinition;
  const p = {
    ...base, componentDefinitions: [...base.componentDefinitions, two], moduleDefinitions: [{
      ...root, instances: root.instances.map(i =>
        i.id === 'tone0' ? {
          ...i, definitionId: two.id, parameterOverrides: {
            ...i.parameterOverrides, tone2Frequency: fixed(3),
            tone2Power: fixed(10 * Math.log10(1000 * (.65 * 5 / Math.PI) ** 2 / 100)), tone2Phase: fixed(-41)
          }
        } : i)
    }]
  };
  const expected = coeff(t => {
    const phase = .8 * Math.cos(t + 13 * Math.PI / 180) + .65 * Math.cos(3 * t - 41 * Math.PI / 180);
    return [Math.sqrt(.001) * Math.cos(phase), Math.sqrt(.001) * Math.sin(phase)];
  }, 2);
  function error(order: number) {
    const target = field({ ...p, instanceSettings: [{ instancePath: ['mod'], parameterOverrides: { sidebandOrder: fixed(order), fieldError: fixed(1e-6) } }] });
    const z = line(target, 2); return Math.hypot(z.re - expected.re, z.im - expected.im);
  }
  assert.ok(Math.hypot(expected.re, expected.im) > .001); assert.ok(error(24) < 1e-13); assert.ok(error(7) > error(24));
});

test('unified parameter sweeps resolve repeated nested bias, extinction and RF phase after JSON reopen', async () => {
  const base = graph(false, { driveMode: '双臂独立' }, [{ ...single(.8), port: 'RF1' }, { ...single(.8), port: 'RF2' }]);
  const original = base.moduleDefinitions[0];
  const binding = (id: string) => ({ instancePath: ['card'], parameterId: id });
  const card = {
    ...original, id: 'card-def', ports: [{ id: 'light', type: 'OPTICAL' as const, direction: 'out' as const }],
    portMappings: [{ portId: 'light', target: port('mod', 'OPT_OUT') }], parameters: ['bias', 'phase', 'er'].map(id => ({
      id, name: id, kind: 'numeric' as const, valueKind: 'fixed' as const, overridable: true, unit: id === 'er' ? 'dB' as const : 'deg' as const,
      ...(id === 'er' ? { range: { min: 0 } } : { defaultValue: fixed(id === 'bias' ? 180 : 0) })
    })),
    parameterMappings: [['bias', 'mod', 'biasDeg'], ['phase', 'tone1', 'tone1Phase'], ['er', 'mod', 'extinction']].map(([parameterId, instanceId, id]) =>
      ({ parameterId, target: { instanceId, parameterId: id } }))
  };
  const root = { kind: 'module' as const, id: 'root', name: 'root', ports: [], instances: ['card', 'peer'].map(id => ({ id, name: id, definitionId: card.id })) };
  const analysis = {
    id: 'mod', name: 'mod', modelId: 'modulator-field', modelVersion: '1', observations: ['card', 'peer'].map(id =>
      ({ metricId: 'field-power', target: { kind: 'port' as const, endpoint: ep([id], 'light') } }))
  };
  const p = parseProjectJson(serializeProjectJson({ ...base, moduleDefinitions: [root, card], analyses: [analysis] }));
  const runner = createAnalysisSweepRunner(createProjectStore(p));
  async function sweep(id: string, values: number[]) {
    const task = runner.start({ analysis: p.analyses![0], axis: { kind: 'parameter', binding: binding(id) }, sampling: { mode: 'list', values } });
    await task.done; assert.equal(task.status, 'complete', task.failure); return task.points.map(point => {
      const [a, b] = point.results.map(r => r.result); assert.equal(a.status, 'ok'); assert.equal(b.status, 'ok'); close(b.value, 0, 1e-19); return a.value;
    });
  }
  const bias = await sweep('bias', [0, 90, 180]);[.001, .0005, 0].forEach((n, i) => close(bias[i], n));
  const er = await sweep('er', [10, 30]); close(er[0], .0001); close(er[1], 1e-6);
  const phase = await sweep('phase', [0, 180]); close(phase[0], 0); assert.ok(phase[1] > .0002);
  runner.dispose();
});
