// 会话登记表：启动、输入、状态更新、退出、持久化与恢复。见 docs/architecture.md。
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { bracketedPaste, KEY_BYTES, type AgentKind, type ClientMessage, type CommandCount, type LaunchCheck, type LimitInfo, type ProfileSummary, type QuotaGroupInfo, type QuotaSnapshot, type SessionInfo, type SideChatState, type ThreadItem } from '@ccremote/protocol';
import type { Profile } from '../config/schema.ts';
import { countCommands, historyFiles } from '../ingest/history.ts';
import { listProfileConversations, projectKey, recordDirKey, recordDirOf } from '../ingest/browse.ts';
import { buildClaudeLaunch, type LaunchPlan, type LaunchRequest } from '../launch/claude.ts';
import { buildCodexLaunch } from '../launch/codex.ts';
import { RolloutRegistry, RolloutTail, type RolloutLine } from '../ingest/rollout.ts';
import { TranscriptTail } from '../ingest/transcript.ts';
import { extractClaudeBtwOverlay, hasClaudeBtwOverlay, mergeCodexSideMessages, parseCodexSideViewport, type CodexSideScan } from '../ingest/side.ts';
import { ThreadStore, extractScreenApproval, extractSlashScreenOutput, shortTitle, type IngestResult } from '../ingest/thread.ts';
import { applyRollout, codexFooter, codexIdle, codexScreenState } from '../state/codex.ts';
import { dirExists, profileExecutable } from '../launch/resolve.ts';
import { appHome, paths, expandHome } from '../paths.ts';
import { PtyHost, type Frame } from '../pty/host.ts';
import { scanClaudeScreen } from '../state/claude-screen.ts';
import { detectClaudeStartupPrompt } from '../state/startup.ts';
import { closeTurn, reduceTurn } from '../state/turn.ts';
import { applyHook, applyStatusLine, type HookPayload, type StatusLineInput } from '../state/machine.ts';
import { InterruptWatch, isInterruptKey } from '../state/interrupt.ts';
import { cleanupOrphans } from '../state/orphans.ts';
import { StateWriter, loadState, restoreSessions, type PersistedState } from '../state/store.ts';
import type { Logger } from '../log.ts';

import { relayPath } from '../assets.ts';
import { draftAfter } from '../pty/input.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function createSideState(agent: AgentKind): SideChatState {
  return {
    mode: agent === 'codex' ? 'persistent' : 'ephemeral',
    open: false,
    focus: 'main',
    ...(agent === 'codex' ? { split: false } : {}),
    busy: false,
    messages: [],
  };
}

function sideSnapshotEqual(a: SideChatState, b: SideChatState): boolean {
  if (a.mode !== b.mode || a.open !== b.open || a.focus !== b.focus || !!a.split !== !!b.split || a.busy !== b.busy) return false;
  if (a.messages.length !== b.messages.length) return false;
  for (let i = 0; i < a.messages.length; i++) {
    const x = a.messages[i]!;
    const y = b.messages[i]!;
    if (x.id !== y.id || x.role !== y.role || x.text !== y.text || !!x.streaming !== !!y.streaming) return false;
  }
  return true;
}

/** 向上查找 .git/HEAD 读取当前分支名（纯文件读取，不启子进程）。 */
function detectGitBranch(cwd: string): string | null {
  let dir = cwd;
  for (let i = 0; i < 6; i++) {
    const gitPath = join(dir, '.git');
    try {
      if (existsSync(gitPath)) {
        let headFile = join(gitPath, 'HEAD');
        if (!existsSync(headFile)) {
          // worktree / submodule 的 .git 是文本文件："gitdir: ..."
          const ptr = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitPath, 'utf8'));
          if (ptr) headFile = join(dir, ptr[1]!.trim(), 'HEAD');
        }
        if (existsSync(headFile)) {
          const head = readFileSync(headFile, 'utf8').trim();
          const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
          return m ? m[1]! : head.slice(0, 7);
        }
      }
    } catch {
      return null;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

interface Entry {
  info: SessionInfo;
  secret: string;
  pty: PtyHost | null;
  pid: number | null;
  runDir: string;
  /** 启动时实际使用的记录目录，只在后台内部比较，不下发手机。 */
  recordDir?: string;
  watch: InterruptWatch;
  /** 结构化对话流状态（用于手机端对话视图） */
  thread: ThreadStore;
  /** 侧边对话状态（Claude 临时浮层问答 / Codex 持续多轮侧边会话） */
  side: SideChatState;
  sideSeq: number;
  /** 正在运行中的侧边浮层抓取取消句柄 */
  sideWatcher?: (() => void) | null;
  /** claude：跟踪 transcript.jsonl */
  transcript?: TranscriptTail;
  /** 用户要求结束（stop），退出不算意外 */
  stopRequested?: boolean;
  inputPending?: boolean;
  /** codex：跟踪 rollout 文件 */
  tail?: RolloutTail;
  nativeTurnId?: string;
  seenTurns?: Set<string>;
  finalText?: string;
  continuing?: boolean;
  revision?: number;
  feedbackTimer?: NodeJS.Timeout;
  /** codex / claude：按画面认状态的节流计时器 */
  screenTimer?: NodeJS.Timeout | null;
  /** claude：由终端画面扫描接管的瞬态（重连 / 压缩），避免与 Hook 冲突 */
  claudeScreenOwned?: 'compacting' | null;
  /** /compact 压缩完成追踪的取消句柄 */
  compactStop?: (() => void) | null;
}

export interface ManagerEvents {
  session: [{ sid: string; patch: Partial<SessionInfo> }];
  added: [SessionInfo];
  removed: [string];
  quota: [QuotaSnapshot];
  commands: [CommandCount[]];
  frame: [string, Frame];
  thread: [string, ThreadItem[]];
  side: [string, SideChatState];
  notice: [{ level: 'info' | 'warn' | 'error'; text: string }];
  /** 进程退出；unexpected = 不是用户结束、不是 claude 自己正常退出、退出码非 0 */
  exit: [{ info: SessionInfo; unexpected: boolean }];
  /** 用户按 Esc / Ctrl+C 打断了任务（马上会有一个回到 idle 的 session 事件） */
  interrupted: [string];
}

export interface ManagerOptions {
  port: number;
  profiles: Profile[];
  log: Logger;
  baseEnv?: NodeJS.ProcessEnv;
  relayPath?: string;
  /** state.json 路径；不传则不持久化（测试） */
  stateFile?: string;
  /** 测试注入：替换 Profile → 启动计划的构建 */
  buildPlan?: typeof buildClaudeLaunch;
}

/**
 * 额度分组的标识。用户显式写了 quota_group 就用它；否则由密钥引用或 config_dir 推导，
 * 推导结果做哈希，避免把密钥引用路径发到手机上。
 */
export function quotaGroupOf(p: Profile): string {
  if (p.quota_group) return p.quota_group;
  const basis = p.auto_auth ? `secret:${p.auto_auth.secret}` : p.config_dir ? `dir:${expandHome(p.config_dir)}` : `profile:${p.name}`;
  return `${p.agent}-${createHash('sha256').update(basis).digest('hex').slice(0, 10)}`;
}

/** 首页额度仪表：每个分组一块，名字取用户写的 quota_group，否则列出共用这个账号的 Profile。 */
export function quotaGroupsOf(profiles: Profile[]): QuotaGroupInfo[] {
  const map = new Map<string, QuotaGroupInfo>();
  for (const p of profiles) {
    const id = quotaGroupOf(p);
    const g = map.get(id) ?? { id, label: p.quota_group ?? '', profiles: [] };
    g.profiles.push(p.name);
    map.set(id, g);
  }
  return [...map.values()].map((g) => ({ ...g, label: g.label || g.profiles.join('、') }));
}

export function summarizeProfile(p: Profile): ProfileSummary {
  return {
    name: p.name,
    agent: p.agent,
    model: p.model ?? p.model_all ?? null,
    effort: p.effort ?? null,
    cwdPresets: p.cwd_presets.map(expandHome),
    quotaGroup: quotaGroupOf(p),
    skipPermissions: p.flags.skip_permissions ?? false,
  };
}

function runBefore(run: string, env: Record<string, string>, cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(run, { shell: true, env, cwd, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    child.stderr.on('data', (c) => (err += c));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`启动前命令超时（${timeoutMs} ms）`));
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`启动前命令退出码 ${code}${err ? `：${err.trim().slice(0, 200)}` : ''}`));
    });
  });
}

