import type { AgentKind, SessionState } from '@ccremote/protocol';

export function agentLabel({ agent, model }: { agent: AgentKind; model?: string | null }) {
  if (agent === 'antigravity') return 'Antigravity';
  if (model && /gemini/i.test(model)) return 'Gemini';
  return agent === 'codex' ? 'Codex' : 'Claude';
}

export const STATE_LABEL: Record<SessionState, string> = {
  starting: '启动中',
  idle: '等你回复',
  running: '运行中',
  needs_confirm: '需要确认',
  limited: '额度用尽',
  error: '出错',
  exited: '已退出',
};
