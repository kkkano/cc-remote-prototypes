import { expect, test } from '@playwright/test';
import { E2E_TOKEN, E2E_WORK } from './env.ts';

test('轻触反馈只在有效点按时触发一次，关闭偏好在刷新后生效', async ({ page }) => {
  await page.addInitScript(() => {
    const pulses: number[] = [];
    Object.defineProperty(navigator, 'vibrate', {
      value: (ms: number) => {
        pulses.push(ms);
        return true;
      },
    });
    Object.assign(window, { pulses });
  });
  const pulses = () => page.evaluate(() => (window as Window & { pulses: number[] }).pulses);
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('link', { name: '设置' }).tap();
  const haptics = page.getByLabel('轻触震动');
  await expect(haptics).toBeChecked();
  expect(await pulses()).toEqual([9]);
  await page.getByText('轻触震动').tap();
  await expect(haptics).not.toBeChecked();
  expect(await pulses()).toEqual([9, 9]);
  await page.reload();
  await expect(haptics).not.toBeChecked();
  await page.getByRole('radio', { name: '深色' }).tap();
  expect(await pulses()).toEqual([]);
  await haptics.tap();
  await expect(haptics).toBeChecked();
  expect(await pulses()).toEqual([9]);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^fake/ }).tap();
  const start = page.getByRole('button', { name: '启动', exact: true });
  await expect(start).toBeDisabled();
  await start.tap({ force: true });
  await page.getByText('调试日志').tap();
  await expect(page.getByLabel('调试日志')).toBeChecked();
  expect(await pulses()).toEqual([9, 9, 9]);
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await start.tap();
  await expect(page).toHaveURL(/#\/s\//);
  expect(await pulses()).toEqual([9, 9, 9, 15]);
});

test('按下后取消会复原，底部面板轻拖回弹、下拉关闭，缺少震动接口时仍可点按', async ({ page, context }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'vibrate', { value: undefined }));
  await page.goto(`/#token=${E2E_TOKEN}`);
  const create = page.getByRole('button', { name: '新会话' });
  const sheet = page.getByRole('dialog');
  const cdp = await context.newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', point?: { x: number; y: number }) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
  await expect(create).toBeEnabled();
  const button = (await create.boundingBox())!;
  await touch('touchStart', { x: button.x + button.width / 2, y: button.y + button.height / 2 });
  await expect(create).toHaveAttribute('data-pressed', '');
  await expect(create.locator('svg')).not.toHaveCSS('scale', 'none');
  expect(await create.boundingBox()).toEqual(button);
  await touch('touchCancel');
  await expect(create).not.toHaveAttribute('data-pressed');
  await expect(sheet).toHaveCount(0);

  await create.tap({ position: { x: 1, y: button.height / 2 } });
  await expect(sheet).toBeVisible();
  await page.getByRole('button', { name: '关闭', exact: true }).tap();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await create.tap();
  await expect(sheet).toHaveCSS('animation-name', 'none');
  const handle = (await sheet.locator('.sheet-handle').boundingBox())!;
  const point = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
  await touch('touchStart', point);
  await touch('touchMove', { x: point.x, y: point.y + 32 });
  await expect(sheet).toHaveCSS('translate', '0px 32px');
  await touch('touchEnd');
  await expect(sheet).toHaveCSS('translate', 'none');
  await touch('touchStart', point);
  await touch('touchMove', { x: point.x, y: point.y + 110 });
  await touch('touchEnd');
  await expect(sheet).toHaveCount(0);
});

