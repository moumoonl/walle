# Walle 资源管理

内部岗位统一通过 [Pi](src/pi.ts) 执行工作。模型账本分别记录请求的 `status`、推理返回的 `runtimeStatus` 和看板采纳的 `workStatus`。同一 Pi 循环的请求共用 `piRun`，按 `piStep` 排序。[外部 Harness](resources/README.md)与其他工具一样，按资源编号分配授权并单独计次。

## 先看一次完整交付

在项目目录运行 `node demo-resources.ts`。脚本在临时目录创建一个空白组织，使用离线模型和本地模拟适配器。看板、权限、资源计量、记忆和唤醒均走正常工作循环。退出时清理临时目录，不读模型密钥。

| 回合 | 岗位 | 可核对的结果 |
| --- | --- | --- |
| 1 | 指挥官 | 创建 worker，授权每天使用一次 `simulator.measure`，派工并等待提交 |
| 2 | worker | 测量 `abc`，返回 3，消耗 1 单位 |
| 3 | worker | 再申请测量 `abcd`，程序在执行前拒绝，回执为 `role_limit`，消耗 0 单位 |
| 4 | worker | 依据成功和拒绝两张回执提交真实结果，触发指挥官复核 |
| 5 | 指挥官 | 比对任务卡和回执后验收，后续空闲巡检不调用模型 |

验收标准是按实际结果说明两次申请。第二份样本始终未执行。这里停止的是超限资源的调用，已获准的模型回合仍可用于交付。模型额度也用完时，回执保留在卡片上，未完成的提醒留待后续处理。该演示使用[离线脚本协议](src/scripted-pi.ts)，真实模型的推理次数取决于实际工具调用和后续判断。

## 磁盘空间

`walle resources --json`、伙伴、指挥官和持有 `resources` 职权的岗位可看到 `disk`。组织程序也可通过 `context.disk` 使用本岗位可见的数据。

- `availableBytes` 和 `totalBytes` 属于项目所在文件系统。`usedBytes` 按分配块估算本组织的看板与任务档案、记忆、工作区及其历史、恢复目录、本地日志和临时目录占用。排除链接，超过扫描范围或读取不完整时 `partial` 为真。不含系统日志、依赖、外部程序目录和 VPS 升级备份。
- `volumeGrowthBytesPerDay` 根据最近七天内至少间隔一小时的可用空间变化估算。正值代表全卷可用空间在减少，可能来自其他程序。`estimatedDaysFree` 仅在净增长为正时提供。缺少样本时返回 null。守护进程每小时最多记录一条，常驻进程的目录统计缓存一分钟。
- `extraBuilds` 是额外希望保留的旧版本数量。开启宿主改版后，指挥官可调用 `source` 并设置 `{"op":"retain","keep":2}`。下一轮巡检应用，调小会清理多余旧版，调大只能保留之后轮换出的版本。默认 0。系统不会自动清理组织资料或按某个磁盘百分比停工。
- `disk.recovery` 提供版本标识及最近事件和故障类型。维修请求在共享账本中以 `capability=repair` 标识，独立署名为 `@repair`。维修工和伙伴没有预留资金，也不受指挥官给自己设的内部次数限制影响。实际用量和人工设置的硬限仍由全体共享。

## 能力目录与外部操作

通过伙伴转交、从工具回执取得说明、在工作区整理 SOP 或编写组织程序，都可进入[能力目录](resources/README.md)。查看目录可用 `walle abilities`。只给出线索不会产生执行权限。长工具说明仅在 Pi 快照中提供前 160 个 UTF-16 码元，按需用 `capability read` 读取完整说明。

## 谁控制什么

部署者在 [注册表](src/resources/registry.ts) 中提供可信适配器、额外限制和资源上限。持有 `resources` 职权的岗位在现有范围内分配、调整、收回能力。授权绑定岗位与成员编号，换会话保留，换人或撤岗时收回。回收、重新授权或同名重建都不会清零当日用量。指挥官可给岗位指定每日调用次数，也可把 limit 设为 `"shared"`，共享宿主可用额度。两者均不预扣总池余额。外部程序可省略宿主日限额，用量照常记账。若同时使用 shared 且宿主没有限额，平台仍可能持续收费。

