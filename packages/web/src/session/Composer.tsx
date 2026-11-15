// 输入框：普通 / btw 两种模式、草稿存在本机、历史回填、附图；空输入且会话在运行时按钮变成"停止"（发 Esc）。
// 发送要等电脑 ack；没发出去时把文字放回输入框。命令坞收进面板时，这里多一个 / 按钮打开它。
import { useEffect, useRef, useState } from 'react';
import type { SessionInfo } from '@ccremote/protocol';
import { composeCmd, type ComposeMode } from '../lib/commands.ts';
import { conn } from '../lib/conn.ts';
import { draftKey, kvDel, kvGet, kvSet, loadHistory, pushHistory } from '../lib/store.ts';
import { pathForPrompt, prepareImage, uploadImage } from '../lib/upload.ts';

const IconImage = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <circle cx="9" cy="10" r="1.8" />
    <path d="m4 18 5.5-5.5 4 4L16 14l4 4" />
  </svg>
);
const IconHistory = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" />
    <path d="M3 4v4.5h4.5" />
    <path d="M12 8v4.5l3 1.8" />
  </svg>
);

const IconSlash = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="18" height="18" rx="5" />
    <path d="m14.5 7-5 10" />
  </svg>
);

export function Composer({ session, onCommands, onTyping }: { session: SessionInfo; onCommands?: () => void; onTyping?: (typing: boolean) => void }) {
  const sid = session.sid;
  const alive = session.state !== 'exited';
  const [text, setText] = useState('');
  const [mode, setMode] = useState<ComposeMode>('prompt');
  const [note, setNote] = useState('');
  const [uploading, setUploading] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const history = useRef<{ list: string[]; i: number }>({ list: [], i: -1 });
  const saved = useRef<string | null>(null); // null：草稿还没读出来，先不写
  const btwHinted = useRef(false);

  useEffect(() => {
    let off = false;
    void kvGet<string>(draftKey(sid)).then((d) => {
      if (off) return;
      saved.current = d ?? '';
      if (d) {
        setText((t) => t || d);
        setNote('已恢复草稿');
      }
    });
    void loadHistory().then((list) => (history.current = { list, i: -1 }));
    return () => {
      off = true;
    };
  }, [sid]);

  // 草稿：停止输入 400 毫秒后保存
  useEffect(() => {
    if (saved.current === null || text === saved.current) return;
    const t = setTimeout(() => {
      saved.current = text;
      if (text) {
        void kvSet(draftKey(sid), text);
        setNote('草稿已保存');
      } else {
        void kvDel(draftKey(sid));
        setNote('');
      }
    }, 400);
    return () => clearTimeout(t);
  }, [text, sid]);

  // 高度跟着内容走，最多约 6 行。输入框占的位置固定在单行高度，多出来的行向上盖住按键行，
  // 终端高度不变——否则每打一行都会让 claude 整屏重画、画面闪动。
  const form = useRef<HTMLFormElement>(null);
  const [baseH, setBaseH] = useState(0);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
    if (el.scrollHeight < 40 && form.current) setBaseH(form.current.offsetHeight);
  }, [text]);

  const running = session.state === 'running';
  const empty = !text.trim();
  const stop = empty && running;

  const submit = () => {
    const cmd = composeCmd(text, mode);
    if (!cmd) {
      if (running) void conn.cmd({ kind: 'key', sid, key: 'Esc' }).catch((e: Error) => conn.notify('error', e.message));
      return;
    }
    const sent = text;
    void pushHistory(text.trim()).then((list) => (history.current = { list, i: -1 }));
    saved.current = '';
    setText('');
    setNote('发送中…');
    void kvDel(draftKey(sid));
    conn.cmd({ ...cmd, sid }).then(
      () => setNote((n) => (n === '发送中…' ? '已发送' : n)),
      (e: Error) => {
        // 没发出去：放回输入框（用户已经在打新的就不覆盖）
        setText((t) => t || sent);
        setNote('没有发出，已放回输入框');
        conn.notify('error', e.message);
      },
    );
    if (mode === 'btw' && !btwHinted.current) {
      btwHinted.current = true;
      conn.notify('info', '回答显示在终端的浮层里，看完按一次 Esc 关闭');
    }
  };

  const recall = () => {
    const h = history.current;
    if (!h.list.length) return conn.notify('info', '还没有发送过的提示词');
    h.i = (h.i + 1) % h.list.length;
    setText(h.list[h.i]!);
    setNote(`第 ${h.i + 1} 条历史（共 ${h.list.length} 条）`);
    ta.current?.focus();
  };

  const insert = (s: string) => {
    const el = ta.current;
    const at = el?.selectionStart ?? text.length;
    const before = text.slice(0, at);
    const after = text.slice(at);
    const pre = before && !/\s$/.test(before) ? ' ' : '';
    setText(`${before}${pre}${s} ${after.replace(/^\s+/, '')}`);
    el?.focus();
  };

  const onFiles = async (files: File[]) => {
    if (!files.length) return;
    setUploading(true);
    setNote('正在上传图片…');
    try {
      const paths: string[] = [];
      for (const f of files) paths.push(pathForPrompt(await uploadImage(sid, await prepareImage(f))));
      insert(paths.join(' '));
      setNote(paths.length > 1 ? `已插入 ${paths.length} 张图片的路径` : '已插入图片路径');
    } catch (e) {
      conn.notify('error', (e as Error).message);
      setNote('');
    } finally {
      setUploading(false);
    }
  };

  return (
    <form
      ref={form}
      className={`composer${mode === 'btw' ? ' btw' : ''}${baseH ? ' pinned' : ''}`}
      style={baseH ? { height: baseH } : undefined}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="box">
        <textarea
          ref={ta}
          rows={1}
          value={text}
          aria-label="提示词"
          placeholder={!alive ? '会话已结束' : mode === 'btw' ? '顺带问一句，不打断当前任务' : '发到当前终端'}
          disabled={!alive}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => onTyping?.(true)}
          onBlur={() => onTyping?.(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="tools">
          <div className="mode" role="group" aria-label="发送方式">
            <button type="button" aria-pressed={mode === 'prompt'} onClick={() => setMode('prompt')}>
              普通
            </button>
            <button type="button" aria-pressed={mode === 'btw'} onClick={() => setMode('btw')}>
              btw
            </button>
          </div>
          <button type="button" className="ic" aria-label="添加图片" disabled={!alive || uploading} onClick={() => file.current?.click()}>
            <IconImage />
          </button>
          <button type="button" className="ic" aria-label="填入之前发过的提示词" disabled={!alive} onClick={recall}>
            <IconHistory />
          </button>
          {onCommands && (
            <button type="button" className="ic" aria-label="命令" disabled={!alive} onClick={onCommands}>
              <IconSlash />
            </button>
          )}
          <span className="draft" aria-live="polite">
            {note}
          </span>
          <button type="submit" className={`send${stop ? ' stop' : ''}`} disabled={!alive || uploading || (empty && !running)} aria-label={stop ? '停止当前任务（Esc）' : undefined}>
            {stop ? '停止' : mode === 'btw' ? '插一句' : '发送'}
          </button>
        </div>
      </div>
      <input
        ref={file}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const list = [...(e.target.files ?? [])];
          e.target.value = '';
          void onFiles(list);
        }}
      />
    </form>
  );
}
