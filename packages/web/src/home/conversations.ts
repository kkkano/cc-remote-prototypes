import type { ClientMessage, ConversationSummary } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';

const RECENT_KEY = 'ccremote.recentCwds';
const LAST_PROFILE_KEY = 'ccremote.lastProfile';
const LAUNCHES_KEY = 'ccremote.recentLaunches';
type RecentLaunch = { profile: string; cwd: string };

export function recentLaunches(): RecentLaunch[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(LAUNCHES_KEY) ?? 'null');
    if (Array.isArray(stored)) {
      return stored.filter((item) => typeof item?.profile === 'string' && typeof item.cwd === 'string' && item.cwd.trim());
    }
    // 旧版本仅能确定最近一次的配对，其他目录仍作为手动候选。
    const last = localStorage.getItem(LAST_PROFILE_KEY);
    const dirs: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    if (!Array.isArray(dirs)) return [];
    return dirs.filter((dir) => typeof dir === 'string' && dir.trim())
      .map((cwd, index) => ({ profile: index === 0 && last ? last : '', cwd }));
  } catch {
    return [];
  }
}

export async function launchSession(data: Extract<ClientMessage, { t: 'launch' }>['data']) {
  const sid = await conn.request('launch', data);
  const { profile, cwd } = data;
  const others = recentLaunches().filter((item) => item.profile !== profile || item.cwd !== cwd);
  try {
    localStorage.setItem(LAUNCHES_KEY, JSON.stringify([{ profile, cwd }, ...others].slice(0, 16)));
  } catch { /* 本机存储受限时仍进入已启动的会话。 */ }
  return sid;
}

export async function listConversations(profile: string, cwd?: string | null, signal?: AbortSignal) {
  const params = new URLSearchParams({ profile });
  if (cwd) params.set('cwd', cwd);
  const result = await conn.api<{ list: ConversationSummary[] }>(`/api/conversations?${params}`, { signal });
  if (!Array.isArray(result.list)) throw new Error('未能读取电脑上的会话记录');
  return result.list;
}

export function matchesConversation(c: ConversationSummary, query: string): boolean {
  return [c.title, c.cwd, c.id].some((value) => value.toLowerCase().includes(query));
}

export function shortCwd(cwd: string): string {
  const clean = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || cwd;
}
