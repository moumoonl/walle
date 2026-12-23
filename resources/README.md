# 给组织提供新能力

可以在聊天里将操作手册、用途和线索交给伙伴。长文可以先放到实例的 `workspace/`，告诉伙伴相对路径。组织可按需从已有工具的回执取得资料，也可以用 `program` 编写自己的 JavaScript 纯工具。外部链接作为线索记录，获取远端资料需要已获授权的接入方式。

## 能力目录

使用 `node walle.ts abilities` 查看目录。内部岗位用 `load_tools` 加载“能力”组。下表列出相互独立的 `capability` 参数示例，卡号、回执 ID、资源名和版本以自己的实例为准。

| 操作 | 示例 |
| --- | --- |
| 伙伴转交人的原始任务卡，通知指挥官 | `{"op":"offer","id":"校对方法","card":12}` |
| 成员从任务实际回执中取得说明 | `{"op":"offer","id":"数据格式","card":15,"receipt":"实际回执ID"}` |
| 直接登记工作区文稿 | `{"op":"register","id":"复核","path":"资料/复核.md"}` |
| 核对外部工具的完整用法 | `{"op":"read","id":"resource:byte-count"}` |
| 用一次实测补充判断 | `{"op":"note","id":"校对方法","version":1,"reason":"第二个样本仍需复核"}` |
| 将既有线索与已接入的工具关联 | `{"op":"register","id":"校对方法","version":2,"resource":"byte-count"}` |
| 登记已用 program 创建的纯工具 | `{"op":"register","id":"统计","program":"count-lines"}` |
| 停用能力 | `{"op":"retire","id":"统计","version":1,"reason":"已有更适合的方法"}` |

可以直接登记或先试用，没有固定的审核步骤。修改已有记录需携带最新 version，`history` 可查原始版本与变更理由。工作区文稿登记为快照，可用 revision 校验读取时的文件版本。后续修订可重新登记。纯工具和外部资源自动出现在目录里，分别以 `program:名称`、`resource:资源ID` 查阅。已有记录可通过 register 重新启用。登记不会给任何岗位自动授予外部账号权限。

## 接入可信的外部程序

每个子目录代表一个可用资源。部署者决定允许启动哪些程序和总额度。指挥官从目录说明判断是否值得委托、交给谁、给多少额度。获授权的成员自行阅读说明、组织输入、核验结果和积累经验。外部程序没有组织席位，Walle 不会自动传递看板、成员笔记或会话编号。

## 最小示例

如果本机有 `/usr/bin/wc`，可在项目内新建 `resources/byte-count/`，放入以下两个普通文件。目录和配置文件均不使用链接。

**`resource.json` 由 Walle 读取**

```json
{
  "name": "文本字节计数",
  "command": "/usr/bin/wc",
  "args": ["-c"],
  "dailyLimit": 5,
  "timeoutMs": 5000,
  "env": []
}
```

**`RESOURCE.md` 供 Agent 阅读**

```md
计算一段文本的 UTF-8 字节数。只传需要测量的原文，不加引号、说明或额外换行。
返回十进制整数，忽略首尾空白。例如 abc 返回 3，汉字和字节数量可能不同。
程序本地运行，无需联网。结果可用已知样本交叉核对。
```

在实例根目录执行 `node walle.ts resources` 确认资源为 `ready`。工作巡检会刷新资源目录，修改配置后可通过伙伴提醒组织核对。开启宿主自修改且工作进程启动时没有任何外部工具目录时，首次新增程序需要重启工作服务以取得子进程权限。新模板只复制本说明，不带本地注册信息。

## 凭据与授权

工具需要一个专用凭据时，在配置的 `env` 数组列出变量名，如 `["SERVICE_TOKEN"]`。在实例终端执行下列命令，其中 service 替换为实际资源 ID。

```sh
node walle.ts credential set service SERVICE_TOKEN
node walle.ts credential list
node walle.ts abilities read resource:service
```

按提示粘贴凭据，不在参数、聊天、文稿或配置中写明文值。再次 set 可轮换，`node walle.ts credential remove service SERVICE_TOKEN` 可移除。凭据按资源 ID 和变量名独立存储在 `.walle/credentials/`，文件权限为 0600，本机明文。移除会同时阻止旧环境变量回退，已发出的操作不会被撤回。工具回显凭据原文会被拦截，不能依赖它处理所有可能的编码、泄漏或恶意程序。只有可信程序可以接触凭据。

命令、参数、环境变量清单或文件交换开关发生变化时需重新绑定本地凭据。配置和说明变化会使旧的执行授权失效。已主动登记的能力需再次 register，再给相关岗位授权。程序会在启动前复核配置，不会校验宿主可执行文件和脚本的实际内容。请在更换工具实现时同步更新说明。

| 参与者 | Pi 原生工具与参数 |
| --- | --- |
| 指挥官给已有岗位分配两次日额度 | `grant_resource` `{"role":"worker","resource":"byte-count","capability":"run","limit":2}` |
| 成员为自己的 12 号待办请求一次测量 | `use_resource` `{"card":12,"resource":"byte-count","capability":"run","text":"abc"}` |
| 成员核对回执后在下一回合交付 | `submit` `{"card":12,"text":"实测 3 字节，与预期一致。"}` |
| 指挥官按需收回授权 | `revoke_resource` `{"role":"worker","resource":"byte-count","capability":"run"}` |

