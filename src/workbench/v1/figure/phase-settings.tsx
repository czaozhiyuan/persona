import type { PhaseInput, PhasePoint, PhaseSettings } from '../../../model/v1/analysis';
import { phaseDomains, phaseStageKey, phaseStagePlanes } from '../../../engine/v1/phase-noise';
import type { PathTrace } from '../../../engine/v1/path-resolver';
import type { PhaseContribution } from '../../../engine/v1/simulation-physics';
import { formatNumber } from './figure-data';

export function PhaseDetails({ terms }: { terms?: readonly PhaseContribution[] }) {
  if (!terms) return null;
  return <details><summary>相噪分项（dBc/Hz）</summary>
    {terms.map((t,i) => <p key={i}>{t.plane} · {t.method} · {t.status === 'ok' ? formatNumber(t.value) : t.status === 'log-zero' ? '−∞' : t.reason}
      {t.inputPowerDbm !== undefined && ' · 输入 ' + formatNumber(t.inputPowerDbm) + ' dBm'}{t.nfDb !== undefined && ' · NF ' + formatNumber(t.nfDb) + ' dB'}</p>)}
  </details>;
}

function Points({ name, points, change }: { name: string; points: readonly PhasePoint[]; change: (p: PhasePoint[]) => void }) {
  function edit(index: number, field: keyof PhasePoint, text: string) {
    change(points.map((p, i) => i === index ? { ...p, [field]: text === '' ? undefined : Number(text) } : p));
  }
  return <div aria-label={name + '实测点'}>
    {points.map((p, i) => <div className="figure-tools" key={i}>
      <label>频偏 Δf (Hz)<input type="number" step="any" value={p.offsetHz ?? ''} onChange={e => edit(i, 'offsetHz', e.target.value)}/></label>
      <label>SSB PM (dBc/Hz)<input type="number" step="any" value={p.dbcHz ?? ''} onChange={e => edit(i, 'dbcHz', e.target.value)}/></label>
      <button onClick={() => change(points.filter((_, j) => j !== i))}>删除点</button>
    </div>)}
    <button onClick={() => change([...points, {}])}>添加实测点</button>
  </div>;
}
function Term({ name, source, value, change }: { name: string; source?: boolean; value: PhaseInput; change: (v: PhaseInput) => void }) {
  return <div>
    <label>{name}<select value={value.kind} onChange={e => change({ kind: e.target.value as PhaseInput['kind'] })}>
      <option value="unknown">未提供</option><option value="measured">{source ? '实测输入源 SSB PM' : '实测器件残余 SSB PM'}</option>
      {source ? <option value="thermal">标准源热噪声（290 K 白 PM）</option> : <option value="white">使用本级 NF 估计新增白 PM</option>}
      <option value="ideal">理想零贡献</option>
    </select></label>
    {value.kind === 'measured' && <Points name={name} points={value.points ?? []} change={points => change({ ...value, points })}/>}
  </div>;
}

export function PhaseFields({ config, trace, offset, change, setOffset }: { config: PhaseSettings; trace?: PathTrace; offset?: number;
  change: (c: PhaseSettings) => void; setOffset: (hz?: number) => void }) {
  const planes = trace ? phaseStagePlanes(trace) : [];
  const measured = config.measuredTotal !== undefined;
  const stale = config.stages.filter(s => !planes.some(p => phaseStageKey(s) === phaseStageKey(p)));
  const needsProjection = planes.some(s => s.optical && config.stages.some(t => phaseStageKey(s) === phaseStageKey(t) && t.noise.kind === 'white'));
  return <fieldset className="figure-fields"><legend>相噪贡献和参考面</legend>
    <label>参考频偏 (Hz)<input type="number" step="any" value={offset ?? ''} onChange={e => setOffset(e.target.value === '' ? undefined : Number(e.target.value))}/></label>
    <label>相位传递条件<select value={config.domain} onChange={e => change({ ...config, domain: e.target.value as PhaseSettings['domain'] })}>
      {Object.entries(phaseDomains).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
    </select></label>
    <label>相噪来源<select value={measured ? 'total' : 'terms'} onChange={e => change({ ...config, measuredTotal: e.target.value === 'total' ? [] : undefined })}>
      <option value="terms">输入源与各级独立贡献</option><option value="total">实测链路输出总 SSB PM</option>
    </select></label>
    {measured ? <Points name="输出总相噪" points={config.measuredTotal!} change={points => change({ ...config, measuredTotal: points })}/> : <>
      <Term source name="输入源相噪" value={config.source} change={source => change({ ...config, source })}/>
      {!!stale.length && <button onClick={() => change({ ...config, stages: config.stages.filter(s => !stale.includes(s)) })}>移除失效器件参考面</button>}
      {planes.map(s => {
        const key = phaseStageKey(s), name = s.input.instancePath.join('/') + ':' + s.input.portId + ' → ' + s.output.instancePath.join('/') + ':' + s.output.portId;
        return <Term key={key} name={name} value={config.stages.find(t => phaseStageKey(t) === key)?.noise ?? { kind: 'unknown' }}
          change={noise => change({ ...config, stages: [...config.stages.filter(t => phaseStageKey(t) !== key), { input: s.input, output: s.output, noise }] })}/>;
      })}
      {needsProjection && <label><input type="checkbox" checked={!!config.opticalWhiteProjection}
        onChange={e => change({ ...config, opticalWhiteProjection: e.target.checked })}/>假设光电段的加性白噪声可等分投影到 AM/PM（含 RIN）</label>}
    </>}
    <small>实测点按 log₁₀(频偏) 在 dBc/Hz 上插值，仅覆盖所填范围。NF 估计等分加性白噪声的 AM/PM，仅代表白底；近载波 1/f 需要实测数据。</small>
  </fieldset>;
}
