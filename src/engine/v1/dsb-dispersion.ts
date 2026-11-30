import { resolveOpticalChannel } from '../../model/v1/channels';
import type { NamedLink } from '../../model/v1/topology';
import type { AnalysisModel } from './analysis-model';
import { addGain, budgetValue, logZero, unavailable, type BudgetMetric } from './budget-metric';
import { createConversionPathBudget } from './conversion-budget';
import { resolveEmpiricalValue } from './empirical-value';
import { createPathResolver } from './path-resolver';
import { isRfFrequency } from './rf-budget';
import { simulationConstants, type SimulationFailureStatus } from './simulation-physics';

const zeroDispersion = '累计色散为零，没有有限的衰落零点。';

/** D in ps/(nm·km) times L in km gives ps/nm. This is 1e-3 s/m per ps/nm. */
export function dsbResponse(accumulatedPsPerNm: number, wavelengthNm: number, frequencyGHz?: number) {
  if (!Number.isFinite(accumulatedPsPerNm) || !Number.isFinite(wavelengthNm) || wavelengthNm <= 0) {
    const reason = '需要有限的累计色散和正的有限波长（nm）。';
    const failure = Number.isFinite(accumulatedPsPerNm) ? 'outside-domain' : 'numerical-failure';
    const invalid = unavailable('ratio', reason, failure);
    return { firstNull: unavailable('GHz', reason, failure), amplitude: invalid, power: invalid };
  }
  // The nm-to-m and Hz-to-GHz scale factors cancel in the analytic first null.
  const rootSI = Math.sqrt(Math.abs(accumulatedPsPerNm)) * Math.sqrt(1e-3);
  const nullGHz = accumulatedPsPerNm === 0 ? undefined : Math.sqrt(simulationConstants.speedOfLightMPerS / 2) / rootSI / wavelengthNm;
  const firstNull = nullGHz === undefined ? unavailable('GHz', zeroDispersion, 'outside-domain') :
    nullGHz === 0 ? unavailable('GHz', '零点频率超出数值范围。', 'numerical-failure') : budgetValue('GHz', nullGHz);
  let amplitude: BudgetMetric<'ratio'>;
  if (frequencyGHz === undefined) amplitude = unavailable('ratio', '请选择 RF 分析频率。', 'missing');
  else if (!Number.isFinite(frequencyGHz) || frequencyGHz < 0) amplitude = unavailable('ratio', 'RF 频率须为非负有限值。', 'outside-domain');
  else if (accumulatedPsPerNm === 0 || frequencyGHz === 0) amplitude = budgetValue('ratio', 1);
  else if (firstNull.availability === 'unavailable')
    amplitude = unavailable('ratio', '色散零点超出数值范围。', 'numerical-failure');
  else {
    const halfTurns = (frequencyGHz / firstNull.value) ** 2;
    const order = Math.round(halfTurns);
    // Identify analytically generated odd half-turns without flattening neighboring samples.
    if (!Number.isSafeInteger(order)) amplitude = unavailable('ratio', '色散相位超出数值精度。', 'numerical-failure');
    else if (order % 2 === 1 && (frequencyGHz === Math.sqrt(order) * firstNull.value
      || Math.abs(halfTurns - order) <= Math.min(1e-12, 4 * Number.EPSILON * order))) amplitude = budgetValue('ratio', 0);
    else amplitude = budgetValue('ratio', Math.cos((halfTurns % 4) * Math.PI / 2));
  }
  const power = amplitude.availability === 'available' ? budgetValue('ratio', amplitude.value ** 2) : amplitude;
  return { firstNull, amplitude, power };
}

type ReadMetric = (id: string) => BudgetMetric;
const rejected = (reason: string, failure: SimulationFailureStatus): ReadMetric =>
  () => unavailable('ratio', reason, failure);

