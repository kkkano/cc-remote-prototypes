// 新会话面板：先选启动配置，再选目录（可浏览电脑上的文件夹）、effort 和开关；
// 按 Profile 列出全部项目或指定目录的 Claude/Codex 记录，退出外部终端后才能恢复。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ConversationSummary, LaunchCheck, ProfileSummary } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { ago, useNow } from '../lib/time.ts';
import { EffortSlider } from '../ui/EffortSlider.tsx';
import { AgentMark, IconCheck, IconChevronDown, IconFolder, IconSearch, IconX } from '../ui/Icons.tsx';
import { Sheet } from '../ui/Sheet.tsx';
import { DirBrowser } from './DirBrowser.tsx';

const RECENT_KEY = 'ccremote.recentCwds';
const LAST_PROFILE_KEY = 'ccremote.lastProfile';
const LAUNCHES_KEY = 'ccremote.recentLaunches';
type RecentLaunch = { profile: string; cwd: string };
/** 输入目录时停顿这么久再查已有对话 */
const CONVO_DEBOUNCE_MS = 400;

function recentLaunches(): RecentLaunch[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(LAUNCHES_KEY) ?? 'null');
    if (Array.isArray(stored)) {
      return stored.filter((item) => typeof item?.profile === 'string' && typeof item.cwd === 'string' && item.cwd.trim());
    }
    // 旧版本仅能确定最近一次的配对，其他目录仍作为手动候选。
    const last = localStorage.getItem(LAST_PROFILE_KEY);
    const dirs: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    if (!Array.isArray(dirs)) return [];
    return dirs.filter((dir) => typeof dir === 'string' && dir.trim())
      .map((cwd, index) => ({ profile: index === 0 && last ? last : '', cwd }));
  } catch {
    return [];
  }
}

function rememberLaunch(profile: string, cwd: string) {
  const others = recentLaunches().filter((item) => item.profile !== profile || item.cwd !== cwd);
  try {
    localStorage.setItem(LAUNCHES_KEY, JSON.stringify([{ profile, cwd }, ...others].slice(0, 16)));
  } catch { /* 本机存储受限时仍进入已启动的会话。 */ }
}

async function checkLaunch(profile: string, cwd: string): Promise<LaunchCheck> {
  if (!conn.state.capabilities.includes('launch-check')) return {};
  return conn.api<LaunchCheck>(`/api/launch-check?profile=${encodeURIComponent(profile)}&cwd=${encodeURIComponent(cwd)}`);
}

function describe(p: ProfileSummary): string {
  return [p.model ? p.model : '默认模型', p.effort ? p.effort : null].filter(Boolean).join(' · ');
}

function shortCwd(cwd: string): string {
  const clean = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || cwd;
}

