// 网页、电脑终端与后台共用的 WebSocket 协议（v1）。见 docs/architecture.md。
import { z } from 'zod';
import { DESKTOP_MODEL_ID, DESKTOP_OPERATION_ID, DESKTOP_TEXT_LIMIT, DESKTOP_TITLE_LIMIT } from './antigravity.ts';

export const PROTOCOL_VERSION = 1;

export type LaunchAgent = 'claude' | 'codex';
export type AgentKind = LaunchAgent | 'antigravity';

export interface AntigravityInfo {
  status: 'detected' | 'offline' | 'unavailable' | 'online';
  projects: { id: string; name: string; cwd: string }[];
  capabilities?: ('create' | 'model' | 'upload' | 'interrupt')[];
}

/** 桌面在本会话实际记录的模型和 Token。最新一笔输入包含缓存读取。 */
export interface AntigravityUsage {
  model?: string;
  tokens?: { input: number; cacheRead: number; output: number; lastInput: number };
}

export type SessionState = 'starting' | 'idle' | 'running' | 'needs_confirm' | 'limited' | 'error' | 'exited';

export type LimitStrategy = 'wait' | 'fallback' | 'notify';

export interface LimitInfo {
  type: 'five_hour' | 'seven_day' | 'unknown';
  resetsAt: number | null; // Unix 秒
  strategy: LimitStrategy;
  /** 这一轮任务里，续跑之后又撞到额度的次数（每次多等 5 分钟，超过 max_retries 改为只通知） */
  retries: number;
  /** 撞到额度的时间，Unix 毫秒 */
  since?: number;
  /** 后台程序打算在这个时间（Unix 秒）续跑；null 表示不会自动续跑 */
  resumeAt?: number | null;
  /** 不会自动续跑的原因（显示给用户） */
  reason?: string | null;
  /** 用户在手机上取消了自动续跑 */
  cancelled?: boolean;
  /** 可以切换的备用 Profile（配置了且 config_dir 相同才有） */
  fallback?: string | null;
}

export interface DiffLine {
  type: 'ctx' | 'add' | 'del';
  text: string;
}

export interface DiffBlock {
  filePath: string;
  added: number;
  removed: number;
  lines: DiffLine[];
  truncated?: boolean;
}

export type ToolCategory = 'read' | 'edit' | 'search' | 'execute' | 'fetch' | 'skill' | 'agent' | 'todo' | 'mcp' | 'think' | 'other';

export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm?: string;
}

export interface WebSource {
  title?: string;
  url: string;
}

export type ThreadItem =
  | { id: string; ts: number; kind: 'user'; text: string }
  | { id: string; ts: number; kind: 'assistant'; text: string; model?: string; durationMs?: number; streaming?: boolean; phase?: 'commentary' | 'final_answer' }
  | { id: string; ts: number; kind: 'thinking'; text: string; title?: string; durationMs?: number; streaming?: boolean }
  | {
      id: string;
      ts: number;
      kind: 'tool';
      callId?: string;
      name: string;
      category?: ToolCategory;
      verb?: string;
      target?: string;
      summary: string;
      status: 'running' | 'done' | 'denied' | 'error' | 'aborted' | 'empty' | 'incomplete';
      startedAt?: number;
      detail?: string;
      output?: string;
      /** 过长的输出只同步预览，展开时按会话和引用拉取原文。 */
      outputRef?: string;
      diff?: DiffBlock;
      durationMs?: number;
      exitCode?: number;
      todos?: TodoItem[];
      subagent?: { type?: string; description: string };
      web?: { query?: string; url?: string; sources?: WebSource[] };
      skill?: { name: string; args?: string };
      mcp?: { server: string; tool: string };
    }
  | { id: string; ts: number; kind: 'notice'; level: 'info' | 'warn' | 'error'; text: string };

export interface SideMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  ts: number;
  streaming?: boolean;
}

