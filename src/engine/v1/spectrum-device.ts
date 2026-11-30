import { coherentDevices } from './coherent-devices';
import { modulatorModels } from './complex-modulator';
import { receiverDevices, type DetectorReading } from './receiver-spectrum';
import type { SteadyWaveform, WaveformBand } from './rf-waveform';
import type { EndpointRef, InstancePath } from '../../model/v1/types';
import type { describeAnalysisParameter } from './analysis-parameters';
import type { ResolvedInstance } from './hierarchy';
import { opticalMeanPower, rfStatistics, type OpticalSignal, type RfSignal } from './signal-spectrum';
import type { SimulationFailureStatus } from './simulation-physics';

export type DeviceSignal = ({ type: 'OPTICAL' } & OpticalSignal) | ({ type: 'RF' } & RfSignal);
export type SignalType = DeviceSignal['type'];
export type SpectrumPort = { id: string; type: SignalType } & (
  | { role: 'out' }
  | { role: 'in'; optionalZero?: DeviceSignal }
);
export type EffectiveSpectrumParameter = NonNullable<ReturnType<typeof describeAnalysisParameter>>;
export type DeviceEvaluation = {
  instance: ResolvedInstance;
  parameters: readonly EffectiveSpectrumParameter[];
  inputs: ReadonlyMap<string, DeviceSignal>;
  connectedInputs?: ReadonlySet<string>;
  reportDrive?: (drive: RfDrivePower) => void;
  sources: ReadonlyMap<string, DeviceSignal>;
  diagnose?: (portId: string, reason: string) => void;
  recordDetection?: (portId: string, reading: DetectorReading) => void;
};
export type SpectrumDeviceModel = {
  id: string; version: string; internalFeedback?: 'analytic';
  matches(instance: ResolvedInstance, sources: ReadonlyMap<string,DeviceSignal>): boolean;
  ports(instance: ResolvedInstance): readonly SpectrumPort[];
  evaluate(context: DeviceEvaluation): ReadonlyMap<string, DeviceSignal>;
};
export type SourceSignal = { endpoint: EndpointRef; signal: DeviceSignal };
export const spectrumCatalogVersion = 'device-spectrum/6';
export const explicitSpectrumSource: SpectrumDeviceModel = {
  id:'explicit-output-source', version:'1',
  matches: ({definition}, sources) => sources.size > 0 &&
    definition.ports.filter(p=>p.type === 'OPTICAL' || p.type === 'RF').every(p=>p.direction === 'out'),
  ports: ({definition}) => definition.ports.flatMap(p=>p.type === 'OPTICAL' || p.type === 'RF'
    ? [{id:p.id,type:p.type,role:'out' as const}] : []),
  evaluate: ({sources}) => sources,
};
/** The worker and in-process engine use the same versioned, statically bundled models. */
export const spectrumDeviceModels: readonly SpectrumDeviceModel[] = [explicitSpectrumSource, ...coherentDevices, ...modulatorModels, ...receiverDevices];
export type SpectrumLimits = { maxInstances: number; maxPorts: number; maxWires: number; maxLines: number; maxRunMs: number };
export const defaultSpectrumLimits: SpectrumLimits = {
  maxInstances: 20_000, maxPorts: 100_000, maxWires: 200_000, maxLines: 100_000, maxRunMs: 30_000,
};
export type SpectrumRequest = {
  sources: readonly SourceSignal[]; observations: readonly EndpointRef[]; limits?: Partial<SpectrumLimits>;
  waveform?: WaveformBand;
};
export function spectrumLimits(request: SpectrumRequest): SpectrumLimits {
  const limits = { ...defaultSpectrumLimits, ...request.limits };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw Error(`频谱资源限制 ${key} 须为正安全整数。`);
  }
  if (limits.maxRunMs > 2_147_483_647) throw Error('Worker 超时超过定时器范围。');
  if (request.sources.length + request.observations.length > limits.maxPorts) throw Error('激励与观察数超过端口预算。');
  let sourceLines = 0;
  for (const {signal} of request.sources) {
    sourceLines += signalSize(signal);
    if (sourceLines > limits.maxLines) throw Error('激励谱线数超过预算。');
  }
  return limits;
}
export type SpectrumDiagnostic = { status: SimulationFailureStatus; instancePath: InstancePath; portId?: string; reason: string };
export type RfDrivePower = { ports: {id:string; impedanceOhm:number; powerW:number}[]; totalPowerW:number };
export type DeviceLog = { instancePath: InstancePath; modelId?: string; modelVersion?: string; status: 'computed' | 'failed'; rfDrive?:RfDrivePower };
export type SpectrumProgress = { completed: number; total: number; device: DeviceLog };
export type SpectrumRun = {
  diagnostics: SpectrumDiagnostic[]; devices: DeviceLog[];
  detections?: { endpoint: EndpointRef; reading: DetectorReading }[];
  observations: { endpoint: EndpointRef; signal: DeviceSignal; detection?: DetectorReading; waveform?: SteadyWaveform;
    rfPower?: Extract<ReturnType<typeof rfStatistics>,{status:'ok'}>['value'] }[];
};

export function signalSize(signal: DeviceSignal): number {
  return signal.type === 'OPTICAL' ? (signal.fields ?? []).reduce((n, f) => n + f.lines.length, 0) : (signal.lines?.length ?? 0);
}
export function signalProblem(signal: DeviceSignal, type: SignalType) {
  if (signal.type !== type) return { status: 'outside-domain' as const, reason: '模型或激励返回的信号类型与端口不符。' };
  const result = signal.type === 'OPTICAL' ? opticalMeanPower(signal) : rfStatistics(signal);
  if (result.status !== 'ok') return { status: result.status === 'log-zero' ? 'numerical-failure' as const : result.status,
    reason: 'reason' in result ? result.reason : '频谱数据无效。' };
}
