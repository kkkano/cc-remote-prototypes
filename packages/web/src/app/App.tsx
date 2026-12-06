import { useEffect, useState } from 'react';
import { Home } from '../home/Home.tsx';
import { QuotaView } from '../home/QuotaView.tsx';
import { PairView, codeFromHash } from '../pair/PairView.tsx';
import { Settings } from '../settings/Settings.tsx';
import { SessionView } from '../session/SessionView.tsx';
import { useConn } from '../lib/conn.ts';

function useHashRoute(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
}

const STATUS_TEXT = {
  connecting: '正在连接电脑…',
  closed: '和电脑的连接断开了，正在重连',
  unauthorized: '',
  'no-token': '',
  open: '',
} as const;

export function App() {
  const st = useConn();
  const hash = useHashRoute();
  const m = /^#\/s\/([A-Za-z0-9_-]+)/.exec(hash);
  const session = m ? st.sessions.find((s) => s.sid === m[1]) : undefined;
  // 后台程序重启时中断的会话没有终端可看，只能在首页恢复或移除
  useEffect(() => {
    if (session?.interrupted) location.hash = '#/';
  }, [session?.interrupted]);
  const banner = STATUS_TEXT[st.status];
  const needPair = codeFromHash(hash) !== null || st.status === 'no-token' || st.status === 'unauthorized';

  const page = needPair ? (
    <PairView revoked={st.status === 'unauthorized'} />
  ) : hash.startsWith('#/settings') ? (
    <Settings />
  ) : hash.startsWith('#/quotas') ? (
    <QuotaView />
  ) : m ? (
    session ? (
      <SessionView key={session.sid} session={session} />
    ) : st.status === 'open' ? (
      <p className="empty">
        这个会话不存在了。<a href="#/">返回会话列表</a>
      </p>
    ) : null
  ) : (
    <Home />
  );

  return (
    <div className="app">
      {banner && <div className={`conn conn-${st.status}`}>{banner}</div>}
      {st.refreshRequired && <div className="version-warning" role="status">后台版本已变化（{st.serverVersion}），请先保存草稿再手动刷新。
        <button type="button" className="cmd" onClick={() => location.reload()}>手动刷新</button>
      </div>}
      {page}
      <div className="toasts" aria-live="polite">
        {st.notices.map((n) => (
          <div key={n.id} className={`toast toast-${n.level}`}>
            {n.text}
          </div>
        ))}
      </div>
    </div>
  );
}
