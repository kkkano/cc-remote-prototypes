import { useEffect, useState } from 'react';
import { conn, shallowEqual, useConnSelector } from '../lib/conn.ts';
import { CLIENT_VERSION } from '../lib/version.ts';
import { Sheet } from '../ui/Sheet.tsx';

export const originProblem = '后台拒绝了当前网址。请在电脑上将 config.yaml 的 public_origin 设为手机打开的 HTTPS 源地址，保存任务后重启后台。';
export const unreachable = '当前无法联系后台。请检查手机网络和 HTTPS 入口，再在电脑上运行 ccremote doctor。';

async function checkOrigin(): Promise<string> {
  try {
    const response = await fetch('/api/connection-check', { method: 'POST', signal: AbortSignal.timeout(5000) });
    const body = await response.json().catch(() => null);
    if (response.status === 403 && body?.reason === 'origin') return originProblem;
    if (response.ok && body?.ok === true) return '后台已响应，当前网址已获允许。';
    return `入口返回 HTTP ${response.status}，无法确认来源配置。请在电脑上运行 ccremote doctor。`;
  } catch {
    return unreachable;
  }
}

export function ConnectionCheck({ onClose }: { onClose: () => void }) {
  const st = useConnSelector((s) => ({
    status: s.status,
    refreshRequired: s.refreshRequired,
    authFailure: s.authFailure,
    serverVersion: s.serverVersion,
  }), shallowEqual);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState('');
  useEffect(() => {
    let live = true;
    void checkOrigin().then((text) => { if (live) setResult(text); });
    return () => { live = false; };
  }, [attempt]);

  const retry = () => {
    setResult('');
    setAttempt((n) => n + 1);
    conn.wake();
  };
  return (
    <Sheet title="连接检查" onClose={onClose}>
      <div className="connection-check">
        <p className="panel-text mono">{location.origin}</p>
        <p role="status">{result || '正在联系后台…'}</p>
        {st.status === 'open' ? (
          <p>这台设备已通过 WebSocket 连接。{st.refreshRequired && '版本已变化，请保存草稿后手动刷新。'}</p>
        ) : conn.token ? (
          <p>WebSocket 尚未连通。请在电脑上运行 <code>ccremote doctor</code>，核对 HTTPS 代理是否转发 <code>/ws</code>。</p>
        ) : (
          <p>{st.authFailure === 'revoked' ? '这台设备已被吊销。' : st.authFailure === 'invalid' ? '这台设备的授权已失效或过期。' : '这台设备需要授权。'}请在电脑上运行 <code>ccremote pair</code> 获取新码。</p>
        )}
        <p className="panel-text muted">网页 {CLIENT_VERSION}{st.serverVersion && ` · 最近连接的后台 ${st.serverVersion}`}</p>
        <button type="button" className="cmd primary" disabled={!result} onClick={retry}>重新检查</button>
      </div>
    </Sheet>
  );
}
