import { useEffect, useState } from 'react';
import { DesktopStatus } from '../home/DesktopStatus.tsx';
import { Home } from '../home/Home.tsx';
import { QuotaView } from '../home/QuotaView.tsx';
import { PairView, codeFromHash } from '../pair/PairView.tsx';
import { Settings } from '../settings/Settings.tsx';
import { SessionView } from '../session/SessionView.tsx';
import { conn, useConn } from '../lib/conn.ts';
import { IconX } from '../ui/Icons.tsx';
import { ConnectionCheck } from './ConnectionCheck.tsx';

function useHashRoute(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => {
      if (location.hash === '#/antigravity') history.replaceState(history.state, '', '#/history');
      setHash(location.hash);
    };
    on();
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
  const [checking, setChecking] = useState(false);
  const check = () => setChecking(true);
  const m = /^#\/s\/([A-Za-z0-9_-]+)/.exec(hash);
  const session = m ? st.sessions.find((s) => s.sid === m[1]) : undefined;
  // 后台程序重启时中断的会话没有终端可看，回到首页操作。
  useEffect(() => {
    if (session?.interrupted) location.hash = '#/';
  }, [session?.interrupted]);
  const banner = STATUS_TEXT[st.status];
  const needPair = codeFromHash(hash) !== null || st.status === 'no-token' || st.status === 'unauthorized';

  const page = needPair ? (
    <PairView onCheck={check} checking={checking} />
  ) : hash.startsWith('#/settings') ? (
    <Settings onCheck={check} />
  ) : hash.startsWith('#/quotas') ? (
    <QuotaView />
  ) : m ? (
    session ? (
      <SessionView key={session.sid} session={session} />
    ) : m[1]?.startsWith('ag_') && st.antigravity && st.antigravity.status !== 'online' ? (
      <div className="empty">
        <DesktopStatus status={st.antigravity.status} />
        <a href={hash.endsWith('/history') ? '#/history' : '#/'}>返回会话列表</a>
      </div>
    ) : st.status === 'open' ? (
      <p className="empty">
        这个会话不存在了。<a href="#/">返回会话列表</a>
      </p>
    ) : null
  ) : (
    <Home key={hash} showHistory={hash === '#/history'} />
  );

  return (
    <div className="app">
      {banner && !needPair && <div className={`conn conn-${st.status}`}>{banner}
        <button type="button" onClick={check}>连接检查</button>
      </div>}
      {st.refreshRequired && <div className="version-warning" role="status">后台版本已变化（{st.serverVersion}），请先保存草稿再手动刷新。
        <button type="button" className="cmd" onClick={() => location.reload()}>手动刷新</button>
      </div>}
      {page}
      {checking && <ConnectionCheck onClose={() => setChecking(false)} />}
      <div className="toasts" aria-live="polite">
        {st.notices.map((n) => (
          <div key={n.id} className={`toast toast-${n.level}${n.undo ? ' toast-action' : ''}`} role={n.level === 'error' ? 'alert' : 'status'}>
            <span className="toast-dot" aria-hidden="true" />
            <span className="toast-text">{n.text}</span>
            {n.undo && <button className="toast-undo" type="button" onClick={() => {
              n.undo?.();
              conn.dismissNotice(n.id);
            }}>撤销</button>}
            <button
              type="button"
              className="toast-close"
              aria-label="关闭提示"
              onClick={() => conn.dismissNotice(n.id)}
            >
              <IconX size={13} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
