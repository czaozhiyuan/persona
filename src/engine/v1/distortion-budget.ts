import type { SimulationUnit, SimulationFailureStatus } from './simulation-physics';
import type { EndpointRef } from '../../model/v1/types';
import type { BudgetMetric } from './budget-metric';
import { budgetValue, unavailable } from './budget-metric';
import { resolveEmpiricalValue } from './empirical-value';
import type { ResolvedInstance } from './hierarchy';
import type { PathTrace } from './path-resolver';
import { mzmBias } from './modulator-working-point';
import { receiverMode } from './receiver-response';
import type { RfBudget, RfBudgetInput } from './rf-budget';
import type { ConversionBudget } from './conversion-budget';

const resistance = 50;
const densityUnit = 'dB·Hz^(2/3)' as const;
export const distortionMethod =
  '等幅双音，每音输入截点；标量弱非线性、三阶项同向叠加，1/IIP3 = Σ(G前/IIP3级)，线性 W，不计 IM3 相消';

function root1dB() {
  const target = 10 ** (-1 / 20);
  let lo = 0,
    hi = 1;
  for (let i = 0; i < 54; i++) {
    const m = (hi + lo) / 2;
    // 2 J1(m)/m on the first lobe: sum (-m²/4)^k / (k! (k+1)!).
    let ratio = 1,
      term = 1;
    for (let k = 1; k <= 12; k++) {
      term *= (-m * m) / (4 * k * (k + 1));
      ratio += term;
    }
    if (ratio > target) lo = m;
    else hi = m;
  }
  return (lo + hi) / 2;
}
export const mzm1dBDepth = root1dB();

type Dbm = BudgetMetric<'dBm'>;
type DistortionStage = {
  input: EndpointRef;
  output: EndpointRef;
  gain: BudgetMetric<'dB'>;
  iip3: Dbm | 'ideal';
  p1: Dbm;
  legacyP1?: Dbm;
  limit?: string;
};
type Problem = { reason: string; failure?: SimulationFailureStatus };
const blocked = <U extends SimulationUnit>(unit: U, p: Problem) => unavailable(unit, p.reason, p.failure);
function dbm(watts: number) {
  return budgetValue('dBm', 30 + 10 * Math.log10(watts));
}

export function mzmDistortion(vPi: BudgetMetric<'V'>, bias: BudgetMetric<'deg'>) {
  function invalid(problem: Problem) {
    const value = blocked('dBm', problem);
    return { iip3: value, p1: value, legacyP1: undefined };
  }
  if (vPi.availability === 'unavailable') return invalid(vPi);
  if (bias.availability === 'unavailable') return invalid(bias);
  if (vPi.value <= 0) return invalid({ reason: 'Vπ 必须大于零。', failure: 'outside-domain' });
  if (bias.value % 180 === 0)
    return invalid({ reason: '最大/最小偏置的基波线性项为零，基波失真指标不适用。', failure: 'unsupported' });
  const volts = vPi.value / Math.PI;
  return {
    iip3: dbm((4 * volts ** 2) / resistance),
    p1: dbm((volts * mzm1dBDepth) ** 2 / (2 * resistance)),
    legacyP1: budgetValue('dBm', -0.4 + 20 * Math.log10(vPi.value)),
  };
}

export function cascadeIntercept(stages: readonly Pick<DistortionStage, 'gain' | 'iip3' | 'limit'>[]): Dbm {
  let gain = 1,
    reciprocal = 0;
  for (const stage of stages) {
    if (stage.limit) return unavailable('dBm', stage.limit, 'outside-domain');
    if (stage.iip3 !== 'ideal') {
      if (stage.iip3.availability === 'unavailable') return blocked('dBm', stage.iip3);
      const watts = 10 ** ((stage.iip3.value - 30) / 10);
      if (!(watts > 0 && Number.isFinite(watts)))
        return unavailable('dBm', '截点的线性功率超出数值范围。', 'numerical-failure');
      const contribution = gain / watts;
      if (!(contribution > 0 && Number.isFinite(contribution)))
        return unavailable('dBm', '折算三阶贡献超出数值范围。', 'numerical-failure');
      reciprocal += contribution;
    }
    if (stage.gain.availability === 'unavailable') {
      return blocked('dBm', stage.gain);
    } else if (stage.gain.value === -Infinity) {
      return unavailable('dBm', '该级的基波功率增益为零，链路输出没有可外推的基波。', 'unsupported');
    } else {
      gain *= 10 ** (stage.gain.value / 10);
      if (!(gain > 0 && Number.isFinite(gain)))
        return unavailable('dBm', '线性增益超出数值范围。', 'numerical-failure');
    }
  }
  if (!stages.length) return unavailable('dBm', '路径中没有已声明的失真级。', 'missing');
  return reciprocal === 0
    ? unavailable('dBm', '全部级为显式理想三阶线性模型，IIP3 为 ∞，无有限截点。', 'unsupported')
    : dbm(1 / reciprocal);
}

export function sfdr(iip3: Dbm, inputPsd: BudgetMetric<'W/Hz'> | undefined, bandwidth?: number) {
  let density: BudgetMetric<typeof densityUnit>;
  if (iip3.availability === 'unavailable') density = blocked(densityUnit, iip3);
  else if (!inputPsd) density = unavailable(densityUnit, '缺少输入折算总噪声 PSD。');
  else if (inputPsd.availability === 'unavailable') density = blocked(densityUnit, inputPsd);
  else if (inputPsd.value <= 0) density = unavailable(densityUnit, 'SFDR 需要正的输入噪声 PSD。', 'outside-domain');
  else density = budgetValue(densityUnit, (2 / 3) * (iip3.value - (30 + 10 * Math.log10(inputPsd.value))));
  const inBand =
    density.availability === 'unavailable'
      ? blocked('dB', density)
      : bandwidth === undefined
        ? unavailable('dB', '请指定等效噪声带宽。')
        : !(bandwidth > 0 && Number.isFinite(bandwidth))
          ? unavailable('dB', '等效噪声带宽必须为正的有限数。', 'outside-domain')
          : budgetValue('dB', density.value - (2 / 3) * 10 * Math.log10(bandwidth));
  return { density, inBand };
}

