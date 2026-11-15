// 会话页的快捷按钮：内置按钮可以隐藏，也可以加自己的按钮（斜杠命令或一句常用的话）。
// 只存在这台设备的浏览器里；每台手机可以有自己的布局。
import { useSyncExternalStore } from 'react';
import type { NamedKey } from '@ccremote/protocol';

export type DockId = 'compact' | 'effort' | 'model' | 'usage' | 'rewind' | 'more';

export const DOCK_BUTTONS: { id: DockId; label: string }[] = [
  { id: 'compact', label: '压缩' },
  { id: 'effort', label: 'effort' },
  { id: 'model', label: '模型' },
  { id: 'usage', label: '/usage' },
  { id: 'rewind', label: '/rewind' },
  { id: 'more', label: '更多' },
];

export const KEY_BUTTONS: { key: NamedKey; label: string; cls?: string; hint?: string }[] = [
  { key: 'Esc', label: 'Esc', cls: 'esc' },
  { key: 'Shift+Tab', label: '⇧Tab', hint: '切换权限模式' },
  { key: 'Tab', label: 'Tab' },
  { key: 'Up', label: '↑' },
  { key: 'Down', label: '↓' },
  { key: 'Left', label: '←' },
  { key: 'Right', label: '→' },
  { key: 'Enter', label: '⏎' },
  { key: 'Backspace', label: '⌫' },
  { key: 'Ctrl+C', label: '^C', hint: '中断' },
  { key: 'Ctrl+V', label: '^V', hint: '粘贴电脑剪贴板里的图片' },
];

/** 默认不显示的按键（屏幕放不下太多） */
const DEFAULT_HIDDEN = ['key:Left', 'key:Right', 'key:Backspace'];

export interface CustomButton {
  id: string;
  label: string;
  /** "/xxx" 按斜杠命令发送；其他内容当作一句话发送并回车 */
  value: string;
}

export interface ButtonPrefs {
  hidden: string[];
  custom: CustomButton[];
}

const KEY = 'ccremote.buttons';
const listeners = new Set<() => void>();

function read(): ButtonPrefs {
  try {
    const j = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<ButtonPrefs> | null;
    if (j && Array.isArray(j.hidden) && Array.isArray(j.custom)) return { hidden: j.hidden, custom: j.custom };
  } catch {
    // 存坏了就用默认
  }
  return { hidden: DEFAULT_HIDDEN, custom: [] };
}

let current = read();

export const buttonId = {
  dock: (id: DockId) => `dock:${id}`,
  key: (k: NamedKey) => `key:${k}`,
};

export function useButtonPrefs(): ButtonPrefs {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => current,
  );
}

export function saveButtonPrefs(next: ButtonPrefs): void {
  current = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 隐私模式写不进去也不影响本次使用
  }
  for (const fn of listeners) fn();
}

export function setHidden(id: string, hidden: boolean): void {
  const set = new Set(current.hidden);
  if (hidden) set.add(id);
  else set.delete(id);
  saveButtonPrefs({ ...current, hidden: [...set] });
}

export function addCustom(label: string, value: string): void {
  const b: CustomButton = { id: Math.random().toString(36).slice(2, 10), label: label.trim(), value: value.trim() };
  saveButtonPrefs({ ...current, custom: [...current.custom, b] });
}

export function removeCustom(id: string): void {
  saveButtonPrefs({ ...current, custom: current.custom.filter((b) => b.id !== id) });
}

export function resetButtons(): void {
  saveButtonPrefs({ hidden: DEFAULT_HIDDEN, custom: [] });
}
