import { formatNumber } from '../format-number';
import { useEffect, useMemo, useRef, useState } from 'react';
import { analysisModels, isLocalDistortion } from '../../../engine/v1/analysis-model';
import { FixedSpectrum, SpectrumControls } from './spectrum-panel';
import { defaultSpectrum, portAnalysisId } from '../../../engine/v1/port-observation';
import { fieldAnalysisId } from '../../../engine/v1/field-reading';
import SpectrumWorker from '../../../engine/v1/spectrum.worker?worker&inline';
import { createAnalysisSweepRunner, prepareSweep, maxGridPoints, sweepExcitations } from '../../../engine/v1/analysis-sweep';
import { maxSweepReadings, sweepValues } from '../../../engine/v1/sweep-sampling';
import { invalidRingPort, isRing, readRing, ringFigureOffsets, ringPortRoles, ringScanOffsets, ringUndersampled } from '../../../engine/v1/microring';
import { spectrumResult } from '../../../engine/v1/discrete-fourier';
import { signalPortKey } from '../../../engine/v1/signal-graph';
import type { FigureAxisControls, FigureSettings, ParameterBinding } from '../../../model/v1/analysis';
import type { EndpointRef, Project } from '../../../model/v1/types';
import { createProjectStore, type ProjectStore } from '../../../state/v1/project-store';
import type { LinkOptions, Option } from '../links/link-options';
import { ChannelField } from '../properties/channel-field';
import {
  defaultFigure,
  describeRun,
  linkOpticalPort,
  observation,
  prepareFigure,
  type FigureConfig,
  type FigureRun,
  type SweepTask,
} from './figure-data';
import { AxisSampling } from './axis-sampling';
import { GridFigure, type GridRun } from './grid-figure';
import { FigurePlot } from './figure-plot';
import { PhaseFields } from './phase-settings';
import { defaultPhase } from '../../../engine/v1/phase-noise';
import './figure.css';

const shortLimit = 64;
const bindingKey = (b: ParameterBinding) => JSON.stringify([b.instancePath, b.parameterId]);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
type Props = {
  store: ProjectStore;
  project: Project;
  options: LinkOptions;
  selectedLink?: string;
  spectrumTarget?: EndpointRef;
  locate: (ref: EndpointRef) => void;
};

