import type { ParameterBinding, PointOverride } from '../../model/v1/analysis';
import { parameterValueKinds } from '../../model/v1/parameters';
import { validateParameterValue } from '../../model/v1/validate-parameters';
import type { Project } from '../../model/v1/types';
import { resolveHierarchy } from './hierarchy';
import type { SimulationFailureStatus } from './simulation-physics';

type Hierarchy = ReturnType<typeof resolveHierarchy>;
/** The existing budgets validate their input project. Layout does not enter a simulation snapshot. */
export function analysisInputs({ id, name, rootModuleDefinitionId, moduleDefinitions, componentDefinitions, instanceSettings, namedLinks }: Project): Project {
  return { id, name, rootModuleDefinitionId, moduleDefinitions, componentDefinitions, instanceSettings, namedLinks };
}

export function describeAnalysisParameter(hierarchy: Hierarchy, binding: ParameterBinding) {
  const item = hierarchy.resolveInstance(binding.instancePath);
  const parameter = item?.definition.parameters?.find(p => p.id === binding.parameterId);
  if (!item || !parameter) return;
  const effective = item.parameters.get(parameter.id);
  let owner = item, id = parameter.id, source = effective;
  while (source?.source.kind === 'mapped') {
    const parent = source.source;
    owner = hierarchy.resolveInstance(parent.instancePath)!;
    id = parent.parameterId;
    source = owner.parameters.get(id);
  }
  const mapped = owner !== item;
  const origin = { instancePath: owner.instancePath, parameterId: id };
  const sourceKind = source?.source.kind === 'override'
    ? Object.hasOwn(owner.settings?.parameterOverrides ?? {}, id) ? 'instance-override' : 'slot-override'
    : source ? 'default' : 'missing';
  const writable = !mapped && (!binding.instancePath.length || parameter.overridable === true);
  return { binding, parameter, value: effective?.value, origin, sourceKind, mapped, writable,
    requiresValue: parameter.defaultValue === undefined, scannable: writable && parameter.kind === 'numeric'
      && parameterValueKinds(parameter).includes('fixed') };
}

/** Includes declarations with missing values so users can locate and supply them. */
export function listAnalysisParameters(project: Project) {
  const hierarchy = resolveHierarchy(analysisInputs(project));
  return [...hierarchy.walkInstances()].flatMap(item => (item.definition.parameters ?? []).map(parameter =>
    describeAnalysisParameter(hierarchy, { instancePath: item.instancePath, parameterId: parameter.id })!));
}

export type ParameterDiagnostic = {
  status: SimulationFailureStatus; reason: string;
  binding: ParameterBinding; origin?: ParameterBinding;
};

export function analysisPointSnapshot(project: Project, overrides: readonly PointOverride[]) {
  let snapshot = project;
  const diagnostics: ParameterDiagnostic[] = [];
  const used = new Set<string>();
  // Applying parents first also detects a child newly shadowed by a point override.
  for (const { binding, value } of [...overrides].sort((a, b) => a.binding.instancePath.length - b.binding.instancePath.length)) {
    const key = JSON.stringify([binding.instancePath, binding.parameterId]);
    const info = describeAnalysisParameter(resolveHierarchy(snapshot), binding);
    if (!info) {
      diagnostics.push({ status: 'missing', binding, reason: '参数绑定的实例或参数已不存在。' });
    } else if (info.mapped || !info.writable || used.has(key)) {
      diagnostics.push({ status: 'unsupported', binding, origin: info.origin,
        reason: info.mapped ? '参数由上级映射，请覆盖实际来源。' : used.has(key) ? '同一参数重复覆盖。' : '该参数未开放实例覆盖。' });
    } else {
      try {
        validateParameterValue(info.parameter, value, info.parameter.name);
      } catch (error) {
        diagnostics.push({ status: 'outside-domain', binding, reason: (error as Error).message });
        continue;
      }
      used.add(key);
      if (!binding.instancePath.length) {
        snapshot = { ...snapshot, moduleDefinitions: snapshot.moduleDefinitions.map(m => m.id !== snapshot.rootModuleDefinitionId ? m : { ...m,
          parameters: m.parameters!.map(p => p.id !== binding.parameterId ? p : p.kind === 'enum'
            ? { ...p, defaultValue: value as string } : { ...p, defaultValue: value as Exclude<typeof value, string> }) }) };
      } else {
        const settings = [...(snapshot.instanceSettings ?? [])];
        const index = settings.findIndex(s => JSON.stringify(s.instancePath) === JSON.stringify(binding.instancePath));
        const previous = settings[index];
        settings[index < 0 ? settings.length : index] = { ...previous, instancePath: binding.instancePath,
          parameterOverrides: { ...previous?.parameterOverrides, [binding.parameterId]: value } };
        snapshot = { ...snapshot, instanceSettings: settings };
      }
    }
  }
  return { snapshot: diagnostics.length ? project : snapshot, diagnostics };
}
