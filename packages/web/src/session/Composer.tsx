// 对话输入：上方编辑正文，下方工具栏可添加附件、切换模型和查看用量。
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ProfileSummary, QuotaGroupInfo, QuotaSnapshot, SessionInfo, ThreadItem } from '@ccremote/protocol';
import { composeCmd, effortCmd } from '../lib/commands.ts';
import { conn } from '../lib/conn.ts';
import { loadHistory, pushHistory } from '../lib/store.ts';
import { useNow } from '../lib/time.ts';
import { DesktopModelMark } from '../ui/DesktopModel.tsx';
import { DesktopUsageCard, useDesktopComposer } from './DesktopComposer.tsx';
import { useInputDraft } from './InputDraft.tsx';
import { usePromptAttachments } from './PromptAttachments.tsx';
import {
  AgentMark,
  IconChat,
  IconChevronDown,
  IconChevronRight,
  IconHistory,
  IconPaperclip,
  IconPie,
  IconPlus,
  IconRefresh,
  IconSend,
  IconShield,
  IconSignal,
  IconStop,
  IconZap,
} from '../ui/Icons.tsx';

type PopoverKind = 'plus' | 'effort' | 'quota' | 'context' | 'commands' | null;

const EFFORT_LEVELS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra High' },
  { id: 'max', label: 'Max' },
] as const;

const shortModel = (m: string | null) => (m ? m.replace(/^claude-/, '').replace(/\[1m\]$/i, ' 1M') : '');

function formatResetCountdown(resetsAt: number | null | undefined, now: number): string {
  if (!resetsAt) return '';
  const diffSec = Math.max(0, Math.round(resetsAt - now / 1000));
  if (diffSec <= 60) return '即将重置';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟后重置`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? `${hours} 小时 ${remMins} 分钟后重置` : `${hours} 小时后重置`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时后重置` : `${days} 天后重置`;
}

function quotaTone(pct: number): 'ok' | 'warm' | 'hot' {
  if (pct >= 85) return 'hot';
  if (pct >= 65) return 'warm';
  return 'ok';
}

