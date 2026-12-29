import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { AntigravityDesktop } from '../packages/daemon/src/antigravity/desktop.ts';
import { desktopPaths, installSidecar } from '../packages/daemon/src/antigravity/install.ts';
import { webRoot } from '../packages/daemon/src/assets.ts';
import { silentLogger } from '../packages/daemon/src/log.ts';
import { Notifier, type PushMessage } from '../packages/daemon/src/push/notifier.ts';
import { Client, TOKEN } from '../packages/daemon/test/client.ts';
import { repoRoot, startDesktop } from '../packages/daemon/test/desktop.ts';
import { tmp, until } from '../packages/daemon/test/helpers.ts';

// 使用打包后的 Sidecar 与安装清单，只替换 Google 的 ConversationService 和 agentapi。
async function fixture(notifier?: Notifier) {
  const home = tmp('desktop-test-');
  const gemini = join(home, '.gemini');
  const paths = desktopPaths(home, gemini);
  const id = randomUUID();
  const projectId = randomUUID();
  const title = '整理桌面报告';
  const original = {
    id, metadata: { projectId, rootConversationId: id, createTime: new Date(Date.now() - 3 * 86_400_000).toISOString() },
    annotations: { title, archived: false }, state: { runState: 'RUN_STATE_IDLE' },
  };
  const other = {
    id: randomUUID(), annotations: { title: '第二个项目的会话' }, state: { runState: 'RUN_STATE_RUNNING' },
    metadata: { projectId: 'outside-of-project', createTime: new Date().toISOString() },
  };
  const projects = join(gemini, 'config', 'projects');
  mkdirSync(projects, { recursive: true });
  for (const [id, name] of [[projectId, '周报'], [other.metadata.projectId, '日报']]) {
    const resources = id === projectId ? [{ gitFolder: { folderUri: pathToFileURL(home).href } }] : [];
    writeFileSync(join(projects, `${id}.json`), JSON.stringify({ id, name, projectResources: { resources } }));
  }
  let index = 0;
  const append = (type: string, fields: object, conversation = id) => {
    const logs = join(paths.data, 'brain', conversation, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const record = { type, created_at: new Date().toISOString(), step_index: index++, status: 'DONE', ...fields };
    appendFileSync(join(logs, 'transcript_full.jsonl'), JSON.stringify(record) + '\n');
  };
  const user = (text: string, conversation = id) => append('USER_INPUT', {
    source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>hidden-context</ADDITIONAL_METADATA>`,
  }, conversation);
  user('电脑上的第一条输入');
  append('PLANNER_RESPONSE', { content: '电脑上已经完成的回复', thinking: 'hidden-thoughts', model: 'gemini-helium-xhigh', input_tokens: 31, cache_read_tokens: 112, output_tokens: 46 });
  const created: (typeof original)[] = [];
  const requests: object[] = [];
  const cancellations: object[] = [];
  const cancellation: { fail?: boolean; onCancel?: () => Promise<void> } = {};
  const csrf = randomUUID();
  const api = createServer(async (req, res) => {
    if (req.headers['x-antigravity-csrf-token'] !== csrf || req.headers['connect-protocol-version'] !== '1') return res.writeHead(403).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    if (req.url === '/product.v1.ConversationService/ListConversations' && data.parentConversationId === '' && data.includeArchived === false) {
      return res.end(JSON.stringify(data.pageToken === 'next' ? { conversations: [other] } : {
        conversations: [...created, original,
          { ...original, id: randomUUID(), metadata: { projectId, parentConversationId: id } },
          { ...original, id: randomUUID(), metadata: { projectId }, annotations: { archived: true } },
          { ...original, id: randomUUID(), metadata: { projectId, source: 'CORTEX_TRAJECTORY_SOURCE_CLI' } },
        ], nextPageToken: 'next',
      }));
    }
    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      requests.push(data);
      const id = randomUUID();
      const conversation = {
        id, metadata: { projectId: data.projectId, rootConversationId: id, createTime: new Date().toISOString() },
        annotations: { title: data.title, archived: false }, state: { runState: 'RUN_STATE_IDLE' },
      };
      created.push(conversation);
      return res.end(JSON.stringify({ conversation }));
    }
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      const match = [original, ...created].find((c) => c.id === data.conversationId);
      if (match) return res.end(JSON.stringify(match));
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation') {
      cancellations.push(data);
      if (cancellation.fail) return res.writeHead(503).end();
      await cancellation.onCancel?.();
      const match = [original, ...created].find((c) => c.id === data.cascadeId);
      if (match) {
        match.state.runState = 'RUN_STATE_IDLE';
        return res.end('{}');
      }
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const address = api.address();
  if (!address || typeof address === 'string') throw new Error('fixture listen');
  const antigravity = new AntigravityDesktop(paths);
  const rig = await startDesktop(webRoot(), { home, token: TOKEN, antigravity, notifier });
  const output = join(paths.sidecar, 'calls.jsonl');
  const calls = () => existsSync(output) ? readFileSync(output, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  const install = () => installSidecar(paths, join(repoRoot, 'packages', 'daemon', 'dist', 'antigravity.js'));
  function enable() {
    if (!existsSync(paths.manifest)) install();
    const manifest = JSON.parse(readFileSync(paths.manifest, 'utf8'));
    writeFileSync(join(paths.sidecar, 'agentapi'), `require('node:fs').appendFileSync('calls.jsonl', JSON.stringify({ args: process.argv.slice(2), project: process.env.ANTIGRAVITY_PROJECT_ID }) + '\\n');`);
    return spawn(manifest.command, manifest.args, {
      cwd: paths.sidecar, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, ANTIGRAVITY_CSRF_TOKEN: csrf, ANTIGRAVITY_AGENTAPI_EXE: process.execPath, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${address.port}` },
    });
  }
  let sidecar: ReturnType<typeof enable> | undefined;
  async function connect() {
    sidecar = enable();
    await until(() => existsSync(join(paths.home, 'endpoint.json')));
    await antigravity.refresh();
    expect(antigravity.info?.status).toBe('online');
  }
  return {
    ...rig, sid: `ag_${id}`, original, other, user, append, calls, created, requests, cancellations, cancellation, antigravity, install, connect, paths,
    close: async () => {
      await rig.close();
      sidecar?.kill();
      api.close();
    },
  };
}

