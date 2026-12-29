// 设置页：外观主题（跟随系统/浅色/深色）、通知开关、快捷按钮、配对新设备与已配对设备列表。
import { useCallback, useEffect, useState } from 'react';
import type { DeviceSummary } from '@ccremote/protocol';
import { BottomNav } from '../home/BottomNav.tsx';
import { NewSessionSheet } from '../home/NewSessionSheet.tsx';
import { attentionCount } from '../lib/tasks.ts';
import { conn, shallowEqual, useConnSelector } from '../lib/conn.ts';
import { disablePush, enablePush, hasPushSubscription, pushSupport, testPush } from '../lib/pwa.ts';
import { setThemeMode, useThemeMode, type ThemeMode } from '../lib/theme.ts';
import { ago, useNow } from '../lib/time.ts';
import { setViewPrefs, useViewPrefs } from '../lib/viewPrefs.ts';
import { ButtonsEditor } from './ButtonsEditor.tsx';

const CHANNEL_LABEL: Record<string, string> = { webpush: '网页推送', feishu: '飞书机器人' };
const THEME_OPTIONS: { id: ThemeMode; label: string }[] = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
];

export function Settings({ onCheck }: { onCheck: () => void }) {
  const st = useConnSelector((s) => ({
    status: s.status,
    device: s.device,
    serverVersion: s.serverVersion,
    profiles: s.profiles,
    attention: attentionCount(s.sessions),
  }), shallowEqual);
  const now = useNow(30_000);
  const theme = useThemeMode();
  const { haptics } = useViewPrefs();
  const [devices, setDevices] = useState<DeviceSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);

  const load = useCallback(() => {
    const device = conn.state.device;
    conn
      .api<{ list: DeviceSummary[] }>('/api/devices')
      .then((r) => {
        if (device !== conn.state.device) return;
        setError(null);
        setDevices(r.list);
        const current = r.list.find((d) => d.current);
        if (current && current.push !== device?.push) conn.patchDevice({ push: current.push });
      })
      .catch(() => setError('设备列表读取失败，请打开连接检查'));
  }, []);
  useEffect(() => {
    if (st.status !== 'open') return;
    load();
    const wake = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', wake);
    return () => document.removeEventListener('visibilitychange', wake);
  }, [st.status, st.device?.push, load]);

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
    <div className="home kettu-home settings">
      <section className="k-hero k-hero-compact">
        <h1>设置</h1>
        <div className="k-summary">
          <span className="k-sum-item k-sum-muted">{st.device ? `当前设备：${st.device.name}` : '设备与偏好配置'}</span>
          {st.status === 'open' && <button type="button" className="cmd" onClick={onCheck}>连接检查</button>}
        </div>
      </section>

      <section className="k-section">
        <h2 className="k-sec-title">外观与交互</h2>
        <div className="panel">
          <div className="k-seg" role="radiogroup" aria-label="外观主题">
            {THEME_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={theme === opt.id}
                onClick={() => setThemeMode(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {navigator.maxTouchPoints > 0 && typeof navigator.vibrate === 'function' && (
            <label className="switch" data-haptic="preview">
              <span>轻触震动</span>
              <input type="checkbox" checked={haptics} onChange={(e) => setViewPrefs({ haptics: e.target.checked })} />
            </label>
          )}
        </div>
      </section>

      <section className="k-section">
        <h2 className="k-sec-title">通知</h2>
        <PushPanel device={devices?.find((d) => d.current)} />
      </section>

      {st.device?.local && (
        <section className="k-section">
          <h2 className="k-sec-title">配对新设备</h2>
          <PairPanel />
        </section>
      )}

      <section className="k-section">
        <h2 className="k-sec-title">已配对的设备</h2>
        {error && <p className="empty err-text">{error}</p>}
        <div className="panel panel-flush">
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
                    {d.push ? '，已订阅推送' : '，未订阅推送'}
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
        </div>
      </section>

      <section className="k-section">
        <h2 className="k-sec-title">会话快捷按钮</h2>
        <div className="panel">
          <ButtonsEditor />
        </div>
      </section>

      <p className="settings-foot">
        ccremote {st.serverVersion ?? ''}。手机丢了：在电脑上运行 <code>ccremote devices</code> 找到它，再 <code>ccremote devices revoke &lt;id&gt;</code>。
      </p>

      <BottomNav
        active="settings"
        attentionCount={st.attention}
        canLaunch={st.status === 'open'}
        onNew={() => setSheet(true)}
      />

      {sheet && <NewSessionSheet profiles={st.profiles} onClose={() => setSheet(false)} />}
    </div>
  );
}

function PushPanel({ device }: { device?: DeviceSummary }) {
  const st = useConnSelector((s) => ({ status: s.status, device: s.device, push: s.push }), shallowEqual);
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState<boolean | null>(null);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string; channel?: string } | null>(null);
  const support = pushSupport();
  const channels = st.push?.channels ?? [];
  const vapidKey = st.push?.vapidKey ?? '';
  const web = channels.includes('webpush') && !!vapidKey;
  const registered = !!st.device?.push;
  const blocked = support.ok && Notification.permission === 'denied';
  const on = registered && active && !blocked;
  const connected = st.status === 'open';
  const legacyAll = !st.push?.channelTest && channels.length > 1;
  const otherChannels = channels.filter((c) => c !== 'webpush');
  const seconds = st.push?.longTaskSeconds;

  useEffect(() => {
    if (busy || !web || !support.ok) return;
    let cancelled = false;
    setActive(null);
    hasPushSubscription(vapidKey).then((valid) => {
      if (!cancelled) setActive(valid);
    }).catch((e: Error) => {
      if (cancelled) return;
      setActive(false);
      setFeedback({ error: true, text: e.message });
    });
    return () => { cancelled = true; };
  }, [device, registered, web, support.ok, vapidKey, busy]);

  const run = async (fn: () => Promise<void>, channel?: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await fn();
      if (channel) {
        const text = channel === 'webpush' ? '推送服务已接受测试，请查看这台设备的系统通知栏。' : `${CHANNEL_LABEL[channel] ?? channel}测试通知已发出`;
        setFeedback({ error: false, text, channel });
      }
    } catch (e) {
      setFeedback({ error: true, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const test = (channel: string) =>
    run(async () => {
      const results = await testPush(channel);
      const bad = results.filter((x) => !x.ok);
      if (bad.length) throw new Error(bad.map((x) => `${CHANNEL_LABEL[x.channel] ?? x.channel}发送失败：${x.error}`).join('；'));
    }, channel);

  let status = '这台设备尚未开启通知。开启后，请在系统提示中选择「允许」。';
  if (!connected) status = '连接后台后可检查通知状态。';
  else if (!web) status = '后台没有启用网页推送。';
  else if (!support.ok) status = support.reason;
  else if (blocked) status = '通知权限已被拒绝。请在系统和浏览器的网站设置里允许通知，再回到这里。';
  else if (busy) status = '正在处理通知请求…';
  else if (active === null) status = '正在检查这台设备的通知权限和订阅…';
  else if (on) status = '这台设备已订阅。可发送测试通知，检查系统通知栏。';
  else if (registered || active) status = '浏览器与后台的订阅不一致，请重新开启通知。';
  else if (Notification.permission === 'granted') status = '已允许系统通知，还需在这台设备上开启推送。';

  return (
    <div className="panel">
      <p className="panel-text" role="status">{status}</p>
      <div className="panel-actions">
        {web && support.ok && !blocked && active !== null && !on && (
          <button type="button" className="cmd primary" disabled={!connected || busy} onClick={() => run(() => enablePush(vapidKey))}>
            {registered || active ? '重新开启通知' : '开启这台设备的通知'}
          </button>
        )}
        {web && support.ok && !legacyAll && (
          <button type="button" className={`cmd${on ? ' primary' : ''}`} disabled={!connected || busy || !on} onClick={() => test('webpush')}>
            发一条测试通知
          </button>
        )}
        {registered && <button type="button" className="cmd" disabled={!connected || busy} onClick={() => run(disablePush)}>关闭这台设备的通知</button>}
        {legacyAll ? (
          <button type="button" className="cmd" disabled={!connected || busy} onClick={() => test(on ? 'webpush' : otherChannels[0]!)}>测试所有渠道</button>
        ) : otherChannels.map((channel) => (
          <button type="button" className="cmd" key={channel} disabled={!connected || busy} onClick={() => test(channel)}>测试{CHANNEL_LABEL[channel] ?? channel}</button>
        ))}
      </div>
      {feedback && (feedback.channel !== 'webpush' || on) && (
        <p className={feedback.error ? 'panel-text err-text' : 'panel-text'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>
      )}
      <p className="panel-text muted">
        需要确认、额度用尽、执行出错或意外退出时提醒。{seconds == null ? '默认耗时达到 60 秒才提醒完成。' : seconds ? `耗时达到 ${seconds} 秒才提醒完成。` : '任务完成时提醒。'}
      </p>
    </div>
  );
}

function PairPanel() {
  const [pair, setPair] = useState<{ code: string; expiresAt: number; url: string; qr: string; publicOrigin: string | null } | null>(null);
  const now = useNow(1000, !!pair);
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
          <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pair.qr)}`} alt="配对二维码" width={200} height={200} />
          <div>
            <p className="pair-code mono">
              {pair.code.slice(0, 4)}-{pair.code.slice(4)}
            </p>
            <p className="panel-text">
              {pair.publicOrigin && <>用手机扫码，或打开 <span className="mono">{pair.publicOrigin}</span> 输入配对码。iPhone 请先添加到主屏幕，再从图标打开配对。</>}还剩 {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}。
            </p>
            {!pair.publicOrigin && <p className="panel-text warn-text">还没有配置 public_origin 或地址无效，二维码仅供本机试用。请在电脑运行 ccremote doctor，配置手机的 HTTPS 入口。</p>}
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