/** 迷你单环（上下文占用） */
function ContextRing({ pct, size = 14, hot = false }: { pct: number; size?: number; hot?: boolean }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const r = 5.5;
  const c = 2 * Math.PI * r;
  return (
    <svg className={`k-meta-ring${hot ? ' hot' : ''}`} viewBox="0 0 14 14" width={size} height={size} aria-hidden="true">
      <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="1.9" />
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeDasharray={`${(c * clamped) / 100} ${c}`}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}

/** 双同心额度进度环（外圈 7 天配额、内圈 5 小时配额，按占用率切换绿/橙/红状态色） */
function DualQuotaRing({ five, seven, size = 16 }: { five: number | null; seven: number | null; size?: number }) {
  const rOut = 9.5;
  const rIn = 6;
  const cOut = 2 * Math.PI * rOut;
  const cIn = 2 * Math.PI * rIn;
  const outPct = seven != null ? Math.max(0, Math.min(100, seven)) : five != null ? Math.max(0, Math.min(100, five)) : 0;
  const inPct = five != null ? Math.max(0, Math.min(100, five)) : 0;
  const outTone = quotaTone(outPct);
  const inTone = quotaTone(inPct);

  return (
    <svg className="k-dual-ring" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <circle cx="12" cy="12" r={rOut} fill="none" className="k-ring-track" strokeWidth="2.4" />
      {(seven != null || five != null) && (
        <circle
          cx="12"
          cy="12"
          r={rOut}
          fill="none"
          className={`k-ring-arc tone-${outTone}`}
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeDasharray={`${(cOut * outPct) / 100} ${cOut}`}
          transform="rotate(-90 12 12)"
        />
      )}
      {five != null && seven != null && (
        <>
          <circle cx="12" cy="12" r={rIn} fill="none" className="k-ring-track" strokeWidth="2.2" />
          <circle
            cx="12"
            cy="12"
            r={rIn}
            fill="none"
            className={`k-ring-arc tone-${inTone}`}
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeDasharray={`${(cIn * inPct) / 100} ${cIn}`}
            transform="rotate(-90 12 12)"
          />
        </>
      )}
    </svg>
  );
}

function QuotaPopover({
  quotaGroups,
  quotas,
  currentGroupId,
  onClose,
}: {
  quotaGroups: QuotaGroupInfo[];
  quotas: Record<string, QuotaSnapshot>;
  currentGroupId?: string;
  onClose: () => void;
}) {
  const now = useNow(30_000);
  return (
    <div className="k-pop k-quota-card" role="dialog" aria-label="实时用量配额">
      <div className="k-pop-head">
        <b>用量</b>
        <span>5h / 7d 实时配额</span>
      </div>
      <div className="k-quota-rows">
        {quotaGroups.length > 0 ? (
          quotaGroups.map((g) => {
            const q = quotas[g.id];
            const isCurrent = g.id === currentGroupId;
            const five = q?.fiveHour ?? null;
            const seven = q?.sevenDay ?? null;
            return (
              <div key={g.id} className={`k-quota-row${isCurrent ? ' current' : ''}`}>
                <DualQuotaRing
                  five={five ? five.usedPercentage : null}
                  seven={seven ? seven.usedPercentage : null}
                  size={34}
                />
                <div className="k-quota-info">
                  <div className="k-quota-name-line">
                    <b className="truncate">{g.label}</b>
                    {isCurrent && <span className="k-cur-pill">当前</span>}
                  </div>
                  {five || seven ? (
                    <div className="k-quota-metrics">
                      {five && (
                        <div className="k-quota-metric">
                          <span className={`k-qdot tone-${quotaTone(five.usedPercentage)}`} />
                          <span>5h {Math.round(five.usedPercentage)}%</span>
                          <span className="k-quota-reset">{formatResetCountdown(five.resetsAt, now)}</span>
                        </div>
                      )}
                      {seven && (
                        <div className="k-quota-metric">
                          <span className={`k-qdot tone-${quotaTone(seven.usedPercentage)}`} />
                          <span>7d {Math.round(seven.usedPercentage)}%</span>
                          <span className="k-quota-reset">{formatResetCountdown(seven.resetsAt, now)}</span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="k-quota-none">暂无额度数据</div>
                  )}
                </div>
              </div>
            );
          })
        ) : (
          <div className="k-quota-none">当前配置未返回账号窗口配额</div>
        )}
      </div>
      <a className="k-pop-foot-link" href="#/quotas" onClick={onClose}>
        <span>查看完整用量</span>
        <span aria-hidden="true">→</span>
      </a>
    </div>
  );
}

export const Composer = memo(function Composer({
  session,
  profile,
  threadItems,
  quotaGroups,
  quotas,
  onCommands,
  onOpenModel,
  onOpenSide,
  sideActive,
  onSlashSent,
  onTyping,
  hasPendingApproval,
  waitingAnswer,
}: {
  session: SessionInfo;
  profile?: ProfileSummary;
  threadItems: ThreadItem[];
  quotaGroups: QuotaGroupInfo[];
  quotas: Record<string, QuotaSnapshot>;
  onCommands?: () => void;
  onOpenModel?: () => void;
  onOpenSide?: () => void;
  sideActive?: boolean;
  onSlashSent?: (value: string) => void;
  onTyping?: (typing: boolean) => void;
  hasPendingApproval?: boolean;
  waitingAnswer?: boolean;
}) {
  const sid = session.sid;
  const alive = session.state !== 'exited';
  const { text, setText, submitText, canSend, status, composing, composition } = useInputDraft(session, 'thread');
  const [popover, setPopover] = useState<PopoverKind>(null);
  const [stopping, setStopping] = useState(false);
  const desktop = useDesktopComposer(session, text, setText, popover === 'commands', setPopover);
  const [effortDraft, setEffortDraft] = useState<string>(session.effort ?? profile?.effort ?? 'medium');
  const wrapRef = useRef<HTMLFormElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const { uploading, uploadFiles, chooseFiles, clearAttachments, tray, note, setNote } = usePromptAttachments(sid, ta, setText);
  const history = useRef<{ list: string[]; i: number }>({ list: [], i: -1 });

  useEffect(() => {
    setEffortDraft(session.effort ?? profile?.effort ?? 'medium');
  }, [session.effort, profile?.effort]);

  useEffect(() => {
    void loadHistory().then((list) => (history.current = { list, i: -1 }));
  }, [sid]);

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
    // 持续追加打字时跳过先缩回 auto 的强制重排；仅删除/替换可能变矮时重新测量。
    const mayShrink = text.length < prev.length || !text.startsWith(prev);
    if (!mayShrink) {
      if (prevHeight.current >= 140) return;
      const h = Math.min(el.scrollHeight, 140);
      if (h > el.clientHeight) {
        el.style.height = `${h}px`;
        prevHeight.current = h;
      }
      return;
    }
    el.style.height = 'auto';
    const h = Math.min(el.scrollHeight, 140);
    el.style.height = `${h}px`;
    prevHeight.current = h;
  }, [text]);

  useEffect(() => {
    if (!popover) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setPopover(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopover(null);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [popover]);

  const running = session.state === 'running';
  const empty = !text.trim();
  const stop = stopping || empty && running;

  const sendSlashQuick = (value: string) => {
    setPopover(null);
    void conn.cmd({ kind: 'slash', sid, value }).then(
      () => onSlashSent?.(value),
      (e: Error) => conn.notify('error', e.message),
    );
  };

  const commitEffortLevel = (level: string) => {
    setEffortDraft(level);
    if (level === session.effort) return;
    sendSlashQuick(effortCmd(level, session.agent, session.model));
  };

  const blocked = !!waitingAnswer || !!session.interaction || !!session.startupPrompt || session.state === 'starting' || (session.state === 'needs_confirm' && !hasPendingApproval);
  const sendDisabled = !canSend || empty || desktop?.sendBlocked === true;
  const remember = () => {
    void pushHistory(text.trim()).then((list) => (history.current = { list, i: -1 }));
  };
  const submit = (asText = false) => {
    if (!alive || blocked || uploading || stopping || composing.current) return;
    if (desktop?.command && !asText) return desktop.submitCommand();
    setPopover(null);
    if (stop) {
      if (desktop && !desktop.canStop) return;
      setStopping(true);
      void conn.cmd({ kind: 'key', sid, key: 'Esc' })
        .then(() => { if (desktop) conn.notify('info', '桌面任务已停止'); })
        .catch((e: Error) => conn.notify('error', e.message))
        .finally(() => setStopping(false));
      return;
    }
    if (sendDisabled) return;
    if (desktop) {
      clearAttachments();
      void submitText(desktop.send).then((sent) => { if (sent) remember(); });
      return;
    }
    const pending = session.pending;
    if (hasPendingApproval && pending?.kind === 'approval' && !empty) {
      void submitText(() => conn.approve(sid, pending.id, 'deny', text.trim()));
      clearAttachments();
      return;
    }
    const cmd = composeCmd(text, 'prompt', session.agent);
    if (!cmd) return;
    clearAttachments();
    const payload = cmd.kind === 'paste' ? { ...cmd, sid, target: 'main' as const } : { ...cmd, sid };
    history.current = { list: [text.trim(), ...history.current.list.filter((v) => v !== text.trim())], i: -1 };
    void submitText(() => conn.cmd(payload)).then((sent) => {
      if (!sent) return;
      remember();
      if (cmd.kind === 'slash') {
        if (/^\/(?:btw|side)(?:\s|$)/i.test(cmd.value)) onOpenSide?.();
        onSlashSent?.(cmd.value);
      }
    });
  };

  const recall = () => {
    const h = history.current;
    if (!h.list.length) {
      setPopover(null);
      return conn.notify('info', '还没有发送过的提示词');
    }
    h.i = (h.i + 1) % h.list.length;
    setText(h.list[h.i]!);
    setNote(`第 ${h.i + 1} 条历史（共 ${h.list.length} 条）`);
    setPopover(null);
    ta.current?.focus();
  };

  // 会话实时统计（用于「上下文与统计」浮层）
  const stats = useMemo(() => {
    let turns = 0;
    let messages = 0;
    let steps = 0;
    for (const it of threadItems) {
      if (it.kind === 'user') {
        turns++;
        messages++;
      } else if (it.kind === 'assistant') {
        messages++;
      } else if (it.kind === 'tool' || it.kind === 'thinking') {
        steps++;
      }
    }
    return { turns, messages, steps };
  }, [threadItems]);

  const currentGroupId = profile?.quotaGroup;
  const currentQuota = currentGroupId ? quotas[currentGroupId] : undefined;
  const quotaPct =
    currentQuota?.fiveHour?.usedPercentage ??
    currentQuota?.sevenDay?.usedPercentage ??
    null;

  const modelName = desktop?.modelName ?? (shortModel(session.model) || session.profile);
  const modelIcon = desktop ? <DesktopModelMark id={desktop.modelId} size={18} /> : <AgentMark agent={session.agent} model={session.model} size={18} />;
  const curEffortIdx = Math.max(0, EFFORT_LEVELS.findIndex((l) => l.id === effortDraft));
  const curEffortMeta = EFFORT_LEVELS[curEffortIdx] ?? EFFORT_LEVELS[1]!;

  const placeholder = !alive
    ? '会话已结束'
    : hasPendingApproval
      ? '拒绝并说明原因…'
      : blocked ? '请先处理上方待办'
      : '发消息或输入 / 命令';

  const togglePopover = (k: Exclude<PopoverKind, null>) => {
    setPopover((cur) => (cur === k ? null : k));
  };
  const openModel = () => {
    setPopover(null);
    if (desktop) desktop.run('model');
    else onOpenModel?.();
  };
  const feedback = note || desktop?.feedback;

  const form = (
    <form
      ref={wrapRef}
      className="composer k-composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="box">
        {popover === 'commands' && desktop?.menu(() => submit(true), sendDisabled || uploading)}
        {popover === 'plus' && (
          <div className="k-pop k-attach-menu" role="menu" aria-label="输入工具">
            {onOpenSide && (
              <button type="button" role="menuitem" className={`k-attach-item${sideActive ? ' active' : ''}`}
                disabled={blocked || hasPendingApproval} onClick={() => {
                  setPopover(null);
                  onOpenSide();
                }}>
                <IconChat size={17} />侧边对话
              </button>
            )}
            <button type="button" role="menuitem" className="k-attach-item" aria-label="填入之前发过的提示词" onClick={recall}>
              <IconHistory size={17} />历史提示词
            </button>
            <div className="k-menu-sep" role="separator" />
            {(desktop || onOpenModel) && (
              <button type="button" role="menuitem" className="k-attach-item" aria-label="切换模型"
                disabled={blocked || hasPendingApproval} onClick={openModel}>
                {modelIcon}模型
                <span className="truncate">{modelName}</span>
              </button>
            )}
            <button type="button" role="menuitem" className="k-attach-item" aria-label={desktop ? '推理强度' : '思考深度'}
              disabled={blocked || hasPendingApproval} onClick={() => desktop ? desktop.run('effort') : setPopover('effort')}>
              <IconSignal level={desktop?.effort ?? effortDraft} size={16} />{desktop ? '推理强度' : '思考深度'}
              <span className="truncate">{desktop ? desktop.effortLabel : curEffortMeta.label}</span>
            </button>
            {desktop ? (
              <button type="button" role="menuitem" className="k-attach-item" onClick={desktop.openCommands}>
                <IconChat size={17} />快捷命令
              </button>
            ) : onCommands && (
              <button type="button" role="menuitem" className="k-attach-item" onClick={() => {
                setPopover(null);
                onCommands();
              }}>
                <IconShield size={17} />权限与快捷命令
              </button>
            )}
            <button type="button" role="menuitem" className="k-attach-item" disabled={blocked || hasPendingApproval || (!desktop && running)}
              onClick={() => desktop ? desktop.run('new') : sendSlashQuick(session.agent === 'codex' ? '/new' : '/clear')}>
              <IconRefresh size={17} />{desktop ? '新建会话' : '新建干净上下文'}
            </button>
          </div>
        )}

        {/* 浮层 2：步进式思考深度面板（顶部居中档位名与模型跳转、胶囊滑轨 5 档滑块与底部档位标签） */}
        {popover === 'effort' && (
          <div className="k-pop k-effort-card" role="dialog" aria-label="思考深度">
            <div className="k-effort-top">
              <span className="k-effort-badge-ic" aria-hidden="true">
                <IconZap size={15} />
              </span>
              <div className="k-effort-center">
                <b>{curEffortMeta.label}</b>
                <button
                  type="button"
                  className="k-effort-model-link"
                  onClick={() => {
                    setPopover(null);
                    onOpenModel?.();
                  }}
                >
                  <span className="truncate">{modelName}</span>
                  <IconChevronRight size={11} />
                </button>
              </div>
              <button
                type="button"
                className="k-effort-reset"
                title="恢复默认深度"
                aria-label="恢复默认深度"
                onClick={() => commitEffortLevel(profile?.effort ?? 'medium')}
              >
                <IconRefresh size={14} />
              </button>
            </div>

            <div className="k-effort-slider-wrap">
              <div className="k-effort-track" aria-hidden="true">
                <div className="k-effort-fill" style={{ width: `${(curEffortIdx / (EFFORT_LEVELS.length - 1)) * 100}%` }} />
                <div className="k-effort-dots">
                  {EFFORT_LEVELS.map((lv, idx) => (
                    <span key={lv.id} className={`k-effort-dot${idx <= curEffortIdx ? ' on' : ''}`} />
                  ))}
                </div>
              </div>
              <input
                type="range"
                min={0}
                max={EFFORT_LEVELS.length - 1}
                step={1}
                value={curEffortIdx}
                aria-label="选择思考深度档位"
                onChange={(e) => setEffortDraft(EFFORT_LEVELS[Number(e.target.value)]!.id)}
                onPointerUp={() => commitEffortLevel(effortDraft)}
                onKeyUp={() => commitEffortLevel(effortDraft)}
              />
            </div>

            <div className="k-effort-labels">
              {EFFORT_LEVELS.map((lv) => (
                <button
                  key={lv.id}
                  type="button"
                  className={lv.id === effortDraft ? 'on' : undefined}
                  onClick={() => commitEffortLevel(lv.id)}
                >
                  {lv.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 浮层 3：「用量」双环浮层（展示各账号分组的 5h/7d 双同心进度环、占用百分比与重置倒计时） */}
        {popover === 'quota' && desktop && <DesktopUsageCard usage={desktop.usage} />}
        {popover === 'quota' && !desktop && (
          <QuotaPopover
            quotaGroups={quotaGroups}
            quotas={quotas}
            currentGroupId={currentGroupId}
            onClose={() => setPopover(null)}
          />
        )}

        {/* 浮层 4：「上下文与统计」浮层（展示上下文占比进度条、消息/工具步骤计数、模型信息与一键压缩入口） */}
        {popover === 'context' && (
          <div className="k-pop k-ctx-card" role="dialog" aria-label="上下文与统计">
            <div className="k-pop-head">
              <b>上下文与统计</b>
            </div>
            {desktop ? (
              <div className="k-ctx-kv">
                <span>最近一次输入（含缓存）</span>
                <b className="mono">{desktop.usage?.tokens ? `${desktop.usage.tokens.lastInput.toLocaleString()} Token` : '—'}</b>
              </div>
            ) : <div className="k-ctx-meter">
              <div className="k-ctx-meter-row">
                <span>上下文</span>
                <b className="mono">{session.ctx != null ? `${session.ctx}%` : '—'}</b>
              </div>
              <div className="k-ctx-bar" aria-hidden="true">
                <span style={{ width: `${Math.max(0, Math.min(100, session.ctx ?? 0))}%` }} />
              </div>
            </div>}
            <div className="k-ctx-sec">
              <div className="k-ctx-sec-title">会话</div>
              <div className="k-ctx-kv">
                <span>启动配置</span>
                <b className="truncate">{session.profile}</b>
              </div>
              <div className="k-ctx-kv">
                <span>回合 / 消息</span>
                <b className="mono">
                  {stats.turns} 轮 · {stats.messages} 条
                </b>
              </div>
              <div className="k-ctx-kv">
                <span>工具与步骤</span>
                <b className="mono">{stats.steps} 项</b>
              </div>
              <div className="k-ctx-kv">
                <span>{desktop ? '最近使用模型' : '模型 / 深度'}</span>
                <b className="mono truncate">
                  {desktop ? desktop.usage?.model ?? '—' : modelName}
                  {session.effort ? ` · ${session.effort}` : ''}
                </b>
              </div>
              {session.branch && (
                <div className="k-ctx-kv">
                  <span>Git 分支</span>
                  <b className="mono truncate">{session.branch}</b>
                </div>
              )}
            </div>
            {!desktop && alive && (
              <button
                type="button"
                className="k-pop-foot-link"
                disabled={running}
                onClick={() => {
                  sendSlashQuick('/compact');
                  conn.notify('info', '已发送 /compact，正在压缩上下文…');
                }}
              >
                <span>
                  {running
                    ? session.transient === 'compacting'
                      ? '正在压缩上下文…'
                      : '当前任务运行中，完成后可压缩'
                    : '压缩上下文（/compact）'}
                </span>
                <span aria-hidden="true">→</span>
              </button>
            )}
          </div>
        )}

        {tray}
        {status}
        {feedback && (
          <div className="composer-top-strip">
            <span className="draft" aria-live="polite">
              {feedback}
            </span>
          </div>
        )}

        <textarea
          ref={ta}
          rows={1}
          value={text}
          aria-label="提示词"
          placeholder={desktop?.waiting || placeholder}
          disabled={!alive}
          {...composition}
          onChange={(e) => {
            setText(e.target.value);
            desktop?.onInput(e.target.value);
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              if (desktop && !desktop.canUpload) return conn.notify('warn', '请等待新版 ccremote 后台同步后上传');
              void uploadFiles(Array.from(e.clipboardData.files));
            }
          }}
          onFocus={() => {
            setPopover(null);
            onTyping?.(true);
          }}
          onBlur={() => {
            composing.current = false;
            onTyping?.(false);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || composing.current) return;
            desktop?.onKeyDown(e);
            if (e.defaultPrevented) return;
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit();
            }
          }}
        />

        <div className={`k-composer-bar${desktop ? ' desktop-bar' : ''}`}>
          <button
            type="button"
            className={`ic k-plus-btn${popover === 'plus' ? ' open' : ''}`}
            aria-label="更多输入工具"
            aria-expanded={popover === 'plus'}
            aria-haspopup="menu"
            disabled={!alive}
            onClick={() => togglePopover('plus')}
          >
            <IconPlus size={24} />
          </button>
          <button type="button" className="ic" aria-label="添加附件" title="文件和图片" disabled={!alive || uploading || (desktop && !desktop.canUpload)} onClick={chooseFiles}>
            <IconPaperclip size={21} />
          </button>
          <button
            type="button"
            className="k-meta-btn k-model-btn"
            title={desktop?.modelDescription ?? `${session.profile} · ${modelName}`}
            aria-label={`选择模型，${desktop?.modelDescription ?? `当前为 ${modelName}`}`}
            disabled={(!desktop && !onOpenModel) || !alive || blocked || hasPendingApproval}
            onClick={openModel}
          >
            {modelIcon}
            <span className="truncate">{modelName}</span>
            <IconChevronDown size={14} />
          </button>
          {desktop?.effort && (
            <button type="button" className="k-meta-btn desktop-depth-btn" aria-haspopup="dialog"
              aria-label={`推理强度，当前为${desktop.effortLabel}（${desktop.effort}）`} title="调节推理强度"
              disabled={!alive || blocked} onClick={() => desktop.run('effort')}>
              <IconSignal level={desktop.effort} size={15} />{desktop.effortLabel}
            </button>
          )}
          {(desktop || quotaPct != null || quotaGroups.length > 0) && (
            <button
              type="button"
              className={`k-meta-btn k-quota-btn${popover === 'quota' ? ' open' : ''}`}
              aria-label={desktop ? '查看本会话用量' : '查看实时用量配额'}
              aria-expanded={popover === 'quota'}
              onClick={() => togglePopover('quota')}
            >
              {quotaPct != null ? (
                <DualQuotaRing
                  five={currentQuota?.fiveHour?.usedPercentage ?? null}
                  seven={currentQuota?.sevenDay?.usedPercentage ?? null}
                  size={15}
                />
              ) : (
                <IconPie size={15} />
              )}
              <span>{quotaPct != null ? `${Math.round(quotaPct)}%` : '用量'}</span>
            </button>
          )}
          <button
            type="button"
            className={`k-meta-btn${popover === 'context' ? ' open' : ''}${session.ctx != null && session.ctx >= 80 ? ' hot' : ''}`}
            aria-label="查看上下文与统计"
            aria-expanded={popover === 'context'}
            onClick={() => togglePopover('context')}
          >
            <ContextRing pct={session.ctx ?? 0} size={15} hot={session.ctx != null && session.ctx >= 80} />
            <span>{session.ctx != null ? `${session.ctx}%` : `${stats.turns}轮`}</span>
          </button>
          <button
            type="submit"
            className={`send-round${stop ? ' stop' : ''}`}
            title={stopping ? '正在停止…' : stop ? desktop?.stopHint : !desktop?.command && desktop?.waiting || undefined}
            disabled={!alive || blocked || uploading || stopping || (!desktop?.command && (stop ? !conn.ready(sid) || !!desktop && !desktop.canStop : sendDisabled))}
            aria-label={stop ? desktop ? '停止当前任务' : '停止当前任务（Esc）' : hasPendingApproval ? '拒绝并发送' : '发送'}
          >
            {stop ? <IconStop size={16} /> : <IconSend size={21} />}
          </button>
        </div>
      </div>
    </form>
  );
  return <>{form}{desktop?.sheet}</>;
});
