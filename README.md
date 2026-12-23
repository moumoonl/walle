# Walle

## 核心理念

Walle 是一个面向长期目标的多智能体自治框架，旨在解决传统 Agent 会话结束后经验丢失、协作关系固化、缺乏持续进化能力的问题。

人类只需明确长期目标、可用资源和现实边界，Agent 自主创造组织架构、分配职权、制定协作制度，并根据实际环境反馈不断调整自身。

其核心理念是让个体可以消亡、组织经验得以传承，使整个系统在有限的生产资源下，持续探索更高效的生存与发展方式。

> **生存是文明的第一需要。个体可以消亡，文明必须繁衍。**

[三步部署](#vps-首次部署) · [离线演示](#离线演示) · [常用命令](#常用命令) · [接入飞书](docs/feishu.md) · [升级](#升级已有部署) · [文档](#文档) · [MIT](LICENSE)

![Walle 岗位树。伙伴和指挥官空闲，两个动态岗位正在等待工具回执](docs/images/agents.png)

在这次[离线演示](demo-parallel.ts)里，你请 Walle 分别核对「青山」和「雨后彩虹」的字数。两个岗位并行等待工具返回时，你仍能问伙伴「现在有几个岗位正在核对？」指挥官逐项验收后，伙伴汇报合计 6 字。图中是这次演示的实际岗位状态，决策由脚本模拟。

## VPS 首次部署

准备一台有持久磁盘的 Ubuntu 或 Debian VPS，使用 Bash、systemd 和 apt，支持 x86-64 或 ARM64。用 root 或有 sudo 权限的账号登录 SSH。使用远程模型时无需 GPU，也无需开放新的公网端口。

**1. 安装环境**　下面的命令会下载并执行 `main` 分支的[安装脚本](https://github.com/moumoonl/walle/blob/main/install.sh)，使用管理员权限安装依赖、创建独立用户并注册服务。安装完成时后台尚未启动。

```bash
curl -4fL --progress-bar https://raw.githubusercontent.com/moumoonl/walle/main/install.sh | bash
```

<details>
<summary>下载卡住或入口报错</summary>

按 `Ctrl+C` 退出，尝试下面的命令。它会把入口写到当前目录的 `walle-install.sh`，下载成功后才执行。

```bash
curl -4fL --http1.1 --connect-timeout 8 --max-time 35 --retry 2 -o walle-install.sh https://raw.githubusercontent.com/moumoonl/walle/main/install.sh && bash walle-install.sh
```

仍无法访问 GitHub 时，可从本机[打包并上传](docs/operations.md#上传单文件安装包)。

</details>

**2. 配置模型**　在 VPS 执行 `walle config`，在隐藏输入框粘贴 DeepSeek API Key。Walle 会用新密钥查询模型列表。请勿把密钥写进目标或聊天内容。

**3. 约定目标并启动**　执行 `walle chat`，依次填写长期目标、可用资源、反馈来源、硬边界、岗位并发和每日报备。输入 `/back` 回到上一题，核对页输入编号修改。第一次输入 `y` 保存约定，第二次输入 `y` 启动后台并开启自启。

> [!IMPORTANT]
> 默认没有每日 Token 或请求次数上限，后台可能用完账户余额。想先设限，可在启动确认时回车，运行 `walle limits` 后再用 `walle chat` 启动。普通填表不调用模型。咨询伙伴或启动工作后，目标、反馈和相关材料可能发给模型并产生费用。

启动后可以直接问伙伴「你准备先验证哪个假设？需要我提供什么反馈？」输入 `/quit` 离开对话后，用 `walle status` 确认后台仍在运行，`walle reports` 核对答复。断开 SSH 不会停止后台工作。

[首次引导图解](docs/cli.md#首次约定) · [手动部署](docs/manual-install.md) · [常见问题](docs/operations.md#常见问题)

## 常用命令

一键部署后可在 VPS 任意目录运行。直接输入 `walle help` 查看命令，在对话中输入 `/help` 查看快捷操作。

| 想做什么 | 命令 |
| --- | --- |
| 和伙伴交流，查看或修改长期约定 | `walle chat` · `walle direction` · `walle setup` |
| 看运行状态、岗位和共享看板 | `walle status` · `walle agents` · `walle board` |
| 看汇报、试验和制度 | `walle reports` · `walle learning` |
| 联网查余额，核对用量和账本 | `walle balance` · `walle usage` · `walle ledger` |
| 查看资源，调整并发和可选的 Token 上限 | `walle resources` · `walle limits` |
| 暂停或恢复组织工作 | `walle pause` · `walle resume` |
| 停止或启动后台，查看日志 | `walle stop` · `walle start` · `walle logs` |
| 接入飞书或查看连接状态 | `walle channel setup` · `walle channel status` |

查询命令加 `--json` 可供程序读取，例如 `walle board --json`。终端只展示最近 10 份报告，`walle reports --json` 可读取完整报告列表。[终端与 JSON 接口](docs/cli.md)

## 组织如何运作

Walle 把有限的时间、资金和工具交给组织调度。长期目标可以是持续交付有人愿意付费的成果，再把回报投入下一轮工作。哪些结果有价值、哪些风险可以承担，由你判断。

**伙伴**负责与你讨论、提出异议并汇报。**指挥官**决定要不要增设岗位、委托哪些职权、投入多少资源。只有这两个岗位常设。

```mermaid
flowchart TD
    H["人 · 目标、授权与反馈"] <--> P["伙伴 · 讨论和汇报"]
    P <--> C["指挥官 · 分工、授权和验收"]
    C -->|按需创建| A["动态岗位 · 各自运行 Pi 会话"]
    P <--> B[("共享看板 · 任务、交付与回执")]
    C <--> B
    A <--> B
    B -->|时间、事件或交付| W["看门狗"]
    W -->|唤醒相关岗位| S["新会话接手"]
    S -->|读取与更新| M[("长期记忆 · 经验、制度和岗位手册")]
    M -->|指导下一轮工作| C
```

每次唤醒，岗位先读取目标、待办和记忆摘要，再按需查阅原文。会话结束后，接任者可以从看板和岗位手册继续。外部工具需要[注册和授权](resources/README.md)，在聊天里描述一种资源不会授予访问权限。

### 怎样判断组织在进步

例如，你希望新用户能独立完成安装。第一周三人试用，一人独立完成，两人需要帮助。你把卡住的位置交给伙伴，让组织提出一次小改动，并说清下次要观察什么。

> 第二周三个人都找到了安装目录，但两个人卡在权限提示，仍然只有一人独立完成。请对照两轮记录，判断什么值得保留、什么需要重试。如果预算减半，你会先放弃哪项工作？

两轮的独立安装成功率都是三分之一。下一轮可以单独验证权限提示是否影响完成率。用 `walle board` 看交付，`walle learning` 看经验和制度是否随证据调整，`walle usage` 看为此投入了多少资源。验证方法和复盘时间由组织决定。

## 离线演示

本机准备 Git、Node.js 22.19+ 和 npm。安装依赖后，演示使用临时组织和脚本模型，无需 API Key。

```bash
git clone https://github.com/moumoonl/walle.git &&
cd walle &&
npm ci --ignore-scripts &&
npm run demo:parallel &&
node demo-learning.ts
```

第一段演示对应首页的岗位截图。第二段演示展示指挥官怎样根据回执试行一种做法、采纳经验，再根据反例撤销制度。运行 `npm test` 可执行离线回归测试。

## 升级已有部署

一键部署过的 VPS 无需卸载。先退出旧向导，确认没有在途任务，再运行升级命令。

```bash
curl -4fL --progress-bar https://raw.githubusercontent.com/moumoonl/walle/main/install.sh | bash -s -- upgrade
```

正在运行的服务需要确认短暂重启。升级会保留原有配置、看板和记忆，原先停止的服务保持停止。完成后运行 `walle status` 检查。[升级、备份与恢复](docs/operations.md#升级已有部署)

## 文档

| 我想了解 | 入口 |
| --- | --- |
| 首次约定、伙伴对话和程序调用 | [终端指南](docs/cli.md) · [飞书私聊与主动汇报](docs/feishu.md) |
| 部署、余额恢复、备份与排错 | [手动部署](docs/manual-install.md) · [运维指南](docs/operations.md) |
| 岗位、调度和组织如何学习 | [共同原则](AGENTS.md) · [运行架构](ARCHITECTURE.md) · [记忆索引](memory/README.md) |
| 费用、额度和工具授权 | [资源管理](RESOURCES.md) · [外部程序接入](resources/README.md) |

## 许可证

Walle 采用 [MIT 许可证](LICENSE)。
