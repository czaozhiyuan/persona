import type { DmlMode, Transfer } from '../../model/v1/device';
import type { SimulationFailureStatus } from './simulation-physics';
import type { OpticalChannelId } from '../../model/v1/channels';
import { budgetValue, logZero, unavailable, type BudgetMetric } from './budget-metric';
import { resolveEmpiricalValue } from './empirical-value';
import type { ResolvedInstance } from './hierarchy';

type Mzm = Extract<Transfer, { kind: 'eo' }>;
export type Dml = Extract<Transfer, { kind: 'dml' }>;

export function mzmBias(route: Mzm, instance?: ResolvedInstance) {
  const bias = route.biasDeg ? resolveEmpiricalValue('deg', route.biasDeg, {}, instance) : budgetValue('deg', 90);
  if (bias.availability === 'unavailable') return { bias, transmission: unavailable('dB', bias.reason, bias.failure), sine: 0, fraction: 0 };
  const angle = bias.value % 360, radians = angle * Math.PI / 180;
  const quadrature = Math.abs(angle) === 90 || Math.abs(angle) === 270;
  const fraction = Math.abs(angle) === 180 ? 0 : quadrature ? 0.5 : Math.cos(radians / 2) ** 2;
  const sine = angle % 180 === 0 ? 0 : Math.sin(radians);
  return { bias, fraction, sine, transmission: fraction === 0 ? logZero('dB') : budgetValue('dB', 10 * Math.log10(fraction)) };
}

export function mzmResponse(phase: ReturnType<typeof mzmBias>, vPi: BudgetMetric<'V'>, inputPeak: BudgetMetric<'V'>,
  maximumPowerDbm: BudgetMetric<'dBm'>) {
  const invalid = (reason: string, failure?: SimulationFailureStatus) => ({
    slope: unavailable('W/V', reason, failure), modulationDepth: unavailable('ratio', reason, failure), largeDrive: false,
  });
  if (phase.bias.availability === 'unavailable') return invalid('偏置相位：' + phase.bias.reason, phase.bias.failure);
  if (vPi.availability === 'unavailable') return invalid('RF Vπ：' + vPi.reason, vPi.failure);
  if (vPi.value <= 0) return invalid('RF Vπ 须大于零。', 'outside-domain');
  const derivativePerVolt = phase.sine === 0 ? 0 : -Math.PI * phase.sine / (2 * vPi.value);
  const slope = maximumPowerDbm.availability === 'unavailable' ? unavailable('W/V', maximumPowerDbm.reason, maximumPowerDbm.failure)
    : budgetValue('W/V', derivativePerVolt * 10 ** ((maximumPowerDbm.value - 30) / 10));
  const modulationDepth = phase.fraction === 0 ? unavailable('ratio', '消光点平均光功率为零，归一化调制深度无定义。', 'outside-domain')
    : inputPeak.availability === 'unavailable' ? unavailable('ratio', inputPeak.reason, inputPeak.failure)
    : budgetValue('ratio', Math.abs(derivativePerVolt) * inputPeak.value / phase.fraction);
  const largeDrive = inputPeak.availability === 'available' && Math.PI * inputPeak.value / vPi.value > 0.3;
  return { slope, modulationDepth, largeDrive };
}

export function dmlMode(mode: Dml['mode'], instance?: ResolvedInstance): DmlMode | undefined {
  if (mode === undefined) return 'measured';
  const value = typeof mode === 'object' ? instance?.parameters.get(mode.parameterId)?.value : mode;
  if (value === 'measured' || value === 'current' || value === 'direct50') return value;
}

export function dmlWorkingPoint(route: Dml, instance: ResolvedInstance | undefined, query: { frequencyGHz?: number; channelId?: OpticalChannelId }) {
  const mode = dmlMode(route.mode, instance);
  if (mode === 'measured') return { mode, mean: undefined, slope: resolveEmpiricalValue('W/V', route.modulationSlope, query, instance) };
  const bias = resolveEmpiricalValue('A', route.biasCurrent, {}, instance);
  const threshold = resolveEmpiricalValue('A', route.thresholdCurrent, {}, instance);
  const efficiency = resolveEmpiricalValue('W/A', route.slopeEfficiency, {}, instance);
  const failed = (reason: string, failure?: SimulationFailureStatus) =>
    ({ mode, mean: unavailable('dBm', reason, failure), slope: unavailable('W/V', reason, failure) });
  if (!mode) return failed(`DML 工作点模式未设置，请检查实例 ${JSON.stringify(instance?.instancePath)} 的模式参数。`, 'missing');
  if (bias.availability === 'unavailable') return failed('偏置电流 Ibias：' + bias.reason, bias.failure);
  if (threshold.availability === 'unavailable') return failed('阈值电流 Ith：' + threshold.reason, threshold.failure);
  if (bias.value <= threshold.value) return failed('Ibias ≤ Ith，工作点超出阈值以上的线性发光区。', 'outside-domain');
  if (efficiency.availability === 'unavailable') return failed('光功率斜率 S：' + efficiency.reason, efficiency.failure);
  const powerW = (bias.value - threshold.value) * efficiency.value;
  const mean = powerW === 0 ? logZero('dBm') : budgetValue('dBm', 10 * Math.log10(powerW) + 30);
  const drive = mode === 'direct50' ? budgetValue('A/V', 1 / 50) : resolveEmpiricalValue('A/V', route.currentDrive, query, instance);
  const slope = drive.availability === 'unavailable' ? unavailable('W/V', '驱动跨导 gIV：' + drive.reason, drive.failure)
    : budgetValue('W/V', efficiency.value * drive.value);
  return { mode, mean, slope };
}
