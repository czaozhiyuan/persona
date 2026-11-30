import type { PhaseInput, PhasePoint, PhaseSettings } from '../../model/v1/analysis';
import type { EndpointRef } from '../../model/v1/types';
import type { AnalysisModel } from './analysis-model';
import { budgetValue, logZero, unavailable, type BudgetMetric } from './budget-metric';
import { createLinkBudget } from './link-budget';
import { cascadeNoise, sourceThermalPsd } from './link-noise';
import type { PathTrace } from './path-resolver';
import { signalPortKey } from './signal-graph';
import type { PhaseContribution, SimulationFailureStatus } from './simulation-physics';

const fail = (reason: string, status: SimulationFailureStatus = 'missing') => unavailable('dBc/Hz', reason, status);
const zero = () => logZero('dBc/Hz');
const level = (db: number) => budgetValue('dBc/Hz', db);
const dbPerNeper = 10 / Math.LN10;
const thermalDb = 10 * Math.log10(sourceThermalPsd * 1000 / 2);
export const phaseDomains = { independent: '同频、独立、小信号、相位传递为 1', correlated: '相关噪声，缺少互谱',
  multiple: '多源相位关系未建模', conversion: '倍频或频率转换未建模', nonlinear: '大信号或 AM-PM 转换未建模' };

export function phaseStagePlanes(trace: PathTrace) {
  const stages: { input: EndpointRef; output: EndpointRef; edgeIndex: number; optical: boolean }[] = [];
  for (const [edgeIndex, edge] of trace.edges.entries()) {
    if (edge.source.kind !== 'transfer') continue;
    const kind = edge.source.transfer.kind;
    if (kind === 'rf') stages.push({ input: edge.from.ref, output: edge.to.ref, edgeIndex, optical: false });
    if (kind === 'eo' || kind === 'dml') {
      const end = trace.conversions.find(s => s.edgeIndex > edgeIndex);
      if (end?.kind === 'oe') stages.push({ input: edge.from.ref, output: trace.edges[end.edgeIndex].to.ref, edgeIndex, optical: true });
    }
  }
  return stages;
}
export const phaseStageKey = (s: { input: EndpointRef; output: EndpointRef }) =>
  JSON.stringify([signalPortKey(s.input), signalPortKey(s.output)]);

function measured(points: readonly PhasePoint[] = [], offset: number) {
  if (!points.length || points.some(p => p.offsetHz === undefined || p.dbcHz === undefined)) return fail('请填写实测频偏和 SSB PM。');
  let previous: PhasePoint | undefined;
  for (const p of points) {
    if (!Number.isFinite(p.dbcHz) || !Number.isFinite(p.offsetHz) || p.offsetHz! <= (previous?.offsetHz ?? 0))
      return fail('实测频偏须为严格递增的正数，相噪须为有限值。', 'outside-domain');
    previous = p;
  }
  const right = points.findIndex(p => p.offsetHz! >= offset);
  if (right < 0 || offset < points[0].offsetHz!) return fail('频偏超出实测相噪范围。', 'outside-domain');
  const b = points[right];
  if (b.offsetHz === offset) return level(b.dbcHz!);
  const a = points[right - 1];
  const span = Math.log(b.offsetHz!) - Math.log(a.offsetHz!);
  const t = span === 0 ? (offset - a.offsetHz!) / (b.offsetHz! - a.offsetHz!) : (Math.log(offset) - Math.log(a.offsetHz!)) / span;
  return level((1 - t) * a.dbcHz! + t * b.dbcHz!);
}

function addLevels(a: BudgetMetric, b: BudgetMetric) {
  if (a.availability === 'unavailable') return a;
  if (b.availability === 'unavailable') return b;
  if (a.value === -Infinity) return b;
  if (b.value === -Infinity) return a;
  const hi = Math.max(a.value, b.value);
  return level(hi + dbPerNeper * Math.log1p(Math.exp((Math.min(a.value, b.value) - hi) / dbPerNeper)));
}

