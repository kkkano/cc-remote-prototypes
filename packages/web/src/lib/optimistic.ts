// 乐观更新：effort、模型先在界面上显示新值，等 statusLine 回报确认；超时没确认就回滚并提示。
import { useEffect, useRef, useState } from 'react';

export interface Pending {
  value: string;
  since: number;
  timeoutMs: number;
}

export type Settle = 'confirmed' | 'waiting' | 'expired';

export type Matcher = (want: string, actual: string | null) => boolean;

export const sameValue: Matcher = (want, actual) => want === actual;

/** 根据实际值和时间判断一次乐观更新的结果 */
export function settle(p: Pending, actual: string | null, now: number, match: Matcher = sameValue): Settle {
  if (match(p.value, actual)) return 'confirmed';
  return now - p.since >= p.timeoutMs ? 'expired' : 'waiting';
}

/** 界面上显示的值：等待确认时显示新值，否则显示实际值 */
export function shown(p: Pending | null, actual: string | null): string | null {
  return p ? p.value : actual;
}

/**
 * 返回 [显示值, 设置新值, 是否在等确认]。
 * onExpire 在回滚时调用一次，参数是没生效的值。
 */
export function useOptimistic(
  actual: string | null,
  opts: { timeoutMs: number; match?: Matcher; onExpire: (value: string) => void },
): [string | null, (value: string) => void, boolean] {
  const [pending, setPending] = useState<Pending | null>(null);
  const ref = useRef(opts);
  ref.current = opts;

  useEffect(() => {
    if (!pending) return;
    const check = () => {
      const r = settle(pending, actual, Date.now(), ref.current.match);
      if (r === 'waiting') return false;
      setPending(null);
      if (r === 'expired') ref.current.onExpire(pending.value);
      return true;
    };
    if (check()) return;
    const t = setInterval(check, 250);
    return () => clearInterval(t);
  }, [pending, actual]);

  const set = (value: string) => setPending({ value, since: Date.now(), timeoutMs: ref.current.timeoutMs });
  return [shown(pending, actual), set, pending !== null];
}
