# 试用、打包与服务维护

## 交互试用

在装有 Node.js 22 或更高版本、pnpm 10 和 Chrome 的电脑上，从源码根目录运行以下命令。试用使用独立的临时目录和模拟引擎，免登录。关闭窗口结束试用。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm trial
```

在 390 × 844 的触屏模拟窗口，打开「修正统计日期」查看 Diff，点「允许一次」，从「最近结果」核对回复。打开「生成导出样例」后，还可以依次发送以下两条模拟输入。

1. `RICH_FLOW MOBILE_LONG EDIT_ASK`　展开完整 Diff，允许一次后滚到长回复末尾，确认出现「全部 210 项检查通过」。
2. `MULTI_QUESTION`　第一题选「自行输入」并填 `项目编号`。下一题保留 `SQLite file`，加选 `JSON lines log`。提交后核对对话里的回答。

试用电脑与手机交接时，在交互式终端运行 `pnpm trial --desktop claude` 或 `pnpm trial --desktop codex`。按回车启动，按提示分别输入 `修正日期 EDIT_ASK` 或 `核实命令 ASK`。手机窗口接手并允许一次，电脑按 `Ctrl+G` 接回、`Ctrl+]` 分离，再按回车重新附着。三种试用命令都可追加 `--smoke`，用无头 Chrome 自动验证。

## 发布流水线

`packages/daemon/package.json` 是产品版本的唯一来源。后台、CLI 和网页构建都读取这个版本。npm 包名为 `cc-remote`，命令名为 `ccremote`。升级前先保存正在进行的任务。旧网页检测到后台版本变化后，会提示用户保存草稿并手动刷新。[版本归档](archive/README.md)

```mermaid
flowchart TB
  Main["推送 main 或提交 PR"] --> CI["CI · Gitleaks 与三平台测试"]
  Run["手动运行 release.yml"] --> Scan["Gitleaks 与依赖安装"]
  Scan --> Tests["类型检查、单测、构建与 E2E"]
  Tests --> Smoke["打包、独立安装与验收"]
  Smoke --> Upload["上传 npm-tarball 产物"]
  Upload --> Choice{"publish 开启？"}
  Choice -->|"否"| Done["留存安装包供验收"]
  Choice -->|"是"| Gate["进入 release 环境"]
  Gate --> Npm["用 OIDC 发布 npm 包"]
  Npm --> Release["创建 GitHub Release"]
