import type { ParameterValue } from './parameters';
import type { OpticalSource } from './topology';
import type { EndpointRef, InstancePath, Project } from './types';

export type ParameterBinding = { instancePath: InstancePath; parameterId: string };
export type PointOverride = { binding: ParameterBinding; value: ParameterValue };
export type ObservationTarget =
  | { kind: 'link'; linkId: string; endpoint?: EndpointRef }
  | { kind: 'port'; endpoint: EndpointRef };

export type AnalysisObservation = { metricId: string; target: ObservationTarget };
/** Figure visibility follows the observed port across runs and survives reordering distinct observations. */
export function observationVisibilityKeys(modelId: string, observations: readonly AnalysisObservation[]) {
  const occurrences = new Map<string, number>();
  return observations.map(({metricId,target}) => {
    if (modelId !== 'port-spectrum' || target.kind !== 'port') return metricId;
    const key = JSON.stringify([metricId,target.endpoint.instancePath,target.endpoint.portId]);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key,occurrence+1);
    return occurrence ? key + '/' + occurrence : key;
  });
}

export type PhasePoint = { offsetHz?: number; dbcHz?: number };
export type PhaseInput = { kind: 'unknown' | 'ideal' | 'thermal' | 'white' | 'measured'; points?: readonly PhasePoint[] };
export type PhaseSettings = {
  domain: 'independent' | 'correlated' | 'multiple' | 'conversion' | 'nonlinear';
  source: PhaseInput;
  stages: readonly { input: EndpointRef; output: EndpointRef; noise: PhaseInput }[];
  measuredTotal?: readonly PhasePoint[];
  opticalWhiteProjection?: boolean;
};
export type SpectrumSettings = {
  view: 'fixed' | 'scan';
  coordinate: 'offset' | 'absolute' | 'wavelength';
  targetGHz: number; bandEndGHz: number; sidebandGHz: number; carrierTHz?: number;
  reference?: EndpointRef; referenceBasis: 'tone' | 'total'; referenceGHz: number;
  waveformMaxGHz?: number; samples: number;
};
export type AnalysisExcitation = { inputPowerDbm?: number; opticalSources?: readonly OpticalSource[]; noiseBandwidthHz?: number; measurementNoisePsd?: number };

export type FigureAxisControls = {
  axis: 'parameter' | 'frequencyGHz' | 'inputPowerDbm' | 'opticalPowerDbm' | 'offsetHz';
  grid: 'linear-count' | 'linear-step' | 'log-count' | 'log-ratio' | 'list';
  start: string; stop: string; spacing: string; list: string;
  scale: 'linear' | 'log';
};
export type FigureControls = FigureAxisControls & { auto: boolean; hiddenMetrics: readonly string[] };
export type SecondFigureAxis = FigureAxisControls & { binding?: ParameterBinding; colorScale: 'linear' | 'log' };

export type FigureComparison = {
  id: number; time: string; axisLabel: string; names: string[]; revision: number; taskId: number;
  project: Pick<Project, 'id' | 'name' | 'rootModuleDefinitionId' | 'moduleDefinitions' | 'componentDefinitions' | 'instanceSettings' | 'namedLinks'>;
  analysis: Omit<AnalysisConfiguration, 'figure'>; controls: FigureControls;
};

export type FigureSettings = FigureControls & { comparisons?: readonly FigureComparison[]; second?: SecondFigureAxis };

/** Only settings and stable references belong in the project. Computed samples are transient. */
export type AnalysisConfiguration = {
  id: string;
  name: string;
  modelId: string;
  modelVersion: string;
  observations: readonly AnalysisObservation[];
  scanParameters?: readonly ParameterBinding[];
  figure?: FigureSettings;
  frequencyGHz?: number;
  customWavelengthNm?: number;
  offsetHz?: number;
  phaseNoise?: PhaseSettings;
  spectrum?: SpectrumSettings;
  excitation?: AnalysisExcitation;
};
