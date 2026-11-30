import type { Transfer } from '../../model/v1/device';
import { budgetValue, logZero, unavailable, checkInputRating, type BudgetMetric } from './budget-metric';
import { channelLookup } from './coherent-devices';
import { finite, mergeLines, multiply, SpectrumError, spectrumResult, squaredMagnitude, type SpectrumLine, type SpectrumResult } from './discrete-fourier';
import { resolveEmpiricalValue } from './empirical-value';
import type { ResolvedInstance } from './hierarchy';
import { activeLoadedResponse, hasReceiverValue, passiveTransimpedance, receiverMode, type Detector } from './receiver-response';
import { combineOpticalFields, opticalBeatSpectrum, opticalMeanPower, rfStatistics, sumModeBeats, type OpticalField, type OpticalSignal } from './signal-spectrum';
import type { DeviceEvaluation, DeviceSignal, SpectrumDeviceModel } from './spectrum-device';

export type DetectorReading = {
  method: 'unsaturated-square-law'; meanCurrentA: BudgetMetric<'A'>;
  intrinsicAcCurrentA: SpectrumResult<readonly SpectrumLine[]>;
  domain: '未饱和平方律；饱和响应、随机噪声 PSD、NF 和 SFDR 未建模';
};
type RfTransfer = Extract<Transfer,{ kind:'rf' }>;

function value(metric: BudgetMetric) {
  if (metric.availability === 'unavailable') throw new SpectrumError(metric.failure ?? 'missing',metric.reason);
  return metric.value;
}
function route(instance: ResolvedInstance) {
  const d = instance.definition;
  if (d.kind !== 'component' || d.switchStates?.length) return;
  const routes = d.transfers?.filter(t => t.kind !== 'dc' && t.kind !== 'control');
  if (routes?.length === 1 && (routes[0].kind === 'rf' || routes[0].kind === 'oe')) return routes[0];
}
function inputRating(instance: ResolvedInstance, id: string, powerW: number) {
  const port = instance.definition.ports.find(p => p.id === id);
  const dbm = powerW === 0 ? logZero('dBm') : budgetValue('dBm',10*Math.log10(powerW)+30);
  const rating = checkInputRating({instancePath:instance.instancePath,portId:id},port?.inputRating,dbm);
  if (rating?.status === 'above_max' || rating?.status === 'below_min')
    throw new SpectrumError('outside-domain', '平均输入功率 ' + rating.value + ' dBm 超出端口额定范围。',id);
}

function currentResponse(pd: Detector, instance: ResolvedInstance, signal: OpticalSignal, meanW: number,
  intensity: SpectrumResult<readonly SpectrumLine[]>): Pick<DetectorReading,'meanCurrentA' | 'intrinsicAcCurrentA'> {
  const ref = pd.responsivity;
  const empirical = ref?.kind === 'parameter' ? instance.parameters.get(ref.parameterId)?.value : ref;
  const table = empirical && typeof empirical !== 'string' && empirical.kind === 'channelTable' ? empirical : undefined;
  const match = table && channelLookup(Object.keys(table.values));
  const inputChannels = instance.definition.ports.find(p => p.id === pd.fromPortId)?.channelIds;
  const routeAllows = pd.channelIds && channelLookup(pd.channelIds);
  const portAllows = inputChannels && channelLookup(inputChannels);
  if (match || routeAllows || portAllows) {
    const carrier = signal.fields?.[0]?.carrierHz;
    if (carrier === undefined) return {meanCurrentA:budgetValue('A',0),intrinsicAcCurrentA:{status:'ok',value:[]}};
    const modes = combineOpticalFields(signal,carrier);
    if (modes.status !== 'ok') throw new SpectrumError(modes.status,modes.reason);
    const weighted: (OpticalField & {responsivity:number})[] = [];
    let current = 0, missingHz: number | undefined, mixed = false;
    for (const mode of modes.value.fields) {
      let rho: number | undefined;
      for (const line of mode.lines) {
        const hz = carrier + line.frequencyHz;
        if ((routeAllows && !routeAllows(hz)) || (portAllows && !portAllows(hz)))
          throw new SpectrumError('outside-domain', '探测器端口或传输未声明光频率 ' + hz + ' Hz。',pd.fromPortId);
        if (!match) continue;
        const id = match(hz), coefficient = id && table!.values[id];
        if (coefficient === undefined) { missingHz = hz; continue; }
        mixed ||= rho !== undefined && coefficient !== rho;
        rho = coefficient;
        current += squaredMagnitude(line.amplitude) * coefficient;
      }
      if (rho !== undefined) weighted.push({...mode,responsivity:rho});
    }
    if (match) {
      if (missingHz !== undefined) {
        const reason = '响应度表未覆盖光频率 ' + missingHz + ' Hz。';
        return {meanCurrentA:unavailable('A',reason),intrinsicAcCurrentA:{status:'missing',reason}};
      }
      return {meanCurrentA:budgetValue('A',current),intrinsicAcCurrentA: mixed
        ? {status:'unsupported',reason:'同一相干模式内不同响应度的光线缺少共同平方律系数。'}
        : spectrumResult(() => sumModeBeats(weighted).filter(l => l.frequencyHz !== 0))};
    }
  }
  const rho = resolveEmpiricalValue('A/W',ref,{},instance);
  if (rho.availability === 'unavailable') return {meanCurrentA:unavailable('A',rho.reason,rho.failure),
    intrinsicAcCurrentA:{status:rho.failure ?? 'missing',reason:rho.reason}};
  if (rho.value < 0) throw new SpectrumError('outside-domain','响应度须非负。');
  return {meanCurrentA:budgetValue('A',rho.value * meanW),intrinsicAcCurrentA:intensity.status !== 'ok' ? intensity :
    spectrumResult(() => mergeLines(intensity.value.map(l => ({...l,amplitude:multiply(l.amplitude,{re:rho.value,im:0})}))))};
}

