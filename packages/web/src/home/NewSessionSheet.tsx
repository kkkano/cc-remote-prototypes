// 新会话面板：先选启动配置，再选目录（可浏览电脑上的文件夹）、effort 和开关；
// 按 Profile 列出全部项目或指定目录的 Claude/Codex 记录，退出外部终端后才能恢复。
import { useEffect, useMemo, useState } from 'react';
import type { ConversationSummary, ProfileSummary } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { ago, useNow } from '../lib/time.ts';
import { EffortSlider } from '../ui/EffortSlider.tsx';
import { AgentMark, IconChevronDown, IconSearch, IconX } from '../ui/Icons.tsx';
import { Sheet } from '../ui/Sheet.tsx';
import { DirBrowser } from './DirBrowser.tsx';

const RECENT_KEY = 'ccremote.recentCwds';
const LAST_PROFILE_KEY = 'ccremote.lastProfile';
/** 输入目录时停顿这么久再查已有对话 */
const CONVO_DEBOUNCE_MS = 400;

function recentCwds(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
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
  const [picked, setPicked] = useState(() => {
    const last = localStorage.getItem(LAST_PROFILE_KEY);
    return profiles.some((p) => p.name === last) ? last! : profiles.length === 1 ? profiles[0]!.name : '';
  });
  const profile = profiles.find((p) => p.name === picked);
  const [cwd, setCwd] = useState(() => recentCwds()[0] ?? '');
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
  const presets = useMemo(() => [...new Set([...(profile?.cwdPresets ?? []), ...recentCwds()])], [profile]);
  const skipPermissions = skip ?? profile?.skipPermissions ?? false;
  const filteredConvos = useMemo(() => {
    if (!convos) return [];
    const q = convoQuery.trim().toLowerCase();
    if (!q) return convos;
    return convos.filter(
      (c) => c.title.toLowerCase().includes(q) || c.cwd.toLowerCase().includes(q) || c.id.toLowerCase().includes(q),
    );
  }, [convos, convoQuery]);

  useEffect(() => {
    const dir = cwd.trim();
    setConvos(null);
    setConvoError('');
    if (!profile || (scope === 'cwd' && !dir)) return;
    let live = true;
    const t = window.setTimeout(() => {
      conn
        .api<{ list: ConversationSummary[] }>(`/api/conversations?profile=${encodeURIComponent(profile.name)}${scope === 'cwd' ? `&cwd=${encodeURIComponent(dir)}` : ''}`)
        .then((r) => live && setConvos(r.list))
        .catch((e: Error) => live && setConvoError(e.message));
    }, CONVO_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [cwd, profile, scope]);

  const launch = async (conversation?: ConversationSummary) => {
    const dir = conversation?.cwd ?? cwd.trim();
    if (!profile || !dir) return;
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
      localStorage.setItem(RECENT_KEY, JSON.stringify([dir, ...recentCwds().filter((c) => c !== dir)].slice(0, 8)));
      localStorage.setItem(LAST_PROFILE_KEY, profile.name);
      onClose();
      if (sid) location.hash = `#/s/${sid}`;
    } catch (e) {
      conn.notify('error', (e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Sheet title="新会话" onClose={onClose}>
      <div role="radiogroup" aria-label="启动配置" className={`profiles${profiles.length >= 2 ? ' profiles-grid' : ''}`}>
        {profiles.map((p) => (
          <button key={p.name} type="button" role="radio" aria-checked={p.name === picked} className="row profile-card" onClick={() => setPicked(p.name)}>
            <AgentMark agent={p.agent} model={p.model} size={18} />
            <span className="stack">
              <span className="t">{p.name}</span>
              <span className="d truncate">{describe(p)}</span>
            </span>
          </button>
        ))}
      </div>
      {profile && browsing && (
        <DirBrowser
          start={cwd.trim()}
          onCancel={() => setBrowsing(false)}
          onPick={(p) => {
            setCwd(p);
            setBrowsing(false);
          }}
        />
      )}
      {profile && !browsing && (
        <form
          className="launch-opts"
          onSubmit={(e) => {
            e.preventDefault();
            void launch();
          }}
        >
          <label className="field">
            <span>项目目录</span>
            <span className="cwd-row">
              <input value={cwd} onChange={(e) => setCwd(e.target.value)} list="cwd-presets" placeholder="~/workspace/my-app" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
              <button type="button" className="cmd cwd-browse" onClick={() => setBrowsing(true)}>
                浏览…
              </button>
            </span>
            <datalist id="cwd-presets">
              {presets.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </label>

          <div className="launch-section">
            <div className="launch-sec-head">
              <span className="launch-sec-title">恢复最近记录</span>
              <div className="k-seg convo-seg" role="group" aria-label="历史记录范围">
                <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>全部项目</button>
                <button type="button" aria-pressed={scope === 'cwd'} onClick={() => setScope('cwd')}>当前项目</button>
              </div>
            </div>
            {convoError && <p className="field-err" role="alert">{convoError}</p>}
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
                          <button key={c.id} type="button" className="row convo-item" disabled={busy} onClick={() => void launch(c)}>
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

          <div className="launch-sticky-foot">
            <button type="submit" className="primary" disabled={busy || !cwd.trim()}>
              {busy ? '启动中…' : '启动'}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