export function distortionBudget(
  trace: PathTrace,
  budget: RfBudget | ConversionBudget,
  conditions: RfBudgetInput,
  lookup: (ref: EndpointRef) => ResolvedInstance | undefined,
  pathProblem?: string,
) {
  const stages: DistortionStage[] = [];
  let unsupported = pathProblem;
  const same = (a: EndpointRef, b: EndpointRef) =>
    a.portId === b.portId && JSON.stringify(a.instancePath) === JSON.stringify(b.instancePath);
  for (const [i, edge] of trace.edges.entries()) {
    if (edge.source.kind !== 'transfer') continue;
    const t = edge.source.transfer,
      input = edge.from.ref,
      output = edge.to.ref,
      instance = lookup(input);
    if (t.kind === 'rf') {
      const gain = resolveEmpiricalValue('dB', t.gainDb, conditions, instance);
      const p1 = resolveEmpiricalValue('dBm', t.inputP1Dbm, conditions, instance);
      const iip3 = t.iip3Dbm === 'ideal' ? 'ideal' : resolveEmpiricalValue('dBm', t.iip3Dbm, conditions, instance);
      const port = 'segments' in budget ? budget.rfPorts.find((s) => same(s.endpoint, input)) : budget.stages[i];
      const rating =
        'segments' in budget ? budget.rfStages.find((s) => s.edgeIndex === i)?.rating : budget.stages[i]?.rating;
      const compressed =
        p1.availability === 'available' &&
        port?.powerDbm.availability === 'available' &&
        port.powerDbm.value >= p1.value;
      const limit = compressed || rating?.status === 'above_max' ? 'RF 输入达到压缩点或超过额定范围。' : undefined;
      stages.push({ input, output, gain, p1, iip3, limit });
    } else if ((t.kind === 'eo' || t.kind === 'dml') && 'segments' in budget) {
      const segment = budget.segments.find((s) => s.eoEdgeIndex === i);
      const local = t.kind === 'dml'
        ? { iip3: resolveEmpiricalValue('dBm', t.iip3Dbm, conditions, instance),
            p1: resolveEmpiricalValue('dBm', t.inputP1Dbm, conditions, instance) }
        : mzmDistortion(resolveEmpiricalValue('V', t.vPi, conditions, instance), mzmBias(t, instance).bias);
      if (!segment) {
        unsupported = '需要完整调制器 → 线性直接探测器转换段。';
        stages.push({
          input,
          output,
          gain: unavailable('dB', unsupported, 'unsupported'),
          ...local,
        });
        continue;
      }
      const oe = trace.edges[segment.oeEdgeIndex];
      const receiver = oe.source.kind === 'transfer' && oe.source.transfer;
      const mode = receiver && receiver.kind === 'oe' && receiverMode(receiver.receiver, lookup(oe.from.ref));
      if (mode !== 'external50' && mode !== 'parallel50') unsupported = '该接收器缺少无源加载的线性直接探测模型。';
      if (
        segment.optical?.stages.some((s) => {
          const incoming = s.incoming;
          if (!incoming) return false;
          const source = incoming.edge.source;
          if (source.kind === 'darkParallelPaths') return true;
          const route = source.kind === 'transfer' && source.transfer;
          return (
            (route &&
              (route.kind === 'wavelengthConversion' ||
                (route.kind === 'optical' &&
                  (route.noiseRole === 'active' || (!route.noiseRole && !route.insertionLossDb))))) ||
            (incoming.gainDb.availability === 'available' && incoming.gainDb.value > 0)
          );
        })
      )
        unsupported = '有源、变频或未声明线性损耗的光路径缺少失真模型。';
      const drive = budget.rfPorts.find((port) => same(port.endpoint, input))?.powerDbm;
      const compressed = t.kind === 'dml' && local.p1.availability === 'available' &&
        drive?.availability === 'available' && drive.value >= local.p1.value;
      const limit = compressed ? '直调激光器输入达到单音压缩点。' :
        segment.extrapolated ||
        segment.inputRating?.status === 'above_max' ||
        segment.optical?.stages.some((s) => s.rating?.status === 'above_max')
          ? '调制深度或输入额定已超出小信号工作范围。'
          : undefined;
      stages.push({
        input,
        output: oe.to.ref,
        gain: segment.gainDb,
        ...local,
        limit,
      });
    } else if (t.kind === 'wavelengthConversion')
      unsupported = '该转换类型缺少适用的基波失真模型。';
  }
  if (
    'diagnostics' in budget &&
    budget.diagnostics.some((d) => d.code === 'incomplete_conversion' || d.code === 'optical_supply')
  )
    unsupported = '射频转换段或供光路径不完整。';
  const iip3 = unsupported ? unavailable('dBm', unsupported, 'unsupported') : cascadeIntercept(stages);
  const total =
    iip3.availability === 'available' ? budgetValue('dBm', iip3.value + 10 * Math.log10(2)) : blocked('dBm', iip3);
  return { stages, iip3, total, ...sfdr(iip3, budget.noise?.inputPsd, conditions.noiseBandwidthHz) };
}
export type DistortionBudget = ReturnType<typeof distortionBudget>;
