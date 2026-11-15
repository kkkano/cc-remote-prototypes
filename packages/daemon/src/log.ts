// JSON 行日志：写到 stderr 和 ~/.ccremote/logs/<日期>.jsonl，统一脱敏。
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './config/secrets.ts';
import { paths } from './paths.ts';

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export function createLogger(opts: { level?: Level; file?: boolean; console?: boolean } = {}): Logger {
  const min = ORDER[opts.level ?? 'info'];
  let dirReady = false;
  const write = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < min) return;
    const line = redact(JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields }));
    if (opts.console !== false) process.stderr.write(line + '\n');
    if (opts.file !== false) {
      try {
        if (!dirReady) {
          mkdirSync(paths.logs(), { recursive: true });
          dirReady = true;
        }
        appendFileSync(join(paths.logs(), `${new Date().toISOString().slice(0, 10)}.jsonl`), line + '\n');
      } catch {
        // 日志写失败不影响主流程
      }
    }
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
