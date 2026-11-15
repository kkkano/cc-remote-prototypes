// 会话详情（原型 B）：原样终端 + 额度条 + 命令坞 + 按键行 + 输入框；长按终端复制一屏文字。
// 手机屏幕小，尽量把地方留给回复：
// - 终端底部 Claude 自己的输入框和状态栏和我们的输入框重复，平时挡住（终端多分配几行，显示窗口停在它上沿）；
//   Claude 弹出选项、权限确认时整块显示。认不出那个输入框时照常显示。
// - 快捷命令默认收进输入框旁的 / 按钮；按键行默认只在 Claude 等你选择时出现；打字时两行都收起。
// - 模型、effort、上下文用量写在顶栏的小字里；字号、静音和显示方式在右上角 ⋯ 里。
import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { LimitInfo, LimitStrategy, NamedKey, SessionInfo } from '@ccremote/protocol';
import { conn, useConn } from '../lib/conn.ts';
import { contentEnd, findInputFrame } from '../lib/frame.ts';
import { limitPlanText } from '../lib/limit.ts';
import { STATE_LABEL } from '../lib/labels.ts';
import { clock, hms, useNow } from '../lib/time.ts';
import { setViewPrefs, useViewPrefs, type DockMode, type KeysMode } from '../lib/viewPrefs.ts';
import { Sheet } from '../ui/Sheet.tsx';
import { KEY_BUTTONS, buttonId, useButtonPrefs } from '../lib/buttons.ts';
import { ButtonsEditor } from '../settings/ButtonsEditor.tsx';
import { Composer } from './Composer.tsx';
import { Dock } from './Dock.tsx';

const THEME = {
  background: '#11111b',
  foreground: '#cdd6f4',
  cursor: '#f5e0dc',
  selectionBackground: '#585b70',
  black: '#45475a',
  red: '#f38ba8',
  green: '#a6e3a1',
  yellow: '#f9e2af',
  blue: '#89b4fa',
  magenta: '#f5c2e7',
  cyan: '#94e2d5',
  white: '#bac2de',
  brightBlack: '#585b70',
  brightRed: '#f38ba8',
  brightGreen: '#a6e3a1',
  brightYellow: '#f9e2af',
  brightBlue: '#89b4fa',
  brightMagenta: '#f5c2e7',
  brightCyan: '#94e2d5',
  brightWhite: '#a6adc8',
};

const LONG_PRESS_MS = 550;
/**
 * 终端尺寸稳定这么久才通知电脑端。claude 每次收到尺寸变化都会清屏、从开头的 logo 起整段重画，
 * 软键盘弹出动画、输入框变高这类连续变化如果每次都转发，画面就会一直闪。
 */
const PTY_RESIZE_SETTLE_MS = 400;
/** 比屏幕多分配的行数：Claude 的输入框 + 状态栏 + 模式提示大约 6 行 */
const RESERVE_ROWS = 8;
/** 失焦后等一下再把按钮行放出来，避免点发送时布局跳动 */
const TYPING_RELEASE_MS = 200;
/** DEC 2026 同步输出：包在中间的内容画完才一次性显示，替换快照时不会先闪一下空屏 */
const SYNC_BEGIN = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';

const short = (m: string | null) => (m ? m.replace(/^claude-/, '') : '');

/** xterm 一行的像素高度（没有公开接口，取不到时用总高度除以行数） */
function cellHeight(term: Terminal, host: HTMLElement): number {
  const core = (term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } } })._core;
  const h = core?._renderService?.dimensions?.css?.cell?.height;
  return h && h > 0 ? h : term.rows ? host.clientHeight / term.rows : 0;
}

function screenLines(term: Terminal): string[] {
  const b = term.buffer.active;
  const lines: string[] = [];
  for (let i = b.viewportY; i < b.viewportY + term.rows; i++) lines.push(b.getLine(i)?.translateToString(true) ?? '');
  return lines;
}

