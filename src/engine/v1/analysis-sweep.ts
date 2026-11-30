import type { AnalysisConfiguration, ParameterBinding, PointOverride } from '../../model/v1/analysis';
import { freezeData } from '../../model/v1/freeze-data';
import type { OpticalSource } from '../../model/v1/topology';
import type { EndpointRef, Project } from '../../model/v1/types';
import type { ProjectStore } from '../../state/v1/project-store';
import { analysisModels, observationMetadata, opticalSourceProblem, solveAnalysisPoint } from './analysis-model';
import { analysisInputs, analysisPointSnapshot } from './analysis-parameters';
import { createSpectrumJobs, type SpectrumWorkerFactory } from '../../state/v1/spectrum-jobs';
import { portAnalysisId, portRequest } from './port-observation';
import { fieldAnalysisId, fieldRequest } from './field-reading';
import type { SpectrumRun } from './spectrum-device';
import { resolveHierarchy } from './hierarchy';
import { simulationFailure } from './simulation-physics';
import { maxSweepReadings, sweepValues, type SweepSampling } from './sweep-sampling';

export const sweepExcitations = {
  offsetHz: { name: '频偏 Δf', unit: 'Hz' },
  frequencyGHz: { name: '频率', unit: 'GHz' },
  inputPowerDbm: { name: 'RF 输入功率', unit: 'dBm' },
  opticalPowerDbm: { name: '光源功率', unit: 'dBm' },
} as const;
export type SweepAxis =
  | { kind: 'parameter'; binding: ParameterBinding }
  | { kind: 'excitation'; id: 'frequencyGHz' | 'inputPowerDbm' | 'offsetHz' }
  | { kind: 'excitation'; id: 'opticalPowerDbm'; endpoint: EndpointRef; channelId?: OpticalSource['channelId'] };
export type SweepDimension = { axis: SweepAxis; sampling: SweepSampling };
export type SweepDefinition = SweepDimension & { analysis: AnalysisConfiguration; second?: SweepDimension };
type SweepPoint = ReturnType<typeof solveAnalysisPoint> & { x: number; y?: number };
export const maxGridPoints = 4096;

export function sweepGrid(definition: SweepDefinition) {
  const xs = sweepValues(definition.sampling);
  const ys = definition.second && sweepValues(definition.second.sampling);
  const total = xs.length * (ys?.length ?? 1);
  if (ys) {
    if (total > maxGridPoints) throw new Error(`二维扫描共 ${xs.length} × ${ys.length} = ${total} 个格点，上限为 ${maxGridPoints}。`);
    if (new Set(xs).size !== xs.length || new Set(ys).size !== ys.length)
      throw new Error('二维扫描每个轴上的坐标须唯一，请调整重复采样值。');
  }
  return { xs, ys, total };
}
type SweepStatus = 'running' | 'complete' | 'cancelled' | 'failed' | 'stale';
type Progress = { taskId: number; completed: number; total: number };
const samePath = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameBinding = (a: ParameterBinding, b: ParameterBinding) => a.parameterId === b.parameterId && samePath(a.instancePath, b.instancePath);

/** A previously unset parent starts driving its declared mappings as soon as the first overlay is applied. */
function affectedBindings(project: Project, origin: ParameterBinding) {
  const hierarchy = resolveHierarchy(project);
  const affected = [origin];
  for (const binding of affected) {
    const def = hierarchy.resolveInstance(binding.instancePath)?.definition;
    if (def?.kind !== 'module') continue;
    for (const mapping of def.parameterMappings ?? []) {
      if (binding.parameterId === mapping.parameterId)
        affected.push({ instancePath: [...binding.instancePath, mapping.target.instanceId], parameterId: mapping.target.parameterId });
    }
  }
  return affected;
}

