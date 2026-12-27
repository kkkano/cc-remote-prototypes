import type { AntigravityInfo } from '@ccremote/protocol';

export function DesktopStatus({ status }: { status: AntigravityInfo['status'] }) {
  if (status === 'online') return null;
  return (
    <p className="desktop-status" role="status">
      {status === 'detected' && <>已检测到 Antigravity Desktop。在电脑上运行 <code>ccremote antigravity install</code>，再到 Automations 启用 ccremote。</>}
      {status === 'offline' && <>Antigravity 桌面端未连接。请打开左侧 Automations → ccremote，点击 Resume。设置里的 Remote Control 用于 Google 自带的远控。</>}
      {status === 'unavailable' && <>正在重试读取 Antigravity 会话。请在 Automations 中检查 ccremote 的运行状态。</>}
    </p>
  );
}
