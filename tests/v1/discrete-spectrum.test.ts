import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalHz, conjugateLines, convolveLines, frequencyStepHz, mergeLines, sampleFourier, shiftLines, spectrumResult } from '../../src/engine/v1/discrete-fourier';
import type { SpectrumResult } from '../../src/engine/v1/discrete-fourier';
import { combineOpticalFields, opticalBeatSpectrum, opticalMeanPower, rfStatistics } from '../../src/engine/v1/signal-spectrum';
import type { OpticalField } from '../../src/engine/v1/signal-spectrum';
import { limitOpticalSidebands, type SidebandTerm } from '../../src/engine/v1/spectrum-limits';

const reference = { plane: 'test output', impedanceOhm: 50 };
const carrierHz = 193e12;
const line = (frequencyHz: number, re: number, im = 0) => ({ frequencyHz, amplitude: { re, im } });
const close = (a: number, b: number, absolute = 1e-12) => assert.ok(Math.abs(a-b) <= absolute, `${a} vs ${b}`);
function ok<T>(result: SpectrumResult<T> | { status: 'log-zero' }): T {
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result.value;
}
const field = (lines: OpticalField['lines'], coherenceId?: string, polarization = 'x'): OpticalField =>
  ({ carrierHz, polarization, coherenceId, lines });
const sidebandField = (lines: readonly SidebandTerm[], from = carrierHz) =>
  ({ carrierHz: from, polarization: 'x', coherenceId: 'laser', lines });

test('signed additive frequency keys merge arithmetic aliases, preserve narrow offsets and raw Hz', () => {
  const calculated = (0.1 + 0.2) * 1e9;
  const a = mergeLines([line(calculated, 1, 2), line(0.3e9, -1, 3), line(0.3e9 + 1000, 4)]);
  assert.deepEqual(a.map(l => [l.frequencyHz, l.amplitude]), [[3e8, {re:0,im:5}], [3e8+1000, {re:4,im:0}]]);
  const raw = mergeLines([line(calculated, 1)])[0];
  assert.equal(raw.rawHz, calculated);
  assert.ok(Math.abs(raw.frequencyHz-calculated) <= frequencyStepHz/2);
  assert.equal(canonicalHz(-frequencyStepHz/2), -frequencyStepHz);
  assert.equal(canonicalHz(frequencyStepHz/2), frequencyStepHz);
  assert.equal(mergeLines([line(1,1), line(1.02,1)]).length, 2);
  assert.equal(spectrumResult(() => canonicalHz(193e12)).status, 'outside-domain');
});

test('complex convolution, conjugation and signed steady-state reconstruction', () => {
  const x = [line(0,0,1),line(3,2)];
  const y = [line(-3,0,-1),line(0,3)];
  const product = convolveLines(x,y);
  assert.deepEqual(product.map(l=>[l.frequencyHz,l.amplitude]), [[-3,{re:1,im:0}],[0,{re:0,im:1}],[3,{re:6,im:0}]]);
  const at = sampleFourier(x,1/12), conj = sampleFourier(conjugateLines(x),1/12);
  close(at.re,0); close(at.im,3); close(conj.re,0); close(conj.im,-3);
  assert.deepEqual(shiftLines(x,-3).map(l=>l.frequencyHz),[-3,0]);
  assert.match(JSON.stringify(spectrumResult(() => convolveLines(x,y,3))), /numerical-failure.*4.*3/);
});

test('direct, shifted and convolved representations of the same raw sum cancel in one bin', () => {
  const a = 1e6 + .005, b = 2e6 + .005;
  const inverse = line(a + b, -1);
  const direct = mergeLines([line(a + b, 1)])[0];
  for (const calculated of [convolveLines([line(a,1)],[line(b,1)]), shiftLines([line(a,1)],b)]) {
    assert.equal(calculated[0].rawHz, a + b);
    assert.equal(calculated[0].frequencyHz, direct.frequencyHz);
    assert.deepEqual(mergeLines([...calculated,inverse]), []);
    const signal = {reference, fields:[field([...calculated,inverse],'shared')]};
    assert.equal(ok(opticalMeanPower(signal)),0);
    assert.deepEqual(ok(opticalBeatSpectrum(signal)).lines,[]);
  }
});

