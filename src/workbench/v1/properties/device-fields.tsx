import { editablePortName, portDisplayName, portTypeLabels } from '../labels';
import { useState } from 'react';
import { receiverMode } from '../../../engine/v1/receiver-response';
import { usesReceiverField } from './receiver-properties';
import { dmlModes, receiverModes } from '../../../model/v1/device';
import { dmlMode } from '../../../engine/v1/modulator-working-point';
import { resolveEmpiricalValue } from '../../../engine/v1/empirical-value';
import type { ResolvedInstance } from '../../../engine/v1/hierarchy';
import { transferTypes } from '../../../model/v1/validate-device';
import { canSetSupplyCapacity, isPowerPort, isSupplyOutput, supportsDirection } from '../../../model/v1/types';
import type { ComponentDefinition, PortDefinition, PortDirection, PortType } from '../../../model/v1/types';
import type { Transfer } from '../../../model/v1/device';
import { CapacityField, readCapacity, SupplyCapacityField, readSupplyCapacity } from './dc-fields';
import { AutosaveForm } from './autosave-form';
import { ChannelField } from './channel-field';
import { InputRatingField, ratingUnits, readInputRating } from './input-rating-field';
import { createPortVoltageDraft, PortVoltageField, readPortVoltage, voltageTitle, voltageParameters } from './port-voltage-field';
import { channelId, channelList, choice, enumLabel, opticalKinds, QuantityField, readQuantity, rfKinds } from './value-fields';

export function readPort(data: FormData, port: PortDefinition): PortDefinition {
  const type = choice(data, 'type') as PortType;
  const selected = choice(data, 'direction') as PortDirection;
  const direction = type !== 'OPTICAL' && selected === 'bidirectional' ? 'in' : selected;
  // The form still contains the previous rating controls during a type or direction change.
  const inputRating = type === port.type && direction === port.direction
    ? readInputRating(data, ratingUnits(type, direction)) : undefined;
  const channels = type === 'OPTICAL' ? channelList(data, 'channels') : undefined;
  const previousChannels = port.channelIds;
  const channelIds = channels?.length === previousChannels?.length
    && channels?.every(channel => previousChannels?.includes(channel)) ? previousChannels : channels;
  const previousRating = port.inputRating;
  const sameRating = inputRating?.unit === previousRating?.unit
    && inputRating?.min === previousRating?.min && inputRating?.max === previousRating?.max;
  const voltage = isPowerPort(type) && type === port.type && direction === port.direction ? readPortVoltage(data, direction) : undefined;
  const editedName = choice(data, 'name').trim();
  const name = isPowerPort(type) || isPowerPort(port.type) ? undefined
    : editedName === editablePortName(port) ? port.name : editedName || undefined;
  return {
    ...port, name, type, direction, channelIds,
    inputRating: sameRating ? previousRating : inputRating,
    opticalEmitter: type === 'OPTICAL' && supportsDirection(direction, 'out') && data.get('emitter') === 'yes'
      ? { powerDbm: data.has('sourcePowerKind') ? readQuantity(data, 'sourcePower', opticalKinds) : port.opticalEmitter?.powerDbm,
        rinDbHz: choice(data, 'rinMode') === 'ideal' ? 'ideal' : readQuantity(data, 'rin', rfKinds) } : undefined,
    inputVoltageV: direction === 'in' ? voltage : undefined,
    outputVoltageV: direction === 'out' ? voltage : undefined,
    supplyCapacity: isPowerPort(type) && type === port.type && direction === 'out' && data.has('supplyCapacity') ? readSupplyCapacity(data) : undefined,
    acLoadW: type === 'AC_POWER' && direction === 'in' ? readQuantity(data, 'acLoad', ['fixed']) : undefined,
  };
}

