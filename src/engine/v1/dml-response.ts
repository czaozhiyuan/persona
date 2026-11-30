import { budgetValue, logZero, unavailable } from './budget-metric';
import type { BudgetMetric } from './budget-metric';

/** The measured slope refers to the loaded 50-ohm port and the optical output reference plane. */
export function dmlEmission(slope: BudgetMetric<'W/V'>, rfInput: BudgetMetric<'dBm'>, mean: BudgetMetric<'dBm'>) {
  const inputPeak = rfInput.availability === 'unavailable' ? unavailable('V', rfInput.reason, rfInput.failure)
    : budgetValue('V', Math.sqrt(100 * 10 ** ((rfInput.value - 30) / 10)));
  const opticalPeak = slope.availability === 'unavailable' ? unavailable('W', `直调系数 K：${slope.reason}`, slope.failure)
    : inputPeak.availability === 'unavailable' ? unavailable('W', inputPeak.reason, inputPeak.failure)
    : budgetValue('W', slope.value * inputPeak.value);
  const modulationDepth = opticalPeak.availability === 'unavailable' ? unavailable('ratio', opticalPeak.reason, opticalPeak.failure)
    : mean.availability === 'unavailable' ? unavailable('ratio', `无法判断小信号范围，平均光功率 P0：${mean.reason}`, mean.failure)
    : mean.value === -Infinity ? unavailable('ratio', '平均光功率为零，归一化调制深度无定义。', 'outside-domain')
    : budgetValue('ratio', opticalPeak.value / 10 ** ((mean.value - 30) / 10));
  return { slope, inputPeak, mean, opticalPeak, modulationDepth };
}

export function dmlReception(emission: ReturnType<typeof dmlEmission>, pathGain: BudgetMetric<'dB'>, response: BudgetMetric<'V/W'>) {
  const { slope, opticalPeak } = emission;
  const receivedPeak = opticalPeak.availability === 'unavailable' ? opticalPeak
    : pathGain.availability === 'unavailable' ? unavailable('W', pathGain.reason, pathGain.failure)
    : budgetValue('W', opticalPeak.value * 10 ** (pathGain.value / 10));
  const gain = slope.availability === 'unavailable' ? unavailable('dB', `直调系数 K：${slope.reason}`, slope.failure)
    : loadedOpticalGain(slope, pathGain, response);
  return { receivedPeak, gain };
}

/** Equal RF input and output loads cancel from the voltage-to-power gain ratio. */
export function loadedOpticalGain(slope: BudgetMetric<'W/V'>, pathGain: BudgetMetric<'dB'>, response: BudgetMetric<'V/W'>) {
  return slope.availability === 'unavailable' ? unavailable('dB', slope.reason, slope.failure)
    : pathGain.availability === 'unavailable' ? pathGain
    : response.availability === 'unavailable' ? unavailable('dB', `光电转换：${response.reason}`, response.failure)
    : slope.value === 0 || response.value === 0 || pathGain.value === -Infinity ? logZero('dB')
    : budgetValue('dB', 20 * Math.log10(Math.abs(slope.value)) + 2 * pathGain.value + 20 * Math.log10(Math.abs(response.value)));
}