export const prepareDsbDispersion: AnalysisModel['prepare'] = (project, excitation, settings) => {
  const resolver = createPathResolver(project);
  const conversionBudget = createConversionPathBudget(resolver.graph, { workingPointOutsideBand: true });
  const instances = new Map(resolver.graph.instances.map(i => [JSON.stringify(i.instancePath), i]));
  const sources = excitation.opticalSources?.map(s => ({ ...s.endpoint, channelId: s.channelId }));
  const cache = new Map<string, ReadMetric>();

  function prepareLink(link: NamedLink): ReadMetric {
    const path = resolver.resolveNamedLink(link, { opticalSources: sources });
    if (path.status !== 'resolved') return rejected(path.reason,
      path.status === 'unreachable' || path.status === 'invalid_reference' || path.status === 'incomplete' ? 'missing' : 'unsupported');
    const { trace } = path;
    const [modulator, detector] = trace.conversions;
    if (trace.steps[0].port.definition.type !== 'RF' || trace.steps.at(-1)?.port.definition.type !== 'RF'
      || trace.conversions.length !== 2 || (modulator.kind !== 'eo' && modulator.kind !== 'dml') || detector.kind !== 'oe')
      return rejected('DSB IM-DD 需要一段从 RF 调制输入经光纤到直接探测器 RF 输出的链路。', 'unsupported');
    if (modulator.kind === 'eo' && !trace.supplies.some(s => s.edgeIndex === modulator.edgeIndex && s.status === 'resolved'))
      return rejected('缺少调制器供光路径。', 'missing');
    let accumulated = 0;
    let hasFiber = false;
    for (const edge of trace.edges.slice(modulator.edgeIndex + 1, detector.edgeIndex)) {
      const { source } = edge;
      if (source.kind === 'connection' || source.kind === 'cableCore' || source.kind === 'portMapping') continue;
      if (source.kind !== 'transfer' || source.transfer.kind !== 'optical' ||
        (edge.channels.kind === 'preserve' && edge.channels.channelIds?.length))
        return rejected('该光段包含选频、波长转换或其他未支持的传输，不能使用无光域滤波的 DSB 模型。', 'unsupported');
      const fiber = source.transfer.fiber;
      if (!fiber) continue;
      hasFiber = true;
      const location = JSON.stringify(edge.from.ref.instancePath);
      const instance = instances.get(location);
      const length = resolveEmpiricalValue('km', fiber.lengthKm, {}, instance);
      const dispersion = resolveEmpiricalValue('ps/(nm·km)', fiber.dispersion, {}, instance);
      if (length.availability === 'unavailable') return rejected(location + ' 光纤长度：' + length.reason, length.failure ?? 'missing');
      if (dispersion.availability === 'unavailable') return rejected(location + ' 色散系数：' + dispersion.reason, dispersion.failure ?? 'missing');
      accumulated += length.value * dispersion.value;
    }
    if (!hasFiber) return rejected('调制器与探测器之间缺少已声明长度和色散的光纤段。', 'missing');
    const channels = trace.steps[detector.edgeIndex].channelIds;
    const wavelength = settings.customWavelengthNm ?? (channels?.length === 1 ? resolveOpticalChannel(channels[0])?.wavelengthNm : undefined);
    if (wavelength === undefined) return rejected('无法确定唯一载波波长，请选择光通道或显式填写自定义仿真波长。', 'missing');
    const response = dsbResponse(accumulated, wavelength, settings.frequencyGHz);
    const budget = excitation.inputPowerDbm !== undefined && settings.frequencyGHz !== undefined
      ? conversionBudget(path, { ...excitation, frequencyGHz: settings.frequencyGHz }) : undefined;
    const segment = budget?.segments[0];
    if (segment?.extrapolated)
      return rejected('当前驱动超出小信号工作范围。', 'outside-domain');
    if (segment?.modulationDepth.availability === 'unavailable')
      return rejected('无法确认小信号工作点：' + segment.modulationDepth.reason, segment.modulationDepth.failure ?? 'missing');
    return id => {
      if (id === 'dsb-first-null') return response.firstNull;
      if (id === 'dsb-amplitude') return response.amplitude;
      if (id === 'dsb-power') return response.power;
      if (response.amplitude.availability === 'unavailable') return response.amplitude;
      if (!budget) return unavailable('dB', '链路增益需要显式 RF 输入功率及频率。', 'missing');
      if (!isRfFrequency(settings.frequencyGHz!)) return unavailable('dB', '基础链路增益适用于 0–67 GHz。', 'outside-domain');
      const h = Math.abs(response.amplitude.value);
      return addGain(budget.gainDb, h === 0 ? logZero('dB') : budgetValue('dB', 20 * Math.log10(h)));
    };
  }
  return (id, target) => {
    if (target.kind !== 'link') return unavailable('ratio', 'DSB 色散分析需要命名 RF 链路。', 'unsupported');
    const link = project.namedLinks?.find(l => l.id === target.linkId);
    if (!link) return unavailable('ratio', '目标链路已不存在。', 'missing');
    if (target.endpoint && (target.endpoint.portId !== link.to?.portId ||
      JSON.stringify(target.endpoint.instancePath) !== JSON.stringify(link.to.instancePath)))
      return unavailable('ratio', '请选择此 RF 链路的终点。', 'unsupported');
    let read = cache.get(link.id);
    if (!read) { read = prepareLink(link); cache.set(link.id, read); }
    return read(id);
  };
};
