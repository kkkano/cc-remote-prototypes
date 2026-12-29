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
  await page.setViewportSize({ width: 360, height: 800 });
  expect((await request.get('/api/devices')).status()).toBe(401);
  expect((await request.post('/api/pair/code')).status()).toBe(401);
  expect((await request.post('/api/push/test', { headers: { authorization: 'Bearer guess' } })).status()).toBe(401);
  expect((await request.post('/api/pair', { data: { code: 'AAAA-AAAA', name: 'x' } })).status()).toBe(410); // 没有待用的配对码

  await page.goto('/');
  await expect(page.getByRole('heading', { name: '连接到你的电脑' })).toBeVisible();
  await page.getByLabel('配对码').fill('WRON-GCOD');
  await expect(page.getByRole('button', { name: '配对这台设备' })).toBeInViewport({ ratio: 1 });
  await newCode(request);
  await page.getByRole('button', { name: '配对这台设备' }).click();
  await expect(page.getByRole('alert')).toHaveText('配对码不对');
});

test('P4 过期码重新输入，明确拒绝来源时定位 public_origin 并可重试', async ({ page, request }) => {
  let expired = true;
  let refused = true;
  await page.route('**/api/pair', (route) => {
    if (!expired) return route.continue();
    expired = false;
    return route.fulfill({ status: 410, json: { reason: 'expired' } });
  });
  await page.route('**/api/connection-check', async (route) => {
    if (!refused) return route.continue();
    const response = await request.post('/api/connection-check', { headers: { origin: 'https://wrong.example' } });
    return route.fulfill({ response });
  });
  await page.goto('/#pair=ABCD-EFGH');
  const code = page.getByLabel('配对码');
  await expect(code).toHaveValue('ABCD-EFGH');
  await page.getByRole('button', { name: '配对这台设备' }).click();
  await expect(page.getByRole('alert')).toContainText('配对码已过期');
  await expect(code).toHaveValue('');
  await expect(code).toBeFocused();
  expect(new URL(page.url()).hash).toBe('');
  await page.getByRole('button', { name: '连接检查' }).click();
  const check = page.getByRole('dialog', { name: '连接检查' });
  await expect(check).toContainText('public_origin');
  refused = false;
  await check.getByRole('button', { name: '重新检查' }).click();
  await expect(check).toContainText('当前网址已获允许');
  await check.getByRole('button', { name: '关闭' }).click();
  await code.fill(await newCode(request));
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: '配对这台设备' }).click();
  await expect(page.getByRole('heading', { name: '我的任务' })).toBeVisible();
});

test('P4 后台不可达与代理拒绝未给原因时，保留输入并引导电脑自检', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.route('**/api/login', (route) => route.abort());
  await page.route('**/api/connection-check', (route) => route.fulfill({ status: 403, body: 'Forbidden' }));
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('无法联系后台');
  await page.getByLabel('配对码').fill('ABCD-EFGH');
  await page.getByRole('button', { name: '连接检查' }).click();
  const check = page.getByRole('dialog', { name: '连接检查' });
  await expect(check).toContainText('无法确认来源配置');
  await expect(check).toContainText('ccremote doctor');
  await expect(check).not.toContainText('public_origin');
  expect(await check.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await check.getByRole('button', { name: '关闭' }).click();
  await expect(page.getByLabel('配对码')).toHaveValue('ABCD-EFGH');
});

test('P4 WebSocket 连不上时可检查入口，令牌无效时不误报吊销', async ({ page }) => {
  let offline = true;
  await page.routeWebSocket('**/ws', (ws) => {
    if (offline) return void ws.close();
    ws.connectToServer();
  });
  await page.goto('/#token=invalid-test-device');
  await page.getByRole('button', { name: '连接检查' }).click();
  const check = page.getByRole('dialog', { name: '连接检查' });
  await expect(check).toContainText('后台已响应');
  await expect(check).toContainText('WebSocket 尚未连通');
  offline = false;
  await check.getByRole('button', { name: '重新检查' }).click();
  await expect(check).toContainText('授权已失效或过期');
  await check.getByRole('button', { name: '关闭' }).click();
  await expect(page.getByText('保存的令牌已失效或过期')).toBeVisible();
  await expect(page.locator('.pair-alert')).not.toContainText('已吊销');
});

