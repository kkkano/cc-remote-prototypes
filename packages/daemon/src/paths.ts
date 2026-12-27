import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { desktopSid } from '@ccremote/protocol/antigravity';

/** 运行时目录，默认 ~/.ccremote，可用 CCREMOTE_HOME 覆盖（测试用）。 */
export function appHome(): string {
  return resolve(process.env.CCREMOTE_HOME ?? join(homedir(), '.ccremote'));
}

export const paths = {
  config: () => join(appHome(), 'config.yaml'),
  profiles: () => join(appHome(), 'profiles.yaml'),
  state: () => join(appHome(), 'state.json'),
  run: (sid: string) => join(appHome(), 'run', sid),
  // 桌面会话不登记到 PTY 的 state.json，附件也要避开其启动清理目录。
  uploads: (sid: string) => join(appHome(), desktopSid(sid) ? 'antigravity/uploads' : 'uploads', sid),
  lock: () => join(appHome(), 'daemon.lock'),
  devices: () => join(appHome(), 'devices.json'),
  vapid: () => join(appHome(), 'vapid.json'),
  password: () => join(appHome(), 'password.json'),
  logs: () => join(appHome(), 'logs'),
};

/** 展开开头的 ~，统一成正斜杠。 */
export function expandHome(p: string): string {
  const out = p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(1)) : p;
  return out.replace(/\\/g, '/');
}
