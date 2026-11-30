import { useEffect, useRef, useState } from 'react';
import type { AnalysisObservation, FigureComparison, SpectrumSettings } from '../../../model/v1/analysis';
import type { EndpointRef, Project } from '../../../model/v1/types';
import { defaultSpectrum, portMetrics, portRequest } from '../../../engine/v1/port-observation';
import { signalPortKey } from '../../../engine/v1/signal-graph';
import { createSpectrumJobs } from '../../../state/v1/spectrum-jobs';
import type { ProjectStore } from '../../../state/v1/project-store';
import SpectrumWorker from '../../../engine/v1/spectrum.worker?worker&inline';
import type { LinkOptions, Option } from '../links/link-options';
import { describeSpectrum, type SpectrumFigure } from './spectrum-data';
import { SpectrumPlot } from './spectrum-plot';
import type { FigureConfig } from './figure-data';

export function PortSelect({
  label,
  items,
  current,
  onChange,
}: {
  label: string;
  items: Option<EndpointRef>[];
  current?: EndpointRef;
  onChange: (ref?: EndpointRef) => void;
}) {
  const key = current?.portId ? signalPortKey(current) : '';
  return (
    <label>
      {label}
      <select value={key} onChange={(e) => onChange(items.find((o) => o.key === e.target.value)?.value)}>
        <option value="">请选择</option>
        {key && !items.some((o) => o.key === key) && (
          <option value={key}>
            引用失效 · {current?.instancePath.join('/')} / {current?.portId}
          </option>
        )}
        {items.map((o) => (
          <option key={o.key} value={o.key}>
            {o.label} · {o.value.instancePath.join('/')}:{o.value.portId}
          </option>
        ))}
      </select>
    </label>
  );
}
export function SpectrumControls({
  cfg,
  edit,
  options,
  locate,
}: {
  cfg: FigureConfig;
  edit: (cfg: FigureConfig) => void;
  options: LinkOptions;
  locate: (e: EndpointRef) => void;
}) {
  const s = cfg.spectrum ?? defaultSpectrum;
  const set = (patch: Partial<SpectrumSettings>) => edit({ ...cfg, spectrum: { ...s, ...patch } });
  const empty = { instancePath: [], portId: '' };
  function replace(i: number, item: AnalysisObservation) {
    edit({ ...cfg, observations: cfg.observations.map((o, j) => (j === i ? item : o)) });
  }
  function number(
    key: 'targetGHz' | 'bandEndGHz' | 'sidebandGHz' | 'carrierTHz' | 'referenceGHz' | 'waveformMaxGHz' | 'samples',
    label: string,
    optional = false
  ) {
    return (
      <label>
        {label}
        <input
          type="number"
          step="any"
          value={s[key] ?? ''}
          onChange={(e) => {
            const value = e.target.value === '' && optional ? undefined : e.target.valueAsNumber;
            if (value === undefined || Number.isFinite(value)) set({ [key]: value });
          }}
        />
      </label>
    );
  }
  const ids = cfg.observations.map((o) => o.metricId);
  const hasOptical = ids.some((id) => portMetrics.find((m) => m[0] === id)?.[3] === 'OPTICAL');
  const hasRf = ids.some((id) => portMetrics.find((m) => m[0] === id)?.[3] === 'RF');
  return (
    <>
      <div className="figure-tools">
        <label>
          观察方式
          <select
            value={s.view}
            onChange={(e) =>
              edit({
                ...cfg,
                spectrum: { ...s, view: e.target.value as SpectrumSettings['view'] },
                figure: { ...cfg.figure, comparisons: undefined, second: undefined },
              })
            }
          >
            <option value="fixed">固定端口 Figure</option>
            <option value="scan">参数扫描</option>
          </select>
        </label>
        {(!cfg.figure.second || s.view === 'fixed') && (
          <button
            onClick={() =>
              edit({
                ...cfg,
                observations: [
                  ...cfg.observations,
                  { metricId: 'rf-target', target: { kind: 'port', endpoint: empty } },
                ],
              })
            }
          >
            添加观察点
          </button>
        )}
      </div>
      {cfg.observations.map((o, i) => {
        const optical = portMetrics.find((m) => m[0] === o.metricId)?.[3] === 'OPTICAL';
        return (
          <div className="figure-tools" key={i}>
            <label>
              观察指标 {i + 1}
              <select
                value={o.metricId}
                onChange={(e) => {
                  const opt = portMetrics.find((m) => m[0] === e.target.value)![3] === 'OPTICAL';
                  replace(i, {
                    metricId: e.target.value,
                    target: opt === optical ? o.target : { kind: 'port', endpoint: empty },
                  });
                }}
              >
                {portMetrics.map((m) => (
                  <option value={m[0]} key={m[0]}>
                    {m[1]}
                  </option>
                ))}
              </select>
            </label>
            <PortSelect
              label={'观察端口 ' + (i + 1)}
              items={optical ? options.opticalEndpoints : options.rfEndpoints}
              current={o.target.endpoint}
              onChange={(endpoint) => replace(i, { ...o, target: { kind: 'port', endpoint: endpoint ?? empty } })}
            />
            {o.target.endpoint?.portId && <button onClick={() => locate(o.target.endpoint!)}>定位端口</button>}
            <button onClick={() => edit({ ...cfg, observations: cfg.observations.filter((_, j) => i !== j) })}>
              移除观察点 {i + 1}
            </button>
          </div>
        );
      })}
      <div className="figure-fields">
        {hasOptical && (
          <>
            {s.view === 'fixed' && (
              <label>
                光谱横轴
                <select
                  value={s.coordinate}
                  onChange={(e) => set({ coordinate: e.target.value as SpectrumSettings['coordinate'] })}
                >
                  <option value="offset">载频附近频偏 (GHz)</option>
                  <option value="absolute">绝对光频率 (THz)</option>
                  <option value="wavelength">波长 (nm)</option>
                </select>
              </label>
            )}
            {number('carrierTHz', '光参考载频 (THz，留空采用观察场参考)', true)}
            {number('sidebandGHz', '目标光边带频偏 (GHz)')}
          </>
        )}
        {hasRf && (
          <>
            {number('targetGHz', '目标 RF 频率 / 频带起点 (GHz)')}
            {ids.includes('rf-band') && number('bandEndGHz', 'RF 频带终点 (GHz)')}
            {s.view === 'fixed' && (
              <>
                {number('waveformMaxGHz', '波形带宽 (GHz，留空采用全谱)', true)}
                {number('samples', '波形样本数')}
              </>
            )}
          </>
        )}
        {ids.includes('rf-gain') && (
          <>
            <PortSelect
              label="变频增益输入参考"
              items={options.rfEndpoints}
              current={s.reference}
              onChange={(reference) => set({ reference })}
            />
            <label>
              参考输入功率
              <select
                value={s.referenceBasis}
                onChange={(e) => set({ referenceBasis: e.target.value as SpectrumSettings['referenceBasis'] })}
              >
                <option value="tone">指定单音加载功率</option>
                <option value="total">总加载功率（含 DC）</option>
              </select>
            </label>
            {s.referenceBasis === 'tone' && number('referenceGHz', '参考输入音调 (GHz)')}
          </>
        )}
      </div>
    </>
  );
}