export function prepareSweep(project: Project, { analysis, axis, second }: SweepDefinition) {
  const model = analysisModels.find(m => m.id === analysis.modelId && m.version === analysis.modelVersion);
  if (!model) throw new Error('未知扫描模型或版本：' + analysis.modelId + '/' + analysis.modelVersion);
  const metrics = analysis.observations.map(o => {
    const metadata = model.results.find(r => r.id === o.metricId);
    if (!metadata) throw new Error('扫描指标未注册：' + o.metricId);
    if (second && metadata.shape !== 'scalar') throw new Error('二维热力图需要标量指标。');
    return observationMetadata(model, metadata, o.target);
  });
  const parameters = model.parameters(project);
  const find = (b: ParameterBinding) => parameters.find(p => sameBinding(p.binding, b));
  function resolveAxis(axis: SweepAxis) {
    let effective: ParameterBinding | undefined;
    let affected: ParameterBinding[] = [];
    let opticalIndex = -1;
    let emitterBinding: ParameterBinding | undefined;
    let unit: string;
    if (axis.kind === 'parameter') {
      const requested = find(axis.binding);
      if (!requested) throw new Error('扫描参数不存在：' + JSON.stringify(axis.binding));
      const owner = find(requested.origin);
      if (!owner?.scannable || owner.parameter.kind !== 'numeric')
        throw new Error('参数的实际来源未开放标量扫描：' + JSON.stringify(requested.origin));
      effective = owner.binding;
      unit = owner.parameter.unit;
      affected = affectedBindings(project, effective);
    } else {
      if (model!.id===portAnalysisId) throw new Error('端口观察扫描须选择器件或模块参数。');
      if (model!.id===fieldAnalysisId && axis.id!=='frequencyGHz')
        throw new Error('复光场激励由接线器件提供，请选择该器件的实际参数。');
      const metadata = sweepExcitations[axis.id];
      if (!metadata) throw new Error('分析激励未注册。');
      if (axis.id === 'offsetHz' && model!.id !== 'ssb-phase') throw new Error('频偏扫描需要 SSB 相噪模型。');
      unit = metadata.unit;
      if (axis.id === 'opticalPowerDbm') {
        const matches = (analysis.excitation?.opticalSources ?? []).flatMap((s, i) =>
          s.endpoint.portId === axis.endpoint.portId && samePath(s.endpoint.instancePath, axis.endpoint.instancePath)
            && s.channelId === axis.channelId ? [i] : []);
        if (matches.length !== 1) throw new Error('光功率扫描需要按端口和通道唯一定位已配置的光源。');
        opticalIndex = matches[0];
        const hierarchy = resolveHierarchy(project);
        const emitter = hierarchy.resolveInstance(axis.endpoint.instancePath)?.definition.ports
          .find(p => p.id === axis.endpoint.portId)?.opticalEmitter?.powerDbm;
        if (emitter?.kind === 'parameter')
          emitterBinding = { instancePath: axis.endpoint.instancePath, parameterId: emitter.parameterId };
        const problem = opticalSourceProblem(hierarchy, axis);
        if (problem) throw new Error(problem.reason);
      }
    }
    return { axis, unit, effective, affected, opticalIndex, emitterBinding };
  }
  const horizontal = resolveAxis(axis);
  const vertical = second && resolveAxis(second.axis);
  const dimensions = vertical ? [horizontal, vertical] : [horizontal];
  if (vertical) {
    const sameSource = horizontal.effective && vertical.effective
      ? horizontal.affected.some(b => sameBinding(b, vertical.effective!))
        || vertical.affected.some(b => sameBinding(b, horizontal.effective!))
      : axis.kind === 'excitation' && vertical.axis.kind === 'excitation'
        && axis.id === vertical.axis.id && horizontal.opticalIndex === vertical.opticalIndex;
    const shadowsEmitter = (a: typeof horizontal, b: typeof horizontal) =>
      b.emitterBinding && a.affected.some(ref => sameBinding(ref, b.emitterBinding!));
    if (sameSource || shadowsEmitter(horizontal, vertical) || shadowsEmitter(vertical, horizontal)) throw new Error('X 与 Y 的实际控制来源冲突：' + JSON.stringify(horizontal.effective ?? axis)
      + ' / ' + JSON.stringify(vertical.effective ?? vertical.axis));
  }
  const scanParameters = analysis.scanParameters?.map(binding => {
    const match = dimensions.find(d => d.axis.kind === 'parameter' && sameBinding(d.axis.binding, binding));
    return match?.effective ?? binding;
  });
  for (const binding of scanParameters ?? [])
    if (!find(binding)?.scannable) throw new Error('扫描配置含无法直接控制的参数：' + JSON.stringify(binding));
  const config = { ...analysis, scanParameters };
  function pointInputs(x: number, y?: number) {
    let pointConfig = config;
    const overrides: PointOverride[] = [];
    for (const [index, dimension] of dimensions.entries()) {
      const value = index === 0 ? x : y!;
      const { axis, effective, opticalIndex } = dimension;
      if (effective) overrides.push({ binding: effective, value: { kind: 'fixed', value } });
      else if (axis.kind === 'excitation') {
        if (axis.id === 'frequencyGHz') pointConfig = { ...pointConfig, frequencyGHz: value };
        else if (axis.id === 'offsetHz') pointConfig = { ...pointConfig, offsetHz: value };
        else if (axis.id === 'inputPowerDbm') pointConfig = { ...pointConfig, excitation: { ...pointConfig.excitation, inputPowerDbm: value } };
        else pointConfig = { ...pointConfig, excitation: { ...pointConfig.excitation,
          opticalSources: pointConfig.excitation!.opticalSources!.map((s, i) => i === opticalIndex ? { ...s, powerDbm: value } : s) } };
      }
    }
    return {pointConfig,overrides};
  }
  function evaluate(x: number, y?: number, fieldRun?: SpectrumRun): SweepPoint {
    const {pointConfig,overrides}=pointInputs(x,y);
    const point = solveAnalysisPoint(project, pointConfig, overrides,fieldRun);
    if (!point.results.length && point.diagnostics.length) {
      const { status, reason } = point.diagnostics[0];
      point.results = analysis.observations.map((observation, i) => ({ observation, result: simulationFailure(metrics[i], status, reason) }));
    }
    return { x, ...(y !== undefined && { y }), ...point };
  }
  return { control: freezeData(horizontal), secondControl: vertical && freezeData(vertical), evaluate, pointInputs };
}

