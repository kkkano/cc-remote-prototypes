// 黑白极简底部悬浮输入卡片（圆角大卡片 + 上方弹出式菜单与状态浮层）：
// - 分组式 + 加号菜单（添加文件与图片、历史提示词 / 侧边对话、新建干净上下文、斜杠命令）
// - 盾牌权限与命令按钮、官方 Logo 模型直选、信号格步进思考深度浮层
// - 底部元信息行：环境/目录 + 双环额度微章（点击弹「用量」浮层）+ 上下文微环（点击弹「上下文与统计」浮层）
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProfileSummary, QuotaGroupInfo, QuotaSnapshot, SessionInfo, ThreadItem } from '@ccremote/protocol';
import { composeCmd, effortCmd } from '../lib/commands.ts';
import { conn } from '../lib/conn.ts';
import { draftKey, kvDel, kvGet, kvSet, loadHistory, pushHistory } from '../lib/store.ts';
import { formatFileSize, pathForPrompt, uploadAttachment, type UploadedAttachment } from '../lib/upload.ts';
import {
  AgentMark,
  IconChat,
  IconChevronRight,
  IconComputer,
  IconFile,
  IconFolder,
  IconHistory,
  IconPaperclip,
  IconPie,
  IconPlus,
  IconPrompt,
  IconRefresh,
  IconSend,
  IconShield,
  IconSignal,
  IconStop,
  IconX,
  IconZap,
} from '../ui/Icons.tsx';

type PopoverKind = 'plus' | 'effort' | 'quota' | 'context' | null;

const EFFORT_LEVELS = [
  { id: 'low', label: 'Low', short: 'Low' },
  { id: 'medium', label: 'Medium', short: 'Med' },
  { id: 'high', label: 'High', short: 'High' },
  { id: 'xhigh', label: 'Extra High', short: 'XHigh' },
  { id: 'max', label: 'Max', short: 'Max' },
] as const;

const shortModel = (m: string | null) => (m ? m.replace(/^claude-/, '').replace(/\[1m\]$/i, ' 1M') : '');

function folderName(cwd: string): string {
  const clean = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || cwd;
}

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