export function FixedSpectrum({
  cfg,
  project,
  store,
  edit,
}: {
  cfg: FigureConfig;
  project: Project;
  store: ProjectStore;
  edit: (cfg: FigureConfig) => void;
}) {
  const [last, setLast] = useState<{
    figure: SpectrumFigure;
    project: Project;
    key: string;
    revision: number;
    taskId: number;
  }>();
  const [retained, setRetained] = useState<SpectrumFigure[]>([]),
    [phase, setPhase] = useState('待运行'),
    [error, setError] = useState('');
  const serial = useRef(0),
    runId = useRef(0);
  const key = JSON.stringify([cfg.modelVersion, cfg.observations, cfg.spectrum]);
  const valid = cfg.observations.length > 0 && cfg.observations.every((o) => o.target.endpoint?.portId);
  const captures = cfg.figure.comparisons ?? [];
  const captureKey = JSON.stringify(captures.map((c) => [c.time, c.id]));
  useEffect(() => {
    let active = true;
    const jobs = createSpectrumJobs(
      () => snapshot,
      () => new SpectrumWorker()
    );
    let snapshot: Project = project;
    async function restore() {
      const figures: SpectrumFigure[] = [];
      for (const c of captures) {
        runId.current = Math.max(runId.current, c.id);
        const cached = retained.find((r) => r.time === c.time && r.id === c.id);
        if (cached) {
          figures.push(cached);
          continue;
        }
        snapshot = c.project;
        const reply = await jobs.run(portRequest(c.analysis, true));
        if (!active) return;
        if (reply.status !== 'done') throw Error(reply.status === 'failed' ? reply.reason : '取消对比重算');
        figures.push(describeSpectrum(snapshot, c.analysis, reply.result, c.id, c.time));
      }
      if (active) setRetained(figures);
    }
    void restore().catch((e) => {
      if (active) setError(String(e));
    });
    return () => {
      active = false;
      jobs.cancel();
    };
  }, [cfg.id, captureKey]);
  async function start() {
    const token = ++serial.current;
    setPhase('正在计算');
    setError('');
    try {
      const reply = await store.spectrum.run(portRequest(cfg, true));
      if (serial.current !== token || store.getSnapshot().project !== project) return;
      if (reply.status === 'cancelled') {
        setPhase('已取消');
        return;
      }
      if (reply.status === 'failed') throw Error(reply.reason);
      const figure = describeSpectrum(project, cfg, reply.result, ++runId.current, new Date().toISOString());
      setLast({ figure, project, key, revision: reply.job.revision, taskId: reply.job.taskId });
      setPhase(reply.result.diagnostics.length ? '已完成 · 含诊断' : '新计算');
    } catch (e) {
      if (serial.current === token) {
        setError(String(e));
        setPhase('计算错误');
      }
    }
  }
  const runNow = useRef(start);
  runNow.current = start;
  useEffect(() => {
    serial.current++;
    setPhase('待运行');
    setError('');
    const timer = cfg.figure.auto && valid ? setTimeout(() => void runNow.current(), 300) : undefined;
    return () => {
      clearTimeout(timer);
      serial.current++;
      store.spectrum.cancel();
    };
  }, [store, project, key, cfg.figure.auto, valid]);
  const stale =
    !!last && (last.key !== key || last.project !== project || !['新计算', '已完成 · 含诊断'].includes(phase));
  function compare() {
    if (!last) return;
    const { figure } = last,
      { figure: controls, ...analysis } = cfg;
    const { comparisons: _c, second: _s, ...onlyControls } = controls;
    const c: FigureComparison = {
      id: figure.id,
      time: figure.time,
      taskId: last.taskId,
      revision: last.revision,
      axisLabel: '观察坐标',
      names: [],
      project: figure.project,
      analysis,
      controls: onlyControls,
    };
    setRetained([...retained, figure]);
    edit({ ...cfg, figure: { ...cfg.figure, comparisons: [...captures, c] } });
  }
  return (
    <>
      <div className="figure-tools">
        <label>
          <input
            type="checkbox"
            checked={cfg.figure.auto}
            onChange={(e) => edit({ ...cfg, figure: { ...cfg.figure, auto: e.target.checked } })}
          />
          自动更新
        </label>
        <button className="primary" disabled={!valid || phase === '正在计算'} onClick={() => void start()}>
          运行观察
        </button>
        <button
          disabled={phase !== '正在计算'}
          onClick={() => {
            serial.current++;
            store.spectrum.cancel();
            setPhase('已取消');
          }}
        >
          取消观察
        </button>
        <button disabled={!last || stale || captures.some((c) => c.time === last.figure.time)} onClick={compare}>
          保留本次曲线作对比
        </button>
        {!!captures.length && (
          <button onClick={() => edit({ ...cfg, figure: { ...cfg.figure, comparisons: undefined } })}>
            清除对比（{captures.length}）
          </button>
        )}
      </div>
      <p role="status">
        {phase}
        {stale ? ' · 上次结果已过期' : ''}
      </p>
      {error && <p role="alert">{error}</p>}
      {last && <SpectrumPlot current={last.figure} comparison={retained} title={cfg.name} stale={stale} />}
    </>
  );
}
