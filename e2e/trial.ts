// 交互试用与 E2E 共用隔离后台。浏览器和后台的生命周期都限于本次运行。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chromium, type Page } from '@playwright/test';
import { webRoot } from '../packages/daemon/src/assets.ts';
import { desktop, startDesktop } from '../packages/daemon/test/desktop.ts';
import { until } from '../packages/daemon/test/helpers.ts';
import { startTasks } from './task-fixture.ts';

const smoke = process.argv.includes('--smoke');
const args = process.argv.slice(2).filter((arg) => arg !== '--smoke');
const agent = args[1] ?? 'claude';
if (args.length && (args[0] !== '--desktop' || args.length > 2 || !['claude', 'codex'].includes(agent))) {
  throw new Error('用法：pnpm trial [--desktop [claude|codex]] [--smoke]');
}
const entry = 'packages/daemon/dist/cli.js';
if (args.length && (!webRoot() || !existsSync(entry))) throw new Error('请先运行 pnpm build');
if (args.length && !smoke && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error('请在交互式终端运行 pnpm trial --desktop');
const prompt = agent === 'claude' ? '修正日期 EDIT_ASK' : '核实命令 ASK';
const longPrompt = 'RICH_FLOW MOBILE_LONG EDIT_ASK';
const questionPrompt = 'MULTI_QUESTION';
type Desktop = Awaited<ReturnType<typeof startDesktop>>;

async function interactive(rig: Desktop, closed: Promise<void>) {
  console.log(`模拟 ${agent}。启动后在电脑输入「${prompt}」，在手机窗口打开任务、接手并允许一次。`);
  console.log('电脑按 Ctrl+G 接回，Ctrl+] 分离。关闭浏览器窗口结束试用。');
  let sid: string | undefined;
  while (true) {
    console.log(sid ? '按回车重新附着到刚才的会话。' : '按回车启动电脑终端。');
    process.stdin.resume();
    const enter = await Promise.race([once(process.stdin, 'data'), closed]);
    process.stdin.pause();
    if (!enter) return;
    const cmd = sid ? ['attach', sid] : ['run', agent];
    const cli = spawn(process.execPath, [entry, ...cmd], { stdio: 'inherit' });
    const exited = once(cli, 'close');
    const result = await Promise.race([exited, closed]);
    if (!result) {
      await rig.close();
      await exited;
      return;
    }
    if (result[0] !== 0) throw new Error(`试用终端异常退出，退出码 ${result[0]}`);
    sid ??= rig.manager.list()[0]?.sid;
    if (!sid || !rig.manager.pty(sid)?.alive) return;
  }
}

async function smokeDesktop(rig: Desktop, page: Page) {
  const pc = desktop(rig.home, ['run', agent], true);
  try {
    await pc.wait('Ctrl+]');
    const session = rig.manager.list()[0]!;
    await until(() => session.state === 'idle');
    pc.write(`${prompt}\r`);
    await page.getByRole('link', { name: prompt, exact: true }).click();
    await page.getByRole('button', { name: '接手操作' }).click();
    await pc.wait('手机控制中');
    await page.getByRole('region', { name: '权限审批操作' }).getByRole('button', { name: '允许一次' }).click();
    await until(() => session.turn?.outcome === 'completed');
    pc.write('\x07');
    await page.getByRole('button', { name: '接手操作' }).waitFor();
    pc.write('\x1d');
    if (await pc.exited() !== 0 || !rig.manager.pty(session.sid)?.alive || rig.input() !== `${prompt}\r\r`) {
      throw new Error('请核对终端退出状态或模拟引擎输入');
    }
    console.log(`模拟 ${agent} 的手机审批、电脑接回与分离通过。`);
  } finally {
    pc.dispose();
  }
}

async function smokeMobile(page: Page) {
  await page.getByRole('link', { name: '生成导出样例', exact: true }).click();
  const input = page.getByLabel('提示词', { exact: true });
  const send = page.getByRole('button', { name: '发送', exact: true });
  await input.fill(longPrompt);
  await send.click();
  await page.getByRole('button', { name: /展开完整 diff/ }).click();
  await page.getByRole('button', { name: '允许一次' }).click();
  await page.locator('.th-assistant').filter({ hasText: '全部 210 项检查通过' }).waitFor();
  await input.fill(questionPrompt);
  await send.click();
  await page.getByRole('button', { name: /自行输入/ }).click();
  await page.getByPlaceholder('输入你的想法…').fill('项目编号');
  await page.getByRole('button', { name: '下一题 →' }).click();
  await page.getByRole('checkbox', { name: /JSON lines/ }).click();
  await page.getByRole('button', { name: '提交回答' }).click();
  await page.locator('.th-user-bubble').filter({ hasText: '项目编号' }).filter({ hasText: 'SQLite file、JSON lines log' }).waitFor();
  console.log('模拟手机的长 Diff 审批、长答复、自定义回答与多选通过。');
}

const rig = args.length ? await startDesktop(webRoot()) : await startTasks();
try {
  const browser = await chromium.launch({ channel: 'chrome', headless: smoke });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
    const closed = new Promise<void>((resolve) => {
      page.once('close', () => resolve());
      browser.once('disconnected', () => resolve());
    });
    await page.goto(rig.url);
    if ('server' in rig) {
      if (smoke) await smokeDesktop(rig, page);
      else await interactive(rig, closed);
    } else {
      await page.locator('.task-home .task-row .title').nth(4).waitFor();
      console.log('五个同项目任务已就绪。当前使用模拟 Claude 和 Codex，关闭试用窗口即可结束。');
      if (smoke) {
        await smokeMobile(page);
        await page.close();
      } else {
        console.log(`打开「生成导出样例」，发送 ${longPrompt} 试用长日志和审批。完成后发送 ${questionPrompt} 试用自定义回答和多选。`);
      }
      await closed;
    }
  } finally {
    await browser.close();
  }
} finally {
  await rig.close();
}
// 和 e2e/serve.ts 一样，释放 PTY 和本地监听后退出，避免 Windows 控制台句柄阻止进程结束。
process.exit(0);
