import type { EndpointRef, Project } from '../../model/v1/types';
import { describeAnalysisParameter } from './analysis-parameters';
import { signalPortKey } from './signal-graph';
import { compileSpectrumGraph, type SpectrumNode, type SpectrumVertex } from './spectrum-graph';
import { signalProblem, signalSize, spectrumDeviceModels } from './spectrum-device';
import type { DeviceSignal, RfDrivePower, SpectrumDeviceModel, SpectrumDiagnostic, SpectrumProgress, SpectrumRequest, SpectrumRun } from './spectrum-device';
import { multiply, SpectrumError } from './discrete-fourier';
import { reconstructRfWaveform } from './rf-waveform';
import { rfStatistics } from './signal-spectrum';

function signalAt(pin: SpectrumVertex) {
  const signal = pin.net?.signal;
  if (!signal || pin.net?.invalid) return;
  if (signal.type !== 'OPTICAL' || !pin.lossFromDriverDb) return signal;
  if (pin.received) return pin.received;
  const attenuation = { re: 10 ** (-pin.lossFromDriverDb / 20), im: 0 };
  pin.received = { ...signal, reference: { ...signal.reference, plane: [...pin.ref.instancePath, pin.ref.portId].join('/') },
    fields: signal.fields?.map(field => ({ ...field, lines: field.lines.map(line => ({ ...line, amplitude: multiply(line.amplitude, attenuation) })) })) };
  return pin.received;
}

/** External dependencies only. A model's analytic internal feedback is evaluated inside its one device call. */
function dependencyOrder(nodes: readonly SpectrumNode[], diagnostics: SpectrumDiagnostic[]) {
  const done = new Set<SpectrumNode>(), order: SpectrumNode[] = [];
  const active = new Map<SpectrumNode,number>();
  const cycleInputs = new Set<SpectrumVertex>();
  for (const start of nodes) {
    if (done.has(start)) continue;
    const stack = [{node:start,index:0}];
    active.set(start,0);
    while (stack.length) {
      const frame = stack[stack.length-1];
      if (frame.index === frame.node.ports.length) {
        order.push(frame.node); done.add(frame.node); active.delete(frame.node); stack.pop(); continue;
      }
      const pin = frame.node.ports[frame.index++];
      const upstream = pin.role?.role === 'in' && !pin.net?.invalid ? pin.net?.driver?.node : undefined;
      if (!upstream || done.has(upstream)) continue;
      const cycle = active.get(upstream);
      if (cycle !== undefined) {
        for (const f of stack.slice(cycle)) {
          f.node.invalid = true;
          const input = f.node.ports[f.index-1];
          if (!cycleInputs.has(input)) {
            cycleInputs.add(input);
            diagnostics.push({...input.ref, status:'unsupported', reason:'外部反馈回路，上游端口 ' + signalPortKey(input.net!.driver!.ref)});
          }
        }
      } else { active.set(upstream,stack.length); stack.push({node:upstream,index:0}); }
    }
  }
  return order;
}