export function PortFields({ port, occurrence, save, remove, newPort = false }: {
  port: PortDefinition; occurrence: ResolvedInstance; save: (port: PortDefinition) => boolean; remove: () => void;
  newPort?: boolean;
}) {
  const [draftVoltage] = useState(() => newPort ? createPortVoltageDraft() : undefined);
  const version = JSON.stringify(port);
  return <AutosaveForm version={version} save={data => {
    const next = readPort(data, port);
    if (draftVoltage && (next.type !== port.type || next.direction !== port.direction)) {
      const voltage = draftVoltage(data, port, next, occurrence.definition);
      if (next.direction === 'in') next.inputVoltageV = voltage;
      if (next.direction === 'out') next.outputVoltageV = voltage;
    }
    const nextVersion = JSON.stringify(next);
    if (nextVersion !== version && save(next)) return nextVersion;
  }}>
    <PortControls port={port} occurrence={occurrence} remove={remove} />
  </AutosaveForm>;
}

function PortControls({ port, occurrence, remove }: { port: PortDefinition; occurrence: ResolvedInstance; remove: () => void }) {
  const { type, direction } = port;
  return <>
    {!isPowerPort(type) && <label>显示名称<textarea rows={2} name="name" defaultValue={editablePortName(port)} placeholder={portDisplayName(port)} /></label>}
    <label>端口类型<select name="type" value={type} onChange={() => { /* Saved by the form's change handler. */ }}>
      {Object.entries(portTypeLabels).map(([type, label]) => <option key={type} value={type}>{label}</option>)}
    </select></label>
    <label>方向<select name="direction" value={direction} onChange={() => { /* Saved by the form's change handler. */ }}>
      <option value="in">输入</option><option value="out">输出</option>
      {type === 'OPTICAL' && <option value="bidirectional">双向</option>}
    </select></label>
    <PortParameterFields port={port} occurrence={occurrence} />
    <div className="actions">
      <button type="button" onClick={remove}>预览删除端口</button>
    </div>
  </>;
}

export function PortParameterFields({ port, occurrence, draft = false }: {
  port: PortDefinition; occurrence: ResolvedInstance; draft?: boolean;
}) {
  const { type, direction } = port;
  const ratings = ratingUnits(type, direction);
  return <>
    {type === 'OPTICAL' && <ChannelField name="channels" label="适用通道（未选择表示不限）" value={port.channelIds} multiple />}
    {type === 'OPTICAL' && supportsDirection(direction, 'out') && occurrence.definition.kind === 'component' &&
      <EmitterFields port={port} occurrence={occurrence} draft={draft} />}
    {ratings.length > 0 && <InputRatingField key={draft ? ratings.join('/') : type} units={ratings} rating={port.inputRating} />}
    {isPowerPort(type) && <PortVoltage key={type + direction} port={port} occurrence={occurrence} draft={draft} />}
    {canSetSupplyCapacity(occurrence.definition, port) && <SupplyCapacityField key={type} wattsOnly={type === 'AC_POWER'} value={port.supplyCapacity} />}
    {type === 'AC_POWER' && direction === 'in' && occurrence.definition.kind === 'component' &&
      <QuantityField name="acLoad" label="交流负载功耗（W，可选）" unit="W" kinds={['fixed']} minimum={0}
        parameters={occurrence.definition.parameters ?? []} value={port.acLoadW} />}
    {draft && !isPowerPort(type) && type !== 'OPTICAL' && !ratings.length && <p className="v1-property-effective">无需额外参数</p>}
  </>;
}

