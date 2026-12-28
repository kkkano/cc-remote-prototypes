import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import type { LaunchAgent, ClientMessage, ProfileSummary, ServerMessage, SessionControl } from '@ccremote/protocol';
import { paths } from './paths.ts';
import { TerminalKeys } from './pty/input.ts';

type Run = { agent: LaunchAgent; profile?: string };
type TerminalRequest = Run | { sid: string };

export function parseTerminalArgs(cmd: 'run' | 'attach', args: string[]): TerminalRequest {
  if (cmd === 'attach') {
    const [sid] = args;
    if (args.length !== 1 || !sid || !/^[\w-]{1,64}$/.test(sid)) throw new Error('用法：ccremote attach <sid>');
    return { sid };
  }
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { profile: { type: 'string' } } });
  const [agent] = positionals;
  if (positionals.length !== 1 || (agent !== 'claude' && agent !== 'codex') || values.profile === '') {
    throw new Error('用法：ccremote run claude|codex [--profile <名称>]');
  }
  return { agent, profile: values.profile };
}

export function selectProfile({ agent, profile }: Run, profiles: ProfileSummary[]): string {
  const selected = profiles.find((p) => p.name === profile);
  if (selected && selected.agent !== agent) throw new Error(`Profile ${profile} 使用 ${selected.agent}，请为 ${agent} 选择匹配的 Profile`);
  const options = profiles.filter((p) => p.agent === agent);
  if ((profile && !selected) || !options.length) {
    throw new Error(`找不到 ${agent} 的 Profile${profile ? ` ${profile}` : ''}。运行 ccremote profiles list，配置文件为 ${paths.profiles()}`);
  }
  if (selected) return selected.name;
  if (options.length > 1) throw new Error(`请用 ccremote run ${agent} --profile <名称> 选择：${options.map((p) => p.name).join('、')}`);
  return options[0]!.name;
}

function size() {
  // 在电脑窗口末尾预留一行，不覆盖引擎输入框和状态栏。
  return { cols: Math.min(500, Math.max(20, process.stdout.columns)), rows: Math.min(300, Math.max(5, process.stdout.rows - 1)) };
}

const OFFLINE = '无法连接后台，请先运行 ccremote start';
const RESTORE = '\x1b[r\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?1l\x1b[0m\x1b[?1049l\x1b[?25h';

/** 内层 ConPTY 的尺寸通知不能改外层窗口，否则预留的状态行会造成尺寸回传循环。 */
export class TerminalOutput {
  private tail = '';

