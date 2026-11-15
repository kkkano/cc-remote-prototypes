import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** 运行时目录，默认 ~/.ccremote，可用 CCREMOTE_HOME 覆盖（测试用）。 */
export function appHome(): string {
  return resolve(process.env.CCREMOTE_HOME ?? join(homedir(), '.ccremote'));
}

export const paths = {
  config: () => join(appHome(), 'config.yaml'),
  profiles: () => join(appHome(), 'profiles.yaml'),
  state: () => join(appHome(), 'state.json'),
  run: (sid: string) => join(appHome(), 'run', sid),
  uploads: (sid: string) => join(appHome(), 'uploads', sid),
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
