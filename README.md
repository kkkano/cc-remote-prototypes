# ccremote

用手机接手电脑上的 **Claude Code** 和 **Codex CLI** 任务。路上看进度、审批改动、回答问题，回到电脑继续同一个会话。

[手机连接指南](docs/remote-access.md) · [本地试用](docs/releasing.md#交互试用) · [常见问题](docs/remote-access.md#常见排查)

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

1. 在电脑上登录 Claude Code 或 Codex CLI，配置手机访问地址并启动后台。[准备电脑](docs/remote-access.md#准备电脑)
2. 手机打开访问地址，输入电脑生成的 8 位配对码。iPhone 先添加到主屏幕，再从图标打开并配对。[配对步骤](docs/remote-access.md#手机配对流程)
3. 点「开始对话」选择项目。已有任务显示「电脑操作中」时，点「接手操作」。[交接与恢复](docs/remote-access.md#电脑和手机交接)

## 文档

[启动配置](docs/profiles.md) · [架构说明](docs/architecture.md) · [安全与隐私](docs/security.md) · [打包与维护](docs/releasing.md) · [版本归档](docs/archive/README.md)

配色参考 [Kettu](https://github.com/KettuAI/Kettu/blob/e7581846de48f4ff2115d0a0b046841d55588bbf/src/renderer/src/styles/tokens.css) · [MIT 许可](LICENSE)
