// 假的 OpenAI Responses API，给真实 codex 用（M6 验证）。
// 用法：node fakeresp.mjs <port> [mode: text|tool|ratelimit] [log.jsonl]
// text：回一句话；tool：第一次让 codex 执行一条 shell 命令，拿到结果后回一句话；ratelimit：返回 429。
// auto：看最后一条用户消息——含 LIMIT 返回 429，含 TOOL 走 tool（需要审批），含 SLOW 慢 15 秒，其余回一句话。
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 18767);
const mode = process.argv[3] ?? 'text';
const logFile = process.argv[4];
let n = 0;

const log = (o) => {
  if (logFile) appendFileSync(logFile, JSON.stringify({ t: Date.now(), ...o }) + '\n');
};

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

const usage = { input_tokens: 1200, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1220 };

function reply(res, id, item) {
  sse(res, [
    { type: 'response.created', response: { id, object: 'response', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } },
    ...(item.type === 'message' ? [{ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text }] : []),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, object: 'response', status: 'completed', output: [item], usage } },
  ]);
}

createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let j = {};
    try {
      j = JSON.parse(body || '{}');
    } catch {}
    const tools = (j.tools ?? []).map((t) => t.name ?? t.type);
    const last = (j.input ?? []).slice(-1)[0];
    const users = (j.input ?? []).filter((x) => x.role === 'user').map((x) => JSON.stringify(x.content ?? ''));
    const lastUser = users.slice(-1)[0] ?? '';
    const m = mode !== 'auto' ? mode : /LIMIT/.test(lastUser) ? 'ratelimit' : /TOOL/.test(lastUser) ? 'tool' : 'text';
    if (mode === 'auto') process.env.FAKE_ESCALATE = '1';
    log({ method: req.method, url: req.url, auth: req.headers.authorization ? `len${req.headers.authorization.length}` : null, model: j.model, tools, lastType: last?.type });
    if (req.method !== 'POST' || !req.url.includes('/responses')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{"error":{"message":"not found"}}');
    }
    n++;
    const id = `resp_${n}`;
    if (m === 'ratelimit') {
      res.writeHead(429, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'usage_limit_reached', message: 'You have hit your usage limit.', resets_in_seconds: 600 } }));
    }
    const delay = /SLOW/.test(lastUser) ? 15000 : Number(process.env.FAKE_DELAY_MS ?? 1500);
    setTimeout(() => {
      if (m === 'tool' && last?.type !== 'function_call_output' && last?.type !== 'custom_tool_call_output') {
        const shell = tools.find((t) => /shell|exec_command/.test(t)) ?? 'shell';
        const args = shell === 'exec_command' ? { cmd: 'echo fake-tool-ran', sandbox_permissions: process.env.FAKE_ESCALATE ? 'require_escalated' : undefined, justification: process.env.FAKE_ESCALATE ? 'need it' : undefined } : { command: ['cmd', '/c', 'echo fake-tool-ran'] };
        return reply(res, id, { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: shell, arguments: JSON.stringify(args), status: 'completed' });
      }
      reply(res, id, { type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `fake reply ${n}`, annotations: [] }] });
    }, delay);
  });
}).listen(port, '127.0.0.1', () => console.log(`fakeresp on ${port} mode=${mode}`));
