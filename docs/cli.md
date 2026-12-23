# 终端指南

[返回首页](../README.md) · [常用命令](#常用命令) · [JSON 输出](#json-输出) · [飞书私聊](feishu.md)

## 首次约定

首次一键部署完成后运行 `walle config`。把 DeepSeek API Key 粘贴到隐藏输入框，输入时不会回显。更换密钥会重启正在运行的工作服务。新密钥会通过模型列表检查，保存在 `/home/walle/walle.env`，权限为 `600`。目标和聊天中请勿输入凭据。

执行 `walle chat`，跟着进度条填写 **长期目标 → 可用资源 → 反馈来源 → 硬边界 → 岗位并发 → 每日报备**。每次只需回答当前问题，按回车继续。标有「回车沿用」的项目可以直接接受当前值。在报备、核对和启动选择处，可用方向键切换，再按回车确认。也可以直接输入编号、时间或提示的字母。

![首次约定的第 1 步，填写长期目标](images/first-chat.png)

| 引导中的操作 | 输入 |
| --- | --- |
| 返回上一题，保留已经填写的内容 | `/back` |
| 查看本地用量和最近一次余额记录 | `/status` |
| 请伙伴帮忙想一想，会调用模型 | `?` 或 `? 怎样验证目标达成` |
| 放弃本次修改 | `/quit` |
| 在核对页修改某一项 | 输入对应编号，修改后自动返回核对页 |

在 Tabby 等支持颜色的终端中，引导会逐页切换。窄窗口或长内容会自动转为滚动显示。使用 `NO_COLOR=1 walle chat` 可关闭彩色样式和切屏。

- **资金安排**默认不设每日 Token 或请求次数上限。指挥官自行决定资金用途、工作节奏和内部预算制度。后台可能用完账户余额。普通填写在本地完成，输入 `?` 可向伙伴咨询，会产生模型用量。
- **动态岗位并发上限**默认 8，指挥官初始最多同时安排 2 个，可自主调整到上限。伙伴和指挥官各有独立席位。输入 0 可以暂停派发动态岗位。讨论后用 `/limits` 调高或调低上限，无需重启。
- **每天报备**可输入 `0` 关闭、`1` 选早上 09:00、`2` 选傍晚 18:30，也可输入自定的 `HH:mm`（UTC+8）。首次直接回车默认关闭。用 `walle reports` 查看报告，按需[接入飞书](feishu.md)。

**保存约定和启动后台需要分别确认。** 核对页输入 `y` 保存，输入 `n` 或直接回车放弃修改。后台未运行时，保存后再输入 `y` 才会启动并开启开机自启。取消启动会保留已保存的约定，再次执行 `walle chat` 继续。启动后模型会收到相关工作上下文并可能持续产生费用。

如需额外约束，可用 `walle limits` 设置人工 Token 日限，`off` 关闭该项。显式配置的[宿主硬限](../RESOURCES.md#模型预算)仍有效。

### 六步示例

| 项目 | 示例或建议 |
| --- | --- |
| 长期目标 | 让新用户能独立完成安装。上一轮 3 人里只有 1 人独立完成。 |
| 可用资源 | 安装指南、匿名试用记录，以及每周 20 分钟答疑。 |
| 反馈来源 | 每周收集一次独立完成率、卡住的步骤和用户原话。 |
| 硬边界 | 只用匿名材料。购买服务、对外发布或改动线上配置前先征得同意。 |
| 岗位并发 | 回车采用当前建议，可在 `walle limits` 调整。 |
| 每日报备 | 输入 `2` 选 18:30，或输入 `0` 关闭每日提醒。 |

`walle setup` 会展开九项完整约定，补充价值判断、环境管理、风险取舍和汇报重点。并发与人工 Token 上限单独交给 `walle limits` 管理。两种设置都需要最后确认，取消不会撤销已经发生的咨询费用。

引导中 `?` 可以单独使用，也可以输入 `? 怎样验证独立安装率`。咨询会向模型发送目标、价值判断、资源用量、工具 ID 和本题问题，不会自动采纳回复。保存后的方向、后续工作所需的任务资料和工具结果也可能发送给模型。请先确认授权。

### 启动后怎样验收

1. 运行 `walle status`，确认后台、模型和密钥状态。这里不会验证实际推理能力。
2. 在 `walle chat` 中发一条容易核对的消息，例如「请复述长期目标和不能越过的边界」。这一步会消耗模型额度。
3. 用 `walle reports` 找到答复，`walle board` 核对反馈卡，`walle usage` 查看用量。如果没有收到答复，先看[故障排查](operations.md#常见问题)。

## 部署后和伙伴一起完善目标

安装完成后，在同一个管理员终端直接运行下面的命令。无需切换用户、进入项目目录或再次输入 Key。

```bash
walle chat
```

可以逐条讨论，每次等伙伴答复后继续追问。

> 根据现有目标，哪些假设还没有实际证据？你最希望我提供哪一条反馈？
>
> 如果我每周只能花 20 分钟提供反馈，现有资源足够吗？哪些工作值得放弃？
>
> 把我们已经达成共识的内容、仍有分歧的地方和建议调整的资源分别列出来。

每条普通消息都会形成一张共享反馈卡。当前对话会等待对应的答复，最多 90 秒，超时后可以查看报告。伙伴会看到近期问答，必要时可回查历史。在对话中输入 `/direction`、`/resources`、`/usage`、`/agents` 或 `/reports` 可在本地查询，输入 `/quit` 退出，后台继续工作。

讨论后用 `/setup` 或 `/limits` 确认约定。更多操作见[常用命令](#常用命令)。`walle stop` 只停止当前服务，取消开机自启用 `sudo systemctl disable --now walle`。

默认使用 DeepSeek Flash，关闭宿主源码自修改。聊天描述和引导约定不会改变真实额度、文件权限或接通业务工具。更多能力见[注册外部程序](../resources/README.md)和[模型预算](../RESOURCES.md#模型预算)。

## 常用命令

一键部署后，在 VPS 任意目录执行。首次使用按 **安装环境 → `walle config` → `walle chat`** 的顺序操作。

| 我想做什么 | 命令 |
| --- | --- |
| 配置或更换 DeepSeek Key | `walle config` |
| 和伙伴聊天，首次约定目标并启动 | `walle chat` |
| 查看目标、重新讨论工作约定和报备 | `walle direction`、`walle setup` |
| 调整并发上限和可选的人工 Token 日限 | `walle limits` |
| 刷新 DeepSeek 人民币余额、查看每日消耗和预计可用天数 | `walle balance` |
| 查看服务状态、余额快照、今日用量、有效并发 | `walle status` |
| [升级已有的一键部署](operations.md#升级已有部署) | 安装命令末尾使用 `bash -s -- upgrade` |
| 看任务、岗位、报告、经验 | `walle board`、`walle agents`、`walle reports`、`walle learning` |
| 查消耗明细、已接入资源、账本 | `walle usage`、`walle resources`、`walle ledger` |
| 暂停或恢复组织工作 | `walle pause`、`walle resume` |
| 停止或启动后台服务、排查错误 | `walle stop`、`walle start`、`walle logs` |
| 配置飞书、查看绑定和日志 | `walle channel setup`、`walle channel status`、`walle channel logs` |
| 随时查看帮助 | `walle help` |
| 立即唤醒伙伴 | `walle wake partner` |
| 提交一条反馈并等待答复 | `walle feedback "请核对最近一次交付" --wait` |
| 核实失败原因后重试伙伴的工作 | `walle retry-work partner` |

对话中用 `/help` 查看命令，`/setup` 修改方向，`/limits` 调整人工预算和并发。

## 终端显示与对话查询

在 Tabby 等交互终端中直接运行命令，Walle 会按窗口宽度排版。查看状态、看板和报告只读本地记录。`walle balance` 会联网刷新余额。用 `NO_COLOR=1 walle status` 关闭颜色。

| 入口 | 终端里能看到什么 |
| --- | --- |
| `walle status` | 后台状态、目标、任务与提醒、今日用量和并发占用 |
| `walle agents` | 岗位、成员、会话状态和交付关系。连线表示成果交给谁 |
| `walle board` | 按状态分组的任务、验收要求、最近记录、收件箱与唤醒计划 |
| `walle reports`、`walle learning` | 最新 10 份报告、环境认知、试验、经验与制度 |
| `walle usage`、`walle ledger` | 今日用量、累计岗位占比、最近 10 次模型请求和最近 30 笔资源记录 |
| `walle logs`、`walle channel logs` | 最近 50 条工作日志或 30 条飞书日志，界面时间按 UTC+8 显示 |

对话中可直接输入 `/board`、`/agents`、`/reports`、`/direction`、`/status`、`/learning`、`/resources`、`/usage`、`/ledger`、`/balance`。这些查询不会写成反馈卡。`/balance` 和独立命令一样会联网。

对话中也可以输入 `/board --json` 等查询来查看完整内容。`/status` 在填写表单时只显示用量，在正常对话中显示运行概览。`/quit` 在表单里放弃本次修改，在日常对话里退出聊天。

## JSON 输出

**脚本和 Agent 建议显式使用 `--json`**，放在命令前或末尾均可。即使在交互终端，查询也会输出可解析的 JSON，不加标题或颜色。需要完整卡片、请求和账本记录时使用 JSON。日志仍遵循各自的条数范围。

```bash
walle status --json
walle --json board
walle usage --json
walle channel status --json
node walle.ts agents --json
```

已有的看板、岗位等 JSON 管道保持原格式。默认的非交互输出保留旧命令行为，余额未配置时 `balance --json` 返回 `null`。查询参数错误时，命令以非零状态退出，JSON 错误写到标准错误。`chat`、`config`、`limits` 等需要输入的向导只用于交互，`setup --check --json` 可读当前配置。`join`、`replace` 和 `as` 继续使用原有会话协议，勿分享会话编号。

如果安装了 Python 3，可以用下面的命令只输出各张任务卡的编号、状态和标题。

```bash
walle board --json | python3 -c 'import json, sys
for card in json.load(sys.stdin)["cards"]:
    print(card["id"], card["stage"], card["title"])'
```

`walle agents --json` 可以看到 `waiting_funds`、`limited` 和 `failed` 等原始状态码。终端中的岗位连线表示交付去向。等待工具回执的岗位可能仍占用并发名额。`walle usage` 的 Token 来自模型用量记录，上下文大小使用字符数，两者的数值不能直接比较。

## 从源码运行

手动部署时，在运行用户的 `~/team` 内使用 `node --env-file="$HOME/walle.env" walle.ts` 代替 `walle`。这只适用于项目命令。`config`、服务启停和 `logs` 由一键部署的管理脚本提供，手动部署请参考[手动部署指南](manual-install.md)。其他底层命令见[日常运维](operations.md#日常运维)。

### 继续探索

| 想了解的内容 | 入口 |
| --- | --- |
| 初始化、伙伴交接与定时报备 | [引导源码](../src/setup.ts) · [伙伴说明](../roles/partner.md) · [引导测试](../test/setup.test.ts) |
| 任务领取、分工和生命周期 | [架构说明](../ARCHITECTURE.md) · [共享看板](../src/board.ts) · [岗位契约](../src/contracts.ts) · [调度](../src/work.ts) |
| 模型、记忆与外部资源 | [Pi 循环](../src/pi.ts) · [记忆索引](../memory/README.md) · [费用与授权](../RESOURCES.md) · [外部程序](../resources/README.md) |
| 回归测试与独立试用 | `npm test` 运行离线测试。`npm run live:deepseek` 打开独立本机验收页面，需 Key 并会产生模型费用。 |
