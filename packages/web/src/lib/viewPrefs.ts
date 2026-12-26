// 只保存在当前浏览器的界面与触感偏好。
import { useSyncExternalStore } from 'react';

/** row：常驻一行；panel：收进输入框旁的 / 按钮 */
export type DockMode = 'row' | 'panel';
/** always：一直显示；auto：Claude 在等你选择（权限确认、选项列表）时才显示；never：不显示 */
export type KeysMode = 'always' | 'auto' | 'never';

/** thread：Kettu 风格对话视图（默认）；term：原始终端兜底 */
export type SessionViewMode = 'thread' | 'term';

export interface ViewPrefs {
  haptics: boolean;
  dock: DockMode;
  keys: KeysMode;
  /** 挡住终端底部 Claude 自己的输入框和状态栏 */
  hideClaudeInput: boolean;
  fontSize: number;
  defaultView: SessionViewMode;
}

const KEY = 'ccremote.view';
const DEFAULTS: ViewPrefs = { haptics: true, dock: 'panel', keys: 'auto', hideClaudeInput: true, fontSize: 12, defaultView: 'thread' };
const listeners = new Set<() => void>();

function read(): ViewPrefs {
  try {
    const j = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<ViewPrefs> | null;
    // 旧版本单独存的字号
    const legacyFont = Number(localStorage.getItem('ccremote.fontSize')) || undefined;
    return { ...DEFAULTS, ...(legacyFont ? { fontSize: legacyFont } : {}), ...(j ?? {}) };
  } catch {
    return DEFAULTS;
  }
}

let current = read();

export function getViewPrefs(): ViewPrefs {
  return current;
}

export function setViewPrefs(patch: Partial<ViewPrefs>): void {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch { /* 禁用存储时，偏好在本页内生效。 */ }
  for (const l of listeners) l();
}

export function useViewPrefs(): ViewPrefs {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getViewPrefs,
  );
}
