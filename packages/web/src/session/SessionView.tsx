// 会话详情（原型 B）：原样终端 + 额度条 + 命令坞 + 按键行 + 输入框；长按终端复制一屏文字。
import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { NamedKey, SessionInfo } from '@ccremote/protocol';
import { conn, useConn } from '../lib/conn.ts';
import { STATE_LABEL } from '../lib/labels.ts';
import { clock, hms, useNow } from '../lib/time.ts';
import { Sheet } from '../ui/Sheet.tsx';
import { Composer } from './Composer.tsx';
import { Dock } from './Dock.tsx';

const KEYS: { key: NamedKey; label: string; cls?: string }[] = [
  { key: 'Esc', label: 'Esc', cls: 'esc' },
  { key: 'Shift+Tab', label: '⇧Tab' },
  { key: 'Tab', label: 'Tab' },
  { key: 'Up', label: '↑' },
  { key: 'Down', label: '↓' },
  { key: 'Enter', label: '⏎' },
  { key: 'Ctrl+C', label: '^C' },
];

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

const FONT_KEY = 'ccremote.fontSize';
const LONG_PRESS_MS = 550;

export function SessionView({ session }: { session: SessionInfo }) {
  const host = useRef<HTMLDivElement>(null);
  const st = useConn();
  const now = useNow();
  const [copy, setCopy] = useState<string | null>(null);
  const [fontSize, setFontSize] = useState(() => Number(localStorage.getItem(FONT_KEY)) || 12);
  const termRef = useRef<{ term: Terminal; fit: FitAddon } | null>(null);
  const sid = session.sid;
  const alive = session.state !== 'exited';

  useEffect(() => {
    const el = host.current!;
    const term = new Terminal({
      fontFamily: '"Maple Mono NF CN", "Cascadia Mono", Consolas, ui-monospace, monospace',
      fontSize,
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
    termRef.current = { term, fit };

    let lastSize = '';
    const refit = () => {
      try {
        fit.fit();
      } catch {
        return;
      }
      const size = `${term.cols}x${term.rows}`;
      if (size !== lastSize && term.cols >= 20 && term.rows >= 5) {
        lastSize = size;
        conn.send('term.resize', { sid, cols: term.cols, rows: term.rows });
      }
    };
    let t: number | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = window.setTimeout(refit, 80);
    });
    ro.observe(el);
    refit();

    const input = term.onData((d) => conn.send('term.input', { sid, data: d }));
    const detach = conn.attach(sid, {
      snapshot: (data) => {
        term.reset();
        term.write(data, () => term.scrollToBottom());
        refit();
      },
      data: (d) => term.write(d),
    });
    return () => {
      detach();
      input.dispose();
      ro.disconnect();
      clearTimeout(t);
      term.dispose();
      termRef.current = null;
    };
    // fontSize 单独处理，不重建终端
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);

  useEffect(() => {
    const r = termRef.current;
    if (!r) return;
    r.term.options.fontSize = fontSize;
    localStorage.setItem(FONT_KEY, String(fontSize));
    try {
      r.fit.fit();
      conn.send('term.resize', { sid, cols: r.term.cols, rows: r.term.rows });
    } catch {
      // 终端还没挂载
    }
  }, [fontSize, sid]);


  // 长按终端（触屏）：弹出最近一屏的文字，方便复制。xterm 会拦住指针事件，所以在捕获阶段监听
  const press = useRef<{ x: number; y: number; t: number } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse') return; // 鼠标可以直接在终端里选中
    const t = window.setTimeout(() => {
      press.current = null;
      const term = termRef.current?.term;
      if (term) setCopy(screenText(term));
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

  return (
    <div className="session">
      <header className="bar-top">
        <a className="back" href="#/" aria-label="返回会话列表">
          ‹
        </a>
        <div className="title">
          <b>{session.title}</b>
          <span className="sub">
            {session.profile} · <span className={`st st-${session.state}`}>{STATE_LABEL[session.state]}</span>
            {session.activity ? ` · ${session.activity}` : ''}
          </span>
        </div>
        <div className="font">
          <button
            type="button"
            className={session.muted ? 'mute on' : 'mute'}
            aria-pressed={!!session.muted}
            aria-label={session.muted ? '这个会话的通知已静音，点一下恢复' : '静音这个会话的通知'}
            onClick={() => conn.send('mute', { sid, muted: !session.muted })}
          >
            {session.muted ? '已静音' : '通知'}
          </button>
          <button type="button" aria-label="缩小字号" onClick={() => setFontSize((f) => Math.max(9, f - 1))}>
            A-
          </button>
          <button type="button" aria-label="放大字号" onClick={() => setFontSize((f) => Math.min(20, f + 1))}>
            A+
          </button>
        </div>
      </header>
      <LimitBar session={session} now={now} />
      <main className="term" ref={host} onPointerDownCapture={onPointerDown} onPointerMoveCapture={onPointerMove} onPointerUpCapture={cancelPress} onPointerCancelCapture={cancelPress} onContextMenu={(e) => press.current && e.preventDefault()} />
      <Dock session={session} profile={st.profiles.find((p) => p.name === session.profile)} commands={st.commands} />
      <div className="keys" aria-label="按键">
        {KEYS.map((k) => (
          <button key={k.key} type="button" className={`key ${k.cls ?? ''}`} disabled={!alive} onClick={() => key(k.key)}>
            {k.label}
          </button>
        ))}
      </div>
      <Composer session={session} />
      {copy !== null && <CopySheet text={copy} onClose={() => setCopy(null)} />}
    </div>
  );
}

/** 当前可见的一屏文字（去掉行尾空白和末尾空行） */
function screenText(term: Terminal): string {
  const b = term.buffer.active;
  const lines: string[] = [];
  for (let i = b.viewportY; i < b.viewportY + term.rows; i++) lines.push(b.getLine(i)?.translateToString(true) ?? '');
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines.join('\n');
}

function LimitBar({ session, now }: { session: SessionInfo; now: number }) {
  if (session.state !== 'limited') return null;
  const at = session.limit?.resetsAt;
  return (
    <div className="limit" role="status">
      {at ? (
        <>
          <span className="cd">{hms(at - now / 1000)}</span>
          <span>后额度恢复（{clock(at)}），官方会自动继续</span>
        </>
      ) : (
        <span>额度用尽，等待恢复时间</span>
      )}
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