function EmitterFields({ port, occurrence, draft }: { port: PortDefinition; occurrence: ResolvedInstance; draft: boolean }) {
  const [enabled, setEnabled] = useState(!!port.opticalEmitter);
  const active = draft ? enabled : !!port.opticalEmitter;
  const [idealRin, setIdealRin] = useState(port.opticalEmitter?.rinDbHz === 'ideal');
  const modes = occurrence.definition.kind === 'component' ? occurrence.definition.transfers?.flatMap(t =>
    t.kind === 'dml' && t.toPortId === port.id ? [dmlMode(t.mode, occurrence)] : []) ?? [] : [];
  const measured = !modes.length || modes.includes('measured');
  return <>
    <label>光源端口<select name="emitter" value={active ? 'yes' : ''} onChange={event => setEnabled(event.target.value === 'yes')}>
      <option value="">普通光输出</option><option value="yes">连续光源输出</option>
    </select></label>
    {active && <details><summary>光源噪声</summary>
      <label>RIN 取值<select name="rinMode" value={idealRin ? 'ideal' : 'specified'} onChange={e => setIdealRin(e.target.value === 'ideal')}>
        <option value="specified">器件参数</option><option value="ideal">理想无 RIN</option>
      </select></label>
      <QuantityField hidden={idealRin} name="rin" label="单边 RIN（dB/Hz）" unit="dB/Hz" kinds={rfKinds}
        value={port.opticalEmitter?.rinDbHz === 'ideal' ? undefined : port.opticalEmitter?.rinDbHz} parameters={occurrence.definition.parameters ?? []} />
    </details>}
    {active && modes.includes(undefined) && <p>DML 工作点模式未设置。</p>}
    {active && modes.length > 1 && <p>多条 DML 转换共用此输出，可从对应 RF 输入的命名链路查看工作点。</p>}
    {active && !measured && modes.some(m => m === 'current' || m === 'direct50') && <p>平均信号光功率由 DML 电流工作点计算。</p>}
    {active && measured && <QuantityField name="sourcePower" label="平均信号光功率" unit="dBm" kinds={opticalKinds}
      value={port.opticalEmitter?.powerDbm} parameters={occurrence.definition.parameters ?? []} />}
  </>;
}

function PortVoltage({ port, occurrence, draft }: { port: PortDefinition; occurrence: ResolvedInstance; draft: boolean }) {
  const value = port.direction === 'in' ? port.inputVoltageV : port.outputVoltageV;
  const supply = isSupplyOutput(occurrence.definition, port);
  const parameters = supply ? [] : voltageParameters(occurrence.definition.parameters);
  const saved = value?.kind === 'parameter' ? value.parameterId : '';
  const [reference, setReference] = useState(saved);
  if (supply && reference) setReference('');
  const parameterId = draft ? reference : saved;
  const effective = parameterId ? resolveEmpiricalValue('V', { kind: 'parameter', parameterId }, {}, occurrence) : undefined;
  const mapped = !supply && !value ? occurrence.mappedVoltages?.get(port.id) : undefined;
  return <>
    {mapped !== undefined && <p className="v1-property-effective">内部端口电压 · {mapped} {port.type === 'AC_POWER' ? 'V RMS' : 'V'}</p>}
    {!!parameters.length && <label>{port.direction === 'in' ? '标称输入电压来源' : '输出电压来源'}
      <select name={port.direction === 'in' ? 'inputVoltageParameter' : 'outputVoltageParameter'} value={parameterId} onChange={event => setReference(event.target.value)}>
        <option value="">固定值或留空</option>
        {parameters.map(parameter => <option key={parameter.id} value={parameter.id}>{parameter.name}</option>)}
      </select>
    </label>}
    {effective ? <p className="v1-property-effective">{voltageTitle(port.type, port.direction)} · {
      effective.availability === 'available' ? effective.value : '未设置'
    }</p> : <PortVoltageField type={port.type} direction={port.direction} value={value?.kind === 'fixed' ? value.value : undefined} />}
  </>;
}

function readDmlMode(value: string) {
  return value.startsWith('param:') ? { kind: 'parameter' as const, parameterId: value.slice(6) }
    : dmlModes.find(mode => mode === value);
}

function readReceiver(value: string) {
  return value.startsWith('param:') ? { kind: 'parameter' as const, parameterId: value.slice(6) }
    : receiverModes.find(mode => mode === value);
}

