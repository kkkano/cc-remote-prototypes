// 详情页与 Kettu 手机端 UI 完整 E2E（手机视口 + fake-claude / fake-codex）。
// 既断言对话流 / 审批卡 / 提问卡 / 主题 / 原始终端兜底界面，也断言后端实际写入 PTY 的字节。
import { existsSync, readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { E2E_INPUT_LOG, E2E_TOKEN, E2E_WORK } from './env.ts';

const inputLog = () => (existsSync(E2E_INPUT_LOG) ? readFileSync(E2E_INPUT_LOG, 'utf8') : '');
const screen = (page: Page) => page.locator('.xterm-rows');
const thread = (page: Page) => page.locator('.thread-scroll');
const state = (page: Page) => page.locator('.bar-top .st');
const dockValue = (page: Page, name: string) => page.locator('.dock .cmd', { hasText: name }).locator('.v');

async function openDock(page: Page): Promise<void> {
  if (!(await page.locator('.dock').isVisible())) {
    await page.getByRole('button', { name: '更多输入工具' }).click();
    await page.getByRole('menuitem', { name: '权限与快捷命令' }).click();
  }
  await expect(page.locator('.dock')).toBeVisible();
}

async function switchToTerminal(page: Page): Promise<void> {
  await page.getByRole('button', { name: '会话选项' }).click();
  await page.getByRole('radio', { name: '原始终端' }).click();
  await expect(screen(page)).toBeVisible({ timeout: 15_000 });
}

/** 首页 → 新会话面板 → 启动 fake 会话 → 进入详情页（默认对话视图，不直接显示终端） */
async function openSession(page: Page, dark = false): Promise<void> {
  await page.goto(`/#token=${E2E_TOKEN}`);
  if (dark) await page.getByRole('button', { name: '切换到深色模式' }).click();
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^fake/ }).click();
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(state(page)).toHaveText('等你回复', { timeout: 20_000 });
  await expect(thread(page)).toBeVisible();
  await expect(screen(page)).toHaveCount(0);
}

async function expectPageFits(page: Page) {
  for (const surface of ['html', '.app', '.thread-scroll', '.thread-inner', '.controls']) {
    const overflow = await page.locator(surface).evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow, `${surface} 横向溢出`).toBeLessThanOrEqual(1);
  }
}

// 在布局视口不变时模拟软键盘缩小并上移可视区，触发产品实际使用的 visualViewport 监听器。
async function keyboardHeight(page: Page, pixels: number) {
  return page.evaluate((keyboard) => {
    const viewport = window.visualViewport!;
    const top = keyboard ? 28 : 0;
    const height = window.innerHeight - keyboard;
    Object.defineProperties(viewport, {
      height: { configurable: true, value: height },
      offsetTop: { configurable: true, value: top },
    });
    viewport.dispatchEvent(new Event('resize'));
    viewport.dispatchEvent(new Event('scroll'));
    return top + height;
  }, pixels);
}

