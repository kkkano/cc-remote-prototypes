import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AntigravityUsage, ThreadItem } from '@ccremote/protocol';
import { DESKTOP_MODEL_ID } from '@ccremote/protocol/antigravity';
import { extractThoughtTitle } from '../ingest/thread.ts';
import { desktopResult, desktopText, desktopTool, type DesktopCall } from './steps.ts';

type Tool = Extract<ThreadItem, { kind: 'tool' }>;
type User = Extract<ThreadItem, { kind: 'user' }>;
type Listener = (kind: 'thread.snapshot' | 'thread.upsert', items: ThreadItem[], usage: AntigravityUsage) => void;

interface Step {
  type: string;
  source?: string;
  step_index: number;
  created_at: string;
  content?: string;
  thinking?: string;
  status?: string;
  exit_code?: number;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  tool_calls?: DesktopCall[];
}

function userText(content: string): string {
  // USER_REQUEST 后还有编辑器上下文、系统信息等，不能把整个 content 当成用户输入。
  const start = content.indexOf('<USER_REQUEST>');
  const end = content.lastIndexOf('</USER_REQUEST>');
  if (start < 0 || end <= start) return '';
  return content.slice(start + '<USER_REQUEST>'.length, end).replace(/^\r?\n|\r?\n$/g, '').replaceAll('\r\n', '\n');
}

function resultStatus(step: Step): Tool['status'] {
  if (step.status === 'CANCELED') return 'aborted';
  if (step.status === 'ERROR' || step.exit_code) return 'error';
  if (step.status === 'DONE') return 'done';
  return step.status === 'RUNNING' ? 'running' : 'incomplete';
}

async function logStat(file: string) {
  try {
    return await stat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function transcriptFile(logs: string) {
  const full = join(logs, 'transcript_full.jsonl');
  const info = await logStat(full);
  if (info) return { file: full, info };
  const file = join(logs, 'transcript.jsonl');
  return { file, info: await logStat(file) };
}

function parseStep(line: string) {
  const step: Step = JSON.parse(line);
  const ts = Date.parse(step.created_at);
  if (!Number.isSafeInteger(step.step_index) || !Number.isFinite(ts)) return;
  // 桌面回退后会复用 step_index。时间戳和记录类型一起确定同一会话内的消息。
  const id = `ag:${step.step_index}:${ts}:${step.type}`;
  const content = typeof step.content === 'string' ? step.content : '';
  const user = step.type === 'USER_INPUT' && (!step.source || step.source === 'USER_EXPLICIT') ? userText(content) : '';
  return { step, ts, id, content, user };
}

export interface DesktopMessage {
  id: string;
  ts: number;
  kind: 'user' | 'commentary' | 'reply' | 'error';
}

function messageOf({ step, content, user, id, ts }: NonNullable<ReturnType<typeof parseStep>>): DesktopMessage | undefined {
  if (user) return { id, ts, kind: 'user' };
  if (step.type === 'ERROR_MESSAGE') return { id, ts, kind: 'error' };
  if (step.type === 'PLANNER_RESPONSE' && content.trim()) {
    const interim = step.tool_calls?.length || step.status === 'RUNNING' || step.status === 'CANCELED' || step.status === 'ERROR';
    return { id, ts, kind: interim ? 'commentary' : 'reply' };
  }
}

function latestMessage(lines: string[]): DesktopMessage | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = parseStep(lines[i]!);
      const message = parsed && messageOf(parsed);
      if (message) return message;
    } catch { /* 与对话流相同，跳过损坏的行 */ }
  }
}

/** 列表只需要最后一条消息的标识。首次从文件末尾向前读，之后只检查新增的完整行。 */
export class DesktopMessageCursor {
  private file = '';
  private inode = 0;
  private size = 0;
  private modified = 0;
  private offset = 0;
  message?: DesktopMessage;