test('手机离线时桌面完成、出错各推一次，首次同步、工具进度和单纯回到空闲不推', async () => {
  const sent: PushMessage[] = [];
  const rig = await fixture(new Notifier({ channels: [{ name: 'mem', send: async (m) => void sent.push(m) }], longTaskMs: 0, throttleMs: 0, log: silentLogger }));
  const { other, antigravity } = rig;
  try {
    rig.append('ERROR_MESSAGE', {}, other.id);
    await rig.connect();
    other.state.runState = 'RUN_STATE_IDLE';
    await antigravity.refresh();
    expect(sent).toEqual([]);
    rig.user('开始', other.id);
    other.state.runState = 'RUN_STATE_RUNNING';
    await antigravity.refresh();
    rig.append('PLANNER_RESPONSE', { content: '正在执行', tool_calls: [{ name: 'read_file' }] }, other.id);
    other.state.runState = 'RUN_STATE_IDLE';
    await antigravity.refresh();
    expect(sent).toEqual([]);
    rig.append('PLANNER_RESPONSE', { content: '私有回复' }, other.id);
    await antigravity.refresh();
    await antigravity.refresh();
    expect(sent).toMatchObject([{ kind: 'done', path: `/#/s/ag_${other.id}` }]);
    rig.user('下一轮', other.id);
    other.state.runState = 'RUN_STATE_RUNNING';
    await antigravity.refresh();
    rig.append('ERROR_MESSAGE', { content: '私有错误' }, other.id);
    await antigravity.refresh();
    other.state.runState = 'RUN_STATE_IDLE';
    await antigravity.refresh();
    rig.append('CHECKPOINT', { input_tokens: 123 }, other.id);
    await antigravity.refresh();
    expect(sent.map((m) => m.kind)).toEqual(['done', 'error']);
    expect(JSON.stringify(sent)).not.toContain('私有');
  } finally { await rig.close(); }
});

test('桌面新结果按轮次显示未读，看到对应回复或错误后刷新仍为已读', async ({ page }) => {
  const rig = await fixture();
  const { other, antigravity } = rig;
  try {
    await rig.connect();
    await page.goto(rig.url);
    const results = page.getByRole('region', { name: '最近结果' });
    const unread = results.getByLabel('未读结果');
    const open = results.getByRole('link', { name: other.annotations.title });
    const back = page.getByRole('link', { name: '返回会话列表' });
    await expect(page.getByRole('region', { name: '进行中' })).toContainText(other.annotations.title);
    rig.append('PLANNER_RESPONSE', { content: '报告已完成' }, other.id);
    other.state.runState = 'RUN_STATE_IDLE';
    await antigravity.refresh();
    await expect(results.getByRole('heading')).toContainText('1 未读');
    await expect(unread).toBeVisible();
    await antigravity.refresh();
    await page.reload();
    await expect(unread).toBeVisible();
    await open.tap();
    await expect(page.getByText('报告已完成')).toBeInViewport();
    await back.tap();
    await expect(open).toBeVisible();
    await expect(unread).toHaveCount(0);
    await page.reload();
    await expect(open).toBeVisible();
    await expect(unread).toHaveCount(0);

    rig.user('下一轮', other.id);
    await antigravity.refresh();
    await expect(results).toHaveCount(0);
    rig.append('ERROR_MESSAGE', {}, other.id);
    await antigravity.refresh();
    await expect(results).toContainText('执行失败');
    await expect(unread).toBeVisible();
    await open.tap();
    await expect(page.getByText('执行出错，请在 Antigravity 桌面端查看详情')).toBeInViewport();
    await back.tap();
    await expect(open).toBeVisible();
    await expect(unread).toHaveCount(0);
  } finally { await rig.close(); }
});