function localTerm(input: PhaseInput, offset: number, pin: BudgetMetric<'dBm'>, nf?: BudgetMetric<'dB'>): BudgetMetric {
  if (input.kind === 'measured') return measured(input.points, offset);
  if (input.kind === 'ideal') return zero();
  if (input.kind === 'unknown') return fail('未提供该参考面的相噪模型。');
  if (pin.availability === 'unavailable') return pin;
  if (!Number.isFinite(pin.value)) return fail('该参考面没有有限载波功率。', 'outside-domain');
  if (input.kind === 'thermal') return level(thermalDb - pin.value);
  if (!nf) return fail('缺少该级 NF。');
  if (nf.availability === 'unavailable') return nf;
  if (nf.value < 0) return fail('NF 小于零。', 'outside-domain');
  if (nf.value === 0) return zero();
  return level(thermalDb - pin.value + nf.value + dbPerNeper * Math.log(-Math.expm1(-nf.value / dbPerNeper)));
}
const label = (ref: EndpointRef) => ref.instancePath.join('/') + ':' + ref.portId;
const methods = { unknown: '模型缺失', measured: '实测 SSB PM', ideal: '显式理想零噪声',
  thermal: '290 K 标准源白 PM', white: 'NF 新增白 PM 估计（等分 AM/PM）' };
function contribution(plane: string, method: string, r: BudgetMetric, pin?: BudgetMetric, nf?: BudgetMetric): PhaseContribution {
  const meta = { plane, method, inputPowerDbm: pin?.availability === 'available' ? pin.value : undefined,
    nfDb: nf?.availability === 'available' ? nf.value : undefined };
  if (r.availability === 'unavailable') return { ...meta, status: r.failure ?? 'missing', reason: r.reason };
  return r.value === -Infinity ? { ...meta, status: 'log-zero' } : { ...meta, status: 'ok', value: r.value };
}