export function SessionView({ session }: { session: SessionInfo }) {
  const outer = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const cover = useRef<HTMLDivElement>(null);
  const st = useConn();
  const now = useNow();
  const view = useViewPrefs();
  const [copy, setCopy] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [panel, setPanel] = useState(false);
  const [typing, setTyping] = useState(false);
  /** Claude 在等你选择（底部不是它平时的输入框），这时要显示按键行 */
  const [choosing, setChoosing] = useState(false);
  const prefs = useButtonPrefs();
  const keys = KEY_BUTTONS.filter((k) => !prefs.hidden.includes(buttonId.key(k.key)));
  const termRef = useRef<{ term: Terminal; fit: FitAddon; layout: () => void; place: () => void } | null>(null);
  /** 当前显示窗口：从第几行开始、显示几行、从第几行起被挡住 */
  const win = useRef({ offset: 0, rows: 0, hideFrom: null as number | null });
  const live = useRef({ state: session.state, hide: view.hideClaudeInput });
  live.current = { state: session.state, hide: view.hideClaudeInput };
  const sid = session.sid;
  const alive = session.state !== 'exited';

  useEffect(() => {
    const box = outer.current!;
    const el = host.current!;
    const term = new Terminal({
      fontFamily: '"Maple Mono NF CN", "Cascadia Mono", Consolas, ui-monospace, monospace',
      fontSize: view.fontSize,
      lineHeight: 1.15,
      theme: THEME,
      scrollback: 5000,
      allowProposedApi: true,
      cursorBlink: false,
      convertEol: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);

    let lastSize = '';
    let settle: number | undefined;
    let reserve = 0;
    let ch = 0;

    const sendSize = () => {
      const size = `${term.cols}x${term.rows}`;
      if (size !== lastSize && term.cols >= 20 && term.rows >= 5) {
        lastSize = size;
        conn.send('term.resize', { sid, cols: term.cols, rows: term.rows });
      }
    };

    // 决定显示窗口：平时停在 Claude 输入框上沿并挡住它；否则停在内容底部
    let raf = 0;
    const place = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const b = term.buffer.active;
        const atBottom = b.viewportY >= b.baseY;
        const lines = screenLines(term);
        const frame = atBottom ? findInputFrame(lines) : null;
        const { state, hide } = live.current;
        const hiding = hide && reserve > 0 && frame !== null && state !== 'needs_confirm';
        const vis = Math.max(1, term.rows - reserve);
        const end = hiding ? frame : contentEnd(lines);
        const offset = Math.min(reserve, Math.max(0, end - vis));
        el.style.transform = offset ? `translateY(${-offset * ch}px)` : '';
        const c = cover.current;
        const hideFrom = hiding && frame - offset < vis ? frame - offset : null;
        if (c) {
          c.style.display = hideFrom === null ? 'none' : '';
          if (hideFrom !== null) c.style.top = `${el.offsetTop + hideFrom * ch}px`;
        }
        win.current = { offset, rows: vis, hideFrom };
        // 底部不是 Claude 平时的输入框：它在显示选项或确认，要用按键。认不出输入框的界面（比如 Codex）也一直显示，和以前一样
        if (atBottom) setChoosing(state === 'needs_confirm' || frame === null);
      });
    };

    // 本地马上贴合容器；电脑端等尺寸稳定了再改，避免连续触发 claude 整屏重画
    const layout = (now = false) => {
      const cs = getComputedStyle(box);
      const avail = box.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      if (avail <= 0) return;
      reserve = live.current.hide ? RESERVE_ROWS : 0;
      try {
        el.style.height = `${avail}px`;
        fit.fit();
        ch = cellHeight(term, el);
        if (reserve && ch) {
          el.style.height = `${avail + reserve * ch}px`;
          fit.fit();
        }
      } catch {
        return;
      }
      clearTimeout(settle);
      if (now) sendSize();
      else settle = window.setTimeout(sendSize, PTY_RESIZE_SETTLE_MS);
      place();
    };
    termRef.current = { term, fit, layout: () => layout(true), place };

    let t: number | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = window.setTimeout(layout, 80);
    });
    ro.observe(box);
    layout(true);

    const input = term.onData((d) => conn.send('term.input', { sid, data: d }));
    const parsed = term.onWriteParsed(place);
    const scrolled = term.onScroll(place);
    const detach = conn.attach(sid, {
      snapshot: (data) => {
        // 清屏（RIS）和重放放在同一个同步块里，解析完才显示，不会闪一下空屏
        term.write(`\x1bc${SYNC_BEGIN}${data}${SYNC_END}`, () => term.scrollToBottom());
        layout(true);
      },
      data: (d) => term.write(d),
    });
    return () => {
      detach();
      input.dispose();
      parsed.dispose();
      scrolled.dispose();
      ro.disconnect();
      clearTimeout(t);
      clearTimeout(settle);
      cancelAnimationFrame(raf);
      term.dispose();
      termRef.current = null;
    };
    // 字号、挡不挡输入框单独处理，不重建终端
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);

  // 字号、显示方式变了：重新排版
  useEffect(() => {
    const r = termRef.current;
    if (!r) return;
    r.term.options.fontSize = view.fontSize;
    r.layout();
  }, [view.fontSize, view.hideClaudeInput]);

  // 状态变了（比如进入需要确认）：重新决定挡不挡
  useEffect(() => termRef.current?.place(), [session.state]);

  // 打字时收起按钮行；失焦稍等再放出来
  const typingTimer = useRef<number | undefined>(undefined);
  const onTyping = (on: boolean) => {
    clearTimeout(typingTimer.current);
    if (on) setTyping(true);
    else typingTimer.current = window.setTimeout(() => setTyping(false), TYPING_RELEASE_MS);
  };

  // 长按终端（触屏）：弹出最近一屏的文字，方便复制。xterm 会拦住指针事件，所以在捕获阶段监听
  const press = useRef<{ x: number; y: number; t: number } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse') return; // 鼠标可以直接在终端里选中
    const t = window.setTimeout(() => {
      press.current = null;
      const term = termRef.current?.term;
      if (term) setCopy(screenText(term, win.current));
    }, LONG_PRESS_MS);
    press.current = { x: e.clientX, y: e.clientY, t };
  };
  const cancelPress = () => {
    if (press.current) clearTimeout(press.current.t);
    press.current = null;
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const p = press.current;
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) cancelPress();
  };

  const key = (k: NamedKey) => conn.send('cmd', { kind: 'key', sid, key: k });
  const showKeys = !typing && !!keys.length && (view.keys === 'always' || (view.keys === 'auto' && choosing));

  return (
    <div className="session">
      <header className="bar-top">
        <a className="back" href="#/" aria-label="返回会话列表">
          ‹
        </a>
        <div className="title">
          <b>{session.title}</b>
          <span className="sub">
            <span className={`st st-${session.state}`}>{STATE_LABEL[session.state]}</span>
            {session.activity ? ` · ${session.activity}` : <Meta session={session} />}
            {session.muted ? ' · 已静音' : ''}
          </span>
        </div>
        <button type="button" className="more" aria-label="会话选项" aria-expanded={menu} onClick={() => setMenu(true)}>
          ⋯
        </button>
      </header>
      <LimitBar session={session} now={now} />
      <main className="term" onPointerDownCapture={onPointerDown} onPointerMoveCapture={onPointerMove} onPointerUpCapture={cancelPress} onPointerCancelCapture={cancelPress} onContextMenu={(e) => press.current && e.preventDefault()}>
        <div className="term-clip" ref={outer}>
          <div className="term-host" ref={host} />
          <div className="term-cover" ref={cover} style={{ display: 'none' }} aria-hidden="true" />
        </div>
      </main>
      <div className="controls">
        <Dock session={session} profile={st.profiles.find((p) => p.name === session.profile)} commands={st.commands} mode={view.dock} showRow={!typing} panel={panel} onPanel={setPanel} />
        {showKeys && (
          <div className="keys" aria-label="按键" style={{ gridTemplateColumns: `repeat(${Math.min(keys.length, 8)}, 1fr)` }}>
            {keys.map((k) => (
              <button key={k.key} type="button" className={`key ${k.cls ?? ''}`} disabled={!alive} title={k.hint} onClick={() => key(k.key)}>
                {k.label}
              </button>
            ))}
          </div>
        )}
        <Composer session={session} onCommands={view.dock === 'panel' ? () => setPanel(true) : undefined} onTyping={onTyping} />
      </div>
      {menu && <SessionMenu session={session} onClose={() => setMenu(false)} />}
      {copy !== null && <CopySheet text={copy} onClose={() => setCopy(null)} />}
    </div>
  );
}