每个动作使用实际岗位、卡号与资源名。外部委托要等实际回执返回后再交付。权限、用量和回执的检查方式见[资源管理](../RESOURCES.md)。`npm run demo` 在临时项目动态注册一个求和程序，可直接看完整流程。

## 交换文件

表格、图片、音视频和其他大文件保存在实例的 `workspace/`。组织自己决定目录、文件名、处理方法和交接对象。外部工具默认只接收文字。以下示例用 Node.js 流式压缩任意文件。

在实例的 `resources/compress/` 目录创建三个文件。

**`resource.json`**　将命令替换为 `node -p process.execPath` 的输出，参数替换为下方脚本的绝对路径。

```json
{
  "name": "压缩文件",
  "command": "/usr/bin/node",
  "args": ["/opt/team/resources/compress/gzip.mjs"],
  "files": true
}
```

**`RESOURCE.md`**　写明「提供一份输入和一个新输出路径，以 gzip 压缩原始文件，输出名建议以 .gz 结尾」。

**`gzip.mjs`**　工具从环境变量 `WALLE_FILES` 读取本次清单，按其中的 `file` 访问临时工作目录中的文件。

```js
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'

process.stdin.resume()
const { inputs, outputs } = JSON.parse(process.env.WALLE_FILES)
if (inputs.length !== 1 || outputs.length !== 1) process.exit(1)
await pipeline(createReadStream(inputs[0].file), createGzip(), createWriteStream(outputs[0].file))
console.log('压缩完成')
```

假设工作区已有 `资料/原表.csv`。获授权的岗位先用 `workspace` 的 `{"op":"stat","path":"资料/原表.csv"}` 取得完整版本，再用 `use_resource` 发起委托。将示例中的卡号和版本换成实际值。

```json
{
  "card": 12, "resource": "compress", "capability": "run", "text": "压缩原表",
  "inputs": [{"path": "资料/原表.csv", "revision": "此处填完整的 SHA-256"}],
  "outputs": ["交付/原表.csv.gz"]
}
```

- `inputs`、`outputs` 均可省略，可一次传多份。文件清单序列化后最多 8192 个 UTF-16 码元，文件内容不计入文字上限。路径相对工作区，不允许链接、绝对路径或 `..`。
- Walle 校验输入版本并提供副本。工具收到的每个输入含 `path`、`revision`、`bytes`、`file`，输出含 `path`、`file`。`path` 供识别来源和目的地，实际读写使用 `file`。输出的临时父目录已经创建。
- 程序成功退出后，Walle 核对声明的输出，发布到工作区的新路径。已有文件不会被覆盖。下一岗可以从回执 `outputs` 取 `path` 和 `revision` 继续处理。回执只带文件元数据和简短的标准输出，文件正文按需读取。
- 临时副本、产物和历史原件都会占用磁盘，处理大文件前可用 `walle resources` 查看可用空间。只运行可信程序。临时目录不能限制同一系统账户对其他文件或网络的访问。

## 如何接入其他 Harness

- 目录名即资源 ID，使用小写字母开头的 1 至 64 位小写字母、数字、点、下划线或连字符。避开已有资源名与对象原型属性名。`name` 和可执行文件绝对路径 `command` 必填。`dailyLimit` 是可选的非负整数，0 时停用，省略时不另设宿主日限。指挥官可选择岗位限额或 `limit: "shared"` 沿用共享额度。
- 选择程序的非交互模式。`args` 固定启动参数，默认空数组。Walle 直接启动程序，把 Agent 选定的文字按 UTF-8 写入标准输入，随后关闭输入，不自动加换行。程序以退出码 0 结束并将简短结果写到标准输出。有声明的输出文件时标准输出可以为空。标准错误不回传。说明、文字输入和文字输出各限 8192 个 UTF-16 码元。默认超时 120000 毫秒。
- 各工具的任务表达、输入格式、限制和验收方法写进 `RESOURCE.md`，可给出小样本。模型看到的是资源目录与说明。仅接受交互操作或使用专有协议的工具，需要部署者提供一个支持上述文字或文件交换的启动程序。Walle 核心不解析厂商协议。
- `env` 只填需要传递的环境变量名，缺失时该资源不可用。不在配置或说明中写密钥。程序使用临时工作目录、临时用户目录和精简环境，不能透传 `WALLE_*`。模型无法指定可执行文件、启动参数或环境变量。
- **只注册可信程序。** 临时目录不提供操作系统级隔离，程序仍可能读写同一账户的其他文件或访问网络。外部工具的模型费用、账户权限和实际业务影响需在工具侧约束。Walle 只计委托尝试次数。回执进入共享看板，可能随后续上下文发给内部模型。

## 中断与核实

Walle 在执行前保存请求编号，锁定对应卡片，执行期间释放数据库写锁。暂停、撤权或降额导致启动前被拒不扣次数。已启动后失败或超时仍计一次，不能据此认定外部操作没有发生。

异常退出后，先从 `node walle.ts ledger` 与 `node walle.ts board` 对照 `reserved` 记录和 `pendingResource`。未决委托不会自动重发。指挥官核实外部情况、确认原执行进程已结束后，可用 `node walle.ts as C close-unknown 请求编号` 核销，C 替换为指挥官的人工会话编号。回执保留 `outcome_unknown` 和已占用次数。是否另行发起委托由组织依据核实结果判断。
