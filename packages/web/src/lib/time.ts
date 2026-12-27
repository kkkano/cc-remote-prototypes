// 倒计时和相对时间。所有时间戳：秒级的来自 statusLine（resets_at、expires_at），毫秒级的来自后台程序。
import { useEffect, useState } from 'react';

/** 按指定周期刷新当前时间（毫秒）；禁用或页面不可见时暂停，回到前台立即同步。 */
export function useNow(intervalMs = 1000, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') setNow(Date.now());
    };
    tick();
    const t = setInterval(tick, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible') setNow(Date.now());
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    };
  }, [intervalMs, enabled]);
  return now;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

export function hms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** 额度重置时间：「42 分钟后重置」「1 小时 12 分后重置」「4 天后重置」 */
export function resetText(resetsAtSec: number | null, nowMs: number): string {
  if (resetsAtSec == null) return '重置时间未知';
  const s = resetsAtSec - nowMs / 1000;
  if (s <= 0) return '已经重置';
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m} 分钟后重置`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} 小时 ${m % 60} 分后重置` : `${h} 小时后重置`;
  return `${Math.round(h / 24)} 天后重置`;
}

/** 「刚刚更新」「3 分钟前更新」：额度只在这个账号有请求时才刷新 */
export function agoText(ms: number, nowMs: number): string {
  const s = (nowMs - ms) / 1000;
  if (s < 60) return '刚刚更新';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前更新`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前更新`;
  return `${Math.floor(s / 86400)} 天前更新`;
}

/** 本地时钟时间「15:40」 */
export function clock(sec: number): string {
  const d = new Date(sec * 1000);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 和 fufu-statusline 同一套阈值：≥80% 红，≥60% 黄 */
export function heat(p: number | null | undefined): 'ok' | 'warm' | 'hot' {
  if (p == null) return 'ok';
  return p >= 80 ? 'hot' : p >= 60 ? 'warm' : 'ok';
}

/** 「刚刚」「3 分钟前」「2 天前」 */
export function ago(ms: number, nowMs: number): string {
  const s = (nowMs - ms) / 1000;
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}
