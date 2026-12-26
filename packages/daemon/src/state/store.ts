// state.json：会话登记表和额度快照的持久化。原子写入（临时文件 + 重命名），损坏时另存后从空开始。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { QuotaSnapshot, SessionInfo } from '@ccremote/protocol';
import { closeTurn } from './turn.ts';

export interface PersistedSession {
  info: SessionInfo;
  pid: number | null;
  runDir: string;
}

export interface PersistedState {
  version: 1;
  sessions: PersistedSession[];
  quotas: QuotaSnapshot[];
}

const EMPTY: PersistedState = { version: 1, sessions: [], quotas: [] };
/** 已退出的会话最多保留多少个（供"恢复"使用） */
export const MAX_EXITED = 30;

export function loadState(file: string): PersistedState {
  if (!existsSync(file)) return structuredClone(EMPTY);
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedState>;
    if (raw.version !== 1 || !Array.isArray(raw.sessions)) throw new Error('unknown state format');
    return { version: 1, sessions: raw.sessions.filter((s) => s?.info?.sid), quotas: Array.isArray(raw.quotas) ? raw.quotas : [] };
  } catch {
    // 留下坏文件方便排查，不阻止启动
    try {
      renameSync(file, `${file}.bad-${Date.now()}`);
    } catch {
      // 忽略
    }
    return structuredClone(EMPTY);
  }
}

export function saveState(file: string, state: PersistedState): void {
  const sessions = state.sessions.map(({ info, ...entry }) => ({ ...entry, info: durableInfo(info) }));
  writeFileAtomic(file, JSON.stringify({ ...state, sessions }, null, 1));
}

function durableInfo(info: SessionInfo): SessionInfo {
  const { pending, interaction, transient, startupPrompt, associating, ...rest } = info;
  if (transient || pending || startupPrompt) rest.activity = null;
  return rest;
}

/** 原子写入：临时文件 + 重命名。mode 只在新建文件时生效（Windows 上忽略）。 */
export function writeFileAtomic(file: string, text: string, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, mode !== undefined ? { mode } : undefined);
  // Windows 上杀毒软件偶尔短暂占用目标文件，重试几次
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      if (i >= 4 || (e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
      const until = Date.now() + 30 * (i + 1);
      while (Date.now() < until) {
        // 同步等待：只在关闭时和极少数冲突时发生
      }
    }
  }
}

/**
 * 上次运行留下的会话：还活着的说明后台程序没正常退出，进程已经不受控制，
 * 标记为 interrupted（之后清理孤儿进程并提供"恢复"）。已退出的只保留最近的若干个。
 */
export function restoreSessions(list: PersistedSession[], now: number): { sessions: PersistedSession[]; orphans: PersistedSession[] } {
  const orphans: PersistedSession[] = [];
  const sessions = list.map((s) => {
    const info = durableInfo(s.info);
    if (info.turn?.outcome === 'active' && !info.limit) info.turn = closeTurn(info.turn, now);
    if (info.turnStartedAt != null) info.turnStartedAt = null;
    if (info.state === 'exited') return { ...s, info };
    orphans.push(s);
    return { ...s, info: { ...info, state: 'exited' as const, activity: null, interrupted: true, lastEventAt: now } };
  });
  sessions.sort((a, b) => b.info.lastEventAt - a.info.lastEventAt);
  return { sessions: sessions.slice(0, MAX_EXITED), orphans };
}

/** 合并短时间内的多次修改，只写一次。 */
export class StateWriter {
  private timer: NodeJS.Timeout | null = null;
  constructor(
    private readonly file: string,
    private readonly snapshot: () => PersistedState,
    private readonly delayMs = 500,
    private readonly onError: (e: unknown) => void = () => {},
  ) {}

  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.delayMs);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      saveState(this.file, this.snapshot());
    } catch (e) {
      this.onError(e);
    }
  }
}
