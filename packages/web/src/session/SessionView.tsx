// Kettu 同款会话详情页：默认结构化对话流（Markdown、工具时间线、Diff 审批卡、多步提问卡）+ 可随时从菜单切到原始终端兜底。
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import type { LimitInfo, LimitStrategy, PendingPrompt, SessionInfo } from '@ccremote/protocol';
import { conn, useConn } from '../lib/conn.ts';
import { STATE_LABEL } from '../lib/labels.ts';
import { limitPlanText } from '../lib/limit.ts';
import { clock, hms, useNow } from '../lib/time.ts';
import { setViewPrefs, useViewPrefs, type DockMode, type KeysMode, type SessionViewMode } from '../lib/viewPrefs.ts';
import { ButtonsEditor } from '../settings/ButtonsEditor.tsx';
import { IconBack, IconChat, IconMore, IconTerminal } from '../ui/Icons.tsx';
import { Sheet } from '../ui/Sheet.tsx';
import { ApprovalDock } from './ApprovalDock.tsx';
import { Composer } from './Composer.tsx';
import { Dock } from './Dock.tsx';
import { ThreadView } from './ThreadView.tsx';

const TerminalPane = lazy(() => import('./TerminalPane.tsx').then((m) => ({ default: m.TerminalPane })));

const TYPING_RELEASE_MS = 200;

function folderName(cwd: string): string {
  const clean = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || cwd;
}

export function SessionView({ session }: { session: SessionInfo }) {
  const st = useConn();
  const now = useNow();
  const view = useViewPrefs();
  const [viewMode, setViewMode] = useState<SessionViewMode>(view.defaultView);
  const [menu, setMenu] = useState(false);
  const [panel, setPanel] = useState(false);
  const [typing, setTyping] = useState(false);
  const [replyForDeny, setReplyForDeny] = useState(false);

  const sid = session.sid;
  const items = st.threads[sid] ?? [];

  // 始终订阅结构化对话流；仅在切到原始终端时才在 TerminalPane 挂载 xterm 并订阅终端字节流
  useEffect(() => conn.attachThread(sid), [sid]);

  // 审批结束后自动退出"改为回复"态
  useEffect(() => {
    if (session.state !== 'needs_confirm') setReplyForDeny(false);
  }, [session.state, session.pending?.id]);

  const typingTimer = useRef<number | undefined>(undefined);
  const onTyping = (on: boolean) => {
    clearTimeout(typingTimer.current);
    if (on) setTyping(true);
    else typingTimer.current = window.setTimeout(() => setTyping(false), TYPING_RELEASE_MS);
  };

  const fallbackApproval: Extract<PendingPrompt, { kind: 'approval' }> | null =
    !session.pending && session.state === 'needs_confirm'
      ? {
          kind: 'approval',
          id: 'fallback-apr',
          tool: 'Permission',
          title: `${session.agent === 'codex' ? 'Codex' : 'Claude Code'} 等待确认`,
          detail: session.activity ?? '请确认是否允许继续执行',
          allowAlways: session.agent === 'claude',
          createdAt: session.lastEventAt,
        }
      : null;

  const activeApproval = session.pending?.kind === 'approval' ? session.pending : fallbackApproval;
  const showApprovalDock = viewMode === 'thread' && !!activeApproval && !replyForDeny && session.state !== 'exited';

  const dir = folderName(session.cwd);
  const subtitleParts = [dir !== session.title ? dir : null, session.branch || session.profile].filter(Boolean);

  return (
    <div className="session k-session">
      <header className="bar-top k-session-bar">
        <a className="k-circle-btn back" href="#/" aria-label="返回会话列表">
          <IconBack size={19} />
        </a>
        <div className="title">
          <b>{session.title}</b>
          <span className="sub">
            <span className={`st st-${session.state}`}>{STATE_LABEL[session.state]}</span>
            {session.ctx != null && (
              <>
                <span className="sub-sep" aria-hidden="true">·</span>
                <span className={`sub-ctx${session.ctx >= 80 ? ' hot' : ''}`} title={`上下文已用 ${session.ctx}%`}>
                  {session.ctx}% 上下文
                </span>
              </>
            )}
            {subtitleParts.length > 0 && (
              <>
                <span className="sub-sep" aria-hidden="true">·</span>
                <span className="truncate">{subtitleParts.join(' · ')}</span>
              </>
            )}
            {session.muted && (
              <>
                <span className="sub-sep" aria-hidden="true">·</span>
                <span className="sub-fixed">已静音</span>
              </>
            )}
          </span>
        </div>
        <button type="button" className="k-circle-btn more" aria-label="会话选项" aria-expanded={menu} onClick={() => setMenu(true)}>
          <IconMore size={18} />
        </button>
      </header>

      <LimitBar session={session} now={now} />

      {viewMode === 'term' ? (
        <Suspense fallback={<div className="empty">正在加载终端…</div>}>
          <TerminalPane session={session} typing={typing} />
        </Suspense>
      ) : (
        <ThreadView session={session} items={items} now={now} onOpenTerminal={() => setViewMode('term')} />
      )}

      <div className="controls">
        <Dock
          session={session}
          profile={st.profiles.find((p) => p.name === session.profile)}
          commands={st.commands}
          mode={view.dock}
          showRow={!typing && viewMode === 'term'}
          panel={panel}
          onPanel={setPanel}
        />

        {showApprovalDock && activeApproval ? (
          <ApprovalDock sid={sid} pending={activeApproval} onReplyInstead={() => setReplyForDeny(true)} />
        ) : (
          <Composer
            session={session}
            onCommands={view.dock === 'panel' || viewMode === 'thread' ? () => setPanel(true) : undefined}
            onOpenModel={() => setPanel(true)}
            onTyping={onTyping}
            replyForDeny={replyForDeny}
            onCancelDenyReply={() => setReplyForDeny(false)}
            waitingAnswer={session.pending?.kind === 'question'}
          />
        )}
      </div>

      {menu && (
        <SessionMenu
          session={session}
          viewMode={viewMode}
          onViewMode={(m) => {
            setViewMode(m);
            setMenu(false);
          }}
          onClose={() => setMenu(false)}
        />
      )}
    </div>
  );
}