test('桌面任务融入当前和历史会话，旧入口、连接提示、项目筛选与返回路径可用', async ({ page }) => {
  const rig = await fixture();
  try {
    const codex = { id: '12345678-abcd', agent: 'codex', title: '终端里的记录', cwd: rig.home, updatedAt: Date.now() - 86_400_000 };
    await page.route('**/api/conversations?profile=codex-native', (route) => route.fulfill({ json: { list: [codex] } }));
    await page.goto(rig.url);
    const tabs = page.getByRole('navigation', { name: '会话视图' });
    const current = tabs.getByRole('link', { name: '当前会话' });
    const history = tabs.getByRole('link', { name: '历史会话' });
    await expect(tabs.getByRole('link')).toHaveText(['当前会话', '历史会话']);
    await page.goto(new URL('#/antigravity', rig.url).href);
    await expect(page).toHaveURL(/#\/history$/);
    await expect(history).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText(/已检测到 Antigravity Desktop/)).toBeVisible();
    rig.install();
    await rig.antigravity.refresh();
    await expect(page.getByText(/Automations.*ccremote.*Resume.*Remote Control/)).toBeVisible();
    await rig.connect();
    await expect(page.locator('.desktop-status')).toHaveCount(0);
    await expect(tabs.getByRole('link')).toHaveCount(2);
    const rows = page.locator('.history-row .title');
    await expect(rows).toHaveText([rig.other.annotations.title, codex.title, rig.original.annotations.title]);
    const filter = async (name: string | RegExp) => {
      await page.getByRole('button', { name: '筛选启动配置或桌面项目' }).tap();
      await page.getByRole('dialog').getByRole('button', { name }).tap();
    };
    await filter('codex-native');
    await expect(rows).toHaveText([codex.title]);
    await filter('Antigravity');
    await expect(rows).toHaveText([rig.other.annotations.title, rig.original.annotations.title]);
    await filter(/^周报/);
    await expect(rows).toHaveText([rig.original.annotations.title]);
    await filter('全部会话');
    await page.getByRole('button', { name: '搜索历史会话' }).tap();
    await page.getByRole('searchbox').fill('周报');
    await expect(rows).toHaveText([rig.original.annotations.title]);
    await page.getByRole('searchbox').fill(rig.other.id);
    await expect(rows).toHaveText([rig.other.annotations.title]);
    await current.tap();
    await expect(page.getByRole('region', { name: '进行中' })).toContainText(rig.other.annotations.title);
    await expect(page.locator('.task-row .title')).toHaveText([rig.other.annotations.title]);
    rig.other.state.runState = 'RUN_STATE_IDLE';
    rig.original.state.runState = 'RUN_STATE_RUNNING';
    await rig.antigravity.refresh();
    await expect(page.getByRole('region', { name: '进行中' })).toContainText(rig.original.annotations.title);
    await expect(page.getByRole('region', { name: '其他会话' })).toContainText(rig.other.annotations.title);
    await page.getByRole('link', { name: rig.original.annotations.title }).tap();
    await expect(page.getByLabel('提示词', { exact: true })).toHaveAttribute('placeholder', '桌面执行中，可先输入下一条消息');
    await expect(page.locator('.composer-top-strip')).toHaveCount(0);
    await expect(page.getByText('电脑上的第一条输入')).toBeVisible();
    await page.getByRole('link', { name: '返回会话列表' }).tap();
    await expect(current).toHaveAttribute('aria-current', 'page');
    rig.original.state.runState = 'RUN_STATE_IDLE';
    await rig.antigravity.refresh();
    await expect(page.getByRole('region', { name: '其他会话' })).toContainText(rig.original.annotations.title);
    expect(rig.manager.list()).toHaveLength(0);
  } finally { await rig.close(); }
});

test('隐藏桌面会话后用量刷新不唤醒，电脑输入、回复、完成和主动打开历史都会重新显示', async ({ page }) => {
  const rig = await fixture();
  try {
    const { other } = rig;
    other.state.runState = 'RUN_STATE_IDLE';
    await rig.connect();
    await page.goto(rig.url);
    const row = page.locator('.task-row').filter({ hasText: other.annotations.title });
    const hide = async () => {
      await row.getByRole('button', { name: '更多操作' }).tap();
      const menu = page.getByRole('dialog');
      await expect(menu.getByText(/清理|静音|结束此会话|恢复会话/)).toHaveCount(0);
      await menu.getByText('从当前列表隐藏').tap();
      await expect(row).toHaveCount(0);
    };
    await hide();
    await page.reload();
    await expect(page.getByText('当前会话已全部隐藏')).toBeVisible();
    rig.append('CHECKPOINT', { input_tokens: 111, output_tokens: 5 }, other.id);
    Object.assign(other.state, { updateTime: new Date().toISOString() });
    await rig.antigravity.refresh();
    await expect(row).toHaveCount(0);
    rig.user('新一条输入', other.id);
    await rig.antigravity.refresh();
    await expect(row).toBeVisible();
    await hide();
    rig.append('PLANNER_RESPONSE', { content: '新的回复' }, other.id);
    await rig.antigravity.refresh();
    await expect(row).toBeVisible();
    other.state.runState = 'RUN_STATE_RUNNING';
    await rig.antigravity.refresh();
    await expect(row).toContainText('桌面执行中');
    await hide();
    other.state.runState = 'RUN_STATE_IDLE';
    await rig.antigravity.refresh();
    await expect(row).toBeVisible();
    await hide();
    await page.getByRole('link', { name: '历史会话', exact: true }).tap();
    await page.locator('.history-row').filter({ hasText: other.annotations.title }).tap();
    await expect(page.getByText('新的回复')).toBeVisible();
    await page.getByRole('link', { name: '返回会话列表' }).tap();
    await page.getByRole('link', { name: '当前会话' }).tap();
    await expect(row).toBeVisible();
    expect(rig.calls()).toEqual([]);
  } finally { await rig.close(); }
});