function EndpointSelect({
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
  const key = current ? signalPortKey(current) : '';
  return (
    <label>
      {label}
      <select value={key} onChange={(e) => onChange(items.find((i) => i.key === e.target.value)?.value)}>
        <option value="">请选择</option>
        {current && !items.some((i) => i.key === key) && (
          <option value={key}>
            引用失效 · {current.instancePath.join('/')} / {current.portId}
          </option>
        )}
        {items.map((i) => (
          <option key={i.key} value={i.key}>
            {i.label} · {i.value.instancePath.join('/')}:{i.value.portId}
          </option>
        ))}
      </select>
    </label>
  );
}

export function FigurePanel({ store, project, options, selectedLink, spectrumTarget, locate }: Props) {
  const saved = (project.analyses ?? []).filter((a): a is FigureConfig => !!a.figure);
  const [initial] = useState(() =>
    defaultFigure(project.namedLinks?.find((l) => l.id === selectedLink) ?? project.namedLinks?.[0])
  );
  const [id, setId] = useState(() => saved[0]?.id ?? initial.id);
  const stored = saved.find((a) => a.id === id);
  const [draft, setDraft] = useState<FigureConfig>();
  // Keep the draft target while the user replaces the last selected metric.
  const [emptyTarget, setEmptyTarget] = useState<{ linkId: string; endpoint?: EndpointRef }>();
  const cfg = draft ?? stored ?? initial,
    f = cfg.figure;
  const portModel = cfg.modelId === portAnalysisId && cfg.modelVersion === '1';
  const fixed = portModel && cfg.spectrum?.view !== 'scan';
  const [gridRun, setGridRun] = useState<GridRun>();
  const [last, setLast] = useState<{ run: FigureRun; project: Project; key: string }>();
  const [retained, setRetained] = useState<FigureRun[]>([]);
  const [comparisonStatus, setComparisonStatus] = useState('');
  const [longReplay, setLongReplay] = useState(false);
  const replayTask = useRef<SweepTask>(undefined);
  const runNumber = useRef(0);
  const captures = fixed || f.second ? [] : (f.comparisons ?? []);
  const captureKey = JSON.stringify([cfg.id, captures.map((c) => [c.id, c.time])]);
  useEffect(() => {
    for (const c of captures) runNumber.current = Math.max(runNumber.current, c.id);
    let cancelled = false;
    let replay: ReturnType<typeof createAnalysisSweepRunner> | undefined;
    async function restoreCurves() {
      const existing = new Map(retained.map((r) => [r.capture.time + '/' + r.capture.id, r]));
      const restored: FigureRun[] = [];
      let pendingLong = false;
      for (const capture of captures) {
        const cached = existing.get(capture.time + '/' + capture.id);
        if (cached) {
          restored.push(cached);
          continue;
        }
        const prepared = prepareFigure({ ...capture.analysis, figure: capture.controls });
        if (prepared.count > shortLimit && !longReplay) {
          pendingLong = true;
          continue;
        }
        setComparisonStatus('正在按快照重算对比曲线…');
        replay = createAnalysisSweepRunner(createProjectStore(capture.project), () => new SpectrumWorker());
        const task = replay.start(prepared.definition);
        replayTask.current = task;
        await task.done;
        if (cancelled) return;
        if (task.status !== 'complete') throw new Error(task.failure ?? '对比曲线未能计算。');
        restored.push(describeRun(task, capture));
        replay.dispose();
      }
      if (!cancelled) {
        setRetained(restored);
        setComparisonStatus(pendingLong ? '长扫描对比待重算' : '');
        replayTask.current = undefined;
      }
    }
    void restoreCurves().catch((e) => {
      if (!cancelled) setComparisonStatus('对比快照：' + message(e));
    });
    return () => {
      cancelled = true;
      replay?.dispose();
    };
  }, [captureKey, longReplay]);
  const [phase, setPhase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const runner = useRef<ReturnType<typeof createAnalysisSweepRunner>>(undefined);
  const active = useRef<SweepTask>(undefined);
  const restore = useRef(!!stored);
  useEffect(() => {
    runner.current = createAnalysisSweepRunner(store, () => new SpectrumWorker());
    return () => {
      active.current = undefined;
      runner.current?.dispose();
    };
  }, [store]);
  const model = analysisModels.find((m) => m.id === cfg.modelId && m.version === cfg.modelVersion);
  const microring = cfg.modelId === 'microring';
  const ringPorts = useMemo(() => options.opticalEndpoints.filter(p => {
    const def = store.resolveInstance(p.value.instancePath)?.definition;
    return def?.kind === 'component' && isRing(def.fieldModel) && !invalidRingPort(def)
      && ringPortRoles(def.fieldModel === 'ring-add-drop').some(port => port.role === 'out' && port.id === p.value.portId);
  }), [store,options]);
  const parameters = useMemo(() => model?.parameters(project) ?? [], [model, project]);
  const controllable = useMemo(
    () => new Set(parameters.filter((p) => p.scannable).map((p) => bindingKey(p.binding))),
    [parameters]
  );
  const choices = parameters.filter((p) => controllable.has(bindingKey(p.origin)));
  const binding = cfg.scanParameters?.[0];
  const param = binding && choices.find((p) => bindingKey(p.binding) === bindingKey(binding));
  const labelParameter = (b: ParameterBinding) =>
    options.showPath(b.instancePath) + ' [' + (b.instancePath.join('/') || '/') + ']';
  const axisLabel =
    f.axis === 'parameter'
      ? param
        ? labelParameter(param.binding) + ' · ' + param.parameter.name
        : '失效参数'
      : microring && f.axis === 'frequencyGHz' ? '相对参考谐振的光频偏' : sweepExcitations[f.axis].name;
  const xUnit =
    f.axis === 'parameter'
      ? param?.parameter.kind === 'numeric'
        ? param.parameter.unit
        : ''
      : sweepExcitations[f.axis].unit;
  const second = f.second;
  const yParam = second?.binding && choices.find(p => bindingKey(p.binding) === bindingKey(second.binding!));
  const yLabel = second?.axis === 'parameter' ? yParam && labelParameter(yParam.binding) + ' · ' + yParam.parameter.name
    : second && sweepExcitations[second.axis].name;
  const yUnit = second?.axis === 'parameter' ? (yParam?.parameter.kind === 'numeric' ? yParam.parameter.unit : '')
    : second ? sweepExcitations[second.axis].unit : '';
  const linked = model?.capabilities.includes('rf-link');
  const linkTarget = cfg.observations.find((o) => o.target.kind === 'link')?.target;
  const linkId = linkTarget?.kind === 'link' ? linkTarget.linkId : (emptyTarget?.linkId ?? selectedLink ?? project.namedLinks?.[0]?.id ?? '');
  const link = project.namedLinks?.find((l) => l.id === linkId);
  const endpoint =
    cfg.observations.find((o) => !isLocalDistortion(o.metricId) && o.target.endpoint)?.target.endpoint ??
    emptyTarget?.endpoint ?? (linked ? linkOpticalPort(options, link) : undefined);
  const stageInputs = useMemo(() => link ? options.resolveNamedLink(link).trace?.edges.flatMap(edge =>
    edge.source.kind === 'transfer' && ['rf','eo','dml'].includes(edge.source.transfer.kind)
      ? [{key:signalPortKey(edge.from.ref),label:options.showEndpoint(edge.from.ref),value:edge.from.ref}] : []) ?? [] : [], [options,link]);
  const source = cfg.excitation?.opticalSources?.[0];
  const rings = useMemo(() => {
    if (!microring) return [];
    const targets = new Map(cfg.observations.flatMap(({ target }) => target.endpoint?.portId
      ? [[JSON.stringify(target.endpoint.instancePath), target.endpoint.instancePath] as const] : []));
    return [...targets.values()].flatMap(path => {
      const instance = store.resolveInstance(path);
      return instance ? [{ key: JSON.stringify(path), label: options.showPath(path), result: spectrumResult(() => readRing(instance)) }] : [];
    });
  }, [cfg.observations, microring, options, store]);
  const metricIds = cfg.observations.map((o) => o.metricId);
  const calculation = useMemo(() => {
    try {
      const prepared = prepareFigure(cfg);
      if (!model) throw new Error('分析模型或版本失效，请重新选择。');
      if (second?.axis === 'parameter' && !yParam) throw new Error('Y 扫描参数引用失效，请重新选择。');
      if (second) prepareSweep(project, prepared.definition);
      if (linked && !link) throw new Error('链路引用失效，请重新选择。');
      if (f.axis === 'parameter' && !param) throw new Error('扫描参数引用失效，请重新选择。');
      if (
        cfg.observations.some(
          (o) => o.target.endpoint && !options.endpoints.some((p) => p.key === signalPortKey(o.target.endpoint!))
        )
      )
        throw new Error('观测端口引用失效，请重新选择。');
      if (source && !options.opticalSources.some((p) => p.key === signalPortKey(source.endpoint)))
        throw new Error('光源引用失效，请重新选择。');
      if (prepared.count * cfg.observations.length > maxSweepReadings)
        throw new Error('采样点数与指标数的乘积超出 ' + maxSweepReadings + '。');
      return { ...prepared, error: '' };
    } catch (e) {
      return { error: message(e), definition: undefined, count: 0, nx: 0, ny: undefined };
    }
  }, [cfg, model, linked, link, param, source, options]);
  const frequencyGrid = microring && (f.axis === 'frequencyGHz' ? calculation.definition?.sampling :
    second?.axis === 'frequencyGHz' ? calculation.definition?.second?.sampling : undefined);
  const ringXs = frequencyGrid ? sweepValues(frequencyGrid) : [];
  const validRings = rings.flatMap(r => r.result.status === 'ok' ? [r.result.value] : []);
  // Display-only controls do not change a numerical result.
  const query = JSON.stringify(calculation.definition ?? [calculation.error, cfg]);
  const context = useRef({ project, query });
  context.current = { project, query };
  function edit(next: FigureConfig) {
    setError('');
    setDraft(next);
  }
  function setting(changes: Partial<FigureSettings>) {
    edit({ ...cfg, figure: { ...f, ...changes } });
  }
  function start() {
    if (!calculation.definition || !runner.current) return;
    restore.current = false;
    try {
      const names = cfg.observations.map(o => (model!.results.find(m => m.id === o.metricId)?.name ?? o.metricId)
        + (portModel && o.target.endpoint ? ' · '+options.showEndpoint(o.target.endpoint) : ''));
      const task = runner.current.start(calculation.definition, (p) => {
        if (active.current?.taskId === p.taskId) setPhase('扫描中 ' + p.completed + ' / ' + p.total);
      });
      active.current = task;
      if (second) {
        const metric = model!.results.find(m => m.id === cfg.observations[0].metricId)!;
        setGridRun({ task, project, key: query, xLabel: axisLabel, yLabel: yLabel!, metric: metric.name, unit: metric.unit });
      }
      setBusy(true);
      setPhase('扫描中 0 / ' + task.total);
      setError('');
      void task.done.then(() => {
        if (active.current !== task || context.current.query !== query || context.current.project !== project) return;
        setBusy(false);
        if (second) {
          setPhase(task.status === 'complete' ? '新计算 · ' + task.total + ' 格点' :
            task.failure ?? (task.status === 'cancelled' ? '已取消 · 未完成' : '结果已过期'));
          return;
        }
        if (task.status === 'complete') {
          const { comparisons: _comparisons, second: _second, ...controls } = f;
          const capture = {
            id: ++runNumber.current,
            time: new Date().toISOString(),
            taskId: task.taskId,
            revision: task.input.revision,
            axisLabel,
            names,
            project: task.input.project,
            analysis: task.input.definition.analysis,
            controls,
          };
          setLast({ run: describeRun(task, capture), project, key: query });
          setPhase('新计算 · ' + task.total + ' 点');
        } else setPhase(task.failure ?? (task.status === 'cancelled' ? '已取消' : '结果已过期'));
      });
    } catch (e) {
      setBusy(false);
      setPhase('');
      setError(message(e));
    }
  }
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    active.current?.cancel();
    active.current = undefined;
    setBusy(false);
    setPhase('');
    setError('');
    const shouldRestore = restore.current;
    restore.current = false;
    if (!fixed && (shouldRestore || f.auto) && calculation.definition && (calculation.count ?? 0) <= shortLimit) {
      const timer = setTimeout(() => startRef.current(), 300);
      return () => clearTimeout(timer);
    }
  }, [project, query, f.auto]);
  useEffect(()=>{
    if(!spectrumTarget)return;
    const base=fixed?cfg:defaultFigure();
    const optical=options.opticalEndpoints.some(p=>p.key===signalPortKey(spectrumTarget));
    const entry={metricId:optical?'optical-target':'rf-target',target:{kind:'port' as const,endpoint:spectrumTarget}};
    const entries=fixed?[...cfg.observations]:[];
    if(!entries.some(o=>o.target.endpoint&&signalPortKey(o.target.endpoint)===signalPortKey(spectrumTarget))) entries.push(entry);
    setId(base.id);setDraft({...base,name:fixed?base.name:'端口观察',modelId:portAnalysisId,modelVersion:'1',
      observations:entries,spectrum:fixed?cfg.spectrum:defaultSpectrum,figure:{...base.figure,axis:'parameter'}});
  },[spectrumTarget]);
  function chooseAnalysis(value: string) {
    setEmptyTarget(undefined);
    active.current?.cancel();
    active.current = undefined;
    setLongReplay(false);
    setGridRun(undefined);
    setLast(undefined);
    setRetained([]);
    setError('');
    if (!value) {
      const next = defaultFigure(link);
      next.name = 'Figure ' + (saved.length + 1);
      setId(next.id);
      setDraft(next);
      restore.current = false;
    } else {
      setId(value);
      setDraft(undefined);
      restore.current = true;
    }
  }
  function chooseModel(modelKey: string) {
    setEmptyTarget(undefined);
    const m = analysisModels.find((m) => m.id + '/' + m.version === modelKey)!;
    if(m.id===portAnalysisId) {
      const endpoint=options.opticalEndpoints[0]?.value;
      const parameter=m.parameters(project).find(p=>p.scannable)?.binding;
      edit({...cfg,modelId:m.id,modelVersion:m.version,excitation:undefined,spectrum:defaultSpectrum,
        scanParameters:parameter?[parameter]:[],observations:[observation(m.results.find(r=>r.id==='optical-target')!,m.id,'',endpoint)],
        figure:{...f,axis:'parameter',grid:'linear-count',start:'0',stop:'10',spacing:'11',second:undefined,comparisons:undefined}});
      return;
    }
    if (m.id === 'microring') {
      const selected = ringPorts.find(p => p.value.portId === 'THROUGH')?.value;
      const item = selected && store.resolveInstance(selected.instancePath);
      const preset = item && spectrumResult(() => ringScanOffsets(readRing(item)));
      edit({ ...cfg, spectrum:undefined, modelId: m.id, modelVersion: m.version, excitation: {}, frequencyGHz: 0, scanParameters: undefined,
        observations: [observation(m.results[0],m.id,'',selected)],
        figure: { ...f, second: undefined, axis: 'frequencyGHz', grid: 'list', scale: 'linear', list: preset?.status === 'ok' ? preset.value.join(', ') : '0' } });
      return;
    }
    const field = m.id === fieldAnalysisId;
    const local = m.id === 'optical-port' || field;
    const selected = local ? (endpoint ?? options.opticalEndpoints[0]?.value) : linkOpticalPort(options, link);
    const src = source ?? (options.opticalSources[0] && { endpoint: options.opticalSources[0].value });
    edit({
      ...cfg,
      modelId: m.id,
      spectrum: undefined,
      modelVersion: m.version,
      ...(m.id === 'ssb-phase' ? { offsetHz: cfg.offsetHz ?? 1000, figure: { ...f, second: undefined, axis: 'offsetHz', grid: 'list', list: '100, 1000, 10000' } }
        : f.axis === 'offsetHz' || f.second?.axis === 'offsetHz' ? { figure: { ...f, second: undefined, axis: 'frequencyGHz', grid: 'linear-count', start: '0', stop: '10', spacing: '11' } } : {}),
      ...(field && { figure:{...f,axis:'frequencyGHz' as const,second:undefined}, scanParameters:undefined }),
      observations: [observation(m.results[0], m.id, linkId, selected)],
      excitation: field ? {} : local
        ? { ...cfg.excitation, opticalSources: src ? [src] : [] }
        : { ...cfg.excitation, inputPowerDbm: cfg.excitation?.inputPowerDbm ?? 0 },
    });
  }
  function setMetrics(ids: string[], at: EndpointRef | undefined, nextLink = linkId) {
    if (!model) return;
    setEmptyTarget(ids.length ? undefined : { linkId: nextLink, endpoint: at });
    edit({
      ...cfg,
      ...(cfg.modelId === 'ssb-phase' && nextLink !== linkId && { phaseNoise: undefined }),
      observations: ids.map((id) => {
        const existing = nextLink === linkId && cfg.observations.find(item => item.metricId === id);
        return existing || observation(model.results.find(m => m.id === id)!, cfg.modelId, nextLink,
          isLocalDistortion(id) ? (nextLink === linkId && stageInputs.length === 1 ? stageInputs[0].value : undefined) : at);
      }),
    });
  }
  function save() {
    if (!(fixed ? cfg.observations.length && cfg.observations.every(o=>o.target.endpoint?.portId) : calculation.definition)) return;
    const change = store.commit((p) => ({
      ...p,
      analyses: [...(p.analyses ?? []).filter((a) => a.id !== cfg.id), cfg],
    }));
    if (change.ok) {
      setId(cfg.id);
      setDraft(undefined);
      restore.current = true;
      setError('');
    } else setError(change.message);
  }
  function axisSelect(letter: 'X' | 'Y', controls: FigureAxisControls, binding?: ParameterBinding) {
    const param = binding && choices.find(p => bindingKey(p.binding) === bindingKey(binding));
    const axisValue = controls.axis === 'parameter' && binding ? bindingKey(binding) : controls.axis;
    return <>
        <label>
          {letter} 轴
          <select
            value={axisValue}
            onChange={(e) => {
              const v = e.target.value,
                p = choices.find((p) => bindingKey(p.binding) === v);
              const axis = p ? 'parameter' : (v as FigureSettings['axis']);
              if (letter === 'Y') setting({ second: { ...f.second!, axis, binding: p?.binding } });
              else edit({ ...cfg, scanParameters: p && [p.binding], figure: { ...f, axis } });
            }}>
            {controls.axis === 'parameter' && !param && (
              <option value={axisValue}>
                引用失效 · {binding?.instancePath.join('/')} / {binding?.parameterId}
              </option>
            )}
            <optgroup label="分析激励">
              {Object.entries(sweepExcitations).filter(([id]) => portModel ? false : microring || model?.id === fieldAnalysisId ? id === 'frequencyGHz' : id !== 'offsetHz' || model?.id === 'ssb-phase').map(([id, x]) => (
                <option key={id} value={id}>
                  {microring ? '相对参考谐振的光频偏' : x.name} ({x.unit})
                </option>
              ))}
            </optgroup>
            <optgroup label="器件或模块参数">
              {choices.map((p) => (
                <option key={bindingKey(p.binding)} value={bindingKey(p.binding)}>
                  {labelParameter(p.binding)} · {p.parameter.name} (
                  {p.parameter.kind === 'numeric' ? p.parameter.unit : ''})
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        {param?.mapped && (
          <p>
            生效来源 · {labelParameter(param.origin)} / {param.origin.parameterId}
          </p>
        )}
    </>;
  }
  const observedLinkEnd = linked ? link?.to : undefined;
  const stale = !!last && (last.project !== project || last.key !== query || busy || last.run.task.status === 'stale');
  const long = (calculation.count ?? 0) > shortLimit;
  return (
    <section className="figure-panel" aria-label="扫描与 Figure">
      <div className="figure-tools">
        <label>
          已保存分析
          <select value={stored?.id ?? ''} onChange={(e) => chooseAnalysis(e.target.value)}>
            <option value="">新分析</option>
            {saved.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <button onClick={() => chooseAnalysis('')}>新建分析</button>
        <label>
          Figure 名称
          <input value={cfg.name} onChange={(e) => edit({ ...cfg, name: e.target.value })} />
        </label>
        <button disabled={!cfg.name.trim() || (fixed ? !cfg.observations.length || cfg.observations.some(o=>!o.target.endpoint?.portId) : !calculation.definition) || (!draft && !!stored)} onClick={save}>
          保存分析设置
        </button>
      </div>
      <div className="figure-fields">
        <label>
          分析模型
          <select value={cfg.modelId + '/' + cfg.modelVersion} onChange={(e) => chooseModel(e.target.value)}>
            {!model && <option>{cfg.modelId + '/' + cfg.modelVersion}</option>}
            {analysisModels.map((m) => (
              <option key={m.id} value={m.id + '/' + m.version}>
                {m.name} · {m.version}
              </option>
            ))}
          </select>
        </label>
        {linked && (
          <label>
            分析链路
            <select
              value={linkId}
              onChange={(e) => {
                const next = project.namedLinks?.find((l) => l.id === e.target.value);
                setMetrics(
                  metricIds,
                  linkOpticalPort(options, next),
                  e.target.value
                );
              }}>
              <option value="">请选择</option>
              {linkId && !link && <option value={linkId}>引用失效 · {linkId}</option>}
              {options.namedLinks.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {observedLinkEnd && (
          <button
            onClick={() => {
              store.selectLink(linkId);
              locate(observedLinkEnd);
            }}>
            在框图定位链路终点
          </button>
        )}
        {linked && (
          <>
            <label>
              基础频率 (GHz)
              <input
                type="number"
                step="any"
                value={cfg.frequencyGHz ?? ''}
                onChange={(e) =>
                  edit({ ...cfg, frequencyGHz: e.target.value === '' ? undefined : Number(e.target.value) })
                }
              />
            </label>
            <label>
              RF 输入功率 (dBm)
              <input
                type="number"
                step="any"
                value={cfg.excitation?.inputPowerDbm ?? ''}
                onChange={(e) =>
                  edit({
                    ...cfg,
                    excitation: {
                      ...cfg.excitation,
                      inputPowerDbm: e.target.value === '' ? undefined : Number(e.target.value),
                    },
                  })
                }
              />
            </label>
          </>
        )}
        {cfg.modelId === 'link-budget' && <label>等效噪声带宽 (Hz)
          <input type="number" min="0" step="any" value={cfg.excitation?.noiseBandwidthHz ?? ''}
            onChange={e => edit({...cfg,excitation:{...cfg.excitation,noiseBandwidthHz:e.target.value === '' ? undefined : e.target.valueAsNumber}})} />
        </label>}
        {cfg.modelId === 'dsb-imdd' && (
          <label>
            自定义仿真波长 (nm)
            <input type="number" step="any" placeholder="使用载波波长" value={cfg.customWavelengthNm ?? ''}
              onChange={(e) => edit({ ...cfg, customWavelengthNm: e.target.value === '' ? undefined : Number(e.target.value) })} />
          </label>
        )}
        {cfg.modelId===fieldAnalysisId && <label>观察拍频 (GHz)<input type="number" step="any" min="0"
          value={cfg.frequencyGHz ?? ''} onChange={e=>edit({...cfg,frequencyGHz:e.target.value==='' ? undefined : e.target.valueAsNumber})}/></label>}
        {microring && <label>相对参考谐振的光频偏 (GHz)
          <input type="number" step="any" value={cfg.frequencyGHz ?? ''} onChange={e => edit({ ...cfg,
            frequencyGHz: e.target.value === '' ? undefined : e.target.valueAsNumber })} /></label>}
        {!portModel && !microring && cfg.modelId !== fieldAnalysisId && <EndpointSelect
          label="激励光源"
          items={options.opticalSources}
          current={source?.endpoint}
          onChange={(ref) => {
            edit({ ...cfg, excitation: { ...cfg.excitation, opticalSources: ref ? [{ endpoint: ref }] : [] } });
          }}
        />}
        {source && (
          <div
            onChange={(e) => {
              const s = e.target;
              if (!(s instanceof HTMLSelectElement)) return;
              edit({
                ...cfg,
                excitation: {
                  ...cfg.excitation,
                  opticalSources: [
                    { ...source, channelId: s.value || undefined } as typeof source,
                    ...(cfg.excitation?.opticalSources?.slice(1) ?? []),
                  ],
                },
              });
            }}>
            <ChannelField
              key={JSON.stringify(source)}
              label="激励光通道"
              name="figure-source-channel"
              value={source.channelId}
            />
          </div>
        )}
        {portModel && <SpectrumControls cfg={cfg} edit={edit} options={options} locate={locate}/>}
        {!fixed && <><label>扫描维度
          <select value={f.second ? 'two' : 'one'} onChange={e => {
            if (e.target.value === 'one') setting({ second: undefined });
            else edit({ ...cfg, observations: cfg.observations.slice(0, 1), figure: { ...f, second: {
              axis: portModel ? 'parameter' : microring || cfg.modelId === fieldAnalysisId ? (f.axis === 'parameter' ? 'frequencyGHz' : 'parameter') : f.axis === 'inputPowerDbm' ? 'frequencyGHz' : 'inputPowerDbm', grid: 'linear-count',
              start: '0', stop: '12', spacing: '13', list: '1, 2, 10', scale: 'linear', colorScale: 'linear',
            } } });
          }}>
            <option value="one">一维曲线</option><option value="two">二维热力图</option>
          </select>
        </label>
        {axisSelect('X', f, binding)}
        {f.second && axisSelect('Y', f.second, f.second.binding)}</>}
      </div>
      {cfg.modelId === 'ssb-phase' && <PhaseFields config={cfg.phaseNoise ?? defaultPhase} offset={cfg.offsetHz}
        trace={link ? options.resolveNamedLink(link, { opticalSources: cfg.excitation?.opticalSources?.map(s => ({ ...s.endpoint, channelId: s.channelId })) }).trace : undefined}
        setOffset={offsetHz => edit({ ...cfg, offsetHz })} change={phaseNoise => edit({ ...cfg, phaseNoise })}/>}
      {fixed ? <FixedSpectrum key={cfg.id} cfg={cfg} project={project} store={store} edit={edit}/> : <>
      {!portModel && <fieldset className="figure-legend">
        <legend>{second ? '结果指标' : 'Y 指标'}</legend>
        {model?.results.map((m) => (
          <label key={m.id}>
            <input
              type={second ? 'radio' : 'checkbox'}
              checked={metricIds.includes(m.id)}
              onChange={(e) =>
                setMetrics(second ? [m.id] : e.target.checked ? [...metricIds, m.id] : metricIds.filter((id) => id !== m.id), endpoint)
              }
            />
            {m.name} ({m.unit})
          </label>
        ))}
      </fieldset>}
      {!portModel && cfg.observations.map((o, index) => {
        const metric = model?.results.find(m => m.id === o.metricId);
        if (!metric || (metric.portType !== 'OPTICAL' && !isLocalDistortion(metric.id))) return null;
        const localRf = isLocalDistortion(metric.id);
        const target = o.target.endpoint;
        return <div className="figure-tools" key={o.metricId}>
          <EndpointSelect label={(localRf ? '器件 RF 输入 · ' : '观测光端口 · ') + metric.name}
            items={localRf ? stageInputs : microring ? ringPorts : options.opticalEndpoints} current={target?.portId ? target : (localRf && stageInputs.length === 1 ? stageInputs[0].value : undefined)}
            onChange={ref => edit({...cfg, observations: cfg.observations.map((item, i) =>
              i === index ? observation(metric, cfg.modelId, linkId, ref) : item)})}/>
          {target && <button onClick={() => locate(target)}>在框图定位端口</button>}
        </div>;
      })}
      {microring && <div className="figure-tools">
        {rings.map(({key,label,result}) => result.status === 'ok' ? <div key={key}>
          <span>{label} · IN 单位光场 · 固定 FSR {formatNumber(result.value.fsrGHz)} GHz，调谐中心 {formatNumber(result.value.tuningGHz)} GHz ±2 FSR
            {result.value.linewidthGHz ? ' · 腔线宽 ' + formatNumber(result.value.linewidthGHz) + ' GHz · 加载 Q ' + (result.value.loadedQ === undefined ? '—' : formatNumber(result.value.loadedQ)) : ' · 无可分辨的半高线宽'}</span>
          {ringUndersampled(result.value,ringXs) && <span role="status">{label} · 谐振线宽内采样不足，请按线宽细化。</span>}
        </div> : <span key={key} role="alert">{label} · {result.reason}</span>)}
        {!!validRings.length && <button onClick={() => { try {
          const xs = ringFigureOffsets(validRings);
          sweepValues({mode:'list',values:xs});
          const grid = {grid:'list',scale:'linear',list:xs.join(', ')} as const;
          setting(second?.axis === 'frequencyGHz' ? {second:{...second,...grid}} : {axis:'frequencyGHz',...grid});
        } catch (e) { setError(message(e)); } }}>按微环线宽采样</button>}
      </div>}
      <AxisSampling f={f} letter="X" xUnit={xUnit} setting={setting} />
      {f.second && <AxisSampling f={f.second} letter="Y" xUnit={yUnit} setting={changes => setting({ second: { ...f.second!, ...changes } })} />}
      <div className="figure-tools">
        <label>
          <input type="checkbox" checked={f.auto} onChange={(e) => setting({ auto: e.target.checked })} />
          自动更新（≤ {shortLimit} 点）
        </label>
        <button className="primary" disabled={!calculation.definition || (busy && !second)} onClick={start}>
          运行扫描
        </button>
        <button disabled={!busy} onClick={() => active.current?.cancel()}>
          取消扫描
        </button>
        {!second && <button
          disabled={!last || stale || retained.includes(last.run)}
          onClick={() => {
            if (last) {
              setRetained([...retained, last.run]);
              setting({ comparisons: [...captures, last.run.capture] });
            }
          }}>
          保留本次曲线作对比
        </button>}
        {comparisonStatus === '长扫描对比待重算' && <button onClick={() => setLongReplay(true)}>重算已保留对比</button>}
        {comparisonStatus.startsWith('正在按快照') && (
          <button
            onClick={() => {
              replayTask.current?.cancel();
              setLongReplay(false);
            }}>
            取消对比重算
          </button>
        )}
        {captures.length > 0 && (
          <button
            onClick={() => {
              setRetained([]);
              setting({ comparisons: [] });
            }}>
            清除对比（{captures.length}）
          </button>
        )}
      </div>
      <p role="status">
        {calculation.error ||
          error ||
          [
            calculation.ny ? calculation.nx + ' × ' + calculation.ny + ' = ' + calculation.count + ' 格点（上限 ' + maxGridPoints + '）' : calculation.count + ' 个采样点',
            long ? '长扫描，手动运行' : '',
            phase,
            comparisonStatus,
            !second && stale ? '上次结果已过期' : '',
          ]
            .filter(Boolean)
            .join(' · ')}
      </p>
      {second ? <>
        <label>热力图色阶<select value={second.colorScale} onChange={e => setting({second: {...second, colorScale: e.target.value as 'linear' | 'log'}})}>
          <option value="linear">线性（含正负值）</option><option value="log">对数（正值）</option>
        </select></label>
        {gridRun && <GridFigure key={gridRun.task.taskId} run={gridRun} title={cfg.name} colorScale={second.colorScale}
          xScale={f.scale} yScale={second.scale}
          stale={gridRun.project !== project || gridRun.key !== query || gridRun.task.status === 'stale'} />}
      </> : <FigurePlot
        current={last?.run}
        retained={retained}
        title={cfg.name}
        stale={stale}
        scale={f.scale}
        hidden={f.hiddenMetrics}
        setHidden={(hiddenMetrics) => setting({ hiddenMetrics })}
      />}</>}
    </section>
  );
}
