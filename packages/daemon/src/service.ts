// 用户登录自启：生成器不接触系统；执行层可注入 runner / 文件操作，dry-run 直接返回预览。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, posix, win32 } from 'node:path';

export type ServiceAction = 'install' | 'uninstall' | 'status';
export interface ServiceContext {
  platform: NodeJS.Platform;
  node: string;
  cli: string;
  cwd: string;
  home: string;
  userHome: string;
  path: string;
  uid: number;
  systemRoot?: string;
}
export interface ServiceCommand { exe: string; args: string[] }
export interface ServicePlan {
  action: ServiceAction;
  id: string;
  marker: string;
  config?: { path: string; content: string };
  commands: ServiceCommand[];
  probe: ServiceCommand;
}
export type ServiceRunner = (command: ServiceCommand) => Promise<{ code: number; stdout: string; stderr: string }>;
export interface ServiceFiles {
  read(path: string): string | null;
  write(path: string, content: string): void;
  remove(path: string): void;
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** systemd 的字符串与说明符分别转义；ExecStart 另需避免 $ 环境展开。 */
const unit = (s: string, exec = false) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/%/g, '%%').replace(/\$/g, exec ? '$$$$' : '$') }"`;

export function servicePlan(action: ServiceAction, ctx: ServiceContext): ServicePlan {
  if (!['win32', 'darwin', 'linux'].includes(ctx.platform)) throw new Error(`不支持的自启平台：${ctx.platform}`);
  const path = ctx.platform === 'win32' ? win32 : posix;
  for (const [name, value] of Object.entries({ node: ctx.node, cli: ctx.cli, cwd: ctx.cwd, home: ctx.home, userHome: ctx.userHome })) {
    if (!path.isAbsolute(value)) throw new Error(`service ${name} 必须是绝对路径`);
    if (/[\x00-\x1f]/.test(value)) throw new Error(`service ${name} 含不支持的控制字符`);
  }
  if (/[\x00-\x1f]/.test(ctx.path)) throw new Error('service PATH 含不支持的控制字符');
  const identity = ctx.platform === 'win32' ? path.normalize(ctx.home).toLowerCase() : path.normalize(ctx.home);
  const id = `ccremote-${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
  const marker = `ccremote managed login: ${id}`;
  const command = (exe: string, ...args: string[]): ServiceCommand => ({ exe, args });

  if (ctx.platform === 'win32') {
    const powershell = win32.join(ctx.systemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encoded = (script: string) => command(powershell, '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ErrorActionPreference='Stop'; ${script}`, 'utf16le').toString('base64'));
    const start = `$ErrorActionPreference='Stop'; $env:CCREMOTE_HOME=${ps(ctx.home)}; $env:PATH=${ps(ctx.path)}; Set-Location -LiteralPath ${ps(ctx.cwd)}; & ${ps(ctx.node)} ${ps(ctx.cli)} start; exit $LASTEXITCODE`;
    const args = `-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(start, 'utf16le').toString('base64')}`;
    const task = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${xml(marker)}</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>__CCREMOTE_USER__</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="CurrentUser"><UserId>__CCREMOTE_USER__</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings>
  <Actions Context="CurrentUser"><Exec><Command>${xml(powershell)}</Command><Arguments>${xml(args)}</Arguments><WorkingDirectory>${xml(ctx.cwd)}</WorkingDirectory></Exec></Actions>
</Task>`;
    const lookup = `$t=Get-ScheduledTask -TaskPath '\\' -TaskName ${ps(id)} -ErrorAction SilentlyContinue; if ($t -and $t.Description -ne ${ps(marker)}) { throw '同名任务不属于 ccremote，拒绝修改' }; `;
    const probe = encoded(`${lookup} if ($t) { $info=Get-ScheduledTaskInfo -TaskPath '\\' -TaskName ${ps(id)}; [pscustomobject]@{installed=$true;state=[string]$t.State;lastResult=$info.LastTaskResult} | ConvertTo-Json -Compress } else { '{"installed":false}' }`);
    let script = '';
    if (action === 'install') script = `${lookup} if ($t) { throw '已安装，请先 service uninstall 再安装' }; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $xml=${ps(task)}.Replace('__CCREMOTE_USER__',$sid); Register-ScheduledTask -TaskPath '\\' -TaskName ${ps(id)} -Xml $xml | Out-Null`;
    if (action === 'uninstall') script = `${lookup} if ($t) { Stop-ScheduledTask -TaskPath '\\' -TaskName ${ps(id)}; Unregister-ScheduledTask -TaskPath '\\' -TaskName ${ps(id)} -Confirm:$false }`;
    return { action, id, marker, probe, commands: script ? [encoded(script)] : [] };
  }

  if (ctx.platform === 'darwin') {
    const target = `gui/${ctx.uid}/${id}`;
    const config = { path: posix.join(ctx.userHome, 'Library', 'LaunchAgents', `${id}.plist`), content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(id)}</string>
  <key>CCRemoteOwner</key><string>${xml(marker)}</string>
  <key>ProgramArguments</key><array><string>${xml(ctx.node)}</string><string>${xml(ctx.cli)}</string><string>start</string></array>
  <key>WorkingDirectory</key><string>${xml(ctx.cwd)}</string>
  <key>EnvironmentVariables</key><dict><key>CCREMOTE_HOME</key><string>${xml(ctx.home)}</string><key>PATH</key><string>${xml(ctx.path)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
</dict></plist>
` };
    return { action, id, marker, config, probe: command('/bin/launchctl', 'print', target), commands: action === 'install' ? [command('/usr/bin/plutil', '-lint', config.path), command('/bin/launchctl', 'enable', target)] : action === 'uninstall' ? [command('/bin/launchctl', 'bootout', target)] : [] };
  }

  const config = { path: posix.join(ctx.userHome, '.config', 'systemd', 'user', `${id}.service`), content: `# ${marker}
[Unit]
Description=ccremote 用户登录后台程序

[Service]
Type=simple
WorkingDirectory=${unit(ctx.cwd)}
ExecStart=${unit(ctx.node, true)} ${unit(ctx.cli, true)} start
Environment=${unit(`CCREMOTE_HOME=${ctx.home}`)} ${unit(`PATH=${ctx.path}`)}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
` };
  const ctl = (...args: string[]) => command('systemctl', '--user', ...args);
  return { action, id, marker, config, probe: ctl('show', `${id}.service`, '--property=LoadState,ActiveState,UnitFileState', '--no-pager'), commands: action === 'install' ? [ctl('daemon-reload'), ctl('enable', `${id}.service`)] : action === 'uninstall' ? [ctl('disable', '--now', `${id}.service`), ctl('daemon-reload')] : [] };
}