test('手机在原桌面会话续聊，步骤实时到达，断线期间的回复重连后只出现一次', async ({ page }) => {
  const rig = await fixture();
  let disconnect!: () => Promise<void>;
  let offline = false;
  const received: string[] = [];
  try {
    await page.routeWebSocket('**/ws', (ws) => {
      if (offline) return void ws.close();
      const remote = ws.connectToServer();
      remote.onMessage((raw) => { received.push(String(raw)); ws.send(raw); });
      disconnect = async () => { await ws.close(); await remote.close(); };
    });
    await rig.connect();
    await page.goto(rig.url);
    await page.getByRole('link', { name: '历史会话' }).tap();
    const list = page.getByRole('region', { name: '历史会话列表' });
    await list.getByRole('button', { name: /整理桌面报告.*打开/ }).tap();
    await expect(page.getByText('电脑上的第一条输入')).toBeVisible();
    await expect(page.getByText('电脑上已经完成的回复')).toBeVisible();
    await expect(page.getByRole('button', { name: '会话选项' })).toHaveCount(0);
    const text = '继续核对中文报告\n"多行" & $name | 🦊';
    await page.getByLabel('提示词').fill(text);
    const send = page.getByRole('button', { name: '发送', exact: true });
    await send.tap();
    await expect.poll(rig.calls).toEqual([{ args: ['send-message', '--as-user', rig.original.id, text], project: rig.original.metadata.projectId }]);
    await expect(page.getByText('已送达桌面会话')).toHaveCount(0);
    rig.original.state.runState = 'RUN_STATE_RUNNING';
    rig.user(text);
    await expect(page.getByText('已送达桌面会话')).toBeVisible();
    await rig.antigravity.refresh();
    await page.getByLabel('提示词').fill('等待下一轮');
    await expect(send).toBeDisabled();
    await expect(page.locator('.th-working')).toContainText('等待桌面返回进度');
    rig.append('PLANNER_RESPONSE', { source: 'MODEL', thinking: '对照两份报告的引用。\n逐条核对链接和日期。', tool_calls: [
      { name: 'read_file', args: { Path: join(rig.home, '报告.md'), StartLine: 2, EndLine: 10 } },
      { name: 'search_web', args: { query: '季度报告 2026', domain: 'example.org' } },
    ] });
    const group = page.locator('.ks-run-group').last();
    await expect(group.locator('.ks-think-text')).toContainText('逐条核对链接和日期。');
    await expect(group.locator('.ks-run-head')).toContainText('思考 1 段，读取 1 个文件，联网查询 1 次');
    await group.getByRole('button', { name: /报告.md:2-10/ }).tap();
    await expect(group.locator('.ks-pre')).toContainText(join(rig.home, '报告.md'));
    rig.append('GENERIC', { source: 'MODEL', content: 'hidden-file-body' });
    rig.append('GENERIC', { source: 'MODEL', content: '[报告原文](https://example.org/report)' });
    await group.getByRole('button', { name: /季度报告 2026/ }).tap();
    await expect(group.locator('.ks-web-query')).toHaveText('季度报告 2026');
    await expect(group.getByRole('link', { name: /报告原文/ })).toHaveAttribute('href', 'https://example.org/report');
    rig.append('PLANNER_RESPONSE', { source: 'MODEL', tool_calls: [{ name: 'update_focus', args: { focus: '确认报告发布日期' } }] });
    rig.append('GENERIC', { source: 'MODEL' });
    await expect(page.locator('.th-working')).toContainText('确认报告发布日期');
    rig.append('PLANNER_RESPONSE', { tool_calls: [{ name: 'run_command', args: { CommandLine: 'hidden-command', toolSummary: '核对报告数据' } }] });
    await expect(page.getByText('核对报告数据').first()).toBeVisible();
    rig.append('GENERIC', { content: 'hidden-output', exit_code: 0 });
    offline = true;
    await disconnect();
    await expect(page.getByText(/和电脑的连接断开了/)).toBeVisible();
    rig.append('PLANNER_RESPONSE', { content: '报告核对完毕' });
    rig.original.state.runState = 'RUN_STATE_IDLE';
    await rig.antigravity.refresh();
    offline = false;
    await expect(page.getByText('报告核对完毕')).toBeVisible();
    await expect(page.getByText(/继续核对中文报告/)).toHaveCount(1);
    await expect(page.locator('.ks-run-head')).toHaveCount(1);
    if (await group.locator('.ks-run-head').getAttribute('aria-expanded') === 'false') await group.locator('.ks-run-head').tap();
    await expect(group.locator('.ks-step-think')).toHaveCount(1);
    await expect(send).toBeEnabled();
    await expect(page.getByLabel('提示词')).toHaveValue('等待下一轮');
    expect(rig.calls()).toHaveLength(1);
    expect(received.join('')).not.toContain('hidden-');
    await expect(page.locator('body')).not.toContainText('看终端');
    await page.getByRole('link', { name: '返回会话列表' }).tap();
    await expect(list).toBeVisible();
    await expect(page).toHaveURL(/#\/history$/);
    expect(rig.manager.list()).toHaveLength(0);
  } finally { await rig.close(); }
});

test('桌面停止按钮等待真实空闲，跨设备只中断一次，保留草稿和其他会话', async ({ page }) => {
  const rig = await fixture();
  let release: (() => void) | undefined;
  try {
    rig.original.state.runState = 'RUN_STATE_RUNNING';
    rig.cancellation.onCancel = () => new Promise<void>((resolve) => { release = resolve; });
    await rig.connect();
    await page.goto(rig.url);
    await page.getByRole('link', { name: rig.original.annotations.title }).tap();
    const stop = page.getByRole('button', { name: '停止当前任务', exact: true });
    await expect(stop).toBeEnabled();
    const second = new Client(rig.port);
    await second.opened();
    second.send('auth', { token: TOKEN, client: 'web', antigravity: true });
    await until(() => second.sessions.has(rig.sid));
    second.send('sub', { sid: rig.sid, mode: 'thread' });
    await until(() => second.find('thread.snapshot'));
    await stop.tap();
    await expect(stop).toBeDisabled();
    await expect(stop).toHaveAttribute('title', '正在停止…');
    await until(() => release);
    second.send('cmd', { kind: 'key', sid: rig.sid, key: 'Esc' }, 'same-stop');
    const prompt = page.getByLabel('提示词', { exact: true });
    await prompt.fill('下一条草稿');
    await expect(stop).toBeDisabled();
    expect(rig.cancellations).toEqual([{ cascadeId: rig.original.id }]);
    release!();
    await until(() => second.find('ack', (m) => m.data.id === 'same-stop'));
    await expect(stop).toHaveCount(0);
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    await expect(prompt).toHaveValue('下一条草稿');
    await expect(page.getByText('桌面任务已停止', { exact: true })).toBeVisible();
    expect(rig.antigravity.sessions.find((s) => s.sid === rig.sid)?.state).toBe('idle');
    expect(rig.other.state.runState).toBe('RUN_STATE_RUNNING');
    second.send('cmd', { kind: 'key', sid: rig.sid, key: 'Esc' }, 'already-idle');
    await until(() => second.find('ack', (m) => m.data.id === 'already-idle'));
    expect(rig.cancellations).toHaveLength(1);
    expect(rig.calls()).toHaveLength(0);
    expect(rig.manager.list()).toHaveLength(0);
  } finally { release?.(); await rig.close(); }
});

test('桌面停止失败保留运行状态，旧组件显示停止入口并提示更新', async ({ page }) => {
  const rig = await fixture();
  try {
    rig.original.state.runState = 'RUN_STATE_RUNNING';
    rig.cancellation.fail = true;
    await rig.connect();
    await page.goto(rig.url);
    await page.getByRole('link', { name: rig.original.annotations.title }).tap();
    const stop = page.getByRole('button', { name: '停止当前任务', exact: true });
    await expect(stop).toBeEnabled();
    await stop.tap();
    await expect(page.getByText('停止结果待核实，请查看 Antigravity 桌面会话', { exact: true })).toBeVisible();
    await expect(stop).toBeEnabled();
    expect(rig.antigravity.sessions.find((s) => s.sid === rig.sid)?.state).toBe('running');
    expect(rig.cancellations).toHaveLength(1);
    rig.antigravity.stop();
    rig.antigravity.info!.capabilities = ['create', 'model', 'upload'];
    await page.reload();
    await expect(stop).toBeDisabled();
    await expect(stop).toHaveAttribute('title', '请更新并重启 Antigravity 的 ccremote 组件后再停止任务');
    expect(rig.cancellations).toHaveLength(1);
  } finally { await rig.close(); }
});

test('长任务在窄屏跟随最新思考和命令，保留展开的详情，历史思考可直接打开', async ({ page }) => {
  const rig = await fixture();
  try {
    await page.setViewportSize({ width: 320, height: 568 });
    rig.user('核对报告');
    rig.append('PLANNER_RESPONSE', { source: 'MODEL', thinking: '先检查章节。\n再核对引用。', content: '章节已核对。' });
    rig.user('检查链接');
    rig.original.state.runState = 'RUN_STATE_RUNNING';
    for (let i = 0; i < 7; i++) {
      rig.append('PLANNER_RESPONSE', { source: 'MODEL', tool_calls: [{ name: 'read_file', args: { Path: `section-${i}.md` } }] });
      rig.append('GENERIC', { source: 'MODEL' });
    }
    rig.append('PLANNER_RESPONSE', { source: 'MODEL', model: 'gemini-4-neon-high', thinking: '整理来源。\n' + '长内容。'.repeat(100) + '检查完成。',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'check-links report.md', toolSummary: '校验报告' } }] });
    rig.append('GENERIC', { source: 'MODEL', exit_code: 0 });
    await rig.connect();
    await page.goto(rig.url);
    await page.getByRole('link', { name: rig.original.annotations.title }).tap();
    const group = page.locator('.ks-run-group');
    await expect(group.locator('.ks-step')).toHaveCount(6);
    await group.getByRole('button', { name: '展开全部思考' }).tap();
    await expect(group.locator('.ks-think-text')).toContainText('检查完成。');
    await group.getByRole('button', { name: /校验报告/ }).tap();
    await expect(group.locator('.ks-shell')).toContainText('退出码 0');
    await expect(group.locator('.ks-shell-cmd')).toHaveText('check-links report.md');
    rig.append('PLANNER_RESPONSE', { source: 'MODEL', content: '链接已检查。' });
    rig.original.state.runState = 'RUN_STATE_IDLE';
    await rig.antigravity.refresh();
    await expect(page.getByText('链接已检查。')).toBeVisible();
    await expect(group.locator('.ks-shell-cmd')).toBeVisible();
    await group.getByRole('button', { name: '查看之前的 3 个步骤' }).tap();
    await expect(group.locator('.ks-step')).toHaveCount(9);
    await page.getByRole('button', { name: /思考过程.*先检查章节/ }).tap();
    await expect(page.getByText(/再核对引用。/)).toBeVisible();
    const model = page.locator('.desktop-bar .k-model-btn .truncate');
    await expect(model).toHaveText('Neon');
    expect(await model.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  } finally { await rig.close(); }
});

