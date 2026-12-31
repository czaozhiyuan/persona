import { displayJsonValue, formatNumber } from '../format-number';
import type { AnalysisConfiguration, SpectrumSettings } from '../../../model/v1/analysis';
import type { Project } from '../../../model/v1/types';
import { analysisInputs, listAnalysisParameters } from '../../../engine/v1/analysis-parameters';
import { solveAnalysisPoint } from '../../../engine/v1/analysis-model';
import { squaredMagnitude } from '../../../engine/v1/discrete-fourier';
import {
  defaultSpectrum,
  lineConvention,
  opticalModes,
  portMetrics,
  readPortMetric,
} from '../../../engine/v1/port-observation';
import { signalPortKey } from '../../../engine/v1/signal-graph';
import { spectrumCatalogVersion, type SpectrumRun } from '../../../engine/v1/spectrum-device';

export type Trace = {
  label: string;
  kind: string;
  xUnit: string;
  unit: string;
  method: string;
  displayMethod?: string;
  points: [number, number][];
  opticalCarrierHz?: number;
};

// Optical traces store signed offsets in Hz so each projection starts from the captured physical grid.
export function displayTrace(trace: Trace, coordinate: SpectrumSettings['coordinate']): Trace {
  const carrier = trace.opticalCarrierHz;
  if (carrier === undefined) return trace;
  const xUnit = { offset: 'GHz', absolute: 'THz', wavelength: 'nm' }[coordinate];
  const axis = { offset: '相对载频', absolute: '绝对光频率', wavelength: '真空波长' }[coordinate];
  const points = trace.points.map(([offset, value]): [number, number] => {
    const hz = carrier + offset;
    const x = coordinate === 'offset' ? offset / 1e9 : coordinate === 'absolute' ? hz / 1e12 : 299792458e9 / hz;
    return [x, value];
  });
  if (coordinate === 'wavelength') points.reverse();
  return {
    ...trace, xUnit, points,
    method: axis + '；' + trace.method,
    displayMethod: axis + '；' + (trace.displayMethod ?? trace.method),
  };
}
const dbm = (w: number) => (w === 0 ? -Infinity : 30 + 10 * Math.log10(w));
export function describeSpectrum(
  project: Project,
  config: AnalysisConfiguration,
  run: SpectrumRun,
  id: number,
  time: string
) {
  const s = config.spectrum ?? defaultSpectrum,
    traces: Trace[] = [],
    details: string[] = [];
  // Preserve unrounded metadata for spectrum CSV and SVG snapshots.
  const displayDetails: string[] = [];
  function detail(raw: string, display = raw) {
    details.push(raw);
    displayDetails.push(display);
  }
  const selected = new Set(
    config.observations.flatMap((o) => (o.target.endpoint ? [signalPortKey(o.target.endpoint)] : []))
  );
  for (const o of run.observations) {
    if (!selected.has(signalPortKey(o.endpoint))) continue;
    const name = [...o.endpoint.instancePath, o.endpoint.portId].join('/');
    function trace(
      kind: string,
      xUnit: string,
      unit: string,
      method: string | ((format: (value: number) => string) => string),
      points: [number, number][],
      suffix = '',
      opticalCarrierHz?: number
    ) {
      traces.push({
        label: name + suffix,
        kind,
        xUnit,
        unit,
        method: typeof method === 'string' ? method : method(String),
        displayMethod: typeof method === 'string' ? undefined : method(formatNumber),
        opticalCarrierHz,
        points: points.sort((a, b) => a[0] - b[0]),
      });
    }
    if (o.signal.type === 'OPTICAL') {
      let modes: ReturnType<typeof opticalModes>;
      try {
        modes = opticalModes(o.signal, s);
      } catch (error) {
        detail(name + ' · ' + (error instanceof Error ? error.message : String(error)));
        continue;
      }
      const { fields } = modes;
      if (!fields.length) detail(name + ' · 零光场（无谱线）');
      for (const f of fields) {
        const power: [number, number][] = [],
          phase: [number, number][] = [];
        for (const l of f.lines) {
          power.push([l.frequencyHz, dbm(squaredMagnitude(l.amplitude))]);
          phase.push([l.frequencyHz, (Math.atan2(l.amplitude.im, l.amplitude.re) * 180) / Math.PI]);
        }
        const suffix = ' · ' + f.polarization + ' / ' + (f.coherenceId ?? '独立场');
        const method = (suffix: string) => (fmt: (n: number) => string) =>
          '参考载频 ' + fmt(f.carrierHz) + ' Hz；正光频率；光场 Fourier 系数' + suffix;
        trace('光谱线功率', 'Hz', 'dBm', method('，|E|² W'), power, suffix, f.carrierHz);
        trace('光场复相位', 'Hz', 'deg', method('，arg E'), phase, suffix, f.carrierHz);
      }
    } else if (o.rfPower) {
      const r = o.rfPower;
      const method =
        '正频单边每音功率 2|Vf|²/R；双边复 Fourier 系数；' +
        r.reference.impedanceOhm +
        ' Ω；' +
        (o.signal.phaseModel ?? '实际加载电压参考');
      const pts: [number, number][] = r.tones.map((t) => [t.frequencyHz / 1e9, dbm(t.powerW)]);
      if (r.dcV !== 0) pts.unshift([0, dbm(r.dcV ** 2 / r.reference.impedanceOhm)]);
      trace('电谱线功率', 'GHz', 'dBm', method, pts);
      trace(
        '电压复相位',
        'GHz',
        'deg',
        method,
        (o.signal.lines ?? [])
          .filter((l) => l.frequencyHz > 0)
          .map((l) => [l.frequencyHz / 1e9, (Math.atan2(l.amplitude.im, l.amplitude.re) * 180) / Math.PI])
      );
      if (o.waveform) {
        const w = o.waveform;
        trace(
          '稳态波形',
          'ns',
          'V',
          fmt => '有限双边谱重建；解析长期平均 ' + fmt(w.meanLoadedPowerW) + ' W / ' + fmt(r.reference.impedanceOhm) + ' Ω',
          w.voltageV.map((v, i) => [i * w.dtS * 1e9, v])
        );
      }
      const powerText = (fmt: (n: number) => string) =>
        name + ' · 加载 DC ' + fmt(r.dcV) + ' V · 总平均功率 ' + fmt(r.totalPowerW) + ' W';
      detail(powerText(String), powerText(formatNumber));
      if (o.detection) {
        const dc = o.detection.meanCurrentA;
        const label = name + ' · PD 平均电流 ';
        if (dc.availability === 'available') detail(label + dc.value + ' A', label + formatNumber(dc.value) + ' A');
        else detail(label + dc.reason);
      }
    }
  }
  const rfPorts = new Map(
    config.observations.flatMap((o) =>
      o.target.endpoint && portMetrics.find((m) => m[0] === o.metricId)?.[3] === 'RF'
        ? [[signalPortKey(o.target.endpoint), o.target.endpoint] as const]
        : []
    )
  );
  for (const [key, endpoint] of rfPorts) {
    const name = [...endpoint.instancePath, endpoint.portId].join('/');
    const links = project.namedLinks?.filter((l) => l.to && signalPortKey(l.to) === key) ?? [];
    if (!links.length) detail(name + ' · 连续噪声 PSD（dBm/Hz）缺少绑定到此端口的链路噪声预算。');
    for (const link of links) {
      const trial = link.trial;
      if (!trial) {
        detail(link.name + ' · 噪声预算缺少试算条件。');
        continue;
      }
      const reading = solveAnalysisPoint(project, {
        id: 'noise',
        name: link.name,
        modelId: 'link-budget',
        modelVersion: '1',
        frequencyGHz: trial.frequencyGHz,
        excitation: trial,
        observations: [{ metricId: 'noise-output-psd', target: { kind: 'link', linkId: link.id, endpoint } }],
      }).results[0]?.result;
      if (reading?.status === 'ok') {
        const prefix = '独立链路单边含源总噪声预算 · ' + link.name + ' · ';
        traces.push({
          kind: '连续噪声 PSD',
          label: name + ' · ' + link.name,
          xUnit: 'GHz',
          unit: 'dBm/Hz',
          method: prefix + JSON.stringify(trial),
          displayMethod: prefix + JSON.stringify(trial, displayJsonValue),
          points: [[trial.frequencyGHz, dbm(reading.value)]],
        });
      } else detail(link.name + ' · 连续噪声 PSD：' + (reading && 'reason' in reading ? reading.reason : '不可用'));
    }
  }
  const metrics = config.observations.map((o) => {
    const def = portMetrics.find((m) => m[0] === o.metricId);
    if (!o.target.endpoint || !def) throw Error('未知端口指标。');
    return {
      endpoint: o.target.endpoint,
      id: o.metricId,
      label: def[1],
      method: def[4],
      reading: readPortMetric(run, s, o.metricId, o.target.endpoint),
    };
  });
  const parameters = listAnalysisParameters(project)
    .filter((p) => p.value !== undefined)
    .map(({ binding, origin, value, parameter }) => ({
      binding,
      origin,
      value,
      unit: parameter.kind === 'numeric' ? parameter.unit : undefined,
    }));
  const { figure: _figure, ...analysis } = config;
  return {
    id,
    time,
    traces,
    displayDetails,
    summary: {
      analysis,
      methods: lineConvention + ' 保留器件截断后的有限谱；数值残差按实际谱线功率显示。',
      version: spectrumCatalogVersion,
      parameters,
      devices: run.devices,
      diagnostics: run.diagnostics,
      metrics,
      details,
    },
    project: analysisInputs(project),
  };
}
export type SpectrumFigure = ReturnType<typeof describeSpectrum>;
