import type { ParameterValue } from './parameters';
import type { OpticalSource } from './topology';
import type { EndpointRef, InstancePath } from './types';

export type ParameterBinding = { instancePath: InstancePath; parameterId: string };
export type PointOverride = { binding: ParameterBinding; value: ParameterValue };
export type ObservationTarget =
  | { kind: 'link'; linkId: string; endpoint?: EndpointRef }
  | { kind: 'port'; endpoint: EndpointRef };

export type AnalysisObservation = { metricId: string; target: ObservationTarget };
export type AnalysisExcitation = { inputPowerDbm?: number; opticalSources?: readonly OpticalSource[]; noiseBandwidthHz?: number; measurementNoisePsd?: number };

/** Only settings and stable references belong in the project. Computed samples are transient. */
export type AnalysisConfiguration = {
  id: string;
  name: string;
  modelId: string;
  modelVersion: string;
  observations: readonly AnalysisObservation[];
  scanParameters?: readonly ParameterBinding[];
  frequencyGHz?: number;
  excitation?: AnalysisExcitation;
};