export const runServiceCommand: ServiceRunner = (command) => new Promise((resolve, reject) => {
  const p = spawn(command.exe, command.args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  p.stdout.on('data', (b: Buffer) => { stdout += b.toString(); });
  p.stderr.on('data', (b: Buffer) => { stderr += b.toString(); });
  p.once('error', (e) => reject(new Error(`无法运行 ${command.exe}：${e.message}`)));
  p.once('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
});

const files: ServiceFiles = {
  read: (path) => existsSync(path) ? readFileSync(path, 'utf8') : null,
  write: (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content, { flag: 'wx', mode: 0o600 }); },
  remove: (path) => unlinkSync(path),
};

export async function executeService(plan: ServicePlan, options: { dryRun?: boolean; runner?: ServiceRunner; files?: ServiceFiles } = {}): Promise<string> {
  // 必须先返回：不调用 runner、不读取/创建/删除真实系统配置。
  if (options.dryRun) return `预览：${JSON.stringify(plan, null, 2)}\n安装后下次登录启动，不立即启动；没有执行命令或写入系统配置。`;
  const runner = options.runner ?? runServiceCommand;
  const io = options.files ?? files;
  const current = plan.config ? io.read(plan.config.path) : null;
  if (current !== null && !current.includes(plan.marker)) throw new Error('同名系统配置不属于 ccremote，拒绝修改');
  if (plan.action === 'status') {
    if (plan.config && current === null) return '登录自启：未安装';
    const result = await runner(plan.probe);
    if (result.code === 113 && plan.probe.exe === '/bin/launchctl') return '登录自启：已安装，当前未加载（下次登录启动）';
    if (result.code !== 0) throw new Error(`无法查询登录自启：${result.stderr.trim() || result.stdout.trim()}（退出码 ${result.code}）`);
    if (!plan.config) {
      const status = JSON.parse(result.stdout) as { installed: boolean; state?: string; lastResult?: number };
      return status.installed ? `登录自启 ${plan.id}：已安装，状态 ${status.state}${status.lastResult !== undefined ? `，上次任务结果 ${status.lastResult}` : ''}` : '登录自启：未安装';
    }
    if (plan.probe.exe === '/bin/launchctl') return `登录自启 ${plan.id}：已安装，状态 ${/^\s*state = ([a-z-]+)/m.exec(result.stdout)?.[1] ?? '已加载'}`;
    return `登录自启 ${plan.id}：${result.stdout.trim()}`;
  }
  if (plan.action === 'install' && plan.config) {
    if (current !== null) throw new Error('已安装，请先 service uninstall 再安装');
    io.write(plan.config.path, plan.config.content);
  }
  if (plan.action === 'uninstall' && plan.config && current === null) return '登录自启：未安装';
  let removed = false;
  for (const cmd of plan.commands) {
    // systemd 必须先移除 unit，再 daemon-reload，否则管理器仍缓存旧文件。
    if (plan.action === 'uninstall' && plan.config && cmd.args.includes('daemon-reload')) {
      io.remove(plan.config.path);
      removed = true;
    }
    // macOS 尚未加载的 LaunchAgent 可以直接移除文件；113 表示服务不存在。
    const result = await runner(cmd);
    if (result.code === 113 && cmd.exe === '/bin/launchctl' && plan.action === 'uninstall') continue;
    if (result.code !== 0) throw new Error(`service ${plan.action} 失败：${cmd.exe}（退出码 ${result.code}）${result.stderr.trim() || result.stdout.trim()}`);
  }
  if (plan.action === 'uninstall' && plan.config && !removed) io.remove(plan.config.path);
  return plan.action === 'install' ? `已安装 ${plan.id}：下次登录启动，不立即启动。当前实例继续运行；检查用 ccremote service status。` : `已卸载 ${plan.id} 的登录自启；未删除 ccremote 数据和用户的 Agent 配置。`;
}
