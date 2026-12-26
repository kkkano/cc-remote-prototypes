import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTextDiff, buildWriteDiff, parseApplyPatch, shortPath } from '../src/ingest/diff.ts';
import { TranscriptTail } from '../src/ingest/transcript.ts';
import { ThreadStore, buildApprovalPrompt, extractScreenApproval, extractSlashScreenOutput } from '../src/ingest/thread.ts';
import { tmp } from './helpers.ts';

describe('diff 生成与解析', () => {
  it('Edit diff 计算增删行数、保留上下文并相对化路径', () => {
    const d = buildTextDiff(
      '/repo/src/usage/store.ts',
      'a\nb\nc\nreturn new Date(ts).toISOString();\nd\ne',
      'a\nb\nc\nconst d = new Date(ts);\nreturn format(d);\nd\ne',
      '/repo',
    );
    expect(d.filePath).toBe('src/usage/store.ts');
    expect(d.added).toBe(2);
    expect(d.removed).toBe(1);
    expect(d.lines.some((l) => l.type === 'del' && l.text.includes('toISOString'))).toBe(true);
    expect(d.lines.some((l) => l.type === 'add' && l.text.includes('format(d)'))).toBe(true);
  });

  it('Write diff 全部标为新增；shortPath 在非子目录时保留原路径', () => {
    const w = buildWriteDiff('/other/hello.ts', 'const x = 1;\nexport default x;', '/repo');
    expect(w.added).toBe(2);
    expect(w.removed).toBe(0);
    expect(shortPath('/other/hello.ts', '/repo')).toBe('/other/hello.ts');
  });

  it('parseApplyPatch 解析 Codex 补丁为 DiffBlock', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/app.ts',
      '@@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '+const c = 4;',
      '*** End Patch',
    ].join('\n');
    const d = parseApplyPatch(patch);
    expect(d).not.toBeNull();
    expect(d!.filePath).toBe('src/app.ts');
    expect(d!.added).toBe(2);
    expect(d!.removed).toBe(1);
  });
});

describe('TranscriptTail', () => {
  it('增量跟踪 JSONL，跨块读取中文字符不乱码', () => {
    const file = join(tmp(), 'transcript.jsonl');
    writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: '你好世界' } }) + '\n');
    const tail = new TranscriptTail({ pollMs: 60_000 });
    const lines: Record<string, unknown>[] = [];
    tail.on('line', (l) => lines.push(l));
    tail.attach(file, true);
    expect(lines).toHaveLength(1);

    appendFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] } }) + '\n');
    tail.pollNow();
    expect(lines).toHaveLength(2);
    tail.stop();
  });
});