```

## 本地打包与验证

在源码根目录使用 PowerShell。需要 Node.js 22 或以上版本、pnpm 10.33.0 和 Chrome。构建会重写网页和 CLI 产物，正在提供服务的工作目录可另建副本用于验证。

```powershell
chcp 65001 > $null
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm test:e2e
node packages/daemon/dist/cli.js --version
$artifactDir = Join-Path (Get-Location).Path '.artifacts'
New-Item -ItemType Directory -Path $artifactDir -Force | Out-Null
$packageVersion = (Get-Content -Raw packages/daemon/package.json | ConvertFrom-Json).version
pnpm --filter cc-remote pack --pack-destination "$artifactDir"
$archive = Join-Path $artifactDir "cc-remote-$packageVersion.tgz"
pnpm smoke:package "$archive"
```

`pnpm build` 把最新网页、根目录 `README.md` 和 `LICENSE` 同步进 `packages/daemon`，生成 `dist/cli.js` 和可单独复制到 Automations 的 `dist/antigravity.js`。修改网页或 README 后重新构建再打包。冒烟脚本要求绝对路径，默认使用 `.artifacts/pnpm-store` 离线安装。若缺少元数据、缓存包或本地平台的原生构建，联网运行 `pnpm smoke:package "$archive" --online`。缓存就绪后再运行一次离线命令。

`scripts/package-smoke.mjs` 使用独立目录解包、安装和运行。脚本比对包内 README、许可证和版本，检查 Sidecar 文件、`antigravity install` 与 `run` / `attach` 帮助、`service install --dry-run`、独立安装的 `node-pty`、`profiles check`、后台启动前后的 `doctor`、`/api/health`、WebSocket `hello` 版本、网页、Service Worker、清单和图标。

接着，Chrome 以 390 × 844 触屏视口在回环地址配对，启动模拟 Claude 的真实 PTY，发送首条任务并核对回执和完成状态。关闭页面后从根地址重新打开，检查「最近结果」、会话地址、输入次数和退出。通知发往回环地址的测试接收器。配置中的示例域名只用来验证自检。长 Diff、多步回答和双引擎交接可用[交互试用](#交互试用)复查。

## 独立安装后手动验证

在同一 PowerShell 中沿用打包步骤得到的 `$archive`。先选择一个仓库之外的空目录，安装时允许 `node-pty` 所需的本地构建。下面的命令在该目录执行。

```powershell
pnpm init
pnpm add --ignore-workspace "$archive"
pnpm exec ccremote --version
pnpm exec ccremote doctor
pnpm exec ccremote profiles list
pnpm exec ccremote profiles check
pnpm exec ccremote service install --dry-run
```

1. 核对版本与 `$packageVersion` 相同。选一套已登录的 Claude 或 Codex 配置。自动发现、可执行文件和密钥引用的排查见 [Profile 指南](profiles.md)。
2. 手动试用默认使用 `~/.ccremote`。确认当前后台与正在托管的任务，再按[远程访问指南](remote-access.md)配置 `public_origin`。运行 `pnpm exec ccremote start`，在同一安装目录打开第二个终端运行 `pnpm exec ccremote doctor`。
3. 手机打开 HTTPS 根地址并检查连接。iPhone 先添加到主屏幕并从图标打开。再在第二个终端运行 `pnpm exec ccremote pair`，配对后保持页面打开，用 `doctor` 确认在线。
4. 选择项目、发送、核对结果、关页和重新进入。断网重连后检查待办状态，遇到「结果待核实」先对照终端，确认输入次数。[首条任务步骤](remote-access.md#发送并重开任务)
5. 用 `run` 启动真实引擎，在手机完成一次接手和审批。电脑按 `Ctrl+G` 接回、`Ctrl+]` 分离，再按提示 `attach`。按实际可用的 Claude 和 Codex 账号分别记录结果。[交接步骤](remote-access.md#电脑和手机交接)
6. 在真机核对浅深主题、软键盘、滚动取消和按钮按下反馈。浏览器支持震动时验证「轻触震动」开关。开启通知后发送一条测试通知，记录设备系统、浏览器、引擎版本与实际到达情况。[手机设置](remote-access.md#外观与轻触反馈)
7. 验收 Antigravity Desktop 时使用 Node.js 22.13 或更新的 LTS 版本。运行 `pnpm exec ccremote antigravity install`，在 Automations 启用或重新启动组件。用测试项目新建会话，选择模型并发送消息，核对桌面只收到一次，再从手机历史列表打开同一会话。自动化测试使用打包后的组件和模拟桌面服务。[桌面接入步骤](remote-access.md#连接-antigravity-desktop) · [浏览器回归](../e2e/antigravity.spec.ts)

## 发布前检查

本机已安装 `gitleaks` 时，在仓库根目录运行以下命令。

```sh
gitleaks git --redact --config .gitleaks.toml
gitleaks dir --redact --config .gitleaks.toml .
```

## CI 与手动发布

推送到 `main` 或提交拉取请求时，CI 分别运行 Gitleaks 和 Node.js 22 测试矩阵。Windows、macOS、Ubuntu 各自安装依赖，执行类型检查、单测、构建和浏览器回归。失败时可下载对应平台的 Playwright 报告。[ci.yml](../.github/workflows/ci.yml)

正式发布使用手动 `workflow_dispatch`。在 GitHub Actions 选择 `release` 工作流，核对目标提交与包版本。[release.yml](../.github/workflows/release.yml)

- **验收包**　保持默认 `publish=false`。`prepare` 在 Ubuntu 运行 Gitleaks、安装依赖、类型检查、单测、构建和端到端测试。读取版本后打包，联网执行安装包冒烟，上传 `npm-tarball` 后结束。
- **发布版本**　真机验收并获得发布确认后，核对 npm Trusted Publisher 和 GitHub `release` 环境审批设置，再勾选 `publish=true`。同次运行的 `prepare` 通过后，`publish` 进入 `release` 环境并下载该产物，用 Node.js 24 和 OIDC 执行带 `--provenance` 的 npm 发布。随后在本次提交上创建 `v<版本号>` 标签和 GitHub Release，附带安装包与自动生成的发行说明。

## 跨平台用户登录自启

```sh
ccremote service install --dry-run   # 验收时预览配置与命令
ccremote service status
```

实际注册使用 `ccremote service install`，下次登录生效。`ccremote service uninstall` 会停止并注销自启。自动化验证使用预览或测试替身。

| 平台 | 注册方式 | 权限与运行域 | 卸载行为 |
|---|---|---|---|
| **Windows** | 当前用户登录触发计划任务（隐藏启动绝对 Node/CLI） | `InteractiveToken` / 普通用户权限，无需管理员 | 停止并注销带归属标记的任务 |
| **macOS** | `~/Library/LaunchAgents/ccremote-<hash>.plist` | 当前登录用户 `gui` 域 | `launchctl bootout` 并删除 plist |
| **Linux** | `~/.config/systemd/user/ccremote-<hash>.service` | `systemd --user` 用户服务 | `disable --now` 并重载 unit |

自启配置保存绝对 Node/CLI 路径、工作目录、`CCREMOTE_HOME` 与 `PATH`。登录时需要的密钥用 `keychain:` 或 `file:` 引用。若 Node 路径或源码目录移动，先执行 `service uninstall` 再重新安装。卸载自启后，设备令牌、启动配置和独立 Codex 目录仍保存在运行目录中。[启动配置](profiles.md)
