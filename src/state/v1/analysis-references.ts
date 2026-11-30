import type { AnalysisConfiguration, ParameterBinding } from '../../model/v1/analysis';
import { observationVisibilityKeys } from '../../model/v1/analysis';
import type { NamedLink } from '../../model/v1/topology';
import type { EndpointRef, InstancePath, Project } from '../../model/v1/types';
import { remapLinkReferences } from './remap-link-references';

type Via = NonNullable<NamedLink['via']>[number];
type PathMap = (path: InstancePath) => InstancePath;
export function remapAnalysisReferences(config: AnalysisConfiguration, path: PathMap,
  endpoint = (ref: EndpointRef): EndpointRef => ({ ...ref, instancePath: path(ref.instancePath) }),
  parameter = (ref: ParameterBinding): ParameterBinding => ({ ...ref, instancePath: path(ref.instancePath) }),
  link = (id: string) => id): AnalysisConfiguration {
  const observations = config.observations.map(({metricId,target}): AnalysisConfiguration['observations'][number] => ({
    metricId, target: target.kind === 'port' ? {kind:'port',endpoint:endpoint(target.endpoint)}
      : {...target,linkId:link(target.linkId),...(target.endpoint && {endpoint:endpoint(target.endpoint)})}
  }));
  const figure=config.figure && {...config.figure};
  if (figure?.hiddenMetrics.length && config.modelId==='port-spectrum') {
    const oldKeys=observationVisibilityKeys(config.modelId,config.observations);
    const newKeys=observationVisibilityKeys(config.modelId,observations);
    const remap=new Map(oldKeys.map((old,i)=>[old,newKeys[i]]));
    figure.hiddenMetrics=figure.hiddenMetrics.map(key=>remap.get(key) ?? key);
  }
  if (figure?.second?.binding) figure.second={...figure.second,binding:parameter(figure.second.binding)};
  return { ...config, observations, ...(figure && {figure}),
    ...(config.spectrum?.reference && { spectrum: { ...config.spectrum, reference: endpoint(config.spectrum.reference) } }),
    ...(config.phaseNoise && { phaseNoise: { ...config.phaseNoise, stages: config.phaseNoise.stages.map(s =>
      ({ ...s, input: endpoint(s.input), output: endpoint(s.output) })) } }),
    ...(config.scanParameters && { scanParameters: config.scanParameters.map(parameter) }),
    ...(config.excitation?.opticalSources && { excitation: { ...config.excitation,
      opticalSources: config.excitation.opticalSources.map(s => ({ ...s, endpoint: endpoint(s.endpoint) })) } }),
  };
}

/** Copy a complete analysis with its links only when every reference belongs to the pasted selection. */
export function copyAnalysisConfigurations(project: Project, source: Project, roots: readonly { path: InstancePath; id: string }[],
  destination: InstancePath, copiedVia: ReadonlyMap<string, Via>, nextId: () => string): Project {
  if (!source.analyses?.length) return project;
  const configs: AnalysisConfiguration[] = [];
  const links: NamedLink[] = [];
  const ids = new Map<string, string>();
  const named = new Map(source.namedLinks?.map(link => [link.id, link]));
  function copyPath(path: InstancePath) {
    const root = roots.find(root => root.path.length <= path.length && root.path.every((id, i) => path[i] === id));
    return root && [...destination, root.id, ...path.slice(root.path.length)];
  }
  for (const config of source.analyses) {
    let complete = true;
    let bound = false;
    function mapPath(path: InstancePath) {
      bound = true;
      const copy = copyPath(path);
      if (!copy) complete = false;
      return copy ?? path;
    }
    const endpoint = (ref: EndpointRef) => ({ ...ref, instancePath: mapPath(ref.instancePath) });
    const pending = new Map<string, NamedLink>();
    function collectLink(id: string) {
      const original = named.get(id);
      if (!original?.from || !original.to) { complete = false; return id; }
      pending.set(id, remapLinkReferences(original, mapPath, endpoint, via => {
        const moved = copiedVia.get(analysisViaKey(via));
        return moved ?? { ...via, scopePath: mapPath(via.scopePath) };
      }));
      return id;
    }
    const copy = remapAnalysisReferences(config, mapPath, endpoint, undefined, collectLink);
    if (!complete || !bound) continue;
    for (const [oldId, link] of pending) {
      if (ids.has(oldId)) continue;
      const id = nextId();
      ids.set(oldId, id);
      links.push({ ...link, id, name: link.name + ' 副本' });
    }
    configs.push({ ...copy, id: nextId(), name: copy.name + ' 副本', observations: copy.observations.map(o =>
      o.target.kind === 'port' ? o : { ...o, target: { ...o.target, linkId: ids.get(o.target.linkId)! } }) });
  }
  return configs.length ? { ...project, analyses: [...(project.analyses ?? []), ...configs],
    ...(links.length && { namedLinks: [...(project.namedLinks ?? []), ...links] }) } : project;
}

export const analysisViaKey = (via: Via) => JSON.stringify('bundleId' in via
  ? [via.scopePath, 'core', via.bundleId, via.coreId] : [via.scopePath, 'connection', via.connectionId]);
