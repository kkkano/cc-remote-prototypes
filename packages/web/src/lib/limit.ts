// 额度用尽时的续跑计划文案（首页卡片和详情页续跑条共用）。
import type { AgentKind, LimitInfo } from '@ccremote/protocol';
import { clock, hms } from './time.ts';

/** 一句话说明接下来会发生什么 */
export function limitPlanText(l: LimitInfo | null | undefined, nowMs: number, agent: AgentKind = 'claude'): string {
  if (!l) return '';
  if (l.cancelled) return '已取消自动续跑';
  if (l.resumeAt == null) return l.reason ?? '正在续跑…';
  if (l.strategy === 'fallback') return `${hms(l.resumeAt - nowMs / 1000)} 后换 ${l.fallback} 接着跑`;
  if (agent === 'codex') return `${clock(l.resumeAt)} 由电脑发“继续”`;
  return `到点 claude 一般会自己继续；${clock(l.resumeAt)} 还没继续就由电脑发“继续”`;
}
