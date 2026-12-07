// 命令坞：压缩、effort 拖拽条、模型、/usage、/rewind、更多，以及用户自定义的按钮（可在"按钮…"里隐藏或添加）。
// 两种摆法：常驻一行（row），或收进输入框旁的 / 按钮、点开是一个面板（panel，默认）。
// 命令等电脑 ack 才算发出；在途时按钮显示“发送中”，再点不会重复发。
// effort 和模型先乐观显示，再以 statusLine 回报为准；超时没确认就回滚并提示。
import { useEffect, useState, type ReactNode } from 'react';
import type { AgentKind, CommandCount, ProfileSummary, SessionInfo } from '@ccremote/protocol';
import { conn, type CmdData } from '../lib/conn.ts';
import { effortCmd, modelCmd, modelMatches, rankCommands } from '../lib/commands.ts';
import { useOptimistic } from '../lib/optimistic.ts';
import { buttonId, useButtonPrefs, type CustomButton, type DockId } from '../lib/buttons.ts';
import { ButtonsEditor } from '../settings/ButtonsEditor.tsx';
import { EffortSlider } from '../ui/EffortSlider.tsx';
import { Sheet } from '../ui/Sheet.tsx';

/** statusLine 最慢 5 秒刷新一次（refreshInterval），留一点余量 */
const EFFORT_TIMEOUT_MS = 8000;
/** 会话中途换模型时终端会先问"是否切换"，要给用户按 ⏎ 的时间 */
const MODEL_TIMEOUT_MS = 20000;
const MODEL_ALIASES = ['opus', 'sonnet', 'haiku'];

const short = (m: string | null) => (m ? m.replace(/^claude-/, '') : '');

export interface DockProps {
  session: SessionInfo;
  profile: ProfileSummary | undefined;
  commands: CommandCount[];
  /** 常驻一行时是否显示（打字时收起） */
  showRow: boolean;
  /** 面板模式：面板是否打开 */
  panel: boolean;
  onPanel: (open: boolean) => void;
  /** 外部直达模型选择面板（如点击输入框里的模型名） */
  modelOpen?: boolean;
  onModelOpen?: (open: boolean) => void;
  mode: 'row' | 'panel';
  /** 斜杠命令发送成功后的回调（用于对话流下自动切换交互式 TUI 命令视图） */
  onSlashSent?: (value: string) => void;
}

