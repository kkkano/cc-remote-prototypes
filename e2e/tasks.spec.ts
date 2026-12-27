import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { webRoot } from '../packages/daemon/src/assets.ts';
import { desktop, startDesktop } from '../packages/daemon/test/desktop.ts';
import { until } from '../packages/daemon/test/helpers.ts';
import { startTasks, tasks } from './task-fixture.ts';

test('首页历史会话直接续聊电脑的 Codex 记录，退出后恢复原任务', async ({ page }) => {
  const { home, manager, url, close } = await startDesktop(webRoot());
  try {
    const cwd = join(home, 'weekly-report');
    const dir = join(home, 'sessions', '2025', '01', '02');
    const id = '33333333-cccc';
    const file = join(dir, `rollout-2025-01-02T01-02-03-${id}.jsonl`);
    mkdirSync(cwd);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, [
      { type: 'session_meta', payload: { id, cwd, source: 'cli' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '整理周报' }] } },
    ].map((item) => JSON.stringify(item)).join('\n') + '\n');

    await page.goto(url);
    await expect(page.getByText('还没有任务')).toBeVisible();
    const history = page.getByRole('link', { name: '历史会话' });
    await history.tap();
    const record = page.getByRole('button', { name: /整理周报.*继续/ });
    await expect(record).toContainText('weekly-report');
    await record.tap();
    await expect(page.locator('.bar-top .st')).toHaveText('等你回复');
    const original = manager.list()[0]!;
    expect(original).toMatchObject({ profile: 'codex-native', agentSessionId: id });
    expect(original.cwd.replace(/\\/g, '/')).toBe(cwd.replace(/\\/g, '/'));
    await page.getByLabel('提示词', { exact: true }).fill('继续核对数据');
    await page.getByRole('button', { name: '发送', exact: true }).tap();
    await expect(page.locator('.th-assistant').last()).toContainText('echo: 继续核对数据');
    expect(readFileSync(file, 'utf8')).toContain('继续核对数据');
    manager.stop(original.sid);
    await until(() => original.state === 'exited');
    await page.getByRole('link', { name: '返回会话列表' }).tap();
    await expect(page.getByRole('region', { name: '其他会话' })).toContainText('整理周报');
    await history.tap();
    await record.tap();
    await expect(page).toHaveURL(/#\/s\//);
    expect(manager.list()).toHaveLength(1);
    const resumed = manager.list()[0]!;
    expect(resumed.sid).not.toBe(original.sid);
    expect(resumed).toMatchObject({ taskId: original.taskId, agentSessionId: id });
  } finally {
    await close();
  }
});

