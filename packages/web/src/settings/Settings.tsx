// 设置页：外观主题（跟随系统/浅色/深色）、通知开关、快捷按钮、配对新设备与已配对设备列表。
import { useCallback, useEffect, useState } from 'react';
import type { DeviceSummary } from '@ccremote/protocol';
import { BottomNav } from '../home/BottomNav.tsx';
import { NewSessionSheet } from '../home/NewSessionSheet.tsx';
import { attentionCount } from '../lib/tasks.ts';
import { conn, useConn } from '../lib/conn.ts';
import { disablePush, enablePush, pushSupport } from '../lib/pwa.ts';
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
  const st = useConn();
  const now = useNow();
  const theme = useThemeMode();
  const { haptics } = useViewPrefs();
  const [devices, setDevices] = useState<DeviceSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);

  const load = useCallback(() => {
    conn
      .api<{ list: DeviceSummary[] }>('/api/devices')
      .then((r) => { setError(null); setDevices(r.list); })
      .catch(() => setError('设备列表读取失败，请打开连接检查'));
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
        <PushPanel />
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
        attentionCount={attentionCount(st.sessions, st.readTurns)}
        canLaunch={st.status === 'open'}
        onNew={() => setSheet(true)}
      />

      {sheet && <NewSessionSheet profiles={st.profiles} onClose={() => setSheet(false)} />}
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
          <button
            type="button"
            className={`cmd${on ? '' : ' primary'}`}
            disabled={busy || !st.push?.vapidKey}
            onClick={() => run(() => (on ? disablePush() : enablePush(st.push!.vapidKey)), on ? '这台设备的通知已关闭' : '这台设备的通知已开启')}
          >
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