export function Dock({ session, profile, commands, showRow, panel, onPanel, modelOpen, onModelOpen, mode, onSlashSent }: DockProps) {
  const sid = session.sid;
  const codex = session.agent === 'codex';
  const alive = session.state !== 'exited';
  const [effortOpen, setEffortOpen] = useState(false);
  const [sheet, setSheet] = useState<'model' | 'more' | 'buttons' | null>(null);
  const [sending, setSending] = useState<string[]>([]);
  const prefs = useButtonPrefs();
  const show = (id: DockId) => !prefs.hidden.includes(buttonId.dock(id));
  const showModelSheet = sheet === 'model' || !!modelOpen;
  const closeModelSheet = () => {
    setSheet((s) => (s === 'model' ? null : s));
    onModelOpen?.(false);
  };
  /** 从面板里打开另一个面板时，先把命令面板关掉 */
  const openSheet = (s: 'model' | 'more' | 'buttons') => {
    onPanel(false);
    if (s === 'model') onModelOpen?.(true);
    setSheet(s);
  };

  /** 发命令；成功返回 true。tag 用来在按钮上显示“发送中” */
  const run = async (data: CmdData, tag: string): Promise<boolean> => {
    setSending((s) => [...s, tag]);
    try {
      await conn.cmd(data);
      return true;
    } catch (e) {
      conn.notify('error', (e as Error).message);
      return false;
    } finally {
      setSending((s) => s.filter((x) => x !== tag));
    }
  };
  const slash = async (value: string): Promise<boolean> => {
    const ok = await run({ kind: 'slash', sid, value }, value);
    if (ok) onSlashSent?.(value);
    return ok;
  };
  const busy = (tag: string) => sending.includes(tag);

  const [effort, setEffort, effortPending] = useOptimistic(session.effort, {
    timeoutMs: EFFORT_TIMEOUT_MS,
    onExpire: (v) => conn.notify('warn', `effort 没有改成 ${v}：状态栏 ${EFFORT_TIMEOUT_MS / 1000} 秒内没有回报，已恢复显示当前值`),
  });
  const [model, setModel, modelPending] = useOptimistic(session.model, {
    timeoutMs: MODEL_TIMEOUT_MS,
    match: modelMatches,
    onExpire: (v) => conn.notify('warn', `模型没有切换成 ${v}。终端里如果在问是否切换，按 ⏎ 确认后这里会自动更新`),
  });

  // 拖动中的值；松手后才发命令
  const [drag, setDrag] = useState(effort ?? '');
  useEffect(() => setDrag(effort ?? ''), [effort]);

  const commitEffort = (v: string) => {
    if (!v || v === effort) return;
    void slash(effortCmd(v, session.agent, model)).then((ok) => ok && setEffort(v));
  };
  const pickModel = (m: string) => {
    closeModelSheet();
    if (!m.trim() || modelMatches(m, model)) return;
    void slash(modelCmd(m)).then((ok) => ok && setModel(m.trim()));
  };

  /** 面板里点了直接发送的命令：发出后关掉面板 */
  const fire = (p: Promise<boolean>) => void p.then((ok) => ok && onPanel(false));
  const custom = (b: CustomButton) => fire(b.value.startsWith('/') ? slash(b.value) : run({ kind: 'paste', sid, value: b.value, submit: true }, b.id));
  const cls = (tag: string, extra = '') => `cmd${extra}${busy(tag) ? ' sending' : ''}`;

  const hotCtx = (session.ctx ?? 0) >= 80;

  const effortPop = effortOpen && (
    <div className="effort-pop" id="effort-pop">
      <EffortSlider value={drag} onChange={setDrag} onCommit={commitEffort} withDefault={false} pending={effortPending} />
      <p className="pop-note">
        {codex ? '松手就发送 /model … --reasoning=…，只影响这个会话，下一轮生效。' : '松手就发送 /effort；这个值也会成为该账号新会话的默认值。'}
      </p>
    </div>
  );

  const buttons: ReactNode = (
    <div className={mode === 'panel' ? 'dock dock-grid' : 'dock'} aria-label="常用命令">
        {show('compact') && (
          <button type="button" className={cls('/compact', hotCtx ? ' hot' : '')} disabled={!alive} onClick={() => fire(slash('/compact'))}>
            压缩 <span className="v">{session.ctx != null ? `${session.ctx}%` : ''}</span>
          </button>
        )}
        {show('effort') && (
          <button type="button" className="cmd" disabled={!alive} aria-expanded={effortOpen} aria-controls="effort-pop" onClick={() => setEffortOpen((o) => !o)}>
            effort <span className={`v${effortPending ? ' wait' : ''}`}>{effort ?? ''}</span>
          </button>
        )}
        {show('model') && (
          <button type="button" className="cmd" disabled={!alive} onClick={() => openSheet('model')}>
            模型 <span className={`v${modelPending ? ' wait' : ''}`}>{short(model)}</span>
          </button>
        )}
        {show('usage') && (
          <button type="button" className={cls(codex ? '/status' : '/usage')} disabled={!alive} onClick={() => fire(slash(codex ? '/status' : '/usage'))}>
            {codex ? '/status' : '/usage'}
          </button>
        )}
        {show('rewind') && !codex && (
          <button type="button" className={cls('/rewind')} disabled={!alive} onClick={() => fire(slash('/rewind'))}>
            /rewind
          </button>
        )}
        {show('more') && (
          <button type="button" className="cmd" disabled={!alive} onClick={() => openSheet('more')}>
            更多
          </button>
        )}
        {prefs.custom.map((b) => (
          <button key={b.id} type="button" className={cls(b.value.startsWith('/') ? b.value : b.id)} disabled={!alive} title={b.value} onClick={() => custom(b)}>
            {b.label}
          </button>
        ))}
        <button type="button" className="cmd ghost" onClick={() => openSheet('buttons')} aria-label="设置快捷按钮">
          按钮…
        </button>
    </div>
  );

  return (
    <>
      {mode === 'row' && showRow && (
        <>
          {effortPop}
          {buttons}
        </>
      )}
      {mode === 'panel' && panel && (
        <Sheet title="权限与命令" note="切换权限模式或一键发送常用命令；带参数命令可直接在输入框中输入 /命令。" onClose={() => onPanel(false)}>
          <div className="dock-panel">
            <div className="dock-perm-row" aria-label="权限模式">
              {!codex && (
                <button type="button" className={cls('Shift+Tab')} disabled={!alive} onClick={() => fire(run({ kind: 'key', sid, key: 'Shift+Tab' }, 'Shift+Tab'))}>
                  切换权限模式（⇧Tab）
                </button>
              )}
              <button type="button" className={cls('/permissions')} disabled={!alive} onClick={() => fire(slash('/permissions'))}>
                /permissions
              </button>
              {!codex && (
                <button type="button" className={cls('/plan')} disabled={!alive} onClick={() => fire(slash('/plan'))}>
                  /plan
                </button>
              )}
            </div>
            {effortPop}
            {buttons}
          </div>
        </Sheet>
      )}
      {sheet === 'buttons' && (
        <Sheet title="快捷按钮" note="选择要显示的按钮，或添加自己的按钮" onClose={() => setSheet(null)}>
          <ButtonsEditor />
        </Sheet>
      )}
      {showModelSheet && (
        <ModelSheet
          current={model}
          profile={profile}
          codex={codex}
          onPick={pickModel}
          onPicker={() => {
            closeModelSheet();
            void slash('/model');
          }}
          onClose={closeModelSheet}
        />
      )}
      {sheet === 'more' && (
        <MoreSheet
          commands={commands}
          agent={session.agent}
          onPick={(name) => {
            setSheet(null);
            void slash(`/${name}`);
          }}
          onClose={() => setSheet(null)}
        />
      )}
    </>
  );
}

