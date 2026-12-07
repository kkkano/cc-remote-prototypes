# 发布与服务维护

`packages/daemon/package.json` 是全仓库唯一版本来源（daemon、CLI、Web 构建均自动读取）。升级后旧网页检测到服务端版本变更，会提示用户保存草稿后手动刷新。

## 发布流水线

```mermaid
flowchart LR
  Check["typecheck + unit test"] --> Build["build web & daemon"]
  Build --> E2E["Playwright 移动端 E2E"]
  E2E --> Pack["pnpm --filter cc-remote pack"]
  Pack --> Smoke["scripts 隔离解包冒烟验证"]
  Smoke --> Release["GitHub Actions release.yml<br/>(workflow_dispatch)"]
```

## 本地打包与验证

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm test:e2e

# 打包 tarball 并做独立目录冒烟验证
pnpm --filter cc-remote pack --pack-destination .artifacts
pnpm smoke:package .artifacts/cc-remote-0.1.0.tgz
```

- `pnpm build` 会把最新前端产物、`README.md` 与 `LICENSE` 同步进 `packages/daemon`，并将 `@ccremote/protocol` 内联打包进 ESM 产物。
- `smoke:package` 在隔离目录解包并启动临时后台，验证 `/health`、WebSocket 认证版本与 PWA 静态资源；离线缓存缺失时可追加 `--online`。
- 若本机已安装 `gitleaks`，发布前建议执行：

```sh
gitleaks git --redact --config .gitleaks.toml
gitleaks dir --redact --config .gitleaks.toml .
```

## CI 发布说明

`.github/workflows/release.yml` 仅支持手动 `workflow_dispatch`：

- 默认 `publish=false`：执行类型检查、单测、gitleaks、构建、打包与冒烟验证，上传 `npm-tarball` 产物，不发布。
- 勾选 `publish=true`（需先配置 npm Trusted Publisher 与 GitHub `release` 环境审批）：使用 OIDC/provenance 发布已验收的 tarball，并创建对应版本的 GitHub Release。

## 跨平台用户登录自启

```sh
ccremote service install --dry-run   # 仅预览配置与命令，不写入系统
ccremote service install             # 注册登录自启（下次登录生效）
ccremote service status
ccremote service uninstall           # 停止并注销自启（保留配置与数据）
```

| 平台 | 注册方式 | 权限与运行域 | 卸载行为 |
|---|---|---|---|
| **Windows** | 当前用户登录触发计划任务（隐藏启动绝对 Node/CLI） | `InteractiveToken` / 普通用户权限，无需管理员 | 停止并注销带归属标记的任务 |
| **macOS** | `~/Library/LaunchAgents/ccremote-<hash>.plist` | 当前登录用户 `gui` 域 | `launchctl bootout` 并删除 plist |
| **Linux** | `~/.config/systemd/user/ccremote-<hash>.service` | `systemd --user` 用户服务 | `disable --now` 并重载 unit |

**维护要点**：
- 安装仅固化绝对 Node/CLI 路径、工作目录、`CCREMOTE_HOME` 与 `PATH`，不会保存临时终端里的密钥；自启环境下 Profile 应使用 `keychain:` 或 `file:` 密钥引用。
- 若 Node 路径或源码目录移动，先执行 `service uninstall` 再重新安装。
- 卸载自启不会删除 `~/.ccremote` 中的设备令牌、Profile 与独立 Codex home，如需清理请手动删除。