  read(chunk: string): string {
    const text = this.tail + chunk;
    this.tail = text.match(/\x1b(?:\[[\d;]*)?$/)?.[0] ?? '';
    return text.slice(0, text.length - this.tail.length).replace(/\x1b\[8;\d+;\d+t/g, '');
  }
}

/** CLI 仅订阅 daemon 持有的 PTY。断线不重放启动或输入。 */
export function runTerminal(request: TerminalRequest, url: string, token: string): Promise<number> {
  const { stdin, stdout } = process;
  const wasRaw = stdin.isRaw;
  const ws = new WebSocket(url, { handshakeTimeout: 5000 });
  return new Promise((resolve) => {
    let sid = 'sid' in request ? request.sid : '';
    let profile: string | undefined;
    let beforeLaunch: Set<string> | undefined;
    const candidates = new Set<string>();
    let subscribed = false;
    let control: SessionControl | undefined;
    let active = false;
    let closed = false;
    let snapshot = false;
    let ready = false;
    let takePending = false;
    let seq = 0;
    let keys = new TerminalKeys();
    let output = new TerminalOutput();
    let deadline: NodeJS.Timeout;
    let heartbeat: NodeJS.Timeout;
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGHUP', 'SIGTERM'];
    if (process.platform === 'win32') signals.push('SIGBREAK');

    function restore() {
      if (!active) return;
      active = false;
      stdin.off('data', onInput);
      stdin.pause();
      stdout.off('resize', resize);
      stdin.setRawMode(wasRaw);
      stdout.write(RESTORE);
    }

    function finish(text: string, code = 1) {
      if (closed) return;
      closed = true;
      clearTimeout(deadline);
      clearTimeout(heartbeat);
      for (const signal of signals) process.off(signal, detach);
      process.off('exit', restore);
      stdin.off('end', detach);
      restore();
      if (ws.readyState === WebSocket.OPEN) ws.close();
      else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      stdout.write(`\r\n${text}\r\n`);
      resolve(code);
    }

    function disconnected() {
      if (beforeLaunch && !sid) {
        const entries = [...candidates].map((id) => `ccremote attach ${id}`).join('、');
        finish(`启动回执丢失，请先在首页核对已有会话。${entries ? `可能的会话：${entries}` : ''}`);
      } else if (subscribed) {
        finish(`连接中断，请核对首页。运行中可用 ccremote attach ${sid}，后台重启后请从历史记录恢复`);
      } else finish(OFFLINE);
    }

    function detach() {
      if (!subscribed) return disconnected();
      finish(`已分离，回到会话请运行 ccremote attach ${sid}`, 0);
    }

    function send(m: ClientMessage) {
      if (ws.readyState !== WebSocket.OPEN) return disconnected();
      ws.send(JSON.stringify(m));
    }

    function resize() {
      status();
      if (!ready || !control?.mine) return;
      const { cols, rows } = size();
      if (cols !== control.cols || rows !== control.rows) send({ v: 1, t: 'term.resize', lease: control.lease, data: { sid, cols, rows } });
    }

    function take() {
      if (!takePending || !ready || control?.mine) return;
      takePending = false;
      send({ v: 1, t: 'control.take', id: 'take', lease: control?.lease, data: { sid } });
    }

    function status() {
      if (!active || !control) return;
      const who = control.owner === 'web' ? '手机控制中' : control.owner ? '另一台电脑控制中' : '等待接手';
      const action = takePending ? '正在接回' : control.mine ? '电脑控制中' : `${who} · Ctrl+G 接回`;
      const text = `${action} · Ctrl+] 分离 · ${sid}`;
      const label = text.length + (text.match(/[^\x00-\x7f]/g)?.length ?? 0) < stdout.columns
        ? text : control.mine ? 'Ctrl+] 分离' : 'Ctrl+G 接回';
      stdout.write(`\x1b7\x1b[1;${size().rows}r\x1b[${stdout.rows};1H\x1b[2K\x1b[7m${label}\x1b[0m\x1b8`);
    }

    function onInput(chunk: string) {
      const { data, action } = keys.read(chunk, !control?.mine);
      if (ready && control?.mine) {
        for (let start = 0; start < data.length;) {
          let end = Math.min(start + 65536, data.length);
          // term.input 以 UTF-16 长度计数，切片时保留完整的代理对。
          if (end < data.length && /[\ud800-\udbff]/.test(data[end - 1]!)) end--;
          send({ v: 1, t: 'term.input', lease: control.lease, data: { sid, data: data.slice(start, end) } });
          start = end;
        }
      } else if (action === 'take') {
        // 画面重新同步时保留接回请求，等 term.ready 后再使用当前控制权代次。
        takePending = true;
        status();
        take();
      } else if (!control?.mine) {
        status();
      }
      if (action === 'detach') detach();
    }

    function subscribe() {
      subscribed = true;
      clearTimeout(deadline);
      deadline = setTimeout(disconnected, 15_000);
      send({ v: 1, t: 'sub', data: { sid, mode: 'term' } });
    }

    function receive(m: ServerMessage) {
      if (closed) return;
      if (m.t === 'hello') {
        if (!m.data.capabilities?.includes('control')) return finish('请升级并重启 ccremote 后台以使用 run 和 attach');
        if ('agent' in request) profile = selectProfile(request, m.data.profiles);
        return;
      }
      if (m.t === 'sessions' && !subscribed) {
        if ('sid' in request) {
          const info = m.data.list.find((s) => s.sid === sid);
          if (!info) return finish(`找不到会话 ${sid}，请核对首页`);
          if (info.state === 'exited') return finish(`会话 ${sid} 已${info.interrupted ? '中断' : '退出'}，请从首页历史记录恢复`);
          return subscribe();
        }
        if (!profile) return;
        if (!beforeLaunch) {
          beforeLaunch = new Set(m.data.list.map((s) => s.sid));
          clearTimeout(deadline);
          deadline = setTimeout(disconnected, 60_000);
          send({ v: 1, t: 'launch', id: 'run', data: { profile, cwd: process.cwd(), ...size() } });
        } else {
          for (const s of m.data.list) if (!beforeLaunch.has(s.sid) && s.profile === profile) candidates.add(s.sid);
        }
        return;
      }
      if (m.t === 'ack' && m.data.id === 'run' && !subscribed) {
        if (!m.data.sid) return disconnected();
        sid = m.data.sid;
        return subscribe();
      }
      if (m.t === 'error') {
        if (!active) return finish(m.data.text);
        stdout.write(`\r\n${m.data.text}\r\n`);
        return;
      }
      if (!('sid' in m.data) || m.data.sid !== sid) return;
      if (m.t === 'session') {
        const { interrupted, exitCode } = m.data.patch;
        if (interrupted) return finish(`会话 ${sid} 已中断，请从首页历史记录恢复`);
        if (exitCode != null) return finish(`会话 ${sid} 已退出，退出码 ${exitCode}`, exitCode);
      } else if (m.t === 'session.removed') {
        finish(`会话 ${sid} 已移除，请核对首页`);
      } else if (m.t === 'control') {
        if (active && control?.lease !== m.data.lease) {
          keys = new TerminalKeys();
          if (m.data.mine) ready = false;
        }
        control = m.data;
        if (control.mine) takePending = false;
        if (!control.mine) status();
      } else if (m.t === 'term.snapshot') {
        if (!active) {
          stdin.setRawMode(true);
          active = true;
          stdout.write('\x1b[?1049h');
          stdout.on('resize', resize);
          stdin.setEncoding('utf8');
          stdin.on('data', onInput);
        }
        snapshot = true;
        seq = m.data.seq;
        output = new TerminalOutput();
        stdout.write(`\x1b[0m\x1b[2J\x1b[1;${size().rows}r\x1b[H${m.data.data}\x1b[?2004h`);
      } else if (m.t === 'term.data' && snapshot && m.data.seq > seq) {
        if (m.data.seq !== seq + 1) {
          ready = snapshot = false;
          return subscribe();
        }
        seq = m.data.seq;
        stdout.write(output.read(m.data.data));
        if (/\x1b\[(?:[02]?J|\?1049[hl]|r)/.test(m.data.data)) status();
      } else if (m.t === 'term.ready' && snapshot && m.data.seq === seq) {
        clearTimeout(deadline);
        ready = true;
        resize();
        take();
      }
    }

    function ping() {
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => ws.terminate(), 35_000);
    }
    for (const signal of signals) process.on(signal, detach);
    process.on('exit', restore);
    stdin.on('end', detach);
    deadline = setTimeout(disconnected, 10_000);
    ws.on('open', () => {
      ping();
      send({ v: 1, t: 'auth', data: { token, client: 'terminal' } });
    });
    ws.on('ping', ping);
    ws.on('message', (raw) => {
      try {
        receive(JSON.parse(String(raw)) as ServerMessage);
      } catch (err) {
        finish((err as Error).message);
      }
    });
    ws.on('error', disconnected);
    ws.on('close', (code) => code === 4003 ? finish('本机认证失败，请核对后台和本机配置') : disconnected());
  });
}