/** 顶栏小字：模型 effort · 上下文 */
function Meta({ session }: { session: SessionInfo }) {
  const parts = [[short(session.model), session.effort].filter(Boolean).join(' '), session.ctx != null ? `上下文 ${session.ctx}%` : ''].filter(Boolean);
  if (!parts.length) return <> · {session.profile}</>;
  return (
    <>
      {' · '}
      <span className={(session.ctx ?? 0) >= 80 ? 'hot' : undefined}>{parts.join(' · ')}</span>
    </>
  );
}

/** 当前看得见的文字（去掉被挡住的行、行尾空白和末尾空行） */
function screenText(term: Terminal, w: { offset: number; rows: number; hideFrom: number | null }): string {
  const all = screenLines(term);
  const end = w.hideFrom !== null ? w.offset + w.hideFrom : w.offset + (w.rows || term.rows);
  const lines = all.slice(w.offset, end);
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines.join('\n');
}

const DOCK_OPTIONS: { v: DockMode; t: string; d: string }[] = [
  { v: 'panel', t: '收进 / 按钮', d: '输入框旁边的 / 打开，屏幕留给回复' },
  { v: 'row', t: '常驻一行', d: '在输入框上方一直显示' },
];
const KEYS_OPTIONS: { v: KeysMode; t: string; d: string }[] = [
  { v: 'auto', t: '需要时显示', d: 'Claude 弹出选项或权限确认时出现' },
  { v: 'always', t: '一直显示', d: '' },
  { v: 'never', t: '不显示', d: '' },
];