for (const [width, height] of [[360, 800], [390, 844], [430, 932]] as const) {
  test(`P3 ${width}×${height} 长内容、待办定位与软键盘`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const screenshots = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}-${width}.png`), scale: 'css' });
    // 暂存计划后的真实帧，保证快速假引擎也能检查运行态，随后按原序放行。
    let resume = () => {};
    await page.routeWebSocket('**/ws', (ws) => {
      const server = ws.connectToServer();
      const queue: (string | Buffer)[] = [];
      let holding = false;
      resume = () => {
        holding = false;
        for (const raw of queue.splice(0)) ws.send(raw);
      };
      server.onMessage((raw) => {
        if (holding) return void queue.push(raw);
        ws.send(raw);
        const m = JSON.parse(String(raw));
        if (m.t === 'thread.upsert' && m.data.items.some((item: { todos?: unknown[] }) => item.todos?.length)) holding = true;
      });
    });
    let logs = 0;
    page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/tool-output') logs++; });
    await openSession(page, width === 390);
    await expect(page.locator('html')).toHaveAttribute('data-theme', width === 390 ? 'dark' : 'light');
    const input = page.getByLabel('提示词', { exact: true });
    const send = page.getByRole('button', { name: '发送', exact: true });
    await input.fill('检查日期 RICH_FLOW MOBILE_LONG EDIT_ASK');
    await send.click();
    const run = thread(page).locator('.ks-run-head').first();
    await expect(run).toHaveAttribute('aria-expanded', 'false');
    const plan = page.locator('.k-plan-toggle');
    await expect(plan).toContainText('1/3');
    await plan.click();
    await expect(page.getByRole('region', { name: '当前执行计划' })).toContainText('回归验证');
    await expect(page.locator('.ks-status')).toBeVisible();
    await screenshots('running');
    await run.click();
    resume();
    const approval = page.getByRole('region', { name: '权限审批卡片' });
    const allow = page.getByRole('button', { name: '允许一次' });
    await expect(approval).toBeVisible();
    await expect(plan).toHaveCount(0);
    await expect(allow).toHaveCount(1);
    await expect(run).toHaveAttribute('aria-expanded', 'true');
    expect(logs).toBe(0);
    await thread(page).locator('.cat-execute .ks-step-row').click();
    const shell = thread(page).locator('.ks-shell-out');
    await expect(shell).toContainText('检查 210');
    expect(logs).toBe(1);
    await shell.getByRole('button', { name: /展开更早/ }).click();
    await expect(shell).toContainText('检查 1 ·');
    await expectPageFits(page);
    const locate = page.getByRole('button', { name: /定位审批/ });
    await locate.click();
    await expect(locate).toHaveCount(0);
    await expect(allow).toBeInViewport({ ratio: 1 });
    await screenshots('approval');
    await approval.getByRole('button', { name: /展开完整 diff/ }).click();
    await expect(approval.locator('.diff-code')).toContainText('date65');
    expect(await approval.locator('.diff-code').evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect(locate).toBeInViewport();
    await expect(allow).toHaveCount(1);
    await expect(allow).toBeInViewport({ ratio: 1 });
    await expectPageFits(page);
    await screenshots('diff');
    await thread(page).evaluate((el) => { el.scrollTop = 0; });
    await expect(run).toBeInViewport();
    const before = (await run.boundingBox())!.y;
    await allow.click();
    await expect(state(page)).toHaveText('本轮已完成');
    await expect(run).toHaveAttribute('aria-expanded', 'true');
    await expect(shell).toContainText('检查 1 ·');
    expect(Math.abs((await run.boundingBox())!.y - before)).toBeLessThanOrEqual(2);
    await expect(page.locator('.scroll-unread-dot')).toBeVisible();
    await screenshots('steps');
    await page.getByRole('button', { name: '回到底部' }).click();
    const answer = thread(page).locator('.th-assistant');
    await expect(answer).toContainText('全部 210 项检查通过');
    await expect(answer.getByRole('button', { name: '复制回复' })).toBeInViewport({ ratio: 1 });
    const code = answer.locator('.md-code-block pre');
    expect(await code.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
      return el.scrollLeft;
    })).toBeGreaterThan(0);
    await answer.getByRole('button', { name: '复制代码' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('const keys = events.map');
    await expectPageFits(page);
    await screenshots('answer');
    await input.fill('前两行\n  保留缩进\n' + '长段落文字'.repeat(150));
    await expect.poll(() => input.evaluate((el) => el.clientHeight)).toBeGreaterThan(100);
    const bottom = await keyboardHeight(page, 340);
    await expect.poll(async () => (await send.boundingBox())!.y + (await send.boundingBox())!.height).toBeLessThanOrEqual(bottom);
    await screenshots('keyboard');
    await expect(answer.getByRole('button', { name: '复制回复' })).toBeInViewport({ ratio: 1 });
    expect(await input.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await expectPageFits(page);
    await keyboardHeight(page, 0);
    await input.fill('确认选项 MULTI_QUESTION');
    await send.click();
    const question = page.getByRole('region', { name: 'Agent 提问卡片' });
    await question.getByRole('button', { name: /自行输入/ }).click();
    const custom = question.getByPlaceholder('输入你的想法…');
    await custom.fill('项目编号');
    const questionBottom = await keyboardHeight(page, 340);
    await expect(custom).toBeInViewport({ ratio: 1 });
    const next = question.getByRole('button', { name: '下一题 →' });
    await expect.poll(() => next.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(questionBottom);
    await keyboardHeight(page, 0);
    await thread(page).evaluate((el) => { el.scrollTop = 0; });
    await expect(page.getByRole('button', { name: '回到提问' })).toBeInViewport();
    await page.getByRole('button', { name: '回到提问' }).click();
    await expect(custom).toHaveValue('项目编号');
    await next.click();
    await question.getByRole('checkbox', { name: /JSON lines/ }).click();
    await expect(question.getByRole('checkbox', { checked: true })).toHaveCount(2);
    await expectPageFits(page);
    await screenshots('question');
    await question.getByRole('button', { name: '提交回答' }).click();
    await expect(state(page)).toHaveText('本轮已完成');
    await expect(thread(page).locator('.th-user-bubble').last()).toContainText('项目编号');
    await expect(thread(page).locator('.th-user-bubble').last()).toContainText('SQLite file、JSON lines log');
    await expect(plan).toHaveCount(0);
  });
}

test('P3 对话与终端在中文组合态和 229 回车时不提交，粘贴保留换行和缩进', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await openSession(page);
  const input = page.getByLabel('提示词', { exact: true });
  for (const mode of ['对话', '终端']) {
    if (mode === '终端') await switchToTerminal(page);
    const before = inputLog();
    const value = `${mode}中文输入\n  第二行\n\n    最后一行`;
    await page.evaluate((text) => navigator.clipboard.writeText(text), value);
    await input.focus();
    await page.keyboard.press('ControlOrMeta+v');
    await expect(input).toHaveValue(value);
    await input.evaluate((el, ctrlKey) => {
      const enter = { key: 'Enter', ctrlKey, bubbles: true, cancelable: true };
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', enter));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { ...enter, isComposing: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { ...enter, keyCode: 229 }));
    }, mode === '对话');
    await expect(input).toHaveValue(value);
    expect(inputLog()).toBe(before);
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    await input.press(mode === '对话' ? 'Control+Enter' : 'Enter');
    await expect.poll(inputLog).toBe(`${before}\x1b[200~${value}\x1b[201~\r`);
    await expect(input).toHaveValue('');
    await expect(state(page)).toHaveText('本轮已完成');
  }
});

test('P3 部分附件失败仍保留成功项与上传中编辑的多行正文，终端可重选再发送', async ({ page }) => {
  await openSession(page);
  const input = page.getByLabel('提示词', { exact: true });
  const send = page.getByRole('button', { name: '发送', exact: true });
  const draft = '第一行\n  正文\n    末行';
  const file = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment') };
  let release!: () => void;
  const uploaded = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/uploads?**', async (route) => {
    if (route.request().headers()['x-filename'] === 'failed.txt') {
      return route.fulfill({ status: 413, json: { error: '文件超过 15 MB' } });
    }
    await uploaded;
    await route.continue();
  });
  const picker = page.locator('input[type="file"]');
  await input.fill('初稿');
  await picker.setInputFiles([file, { ...file, name: 'failed.txt' }]);
  await expect(send).toBeDisabled();
  await input.fill(draft);
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 8));
  release();
  await expect(page.locator('.composer .draft')).toContainText('1 个附件上传失败');
  await expect(page.locator('.k-att-chip')).toHaveCount(1);
  await expect(input).toHaveValue(/^第一行\n  正文 .*notes\.txt"? \n    末行$/);
  await page.getByRole('button', { name: '移除附件 notes.txt' }).click();
  await expect(input).toHaveValue(draft);
  await switchToTerminal(page);
  await expect(input).toHaveValue('');
  await input.fill('终端补充');
  await picker.setInputFiles({ ...file, name: 'failed.txt' });
  await expect(page.locator('.k-term-dock')).toContainText('1 个附件上传失败');
  await expect(input).toHaveValue('终端补充');
  await picker.setInputFiles(file);
  await expect(page.locator('.k-term-dock')).toContainText('已添加附件');
  const value = (await input.inputValue()).trimEnd();
  expect(value).toMatch(/^终端补充 .*notes\.txt"?$/);
  const before = inputLog();
  await send.click();
  await expect.poll(inputLog).toBe(`${before}\x1b[200~${value}\x1b[201~\r`);
  await expect(page.locator('.k-att-chip')).toHaveCount(0);
  await page.getByRole('button', { name: '返回对话流' }).click();
  await expect(input).toHaveValue(draft);
});

test('P3 拒绝审批后解释只发送一次', async ({ page }) => {
  await openSession(page);
  const input = page.getByLabel('提示词', { exact: true });
  await input.fill('核对变更 EDIT_ASK');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('需要确认');
  const before = inputLog();
  const reason = '保留原来的日期格式';
  await input.fill(reason);
  await page.getByRole('button', { name: '拒绝并发送' }).click();
  await expect(page.getByRole('region', { name: '权限审批操作' })).toHaveCount(0);
  await expect(thread(page).locator('.th-assistant').last()).toContainText(reason);
  expect(inputLog()).toBe(`${before}\x1b\x1b[200~${reason}\x1b[201~\r`);
});

test('多行提示词在对话流中以气泡与回复卡片展示，且只提交一次', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('line one\nline two');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(thread(page).locator('.th-user-bubble')).toContainText('line one');
  await expect(thread(page).locator('.th-assistant')).toContainText('echo: line one');
  await expect(state(page)).toHaveText('本轮已完成');
  expect(inputLog()).toContain('\x1b[200~line one\nline two\x1b[201~\r');
  await expect(page.getByLabel('提示词', { exact: true })).toHaveValue('');
});

test('丢失回执后保留待核实文本和新草稿，重连与刷新均只写一次', async ({ page }) => {
  const value = '核对回执样例';
  const draft = '刚输入的新草稿';
  const before = inputLog().length;
  let dropped = false;
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer();
    let commandId: string | undefined;
    ws.onMessage((raw) => {
      const m = JSON.parse(String(raw));
      if (m.t === 'cmd' && m.data.value === value) commandId = m.id;
      server.send(raw);
    });
    server.onMessage((raw) => {
      const m = JSON.parse(String(raw));
      if (!dropped && commandId && m.t === 'ack' && m.data.id === commandId) {
        dropped = true;
        return;
      }
      ws.send(raw);
    });
  });
  await openSession(page);
  const input = page.getByLabel('提示词', { exact: true });
  const send = page.getByRole('button', { name: '发送', exact: true });
  await input.fill(value);
  await send.click();
  await input.fill(draft);
  await expect(thread(page).locator('.th-assistant')).toContainText(value);
  const review = page.locator('.input-review');
  await expect(review).toContainText('结果待核实', { timeout: 12_000 });
  expect(dropped).toBe(true);
  await expect(input).toHaveValue(draft);
  await page.reload();
  await expect(input).toHaveValue(draft);
  await expect(send).toBeDisabled();
  await review.locator('summary').click();
  await expect(review.locator('pre')).toHaveText(value);
  await review.getByRole('button', { name: '追加到草稿' }).click();
  await expect(input).toHaveValue(`${draft}\n${value}`);
  await expect(send).toBeEnabled();
  expect(inputLog().slice(before).split(value)).toHaveLength(2);
});

test('连接旧后台仍能发消息，待办引导到终端', async ({ page }) => {
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer();
    server.onMessage((raw) => {
      const m = JSON.parse(String(raw));
      if (m.t === 'hello') delete m.data.capabilities;
      if (m.t !== 'term.ready') ws.send(JSON.stringify(m));
    });
  });
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('兼容测试 EDIT_ASK');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('需要确认');
  await expect(page.getByRole('button', { name: '允许一次' })).toHaveCount(0);
  await page.getByRole('button', { name: '查看终端' }).click();
  await expect(screen(page)).toContainText('Allow Edit?');
  const before = inputLog();
  await page.getByRole('button', { name: '⏎', exact: true }).click();
  await expect(screen(page)).toContainText('allowed');
  await expect(state(page)).toHaveText('本轮已完成');
  expect(inputLog()).toBe(before + '\r');
});

test('其他会话可折叠、搜索和批量隐藏，长按与右键打开菜单，撤销和刷新只影响本机', async ({ page, context }, testInfo) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  const common = { agent: 'claude', title: '工作台', profile: 'fake', cwd: E2E_WORK, startedAt: now - 3600000, lastEventAt: now };
  const others = Array.from({ length: 8 }, (_, i) => ({
    ...common, sid: `test-${i}`, agent: i % 2 ? 'codex' : 'claude', taskTitle: `项目记录 ${i + 1}`,
    state: i < 4 ? 'exited' : 'idle', interrupted: i === 1, lastEventAt: now - i * 60000,
  }));
  const list = [
    { ...common, sid: 'live', taskTitle: '检查发布进度', state: 'running' },
    { ...common, sid: 'ask', taskTitle: '等待工作区确认', state: 'starting', startupPrompt: '确认工作区信任' },
    { ...common, sid: 'auto', taskTitle: '自动续跑', state: 'exited', interrupted: true, limit: { resumeAt: Math.floor(now / 1000) + 600, strategy: 'wait' } },
    ...others,
  ];
  const writes: string[] = [];
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer();
    server.onMessage((raw) => {
      const m = JSON.parse(String(raw));
      if (m.t === 'sessions') m.data.list = list;
      ws.send(JSON.stringify(m));
    });
    ws.onMessage((raw) => {
      const type = JSON.parse(String(raw)).t;
      if (!['auth', 'ping'].includes(type)) writes.push(type);
      server.send(raw);
    });
  });
  await page.goto(`/#token=${E2E_TOKEN}`);
  const other = page.getByRole('region', { name: '其他会话' });
  const rows = other.locator('.task-row');
  const menu = page.getByRole('dialog');
  const manage = other.getByRole('button', { name: '管理其他会话' });
  const active = page.getByRole('region', { name: '进行中' });
  const needs = page.getByRole('region', { name: '需要我处理' });
  await expect(rows).toHaveCount(5);
  await expect(manage).toHaveText('管理');
  await page.screenshot({ path: testInfo.outputPath('current.png'), scale: 'css' });
  await needs.getByRole('button', { name: '更多操作' }).tap();
  await expect(menu).toBeVisible();
  await expect(menu.getByText('从当前列表隐藏')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  const title = active.getByRole('link', { name: '检查发布进度' });
  const cdp = await context.newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', point?: { x: number; y: number }) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
  const box = (await title.boundingBox())!;
  const point = { x: box.x + 20, y: box.y + 5 };
  // 固定手势计时，避免 CI 的 CDP 延迟把移动取消变成长按。
  await page.clock.pauseAt(now + 60_000);
  await touch('touchStart', point);
  await touch('touchMove', { x: point.x + 25, y: point.y });
  await touch('touchCancel');
  await page.clock.runFor(500);
  await expect(menu).toHaveCount(0);
  await touch('touchStart', point);
  await page.clock.runFor(500);
  await expect(menu).toBeVisible();
  await touch('touchEnd');
  await page.clock.resume();
  await expect(menu.getByText('查看进度')).toBeVisible();
  await expect(menu.getByText('静音会话通知')).toBeVisible();
  await expect(menu.getByText('清理托管记录与附件')).toHaveCount(0);
  await menu.getByText('从当前列表隐藏').tap();
  await expect(title).toHaveCount(0);
  await page.getByRole('button', { name: '撤销' }).tap();
  await expect(title).toBeVisible();
  await rows.first().locator('.title').click({ button: 'right' });
  await expect(menu.getByText('恢复会话')).toHaveCount(0);
  await expect(menu.getByText('清理托管记录与附件')).toBeVisible();
  await page.keyboard.press('Escape');
  await other.getByRole('button', { name: /其他会话 8/ }).tap();
  await expect(rows).toHaveCount(0);
  await page.getByRole('button', { name: '搜索会话' }).tap();
  await page.getByRole('searchbox').fill('项目记录');
  await expect(rows).toHaveCount(8);
  await expect(manage).toHaveCount(0);
  await page.getByRole('button', { name: '搜索会话' }).tap();
  await other.getByRole('button', { name: /其他会话 8/ }).tap();
  await other.getByRole('button', { name: '查看全部 8 条' }).tap();
  await expect(rows).toHaveCount(8);
  await other.getByRole('button', { name: '收起' }).tap();
  await expect(rows).toHaveCount(5);
  await manage.tap();
  await menu.getByText(/隐藏所有已退出会话/).tap();
  await expect(rows).toHaveCount(4);
  await expect(active.locator('li')).toHaveCount(2);
  await page.getByRole('button', { name: '撤销' }).tap();
  await expect(rows).toHaveCount(5);
  await manage.tap();
  await menu.getByText(/隐藏所有已退出会话/).tap();
  await manage.tap();
  await menu.getByText(/隐藏所有空闲会话/).tap();
  await page.reload();
  await expect(manage).toBeVisible();
  await expect(rows).toHaveCount(0);
  await expect(active.locator('li')).toHaveCount(2);
  await expect(page.locator('.dock-badge')).toHaveText('1');
  await manage.tap();
  await menu.getByText(/显示已隐藏会话/).tap();
  await expect(rows).toHaveCount(8);
  expect(writes).toEqual([]);
});

test('同名会话可区分，待办只统计需要操作的确认和手动续跑', async ({ page }) => {
  const startedAt = Date.now() - 20_000;
  const common = { title: '同一项目', agent: 'claude', profile: 'fake', cwd: E2E_WORK, startedAt, lastEventAt: startedAt };
  const limit = { type: 'five_hour', strategy: 'wait', retries: 0, resetsAt: Math.floor(Date.now() / 1000) + 600 };
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer();
    server.onMessage((raw) => {
      const m = JSON.parse(String(raw));
      if (m.t === 'sessions') m.data.list = [
        { ...common, sid: 'slow1', state: 'starting' },
        { ...common, sid: 'trust', state: 'starting', startupPrompt: '确认工作区信任' },
        { ...common, sid: 'reply', state: 'needs_confirm', interaction: { pendingId: 'sent', status: 'awaitingFeedback' } },
        { ...common, sid: 'auto1', state: 'limited', limit: { ...limit, resumeAt: limit.resetsAt } },
        { ...common, sid: 'auto2', state: 'exited', interrupted: true, limit: { ...limit, resumeAt: limit.resetsAt } },
        { ...common, sid: 'limit', state: 'limited', limit: { ...limit, resumeAt: null, cancelled: true } },
        { ...common, sid: 'crash', state: 'exited', unexpectedExit: true },
        { ...common, sid: 'error', state: 'error' },
        { ...common, sid: 'idle1', state: 'idle' },
      ];
      ws.send(JSON.stringify(m));
    });
  });
  await page.goto(`/#token=${E2E_TOKEN}`);
  const titles = page.locator('.task-row .title');
  await expect(titles).toHaveCount(9);
  expect(new Set(await titles.allTextContents()).size).toBe(9);
  const active = page.getByRole('region', { name: '进行中' });
  await expect(active.locator('li')).toHaveCount(4);
  await expect(active).toContainText('启动较慢');
  await expect(active).toContainText('自动继续');
  await expect(active).toContainText('自动恢复');
  await expect(active).toContainText('等待电脑确认');
  await expect(active.locator('li').filter({ hasText: '启动较慢' }).getByRole('link', { name: '查看终端' })).toHaveAttribute('href', '#/s/slow1/term');
  const needs = page.getByRole('region', { name: '需要我处理' });
  await expect(needs).toContainText('确认工作区信任');
  await expect(needs.locator('a.title')).toHaveText([/^trust ·/, /^limit ·/]);
  await expect(page.getByRole('region', { name: '最近结果' })).toContainText('执行失败');
  await expect(page.getByRole('region', { name: '其他会话' })).toContainText('意外退出');
  await expect(page.locator('.dock-badge')).toHaveText('2');
  await expect(page.getByLabel('未读结果')).toHaveCount(0);
});

test('Edit Diff 审批卡片 + 首页 Needs you 内联一键审批', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('please EDIT_ASK');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('需要确认', { timeout: 20_000 });

  // 审批内容展开，当前待办只挂载一组审批按钮。
  const aprCard = page.getByRole('region', { name: '权限审批卡片' });
  await expect(aprCard).toContainText('src/usage/usage-store.ts');
  await expect(aprCard.locator('.diff-add-num')).toHaveText('+2');
  await expect(aprCard.locator('.diff-del-num')).toHaveText('-1');
  await expect(page.getByRole('region', { name: '权限审批操作' })).toBeVisible();

  // 返回首页：在「需要我处理」区直接一键「允许一次」
  await page.getByRole('link', { name: '返回会话列表' }).click();
  const title = page.getByRole('link', { name: 'please EDIT_ASK', exact: true });
  const target = page.getByRole('region', { name: '需要我处理' }).getByRole('listitem').filter({ has: title });
  await expect(target).toContainText('src/usage/usage-store.ts');
  await target.getByRole('button', { name: '允许一次' }).click();
  await expect(target).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('region', { name: '最近结果' }).getByRole('listitem').filter({ has: title })).toContainText('echo: please EDIT_ASK');
});

test('多步提问卡片（AskUserQuestion）：选择选项逐步提交', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('please QUESTION');
  await page.getByRole('button', { name: '发送', exact: true }).click();

  const qCard = page.getByRole('region', { name: 'Agent 提问卡片' });
  await expect(qCard).toBeVisible({ timeout: 20_000 });
  await expect(qCard).toContainText('第 1 / 2 题');
  await expect(qCard).toContainText('How should note IDs be generated?');
  await qCard.getByRole('radio', { name: /UUID v7/ }).click();
  await qCard.getByRole('button', { name: '下一题 →' }).click();

  await expect(qCard).toContainText('第 2 / 2 题');
  await qCard.getByRole('radio', { name: /SQLite file/ }).click();
  await qCard.getByRole('button', { name: '提交回答' }).click();
  await expect(qCard).toHaveCount(0, { timeout: 15_000 });
  await expect(state(page)).toHaveText('本轮已完成', { timeout: 15_000 });
});

test('拖动 effort → fake-claude 收到 /effort high，界面以状态栏回报为准', async ({ page }) => {
  await openSession(page);
  await openDock(page);
  await expect(dockValue(page, 'effort')).toHaveText('xhigh');
  await page.locator('.dock .cmd', { hasText: 'effort' }).click();
  const range = page.locator('.effort-pop input[type="range"]');
  const box = (await range.boundingBox())!;
  const at = (i: number) => box.x + 12 + ((box.width - 24) * i) / 4;
  const y = box.y + box.height / 2;
  await page.mouse.move(at(3), y);
  await page.mouse.down();
  await page.mouse.move(at(2.5), y, { steps: 4 });
  await page.mouse.move(at(2), y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(inputLog).toContain('/effort high\r');
  expect(inputLog().match(/\/effort /g)).toHaveLength(1);
  await expect(dockValue(page, 'effort')).toHaveText('high');
  await expect(dockValue(page, 'effort')).not.toHaveClass(/wait/);
});

test('Claude 侧边对话：独立悬浮临时面板发 /btw，抓取浮层回答渲染且不改变主会话状态', async ({ page }) => {
  await openSession(page);
  await page.getByRole('button', { name: '更多输入工具' }).click();
  const plusMenu = page.getByRole('menu', { name: '输入工具' });
  await expect(plusMenu).not.toContainText('btw');
  await plusMenu.getByRole('menuitem', { name: /侧边对话/ }).click();

  const sidePanel = page.getByRole('region', { name: '侧边对话' });
  await expect(sidePanel).toBeVisible();
  await expect(sidePanel).toContainText('临时');
  await sidePanel.getByLabel('侧边对话输入').fill('顺便问一句\n第二行');
  await sidePanel.getByRole('button', { name: '发送侧边消息' }).click();

  await expect.poll(inputLog).toContain('/btw 顺便问一句 第二行\r');
  await expect(sidePanel.locator('.k-side-asst')).toContainText('顺便问一句 第二行', { timeout: 6000 });
  await expect(state(page)).toHaveText('等你回复');

  // 收起成悬浮胶囊后可再展开
  await sidePanel.getByRole('button', { name: '收起侧边对话' }).click();
  await expect(page.getByRole('region', { name: '侧边对话（已收起）' })).toBeVisible();
});

test('运行中输入框为空时按钮变成停止，Esc 能打断并在对话流显示提示', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('work SLOW');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
  await expect(thread(page)).toContainText('sleep 20');
  const stop = page.getByRole('button', { name: '停止当前任务（Esc）' });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(thread(page)).toContainText('已中断当前任务', { timeout: 5000 });
  await expect(state(page)).toHaveText('本轮已中断', { timeout: 5000 });
});

test('模型面板：切换成功以状态栏为准；没生效时回滚并提示', async ({ page }) => {
  test.setTimeout(90_000);
  await openSession(page);
  await openDock(page);
  await page.locator('.dock .cmd', { hasText: '模型' }).click();
  await page.getByLabel('其他模型名').fill('claude-fake-2');
  await page.getByRole('button', { name: '切换', exact: true }).click();
  await expect.poll(inputLog).toContain('/model claude-fake-2\r');
  await page.getByRole('button', { name: '更多输入工具' }).click();
  await expect(page.getByRole('menuitem', { name: '切换模型' })).toContainText('fake-2');
  await page.keyboard.press('Escape');
  await openDock(page);
  await expect(dockValue(page, '模型')).toHaveText('fake-2');

  await page.locator('.dock .cmd', { hasText: '模型' }).click();
  await page.getByLabel('其他模型名').fill('claude-bad');
  await page.getByRole('button', { name: '切换', exact: true }).click();
  await openDock(page);
  await expect(dockValue(page, '模型')).toHaveText('bad');
  await expect(dockValue(page, '模型')).toHaveClass(/wait/);
  await expect(page.locator('.toast')).toContainText('模型没有切换成 claude-bad', { timeout: 25_000 });
  await expect(dockValue(page, '模型')).toHaveText('fake-2');
});

test('更多命令：搜索后点一下直接发送', async ({ page }) => {
  await openSession(page);
  await openDock(page);
  await page.locator('.dock .cmd', { hasText: '更多' }).click();
  await page.getByLabel('搜索命令').fill('cont');
  await page.getByRole('button', { name: /\/context/ }).click();
  await expect.poll(inputLog).toContain('/context\r');
});

test('附件上传支持图片与普通文件，并把电脑上的路径插进输入框', async ({ page }) => {
  await openSession(page);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('.composer input[type="file"]').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: png });
  await expect(page.locator('.composer .draft')).toHaveText('已添加附件');
  const value = await page.getByLabel('提示词', { exact: true }).inputValue();
  const path = /(\S+\/uploads\/\S+\.png)/.exec(value)?.[1];
  expect(path).toBeTruthy();
  expect(readFileSync(path!).equals(png)).toBe(true);

  const txt = Buffer.from('hello attachment\n', 'utf8');
  await page.locator('.composer input[type="file"]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: txt });
  await expect(page.locator('.k-att-tray')).toContainText('notes.txt');
  const value2 = await page.getByLabel('提示词', { exact: true }).inputValue();
  const txtPath = /(\S+\/uploads\/\S+-notes\.txt)/.exec(value2)?.[1];
  expect(txtPath).toBeTruthy();
  expect(readFileSync(txtPath!, 'utf8')).toBe('hello attachment\n');
});

