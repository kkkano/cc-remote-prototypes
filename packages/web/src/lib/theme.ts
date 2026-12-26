// Kettu 同款浅色 / 深色双主题管理：支持跟随系统、手动浅色、手动深色，并同步浏览器 theme-color。
import { useSyncExternalStore } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';

const KEY = 'ccremote.theme';
const listeners = new Set<() => void>();

function readMode(): ThemeMode {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {
    // 忽略存储异常
  }
  return 'system';
}

let mode: ThemeMode = readMode();

export function resolveTheme(m: ThemeMode): 'light' | 'dark' {
  if (m === 'light' || m === 'dark') return m;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyTheme(m: ThemeMode = mode): void {
  const resolved = resolveTheme(m);
  document.documentElement.dataset.theme = resolved;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim();
}

export function initTheme(): void {
  applyTheme(mode);
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
  mq?.addEventListener?.('change', () => {
    if (mode === 'system') {
      applyTheme('system');
      for (const l of listeners) l();
    }
  });
}

export function setThemeMode(next: ThemeMode): void {
  mode = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // 忽略存储异常
  }
  applyTheme(next);
  for (const l of listeners) l();
}

export function toggleThemeQuick(): void {
  const current = resolveTheme(mode);
  setThemeMode(current === 'dark' ? 'light' : 'dark');
}

export function useThemeMode(): ThemeMode {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => mode,
  );
}