/** Interpolate unwrapped positive-frequency phase, then use H(-f) = H(f)*. */
function transferVoltage(ctx: DeviceEvaluation, transfer: Detector | RfTransfer, lines: readonly SpectrumLine[], impedanceOhm: number,
  gain: (frequencyGHz: number) => number): DeviceSignal {
  const output = transfer.toPortId;
  const phase = hasReceiverValue(transfer.phaseDeg,ctx.instance);
  const linesOut = lines.map(line => {
    const frequencyGHz = Math.abs(line.frequencyHz) / 1e9;
    const magnitude = gain(frequencyGHz);
    const degrees = phase ? value(resolveEmpiricalValue('deg',transfer.phaseDeg,{frequencyGHz},ctx.instance)) : 0;
    const angle = (degrees % 360) * Math.PI / 180;
    if (line.frequencyHz === 0 && magnitude !== 0 && degrees % 180 !== 0)
      throw new SpectrumError('outside-domain','实 RF 传输的直流响应须为实数。',output);
    return { ...line, amplitude: multiply(line.amplitude, {re:magnitude*Math.cos(angle),im:Math.sign(line.frequencyHz)*magnitude*Math.sin(angle)}) };
  });
  return { type:'RF', reference:{plane:[...ctx.instance.instancePath,output].join('/'),impedanceOhm}, lines:mergeLines(linesOut),
    phaseModel:phase ? '正频率展开相位，负频率取共轭' : '仅幅频，假设零相位' };
}
function detect(ctx: DeviceEvaluation, pd: Detector) {
  const signal = ctx.inputs.get(pd.fromPortId);
  if (signal?.type !== 'OPTICAL') throw new SpectrumError('missing','缺少探测器输入光场。',pd.fromPortId);
  const mean = opticalMeanPower(signal);
  if (mean.status !== 'ok') throw new SpectrumError('reason' in mean ? mean.status : 'numerical-failure','reason' in mean ? mean.reason : '无法计算平均光功率。');
  inputRating(ctx.instance,pd.fromPortId,mean.value);
  const beats = opticalBeatSpectrum(signal);
  const ac = beats.status === 'ok' ? {status:'ok' as const,value:beats.value.lines.filter(l => l.frequencyHz !== 0)} : beats;
  const reading = currentResponse(pd,ctx.instance,signal,mean.value,ac);
  ctx.recordDetection?.(pd.toPortId,{method:'unsaturated-square-law',domain:'未饱和平方律；饱和响应、随机噪声 PSD、NF 和 SFDR 未建模',
    ...reading});
  const mode = receiverMode(pd.receiver,ctx.instance);
  if (!mode) throw new SpectrumError('missing','缺少接收结构。',pd.toPortId);
  const drive = mode === 'active50' ? ac : reading.intrinsicAcCurrentA;
  if (drive.status !== 'ok') throw new SpectrumError(drive.status,drive.reason,pd.fromPortId);
  return transferVoltage(ctx,pd,drive.value,50,f => mode === 'active50'
    ? value(activeLoadedResponse(pd,ctx.instance,f)) : value(passiveTransimpedance(pd,ctx.instance,f)));
}

function filter(ctx: DeviceEvaluation, rf: RfTransfer) {
  const input = ctx.inputs.get(rf.fromPortId);
  if (input?.type !== 'RF' || !input.lines) throw new SpectrumError('missing','缺少加载 RF 电压谱。',rf.fromPortId);
  const stats = rfStatistics(input);
  if (stats.status !== 'ok') throw new SpectrumError(stats.status,stats.reason,rf.fromPortId);
  inputRating(ctx.instance,rf.fromPortId,stats.value.totalPowerW);
  if (hasReceiverValue(rf.inputP1Dbm,ctx.instance)) {
    for (const tone of stats.value.tones) {
      const frequencyGHz = tone.frequencyHz / 1e9;
      const limit = value(resolveEmpiricalValue('dBm',rf.inputP1Dbm,{frequencyGHz},ctx.instance));
      if (10*Math.log10(tone.powerW)+30 >= limit)
        throw new SpectrumError('outside-domain',frequencyGHz + ' GHz 加载音调达到输入 P1dB，线性 RF 传输超域。',rf.fromPortId);
    }
  }
  return transferVoltage(ctx,rf,input.lines,input.reference.impedanceOhm,
    f => finite(10 ** (value(resolveEmpiricalValue('dB',rf.gainDb,{frequencyGHz:f},ctx.instance)) / 20)));
}

// A single declared route also identifies saved project definitions without a catalogue tag.
export const receiverDevices: SpectrumDeviceModel[] = (['oe','rf'] as const).map(kind => {
  const id = kind === 'oe' ? 'square-law-pd' : 'linear-rf';
  return { id,version:'1',matches:(instance,sources) => !sources.size && instance.definition.kind === 'component' &&
    (!instance.definition.fieldModel || instance.definition.fieldModel === id) && route(instance)?.kind === kind &&
    instance.definition.ports.filter(p => p.type === 'OPTICAL' || p.type === 'RF').length === 2,
  ports:instance => { const t = route(instance)!; return [
    { id:t.fromPortId,type:kind === 'oe' ? 'OPTICAL' : 'RF',role:'in' },{ id:t.toPortId,type:'RF',role:'out' }]; },
  evaluate:ctx => { const t = route(ctx.instance)!; return new Map([[t.toPortId,t.kind === 'oe' ? detect(ctx,t) : filter(ctx,t)]]); } };
});
