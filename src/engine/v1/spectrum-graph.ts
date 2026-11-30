import type { EndpointRef, PortDefinition, Project } from '../../model/v1/types';
import { supportsDirection } from '../../model/v1/types';
import { analysisInputs } from './analysis-parameters';
import { resolveHierarchy, type ResolvedInstance } from './hierarchy';
import { signalPortKey } from './signal-graph';
import { explicitSpectrumSource, spectrumLimits } from './spectrum-device';
import type { DeviceSignal, SignalType, SpectrumDeviceModel, SpectrumDiagnostic, SpectrumPort, SpectrumRequest } from './spectrum-device';

export type SpectrumNet = { driver?: SpectrumVertex; invalid: boolean; signal?: DeviceSignal };
export type SpectrumVertex = {
  ref: EndpointRef; port: PortDefinition; links: SpectrumVertex[]; net?: SpectrumNet;
  node?: SpectrumNode; role?: SpectrumPort; unmapped?: boolean; wireProblem?: string; boundarySource?: DeviceSignal;
};
export type SpectrumNode = {
  instance: ResolvedInstance; ports: SpectrumVertex[]; model?: SpectrumDeviceModel; invalid: boolean; sources: Map<string,DeviceSignal>;
};

export function compileSpectrumGraph(project: Project, request: SpectrumRequest, models: readonly SpectrumDeviceModel[]) {
  const limits = spectrumLimits(request), hierarchy = resolveHierarchy(analysisInputs(project));
  const ports = new Map<string, SpectrumVertex>(), nodes: SpectrumNode[] = [];
  const diagnostics: SpectrumDiagnostic[] = [];
  const issue = (ref: EndpointRef, status: SpectrumDiagnostic['status'], reason: string) => diagnostics.push({ ...ref, status, reason });
  const sources = new Map<string, DeviceSignal>();
  const duplicateSources = new Set<string>();
  for (const {endpoint, signal} of request.sources) {
    const key = signalPortKey(endpoint);
    if (sources.has(key)) { duplicateSources.add(key); issue(endpoint, 'outside-domain', '同一端口有多个激励。'); }
    else sources.set(key, signal);
  }
  const modules: ResolvedInstance[] = [];
  let count = 0;
  for (const instance of hierarchy.walkInstances()) {
    if (++count > limits.maxInstances) throw Error('展开实例数超过预算。');
    const { instancePath, definition } = instance;
    const terminals: SpectrumVertex[] = [];
    for (const port of definition.ports) {
      if (port.type !== 'RF' && port.type !== 'OPTICAL') continue;
      if (ports.size >= limits.maxPorts) throw Error('展开信号端口数超过预算。');
      const ref = { instancePath, portId: port.id };
      const pin: SpectrumVertex = { ref, port, links: [] };
      terminals.push(pin);
      ports.set(signalPortKey(ref), pin);
    }
    if (definition.kind === 'module') { modules.push(instance); continue; }
    if (!terminals.length) continue;
    const node: SpectrumNode = { instance, ports: terminals, invalid: false, sources:new Map() };
    nodes.push(node);
    for (const pin of terminals) {
      pin.node = node;
      const source = sources.get(signalPortKey(pin.ref));
      if (source) node.sources.set(pin.port.id,source);
    }
    let declared: readonly SpectrumPort[] | undefined;
    try {
      const matches = models.filter(model => model.matches(instance,node.sources));
      if (matches.length === 1) {
        node.model = matches[0];
        declared = node.model.ports(instance);
      } else {
        node.invalid = true;
        issue(terminals[0].ref, 'unsupported', matches.length ? '器件匹配多个频谱模型。' : '此器件没有可用频谱模型。');
      }
    } catch (error) {
      node.invalid = true;
      issue(terminals[0].ref,'numerical-failure',error instanceof Error ? error.message : String(error));
    }
    declared ??= terminals.flatMap(p => p.port.direction === 'bidirectional' ? []
      : [{ id: p.port.id, type: p.port.type as SignalType, role: p.port.direction }]);
    for (const role of declared) {
      const pin = ports.get(signalPortKey({ instancePath, portId: role.id }));
      if (!pin || pin.role || pin.port.type !== role.type || !supportsDirection(pin.port.direction, role.role)) {
        node.invalid = true; issue({instancePath,portId:role.id}, 'outside-domain', '模型声明的端口不存在、重复或类型/方向不符。');
      } else pin.role = role;
    }
  }
  let wireCount = 0;
  function wire(a: EndpointRef, b: EndpointRef, lossDb?: number) {
    const x = ports.get(signalPortKey(a)), y = ports.get(signalPortKey(b));
    if (!x || !y) return;
    if (++wireCount > limits.maxWires) throw Error('信号接线和映射数超过预算。');
    x.links.push(y); y.links.push(x);
    if (x.port.type !== y.port.type || (lossDb !== undefined && lossDb !== 0)) {
      x.wireProblem = x.port.type !== y.port.type ? '连接端口类型不符。' : '此频谱接线尚未建模非零线损。';
    }
  }
  for (const {instancePath,definition} of modules) {
    if (definition.kind !== 'module') continue;
    const local = (p: {instanceId:string;portId:string}) => ({ instancePath:[...instancePath,p.instanceId], portId:p.portId });
    const mapped = new Set<string>();
    for (const m of definition.portMappings ?? []) {
      mapped.add(m.portId);
      wire({instancePath,portId:m.portId},local(m.target));
    }
    for (const port of definition.ports) {
      const pin = ports.get(signalPortKey({instancePath,portId:port.id}));
      if (pin && !mapped.has(port.id)) pin.unmapped = true;
    }
    for (const c of definition.connections ?? []) wire(local(c.from),local(c.to),c.lossDb);
    for (const bundle of definition.cableBundles ?? []) for (const core of bundle.cores) {
      if (core.a.endpoint && core.b.endpoint) wire(local(core.a.endpoint),local(core.b.endpoint),core.lossDb);
      else {
        const end = core.a.endpoint ?? core.b.endpoint;
        const pin = end && ports.get(signalPortKey(local(end)));
        if (pin) pin.wireProblem = '光缆芯的另一端未连接。';
      }
    }
  }
  for (const {endpoint,signal} of request.sources) {
    const pin = ports.get(signalPortKey(endpoint));
    if (pin && !endpoint.instancePath.length && supportsDirection(pin.port.direction,'in')) pin.boundarySource = signal;
    else if (!pin?.node || pin.node.model !== explicitSpectrumSource) {
      issue(endpoint, 'outside-domain', '激励须连接根模块输入，或显式驱动仅含输出的源器件。');
      if (pin) pin.wireProblem = '激励位置无效。';
    }
  }
  for (const first of ports.values()) {
    if (first.net) continue;
    const net: SpectrumNet = { invalid:false }, pending = [first], members: SpectrumVertex[] = [];
    first.net = net;
    while (pending.length) {
      const pin = pending.pop()!;
      members.push(pin);
      for (const next of pin.links) if (!next.net) { next.net = net; pending.push(next); }
    }
    const drivers = members.filter(p => p.role?.role === 'out' || p.boundarySource);
    const consumers = members.filter(p => p.role?.role === 'in');
    function reject(pin: SpectrumVertex, reason: string, status: SpectrumDiagnostic['status'] = 'unsupported') {
      net.invalid = true; issue(pin.ref,status,reason);
    }
    for (const pin of members) {
      if (duplicateSources.has(signalPortKey(pin.ref))) { net.invalid = true; if (pin.node) pin.node.invalid = true; }
      if (pin.wireProblem) reject(pin,pin.wireProblem);
      if (pin.unmapped && (pin.links.length || pin.boundarySource)) reject(pin,'模块端口没有内部映射。','missing');
      if (pin.node && !pin.role && pin.links.length) reject(pin,'此连接端口没有频谱模型角色。');
    }
    if (drivers.length > 1) for (const p of drivers) reject(p,'同一物理接线存在多个驱动，请使用合路模型。');
    if (consumers.length > 1 && drivers.length) reject(drivers[0],'同一物理输出扇出到多个输入，请使用分光/分配模型。');
    net.driver = drivers[0];
    if (net.driver?.boundarySource && !net.invalid) net.signal = net.driver.boundarySource;
  }
  return { ports, nodes, hierarchy, diagnostics, limits };
}
