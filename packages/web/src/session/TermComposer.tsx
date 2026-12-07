// 原始终端模式专属紧凑深色控制栏：
// - 默认仅保留单行紧凑输入栏，把侧边入口与终端快捷键收进左侧图标按钮，最大化终端可视区域；
// - 仅在 Codex 实际打开侧边分屏时才在上方展示紧凑焦点切换/收起/关闭条；
// - 终端快捷键排默认收起，点击键盘图标（或处于审批确认态）时独立展开，避免突然弹出遮挡。
import { useEffect, useRef, useState } from 'react';
import type { NamedKey, SessionInfo, SideChatState } from '@ccremote/protocol';
import { KEY_BUTTONS, buttonId, useButtonPrefs } from '../lib/buttons.ts';
import { composeCmd } from '../lib/commands.ts';
import { conn } from '../lib/conn.ts';
import { pathForPrompt, uploadAttachment } from '../lib/upload.ts';
import { useViewPrefs } from '../lib/viewPrefs.ts';
import {
  IconChat,
  IconKeyboard,
  IconPaperclip,
  IconSend,
  IconShield,
  IconStop,
} from '../ui/Icons.tsx';

export function TermComposer({
  session,
  side,
  choosing,
  onCommands,
  onSlashSent,
  onTyping,
}: {
  session: SessionInfo;
  side: SideChatState | undefined;
  choosing: boolean;
  onCommands?: () => void;
  onSlashSent?: (value: string) => void;
  onTyping?: (on: boolean) => void;
}) {
  const [text, setText] = useState('');
  const [uploading, setUploading] = useState(false);
  const [keysPinned, setKeysPinned] = useState<boolean | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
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

  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(84, el.scrollHeight)}px`;
  }, [text]);

  const sendKey = (k: NamedKey) => conn.send('cmd', { kind: 'key', sid, key: k });

  const uploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (!list.length || !alive) return;
    setUploading(true);
    const paths: string[] = [];
    for (const f of list) {
      try {
        const up = await uploadAttachment(sid, f);
        paths.push(pathForPrompt(up.path));
      } catch (e) {
        conn.notify('error', `${f.name}：${(e as Error).message}`);
      }
    }
    setUploading(false);
    if (paths.length) {
      setText((cur) => (cur ? `${cur.replace(/\s+$/, '')} ${paths.join(' ')} ` : `${paths.join(' ')} `));
      ta.current?.focus();
    }
  };

  const stop = !text.trim() && (session.state === 'running' || session.state === 'needs_confirm') && !(isCodex && sideOpen && sideFocus === 'side');

  const submit = () => {
    if (!alive) return;
    if (stop) {
      sendKey('Esc');
      return;
    }
    const cmd = composeCmd(text, 'prompt', session.agent);
    if (!cmd) return;
    const saved = text;
    setText('');
    const payload = cmd.kind === 'paste' ? { ...cmd, sid, target: 'focused' as const } : { ...cmd, sid };
    void conn
      .cmd(payload)
      .then(() => {
        if (cmd.kind === 'slash') onSlashSent?.(cmd.value);
      })
      .catch((e: Error) => {
        setText(saved);
        conn.notify('error', e.message);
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

  return (
    <div className="k-term-dock">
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

      {/* 按需展开的终端快捷键排（独立成行，不与侧边按钮混排） */}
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

      {/* 默认单行紧凑终端输入条：侧边入口与快捷键开关均收进紧凑圆形图标按钮 */}
      <form
        className="k-term-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input
          ref={file}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) void uploadFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className="k-term-ic"
          aria-label="添加文件或图片"
          title="上传文件并插入路径"
          disabled={!alive || uploading}
          onClick={() => file.current?.click()}
        >
          <IconPaperclip size={14} />
        </button>
        {onCommands && (
          <button
            type="button"
            className="k-term-ic"
            aria-label="权限与命令"
            title="模型、思考深度与斜杠命令"
            disabled={!alive}
            onClick={onCommands}
          >
            <IconShield size={14} />
          </button>
        )}
        <button
          type="button"
          className={`k-term-ic${sideOpen ? ' active' : ''}`}
          aria-label={
            isCodex
              ? sideOpen
                ? '切换侧边焦点'
                : '侧边对话'
              : sideOpen
                ? '关闭临时浮层（Esc）'
                : '临时提问'
          }
          title={
            isCodex
              ? sideOpen
                ? '点击切换主对话 / 侧边焦点'
                : '打开 Codex 侧边对话（/side）'
              : sideOpen
                ? '关闭 Claude 临时浮层（Esc）'
                : '发起 Claude 临时提问（/btw）'
          }
          disabled={!alive}
          onClick={onSideIconClick}
        >
          <IconChat size={14} />
        </button>
        {!!keys.length && (
          <button
            type="button"
            className={`k-term-ic${showKeys ? ' active' : ''}`}
            aria-label="终端快捷键"
            aria-pressed={showKeys}
            title={showKeys ? '收起快捷键排' : '展开终端快捷键（Esc / Tab / 方向键等）'}
            disabled={!alive}
            onClick={() => setKeysPinned((cur) => !(cur !== null ? cur : autoShowKeys))}
          >
            <IconKeyboard size={14} />
          </button>
        )}
        <div className="k-term-input-box">
          {isCodex && sideOpen && (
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
          )}
          <textarea
            ref={ta}
            rows={1}
            value={text}
            disabled={!alive}
            aria-label="提示词"
            placeholder={placeholder}
            onChange={(e) => setText(e.target.value)}
            onFocus={() => onTyping?.(true)}
            onBlur={() => onTyping?.(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
        </div>
        <button
          type="submit"
          className={`k-term-send${stop ? ' stop' : ''}`}
          aria-label={stop ? '停止当前任务（Esc）' : '发送'}
          disabled={!alive || (!stop && !text.trim())}
        >
          {stop ? <IconStop size={13} /> : <IconSend size={14} />}
        </button>
      </form>
    </div>
  );
}