test('P3 最近成功的 Profile 和目录置顶，两步启动并按配置记住目录', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`/#token=${E2E_TOKEN}`);
  const create = page.getByRole('button', { name: '新会话' });
  const start = page.getByRole('button', { name: '启动', exact: true });
  const dir = page.getByLabel('项目目录');
  const state = page.locator('.bar-top .st');
  const back = page.getByRole('link', { name: '返回会话列表' });
  const profiles = page.getByRole('radiogroup', { name: '启动配置' }).getByRole('radio');
  const codex = page.getByRole('radio', { name: /^codex-fake/ });
  const claude = page.getByRole('radio', { name: /^fake/ });
  const second = E2E_WORK.replace(/\/work$/, '/computer-project');
  await create.click();
  await expect(profiles.first()).toBeFocused();
  await claude.click();
  await expect(dir).toBeFocused();
  await dir.fill(E2E_WORK);
  await start.click();
  await expect(state).toHaveText('等你回复');
  await back.click();
  await create.click();
  await codex.click();
  await expect(dir).toHaveValue('');
  await dir.fill(second);
  await page.getByRole('button', { name: '浏览…' }).click();
  await expect(page.getByRole('button', { name: '选这个文件夹' })).toBeEnabled();
  expect(await page.locator('.sheet-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: '选这个文件夹' }).click();
  await expect(dir).toHaveValue(second);
  await start.click();
  await expect(state).toHaveText('等你回复');
  await back.click();
  await page.reload();
  await create.click();
  await expect(profiles.first()).toContainText('codex-fake');
  await expect(codex).toHaveAttribute('aria-checked', 'true');
  await expect(dir).toHaveValue(second);
  await expect(page.getByRole('region', { name: '可恢复的历史对话列表' })).toBeVisible();
  await expect(page.getByRole('button', { name: '浏览…' })).toBeInViewport({ ratio: 1 });
  expect(await page.locator('.sheet-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(start).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('launch-360.png'), scale: 'css' });
  await page.getByLabel('调试日志').scrollIntoViewIfNeeded();
  await expect(page.getByLabel('调试日志')).toBeInViewport({ ratio: 1 });
  await expect(page.getByLabel('跳过权限确认')).toBeInViewport({ ratio: 1 });
  await expect(start).toBeInViewport({ ratio: 1 });
  await start.click();
  await expect(state).toHaveText('等你回复');
  await back.click();
  await create.click();
  await claude.click();
  await expect(dir).toHaveValue(E2E_WORK);
  await codex.click();
  await expect(dir).toHaveValue(second);
});

test('P3 旧版最近目录失效、缺失引擎与已移除配置定位到对应字段', async ({ page }) => {
  await page.goto(`/#token=${E2E_TOKEN}`);
  const create = page.getByRole('button', { name: '新会话' });
  const dir = page.getByLabel('项目目录');
  const missing = page.getByRole('radio', { name: /missing-engine/ });
  await page.evaluate((cwd) => {
    localStorage.setItem('ccremote.lastProfile', 'fake');
    localStorage.setItem('ccremote.recentCwds', JSON.stringify([`${cwd}/gone`]));
  }, E2E_WORK);
  await create.click();
  await expect(dir).toHaveValue(`${E2E_WORK}/gone`);
  await expect(dir).toHaveAttribute('aria-invalid', 'true');
  await expect(dir).toBeFocused();
  await expect(page.getByRole('button', { name: '启动', exact: true })).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('重新选择');
  await missing.click();
  await expect(missing).toHaveAttribute('aria-invalid', 'true');
  await expect(missing).toBeFocused();
  await dir.fill(E2E_WORK);
  await expect(page.getByRole('button', { name: '启动', exact: true })).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('检查引擎');
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await page.evaluate(() => localStorage.setItem('ccremote.lastProfile', 'removed'));
  await create.click();
  await expect(page.getByText('上次的配置已不可用，请重新选择')).toBeVisible();
  await expect(page.getByRole('radio', { checked: true })).toHaveCount(0);
  await page.getByRole('radio', { name: /^fake/ }).click();
  await dir.fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page.locator('.bar-top .st')).toHaveText('等你回复');
});

for (const agent of ['Claude', 'Codex']) {
  test(`${agent}：选 Profile 就显示电脑全部项目，确认提示后用记录 cwd 恢复`, async ({ page }) => {
    let launched: { agentSessionId: string; cwd: string; profile: string } | undefined;
    page.on('websocket', (ws) => ws.on('framereceived', ({ payload }) => {
      const m = JSON.parse(String(payload));
      if (m.t === 'sessions') launched = m.data.list[m.data.list.length - 1];
    }));
    await page.goto(`/#token=${E2E_TOKEN}`);
    await page.getByRole('button', { name: '新会话' }).click();
    await page.getByRole('radio', { name: agent === 'Claude' ? /^fake/ : /^codex-fake/ }).click();
    await page.getByLabel('项目目录').fill('');
    await expect(page.getByRole('note')).toContainText('先退出电脑终端中的同一会话');
    const record = page.getByRole('button', { name: new RegExp(`电脑上的 ${agent} 项目`) });
    await expect(record).toContainText('computer-project');
    await record.click();
    await expect(page).toHaveURL(/#\/s\//);
    await expect(page.locator('.bar-top .st')).toHaveText('等你回复');
    await expect.poll(() => launched?.agentSessionId).toBe(agent === 'Claude' ? '11111111-aaaa' : '22222222-bbbb');
    expect(launched?.cwd.replace(/\\/g, '/')).toContain('computer-project');
    expect(launched?.profile).toBe(agent === 'Claude' ? 'fake' : 'codex-fake');
  });
}

test('后台升级后的 hello 只提示手动刷新，草稿和页面不被自动清空', async ({ page }) => {
  let upgraded = false;
  let sockets = 0;
  await page.routeWebSocket('**/ws', (ws) => {
    sockets++;
    const server = ws.connectToServer();
    server.onMessage((raw) => {
      if (upgraded && sockets === 1) return;
      const m = JSON.parse(String(raw));
      if (m.t === 'hello' && upgraded) m.data.serverVersion = `${m.data.serverVersion}-test-update`;
      ws.send(JSON.stringify(m));
    });
    ws.onMessage((raw) => {
      const m = JSON.parse(String(raw));
      // 让现有心跳检测触发真实重连，下一次 hello 返回新版本。
      if (!(upgraded && m.t === 'ping' && sockets === 1)) server.send(raw);
    });
  });
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^fake/ }).click();
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page.locator('.bar-top .st')).toHaveText('等你回复');
  const input = page.getByLabel('提示词', { exact: true });
  await input.fill('尚未发送的草稿');
  const url = page.url();
  upgraded = true;
  await expect(page.getByRole('status')).toContainText('后台版本已变化', { timeout: 25000 });
  await expect(input).toHaveValue('尚未发送的草稿');
  expect(page.url()).toBe(url);
  await expect(page.getByRole('button', { name: '手动刷新' })).toBeVisible();
});

