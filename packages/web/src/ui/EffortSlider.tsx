// effort 拖拽条：第一档"默认"表示沿用启动配置。详情页（M3）复用同一个组件。
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export function EffortSlider({ value, onChange, fallback }: { value: string; onChange: (v: string) => void; fallback?: string | null }) {
  const stops = ['', ...EFFORT_LEVELS];
  const idx = Math.max(0, stops.indexOf(value));
  const shown = value || (fallback ? `默认（${fallback}）` : '默认');
  return (
    <div className="effort">
      <div className="effort-head">
        <span id="effort-label">effort</span>
        <b>{shown}</b>
      </div>
      <input
        type="range"
        min={0}
        max={stops.length - 1}
        step={1}
        value={idx}
        aria-labelledby="effort-label"
        aria-valuetext={shown}
        style={{ ['--fill' as string]: `${(idx / (stops.length - 1)) * 100}%` }}
        onChange={(e) => onChange(stops[Number(e.target.value)] ?? '')}
      />
      <div className="effort-ticks" aria-hidden="true">
        {stops.map((s, i) => (
          <span key={s || 'default'} className={i === idx ? 'on' : ''}>
            {s || '默认'}
          </span>
        ))}
      </div>
    </div>
  );
}