function ModelSheet({
  current,
  profile,
  codex,
  onPick,
  onPicker,
  onClose,
}: {
  current: string | null;
  profile: ProfileSummary | undefined;
  codex: boolean;
  onPick: (m: string) => void;
  onPicker: () => void;
  onClose: () => void;
}) {
  const [custom, setCustom] = useState('');
  const options = [...new Set([profile?.model, current, ...(codex ? [] : MODEL_ALIASES)].filter((m): m is string => !!m))];
  // 当前模型已经以完整 id 列出时，不再列它的别名
  const rows = options.filter((m) => m === current || !modelMatches(m, current));
  return (
    <Sheet
      title="切换模型"
      note={
        codex
          ? '只影响这个会话，下一轮生效。模型名要在这条线路的模型列表里；不确定时点“在终端里选”，用 codex 自己的列表。'
          : '会话中途换模型，终端会先问是否切换（要重新读一遍历史，更慢也更费 token），按 ⏎ 确认。新模型也会成为该账号新会话的默认值。'
      }
      onClose={onClose}
    >
      <div role="radiogroup" aria-label="模型" className="profiles">
        {rows.map((m) => (
          <button key={m} type="button" role="radio" aria-checked={modelMatches(m, current)} className="row" onClick={() => onPick(m)}>
            <span className="stack">
              <span className="t mono">{m}</span>
              {profile?.model && modelMatches(profile.model, m) && <span className="d">启动配置里的模型</span>}
            </span>
          </button>
        ))}
      </div>
      <form
        className="custom-model"
        onSubmit={(e) => {
          e.preventDefault();
          onPick(custom);
        }}
      >
        <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder={codex ? '其他模型名，如 gpt-6-luna' : '其他模型名，如 claude-opus-5-5[1m]'} aria-label="其他模型名" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
        <button type="submit" className="cmd" disabled={!custom.trim()}>
          切换
        </button>
      </form>
      {codex && (
        <button type="button" className="cmd picker" onClick={onPicker}>
          在终端里选
        </button>
      )}
    </Sheet>
  );
}

function MoreSheet({ commands, agent, onPick, onClose }: { commands: CommandCount[]; agent: AgentKind; onPick: (name: string) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const rows = rankCommands(commands, q, agent);
  return (
    <Sheet title="更多命令" note="按你用过的次数排序；思考深度、模型、压缩和侧边对话在主界面上。点一下直接发送，要带参数就在输入框里打。" onClose={onClose}>
      <input className="search" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索命令" aria-label="搜索命令" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
      <div className="cmds">
        {rows.map((r) => (
          <button key={r.name} type="button" className="row" onClick={() => onPick(r.name)}>
            <span className="stack">
              <span className="t mono">/{r.name}</span>
              {r.desc && <span className="d">{r.desc}</span>}
            </span>
            <span className="cmd-right">
              {r.interactive && <span className="cmd-tag">终端</span>}
              {r.count > 0 && <span className="meta">用过 {r.count} 次</span>}
            </span>
          </button>
        ))}
        {!rows.length && <p className="empty">没有匹配的命令。也可以直接在输入框里打 /命令。</p>}
      </div>
    </Sheet>
  );
}
