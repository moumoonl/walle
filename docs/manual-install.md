# 手动部署 Walle

[返回首页](../README.md) · [一键部署](../README.md#vps-首次部署) · [日常运维](operations.md) · [飞书接入](feishu.md#手动部署时单独启用通信)

本指南适合需要自行选择模型、安装路径或 systemd 配置的用户。如果你已运行一键安装脚本，请直接使用[管理命令](cli.md#常用命令)，无需重复创建用户、工作目录或服务。手动部署不会自动安装全局 `walle` 命令。

下面以一台全新的 **Ubuntu Server 24.04 LTS、Bash、systemd、x86-64 或 ARM64** 主机为例。通过 SSH 登录有 `sudo` 权限的管理员账号。已登录 root 时可省略 `sudo`，切换用户用 `su - walle`。命令按小节执行，遇到交互提示先完成当前步骤。

| 开始前准备 | 最少需要什么 |
| --- | --- |
| 运行环境 | 持久磁盘和出站 HTTPS，能访问 GitHub、Node.js、npm 和模型 API。远程模型模式无需 GPU、独立数据库或新增公网监听端口。 |
| 生产资源 | 一个支持原生工具调用的 Chat Completions 接口、可用额度及必要的 API Key。下文以 DeepSeek 为例。 |
| 长期任务 | 一个想持续改善的结果、一条可核实的现状、一种能获得真实反馈的途径，以及不能越过的边界。 |

**部署完成的标志**是能在同一工作目录看到保存的方向，收到伙伴对一条反馈的答复，并在退出 SSH 后由系统服务继续值守。只想先看多岗位协作，可以跳到[离线体验](../README.md#离线演示)。

## 1. 创建独立运行用户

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

## 2. 安装 Node.js 和 npm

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

## 3. 创建工作目录并安装依赖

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

## 4. 配置模型和资源上限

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

应能看到本地 Pi 依赖、模型地址与名称已配置、密钥已设置、Token 用量和并发上限。此时“待约定”符合预期。`--check` 不发出模型请求，可手动执行 `node --env-file="$HOME/walle.env" walle.ts balance` 查询余额，模型工具调用要到试跑时才能验证。Walle 不会自行读取这个文件，手工运行与后台服务均通过 [Node 的 `--env-file` 参数](https://nodejs.org/api/cli.html#--env-filefile) 加载。终端里已导出的同名变量优先。

- **接口**使用完整的 [DeepSeek Chat Completions 地址和模型名](https://api-docs.deepseek.com/)。Walle 调用 DeepSeek 官方接口时显式关闭[思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)，以便连续调用工具。其他兼容端点使用其自身默认设置。
- **额度**按 UTC+8 自然日计算。示例未设每日请求次数限制。需要额外的人工限制时，可用 `node --env-file="$HOME/walle.env" walle.ts limits` 设置每日 Token 预算和动态岗位并发上限。单项任务可能多次请求，次数不能折算成固定金额。请在服务商侧控制支出，按需配置 [Token、费用和工具额度](../RESOURCES.md#模型预算)。
- **权限**初始仅有内置模拟工具和已配置的模型。描述一种资源不会接通它。真实业务程序需要[单独注册与授权](../resources/README.md)。宿主源码自修改保持关闭。

## 5. 和伙伴约定长期方向

```bash
node --env-file="$HOME/walle.env" walle.ts setup
```

### 首次引导

这里运行的是九项完整设置，和一键部署后 `walle chat` 的[六步首次约定](cli.md#首次约定)有所区别。下面按实际提问顺序，用“帮助新人独立完成配置”演示怎样回答。所有示例数据都可以替换。初次填写必须明确**长期目标**，其他项可以按回车沿用当前值。明确边界可在了解任务后补充，文字要求由 Agent 遵守，不会自动配置工具权限。

| 顺序 | 伙伴想了解什么 | 示例回答 |
| --- | --- | --- |
| 1 | 长期目标 | 让第一次接触项目的人能独立完成安装并跑通任务。 |
| 2 | 价值判断 | 关注独立完成率、耗时和求助次数。上次三人中有两人需要帮助。 |
| 3 | 可用资源 | 我可以提供安装指南节选、匿名试用记录和有限的模型额度。 |
| 4 | 反馈来源 | 每周由我把新人实际卡住的步骤和试用结果交给伙伴。 |
| 5 | 环境管理 | 只在独立工作目录试验。依赖安装、备份和系统升级由我负责。 |
| 6 | 明确边界 | 禁止对外发布、接触真实客户账号或新增付费服务。 |
| 7 | 风险取舍 | 可能覆盖已有数据时先暂停相关操作，告诉我风险和恢复办法。 |
| 8 | 汇报重点 | 说明本周有哪些实测变化、反例、消耗，以及哪些取舍需要我判断。 |
| 9 | 每日汇报时间 | `18:30`，或输入 `off` 关闭引导创建的每日提醒。 |

**想和伙伴讨论时**，在引导题中输入 `?` 或 `? 怎样用现有材料验证这个目标`。每次咨询向模型发送伙伴说明、目标、价值判断、资源用量、工具 ID 和本题问题，使用一次共享请求。看完建议后自己填写答案。普通填写免费，咨询产生的用量在取消设置后仍会保留。

**核对后输入 `y` 或“确认”**。新约定与报备计划一起保存，伙伴收到待处理提醒。输入 `/quit` 或在最后一步直接回车会放弃本次修改。重新运行 `setup` 可以沿用旧值，重复保存相同内容不会再发一次提醒。

```bash
node walle.ts direction
node --env-file="$HOME/walle.env" walle.ts setup --check
```

核对方向和报备时间。时间固定为 **UTC+8**，与 VPS 本地时区无关。到点后看门狗唤醒伙伴，伙伴使用模型生成本地报告。停机错过多天会合并为一次提醒。已绑定的[飞书私聊](feishu.md)会收到伙伴主动发布的报告。

> [!IMPORTANT]
> 方向和环境约定会进入组织共享上下文。真实工作时，模型还会收到相关看板内容、成员记忆和工具结果。请提前确认材料可发送给所选服务商。资金、文件访问和外部操作的强制限制需要在服务商、操作系统和工具权限中落实。

## 6. 试跑一次并验证答复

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

1. 在终端巡检摘要中核对请求数、失败数和待处理的错误。需要原始字段时，试跑命令可加 `--json`，请勿为切换显示格式重复执行付费任务。
2. 用 `reports` 核对伙伴是否回应了刚才的问题，用 `node walle.ts board` 查看任务、交接和待处理提醒。
3. 用 `usage` 核对各岗位的消耗。仍有排队工作时先看 `agents` 和 `node --env-file="$HOME/walle.env" walle.ts resources`，确认有可用额度再决定是否继续。

尚未收到答复时请先看[常见问题](operations.md#常见问题)，不要反复提交同一条消息。只有伙伴和指挥官也可能正常完成这项工作，组织按需增设岗位。

## 7. 交给 systemd 常驻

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

## 8. 重新登录后与伙伴交流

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

`--wait` 最多等待这张反馈卡 90 秒。终端会显示答复或待处理状态。需要程序读取时给命令加 `--json`，`answered` 表示已答复，`pending` 表示仍在等待，可以稍后查看 `reports`。至此，后续工作可以通过反馈、交付和定时提醒继续推进。
