import type { EndpointRef, PortDefinition, Project } from '../../model/v1/types';
import { canConnect, supportsDirection } from '../../model/v1/types';
import { analysisInputs } from './analysis-parameters';
import { resolveHierarchy, type ResolvedInstance } from './hierarchy';
import { signalPortKey } from './signal-graph';
import { explicitSpectrumSource, spectrumLimits } from './spectrum-device';
import { SpectrumError } from './discrete-fourier';
import type { DeviceSignal, SignalType, SpectrumDeviceModel, SpectrumDiagnostic, SpectrumPort, SpectrumRequest } from './spectrum-device';

export type SpectrumNet = { driver?: SpectrumVertex; invalid: boolean; floatingInput: boolean; signal?: DeviceSignal; failure?: SpectrumDiagnostic };
type Link = { to: SpectrumVertex; outgoing: boolean; incoming: boolean; mappingPort?: SpectrumVertex; lossDb: number };
export type SpectrumVertex = {
  ref: EndpointRef; port: PortDefinition; links: Link[]; net?: SpectrumNet;
  node?: SpectrumNode; role?: SpectrumPort; unmapped?: boolean; lossFromDriverDb?: number; received?: DeviceSignal; wireProblem?: string; boundarySource?: DeviceSignal;
};
export type SpectrumNode = {
  instance: ResolvedInstance; ports: SpectrumVertex[]; model?: SpectrumDeviceModel; invalid: boolean; sources: Map<string,DeviceSignal>; failure?: SpectrumDiagnostic;
};

/** Follow legal signal flow from a driver, or back toward dangling aliases from an optional receiver. */
function blockedPorts(start: SpectrumVertex, reverse: boolean) {
  const reached = new Set([start]), pending = [start];
  const parent = new Map<SpectrumVertex, SpectrumVertex>();
  start.lossFromDriverDb = 0;
  while (pending.length) {
    const current = pending.pop()!;
    for (const link of current.links) {
      if (!(reverse ? link.incoming : link.outgoing)) continue;
      const lossDb = current.lossFromDriverDb! + link.lossDb;
      if (reached.has(link.to)) {
        if (parent.get(current) !== link.to && parent.get(link.to) !== current && lossDb !== link.to.lossFromDriverDb)
          current.wireProblem = '同一光接线存在不同损耗路径，请使用显式分光与合光器。';
        continue;
      }
      link.to.lossFromDriverDb = lossDb;
      parent.set(link.to, current);
      reached.add(link.to);
      pending.push(link.to);
    }
  }
  const blocked = new Set<SpectrumVertex>();
  for (const current of reached) for (const link of current.links) {
    if (reached.has(link.to)) continue;
    const from = reverse ? link.to : current, to = reverse ? current : link.to;
    blocked.add(link.mappingPort ?? (supportsDirection(from.port.direction,'out') ? to : from));
  }
  return blocked;
}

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
      const at=error instanceof SpectrumError && error.portId ? {instancePath,portId:error.portId} : terminals[0].ref;
      issue(at,error instanceof SpectrumError ? error.status : 'numerical-failure',error instanceof Error ? error.message : String(error));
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
  function wire(a: EndpointRef, b: EndpointRef, mapping: boolean, lossDb?: number) {
    const x = ports.get(signalPortKey(a)), y = ports.get(signalPortKey(b));
    if (!x || !y) return;
    if (++wireCount > limits.maxWires) throw Error('信号接线和映射数超过预算。');
    const forward = mapping ? supportsDirection(x.port.direction,'in') && supportsDirection(y.port.direction,'in')
      : canConnect(x.port.direction,y.port.direction);
    const backward = mapping ? supportsDirection(y.port.direction,'out') && supportsDirection(x.port.direction,'out')
      : canConnect(y.port.direction,x.port.direction);
    const mappingPort = mapping ? x : undefined;
    x.links.push({to:y,outgoing:forward,incoming:backward,mappingPort,lossDb:lossDb ?? 0});
    y.links.push({to:x,outgoing:backward,incoming:forward,mappingPort,lossDb:lossDb ?? 0});
    if (x.port.type !== y.port.type || (x.port.type !== 'OPTICAL' && lossDb !== undefined && lossDb !== 0)) {
      x.wireProblem = x.port.type !== y.port.type ? '连接端口类型不符。' : '此频谱接线尚未建模非零线损。';
    }
  }
  for (const {instancePath,definition} of modules) {
    if (definition.kind !== 'module') continue;
    const local = (p: {instanceId:string;portId:string}) => ({ instancePath:[...instancePath,p.instanceId], portId:p.portId });
    const mapped = new Set<string>();
    for (const m of definition.portMappings ?? []) {
      mapped.add(m.portId);
      wire({instancePath,portId:m.portId},local(m.target),true);
    }
    for (const port of definition.ports) {
      const pin = ports.get(signalPortKey({instancePath,portId:port.id}));
      if (pin && !mapped.has(port.id)) pin.unmapped = true;
    }
    for (const c of definition.connections ?? []) wire(local(c.from),local(c.to),false,c.lossDb);
    for (const bundle of definition.cableBundles ?? []) for (const core of bundle.cores) {
      if (core.a.endpoint && core.b.endpoint) wire(local(core.a.endpoint),local(core.b.endpoint),false,core.lossDb);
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
    const net: SpectrumNet = { invalid:false, floatingInput:false }, pending = [first], members: SpectrumVertex[] = [];
    first.net = net;
    while (pending.length) {
      const pin = pending.pop()!;
      members.push(pin);
      for (const {to} of pin.links) if (!to.net) { to.net = net; pending.push(to); }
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
    net.floatingInput = !net.driver && consumers.length === 1 && members.every(p =>
      (!p.node || p === consumers[0]) && p.links.every(link => link.mappingPort));
    const start = net.driver ?? (net.floatingInput ? consumers[0] : undefined);
    if (start && !net.invalid) for (const pin of blockedPorts(start,!net.driver)) {
      reject(pin,'接线或模块映射的端口方向与器件信号传播方向冲突。','outside-domain');
    }
    if (!net.invalid) for (const pin of members) if (pin.wireProblem) reject(pin,pin.wireProblem);
    if (net.driver?.boundarySource && !net.invalid) net.signal = net.driver.boundarySource;
  }
  return { ports, nodes, hierarchy, diagnostics, limits };
}