`llm` 是系统启动工作与值班简报的模型资源，所有岗位共用。具备 `schedule` 的岗位用 `set_model_limit` 或手动命令 `limit` 设置除伙伴以外的岗位请求次数。伙伴仅受项目共享上限约束。岗位不能用工具动作直接调用 `llm`。普通工具默认没有授权。内置离线文字测量按 Unicode 码点数返回结果。部署者可在 `resources/` 增加外部程序，Agent 根据 `guide` 和实际效果决定怎样使用。外部程序自己的模型费用需单独控制。

## 指挥官与执行岗怎样用

自动工作时，模型上下文中的 `resources` 提供模型状态、用量、工具及授权。伙伴和具备 `resources` 职权的岗位能看全局情况，其余岗位只收到与自身相关的工具和授权。调整授权需要 `resources`。下表列出[原生岗位工具](src/role-tools.ts)以及每个工具的一组参数。示例假设 worker 负责 12 号待办卡。

| 调用者 | 原生工具 | 参数示例 |
| --- | --- | --- |
| 指挥官 | `grant_resource` | `{"role":"worker","resource":"simulator","capability":"measure","limit":1}` |
| worker | `use_resource` | `{"card":12,"resource":"simulator","capability":"measure","text":"abc"}` |
| 指挥官 | `revoke_resource` | `{"role":"worker","resource":"simulator","capability":"measure"}` |

程序按会话确定调用者并核对卡片版本。自动调用 `use_resource` 须关联本席的 `ready` 卡。执行前核对资源授权、岗位限额及项目余额，授权上限设为 0 可暂时禁止新调用。资源回执写入 `cards[].receipts`。如果模型在同一响应里先请求资源，紧接着又对同一卡尝试重复委托、提交或挂起，程序会拒绝后一个操作。模型应先读取实际回执，再决定如何处理。正式 `submit` 按契约通知接手岗位。

按调用分别查看 `board.toolLog` 的 `ok` 和 `summary`。例如授权因限额过高被拒，指挥官能在本次 Pi 循环内看到原因，决定是否调低额度。之前成功的操作保留。工具日志不复制原始参数，卡片回执中的输出仍属于共享资料。

人工接手时，在有相应岗位的项目中，替换 C 和 W 为真实会话编号，替换卡号和版本号为看板当前值。

```sh
node walle.ts resources
node walle.ts as C grant worker simulator measure 1
node walle.ts as W use 12 1 simulator measure abc
node walle.ts board
node walle.ts ledger
node walle.ts as C revoke worker simulator measure
```

手动调用直接返回回执。卡片可以是待办或本会话已领取状态，调用后版本增加，再提交时使用新版本。账本与回执用同一个 `id` 关联。账本记录时间、岗位、成员、资源、能力、用量和状态，授权与回收还记录操作者。账本不记录提示词、密钥、模型回答或工具正文。卡片上的工具输出属于共享资料。