/** This adapter only reads immutable project snapshots. Selection changes do not invalidate a task. */
export function createAnalysisSweepRunner(store: Pick<ProjectStore, 'getSnapshot' | 'subscribe'>, makeFieldWorker?: SpectrumWorkerFactory) {
  let project = store.getSnapshot().project;
  let revision = 0, serial = 0;
  let disposed = false;
  let current: ReturnType<typeof start> | undefined;
  let invalidate: (() => void) | undefined;
  const unsubscribe = store.subscribe(() => {
    const next = store.getSnapshot().project;
    if (next === project) return;
    project = next;
    revision++;
    invalidate?.();
  });
  function start(definition: SweepDefinition, onProgress?: (progress: Progress) => void) {
    if (disposed) throw new Error('扫描会话已结束。');
    const grid = freezeData(sweepGrid(definition));
    const { xs, ys, total } = grid;
    if (ys && definition.analysis.observations.length !== 1) throw new Error('二维扫描须选择一个标量指标。');
    if (!definition.analysis.observations.length) throw new Error('请至少选择一个扫描指标。');
    if (total * definition.analysis.observations.length > maxSweepReadings)
      throw new Error(`采样点数与指标数的乘积最多为 ${maxSweepReadings}。`);
    const input = freezeData({ project: analysisInputs(project), definition: structuredClone(definition), revision });
    const { control, secondControl, evaluate, pointInputs } = prepareSweep(input.project, input.definition);
    invalidate?.();
    const taskId = ++serial;
    const points: SweepPoint[] = [];
    let status: SweepStatus = 'running';
    let failure: string | undefined;
    let fieldSnapshot: Project=input.project;
    const portSweep = definition.analysis.modelId === portAnalysisId;
    const jobs = makeFieldWorker && (portSweep || definition.analysis.modelId===fieldAnalysisId)
      ? createSpectrumJobs(()=>fieldSnapshot,makeFieldWorker) : undefined;
    invalidate = () => { status = 'stale'; jobs?.cancel(); };
    async function run() {
      try {
        let i = 0;
        while (i < total && status === 'running') {
          // Yield to host input between bounded time slices, including before the first solve.
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          const started = performance.now();
          while (i < total && status === 'running') {
            const x=xs[i % xs.length], y=ys?.[Math.floor(i / xs.length)];
            let fieldRun: SpectrumRun | undefined;
            if (jobs) {
              const {pointConfig,overrides}=pointInputs(x,y);
              const point=analysisPointSnapshot(input.project,overrides);
              if (!point.diagnostics.length) {
                fieldSnapshot=point.snapshot;
                const reply=await jobs.run(portSweep ? portRequest(pointConfig) : fieldRequest(pointConfig));
                if (status!=='running') return;
                if (reply.status!=='done') throw Error(reply.status==='failed' ? reply.reason : '频谱任务取消。');
                fieldRun=reply.result;
              }
            }
            points.push(evaluate(x,y,fieldRun));
            i++;
            onProgress?.({ taskId, completed: i, total });
            if (performance.now() - started >= 10) break;
          }
        }
        if (status === 'running') status = 'complete';
      } catch (error) {
        if (status === 'running') {
          status = 'failed';
          failure = error instanceof Error ? error.message : String(error);
        }
      }
    }
    const task = { taskId, input, control, secondControl, grid, total, done: run(),
      get status(): SweepStatus { return status; }, get points(): readonly SweepPoint[] { return points; },
      get failure() { return failure; }, cancel() { if (status === 'running') { status = 'cancelled'; jobs?.cancel(); } } };
    current = task;
    return task;
  }
  return { start, get current() { return current; }, dispose() { unsubscribe(); disposed = true; invalidate?.(); } };
}
