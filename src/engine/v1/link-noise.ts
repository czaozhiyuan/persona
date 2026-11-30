import type { EndpointRef } from '../../model/v1/types';
import type { NumericUnit } from '../../model/v1/parameters';
import { addGain, budgetValue, unavailable, type BudgetMetric } from './budget-metric';
import { simulationConstants, type SimulationFailureStatus } from './simulation-physics';

const { elementaryChargeC: q, boltzmannJPerK: kB, noiseReferenceTemperatureK: T0 } = simulationConstants;
export const sourceThermalPsd = kB * T0;
type Psd = BudgetMetric<'W/Hz'>;
type CurrentPsd = BudgetMetric<'A²/Hz'>;
export type NoiseTerm = {
  name: string; endpoint: EndpointRef; localPlane?: EndpointRef; psd: Psd; temperatureK?: number; currentPsd?: CurrentPsd;
  rinSource?: EndpointRef;
};
type NoiseLimit = { endpoint: EndpointRef; reason: string; failure: SimulationFailureStatus };
export type NoiseStage = { gainDb: BudgetMetric<'dB'>; terms: NoiseTerm[]; limit?: NoiseLimit };
type Contribution = NoiseTerm & { category: 'source' | 'dut' | 'receiver'; downstreamGainDb: BudgetMetric<'dB'>; outputPsd: Psd };
export type LinkNoise = {
  reference: EndpointRef; contributions: Contribution[]; limits: NoiseLimit[]; addedPsd: Psd; totalPsd: Psd; inputPsd: Psd;
  integratedPower?: BudgetMetric<'W'>; nfDb: BudgetMetric<'dB'>;
};

function useMetric<U extends NumericUnit>(unit: U, metric: BudgetMetric, fn: (n: number) => number): BudgetMetric<U> {
  return metric.availability === 'unavailable' ? unavailable(unit, metric.reason, metric.failure) : budgetValue(unit, fn(metric.value));
}

function product<U extends NumericUnit>(unit: U, a: BudgetMetric, b: BudgetMetric, fn: (x: number, y: number) => number): BudgetMetric<U> {
  return a.availability === 'unavailable' ? unavailable(unit, a.reason, a.failure) : useMetric(unit, b, y => fn(a.value, y));
}

export function photodetectorNoise(photo: BudgetMetric<'A'>, dark: BudgetMetric<'A'>, rinLinear: BudgetMetric<'ratio'>,
  transimpedance: BudgetMetric<'ohm'>) {
  const shot = product('A²/Hz', photo, dark, (light, leakage) => 2 * q * (light + leakage));
  const rin = product('A²/Hz', photo, rinLinear, (current, relativePsd) => relativePsd * current ** 2);
  const loaded = (currentPsd: CurrentPsd) => ({ currentPsd, psd: product('W/Hz', currentPsd, transimpedance, (s, z) => s * (z ** 2 / 50)) });
  return { shot: loaded(shot), rin: loaded(rin) };
}

export function thermalPsd(kelvin: BudgetMetric<'K'>): Psd {
  return useMetric('W/Hz', kelvin, temperature => kB * temperature);
}

export function rfNoiseStage(endpoint: EndpointRef, gainDb: BudgetMetric<'dB'>, nfDb: BudgetMetric<'dB'>): NoiseStage {
  const psd = product('W/Hz', nfDb, gainDb, (nf, gain) => sourceThermalPsd * Math.expm1(nf * Math.LN10 / 10) * 10 ** (gain / 10));
  return { gainDb, terms: [{ name: 'RF 级附加噪声', endpoint, psd }] };
}

export function integrateNoise(psd: Psd, bandwidthHz: number): BudgetMetric<'W'> {
  if (!Number.isFinite(bandwidthHz) || bandwidthHz <= 0) return unavailable('W', '等效噪声带宽须为有限正数。', 'outside-domain');
  return useMetric('W', psd, value => value * bandwidthHz);
}

/** Refer every local contribution to one loaded output. Downstream models remain observable when an upstream model is absent. */
export function cascadeNoise(stages: readonly NoiseStage[], input: EndpointRef, output: EndpointRef, bandwidthHz?: number,
  measurementPsd?: number): LinkNoise {
  let downstream = budgetValue('dB', 0);
  const contributions: Contribution[] = [];
  const propagated = (psd: Psd) => product('W/Hz', psd, downstream, (local, db) => local * 10 ** (db / 10));
  for (let i = stages.length - 1; i >= 0; i--) {
    const stage = stages[i];
    contributions.unshift(...stage.terms.map(t => ({ ...t, category: 'dut' as const, downstreamGainDb: downstream, outputPsd: propagated(t.psd) })));
    downstream = addGain(downstream, stage.gainDb);
  }
  const limits = stages.flatMap(stage => stage.limit ? [stage.limit] : []);
  const observedSources = new Set<string>();
  for (const { rinSource, outputPsd } of contributions) {
    if (!rinSource || (outputPsd.availability === 'available' && outputPsd.value === 0)) continue;
    const key = JSON.stringify([rinSource.instancePath, rinSource.portId]);
    if (observedSources.has(key)) {
      limits.push({ endpoint: rinSource, failure: 'unsupported', reason: '多段接收同一光源的 RIN，缺少相关噪声互谱。' });
      break;
    }
    observedSources.add(key);
  }
  let addedPsd = budgetValue('W/Hz', 0);
  for (const t of contributions) {
    if (t.outputPsd.availability === 'unavailable') {
      addedPsd = unavailable('W/Hz', `${t.name} · ${t.endpoint.instancePath.join('/')}/${t.endpoint.portId}：${t.outputPsd.reason}`, t.outputPsd.failure);
      break;
    }
    const value = t.outputPsd.value;
    addedPsd = useMetric('W/Hz', addedPsd, previous => previous + value);
  }
  if (limits.length) addedPsd = unavailable('W/Hz', limits[0].reason, limits[0].failure);
  const source = budgetValue('W/Hz', sourceThermalPsd);
  const outputSource = propagated(source);
  contributions.unshift({ category: 'source', name: '输入参考源 kBT0', endpoint: input, temperatureK: T0, psd: source, downstreamGainDb: downstream, outputPsd: outputSource });
  const measurement = measurementPsd === undefined ? unavailable('W/Hz', '外部测量负载及仪器噪声未指定。')
    : measurementPsd < 0 ? unavailable('W/Hz', '测量接收机 PSD 须非负。', 'outside-domain') : budgetValue('W/Hz', measurementPsd);
  contributions.push({ category: 'receiver', name: '外部测量接收机（排除）', endpoint: output, psd: measurement, downstreamGainDb: budgetValue('dB', 0), outputPsd: measurement });
  const totalPsd = product('W/Hz', addedPsd, outputSource, (a,b) => a + b);
  const zero = outputSource.availability === 'available' && outputSource.value === 0;
  const nfDb = zero ? unavailable('dB', '零小信号增益，NF 无定义。', 'outside-domain')
    : product('dB', addedPsd, outputSource, (added, source) => 10 / Math.LN10 * Math.log1p(added / source));
  const inputPsd = zero ? unavailable('W/Hz', '零小信号增益，不能输入折算。', 'outside-domain')
    : product('W/Hz', totalPsd, downstream, (total, gain) => total / 10 ** (gain / 10));
  return { reference: output, contributions, limits, addedPsd, totalPsd, inputPsd, nfDb,
    integratedPower: bandwidthHz === undefined ? undefined : integrateNoise(totalPsd, bandwidthHz) };
}
