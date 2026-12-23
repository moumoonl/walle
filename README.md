# Walle

## 核心理念

Walle 是一个面向长期目标的多智能体自治框架，旨在解决传统 Agent 会话结束后经验丢失、协作关系固化、缺乏持续进化能力的问题。

人类只需明确长期目标、可用资源和现实边界，Agent 自主创造组织架构、分配职权、制定协作制度，并根据实际环境反馈不断调整自身。

其核心理念是让个体可以消亡、组织经验得以传承，使整个系统在有限的生产资源下，持续探索更高效的生存与发展方式。

> **生存是文明的第一需要。个体可以消亡，文明必须繁衍。**

[共同原则](AGENTS.md)进入每个岗位的基础提示。组织在物理、法律、平台和人的授权范围内，用有限资源持续创造有市场价值的成果，获取真实反馈和回报，补充生产资源。谁来做、如何验证、哪些经验与制度该调整或淘汰，由组织根据长期效果决定。

[一键部署到 VPS](#vps-首次部署) · [命令速查](#常用命令) · [接入飞书](#飞书私聊与主动汇报) · [离线体验](#快速开始) · [与伙伴讨论](#部署后和伙伴一起完善目标) · [日常运维](#日常运维) · [常见问题](#常见问题) · [MIT](LICENSE)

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
| [升级已有的一键部署](#已装旧版怎样升级) | 安装命令末尾使用 `bash -s -- upgrade` |
| 看任务、岗位、报告、经验 | `walle board`、`walle agents`、`walle reports`、`walle learning` |
| 查消耗明细、已接入资源、账本 | `walle usage`、`walle resources`、`walle ledger` |
| 暂停或恢复组织工作 | `walle pause`、`walle resume` |
| 停止或启动后台服务、排查错误 | `walle stop`、`walle start`、`walle logs` |
| 配置飞书、查看绑定和日志 | `walle channel setup`、`walle channel status`、`walle channel logs` |
| 随时查看帮助 | `walle help` |

对话中用 `/help` 查看所有对话命令，`/status` 查看本地运行情况，`/setup` 修改方向，`/limits` 调整预算与并发，`/quit` 退出。退出后后台继续工作。

### 终端操作和程序接口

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

**脚本和 Agent 建议显式使用 `--json`**，放在命令前或末尾均可。即使在交互终端，查询也会输出可解析的 JSON，不加标题或颜色。需要完整卡片、请求和账本记录时使用 JSON。日志仍遵循各自的条数范围。

```bash
walle status --json
walle --json board
walle usage --json
walle channel status --json
node walle.ts agents --json
```

已有的看板、岗位等 JSON 管道保持原格式。默认的非交互输出保留旧命令行为，余额未配置时 `balance --json` 返回 `null`。查询参数错误时，命令以非零状态退出，JSON 错误写到标准错误。`chat`、`config`、`limits` 等需要输入的向导只用于交互，`setup --check --json` 可读当前配置。`join`、`replace` 和 `as` 继续使用原有会话协议，勿分享会话编号。

## VPS 首次部署

**建议先用一键安装。** 在一台全新的 Ubuntu 24.04 VPS 上，用 root 或有 sudo 权限的管理员登录 SSH，在交互终端执行这一行。需要 Bash、curl、systemd、x86-64 或 ARM64。脚本适用于使用 apt 的 Ubuntu / Debian 主机。

```bash
curl -4fL --progress-bar https://raw.githubusercontent.com/moumoonl/walle/main/install.sh | bash
```

这条命令会下载并执行本仓库 `main` 分支代码。可先审阅[安装入口](https://github.com/moumoonl/walle/blob/main/install.sh)和[部署脚本](https://github.com/moumoonl/walle/tree/main/deploy)。它会使用管理员权限安装依赖、创建独立用户、注册 `walle` 命令和 systemd 服务。应用由普通用户运行，无需开放公网端口。已有同名用户、目录、命令或服务的手工部署会保留原状，不自动接管。

### 怎么看安装进度

终端先显示安装脚本的下载进度。看到「Walle · 正在检查 VPS 和已有安装」就表示安装脚本已启动。随后会下载项目源码，优先使用 GitHub 压缩包，失败时会尝试用 Git 拉取。

<details>
<summary>一直没看到检查提示，或下载入口时报错</summary>

如果仍在等待，按 `Ctrl+C` 退出。下面的命令切换到 HTTP/1.1，限制等待时间并自动重试。它会在当前目录写入 `walle-install.sh`，下载成功后才执行。

```bash
curl -4fL --http1.1 --connect-timeout 8 --max-time 35 --retry 2 -o walle-install.sh https://raw.githubusercontent.com/moumoonl/walle/main/install.sh && bash walle-install.sh
```

</details>

```text
[--------------]   0%  1/7  安装系统依赖 · 使用 VPS 自带的 apt 源
[##------------]  14%  2/7  准备独立用户和项目模板
[####----------]  28%  3/7  准备 Node.js 24
[######--------]  42%  4/7  初始化组织工作目录
[########------]  57%  5/7  安装项目依赖
[##########----]  71%  6/7  检查模型运行环境与故障恢复入口
[############--]  85%  7/7  注册管理命令和 systemd 服务
[##############] 100%  完成  环境安装完成 · 未启动后台，未调用模型
```

总进度按已完成的安装阶段计算。文件下载使用 curl 进度条，服务端未提供总大小时只显示活动状态。npm 安装持续显示已等待的时间。达到 100% 即可退出。环境安装不询问密钥、目标和额度。

Node.js 和 npm 会并行试下各候选源的样本，先用响应快的，失败后换源。Node.js 24.24.0 支持官方源、npmmirror 和清华镜像，按项目内固定的[官方校验值](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt)核验后解压。项目和飞书依赖在 npm 官方源与 [npmmirror](https://registry.npmmirror.com/) 之间选择，保留锁文件完整性校验。只对本次安装生效，不改系统软件源或全局 npm 设置。

**中断后**可以重新执行同一条命令。已安装的 Node.js、工作目录和 npm 缓存会保留，通过检查且锁文件未变的依赖可以复用。已完成安装但未配置时，直接运行 `walle config`。

<details>
<summary>VPS 连不上 GitHub 时，用 Tabby 上传单文件安装包</summary>

在能访问仓库的电脑上，进入已更新的 Walle 源码目录，运行以下命令。只打包当前 Git 提交中的文件，不包含本地工作目录的私有记忆或密钥。

```bash
bash deploy/bundle.sh > ../walle-vps.run
```

用 Tabby 的 SFTP 把生成的 `walle-vps.run` 上传到 VPS 当前目录，然后在 SSH 终端执行以下命令。

```bash
bash walle-vps.run
```

安装包会校验内置源码，跳过 GitHub 下载。请只使用自己生成或来自可信渠道的安装包。VPS 仍需能访问系统软件源、Node.js 和 npm 的至少一个可用下载源。已有旧版一键部署只补装飞书时用 `bash walle-vps.run channel`。

</details>

### 第二步，配置模型

执行 `walle config`，在隐藏输入框粘贴 DeepSeek Key。新 Key 通过[模型列表](https://api-docs.deepseek.com/api/list-models/)检查，保存在 `/home/walle/walle.env`，权限 `600`。更换 Key 时会重启正在运行的服务。

### 第三步，第一次和伙伴对话

执行 `walle chat`，跟着进度条填写 **长期目标 → 可用资源 → 反馈来源 → 硬边界 → 岗位并发 → 每日报备**。每次只需回答当前问题，按回车继续。标有「回车沿用」的项目可以直接接受当前值。在报备、核对和启动选择处，可用方向键切换，再按回车确认。也可以直接输入编号、时间或提示的字母。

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
- **每天报备**可输入 `0` 关闭、`1` 选早上 09:00、`2` 选傍晚 18:30，也可输入自定的 `HH:mm`（UTC+8）。首次直接回车默认关闭。用 `walle reports` 查看报告，按需[接入飞书](#飞书私聊与主动汇报)。

**保存约定和启动后台需要分别确认。** 核对页输入 `y` 保存，输入 `n` 或直接回车放弃修改。后台未运行时，保存后再输入 `y` 才会启动并开启开机自启。取消启动会保留已保存的约定，再次执行 `walle chat` 继续。启动后模型会收到相关工作上下文并可能持续产生费用。

如需额外约束，可用 `walle limits` 设置人工 Token 日限，`off` 关闭该项。显式配置的[宿主硬限](RESOURCES.md#模型预算)仍有效。

### 查看 DeepSeek 账户

为 Walle 使用独立的 DeepSeek 人民币账户。官方直连配置复用已有 Key，无需填写单价或另一套凭据。`walle balance` 或终端对话中的 `/balance` 会立即查询[账户余额](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/)，`walle status` 只读本地快照。`walle usage` 继续按岗位和请求统计 Token。

运行中的看门狗约每 10 分钟采样一次。首次查询建立基准，后续用总余额减少量估算消耗。近 7 个自然日累计至少 1 小时有效观测且有消耗后，才会估算还能运行几天。样本不足一天时波动可能很大。详见[人民币记账口径](RESOURCES.md#人民币余额与消耗)。

专用账户中的人民币就是组织运行模型的资金。指挥官和伙伴会在工作上下文中看到资金摘要，所有岗位都可以在工作时调用只读工具 `check_balance` 查询最新余额。怎样安排任务、调整组织和使用资源由指挥官决定，余额变化不会自动改写你设定的预算。

### 余额耗尽后自动恢复

官方直连的余额耗尽、账户不可用或模型接口返回 [HTTP 402](https://api-docs.deepseek.com/zh-cn/quick_start/error_codes) 时，Walle 保留待办并暂停新的模型调用。保持后台服务运行，看门狗约每分钟复查。充值后也可用 `walle balance` 立即刷新。确认账户可用且人民币余额大于零后，系统通知指挥官一次，继续处理排队工作。查询失败不会解除等待。人工暂停、岗位停用和显式限额仍有效。

### 已装旧版怎样升级

一键部署过的 VPS 无需卸载。在终端退出旧向导或对话，确认没有正在执行的任务，再运行以下命令。只重复首次安装命令可能会跳过更新。

```bash
curl -4fL --progress-bar https://raw.githubusercontent.com/moumoonl/walle/main/install.sh | bash -s -- upgrade
```

如果服务正在运行，输入 `y` 允许短暂重启。升级会核对文件，备份将替换的代码到 `/home/walle/walle-backup.*/`，保留看板、记忆、密钥和预算。遇到本地代码改动或自主发布版本请手动合并。通过 Tabby 上传新安装包时可执行 `bash walle-vps.run upgrade`。

升级后运行 `walle status` 检查服务。换用专用账号时，运行 `walle config` 输入新 Key。再运行 `walle balance` 检查人民币余额。原先未启动的服务保持停止，执行 `walle chat` 可继续引导。

升级会保留旧版显式设置的限额。用 `walle status` 核对。若仍有人工 Token 日限，用 `walle limits` 输入 `off`，回车保留并发并确认。若有旧版每日请求次数限制，运行 `walle config`，回车保留 Key，确认移除旧次数和旧并发限制。

### 飞书私聊与主动汇报

绑定后，直接在飞书里给机器人发文字即可。你会先收到反馈卡编号，伙伴完成后按同一编号回复。例如可以发「上次实验获得了什么真实反馈？目前最大的风险是什么？」。消息进入共享看板，相关材料可能发送给配置的模型。请勿发送凭据或未经授权的数据。

**从这里开始**

| 当前环境 | 操作 |
| --- | --- |
| 正在首次安装 | 配置模型后运行 `walle channel setup`，准备好下面的应用凭据。 |
| 已有新版管理命令 | 在 VPS 运行 `walle channel setup`。同一应用轮换密钥也用此命令。 |
| 旧版一键部署，`walle help` 没有 `channel` | 先按[旧版升级说明](#已装旧版怎样升级)更新，再执行 `walle channel setup`。 |
| 手动部署 | 使用下方的手动接入说明。 |

**完成一次绑定**

1. 在[飞书开发者后台](https://open.feishu.cn/app)创建企业自建应用，启用机器人，建议把应用可用范围限制到本人。申请[读取用户发给机器人的单聊消息](https://open.feishu.cn/document/develop-robots/add-bot-to-external-group?lang=zh-CN) `im:message.p2p_msg:readonly` 和[以应用身份发消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create) `im:message:send_as_bot`。
2. 在 VPS 提示中输入 App ID 和 App Secret。脚本向飞书验证凭据并安装可选 SDK，随后启动独立的 `walle-channel.service`。密钥仅在终端隐藏输入，保存在 `/home/walle/feishu.env`，权限 `600`。不要把密钥发给机器人。
3. 用 `walle channel logs` 确认长连接已建立。回到「事件与回调」，按[飞书长连接说明](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)选择「使用长连接接收事件」，订阅「接收消息」`im.message.receive_v1`，发布应用并完成所需审批。VPS 需能出站访问飞书，无需配置公网回调地址。
4. 在飞书中找到该机器人，**私聊**发送终端显示的整行 `绑定 …`。口令有效期 10 分钟，过期或泄露时用 `walle channel pair` 重新生成，旧口令立即失效。首位提供有效口令的人绑定成功，仅接受该用户的单聊。
5. 收到绑定确认后，用 `walle channel test` 验证主动投递，再从手机发一句话验证伙伴回复。测试消息不调用模型，伙伴工作消耗共享额度。

**什么时候会收到消息**

- 私聊答复按反馈卡投递。终端答复仍在 `walle reports` 查看，绑定前的旧报告不会补发。聊天里的管理命令按普通文字处理。
- 伙伴可以自行发起讨论或发布报告。用 `walle setup` 调整每日报备时间和重点。定时计划唤醒伙伴，生成报告仍需要模型。关闭定时计划不影响伙伴自主汇报。
- 通信服务每 15 秒检查一次额度受阻、岗位失败、修复提醒和工作服务异常。按状态变化通知，无需调用模型。整台 VPS 离线、通信进程停机或飞书不可用时，无法靠同一通道实时告警。
- 未确认的消息保留在本地队列并退避重试。平台确认不等于人已读，长时间故障后重试可能产生重复消息。

| 需要做什么 | 命令 |
| --- | --- |
| 查看绑定和待发送数量 | `walle channel status`。`bound` 表示绑定，`pending` 表示待发，`delivered` 统计平台已确认的消息段。 |
| 检查连接或投递失败 | `walle channel logs`，检查网络、应用权限、订阅、发布和可用范围。若只有反馈卡编号，请检查 `walle agents` 和 `walle usage`。 |
| 暂停或恢复通信 | `walle channel stop` 和 `walle channel start`。暂停期间保留绑定及发件队列，不能接收新消息。`walle stop` 单独停止工作服务。 |
| 更换绑定人或应用 | `walle channel unpair` 停用服务、解绑并清空待发队列，保留看板、报告和凭据文件。然后重新运行 `walle channel setup`。 |

<details>
<summary>手动部署时单独启用通信</summary>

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

</details>

### 部署后和伙伴一起完善目标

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

每条消息都会形成一张共享反馈卡。当前对话会等待对应的答复，最多 90 秒，超时后可以查看报告。伙伴会看到近期问答，必要时可回查历史。在对话中输入 `/direction`、`/resources`、`/usage`、`/agents` 或 `/reports` 可在本地查询，输入 `/quit` 退出，后台继续工作。

讨论后用 `/setup` 或 `/limits` 确认约定。更多操作见[常用命令](#常用命令)。`walle stop` 只停止当前服务，取消开机自启用 `sudo systemctl disable --now walle`。

默认使用 DeepSeek Flash，关闭宿主源码自修改。聊天描述和引导约定不会改变真实额度、文件权限或接通业务工具。更多能力见[注册外部程序](resources/README.md)和[模型预算](RESOURCES.md#模型预算)。

<details>
<summary>手动部署或逐步检查安装过程（可选，已完成一键部署的用户可跳过）</summary>

下面以一台全新的 **Ubuntu Server 24.04 LTS、Bash、systemd、x86-64 或 ARM64** 主机为例。通过 SSH 登录有 `sudo` 权限的管理员账号。已登录 root 时可省略 `sudo`，切换用户用 `su - walle`。命令按小节执行，遇到交互提示先完成当前步骤。

| 开始前准备 | 最少需要什么 |
| --- | --- |
| 运行环境 | 持久磁盘和出站 HTTPS，能访问 GitHub、Node.js、npm 和模型 API。远程模型模式无需 GPU、独立数据库或新增公网监听端口。 |
| 生产资源 | 一个支持原生工具调用的 Chat Completions 接口、可用额度及必要的 API Key。下文以 DeepSeek 为例。 |
| 长期任务 | 一个想持续改善的结果、一条可核实的现状、一种能获得真实反馈的途径，以及不能越过的边界。 |

**部署完成的标志**是能在同一工作目录看到保存的方向，收到伙伴对一条反馈的答复，并在退出 SSH 后由系统服务继续值守。只想先看多岗位协作，可以跳到[离线体验](#快速开始)。

### 1. 创建独立运行用户

在管理员终端安装基础工具，创建没有管理权限的 `walle` 用户。已有该用户时先核对主目录，跳过创建命令。

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git xz-utils nano
sudo adduser --disabled-password --gecos "" --shell /bin/bash walle
```

单独执行下一行，进入 `walle` 的登录终端。此后到首次试跑结束都用这个账号。

```bash
sudo -iu walle
```

### 2. 安装 Node.js 和 npm

项目要求 Node.js **22.19.0 或更高版本**。本指南使用 [Node.js 24.x 官方发行包](https://nodejs.org/dist/latest-v24.x/)，安装在 `/home/walle/.local`。下列命令按架构选择压缩包，用同一发布目录里的校验清单核对后再解压。

```bash
umask 077
(
  set -eu
  case "$(dpkg --print-architecture)" in
    amd64) arch=x64 ;;
    arm64) arch=arm64 ;;
    *) echo "请为当前 CPU 选择对应的 Node.js 发行包" >&2; exit 1 ;;
  esac
  base=https://nodejs.org/dist/latest-v24.x
  cd "$(mktemp -d)"
  curl -fsSLO "$base/SHASUMS256.txt"
  archive=$(grep -Eo "node-v24[.][0-9]+[.][0-9]+-linux-${arch}[.]tar[.]xz$" SHASUMS256.txt)
  curl -fsSLO "$base/$archive"
  sha256sum --check --ignore-missing SHASUMS256.txt
  mkdir -p "$HOME/.local"
  tar -xJf "$archive" -C "$HOME/.local" --strip-components=1
)
export PATH="$HOME/.local/bin:$PATH"
command -v node
node --version
npm --version
```

校验应显示 `OK`，Node 路径应为 `/home/walle/.local/bin/node`，版本应为 `v24.x.x`。如果使用已有安装，请同步调整第 7 步的服务路径。

### 3. 创建工作目录并安装依赖

```bash
git clone https://github.com/moumoonl/walle.git "$HOME/walle" &&
cd "$HOME/walle" &&
node walle.ts new ../team --no-setup &&
cd "$HOME/team" &&
npm ci --ignore-scripts &&
node walle.ts check local
```

看到“笔记结构与制度变更顺序有效”即可继续。下面三个位置各有用途。

| 路径 | 用途 |
| --- | --- |
| `/home/walle/walle/` | GitHub 模板，只用来创建新组织、查阅源码和获取更新。 |
| `/home/walle/team/` | 正式工作目录。`.walle/` 保存 SQLite 看板、提醒、账本和恢复副本，`memory/` 保存组织与成员记忆。 |
| `/home/walle/walle.env` | 下一步创建的模型配置和密钥，放在两个目录之外。 |

`new` 只执行一次。已有 `team` 时请进入原目录继续，勿为重启服务重新建组织。正常在交互终端执行 `new` 会立即问你长期目标。本指南用 `--no-setup` 把问答移到模型配置之后，便于直接咨询伙伴。

### 4. 配置模型和资源上限

在 `walle` 用户的终端打开独立配置文件。首次创建时 `umask 077` 限制新文件的访问权限。

```bash
umask 077
nano "$HOME/walle.env"
```

将下面内容粘贴到编辑器，在最后一行的等号后填写自己的 Key。按 `Ctrl+O`、回车保存，再按 `Ctrl+X` 退出。请勿把密钥写进命令行参数、引导回答、反馈或 Git 仓库。

```dotenv
WALLE_CHAT_URL=https://api.deepseek.com/chat/completions
WALLE_CHAT_MODEL=deepseek-flash
WALLE_SELF_EDIT=0
WALLE_CHAT_KEY=
```

```bash
chmod 600 "$HOME/walle.env" &&
cd "$HOME/team" &&
node --env-file="$HOME/walle.env" walle.ts setup --check
```

应能看到本地 Pi 依赖、模型地址与名称已配置、密钥已设置、Token 用量和并发上限。此时“尚未设定长期目标”符合预期。`--check` 不发出模型请求，可手动执行 `node --env-file="$HOME/walle.env" walle.ts balance` 查询余额，模型工具调用要到试跑时才能验证。Walle 不会自行读取这个文件，手工运行与后台服务均通过 [Node 的 `--env-file` 参数](https://nodejs.org/api/cli.html#--env-filefile) 加载。终端里已导出的同名变量优先。

- **接口**使用完整的 [DeepSeek Chat Completions 地址和模型名](https://api-docs.deepseek.com/)。Walle 调用 DeepSeek 官方接口时显式关闭[思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)，以便连续调用工具。其他兼容端点使用其自身默认设置。
- **额度**按 UTC+8 自然日计算。示例未设每日请求次数限制。需要额外的人工限制时，可用 `node --env-file="$HOME/walle.env" walle.ts limits` 设置每日 Token 预算和动态岗位并发上限。单项任务可能多次请求，次数不能折算成固定金额。请在服务商侧控制支出，按需配置 [Token、费用和工具额度](RESOURCES.md#模型预算)。
- **权限**初始仅有内置模拟工具和已配置的模型。描述一种资源不会接通它。真实业务程序需要[单独注册与授权](resources/README.md)。宿主源码自修改保持关闭。

### 5. 和伙伴约定长期方向

```bash
node --env-file="$HOME/walle.env" walle.ts setup
```

#### 首次引导

下面按实际提问顺序，用“帮助新人独立完成配置”演示怎样回答。所有示例数据都可以替换。初次填写至少要明确**长期目标**和**硬边界**，其他项可以按回车采用方括号中的建议。

| 顺序 | 伙伴想了解什么 | 示例回答 |
| --- | --- | --- |
| 1 | 长期目标 | 让第一次接触项目的人能独立完成安装并跑通任务。 |
| 2 | 价值判断 | 关注独立完成率、耗时和求助次数。上次三人中有两人需要帮助。 |
| 3 | 可用资源 | 我可以提供安装指南节选、匿名试用记录和有限的模型额度。 |
| 4 | 反馈来源 | 每周由我把新人实际卡住的步骤和试用结果交给伙伴。 |
| 5 | 环境管理 | 只在独立工作目录试验。依赖安装、备份和系统升级由我负责。 |
| 6 | 硬边界 | 禁止对外发布、接触真实客户账号或新增付费服务。 |
| 7 | 风险取舍 | 可能覆盖已有数据时先暂停相关操作，告诉我风险和恢复办法。 |
| 8 | 汇报重点 | 说明本周有哪些实测变化、反例、消耗，以及哪些取舍需要我判断。 |
| 9 | 每日汇报时间 | `18:30`，或输入 `off` 关闭引导创建的每日提醒。 |

**想和伙伴讨论时**，在引导题中输入 `?` 或 `? 怎样用现有材料验证这个目标`。每次咨询向模型发送伙伴说明、目标、价值判断、资源用量、工具 ID 和本题问题，使用一次共享请求。看完建议后自己填写答案。普通填写免费，咨询产生的用量在取消设置后仍会保留。

**核对后输入 `y` 或“确认”**。新约定与报备计划一起保存，伙伴收到待处理提醒。输入 `/quit` 或在最后一步直接回车会放弃本次修改。重新运行 `setup` 可以沿用旧值，重复保存相同内容不会再发一次提醒。

```bash
node walle.ts direction
node --env-file="$HOME/walle.env" walle.ts setup --check
```

核对方向和报备时间。时间固定为 **UTC+8**，与 VPS 本地时区无关。到点后看门狗唤醒伙伴，伙伴使用模型生成本地报告。停机错过多天会合并为一次提醒。已绑定的[飞书私聊](#飞书私聊与主动汇报)会收到伙伴主动发布的报告。

> [!IMPORTANT]
> 方向和环境约定会进入组织共享上下文。真实工作时，模型还会收到相关看板内容、成员记忆和工具结果。请提前确认材料可发送给所选服务商。资金、文件访问和外部操作的强制限制需要在服务商、操作系统和工具权限中落实。

### 6. 试跑一次并验证答复

先让伙伴处理一条容易核对的消息。`feedback` 会把消息写到看板，第一次手工运行不要加 `--wait`，因为此时还没有后台进程接单。

```bash
cd "$HOME/team" &&
node walle.ts feedback "请复述我们的长期目标，指出当前最需要验证的一项假设，并告诉我可以提供哪条真实反馈。" &&
node --env-file="$HOME/walle.env" guard.mjs --work --once
```

在同一目录检查答复和消耗。

```bash
node walle.ts reports
node --env-file="$HOME/walle.env" walle.ts agents
node walle.ts usage
```

`--work --once` 会调用模型并产生费用。它处理一批工作，可能包含多次请求。建议按以下顺序验收。

1. 查看巡检输出中的 `requests`、`failed` 和 `errors`，确认发出过请求且没有待处理的错误。
2. 用 `reports` 核对伙伴是否回应了刚才的问题，用 `node walle.ts board` 查看任务、交接和待处理提醒。
3. 用 `usage` 核对各岗位的消耗。仍有排队工作时先看 `agents` 和 `node --env-file="$HOME/walle.env" walle.ts resources`，确认有可用额度再决定是否继续。

尚未收到答复时请先看[常见问题](#常见问题)，不要反复提交同一条消息。只有伙伴和指挥官也可能正常完成这项工作，组织按需增设岗位。

### 7. 交给 systemd 常驻

先结束手工试跑，同一工作目录只保留一个常驻入口。执行 `exit` 回到管理员终端。下列配置假定服务名 `walle.service` 尚未使用，账号和路径与前文一致。若已有同名服务，先用 `sudo systemctl cat walle` 查看原配置。

```bash
sudo tee /etc/systemd/system/walle.service >/dev/null <<'UNIT'
[Unit]
Description=Walle agent organization
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=3

[Service]
Type=simple
User=walle
Group=walle
WorkingDirectory=/home/walle/team
Environment=PATH=/home/walle/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/home/walle/.local/bin/node --env-file=/home/walle/walle.env /home/walle/team/guard.mjs --work
Restart=on-failure
RestartSec=15s
TimeoutStopSec=90s
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/home/walle/team

[Install]
WantedBy=multi-user.target
UNIT
sudo systemd-analyze verify /etc/systemd/system/walle.service
```

确认服务文件校验通过再启动。启动后会接手剩余工作，可能继续消耗模型额度。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now walle
sudo systemctl is-enabled walle
sudo systemctl is-active walle
sudo journalctl -u walle -n 30 --no-pager
```

预期分别看到 `enabled` 和 `active`。前者表示已配置开机启动，后者表示进程当前在运行。进程异常退出时，[systemd](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html) 会按上面的频率限制尝试重启。这个服务把常规文件写入限制在工作目录和私有临时目录，后续外部工具有额外写入需求时再评估目录权限。

### 8. 重新登录后与伙伴交流

退出 SSH 并重新登录。先在管理员终端确认服务仍为 `active`，然后切换到运行用户。

```bash
sudo systemctl is-active walle
sudo -iu walle
```

进入工作目录。前两条查询不调用模型。

```bash
export PATH="$HOME/.local/bin:$PATH"
cd "$HOME/team" &&
node walle.ts direction &&
node walle.ts reports
```

确认看到之前的方向和答复后，可以发送一条新反馈。工作进程会使用共享额度处理它。

```bash
node walle.ts feedback "根据目前的实际证据，我们下一步最值得验证什么？" --wait
```

`--wait` 最多等待这张反馈卡 90 秒。返回 `answered` 表示已答复，`pending` 表示仍在等待，可以稍后查看 `reports`。至此，后续工作可以通过反馈、交付和定时提醒继续推进。

</details>

## 日常运维

一键安装后可直接用上方的管理员命令。以下底层命令在 `walle` 用户的 `~/team` 内执行。涉及配置、额度和并发的查询要带同一个环境文件。

| 用途 | 命令 |
| --- | --- |
| 修改方向、环境约定和报备时间 | `node --env-file="$HOME/walle.env" walle.ts setup` |
| 检查当前配置，无模型调用 | `node --env-file="$HOME/walle.env" walle.ts setup --check` |
| 查看方向、看板、报告 | `node walle.ts direction`、`node walle.ts board`、`node walle.ts reports` |
| 查看岗位状态与资源余量 | `node --env-file="$HOME/walle.env" walle.ts agents`、`node --env-file="$HOME/walle.env" walle.ts resources` |
| 核对调用记录、Token 和试验 | `node walle.ts ledger`、`node walle.ts usage`、`node walle.ts learning` |
| 主动请伙伴复核 | `node walle.ts wake partner "请复核最近一次交付"` |
| 暂停和恢复组织，保留提醒 | `node walle.ts pause`、`node walle.ts resume` |
| 查看完整 CLI | `node walle.ts --help` |

已有脚本仍可用 `node walle.ts direction "目标" "价值" "资源" "边界" "风险"` 更新五项方向，保留其余引导约定。后台服务运行期间，新的方向或反馈可能立即触发模型调用。

**管理员维护服务**时，使用 `sudo systemctl stop walle` 暂停进程，使用 `sudo systemctl start walle` 启动。改动 `walle.env` 后执行 `sudo systemctl restart walle`。修改服务文件时须先执行 `sudo systemctl daemon-reload`。

> [!WARNING]
> `node walle.ts stop` 会清空待处理提醒、排队事件和唤醒计划。维护 VPS 请用 `systemctl stop`。若已清空计划，执行 `resume` 后需重新安排报备。

### 备份与恢复

先等待正在执行的外部操作结束。用管理员账号停止进程，将工作目录连同隐藏文件打包。已启用飞书时，先执行 `sudo systemctl stop walle-channel`。以下命令不包含独立的 `walle.env` 和 `feishu.env`，备份内含绑定信息和未发出的消息。

```bash
sudo systemctl stop walle &&
sudo -u walle bash -c 'umask 077 && cd /home/walle && tar --exclude=team/node_modules --exclude=team/communication/node_modules -czf "team-$(date +%Y%m%d-%H%M%S).tar.gz" team'
sudo systemctl start walle
```

原先已启用飞书时，执行 `sudo systemctl start walle-channel`。还原备份后要先安装通信依赖、核对绑定人和待发消息，再恢复通信。

把备份复制到受控的异机存储，独立保管密钥。恢复时先在空目录解包，核对文件归属，用 `walle` 用户在还原的 `team` 内执行 `npm ci --ignore-scripts`、`node walle.ts check local` 和 `node walle.ts direction`。确认旧实例已停止、历史回执与计划一致后，再让服务指向还原目录。

**更新模板**只会改变 `~/walle`。已运行的 `~/team` 是独立副本。更新现有组织前先备份，在副本上验证代码、依赖和旧数据兼容性，保留原有 `.walle/`、`memory/` 与自定义资源。

**代码演化**默认允许有职权的岗位在 QuickJS 中编写组织程序。`guard.mjs` 会保存可装载的应急副本，主程序异常退出时尝试切换一次。代码回退不会撤销账单、外部操作或数据变更。仅在隔离环境评估 `WALLE_SELF_EDIT=1`，启用后候选宿主代码能接触运行进程的文件、网络和凭据。详见[恢复限制](ARCHITECTURE.md#宿主代码改版与恢复)。

## 常见问题

| 现象 | 排查顺序 |
| --- | --- |
| 找不到组织记忆、提示目标已存在 | 检查 `pwd`。进入 `/home/walle/team`，从中断的步骤继续。模板目录缺少正式记忆是正常的。 |
| 创建时没有出现问答 | 使用了 `--no-setup` 或没有交互终端。进入正式目录后手动运行 `setup`。 |
| 终端能用，服务反复失败 | 检查 `sudo journalctl -u walle -n 50 --no-pager`。核对 Node 绝对路径、工作目录、文件归属和配置文件权限。修复后用 `sudo systemctl reset-failed walle` 和 `sudo systemctl restart walle`。 |
| `agents` 显示 `waiting_funds` | 保持服务运行，充值后用 `walle balance` 立即复查或等待自动恢复。 |
| `agents` 显示 `limited` | 检查共享请求、Token、费用和角色限制。所有岗位共用模型预算，伙伴没有独立保留额度。 |
| `agents` 显示 `failed` | 查看 `board` 与 `ledger`，检查接口地址、模型、鉴权、余额和原生工具支持。确认没有需要核实的外部副作用后，可用 `node walle.ts retry-work partner` 重排伙伴的失败提醒。 |
| 服务运行却没有新报告 | 检查是否已暂停、是否设置每日提醒、UTC+8 是否到点、伙伴是否仍有额度。空闲岗位会休眠。`reports` 展示已发布的报告和答复。 |

## 组织如何运作

Walle 从两个常设岗位起步。**伙伴**是你与组织沟通的入口，能提出异议、追问证据、向你汇报。**指挥官**决定如何完成目标，可以亲自工作，也可以创建岗位、委托职权、分配资源和调整协作方式。

```mermaid
flowchart TD
    H["人 · 方向、授权、实际反馈"] <--> P["伙伴 · 讨论与汇报"]
    P <--> C["指挥官 · 分工与调度"]
    C -->|按需创建与授权| A["动态岗位 · 独立 Pi 会话"]
    P <--> B[("共享看板 · 目标、任务、交付")]
    C <--> B
    A <--> B
    A --> R["可用资源与外部工具"]
    R -->|回执与消耗| B
    B <--> M["组织记忆 · 契约、经验与试验"]
    W["看门狗 · 时间、事件与交付"] --> P
    W --> C
    W --> A
```

每个岗位醒来后读取方向、任务和记忆摘要，按需查阅原文，再通过 Pi 工具采取行动。共享看板保留交付、验收和回执。某次会话结束后，下一任成员仍能从看板、岗位手册和组织记忆接手。

当几位成员反复核对同一份材料时，组织可以试设一个交接岗，比较返工量、等待时间和模型消耗。新岗位带来的协调成本过高，也可以撤掉。这些决定交给组织，真实反馈用来判断改变是否值得。

## 培养一个长期运行的组织

给组织一个能反复观察的结果。沿用新人安装的例子，初始记录说明两人需要帮助。下一次试用后，把具体变化和反例交给伙伴。

```bash
node walle.ts feedback "新一轮三人都找到了安装目录，但仍有两人卡在权限提示。请结合原目标判断下一步。"
node walle.ts learning
```

这条反馈说明“找到目录”有改善，“独立安装”仍需验证。可以隔一段时间问伙伴，**最近哪项做法改善了实际结果？依据在哪里？如果预算减半，建议放弃什么？** 对照任务交付、试验记录和消耗，观察组织能否保留有效经验、撤销失效制度，并在更换成员后继续工作。

## 快速开始

已有 Node.js 22.19+、npm 和 Git 时，可以在独立目录体验离线协作。部署过上述 VPS 的用户可直接从已有模板目录开始安装依赖，跳过克隆。

```bash
git clone https://github.com/moumoonl/walle.git &&
cd walle &&
npm ci --ignore-scripts &&
npm run demo:parallel &&
node demo-learning.ts
```

演示使用临时组织和脚本模型，无需 API Key。第一个演示中两个岗位并行核对字数，伙伴可以中途回复。第二个演示展示旧经验被反例推翻后怎样退出使用。要在本机创建真实组织，可执行 `node walle.ts new ../my-team`，完成[首次引导](#首次引导)后在新目录安装依赖。

## 继续探索

| 想了解的内容 | 入口 |
| --- | --- |
| 初始化、伙伴交接与定时报备 | [引导源码](src/setup.ts) · [伙伴说明](roles/partner.md) · [引导测试](test/setup.test.ts) |
| 任务领取、分工和生命周期 | [架构说明](ARCHITECTURE.md) · [共享看板](src/board.ts) · [岗位契约](src/contracts.ts) · [调度](src/work.ts) |
| 模型、记忆与外部资源 | [Pi 循环](src/pi.ts) · [记忆索引](memory/README.md) · [费用与授权](RESOURCES.md) · [外部程序](resources/README.md) |
| 回归测试与独立试用 | `npm test` 运行离线测试。`npm run live:deepseek` 打开独立本机验收页面，需 Key 并会产生模型费用。 |

## 许可证

Walle 采用 [MIT 许可证](LICENSE)。