for (const agent of ['claude', 'codex']) {
  test(`电脑启动 ${agent}，手机接手审批，电脑接回追问并重新附着`, async ({ page }, testInfo) => {
    const { home, manager, input, url, close } = await startDesktop(webRoot());
    const prompt = agent === 'claude' ? '修正日期 EDIT_ASK' : '核实命令 ASK';
    const follow = '继续检查';
    let starts = 0;
    manager.on('added', () => starts++);
    const pc = desktop(home, ['run', agent], true);
    let again: ReturnType<typeof desktop> | undefined;
    try {
      await pc.wait('Ctrl+]');
      const s = manager.list()[0]!;
      const sid = s.sid;
      const pty = manager.pty(sid)!;
      await until(() => s.state === 'idle');
      pc.write(`${prompt}\r`);
      await until(() => s.pending && s.agentSessionId && s.taskTitle === prompt, 15_000, 'pending + record');
      const record = s.agentSessionId;
      await page.goto(url);
      const title = page.getByRole('link', { name: prompt, exact: true });
      await expect(title).toHaveAttribute('href', `#/s/${sid}`);
      await expect(page.getByRole('button', { name: '允许一次' })).toHaveCount(0);
      await title.click();
      const take = page.getByRole('button', { name: '接手操作' });
      await expect(take).toBeEnabled();
      const approval = page.getByRole('region', { name: '权限审批卡片' });
      await expect(approval).toContainText(agent === 'claude' ? 'usage-store.ts' : 'fake-tool-ran');
      await expect(page.getByRole('region', { name: '权限审批操作' })).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('observer.png'), scale: 'css' });
      await page.getByRole('button', { name: '会话选项' }).click();
      await page.getByRole('radio', { name: '原始终端' }).click();
      await expect(page.locator('.xterm-rows')).toContainText(agent === 'claude' ? 'Allow Edit?' : 'Yes, proceed');
      await expect(page.locator('.xterm-rows > div')).toHaveCount(37);
      expect([pty.cols, pty.rows]).toEqual([126, 37]);
      await page.getByRole('button', { name: '返回对话流' }).click();
      await take.click();
      await pc.wait('手机控制中');
      await page.getByRole('region', { name: '权限审批操作' }).getByRole('button', { name: '允许一次' }).click();
      await expect(page.locator('.bar-top .st')).toHaveText('本轮已完成', { timeout: 15_000 });
      expect(input()).toBe(`${prompt}\r\r`);
      pc.write('\x07');
      await expect(take).toBeEnabled();
      pc.write(`${follow}\r`);
      await expect(page.locator('.th-assistant').last()).toContainText(`echo: ${follow}`);
      pc.write('\x1d');
      await pc.wait('已分离');
      expect(await pc.exited()).toBe(0);
      await expect(take).toHaveCount(0);
      expect(pty.alive).toBe(true);
      again = desktop(home, ['attach', sid], true);
      await again.wait(`echo: ${follow}`);
      await expect(take).toBeEnabled();
      expect(manager.list()).toHaveLength(1);
      expect(manager.get(sid)).toMatchObject({ sid, agentSessionId: record, taskTitle: prompt });
      expect(manager.pty(sid)?.pid).toBe(pty.pid);
      expect(starts).toBe(1);
      expect(input()).toBe(`${prompt}\r\r${follow}\r`);
      again.write('\x1d');
      expect(await again.exited()).toBe(0);
    } finally {
      pc.dispose();
      again?.dispose();
      await close();
    }
  });
}

test('手机接手半条输入，核对后续写或清行，断线后重新接手并从首页恢复中断记录', async ({ page }, testInfo) => {
  let rig = await startDesktop(webRoot());
  const pc = desktop(rig.home, ['run', 'claude'], true);
  try {
    await pc.wait('Ctrl+]');
    const s = rig.manager.list()[0]!;
    const { sid } = s;
    const pty = rig.manager.pty(sid)!;
    await until(() => s.state === 'idle');
    pc.write('电脑半行');
    await until(() => rig.input() === '电脑半行');
    await page.goto(rig.url);
    await page.locator(`a.title[href="#/s/${sid}"]`).click();
    const take = page.getByRole('button', { name: '接手操作' });
    await take.click();
    await expect(page.locator('.xterm-rows')).toContainText('电脑半行');
    await until(() => pty.cols < 100);
    await page.screenshot({ path: testInfo.outputPath('handoff-input.png'), scale: 'css' });
    expect(s.taskTitle).toBeNull();
    const box = page.getByLabel('提示词', { exact: true });
    await box.fill('手机补充');
    await page.getByRole('button', { name: '追加文字' }).click();
    await expect(page.locator('.xterm-rows')).toContainText('电脑半行手机补充');
    expect(rig.input()).toBe('电脑半行\x1b[200~手机补充\x1b[201~');
    await page.getByRole('button', { name: '回车', exact: true }).click();
    await expect(page.locator('.bar-top .st')).toHaveText('本轮已完成');
    expect(s.taskTitle).toBe('电脑半行手机补充');
    await page.reload();
    await expect(take).toBeEnabled();
    await expect(box).toHaveCount(0);
    pc.write('\x07');
    await until(() => pty.cols === 126 && pty.rows === 37);
    pc.write('清掉这一行');
    await until(() => rig.input().endsWith('清掉这一行'));
    await take.click();
    await expect(page.locator('.xterm-rows')).toContainText('清掉这一行');
    await page.getByRole('button', { name: '清行 Ctrl+U' }).click();
    await expect(page.getByText('终端有未提交的输入')).toHaveCount(0);
    await until(() => rig.input().endsWith('清掉这一行\x15'));
    await page.getByRole('button', { name: '返回对话流' }).click();
    await box.fill('独立追问');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.th-assistant').last().locator('.md')).toHaveText('echo: 独立追问');
    await rig.close();
    await pc.wait('已中断');
    rig = await startDesktop(webRoot(), { home: rig.home });
    await page.goto(rig.url);
    const card = page.getByRole('region', { name: '其他会话' }).locator('li.card').filter({ hasText: '电脑半行手机补充' });
    await expect(card).toContainText('后台重启时中断');
    await expect(page.getByRole('region', { name: '需要我处理' })).toHaveCount(0);
    await expect(page.locator('.dock-badge')).toHaveCount(0);
    await expect(card.getByRole('button', { name: '移除' })).toBeEnabled();
    await card.getByRole('button', { name: '恢复', exact: true }).click();
    await expect(page.getByRole('button', { name: '切换最近会话' })).toContainText('电脑半行手机补充');
    const next = rig.manager.list()[0]!;
    expect(next.sid).not.toBe(sid);
    expect(next.agentSessionId).toBe(s.agentSessionId);
    expect(next.taskId).toBe(sid);
    expect(rig.manager.list()).toHaveLength(1);
    await expect(page).toHaveURL(new RegExp(`#/s/${next.sid}$`));
  } finally {
    pc.dispose();
    await rig.close();
  }
});

