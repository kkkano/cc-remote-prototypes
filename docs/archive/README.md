# 版本归档

当前使用说明从[项目首页](../../README.md)进入。旧版资料按提交固定，便于查阅当时的命令、截图和协议。

## 从 0.2.0 升级到 0.3.0

- 「当前会话」和「历史会话」共用首页。按启动配置或桌面项目筛选历史记录，搜索标题、目录或会话 ID，继续原会话。[手机使用指南](../remote-access.md#发送并重开任务)
- 「需要我处理」按等待用户操作的会话计数。未读失败归入「最近结果」，重启时中断的托管记录可从「其他会话」恢复。输入草稿自动静默保存。[首页分组和角标](../remote-access.md#首页分组和角标)
- 支持从手机新建和续聊 Antigravity Desktop 主会话，选择模型与推理强度、上传附件、用 `/` 打开快捷命令，并查看桌面记录的思考、工具详情和 Token 用量。[桌面接入步骤](../remote-access.md#连接-antigravity-desktop)

升级前保存草稿并核对托管中的任务。更新安装包或从源码重新构建，重启后台后在手机手动刷新。使用 Antigravity Desktop 时，安装新版 Sidecar，并在 Automations 中启用或重新启动 **ccremote**。现有配对设备也可使用桌面会话。[桌面权限](../security.md#antigravity-desktop-权限)

## 0.2.0 快照

仓库提交 `eadf0f1` 保存了 0.2.0 的源码和文档。[项目首页](https://github.com/kkkano/cc-remote-prototypes/blob/eadf0f1b2d37c509348cd9826332ab6a98e3b821/README.md) · [文档与截图](https://github.com/kkkano/cc-remote-prototypes/tree/eadf0f1b2d37c509348cd9826332ab6a98e3b821/docs)

## 0.1.0 快照

仓库提交 `917f574` 保存了 0.1.0 的源码和文档。[项目首页](https://github.com/kkkano/cc-remote-prototypes/blob/917f57448001339554b8694cfe9582442d5adbf2/README.md) · [文档与截图](https://github.com/kkkano/cc-remote-prototypes/tree/917f57448001339554b8694cfe9582442d5adbf2/docs)

## 从 0.1.0 升级到 0.2.0

- 首页按待办、进度和最近结果展示任务。每台设备独立记录已读轮次。进入详情可以核对输入回执、审批卡和本轮结果。
- 电脑用 `run` 启动托管任务，手机可接手，电脑可用 `Ctrl+G` 接回。用 `Ctrl+]` 分离后可通过 `attach` 回到原进程。[交接和恢复](../architecture.md#启动交接和恢复)
- 新会话支持自动发现引擎、记住上次成功的配置和目录、按项目筛选历史。主题与轻触震动从「设置 → 外观与交互」调整。[启动配置](../profiles.md)
- 手机配对页和设置页增加「连接检查」。电脑端用 `doctor` 核对网页版本、入口地址和在线设备数。[远程访问](../remote-access.md)

升级前先核对正在运行的任务、引擎记录和待确认输入。重启后台会结束原进程。更新后按网页提示保存草稿、手动刷新，重新打开需要继续的任务。已退出的任务通过引擎记录恢复，新进程会获得新的 `sid`。

升级后可先试用模拟任务，再用手机核对配对、双端交接、震动和推送。[交互试用](../releasing.md#交互试用) · [安装包验收步骤](../releasing.md#独立安装后手动验证)
