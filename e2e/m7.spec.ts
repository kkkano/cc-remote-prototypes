import { expect, test } from '@playwright/test';
import { E2E_TOKEN, E2E_WORK } from './env.ts';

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
      if (m.t === 'hello' && upgraded) m.data.serverVersion = '0.2.0';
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