test('从新会话选择 Antigravity 项目和模型，在新建的空会话发送带附件的第一条消息', async ({ page }) => {
  const rig = await fixture();
  try {
    await rig.connect();
    await page.goto(rig.url);
    await page.getByRole('button', { name: '新会话' }).tap();
    const sheet = page.getByRole('dialog', { name: '新会话' });
    await sheet.getByRole('radio', { name: /Antigravity/ }).tap();
    const create = sheet.getByRole('button', { name: '创建会话' });
    await expect(create).toBeDisabled();
    await expect(sheet.getByLabel('项目目录')).toHaveCount(0);
    const projectId = rig.other.metadata.projectId;
    await sheet.getByRole('button', { name: /桌面项目/ }).tap();
    const projects = page.getByRole('dialog', { name: '选择桌面项目' });
    await expect(projects.getByRole('button', { name: /周报/ }).locator('svg')).toBeVisible();
    await projects.getByRole('button', { name: /日报/ }).tap();
    await sheet.getByRole('button', { name: /Antigravity 模型/ }).tap();
    const models = page.getByRole('dialog', { name: '选择模型' });
    await models.getByRole('radio', { name: 'Gemini Helium' }).tap();
    await models.getByRole('button', { name: /xhigh/ }).tap();
    await models.getByRole('button', { name: '确定' }).tap();
    await expect(sheet.getByRole('button', { name: /xhigh/ })).toHaveAttribute('aria-pressed', 'true');
    await sheet.getByLabel('会话标题（可选）').fill('移动端新建报告');
    await create.tap();
    await expect(page.getByRole('button', { name: '切换最近会话' })).toContainText('移动端新建报告');
    expect(rig.requests).toEqual([{ projectId, model: 'gemini-helium-xhigh', title: '移动端新建报告' }]);
    const id = rig.created[0]!.id;
    await expect(page).toHaveURL(new RegExp(`#/s/ag_${id}$`));
    await expect(page.getByText('想聊点什么？')).toBeVisible();
    await expect(page.getByRole('button', { name: '查看上下文与统计' })).toHaveText('0轮');
    expect(rig.calls()).toEqual([]);
    await expect(page.getByRole('button', { name: '添加附件' })).toBeEnabled();
    const prompt = page.getByLabel('提示词', { exact: true });
    const file = page.locator('.composer input[type="file"]');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    await file.setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer: png });
    await expect(page.locator('.k-att-thumb')).toHaveJSProperty('naturalWidth', 1);
    await page.getByRole('button', { name: '移除附件 test.png' }).tap();
    await expect(prompt).toHaveValue('');
    await file.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment') });
    await expect(page.locator('.k-att-tray')).toContainText('notes.txt');
    const text = await prompt.inputValue();
    const path = text.trim().replaceAll('"', '');
    expect(path).toContain(`/antigravity/uploads/ag_${id}/`);
    expect(readFileSync(path, 'utf8')).toBe('attachment');
    await page.getByRole('button', { name: '发送', exact: true }).tap();
    await expect.poll(rig.calls).toEqual([{ args: ['send-message', '--as-user', '--model=gemini-helium-xhigh', id, text], project: projectId }]);
    rig.user(text, id);
    await expect(page.getByText('已送达桌面会话')).toBeVisible();
    await page.getByRole('button', { name: '更多输入工具' }).tap();
    await page.getByRole('menuitem', { name: '填入之前发过的提示词' }).tap();
    await expect(prompt).toHaveValue(text.trim());
    await prompt.fill('/new');
    await prompt.press('Enter');
    await expect(sheet.getByRole('button', { name: /桌面项目/ })).toContainText('日报');
    await sheet.getByRole('button', { name: '关闭' }).tap();
    await prompt.fill('/resume');
    await prompt.press('Control+Enter');
    await expect(page.locator('.history-row .title').first()).toHaveText('移动端新建报告');
    expect(rig.manager.list()).toEqual([]);
    expect(rig.requests).toHaveLength(1);
    expect(rig.calls()).toHaveLength(1);
  } finally { await rig.close(); }
});

