import { dmlModes, receiverModes } from '../../model/v1/device';
import { wdmPort, wdmTransfers } from '../../model/v1/wdm';
import type { NumericParameter } from '../../model/v1/parameters';
import type { ComponentDefinition, ModuleDefinition, PortDefinition } from '../../model/v1/types';

function port(id: string, name: string, type: PortDefinition['type'], direction: PortDefinition['direction']): PortDefinition {
  return { id, name, type, direction };
}

function numeric(id: string, name: string, unit: NumericParameter['unit'], range?: NumericParameter['range']): NumericParameter {
  return { id, name, unit, range, kind: 'numeric', valueKind: 'fixed', overridable: true };
}

const fixed = (value: number) => ({ kind: 'fixed' as const, value });
const parameter = (parameterId: string) => ({ kind: 'parameter' as const, parameterId });
const rfPorts = [port('RF_IN', '射频输入', 'RF', 'in'), port('RF_OUT', '射频输出', 'RF', 'out')];
const fiveVoltInput: PortDefinition = { id: 'DC_IN', type: 'DC_POWER', direction: 'in', inputVoltageV: { kind: 'fixed', value: 5 } };
const poweredRfPorts = [...rfPorts, fiveVoltInput];
const opticalPorts = [port('OPT_IN', '光输入', 'OPTICAL', 'in'), port('OPT_OUT', '光输出', 'OPTICAL', 'out')];
const dcOutput: PortDefinition = { id: 'DC_OUT', type: 'DC_POWER', direction: 'out', outputVoltageV: fixed(5) };
const wdmPorts: PortDefinition[] = [
  { id: 'COM', name: 'COM', type: 'OPTICAL', direction: 'bidirectional' },
  wdmPort('CH1', 'CWDM_1311', 'in'), wdmPort('CH2', 'CWDM_1351', 'in'),
  wdmPort('CH3', 'CWDM_1371', 'out'), wdmPort('CH4', 'CWDM_1391', 'out'),
];
const gain = numeric('gain', '增益', 'dB');
const rfDistortionParameters: NumericParameter[] = [
  { ...numeric('iip3', '输入 IIP3（每音）', 'dBm'), valueKind: 'rfValue' },
  { ...numeric('inputP1', '输入 P1dB（单音）', 'dBm'), valueKind: 'rfValue' },
];
const rfDistortion = { iip3Dbm: parameter('iip3'), inputP1Dbm: parameter('inputP1') };
const attenuation = numeric('gain', '净增益（带符号）', 'dB', { max: 0 });
const insertionLoss = { ...numeric('loss', '插入损耗', 'dB', { min: 0 }), defaultValue: { kind: 'fixed', value: 1 } } as const;
const capacity = numeric('capacity', '额定输出功率', 'W', { min: 0 });

const emitter = { powerDbm: parameter('power') };
const rin = { ...numeric('rin', '光源单边 RIN', 'dB/Hz'), valueKind: 'rfValue' } as const;
const laserEmitter = { ...emitter, rinDbHz: parameter(rin.id) };
const laserPower = { ...numeric('power', '信号光输出功率', 'dBm'), valueKind: 'opticalValue', defaultValue: fixed(16) } as const;

function scalar(id: string, name: string, unit: NumericParameter['unit'], value: number, min?: number) {
  return { ...numeric(id, name, unit, min === undefined ? undefined : { min }), defaultValue: fixed(value) };
}

export function rfToneParameters(index: number) {
  return [scalar('tone' + index + 'Frequency', '音调 ' + index + ' 频率', 'GHz', index, Number.MIN_VALUE),
    scalar('tone' + index + 'Power', '音调 ' + index + ' 加载功率', 'dBm', 0),
    scalar('tone' + index + 'Phase', '音调 ' + index + ' 初相', 'deg', 0)];
}

