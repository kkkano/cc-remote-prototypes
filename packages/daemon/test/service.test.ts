import { describe, expect, it, vi } from 'vitest';
import { executeService, servicePlan, type ServiceContext, type ServiceFiles, type ServiceRunner } from '../src/service.ts';

const ctx = (platform: NodeJS.Platform): ServiceContext => platform === 'win32' ? {
  platform, node: 'C:\\Program Files\\Node\\node.exe', cli: "C:\\用户\\O'Brien & Co\\cli.js", cwd: 'C:\\项目 空格', home: 'C:\\用户\\ccremote', userHome: 'C:\\用户', path: 'C:\\Program Files\\Node;C:\\用户\\bin', uid: 0,
} : { platform, node: '/opt/Node 空格/node', cli: '/opt/用户 & "引号"/$CLI%/cli.js', cwd: '/home/用户/项目 空格', home: '/home/用户/.ccremote', userHome: '/home/用户', path: '/opt/Node 空格:/usr/bin:/bin', uid: 501 };
const decode = (args: string[]) => Buffer.from(args[args.length - 1]!, 'base64').toString('utf16le');
const io = (): ServiceFiles => ({ read: vi.fn(() => null), write: vi.fn(), remove: vi.fn() });
const ok: ServiceRunner = async () => ({ code: 0, stdout: 'ok', stderr: '' });

describe('用户级登录自启', () => {
  it('Windows：当前用户 InteractiveToken / 登录触发 / 低权限 / 固定 cwd，转义嵌套 PowerShell', () => {
    const plan = servicePlan('install', ctx('win32'));
    const script = decode(plan.commands[0]!.args);
    expect(script).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(script).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(script).toContain('<LogonTrigger>');
    expect(script).toContain('WindowsIdentity]::GetCurrent().User.Value');
    expect(script).not.toMatch(/Start-ScheduledTask|SYSTEM|HighestAvailable|BootTrigger/);
    const encoded = /-WindowStyle Hidden -EncodedCommand ([A-Za-z0-9+/=]+)/.exec(script)![1]!;
    const start = Buffer.from(encoded, 'base64').toString('utf16le');
    expect(start).toContain("O''Brien & Co");
    expect(start).toContain("Set-Location -LiteralPath 'C:\\项目 空格'");
    expect(start).toContain("& 'C:\\Program Files\\Node\\node.exe'");
    expect(start).toContain('$env:CCREMOTE_HOME=');
    expect(start).toContain('$env:PATH=');
    expect(script).toContain('同名任务不属于 ccremote');
  });

  it('macOS：用户 LaunchAgent，XML 转义、绝对程序路径、仅必要环境，enable 不 bootstrap', () => {
    const plan = servicePlan('install', ctx('darwin'));
    expect(plan.config!.path).toContain('/Library/LaunchAgents/');
    expect(plan.config!.content).toContain('&amp; &quot;引号&quot;');
    expect(plan.config!.content).toContain('<key>PATH</key>');
    expect(plan.config!.content).toContain('<string>/opt/Node 空格/node</string>');
    expect(plan.commands.map((c) => c.args[0])).toEqual(['-lint', 'enable']);
    expect(plan.commands[1]!.args[1]).toMatch(/^gui\/501\/ccremote-/);
  });

  it('Linux：systemd --user，空格、引号、% 和 $ 转义，无立即启动', () => {
    const plan = servicePlan('install', ctx('linux'));
    expect(plan.config!.content).toContain('ExecStart="/opt/Node 空格/node"');
    expect(plan.config!.content).toContain('\\"引号\\"/$$CLI%%/cli.js');
    expect(plan.config!.content).toContain('WantedBy=default.target');
    expect(plan.commands.map((c) => c.args.slice(0, 2))).toEqual([['--user', 'daemon-reload'], ['--user', 'enable']]);
    expect(plan.commands.flatMap((c) => c.args)).not.toContain('--now');
  });

  it.each(['win32', 'darwin', 'linux'] as const)('%s 三种操作 dry-run 不运行命令、不读写配置', async (platform) => {
    const runner = vi.fn(ok), files = io();
    for (const action of ['install', 'uninstall', 'status'] as const) expect(await executeService(servicePlan(action, ctx(platform)), { dryRun: true, runner, files })).toContain('没有执行命令或写入系统配置');
    expect(runner).not.toHaveBeenCalled();
    expect(files.read).not.toHaveBeenCalled();
    expect(files.write).not.toHaveBeenCalled();
    expect(files.remove).not.toHaveBeenCalled();
  });

  it.each(['darwin', 'linux'] as const)('%s 安装与卸载只改自己的文件，并执行注册命令', async (platform) => {
    const plan = servicePlan('install', ctx(platform));
    const files = io(), runner = vi.fn(ok);
    await executeService(plan, { files, runner });
    expect(files.write).toHaveBeenCalledWith(plan.config!.path, plan.config!.content);
    expect(runner.mock.calls.map((c) => c[0])).toEqual(plan.commands);
    files.read = () => plan.config!.content;
    runner.mockClear();
    const uninstall = servicePlan('uninstall', ctx(platform));
    await executeService(uninstall, { files, runner });
    expect(runner.mock.calls.map((c) => c[0])).toEqual(uninstall.commands);
    expect(files.remove).toHaveBeenCalledWith(plan.config!.path);
  });

  it('不覆盖无关文件；命令失败提供明确错误；未安装 status 不执行命令', async () => {
    const plan = servicePlan('install', ctx('linux'));
    const files = io(), runner = vi.fn(ok);
    files.read = () => 'unrelated';
    await expect(executeService(plan, { files, runner })).rejects.toThrow('不属于 ccremote');
    expect(runner).not.toHaveBeenCalled();
    files.read = () => null;
    await expect(executeService(plan, { files, runner: async () => ({ code: 1, stdout: '', stderr: 'user bus unavailable' }) })).rejects.toThrow('user bus unavailable');
    expect(await executeService(servicePlan('status', ctx('linux')), { files, runner })).toContain('未安装');
  });

  it('不同 CCREMOTE_HOME 的注册名独立；拒绝相对路径和不支持的平台', () => {
    const a = ctx('linux');
    expect(servicePlan('install', a).id).not.toBe(servicePlan('install', { ...a, home: '/home/另一账号' }).id);
    expect(() => servicePlan('install', { ...a, cli: 'cli.js' })).toThrow('绝对路径');
    expect(() => servicePlan('install', { ...a, platform: 'freebsd' })).toThrow('不支持');
  });

  it('Windows 安装/卸载用 mock runner；status 区分未安装与运行，缺少工具明确报错', async () => {
    const runner = vi.fn(ok), files = io();
    for (const action of ['install', 'uninstall'] as const) {
      const plan = servicePlan(action, ctx('win32'));
      await executeService(plan, { runner, files });
      expect(runner).toHaveBeenLastCalledWith(plan.commands[0]);
    }
    const plan = servicePlan('status', ctx('win32'));
    expect(await executeService(plan, { files, runner: async () => ({ code: 0, stdout: '{"installed":false}', stderr: '' }) })).toContain('未安装');
    expect(await executeService(plan, { files, runner: async () => ({ code: 0, stdout: '{"installed":true,"state":"Running"}', stderr: '' }) })).toContain('Running');
    await expect(executeService(plan, { files, runner: async () => { throw new Error('无法运行 powershell.exe'); } })).rejects.toThrow('powershell.exe');
    expect(files.write).not.toHaveBeenCalled();
  });
});