const hasData = (q: QuotaSnapshot | undefined) => !!(q && (q.fiveHour || q.sevenDay));

export class SessionManager extends EventEmitter<ManagerEvents> {
  private readonly entries = new Map<string, Entry>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly quotas = new Map<string, QuotaSnapshot>();
  private readonly writer: StateWriter | null;
  private readonly outbox: { sid: string; patch: Partial<SessionInfo> }[] = [];
  private emitting = false;
  /** 已被某个 codex 会话认领的 rollout 文件 */
  private readonly rollouts = new RolloutRegistry();
  /** before 脚本等异步步骤期间也占位，防止两个并发请求恢复同一记录。 */
  private readonly pendingResumes = new Set<string>();
  commands: CommandCount[] = [];
  profiles: Profile[];

  constructor(private readonly opts: ManagerOptions) {
    super();
    this.profiles = opts.profiles;
    this.writer = opts.stateFile
      ? new StateWriter(opts.stateFile, () => this.persisted(), 500, (e) => opts.log.error('state.save_failed', { err: String(e) }))
      : null;
  }

  list(): SessionInfo[] {
    return [...this.entries.values()].map((e) => e.info);
  }

  get(sid: string): SessionInfo | undefined {
    return this.entries.get(sid)?.info;
  }

  quotaList(): QuotaSnapshot[] {
    return [...this.quotas.values()];
  }

  quotaGroups(): QuotaGroupInfo[] {
    return quotaGroupsOf(this.profiles);
  }

  pty(sid: string): PtyHost | null {
    return this.entries.get(sid)?.pty ?? null;
  }

  /** 每个会话共用一个队尾，包含终端输入、交接和后台的延迟写入。 */
  inOrder(sid: string, step: () => unknown): Promise<void> {
    const run = (this.queues.get(sid) ?? Promise.resolve()).then(async () => void (await step()));
    const tail = run.catch(() => undefined);
    this.queues.set(sid, tail);
    void tail.then(() => {
      if (this.queues.get(sid) === tail) this.queues.delete(sid);
    });
    return run;
  }

  hasInput(sid: string): boolean {
    return !!this.entries.get(sid)?.inputPending;
  }

  threadSnapshot(sid: string): ThreadItem[] {
    return this.entries.get(sid)?.thread.snapshot() ?? [];
  }

  toolOutput(sid: string, ref: string): string | undefined {
    return this.entries.get(sid)?.thread.toolOutput(ref);
  }

  sideSnapshot(sid: string): SideChatState | null {
    const e = this.entries.get(sid);
    if (!e) return null;
    return { ...e.side, messages: e.side.messages.map((m) => ({ ...m })) };
  }

  private emitSide(sid: string): void {
    const snap = this.sideSnapshot(sid);
    if (snap) this.emit('side', sid, snap);
  }

  private nextSideId(e: Entry, prefix: string): string {
    return `side-${prefix}-${++e.sideSeq}`;
  }

  /** 判断当前 Codex 会话的终端光标是否正位于侧边对话窗格内 */
  isSideFocused(sid: string): boolean {
    const e = this.entries.get(sid);
    return !!e && e.info.agent === 'codex' && e.side.open && e.side.focus === 'side';
  }

  /** 读屏和按键间隔期间，主会话可能弹出审批菜单。每一步都要重新检查。 */
  private writeSide(e: Entry, data: string): void {
    if (!e.pty?.alive || e.stopRequested || e.info.state === 'exited' || e.info.pending) {
      throw new Error('会话已结束或正在等待确认，侧边操作已停止，请核对终端');
    }
    e.pty.write(data);
  }

  /** 若 Codex 当前聚焦在侧边窗格，在发主对话消息前切回主输入框，避免消息串台 */
  async ensureMainFocus(sid: string): Promise<void> {
    const e = this.entries.get(sid);
    const p = e?.pty;
    if (!e || !p?.alive || e.info.agent !== 'codex') return;
    const scan = parseCodexSideViewport(await p.viewportState());
    this.applyCodexSideScan(sid, scan);
    if (!scan.open || scan.focus !== 'side') return;
    if (scan.split) {
      this.writeSide(e, '\x18');
      await sleep(60);
      this.writeSide(e, 'c');
    } else {
      this.writeSide(e, KEY_BYTES['Ctrl+C']);
    }
    await sleep(160);
    if (p.alive) this.applyCodexSideScan(sid, parseCodexSideViewport(await p.viewportState()));
  }

  /** 原始终端模式下，用户在 Codex 侧边窗格直接发出的输入也同步记入侧边对话列表 */
  recordFocusedSideUser(sid: string, text: string): void {
    const e = this.entries.get(sid);
    const clean = text.trim();
    if (!e || !clean) return;
    const now = Date.now();
    e.side = {
      ...e.side,
      busy: true,
      messages: [
        ...e.side.messages.slice(-38),
        { id: this.nextSideId(e, 'u'), role: 'user', text: clean, ts: now },
        { id: this.nextSideId(e, 'a'), role: 'assistant', text: '', ts: now, streaming: true },
      ],
    };
    this.emitSide(sid);
  }

