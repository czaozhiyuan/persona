import { frequencyStepHz, mergeLines, sampleFourier, SpectrumError, spectrumResult } from './discrete-fourier';
import { rfStatistics, type RfSignal } from './signal-spectrum';

export type WaveformBand = { minHz?: number; maxHz?: number; sampleCount?: number };
export type SteadyWaveform = {
  method: 'finite-spectrum-steady-state'; dtS: number; voltageV: number[];
  meanLoadedPowerW: number; powerMethod: 'analytic-long-time-average';
};

/** Select voltage lines for the display only after detection and propagation. */
export function reconstructRfWaveform(signal: RfSignal, band: WaveformBand = {}) {
  return spectrumResult((): SteadyWaveform => {
    const low = band.minHz ?? 0, high = band.maxHz, count = band.sampleCount ?? 256;
    if (!Number.isFinite(low) || low < 0 || (high !== undefined && (!Number.isFinite(high) || high < low))
      || !Number.isSafeInteger(count) || count < 8 || count > 4096)
      throw new SpectrumError('outside-domain', '稳态波形需要有效的 RF 观察频带和 8–4096 个采样点。');
    if (!signal.lines) throw new SpectrumError('missing', '缺少 RF 电压谱。');
    const lines = mergeLines(signal.lines).filter(l => {
      const f = Math.abs(l.frequencyHz);
      return f >= low && (high === undefined || f <= high);
    });
    const stats = rfStatistics({ ...signal, lines });
    if (stats.status !== 'ok') throw new SpectrumError(stats.status,stats.reason);
    const tones = stats.value.tones;
    let dtS = 0;
    if (tones.length) {
      const maxSpan = Math.min(4 / tones[0].frequencyHz, count / (8 * tones[tones.length-1].frequencyHz));
      // A common period is useful only if it fits both the observation and sampling limits.
      let ticks = 0;
      for (const tone of tones) {
        let b = Math.round(tone.frequencyHz / frequencyStepHz);
        while (b) [ticks,b] = [b,ticks%b];
      }
      const fundamental = ticks * frequencyStepHz;
      const periods = Math.floor(maxSpan * fundamental + 8 * Number.EPSILON);
      dtS = (periods ? periods / fundamental : maxSpan) / count;
    }
    const n = dtS ? count : 1;
    if (lines.length * n > 1_000_000) throw new SpectrumError('numerical-failure', '稳态波形超出采样预算，请缩小观察带宽或减少采样点。');
    return { method: 'finite-spectrum-steady-state', dtS, voltageV: Array.from({length:n}, (_,i) => sampleFourier(lines,i * dtS).re),
      meanLoadedPowerW: stats.value.totalPowerW, powerMethod: 'analytic-long-time-average' };
  });
}
