// 原始终端兜底组件（xterm.js + 按键行 + 长按复制）：仅在用户从菜单切到「原始终端」时才挂载。
import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { NamedKey, SessionInfo } from '@ccremote/protocol';
import { KEY_BUTTONS, buttonId, useButtonPrefs } from '../lib/buttons.ts';
import { conn } from '../lib/conn.ts';
import { contentEnd, findInputFrame } from '../lib/frame.ts';
import { useViewPrefs } from '../lib/viewPrefs.ts';
import { Sheet } from '../ui/Sheet.tsx';

// 保留用户原本设定好的 Catppuccin Mocha 终端配色方案
const TERM_THEME = {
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
const PTY_RESIZE_SETTLE_MS = 400;
const RESERVE_ROWS = 8;
const SYNC_BEGIN = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';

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

function screenText(term: Terminal, w: { offset: number; rows: number; hideFrom: number | null }): string {
  const all = screenLines(term);
  const end = w.hideFrom !== null ? w.offset + w.hideFrom : w.offset + (w.rows || term.rows);
  const lines = all.slice(w.offset, end);
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines.join('\n');
}

export function TerminalPane({ session, typing }: { session: SessionInfo; typing: boolean }) {
  const outer = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const cover = useRef<HTMLDivElement>(null);
  const view = useViewPrefs();
  const prefs = useButtonPrefs();
  const keys = KEY_BUTTONS.filter((k) => !prefs.hidden.includes(buttonId.key(k.key)));
  const [copy, setCopy] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const termRef = useRef<{ term: Terminal; fit: FitAddon; layout: () => void; place: () => void } | null>(null);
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
      theme: TERM_THEME,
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
        if (atBottom) setChoosing(state === 'needs_confirm' || frame === null);
      });
    };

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);

  useEffect(() => {
    const r = termRef.current;
    if (!r) return;
    r.term.options.fontSize = view.fontSize;
    r.layout();
  }, [view.fontSize, view.hideClaudeInput]);

  useEffect(() => termRef.current?.place(), [session.state]);

  const press = useRef<{ x: number; y: number; t: number } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse') return;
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
    <>
      <main
        className="term"
        onPointerDownCapture={onPointerDown}
        onPointerMoveCapture={onPointerMove}
        onPointerUpCapture={cancelPress}
        onPointerCancelCapture={cancelPress}
        onContextMenu={(e) => press.current && e.preventDefault()}
      >
        <div className="term-clip" ref={outer}>
          <div className="term-host" ref={host} />
          <div className="term-cover" ref={cover} style={{ display: 'none' }} aria-hidden="true" />
        </div>
      </main>
      {showKeys && (
        <div className="keys" aria-label="按键" style={{ gridTemplateColumns: `repeat(${Math.min(keys.length, 8)}, 1fr)` }}>
          {keys.map((k) => (
            <button key={k.key} type="button" className={`key ${k.cls ?? ''}`} disabled={!alive} title={k.hint} onClick={() => key(k.key)}>
              {k.label}
            </button>
          ))}
        </div>
      )}
      {copy !== null && <CopySheet text={copy} onClose={() => setCopy(null)} />}
    </>
  );
}

function CopySheet({ text, onClose }: { text: string; onClose: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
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