test('RF single/double-sided RMS, negative DC and phase-quadrature tone', () => {
  const lines = [line(0,-1),line(2e9,0,-.5),line(-2e9,0,.5)];
  const stats = ok(rfStatistics({reference, lines}));
  assert.deepEqual(stats.tones,[{frequencyHz:2e9, peakV:1, powerW:.01}]);
  close(stats.totalPowerW,.03); close(stats.rmsV,Math.sqrt(1.5));
  const samples = Array.from({length:64},(_,i)=>sampleFourier(lines,i/(64*2e9)));
  for (const s of samples) close(s.im,0);
  close(Math.sqrt(samples.reduce((s,v)=>s+v.re**2,0)/64),stats.rmsV);
  assert.equal(rfStatistics({reference, lines:[line(1,.5)]}).status,'outside-domain');
  assert.equal(rfStatistics({reference, lines:[line(0,0,1)]}).status,'outside-domain');
  assert.equal(rfStatistics({reference}).status,'missing');
  assert.equal(ok(rfStatistics({reference, lines:[]})).totalPowerW,0);
});

test('beat coefficients preserve phase and difference through a change of optical reference', () => {
  const f = 1e9;
  const fields = [field([line(f,2)],'laser'), { ...field([line(f,0,3)],'laser'), carrierHz:carrierHz+1000 }];
  const signal = { fields, reference };
  const rebased = ok(combineOpticalFields(signal,carrierHz+1e12));
  const beats = ok(opticalBeatSpectrum(signal));
  assert.deepEqual(beats.lines.map(l=>[l.frequencyHz,l.amplitude]), [
    [-1000,{re:0,im:-6}], [0,{re:13,im:0}], [1000,{re:0,im:6}]]);
  assert.deepEqual(ok(opticalBeatSpectrum(rebased)).lines,beats.lines);
  const intensity = sampleFourier(beats.lines,1/4000);
  close(intensity.re,1); close(intensity.im,0);
  assert.deepEqual(JSON.parse(JSON.stringify(rebased)),rebased);
  assert.deepEqual(structuredClone(beats),beats);
  const fractional = {reference, fields: [field([line(0,1)],'laser'),field([line(0,1)],'laser')].map((g,i) =>
    ({...g,carrierHz: 20e12 + i * 0.01953125}))};
  const changedReference = ok(combineOpticalFields(fractional, 20e12 + 0.01171875));
  assert.deepEqual(ok(opticalBeatSpectrum(changedReference)).lines,ok(opticalBeatSpectrum(fractional)).lines);
  // The two physical tones straddle zero at one reference, but share an optical bin at both references.
  const local = 20e12, halfBin = frequencyStepHz / 2;
  for (const referenceShift of [0, halfBin, -1]) {
    const sameBin = { reference, fields: [{ ...field([line(halfBin - referenceShift,1),
      line(halfBin + .001 - referenceShift,-1)],'laser'), carrierHz: local + referenceShift }] };
    assert.equal(ok(opticalMeanPower(sameBin)),0);
    assert.deepEqual(ok(opticalBeatSpectrum(sameBin)).lines,[]);
  }
});

test('unknown relative phase yields mean power but no deterministic interference spectrum', () => {
  const a = field([line(0,1)]);
  for(const b of [field([line(0,-1)]),field([line(0,-1)],'other')]) {
    assert.equal(ok(opticalMeanPower({fields:[a,b], reference})),2);
    assert.equal(opticalBeatSpectrum({fields:[a,b], reference}).status,'unsupported');
  }
  const orthogonal = field([line(0,-1)],undefined,'y');
  assert.equal(ok(opticalBeatSpectrum({fields:[a,orthogonal],reference})).lines[0].amplitude.re,2);
  assert.equal(opticalBeatSpectrum({reference}).status,'missing');
  assert.equal(ok(opticalMeanPower({fields:[],reference})),0);
  const failed = opticalBeatSpectrum({reference,fields:[field([line(0,NaN)])]});
  assert.equal(failed.status,'numerical-failure');
  assert.deepEqual(JSON.parse(JSON.stringify(failed)),failed);
});