export function runSpectrumGraph(project: Project, request: SpectrumRequest, models: readonly SpectrumDeviceModel[] = spectrumDeviceModels,
  progress?: (update: SpectrumProgress) => void): SpectrumRun {
  const {ports,nodes,hierarchy,diagnostics,limits} = compileSpectrumGraph(project,request,models);
  const result: SpectrumRun = { diagnostics, devices:[], observations:[] };
  let emittedLines = 0;
  class LineBudgetExceeded extends Error {}
  function issue(ref: EndpointRef, reason: string, status: SpectrumDiagnostic['status'] = 'missing') {
    const failure = {...ref,reason,status};
    diagnostics.push(failure);
    return failure;
  }
  function countLines(count: number, endpoint: EndpointRef) {
    emittedLines += count;
    if (emittedLines > limits.maxLines) throw new LineBudgetExceeded('累计计算谱线数超过预算：' + signalPortKey(endpoint));
  }
  function accept(signal: DeviceSignal, pin: SpectrumVertex) {
    countLines(signalSize(signal),pin.ref);
    const problem = signalProblem(signal,pin.port.type as 'RF'|'OPTICAL');
    if (problem) { pin.net!.failure = issue(pin.ref,problem.reason,problem.status); return false; }
    return true;
  }
  for (const pin of ports.values()) {
    if (pin.boundarySource && pin.net?.signal && !accept(pin.boundarySource,pin)) {
      pin.net.invalid = true; pin.net.signal = undefined;
    }
  }
  const ordered = dependencyOrder(nodes,diagnostics);
  for (const d of diagnostics) {
    const pin = d.portId && ports.get(signalPortKey({instancePath:d.instancePath,portId:d.portId}));
    if (pin && pin.net?.invalid) pin.net.failure ??= d;
    if (pin && pin.node?.invalid) pin.node.failure ??= d;
  }
  for (const node of ordered) {
    const {instance,model} = node;
    let rfDrive: RfDrivePower | undefined;
    const inputs = new Map<string,DeviceSignal>();
    if (!node.invalid && model) {
      for (const p of node.ports) {
        if (p.role?.role !== 'in') continue;
        const net = p.net!;
        let signal = signalAt(p);
        if (!signal && !net.invalid && net.floatingInput && p.role.optionalZero) {
          signal = p.role.optionalZero;
          if (signalSize(signal) !== 0 || !accept(signal,p)) {
            issue(p.ref,'模型可选输入须声明该类型的理想零信号。','outside-domain'); signal = undefined;
          } else net.signal = signal;
        }
        if (signal) inputs.set(p.port.id,signal);
        else {
          node.invalid = true;
          const missing = issue(p.ref,net.driver ? '上游未提供有效输出。' : '输入未连接到有效的信号源。');
          node.failure ??= net.failure ?? missing;
        }
      }
      if (!node.invalid) {
        try {
          const parameters = (instance.definition.parameters ?? []).map(p => describeAnalysisParameter(hierarchy,
            {instancePath:instance.instancePath,parameterId:p.id})!);
          const outputs = model.evaluate({instance,inputs,parameters,sources:node.sources,
            connectedInputs: new Set(node.ports.filter(p => p.role?.role === 'in' && !p.net!.floatingInput).map(p => p.port.id)),
            reportDrive: drive => { rfDrive=drive; },
            recordDetection: (portId, reading) => {
              const endpoint = {instancePath:instance.instancePath,portId};
              if (reading.intrinsicAcCurrentA.status === 'ok') countLines(reading.intrinsicAcCurrentA.value.length,endpoint);
              (result.detections ??= []).push({endpoint,reading});
            },
            diagnose: (portId, reason) => issue({ instancePath: instance.instancePath, portId }, reason, 'unsupported') });
          const pins = node.ports.filter(p=>p.role?.role === 'out');
          for (const id of outputs.keys()) if (ports.get(signalPortKey({instancePath:instance.instancePath,portId:id}))?.role?.role !== 'out') {
            node.invalid = true; node.failure = issue({instancePath:instance.instancePath,portId:id},'模型返回了未声明的输出。','outside-domain');
          }
          for (const p of pins) {
            const value = outputs.get(p.port.id);
            if (!value) p.net!.failure = issue(p.ref,'缺少源激励或模型声明的输出。');
            if (!value || !accept(value,p)) { node.invalid = true; node.failure ??= p.net!.failure; }
          }
          if (!node.invalid) for (const p of pins) if (!p.net!.invalid) p.net!.signal = outputs.get(p.port.id);
        } catch (error) {
          if (error instanceof LineBudgetExceeded) throw error;
          node.invalid = true;
          node.failure = {instancePath:instance.instancePath, ...(error instanceof SpectrumError && error.portId && { portId: error.portId }),
            status:error instanceof SpectrumError ? error.status : 'numerical-failure',
            reason:error instanceof Error ? error.message : String(error)};
          diagnostics.push(node.failure);
        }
      }
    }
    if (node.invalid && node.failure) for (const pin of node.ports) {
      if (pin.role?.role === 'out') pin.net!.failure ??= node.failure;
    }
    const device = {instancePath:instance.instancePath,...(model && {modelId:model.id,modelVersion:model.version}),
      status:node.invalid ? 'failed' as const : 'computed' as const, ...(!node.invalid && rfDrive && {rfDrive})};
    result.devices.push(device);
    progress?.({completed:result.devices.length,total:nodes.length,device});
  }
  const detections = new Map(result.detections?.map(d => [signalPortKey(d.endpoint),d.reading]));
  const summaries = new Map<DeviceSignal,Omit<SpectrumRun['observations'][number],'endpoint' | 'signal'>>();
  for (const endpoint of request.observations) {
    const pin = ports.get(signalPortKey(endpoint));
    const signal = pin && signalAt(pin);
    const driver = pin?.net?.driver?.ref;
    const detection = driver && detections.get(signalPortKey(driver));
    if (!signal && detection && !detections.has(signalPortKey(endpoint))) {
      (result.detections ??= []).push({endpoint, reading: detection});
    }
    if (signal) {
      let summary = summaries.get(signal);
      if (!summary && signal.type === 'RF') {
        const wave = request.waveform && reconstructRfWaveform(signal,request.waveform);
        if (wave && wave.status !== 'ok') issue(endpoint,wave.reason,wave.status);
        const rf = rfStatistics(signal);
        summary = {...(rf.status === 'ok' && { rfPower: rf.value }), ...(wave?.status === 'ok' && { waveform: wave.value })};
        summaries.set(signal,summary);
      }
      result.observations.push({endpoint,signal,...summary,...(detection && {detection})});
    }
    else {
      const failure = pin?.net?.failure;
      issue(endpoint,failure?.reason ?? (pin ? '该观察端口没有可用频谱。' : '观察端口已不存在或不属于模拟信号域。'),failure?.status);
    }
  }
  return result;
}
