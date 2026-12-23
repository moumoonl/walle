# 飞书私聊与主动汇报

[返回首页](../README.md) · [终端指南](cli.md) · [故障排查](operations.md#常见问题)

在 VPS 上运行 `walle channel setup` 配置通信服务。伙伴的答复还需要工作服务运行，可先用 `walle status` 核对。

绑定后，直接在飞书里给机器人发文字即可。你会先收到反馈卡编号，伙伴完成后按同一编号回复。例如可以发「上次实验获得了什么真实反馈？目前最大的风险是什么？」消息进入共享看板，相关材料可能发送给配置的模型。请勿发送凭据或未经授权的数据。

## 选择接入方式

| 当前环境 | 操作 |
| --- | --- |
| 正在首次安装 | 配置模型后运行 `walle channel setup`，准备好下面的应用凭据。 |
| 已有新版管理命令 | 在 VPS 运行 `walle channel setup`。同一应用轮换密钥也用此命令。 |
| 旧版一键部署，`walle help` 没有 `channel` | 先按[旧版升级说明](operations.md#升级已有部署)更新，再执行 `walle channel setup`。 |
| 手动部署 | 使用下方的手动接入说明。 |

## 完成一次绑定

1. 在[飞书开发者后台](https://open.feishu.cn/app)创建企业自建应用，启用机器人，建议把应用可用范围限制到本人。申请[读取用户发给机器人的单聊消息](https://open.feishu.cn/document/develop-robots/add-bot-to-external-group?lang=zh-CN) `im:message.p2p_msg:readonly` 和[以应用身份发消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create) `im:message:send_as_bot`。
2. 在 VPS 提示中输入 App ID 和 App Secret。脚本向飞书验证凭据并安装可选 SDK，随后启动独立的 `walle-channel.service`。密钥仅在终端隐藏输入，保存在 `/home/walle/feishu.env`，权限 `600`。不要把密钥发给机器人。
3. 用 `walle channel logs` 确认长连接已建立。回到「事件与回调」，按[飞书长连接说明](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)选择「使用长连接接收事件」，订阅「接收消息」`im.message.receive_v1`，发布应用并完成所需审批。VPS 需能出站访问飞书，无需配置公网回调地址。
4. 在飞书中找到该机器人，**私聊**发送终端显示的整行 `绑定 …`。口令有效期 10 分钟，过期或泄露时用 `walle channel pair` 重新生成，旧口令立即失效。首位提供有效口令的人绑定成功，仅接受该用户的单聊。
5. 收到绑定确认后，用 `walle channel test` 验证主动投递，再从手机发一句话验证伙伴回复。测试消息不调用模型，伙伴工作消耗共享额度。

## 什么时候会收到消息

- 私聊答复按反馈卡投递。终端答复仍在 `walle reports` 查看，绑定前的旧报告不会补发。聊天里的管理命令按普通文字处理。
- 伙伴可以自行发起讨论或发布报告。用 `walle setup` 调整每日报备时间和重点。定时计划唤醒伙伴，生成报告仍需要模型。关闭定时计划不影响伙伴自主汇报。
- 通信服务每 15 秒检查一次额度受阻、岗位失败、修复提醒和工作服务异常。按状态变化通知，无需调用模型。整台 VPS 离线、通信进程停机或飞书不可用时，无法靠同一通道实时告警。
- 未确认的消息保留在本地队列并退避重试。平台确认不等于人已读，长时间故障后重试可能产生重复消息。

| 需要做什么 | 命令 |
| --- | --- |
| 查看绑定和待发送数量 | `walle channel status`。在 `walle channel status --json` 中，`bound` 表示绑定，`pending` 表示待发，`delivered` 统计平台已确认的消息段。 |
| 检查连接或投递失败 | `walle channel logs`，检查网络、应用权限、订阅、发布和可用范围。若只有反馈卡编号，请检查 `walle agents` 和 `walle usage`。 |
| 暂停或恢复通信 | `walle channel stop` 和 `walle channel start`。暂停期间保留绑定及发件队列，不能接收新消息。`walle stop` 单独停止工作服务。 |
| 更换绑定人或应用 | `walle channel unpair` 停用服务、解绑并清空待发队列，保留看板、报告和凭据文件。然后重新运行 `walle channel setup`。 |

## 手动部署时单独启用通信

使用包含 `communication/` 的当前版本。在工作目录安装基础依赖后，以运行用户在目录外新建权限为 `600` 的 `$HOME/feishu.env`，填写 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。手动运行时，在同一环境设置与工作服务一致的 `WALLE_CHAT_DAILY_LIMIT` 和其他计量上限，确保告警判断一致。

```bash
npm ci --prefix communication --ignore-scripts
node --env-file="$HOME/feishu.env" communication/main.ts check
node --env-file="$HOME/feishu.env" communication/main.ts serve
```

保持进程运行，完成事件订阅和发布。在工作目录的另一个终端绑定并测试。

```bash
node --env-file="$HOME/feishu.env" communication/main.ts pair
node --env-file="$HOME/feishu.env" communication/main.ts status
node --env-file="$HOME/feishu.env" communication/main.ts test
```

常驻部署可参考 [systemd 单元](https://github.com/moumoonl/walle/blob/main/deploy/walle-channel.service)。`--managed` 只适用于同级 `walle.env` 和 `walle.service` 的布局，启用后会检查工作服务的退出和重启状态。
