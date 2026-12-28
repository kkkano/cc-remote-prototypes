// 原始终端兜底组件（xterm.js + 长按复制）：仅在用户从菜单切到「原始终端」时才挂载。
// 底部按键行与紧凑终端输入统一交由 TermComposer 深色控制栏承载，最大化终端可视区域。
import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { SessionInfo } from '@ccremote/protocol';
import { conn, useConnSelector } from '../lib/conn.ts';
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

export function TerminalPane({ session, onChoosing }: { session: SessionInfo; onChoosing?: (choosing: boolean) => void }) {
  const outer = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const cover = useRef<HTMLDivElement>(null);
  const view = useViewPrefs();
  const [copy, setCopy] = useState<string | null>(null);
  const termRef = useRef<{ term: Terminal; fit: FitAddon; layout: () => void; place: () => void } | null>(null);
  const win = useRef({ offset: 0, rows: 0, hideFrom: null as number | null });
  const sid = session.sid;
  const control = useConnSelector((s) => s.controls[sid]);
  const ready = useConnSelector((s) => s.termReady.has(sid));
  const hide = view.hideClaudeInput && !control?.draft && control?.mine !== false;
  const live = useRef({ state: session.state, agent: session.agent, hide, onChoosing });
  live.current = { state: session.state, agent: session.agent, hide, onChoosing };

  useEffect(() => {
    const box = outer.current!;
    const el = host.current!;
    const term = new Terminal({
      fontFamily: getComputedStyle(el).getPropertyValue('--mono').trim(),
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
      const size = `${conn.state.controls[sid]?.lease ?? 0}:${term.cols}x${term.rows}`;
      if (size !== lastSize && conn.ready(sid) && term.cols >= 20 && term.rows >= 5) {
        if (conn.send('term.resize', { sid, cols: term.cols, rows: term.rows })) lastSize = size;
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
        // findInputFrame 仅匹配 Claude 的横线输入边框，Codex 下不能把未匹配误判成选择菜单
        if (atBottom) live.current.onChoosing?.(state === 'needs_confirm' || (live.current.agent === 'claude' && frame === null));
      });
    };

    const layout = (now = false) => {
      clearTimeout(settle);
      const remote = conn.state.controls[sid];
      if (remote && !remote.mine) {
        // 观察端按控制端的行列数重建屏幕，本地滚动查看，避免 fit 反向压缩电脑终端。
        lastSize = '';
        reserve = 0;
        term.resize(remote.cols, remote.rows);
        box.style.overflow = 'auto';
        const screen = el.querySelector<HTMLElement>('.xterm-screen');
        el.style.width = screen?.style.width ?? '';
        el.style.height = screen?.style.height ?? '';
        place();
        return;
      }
      if (!conn.state.termReady.has(sid)) lastSize = '';
      box.style.overflow = '';
      el.style.width = '';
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

    const input = term.onData((d) => {
      if (conn.ready(sid)) conn.send('term.input', { sid, data: d });
    });
    const parsed = term.onWriteParsed(place);
    const scrolled = term.onScroll(place);
    const detach = conn.attach(sid, {
      snapshot: (data, cols, rows) => {
        if (conn.state.controls[sid]?.mine === false) term.resize(cols, rows);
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
  }, [view.fontSize, hide, ready, control?.lease, control?.mine, control?.cols, control?.rows]);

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
