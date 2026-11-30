import type { FigureAxisControls } from '../../../model/v1/analysis';

export function AxisSampling({
  f,
  letter,
  xUnit,
  setting,
}: {
  f: FigureAxisControls;
  letter: 'X' | 'Y';
  xUnit: string;
  setting: (changes: Partial<FigureAxisControls>) => void;
}) {
  const prefix = letter === 'Y' ? 'Y ' : '';
  return (
    <div className="figure-fields">
      <label>
        {prefix}采样方式
        <select
          value={f.grid}
          onChange={(e) => {
            const grid = e.target.value as FigureAxisControls['grid'];
            setting({
              grid,
              scale: grid.startsWith('log') ? 'log' : f.scale,
              spacing: grid === 'log-ratio' ? '2' : grid === 'linear-step' ? '1' : f.spacing,
            });
          }}
        >
          <option value="linear-count">线性 · 点数</option>
          <option value="linear-step">线性 · 步进</option>
          <option value="log-count">对数 · 点数</option>
          <option value="log-ratio">对数 · 倍率</option>
          <option value="list">显式列表</option>
        </select>
      </label>
      {f.grid === 'list' ? (
        <label>
          {letter} 列表 ({xUnit})<input value={f.list} onChange={(e) => setting({ list: e.target.value })} />
        </label>
      ) : (
        <>
          <label>
            {prefix}起点 ({xUnit})<input value={f.start} onChange={(e) => setting({ start: e.target.value })} />
          </label>
          <label>
            {prefix}终点 ({xUnit})<input value={f.stop} onChange={(e) => setting({ stop: e.target.value })} />
          </label>
          <label>
            {prefix}
            {f.grid.endsWith('count') ? '点数' : f.grid === 'log-ratio' ? '倍率' : '步进 (' + xUnit + ')'}
            <input value={f.spacing} onChange={(e) => setting({ spacing: e.target.value })} />
          </label>
        </>
      )}
      <label>
        {letter === 'X' ? '横轴坐标' : 'Y 轴坐标'}
        <select value={f.scale} onChange={(e) => setting({ scale: e.target.value as FigureAxisControls['scale'] })}>
          <option value="linear">线性坐标</option>
          <option value="log">对数坐标</option>
        </select>
      </label>
    </div>
  );
}
