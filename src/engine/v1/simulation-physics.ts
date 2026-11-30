import type { NumericUnit } from '../../model/v1/parameters';

export const simulationConstants = {
  boltzmannJPerK: 1.380649e-23,
  elementaryChargeC: 1.602176634e-19,
  speedOfLightMPerS: 299792458,
  noiseReferenceTemperatureK: 290,
} as const;

export type SimulationUnit = NumericUnit | 'Vrms' | 'Vpk' | 'Vpp' | 'Hz' | 'W/Hz' | 'A²/Hz'
  | 'dBm/Hz' | 'dBc/Hz' | '√W' | 'dB·Hz^(2/3)';

export type SimulationReference = { plane: string; impedanceOhm?: number; powerBasis?: 'per-tone' | 'total' };
export type RfReference = Required<SimulationReference>;
type VoltageUnit = 'Vrms' | 'Vpk' | 'Vpp';
export type SimulationFailureStatus = 'missing' | 'unsupported' | 'outside-domain' | 'numerical-failure';
type Metadata<U extends SimulationUnit> = { unit: U; reference: SimulationReference; method: string };

type SimulationState =
  | { status: 'ok'; value: number }
  | { status: 'log-zero' }
  | { status: SimulationFailureStatus; reason: string };
export type PhaseContribution = { plane: string; method: string; inputPowerDbm?: number; nfDb?: number } & SimulationState;
export type SimulationResult<U extends SimulationUnit = SimulationUnit> = Metadata<U> & SimulationState & { phaseContributions?: readonly PhaseContribution[] };

function result<U extends SimulationUnit>(meta: Metadata<U>, state: SimulationState): SimulationResult<U> {
  const { impedanceOhm, ...plane } = meta.reference;
  if (impedanceOhm !== undefined && !Number.isFinite(impedanceOhm)) {
    return { ...meta, reference: plane, status: 'numerical-failure', reason: '参考阻抗不是有限数值。' };
  }
  if (impedanceOhm !== undefined && impedanceOhm <= 0) {
    return { ...meta, status: 'outside-domain', reason: '参考阻抗须为正。' };
  }
  return { ...meta, ...state };
}

export function simulationFailure<U extends SimulationUnit>(meta: Metadata<U>, status: SimulationFailureStatus, reason: string): SimulationResult<U> {
  return result(meta, { status, reason });
}

export function simulationValue<U extends SimulationUnit>(meta: Metadata<U>, value: number): SimulationResult<U> {
  return Number.isFinite(value) ? result(meta, { status: 'ok', value })
    : simulationFailure(meta, 'numerical-failure', '计算结果不是有限数值。');
}

export type LogConvention = 'watts-to-dBm' | 'power-ratio' | 'amplitude-ratio' | 'W/Hz-to-dBm/Hz' | 'relative-PSD-to-dBc/Hz';
const logarithms = {
  'watts-to-dBm': { unit: 'dBm', multiplier: 10, offset: 30 },
  'power-ratio': { unit: 'dB', multiplier: 10, offset: 0 },
  'amplitude-ratio': { unit: 'dB', multiplier: 20, offset: 0 },
  'W/Hz-to-dBm/Hz': { unit: 'dBm/Hz', multiplier: 10, offset: 30 },
  'relative-PSD-to-dBc/Hz': { unit: 'dBc/Hz', multiplier: 10, offset: 0 },
} as const;

export function logarithmicValue(value: number | undefined, convention: LogConvention, reference: SimulationReference): SimulationResult {
  const { unit, multiplier, offset } = logarithms[convention];
  const meta = { unit, reference, method: convention };
  if (value === undefined) return simulationFailure(meta, 'missing', '缺少线性量。');
  if (!Number.isFinite(value)) return simulationFailure(meta, 'numerical-failure', '线性量不是有限数值。');
  if (value < 0) return simulationFailure(meta, 'outside-domain', '对数换算要求非负的功率或幅度。');
  return value === 0 ? result(meta, { status: 'log-zero' }) : simulationValue(meta, multiplier * Math.log10(value) + offset);
}

const voltsPerRms = { Vrms: 1, Vpk: Math.SQRT2, Vpp: 2 * Math.SQRT2 };

function loadedSine<U extends VoltageUnit | 'W'>(input: number | undefined, unit: U, reference: RfReference,
  method: string, calculate: (value: number, resistance: number) => number): SimulationResult<U> {
  const meta = { unit, reference, method };
  if (input === undefined) return simulationFailure(meta, 'missing', '缺少射频激励。');
  if (!Number.isFinite(input)) return simulationFailure(meta, 'numerical-failure', '输入不是有限数值。');
  if (input < 0) return simulationFailure(meta, 'outside-domain', '输入幅值或功率须非负。');
  return simulationValue(meta, calculate(input, reference.impedanceOhm));
}

/** Average power and voltage of one loaded sinusoid. For multiple tones call once per tone. */
export function loadedSineVoltage(powerW: number | undefined, unit: VoltageUnit, reference: RfReference) {
  return loadedSine(powerW, unit, reference, 'loaded-sine-average-power', (power, resistance) =>
    Math.sqrt(power) * Math.sqrt(resistance) * voltsPerRms[unit]);
}

export function loadedSinePower(voltage: number | undefined, unit: VoltageUnit, reference: RfReference) {
  return loadedSine(voltage, 'W', reference, `loaded-sine-from-${unit}`, (amplitude, resistance) =>
    (amplitude / voltsPerRms[unit] / Math.sqrt(resistance)) ** 2);
}

/** The real and imaginary field components are in sqrt(W) at the same optical plane. */
export function opticalFieldPower(real: number, imaginary: number, reference: SimulationReference): SimulationResult<'W'> {
  return simulationValue({ unit: 'W', reference, method: 'squared-field-magnitude' }, real ** 2 + imaginary ** 2);
}
