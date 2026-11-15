// 详情页 E2E（手机视口 + fake-claude）：plan M3 的验证项。
// 断言既看界面，也看 fake-claude 实际收到的字节（FAKE_CLAUDE_INPUT_LOG）。
import { existsSync, readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { E2E_INPUT_LOG, E2E_TOKEN, E2E_WORK } from './env.ts';

const inputLog = () => (existsSync(E2E_INPUT_LOG) ? readFileSync(E2E_INPUT_LOG, 'utf8') : '');
const screen = (page: Page) => page.locator('.xterm-rows');
const state = (page: Page) => page.locator('.bar-top .st');
const dockValue = (page: Page, name: string) => page.locator('.dock .cmd', { hasText: name }).locator('.v');

/** 快捷命令默认收在输入框旁的 / 按钮里 */
async function openDock(page: Page): Promise<void> {
  if (!(await page.locator('.dock').isVisible())) await page.getByRole('button', { name: '命令', exact: true }).click();
  await expect(page.locator('.dock')).toBeVisible();
}

/** 首页 → 新会话面板 → 启动 fake 会话 → 进入详情页，等到"等你回复" */
async function openSession(page: Page): Promise<void> {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^fake/ }).click();
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(screen(page)).toContainText('FAKE CLAUDE');
  await expect(state(page)).toHaveText('等你回复');
}

test('拖动 effort → fake-claude 收到 /effort high，界面以状态栏回报为准', async ({ page }) => {
  await openSession(page);
  await openDock(page);
  await expect(dockValue(page, 'effort')).toHaveText('xhigh');
  await page.locator('.dock .cmd', { hasText: 'effort' }).click();
  const range = page.locator('.effort-pop input[type="range"]');
  const box = (await range.boundingBox())!;
  // 档位：low medium high xhigh max；滑块宽 24px
  const at = (i: number) => box.x + 12 + ((box.width - 24) * i) / 4;
  const y = box.y + box.height / 2;
  await page.mouse.move(at(3), y);
  await page.mouse.down();
  await page.mouse.move(at(2.5), y, { steps: 4 });
  await page.mouse.move(at(2), y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(inputLog).toContain('/effort high\r');
  // 只在松手时发一次
  expect(inputLog().match(/\/effort /g)).toHaveLength(1);
  await expect(dockValue(page, 'effort')).toHaveText('high');
  await expect(dockValue(page, 'effort')).not.toHaveClass(/wait/);
});

test('btw 模式发送 → fake-claude 收到 /btw …，不改变会话状态', async ({ page }) => {
  await openSession(page);
  await page.getByRole('button', { name: 'btw', exact: true }).click();
  await page.getByLabel('提示词', { exact: true }).fill('顺便问一句\n第二行');
  await page.getByRole('button', { name: '插一句' }).click();
  await expect.poll(inputLog).toContain('/btw 顺便问一句 第二行\r');
  await expect(screen(page)).toContainText('btw: 顺便问一句 第二行');
  await expect(page.locator('.toast')).toContainText('按一次 Esc 关闭');
  await expect(state(page)).toHaveText('等你回复');
});

test('多行提示词只提交一次', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('line one\nline two');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(screen(page)).toContainText('echo: line one');
  await expect(state(page)).toHaveText('等你回复');
  expect(inputLog()).toContain('\x1b[200~line one\nline two\x1b[201~\r');
  expect((await screen(page).textContent())!.match(/echo: line one/g)).toHaveLength(1);
  await expect(page.getByLabel('提示词', { exact: true })).toHaveValue('');
});

test('运行中输入框为空时按钮变成停止，Esc 能打断', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('work SLOW');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(state(page)).toHaveText('运行中');
  await expect(page.locator('.bar-top .sub')).toContainText('Bash: sleep 20');
  const stop = page.getByRole('button', { name: '停止当前任务（Esc）' });
  await expect(stop).toHaveText('停止');
  await stop.click();
  await expect(screen(page)).toContainText('Interrupted');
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
  await expect(page.locator('.bar-top .sub')).toContainText('fake-2');
  await openDock(page);
  await expect(dockValue(page, '模型')).toHaveText('fake-2');

  // fake-claude 不认含 bad 的模型名：界面先显示新值，20 秒没确认后回滚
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
  await expect(screen(page)).toContainText('[slash] /context');
});

test('图片上传后把电脑上的路径插进输入框', async ({ page }) => {
  await openSession(page);
  // 1×1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('.composer input[type="file"]').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: png });
  await expect(page.locator('.composer .draft')).toHaveText('已插入图片路径');
  const value = await page.getByLabel('提示词', { exact: true }).inputValue();
  const path = /(\S+\/uploads\/\S+\.png)/.exec(value)?.[1];
  expect(path).toBeTruthy();
  expect(readFileSync(path!).equals(png)).toBe(true);
});