export function NewSessionSheet({ profiles, onClose }: { profiles: ProfileSummary[]; onClose: () => void }) {
  const [recent] = useState(recentLaunches);
  const lastName = recent[0]?.profile;
  const last = profiles.find((p) => p.name === lastName);
  const ordered = last ? [last, ...profiles.filter((p) => p !== last)] : profiles;
  const [picked, setPicked] = useState(last?.name ?? (!lastName && profiles.length === 1 ? profiles[0]!.name : ''));
  const profile = profiles.find((p) => p.name === picked);
  const [cwd, setCwd] = useState(() => last ? recent[0]!.cwd : '');
  const [problem, setProblem] = useState<'engine' | 'cwd' | null>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const directory = useRef<HTMLInputElement>(null);
  const focusField = useRef(true);
  const [effort, setEffort] = useState('');
  const [skip, setSkip] = useState<boolean | null>(null);
  const [debug, setDebug] = useState(false);
  const [busy, setBusy] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [convos, setConvos] = useState<ConversationSummary[] | null>(null);
  const [scope, setScope] = useState<'all' | 'cwd'>('all');
  const [convoQuery, setConvoQuery] = useState('');
  const [convosOpen, setConvosOpen] = useState(true);
  const [convoError, setConvoError] = useState('');
  const now = useNow(60_000);
  const presets = [...new Set([...recent.filter((r) => r.profile === picked).map((r) => r.cwd), ...(profile?.cwdPresets ?? []), ...recent.map((r) => r.cwd)])];
  const skipPermissions = skip ?? profile?.skipPermissions ?? false;
  const filteredConvos = useMemo(() => {
    if (!convos) return [];
    const q = convoQuery.trim().toLowerCase();
    if (!q) return convos;
    return convos.filter(
      (c) => c.title.toLowerCase().includes(q) || c.cwd.toLowerCase().includes(q) || c.id.toLowerCase().includes(q),
    );
  }, [convos, convoQuery]);

  const choose = (next: ProfileSummary) => {
    if (next.name === picked) return;
    setPicked(next.name);
    setCwd(recent.find((r) => r.profile === next.name)?.cwd ?? '');
    setEffort('');
    setSkip(null);
    setDebug(false);
    setConvoQuery('');
    setBrowsing(false);
    setProblem(null);
    focusField.current = true;
  };

  // 自动填入的长路径优先露出项目名，编辑时保留光标位置。
  useLayoutEffect(() => {
    const field = directory.current;
    if (field && field !== document.activeElement) field.scrollLeft = field.scrollWidth;
  }, [picked, cwd, browsing]);

  useEffect(() => {
    if (!profile || browsing || busy) return;
    let live = true;
    const dir = cwd.trim();
    const initial = focusField.current;
    if (!dir && initial) directory.current?.focus();
    const timer = window.setTimeout(async () => {
      const check = await checkLaunch(profile.name, dir).catch((): LaunchCheck => ({}));
      if (!live) return;
      const error = check.engineAvailable === false ? 'engine' : check.directoryExists === false ? 'cwd' : null;
      setProblem(error);
      if (initial && error) (error === 'engine' ? selected : directory).current?.focus();
      focusField.current = false;
    }, initial ? 0 : 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [profile, cwd, busy, browsing]);

  const historyDir = scope === 'cwd' ? cwd.trim() : null;
  useEffect(() => {
    setConvos(null);
    setConvoError('');
    if (!profile || historyDir === '') return;
    let live = true;
    const t = window.setTimeout(() => {
      conn
        .api<{ list: ConversationSummary[] }>(`/api/conversations?profile=${encodeURIComponent(profile.name)}${historyDir ? `&cwd=${encodeURIComponent(historyDir)}` : ''}`)
        .then((r) => live && setConvos(r.list))
        .catch((e: Error) => live && setConvoError(e.message));
    }, historyDir ? CONVO_DEBOUNCE_MS : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [historyDir, profile]);

  const launch = async (conversation?: ConversationSummary) => {
    const dir = conversation?.cwd ?? cwd.trim();
    if (!profile || !dir || busy || problem === 'engine' || (!conversation && problem === 'cwd')) return;
    setBusy(true);
    try {
      const sid = await conn.request('launch', {
        profile: profile.name,
        cwd: dir,
        ...(effort ? { effort } : {}),
        skipPermissions,
        ...(debug ? { debug } : {}),
        ...(conversation ? { resume: conversation.id } : {}),
      });
      rememberLaunch(profile.name, dir);
      onClose();
      if (sid) location.hash = `#/s/${sid}`;
    } catch (e) {
      conn.notify('error', (e as Error).message);
      if (conversation) setCwd(dir);
      focusField.current = true;
      setBusy(false);
    }
  };

  return (
    <Sheet title="新会话" onClose={onClose} footer={profile && !browsing && (
      <div className="launch-sticky-foot">
        <button type="submit" form="launch-session" className="primary" disabled={busy || !cwd.trim() || !!problem}>
          {busy ? '启动中…' : '启动'}
        </button>
      </div>
    )}>
      {!profiles.length && <p role="alert" className="field-err" tabIndex={-1} data-autofocus>电脑没有启动配置。请在电脑上运行 ccremote doctor，按提示配置 Claude 或 Codex，然后重启后台。</p>}
      {!!profiles.length && !profile && (
        <p className={lastName ? 'field-err' : 'field-note'}>{lastName ? '上次的配置已不可用，请重新选择' : '选择启动配置'}</p>
      )}
      <div role="radiogroup" aria-label="启动配置" className={`profiles${profiles.length >= 2 ? ' profiles-grid' : ''}`}>
        {ordered.map((p) => (
          <button key={p.name} type="button" role="radio" aria-checked={p.name === picked} className="row profile-card"
            disabled={busy} ref={p.name === picked ? selected : undefined} onClick={() => choose(p)}
            aria-invalid={p.name === picked && problem === 'engine'}>
            <AgentMark agent={p.agent} model={p.model} size={24} />
            <span className="stack">
              <span className="t truncate">{p.name}</span>
              <span className="d truncate">{describe(p)}</span>
            </span>
            {p.name === picked && <span className="profile-check"><IconCheck size={13} /></span>}
          </button>
        ))}
      </div>
      {problem === 'engine' && <p role="alert" className="field-err">电脑找不到此配置的启动程序，请切换配置或在电脑上检查引擎。</p>}
      {profile && browsing && (
        <DirBrowser
          start={cwd.trim()}
          onCancel={() => setBrowsing(false)}
          onPick={(p) => {
            setCwd(p);
            if (problem === 'cwd') setProblem(null);
            setBrowsing(false);
          }}
        />
      )}
      {profile && !browsing && (
        <form
          id="launch-session"
          className="launch-opts"
          onSubmit={(e) => {
            e.preventDefault();
            void launch();
          }}
        >
          <label className="field">
            <span>项目目录</span>
            <span className="cwd-row">
              <input ref={directory} value={cwd} disabled={busy} aria-label="项目目录" aria-invalid={problem === 'cwd'}
                onChange={(e) => {
                  focusField.current = false;
                  setCwd(e.target.value);
                  if (problem === 'cwd') setProblem(null);
                }} list="cwd-presets" placeholder="~/workspace/my-app" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
              <button type="button" className="cmd cwd-browse" disabled={busy} onClick={() => setBrowsing(true)}>
                <IconFolder size={16} />浏览…
              </button>
            </span>
            <datalist id="cwd-presets">
              {presets.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </label>
          {problem === 'cwd' && <p role="alert" className="field-err">项目目录不存在或无法访问，请浏览并重新选择。</p>}

          <div className="launch-section">
            <div className="launch-sec-head">
              <span className="launch-sec-title">恢复最近记录</span>
              <div className="k-seg convo-seg" role="group" aria-label="历史记录范围">
                <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>全部项目</button>
                <button type="button" aria-pressed={scope === 'cwd'} onClick={() => setScope('cwd')}>当前项目</button>
              </div>
            </div>
            {convoError && <p className="field-err" role="alert">{convoError}</p>}
            {!convos && !convoError && <p className="field-note" role="status">{historyDir === '' ? '选择目录后查看此项目的记录' : '正在读取最近记录…'}</p>}
            {convos?.length === 0 && <p className="field-note">所选范围内没有可恢复的最近记录</p>}
            {!!convos?.length && (
              <div className={`convos convos-box${convosOpen ? ' open' : ''}`}>
                <button
                  type="button"
                  className="convos-toggle"
                  aria-expanded={convosOpen}
                  onClick={() => setConvosOpen((o) => !o)}
                >
                  <span className="convos-toggle-left">
                    <span className="field-note">{profile.agent}</span>
                    <span className="convos-count">
                      {convoQuery.trim() ? `${filteredConvos.length}/${convos.length}` : convos.length}
                    </span>
                  </span>
                  <span className="convos-toggle-right">
                    <span>{convosOpen ? '收起' : '展开'}</span>
                    <IconChevronDown size={13} />
                  </span>
                </button>
                {convosOpen && (
                  <>
                    <div className="convos-search-wrap">
                      <IconSearch size={14} />
                      <input
                        type="search"
                        className="convos-search"
                        value={convoQuery}
                        onChange={(e) => setConvoQuery(e.target.value)}
                        placeholder="搜索标题、目录或 ID…"
                        aria-label="搜索历史对话"
                        spellCheck={false}
                        autoCapitalize="off"
                        autoCorrect="off"
                      />
                      {convoQuery && (
                        <button
                          type="button"
                          className="convos-search-clear"
                          aria-label="清空搜索"
                          onClick={() => setConvoQuery('')}
                        >
                          <IconX size={12} />
                        </button>
                      )}
                    </div>
                    <div className="convos-scroll" role="region" aria-label="可恢复的历史对话列表">
                      {filteredConvos.length > 0 ? (
                        filteredConvos.map((c) => (
                          <button key={c.id} type="button" className="row convo-item" disabled={busy || problem === 'engine'} onClick={() => void launch(c)}>
                            <span className="stack">
                              <span className="convo-top">
                                <span className="t truncate">{c.title}</span>
                                <span className="meta">{ago(c.updatedAt, now)}</span>
                              </span>
                              <span className="d convo-sub truncate">
                                <span className="mono">{shortCwd(c.cwd)}</span>
                                <span aria-hidden="true">·</span>
                                <span className="mono">{c.id.slice(0, 8)}</span>
                              </span>
                            </span>
                          </button>
                        ))
                      ) : (
                        <p className="convos-empty">没有匹配「{convoQuery.trim()}」的历史对话</p>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
            <p className="resume-note" role="note">需先退出电脑终端中的同一会话再恢复，无法直接接管运行中的外部终端。</p>
          </div>

          <div className="launch-divider" />

          <EffortSlider value={effort} onChange={setEffort} fallback={profile.effort} />

          <div className="launch-switches">
            <label className="switch">
              <span>跳过权限确认</span>
              <input type="checkbox" checked={skipPermissions} onChange={(e) => setSkip(e.target.checked)} />
            </label>
            <label className="switch">
              <span>调试日志</span>
              <input type="checkbox" checked={debug} onChange={(e) => setDebug(e.target.checked)} />
            </label>
          </div>

        </form>
      )}
    </Sheet>
  );
}
