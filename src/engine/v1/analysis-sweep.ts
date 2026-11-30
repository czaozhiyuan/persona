import type { AnalysisConfiguration, ParameterBinding } from '../../model/v1/analysis';
import { freezeData } from '../../model/v1/freeze-data';
import type { OpticalSource } from '../../model/v1/topology';
import type { EndpointRef, Project } from '../../model/v1/types';
import type { ProjectStore } from '../../state/v1/project-store';
import { analysisModels, observationMetadata, opticalSourceProblem, solveAnalysisPoint } from './analysis-model';
import { analysisInputs } from './analysis-parameters';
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
export type SweepDefinition = { analysis: AnalysisConfiguration; axis: SweepAxis; sampling: SweepSampling };
type SweepPoint = ReturnType<typeof solveAnalysisPoint> & { x: number };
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

function prepareSweep(project: Project, { analysis, axis }: SweepDefinition) {
  const model = analysisModels.find(m => m.id === analysis.modelId && m.version === analysis.modelVersion);
  if (!model) throw new Error('未知扫描模型或版本：' + analysis.modelId + '/' + analysis.modelVersion);
  const metrics = analysis.observations.map(o => {
    const metadata = model.results.find(r => r.id === o.metricId);
    if (!metadata) throw new Error('扫描指标未注册：' + o.metricId);
    return observationMetadata(model, metadata, o.target);
  });
  const parameters = model.parameters(project);
  const find = (b: ParameterBinding) => parameters.find(p => sameBinding(p.binding, b));
  let effective: ParameterBinding | undefined;
  let affected: ParameterBinding[] = [];
  let opticalIndex = -1;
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
    const metadata = sweepExcitations[axis.id];
    if (!metadata) throw new Error('分析激励未注册。');
    if (axis.id === 'offsetHz' && model.id !== 'ssb-phase') throw new Error('频偏扫描需要 SSB 相噪模型。');
    unit = metadata.unit;
    if (axis.id === 'opticalPowerDbm') {
      const matches = (analysis.excitation?.opticalSources ?? []).flatMap((s, i) =>
        s.endpoint.portId === axis.endpoint.portId && samePath(s.endpoint.instancePath, axis.endpoint.instancePath)
          && s.channelId === axis.channelId ? [i] : []);
      if (matches.length !== 1) throw new Error('光功率扫描需要按端口和通道唯一定位已配置的光源。');
      opticalIndex = matches[0];
      const problem = opticalSourceProblem(resolveHierarchy(project), axis);
      if (problem) throw new Error(problem.reason);
    }
  }
  const scanParameters = analysis.scanParameters?.map(b => axis.kind === 'parameter' && sameBinding(b, axis.binding) ? effective! : b);
  for (const binding of scanParameters ?? [])
    if (!find(binding)?.scannable) throw new Error('扫描配置含无法直接控制的参数：' + JSON.stringify(binding));
  const config = { ...analysis, scanParameters };
  function evaluate(x: number): SweepPoint {
    let pointConfig = config;
    if (axis.kind === 'excitation') {
      if (axis.id === 'frequencyGHz') pointConfig = { ...config, frequencyGHz: x };
      else if (axis.id === 'offsetHz') pointConfig = { ...config, offsetHz: x };
      else if (axis.id === 'inputPowerDbm') pointConfig = { ...config, excitation: { ...config.excitation, inputPowerDbm: x } };
      else pointConfig = { ...config, excitation: { ...config.excitation,
        opticalSources: config.excitation!.opticalSources!.map((s, i) => i === opticalIndex ? { ...s, powerDbm: x } : s) } };
    }
    const point = solveAnalysisPoint(project, pointConfig, effective ? [{ binding: effective, value: { kind: 'fixed', value: x } }] : []);
    // A rejected point overlay prevents every observation at this x, but leaves subsequent samples independent.
    if (!point.results.length && point.diagnostics.length) {
      const { status, reason } = point.diagnostics[0];
      point.results = analysis.observations.map((observation, i) => ({ observation, result: simulationFailure(metrics[i], status, reason) }));
    }
    return { x, ...point };
  }
  return { control: freezeData({ unit, effective, affected }), evaluate };
}

/** This adapter only reads immutable project snapshots. Selection changes do not invalidate a task. */
export function createAnalysisSweepRunner(store: Pick<ProjectStore, 'getSnapshot' | 'subscribe'>) {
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
    const xs = sweepValues(definition.sampling);
    if (!definition.analysis.observations.length) throw new Error('请至少选择一个扫描指标。');
    if (xs.length * definition.analysis.observations.length > maxSweepReadings)
      throw new Error(`采样点数与指标数的乘积最多为 ${maxSweepReadings}。`);
    const input = freezeData({ project: analysisInputs(project), definition: structuredClone(definition), revision });
    const { control, evaluate } = prepareSweep(input.project, input.definition);
    invalidate?.();
    const taskId = ++serial;
    const points: SweepPoint[] = [];
    let status: SweepStatus = 'running';
    let failure: string | undefined;
    invalidate = () => { status = 'stale'; };
    async function run() {
      try {
        let i = 0;
        while (i < xs.length && status === 'running') {
          // Yield to host input between bounded time slices, including before the first solve.
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          const started = performance.now();
          while (i < xs.length && status === 'running') {
            points.push(evaluate(xs[i++]));
            onProgress?.({ taskId, completed: i, total: xs.length });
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
    const task = { taskId, input, control, total: xs.length, done: run(),
      get status(): SweepStatus { return status; }, get points(): readonly SweepPoint[] { return points; },
      get failure() { return failure; }, cancel() { if (status === 'running') status = 'cancelled'; } };
    current = task;
    return task;
  }
  return { start, get current() { return current; }, dispose() { unsubscribe(); disposed = true; invalidate?.(); } };
}