test('草稿刷新后还在；发送后可以从历史填回', async ({ page }) => {
  await openSession(page);
  const box = page.getByLabel('提示词', { exact: true });
  await box.fill('还没写完的草稿');
  await expect(page.locator('.composer .draft')).toHaveText('草稿已保存');
  await page.reload();
  await expect(box).toHaveValue('还没写完的草稿');
  await expect(page.locator('.composer .draft')).toHaveText('已恢复草稿');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(box).toHaveValue('');
  await page.getByRole('button', { name: '填入之前发过的提示词' }).click();
  await expect(box).toHaveValue('还没写完的草稿');
});

test('长按终端弹出一屏文字（触屏）', async ({ page }) => {
  await openSession(page);
  // xterm 会拦住指针事件，界面在捕获阶段监听；这里在终端内部元素上模拟一次触屏长按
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
  await expect(screen(page)).toContainText('[slash] /usage');
  await page.waitForTimeout(500);
  expect((inputLog().match(/\/usage\r/g) ?? []).length - before).toBe(1);
  expect(inputLog()).not.toContain('/usage/usage');
});

test('默认布局：顶栏显示模型和上下文；按键行平时不显示，打字时连同命令一起收起', async ({ page }) => {
  await openSession(page);
  await expect(page.locator('.bar-top .sub')).toContainText('fake');
  // fake-claude 没有 Claude 那样的输入框，认不出来时按键行照常显示（退回老样子）
  await expect(page.locator('.keys')).toBeVisible();
  await page.getByLabel('提示词', { exact: true }).focus();
  await expect(page.locator('.keys')).toBeHidden();
  await page.getByLabel('提示词', { exact: true }).blur();
  await expect(page.locator('.keys')).toBeVisible();

  // ⋯ 里改成常驻一行 / 不显示按键
  await page.getByRole('button', { name: '会话选项' }).click();
  await page.getByRole('radio', { name: /常驻一行/ }).click();
  await page.getByRole('radio', { name: /^不显示/ }).click();
  await page.getByRole('button', { name: '关闭' }).click();
  await expect(page.locator('.dock')).toBeVisible();
  await expect(page.locator('.keys')).toBeHidden();
  await expect(page.getByRole('button', { name: '命令', exact: true })).toHaveCount(0);
  // 恢复默认，免得影响后面的测试
  await page.evaluate(() => localStorage.removeItem('ccremote.view'));
});

test('额度用尽：续跑条显示倒计时和计划，可以改策略、取消（取消时按 Esc）', async ({ page }) => {
  await openSession(page);
  await page.getByLabel('提示词', { exact: true }).fill('go LIMIT');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(state(page)).toHaveText('额度用尽');
  const bar = page.locator('.limit');
  await expect(bar.locator('.cd')).toBeVisible();
  await expect(bar.locator('.limit-plan')).toContainText('由电脑发');
  await expect(bar.getByRole('radio', { name: '等恢复后继续' })).toHaveAttribute('aria-checked', 'true');
  // 没配备用线路：没有"换 … 继续"
  await expect(bar.getByRole('radio')).toHaveCount(2);

  await bar.getByRole('radio', { name: '只通知' }).click();
  await expect(bar.locator('.limit-plan')).toHaveText('只通知，不自动续跑');

  const escBefore = (inputLog().match(/\x1b(?!\[)/g) ?? []).length;
  await bar.getByRole('button', { name: '取消' }).click();
  await expect(bar.locator('.limit-plan')).toHaveText('已取消自动续跑');
  await expect(bar.getByRole('button', { name: '取消' })).toHaveCount(0);
  await expect.poll(() => (inputLog().match(/\x1b(?!\[)/g) ?? []).length).toBe(escBefore + 1);

  // 恢复：重新选一个策略
  await bar.getByRole('radio', { name: '等恢复后继续' }).click();
  await expect(bar.locator('.limit-plan')).toContainText('由电脑发');
});

test('Codex 会话：青色标识；命令坞换成 codex 的命令，effort 用 /model … --reasoning=…，以状态行回报为准', async ({ page }) => {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^codex-fake/ }).click();
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(screen(page)).toContainText('OpenAI Codex (fake)');
  await expect(state(page)).toHaveText('等你回复', { timeout: 20_000 });

  await page.getByLabel('提示词', { exact: true }).fill('hello codex');
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(inputLog).toContain('\x1b[200~hello codex\x1b[201~\r');
  await expect(screen(page)).toContainText('echo: hello codex');
  await expect(state(page)).toHaveText('等你回复');

  await openDock(page);
  await expect(page.locator('.dock .cmd', { hasText: '/status' })).toBeVisible();
  await expect(page.locator('.dock .cmd', { hasText: '/rewind' })).toHaveCount(0);
  await expect(dockValue(page, 'effort')).toHaveText('medium');
  await page.locator('.dock .cmd', { hasText: 'effort' }).click();
  const range = page.locator('.effort-pop input[type="range"]');
  await range.focus();
  await page.keyboard.press('ArrowRight'); // medium → high，键盘调整也算松手
  await expect.poll(inputLog).toContain('/model gpt-fake --reasoning=high\r');
  await expect(dockValue(page, 'effort')).toHaveText('high');
  await expect(dockValue(page, 'effort')).not.toHaveClass(/wait/);

  await page.goto(`/#token=${E2E_TOKEN}`);
  await expect(page.locator('.card.agent-codex').first()).toBeVisible();
});