export interface SideChatState {
  /** claude 为单次临时旁路问答；codex 为可持续多轮的官方侧边会话 */
  mode: 'ephemeral' | 'persistent';
  /** 终端内侧边视图当前是否打开 */
  open: boolean;
  /** 当前输入焦点位于主对话还是侧边对话（主要供 codex 分屏使用） */
  focus: 'main' | 'side';
  /** codex 是否处于左右分屏侧边布局 */
  split?: boolean;
  /** 侧边回答是否正在生成 */
  busy: boolean;
  /** 独立于主对话流的侧边消息记录 */
  messages: SideMessage[];
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionItem {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: QuestionOption[];
}

export type PendingPrompt =
  | {
      kind: 'approval';
      id: string;
      callId?: string;
      tool: string;
      title: string;
      detail: string;
      diff?: DiffBlock;
      allowAlways?: boolean;
      terminalOnly?: boolean;
      createdAt: number;
    }
  | {
      kind: 'question';
      id: string;
      callId?: string;
      questions: QuestionItem[];
      createdAt: number;
    };

export interface TaskTurn {
  id: string;
  startedAt: number;
  outcome: 'active' | 'completed' | 'failed' | 'interrupted' | 'unknown';
  endedAt?: number;
}

export interface SessionInfo {
  sid: string;
  agent: AgentKind;
  desktopProjectId?: string;
  profile: string;
  title: string;
  /** 仅供已认证页面展示。title 仍是可用于通知的项目名。 */
  taskTitle?: string | null;
  /** 恢复同一任务时继承，用于本机已读记录。 */
  taskId?: string;
  /** Codex 已收到输入，尚无可唯一归属的记录文件。 */
  associating?: boolean;
  turn?: TaskTurn | null;
  transient?: 'retrying' | 'compacting' | null;
  startupPrompt?: string | null;
  interaction?: { pendingId: string; status: 'submitting' | 'awaitingFeedback' | 'uncertain' } | null;
  unexpectedExit?: boolean;
  cwd: string;
  /** 项目当前 Git 分支（可选，未检测到时为空） */
  branch?: string | null;
  state: SessionState;
  activity: string | null;
  /** 首页与详情页待处理的审批或提问卡片 */
  pending?: PendingPrompt | null;
  /** 最近一条有意义的摘要文本，用于首页列表预览 */
  lastPreview?: string | null;
  /** 最近的用户输入、助手回复或桌面错误。用于区分新消息与时间、用量等刷新。 */
  lastMessageId?: string | null;
  agentSessionId: string | null;
  model: string | null;
  effort: string | null;
  ctx: number | null; // 上下文占用百分比
  cacheExpiresAt: number | null; // Unix 秒
  quotaGroup: string;
  startedAt: number; // Unix 毫秒
  lastEventAt: number;
  /** 本轮任务开始时间（Unix 毫秒），running/needs_confirm 期间驱动前端活秒表 */
  turnStartedAt?: number | null;
  limit: LimitInfo | null;
  exitCode: number | null;
  /** 后台程序重启时还在运行、被强制结束的会话，没有终端可看 */
  interrupted?: boolean;
  /** 不推送这个会话的通知 */
  muted?: boolean;
}

export interface QuotaWindow {
  usedPercentage: number;
  resetsAt: number | null;
}

export interface QuotaSnapshot {
  group: string;
  fiveHour: QuotaWindow | null;
  sevenDay: QuotaWindow | null;
  updatedAt: number; // Unix 毫秒
}

/** 新建面板只需要可用性，路径与引擎的具体解析留在电脑端。 */
export interface LaunchCheck {
  engineAvailable?: boolean;
  directoryExists?: boolean;
}

/** 下发给手机的 Profile 摘要：不含任何 env 值、密钥引用或命令行。 */
export interface ProfileSummary {
  name: string;
  agent: LaunchAgent;
  model: string | null;
  effort: string | null;
  cwdPresets: string[];
  quotaGroup: string;
  skipPermissions: boolean;
}

/** 首页额度仪表的一个账号：id 是不含密钥引用的稳定标识 */
export interface QuotaGroupInfo {
  id: string;
  label: string;
  profiles: string[];
}

/** 斜杠命令使用次数（只有命令名，来自各 config_dir 的 history.jsonl） */
/** 当前连接的设备，和推送渠道的情况 */
export interface DeviceHello {
  id: string;
  name: string;
  /** 用本机令牌连接（电脑上的浏览器）：可以发起配对 */
  local: boolean;
  /** 这台设备是否已开启 Web Push */
  push: boolean;
}

export interface PushHello {
  /** VAPID 公钥（base64url） */
  vapidKey: string;
  /** 已配置的推送渠道 */
  channels: string[];
  /** 可按渠道测试，网页推送仅投递给发起测试的设备。 */
  channelTest?: boolean;
  longTaskSeconds?: number;
}

/** 设置页的设备列表 */
export interface DeviceSummary {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  push: boolean;
  local: boolean;
  current: boolean;
}

/** 新会话面板：电脑上的文件夹列表（GET /api/fs） */
export interface DirListing {
  /** 空字符串表示盘符列表（Windows） */
  path: string;
  parent: string | null;
  home: string;
  dirs: { name: string; path: string }[];
}

/** Profile 下的最近记录；cwd 查询参数可选，API 不返回记录文件路径或正文。 */
export interface ConversationSummary {
  id: string;
  agent: 'claude' | 'codex';
  cwd: string;
  /** 最后修改时间，Unix 毫秒 */
  updatedAt: number;
  title: string;
}

export interface CommandCount {
  name: string;
  count: number;
}

// ---------- 客户端 → 服务端 ----------

export const NAMED_KEYS = ['Esc', 'Shift+Tab', 'Tab', 'Up', 'Down', 'Left', 'Right', 'Enter', 'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Backspace'] as const;
export type NamedKey = (typeof NAMED_KEYS)[number];

const sid = z.string().min(1).max(64);
const cols = z.number().int().min(20).max(500);
const rows = z.number().int().min(5).max(300);
const desktopModel = z.string().regex(DESKTOP_MODEL_ID, '模型 ID 格式无效').optional();
const operationId = z.string().regex(DESKTOP_OPERATION_ID);
// 带回最后一次看到的控制权代次，避免延迟到达的按键越过一次接手又接回。
const write = { v: z.literal(1), lease: z.number().int().positive().optional() };

/** 仅对收到消息的连接有效。owner 为空且 mine 为 false 时，需要主动接手。 */
export interface SessionControl {
  sid: string;
  lease?: number;
  owner: 'terminal' | 'web' | null;
  mine: boolean;
  draft: boolean;
  cols: number;
  rows: number;
}

export const ClientMessage = z.discriminatedUnion('t', [
  z.object({ v: z.literal(1), t: z.literal('auth'), data: z.object({ token: z.string().min(1).max(512), client: z.enum(['terminal', 'web']).optional(), antigravity: z.boolean().optional() }) }),
  z.object({
    v: z.literal(1), t: z.literal('antigravity.create'), id: z.string().min(1).max(64),
    data: z.object({
      operationId, projectId: z.string().min(1).max(256), model: desktopModel,
      title: z.string().trim().min(1).max(DESKTOP_TITLE_LIMIT).regex(/^[^\r\n\0]+$/).optional(),
    }),
  }),
  z.object({
    v: z.literal(1), t: z.literal('antigravity.send'), id: z.string().min(1).max(64),
    data: z.object({ sid, messageId: operationId, model: desktopModel, text: z.string().min(1).max(DESKTOP_TEXT_LIMIT).refine((v) => !!v.trim() && !v.includes('\0'), '请输入有效文本') }),
  }),
  z.object({
    v: z.literal(1),
    t: z.literal('sub'),
    data: z.object({
      sid,
      lastSeq: z.number().int().nonnegative().optional(),
      mode: z.enum(['thread', 'term', 'both']).optional(),
    }),
  }),
  z.object({ v: z.literal(1), t: z.literal('unsub'), data: z.object({ sid }) }),
  z.object({ ...write, t: z.literal('control.take'), id: z.string().max(64).optional(), data: z.object({ sid }) }),
  z.object({ ...write, t: z.literal('term.input'), data: z.object({ sid, data: z.string().max(65536) }) }),
  z.object({ ...write, t: z.literal('term.resize'), data: z.object({ sid, cols, rows }) }),
  z.object({
    ...write,
    t: z.literal('cmd'),
    id: z.string().max(64).optional(),
    data: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('key'), sid, key: z.enum(NAMED_KEYS) }),
      z.object({ kind: z.literal('slash'), sid, value: z.string().regex(/^\/[^\r\n]{1,2000}$/) }),
      z.object({ kind: z.literal('paste'), sid, value: z.string().min(1).max(200000), submit: z.boolean().default(true), target: z.enum(['main', 'focused']).optional() }),
    ]),
  }),
  z.object({
    ...write,
    t: z.literal('side'),
    id: z.string().max(64).optional(),
    data: z.discriminatedUnion('action', [
      z.object({ action: z.literal('ask'), sid, text: z.string().min(1).max(20000) }),
      z.object({ action: z.literal('open'), sid }),
      z.object({ action: z.literal('focus'), sid, target: z.enum(['main', 'side']) }),
      z.object({ action: z.literal('close'), sid, hard: z.boolean().optional() }),
      z.object({ action: z.literal('clear'), sid }),
    ]),
  }),
  z.object({
    ...write,
    t: z.literal('approval'),
    id: z.string().max(64).optional(),
    data: z.object({
      sid,
      pendingId: z.string().min(1).max(256).optional(),
      action: z.enum(['allow', 'always', 'deny']),
      reply: z.string().max(20000).optional(),
    }),
  }),
  z.object({
    ...write,
    t: z.literal('answer'),
    id: z.string().max(64).optional(),
    data: z.object({
      sid,
      pendingId: z.string().min(1).max(256).optional(),
      answers: z
        .array(
          z.object({
            indexes: z.array(z.number().int().nonnegative()).max(20),
            custom: z.string().max(20000).optional(),
          }),
        )
        .min(1)
        .max(10),
    }),
  }),
  z.object({
    v: z.literal(1),
    t: z.literal('launch'),
    id: z.string().max(64).optional(),
    data: z.object({
      profile: z.string().min(1).max(128),
      cwd: z.string().min(1).max(1024),
      cols: cols.optional(),
      rows: rows.optional(),
      effort: z.string().max(32).optional(),
      model: z.string().max(128).optional(),
      skipPermissions: z.boolean().optional(),
      debug: z.boolean().optional(),
      /** 恢复 Claude / Codex 记录，id 来自 /api/conversations */
      resume: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
    }),
  }),
  z.object({ ...write, t: z.literal('stop'), data: z.object({ sid }) }),
  /** 用 --resume 重新打开一个已退出的会话，ack 里返回新会话的 sid */
  z.object({ v: z.literal(1), t: z.literal('resume'), id: z.string().max(64).optional(), data: z.object({ sid }) }),
  /** 从列表里移除已退出的会话 */
  z.object({ v: z.literal(1), t: z.literal('dismiss'), data: z.object({ sid }) }),
  /** 静音 / 取消静音某个会话的推送 */
  z.object({ ...write, t: z.literal('mute'), data: z.object({ sid, muted: z.boolean() }) }),
  /** 额度用尽时改续跑策略；同时撤销"取消" */
  z.object({ ...write, t: z.literal('limit.policy'), id: z.string().max(64).optional(), data: z.object({ sid, strategy: z.enum(['wait', 'fallback', 'notify']) }) }),
  /** 取消自动续跑：后台计时器作废，并按 Esc 取消 claude 自己的自动继续 */
  z.object({ ...write, t: z.literal('limit.cancel'), id: z.string().max(64).optional(), data: z.object({ sid }) }),
  /** 心跳：手机网络卡住时连接看起来还开着，发出去的东西却在路上堆着；收不到 pong 就重连 */
  z.object({ v: z.literal(1), t: z.literal('ping'), data: z.object({}).optional() }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// ---------- 服务端 → 客户端 ----------

export type ServerMessage =
  | { v: 1; t: 'hello'; data: { serverVersion: string; capabilities?: string[]; profiles: ProfileSummary[]; quotaGroups: QuotaGroupInfo[]; device: DeviceHello; push: PushHello } }
  | { v: 1; t: 'commands'; data: { list: CommandCount[] } }
  | { v: 1; t: 'sessions'; data: { list: SessionInfo[]; antigravity?: AntigravityInfo } }
  | { v: 1; t: 'control'; data: SessionControl }
  | { v: 1; t: 'session'; data: { sid: string; patch: Partial<SessionInfo> } }
  | { v: 1; t: 'session.removed'; data: { sid: string } }
  | { v: 1; t: 'quota'; data: QuotaSnapshot }
  | { v: 1; t: 'term.snapshot'; data: { sid: string; seq: number; data: string; cols: number; rows: number } }
  | { v: 1; t: 'term.data'; data: { sid: string; seq: number; data: string } }
  | { v: 1; t: 'term.ready'; data: { sid: string; seq: number } }
  | { v: 1; t: 'thread.snapshot'; data: { sid: string; items: ThreadItem[]; desktopUsage?: AntigravityUsage } }
  | { v: 1; t: 'thread.upsert'; data: { sid: string; items: ThreadItem[]; desktopUsage?: AntigravityUsage } }
  | { v: 1; t: 'side.state'; data: { sid: string; side: SideChatState } }
  | { v: 1; t: 'notice'; data: { level: 'info' | 'warn' | 'error'; text: string } }
  | { v: 1; t: 'ack'; data: { id: string; sid?: string } }
  | { v: 1; t: 'pong'; data: Record<string, never> }
  | { v: 1; t: 'error'; data: { code: string; text: string; id?: string } };

export type ServerMessageOf<T extends ServerMessage['t']> = Extract<ServerMessage, { t: T }>;

export function msg<T extends ServerMessage['t']>(t: T, data: ServerMessageOf<T>['data']): ServerMessageOf<T> {
  return { v: 1, t, data } as ServerMessageOf<T>;
}

// ---------- 按键映射（plan 6.7） ----------

export const KEY_BYTES: Record<NamedKey, string> = {
  Esc: '\x1b',
  'Shift+Tab': '\x1b[Z',
  Tab: '\t',
  Up: '\x1b[A',
  Down: '\x1b[B',
  Right: '\x1b[C',
  Left: '\x1b[D',
  Enter: '\r',
  'Ctrl+C': '\x03',
  // claude 用 Ctrl+V 粘贴电脑剪贴板里的图片
  'Ctrl+V': '\x16',
  // codex 终端工作区默认 leader 键（Ctrl+X c/s/-/w）
  'Ctrl+X': '\x18',
  Backspace: '\x7f',
};

/** 把提示词包成 bracketed paste；多行不会被拆开提交（M0 S6 实测）。 */
export function bracketedPaste(text: string, submit: boolean): string {
  // 去掉文本里可能提前结束粘贴的序列
  const safe = text.replace(/\x1b\[20[01]~/g, '');
  return `\x1b[200~${safe}\x1b[201~${submit ? '\r' : ''}`;
}
