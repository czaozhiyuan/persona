import type { AnalysisConfiguration } from '../../model/v1/analysis';
import type { AnalysisModel } from './analysis-model';
import { budgetValue, unavailable } from './budget-metric';
import { canonicalHz, SpectrumError } from './discrete-fourier';
import { opticalBeatSpectrum, opticalMeanPower } from './signal-spectrum';
import { signalPortKey } from './signal-graph';
import { runSpectrumGraph } from './spectrum-run';
import type { SpectrumRun } from './spectrum-device';

export const fieldAnalysisId = 'modulator-field';
export function fieldRequest(config: Pick<AnalysisConfiguration, 'observations'>) {
  return { sources: [], observations: config.observations.flatMap(o => o.target.kind === 'port' ? [o.target.endpoint] : []) };
}
export const prepareFieldReading: AnalysisModel['prepare'] = (project, _excitation, settings) => {
  let run: SpectrumRun | undefined = settings.fieldRun;
  return (metricId, target) => {
    if (target.kind !== 'port') return unavailable('W', '请选择光端口。', 'unsupported');
    try {
      run ??= runSpectrumGraph(project, fieldRequest({ observations: settings.observations ?? [{ metricId, target }] }));
      const ref = target.endpoint, signal = run.observations.find(o => signalPortKey(o.endpoint) === signalPortKey(ref))?.signal;
      if (signal?.type !== 'OPTICAL') {
        const d = [...run.diagnostics].reverse().find(d => d.portId === ref.portId && JSON.stringify(d.instancePath) === JSON.stringify(ref.instancePath));
        return unavailable('W', d?.reason ?? '观察端口缺少有效光场。', d?.status ?? 'missing');
      }
      if (metricId === 'field-power') {
        const r = opticalMeanPower(signal);
        if ('reason' in r) return unavailable('W', r.reason, r.status);
        return budgetValue('W', r.status === 'ok' ? r.value : 0);
      }
      const hz = settings.frequencyGHz;
      if (hz === undefined || !Number.isFinite(hz) || hz < 0) return unavailable('W', '请选择非负的观察拍频。', 'outside-domain');
      const spectrum = opticalBeatSpectrum(signal);
      if (spectrum.status !== 'ok') return unavailable('W', spectrum.reason, spectrum.status);
      const f = canonicalHz(hz * 1e9), c = spectrum.value.lines.find(l => l.frequencyHz === f)?.amplitude;
      return budgetValue('W', c ? Math.hypot(c.re, c.im) * (f === 0 ? 1 : 2) : 0);
    } catch (e) {
      return unavailable('W', e instanceof Error ? e.message : String(e), e instanceof SpectrumError ? e.status : 'numerical-failure');
    }
  };
};
