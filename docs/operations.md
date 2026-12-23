# Walle 运维指南

[返回首页](../README.md) · [安装排错](#安装进度与中断) · [升级](#升级已有部署) · [余额](#查看-deepseek-账户) · [备份](#备份与恢复) · [常见问题](#常见问题)

使用一键安装时，在管理员的 SSH 终端里运行 `walle` 命令即可。需要自己管理安装路径和系统服务时，请参考[手动部署](manual-install.md)。

## 安装进度与中断

[首次安装](../README.md#vps-首次部署)的下载进度由 curl 显示。看到「正在检查 VPS 和已有安装」说明入口已经启动。脚本先尝试 GitHub 压缩包，失败时再尝试 Git 拉取。若入口无法下载，先试首页的 HTTP/1.1 重试命令，或[上传单文件安装包](#上传单文件安装包)。

首次安装按七个阶段报告进度。下方是关闭颜色时的输出示例。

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

Node.js 和 npm 会并行下载各候选源的样本进行测速，先用响应快的，失败后换源。Node.js 24.24.0 支持官方源、npmmirror 和清华镜像，按项目内固定的[官方校验值](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt)核验后解压。项目和飞书依赖在 npm 官方源与 [npmmirror](https://registry.npmmirror.com/) 之间选择，保留锁文件完整性校验。只对本次安装生效，不改系统软件源或全局 npm 设置。

**中断后**可以重新执行同一条命令。已安装的 Node.js、工作目录和 npm 缓存会保留，通过检查且锁文件未变的依赖可以复用。已完成安装但未配置时，直接运行 `walle config`。

## 上传单文件安装包

在能访问仓库的电脑上，进入已更新的 Walle 源码目录，运行以下命令。只打包当前 Git 提交中的文件，不包含本地工作目录的私有记忆或密钥。

```bash
bash deploy/bundle.sh > ../walle-vps.run
```

用 Tabby 的 SFTP 把生成的 `walle-vps.run` 上传到 VPS 当前目录，然后在 SSH 终端执行以下命令。

```bash
bash walle-vps.run
```

安装包会校验内置源码，跳过 GitHub 下载。请只使用自己生成或来自可信渠道的安装包。VPS 仍需能访问系统软件源、Node.js 和 npm 的至少一个可用下载源。已有旧版一键部署只补装飞书时用 `bash walle-vps.run channel`。

## 升级已有部署

一键部署过的 VPS 无需卸载。在终端退出旧向导或对话，确认没有正在执行的任务，再运行以下命令。只重复首次安装命令可能会跳过更新。

```bash
curl -4fL --progress-bar https://raw.githubusercontent.com/moumoonl/walle/main/install.sh | bash -s -- upgrade
```

如果服务正在运行，输入 `y` 允许短暂重启。升级会核对文件，备份将替换的代码到 `/home/walle/walle-backup.*/`，保留看板、记忆、密钥和预算。发现不认识的本地代码改动会停止覆盖。若实例已有自主运行版本或待确认发布，本次只更新母版源码，在运行实例里保留原有代码和恢复记录。请单独评估、合并和验证需要的更新。通过 Tabby 上传新安装包时可执行 `bash walle-vps.run upgrade`。

升级后运行 `walle status` 检查服务。换用专用账号时，运行 `walle config` 输入新 Key。再运行 `walle balance` 检查人民币余额。原先未启动的服务保持停止，执行 `walle chat` 可继续引导。

升级会保留旧版显式设置的限额。用 `walle status` 核对。若仍有人工 Token 日限，用 `walle limits` 输入 `off`，回车保留并发并确认。若有旧版每日请求次数限制，运行 `walle config`，回车保留 Key，确认移除旧次数和旧并发限制。

## 启停和暂停

| 操作 | 影响 |
| --- | --- |
| 在对话中输入 `/quit` | 退出对话，后台继续工作。向导中的 `/quit` 放弃本次填写。 |
| `walle pause`、`walle resume` | 暂停或恢复组织工作，保留提醒和计划。 |
| `walle stop`、`walle start` | 停止或启动本次工作服务，不改变开机自启。 |
| `sudo systemctl disable --now walle` | 停止工作服务并取消开机自启。 |
| `walle channel stop`、`walle channel start` | 独立停用或启用飞书服务和它的自启。 |

> [!WARNING]
> 直接使用底层命令 `node walle.ts stop` 会清空待处理提醒、排队事件和唤醒计划。维护 VPS 请用 `walle stop` 或 `sudo systemctl stop walle`。若已清空计划，恢复组织后需重新安排报备。

## 查看 DeepSeek 账户

为 Walle 使用独立的 DeepSeek 人民币账户。官方直连配置复用已有 Key，无需填写单价或另一套凭据。`walle balance` 或终端对话中的 `/balance` 会立即查询[账户余额](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/)，`walle status` 只读本地快照。`walle usage` 继续按岗位和请求统计 Token。

运行中的看门狗约每 10 分钟采样一次。首次查询建立基准，后续用总余额减少量估算消耗。近 7 个自然日累计至少 1 小时有效观测且有消耗后，才会估算还能运行几天。样本不足一天时波动可能很大。详见[人民币记账口径](../RESOURCES.md#人民币余额与消耗)。

专用账户中的人民币就是组织运行模型的资金。指挥官和伙伴会在工作上下文中看到资金摘要，所有岗位都可以在工作时调用只读工具 `check_balance` 查询最新余额。怎样安排任务、调整组织和使用资源由指挥官决定，余额变化不会自动改写你设定的预算。

### 余额耗尽后自动恢复

官方直连的余额耗尽、账户不可用或模型接口返回 [HTTP 402](https://api-docs.deepseek.com/zh-cn/quick_start/error_codes) 时，Walle 保留待办并暂停新的模型调用。保持后台服务运行，看门狗约每分钟复查。充值后也可用 `walle balance` 立即刷新。确认账户可用且人民币余额大于零后，系统通知指挥官一次，继续处理排队工作。查询失败不会解除等待。人工暂停、岗位停用和显式限额仍有效。

## 日常运维

一键安装后可直接用[管理员命令](cli.md#常用命令)。以下底层命令在 `walle` 用户的 `~/team` 内执行。涉及配置、额度和并发的查询要带同一个环境文件。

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

## 外部工具凭据

`walle credential set` 写入运行实例的 `.walle/credentials/`。目录权限为 0700，文件权限为 0600，使用本机所属用户可读的明文存储。相同系统账户运行的工具和允许自主修改的宿主代码仍需信任。工具只应使用所需权限的专用凭据。配置中的变量可以沿用旧环境，显式移除后不会回退使用该环境变量。

升级前的外部授权缺少配置指纹，需要重新核对并分配。更换外部命令、参数、变量清单或文件交换权限还需重新绑定凭据。用 `walle resources`、`walle credential list` 核实状态。若从备份恢复，请在启动前确认已撤销的凭据没有因还原旧文件而重新可用。

## 备份与恢复

每个实例的 `.walle-id` 与 `.walle/board.sqlite` 成对使用。已登记的实例丢失看板、看板行或误接另一实例数据时会拒绝继续。切勿删除标识来重建空库。请将隐藏文件、记忆及看板作为同一份数据备份。

先等待在途的外部操作完成。用管理员账号记录两个服务的状态，再停止正在运行的服务。下面的命令只会备份 `team` 目录，包含看板与任务档案、记忆、共享工作区及其历史、绑定信息、未发送的消息和恢复副本。**这份备份包含本地工具凭据**，应限制访问并加密保管。请独立保管目录外的 `walle.env` 和可选的 `feishu.env`。

```bash
systemctl is-active walle
systemctl is-active walle-channel
```

如果未安装飞书服务，可忽略对应的查询结果。已启用飞书时，先执行 `sudo systemctl stop walle-channel`。

```bash
sudo systemctl stop walle &&
sudo -u walle bash -c 'umask 077 && cd /home/walle && tar --exclude=team/node_modules --exclude=team/communication/node_modules -czf "team-$(date +%Y%m%d-%H%M%S).tar.gz" team'
```

确认归档成功。工作服务原先在运行才执行 `sudo systemctl start walle`，飞书服务原先在运行才执行 `sudo systemctl start walle-channel`。还原备份后，先安装通信依赖、核对绑定人和待发消息，再恢复通信。

把备份复制到受控的异机存储，独立保管密钥。恢复时先在空目录解包，核对文件归属，用 `walle` 用户在还原的 `team` 内执行 `npm ci --ignore-scripts`、`node walle.ts check local` 和 `node walle.ts direction`。确认旧实例已停止、历史回执与计划一致后，再让服务指向还原目录。

**手动更新模板**只会改变 `~/walle`。已运行的 `~/team` 是独立副本。更新现有组织前先备份，在副本上验证代码、依赖和旧数据兼容性，保留原有 `.walle-id`、`.walle/`、`memory/`、`workspace/` 与自定义资源。

工作区当前文件存放在 `workspace/`。变更记录和小文稿历史在 `.walle/workspace.sqlite`，移除的大文件和二进制原件默认按内容去重，存入 `.walle/workspace-files/`。请一起备份。显式使用 `archive:false` 移除文件只保留操作记录和已有的历史，可能无法恢复。绕过工作区工具直接改写文件也无法保证保留原件。

文件交付使用同一文件系统上的排他硬链接。请将工作区与 `.walle/` 放在支持硬链接的同一卷，给临时目录和工作区留出副本空间。磁盘占用见 `walle resources`。程序异常中断后若 `walle workspace history` 出现 `pending`，先用请求编号对照任务回执、账本和文件版本，核实是否已交付。`.walle/workspace-staging/` 存放尚未发布的临时文件，请勿在有在途请求时清理。

### 自主改版与维修工

默认由 `guard.mjs` 运行看门狗。普通 QuickJS 组织程序继续使用自身的回退机制。宿主改版和付费维修分开启用。VPS 用管理员编辑 `/home/walle/walle.env`，每项只保留一行，修改后仅重启原本运行的工作服务。

| 配置 | 作用 |
| --- | --- |
| `WALLE_SELF_EDIT=1` | 在 `guard.mjs --work` 启用宿主源码工具和自主发布。只建议在独立的测试环境启用 |
| `WALLE_REPAIR=1` | 同时启用自主发布后，全部可用版本均失败时允许维修工把局部源码送给所配模型，可能产生费用 |
| `WALLE_HEALTH_TIMEOUT_MS=180000` | 调度进度超时，默认三分钟。慢磁盘和长时间同步任务需要留出余量 |

**检查恢复**　运行 `walle logs`、`walle resources --json` 和 `walle ledger --json`。看板不可读时，查看 `/home/walle/team/.walle/rescue/state.json` 的 `events`。看到 `unavailable` 时先检查磁盘、Node、依赖、数据库和代码版本兼容性。保留原目录，避免清空数据库、重复外部操作或反复收费。修复基础环境后再启动。若要退出自主版本，先停服务，将 `WALLE_SELF_EDIT` 改回 0，再用安装目录原版启动并核对回执。

**余额与回执**　工作版本全部不可用时，常驻守护仍可在已启用维修且受额度阻挡时等待余额恢复。停机、暂停和禁用维修始终优先。未决外部委托不会自动重放。资源管理者核对外部记录后，可用 `close_unknown` 附理由标为结果未知，原计次保留。

**手动检查点**　先停止工作服务，以 walle 用户在 team 目录运行 `node guard.mjs checkpoint`。检查点取自安装源码，重复操作不会累计相同副本。自动发布、维修和检查点互斥。自动轮换只清理恢复目录中的代码包，不清理升级备份、记忆和账本。代码回退不会撤销账单、外部操作或数据变更。

**隔离范围**　自主代码仍能读取运行环境和凭据，外部程序具有部署账户权限。启动检查会执行候选模块。请在独立账户或容器中约束可访问文件、网络和支出，保留异机备份。[版本选择与维修流程](../ARCHITECTURE.md#宿主代码改版与恢复)

## 常见问题

| 现象 | 建议 |
| --- | --- |
| `walle` 命令不存在 | 确认安装进度已到 100%。若采用手动部署，请在工作目录用 Node 命令。 |
| 提示找不到组织记忆或目标目录已存在 | 检查 `pwd`。正式工作目录为 `/home/walle/team`。进入已有目录继续，避免重复运行 `new`。 |
| 创建组织时没有出现问答 | `--no-setup` 和非交互终端会跳过问答。用 `walle chat` 首次约定，手动部署用 `node --env-file="$HOME/walle.env" walle.ts setup`。 |
| 终端能用，服务反复失败 | 查 `walle logs`，核对 Node 路径、工作目录、文件归属和配置权限。修复后用 `sudo systemctl reset-failed walle` 和 `sudo systemctl restart walle`。 |
| 余额缺失或过期 | 查看最近采样时间，用 `walle balance` 刷新。首次采样只建立基线。 |
| 等待充值（`waiting_funds`） | 保持工作服务运行，充值后等待自动复查，或用 `walle balance` 立即刷新。 |
| 受限（`limited`） | 用 `walle resources` 检查请求、Token、费用和角色限制。所有岗位共用模型资金，伙伴没有独立保留额度。 |
| 失败（`failed`） | 先查 `walle board` 和 `walle ledger`，核对模型地址、鉴权、余额和工具支持。确认没有结果不明的外部操作后，用 `walle retry-work partner` 重排伙伴失败的提醒。 |
| 服务运行但没有报告 | 核对暂停状态、报备时间（UTC+8）和可用额度。空闲岗位会休眠。用 `walle reports` 看最近 10 份报告，`walle reports --json` 看完整列表。 |
| 飞书没有答复 | 先确认 `walle status` 和 `walle channel status` 两个服务都在运行，再查[飞书日志与绑定](feishu.md)。 |

括号中的英文状态码可在 `walle agents --json` 中查到。