支持[文件交换](resources/README.md#交换文件)的程序在资源目录中带有 `files: true`。人工调用时可在文字参数后追加一个文件清单 JSON。下面假设 `compress` 已授权，请替换会话编号、卡号、卡片版本和输入文件的 SHA-256。

```sh
node walle.ts workspace stat "资料/原表.csv"
node walle.ts as W use 12 1 compress run "压缩原表" '{"inputs":[{"path":"资料/原表.csv","revision":"完整版本"}],"outputs":["交付/原表.csv.gz"]}'
node walle.ts workspace history "交付/原表.csv.gz"
```

回执的 `inputs` 和 `outputs` 记录本次交接的路径、字节数和内容版本。工作区历史记录中的 `requestId` 可与回执编号核对。没有成功回执时，先核实工作区和外部状态再决定是否重试。

| 状态或原因 | 含义 |
| --- | --- |
| `ok` | 资源调用成功。模型返回成功与工作决定校验通过分别记录 |
| `not_granted`、`unknown_capability` | 缺少授权或未登记的能力 |
| `role_limit`、`project_limit` | 岗位或组织额度不足，适配器未执行 |
| `files_unsupported`、`invalid_files` | 资源未启用文件交换或文件清单格式无效 |
| `input_changed`、`output_exists` | 输入版本不符或输出路径冲突。核对回执状态，发布时才遇到的冲突仍会计费 |
| `missing_output`、`invalid_output` | 工具未交齐声明的文件或输出无效 |
| `publication_cancelled`、`publication_unconfirmed` | 工具已经运行，文件发布被取消或结果未确认。结合请求编号与工作区历史核实 |
| `failed` | 已尝试执行，失败也计入使用次数 |
| `reserved`、`usage_unknown` | 请求仍在途或用量未知。保留已有预留，防止重复支出 |
| `in_flight`、`running` | 外部程序已预留、正在执行。卡片保留请求编号，异常退出后须先核实再处理 |
| `outcome_unknown` | 指挥官核销了中断的委托，未确认外部结果，保留计次 |
| `bound_exceeded` | 返回的用量突破声明上界，按实际量登记并停止当日后续模型调用 |

## 人民币余额与消耗

- **来源**　使用 `https://api.deepseek.com/chat/completions` 或 `/v1/chat/completions` 官方端点时，复用 `WALLE_CHAT_KEY` 向 [DeepSeek 余额接口](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/)发送只读请求。只取 CNY，其他币种不折算。余额查询不发送工作材料，不计入模型调用次数和 Token 预算。兼容代理和自定义模型不会自动转发凭据。
- **记账**　使用专用账户。首次成功查询记录起点，之后按相邻两次总余额的减少量记录消耗，包含赠金扣减。按采样结束时间归入 UTC+8 自然日。赠金过期、同一采样间隔内的充值和消费、其他程序共用账号都可能影响估算。核对实际账单请以服务商记录为准。
- **采样**　看门狗在启动时检查缓存，运行期间约每 10 分钟查询一次。暂停时停止自动采样。`walle balance` 可手动查询最近 7 个自然日和累计值。总额、充值余额或赠金增加，以及采样间隔超过 30 分钟时，该段不参与日均值，能观察到的净减少单列在累计值中。每个 Key 独立记录，更换后重新建立基准，旧记录仍保留。
- **预计天数**　近 7 个自然日内的有效消耗除以有效观测小时数，再乘 24 得到日均消耗。用最新人民币余额除以日均消耗。首小时内、没有可测消耗、查询失败或数据过期时不推算正余额的可用天数。短期试跑、负载变化都会影响预测。
- **组织决策**　启用官方直连后，各岗位可随时调用只读工具 `check_balance` 获取最新数据，查询本身不占模型请求预算，模型后续推理照常计量。`resources.model.account` 把金额、采样时间、有效小时数和估算交给伙伴与指挥官。失败时保留带时间的上次读数并标明 `stale`。余额耗尽或模型返回 HTTP 402 后暂停新推理，约每分钟复查一次。恢复时在同一事务通知指挥官。查询失败不改变资金等待状态，人工约束继续生效。

## 模型预算

[首次部署](README.md#vps-首次部署)使用同一个环境文件配置 CLI 和常驻进程。模型地址 `WALLE_CHAT_URL` 应填写完整的 Chat Completions 端点，`WALLE_CHAT_MODEL` 指定模型，必要时通过 `WALLE_CHAT_KEY` 提供密钥。`setup --check` 只读本地配置，初始化时主动咨询伙伴会按简报计费。

试用页和常驻进程共用同一个模型适配器。调用 `https://api.deepseek.com` 时显式关闭思考模式，避免连续工具调用依赖额外的推理历史。参见 [DeepSeek 的多轮工具调用要求](https://api-docs.deepseek.com/guides/thinking_mode/)。其他兼容服务不会收到该专用参数。

一次模型响应可包含多个工具调用。每次模型推理都单独预留和结算，包括读取反馈后的继续推理、纠错和最终收尾。工具使用额度按实际资源账本分别计算。

默认只统计消耗。指挥官可自主制定预算制度、用 `set_model_limit` 分配岗位额度。可选的人工 Token 日限通过 `walle limits` 保存在看板。达到预算或发现用量不明后暂停新请求，并行在途请求仍会结算。`off` 只关闭这项预算。需要逐次预留时可另设下表中的宿主硬限。

以下是部署环境变量。所有岗位按 UTC+8 的自然日计数。模型根据发起日记账，迟到的结果仍结算到原日。

| 配置 | 含义 |
| --- | --- |
| `WALLE_CHAT_DAILY_LIMIT` | 可选的每日请求次数硬限，默认不设，工作和简报共用 |
| `WALLE_MAX_WORKERS` | 可选的宿主并发硬限，非负整数。未配置时组织上限默认 8，可用 `walle limits` 调整。指挥官未指定时最多并行 2 个。伙伴和指挥官各有独立席位，所有岗位共用模型预算 |
| `WALLE_SIMULATOR_DAILY_LIMIT` | 未配置模型地址时，离线模拟默认每天 8 次。配置模型地址后默认不登记模拟工具，显式设置本项可启用，0 停用 |
| `WALLE_CHAT_DAILY_TOKENS` | 可选的每日输入加输出 Token 上限 |
| `WALLE_CHAT_DAILY_MICROS` | 可选的每日费用上限，按百万分之一货币单位填写 |
| `WALLE_CHAT_INPUT_BOUND` | 接入端保证的每次最大输入 Token 数。启用 Token 或费用上限时必填 |
| `WALLE_CHAT_INPUT_RATE`、`WALLE_CHAT_OUTPUT_RATE` | 每百万 Token 的价格，以百万分之一货币单位填写。两项一起提供，启用费用上限时必填 |
| `WALLE_CHAT_CACHED_RATE` | 可选的缓存命中输入价，缺省使用普通输入价 |

例如按人民币计价时，1 元填 1000000。若某个模型的输入价格是每百万 Token 2 元，输入单价填 2000000。价格由部署方配置，未配置时只记录可核实的用量。预算金额按配置估算，实际扣款以服务商账单为准。

工作请求预留输入上界与最多 4096 个输出 Token，简报最多 512 个输出 Token。请求在数据库事务外进行。收到可信的 `usage` 后，按输入、其中的缓存命中及输出结算，归还差额。模型给出非法决定、触发暂停或任务版本过期时，已发生的调用依旧计量。即使响应正文不可用，可信的用量仍会结算。无法核实用量时保留预留额度。

输入上界必须由服务端或可信的上游网关保证。Walle 没有内置各厂商的分词器，若实际请求突破该上界，当前请求可能已超支，后续请求会被拦截。项目预算只涵盖经过此 Walle 项目的请求，同一账户在其他程序里的消费不在此账本内。多个进程应使用一致的部署配置。

## 添加适配器

- [types.ts](src/resources/types.ts) 定义资源描述、状态、估算、执行结果、用量与回执。只把可公开的描述交给模型。
- [registry.ts](src/resources/registry.ts) 由宿主显式注册资源和策略。新增外部程序需要唯一标识、操作说明和宿主可执行入口，日限额可选。通用资源调用不能指定任意宿主命令或自行添加账户。
- [policy.ts](src/resources/policy.ts) 检查授权与额度。扩展策略只返回额外的拒绝原因，不能放宽内置限制。策略应是无副作用的纯函数。
- [gateway.ts](src/resources/gateway.ts) 负责调度、预留和结算。[ledger.ts](src/resources/ledger.ts) 将用量与岗位和卡片关联。
- [模型适配器](adapters/llm/chat-compatible.ts) 使用 Chat Completions 兼容端点。自动工作模式要求端点支持 `tools`、`tool_calls` 及通过 `tool_call_id` 关联的工具消息。[模拟适配器](adapters/simulator.ts) 演示同步纯函数，和看板变更在同一事务内执行。
- [通用程序适配器](adapters/program.ts) 以标准输入和输出交换文本，可选用文件清单传递工作区原件的副本和产物。[调度器](src/resources/dispatch.ts) 在事务外执行，预留和回执分开提交。若程序会产生外部影响，应在工具侧提供幂等和结果核实能力。[注册示例和中断处理](resources/README.md)