const splitRatio = { ...numeric('firstPercent', '直通功率比例', '%', { min: 0, max: 100 }), defaultValue: fixed(50) };
const excessLoss = scalar('excessLoss', '额外插损', 'dB', 0, 0);
const fieldLimits = [
  scalar('sidebandOrder', '最大调制展开阶数', 'ratio', 16, 0),
  scalar('fieldBandwidth', '内部求解半带宽', 'GHz', 1000, 0),
  scalar('fieldLines', '每个模式最大谱线数', 'ratio', 8192, 1),
  scalar('fieldError', '场残差功率上限', 'W', 1e-12, 0),
];
const armResponse = (index: number) => [
  { ...scalar('response' + index, '臂 ' + index + ' 电驱幅频响应', 'dB', 0), valueKind: 'rfValue' as const },
  { ...scalar('phase' + index, '臂 ' + index + ' 电驱相频响应', 'deg', 0), valueKind: 'rfValue' as const },
];
const vPi = { ...numeric('vPi', '单臂半波电压 Vπ', 'V', {min:Number.MIN_VALUE}), valueKind:'rfValue' as const, defaultValue:fixed(5) };
const modulatorLoss = { ...numeric('intrinsicLoss', '最大透过状态光插损', 'dB', {min:0}), valueKind:'opticalValue' as const, defaultValue:fixed(3) };
const wavelength = scalar('wavelength', '参考波长 λ₀', 'nm', 1550, Number.MIN_VALUE);
const rfPhase = { ...numeric('rfPhase', '正频率传输相位（展开角度，缺省零相位）', 'deg'), valueKind: 'rfValue' } as const;
const fieldRatio = (id: string, name: string, value: number) => ({
  ...numeric(id, name, 'ratio', { min: 0, max: 1 }), defaultValue: fixed(value),
});
const ringParameters = [scalar('wavelength', '参考谐振波长 λ₀', 'nm', 1550, Number.MIN_VALUE),
  scalar('fsr', '局部自由光谱范围 FSR', 'GHz', 100, Number.MIN_VALUE),
  scalar('tuning', '静态谐振频移', 'GHz', 0),
  fieldRatio('r1', '输入耦合器场自耦系数 r₁', 0.98), fieldRatio('a', '单圈场透射率 a', 0.98)];
const ringPorts = [port('IN', '输入 IN', 'OPTICAL', 'in'), port('THROUGH', '直通 THROUGH', 'OPTICAL', 'out')];

export const blankComponentId = 'library-empty-component';
export const blankModuleId = 'library-empty-module';
export const blankEnclosureId = 'library-empty-enclosure';

export const isBlankTemplate = (id: string) => id === blankComponentId || id === blankModuleId || id === blankEnclosureId;

