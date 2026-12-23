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
  if (!(await page.locator('.dock').isVisible())) await page.getByRole('button', { name: '命令', exact: true }).click();
  await expect(page.locator('.dock')).toBeVisible();
}

async function switchToTerminal(page: Page): Promise<void> {
  await page.getByRole('button', { name: '会话选项' }).click();
  await page.getByRole('radio', { name: '原始终端' }).click();
  await expect(screen(page)).toBeVisible({ timeout: 15_000 });
}

/** 首页 → 新会话面板 → 启动 fake 会话 → 进入详情页（默认对话视图，不直接显示终端） */
async function openSession(page: Page): Promise<void> {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^fake/ }).click();
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(state(page)).toHaveText('等你回复', { timeout: 20_000 });
  await expect(thread(page)).toBeVisible();
  await expect(screen(page)).toHaveCount(0);
}

test('多行提示词在对话流中以气泡与回复卡片展示，且只提交一次', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('line one\nline two');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(thread(page).locator('.th-user-bubble')).toContainText('line one');
  await expect(thread(page).locator('.th-assistant')).toContainText('echo: line one');
  await expect(state(page)).toHaveText('等你回复');
  expect(inputLog()).toContain('\x1b[200~line one\nline two\x1b[201~\r');
  await expect(page.getByLabel('提示词', { exact: true })).toHaveValue('');
});

test('Edit Diff 审批卡片 + 首页 Needs you 内联一键审批', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('please EDIT_ASK');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('需要确认', { timeout: 20_000 });

  // 详情页出现 Kettu 风格 Diff 审批卡片与底部悬浮审批面板
  const aprCard = page.getByRole('region', { name: '权限审批卡片' });
  await expect(aprCard).toContainText('src/usage/usage-store.ts');
  await expect(aprCard.locator('.diff-add-num')).toHaveText('+2');
  await expect(aprCard.locator('.diff-del-num')).toHaveText('-1');
  await expect(page.getByRole('region', { name: '权限审批操作' })).toBeVisible();

  // 返回首页：在「待你处理」区直接一键「允许一次」
  await page.getByRole('link', { name: '返回会话列表' }).click();
  const needsYou = page.getByRole('region', { name: '待你处理' });
  await expect(needsYou).toContainText('src/usage/usage-store.ts');
  await needsYou.getByRole('button', { name: '允许一次' }).click();
  await expect(needsYou).toHaveCount(0, { timeout: 15_000 });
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
  await expect(state(page)).toHaveText('等你回复', { timeout: 15_000 });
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
  await expect(state(page)).toHaveText('等你回复', { timeout: 5000 });
});

test('模型面板：切换成功以状态栏为准；没生效时回滚并提示', async ({ page }) => {
  test.setTimeout(90_000);
  await openSession(page);
  await openDock(page);
  await page.locator('.dock .cmd', { hasText: '模型' }).click();
  await page.getByLabel('其他模型名').fill('claude-fake-2');
  await page.getByRole('button', { name: '切换', exact: true }).click();
  await expect.poll(inputLog).toContain('/model claude-fake-2\r');
  await expect(page.locator('.model-chip')).toContainText('fake-2');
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
  await expect(page.locator('.composer .draft')).toHaveText('草稿已保存');
  await page.reload();
  await expect(box).toHaveValue('还没写完的草稿');
  await expect(page.locator('.composer .draft')).toHaveText('已恢复草稿');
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
  // 默认仅单行输入栏，快捷键排收起；点击「临时提问」图标仅预填 /btw 且不弹出一排多余按键
  await expect(page.locator('.keys')).toHaveCount(0);
  await page.getByRole('button', { name: '临时提问' }).click();
  await expect(page.getByLabel('提示词')).toHaveValue('/btw ');
  await expect(page.locator('.keys')).toHaveCount(0);
  // 点击「终端快捷键」按钮才按需展开按键排
  await page.getByRole('button', { name: '终端快捷键' }).click();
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
  await expect(state(page)).toHaveText('额度用尽');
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
  await expect(thread(page).locator('.th-tool')).toContainText('exec_command');
  await expect(thread(page).locator('.th-assistant')).toContainText('echo: hello codex TOOL');
  await expect(state(page)).toHaveText('等你回复');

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
  await expect(state(page)).toHaveText('等你回复', { timeout: 20_000 });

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

  // 4. 顶部浮动待办胶囊也自动展示当前任务进度
  await expect(page.locator('.k-plan-float')).toContainText('1/3');
});

test('分组加号菜单、思考深度浮层与上下文统计浮层交互', async ({ page }) => {
  await openSession(page);

  // 1. 分组加号菜单展示“文件和图片”“侧边对话”“新建干净上下文”“斜杠命令”
  await page.getByRole('button', { name: '更多输入工具' }).click();
  const plusMenu = page.getByRole('menu', { name: '输入工具' });
  await expect(plusMenu).toContainText('文件和图片');
  await expect(plusMenu).toContainText('侧边对话');
  await expect(plusMenu).toContainText('新建干净上下文');
  await expect(plusMenu).toContainText('斜杠命令');
  await page.keyboard.press('Escape');

  // 2. 步进思考深度浮层：点 Medium 发送 /effort medium
  await page.getByRole('button', { name: '思考深度' }).click();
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
  await expect(termDock.getByRole('button', { name: '侧边对话' })).toBeVisible({ timeout: 6000 });
  await expect(termDock.locator('.k-term-strip')).toHaveCount(0);
  await expect(termDock.locator('.k-term-keys-row')).toHaveCount(0);
  // 点击键盘按钮才按需展开终端快捷键排，再点一次收起
  const keysToggle = termDock.getByRole('button', { name: '终端快捷键' });
  await keysToggle.click();
  await expect(termDock.locator('.k-term-keys-row')).toBeVisible();
  await keysToggle.click();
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
  await expect(state(page)).toHaveText('等你回复', { timeout: 20_000 });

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
