# ccremote

用手机接手电脑上的 **Claude Code** 和 **Codex CLI** 任务，审批改动、回答问题。也可以连接 **Antigravity Desktop**，在同一个任务列表里新建和续聊桌面会话、查看工具调用。

[手机连接指南](docs/remote-access.md) · [本地试用](docs/releasing.md#交互试用) · [0.3.0 升级说明](docs/archive/README.md#从-020-升级到-030) · [常见问题](docs/remote-access.md#常见排查)

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/images/home-light.png" alt="我的任务按待办、进度和最近结果分组" width="240" /><br /><b>我的任务</b></td>
    <td align="center" width="33%"><img src="docs/images/thread-chat.png" alt="接手 Claude Code，在手机核对文件改动并审批" width="240" /><br /><b>审批改动</b></td>
    <td align="center" width="33%"><img src="docs/images/thread-dark.png" alt="深色主题下的 Codex 回复、模型入口与追问草稿" width="240" /><br /><b>继续追问</b></td>
  </tr>
</table>

<details>
<summary>查看更多截图（模拟任务）</summary>

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/images/home-dark.png" alt="深色首页上的控制端与未读结果" width="240" /><br />深色首页</td>
    <td align="center" width="33%"><img src="docs/images/new-session.png" alt="选择启动配置、项目目录和最近记录" width="240" /><br />新会话</td>
    <td align="center" width="33%"><img src="docs/images/thread-light.png" alt="浅色对话中的列表、复制按钮与输入工具栏" width="240" /><br />浅色对话</td>
  </tr>
  <tr>
    <td align="center" width="33%"><img src="docs/images/side-chat.png" alt="在侧边面板询问日期统计使用的时区" width="240" /><br />侧边对话</td>
    <td align="center" width="33%"><img src="docs/images/terminal-dark.png" alt="深色原始终端与终端工具菜单" width="240" /><br />原始终端</td>
    <td align="center" width="33%"><img src="docs/images/settings.png" alt="本机设置中的主题、轻触震动、通知和配对入口" width="240" /><br />外观与交互</td>
  </tr>
</table>

</details>

## 在手机上使用

1. 在电脑上登录要用的引擎。使用 Antigravity Desktop 时，先按下方步骤启用桌面组件。配置手机访问地址并启动后台。[准备电脑](docs/remote-access.md#准备电脑)
2. 手机打开访问地址，输入电脑生成的 8 位配对码。iPhone 先添加到主屏幕，再从图标打开并配对。[配对步骤](docs/remote-access.md#手机配对流程)
3. 点「新会话」选择项目，或从「历史会话」搜索已有对话。托管终端显示「电脑操作中」时，点「接手操作」。[交接与恢复](docs/remote-access.md#电脑和手机交接)

「需要我处理」只统计等你审批、回答、核实操作、确认启动或处理额度的会话。未读的成功和失败结果在「最近结果」单独计数。

点会话右边的 **⋯** 或长按会话，选择「从当前列表隐藏」。新消息或待办到达时会话会自动出现。点「其他会话」右边的「管理」可批量隐藏和找回会话。后台重启后，点中断记录，选择「恢复会话」继续。[首页分组和操作](docs/remote-access.md#首页分组和角标)

## 新建和续聊 Antigravity Desktop 会话

1. 使用 Node.js 22.13 或更新的 LTS 版本。源码运行时先在仓库根目录执行 `pnpm build`，再执行 `node packages/daemon/dist/cli.js antigravity install`。使用已安装的发行包时执行 `ccremote antigravity install`。
2. 在 Antigravity Desktop 左侧打开 **Automations**，找到 **ccremote**，点击 **Resume**。显示 **Up** 即表示组件已运行。设置里的 **Remote Control** 控制 Google 自带的远控，两者独立启用。已配对设备可以新建和查看未归档的桌面主会话，选择模型并以用户身份发送消息。点击 **Pause** 可暂停接入。
3. 启动新版 ccremote 后台。升级时请先保存托管的终端任务，更新桌面组件、重启后台并刷新手机页面。点 **新会话 → Antigravity**，选择桌面项目，可选模型、推理强度和标题。点 **创建会话** 后进入空会话。
4. **当前会话** 显示执行中、最近 24 小时更新或本次浏览时打开过的桌面会话。**历史会话** 按时间合并各来源的记录，可按 Antigravity 项目筛选，也可搜索标题、目录或 ID。等桌面空闲后即可发送。步骤和回复会随桌面记录更新。断线后页面自动同步，若提示「结果待核实」，请先核对原会话再决定是否重发。

桌面写入模型步骤后，手机会显示该步骤记录的思考和工具调用。执行中自动展开最近的步骤，点工具可查看文件路径和行号、搜索词与来源、命令和退出码。点模型旁的信号格可以直接切换推理强度，支持的档位随型号变化。

在对话框输入 `/` 打开 ccremote 快捷命令。`/model` 和 `/effort` 从下一条消息起生效，也可直接输入 `/model gemini-helium-xhigh`。`/model default` 恢复跟随桌面。`/usage` 查看当前会话的输入、缓存读取和输出 Token，`/context` 查看最近一次输入和轮数统计。`/new` 在当前项目打开新建面板，`/resume` 打开历史会话。账户剩余额度请在桌面 **Settings → Usage** 查看。

附件上传到电脑的 `~/.ccremote/antigravity/uploads/<sid>/`，路径插入提示词，读取权限由桌面控制。此入口使用桌面托管的 [Sidecar](https://antigravity.google/docs/sidecars)、`ConversationService` 和 `agentapi send-message --as-user`，沿用 ccremote 的设备配对。审批在桌面处理。使用自定义 `CCREMOTE_HOME` 时，安装和运行后台请指向同一目录。

## 文档

[启动配置](docs/profiles.md) · [架构说明](docs/architecture.md) · [安全与隐私](docs/security.md) · [打包与维护](docs/releasing.md) · [版本归档](docs/archive/README.md)

配色参考 [Kettu](https://github.com/KettuAI/Kettu/blob/e7581846de48f4ff2115d0a0b046841d55588bbf/src/renderer/src/styles/tokens.css) · [MIT 许可](LICENSE)
