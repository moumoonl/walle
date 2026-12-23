import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { charter } from '../survival/foundation.mjs'

// 仅复制发行清单内的文件，禁止遍历用户工作目录生成新实例。
export const runtimeFiles = [
  '.gitignore', 'AGENTS.md', 'LICENSE',
  'README.md', 'adapters/llm/chat-compatible.ts', 'adapters/llm/deepseek-balance.ts',
  'adapters/program.ts', 'adapters/simulator.ts', 'communication/configure.sh',
  'communication/feishu.ts', 'communication/gateway.ts', 'communication/main.ts',
  'communication/package-lock.json', 'communication/package.json', 'deploy/downloads.sh',
  'deploy/terminal.sh', 'guard.mjs', 'memory/README.md',
  'notion.md', 'package-lock.json', 'package.json',
  'resources/README.md', 'roles/commander.md', 'roles/member.md',
  'roles/partner.md', 'src/board.ts', 'src/briefing.ts',
  'src/communication.ts', 'src/context-usage.ts', 'src/context.ts',
  'src/contracts.ts', 'src/decision.ts', 'src/delivery.ts',
  'src/events.ts', 'src/file-exchange.ts', 'src/history.ts', 'src/identity.ts',
  'src/incidents.ts', 'src/information.ts', 'src/instance.ts',
  'src/learning.ts', 'src/limits.ts', 'src/memory.ts',
  'src/native-work.ts', 'src/notes.ts', 'src/parallel.ts',
  'src/capabilities.ts', 'src/credentials.ts', 'src/program-config.ts',
  'src/panels.ts', 'src/task-archive.ts', 'src/workspace.ts',
  'src/pi.ts', 'src/programs.ts', 'src/resources/balance.ts',
  'src/resources/budget.ts', 'src/resources/disk.ts', 'src/resources/dispatch.ts',
  'src/resources/gateway.ts', 'src/resources/ledger.ts', 'src/resources/meter.ts',
  'src/resources/policy.ts', 'src/resources/registry.ts', 'src/resources/types.ts',
  'src/role-tools.ts', 'src/scheduler.ts', 'src/scripted-pi.ts',
  'src/setup.ts', 'src/source.ts', 'src/store.ts',
  'src/sweep.ts', 'src/terminal.ts', 'src/timing.ts',
  'src/views.ts', 'src/wake.ts', 'src/work.ts',
  'survival/bridge.mjs', 'survival/child.mjs', 'survival/foundation.mjs',
  'survival/repair.mjs', 'survival/runtime.mjs', 'survival/vault.mjs',
  'walle.ts', 'watchdog.ts',
]

const intro = [
  '# Walle 运行实例', charter,
  '使用 Node.js 24。先执行 `npm ci --ignore-scripts`、`node walle.ts setup`，用 `node walle.ts --help` 查看命令。配置好模型后用 `npm start` 启动，另开终端用 `node walle.ts chat` 对话。',
  '使用 node walle.ts abilities 查看组织能力，用 node walle.ts credential list 核对凭据状态。请单独备份 .walle-id、.walle/、workspace/、memory/、资源和密钥。.walle/credentials/ 含敏感数据，勿提交到公开仓库。代码回退不会还原数据。开发、演练和创建派生项目请使用母版。'
].join('\n\n')+'\n'

export function copyInstance(home:string,dest:string,development:boolean) {
  if (existsSync(dest)) throw Error('目标已存在，请选用新目录。')
  const origin=realpathSync(home)
  function source(name:string) {
    if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(name) || name.split('/').some(p=>p==='..' || p==='.')) throw Error('无效的模板路径。')
    const path=join(origin,name)
    if (!lstatSync(path,{throwIfNoEntry:false})?.isFile() || realpathSync(path)!==path) throw Error('缺少普通模板文件 '+name)
    return path
  }
  const files=[...runtimeFiles]
  if (development) {
    if (!existsSync(join(home,'deploy/development.json'))) throw Error('开发副本请从母版创建。')
    files.push(...JSON.parse(readFileSync(source('deploy/development.json'),'utf8')))
  }
  const inputs=files.map(source)
  mkdirSync(dest,{mode:0o700})
  mkdirSync(join(dest,'workspace'),{mode:0o700})
  for (const [index,name] of files.entries()) {
    const target=join(dest,name)
    mkdirSync(dirname(target),{recursive:true})
    if (!development && name==='package.json') {
      const pkg=JSON.parse(readFileSync(inputs[index],'utf8'))
      delete pkg.repository
      pkg.scripts={start:'node guard.mjs --work',check:'node walle.ts check local'}
      writeFileSync(target,JSON.stringify(pkg,null,2)+'\n')
    } else if (!development && name==='README.md') writeFileSync(target,intro)
    else copyFileSync(inputs[index],target)
  }
}
