# 安全与隐私边界

**核心前提**：设备令牌等价于电脑当前操作系统用户的权限——持有令牌即可通过托管 Agent 与终端执行命令、读写该用户可访问的文件。`ccremote` 不提供额外的 OS 沙箱，Profile 与项目 `cwd` 也不构成权限隔离，请仅将令牌配对给受信任的个人设备。

## 信任边界

```mermaid
flowchart LR
  subgraph Untrusted["外部网络"]
    Client["浏览器 / 手机 PWA"]
  end
  subgraph Gate["认证与源校验边界"]
    Origin["Origin == public_origin"]
    Token["设备令牌哈希 / 一次性配对码 / scrypt 密码"]
  end
  subgraph Local["本机用户域（127.0.0.1）"]
    Daemon["ccremote Daemon"]
    Hooks["内部 HTTP Hooks（仅限本机 + 每会话独立密钥）"]
    PTY["托管 ConPTY（当前用户权限）"]
  end

  Client --> Origin --> Token --> Daemon
  PTY <--> Hooks --> Daemon
```

## 认证与网络安全

- **默认仅监听回环地址**（`127.0.0.1`），远程访问必须经由 HTTPS 隧道（详见 [远程访问指南](remote-access.md)）。
- **配对隔离**：一次性配对码（5 分钟有效、错 5 次作废）仅能由电脑本机令牌生成，已配对手机无法继续签发配对码。
- **令牌与密码存储**：服务端仅保存设备令牌哈希与可选登录密码的 scrypt 哈希；连续输错密码 5 次将全局锁定 15 分钟。
- **设备生命周期**：每台设备可独立吊销（连接立即断开），默认闲置 30 天自动过期。
- **内部通道隔离**：Claude HTTP Hooks 与状态回调仅接受本机请求，并校验每个托管会话的独立随机密钥。

## 会话、记录与「零侵入」边界

- **只管理自启 PTY**：无法接管外部终端仍在运行的进程；恢复历史会话（「在这里继续」）前请先退出电脑终端中的同一会话。后台会拦截同 agent、同真实记录目录与同会话 ID 的重复并发恢复。
- **历史摘要克制读取**：浏览历史记录仅只读枚举有限候选（每条截取头 512 KiB 与尾 256 KiB），只返回会话 ID、agent、目录、最长 120 字脱敏标题与修改时间，不返回原始文件路径、完整正文或凭据。
- **配置零侵入**：不修改用户原有的 Claude `settings.json`、Codex `config.toml`/`auth.json` 或 PowerShell profile。Claude 通过本次 `--settings` 与子进程 env 注入；Codex `overlay` 使用 `-c` 传参；`files` 模式在 `~/.ccremote/codex-homes/` 维护独立副本（含登录凭据时请妥善保护目录权限）。

## 日志、推送与应急处置

- **脱敏与最小外发**：日志默认对已知密钥形式脱敏且不记录提示词正文；Web Push 按协议加密载荷，飞书推送仅含会话名称、事件类型与链接，不包含提示词和终端内容（请勿在会话名或目录名中暴露敏感信息）。
- **设备丢失处置**：立即在电脑执行 `ccremote devices` 与 `ccremote devices revoke <id>`；若怀疑中转或 API 密钥泄露，请在对应服务商处撤销并轮换凭据。
