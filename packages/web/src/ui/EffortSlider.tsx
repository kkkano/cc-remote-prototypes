// effort 拖拽条。新会话面板里第一档"默认"表示沿用启动配置；详情页没有这一档，松手（change 事件）时才发命令。
import { useEffect, useRef } from 'react';

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export function EffortSlider({
  value,
  onChange,
  fallback,
  withDefault = true,
  onCommit,
  label = 'effort',
  pending = false,
}: {
  value: string;
  onChange: (v: string) => void;
  fallback?: string | null;
  withDefault?: boolean;
  /** 拖动结束（松手、键盘调整）时调用 */
  onCommit?: (v: string) => void;
  label?: string;
  pending?: boolean;
}) {
  const stops: string[] = withDefault ? ['', ...EFFORT_LEVELS] : [...EFFORT_LEVELS];
  const idx = Math.max(0, stops.indexOf(value));
  const shown = value || (fallback ? `默认（${fallback}）` : '默认');
  const input = useRef<HTMLInputElement>(null);
  const commit = useRef(onCommit);
  commit.current = onCommit;

  // React 的 onChange 是 input 事件（拖动中每一步都触发）；原生 change 事件只在松手时触发
  useEffect(() => {
    const el = input.current!;
    const on = () => commit.current?.(stops[Number(el.value)] ?? '');
    el.addEventListener('change', on);
    return () => el.removeEventListener('change', on);
    // stops 只由 withDefault 决定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withDefault]);

  return (
    <div className="effort">
      <div className="effort-head">
        <span id="effort-label">{label}</span>
        <b>
          {shown}
          {pending && <span className="pending">等待确认</span>}
        </b>
      </div>
      <input
        ref={input}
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
