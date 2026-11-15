// 新会话面板：先选启动配置，再选目录（可浏览电脑上的文件夹）、effort 和开关；
// 目录下已有的 claude 对话会列出来，点一下用 --resume 接着聊。
import { useEffect, useMemo, useState } from 'react';
import type { ConversationSummary, ProfileSummary } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { ago, useNow } from '../lib/time.ts';
import { EffortSlider } from '../ui/EffortSlider.tsx';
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
  return [p.model ? `模型 ${p.model}` : '默认模型', p.effort ? `effort ${p.effort}` : null].filter(Boolean).join('，');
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
  const now = useNow(60_000);
  const presets = useMemo(() => [...new Set([...(profile?.cwdPresets ?? []), ...recentCwds()])], [profile]);
  const skipPermissions = skip ?? profile?.skipPermissions ?? false;

  useEffect(() => {
    const dir = cwd.trim();
    setConvos(null);
    if (!profile || !dir) return;
    let live = true;
    const t = window.setTimeout(() => {
      conn
        .api<{ list: ConversationSummary[] }>(`/api/conversations?profile=${encodeURIComponent(profile.name)}&cwd=${encodeURIComponent(dir)}`)
        .then((r) => live && setConvos(r.list))
        .catch(() => live && setConvos([]));
    }, CONVO_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [cwd, profile]);

  const launch = async (resume?: string) => {
    if (!profile || !cwd.trim()) return;
    setBusy(true);
    try {
      const dir = cwd.trim();
      const sid = await conn.request('launch', {
        profile: profile.name,
        cwd: dir,
        ...(effort ? { effort } : {}),
        skipPermissions,
        ...(debug ? { debug } : {}),
        ...(resume ? { resume } : {}),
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
    <Sheet title="新会话" note="选一个启动配置；登录方式和线路的差别都写在配置里" onClose={onClose}>
      <div role="radiogroup" aria-label="启动配置" className="profiles">
        {profiles.map((p) => (
          <button key={p.name} type="button" role="radio" aria-checked={p.name === picked} className="row" onClick={() => setPicked(p.name)}>
            <span className="stack">
              <span className="t">{p.name}</span>
              <span className="d">{describe(p)}</span>
            </span>
            <span className={`tag agent-${p.agent}`}>{p.agent}</span>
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
              <input value={cwd} onChange={(e) => setCwd(e.target.value)} list="cwd-presets" placeholder="E:/projects/finsight" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
              <button type="button" className="cmd" onClick={() => setBrowsing(true)}>
                浏览…
              </button>
            </span>
            <datalist id="cwd-presets">
              {presets.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </label>
          {!!convos?.length && (
            <div className="convos">
              <span className="field-note">这个文件夹下已有的对话，点一下接着聊（--resume）</span>
              {convos.map((c) => (
                <button key={c.id} type="button" className="row" disabled={busy} onClick={() => void launch(c.id)}>
                  <span className="stack">
                    <span className="t">{c.title}</span>
                    <span className="d mono">{c.id.slice(0, 8)}</span>
                  </span>
                  <span className="meta">{ago(c.updatedAt, now)}</span>
                </button>
              ))}
            </div>
          )}
          <EffortSlider value={effort} onChange={setEffort} fallback={profile.effort} />
          <label className="switch">
            跳过权限确认
            <input type="checkbox" checked={skipPermissions} onChange={(e) => setSkip(e.target.checked)} />
          </label>
          <label className="switch">
            调试日志
            <input type="checkbox" checked={debug} onChange={(e) => setDebug(e.target.checked)} />
          </label>
          <p className="hint">第一次在某个目录启动时，claude 会先问是否信任这个文件夹，默认选项是“退出”。进会话后按 ↓ 再按 ⏎ 选“信任”。</p>
          <button type="submit" className="primary" disabled={busy || !cwd.trim()}>
            {busy ? '启动中…' : '启动'}
          </button>
        </form>
      )}
    </Sheet>
  );
}
