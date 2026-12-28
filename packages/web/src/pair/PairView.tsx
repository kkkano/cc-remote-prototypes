// 配对页：没有令牌、令牌失效，或从 ccremote pair 的二维码打开（#pair=配对码）时显示。
// 电脑上开了密码登录（ccremote password set）时，多一个“用密码登录”。
import { useEffect, useRef, useState } from 'react';
import { originProblem, unreachable } from '../app/ConnectionCheck.tsx';
import { conn, useConnSelector } from '../lib/conn.ts';
import { isIOS, isStandalone } from '../lib/pwa.ts';

function guessName(): string {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  const android = /Android [\d.]+; ([^;)]+?)(?: Build|\))/.exec(ua);
  if (android && android[1] !== 'K') return android[1]!.trim();
  if (/Android/.test(ua)) return '安卓手机';
  if (/Mac OS X/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows 电脑';
  return '手机';
}

export function codeFromHash(hash: string): string | null {
  const m = /^#pair=([A-Za-z0-9-]{4,16})/.exec(hash);
  return m ? m[1]!.toUpperCase() : null;
}

type Mode = 'code' | 'password';

export function PairView({ onCheck, checking }: { onCheck: () => void; checking: boolean }) {
  const authFailure = useConnSelector((s) => s.authFailure);
  const codeField = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState(() => codeFromHash(location.hash) ?? '');
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<Mode>('code');
  const [passwordOn, setPasswordOn] = useState(false);
  const [name, setName] = useState(guessName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState('');
  const iosInSafari = isIOS() && !isStandalone();
  const plainHttp = !window.isSecureContext;
  const byPassword = passwordOn && mode === 'password';

  useEffect(() => {
    if (checking) setConnectionError('');
    if (checking || passwordOn) return;
    let alive = true;
    fetch('/api/login', { signal: AbortSignal.timeout(5000) })
      .then(async (r) => {
        const body = await r.json();
        if (!alive) return;
        if (r.status === 403 && body?.reason === 'origin') return setConnectionError(originProblem);
        if (!r.ok || typeof body?.password !== 'boolean') return setConnectionError(unreachable);
        setConnectionError('');
        if (!body.password) return;
        setPasswordOn(true);
        // 从二维码打开的用配对码，否则默认密码
        if (!codeFromHash(location.hash) && !codeField.current?.value) setMode('password');
      })
      .catch(() => { if (alive) setConnectionError(unreachable); });
    return () => {
      alive = false;
    };
  }, [checking, passwordOn]);

  const switchMode = (m: Mode) => {
    setMode(m);
    setError(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setConnectionError('');
    try {
      const [url, payload] = byPassword ? ['/api/login', { password, name }] : ['/api/pair', { code, name }];
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) });
      const body = (await r.json().catch(() => ({}))) as { token?: string; error?: string; reason?: string };
      if (!r.ok || !body?.token) {
        if (r.status === 403 && body?.reason === 'origin') return setConnectionError(originProblem);
        if (!byPassword && ['expired', 'locked', 'none'].includes(body?.reason ?? '')) {
          setCode('');
          if (codeFromHash(location.hash)) history.replaceState(null, '', location.pathname + location.search);
          codeField.current?.focus();
          if (body.reason === 'expired') return setError('配对码已过期，请在电脑上重新运行 ccremote pair，输入新码。');
        }
        if (body?.error) return setError(body.error);
        return setConnectionError(`入口返回 HTTP ${r.status}，请打开连接检查并在电脑上运行 ccremote doctor。`);
      }
      setPassword('');
      history.replaceState(null, '', location.pathname + location.search + '#/');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      conn.setToken(body.token);
    } catch {
      setConnectionError(unreachable);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pair">
      <h1>连接到你的电脑</h1>
      {authFailure && <p className="pair-alert">这台设备的授权已经失效。{authFailure === 'revoked' ? '电脑已吊销这台设备。' : '保存的令牌已失效或过期。'}请重新{passwordOn ? '登录' : '配对'}。</p>}
      {passwordOn && (
        <div className="pair-modes" role="tablist" aria-label="登录方式">
          <button type="button" role="tab" aria-selected={mode === 'password'} onClick={() => switchMode('password')}>
            用密码登录
          </button>
          <button type="button" role="tab" aria-selected={mode === 'code'} onClick={() => switchMode('code')}>
            用配对码
          </button>
        </div>
      )}
      {byPassword ? (
        <p className="pair-lead">输入在电脑上用 <code>ccremote password set</code> 设的密码。登录成功后，已经登录的设备会收到通知。</p>
      ) : (
        <p className="pair-lead">
          在电脑上运行 <code>ccremote pair</code>，用手机扫二维码，或者把显示的配对码填在下面。配对码 5 分钟内有效，只能用一次。
        </p>
      )}
      {iosInSafari && (
        <p className="pair-hint">
          iPhone 请先点 Safari 底部的<b>分享</b>，选<b>添加到主屏幕</b>，再从主屏幕的图标打开、在那里{byPassword ? '登录' : '输入配对码'}。主屏幕应用和 Safari 不共享登录，而且只有从主屏幕打开才能收到通知。
          {code && (
            <>
              <br />
              配对码：<b className="mono">{code}</b>
            </>
          )}
        </p>
      )}
      {plainHttp && <p className="pair-alert">这是 http 地址，令牌会明文传输，也装不了应用、收不到通知。请改用 HTTPS 地址（见 docs/remote-access.md）。</p>}
      <form className="pair-form" onSubmit={submit}>
        {byPassword ? (
          <label>
            密码
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={1024}
              required
            />
          </label>
        ) : (
          <label>
            配对码
            <input
              ref={codeField}
              className="mono code"
              value={code}
              onChange={(e) => { setCode(e.target.value.toUpperCase()); setError(null); }}
              placeholder="XXXX-XXXX"
              autoComplete="one-time-code"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              maxLength={16}
              required
            />
          </label>
        )}
        <label>
          这台设备叫什么
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="比如：我的 iPhone" />
          <span className="field-note">显示在电脑的设备列表里，用来认出和吊销这台设备。</span>
        </label>
        {(error || connectionError) && (
          <p className="pair-error" role="alert">
            {error || connectionError}
          </p>
        )}
        {byPassword ? (
          <button type="submit" className="pair-go" disabled={busy || !password}>
            {busy ? '正在登录…' : '登录'}
          </button>
        ) : (
          <button type="submit" className="pair-go" disabled={busy || code.replace(/[^A-Za-z0-9]/g, '').length < 8}>
            {busy ? '正在配对…' : '配对这台设备'}
          </button>
        )}
      </form>
      <button className="cmd pair-check" type="button" onClick={onCheck}>连接检查</button>
      <p className="pair-foot">就在那台电脑上？运行 <code>ccremote token</code>，用它输出的本机地址打开，不用配对。</p>
    </div>
  );
}