function SessionMenu({ session, onClose }: { session: SessionInfo; onClose: () => void }) {
  const view = useViewPrefs();
  const [buttons, setButtons] = useState(false);
  if (buttons) {
    return (
      <Sheet title="快捷按钮" note="选择要显示的按钮，或添加自己的按钮" onClose={onClose}>
        <ButtonsEditor />
      </Sheet>
    );
  }
  const font = (d: number) => setViewPrefs({ fontSize: Math.min(20, Math.max(9, view.fontSize + d)) });
  return (
    <Sheet title="会话选项" onClose={onClose}>
      <div className="menu">
        <button
          type="button"
          className={session.muted ? 'row mute on' : 'row mute'}
          aria-pressed={!!session.muted}
          aria-label={session.muted ? '这个会话的通知已静音，点一下恢复' : '静音这个会话的通知'}
          onClick={() => conn.send('mute', { sid: session.sid, muted: !session.muted })}
        >
          <span className="stack">
            <span className="t">{session.muted ? '通知已静音' : '通知'}</span>
            <span className="d">{session.muted ? '点一下恢复这个会话的通知' : '需要确认、任务完成时推送；点一下静音这个会话'}</span>
          </span>
        </button>
        <div className="menu-line">
          <span>字号</span>
          <span className="font">
            <button type="button" aria-label="缩小字号" onClick={() => font(-1)}>
              A-
            </button>
            <b className="mono">{view.fontSize}</b>
            <button type="button" aria-label="放大字号" onClick={() => font(1)}>
              A+
            </button>
          </span>
        </div>
        <label className="menu-line switch">
          <span className="stack">
            <span>挡住终端里 Claude 自带的输入框</span>
            <span className="d">和下面的输入框重复；Claude 弹出选项时会自动显示</span>
          </span>
          <input type="checkbox" checked={view.hideClaudeInput} onChange={(e) => setViewPrefs({ hideClaudeInput: e.target.checked })} />
        </label>
        <p className="sub-sec">快捷命令</p>
        <div role="radiogroup" aria-label="快捷命令" className="profiles">
          {DOCK_OPTIONS.map((o) => (
            <button key={o.v} type="button" role="radio" aria-checked={view.dock === o.v} className="row" onClick={() => setViewPrefs({ dock: o.v })}>
              <span className="stack">
                <span className="t">{o.t}</span>
                <span className="d">{o.d}</span>
              </span>
            </button>
          ))}
        </div>
        <p className="sub-sec">按键行（Esc、↑、↓、⏎…）</p>
        <div role="radiogroup" aria-label="按键行" className="profiles">
          {KEYS_OPTIONS.map((o) => (
            <button key={o.v} type="button" role="radio" aria-checked={view.keys === o.v} className="row" onClick={() => setViewPrefs({ keys: o.v })}>
              <span className="stack">
                <span className="t">{o.t}</span>
                {o.d && <span className="d">{o.d}</span>}
              </span>
            </button>
          ))}
        </div>
        <button type="button" className="row" onClick={() => setButtons(true)}>
          <span className="stack">
            <span className="t">编辑快捷按钮…</span>
            <span className="d">隐藏不用的按钮，或添加自己的命令</span>
          </span>
        </button>
      </div>
    </Sheet>
  );
}

