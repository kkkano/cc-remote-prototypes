// 从 claude 的提示文字里解析额度恢复时间（兜底；优先用 statusLine 的 rate_limits.*.resets_at）。
// 实测文字："You've hit your 5-hour limit · resets 2:40am (America/Los_Angeles)"（M0 S5）。
// 时区取括号里的 IANA 名称（来自 claude 进程的 TZ），没有或不认识时按本机时区算。

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const RESET_RE = /resets\s+(?:([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i;

function validZone(tz: string | undefined): string | undefined {
  if (!tz) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return undefined;
  }
}

/** 某个时区在 utcMs 这一刻的"墙上时间"各部分 */
function wall(utcMs: number, tz: string | undefined): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const f = new Intl.DateTimeFormat('en-US', {
    ...(tz ? { timeZone: tz } : {}),
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(utcMs))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year!, mo: p.month! - 1, d: p.day!, h: p.hour! % 24, mi: p.minute!, s: p.second! };
}

/** 时区相对 UTC 的偏移（毫秒），在 utcMs 这一刻 */
function offset(utcMs: number, tz: string | undefined): number {
  const w = wall(utcMs, tz);
  return Date.UTC(w.y, w.mo, w.d, w.h, w.mi, w.s) - Math.floor(utcMs / 1000) * 1000;
}

/** 时区里的墙上时间 → UTC 毫秒（夏令时切换附近再校正一次） */
function toUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string | undefined): number {
  const guess = Date.UTC(y, mo, d, h, mi);
  const first = guess - offset(guess, tz);
  return guess - offset(first, tz);
}

/** 返回恢复时间（Unix 秒）；认不出来返回 null。now 是 Unix 毫秒。 */
export function parseResetText(text: string | undefined, now: number): number | null {
  const m = text ? RESET_RE.exec(text) : null;
  if (!m) return null;
  const [, monName, dayStr, hStr, miStr, ampm, tzRaw] = m;
  let h = Number(hStr) % 12;
  if (ampm!.toLowerCase() === 'pm') h += 12;
  const mi = miStr ? Number(miStr) : 0;
  if (h > 23 || mi > 59) return null;
  const tz = validZone(tzRaw?.trim());
  const today = wall(now, tz);

  if (monName) {
    const mo = MONTHS.indexOf(monName.slice(0, 3).toLowerCase());
    if (mo < 0) return null;
    let t = toUtc(today.y, mo, Number(dayStr), h, mi, tz);
    // 跨年：比现在早一天以上，说明是明年的日期
    if (t < now - 86_400_000) t = toUtc(today.y + 1, mo, Number(dayStr), h, mi, tz);
    return Math.floor(t / 1000);
  }
  // 只有时刻：今天的这个时间，已经过了（容忍 5 分钟）就是明天
  for (let k = 0; k < 2; k++) {
    const t = toUtc(today.y, today.mo, today.d + k, h, mi, tz);
    if (t > now - 5 * 60_000) return Math.floor(t / 1000);
  }
  return null;
}