test('草稿刷新后还在；发送后可以从历史填回', async ({ page }) => {
  await openSession(page);
  const box = page.getByLabel('提示词', { exact: true });
  await box.fill('还没写完的草稿');
  const height = await page.locator('.composer').evaluate((el) => el.clientHeight);
  await expect.poll(async () => {
    const { origins } = await page.context().storageState({ indexedDB: true });
    return origins.some((origin) => JSON.stringify(origin.indexedDB).includes('还没写完的草稿'));
  }).toBe(true);
  await expect(page.locator('.composer .draft')).toHaveCount(0);
  expect(await page.locator('.composer').evaluate((el) => el.clientHeight)).toBe(height);
  await page.reload();
  await expect(box).toHaveValue('还没写完的草稿');
  await expect(page.locator('.composer .draft')).toHaveCount(0);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(box).toHaveValue('');
  await page.getByRole('button', { name: '更多输入工具' }).click();
  await page.getByRole('menuitem', { name: '填入之前发过的提示词' }).click();
  await expect(box).toHaveValue('还没写完的草稿');
});

test('兜底原始终端模式：从菜单切换后可见完整终端并支持长按复制', async ({ page }) => {
  await openSession(page);
  await switchToTerminal(page);
  await expect(screen(page)).toContainText('FAKE CLAUDE');
  // 默认仅单行输入栏，快捷键排收起；通过「+」工具菜单发起「临时提问」仅预填 /btw 且不弹出一排多余按键
  await expect(page.locator('.keys')).toHaveCount(0);
  await page.getByRole('button', { name: '更多终端工具' }).click();
  await page.getByRole('menuitem', { name: /临时提问/ }).click();
  await expect(page.getByLabel('提示词')).toHaveValue('/btw ');
  await expect(page.locator('.keys')).toHaveCount(0);
  // 通过「+」工具菜单中的「终端快捷键」按需展开按键排
  await page.getByRole('button', { name: '更多终端工具' }).click();
  await page.getByRole('menuitem', { name: /终端快捷键/ }).click();
  await expect(page.locator('.keys')).toBeVisible();

  await page.evaluate(async () => {
    const r = document.querySelector('.term')!.getBoundingClientRect();
    const target = document.elementFromPoint(r.x + 80, r.y + 60)!;
    const o = { bubbles: true, pointerType: 'touch', clientX: r.x + 80, clientY: r.y + 60, pointerId: 3, isPrimary: true };
    target.dispatchEvent(new PointerEvent('pointerdown', o));
    await new Promise((res) => setTimeout(res, 700));
    target.dispatchEvent(new PointerEvent('pointerup', o));
  });
  await expect(page.getByRole('dialog', { name: '复制屏幕文字' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '屏幕文字' })).toHaveValue(/FAKE CLAUDE/);
});