test('新会话历史对话列表支持搜索、收起展开，且底部启动按钮常驻可达', async ({ page }) => {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^fake/ }).click();

  const listRegion = page.getByRole('region', { name: '可恢复的历史对话列表' });
  await expect(listRegion).toBeVisible();
  await expect(listRegion.getByRole('button', { name: /电脑上的 Claude 项目/ })).toBeVisible();

  // 搜索过滤：支持按标题、目录、会话 ID 搜索，无匹配时给出空态提示
  const search = page.getByLabel('搜索历史对话');
  await search.fill('不存在的关键字xyz');
  await expect(listRegion).toContainText('没有匹配「不存在的关键字xyz」的历史对话');
  await search.fill('11111111');
  await expect(listRegion.getByRole('button', { name: /电脑上的 Claude 项目/ })).toBeVisible();
  await page.getByRole('button', { name: '清空搜索' }).click();
  await expect(search).toHaveValue('');

  // 收起与重新展开历史记录面板
  const toggle = page.locator('.convos-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(listRegion).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(listRegion).toBeVisible();

  // 确认底部「启动」按钮存在且可见
  const launchBtn = page.getByRole('button', { name: '启动', exact: true });
  await expect(launchBtn).toBeVisible();
});

test('首页历史会话按需读取、合并共用记录，部分配置失败后可刷新和筛选', async ({ page }) => {
  let requests = 0;
  let failCodex = true;
  await page.route('**/api/conversations?*', (route) => {
    requests++;
    if (failCodex && new URL(route.request().url()).searchParams.get('profile') === 'codex-fake') {
      return route.fulfill({ status: 503, json: { error: '暂时不可用' } });
    }
    return route.continue();
  });
  await page.goto(`/#token=${E2E_TOKEN}`);
  await expect(page.getByRole('button', { name: '新会话' })).toBeEnabled();
  const current = page.getByRole('link', { name: '当前会话' });
  const history = page.getByRole('link', { name: '历史会话' });
  await expect(current).toHaveAttribute('aria-current', 'page');
  expect(requests).toBe(0);
  await history.tap();
  await expect(history).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('alert')).toContainText('codex-fake');
  const claude = page.getByRole('button', { name: /电脑上的 Claude 项目/ });
  await expect(claude).toHaveCount(1);
  failCodex = false;
  await page.getByRole('button', { name: '刷新历史会话' }).tap();
  const codex = page.getByRole('button', { name: /电脑上的 Codex 项目/ });
  await expect(codex).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  const filter = page.getByRole('button', { name: '筛选启动配置' });
  await filter.tap();
  await page.getByRole('dialog').getByRole('button', { name: 'codex-fake' }).tap();
  await expect(claude).toHaveCount(0);
  await page.getByRole('button', { name: '搜索历史会话' }).tap();
  const search = page.getByRole('searchbox');
  await search.fill('11111111-AAAA');
  await expect(page.getByText('没有匹配的历史会话')).toBeVisible();
  await filter.tap();
  await page.getByRole('dialog').getByRole('button', { name: '全部配置' }).tap();
  await expect(claude).toContainText('computer-project');
  await expect(codex).toHaveCount(0);
  await claude.tap();
  const sheet = page.getByRole('dialog', { name: '选择启动配置' });
  await expect(sheet.getByRole('button', { name: /missing-engine/ })).toBeVisible();
  await sheet.getByRole('button', { name: /^fake/ }).tap();
  await expect(page.locator('.bar-top .st')).toHaveText('等你回复');
  const url = page.url();
  await page.getByRole('link', { name: '返回会话列表' }).tap();
  await expect(current).toHaveAttribute('aria-current', 'page');
  await history.tap();
  await expect(claude).toContainText('打开');
  await claude.tap();
  await expect(page).toHaveURL(url);
});