const DOCK_OPTIONS: { v: DockMode; t: string; d: string }[] = [
  { v: 'panel', t: '收进 / 按钮', d: '点输入框里的 / 打开命令面板' },
  { v: 'row', t: '终端模式常驻一行', d: '切到原始终端时在输入框上方常驻' },
];
const KEYS_OPTIONS: { v: KeysMode; t: string; d: string }[] = [
  { v: 'auto', t: '需要时显示', d: '终端出现选项或权限确认时显示按键行' },
  { v: 'always', t: '一直显示', d: '' },
  { v: 'never', t: '不显示', d: '' },
];

function SessionMenu({
  session,
  viewMode,
  onViewMode,
  onClose,
}: {
  session: SessionInfo;
  viewMode: SessionViewMode;
  onViewMode: (m: SessionViewMode) => void;
  onClose: () => void;
}) {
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
        <p className="sub-sec">界面视图</p>
        <div className="k-seg view-seg" role="radiogroup" aria-label="会话显示模式">
          <button type="button" role="radio" aria-checked={viewMode === 'thread'} onClick={() => onViewMode('thread')}>
            <IconChat size={15} />
            对话视图
          </button>
          <button type="button" role="radio" aria-checked={viewMode === 'term'} onClick={() => onViewMode('term')}>
            <IconTerminal size={15} />
            原始终端
          </button>
        </div>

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

        <button type="button" className="row" onClick={() => setButtons(true)}>
          <span className="stack">
            <span className="t">编辑快捷按钮…</span>
            <span className="d">隐藏不用的按钮，或添加自己的命令</span>
          </span>
        </button>

        {viewMode === 'term' && (
          <>
            <p className="sub-sec">原始终端设置</p>
            <div className="menu-line">
              <span>终端字号</span>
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
                <span className="d">和底部输入框重复；弹出选项时会自动显示</span>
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
          </>
        )}

        {session.state !== 'exited' && (
          <button
            type="button"
            className="row danger-row"
            onClick={() => {
              if (confirm(`结束会话「${session.title}」？稍后仍可从首页恢复。`)) {
                conn.send('stop', { sid: session.sid });
                onClose();
              }
            }}
          >
            <span className="stack">
              <span className="t">结束此会话</span>
              <span className="d">停止后台进程，保留对话记录</span>
            </span>
          </button>
        )}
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
