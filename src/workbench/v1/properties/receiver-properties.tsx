import { formatNumber } from '../format-number';
import { portDisplayName } from '../labels';
import { dmlMode } from '../../../engine/v1/modulator-working-point';
import { hasReceiverValue, loadedResponse, receiverMode } from '../../../engine/v1/receiver-response';
import type { Detector } from '../../../engine/v1/receiver-response';
import { resolveEmpiricalValue } from '../../../engine/v1/empirical-value';
import type { ResolvedInstance } from '../../../engine/v1/hierarchy';
import type { OpticalChannelId } from '../../../model/v1/channels';
import type { ReceiverMode } from '../../../model/v1/device';

export type ReceiverQuery = { frequencyGHz?: number; channelId?: OpticalChannelId };
const fields = ['responsivity', 'responseDb', 'loadedGain', 'darkCurrent', 'terminationK', 'addedNoisePsd', 'noiseTransimpedance'] as const;
type Field = typeof fields[number];

export function usesReceiverField(mode: ReceiverMode | undefined, field: Field) {
  if (!mode) return false;
  if (field === 'terminationK') return mode === 'parallel50';
  if (field === 'noiseTransimpedance') return mode === 'active50';
  return mode === 'active50' ? field !== 'responseDb' : field !== 'loadedGain';
}

export function receiverParameterVisible(instance: ResolvedInstance, parameterId: string) {
  const definition = instance.definition;
  if (definition.kind !== 'component') return true;
  const references = (value: unknown) => typeof value === 'object' && value !== null
    && 'parameterId' in value && value.parameterId === parameterId;
  let inactive = false;
  for (const transfer of definition.transfers ?? []) {
    if (transfer.kind === 'dml') {
      const mode = dmlMode(transfer.mode, instance);
      if (references(transfer.mode)) return true;
      const measured = [transfer.modulationSlope, definition.ports.find(p => p.id === transfer.toPortId)?.opticalEmitter?.powerDbm];
      const current = [transfer.biasCurrent, transfer.thresholdCurrent, transfer.slopeEfficiency];
      if (mode && (mode === 'measured' ? measured : current).some(references) || (mode === 'current' && references(transfer.currentDrive))) return true;
      if ([...measured, ...current, transfer.currentDrive].some(references)) inactive = true;
      continue;
    }
    if (transfer.kind !== 'oe') {
      if (Object.values(transfer).some(references)) return true;
      continue;
    }
    const mode = receiverMode(transfer.receiver, instance);
    for (const field of fields) {
      if (!references(transfer[field])) continue;
      const externalCurrentNoise = field === 'darkCurrent' || field === 'noiseTransimpedance';
      if (usesReceiverField(mode, field) && (!externalCurrentNoise || mode !== 'active50' || transfer.activeNoiseCoverage === 'electronics')) return true;
      inactive = true;
    }
  }
  return !inactive || !!definition.switchStates?.some(state => state.routes.some(route => references(route.gainDb)));
}

export function ReceiverPreview({ pd, instance, query, showPorts }: {
  pd: Detector; instance: ResolvedInstance; query: ReceiverQuery; showPorts: boolean;
}) {
  const mode = receiverMode(pd.receiver, instance);
  const portName = (id: string) => portDisplayName(instance.definition.ports.find(port => port.id === id)!, false, instance.definition.ports);
  const ports = showPorts && <span>{portName(pd.fromPortId)} → {portName(pd.toPortId)} · </span>;
  if (!mode) return <p className="v1-property-effective">{ports}先选择接收结构。</p>;
  const active = mode === 'active50';
  const rho = resolveEmpiricalValue('A/W', pd.responsivity, query, instance);
  const gain = loadedResponse(pd, instance, rho, query.frequencyGHz);
  return <section className="v1-receiver-preview">
    <h3>{ports}{active ? '加载转换增益 C(f)' : '有效加载转换增益（自动计算）'}</h3>
    <p>{gain.availability === 'available' ? <strong>{formatNumber(gain.value)} V/W</strong>
      : active && !hasReceiverValue(pd.loadedGain, instance) ? '请填写加载转换增益 C(f)（V/W）。' : gain.reason}</p>
    {(query.channelId || query.frequencyGHz !== undefined) && <p>当前查询 · {[query.channelId,
      query.frequencyGHz !== undefined && `${formatNumber(query.frequencyGHz)} GHz`].filter(Boolean).join(' · ')}</p>}
    {active ? <p>RF 预算必填外接 50 Ω 的加载转换增益。响应度可选，仅用于平均光电流。</p> : <>
      <p>R_eff = {mode === 'parallel50' ? '50 Ω ∥ 50 Ω = 25 Ω' : '50 Ω'}。C(f) = ρ(λ) × R_eff × 10^(H_PD(f)/20)。</p>
      {!hasReceiverValue(pd.responseDb, instance) && <p>未设置无源频响，按 0 dB 假定平坦。</p>}
    </>}
  </section>;
}
