// 方案 A 独立悬浮可折叠侧边对话面板：
// - Claude Code：单次临时旁路问答（底层 /btw），实时流式 Markdown 展示回答，答完自动收起终端浮层且保留面板记录；
// - Codex CLI：可持续多轮官方侧边会话（底层 /side + Ctrl+X 焦点/收起/关闭控制），支持持续追问与随时折叠回主对话。
import { memo, useEffect, useRef, useState } from 'react';
import type { SessionInfo, SideChatState, SideMessage } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import {
  IconChat,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconSend,
  IconX,
} from '../ui/Icons.tsx';
import { MarkdownView } from './MarkdownView.tsx';
import { TurnDots } from './TurnDots.tsx';

function SideAssistantItem({ msg }: { msg: SideMessage }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (!msg.text) return;
    try {
      await navigator.clipboard.writeText(msg.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      conn.notify('warn', '无法访问剪贴板，请长按文字复制');
    }
  };

  return (
    <div className={`k-side-asst${msg.streaming ? ' is-streaming' : ''}`}>
      {msg.text ? (
        <MarkdownView text={msg.text} streaming={!!msg.streaming} className="md-side" />
      ) : (
        <div className="k-side-loading" role="status" aria-live="polite">
          <TurnDots phase="thinking" />
          <span>正在回复…</span>
        </div>
      )}
      {!msg.streaming && msg.text && (
        <div className="k-side-asst-foot">
          <button type="button" className="th-copy-btn" aria-label="复制侧边回复" onClick={() => void copy()}>
            {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
          </button>
        </div>
      )}
    </div>
  );
}

export const SideChatPanel = memo(function SideChatPanel({
  session,
  side,
  visible,
  expanded,
  onExpanded,
  onDismiss,
}: {
  session: SessionInfo;
  side: SideChatState | undefined;
  visible: boolean;
  expanded: boolean;
  onExpanded: (open: boolean) => void;
  onDismiss: () => void;
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const isCodex = session.agent === 'codex';
  const alive = session.state !== 'exited';
  const messages = side?.messages ?? [];
  const busy = !!side?.busy;
  const isOpen = !!side?.open;
  const focus = side?.focus ?? 'main';
  const isSplit = !!side?.split;

  const lastMsg = messages[messages.length - 1];
  const lastLen = lastMsg?.text.length ?? 0;

  useEffect(() => {
    const el = listRef.current;
    if (el && expanded) el.scrollTop = el.scrollHeight;
  }, [expanded, messages.length, lastLen, busy]);

  const prevText = useRef('');
  const prevHeight = useRef(0);
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    const prev = prevText.current;
    prevText.current = text;
    if (!text) {
      if (prevHeight.current !== 0) {
        el.style.height = '';
        prevHeight.current = 0;
      }
      return;
    }
    const mayShrink = text.length < prev.length || !text.startsWith(prev);
    if (!mayShrink && prevHeight.current >= 96) return;
    if (!mayShrink) {
      const h = Math.min(96, el.scrollHeight);
      if (h > el.clientHeight) {
        el.style.height = `${h}px`;
        prevHeight.current = h;
      }
      return;
    }
    el.style.height = 'auto';
    const h = Math.min(96, el.scrollHeight);
    el.style.height = `${h}px`;
    prevHeight.current = h;
  }, [text, expanded]);

  if (!visible) return null;

  const submit = async () => {
    const clean = text.trim();
    if (!clean || !alive || sending) return;
    setText('');
    setSending(true);
    try {
      await conn.sideAsk(session.sid, clean);
    } catch (e) {
      setText(clean);
      conn.notify('error', (e as Error).message);
    } finally {
      setSending(false);
    }
  };

  const closeSide = async (hard = false) => {
    try {
      await conn.sideClose(session.sid, hard);
    } catch (e) {
      conn.notify('error', (e as Error).message);
    }
  };

  const clearSide = async () => {
    try {
      await conn.sideClear(session.sid);
    } catch (e) {
      conn.notify('error', (e as Error).message);
    }
  };

  const previewText = (() => {
    if (busy) return '正在回复…';
    for (let i = messages.length - 1; i >= 0; i--) {
      const t = messages[i]!.text.trim();
      if (t) return t.replace(/\s+/g, ' ');
    }
    return isCodex ? (isOpen ? '点击展开继续侧边对话' : '点击开启多轮侧边会话') : '点击发起临时旁路提问';
  })();

  // 折叠态：单行极简悬浮胶囊，不遮挡主对话流
  if (!expanded) {
    return (
      <div className="k-side-wrap">
        <div className="k-side-pill" role="region" aria-label="侧边对话（已收起）">
          <button type="button" className="k-side-pill-main" onClick={() => onExpanded(true)}>
            <IconChat size={14} />
            <b className="k-side-pill-title">侧边对话</b>
            {isCodex ? (
              <span className={`k-side-badge${isOpen ? ' live' : ''}`}>
                {isOpen && <i className="k-side-dot" aria-hidden="true" />}
                {isOpen ? (focus === 'side' ? '进行中 · 侧边' : '进行中') : '持续'}
              </span>
            ) : (
              <span className="k-side-badge">临时</span>
            )}
            <span className="k-side-pill-preview truncate">{previewText}</span>
          </button>
          <div className="k-side-pill-acts">
            <button type="button" className="k-side-ic" aria-label="展开侧边对话" onClick={() => onExpanded(true)}>
              <IconChevronDown size={14} />
            </button>
            <button
              type="button"
              className="k-side-ic"
              aria-label="关闭侧边对话面板"
              onClick={() => {
                if (!isCodex && isOpen) void closeSide(false);
                onDismiss();
              }}
            >
              <IconX size={13} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="k-side-wrap">
      <section className="k-side-card" role="region" aria-label="侧边对话">
        <header className="k-side-head">
          <div className="k-side-head-left">
            <IconChat size={15} />
            <b>侧边对话</b>
            {isCodex ? (
              <span className={`k-side-badge${isOpen ? ' live' : ''}`}>
                {isOpen && <i className="k-side-dot" aria-hidden="true" />}
                {isOpen ? '持续会话' : '多轮'}
              </span>
            ) : (
              <span className="k-side-badge">临时</span>
            )}
          </div>
          <div className="k-side-head-acts">
            {isCodex && isOpen && isSplit && (
              <button
                type="button"
                className="k-side-txt-btn"
                title="隐藏右侧侧边栏并保留记录，随时可再展开"
                onClick={() => void closeSide(false)}
              >
                隐藏侧栏
              </button>
            )}
            {isCodex && isOpen && (
              <button
                type="button"
                className="k-side-txt-btn"
                title={isSplit ? '关闭当前侧边标签页并返回主对话' : '退出侧边会话并返回主对话'}
                onClick={() => void closeSide(isSplit)}
              >
                {isSplit ? '结束会话' : '返回主对话'}
              </button>
            )}
            {!isCodex && isOpen && (
              <button type="button" className="k-side-txt-btn" onClick={() => void closeSide(false)}>
                关浮层
              </button>
            )}
            {messages.length > 0 && !busy && (
              <button type="button" className="k-side-txt-btn" onClick={() => void clearSide()}>
                清空
              </button>
            )}
            <button type="button" className="k-side-ic" aria-label="收起侧边对话" title="收起" onClick={() => onExpanded(false)}>
              <IconChevronDown size={14} />
            </button>
            <button
              type="button"
              className="k-side-ic"
              aria-label="关闭侧边对话面板"
              title="关闭面板"
              onClick={() => {
                if (!isCodex && isOpen) void closeSide(false);
                onDismiss();
              }}
            >
              <IconX size={13} />
            </button>
          </div>
        </header>

        <div className="k-side-body" ref={listRef}>
          {messages.length === 0 ? (
            <p className="k-side-empty">
              {isCodex
                ? '基于当前主会话上下文开启独立侧边对话，支持连续多轮追问，不会污染主线历史。'
                : '临时旁路提问不会写入主对话历史，也不打断当前任务；回答完成后自动释放主输入框。'}
            </p>
          ) : (
            messages.map((m) =>
              m.role === 'user' ? (
                <div key={m.id} className="k-side-user-row">
                  <div className="k-side-user-bubble">{m.text}</div>
                </div>
              ) : (
                <SideAssistantItem key={m.id} msg={m} />
              ),
            )
          )}
        </div>

        <form
          className="k-side-input-row"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <textarea
            ref={taRef}
            rows={1}
            value={text}
            disabled={!alive}
            aria-label="侧边对话输入"
            placeholder={
              !alive
                ? '会话已结束'
                : isCodex
                  ? isOpen
                    ? '在侧边会话中继续追问…'
                    : '输入问题开启侧边对话…'
                  : '临时问一句，不打断当前任务…'
            }
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          <button
            type="submit"
            className="k-side-send"
            aria-label="发送侧边消息"
            disabled={!alive || sending || !text.trim()}
          >
            <IconSend size={15} />
          </button>
        </form>
      </section>
    </div>
  );
});