export function readTransfer(data: FormData, transfer: Transfer): Transfer {
  const ports = { fromPortId: choice(data, 'from'), toPortId: choice(data, 'to') };
  switch (transfer.kind) {
    case 'control': return { ...transfer, ...ports };
    case 'digitalTx': return { ...transfer, ...ports, channelIds: channelList(data, 'channels') };
    case 'digitalRx': return { ...transfer, ...ports, channelIds: channelList(data, 'channels'),
      sensitivityDbm: readQuantity(data, 'sensitivity', opticalKinds), overloadDbm: readQuantity(data, 'overload', opticalKinds) };
    case 'splitter': return { ...transfer, ...ports, secondPortId: choice(data, 'secondPort'),
      firstPercent: readQuantity(data, 'percent', ['fixed']), excessLossDb: readQuantity(data, 'excess', ['fixed']) };
    case 'rf': return { ...transfer, ...ports, gainDb: readQuantity(data, 'gain', rfKinds), nfDb: readQuantity(data, 'nf', rfKinds),
      phaseDeg: readQuantity(data, 'phaseDeg', rfKinds),
      iip3Dbm: data.has('idealIip3') ? 'ideal' : readQuantity(data, 'iip3', rfKinds), inputP1Dbm: readQuantity(data, 'inputP1', rfKinds) };
    case 'optical': return { ...transfer, ...ports, channelIds: channelList(data, 'channels'),
      gainDb: readQuantity(data, 'gain', opticalKinds), insertionLossDb: readQuantity(data, 'insertionLoss', opticalKinds),
      noiseRole: choice(data, 'noiseRole') === 'passive' ? 'passive' : choice(data,'noiseRole') === 'active' ? 'active' : undefined };
    case 'eo': return { ...transfer, ...ports, channelIds: channelList(data, 'channels'), supplyPortId: choice(data, 'supply') || undefined,
      insertionLossDb: readQuantity(data, 'insertionLoss', opticalKinds), vPi: readQuantity(data, 'vPi', rfKinds), biasDeg: readQuantity(data, 'biasDeg', ['fixed']) };
    case 'dml': return { ...transfer, ...ports, channelIds: channelList(data, 'channels'), mode: readDmlMode(choice(data, 'dmlMode')),
      iip3Dbm: readQuantity(data, 'iip3', rfKinds), inputP1Dbm: readQuantity(data, 'inputP1', rfKinds),
      modulationSlope: data.has('slopeKind') ? readQuantity(data, 'slope', rfKinds) : transfer.modulationSlope,
      biasCurrent: data.has('biasCurrentKind') ? readQuantity(data, 'biasCurrent', ['fixed']) : transfer.biasCurrent,
      thresholdCurrent: data.has('thresholdCurrentKind') ? readQuantity(data, 'thresholdCurrent', ['fixed']) : transfer.thresholdCurrent,
      slopeEfficiency: data.has('slopeEfficiencyKind') ? readQuantity(data, 'slopeEfficiency', ['fixed']) : transfer.slopeEfficiency,
      currentDrive: data.has('currentDriveKind') ? readQuantity(data, 'currentDrive', rfKinds) : transfer.currentDrive };
    case 'oe': {
      return { ...transfer, ...ports, channelIds: channelList(data, 'channels'), receiver: readReceiver(choice(data, 'receiver')),
        phaseDeg: readQuantity(data, 'phaseDeg', rfKinds),
        responsivity: data.has('responsivityKind') ? readQuantity(data, 'responsivity', opticalKinds) : transfer.responsivity,
        responseDb: data.has('responseDbKind') ? readQuantity(data, 'responseDb', rfKinds) : transfer.responseDb,
        loadedGain: data.has('loadedGainKind') ? readQuantity(data, 'loadedGain', rfKinds) : transfer.loadedGain,
        darkCurrent: data.has('darkCurrentKind') ? readQuantity(data, 'darkCurrent', ['fixed']) : transfer.darkCurrent,
        terminationK: data.has('terminationKKind') ? readQuantity(data, 'terminationK', ['fixed']) : transfer.terminationK,
        addedNoisePsd: readQuantity(data, 'addedNoise', rfKinds),
        activeNoiseCoverage: !data.has('noiseCoverage') ? transfer.activeNoiseCoverage : choice(data,'noiseCoverage') === 'complete' ? 'complete'
          : choice(data,'noiseCoverage') === 'electronics' ? 'electronics' : undefined,
        noiseTransimpedance: data.has('noiseZKind') ? readQuantity(data, 'noiseZ', rfKinds) : transfer.noiseTransimpedance };
    }
    case 'wavelengthConversion': return { ...transfer, ...ports, fromChannelId: channelId(choice(data, 'fromChannel')),
      toChannelId: channelId(choice(data, 'toChannel')), gainDb: readQuantity(data, 'gain', opticalKinds) };
    case 'dc': return data.has('capacityUnit') ? { ...transfer, ...ports,
      efficiency: readQuantity(data, 'efficiency', ['fixed']), capacity: readCapacity(data) } : { ...transfer, ...ports };
  }
}