  /** 将扫描到的 Codex 侧边窗格状态同步至 Entry，仅在状态变化时广播 */
  private applyCodexSideScan(sid: string, scan: CodexSideScan): void {
    const e = this.entries.get(sid);
    if (!e || e.info.agent !== 'codex') return;
    const now = Date.now();
    const prev = e.side;
    const merged = scan.open
      ? mergeCodexSideMessages(prev.messages, scan.turns, scan.busy, now, () => this.nextSideId(e, 'm'))
      : prev.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m));
    const hasPendingStream = merged.some((m) => m.streaming);
    const next: SideChatState = {
      mode: 'persistent',
      open: scan.open,
      focus: scan.open ? scan.focus : 'main',
      split: scan.split,
      busy: scan.open ? scan.busy || hasPendingStream : false,
      messages: merged.slice(-40),
    };
    if (sideSnapshotEqual(prev, next)) return;
    e.side = next;
    this.emitSide(sid);
  }

  /** Claude Code 临时侧边问答（/btw）：实时抓取终端浮层流式回复；可选答完后自动发 Esc 关闭浮层释放主输入 */
  private startClaudeBtwCapture(
    sid: string,
    question: string,
    beforeLines: string[],
    opts: { autoDismiss: boolean },
  ): void {
    const e = this.entries.get(sid);
    const pty = e?.pty;
    if (!e || !pty?.alive) return;
    e.sideWatcher?.();
    e.sideWatcher = null;

    const now = Date.now();
    const userId = this.nextSideId(e, 'u');
    const asstId = this.nextSideId(e, 'a');
    e.side = {
      mode: 'ephemeral',
      open: true,
      focus: 'main',
      busy: true,
      messages: [
        ...e.side.messages.slice(-38),
        { id: userId, role: 'user', text: question, ts: now },
        { id: asstId, role: 'assistant', text: '', ts: now, streaming: true },
      ],
    };
    this.emitSide(sid);

    let done = false;
    let pollTimer: NodeJS.Timeout | null = null;
    let settleTimer: NodeJS.Timeout | null = null;
    let lastText = '';
    let sawOverlay = false;

    const cleanup = () => {
      if (done) return;
      done = true;
      pty.off('frame', onFrame);
      if (pollTimer) clearTimeout(pollTimer);
      if (settleTimer) clearTimeout(settleTimer);
      clearTimeout(maxTimer);
      if (e.sideWatcher === cleanup) e.sideWatcher = null;
    };
    e.sideWatcher = cleanup;

    const updateAssistant = (text: string, streaming: boolean, open: boolean) => {
      const idx = e.side.messages.findIndex((m) => m.id === asstId);
      if (idx < 0) return;
      const messages = e.side.messages.slice();
      messages[idx] = { ...messages[idx]!, text, streaming, ts: Date.now() };
      const next: SideChatState = { ...e.side, open, busy: streaming, messages };
      if (sideSnapshotEqual(e.side, next)) return;
      e.side = next;
      this.emitSide(sid);
    };

    const finalize = async (finalText: string) => {
      if (done) return;
      cleanup();
      await this.inOrder(sid, async () => {
        if (!pty.alive || this.entries.get(sid) !== e || e.side.messages.at(-1)?.id !== asstId) return;
        const vp = await pty.viewportState();
        let stillOpen = hasClaudeBtwOverlay(vp.lines);
        if (stillOpen && opts.autoDismiss && e.side.open && !e.info.pending && !e.inputPending && !e.stopRequested && e.pty === pty) {
          pty.write(KEY_BYTES.Esc);
          stillOpen = false;
        }
        updateAssistant(finalText || '（未捕获到浮层正文，可切到原始终端查看）', false, stillOpen);
      });
    };

    const inspect = async () => {
      if (done || !pty.alive || this.entries.get(sid) !== e) return cleanup();
      const vp = await pty.viewportState();
      const scan = extractClaudeBtwOverlay(beforeLines, vp.lines, question);
      const overlayNow = hasClaudeBtwOverlay(vp.lines);
      if (overlayNow || scan.text || scan.loading) sawOverlay = true;

      // 用户在终端里手动按 Esc 关闭了浮层
      if (sawOverlay && !overlayNow && vp.lines.some((l) => /\[btw closed\]/i.test(l))) {
        await finalize(scan.text || lastText);
        return;
      }

      if (scan.text && scan.text !== lastText) {
        lastText = scan.text;
        updateAssistant(scan.text, true, true);
      }

      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (scan.hasDismissHint && (scan.text || lastText)) {
        settleTimer = setTimeout(() => void finalize(scan.text || lastText), 380);
        settleTimer.unref?.();
      } else if ((scan.text || lastText) && !scan.loading) {
        settleTimer = setTimeout(() => void finalize(scan.text || lastText), 2200);
        settleTimer.unref?.();
      }
    };

    const onFrame = () => {
      if (done || pollTimer) return;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        void inspect();
      }, 120);
      pollTimer.unref?.();
    };

    pty.on('frame', onFrame);
    // 即使短时间无新帧也触发一次检查（兼容快速响应的假代理与低延迟模型）
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void inspect();
    }, 180);
    pollTimer.unref?.();

    const maxTimer = setTimeout(() => void finalize(lastText), 90_000);
    maxTimer.unref?.();
  }

  /** 处理来自手机端的侧边对话控制动作（Claude /btw 临时问答 & Codex /side 持续多轮对话） */
  async handleSide(
    sid: string,
    data: Extract<ClientMessage, { t: 'side' }>['data'],
    delayMs?: number,
  ): Promise<void> {
    const e = this.entries.get(sid);
    if (!e) throw new Error('会话不存在');

    if (data.action === 'clear') {
      e.sideWatcher?.();
      e.sideWatcher = null;
      e.side = { ...e.side, busy: false, messages: [] };
      this.emitSide(sid);
      return;
    }

    const pty = e.pty;
    if (!pty?.alive) throw new Error('会话已结束');
    if (e.stopRequested || e.info.pending) throw new Error('会话正在结束或等待确认，请先核对终端');
    const write = (data: string) => this.writeSide(e, data);
    const isCodex = e.info.agent === 'codex';
    const slashDelay = delayMs ?? (isCodex ? 160 : 80);
    const pasteDelay = delayMs ?? (isCodex ? 260 : 80);

    if (data.action === 'close') {
      if (!isCodex) {
        e.sideWatcher?.();
        e.sideWatcher = null;
        const vp = await pty.viewportState();
        if (hasClaudeBtwOverlay(vp.lines)) write(KEY_BYTES.Esc);
        e.side = {
          ...e.side,
          open: false,
          busy: false,
          messages: e.side.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
        };
        this.emitSide(sid);
        return;
      }
      const scan = parseCodexSideViewport(await pty.viewportState());
      if (scan.open) {
        if (scan.split) {
          if (scan.focus !== 'side') {
            write('\x18');
            await sleep(60);
            write('s');
            await sleep(120);
          }
          write('\x18');
          await sleep(60);
          write(data.hard ? 'w' : '-');
        } else {
          write(KEY_BYTES['Ctrl+C']);
        }
        await sleep(200);
      }
      if (pty.alive) this.applyCodexSideScan(sid, parseCodexSideViewport(await pty.viewportState()));
      return;
    }

    if (data.action === 'open') {
      if (!isCodex) return;
      const scan = parseCodexSideViewport(await pty.viewportState());
      if (!scan.open) {
        write('/side');
        await sleep(slashDelay);
        write('\r');
        await sleep(240);
      } else if (scan.split && scan.focus !== 'side') {
        write('\x18');
        await sleep(60);
        write('s');
        await sleep(140);
      }
      if (pty.alive) this.applyCodexSideScan(sid, parseCodexSideViewport(await pty.viewportState()));
      return;
    }

    if (data.action === 'focus') {
      if (!isCodex) return;
      const scan = parseCodexSideViewport(await pty.viewportState());
      if (data.target === 'main') {
        if (scan.open && scan.split && scan.focus !== 'main') {
          write('\x18');
          await sleep(60);
          write('c');
        } else if (scan.open && !scan.split) {
          write(KEY_BYTES['Ctrl+C']);
        }
      } else {
        if (!scan.open) {
          write('/side');
          await sleep(slashDelay);
          write('\r');
        } else if (scan.split && scan.focus !== 'side') {
          write('\x18');
          await sleep(60);
          write('s');
        }
      }
      await sleep(180);
      if (pty.alive) this.applyCodexSideScan(sid, parseCodexSideViewport(await pty.viewportState()));
      return;
    }

    // action === 'ask'
    const clean = data.text.trim();
    if (!clean) return;

    if (!isCodex) {
      const before = (await pty.viewportState()).lines;
      const oneLine = clean.replace(/\s*\n\s*/g, ' ').slice(0, 1990);
      this.startClaudeBtwCapture(sid, clean, before, { autoDismiss: true });
      write(`/btw ${oneLine}`);
      await sleep(slashDelay);
      write('\r');
      return;
    }

    // Codex：支持多轮持续侧边会话（未开启时用 /side 打开，已开启时切到侧边窗格直接发）
    const now = Date.now();
    e.side = {
      ...e.side,
      open: true,
      focus: 'side',
      busy: true,
      messages: [
        ...e.side.messages.slice(-38),
        { id: this.nextSideId(e, 'u'), role: 'user', text: clean, ts: now },
        { id: this.nextSideId(e, 'a'), role: 'assistant', text: '', ts: now, streaming: true },
      ],
    };
    this.emitSide(sid);

    const scan = parseCodexSideViewport(await pty.viewportState());
    if (!scan.open) {
      if (!clean.includes('\n') && clean.length <= 1990) {
        write(`/side ${clean}`);
        await sleep(slashDelay);
        write('\r');
      } else {
        write('/side');
        await sleep(slashDelay);
        write('\r');
        await sleep(360);
        write(bracketedPaste(clean, false));
        await sleep(pasteDelay);
        write('\r');
      }
    } else {
      if (scan.split && scan.focus !== 'side') {
        write('\x18');
        await sleep(60);
        write('s');
        await sleep(150);
      }
      write(bracketedPaste(clean, false));
      await sleep(pasteDelay);
      write('\r');
    }

    // 主动探测一次初始打开/回复变化，后续由 watchCodex 帧回调持续流式更新
    setTimeout(() => {
      if (!pty.alive || this.entries.get(sid) !== e) return;
      void pty.viewportState().then((vp) => this.applyCodexSideScan(sid, parseCodexSideViewport(vp)));
    }, 320).unref?.();
  }

  /** 记录从手机发送的普通提示词，实现对话流即时回显（后续 transcript/rollout 落盘时自动去重）。 */
  recordSubmittedPrompt(sid: string, text: string): void {
    const e = this.entries.get(sid);
    if (!e || !text.trim() || text.trim().startsWith('/')) return;
    // 启动中或审批/信任确认阶段输入不会进入对话记录，避免乐观写入造成重复气泡
    if (e.info.state === 'starting' || e.info.state === 'needs_confirm') return;
    if (e.info.state === 'limited') e.continuing = false;
    if (!e.info.taskTitle) this.patch(sid, { taskTitle: shortTitle(text) });
    if (e.info.agent === 'codex' && !e.info.agentSessionId) {
      e.tail?.expectPrompt(text);
      this.patch(sid, { associating: true });
    }
    const changed = e.thread.addUser(text, Date.now());
    if (changed.length) {
      this.emit('thread', sid, changed);
      this.patch(sid, { lastMessageId: changed[0]!.id });
    }
  }

  /** 执行斜杠命令：处理 /new、/clear 的状态同步，并自动捕获查询型斜杠命令的终端输出写入对话流。 */
  async runSlashCommand(sid: string, command: string, writeToPty: () => Promise<void>): Promise<void> {
    const e = this.entries.get(sid);
    const pty = e?.pty;
    const trimmed = command.trim();
    const parts = trimmed.slice(1).split(/\s+/);
    const name = (parts[0] ?? '').toLowerCase();
    const hasArgs = parts.length > 1;

    // 交互式 TUI 选择器、模型/effort 设置及退出类命令不抓屏塞进对话流
    const skipCapture =
      name === 'effort' ||
      name === 'model' ||
      name === 'btw' ||
      name === 'side' ||
      name === 'new' ||
      name === 'clear' ||
      name === 'quit' ||
      name === 'exit' ||
      name === 'logout' ||
      name === 'diff' ||
      name === 'resume' ||
      name === 'rewind' ||
      name === 'permissions' ||
      name === 'config' ||
      name === 'memory' ||
      name === 'agents' ||
      name === 'hooks' ||
      name === 'mention' ||
      (name === 'review' && !hasArgs);

    const beforeBtw = e && name === 'btw' && e.info.agent === 'claude' && pty?.alive ? (await pty.viewportState()).lines : null;
    const before = !skipCapture && pty?.alive ? await pty.screenText() : null;
    const beforeCount = e ? e.thread.snapshot().length : 0;

    await writeToPty();
    if (!e) return;

    if (name === 'btw' && e.info.agent === 'claude' && beforeBtw) {
      const q = trimmed.slice(4).trim();
      if (q) this.startClaudeBtwCapture(sid, q, beforeBtw, { autoDismiss: false });
      return;
    }
    if ((name === 'side' || name === 'btw') && e.info.agent === 'codex') {
      const q = trimmed.replace(/^\/(?:side|btw)\s*/i, '').trim();
      if (q) this.recordFocusedSideUser(sid, q);
      return;
    }

    if (name === 'new' || name === 'clear') {
      const now = Date.now();
      e.tail?.resetForNewSession(now);
      e.nativeTurnId = undefined;
      e.finalText = undefined;
      this.patch(sid, {
        ...(e.tail || name === 'new' ? { agentSessionId: null } : {}), ctx: null, lastEventAt: now, associating: false,
        taskId: randomBytes(9).toString('base64url'), taskTitle: null, lastPreview: null, lastMessageId: null,
        turn: null, turnStartedAt: null, pending: null, transient: null, activity: null, state: 'idle', limit: null,
      });
      const changed = e.thread.addNotice('info', name === 'new' ? '已开始新对话（/new）' : '已清空对话（/clear）', now);
      if (changed.length) this.emit('thread', sid, changed);
      return;
    }
    if (name === 'compact') {
      this.trackCompact(sid, e, before, trimmed);
      return;
    }

    if (before === null || !pty?.alive) return;
    // 异步等待命令输出稳定后抓取屏幕增量，不阻塞 ack
    void (async () => {
      await new Promise<void>((resolve) => {
        let done = false;
        let idleTimer: NodeJS.Timeout | null = null;
        const finish = () => {
          if (done) return;
          done = true;
          pty.off('frame', onFrame);
          if (idleTimer) clearTimeout(idleTimer);
          clearTimeout(maxTimer);
          clearTimeout(initialTimer);
          resolve();
        };
        const onFrame = () => {
          clearTimeout(initialTimer);
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(finish, 380);
          idleTimer.unref?.();
        };
        pty.on('frame', onFrame);
        const initialTimer = setTimeout(finish, 900);
        initialTimer.unref?.();
        const maxTimer = setTimeout(finish, 2400);
        maxTimer.unref?.();
      });
      if (!pty.alive || this.entries.get(sid) !== e) return;
      if (e.info.state === 'running' || e.thread.snapshot().length !== beforeCount) return;
      const after = await pty.screenText();
      const out = extractSlashScreenOutput(before, after, trimmed);
      if (!out) return;
      const changed = e.thread.addSlashOutput(trimmed, out, Date.now());
      if (changed.length) this.emit('thread', sid, changed);
    })();
  }

  checkSecret(sid: string, given: string | undefined): boolean {
    const e = this.entries.get(sid);
    if (!e?.secret || !given) return false;
    const a = Buffer.from(e.secret);
    const b = Buffer.from(given);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  // ---------------- 持久化 ----------------

  private persisted(): PersistedState {
    return {
      version: 1,
      sessions: [...this.entries.values()].map((e) => ({ info: e.info, pid: e.pid, runDir: e.runDir })),
      quotas: this.quotaList(),
    };
  }

  private save(): void {
    this.writer?.schedule();
  }

  /**
   * 读取上次的 state.json。上次还在运行的会话标记为 interrupted，返回它们的 sid，
   * 调用方随后用 cleanupOrphans 结束遗留进程。
   */
  restore(now = Date.now()): string[] {
    if (!this.opts.stateFile) return [];
    const state = loadState(this.opts.stateFile);
    for (const q of state.quotas) this.quotas.set(q.group, q);
    const { sessions, orphans } = restoreSessions(state.sessions, now);
    for (const s of sessions) {
      this.entries.set(s.info.sid, {
        info: { ...s.info, pending: null },
        secret: '',
        pty: null,
        pid: null,
        runDir: s.runDir,
        watch: new InterruptWatch(),
        thread: new ThreadStore(s.info.agent, s.info.cwd),
        side: createSideState(s.info.agent),
        sideSeq: 0,
      });
    }
    // 不再登记的会话目录（被裁掉的旧会话、崩溃前没来得及登记的）
    for (const root of [join(appHome(), 'run'), join(appHome(), 'uploads')]) {
      if (!existsSync(root)) continue;
      for (const d of readdirSync(root)) if (!this.entries.has(d)) rmSync(join(root, d), { recursive: true, force: true });
    }
    this.save();
    return orphans.map((o) => o.info.sid);
  }

  /** 结束上次遗留的进程，完成后提示。 */
  async cleanupOrphans(sids: string[], clean: typeof cleanupOrphans = cleanupOrphans): Promise<number> {
    if (!sids.length) return 0;
    try {
      const n = await clean(sids);
      this.opts.log.info('orphans.cleaned', { sessions: sids.length, processes: n });
      if (n) this.emit('notice', { level: 'warn', text: `后台程序上次没有正常退出，已结束 ${n} 个遗留进程；对应会话可以从首页恢复` });
      return n;
    } catch (e) {
      this.opts.log.warn('orphans.failed', { err: String(e) });
      return 0;
    }
  }

  async refreshCommands(files = historyFiles(this.profiles, this.opts.baseEnv ?? process.env)): Promise<void> {
    try {
      const list = await countCommands(files);
      if (JSON.stringify(list) === JSON.stringify(this.commands)) return;
      this.commands = list;
      this.emit('commands', list);
    } catch (e) {
      this.opts.log.warn('history.failed', { err: String(e) });
    }
  }

  // ---------------- 启动、恢复 ----------------

  /** 只读预检。不运行 before、shell 命令或密钥解析，启动时仍按完整配置解析。 */
  checkLaunch(profile: Profile, cwd: string): LaunchCheck {
    const check: LaunchCheck = {};
    if (cwd) check.directoryExists = dirExists(expandHome(cwd));
    if (this.opts.buildPlan) return check;
    const resolved = profileExecutable(profile, this.opts.baseEnv ?? process.env);
    if (resolved !== undefined) check.engineAvailable = !!resolved;
    return check;
  }

  async launch(profileName: string, req: LaunchRequest & { cols?: number; rows?: number }, previous?: SessionInfo): Promise<SessionInfo> {
    const profile = this.profiles.find((p) => p.name === profileName);
    if (!profile) throw new Error(`没有名为 ${profileName} 的 Profile`);
    const cwd = expandHome(req.cwd);
    if (!dirExists(cwd)) throw new Error(`目录不存在：${cwd}`);

    const recordDir = recordDirKey(recordDirOf(profile, this.opts.baseEnv ?? process.env));
    const key = req.resume ? JSON.stringify([profile.agent, recordDir, req.resume]) : null;
    if (key) {
      const active = [...this.entries.values()].some((e) => e.pty?.alive && e.info.agent === profile.agent && e.info.agentSessionId === req.resume && e.recordDir === recordDir);
      if (active || this.pendingResumes.has(key)) throw new Error('同一记录已在托管会话中运行或启动，请先结束该会话');
      this.pendingResumes.add(key);
    }
    try {
      return await this.launchPrepared(profile, req, cwd, previous);
    } finally {
      if (key) this.pendingResumes.delete(key);
    }
  }

  private async launchPrepared(profile: Profile, req: LaunchRequest & { cols?: number; rows?: number }, cwd: string, previous?: SessionInfo): Promise<SessionInfo> {
    const sid = randomBytes(6).toString('base64url');
    const secret = randomBytes(24).toString('base64url');
    const runDir = paths.run(sid);
    mkdirSync(runDir, { recursive: true });
    const settingsPath = join(runDir, 'settings.json');

    const build = this.opts.buildPlan ?? (profile.agent === 'codex' ? buildCodexLaunch : buildClaudeLaunch);
    const plan: LaunchPlan = build(profile, { ...req, cwd }, {
      sid,
      secret,
      port: this.opts.port,
      settingsPath,
      relayPath: this.opts.relayPath ?? relayPath(),
      nodePath: process.execPath,
      baseEnv: this.opts.baseEnv ?? process.env,
    });
    for (const w of plan.warnings) this.opts.log.warn('launch.warning', { sid, profile: profile.name, text: w });
    // 文件里只有 hook 地址和 statusLine 命令，没有密钥（密钥走环境变量插值）
    if (plan.settings) writeFileSync(settingsPath, JSON.stringify(plan.settings, null, 2));

    try {
      if (plan.before) await runBefore(plan.before.run, plan.env, plan.cwd, plan.before.timeoutMs);
    } catch (e) {
      rmSync(runDir, { recursive: true, force: true });
      throw e;
    }

    let taskTitle = previous?.taskTitle;
    if (req.resume && !taskTitle) {
      const history = await listProfileConversations(profile, cwd, this.opts.baseEnv);
      taskTitle = history.find((item) => item.id === req.resume)?.title;
    }
    const now = Date.now();
    const info: SessionInfo = {
      sid,
      taskTitle: taskTitle ?? null,
      taskId: previous?.taskId ?? previous?.sid ?? sid,
      turn: previous?.turn ?? null,
      muted: previous?.muted,
      agent: profile.agent,
      profile: profile.name,
      title: basename(cwd) || cwd,
      cwd,
      branch: detectGitBranch(cwd),
      state: 'starting',
      activity: null,
      pending: null,
      lastPreview: previous?.lastPreview ?? null,
      agentSessionId: req.resume ?? null,
      model: req.model ?? profile.model ?? null,
      effort: req.effort ?? profile.effort ?? null,
      ctx: null,
      cacheExpiresAt: null,
      quotaGroup: quotaGroupOf(profile),
      startedAt: now,
      lastEventAt: now,
      turnStartedAt: null,
      limit: previous?.interrupted ? previous.limit : null,
      exitCode: null,
    };
    const host = new PtyHost({ target: plan.target, env: plan.env, cwd: plan.cwd, cols: req.cols ?? 100, rows: req.rows ?? 32 });
    const thread = new ThreadStore(profile.agent, cwd);
    const entry: Entry = {
      info,
      secret,
      pty: host,
      pid: host.pid,
      runDir,
      recordDir: recordDirKey(plan.configDir),
      watch: new InterruptWatch(),
      thread,
      side: createSideState(profile.agent),
      sideSeq: 0,
    };
    this.entries.set(sid, entry);
    if (profile.agent === 'claude') {
      const transcript = new TranscriptTail();
      transcript.on('line', (line, replay) => {
        const now = Date.now();
        this.applyThreadIngest(sid, entry.thread.ingestClaudeLine(line, now, replay), {}, { now, replay });
      });
      entry.transcript = transcript;
      if (req.resume) {
        const candidate = join(plan.configDir, 'projects', projectKey(cwd), `${req.resume}.jsonl`);
        if (existsSync(candidate)) transcript.attach(candidate, true);
      }
    }
    host.on('frame', (f) => {
      this.emit('frame', sid, f);
      const now = Date.now();
      if (entry.watch.armed && entry.watch.feed(f.data, now) && (entry.info.state === 'running' || entry.info.state === 'needs_confirm')) {
        // 打断不触发 Stop hook，靠终端提示回到"等你回复"
        this.opts.log.info('session.interrupted', { sid });
        entry.claudeScreenOwned = null;
        entry.compactStop?.();
        entry.compactStop = null;
        this.emit('interrupted', sid);
        const changed = [
          ...entry.thread.finishStreaming({ finalizeToolsAs: 'aborted', now }),
          ...entry.thread.addNotice('info', '已中断当前任务', now),
        ];
        if (changed.length) this.emit('thread', sid, changed);
        this.patch(sid, reduceTurn(entry.info, { state: 'idle', activity: null, lastEventAt: now }, { now, end: 'interrupted' }));
      }
    });
    if (profile.agent === 'codex') this.watchCodex(entry, plan, now, req.resume ?? null);
    else this.watchClaudeScreen(entry);
    host.on('exit', (e) => {
      this.opts.log.info('session.exit', { sid, exitCode: e.exitCode });
      if (entry.tail) {
        // 退出前最后写的几行（task_complete 等）先读完
        entry.tail.pollNow();
        entry.tail.stop();
      }
      if (entry.transcript) {
        entry.transcript.pollNow();
        entry.transcript.stop();
      }
      if (entry.screenTimer) clearTimeout(entry.screenTimer);
      entry.compactStop?.();
      entry.compactStop = null;
      entry.claudeScreenOwned = null;
      entry.sideWatcher?.();
      entry.sideWatcher = null;
      if (entry.side.open || entry.side.busy) {
        entry.side = {
          ...entry.side,
          open: false,
          busy: false,
          messages: entry.side.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
        };
        this.emitSide(sid);
      }
      // SessionEnd hook 可能已经把状态改成 exited，不重复推送同一个状态
      const finished = entry.thread.finishStreaming({ finalizeToolsAs: e.exitCode ? 'error' : 'incomplete' });
      if (finished.length) this.emit('thread', sid, finished);
      const already = this.entries.get(sid)?.info.state === 'exited';
      const unexpected = !entry.stopRequested && !already && e.exitCode !== 0;
      this.patch(sid, { ...(already ? {} : { state: 'exited' as const }), exitCode: e.exitCode, unexpectedExit: unexpected,
        turn: closeTurn(entry.info.turn, Date.now()), activity: null, transient: null, pending: null, lastEventAt: Date.now() });
      this.emit('exit', { info: entry.info, unexpected });
    });
    this.opts.log.info('session.launch', { sid, profile: profile.name, cwd, cmd: plan.target.display, resume: !!req.resume });
    this.emit('added', info);
    this.save();
    return info;
  }

  /**
   * 用 --resume 重新打开已退出的会话；成功后旧卡片被新会话替换。
   * 传 profile 时换成另一个 Profile 接着跑（额度续跑的备用线路）：还在运行的会话先结束。
   */
  async resume(sid: string, opts: { profile?: string; automatic?: boolean } = {}): Promise<SessionInfo> {
    const old = this.entries.get(sid)?.info;
    if (!old) throw new Error(`会话 ${sid} 不存在`);
    if (!old.agentSessionId) throw new Error('这个会话还没有产生会话记录，没法恢复；请新开一个');
    // 自动续跑已经消费了本次计划。手动恢复中断记录时，保留还在等待的额度策略。
    const previous = { ...old, limit: opts.automatic ? null : old.limit };
    if (old.state !== 'exited') {
      if (!opts.profile) throw new Error('会话还在运行，不需要恢复');
      // 两个进程同时写同一份会话记录会出问题：先等旧的退出
      await this.stopAndWait(sid);
    }
    const switching = !!opts.profile && opts.profile !== old.profile;
    const next = await this.launch(opts.profile ?? old.profile, {
      cwd: old.cwd,
      resume: old.agentSessionId,
      // 换线路时模型名不一定通用，用新 Profile 自己的
      ...(old.model && !switching ? { model: old.model } : {}),
      ...(old.effort ? { effort: old.effort } : {}),
    }, previous);
    this.remove(sid);
    return next;
  }

  private stopAndWait(sid: string, timeoutMs = 8000): Promise<void> {
    const e = this.entries.get(sid);
    const p = e?.pty;
    if (!e || !p?.alive) return Promise.resolve();
    e.stopRequested = true;
    return new Promise((resolve) => {
      const t = setTimeout(resolve, timeoutMs);
      p.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      p.kill();
    });
  }

  private patch(sid: string, rawPatch: Partial<SessionInfo>): void {
    const e = this.entries.get(sid);
    if (!e || !Object.keys(rawPatch).length) return;
    const patch: Partial<SessionInfo> = { ...rawPatch };
    if (patch.state === 'idle' && e.info.state === 'starting' && e.info.limit) patch.state = 'limited';
    if (patch.state && patch.state !== 'starting' && e.info.startupPrompt) patch.startupPrompt = null;
    if (patch.state === 'exited' && e.info.associating) patch.associating = false;
    if (patch.pending !== undefined && patch.pending?.id !== e.info.pending?.id) {
      clearTimeout(e.feedbackTimer);
      if (e.info.interaction) patch.interaction = null;
    }
    if ('turn' in patch || 'state' in patch || 'pending' in patch || 'activity' in patch || 'interaction' in patch) e.revision = (e.revision ?? 0) + 1;
    if (patch.state === 'running' && e.info.state !== 'running' && e.info.state !== 'needs_confirm' && patch.turnStartedAt === undefined) {
      patch.turnStartedAt = patch.turn?.startedAt ?? Date.now();
    } else if (patch.state && patch.state !== 'running' && patch.state !== 'needs_confirm' && e.info.turnStartedAt != null && patch.turnStartedAt === undefined) {
      patch.turnStartedAt = null;
    }
    // 剔除与现有值完全相等的冗余字段，避免无意义广播与状态写盘。
    let changed = false;
    for (const key of Object.keys(patch) as (keyof SessionInfo)[]) {
      if (Object.is(e.info[key], patch[key])) delete patch[key];
      else changed = true;
    }
    if (!changed) return;
    Object.assign(e.info, patch);
    // 监听者在事件里又改了会话（如续跑计划随状态补全）时，排在当前事件之后发出，
    // 否则后面的监听者（发给手机的）会先发新补丁、再发旧补丁，手机上留下旧值
    this.outbox.push({ sid, patch });
    if (!this.emitting) {
      this.emitting = true;
      try {
        for (let m = this.outbox.shift(); m; m = this.outbox.shift()) this.emit('session', m);
      } finally {
        this.emitting = false;
        this.outbox.length = 0;
      }
    }
    this.save();
  }

  private applyThreadIngest(sid: string, ingest: IngestResult, base: Partial<SessionInfo>, event: Parameters<typeof reduceTurn>[2]): void {
    const e = this.entries.get(sid);
    if (!e || e.info.state === 'exited') return;
    if (event.startId) {
      e.watch = new InterruptWatch();
      e.finalText = undefined;
      e.continuing = undefined;
    }
    if (!event.replay && e.info.turn?.outcome === 'active') {
      const final = ingest.changed.findLast((item) => item.kind === 'assistant' && item.phase === 'final_answer');
      if (final?.kind === 'assistant') e.finalText = final.text;
    }
    const patch = reduceTurn(e.info, base, { ...event, ingest, finalText: e.finalText });
    if (ingest.changed.length) this.emit('thread', sid, ingest.changed);
    this.patch(sid, patch);
  }

  onHook(sid: string, payload: HookPayload): void {
    const e = this.entries.get(sid);
    if (!e || e.info.state === 'exited') return;
    const now = Date.now();
    const ev = payload.hook_event_name;
    if (payload.transcript_path && e.transcript) {
      e.transcript.attach(payload.transcript_path, true);
      e.transcript.pollNow();
    }
    if (ev === 'SessionStart' && e.info.state !== 'starting') return;
    if ((ev === 'Stop' || ev === 'StopFailure') && (e.info.state === 'limited' || !['active', 'unknown'].includes(e.info.turn?.outcome ?? ''))) return;
    if (ev === 'UserPromptSubmit' || ev === 'PreToolUse' || ev === 'Stop' || ev === 'StopFailure' || ev === 'SessionEnd') {
      e.claudeScreenOwned = null;
      e.compactStop?.();
      e.compactStop = null;
    }
    const patch = applyHook(e.info, payload, now);
    if (!patch) return;
    const start = ev === 'UserPromptSubmit';
    const end = ev === 'Stop' ? 'completed' : ev === 'StopFailure' && payload.error !== 'rate_limit' ? 'failed'
      : ev === 'Notification' && payload.notification_type === 'idle_prompt' && patch.state === 'idle' ? 'unknown' : undefined;
    const prev = e.info.state;
    const continuing = e.continuing ?? (prev === 'limited' && !e.info.limit?.cancelled);
    this.applyThreadIngest(sid, e.thread.ingestClaudeHook(payload, now), patch, {
      now, startId: start ? randomBytes(9).toString('base64url') : undefined, continuing, end,
      notification: ev === 'Notification' && !payload.tool_use_id, resolvedTool: ev === 'PostToolUse' ? payload.tool_name : undefined,
    });
    if (e.info.state !== prev) this.opts.log.info('session.state', { sid, from: prev, to: e.info.state, event: ev });
    e.transcript?.pollNow();
  }

  onStatusLine(sid: string, s: StatusLineInput): void {
    const e = this.entries.get(sid);
    if (!e || e.info.state === 'exited') return;
    const prevCtx = e.info.ctx;
    const { patch, quota } = applyStatusLine(e.info, s, Date.now());
    this.patch(sid, patch);
    this.applyQuota(quota);
    // /compact 执行后 statusLine 回报 ctx 明显下降时，立即收敛压缩态
    if (e.claudeScreenOwned === 'compacting' && typeof patch.ctx === 'number' && (prevCtx === null || patch.ctx < prevCtx)) {
      e.compactStop?.();
    }
  }

  /** Claude Code 终端画面节流扫描：补齐 Hook 漏报的 API 重连/重试与压缩进度。 */
  private watchClaudeScreen(entry: Entry): void {
    const sid = entry.info.sid;
    entry.pty?.on('frame', () => {
      if (entry.screenTimer) return;
      entry.screenTimer = setTimeout(async () => {
        entry.screenTimer = null;
        const host = entry.pty;
        if (!host?.alive || this.entries.get(sid) !== entry) return;
        const { state, turn } = entry.info;
        const revision = entry.revision;
        if (state !== 'starting' && state !== 'running') return;
        const text = await host.viewportText();
        if (!host.alive || this.entries.get(sid) !== entry || entry.revision !== revision || entry.info.turn !== turn) return;
        if (state === 'starting') {
          const menu = detectClaudeStartupPrompt(text);
          const labels = { trust: '确认工作区信任', bypass: '选择权限模式', custom_api_key: '选择凭据来源' };
          const startupPrompt = menu ? labels[menu.kind] : null;
          if (startupPrompt !== entry.info.startupPrompt) this.patch(sid, { startupPrompt });
          return;
        }
        const scan = scanClaudeScreen(text);
        const activity = scan.activity;
        if (activity?.kind === 'reconnecting' || activity?.kind === 'compacting') {
          if (entry.info.activity !== activity.label) {
            this.patch(sid, { transient: activity.kind === 'reconnecting' ? 'retrying' : 'compacting', activity: activity.label });
          }
        } else if (entry.claudeScreenOwned === 'compacting' && (activity?.kind === 'compacted' || scan.idlePrompt)) {
          entry.compactStop?.();
        } else if (entry.info.transient && scan.idlePrompt) {
          this.patch(sid, reduceTurn(entry.info, { state: 'idle', activity: null }, { now: Date.now(), end: 'unknown' }));
        }
      }, 400);
      entry.screenTimer.unref?.();
    });
  }

  /** 追踪 /compact 压缩流程：立即给出可见运行态，待屏幕显示完成/回到提示符或 ctx 下降后回填结果。 */
  private trackCompact(sid: string, e: Entry, before: string | null, command: string): void {
    const pty = e.pty;
    if (!pty?.alive || e.info.state !== 'idle') return;
    e.compactStop?.();
    const now = Date.now();
    e.claudeScreenOwned = 'compacting';
    this.patch(sid, { state: 'running', transient: 'compacting', activity: '正在压缩上下文…', lastEventAt: now });

    let done = false;
    let checkTimer: NodeJS.Timeout | null = null;
    const startedAt = now;

    const finish = async (withOutput: boolean) => {
      if (done) return;
      done = true;
      pty.off('frame', onFrame);
      if (checkTimer) clearTimeout(checkTimer);
      clearTimeout(maxTimer);
      if (e.compactStop === cancel) e.compactStop = null;
      if (this.entries.get(sid) !== e) return;

      const endNow = Date.now();
      if (withOutput && pty.alive && before !== null) {
        const revision = e.revision;
        const after = await pty.screenText();
        if (!pty.alive || this.entries.get(sid) !== e || e.revision !== revision || !e.claudeScreenOwned) return;
        const out = extractSlashScreenOutput(before, after, command);
        const changed = out
          ? e.thread.addSlashOutput(command, out, endNow)
          : e.thread.addNotice('info', '上下文已压缩（/compact）', endNow);
        if (changed.length) this.emit('thread', sid, changed);
      }
      if (e.claudeScreenOwned === 'compacting') {
        e.claudeScreenOwned = null;
        if (e.info.state === 'running') this.patch(sid, { state: 'idle', transient: null, activity: null, lastEventAt: endNow });
      }
    };

    const cancel = () => {
      void finish(true);
    };
    e.compactStop = cancel;

    const inspect = async () => {
      if (done || !pty.alive || this.entries.get(sid) !== e) return;
      if (Date.now() - startedAt < 700) return;
      const revision = e.revision;
      const after = await pty.viewportText();
      if (done || !pty.alive || this.entries.get(sid) !== e || e.revision !== revision) return;
      const scan = scanClaudeScreen(after);
      if (scan.activity?.kind === 'compacting') return;
      if (scan.activity?.kind === 'compacted' || scan.idlePrompt) {
        await finish(true);
      }
    };

    const onFrame = () => {
      if (done) return;
      if (checkTimer) clearTimeout(checkTimer);
      checkTimer = setTimeout(() => {
        checkTimer = null;
        void inspect();
      }, 650);
      checkTimer.unref?.();
    };

    pty.on('frame', onFrame);
    const maxTimer = setTimeout(() => {
      void finish(false);
    }, 60_000);
    maxTimer.unref?.();
  }

  // ---------------- codex ----------------

  private watchCodex(entry: Entry, plan: LaunchPlan, since: number, resumeId: string | null): void {
    const sid = entry.info.sid;
    const tail = new RolloutTail({ home: plan.configDir, cwd: plan.cwd, since, resumeId, registry: this.rollouts });
    entry.tail = tail;
    tail.on('ambiguous', () => {
      if (entry.info.state === 'idle' && !entry.info.associating) this.patch(sid, { associating: true });
    });
    tail.on('file', (f) => this.opts.log.info('codex.rollout', { sid, file: f }));
    tail.on('line', (l, replay) => this.onRollout(sid, l, replay));
    tail.start();
    // rollout 里没有审批事件，启动完成也要等第一次提交才有文件：从画面认（节流，最多 4 次/秒）
    const scheduleScan = () => {
      if (entry.screenTimer) return;
      entry.screenTimer = setTimeout(() => {
        entry.screenTimer = null;
        const host = entry.pty;
        if (!host?.alive || this.entries.get(sid) !== entry) return;
        const revision = entry.revision;
        const turn = entry.info.turn;
        void host.viewportState().then((vp) => {
          if (!host.alive || this.entries.get(sid) !== entry || entry.stopRequested || entry.info.state === 'exited') return;
          if (entry.revision !== revision || entry.info.turn !== turn) {
            // 读屏期间 rollout 可能刚认领文件。审批菜单静止后没有下一帧可触发重读。
            if (entry.info.state === 'running' || entry.info.state === 'needs_confirm' || entry.info.state === 'starting') scheduleScan();
            return;
          }
          const scan = parseCodexSideViewport(vp);
          this.applyCodexSideScan(sid, scan);
          if (scan.open && !scan.split) return;
          const text = scan.leftText;
          const patch: Partial<SessionInfo> = {};
          const f = codexFooter(text);
          if (f && f.model !== entry.info.model) patch.model = f.model;
          if (f?.effort && f.effort !== entry.info.effort) patch.effort = f.effort;
          if ((entry.info.state === 'running' || entry.info.state === 'needs_confirm') && turn?.outcome === 'active' && !scan.open && codexIdle(text)) {
            tail.pollNow();
            if (entry.revision !== revision) return;
            const now = Date.now();
            this.patch(sid, reduceTurn(entry.info, { ...patch, state: 'idle', activity: null, lastEventAt: now }, { now, end: 'unknown' }));
            return;
          }
          const next = codexScreenState(text, { state: entry.info.state, turnActive: turn?.outcome === 'active' });
          if (next && next !== entry.info.state) {
            const now = Date.now();
            if (entry.info.state === 'starting') tail.markReady();
            this.opts.log.info('session.state', { sid, from: entry.info.state, to: next, event: 'screen' });
            Object.assign(patch, { state: next, ...(next === 'idle' ? { activity: null, pending: null } : {}), lastEventAt: now });
            patch.transient = null;
            if (next !== 'needs_confirm' && entry.info.pending) patch.pending = null;
          }
          const old = entry.info.pending;
          if (next === 'needs_confirm' || (old && codexScreenState(text, { state: 'running', turnActive: true }) === 'needs_confirm')) {
            const pending = extractScreenApproval('codex', text, Date.now());
            if (pending.kind === 'approval' && (old?.kind !== 'approval' || old.detail !== pending.detail || old.terminalOnly !== pending.terminalOnly)) {
              if (turn?.outcome === 'active') pending.callId = entry.thread.commandCallId(pending.detail);
              patch.pending = pending;
            }
          }
          // 同步识别终端底部的 Reconnecting / Compacting 瞬态，避免网络重试时对话流无反馈
          if ((patch.state ?? entry.info.state) === 'running') {
            const screenScan = scanClaudeScreen(text);
            if (screenScan.activity && (screenScan.activity.kind === 'reconnecting' || screenScan.activity.kind === 'compacting')) {
              if (entry.info.activity !== screenScan.activity.label) {
                patch.transient = screenScan.activity.kind === 'compacting' ? 'compacting' : 'retrying';
                patch.activity = screenScan.activity.label;
              }
            }
          }
          this.patch(sid, patch);
        });
      }, 250);
    };
    entry.pty?.on('frame', scheduleScan);
  }

  onRollout(sid: string, line: RolloutLine, replay = false): void {
    const e = this.entries.get(sid);
    if (!e || e.info.state === 'exited') return;
    const now = Date.now();
    const sub = line.type === 'event_msg' ? line.payload?.type : undefined;
    const nativeId = typeof line.payload?.turn_id === 'string' ? line.payload.turn_id : undefined;
    const start = !replay && sub === 'task_started';
    const terminal = sub === 'task_complete' || sub === 'turn_aborted';
    if (sub === 'task_started' && nativeId) {
      e.seenTurns ??= new Set();
      if (e.seenTurns.has(nativeId)) return;
      e.seenTurns.add(nativeId);
    }
    if (start) {
      e.nativeTurnId = nativeId;
    } else if (!replay) {
      if (nativeId && e.nativeTurnId && nativeId !== e.nativeTurnId) return;
      if ((terminal || sub === 'error') && (e.info.state === 'limited' || !['active', 'unknown'].includes(e.info.turn?.outcome ?? ''))) return;
    }
    const prev = e.info.state;
    const { patch, quota } = applyRollout(e.info, line, now, replay, this.quotas.get(e.info.quotaGroup) ?? null);
    if (!replay && sub === 'error' && prev === 'running') patch.transient = 'retrying';
    if (patch.agentSessionId && e.info.associating) patch.associating = false;
    const end = !replay && terminal && patch.state !== 'limited'
      ? sub === 'turn_aborted' ? 'interrupted' : line.payload?.error ? 'failed' : 'completed' : undefined;
    if (end === 'interrupted') this.emit('interrupted', sid);
    this.applyQuota(quota);
    const ingest = e.thread.ingestCodexLine(line, now, replay);
    const pending = e.info.pending;
    if (!replay && pending?.kind === 'approval' && !pending.callId && line.type === 'response_item' && line.payload?.type === 'function_call') {
      const callId = e.thread.commandCallId(pending.detail);
      if (callId) patch.pending = { ...pending, callId };
    }
    this.applyThreadIngest(sid, ingest, patch, {
      now, replay, startId: start ? nativeId ?? randomBytes(9).toString('base64url') : undefined, continuing: e.continuing, end,
    });
    if (e.info.state !== prev) this.opts.log.info('session.state', { sid, from: prev, to: e.info.state, event: sub ?? line.type });
  }

  /** 在按会话排队的实际执行点核对卡片，锁持续到工具结果或菜单关闭。 */
  private requirePending(sid: string, pendingId?: string) {
    if (!pendingId) throw new Error('网页版本过旧，请刷新页面后核对当前待办');
    const e = this.entries.get(sid);
    if (!e?.pty?.alive || e.stopRequested || e.info.state === 'exited') throw new Error('会话已结束，未写入');
    const pending = e.info.pending;
    if (e.info.state !== 'needs_confirm' || !pending || pending.id !== pendingId) throw new Error('这项待办已失效，请查看最新任务');
    if (e.info.interaction) throw new Error('已经提交，请等待电脑确认或查看终端');
    return { e, pending };
  }

  private async submitInteraction(e: Entry, pendingId: string, submit: (write: (data: string) => void) => Promise<void>): Promise<void> {
    const sid = e.info.sid;
    const current = () => this.entries.get(sid) === e && e.info.pending?.id === pendingId;
    const status = (status: NonNullable<SessionInfo['interaction']>['status']) => {
      if (current()) this.patch(sid, { interaction: { pendingId, status } });
    };
    let written = 0;
    status('submitting');
    try {
      await submit((data) => {
        if (!current() || !this.write(sid, data)) throw new Error('待办已变化或终端已关闭');
        written++;
      });
    } catch (err) {
      if (written) {
        status('uncertain');
        throw new Error(`已写入 ${written} 步，剩余操作已停止，结果待核实，请查看终端`);
      }
      if (current()) this.patch(sid, { interaction: null });
      throw err;
    }
    if (!current()) return;
    status('awaitingFeedback');
    e.feedbackTimer = setTimeout(() => status('uncertain'), 10_000);
    e.feedbackTimer.unref();
  }

  async respondApproval(sid: string, pendingId: string | undefined, action: 'allow' | 'always' | 'deny', reply?: string): Promise<void> {
    const { e, pending } = this.requirePending(sid, pendingId);
    if (pending.kind !== 'approval' || pending.terminalOnly) throw new Error('请在终端核对当前选项');
    if (action === 'always' && !pending.allowAlways) throw new Error('当前审批没有始终允许选项');
    if (reply && action !== 'deny') throw new Error('仅拒绝时可附带回复');
    const turnId = e.info.turn?.id;
    await this.submitInteraction(e, pending.id, async (write) => {
      if (e.info.agent === 'codex') {
        const scan = parseCodexSideViewport(await e.pty!.viewportState());
        const visible = extractScreenApproval('codex', scan.leftText, Date.now());
        if (scan.focus !== 'main' || visible.kind !== 'approval' || visible.terminalOnly || visible.detail !== pending.detail) {
          throw new Error('终端选项已变化，未写入，请在终端核对');
        }
      }
      if (action === 'always') {
        write(KEY_BYTES.Down);
        await sleep(70);
      }
      write(action === 'deny' ? KEY_BYTES.Esc : KEY_BYTES.Enter);
    });
    const trimmed = reply?.trim();
    if (!trimmed) return;
    // 预留命令回执时间。过期后绝不在后台继续补写。
    const deadline = Date.now() + 6500;
    while (e.info.pending?.id === pending.id && e.pty?.alive && Date.now() < deadline) await sleep(40);
    const ready = () => this.entries.get(sid) === e && e.info.turn?.id === turnId && !e.info.pending && (e.info.state === 'idle' || e.info.state === 'running');
    if (!ready() || !this.write(sid, bracketedPaste(trimmed, false))) throw new Error('已写入拒绝，补充文字未发送，请核对终端');
    await sleep(e.info.agent === 'codex' ? 260 : 80);
    if (!ready() || !this.write(sid, KEY_BYTES.Enter)) throw new Error('已粘贴补充文字，提交结果待核实，请查看终端');
    this.recordSubmittedPrompt(sid, trimmed);
  }

  async respondAnswer(sid: string, pendingId: string | undefined, answers: { indexes: number[]; custom?: string }[]): Promise<void> {
    const { e, pending } = this.requirePending(sid, pendingId);
    if (pending.kind !== 'question') throw new Error('当前待办不是提问');
    const questions = pending.questions;
    if (!questions.length || answers.length !== questions.length) throw new Error('请回答全部问题');
    const steps = answers.map(({ indexes, custom }, i) => {
      const q = questions[i]!;
      const text = custom?.trim();
      if (text && (indexes.length || q.multiSelect)) throw new Error('自定义答案不能和选项混用');
      if (!text && (!indexes.length || (!q.multiSelect && indexes.length !== 1))) throw new Error('请核对选择数量');
      if (new Set(indexes).size !== indexes.length || indexes.some((n) => !Number.isInteger(n) || n < 0 || n >= q.options.length)) throw new Error('答案选项无效');
      const targets = text ? [q.options.length] : [...indexes].sort((a, b) => a - b);
      const summary = text || targets.map((idx) => q.options[idx]!.label).join('、');
      return { targets, text, multi: q.multiSelect, summary };
    });
    await this.submitInteraction(e, pending.id, async (write) => {
      for (const step of steps) {
        let cursor = 0;
        for (const target of step.targets) {
          while (cursor < target) {
            write(KEY_BYTES.Down);
            cursor++;
            await sleep(35);
          }
          if (step.multi) {
            write(' ');
            await sleep(45);
          }
        }
        write(KEY_BYTES.Enter);
        if (step.text) {
          await sleep(100);
          write(bracketedPaste(step.text, false));
          await sleep(80);
          write(KEY_BYTES.Enter);
        }
        if (questions.length > 1) await sleep(140);
      }
      if (questions.length > 1) write(KEY_BYTES.Enter);
      const changed = e.thread.addUser(steps.map((step) => step.summary).join('\n'), Date.now());
      if (changed.length) this.emit('thread', sid, changed);
    });
  }

  private applyQuota(quota: QuotaSnapshot | null): void {
    if (!quota) return;
    const prev = this.quotas.get(quota.group);
    // "线路不提供额度"只在还没有真实数据时记录一次，不覆盖真实数据，也不每 5 秒重复推送
    if (!hasData(quota) && prev) return;
    this.quotas.set(quota.group, quota);
    this.emit('quota', quota);
    this.save();
  }

  write(sid: string, data: string, continuation = false): boolean {
    const e = this.entries.get(sid);
    const p = e?.pty;
    if (!e || !p?.alive || e.stopRequested || e.info.state === 'exited') return false;
    if (isInterruptKey(data) && (e.info.state === 'running' || e.info.state === 'needs_confirm')) e.watch.arm(Date.now());
    p.write(data);
    e.inputPending = draftAfter(!!e.inputPending, data);
    if (continuation) e.continuing = true;
    return true;
  }

  stop(sid: string): void {
    const e = this.entries.get(sid);
    if (e) e.stopRequested = true;
    this.pty(sid)?.kill();
  }

  /** 额度续跑计划（sched/limits 写入） */
  setLimit(sid: string, limit: LimitInfo | null): void {
    if (this.entries.has(sid)) this.patch(sid, { limit });
  }

  setMuted(sid: string, muted: boolean): void {
    if (this.entries.has(sid)) this.patch(sid, { muted });
  }

  /** 从列表里移除会话（运行中的先结束）。 */
  remove(sid: string): void {
    const e = this.entries.get(sid);
    if (!e) return;
    e.tail?.stop();
    e.transcript?.stop();
    if (e.screenTimer) clearTimeout(e.screenTimer);
    clearTimeout(e.feedbackTimer);
    e.pty?.dispose();
    this.entries.delete(sid);
    rmSync(e.runDir, { recursive: true, force: true });
    rmSync(paths.uploads(sid), { recursive: true, force: true });
    this.emit('removed', sid);
    this.save();
  }

  /** 只允许移除已退出的会话，避免手滑结束正在跑的任务。 */
  dismiss(sid: string): void {
    const e = this.entries.get(sid);
    if (!e) return;
    if (e.info.state !== 'exited') throw new Error('会话还在运行，先结束它再移除');
    this.remove(sid);
  }

  /**
   * 后台程序退出：结束所有会话，但保留登记（标记为 interrupted，下次启动可以恢复）。
   * 同步写盘，保证进程退出前 state.json 已经落地。
   */
  shutdown(): void {
    const now = Date.now();
    for (const e of this.entries.values()) {
      if (e.pty) e.pty.removeAllListeners('exit');
      e.tail?.stop();
      e.transcript?.stop();
      if (e.screenTimer) clearTimeout(e.screenTimer);
      clearTimeout(e.feedbackTimer);
      e.sideWatcher?.();
      e.compactStop?.();
      if (e.info.state !== 'exited') this.patch(e.info.sid, { state: 'exited', activity: null, pending: null, interrupted: true, lastEventAt: now });
      e.pty?.dispose();
      e.pty = null;
    }
    this.writer?.flush();
  }
}