test('同一项目的五个任务和两个客户端', async ({ page }, testInfo) => {
  const { home, input, manager, peer, pushes, ids, close, url } = await startTasks();
  try {
    for (const [name, value] of tasks) {
      expect(input(name)).toContain(value);
      expect(manager.pty(ids[name])?.alive).toBe(true);
    }
    expect(peer.sessions.size).toBe(5);
    let offline = false;
    let disconnect = async () => {};
    const subscriptions: string[] = [];
    await page.routeWebSocket('**/ws', (ws) => {
      if (offline) return void ws.close();
      const remote = ws.connectToServer();
      disconnect = async () => { await ws.close(); await remote.close(); };
      ws.onMessage((raw) => {
        const m = JSON.parse(String(raw));
        if (m.t === 'sub') subscriptions.push(m.data.sid);
        remote.send(raw);
      });
    });
    await page.goto(url);
    const cards = page.locator('.kettu-home li.card');
    await expect(cards).toHaveCount(5);
    console.log('五项首次可见检查点（导航起算，毫秒）', await page.evaluate(() => Math.round(performance.now())));
    await page.screenshot({ path: testInfo.outputPath('tasks.png'), scale: 'css' });
    const card = (name: keyof typeof ids) => cards.filter({ has: page.locator(`a.title[href="#/s/${ids[name]}"]`) });
    const open = async (name: keyof typeof ids) => {
      await card(name).locator('a.title').click();
      await expect(page).toHaveURL(new RegExp(`#/s/${ids[name]}$`));
    };
    const back = async () => page.getByRole('link', { name: '返回会话列表' }).click();
    const needs = page.getByRole('region', { name: '需要我处理' });
    const results = page.getByRole('region', { name: '最近结果' });
    const badge = page.locator('.dock-badge');
    const verifyList = async () => {
      for (const [name, value] of tasks) await expect(card(name).locator('.title')).toHaveText(value);
      const last = await cards.last().locator('.title').boundingBox();
      const nav = await page.locator('.dock-nav-wrap').boundingBox();
      expect(last!.y + last!.height).toBeLessThan(nav!.y);
      await expect(needs.locator('li')).toHaveCount(2);
      await expect(badge).toHaveText('2');
      await expect(card('A')).toContainText('usage-store.ts');
      await expect(card('A')).toContainText('+2 −1');
      await expect(card('B')).toContainText('共 2 题');
      await expect(card('C')).toHaveClass(/st-running/);
      await expect(card('D')).toContainText('echo: 生成导出样例');
      await expect(card('D').getByLabel('未读结果')).toBeVisible();
      await expect(results).toContainText('执行失败 · stream disconnected');
      await expect(card('E').getByLabel('未读结果')).toBeVisible();
      await expect(results.getByRole('heading')).toContainText('2 未读');
    };
    await verifyList();
    await page.getByRole('button', { name: '搜索会话' }).click();
    await page.getByRole('searchbox').fill('存储格式');
    await expect(cards).toHaveCount(1);
    await expect(needs.getByRole('heading')).toContainText('1');
    await expect(badge).toHaveText('2');
    await page.getByRole('button', { name: '搜索会话' }).click();
    await page.getByRole('button', { name: /切换到.*模式/ }).click();
    await verifyList();
    await page.screenshot({ path: testInfo.outputPath('tasks-theme.png'), scale: 'css' });
    await page.reload();
    await verifyList();
    expect(subscriptions).toEqual([]);
    const order = await cards.locator('.title').allTextContents();
    await open('B');
    await expect(page.getByLabel('2 项待处理')).toBeVisible();
    await page.getByRole('button', { name: '切换最近会话' }).click();
    await expect(page.locator('.switcher-row .t')).toHaveText(order);
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('radio', { name: /UUID/ }).click();
    await page.getByRole('button', { name: '下一题 →' }).click();
    await page.getByRole('radio', { name: /SQLite/ }).click();
    await page.getByRole('button', { name: '提交回答' }).click();
    await expect(page.locator('.bar-top .st')).toHaveText('本轮已完成');
    expect(input('B').endsWith('\r\r\r')).toBe(true);
    await back();
    await expect(badge).toHaveText('1');
    await open('A');
    await expect(page.locator('.diff-add-num')).toHaveText('+2');
    await back();
    const before = tasks.map(([name]) => input(name));
    offline = true;
    await disconnect();
    await expect(card('A').getByRole('button', { name: '允许一次' })).toBeDisabled();
    peer.send('approval', { sid: ids.A, action: 'allow', pendingId: peer.sessions.get(ids.A)?.pending?.id }, 'other');
    await until(() => peer.sessions.get(ids.A)?.turn?.outcome === 'completed');
    offline = false;
    await expect(card('A').getByRole('button', { name: '允许一次' })).toHaveCount(0);
    await expect(results).toContainText('修正统计日期');
    await expect(needs).toHaveCount(0);
    await expect(badge).toHaveCount(0);
    await expect(card('E').getByLabel('未读结果')).toBeVisible();
    for (const [i, [name]] of tasks.entries()) expect(input(name)).toBe(before[i] + (name === 'A' ? '\r' : ''));

    await open('C');
    await page.getByRole('button', { name: '停止当前任务（Esc）' }).click();
    await expect(page.locator('.bar-top .st')).toHaveText('本轮已中断');
    await back();
    await expect(results).toContainText('本轮已中断');
    expect(pushes.some((m) => m.sid === ids.C && m.kind === 'done')).toBe(false);
    await open('E');
    await expect(page.locator('.thread-scroll')).toContainText('stream disconnected');
    await expect(page.locator('.k-title-badge')).toHaveCount(0);
    await back();
    await expect(results).toContainText('核对失败处理');
    await expect(card('E').getByLabel('未读结果')).toHaveCount(0);
    await expect(needs).toHaveCount(0);
    await open('D');
    await expect(page.locator('.th-assistant')).toContainText('echo: 生成导出样例');
    await expect(page.locator('.th-msg-foot').last()).toBeInViewport({ ratio: 1 });
    await back();
    await expect(card('D').getByLabel('未读结果')).toHaveCount(0);
    await page.reload();
    await expect(cards).toHaveCount(5);
    await expect(card('D').getByLabel('未读结果')).toHaveCount(0);
    await open('D');
    await page.getByLabel('提示词', { exact: true }).fill('追加示例 HOLD_RESULT');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.bar-top .st')).toHaveText('运行中');
    await back();
    await expect(card('D')).not.toContainText('echo: 生成导出样例');
    writeFileSync(join(home, 'release-D'), 'ok');
    await expect(card('D')).toContainText('echo: 追加示例');
    await expect(card('D').locator('.title')).toHaveText('生成导出样例');
    await expect(card('D').getByLabel('未读结果')).toBeVisible();
    await open('E');
    await page.getByLabel('提示词', { exact: true }).fill('重新检查');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.th-assistant').last()).toContainText('echo: 重新检查');
    await expect(page.locator('.bar-top .st')).toHaveText('本轮已完成');
    // 输入后立即切换，覆盖 300 ms 定时保存之前卸载输入框的路径。
    const draft = page.getByLabel('提示词', { exact: true });
    await draft.fill('E 的新草稿\n  先别提交');
    await back();
    await open('D');
    await expect(draft).toHaveValue('');
    await draft.fill('D 的新草稿');
    await back();
    await open('E');
    await expect(draft).toHaveValue('E 的新草稿\n  先别提交');
    await back();
    await open('D');
    await expect(draft).toHaveValue('D 的新草稿');
  } finally {
    await close();
  }
});