test('连点同一个命令只发一次；发出后面板自动关上', async ({ page }) => {
  await openSession(page);
  const before = (inputLog().match(/\/usage\r/g) ?? []).length;
  await openDock(page);
  await page.locator('.dock .cmd', { hasText: '/usage' }).dblclick();
  await expect(page.locator('.dock')).toBeHidden();
  await page.waitForTimeout(500);
  expect((inputLog().match(/\/usage\r/g) ?? []).length - before).toBe(1);
  expect(inputLog()).not.toContain('/usage/usage');
});

test('额度用尽：续跑条显示倒计时和计划，可以改策略、取消（取消时按 Esc）', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('go LIMIT');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toContainText('等待额度');
  const bar = page.locator('.limit');
  await expect(bar.locator('.cd')).toBeVisible();
  await expect(bar.locator('.limit-plan')).toContainText('由电脑发');
  await expect(bar.getByRole('radio', { name: '等恢复后继续' })).toHaveAttribute('aria-checked', 'true');
  await expect(bar.getByRole('radio')).toHaveCount(2);

  await bar.getByRole('radio', { name: '只通知' }).click();
  await expect(bar.locator('.limit-plan')).toHaveText('只通知，不自动续跑');

  const escBefore = (inputLog().match(/\x1b(?!\[)/g) ?? []).length;
  await bar.getByRole('button', { name: '取消' }).click();
  await expect(bar.locator('.limit-plan')).toHaveText('已取消自动续跑');
  await expect(bar.getByRole('button', { name: '取消' })).toHaveCount(0);
  await expect.poll(() => (inputLog().match(/\x1b(?!\[)/g) ?? []).length).toBe(escBefore + 1);

  await bar.getByRole('radio', { name: '等恢复后继续' }).click();
  await expect(bar.locator('.limit-plan')).toContainText('由电脑发');
});

test('Codex 会话：对话流展示 rollout 消息与工具，effort 用 /model … --reasoning=…', async ({ page }) => {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^codex-fake/ }).click();
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(state(page)).toHaveText('等你回复', { timeout: 20_000 });

  await page.getByLabel('提示词', { exact: true }).fill('hello codex TOOL');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(inputLog).toContain('\x1b[200~hello codex TOOL\x1b[201~\r');
  const steps = thread(page).locator('.ks-run-head');
  await expect(steps).toHaveAttribute('aria-expanded', 'false');
  await steps.click();
  await expect(thread(page).locator('.th-tool')).toContainText('exec_command');
  await expect(thread(page).locator('.th-assistant')).toContainText('echo: hello codex TOOL');
  await expect(state(page)).toHaveText('本轮已完成');

  await page.getByLabel('提示词', { exact: true }).fill('检查项目 TOOL_ERROR');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const turns = thread(page).locator('.th-turn');
  await expect(turns).toHaveCount(2);
  await expect(steps.first()).toHaveAttribute('aria-expanded', 'true');
  await expect(steps.last()).toHaveAttribute('aria-expanded', 'false');
  await expect(turns.last().locator('.th-notice-error')).toContainText('配置文件缺少项目名称');
  await expect(turns.last().locator('.th-notice-error')).toContainText('退出码 2');
  await expect(turns.last().locator('.th-assistant')).toContainText('echo: 检查项目 TOOL_ERROR');
  await steps.last().click();
  await expect(turns.last().locator('.ks-shell-out')).toContainText('配置文件缺少项目名称');
  await expect(state(page)).toHaveText('本轮已完成');

  await openDock(page);
  await expect(page.locator('.dock .cmd', { hasText: '/status' })).toBeVisible();
  await expect(page.locator('.dock .cmd', { hasText: '/rewind' })).toHaveCount(0);
  await expect(dockValue(page, 'effort')).toHaveText('medium');
  await page.locator('.dock .cmd', { hasText: 'effort' }).click();
  const range = page.locator('.effort-pop input[type="range"]');
  await range.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(inputLog).toContain('/model gpt-fake --reasoning=high\r');
  await expect(dockValue(page, 'effort')).toHaveText('high');
  await expect(dockValue(page, 'effort')).not.toHaveClass(/wait/);

  await page.goto(`/#token=${E2E_TOKEN}`);
  await expect(page.locator('.card.agent-codex').first()).toBeVisible();
});

