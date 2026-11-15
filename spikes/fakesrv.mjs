// M0 用的本地假服务：记录 http 类型 hook 的请求；/v1/messages 按模式返回 429 额度用尽或 500。
// 用法：node fakesrv.mjs <port> <mode: ratelimit|error> [额度几秒后恢复，默认 2 小时 17 分]
// 只记录路径和请求体，不记录任何请求头（避免把凭据写进日志）。
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const port = Number(process.argv[2] ?? 18766);
const mode = process.argv[3] ?? 'ratelimit';
const resetAt = process.argv[4] ? Math.floor(Date.now() / 1000) + Number(process.argv[4]) : null;
const outDir = join(dirname(fileURLToPath(import.meta.url)), 'out');
mkdirSync(outDir, { recursive: true });
const log = (o) => appendFileSync(join(outDir, 'fakesrv.jsonl'), JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n');

createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const url = req.url ?? '';
    if (url.startsWith('/hook')) {
      let j = null; try { j = JSON.parse(body); } catch {}
      log({ kind: 'http-hook', url, event: j?.hook_event_name, secretOk: req.headers['x-ccremote-secret'] === 'spike-secret-123', data: j });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    log({ kind: 'api', method: req.method, url, bodyBytes: body.length });
    if (url.startsWith('/v1/messages') && req.method === 'POST' && !url.includes('count_tokens')) {
      const reset = resetAt ?? Math.floor(Date.now() / 1000) + 2 * 3600 + 17 * 60;
      if (mode === 'ratelimit') {
        res.writeHead(429, {
          'content-type': 'application/json',
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-reset': String(reset),
          'anthropic-ratelimit-unified-representative-claim': 'five_hour',
          'anthropic-ratelimit-unified-5h-status': 'rejected',
          'anthropic-ratelimit-unified-5h-reset': String(reset),
          'anthropic-ratelimit-unified-5h-utilization': '1.0',
          'anthropic-ratelimit-unified-7d-status': 'allowed',
          'anthropic-ratelimit-unified-7d-reset': String(reset + 4 * 86400),
          'anthropic-ratelimit-unified-7d-utilization': '0.42',
        }).end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'This request would exceed your account\'s rate limit. Please try again later.' } }));
      } else {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'spike: forced error' } }));
      }
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
}).listen(port, '127.0.0.1', () => console.log(`fakesrv on ${port} mode=${mode}`));