export const defaultPhase: PhaseSettings = { domain: 'independent', source: { kind: 'unknown' }, stages: [] };
type ReadPhase = (id: string) => BudgetMetric & { phaseContributions?: PhaseContribution[] };
export const preparePhaseNoise: AnalysisModel['prepare'] = (project, excitation, settings) => {
  const calculator = createLinkBudget(project);
  const cache = new Map<string, ReadPhase>();
  function prepare(linkId: string): ReadPhase {
    const link = project.namedLinks?.find(l => l.id === linkId), cfg = settings.phaseNoise ?? defaultPhase;
    if (!link?.from || !link.to) return () => fail('缺少完整命名 RF 链路。');
    const { frequencyGHz, offsetHz } = settings;
    if (frequencyGHz === undefined || offsetHz === undefined) return () => fail('请设置 RF 载频和频偏。');
    if (!Number.isFinite(offsetHz) || offsetHz <= 0 || frequencyGHz <= 0) return () => fail('频偏和 RF 载频须为正数。', 'outside-domain');
    if (cfg.domain !== 'independent') return () => fail(phaseDomains[cfg.domain], 'unsupported');
    const path = calculator.resolveNamedLink(link, excitation);
    if (path.status !== 'resolved') return () => fail(path.reason, 'unsupported');
    if (path.trace.edges.some(e => e.channels.kind === 'convert' || e.source.kind === 'darkParallelPaths'))
      return () => fail('频率转换或合路相位关系未建模。', 'unsupported');
    const point = calculator.calculatePath(path, { ...excitation, frequencyGHz });
    if (point.kind === 'unresolved') return () => fail(point.pathIssue.reason, point.pathIssue.status === 'invalid_frequency' ? 'outside-domain' : 'unsupported');
    const overdrive = point.kind === 'rf' ? point.stages.some(s => s.rating?.status === 'above_max')
      : point.rfStages.some(s => s.rating?.status === 'above_max') || point.segments.some(s => s.inputRating?.status === 'above_max');
    const hasDrive = excitation.inputPowerDbm !== undefined;
    if (hasDrive && overdrive) return () => fail('载波超出器件额定输入范围。', 'outside-domain');
    if (point.kind === 'conversion') {
      if (!point.segments.length || point.diagnostics.some(d => d.code === 'incomplete_conversion')) return () => fail('需要完整的同频 RF 输入输出转换段。', 'unsupported');
      const correlation = point.noise?.limits.find(l => l.failure === 'unsupported');
      if (correlation) return () => fail(correlation.reason, correlation.failure);
      if (hasDrive && point.segments.some(s => s.extrapolated)) return () => fail('调制超出小信号范围。', 'outside-domain');
    }
    if (point.gainDb.availability === 'available' && point.gainDb.value === -Infinity) return () => fail('加载输出无载波。', 'outside-domain');
    const stages = phaseStagePlanes(path.trace);
    if (cfg.measuredTotal !== undefined) {
      const total = measured(cfg.measuredTotal, offsetHz);
      return id => id === 'phase-total' ? { ...total, phaseContributions: [contribution(label(link.to!), '实测输出总 SSB PM', total)] }
        : fail('实测总相噪无法分解为独立分项。', 'unsupported');
    }
    const pin = excitation.inputPowerDbm === undefined ? unavailable('dBm', '缺少加载输入载波功率。') : budgetValue('dBm', excitation.inputPowerDbm);
    const source = localTerm(cfg.source, offsetHz, pin);
    const terms = [contribution(label(link.from), methods[cfg.source.kind], source, pin)];
    let blocked: BudgetMetric | undefined;
    const bindings = new Map(cfg.stages.map(s => [phaseStageKey(s), s.noise]));
    if (bindings.size !== cfg.stages.length) blocked = fail('同一器件参考面有多个相噪输入。', 'unsupported');
    else if (cfg.stages.some(s => !stages.some(t => phaseStageKey(s) === phaseStageKey(t))))
      blocked = fail('器件参考面已不属于当前链路，请重新选择。');
    if (blocked) return id => ({ ...(id === 'phase-source' ? source : blocked), phaseContributions: terms });
    let added: BudgetMetric = zero(), whiteOnly = cfg.source.kind === 'thermal';
    let compression: string | undefined;
    for (const s of stages) {
      if (hasDrive && !s.optical && !compression) {
        const lower = point.distortion?.stages.find(t => signalPortKey(t.input) === signalPortKey(s.input) &&
          signalPortKey(t.output) === signalPortKey(s.output));
        if (lower?.limit) compression = label(s.input) + ' · ' + lower.limit;
      }
      const input = bindings.get(phaseStageKey(s)) ?? { kind: 'unknown' };
      const rf = point.kind === 'conversion' ? point.rfStages.find(r => r.edgeIndex === s.edgeIndex) : undefined;
      const segment = point.kind === 'conversion' ? point.segments.find(r => r.eoEdgeIndex === s.edgeIndex) : undefined;
      const carrier = !hasDrive ? pin : point.kind === 'rf' ? point.stages[s.edgeIndex].powerDbm :
        point.rfPorts.find(r => signalPortKey(r.endpoint) === signalPortKey(s.input))?.powerDbm ?? unavailable('dBm', '缺少该器件的加载输入载波。');
      const nf = input.kind !== 'white' ? undefined : point.kind === 'rf' ? point.stages[s.edgeIndex+1].incoming?.device?.nfDb :
        segment ? cascadeNoise([segment.noiseStage], s.input, s.output).nfDb : rf?.nfDb;
      let r = localTerm(input, offsetHz, carrier, nf);
      if (segment && input.kind === 'white' && carrier.availability === 'available') {
        const limit = segment.noiseStage.limit;
        if (limit) r = fail(limit.reason, limit.failure);
        else if (!cfg.opticalWhiteProjection) r = fail('光电加性噪声含强度噪声，须明确选择等分 AM/PM 投影近似。', 'unsupported');
      }
      if (compression && input.kind === 'white') r = fail(compression, 'outside-domain');
      terms.push(contribution(label(s.input) + ' → ' + label(s.output), methods[input.kind], r, carrier, nf));
      added = addLevels(added, r);
      whiteOnly &&= input.kind === 'white' || input.kind === 'ideal';
    }
    const total = addLevels(source, added);
    return id => {
      if (compression && id !== 'phase-source') return { ...fail(compression + ' 无法按单位相位传递合成整链输出。', 'outside-domain'), phaseContributions: terms };
      let result = id === 'phase-source' ? source : id === 'phase-added' ? added : total;
      if (id === 'phase-am-pm') result = !whiteOnly ? fail('总 AM+PM 需要标准热噪声源和各级白噪声模型。', 'unsupported')
        : total.availability === 'available' ? budgetValue('dB/Hz', total.value + 10 * Math.log10(2)) : total;
      return { ...result, phaseContributions: terms };
    };
  }
  return (id, target) => {
    if (target.kind !== 'link') return fail('请选择命名 RF 链路。', 'unsupported');
    if (target.endpoint) {
      const link = project.namedLinks?.find(l => l.id === target.linkId);
      const plane = id === 'phase-source' ? link?.from : link?.to;
      if (!plane || signalPortKey(plane) !== signalPortKey(target.endpoint))
        return fail(id === 'phase-source' ? '请选择命名链路的 RF 输入参考面。' : '请选择命名链路的 RF 输出参考面。', 'unsupported');
    }
    let read = cache.get(target.linkId);
    if (!read) { read = prepare(target.linkId); cache.set(target.linkId, read); }
    return read(id);
  };
};