test('浅色 / 深色主题切换与额度独立 Tab', async ({ page }) => {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('link', { name: '额度' }).click();
  await expect(page.getByRole('heading', { name: '额度与用量' })).toBeVisible();

  await page.getByRole('link', { name: '设置' }).click();
  await page.getByRole('radio', { name: '深色' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('radio', { name: '浅色' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.evaluate(() => localStorage.removeItem('ccremote.theme'));
});

test('富工具对话流：Skill、WebSearch 来源卡片、执行计划、子任务与连续步骤分组展开', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('run RICH_FLOW');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('本轮已完成', { timeout: 20_000 });

  // 1. 连续的 Skill + WebSearch 自动折叠成 Kettu 汇总条，展开后呈现轨道时间线和专项详情
  const runHead = page.locator('.ks-run-head').first();
  await expect(runHead).toContainText('加载技能 frontend-design');
  await expect(runHead).toContainText('联网查询 1 次');
  await runHead.click();
  await expect(page.locator('.ks-rail')).toBeVisible();

  // 展开 WebSearch 步骤，看到来源链接卡片
  await page.locator('.ks-step.cat-fetch .ks-step-row').click();
  await expect(page.locator('.ks-web-source')).toHaveCount(2);
  await expect(page.locator('.ks-web-detail')).toContainText('Kettu GitHub');

  // 2. 内联执行计划卡片（PlanCard）直接可见进度
  const plan = page.getByRole('region', { name: '任务计划' });
  await expect(plan).toContainText('1/3');
  await expect(plan).toContainText('正在实现流式工具时间线');

  // 3. 独立子代理卡片（SubagentCard）可见描述与类型标签
  const sub = page.locator('.ks-subagent-card');
  await expect(sub).toContainText('检查对话流组件');
  await expect(sub).toContainText('Explore');

  // 4. 已结束轮次的计划只留在步骤中。
  await expect(page.locator('.ks-run-head')).toHaveCount(1);
  await expect(page.locator('.k-plan-toggle')).toHaveCount(0);
});

test('分组加号菜单、思考深度浮层与上下文统计浮层交互', async ({ page }) => {
  await openSession(page);

  await expect(page.getByRole('button', { name: '添加附件' })).toBeVisible();
  await expect(page.getByRole('menuitem')).toHaveCount(0);
  await page.getByRole('button', { name: '更多输入工具' }).click();
  const plusMenu = page.getByRole('menu', { name: '输入工具' });
  await expect(plusMenu.getByRole('menuitem', { name: '切换模型' })).toBeVisible();
  await expect(plusMenu).toContainText('侧边对话');
  await expect(plusMenu).toContainText('新建干净上下文');
  await expect(plusMenu).toContainText('权限与快捷命令');

  // 2. 步进思考深度浮层：点 Medium 发送 /effort medium
  await plusMenu.getByRole('menuitem', { name: '思考深度' }).click();
  const effortPop = page.getByRole('dialog', { name: '思考深度' });
  await expect(effortPop).toBeVisible();
  await effortPop.getByRole('button', { name: 'Medium' }).click();
  await expect.poll(inputLog).toContain('/effort medium\r');

  // 3. 上下文与统计浮层展示上下文进度与会话轮次
  await page.getByRole('button', { name: '查看上下文与统计' }).click();
  const ctxPop = page.getByRole('dialog', { name: '上下文与统计' });
  await expect(ctxPop).toContainText('上下文');
  await expect(ctxPop).toContainText('回合 / 消息');
  await expect(ctxPop).toContainText('压缩上下文');
});

test('Codex 侧边对话：对话流持续多轮 /side 对话 + 终端模式专属控制台焦点切换与关闭', async ({ page }) => {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^codex-fake/ }).click();
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(state(page)).toHaveText('等你回复', { timeout: 20_000 });

  // 1. 打开独立悬浮侧边面板，发送第一句（底层 /side）并直接渲染回答
  await page.getByRole('button', { name: '更多输入工具' }).click();
  await page.getByRole('menuitem', { name: /侧边对话/ }).click();
  const sidePanel = page.getByRole('region', { name: '侧边对话' });
  await expect(sidePanel).toBeVisible();
  await sidePanel.getByLabel('侧边对话输入').fill('第一句旁路问题');
  await sidePanel.getByRole('button', { name: '发送侧边消息' }).click();
  await expect.poll(inputLog).toContain('/side 第一句旁路问题\r');
  await expect(sidePanel).toContainText('side: 第一句旁路问题', { timeout: 8000 });
  await expect(sidePanel).toContainText('持续会话');

  // 2. 在侧边面板内直接连续追问第二句（不再拼 /side），主对话流保持干净
  await sidePanel.getByLabel('侧边对话输入').fill('第二句追问');
  await sidePanel.getByRole('button', { name: '发送侧边消息' }).click();
  await expect(sidePanel).toContainText('side: 第二句追问', { timeout: 8000 });
  await expect(thread(page)).not.toContainText('第一句旁路问题');

  // 3. 切换到原始终端模式：显示终端专属紧凑深色控制台与主/侧焦点切换按钮
  await switchToTerminal(page);
  const termDock = page.locator('.k-term-dock');
  await expect(termDock).toBeVisible();
  await expect(page.locator('.k-composer')).toHaveCount(0);
  const focusSeg = termDock.locator('.k-term-focus-seg');
  const mainBtn = focusSeg.getByRole('button', { name: '主对话', exact: true });
  const sideBtn = focusSeg.getByRole('button', { name: '侧边', exact: true });
  await expect(sideBtn).toHaveAttribute('aria-pressed', 'true');

  // 一键切焦点到主对话，再一键关闭侧边标签（关闭后顶部侧栏条消失，回到极简单行终端输入）
  await mainBtn.click();
  await expect(mainBtn).toHaveAttribute('aria-pressed', 'true', { timeout: 6000 });
  await termDock.getByRole('button', { name: '关侧边' }).click();
  await expect(termDock.locator('.k-term-strip')).toHaveCount(0, { timeout: 6000 });
  await expect(termDock.locator('.k-term-keys-row')).toHaveCount(0);
  // 通过「+」工具菜单按需展开终端快捷键排，再选一次收起
  const termTools = termDock.getByRole('button', { name: '更多终端工具' });
  await termTools.click();
  await expect(termDock.getByRole('menuitem', { name: /侧边对话/ })).toBeVisible();
  await termDock.getByRole('menuitem', { name: /终端快捷键/ }).click();
  await expect(termDock.locator('.k-term-keys-row')).toBeVisible();
  await termTools.click();
  await termDock.getByRole('menuitem', { name: /终端快捷键/ }).click();
  await expect(termDock.locator('.k-term-keys-row')).toHaveCount(0);
});

test('Codex 移动端流式优化：commentary 折叠进过程轨、SVG/HTML 无框内联预览与隔离、破损 SVG 回退源码', async ({ page }) => {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^codex-fake/ }).click();
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(state(page)).toHaveText('等你回复', { timeout: 20_000 });

  await page.getByLabel('提示词', { exact: true }).fill('STREAM_PREVIEW');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('本轮已完成', { timeout: 20_000 });

  // 1. Codex commentary + reasoning + 两个并行工具收敛成同一个 RunGroup，且默认折叠不刷屏
  const runHead = page.locator('.ks-run-head').first();
  await expect(runHead).toContainText('运行 1 条命令');
  await expect(runHead).toContainText('调用 1 个扩展工具');
  await expect(thread(page).locator('.th-assistant')).not.toContainText('我先并行查一下文档');

  // 展开过程轨可看到思考与 commentary 过程说明
  await runHead.click();
  await expect(page.locator('.ks-rail')).toContainText('我先并行查一下文档并跑一次检查。');
  await expect(page.locator('.ks-rail')).toContainText('思考过程');

  // 2. SVG（清洗后 blob <img> 零脚本/零外联隔离）与 HTML（sandbox="" iframe + CSP）默认无框内联预览，破损 SVG 回退源码+报错条
  const svgWrap = thread(page).locator('.pv-wrap[data-preview-kind="svg"]');
  const htmlWrap = thread(page).locator('.pv-wrap[data-preview-kind="html"]');
  await expect(svgWrap).toHaveCount(1);
  await expect(htmlWrap).toHaveCount(1);
  const svgImg = svgWrap.locator('img.pv-svg-img');
  await expect(svgImg).toBeVisible();
  expect(await svgImg.getAttribute('src')).toMatch(/^blob:/);
  await expect(htmlWrap.locator('iframe')).toHaveAttribute('sandbox', '');
  const htmlDoc = await htmlWrap.locator('iframe').getAttribute('srcdoc');
  expect(htmlDoc).not.toContain('<script');
  expect(htmlDoc).toContain("default-src 'none'");
  expect(await page.evaluate(() => Boolean((window as unknown as { __xss?: number }).__xss || (window as unknown as { __htmlXss?: number }).__htmlXss))).toBe(false);
  await expect(thread(page).locator('.pv-err-bar')).toContainText('SVG 预览失败');

  // 3. 菜单与全屏放大弹窗可交互（Escape 关闭）
  await svgWrap.hover();
  await svgWrap.getByRole('button', { name: '预览选项' }).click();
  await expect(page.getByRole('menu', { name: '预览操作菜单' })).toContainText('并排对比');
  await page.keyboard.press('Escape');
  await svgWrap.getByRole('button', { name: '放大预览' }).click();
  await expect(page.getByRole('dialog', { name: 'SVG 全屏预览' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'SVG 全屏预览' })).toHaveCount(0);
});