test('桌面输入栏本地处理斜杠命令、选模与深度，统计随桌面更新，正文才调用 agentapi', async ({ page }) => {
  const rig = await fixture();
  try {
    await rig.connect();
    await page.goto(rig.url);
    await page.getByRole('link', { name: '历史会话' }).tap();
    await page.getByRole('button', { name: /整理桌面报告.*打开/ }).tap();
    const prompt = page.getByLabel('提示词', { exact: true });
    const send = page.getByRole('button', { name: '发送', exact: true });
    const menu = page.getByRole('menu', { name: 'Antigravity 快捷命令' });
    const modelButton = page.getByRole('button', { name: /选择模型，/ });
    await expect(modelButton).toContainText('Helium');
    await expect(modelButton.locator('.agent-mark-gemini')).toBeVisible();
    const depth = page.getByRole('button', { name: /推理强度，当前为/ });
    await expect(depth).toContainText('极高');
    await prompt.fill('保留这条草稿');
    await page.getByRole('button', { name: '更多输入工具' }).tap();
    await page.getByRole('menuitem', { name: '快捷命令' }).tap();
    await menu.getByRole('menuitem', { name: /\/model/ }).tap();
    await page.getByRole('dialog', { name: '选择模型' }).getByRole('button', { name: '关闭' }).tap();
    await expect(prompt).toHaveValue('保留这条草稿');
    await prompt.fill('/');
    await expect(menu.getByRole('menuitem', { name: /\/model/ })).toBeVisible();
    await prompt.press('Escape');
    await expect(menu).toHaveCount(0);
    await prompt.fill('/model');
    await send.tap();
    const models = page.getByRole('dialog', { name: '选择模型' });
    await expect(models).toContainText('Gemini Helium · xhigh');
    await models.getByRole('radio', { name: 'Gemini 4 Carbon' }).tap();
    await expect(models.getByRole('button', { name: /xhigh/ })).toHaveCount(0);
    await models.getByRole('radio', { name: 'Gemini 4 Neon' }).tap();
    await models.getByRole('button', { name: /medium/ }).tap();
    await models.getByRole('button', { name: '确定' }).tap();
    await expect(prompt).toHaveValue('');
    await expect(modelButton).toContainText('Neon');
    await expect(depth).toContainText('中');
    await expect(modelButton).toHaveAccessibleName('选择模型，下一条使用 Gemini 4 Neon · medium');
    await prompt.fill('/effort high');
    await prompt.press('Enter');
    await expect(depth).toContainText('高');
    await depth.tap();
    await page.getByRole('dialog', { name: '推理强度' }).getByRole('button', { name: /low/ }).tap();
    await expect(modelButton).toHaveAccessibleName('选择模型，下一条使用 Gemini 4 Neon · low');
    await modelButton.tap();
    await models.getByRole('radio', { name: 'Claude Sonnet 5.5' }).tap();
    await models.getByRole('button', { name: /max/ }).tap();
    await models.getByRole('button', { name: '确定' }).tap();
    await expect(modelButton.locator('.agent-mark-claude')).toBeVisible();
    await expect(depth).toContainText('最高');
    await prompt.fill('/');
    await menu.getByRole('menuitem', { name: /\/usage/ }).tap();
    const usage = page.getByRole('dialog', { name: '本会话用量' });
    await expect(usage.locator('.k-ctx-kv b')).toHaveText(['31', '112', '46']);
    rig.append('CHECKPOINT', { input_tokens: 21, cache_read_tokens: 25, output_tokens: 7 });
    await expect(usage.locator('.k-ctx-kv b')).toHaveText(['52', '137', '53']);
    await page.getByRole('button', { name: '查看本会话用量' }).tap();
    await page.getByRole('button', { name: '查看上下文与统计' }).tap();
    const stats = page.getByRole('dialog', { name: '上下文与统计' });
    await expect(stats).toContainText('1 轮 · 2 条');
    await expect(stats).toContainText('46 Token');
    await expect(stats).not.toContainText('压缩上下文');
    await prompt.fill('/compact');
    await send.tap();
    await expect(menu).toContainText('暂不支持此命令');
    await expect(prompt).toHaveValue('/compact');
    await prompt.fill('/compact 保留结论');
    await prompt.press('Enter');
    await expect(menu.getByRole('menuitem', { name: '按原文发送' })).toBeEnabled();
    await expect(prompt).toHaveValue('/compact 保留结论');
    await prompt.fill('/model default');
    await prompt.press('Enter');
    await expect(modelButton).toHaveAccessibleName('选择模型，最近使用 Gemini Helium · xhigh');
    await prompt.fill('/model pro');
    await prompt.press('Control+Enter');
    await expect(modelButton).toHaveText('Pro');
    await expect(depth).toHaveCount(0);
    await prompt.fill('/effort');
    await prompt.press('Enter');
    const adjustable = page.getByRole('dialog', { name: '选择支持调节强度的模型' });
    await expect(adjustable.getByRole('radio', { name: 'Pro' })).toHaveCount(0);
    await expect(adjustable.getByRole('button', { name: '确定' })).toBeDisabled();
    await adjustable.getByRole('radio', { name: 'Gemini Helium' }).tap();
    await expect(adjustable.getByRole('button', { name: /xhigh/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await modelButton.tap();
    await models.getByRole('radio', { name: '自定义模型 ID' }).tap();
    const manual = models.getByRole('textbox', { name: '自定义模型 ID' });
    await manual.fill('--invalid');
    await expect(models.getByRole('button', { name: '确定' })).toBeDisabled();
    await manual.fill('custom-model');
    await expect(models.getByRole('button', { name: '确定' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(modelButton).toHaveText('Pro');
    expect(rig.calls()).toEqual([]);
    const text = '/tmp/notes.txt 请核对';
    await prompt.fill(text);
    await send.tap();
    await expect.poll(rig.calls).toEqual([{ args: ['send-message', '--as-user', '--model=pro', rig.original.id, text], project: rig.original.metadata.projectId }]);
    rig.user(text);
    await expect(page.getByText('已送达桌面会话')).toBeVisible();
    await expect(page.getByRole('button', { name: '查看上下文与统计' })).toHaveText('2轮');
  } finally { await rig.close(); }
});

test('桌面项目只能从当前列表选择，新建操作在断线重试后返回同一会话', async () => {
  const rig = await fixture();
  try {
    await rig.connect();
    const create = { projectId: rig.original.metadata.projectId, operationId: 'a'.repeat(32) };
    const legacy = new Client(rig.port);
    await legacy.auth();
    legacy.send('antigravity.create', create, 'legacy');
    await until(() => legacy.find('error', (m) => m.data.id === 'legacy'));
    const open = async () => {
      const client = new Client(rig.port);
      await client.opened();
      client.send('auth', { token: TOKEN, client: 'web', antigravity: true });
      await until(() => client.sessions.has(rig.sid));
      return client;
    };
    const sender = await open();
    sender.send('antigravity.create', { ...create, projectId: randomUUID() }, 'absent');
    await until(() => sender.find('error', (m) => m.data.id === 'absent'));
    sender.send('antigravity.create', { ...create, model: '--invalid' }, 'invalid');
    await until(() => sender.find('error', (m) => m.data.id === 'invalid'));
    expect(rig.created).toHaveLength(0);
    sender.send('antigravity.create', create, 'first');
    await until(() => rig.created.length === 1);
    sender.ws.terminate();
    const again = await open();
    again.send('antigravity.create', create, 'retry');
    const ack = await until(() => again.find('ack', (m) => m.data.id === 'retry'));
    expect(ack.data.sid).toBe(`ag_${rig.created[0]!.id}`);
    expect(again.sessions.has(ack.data.sid!)).toBe(true);
    expect(rig.requests).toEqual([{ projectId: create.projectId }]);
  } finally { await rig.close(); }
});

test('桌面端重新检查忙碌和归档，拒绝直接访问、越权写入和跨连接的重复投递', async () => {
  const rig = await fixture();
  const { sid, original } = rig;
  const message = { sid, text: '只发送一次', messageId: 'a'.repeat(32) };
  const open = async () => {
    const c = new Client(rig.port);
    await c.opened();
    c.send('auth', { token: TOKEN, client: 'web', antigravity: true });
    await until(() => c.sessions.has(sid));
    return c;
  };
  try {
    await rig.connect();
    const { port } = JSON.parse(readFileSync(join(rig.paths.home, 'endpoint.json'), 'utf8'));
    expect((await fetch(`http://127.0.0.1:${port}/list`, { method: 'POST' })).status).toBe(403);
    const legacy = new Client(rig.port);
    await legacy.auth();
    await until(() => legacy.find('sessions'));
    expect(legacy.sessions.size).toBe(0);
    const c = await open();
    c.send('cmd', { kind: 'key', sid, key: 'Esc' }, 'no-stop-sub');
    await until(() => c.find('error', (m) => m.data.id === 'no-stop-sub' && m.data.text.includes('先打开')));
    c.send('antigravity.send', message, 'no-sub');
    await until(() => c.find('error', (m) => m.data.id === 'no-sub'));
    c.send('sub', { sid, mode: 'term' });
    await until(() => c.find('error', (m) => m.data.text.includes('网页对话')));
    c.send('sub', { sid, mode: 'thread' });
    await until(() => c.find('thread.snapshot'));
    c.send('cmd', { kind: 'key', sid, key: 'Ctrl+C' }, 'desktop-key');
    await until(() => c.find('error', (m) => m.data.id === 'desktop-key' && m.data.text.includes('桌面端')));
    c.send('stop', { sid });
    await until(() => c.find('error', (m) => !m.data.id && m.data.text.includes('桌面端')));
    original.state.runState = 'RUN_STATE_RUNNING';
    c.send('antigravity.send', message, 'busy');
    await until(() => c.find('error', (m) => m.data.id === 'busy' && m.data.text.includes('忙碌')));
    original.state.runState = 'RUN_STATE_IDLE';
    await rig.antigravity.refresh();
    original.annotations.archived = true;
    c.send('cmd', { kind: 'key', sid, key: 'Esc' }, 'archived-stop');
    await until(() => c.find('error', (m) => m.data.id === 'archived-stop' && m.data.text.includes('已变更')));
    expect(rig.cancellations).toHaveLength(0);
    c.send('antigravity.send', message, 'archived');
    await until(() => c.find('error', (m) => m.data.id === 'archived'));
    expect(rig.calls()).toHaveLength(0);
    original.annotations.archived = false;
    await rig.antigravity.refresh();
    const sender = await open();
    sender.send('sub', { sid, mode: 'thread' });
    await until(() => sender.find('thread.snapshot'));
    sender.send('antigravity.send', message, 'first');
    await until(() => rig.calls().length === 1);
    sender.ws.terminate();
    rig.user(message.text);
    const again = await open();
    again.send('sub', { sid, mode: 'thread' });
    await until(() => again.find('thread.snapshot', (m) => m.data.items.some((item) => item.kind === 'user' && item.text === message.text)));
    await expect.poll(async () => {
      const id = randomUUID();
      again.send('antigravity.send', message, id);
      return (await until(() => again.find('error', (m) => m.data.id === id))).data.text;
    }).toContain('已经提交');
    expect(rig.calls()).toHaveLength(1);
  } finally { await rig.close(); }
});
