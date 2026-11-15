// M1 的临时首页：会话列表 + 新会话。M2 换成原型 C 的驾驶舱。
import { useMemo, useState } from 'react';
import type { SessionInfo } from '@ccremote/protocol';
import { conn, useConn } from '../lib/conn.ts';
import { STATE_LABEL } from '../lib/labels.ts';

const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
const RECENT_KEY = 'ccremote.recentCwds';

function recentCwds(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}

function SessionCard({ s }: { s: SessionInfo }) {
  return (
    <li className={`card st-${s.state}`}>
      <a href={`#/s/${s.sid}`}>
        <div className="row">
          <b>{s.title}</b>
          <span className={`chip st-${s.state}`}>{STATE_LABEL[s.state]}</span>
        </div>
        <div className="meta">
          {s.profile}
          {s.model ? ` · ${s.model.replace(/^claude-/, '')}` : ''}
          {s.effort ? ` · ${s.effort}` : ''}
          {s.ctx != null ? ` · ctx ${s.ctx}%` : ''}
        </div>
        {s.activity && <div className="activity">{s.activity}</div>}
      </a>
    </li>
  );
}

export function Home() {
  const st = useConn();
  const [profile, setProfile] = useState('');
  const [cwd, setCwd] = useState(() => recentCwds()[0] ?? '');
  const [effort, setEffort] = useState('');
  const [busy, setBusy] = useState(false);
  const chosen = st.profiles.find((p) => p.name === profile) ?? st.profiles[0];
  const presets = useMemo(() => [...new Set([...(chosen?.cwdPresets ?? []), ...recentCwds()])], [chosen]);
  const sessions = [...st.sessions].sort((a, b) => Number(a.state === 'exited') - Number(b.state === 'exited') || b.lastEventAt - a.lastEventAt);

  const launch = async () => {
    if (!chosen || !cwd.trim()) return;
    setBusy(true);
    try {
      const sid = await conn.request('launch', { profile: chosen.name, cwd: cwd.trim(), ...(effort ? { effort } : {}) });
      localStorage.setItem(RECENT_KEY, JSON.stringify([cwd.trim(), ...recentCwds().filter((c) => c !== cwd.trim())].slice(0, 8)));
      if (sid) location.hash = `#/s/${sid}`;
    } catch (e) {
      conn.notify('error', (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="home">
      <header className="home-head">
        <h1>会话</h1>
        <span className="muted">{st.serverVersion ? `ccremote ${st.serverVersion}` : ''}</span>
      </header>

      {sessions.length ? (
        <ul className="cards">
          {sessions.map((s) => (
            <SessionCard key={s.sid} s={s} />
          ))}
        </ul>
      ) : (
        <p className="empty">还没有会话。在下面选一个启动配置和项目目录，开一个新会话。</p>
      )}

      <form
        className="launch"
        onSubmit={(e) => {
          e.preventDefault();
          void launch();
        }}
      >
        <h2>新会话</h2>
        <label>
          启动配置
          <select value={chosen?.name ?? ''} onChange={(e) => setProfile(e.target.value)}>
            {st.profiles.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}（{p.agent}）
              </option>
            ))}
          </select>
        </label>
        <label>
          项目目录
          <input value={cwd} onChange={(e) => setCwd(e.target.value)} list="cwd-presets" placeholder="E:/projects/finsight" spellCheck={false} autoCapitalize="off" />
          <datalist id="cwd-presets">
            {presets.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </label>
        <label>
          effort
          <select value={effort} onChange={(e) => setEffort(e.target.value)}>
            {EFFORTS.map((x) => (
              <option key={x} value={x}>
                {x || '按启动配置'}
              </option>
            ))}
          </select>
        </label>
        <p className="hint">第一次在某个目录启动时，claude 会先问是否信任这个文件夹，默认选项是“退出”。进会话后按 ↓ 再按 ⏎ 选“信任”。</p>
        <button type="submit" className="primary" disabled={busy || !chosen || !cwd.trim() || st.status !== 'open'}>
          {busy ? '启动中…' : '启动'}
        </button>
      </form>
    </div>
  );
}
