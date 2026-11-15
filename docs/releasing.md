# 发布与服务维护

当前版本为 0.1.0，npm/GitHub Release 尚未实际发布。本次实施只准备代码、测试和 tarball；真实全局安装、系统自启与外网发布都需主人主动执行或另行授权。

## 发布前验证

版本唯一来源是 `packages/daemon/package.json`。daemon、CLI/hello 和 Vite 网页构建都读取它；无需改 `src/version.ts` 的字符串。升级后原页面通过 hello 检测版本差异，只提示用户保存草稿后手动刷新。必须重新构建 web 和 daemon，不能混用旧网页。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm test:e2e
pnpm --filter cc-remote pack --pack-destination <仓库绝对路径>/.artifacts
pnpm smoke:package <仓库绝对路径>/.artifacts/cc-remote-0.1.0.tgz
node packages/daemon/dist/cli.js --version
node packages/daemon/dist/cli.js help
```

打包前必须从仓库根目录 `pnpm build`，tsup 会复制 web、README 与既有 MIT LICENSE；relay 源文件直接随包。协议包已打进 ESM，放在 devDependencies，消费者无需未发布的 `@ccremote/protocol`。tarball 内容检查包括 CLI、web/assets、PWA、relay、README、LICENSE 和运行时依赖声明。

smoke 在 `.artifacts/smoke-*` 的新空目录解包/独立安装，脚本位于仓库 `scripts/`。包缓存固定为工作区 `.artifacts/pnpm-store`，不写全局缓存；默认 `--offline --ignore-scripts`，只有这个缓存已有依赖时才能通过。Windows/macOS 检查 node-pty 预编译模块，随后启动临时后台访问 health、认证 hello 的版本与 web/PWA，不展示测试令牌、不注册服务。缺少缓存或 Linux 需要编译时会明确失败；主人/CI 可用 `--online` 在隔离目录下载依赖并只允许 node-pty 构建，不修改全局包或用户配置。保留产物供核对，不把它们提交。

已安装可信 gitleaks 时还需执行：

```sh
gitleaks git --redact --config .gitleaks.toml
gitleaks dir --redact --config .gitleaks.toml .
```

没有工具时由主人处理官方校验版或运行 CI 的 secrets job，不执行不可信下载脚本。扫描不能证明代码来源：主人需审阅 EA 来源排除、依赖 MIT 等许可与 fixtures 脱敏，记录人工结论。还需完成 `docs/acceptance/m7.md` 中干净 Windows 用户、重启、真实账号/手机/推送及计划第 12 节场景。

## workflow：先准备，再手动发布

`.github/workflows/release.yml` 只支持 `workflow_dispatch`。默认 `publish=false`，执行检查、gitleaks、build、pack 与独立 smoke，上传 `npm-tarball`；不会创建 tag/Release 或调用 npm publish。

主人确认包名可用、拥有 `cc-remote` 的发布权、验收完成后：

1. 在仓库给 `release` environment 配置主人审批。在 npm 设置该仓库 `release.yml`/`release` 环境的 Trusted Publisher；发布 runner 需 npm >=11.5.1（Node 24 自带版本需检查）。未配置时不要启用发布。
2. 对准备发布的 commit 手动运行 workflow，勾选 `publish=true`，批准 release environment。workflow 用 OIDC/provenance 发布所验收的 tarball，再建立 `v0.1.0` GitHub Release 并附包。重复版本不能覆盖 npm。
3. 核对 npm 包与 GitHub Release 内容、校验和及版本，主人在干净用户安装验证后，再更新 README 的“尚未发布”状态。

也可在明确授权后手动 `npm publish <已验收 tgz> --access public --provenance`（provenance 需要支持的 CI/OIDC 环境），再通过 GitHub 发布同版本 Release。普通本机发布须按 npm 的账号/2FA 流程。不要在仓库保存 npm/GitHub token；本次没有调用这些操作，没有 commit/push/tag/创建分支。

## 用户登录自启维护

`service install|uninstall|status --dry-run` 输出生成计划，绝不执行 runner 或读写实际系统配置。Windows 的启动脚本在 XML 内使用 EncodedCommand，预览命令末尾的 base64 可按 UTF-16LE 解码检查；里面只保留 PATH 与 CCREMOTE_HOME，其他令牌/env 不会被收集。

注册名称由 CCREMOTE_HOME 的哈希确定；操作只针对自己的名称和所有权标记。同名无关任务/文件会拒绝修改；重复安装须先主动卸载再安装。卸载可能结束服务托管的会话，先退出/保存再操作。手工 `start` 的实例仍需从原终端 Ctrl+C 结束。

| 平台 | 注册方式 | install 后 | uninstall |
|---|---|---|---|
| Windows | 当前用户登录触发计划任务，InteractiveToken / LeastPrivilege，隐藏 PowerShell 启动绝对 Node/CLI | 不调用 Start-ScheduledTask，下次登录运行 | 停止并注销自己的任务 |
| macOS | `~/Library/LaunchAgents/ccremote-<hash>.plist`，launchctl enable 用户 gui 域 | 不 bootstrap；下次登录系统加载 | bootout 自己的 label 并移除 plist |
| Linux | `~/.config/systemd/user/ccremote-<hash>.service`，systemctl --user enable | 不 --now；下次用户管理器启动运行 | disable --now，移除 unit 后 daemon-reload |

安装时保存绝对 Node/CLI、固定 cwd、CCREMOTE_HOME 和 PATH。原 cwd、Node 或全局安装位置被删/改变后，自启可能失败；先卸载旧自启，再从正确路径安装。只在用户 shell 临时设置的认证变量不会随自启保存，需用安全 Profile 引用。

Windows 11 Home 不需要 SYSTEM/session 0 服务或管理员凭据。macOS 要当前登录用户的 gui 域，Linux 要可用的 systemd 用户总线；缺失工具/总线会返回明确命令错误。未开启 linger 的 Linux 用户服务通常依赖登录；不代替用户开启 linger。本次仅验证生成器/mock，没有注册这些系统对象。

回退时由用户安装已经发布的旧版本，结束当前后台再启动。不要在活跃会话中覆盖后台或依赖目录；先保存工作。卸载自启不会删除设备令牌、Profile、独立 Codex home 和日志，删除这些私有数据应由用户确认后另行处理。
