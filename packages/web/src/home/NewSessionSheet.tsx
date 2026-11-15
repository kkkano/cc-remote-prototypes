// 新会话面板：先选启动配置，再填目录、effort 和开关。
import { useMemo, useState } from 'react';
import type { ProfileSummary } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { EffortSlider } from '../ui/EffortSlider.tsx';
import { Sheet } from '../ui/Sheet.tsx';

const RECENT_KEY = 'ccremote.recentCwds';
const LAST_PROFILE_KEY = 'ccremote.lastProfile';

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
  const presets = useMemo(() => [...new Set([...(profile?.cwdPresets ?? []), ...recentCwds()])], [profile]);
  const skipPermissions = skip ?? profile?.skipPermissions ?? false;

  const launch = async () => {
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
      {profile && (
        <form
          className="launch-opts"
          onSubmit={(e) => {
            e.preventDefault();
            void launch();
          }}
        >
          <label className="field">
            <span>项目目录</span>
            <input value={cwd} onChange={(e) => setCwd(e.target.value)} list="cwd-presets" placeholder="E:/projects/finsight" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
            <datalist id="cwd-presets">
              {presets.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </label>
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
