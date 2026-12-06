// Kettu 风格底部一体化输入卡片：单行清爽工具栏（+ 工具气泡、/ 命令、同行模型胶囊、发送/停止），草稿与模式提示收在输入框顶部轻条。
import { useEffect, useRef, useState } from 'react';
import type { SessionInfo } from '@ccremote/protocol';
import { composeCmd, type ComposeMode } from '../lib/commands.ts';
import { conn } from '../lib/conn.ts';
import { draftKey, kvDel, kvGet, kvSet, loadHistory, pushHistory } from '../lib/store.ts';
import { pathForPrompt, prepareImage, uploadImage } from '../lib/upload.ts';
import { AgentMark, IconChevronDown, IconHistory, IconImage, IconPlus, IconSend, IconSlash, IconStop, IconX } from '../ui/Icons.tsx';

const shortModel = (m: string | null) => (m ? m.replace(/^claude-/, '').replace(/\[1m\]$/i, ' 1M') : '');

export function Composer({
  session,
  onCommands,
  onOpenModel,
  onTyping,
  replyForDeny,
  onCancelDenyReply,
  waitingAnswer,
}: {
  session: SessionInfo;
  onCommands?: () => void;
  onOpenModel?: () => void;
  onTyping?: (typing: boolean) => void;
  replyForDeny?: boolean;
  onCancelDenyReply?: () => void;
  waitingAnswer?: boolean;
}) {
  const sid = session.sid;
  const alive = session.state !== 'exited';
  const [text, setText] = useState('');
  const [mode, setMode] = useState<ComposeMode>('prompt');
  const [note, setNote] = useState('');
  const [uploading, setUploading] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const history = useRef<{ list: string[]; i: number }>({ list: [], i: -1 });
  const saved = useRef<string | null>(null);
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

  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [text]);

  useEffect(() => {
    if (replyForDeny) {
      setToolsOpen(false);
      ta.current?.focus();
    }
  }, [replyForDeny]);

  useEffect(() => {
    if (!toolsOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setToolsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setToolsOpen(false);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [toolsOpen]);

  const running = session.state === 'running';
  const empty = !text.trim();
  const stop = empty && running && !replyForDeny;

  const submit = () => {
    setToolsOpen(false);
    if (replyForDeny) {
      const reply = text.trim();
      if (!reply) return;
      const sent = text;
      saved.current = '';
      setText('');
      setNote('正在发送回复…');
      void kvDel(draftKey(sid));
      conn.approve(sid, 'deny', reply).then(
        () => {
          setNote('');
          onCancelDenyReply?.();
        },
        (e: Error) => {
          setText((t) => t || sent);
          setNote('没有发出，已放回输入框');
          conn.notify('error', e.message);
        },
      );
      return;
    }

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
      () => {
        setNote((n) => (n === '发送中…' ? '已发送' : n));
        window.setTimeout(() => setNote((n) => (n === '已发送' ? '' : n)), 1800);
      },
      (e: Error) => {
        setText((t) => t || sent);
        setNote('没有发出，已放回输入框');
        conn.notify('error', e.message);
      },
    );
    if (mode === 'btw' && !btwHinted.current) {
      btwHinted.current = true;
      conn.notify('info', 'btw 回答显示在终端浮层里，如需查看可从右上角切到终端，按 Esc 关闭');
    }
  };

  const recall = () => {
    const h = history.current;
    if (!h.list.length) {
      setToolsOpen(false);
      return conn.notify('info', '还没有发送过的提示词');
    }
    h.i = (h.i + 1) % h.list.length;
    setText(h.list[h.i]!);
    setNote(`第 ${h.i + 1} 条历史（共 ${h.list.length} 条）`);
    setToolsOpen(false);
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

  const modelName = shortModel(session.model) || session.profile;
  const showTopStrip = !!replyForDeny || mode === 'btw' || !!note;

  const placeholder = !alive
    ? '会话已结束'
    : replyForDeny
      ? '告诉 Agent 应该怎么改，发送后会拒绝当前审批…'
      : waitingAnswer
        ? '请在上方卡片回答，或直接输入补充内容…'
        : mode === 'btw'
          ? '顺带问一句，不打断当前任务…'
          : '给 Agent 发消息…';

  return (
    <form
      className={`composer k-composer${mode === 'btw' ? ' btw' : ''}${replyForDeny ? ' deny-reply' : ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="box" ref={boxRef}>
        {toolsOpen && (
          <div className="k-attach-menu" role="menu" aria-label="输入工具">
            <button
              type="button"
              role="menuitem"
              className="k-attach-item"
              disabled={!alive || uploading}
              onClick={() => {
                setToolsOpen(false);
                file.current?.click();
              }}
            >
              <IconImage size={16} />
              <span>上传图片</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="k-attach-item"
              aria-label="填入之前发过的提示词"
              disabled={!alive}
              onClick={recall}
            >
              <IconHistory size={16} />
              <span>历史提示词</span>
            </button>
            <button
              type="button"
              role="menuitemcheckbox"
              className={`k-attach-item${mode === 'btw' ? ' active' : ''}`}
              aria-label="btw"
              aria-checked={mode === 'btw'}
              disabled={!alive || !!replyForDeny}
              onClick={() => {
                setMode((m) => (m === 'btw' ? 'prompt' : 'btw'));
                setToolsOpen(false);
                ta.current?.focus();
              }}
            >
              <span className="k-attach-badge">btw</span>
              <span>顺带问一句</span>
            </button>
          </div>
        )}

        {showTopStrip && (
          <div className="composer-top-strip">
            {replyForDeny ? (
              <div className="deny-banner">
                <span>拒绝当前操作并改为回复</span>
                <button type="button" className="deny-banner-close" onClick={onCancelDenyReply} aria-label="返回审批按钮">
                  <IconX size={13} />
                  返回审批
                </button>
              </div>
            ) : mode === 'btw' ? (
              <span className="btw-chip">
                <span>btw · 顺带问一句</span>
                <button type="button" className="btw-chip-close" aria-label="退出 btw 模式" onClick={() => setMode('prompt')}>
                  <IconX size={12} />
                </button>
              </span>
            ) : (
              <span />
            )}
            {note && (
              <span className="draft" aria-live="polite">
                {note}
              </span>
            )}
          </div>
        )}

        <textarea
          ref={ta}
          rows={1}
          value={text}
          aria-label="提示词"
          placeholder={placeholder}
          disabled={!alive}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => {
            setToolsOpen(false);
            onTyping?.(true);
          }}
          onBlur={() => onTyping?.(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit();
            }
          }}
        />

        <div className="k-composer-bar">
          <div className="k-composer-left">
            <button
              type="button"
              className={`ic k-plus-btn${toolsOpen ? ' open' : ''}`}
              aria-label="更多输入工具"
              aria-expanded={toolsOpen}
              aria-haspopup="menu"
              disabled={!alive}
              onClick={() => setToolsOpen((v) => !v)}
            >
              <IconPlus size={17} />
            </button>
            {onCommands && (
              <button
                type="button"
                className="ic"
                aria-label="命令"
                disabled={!alive}
                onClick={() => {
                  setToolsOpen(false);
                  onCommands();
                }}
              >
                <IconSlash size={16} />
              </button>
            )}
            {onOpenModel && (
              <button
                type="button"
                className="model-chip"
                disabled={!alive}
                onClick={() => {
                  setToolsOpen(false);
                  onOpenModel();
                }}
                aria-label="切换模型或推理强度"
                title={session.effort ? `${modelName} · ${session.effort}` : modelName}
              >
                <AgentMark agent={session.agent} size={13} />
                <span className="model-name truncate">{modelName}</span>
                {session.effort && <span className="model-effort">{session.effort}</span>}
                <IconChevronDown size={12} />
              </button>
            )}
          </div>

          <button
            type="submit"
            className={`send-round${stop ? ' stop' : ''}`}
            disabled={!alive || uploading || (empty && !running)}
            aria-label={stop ? '停止当前任务（Esc）' : replyForDeny ? '拒绝并发送' : mode === 'btw' ? '插一句' : '发送'}
          >
            {stop ? <IconStop size={13} /> : <IconSend size={15} />}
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