test('the intensity of a realized optical field agrees with its waveform and mean at every reference', () => {
  for (const [secondHz, expectedBeatHz] of [[1001000.009, 1000.015625], [1000000.009, 0.015625]]) {
    const source = field([line(1000000.007,1), line(secondHz,1)], 'laser');
    for (const [from, targetHz] of [[carrierHz, carrierHz], [carrierHz, carrierHz + 1e9],
      [carrierHz, carrierHz - 1e12], [20e12, 20e12 + 1/256]]) {
      const input = { reference, fields: [{ ...source, carrierHz: from }] };
      const combined = ok(combineOpticalFields(input, targetHz));
      const coefficients = combined.fields[0].lines;
      const intensity = ok(opticalBeatSpectrum(combined)).lines;
      assert.deepEqual(intensity.map(l => l.frequencyHz), [-expectedBeatHz, 0, expectedBeatHz]);
      assert.equal(ok(opticalMeanPower(combined)), 2);
      assert.equal(intensity[1].amplitude.re, 2);
      for (const timeS of [0, 1/16, .113, 16, 32]) {
        const e = sampleFourier(coefficients, timeS), i = sampleFourier(intensity, timeS);
        const conjugated = sampleFourier(conjugateLines(coefficients), timeS);
        close(conjugated.re, e.re); close(conjugated.im, -e.im);
        close(i.re, e.re**2 + e.im**2); close(i.im, 0);
        close(i.re, 2 + 2*Math.cos(2*Math.PI*((expectedBeatHz*timeS) % 1)));
      }
    }
  }
});

test('cos⁴ modulated optical field converges with order and solve bandwidth; null uses absolute error', () => {
  // cos⁴(π f t) = 3/8 + (1/2)cos(2π f t) + (1/8)cos(4π f t).
  const f = 1e6;
  const terms = sidebandField([1/16,1/4,3/8,1/4,1/16].map((c,i)=>({...line((i-2)*f,c),order:i-2})));
  const limits = {maxOrder:1,maxAbsOffsetHz:f,maxLines:5,absoluteErrorPowerW:1e-12};
  const small = ok(limitOpticalSidebands(terms,limits,0));
  assert.equal(small.convergence,'target-not-met'); close(small.discardedPowerW,1/128);
  assert.deepEqual(small.droppedOrders,[-2,2]);
  const narrow = ok(limitOpticalSidebands(terms,{...limits,maxOrder:2},0));
  assert.equal(narrow.bandwidthDropped,2);
  const wide = {...limits,maxOrder:2,maxAbsOffsetHz:2*f};
  const complete = ok(limitOpticalSidebands(terms,wide,0));
  assert.equal(complete.convergence,'converged'); close(complete.discardedPowerW,0);
  for (const t of [0,1/(4*f),1/(2*f)]) close(sampleFourier(complete.lines,t).re,Math.cos(Math.PI*f*t)**4);
  assert.equal(ok(limitOpticalSidebands(terms,wide)).convergence,'unknown-tail');
  const capped = ok(limitOpticalSidebands(terms,{...wide,maxLines:1},0));
  assert.equal(capped.lineLimitDropped,4); assert.equal(capped.convergence,'target-not-met');
  close(capped.discardedPowerW,17/128);
  const cancelOrders = [{...line(f,3),order:4},{...line(f,-3),order:-3}];
  const cancelled = ok(limitOpticalSidebands(sidebandField(cancelOrders),limits,0));
  close(cancelled.discardedPowerW,0); assert.deepEqual(cancelled.droppedOrders,[-3,4]);
  const outside = field([line(100*f,1),line(101*f,2)]);
  const inDisplay = ok(opticalBeatSpectrum({fields:[outside],reference})).lines.filter(l=>Math.abs(l.frequencyHz)<=f);
  assert.deepEqual(inDisplay.map(l=>l.amplitude.re),[2,5,2]);
});

