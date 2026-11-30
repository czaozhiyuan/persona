import type { EndpointRef } from '../../model/v1/types';
import { budgetValue, unavailable, type BudgetMetric } from './budget-metric';
import { resolveEmpiricalValue } from './empirical-value';
import type { ResolvedInstance } from './hierarchy';
import { photodetectorNoise, thermalPsd, type NoiseTerm } from './link-noise';
import type { OpticalBudget } from './optical-budget';
import { passiveTransimpedance, receiverMode, type Detector } from './receiver-response';

type Lookup = (endpoint: EndpointRef) => ResolvedInstance | undefined;

function unsupportedOptics(optical: OpticalBudget): NoiseTerm[] {
  const terms: NoiseTerm[] = [];
  for (const { endpoint, incoming } of optical.stages) {
    if (!incoming) continue;
    const { edge, gainDb } = incoming, transfer = edge.source.kind === 'transfer' && edge.source.transfer;
    let reason: string | undefined;
    if (transfer && transfer.kind === 'wavelengthConversion') reason = '频率变换噪声未建模。';
    else if (edge.source.kind === 'darkParallelPaths' || (transfer && transfer.kind === 'splitter' && edge.to.ref.portId === transfer.fromPortId))
      reason = '合路或相关分支噪声超出单路径模型。';
    else if (transfer && transfer.kind === 'optical' && (transfer.noiseRole === 'active' || gainDb.availability === 'available' && gainDb.value > 0))
      reason = '有源光路的 ASE / 附加噪声未建模。';
    else if (transfer && transfer.kind === 'optical' && !transfer.insertionLossDb && !transfer.noiseRole)
      reason = '请声明该光路径的无源或有源噪声模型。';
    else if (edge.source.kind === 'switchRoute' && gainDb.availability === 'available' && gainDb.value > 0)
      reason = '有光增益的开关路径缺少附加噪声模型。';
    if (reason) terms.push({ name: '光路附加噪声', endpoint, psd: unavailable('W/Hz', reason, 'unsupported') });
  }
  return terms;
}

export function conversionNoise(pd: Detector, detector: ResolvedInstance | undefined, pdInput: EndpointRef,
  sourceFallback: EndpointRef, optical: OpticalBudget | undefined, photo: BudgetMetric<'A'>, frequencyGHz: number, lookup: Lookup): NoiseTerm[] {
  const query = { frequencyGHz }, mode = receiverMode(pd.receiver, detector);
  const endpoint = { ...pdInput, portId: pd.toPortId };
  const terms = optical ? unsupportedOptics(optical) : [{
    name: '光路径', endpoint: sourceFallback, psd: unavailable('W/Hz', '缺少完整的单路径光路。'),
  }];
  const added = resolveEmpiricalValue('W/Hz', pd.addedNoisePsd, query, detector);
  if (!mode) return [...terms, { name: '接收结构', endpoint, psd: unavailable('W/Hz', '接收结构未声明。') }];
  if (mode === 'active50' && !pd.activeNoiseCoverage) {
    return [...terms, { name: '有源接收器', endpoint, psd: unavailable('W/Hz', '请声明加载输出附加 PSD 包含哪些噪声。') }];
  }
  const emitter = optical?.stages[0]?.endpoint ?? sourceFallback;
  const origin = lookup(emitter);
  const rinDeclaration = origin?.definition.ports.find(p => p.id === emitter.portId)?.opticalEmitter?.rinDbHz;
  const rinSource = rinDeclaration === 'ideal' ? undefined : emitter;
  const complete = mode === 'active50' && pd.activeNoiseCoverage === 'complete';
  terms.push({ name: complete ? '有源接收器总附加噪声（含 shot/RIN/内部热噪声）'
    : mode === 'active50' ? '接收电子学附加噪声（含内部热噪声）' : '显式接收器附加噪声', endpoint, psd: added,
    rinSource: complete ? rinSource : undefined });
  if (complete) return terms;
  const rinDb = rinDeclaration === 'ideal' ? undefined : resolveEmpiricalValue('dB/Hz', rinDeclaration, query, origin);
  const rin = rinDb?.availability === 'unavailable' ? unavailable('ratio', '发光端 RIN：' + rinDb.reason, rinDb.failure)
    : budgetValue('ratio', rinDb ? 10 ** (rinDb.value / 10) : 0);
  const dark = resolveEmpiricalValue('A', pd.darkCurrent, {}, detector);
  const z = mode === 'active50' ? resolveEmpiricalValue('ohm', pd.noiseTransimpedance, query, detector)
    : passiveTransimpedance(pd, detector, frequencyGHz);
  const { shot, rin: laserNoise } = photodetectorNoise(photo, dark, rin, z);
  terms.push({ name: '散粒噪声（光电流 + 暗电流）', endpoint, ...shot }, { name: '光源 RIN', endpoint: emitter, rinSource, localPlane: endpoint, ...laserNoise });
  if (mode === 'parallel50') {
    const temperature = resolveEmpiricalValue('K', pd.terminationK, {}, detector);
    terms.push({ name: '内部 50 Ω 终端热噪声', endpoint, psd: thermalPsd(temperature),
      temperatureK: temperature.availability === 'available' ? temperature.value : undefined });
  }
  return terms;
}