describe('ThreadStore 结构化流与待办卡片', () => {
  it('Claude 长输出只在展开时读取全文，同一调用的后续回填替换旧引用', () => {
    const store = new ThreadStore('claude', '/work');
    const call = { tool_use_id: 'bash-1', tool_name: 'Bash' };
    const long = '首行\n' + '测试输出\n'.repeat(1800) + '末尾标记';
    store.ingestClaudeHook({ ...call, hook_event_name: 'PreToolUse', tool_input: { command: 'pnpm test' } }, 100);
    const item = store.ingestClaudeHook({ ...call, hook_event_name: 'PostToolUse', tool_response: { stdout: long } }, 200).changed[0];
    if (item?.kind !== 'tool' || !item.outputRef) throw new Error('缺少长输出引用');
    expect(item.output).toContain('已截断');
    expect(JSON.stringify(store.snapshot())).not.toContain('末尾标记');
    expect(store.toolOutput(item.outputRef)).toBe(long);
    const next = store.ingestClaudeLine({
      type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: '核实后的短输出' }] },
    }, 300).changed[0];
    expect(next).toMatchObject({ kind: 'tool', output: '核实后的短输出' });
    expect(next).not.toHaveProperty('outputRef');
    expect(store.toolOutput(item.outputRef)).toBeUndefined();
  });

  it('Codex 按全文读取尾部退出码，缓存逐个淘汰，超限单条明确提示', () => {
    const store = new ThreadStore('codex', '/work');
    const execute = (callId: string, output: string) => {
      store.ingestCodexLine({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: callId, arguments: { cmd: 'pnpm test' } } });
      const item = store.ingestCodexLine({ type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output } }).changed[0];
      if (item?.kind !== 'tool') throw new Error('缺少工具步骤');
      return item;
    };
    const long = 'a'.repeat(1024 * 1024) + '\n[exit code: 2]';
    const first = execute('a', long);
    expect(first).toMatchObject({ status: 'error', exitCode: 2 });
    expect(first.output).not.toContain('[exit code: 2]');
    expect(store.toolOutput(first.outputRef!)).toBe(long);
    const second = execute('b', long);
    expect(store.toolOutput(first.outputRef!)).toBeUndefined();
    const oversized = execute('c', long + long);
    expect(oversized.output).toContain('超过缓存上限');
    expect(oversized.outputRef).toBeUndefined();
    expect(store.toolOutput(second.outputRef!)).toBe(long);
  });

  it('Claude transcript + hooks 去重合并，Edit 生成 Diff，AskUserQuestion 生成提问卡', () => {
    const store = new ThreadStore('claude', '/work');
    // 先由 UserPromptSubmit 乐观写入
    const h1 = store.ingestClaudeHook({ hook_event_name: 'UserPromptSubmit', prompt: '改一下文件' }, 1000);
    expect(h1.changed).toHaveLength(1);
    expect(h1.changed[0]).toMatchObject({ kind: 'user', text: '改一下文件' });

    // 同内容的 transcript user 行自动去重，并提取 gitBranch
    const c1 = store.ingestClaudeLine({ type: 'user', uuid: 'u1', gitBranch: 'feat/mobile-ui', message: { role: 'user', content: '改一下文件' } }, 1200);
    expect(c1.changed).toHaveLength(0);
    expect(c1.branch).toBe('feat/mobile-ui');

    // assistant thinking + text + Edit tool_use
    const c2 = store.ingestClaudeLine(
      {
        type: 'assistant',
        uuid: 'a1',
        thinkingDurationMs: 1400,
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '先检查路径' },
            { type: 'text', text: '我来帮你修改 `src/a.ts`。' },
            { type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: '/work/src/a.ts', old_string: 'x = 1', new_string: 'x = 2' } },
          ],
        },
      },
      1500,
    );
    expect(c2.changed).toHaveLength(3);
    const toolItem = c2.changed[2]!;
    expect(toolItem.kind).toBe('tool');
    if (toolItem.kind === 'tool') {
      expect(toolItem.diff?.filePath).toBe('src/a.ts');
      expect(toolItem.diff?.added).toBe(1);
      expect(toolItem.diff?.removed).toBe(1);
    }

    // PermissionRequest 触发带 diff 的审批卡片
    const apr = store.ingestClaudeHook(
      { hook_event_name: 'PermissionRequest', tool_name: 'Edit', tool_input: { file_path: '/work/src/a.ts', old_string: 'x = 1', new_string: 'x = 2' } },
      1600,
    );
    expect(apr.pending?.kind).toBe('approval');
    if (apr.pending?.kind === 'approval') {
      expect(apr.pending.diff?.filePath).toBe('src/a.ts');
    }

    // tool_result 回填输出并清空 pending
    const res = store.ingestClaudeLine(
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
      1800,
    );
    expect(res.pending).toBeNull();
    expect(res.changed[0]).toMatchObject({ kind: 'tool', status: 'done', output: 'ok' });

    // AskUserQuestion 生成多步提问卡片
    const q = store.ingestClaudeLine(
      {
        type: 'assistant',
        uuid: 'a2',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu2',
              name: 'AskUserQuestion',
              input: {
                questions: [
                  {
                    header: 'ID 方案',
                    question: '主键 ID 用哪种生成方式？',
                    options: [
                      { label: 'UUID v7 (推荐)', description: '按时间有序' },
                      { label: '自增整数', description: '简单紧凑' },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
      2000,
    );
    expect(q.pending?.kind).toBe('question');
    if (q.pending?.kind === 'question') {
      expect(q.pending.questions[0]!.options).toHaveLength(2);
    }
  });

  it('Codex rollout 解析分支、消息、apply_patch diff 与输出', () => {
    const store = new ThreadStore('codex', '/repo');
    const m = store.ingestCodexLine({ type: 'session_meta', payload: { git: { branch: 'feat/notes' } } }, 100);
    expect(m.branch).toBe('feat/notes');

    const u = store.ingestCodexLine({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '修复校验' }] } }, 200);
    expect(u.changed[0]).toMatchObject({ kind: 'user', text: '修复校验' });

    const tc = store.ingestCodexLine(
      {
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'c1',
          name: 'apply_patch',
          input: '*** Begin Patch\n*** Update File: src/v.ts\n@@\n-old\n+new\n*** End Patch',
        },
      },
      300,
    );
    expect(tc.changed[0]?.kind).toBe('tool');
    if (tc.changed[0]?.kind === 'tool') expect(tc.changed[0].diff?.filePath).toBe('src/v.ts');

    const to = store.ingestCodexLine({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'Success' } }, 400);
    expect(to.changed[0]).toMatchObject({ kind: 'tool', status: 'done', output: 'Success' });
  });

  it('兜底审批卡片能从终端画面与工具信息提取命令行', () => {
    const p1 = buildApprovalPrompt('claude', 'Bash', { command: 'pnpm test --filter login' }, '/repo', 100);
    expect(p1.kind === 'approval' && p1.detail).toContain('pnpm test --filter login');
    const p2 = extractScreenApproval('codex', 'Would you like to run?\n  $ rm -rf dist\nPress enter to confirm', 200);
    expect(p2.kind === 'approval' && p2.detail).toBe('rm -rf dist');
  });

  it('专项工具语义提取：Skill、WebSearch 来源、TodoWrite、Agent、MCP 与流式收尾', () => {
    const store = new ThreadStore('claude', '/work');
    // Skill 加载
    const sk = store.ingestClaudeHook({ hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_input: { skill: 'frontend-design', args: 'mobile' } }, 100);
    expect(sk.changed[0]).toMatchObject({ kind: 'tool', category: 'skill', verb: '加载技能', skill: { name: 'frontend-design', args: 'mobile' } });
    store.ingestClaudeHook({ hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_response: 'Loaded skill', duration_ms: 120 }, 220);

    // WebSearch + 来源 URL 自动提取
    const ws = store.ingestClaudeHook({ hook_event_name: 'PreToolUse', tool_name: 'WebSearch', tool_input: { query: 'Kettu mobile UI' } }, 300);
    expect(ws.changed[0]).toMatchObject({ kind: 'tool', category: 'fetch', verb: '网页搜索', web: { query: 'Kettu mobile UI' } });
    const wsDone = store.ingestClaudeHook(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'WebSearch',
        tool_response: 'Found [Kettu Repo](https://github.com/KettuAI/Kettu) and [Docs](https://docs.kettu.sh/guide)',
      },
      650,
    );
    expect(wsDone.changed[0]?.kind === 'tool' && wsDone.changed[0].web?.sources).toEqual([
      { url: 'https://github.com/KettuAI/Kettu', title: 'Kettu Repo' },
      { url: 'https://docs.kettu.sh/guide', title: 'Docs' },
    ]);

    // TodoWrite 待办计划
    const td = store.ingestClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'TodoWrite',
        tool_input: {
          todos: [
            { content: '分析布局', status: 'completed' },
            { content: '实现流式动效', status: 'in_progress', activeForm: '正在实现流式动效' },
            { content: '验证截图', status: 'pending' },
          ],
        },
      },
      700,
    );
    expect(td.changed[0]).toMatchObject({ kind: 'tool', category: 'todo', target: '1/3 项' });

    // Agent 子任务
    const ag = store.ingestClaudeHook(
      { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'Explore', description: '扫描前端组件' } },
      800,
    );
    expect(ag.changed[0]).toMatchObject({ kind: 'tool', category: 'agent', subagent: { type: 'Explore', description: '扫描前端组件' } });

    // MCP 工具
    const mcp = store.ingestClaudeHook(
      { hook_event_name: 'PreToolUse', tool_name: 'mcp__tavily__tavily_search', tool_input: { query: 'vitest' } },
      850,
    );
    expect(mcp.changed[0]).toMatchObject({ kind: 'tool', category: 'fetch', mcp: { server: 'tavily', tool: 'tavily search' } });

    // 流式 thinking + assistant，随后 finishStreaming 收尾
    const st = store.ingestClaudeLine(
      {
        type: 'assistant',
        uuid: 's1',
        message: {
          id: 'msg-1',
          role: 'assistant',
          stop_reason: null,
          content: [
            { type: 'thinking', thinking: '**梳理核心架构**\n然后逐一验证组件。' },
            { type: 'text', text: '正在输出流式正文' },
          ],
        },
      },
      900,
    );
    expect(st.changed[0]).toMatchObject({ kind: 'thinking', title: '梳理核心架构', streaming: true });
    expect(st.changed[1]).toMatchObject({ kind: 'assistant', streaming: true });

    const done = store.finishStreaming({ finalizeToolsAs: 'done', now: 1200 });
    expect(done.some((x) => x.kind === 'assistant' && !x.streaming)).toBe(true);
    expect(done.some((x) => x.kind === 'thinking' && !x.streaming)).toBe(true);
  });

  it('过滤 Codex AGENTS.md / environment_context 系统注入，并能提取斜杠命令输出和信任目录审批', () => {
    const store = new ThreadStore('codex', 'E:/ccremote');
    // Codex 0.172 启动时注入的 AGENTS.md + environment_context 绝不应进入用户气泡
    const sys = store.ingestCodexLine(
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>\n全局协作契约\n</INSTRUCTIONS>' },
            { type: 'input_text', text: '<environment_context>\n  <cwd>E:\\ccremote</cwd>\n</environment_context>' },
          ],
        },
      },
      100,
    );
    expect(sys.changed).toHaveLength(0);

    // 真实用户输入正常进入，紧随其后的 item_completed(UserMessage) 自动去重
    const real = store.ingestCodexLine(
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'hi' }],
          internal_chat_message_metadata_passthrough: {
            content_item_metadata: [{ provenance: { type: 'user' } }],
          },
        },
      },
      200,
    );
    expect(real.changed).toHaveLength(1);
    expect(real.changed[0]).toMatchObject({ kind: 'user', text: 'hi' });

    const dupItem = store.ingestCodexLine(
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'UserMessage', content: [{ type: 'text', text: 'hi' }] },
        },
      },
      210,
    );
    expect(dupItem.changed).toHaveLength(0);

    // 提取 /status 终端新增输出，即使因滚屏重绘带入旧历史也能按命令回显行精准裁剪
    const before = ['>_ OpenAI Codex', '› hi', '你好呀', '', '› Ask Codex to do anything', '  GPT-6.2 Sol xhigh fast·E:\\ccremote'].join('\n');
    const after = [
      '› hi',
      '你好呀',
      '/status',
      '  Token usage: 18.4K total',
      '  Context window: 99% left',
      '',
      '› Ask Codex to do anything',
      '  GPT-6.2 Sol xhigh fast·E:\\ccremote',
      '  ? for shortcuts',
    ].join('\n');
    const out = extractSlashScreenOutput(before, after, '/status');
    expect(out).toContain('Token usage: 18.4K total');
    expect(out).toContain('Context window: 99% left');
    expect(out).not.toContain('你好呀');
    expect(out).not.toContain('Ask Codex');
    expect(out).not.toContain('GPT-6.2');

    // Trust this folder? 识别为友好审批卡片
    const trust = extractScreenApproval('codex', 'Folder access\nE:\\ccremote\nTrust this folder?\n› 1. Trust and continue\nenter continue · esc back', 300);
    expect(trust.kind === 'approval' && trust.title).toContain('信任此文件夹');
  });

  it('Codex commentary 阶段与 Claude pre-tool text 结构化归类，并行工具按 callId 乱序配对，中断标 aborted', () => {
    const codex = new ThreadStore('codex', '/repo');
    const cNote = codex.ingestCodexLine(
      {
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'm1',
          role: 'assistant',
          phase: 'commentary',
          content: [{ type: 'output_text', text: '我先查看相关文件。' }],
        },
      },
      100,
    );
    expect(cNote.changed[0]).toMatchObject({ kind: 'assistant', phase: 'commentary', text: '我先查看相关文件。' });

    // 并行启动两个工具，按反序返回结果，严格按 callId 配对
    codex.ingestCodexLine({ type: 'response_item', payload: { type: 'function_call', call_id: 'c-a', name: 'exec_command', arguments: { cmd: 'echo first' } } }, 120);
    codex.ingestCodexLine({ type: 'response_item', payload: { type: 'function_call', call_id: 'c-b', name: 'exec_command', arguments: { cmd: 'echo second' } } }, 125);
    const outB = codex.ingestCodexLine({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-b', output: 'second\n[exit code: 2]' } }, 150);
    expect(outB.changed[0]).toMatchObject({ kind: 'tool', callId: 'c-b', status: 'error', exitCode: 2 });
    const outA = codex.ingestCodexLine({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-a', output: 'first' } }, 160);
    expect(outA.changed[0]).toMatchObject({ kind: 'tool', callId: 'c-a', status: 'done' });

    // tool_search_call / output 正常解析
    const tsCall = codex.ingestCodexLine({ type: 'response_item', payload: { type: 'tool_search_call', call_id: 'ts1', arguments: { query: 'feishu' } } }, 170);
    expect(tsCall.changed[0]).toMatchObject({ kind: 'tool', category: 'search', verb: '加载工具' });
    const tsOut = codex.ingestCodexLine({ type: 'response_item', payload: { type: 'tool_search_output', call_id: 'ts1', tools: [] } }, 180);
    expect(tsOut.changed[0]).toMatchObject({ kind: 'tool', callId: 'ts1', status: 'empty' });

    // turn_aborted 将未结束工具标为 aborted（不再误标 denied）
    codex.ingestCodexLine({ type: 'response_item', payload: { type: 'function_call', call_id: 'c-c', name: 'exec_command', arguments: { cmd: 'sleep 10' } } }, 190);
    const ab = codex.ingestCodexLine({ type: 'event_msg', payload: { type: 'turn_aborted' } }, 200);
    expect(ab.changed.some((it) => it.kind === 'tool' && it.callId === 'c-c' && it.status === 'aborted')).toBe(true);

    // Claude 流式 text 后续带 tool_use 时，原地升级 phase 为 commentary 且不重复
    const claude = new ThreadStore('claude', '/repo');
    const p1 = claude.ingestClaudeLine(
      { type: 'assistant', message: { id: 'cm1', role: 'assistant', stop_reason: null, content: [{ type: 'text', text: '先检查依赖' }] } },
      300,
    );
    expect(p1.changed[0]).toMatchObject({ kind: 'assistant', streaming: true });
    const p2 = claude.ingestClaudeLine(
      {
        type: 'assistant',
        message: {
          id: 'cm1',
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: '先检查依赖' },
            { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/repo/package.json' } },
          ],
        },
      },
      340,
    );
    expect(p2.changed[0]).toMatchObject({ id: 'ca-cm1-0', kind: 'assistant', phase: 'commentary', streaming: false });
    expect(claude.snapshot().filter((it) => it.kind === 'assistant')).toHaveLength(1);
    // replay 下无输出的 tool_use 标为 incomplete
    const rep = claude.ingestClaudeLine(
      { type: 'assistant', message: { id: 'cm2', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-orphan', name: 'Read', input: { file_path: '/repo/a.ts' } }] } },
      400,
      true,
    );
    expect(rep.changed[0]).toMatchObject({ kind: 'tool', callId: 'tu-orphan', status: 'incomplete' });
  });
});
