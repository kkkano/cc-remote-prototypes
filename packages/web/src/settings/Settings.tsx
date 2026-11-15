// 设置页：通知开关、已配对的设备（吊销）、在电脑上配对新设备。
import { useCallback, useEffect, useState } from 'react';
import type { DeviceSummary } from '@ccremote/protocol';
import { conn, useConn } from '../lib/conn.ts';
import { disablePush, enablePush, pushSupport } from '../lib/pwa.ts';
import { ago, useNow } from '../lib/time.ts';
import { ButtonsEditor } from './ButtonsEditor.tsx';

const CHANNEL_LABEL: Record<string, string> = { webpush: '网页推送', feishu: '飞书机器人' };

export function Settings() {
  const st = useConn();
  const now = useNow();
  const [devices, setDevices] = useState<DeviceSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    conn
      .api<{ list: DeviceSummary[] }>('/api/devices')
      .then((r) => setDevices(r.list))
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    if (st.status === 'open') load();
  }, [st.status, load]);

  const revoke = async (d: DeviceSummary) => {
    if (!confirm(`吊销「${d.name}」？它会立即断开，要重新配对才能再用。`)) return;
    try {
      await conn.api(`/api/devices/${d.id}`, { method: 'DELETE' });
      if (!d.current) load();
    } catch (e) {
      conn.notify('error', (e as Error).message);
    }
  };

  return (
    <div className="home settings">
      <header className="bar-top">
        <a className="back" href="#/" aria-label="返回会话列表">
          ‹
        </a>
        <div className="title">
          <b>设置</b>
          <span className="sub">{st.device ? `当前设备：${st.device.name}` : ''}</span>
        </div>
      </header>

      <h2 className="sec">通知</h2>
      <PushPanel />

      <h2 className="sec">会话页快捷按钮</h2>
      <div className="panel-pad">
        <ButtonsEditor />
      </div>

      {st.device?.local && (
        <>
          <h2 className="sec">配对新设备</h2>
          <PairPanel />
        </>
      )}

      <h2 className="sec">已配对的设备</h2>
      {error && <p className="empty err-text">{error}</p>}
      <ul className="devices">
        {devices?.map((d) => (
          <li key={d.id} className="row">
            <span className="stack">
              <span className="t">
                {d.name}
                {d.current && <span className="tag">当前</span>}
              </span>
              <span className="d">
                {d.local ? '用本机令牌访问，不能吊销' : `${ago(d.lastSeenAt, now)}用过`}
                {d.push ? '，通知已开' : ''}
              </span>
            </span>
            {!d.local && (
              <button type="button" className="cmd danger" onClick={() => revoke(d)}>
                吊销
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="settings-foot">
        ccremote {st.serverVersion ?? ''}。手机丢了：在电脑上运行 <code>ccremote devices</code> 找到它，再 <code>ccremote devices revoke &lt;id&gt;</code>。
      </p>
    </div>
  );
}

function PushPanel() {
  const st = useConn();
  const [busy, setBusy] = useState(false);
  const support = pushSupport();
  const on = !!st.device?.push;
  const channels = st.push?.channels ?? [];

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await fn();
      if (done) conn.notify('info', done);
    } catch (e) {
      conn.notify('error', (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const test = () =>
    run(async () => {
      const r = await conn.api<{ results: { channel: string; ok: boolean; error?: string }[] }>('/api/push/test', { method: 'POST' });
      const bad = r.results.filter((x) => !x.ok);
      if (bad.length) throw new Error(bad.map((x) => `${CHANNEL_LABEL[x.channel] ?? x.channel}发送失败：${x.error}`).join('；'));
    }, '测试通知已发出');

  return (
    <div className="panel">
      <p className="panel-text">需要确认、长任务跑完、额度用尽、会话出错或意外退出时通知你。同一会话同一类通知 1 分钟内只发一条；单个会话可以在详情页静音。</p>
      {support.ok ? (
        <div className="panel-actions">
          <button type="button" className={`cmd${on ? '' : ' primary'}`} disabled={busy || !st.push?.vapidKey} onClick={() => run(() => (on ? disablePush() : enablePush(st.push!.vapidKey)), on ? '这台设备的通知已关闭' : '这台设备的通知已开启')}>
            {on ? '关闭这台设备的通知' : '开启这台设备的通知'}
          </button>
          <button type="button" className="cmd" disabled={busy || !channels.length} onClick={test}>
            发一条测试通知
          </button>
        </div>
      ) : (
        <p className="panel-text warn-text">{support.reason}</p>
      )}
      <p className="panel-text muted">
        渠道：{channels.map((c) => CHANNEL_LABEL[c] ?? c).join('、') || '无'}
        {!channels.includes('feishu') && '。安卓手机在国内网络下可能收不到网页推送，可以在 config.yaml 里加飞书机器人（见 docs/remote-access.md）'}
      </p>
    </div>
  );
}

function PairPanel() {
  const [pair, setPair] = useState<{ code: string; expiresAt: number; url: string; qr: string; publicOrigin: string | null } | null>(null);
  const now = useNow();
  const left = pair ? Math.max(0, Math.round((pair.expiresAt - now) / 1000)) : 0;

  const create = () =>
    conn
      .api<NonNullable<typeof pair>>('/api/pair/code', { method: 'POST' })
      .then(setPair)
      .catch((e: Error) => conn.notify('error', e.message));

  return (
    <div className="panel">
      {pair && left > 0 ? (
        <div className="pair-qr">
          <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pair.qr)}`} alt={`配对二维码：${pair.url}`} width={200} height={200} />
          <div>
            <p className="pair-code mono">
              {pair.code.slice(0, 4)}-{pair.code.slice(4)}
            </p>
            <p className="panel-text">
              用手机扫码，或在手机上打开 <span className="mono">{pair.publicOrigin ?? pair.url}</span> 输入配对码。还剩 {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}。
            </p>
            {!pair.publicOrigin && <p className="panel-text warn-text">还没有配置 public_origin，这个链接只能在这台电脑上打开。手机远程访问见 docs/remote-access.md。</p>}
          </div>
        </div>
      ) : (
        <>
          <p className="panel-text">生成一个 5 分钟有效、只能用一次的配对码。只有这台电脑能发起配对。</p>
          <div className="panel-actions">
            <button type="button" className="cmd primary" onClick={create}>
              {pair ? '配对码已过期，重新生成' : '生成配对码'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
