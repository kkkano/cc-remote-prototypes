// 对标 Kettu turn-dots + turn-dot-patterns + turn-status：
// 3x3 狐狸橙色九点阵分相态 Loading 动效、独立计时 TurnClock 与 GPU 流光扫光文字 GlintText。
import { memo, useEffect, useMemo, useRef, useState } from 'react';

export type RunningPhase =
  | 'thinking'
  | 'execute'
  | 'read'
  | 'search'
  | 'fetch'
  | 'edit'
  | 'skill'
  | 'agent'
  | 'writing'
  | 'working';

const KEYFRAMES = {
  'turn-dot-trail': [
    [0, 1],
    [0.4, 0.22],
    [1, 0.22],
  ],
  'turn-dot-twinkle': [
    [0, 0.22],
    [0.15, 1],
    [0.3, 0.22],
    [1, 0.22],
  ],
  'turn-dot-swap': [
    [0, 0.22],
    [0.5, 1],
    [1, 0.22],
  ],
  'turn-dot-sweep-edge': [
    [0, 1],
    [0.125, 0.74],
    [0.25, 0.22],
    [0.75, 0.22],
    [0.875, 0.74],
    [1, 1],
  ],
  'turn-dot-sweep-mid': [
    [0, 0.22],
    [0.125, 0.36],
    [0.25, 1],
    [0.375, 0.36],
    [0.5, 0.22],
    [0.625, 0.36],
    [0.75, 1],
    [0.875, 0.36],
    [1, 0.22],
  ],
  'turn-dot-fill': [
    [0, 1],
    [0.55, 1],
    [0.62, 0.22],
    [1, 0.22],
  ],
} satisfies Record<string, [offset: number, opacity: number][]>;

interface DotSpec {
  name: keyof typeof KEYFRAMES | null;
  at: number;
}

interface PatternSpec {
  ms: number;
  easing: string;
  dot: (x: number, y: number) => DotSpec;
}

const STILL: DotSpec = { name: null, at: 0 };
const RING = [0, 1, 2, 7, -1, 3, 6, 5, 4];
const TWINKLE = [0, 0.53, 0.21, 0.78, 0.37, 0.91, 0.12, 0.66, 0.45];
const trail = (at: number): DotSpec => ({ name: 'turn-dot-trail', at });
const fromCentre = (x: number, y: number) => Math.hypot(x - 1, y - 1);

const PATTERNS: Record<RunningPhase, PatternSpec> = {
  working: {
    ms: 960,
    easing: 'linear',
    dot: (x, y) => {
      const place = RING[y * 3 + x]!;
      return place < 0 ? STILL : trail(place / 8);
    },
  },
  execute: {
    ms: 960,
    easing: 'linear',
    dot: (x, y) => {
      const place = RING[y * 3 + x]!;
      return place < 0 ? STILL : trail(place / 8);
    },
  },
  thinking: {
    ms: 2000,
    easing: 'ease-in-out',
    dot: (x, y) => ({ name: 'turn-dot-twinkle', at: (1 - TWINKLE[y * 3 + x]!) % 1 }),
  },
  read: {
    ms: 1500,
    easing: 'linear',
    dot: (x, y) => trail((y * 1.2 + x * 0.3) / 3.6),
  },
  search: {
    ms: 1600,
    easing: 'linear',
    dot: (x) => (x === 1 ? { name: 'turn-dot-sweep-mid', at: 0 } : { name: 'turn-dot-sweep-edge', at: x / 4 }),
  },
  edit: {
    ms: 1400,
    easing: 'ease-in-out',
    dot: (x, y) => ({ name: 'turn-dot-swap', at: (x + y) % 2 ? 0.5 : 0 }),
  },
  fetch: {
    ms: 1200,
    easing: 'linear',
    dot: (x, y) => trail(fromCentre(x, y) / 2.6),
  },
  skill: {
    ms: 1300,
    easing: 'ease-in-out',
    dot: (x, y) => trail((Math.SQRT2 - fromCentre(x, y)) / 2.4),
  },
  agent: {
    ms: 1400,
    easing: 'linear',
    dot: (x, y) => {
      const place = RING[y * 3 + x]!;
      return place < 0 ? { name: 'turn-dot-swap', at: 0 } : trail(place / 8);
    },
  },
  writing: {
    ms: 1800,
    easing: 'linear',
    dot: (x, y) => ({ name: 'turn-dot-fill', at: (y * 3 + x) * 0.05 }),
  },
};

