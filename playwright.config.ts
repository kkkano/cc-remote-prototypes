// E2E：手机视口（390×844，触屏）+ fake-claude。用本机已装的 Chrome，不下载浏览器。
// 先 pnpm build（后台程序直接托管 packages/web/dist），再 pnpm test:e2e。
import { defineConfig } from '@playwright/test';
import { E2E_PORT } from './e2e/env.ts';

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  // CI 上整体超时：卡住时 Playwright 自己结束并报出卡在哪个测试，失败产物也能上传
  globalTimeout: process.env.CI ? 10 * 60_000 : 0,
  workers: 1,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${E2E_PORT}`,
    channel: 'chrome',
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
    locale: 'zh-CN',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node --import tsx e2e/serve.ts',
    url: `http://127.0.0.1:${E2E_PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    stdout: 'pipe',
  },
});