  async update(logs: string) {
    const { file, info } = await transcriptFile(logs);
    if (!info) return;
    const same = file === this.file && info.ino === this.inode;
    if (same && info.size === this.size && info.mtimeMs === this.modified) return;
    const start = same && info.size > this.size ? this.offset : 0;
    const fd = await open(file, 'r');
    try {
      let end = info.size;
      let offset = start;
      let message: typeof this.message;
      let rest: Buffer = Buffer.alloc(0);
      while (end > start && !message) {
        // 长行跨块时按倍数扩大读取，避免反复复制大段日志。
        const block = Buffer.allocUnsafe(Math.min(end - start, Math.max(64 * 1024, rest.length)));
        end -= block.length;
        const { bytesRead } = await fd.read(block, 0, block.length, end);
        if (bytesRead !== block.length) return; // 桌面正在替换文件，下一次再核对
        const data = rest.length ? Buffer.concat([block, rest]) : block;
        const first = end === start ? 0 : data.indexOf(10) + 1;
        const last = data.lastIndexOf(10);
        if (last >= 0 && offset === start) offset = end + last + 1;
        if (last >= first) message = latestMessage(data.subarray(first, last).toString('utf8').split('\n'));
        rest = last < 0 ? data : data.subarray(0, first);
      }
      this.file = file;
      this.inode = info.ino;
      this.size = info.size;
      this.modified = info.mtimeMs;
      this.offset = offset;
      if (message || !start) this.message = message;
    } finally {
      await fd.close();
    }
  }
}

class Timeline {
  readonly items = new Map<string, ThreadItem>();
  message?: DesktopMessage;
  private calls = new Map<number, Tool>();
  private readonly measurements = new Map<string, AntigravityUsage>();
  private summary?: AntigravityUsage;

  constructor(private readonly cwd?: string) {}

  // 有些异步命令只写入一次 RUNNING。桌面已进入下一步时，旧调用不能继续占用实时状态。
  private endCalls(): Tool[] {
    const pending: Tool[] = [];
    for (const tool of this.calls.values()) {
      if (tool.status === 'running') pending.push({ ...tool, status: 'incomplete' });
    }
    this.calls.clear();
    return pending;
  }

  // 一次模型调用可能只产生工具、并行产生多个工具，或更新同一条记录。
  // 按桌面步骤单独计量，避免按聊天气泡或工具卡片重复计算。
  private measure(id: string, step: Step) {
    const model = typeof step.model === 'string' && DESKTOP_MODEL_ID.test(step.model) ? step.model : undefined;
    const { input_tokens: input, cache_read_tokens: cacheRead = 0, output_tokens: output } = step;
    const hasTokens = input != null && output != null && [input, cacheRead, output].every((n) => Number.isSafeInteger(n) && n >= 0);
    if (model || hasTokens) {
      const prev = this.measurements.get(id);
      this.measurements.set(id, {
        model: model ?? prev?.model,
        tokens: hasTokens ? { input, cacheRead, output, lastInput: input + cacheRead } : prev?.tokens,
      });
      this.summary = undefined;
    }
    return model;
  }

  get usage(): AntigravityUsage {
    if (this.summary) return this.summary;
    const usage: AntigravityUsage = {};
    for (const { model, tokens } of this.measurements.values()) {
      if (model) usage.model = model;
      if (!tokens) continue;
      usage.tokens ??= { input: 0, cacheRead: 0, output: 0, lastInput: 0 };
      usage.tokens.input += tokens.input;
      usage.tokens.cacheRead += tokens.cacheRead;
      usage.tokens.output += tokens.output;
      usage.tokens.lastInput = tokens.lastInput;
    }
    this.summary = usage;
    return usage;
  }

  parse(line: string): ThreadItem[] {
    const parsed = parseStep(line);
    if (!parsed) return [];
    this.message = messageOf(parsed) ?? this.message;
    const { step, ts, id, content, user } = parsed;
    const index = step.step_index;
    if (step.type === 'USER_INPUT') {
      return user ? [...this.endCalls(), { id, ts, kind: 'user', text: user }] : [];
    }
    if (step.type === 'CHECKPOINT') this.measure(id, step);
    if (step.type === 'PLANNER_RESPONSE') {
      const model = this.measure(id, step);
      const items: ThreadItem[] = this.endCalls();
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const fromModel = step.source === 'MODEL';
      const thinking = fromModel ? desktopText(step.thinking, 12_000) : '';
      if (thinking) items.push({ id: `${id}:thinking`, ts, kind: 'thinking', text: thinking, title: extractThoughtTitle(thinking) });
      if (content.trim()) items.push({ id, ts, kind: 'assistant', text: content, model, phase: calls.length ? 'commentary' : 'final_answer' });
      for (const [i, call] of calls.entries()) {
        if (typeof call?.name !== 'string') continue;
        const tool = desktopTool(call, `${id}:${i}`, ts, fromModel, this.cwd);
        // 并行调用按紧接着的步骤号配对。重复的模型记录保留先前已回填的结果。
        const previous = this.items.get(tool.id);
        if (previous?.kind === 'tool' && previous.status !== 'running') {
          this.calls.set(index + 1 + i, previous);
          continue;
        }
        this.calls.set(index + 1 + i, tool);
        items.push(tool);
      }
      return items;
    }
    if (step.type === 'GENERIC') {
      const tool = this.calls.get(index);
      if (tool) {
        const result = desktopResult(tool, content, resultStatus(step), step.exit_code);
        this.calls.set(index, result);
        return [result];
      }
    }
    if (step.type === 'ERROR_MESSAGE') return [...this.endCalls(), { id, ts, kind: 'notice', level: 'error', text: '执行出错，请在 Antigravity 桌面端查看详情' }];
    return [];
  }
}