test('optical limiting preserves the mode and reports its coherent residual at its carrier', () => {
  for (const [from, f1, f2] of [[193e12,-1000000.0078125,-1000000.009],
    [20e12 + 1/256,1000000.003,1000000.006]]) {
    const terms = [{...line(f1,1),order:1},{...line(f2,-1),order:1}];
    const mode = sidebandField(terms,from);
    const signal = {reference,fields:[mode]};
    const limits = {maxOrder:10,maxAbsOffsetHz:1e8,maxLines:100,absoluteErrorPowerW:0};
    const full = ok(limitOpticalSidebands(mode,limits,0));
    const originalPower = ok(opticalMeanPower(signal));
    assert.equal(originalPower,2);
    const roundtrip: OpticalField = JSON.parse(JSON.stringify(full));
    assert.equal(roundtrip.carrierHz,from); assert.equal(roundtrip.coherenceId,'laser');
    assert.equal(roundtrip.frequencyBasis,'optical-grid'); assert.equal(roundtrip.polarization,'x');
    const kept = {reference,fields:[roundtrip]};
    assert.equal(full.lines.length,2); assert.equal(full.discardedPowerW,0); assert.equal(full.errorBoundW,0);
    assert.deepEqual(mergeLines(roundtrip.lines),full.lines);
    assert.deepEqual(shiftLines(roundtrip.lines,0),full.lines);
    assert.deepEqual(convolveLines(roundtrip.lines,[line(0,1)]),full.lines);
    assert.equal(ok(opticalMeanPower(kept)),originalPower);
    const beat = ok(opticalBeatSpectrum(signal)), keptBeat = ok(opticalBeatSpectrum(kept));
    assert.deepEqual(keptBeat,beat);
    assert.deepEqual(beat.lines.map(l=>[l.frequencyHz,l.amplitude.re]),[[-1/64,-1],[0,2],[1/64,-1]]);
    for (const cut of [{maxOrder:0},{maxAbsOffsetHz:0},{maxLines:0}]) {
      const dropped = ok(limitOpticalSidebands(mode,{...limits,...cut},0));
      assert.equal(dropped.lines.length,0); assert.equal(dropped.discardedPowerW,originalPower);
      assert.equal(dropped.errorBoundW,originalPower); assert.equal(dropped.convergence,'target-not-met');
    }
    const partial = ok(limitOpticalSidebands(mode,{...limits,maxLines:1},0));
    assert.equal(partial.lineLimitDropped,1); assert.equal(partial.discardedPowerW,1);
    assert.equal(ok(opticalMeanPower({reference,fields:[partial]})),1);
    const taggedAgain = {...roundtrip,lines:roundtrip.lines.map(l=>({...l,order:0}))};
    assert.deepEqual(ok(limitOpticalSidebands(taggedAgain,limits,0)).lines,full.lines);
    const rebased = ok(combineOpticalFields(signal,from - 1e9)).fields[0];
    const shiftedMode = {...rebased, lines:rebased.lines.map(l=>({...l,order:0}))};
    const rechecked = ok(limitOpticalSidebands(shiftedMode,{...limits,maxAbsOffsetHz:2e9},0));
    assert.deepEqual(rechecked.lines,rebased.lines);
    assert.deepEqual(ok(opticalBeatSpectrum({reference,fields:[rechecked]})),beat);

    // One order cut and one bandwidth cut remove opposite contributions in the same physical bin.
    const mixed = sidebandField([...terms,{...line(f2,1),order:2}],from);
    const edge = (Math.abs(full.lines[0].frequencyHz) + Math.abs(full.lines[1].frequencyHz)) / 2;
    const residual = ok(limitOpticalSidebands(mixed,{...limits,maxOrder:1,maxAbsOffsetHz:edge},0));
    assert.deepEqual(residual.droppedOrders,[2]); assert.equal(residual.bandwidthDropped,1);
    assert.equal(residual.discardedPowerW,0); assert.equal(residual.convergence,'converged');
    assert.deepEqual(ok(opticalBeatSpectrum({reference,fields:[residual]})),
      ok(opticalBeatSpectrum({reference,fields:[mixed]})));
  }
});