const STRATEGIES: { id: LimitStrategy; label: (l: LimitInfo) => string }[] = [
  { id: 'wait', label: () => '等恢复后继续' },
  { id: 'fallback', label: (l) => `换 ${l.fallback} 继续` },
  { id: 'notify', label: () => '只通知' },
];

/** 额度用尽：倒计时 + 接下来会怎样 + 改策略 / 取消 */
function LimitBar({ session, now }: { session: SessionInfo; now: number }) {
  const [busy, setBusy] = useState(false);
  const l = session.limit;
  if (session.state !== 'limited' || !l) return null;
  const at = l.resetsAt;
  const call = async (t: 'limit.policy' | 'limit.cancel', data: object) => {
    setBusy(true);
    try {
      await conn.request(t, { sid: session.sid, ...data }, 10_000);
    } catch (e) {
      conn.notify('error', (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const options = STRATEGIES.filter((s) => s.id !== 'fallback' || l.fallback);
  return (
    <div className="limit" role="status">
      <div className="limit-line">
        {at && at > now / 1000 ? (
          <>
            <span className="cd">{hms(at - now / 1000)}</span>
            <span>后额度恢复（{clock(at)}）</span>
          </>
        ) : at ? (
          <span>额度已在 {clock(at)} 恢复</span>
        ) : (
          <span>额度用尽，还不知道什么时候恢复</span>
        )}
      </div>
      <div className="limit-plan">{limitPlanText(l, now, session.agent)}</div>
      <div className="limit-acts">
        <div className="seg" role="radiogroup" aria-label="额度用尽时">
          {options.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={!l.cancelled && l.strategy === s.id}
              disabled={busy}
              onClick={() => void call('limit.policy', { strategy: s.id })}
            >
              {s.label(l)}
            </button>
          ))}
        </div>
        {!l.cancelled && (
          <button type="button" className="limit-cancel" disabled={busy} onClick={() => void call('limit.cancel', {})}>
            取消
          </button>
        )}
      </div>
    </div>
  );
}

function CopySheet({ text, onClose }: { text: string; onClose: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 非安全上下文（http 远程访问）没有剪贴板接口，退回到选中后复制
      ref.current?.select();
      if (!document.execCommand('copy')) return conn.notify('warn', '浏览器不让直接复制，文字已选中，用系统菜单复制');
    }
    conn.notify('info', '已复制');
    onClose();
  };
  return (
    <Sheet title="复制屏幕文字" note="当前这一屏的终端文字；也可以在下面选中一部分" onClose={onClose}>
      <textarea ref={ref} className="copy-text" readOnly value={text} rows={12} aria-label="屏幕文字" />
      <button type="button" className="primary" data-autofocus onClick={() => void copy()}>
        复制全部
      </button>
    </Sheet>
  );
}