export function Composer({
  session,
  profile,
  threadItems,
  quotaGroups,
  quotas,
  now,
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
  now: number;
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
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [uploading, setUploading] = useState(false);
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [popover, setPopover] = useState<PopoverKind>(null);
  const [effortDraft, setEffortDraft] = useState<string>(session.effort ?? profile?.effort ?? 'medium');
  const wrapRef = useRef<HTMLFormElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const history = useRef<{ list: string[]; i: number }>({ list: [], i: -1 });
  const saved = useRef<string | null>(null);

  useEffect(() => {
    setEffortDraft(session.effort ?? profile?.effort ?? 'medium');
  }, [session.effort, profile?.effort]);

  useEffect(() => {
    let off = false;
    setAttachments((prev) => {
      prev.forEach((a) => a.previewUrl && URL.revokeObjectURL(a.previewUrl));
      return [];
    });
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
    return () => {
      attachments.forEach((a) => a.previewUrl && URL.revokeObjectURL(a.previewUrl));
    };
  }, []);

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
  const stop = empty && running;

  const clearAttachments = () => {
    setAttachments((prev) => {
      prev.forEach((a) => a.previewUrl && URL.revokeObjectURL(a.previewUrl));
      return [];
    });
  };

  const removeAttachment = (att: UploadedAttachment) => {
    if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
    setAttachments((prev) => prev.filter((a) => a.path !== att.path));
    const token = pathForPrompt(att.path);
    setText((cur) => cur.replace(token, '').replace(/\s{2,}/g, ' ').trimStart());
  };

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

  const submit = () => {
    setPopover(null);
    if (hasPendingApproval && !empty) {
      const reply = text.trim();
      const sent = text;
      saved.current = '';
      setText('');
      clearAttachments();
      setNote('正在发送回复…');
      void kvDel(draftKey(sid));
      conn.approve(sid, 'deny', reply).then(
        () => setNote(''),
        (e: Error) => {
          setText((t) => t || sent);
          setNote('没有发出，已放回输入框');
          conn.notify('error', e.message);
        },
      );
      return;
    }

    const cmd = composeCmd(text, 'prompt', session.agent);
    if (!cmd) {
      if (running) void conn.cmd({ kind: 'key', sid, key: 'Esc' }).catch((e: Error) => conn.notify('error', e.message));
      return;
    }
    const sent = text;
    void pushHistory(text.trim()).then((list) => (history.current = { list, i: -1 }));
    saved.current = '';
    setText('');
    clearAttachments();
    setNote('发送中…');
    void kvDel(draftKey(sid));
    const payload = cmd.kind === 'paste' ? { ...cmd, sid, target: 'main' as const } : { ...cmd, sid };
    conn.cmd(payload).then(
      () => {
        setNote((n) => (n === '发送中…' ? '已发送' : n));
        window.setTimeout(() => setNote((n) => (n === '已发送' ? '' : n)), 1800);
        if (cmd.kind === 'slash') {
          if (/^\/(?:btw|side)(?:\s|$)/i.test(cmd.value)) onOpenSide?.();
          onSlashSent?.(cmd.value);
        }
      },
      (e: Error) => {
        setText((t) => t || sent);
        setNote('没有发出，已放回输入框');
        conn.notify('error', e.message);
      },
    );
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
    setNote('正在上传附件…');
    try {
      const uploaded: UploadedAttachment[] = [];
      for (const f of files) {
        uploaded.push(await uploadAttachment(sid, f));
      }
      setAttachments((prev) => [...prev, ...uploaded]);
      insert(uploaded.map((u) => pathForPrompt(u.path)).join(' '));
      setNote(uploaded.length > 1 ? `已添加 ${uploaded.length} 个附件` : '已添加附件');
    } catch (e) {
      conn.notify('error', (e as Error).message);
      setNote('');
    } finally {
      setUploading(false);
    }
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

  const modelName = shortModel(session.model) || session.profile;
  const curEffortIdx = Math.max(0, EFFORT_LEVELS.findIndex((l) => l.id === effortDraft));
  const curEffortMeta = EFFORT_LEVELS[curEffortIdx] ?? EFFORT_LEVELS[1]!;

  const placeholder = !alive
    ? '会话已结束'
    : hasPendingApproval || waitingAnswer
      ? '回复，或在上方选择操作…'
      : '给 Agent 发消息，/ 输入命令…';

  const togglePopover = (k: Exclude<PopoverKind, null>) => {
    setPopover((cur) => (cur === k ? null : k));
  };

  return (
    <form
      ref={wrapRef}
      className="composer k-composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="box">
        {/* 浮层 1：分组式 + 菜单（分为“添加”与“模式与命令”两组，带双行图标项与分割线） */}
        {popover === 'plus' && (
          <div className="k-pop k-attach-menu" role="menu" aria-label="输入工具">
            <div className="k-menu-group-label">添加</div>
            <button
              type="button"
              role="menuitem"
              className="k-attach-item"
              disabled={!alive || uploading}
              onClick={() => {
                setPopover(null);
                file.current?.click();
              }}
            >
              <IconPaperclip size={16} />
              <span className="k-attach-row-text">
                <b>文件和图片</b>
                <span>附加本地文件或截图</span>
              </span>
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
              <span className="k-attach-row-text">
                <b>历史提示词</b>
                <span>填入之前发过的内容</span>
              </span>
            </button>

            <div className="k-menu-sep" role="separator" />
            <div className="k-menu-group-label">模式与命令</div>

            {onOpenSide && (
              <button
                type="button"
                role="menuitem"
                className={`k-attach-item${sideActive ? ' active' : ''}`}
                disabled={!alive || !!hasPendingApproval}
                onClick={() => {
                  setPopover(null);
                  onOpenSide();
                }}
              >
                <IconChat size={16} />
                <span className="k-attach-row-text">
                  <b>侧边对话</b>
                  <span>{session.agent === 'codex' ? '独立多轮侧边会话，可随时切换' : '临时旁路提问，不计入主历史'}</span>
                </span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="k-attach-item"
              disabled={!alive}
              onClick={() => sendSlashQuick(session.agent === 'codex' ? '/new' : '/clear')}
            >
              <IconRefresh size={16} />
              <span className="k-attach-row-text">
                <b>新建干净上下文</b>
                <span>清空上下文继续当前会话</span>
              </span>
            </button>
            {onCommands && (
              <button
                type="button"
                role="menuitem"
                className="k-attach-item"
                disabled={!alive}
                onClick={() => {
                  setPopover(null);
                  onCommands();
                }}
              >
                <IconPrompt size={16} />
                <span className="k-attach-row-text">
                  <b>斜杠命令</b>
                  <span>打开全部内置命令与设置</span>
                </span>
              </button>
            )}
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
        {popover === 'quota' && (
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
            <a
              className="k-pop-foot-link"
              href="#/quotas"
              onClick={() => setPopover(null)}
            >
              <span>查看完整用量</span>
              <span aria-hidden="true">→</span>
            </a>
          </div>
        )}

        {/* 浮层 4：「上下文与统计」浮层（展示上下文占比进度条、消息/工具步骤计数、模型信息与一键压缩入口） */}
        {popover === 'context' && (
          <div className="k-pop k-ctx-card" role="dialog" aria-label="上下文与统计">
            <div className="k-pop-head">
              <b>上下文与统计</b>
            </div>
            <div className="k-ctx-meter">
              <div className="k-ctx-meter-row">
                <span>上下文</span>
                <b className="mono">{session.ctx != null ? `${session.ctx}%` : '—'}</b>
              </div>
              <div className="k-ctx-bar" aria-hidden="true">
                <span style={{ width: `${Math.max(0, Math.min(100, session.ctx ?? 0))}%` }} />
              </div>
            </div>
            <div className="k-ctx-sec">
              <div className="k-ctx-sec-title">会话</div>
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
                <span>模型 / 深度</span>
                <b className="mono truncate">
                  {modelName}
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
            {alive && (
              <button
                type="button"
                className="k-pop-foot-link"
                onClick={() => sendSlashQuick('/compact')}
              >
                <span>压缩上下文（/compact）</span>
                <span aria-hidden="true">→</span>
              </button>
            )}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="k-att-tray" aria-label="已添加的附件">
            {attachments.map((att) => (
              <span key={att.path} className="k-att-chip" title={att.path}>
                {att.isImage && att.previewUrl ? (
                  <img src={att.previewUrl} alt="" className="k-att-thumb" />
                ) : (
                  <span className="k-att-ic">
                    <IconFile size={13} />
                  </span>
                )}
                <span className="k-att-name truncate">{att.name}</span>
                <span className="k-att-size">{formatFileSize(att.size)}</span>
                <button type="button" className="k-att-del" aria-label={`移除附件 ${att.name}`} onClick={() => removeAttachment(att)}>
                  <IconX size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        {note && (
          <div className="composer-top-strip">
            <span />
            <span className="draft" aria-live="polite">
              {note}
            </span>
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
          onPaste={(e) => {
            const pastedFiles = [...(e.clipboardData?.files ?? [])];
            if (pastedFiles.length > 0) {
              e.preventDefault();
              void onFiles(pastedFiles);
            }
          }}
          onFocus={() => {
            setPopover(null);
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
              className={`ic k-plus-btn${popover === 'plus' ? ' open' : ''}`}
              aria-label="更多输入工具"
              aria-expanded={popover === 'plus'}
              aria-haspopup="menu"
              disabled={!alive}
              onClick={() => togglePopover('plus')}
            >
              <IconPlus size={16} />
            </button>
            {onCommands && (
              <button
                type="button"
                className="ic"
                aria-label="命令"
                title="权限模式与快捷命令"
                disabled={!alive}
                onClick={() => {
                  setPopover(null);
                  onCommands();
                }}
              >
                <IconShield size={15} />
              </button>
            )}
            {onOpenModel && (
              <button
                type="button"
                className="model-chip"
                disabled={!alive}
                onClick={() => {
                  setPopover(null);
                  onOpenModel();
                }}
                aria-label="切换模型"
                title={modelName}
              >
                <AgentMark agent={session.agent} model={session.model} size={15} />
                <span className="model-name truncate">{modelName}</span>
              </button>
            )}
            <button
              type="button"
              className={`k-effort-trigger${popover === 'effort' ? ' open' : ''}`}
              disabled={!alive}
              aria-label="思考深度"
              aria-expanded={popover === 'effort'}
              onClick={() => togglePopover('effort')}
            >
              <IconSignal level={effortDraft} size={13} />
              <span>{curEffortMeta.short}</span>
            </button>
          </div>

          <button
            type="submit"
            className={`send-round${stop ? ' stop' : ''}`}
            disabled={!alive || uploading || (empty && !running)}
            aria-label={stop ? '停止当前任务（Esc）' : hasPendingApproval ? '拒绝并发送' : '发送'}
          >
            {stop ? <IconStop size={12} /> : <IconSend size={15} />}
          </button>
        </div>
      </div>

      {/* 底部极简状态栏：主机/目录 + 可点开浮层的双环额度 & 上下文环 */}
      <div className="k-composer-meta" aria-label="会话环境信息">
        <span className="k-meta-item" title={`配置：${session.profile}`}>
          <span className={`k-meta-dot st-dot-${session.state}`} aria-hidden="true" />
          <IconComputer size={12} />
          <span className="truncate">{session.profile}</span>
        </span>
        <span className="k-meta-item k-meta-folder" title={session.cwd}>
          <IconFolder size={12} />
          <span className="truncate">{folderName(session.cwd)}</span>
        </span>
        <span className="k-meta-right">
          {(quotaPct != null || quotaGroups.length > 0) && (
            <button
              type="button"
              className={`k-meta-btn${popover === 'quota' ? ' open' : ''}`}
              aria-label="查看实时用量配额"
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
                <IconPie size={12} />
              )}
              <span className="mono">{quotaPct != null ? `${Math.round(quotaPct)}%` : '用量'}</span>
            </button>
          )}
          <button
            type="button"
            className={`k-meta-btn${popover === 'context' ? ' open' : ''}${session.ctx != null && session.ctx >= 80 ? ' hot' : ''}`}
            aria-label="查看上下文与统计"
            aria-expanded={popover === 'context'}
            onClick={() => togglePopover('context')}
          >
            <span className="mono">{session.ctx != null ? `${session.ctx}%` : `${stats.turns}轮`}</span>
            <ContextRing pct={session.ctx ?? 0} size={13} hot={session.ctx != null && session.ctx >= 80} />
          </button>
        </span>
      </div>

      <input
        ref={file}
        type="file"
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