/** 每个打开的桌面会话共享一个增量读取器。首读分块，保留未换行的 UTF-8 字节。 */
export class DesktopTranscript {
  private timeline: Timeline;
  private file = '';
  private inode = 0;
  private offset = 0;
  private modified = 0;
  private rest: Buffer = Buffer.alloc(0);
  private timer?: NodeJS.Timeout;
  private reading?: Promise<void>;
  private readonly listeners = new Map<Listener, boolean>();

  constructor(
    private readonly logs: string,
    private readonly cwd?: string,
    private readonly onMessage?: (message: DesktopMessage, initial: boolean) => void,
  ) {
    this.timeline = new Timeline(cwd);
  }

  get active(): boolean { return this.listeners.size > 0; }

  subscribe(listener: Listener) {
    this.listeners.set(listener, false);
    this.timer ??= setInterval(() => void this.refresh(), 350).unref();
    void this.refresh();
    return () => {
      this.listeners.delete(listener);
      if (!this.active) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    };
  }

  async users(): Promise<User[]> {
    await this.refresh();
    if (!this.file) throw new Error('暂时无法核对桌面记录，请稍后检查原会话');
    return [...this.timeline.items.values()].filter((item) => item.kind === 'user');
  }

  private refresh(): Promise<void> {
    this.reading ??= this.read().catch(() => {
      // 文件正被桌面替换或暂时无法打开，下一轮从头核对。
      this.file = '';
    }).finally(() => { this.reading = undefined; });
    return this.reading;
  }

  private async read(): Promise<void> {
    const previous = this.timeline.message;
    const initial = !this.file;
    const { file, info } = await transcriptFile(this.logs);
    const rewritten = info && info.size === this.offset && info.mtimeMs !== this.modified;
    const reset = rewritten || file !== this.file || (info?.ino ?? 0) !== this.inode || (info?.size ?? 0) < this.offset;
    this.modified = info?.mtimeMs ?? 0;
    if (reset) {
      this.timeline = new Timeline(this.cwd);
      this.file = file;
      this.inode = info?.ino ?? 0;
      this.offset = 0;
      this.rest = Buffer.alloc(0);
    }
    const priorUsage = this.timeline.usage;
    const updates = new Map<string, ThreadItem>();
    if (info && info.size > this.offset) {
      const fd = await open(file, 'r');
      try {
        const buf = Buffer.allocUnsafe(256 * 1024);
        while (this.offset < info.size) {
          const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, info.size - this.offset), this.offset);
          if (!bytesRead) break;
          this.offset += bytesRead;
          const data = Buffer.concat([this.rest, buf.subarray(0, bytesRead)]);
          const end = data.lastIndexOf(10);
          this.rest = Buffer.from(data.subarray(end + 1));
          if (end < 0) continue;
          for (const line of data.subarray(0, end).toString('utf8').split('\n')) {
            try {
              for (const item of this.timeline.parse(line)) {
                this.timeline.items.set(item.id, item);
                updates.set(item.id, item);
              }
            } catch { /* 一条损坏的记录不影响下一步 */ }
          }
        }
      } finally {
        await fd.close();
      }
    }
    const usage = this.timeline.usage;
    for (const [listener, ready] of this.listeners) {
      if (reset || !ready) {
        this.listeners.set(listener, true);
        listener('thread.snapshot', [...this.timeline.items.values()], usage);
      } else if (updates.size || usage !== priorUsage) listener('thread.upsert', [...updates.values()], usage);
    }
    const message = this.timeline.message;
    if (message && (message.id !== previous?.id || message.kind !== previous.kind)) this.onMessage?.(message, initial);
  }
}
