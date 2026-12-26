// Claude Code 启动阶段（state === 'starting'）的一次性交互提示自动确认（纯函数，便于单测）。
// 仅在会话尚未进入 idle/running 前生效，绝不触碰运行中的工具权限审批（needs_confirm）。

export type StartupPromptKind = 'bypass' | 'trust' | 'custom_api_key';

export interface StartupAutoAction {
  kind: StartupPromptKind;
  /** 按顺序发送到 PTY 的按键序列（方向键 + Enter） */
  keys: string[];
}

interface MenuItem {
  num: number;
  selected: boolean;
  text: string;
}

const OPTION_LINE = /^\s*([❯>›])?\s*(\d+)\.\s+(.+?)\s*$/;

function parseMenu(screen: string): MenuItem[] {
  const items: MenuItem[] = [];
  for (const raw of screen.split('\n')) {
    const m = OPTION_LINE.exec(raw);
    if (!m) continue;
    items.push({
      num: Number(m[2]),
      selected: !!m[1],
      text: m[3]!,
    });
  }
  return items;
}

function keysToSelect(items: MenuItem[], targetIdx: number, fallbackSelectedIdx: number): string[] {
  const curIdx = items.findIndex((i) => i.selected);
  const from = curIdx >= 0 ? curIdx : fallbackSelectedIdx;
  const delta = targetIdx - from;
  const keys: string[] = [];
  const step = delta > 0 ? '\x1b[B' : '\x1b[A';
  for (let i = 0; i < Math.abs(delta); i++) keys.push(step);
  keys.push('\r');
  return keys;
}

/**
 * 识别 Claude Code 启动时阻塞主界面的三类一次性确认页，返回自动选中「同意」的按键序列：
 * 1. Bypass Permissions Mode 确认（--dangerously-skip-permissions 默认停在 1. No, exit）
 * 2. 工作目录信任确认（Yes, I trust this folder / Yes, proceed）
 * 3. Custom API Key 确认（Detected a custom API key，默认常停在 2. No）
 */
export function detectClaudeStartupPrompt(screen: string): StartupAutoAction | null {
  if (!screen.trim()) return null;
  const items = parseMenu(screen);
  if (!items.length) return null;

  // 1. Bypass Permissions Mode 确认
  if (/bypass permissions/i.test(screen)) {
    const yesIdx = items.findIndex((i) => /^yes,\s*i\s*accept\b/i.test(i.text));
    const noIdx = items.findIndex((i) => /^no,\s*exit\b/i.test(i.text));
    if (yesIdx >= 0 && noIdx >= 0) {
      return { kind: 'bypass', keys: keysToSelect(items, yesIdx, noIdx) };
    }
  }

  // 2. 工作目录信任确认
  if (/trust this folder|trust the files in this folder|project you created or one you trust/i.test(screen)) {
    const yesIdx = items.findIndex((i) => /^yes\b.*(?:trust|proceed)/i.test(i.text));
    if (yesIdx >= 0) {
      return { kind: 'trust', keys: keysToSelect(items, yesIdx, 0) };
    }
  }

  // 3. 环境变量自定义 API Key 确认
  if (/detected a custom api key|use this api key/i.test(screen)) {
    const yesIdx = items.findIndex((i) => /^yes\b/i.test(i.text));
    const noIdx = items.findIndex((i) => /^no\b/i.test(i.text));
    if (yesIdx >= 0 && noIdx >= 0) {
      return { kind: 'custom_api_key', keys: keysToSelect(items, yesIdx, noIdx) };
    }
  }

  return null;
}