export const builtInDefinitions = [
  {
    kind: 'component', id: 'library-rf-gain', iconKey: 'amplifier', name: '射频增益器件（示例）', fieldModel: 'linear-rf', ports: poweredRfPorts,
    parameters: [{ ...gain, defaultValue: { kind: 'fixed', value: 6 } }, rfPhase, ...rfDistortionParameters],
    transfers: [{ kind: 'rf', ...rfDistortion, fromPortId: 'RF_IN', toPortId: 'RF_OUT', gainDb: parameter('gain'), phaseDeg: parameter('rfPhase') }],
  },
  {
    kind: 'component', id: 'library-optical-source', iconKey: 'multiWavelengthSource', name: '双波长光源', ports: [
      { id: 'OPT_OUT', name: '光输出', type: 'OPTICAL', direction: 'out', opticalEmitter: emitter, channelIds: ['DWDM_CH28', 'DWDM_CH30'] }, fiveVoltInput,
    ], parameters: [laserPower],
  },
  {
    kind: 'module', id: 'library-rf-stage', name: '射频增益模块（示例）', ports: poweredRfPorts, parameters: [gain],
    instances: [{ id: 'amplifier', name: '内部增益器件', definitionId: 'library-rf-gain' }],
    portMappings: poweredRfPorts.map(port => ({ portId: port.id, target: { instanceId: 'amplifier', portId: port.id } })),
    parameterMappings: [{ parameterId: 'gain', target: { instanceId: 'amplifier', parameterId: 'gain' } }],
  },
  { kind: 'component', id: blankComponentId, name: '空白器件', ports: [] },
  { kind: 'module', id: blankModuleId, name: '空白模块', ports: [], instances: [] },
  { kind: 'module', id: blankEnclosureId, name: '空机箱', ports: [], instances: [],
    physicalEnclosure: { widthMm: 440, depthMm: 350, heightMm: 44.45 } },
  { kind: 'component', id: 'library-pcb', controlRouting: true, iconKey: 'controlCircuit', name: '控制电路', ports: [fiveVoltInput] },
  { kind: 'component', id: 'library-laser', iconKey: 'laser', name: '激光器', fieldModel: 'cw', parameters: [laserPower, rin, wavelength,
      scalar('phase', '光场初相', 'deg', 0), scalar('coherenceGroup', '相干参考组（0 为本源独立）', 'ratio', 0, 0)],
    ports: [{ ...port('OPT_OUT', '光输出', 'OPTICAL', 'out'), opticalEmitter: laserEmitter }, fiveVoltInput] },
  {
    kind: 'component', id: 'library-splitter', iconKey: 'splitter', name: '光分路器（1×2）', fieldModel: 'splitter',
    ports: [port('OPT_IN', '公共口', 'OPTICAL', 'bidirectional'),
      port('OPT_OUT_1', '支路 1', 'OPTICAL', 'bidirectional'), port('OPT_OUT_2', '支路 2', 'OPTICAL', 'bidirectional')],
    parameters: [
      { ...numeric('firstPercent', '支路 1 分光比', '%', { min: 0, max: 100 }), defaultValue: { kind: 'fixed', value: 50 } },
      { ...numeric('loss', '额外插损', 'dB', { min: 0 }), defaultValue: { kind: 'fixed', value: 0 } },
    ],
    transfers: [{ kind: 'splitter', fromPortId: 'OPT_IN', toPortId: 'OPT_OUT_1', secondPortId: 'OPT_OUT_2',
      firstPercent: parameter('firstPercent'), excessLossDb: parameter('loss') }],
  },
  {
    kind: 'component', id: 'library-field-coupler', name: '定向耦合器（2×2）', fieldModel: 'coupler',
    ports: [port('IN_A', '输入 A', 'OPTICAL', 'in'), port('IN_B', '输入 B', 'OPTICAL', 'in'),
      port('OUT_A', '直通 A / 交叉 B (+j)', 'OPTICAL', 'out'), port('OUT_B', '交叉 A (+j) / 直通 B', 'OPTICAL', 'out')],
    parameters: [splitRatio, excessLoss],
  },
  { kind: 'component', id: 'library-ring-all-pass', name: '全通微环', fieldModel: 'ring-all-pass', ports: ringPorts, parameters: ringParameters },
  { kind: 'component', id: 'library-ring-add-drop', name: '上下路微环', fieldModel: 'ring-add-drop',
    ports: [...ringPorts, port('ADD', '上路 ADD', 'OPTICAL', 'in'), port('DROP', '下路 DROP', 'OPTICAL', 'out')],
    parameters: [...ringParameters, fieldRatio('r2', '上下路耦合器场自耦系数 r₂', 0.98)] },
  { kind: 'component', id: 'library-optical-phase', name: '光相移器', fieldModel: 'phase', ports: opticalPorts,
    parameters: [scalar('phase', '场相移', 'deg', 0)],
    transfers: [{ kind: 'optical', fromPortId: 'OPT_IN', toPortId: 'OPT_OUT', insertionLossDb: fixed(0) }] },
  { kind: 'component', id: 'library-optical-delay', name: '光时间延迟', fieldModel: 'delay', ports: opticalPorts,
    parameters: [scalar('delay', '传播时间 τ', 'ps', 0, 0)],
    transfers: [{ kind: 'optical', fromPortId: 'OPT_IN', toPortId: 'OPT_OUT', insertionLossDb: fixed(0) }] },
  { kind: 'component', id: 'library-rf-tones', name: '加载 RF 音调源', fieldModel: 'rf-tones',
    ports: [port('RF_OUT', '加载 RF 输出', 'RF', 'out')],
    parameters: [scalar('impedance', '加载参考阻抗', 'ohm', 50, Number.MIN_VALUE), ...rfToneParameters(1)] },
  { kind: 'component', id: 'library-rf-two-tones', name: '加载双音 RF 源', fieldModel: 'rf-tones',
    ports: [port('RF_OUT', '加载 RF 输出', 'RF', 'out')],
    parameters: [scalar('impedance', '加载参考阻抗', 'ohm', 50, Number.MIN_VALUE), ...rfToneParameters(1), ...rfToneParameters(2)] },
  { kind: 'component', id: 'library-rf-divider', name: '同相 RF 二等分配器', fieldModel: 'rf-divider',
    ports: [port('RF_IN', '输入', 'RF', 'in'), port('RF_A', '输出 A', 'RF', 'out'), port('RF_B', '输出 B', 'RF', 'out')] },
  {
    kind: 'component', id: 'library-sfp', iconKey: 'sfp', name: '数字光模块',
    ports: [port('DATA_TX_IN', 'TX', 'CONTROL', 'in'), { ...port('OPT_TX_OUT', 'OPT OUT', 'OPTICAL', 'out'), opticalEmitter: emitter },
      port('OPT_RX_IN', 'OPT IN', 'OPTICAL', 'in'), port('DATA_RX_OUT', 'RX', 'CONTROL', 'out'), fiveVoltInput],
    parameters: [ { ...laserPower, name: '发射光功率', defaultValue: fixed(0) },
      { ...numeric('sensitivity', '接收灵敏度', 'dBm'), valueKind: 'opticalValue', defaultValue: fixed(-20) },
      { ...numeric('overload', '接收过载上限（可选）', 'dBm'), valueKind: 'opticalValue', defaultValue: fixed(0) } ],
    transfers: [{ kind: 'digitalTx', fromPortId: 'DATA_TX_IN', toPortId: 'OPT_TX_OUT' },
      { kind: 'digitalRx', fromPortId: 'OPT_RX_IN', toPortId: 'DATA_RX_OUT',
        sensitivityDbm: parameter('sensitivity'), overloadDbm: parameter('overload') }],
  },
  {
    kind: 'component', id: 'library-dml', iconKey: 'dml', name: '直调激光器',
    ports: [rfPorts[0], { ...opticalPorts[1], opticalEmitter: laserEmitter }, fiveVoltInput],
    parameters: [{ id: 'mode', name: 'DML 工作点模式', kind: 'enum', options: dmlModes, defaultValue: 'measured', overridable: true },
      { ...laserPower, name: '平均输出信号光功率 P0' }, rin,
      { ...numeric('slope', '加载 50 Ω 的直调系数 K(f)', 'W/V', { min: 0 }), valueKind: 'rfValue', defaultValue: fixed(0.01) },
      numeric('biasCurrent', '偏置电流 Ibias', 'A', { min: 0 }), numeric('thresholdCurrent', '阈值电流 Ith', 'A', { min: 0 }),
      numeric('slopeEfficiency', '光功率斜率 S', 'W/A', { min: 0 }),
      { ...numeric('currentDrive', '驱动跨导 gIV', 'A/V', { min: 0 }), valueKind: 'rfValue' }, ...rfDistortionParameters],
    transfers: [{ kind: 'dml', ...rfDistortion, fromPortId: 'RF_IN', toPortId: 'OPT_OUT', modulationSlope: parameter('slope'), mode: parameter('mode'),
      biasCurrent: parameter('biasCurrent'), thresholdCurrent: parameter('thresholdCurrent'), slopeEfficiency: parameter('slopeEfficiency'),
      currentDrive: parameter('currentDrive') }],
  },
  {
    kind: 'component', id: 'library-mzm', iconKey: 'mzm', name: '光调制器（MZM）', fieldModel:'mzm',
    ports: [port('RF_IN', '单臂 / 差分驱动', 'RF', 'in'), port('LASER_IN', '激光输入', 'OPTICAL', 'in'), port('OPT_OUT', '光输出', 'OPTICAL', 'out'), fiveVoltInput,
      port('RF1', '独立臂 1', 'RF', 'in'), port('RF2', '独立臂 2', 'RF', 'in')],
    parameters: [modulatorLoss, vPi, scalar('biasDeg', '臂间偏置 φ₁ − φ₂', 'deg', 90),
      { id:'driveMode', name:'电极驱动方式', kind:'enum', options:['单臂','差分推挽','双臂独立'], defaultValue:'差分推挽', overridable:true },
      scalar('commonBias', '臂 2 静态相位', 'deg', 0),
      { ...numeric('vPi2', '臂 2 半波电压（留空随 Vπ）', 'V'), valueKind:'rfValue' },
      numeric('extinction', '消光比（留空为平衡双臂）', 'dB', {min:0}),
      scalar('impedance','RF_IN 加载参考阻抗','ohm',50,Number.MIN_VALUE),
      scalar('impedance1','RF1 加载参考阻抗','ohm',50,Number.MIN_VALUE),
      scalar('impedance2','RF2 加载参考阻抗','ohm',50,Number.MIN_VALUE),
      ...armResponse(1), ...armResponse(2), ...fieldLimits],
    transfers: [{ kind: 'eo', fromPortId: 'RF_IN', toPortId: 'OPT_OUT', supplyPortId: 'LASER_IN',
      insertionLossDb: parameter('intrinsicLoss'), vPi: parameter('vPi'), biasDeg: parameter('biasDeg') }],
  },
  { kind:'component', id:'library-pm', name:'相位调制器（PM）', fieldModel:'pm',
    ports:[...opticalPorts, port('RF_IN','射频驱动','RF','in')],
    parameters:[modulatorLoss,vPi,scalar('biasDeg','静态相位','deg',0),
      scalar('impedance','RF_IN 加载参考阻抗','ohm',50,Number.MIN_VALUE),...armResponse(1),...fieldLimits] },
  {
    kind: 'component', id: 'library-pd', iconKey: 'photodiode', name: '光电探测器（PD）', fieldModel: 'square-law-pd',
    ports: [port('OPT_IN', '光输入', 'OPTICAL', 'in'), port('RF_OUT', '射频输出', 'RF', 'out'), fiveVoltInput],
    parameters: [{ id: 'receiver', name: '外接 50 Ω 时的接收结构', kind: 'enum', options: receiverModes, overridable: true, defaultValue: 'external50' },
      { ...numeric('responsivity', '响应度', 'A/W', { min: 0 }), valueKind: 'opticalValue', defaultValue: fixed(0.8) }, { ...numeric('response', '无源 PD 归一化幅频响应（缺省平坦）', 'dB'), valueKind: 'rfValue', defaultValue: fixed(0) },
      { ...numeric('loadedGain', '有源接收机加载转换增益', 'V/W'), valueKind: 'rfValue' }, rfPhase,
      numeric('darkCurrent', 'PD 暗电流', 'A', { min: 0 }), numeric('terminationK', '内部终端温度', 'K', { min: 0 }),
      { ...numeric('addedNoise', '加载输出附加 PSD', 'W/Hz', { min: 0 }), valueKind: 'rfValue' },
      { ...numeric('noiseZ', '已加载噪声跨阻', 'ohm', { min: 0 }), valueKind: 'rfValue' }],
    transfers: [{ kind: 'oe', fromPortId: 'OPT_IN', toPortId: 'RF_OUT', receiver: parameter('receiver'),
      responsivity: parameter('responsivity'), responseDb: parameter('response'), loadedGain: parameter('loadedGain'), phaseDeg: parameter('rfPhase'),
      darkCurrent: parameter('darkCurrent'), terminationK: parameter('terminationK'), addedNoisePsd: parameter('addedNoise'),
      noiseTransimpedance: parameter('noiseZ') }],
  },
  {
    kind: 'component', id: 'library-optical-switch', iconKey: 'opticalSwitch', name: '光通断开关', ports: [...opticalPorts, fiveVoltInput],
    parameters: [{ ...attenuation, valueKind: 'opticalValue', defaultValue: fixed(-1) }],
    switchStates: [
      { id: 'pass', name: '导通', routes: [{ fromPortId: 'OPT_IN', toPortId: 'OPT_OUT', gainDb: parameter('gain') }] },
      { id: 'block', name: '阻断', routes: [] },
    ],
  },
  {
    kind: 'component', id: 'library-optical-attenuator', iconKey: 'opticalAttenuator', name: '光衰减器', fieldModel: 'attenuator',
    ports: [port('OPT_IN', '光口 A', 'OPTICAL', 'bidirectional'), port('OPT_OUT', '光口 B', 'OPTICAL', 'bidirectional')],
    parameters: [{ ...attenuation, defaultValue: { kind: 'fixed', value: -3 } }],
    transfers: [{ kind: 'optical', fromPortId: 'OPT_IN', toPortId: 'OPT_OUT', gainDb: parameter('gain'), noiseRole: 'passive' },
      { kind: 'optical', fromPortId: 'OPT_OUT', toPortId: 'OPT_IN', gainDb: parameter('gain'), noiseRole: 'passive' }],
  },
  {
    kind: 'component', id: 'library-optical-amplifier', iconKey: 'opticalAmplifier', name: '光放大器', ports: [...opticalPorts, fiveVoltInput],
    parameters: [{ ...numeric('gain', '光增益', 'dB'), defaultValue: { kind: 'fixed', value: 5 } }],
    transfers: [{ kind: 'optical', fromPortId: 'OPT_IN', toPortId: 'OPT_OUT', gainDb: parameter('gain'), noiseRole: 'active' }],
  },
  {
    kind: 'component', id: 'library-fiber', name: '光纤段', fieldModel: 'fiber', ports: opticalPorts,
    parameters: [numeric('lengthKm', '光纤长度 L', 'km', { min: 0 }),
      numeric('dispersion', '色散系数 D', 'ps/(nm·km)'),
      { ...insertionLoss, name: '整段本征光损耗', defaultValue: fixed(0) }, wavelength,
      scalar('carrierPhase', '整段参考载波传播相位 φ₀（零为理想约定）', 'deg', 0),
      scalar('groupDelay', '整段群延时 β₁L', 'ps', 0, 0)],
    transfers: [{ kind: 'optical', fromPortId: 'OPT_IN', toPortId: 'OPT_OUT', insertionLossDb: parameter('loss'),
      fiber: { lengthKm: parameter('lengthKm'), dispersion: parameter('dispersion') } }],
  },
  {
    kind: 'component', id: 'library-circulator', iconKey: 'circulator', name: '光环形器',
    ports: [port('P1', 'P1', 'OPTICAL', 'in'), port('P2', 'P2', 'OPTICAL', 'bidirectional'),
      port('P3', 'P3', 'OPTICAL', 'out')],
    parameters: [insertionLoss],
    transfers: [{ kind: 'optical', fromPortId: 'P1', toPortId: 'P2', insertionLossDb: parameter('loss') },
      { kind: 'optical', fromPortId: 'P2', toPortId: 'P3', insertionLossDb: parameter('loss') }],
  },
  {
    kind: 'component', id: 'library-isolator', iconKey: 'isolator', name: '光隔离器', ports: opticalPorts,
    parameters: [insertionLoss],
    transfers: [{ kind: 'optical', fromPortId: 'OPT_IN', toPortId: 'OPT_OUT', insertionLossDb: parameter('loss') }],
  },
  {
    kind: 'component', id: 'library-rf-amplifier', iconKey: 'amplifier', name: '射频放大器', fieldModel: 'linear-rf', ports: poweredRfPorts,
    parameters: [{ ...gain, valueKind: 'rfValue', defaultValue: fixed(5) }, rfPhase,
      { ...numeric('nf', '噪声系数', 'dB', { min: 0 }), valueKind: 'rfValue', defaultValue: fixed(3) }, ...rfDistortionParameters],
    transfers: [{ kind: 'rf', ...rfDistortion, fromPortId: 'RF_IN', toPortId: 'RF_OUT', gainDb: parameter('gain'), phaseDeg: parameter('rfPhase'), nfDb: parameter('nf') }],
  },
  {
    kind: 'component', id: 'library-rf-attenuator', iconKey: 'rfAttenuator', name: '射频衰减器', fieldModel: 'linear-rf', ports: rfPorts,
    parameters: [{ ...attenuation, valueKind: 'rfValue', defaultValue: fixed(-3) }, rfPhase, ...rfDistortionParameters],
    transfers: [{ kind: 'rf', ...rfDistortion, fromPortId: 'RF_IN', toPortId: 'RF_OUT', gainDb: parameter('gain'), phaseDeg: parameter('rfPhase') }],
  },
  {
    kind: 'component', id: 'library-dc-supply', iconKey: 'dcSupply', name: 'AC/DC 电源',
    ports: [{ ...dcOutput, supplyCapacity: { unit: 'W', value: fixed(60) } },
      { id: 'AC_IN', type: 'AC_POWER', direction: 'in', inputVoltageV: { kind: 'fixed', value: 220 } }],
    dcSupply: true,
  },
  {
    kind: 'component', id: 'library-dc-converter', iconKey: 'dcConverter', name: 'DC/DC 变换器',
    ports: [port('DC_IN', '直流输入', 'DC_POWER', 'in'), dcOutput],
    parameters: [{ ...numeric('efficiency', '效率', 'ratio', { min: Number.MIN_VALUE, max: 1 }), defaultValue: fixed(0.9) },
      { ...capacity, defaultValue: fixed(10) }],
    transfers: [{ kind: 'dc', fromPortId: 'DC_IN', toPortId: 'DC_OUT',
      efficiency: parameter('efficiency'), capacity: { unit: 'W', value: parameter('capacity') } }],
  },
  {
    kind: 'component', id: 'library-wdm', name: '波分/解波分复用器（WDM）', ports: wdmPorts, wdm: true,
    parameters: [{ ...numeric('insertionLoss', '统一通道插损', 'dB', { min: 0 }), defaultValue: { kind: 'fixed', value: 1 } }],
    transfers: wdmTransfers(wdmPorts),
  },
] as const satisfies readonly (ComponentDefinition | ModuleDefinition)[];
