// 终端输入沿用当前焦点，更多工具里切换侧边、命令与快捷键排。
import { useEffect, useRef, useState } from 'react';
import type { NamedKey, SessionInfo, SideChatState } from '@ccremote/protocol';
import { KEY_BUTTONS, buttonId, useButtonPrefs } from '../lib/buttons.ts';
import { composeCmd } from '../lib/commands.ts';
import { useInputDraft } from './InputDraft.tsx';
import { conn } from '../lib/conn.ts';
import { usePromptAttachments } from './PromptAttachments.tsx';
import { useViewPrefs } from '../lib/viewPrefs.ts';
import {
  IconChat,
  IconKeyboard,
  IconPaperclip,
  IconPlus,
  IconSend,
  IconShield,
  IconStop,
} from '../ui/Icons.tsx';

export function TermComposer({
  session,
  editing,
  side,
  choosing,
  onCommands,
  onSlashSent,
  onTyping,
}: {
  session: SessionInfo;
  editing: boolean;
  side: SideChatState | undefined;
  choosing: boolean;
  onCommands?: () => void;
  onSlashSent?: (value: string) => void;
  onTyping?: (on: boolean) => void;
}) {
  const { text, setText, submitText, canSend, status, composing, composition } = useInputDraft(session, 'term');
  const [keysPinned, setKeysPinned] = useState<boolean | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const { uploading, uploadFiles, chooseFiles, clearAttachments, tray, note } = usePromptAttachments(session.sid, ta, setText);
  const view = useViewPrefs();
  const prefs = useButtonPrefs();

  const sid = session.sid;
  const isCodex = session.agent === 'codex';
  const alive = session.state !== 'exited';
  const sideOpen = !!side?.open;
  const sideFocus = side?.focus ?? 'main';
  const sideSplit = !!side?.split;
  const keys = KEY_BUTTONS.filter((k) => !prefs.hidden.includes(buttonId.key(k.key)));
  const autoShowKeys = view.keys === 'always' || (view.keys === 'auto' && session.state === 'needs_confirm' && choosing);
  const showKeys = !!keys.length && (keysPinned !== null ? keysPinned : autoShowKeys);

  const prevText = useRef('');
  const prevHeight = useRef(0);
  useEffect(() => {
    const el = ta.current;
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
    if (!mayShrink) {
      if (prevHeight.current >= 84) return;
      const h = Math.min(84, el.scrollHeight);
      if (h > el.clientHeight) {
        el.style.height = `${h}px`;
        prevHeight.current = h;
      }
      return;
    }
    el.style.height = 'auto';
    const h = Math.min(84, el.scrollHeight);
    el.style.height = `${h}px`;
    prevHeight.current = h;
  }, [text]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (dockRef.current && !dockRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const sendKey = (key: NamedKey) => void conn.request('cmd', { kind: 'key', sid, key }, 8000).catch((err: Error) => conn.notify('error', err.message));

  const stop = !editing && !text.trim() && (session.state === 'running' || session.state === 'needs_confirm') && !(isCodex && sideOpen && sideFocus === 'side');

  const submit = () => {
    if (!alive || uploading || composing.current || !conn.ready(sid) || (!stop && !canSend)) return;
    if (editing) {
      clearAttachments();
      if (text) void submitText(() => conn.cmd({ sid, kind: 'paste', target: 'focused', value: text, submit: false }));
      return;
    }
    if (stop) {
      sendKey('Esc');
      return;
    }
    const cmd = composeCmd(text, 'prompt', session.agent);
    if (!cmd) return;
    clearAttachments();
    const payload = cmd.kind === 'paste' ? { ...cmd, sid, target: 'focused' as const } : { ...cmd, sid };
    void submitText(() => conn.cmd(payload)).then((sent) => {
      if (sent && cmd.kind === 'slash') onSlashSent?.(cmd.value);
    });
  };

  const onSideIconClick = () => {
    if (!alive) return;
    if (isCodex) {
      if (!sideOpen) {
        void conn.sideOpen(sid).catch((e: Error) => conn.notify('error', e.message));
      } else {
        void conn
          .sideFocus(sid, sideFocus === 'side' ? 'main' : 'side')
          .catch((e: Error) => conn.notify('error', e.message));
      }
      return;
    }
    if (sideOpen) {
      void conn.sideClose(sid, false).catch((e: Error) => conn.notify('error', e.message));
    } else {
      setText((cur) => (cur.startsWith('/btw ') ? cur : `/btw ${cur}`));
      ta.current?.focus();
    }
  };

  const placeholder = !alive
    ? '会话已结束'
    : isCodex && sideOpen
      ? sideFocus === 'side'
        ? '发往右侧侧边对话…'
        : '发往左侧主对话…'
      : '输入终端内容或 /命令…';

  const sideLabel = isCodex
    ? sideOpen
      ? '切换侧边焦点'
      : '侧边对话'
    : sideOpen
      ? '关闭临时浮层'
      : '临时提问';
  const sideDesc = isCodex
    ? sideOpen
      ? `当前发往${sideFocus === 'side' ? '侧边' : '主对话'}，点击切换`
      : '打开 Codex 侧边对话（/side）'
    : sideOpen
      ? '发送 Esc 关闭 Claude 临时浮层'
      : '发起 Claude 临时提问（/btw）';

  return (
    <div ref={dockRef} className="k-term-dock">
      {status}
      {tray}
      {note && <div className="input-feedback" aria-live="polite">{note}</div>}
      {/* 仅在 Codex 侧边分屏实际打开时显示极紧凑的焦点/收起/关闭控制条 */}
      {isCodex && sideOpen && (
        <div className="k-term-strip" role="group" aria-label="终端侧边对话控制">
          <div className="k-term-focus-seg" role="group" aria-label="切换终端窗格焦点">
            <button
              type="button"
              className={`k-term-chip${sideFocus === 'main' ? ' active' : ''}`}
              aria-pressed={sideFocus === 'main'}
              disabled={!alive}
              title="切换到左侧主对话（Ctrl+X c）"
              onClick={() => void conn.sideFocus(sid, 'main').catch((e: Error) => conn.notify('error', e.message))}
            >
              主对话
            </button>
            <button
              type="button"
              className={`k-term-chip${sideFocus === 'side' ? ' active' : ''}`}
              aria-pressed={sideFocus === 'side'}
              disabled={!alive}
              title="切换到右侧侧边对话（Ctrl+X s）"
              onClick={() => void conn.sideFocus(sid, 'side').catch((e: Error) => conn.notify('error', e.message))}
            >
              侧边
            </button>
          </div>
          <button
            type="button"
            className="k-term-chip subtle"
            disabled={!alive}
            title={sideSplit ? '隐藏侧边栏（Ctrl+X -）' : '返回主对话（Ctrl+C）'}
            onClick={() => void conn.sideClose(sid, false).catch((e: Error) => conn.notify('error', e.message))}
          >
            {sideSplit ? '收起侧栏' : '退回主线'}
          </button>
          {sideSplit && (
            <button
              type="button"
              className="k-term-chip subtle danger"
              disabled={!alive}
              title="关闭侧边标签页（Ctrl+X w）"
              onClick={() => void conn.sideClose(sid, true).catch((e: Error) => conn.notify('error', e.message))}
            >
              关侧边
            </button>
          )}
        </div>
      )}

      {/* 按需展开的终端快捷键排 */}
      {showKeys && (
        <div className="k-term-keys-row">
          <div className="keys k-term-keys" aria-label="按键">
            {keys.map((k) => (
              <button key={k.key} type="button" className={`key ${k.cls ?? ''}`} disabled={!alive} title={k.hint} onClick={() => sendKey(k.key)}>
                {k.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {menuOpen && (
        <div className="k-term-pop" role="menu" aria-label="终端工具">
          {onCommands && (
            <button type="button" role="menuitem" className="k-term-menu-item" onClick={() => {
              setMenuOpen(false);
              onCommands();
            }}>
              <IconShield size={15} />
              <span className="k-term-menu-text">
                <b>权限与快捷命令</b>
                <span>模型、思考深度与斜杠命令</span>
              </span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={`k-term-menu-item${sideOpen ? ' active' : ''}`}
            disabled={!alive}
            onClick={() => {
              setMenuOpen(false);
              onSideIconClick();
            }}
          >
            <IconChat size={15} />
            <span className="k-term-menu-text">
              <b>{sideLabel}</b>
              <span>{sideDesc}</span>
            </span>
            {sideOpen && <span className="k-term-menu-badge">已开</span>}
          </button>
          {!!keys.length && (
            <button
              type="button"
              role="menuitem"
              className={`k-term-menu-item${showKeys ? ' active' : ''}`}
              disabled={!alive}
              onClick={() => {
                setKeysPinned((cur) => !(cur !== null ? cur : autoShowKeys));
                setMenuOpen(false);
              }}
            >
              <IconKeyboard size={15} />
              <span className="k-term-menu-text">
                <b>终端快捷键</b>
                <span>{showKeys ? '点击收起底部按键排' : '展开 Esc / Tab / 方向键等'}</span>
              </span>
              <span className="k-term-menu-badge">{showKeys ? '已展开' : '收起'}</span>
            </button>
          )}
        </div>
      )}

      <form
        className="k-term-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <button type="button" className="k-term-ic" aria-label="添加附件" disabled={!alive || uploading} onClick={chooseFiles}>
          <IconPaperclip size={17} />
        </button>
        <div className="k-term-input-box">
          {isCodex && sideOpen ? (
            <button
              type="button"
              className={`k-term-target-tag${sideFocus === 'side' ? ' side' : ''}`}
              aria-label={sideFocus === 'side' ? '当前发往侧边，点击切换主对话' : '当前发往主对话，点击切换侧边'}
              title="点击切换主对话 / 侧边对话焦点"
              onClick={() =>
                void conn
                  .sideFocus(sid, sideFocus === 'side' ? 'main' : 'side')
                  .catch((e: Error) => conn.notify('error', e.message))
              }
            >
              {sideFocus === 'side' ? '侧边' : '主'}
            </button>
          ) : (
            <span className="k-term-prompt" aria-hidden="true">›</span>
          )}
          <textarea
            ref={ta}
            rows={1}
            value={text}
            disabled={!alive}
            aria-label="提示词"
            placeholder={editing ? '追加文字，回车后提交' : placeholder}
            {...composition}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                void uploadFiles(Array.from(e.clipboardData.files));
              }
            }}
            onFocus={() => {
              setMenuOpen(false);
              onTyping?.(true);
            }}
            onBlur={() => {
              composing.current = false;
              onTyping?.(false);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || composing.current) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
          />
        </div>
        <button
          type="button"
          className={`k-term-ic${menuOpen ? ' open' : ''}${sideOpen || showKeys ? ' has-active' : ''}`}
          aria-label="更多终端工具"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          title="权限、侧边对话与终端快捷键"
          disabled={!alive}
          onClick={() => setMenuOpen((o) => !o)}
        >
          <IconPlus size={15} />
        </button>
        <button
          type="submit"
          className={`k-term-send${stop ? ' stop' : ''}`}
          aria-label={editing ? '追加文字' : stop ? '停止当前任务（Esc）' : '发送'}
          disabled={!alive || uploading || !conn.ready(sid) || (!stop && (!text.trim() || !canSend))}
        >
          {stop ? <IconStop size={12} /> : <IconSend size={14} />}
        </button>
      </form>
    </div>
  );
}
