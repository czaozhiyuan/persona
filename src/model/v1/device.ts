import type { OpticalChannelId } from './channels';
import type { FixedValue, NumericRange, OpticalValue, RfValue } from './parameters';

export type InputRating = NumericRange & { unit: 'dBm' | 'V' | 'A' | 'W' };

type Quantity<T> = T | { kind: 'parameter'; parameterId: string };
type PortPair = { fromPortId: string; toPortId: string };
type ChannelFilter = { channelIds?: readonly OpticalChannelId[] };

export type DcValue = Quantity<FixedValue>;
export type DcCapacity = { unit: 'W' | 'A'; value: DcValue };
export type SupplyCapacity = { unit: 'W' | 'A'; value: FixedValue };
export type DcLoad = { portId: string; powerW?: DcValue };

export type OpticalRoute = PortPair & ChannelFilter & { gainDb?: Quantity<OpticalValue> };

export type OpticalEmitter = { powerDbm?: Quantity<OpticalValue>; rinDbHz?: 'ideal' | Quantity<RfValue> };
export const dmlModes = ['measured', 'current', 'direct50'] as const;
export type DmlMode = typeof dmlModes[number];
export const receiverModes = ['external50', 'parallel50', 'active50'] as const;
export type ReceiverMode = typeof receiverModes[number];

export type Transfer =
  | (PortPair & { kind: 'control' })
  | (PortPair & { kind: 'rf'; gainDb?: Quantity<RfValue>; phaseDeg?: Quantity<RfValue>; nfDb?: Quantity<RfValue>;
      iip3Dbm?: 'ideal' | Quantity<RfValue>; inputP1Dbm?: Quantity<RfValue> })
  | (OpticalRoute & { kind: 'optical'; insertionLossDb?: Quantity<OpticalValue>; noiseRole?: 'passive' | 'active';
    fiber?: { lengthKm: Quantity<FixedValue>; dispersion: Quantity<FixedValue> } })
  | (PortPair & { kind: 'splitter'; secondPortId: string; firstPercent?: Quantity<FixedValue>; excessLossDb?: Quantity<FixedValue> })
  | (PortPair & ChannelFilter & { kind: 'digitalTx' })
  | (PortPair & ChannelFilter & { kind: 'digitalRx'; sensitivityDbm?: Quantity<OpticalValue>; overloadDbm?: Quantity<OpticalValue> })
  | (PortPair & {
    kind: 'wavelengthConversion';
    fromChannelId: OpticalChannelId;
    toChannelId: OpticalChannelId;
    /** Channel tables are indexed by the input channel. */
    gainDb?: Quantity<OpticalValue>;
  })
  | (PortPair & ChannelFilter & {
    kind: 'eo';
    /** The optical input required by externally supplied modulators such as an MZM. */
    supplyPortId?: string;
    insertionLossDb?: Quantity<OpticalValue>;
    vPi?: Quantity<RfValue>;
    biasDeg?: Quantity<FixedValue>;
  })
  | (PortPair & ChannelFilter & { kind: 'dml'; modulationSlope?: Quantity<RfValue>; mode?: Quantity<DmlMode>;
    biasCurrent?: Quantity<FixedValue>; thresholdCurrent?: Quantity<FixedValue>; slopeEfficiency?: Quantity<FixedValue>;
    currentDrive?: Quantity<RfValue>; iip3Dbm?: Quantity<RfValue>; inputP1Dbm?: Quantity<RfValue> })
  | (PortPair & ChannelFilter & {
    kind: 'oe';
    receiver?: Quantity<ReceiverMode>;
    responsivity?: Quantity<OpticalValue>;
    responseDb?: Quantity<RfValue>;
    loadedGain?: Quantity<RfValue>;
    phaseDeg?: Quantity<RfValue>;
    darkCurrent?: DcValue;
    terminationK?: DcValue;
    addedNoisePsd?: Quantity<RfValue>;
    activeNoiseCoverage?: 'complete' | 'electronics';
    noiseTransimpedance?: Quantity<RfValue>;
  })
  | (PortPair & { kind: 'dc'; efficiency?: DcValue; capacity?: DcCapacity });

export type SwitchState = {
  id: string;
  name: string;
  /** Active optical paths within this state. An empty list opens all paths. */
  routes: readonly OpticalRoute[];
};