type TransferFieldProps = {
  draft?: boolean; occurrences?: readonly ResolvedInstance[]; effective?: ResolvedInstance['parameters'];
  transfer: Transfer; definition: ComponentDefinition; save: (read: () => Transfer) => void | boolean;
};

export function TransferFields(props: TransferFieldProps) {
  const version = JSON.stringify(props.transfer);
  const [fields, setFields] = useState({ version, revision: 0 });
  // Preserve sibling drafts on a single curve commit. Reload the whole form after undo or replacement.
  if (fields.version !== version) setFields({ version, revision: fields.revision + 1 });
  return <TransferForm key={fields.revision} {...props} saveCurve={next => {
    if (props.save(() => next) !== false) setFields({ ...fields, version: JSON.stringify(next) });
  }} />;
}

function TransferForm({ transfer, definition, effective, occurrences = [], save, draft, saveCurve }: TransferFieldProps & {
  saveCurve: (next: Transfer) => void;
}) {
  const receiver = transfer.kind === 'oe' ? transfer.receiver : undefined;
  const [selection, setSelection] = useState(typeof receiver === 'object' ? 'param:' + receiver.parameterId : receiver ?? '');
  const reference = readReceiver(selection);
  const modes = typeof reference === 'object'
    ? new Set(occurrences.filter(item => item.definition.id === definition.id).map(item => receiverMode(reference, item)))
    : new Set([reference]);
  const [mode] = modes;
  const mixed = modes.size > 1 || (!!draft && typeof reference === 'object');
  const dml = transfer.kind === 'dml' ? transfer.mode : undefined;
  const [driveSelection, setDriveSelection] = useState(typeof dml === 'object' ? 'param:' + dml.parameterId : dml ?? 'measured');
  const driveRef = readDmlMode(driveSelection);
  const drives = typeof driveRef === 'object'
    ? new Set(occurrences.filter(item => item.definition.id === definition.id).map(item => dmlMode(driveRef, item)))
    : new Set([driveRef]);
  const allDrives = !!draft && typeof driveRef === 'object';
  const [idealIip3, setIdealIip3] = useState(transfer.kind === 'rf' && transfer.iip3Dbm === 'ideal');
  const [noiseCoverage, setNoiseCoverage] = useState(transfer.kind === 'oe' ? transfer.activeNoiseCoverage ?? '' : '');
  const [inputType, outputType] = transferTypes[transfer.kind];
  const inputPorts = definition.ports.filter(port => supportsDirection(port.direction, 'in') && port.type === inputType);
  const outputPorts = definition.ports.filter(port => supportsDirection(port.direction, 'out') && port.type === outputType);
  const parameters = definition.parameters ?? [];
  return <form onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    save(() => readTransfer(data, transfer));
  }}>
    <label>输入端口<select name="from" defaultValue={transfer.fromPortId} required>
      {inputPorts.map(port => <option key={port.id} value={port.id}>{portDisplayName(port, true, definition.ports, effective && { parameters: effective })} · {portTypeLabels[port.type]}</option>)}
    </select></label>
    <label>输出端口<select name="to" defaultValue={transfer.toPortId} required>
      {outputPorts.map(port => <option key={port.id} value={port.id}>{portDisplayName(port, true, definition.ports, effective && { parameters: effective })} · {portTypeLabels[port.type]}</option>)}
    </select></label>
    {(transfer.kind === 'optical' || transfer.kind === 'eo' || transfer.kind === 'dml' || transfer.kind === 'oe'
      || transfer.kind === 'digitalTx' || transfer.kind === 'digitalRx') &&
      <ChannelField name="channels" label="适用通道（未选择表示不限）" value={transfer.channelIds} multiple />}
    {transfer.kind === 'splitter' && <>
      <label>第二输出端口<select name="secondPort" defaultValue={transfer.secondPortId} required>
        {outputPorts.filter(port => port.type === 'OPTICAL').map(port => <option key={port.id} value={port.id}>{portDisplayName(port, true, definition.ports)}</option>)}
      </select></label>
      <QuantityField name="percent" label="第一输出分光比" unit="%" kinds={['fixed']} minimum={0} value={transfer.firstPercent} parameters={parameters} />
      <QuantityField name="excess" label="额外插损" kinds={['fixed']} minimum={0} value={transfer.excessLossDb} parameters={parameters} />
    </>}
    {transfer.kind === 'digitalRx' && <>
      <QuantityField name="sensitivity" label="接收灵敏度" unit="dBm" kinds={opticalKinds} value={transfer.sensitivityDbm} parameters={parameters} />
      <QuantityField name="overload" label="接收过载上限（可选）" unit="dBm" kinds={opticalKinds} value={transfer.overloadDbm} parameters={parameters} />
    </>}
    {transfer.kind === 'eo' && <label>供光输入<select name="supply" defaultValue={transfer.supplyPortId ?? ''}>
      <option value="">未设置</option>
      {definition.ports.filter(port => supportsDirection(port.direction, 'in') && port.type === 'OPTICAL').map(port => <option key={port.id} value={port.id}>{portDisplayName(port, true, definition.ports)}</option>)}
    </select></label>}
    {transfer.kind === 'wavelengthConversion' && <div className="v1-property-pair">
      <ChannelField name="fromChannel" label="输入通道" value={transfer.fromChannelId} required />
      <ChannelField name="toChannel" label="输出通道" value={transfer.toChannelId} required />
    </div>}
    {(transfer.kind === 'rf' || transfer.kind === 'oe') &&
      <QuantityField name="phaseDeg" label="正频率传输相位（展开角度，缺省零相位）" unit="deg" kinds={rfKinds}
        value={transfer.phaseDeg} parameters={parameters} onCurveApply={draft ? undefined : phaseDeg => saveCurve({ ...transfer, phaseDeg })} />}
    {transfer.kind === 'rf' && <>
      <QuantityField name="gain" label="增益" kinds={rfKinds} value={transfer.gainDb} parameters={parameters}
        onCurveApply={draft ? undefined : gainDb => saveCurve({ ...transfer, gainDb })} />
      <label><input type="checkbox" name="idealIip3" checked={idealIip3} onChange={e => setIdealIip3(e.target.checked)} />理想三阶线性级（IIP3 为 ∞）</label>
    </>}
    {(transfer.kind === 'rf' || transfer.kind === 'dml') && <>
      <QuantityField hidden={transfer.kind === 'rf' && idealIip3} name="iip3" label="输入 IIP3（dBm/每音）" unit="dBm" kinds={rfKinds}
        value={transfer.iip3Dbm === 'ideal' ? undefined : transfer.iip3Dbm} parameters={parameters}
        onCurveApply={draft ? undefined : iip3Dbm => saveCurve({ ...transfer, iip3Dbm })} />
      <QuantityField name="inputP1" label="输入 P1dB（dBm/单音）" unit="dBm" kinds={rfKinds} value={transfer.inputP1Dbm} parameters={parameters} onCurveApply={draft ? undefined : inputP1Dbm => saveCurve({ ...transfer,inputP1Dbm })} />
    </>}
    {transfer.kind === 'rf' && <>
      <QuantityField name="nf" label="噪声系数" kinds={rfKinds} value={transfer.nfDb} parameters={parameters}
        onCurveApply={draft ? undefined : nfDb => saveCurve({ ...transfer, nfDb })} />
    </>}
    {transfer.kind === 'dml' && <>
      <label>DML 工作点模式<select name="dmlMode" value={driveSelection} onChange={event => setDriveSelection(event.target.value)}>
        {dmlModes.map(m => <option key={m} value={m}>{enumLabel(m)}</option>)}
        {parameters.filter(p => p.kind === 'enum' && p.options.every(o => dmlModes.some(m => m === o))).map(p =>
          <option key={p.id} value={'param:' + p.id}>引用参数 · {p.name}</option>)}
      </select></label>
      {drives.has(undefined) && <p>DML 工作点模式未设置，请设置所引用的模式参数。</p>}
      <QuantityField hidden={!allDrives && !drives.has('measured')} name="slope" label="加载 50 Ω 的直调系数 K(f)" unit="W/V" kinds={rfKinds}
        value={transfer.modulationSlope} parameters={parameters} minimum={0}
        onCurveApply={draft ? undefined : modulationSlope => saveCurve({ ...transfer, modulationSlope })} />
      {(allDrives || drives.has('current') || drives.has('direct50')) && <>
        <QuantityField name="biasCurrent" label="偏置电流 Ibias" unit="A" kinds={['fixed']} value={transfer.biasCurrent} parameters={parameters} minimum={0} />
        <QuantityField name="thresholdCurrent" label="阈值电流 Ith" unit="A" kinds={['fixed']} value={transfer.thresholdCurrent} parameters={parameters} minimum={0} />
        <QuantityField name="slopeEfficiency" label="光功率斜率 S" unit="W/A" kinds={['fixed']} value={transfer.slopeEfficiency} parameters={parameters} minimum={0} />
        <QuantityField hidden={!allDrives && !drives.has('current')} name="currentDrive" label="驱动跨导 gIV" unit="A/V" kinds={rfKinds}
          value={transfer.currentDrive} parameters={parameters} minimum={0} onCurveApply={draft ? undefined : currentDrive => saveCurve({ ...transfer, currentDrive })} />
        <p>P0 = (Ibias − Ith) × S。{drives.has('direct50') ? '加载 50 Ω 直接驱动时 K = S / 50 Ω。' : 'K = S × gIV。'}</p>
      </>}
    </>}
    {transfer.kind === 'eo' && <>
      <QuantityField name="insertionLoss" label="最大透过状态光插损" kinds={opticalKinds}
        value={transfer.insertionLossDb} parameters={parameters} minimum={0} />
      <QuantityField name="vPi" label="RF 半波电压 Vπ" unit="V" kinds={rfKinds}
        value={transfer.vPi} parameters={parameters}
        onCurveApply={draft ? undefined : vPi => saveCurve({ ...transfer, vPi })} />
      <QuantityField name="biasDeg" label="偏置相位 φ（缺省正交 90°）" unit="deg" kinds={['fixed']} value={transfer.biasDeg} parameters={parameters} />
    </>}
    {transfer.kind === 'oe' && <>
      <label>接收结构<select name="receiver" value={selection} onChange={event => setSelection(event.target.value)}>
        <option value="">未设置</option>
        {receiverModes.map(mode => <option key={mode} value={mode}>{enumLabel(mode)}</option>)}
        {parameters.filter(p => p.kind === 'enum' && p.options.every(o => receiverModes.some(m => m === o))).map(p =>
          <option key={p.id} value={'param:' + p.id}>引用参数 · {p.name}</option>)}
      </select></label>
      {mixed && <p>字段是否参与计算由实例接收结构决定。</p>}
      {!mode && !mixed && <p>先选择接收结构。{reference && '请设置引用参数的有效值。'}</p>}
      <QuantityField hidden={!mixed && !usesReceiverField(mode, 'responsivity')} name="responsivity"
        label={mode === 'active50' && !mixed ? '响应度（可选，仅用于平均光电流）' : '响应度'} unit="A/W" kinds={opticalKinds} value={transfer.responsivity} parameters={parameters} minimum={0} />
      <QuantityField hidden={!mixed && !usesReceiverField(mode, 'responseDb')} name="responseDb" label="无源 PD 归一化幅频响应（可选，未填按 0 dB 假定平坦）" kinds={rfKinds} value={transfer.responseDb} parameters={parameters}
        onCurveApply={draft ? undefined : responseDb => saveCurve({ ...transfer, responseDb })} />
      <QuantityField hidden={!mixed && !usesReceiverField(mode, 'loadedGain')} name="loadedGain" label="有源 RF 预算必填 · 加载转换增益 C(f)（外接 50 Ω）" unit="V/W" kinds={rfKinds} value={transfer.loadedGain} parameters={parameters}
        onCurveApply={draft ? undefined : loadedGain => saveCurve({ ...transfer, loadedGain })} />
    </>}
    {transfer.kind === 'oe' && <details><summary>接收器噪声模型</summary>
      {(mixed || mode === 'active50') && <label>加载输出附加 PSD 的覆盖范围<select name="noiseCoverage" value={noiseCoverage} onChange={e => setNoiseCoverage(e.target.value)}>
        <option value="">未声明</option><option value="complete">工作点总附加噪声，包含 shot、RIN 及内部热噪声</option>
        <option value="electronics">电子学及内部热噪声，另算 shot 和 RIN</option>
      </select></label>}
      <QuantityField name="addedNoise" label="加载输出附加 PSD（理想附加噪声显式填 0）" unit="W/Hz" kinds={rfKinds} value={transfer.addedNoisePsd} parameters={parameters} minimum={0} />
      <QuantityField hidden={!mixed && mode === 'active50' && noiseCoverage !== 'electronics'} name="darkCurrent" label="暗电流 (A)" unit="A" kinds={['fixed']} value={transfer.darkCurrent} parameters={parameters} minimum={0} />
      <QuantityField hidden={!mixed && mode !== 'parallel50'} name="terminationK" label="内部终端实际温度 (K)" unit="K" kinds={['fixed']} value={transfer.terminationK} parameters={parameters} minimum={0} />
      <QuantityField hidden={!mixed && (mode !== 'active50' || noiseCoverage !== 'electronics')} name="noiseZ" label="已加载噪声跨阻 (Ω)" unit="ohm" kinds={rfKinds} value={transfer.noiseTransimpedance} parameters={parameters} minimum={0} />
    </details>}
    {transfer.kind === 'optical' && <label>光路噪声模型<select name="noiseRole" defaultValue={transfer.noiseRole ?? ''}>
      <option value="">按插损声明或待定</option><option value="passive">无源单路径</option><option value="active">有源光路（ASE 未建模）</option>
    </select></label>}
    {transfer.kind === 'optical' && transfer.fiber && <p>此器件表示一段光纤。色散分析取本段长度，光路预算使用整段插损。</p>}
    {transfer.kind === 'optical' && !transfer.gainDb &&
      <QuantityField name="insertionLoss" label="光插损" kinds={opticalKinds} value={transfer.insertionLossDb} parameters={parameters} minimum={0} />}
    {((transfer.kind === 'optical' && !transfer.insertionLossDb) || transfer.kind === 'wavelengthConversion') &&
      <QuantityField name="gain" label="增益" kinds={opticalKinds} value={transfer.gainDb} parameters={parameters} />}
    {draft && transfer.kind === 'dc' && <>
      <QuantityField name="efficiency" label="转换效率" kinds={['fixed']} unit="ratio" minimum={Number.MIN_VALUE}
        value={transfer.efficiency} parameters={parameters} />
      <CapacityField capacity={transfer.capacity} parameters={parameters} />
    </>}
    {!draft && <button type="submit">保存传输</button>}
  </form>;
}
