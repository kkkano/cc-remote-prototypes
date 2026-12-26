const PASTE_BEGIN = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const MAX_PASTE = 256 * 1024;

/** TTY 的 data 事件可以合并普通按键和快捷键，也能把一个粘贴标记拆成两段。 */
export class TerminalKeys {
  private pasting = false;
  private tail = '';

  read(chunk: string, observing: boolean): { data: string; action?: 'detach' | 'take' } {
    const text = this.tail + chunk;
    const offset = this.tail.length;
    this.tail = text.slice(1 - PASTE_END.length);
    for (const match of text.matchAll(/\x1b\[20[01]~|[\x1d\x07]/g)) {
      const key = match[0];
      if (key === PASTE_BEGIN || key === PASTE_END) {
        this.pasting = key === PASTE_BEGIN;
      } else if (!this.pasting && match.index >= offset) {
        if (key === '\x1d') return { data: text.slice(offset, match.index), action: 'detach' };
        if (observing) return { data: '', action: 'take' };
      }
    }
    return { data: chunk };
  }
}

/** 同一连接的后续分片可以补齐队首的输入，接手和其他写入排在整段之后。 */
export class TerminalInput {
  private parts = new Map<string, { data: string; finish: (value: string) => void; timeout: NodeJS.Timeout }>();
  private discarded = new Map<string, string>();

  push(sid: string, chunk: string): string | Promise<string> | null {
    // 超时或过长的粘贴仍可能有后续分片。结束标记前的回车都属于粘贴正文。
    const tail = this.discarded.get(sid);
    if (tail !== undefined) {
      const rest = tail + chunk;
      if (rest.includes(PASTE_END)) this.discarded.delete(sid);
      else this.discarded.set(sid, rest.slice(1 - PASTE_END.length));
      return null;
    }
    const partial = this.parts.get(sid);
    const data = (partial?.data ?? '') + chunk;
    if (partial) clearTimeout(partial.timeout);
    const paste = data.lastIndexOf(PASTE_BEGIN) > data.lastIndexOf(PASTE_END);
    // CSI / SS3 方向键可能在 ESC 或参数中间分片。单按 Esc 只短暂等待。
    const escape = /\x1b(?:\[[0-?]*[ -/]*|O)?$/.test(data);
    if (data.length > MAX_PASTE && paste) this.discarded.set(sid, data.slice(1 - PASTE_END.length));
    if ((!paste && !escape) || data.length > MAX_PASTE) {
      if (!partial) return data;
      this.parts.delete(sid);
      partial.finish(data.length > MAX_PASTE ? '' : data);
      return null;
    }
    const wait = (finish: (value: string) => void) => {
      const timeout = setTimeout(() => {
        this.parts.delete(sid);
        if (paste) this.discarded.set(sid, data.slice(1 - PASTE_END.length));
        finish(paste ? '' : data);
      }, paste ? 10_000 : 60);
      this.parts.set(sid, { data, finish, timeout });
    };
    if (!partial) return new Promise<string>(wait);
    wait(partial.finish);
    return null;
  }

  cancel(sid?: string): void {
    if (sid === undefined) this.discarded.clear();
    else this.discarded.delete(sid);
    for (const [key, part] of this.parts) {
      if (sid !== undefined && sid !== key) continue;
      clearTimeout(part.timeout);
      this.parts.delete(key);
      part.finish('');
    }
  }
}

/** 只记录是否可能有未提交内容。粘贴内的换行和控制字符属于正文。 */
export function draftAfter(pending: boolean, data: string): boolean {
  const keys = data.replace(/\x1b\[200~[\s\S]*?\x1b\[201~/g, 'x')
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O[@-~])/g, '');
  for (const key of keys) {
    if (key === '\r' || key === '\x03' || key === '\x15') pending = false;
    else if (key >= ' ' && key !== '\x7f') pending = true;
  }
  return pending;
}
