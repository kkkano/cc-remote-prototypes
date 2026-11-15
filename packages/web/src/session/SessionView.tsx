// 会话详情（原型 B）：原样终端 + 按键行 + 命令坞 + 输入框。M3 再补 effort 拖拽条、模型面板、btw。
import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { NamedKey, SessionInfo } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { STATE_LABEL } from '../lib/labels.ts';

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

export function SessionView({ session }: { session: SessionInfo }) {
  const host = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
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

  const key = (k: NamedKey) => conn.send('cmd', { kind: 'key', sid, key: k });
  const slash = (value: string) => conn.send('cmd', { kind: 'slash', sid, value });

  const submit = () => {
    const v = text.trim();
    if (!v) {
      // 空输入且会话在运行：发送按钮就是"停止"
      if (session.state === 'running') key('Esc');
      return;
    }
    if (conn.send('cmd', { kind: 'paste', sid, value: text, submit: true })) setText('');
    else conn.notify('error', '未连接，提示词还在输入框里');
  };

  const running = session.state === 'running' && !text.trim();
  const hotCtx = (session.ctx ?? 0) >= 80;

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
          <button type="button" aria-label="缩小字号" onClick={() => setFontSize((f) => Math.max(9, f - 1))}>
            A-
          </button>
          <button type="button" aria-label="放大字号" onClick={() => setFontSize((f) => Math.min(20, f + 1))}>
            A+
          </button>
        </div>
      </header>
      <main className="term" ref={host} />
      <div className="dock" aria-label="常用命令">
        <button type="button" className={`cmd${hotCtx ? ' hot' : ''}`} disabled={!alive} onClick={() => slash('/compact')}>
          压缩 <span className="v">{session.ctx != null ? `${session.ctx}%` : ''}</span>
        </button>
        <button type="button" className="cmd" disabled={!alive} onClick={() => slash('/effort')}>
          effort <span className="v">{session.effort ?? ''}</span>
        </button>
        <button type="button" className="cmd" disabled={!alive} onClick={() => slash('/model')}>
          模型
        </button>
        <button type="button" className="cmd" disabled={!alive} onClick={() => slash('/usage')}>
          /usage
        </button>
        <button type="button" className="cmd" disabled={!alive} onClick={() => slash('/rewind')}>
          /rewind
        </button>
      </div>
      <div className="keys" aria-label="按键">
        {KEYS.map((k) => (
          <button key={k.key} type="button" className={`key ${k.cls ?? ''}`} disabled={!alive} onClick={() => key(k.key)}>
            {k.label}
          </button>
        ))}
      </div>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <textarea
          value={text}
          rows={Math.min(5, Math.max(1, text.split('\n').length))}
          aria-label="提示词"
          placeholder={alive ? '发到当前终端' : '会话已结束'}
          disabled={!alive}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <button type="submit" className={`send${running ? ' stop' : ''}`} disabled={!alive}>
          {running ? '停止' : '发送'}
        </button>
      </form>
    </div>
  );
}