test('扫码配对 → 能用 → 在设置页看到自己 → 被吊销后立即回到配对页', async ({ page, request }) => {
  await pairPhone(page, request, '测试手机');
  // 令牌存在本地，刷新后仍然有效，地址里不带令牌
  await page.reload();
  await expect(page.getByRole('link', { name: /设置/ })).toBeVisible();
  expect(page.url()).not.toContain('token');

  await page.getByRole('link', { name: /设置/ }).click();
  await page.getByRole('button', { name: '连接检查' }).click();
  const check = page.getByRole('dialog', { name: '连接检查' });
  await expect(check).toContainText('这台设备已通过 WebSocket 连接');
  await check.getByRole('button', { name: '关闭' }).click();
  const me = page.locator('.devices .row', { hasText: '测试手机' });
  await expect(me).toContainText('当前');
  await expect(page.locator('.devices .row', { hasText: '这台电脑' })).toContainText('不能吊销');
  // 手机上不能发起配对
  await expect(page.getByRole('heading', { name: '配对新设备' })).toHaveCount(0);

  // 在电脑上吊销
  const list = (await (await request.get('/api/devices', { headers: local })).json()) as { list: { id: string; name: string }[] };
  const id = list.list.find((d) => d.name === '测试手机')!.id;
  expect((await request.delete(`/api/devices/${id}`, { headers: local })).status()).toBe(200);
  await expect(page.getByText('电脑已吊销这台设备')).toBeVisible();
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
  await expect(page.getByRole('button', { name: '发一条测试通知' })).toBeDisabled();
});

test('手机通知需要浏览器授权和当前设备订阅，授权撤回或订阅丢失时不能误报测试成功', async ({ page, request }) => {
  // 只替换 Chrome 到外部推送服务的注册。使用真实的 SW、设备配对和订阅接口。
  await page.addInitScript(() => {
    let permission: NotificationPermission = 'default';
    let subscription: object | null = null;
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => permission });
    Notification.requestPermission = async () => permission = 'granted';
    Object.defineProperties(PushManager.prototype, {
      getSubscription: { value: async () => subscription },
      subscribe: { value: async (options: PushSubscriptionOptions) => {
        subscription = {
          options,
          toJSON: () => ({ endpoint: 'https://push.example/phone', keys: { p256dh: 'k', auth: 'a' } }),
          unsubscribe: async () => { subscription = null; return true; },
        };
        return subscription;
      } },
    });
  });
  await pairPhone(page, request, '推送手机');
  await page.getByRole('link', { name: /设置/ }).click();
  const send = page.getByRole('button', { name: '发一条测试通知' });
  const me = page.locator('.devices .row', { hasText: '推送手机' });
  const count = () => pushes().filter((p) => p.kind === 'test').length;
  const initial = count();
  await expect(send).toBeDisabled();
  await expect(me).toContainText('未订阅推送');
  await page.getByRole('button', { name: '开启这台设备的通知' }).tap();
  await expect(me).toContainText('已订阅推送');
  await send.tap();
  await expect(page.getByText(/推送服务已接受测试/)).toBeVisible();
  expect(count()).toBe(initial + 1);
  await page.reload(); // 浏览器订阅丢失，后台记录仍在
  await expect(send).toBeDisabled();
  await page.getByRole('button', { name: '重新开启通知' }).tap();
  await expect(send).toBeEnabled();
  await page.evaluate(() => {
    Object.defineProperty(Notification, 'permission', { value: 'denied' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByText(/通知权限已被拒绝/)).toBeVisible();
  await expect(send).toBeDisabled();
  await page.getByRole('button', { name: '关闭这台设备的通知' }).tap();
  await expect(me).toContainText('未订阅推送');
  expect(count()).toBe(initial + 1);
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
    await page.getByLabel('提示词', { exact: true }).fill('please EDIT_ASK');
    await page.getByRole('button', { name: '发送' }).click();
    // Windows CI 上 fake-claude 偶尔超过默认的 5 秒才回报
    await expect(state).toHaveText('需要确认', { timeout: 20_000 });
  };
  const approve = async () => {
    await page.getByRole('button', { name: '允许一次' }).click();
    await expect(state).toHaveText('本轮已完成');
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