const CELLS = [0, 1, 2].flatMap((y) => [0, 1, 2].map((x) => [x, y] as const));

export const TurnDots = memo(function TurnDots({
  phase,
  className = '',
  slower = 1,
  paused = false,
}: {
  phase: RunningPhase;
  className?: string;
  slower?: number;
  paused?: boolean;
}) {
  const cells = useRef<(HTMLSpanElement | null)[]>([]);
  const spec = useMemo(() => {
    const p = PATTERNS[phase];
    const ms = p.ms * slower;
    return CELLS.map(([x, y]) => {
      const dot = p.dot(x, y);
      if (!dot.name) return null;
      return {
        keyframes: KEYFRAMES[dot.name].map(([offset, opacity]) => ({ offset, opacity, easing: p.easing })),
        timing: { duration: ms, delay: Math.round((dot.at - 1) * ms), iterations: Infinity } as KeyframeAnimationOptions,
      };
    });
  }, [phase, slower]);

  useEffect(() => {
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const anims: Animation[] = [];
    cells.current.forEach((el, i) => {
      if (!el) return;
      const anim = spec[i];
      if (!anim) {
        el.style.opacity = '0.22';
        return;
      }
      if (paused || reduced || typeof el.animate !== 'function') {
        el.style.opacity = paused ? '0.42' : '0.72';
        return;
      }
      const a = el.animate(anim.keyframes, anim.timing);
      anims.push(a);
    });
    return () => {
      for (const a of anims) a.cancel();
    };
  }, [spec, paused]);

  return (
    <span className={`ks-turn-dots ${className}`.trim()} aria-hidden="true">
      {CELLS.map(([x, y], i) => (
        <span
          key={`${x}${y}`}
          ref={(el) => {
            cells.current[i] = el;
          }}
        />
      ))}
    </span>
  );
});

/** 格式化毫秒耗时：短时展示 0.4s，整秒展示 3s / 1m 4s */
export function formatElapsed(ms: number, subSecond = false): string {
  const clamped = Math.max(0, ms);
  if (subSecond && clamped < 1000) return `${Math.max(100, Math.round(clamped / 100) * 100)}ms`;
  const s = Math.floor(clamped / 1000);
  if (s < 60) return subSecond ? `${(clamped / 1000).toFixed(1)}s` : `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m ${rem}s` : `${m}m`;
}

/** 独立秒表组件：仅自身按需 tick，不触发外层对话流重渲染；页面不可见、断网或等待确认时暂停 */
export const TurnClock = memo(function TurnClock({ since, subSecond = false, paused = false }: { since: number; subSecond?: boolean; paused?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (paused) return;
    let timer: number | undefined;
    const schedule = () => {
      const current = Date.now();
      const delay = subSecond && current - since < 60_000 ? 250 : 1000;
      timer = window.setTimeout(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') setNow(Date.now());
        schedule();
      }, delay);
    };
    setNow(Date.now());
    schedule();
    const onVisible = () => {
      if (document.visibilityState === 'visible') setNow(Date.now());
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    };
  }, [since, subSecond, paused]);
  return <span className="ks-clock">{formatElapsed(now - since, subSecond)}</span>;
});

/** 对标 Kettu ks-status__glint 的 GPU transform-only 扫光文字 */
export const GlintText = memo(function GlintText({ text, active = true, className = '' }: { text: string; active?: boolean; className?: string }) {
  return (
    <span className={`ks-glint-wrap ${className}`.trim()}>
      <span>{text}</span>
      {active && <span className="ks-glint-sweep" data-text={text} aria-hidden="true" />}
    </span>
  );
});
