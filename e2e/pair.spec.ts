// 配对、吊销、设置页、会话静音 E2E（plan M4 的验证项）。
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { setPassword } from '../packages/daemon/src/auth/password.ts';
import { E2E_PASSWORD_FILE, E2E_PUSH_LOG, E2E_TOKEN, E2E_WORK } from './env.ts';

const local = { authorization: `Bearer ${E2E_TOKEN}` };
const pushes = () => (existsSync(E2E_PUSH_LOG) ? readFileSync(E2E_PUSH_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { kind: string; sid: string }) : []);

async function newCode(request: APIRequestContext): Promise<string> {
  const r = await request.post('/api/pair/code', { headers: local });
  expect(r.status()).toBe(200);
  return ((await r.json()) as { code: string }).code;
}

async function pairPhone(page: Page, request: APIRequestContext, name: string): Promise<void> {
  const code = await newCode(request);
  await page.goto(`/#pair=${code}`);
  await expect(page.getByRole('heading', { name: '连接到你的电脑' })).toBeVisible();
  await expect(page.getByLabel('配对码')).toHaveValue(code);
  await page.getByLabel('这台设备叫什么').fill(name);
  await page.getByRole('button', { name: '配对这台设备' }).click();
  await expect(page.getByRole('link', { name: /设置/ })).toBeVisible();
}

test('未配对的设备：页面显示配对，接口全部拒绝', async ({ page, request }) => {
  expect((await request.get('/api/devices')).status()).toBe(401);
  expect((await request.post('/api/pair/code')).status()).toBe(401);
  expect((await request.post('/api/push/test', { headers: { authorization: 'Bearer guess' } })).status()).toBe(401);
  expect((await request.post('/api/pair', { data: { code: 'AAAA-AAAA', name: 'x' } })).status()).toBe(410); // 没有待用的配对码

  await page.goto('/');
  await expect(page.getByRole('heading', { name: '连接到你的电脑' })).toBeVisible();
  await page.getByLabel('配对码').fill('WRON-GCOD');
  await newCode(request);
  await page.getByRole('button', { name: '配对这台设备' }).click();
  await expect(page.getByRole('alert')).toHaveText('配对码不对');
});

test('扫码配对 → 能用 → 在设置页看到自己 → 被吊销后立即回到配对页', async ({ page, request }) => {
  await pairPhone(page, request, '测试手机');
  // 令牌存在本地，刷新后仍然有效，地址里不带令牌
  await page.reload();
  await expect(page.getByRole('link', { name: /设置/ })).toBeVisible();
  expect(page.url()).not.toContain('token');

  await page.getByRole('link', { name: /设置/ }).click();
  const me = page.locator('.devices .row', { hasText: '测试手机' });
  await expect(me).toContainText('当前');
  await expect(page.locator('.devices .row', { hasText: '这台电脑' })).toContainText('不能吊销');
  // 手机上不能发起配对
  await expect(page.getByRole('heading', { name: '配对新设备' })).toHaveCount(0);

  // 在电脑上吊销
  const list = (await (await request.get('/api/devices', { headers: local })).json()) as { list: { id: string; name: string }[] };
  const id = list.list.find((d) => d.name === '测试手机')!.id;
  expect((await request.delete(`/api/devices/${id}`, { headers: local })).status()).toBe(200);
  await expect(page.getByText('这台设备的授权已经失效')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: '连接到你的电脑' })).toBeVisible();
});

test('电脑上的设置页：生成配对码和二维码', async ({ page }) => {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('link', { name: /设置/ }).click();
  await expect(page.getByRole('heading', { name: '配对新设备' })).toBeVisible();
  await page.getByRole('button', { name: '生成配对码' }).click();
  await expect(page.locator('.pair-code')).toHaveText(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  await expect(page.getByRole('img', { name: /配对二维码/ })).toBeVisible();
  await expect(page.getByText('还没有配置 public_origin')).toBeVisible();
  // 测试通知走（测试用的）推送渠道
  await page.getByRole('button', { name: '发一条测试通知' }).click();
  await expect(page.locator('.toast')).toContainText('测试通知已发出');
  await expect.poll(() => pushes().some((p) => p.kind === 'test')).toBe(true);
});

test('需要确认时推送；静音的会话不推', async ({ page }) => {
  await page.goto(`/#token=${E2E_TOKEN}`);
  await page.getByRole('button', { name: '新会话' }).click();
  await page.getByRole('radio', { name: /^fake/ }).click();
  await page.getByLabel('项目目录').fill(E2E_WORK);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page).toHaveURL(/#\/s\//);
  const sid = /#\/s\/([^/?]+)/.exec(page.url())![1]!;
  const state = page.locator('.bar-top .st');
  // 启动要等 SessionStart（command hook 起一个 node 进程），Windows CI 上会超过默认的 5 秒
  await expect(state).toHaveText('等你回复', { timeout: 20_000 });
  const confirms = () => pushes().filter((p) => p.sid === sid && p.kind === 'confirm').length;

  const ask = async () => {
    await page.getByLabel('提示词', { exact: true }).fill('please ASK');
    await page.getByRole('button', { name: '发送' }).click();
    // Windows CI 上 fake-claude 偶尔超过默认的 5 秒才回报
    await expect(state).toHaveText('需要确认', { timeout: 20_000 });
  };
  const approve = async () => {
    await page.locator('.keys button', { hasText: '⏎' }).click();
    await expect(state).toHaveText('等你回复');
  };

  await ask();
  await expect.poll(confirms).toBe(1);
  await approve();

  await page.getByRole('button', { name: '会话选项' }).click();
  await page.getByRole('button', { name: '静音这个会话的通知' }).click();
  await expect(page.getByRole('button', { name: /已静音/ })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '关闭' }).click();
  await expect(page.locator('.bar-top .sub')).toContainText('已静音');
  await ask();
  await page.waitForTimeout(500);
  expect(confirms()).toBe(1);
});

test('密码登录：电脑上开启后手机默认显示密码登录，输对即可用，并通知已有设备', async ({ page, request }) => {
  await setPassword(E2E_PASSWORD_FILE, 'e2e long password');
  try {
    await page.goto('/');
    await expect(page.getByRole('tab', { name: '用密码登录' })).toHaveAttribute('aria-selected', 'true');
    await page.getByLabel('密码').fill('wrong password!');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('密码不对');

    // 切到配对码再切回来，错误提示清掉
    await page.getByRole('tab', { name: '用配对码' }).click();
    await expect(page.getByLabel('配对码')).toBeVisible();
    await page.getByRole('tab', { name: '用密码登录' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);

    await page.getByLabel('密码').fill('e2e long password');
    await page.getByLabel('这台设备叫什么').fill('密码手机');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('link', { name: /设置/ })).toBeVisible();
    await expect.poll(() => pushes().some((p) => p.kind === 'login')).toBe(true);

    const list = (await (await request.get('/api/devices', { headers: local })).json()) as { list: { id: string; name: string }[] };
    expect(list.list.some((d) => d.name === '密码手机')).toBe(true);
  } finally {
    rmSync(E2E_PASSWORD_FILE, { force: true });
  }
  // 关掉之后配对页不再显示密码登录
  await page.evaluate(() => localStorage.clear());
  await page.goto('/');
  await expect(page.getByLabel('配对码')).toBeVisible();
  await expect(page.getByRole('tab', { name: '用密码登录' })).toHaveCount(0);
});
