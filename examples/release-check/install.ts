import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const checks = {
  regression: {
    name: '全量离线回归',
    guide: '在临时空白模板上运行全部离线测试，返回用例统计、耗时和较慢项编号。输入简短目的即可，如“执行全量回归”。每次 run 耗用一次额度。请核对 JSON 的 status、失败和跳过数，调用成功本身不代表测试通过。',
  },
  rehearsal: {
    name: '首次试用演练',
    guide: '独立生成空白模板，检查打包清单、初始记忆与项目隔离，运行并行演示，返回实测 JSON。输入简短目的即可，如“验证首次试用”。每次 run 耗用一次额度。复用已安装依赖并使用脚本模型，不验证联网安装和真实模型效果。',
  },
}

// 仅向新建试验目录注册固定检查程序。说明和模型输入均不会变成命令行参数。
export function installChecks(root: string) {
  const project = resolve(root)
  const base = join(project, 'resources')
  if (!lstatSync(base).isDirectory()) throw Error('需要新模板中的本地资源目录。')
  for (const [id, { name, guide }] of Object.entries(checks)) {
    const folder = join(base, id)
    mkdirSync(folder)
    writeFileSync(join(folder, 'resource.json'), JSON.stringify({
      name, command: process.execPath, args: [join(import.meta.dirname, 'check.ts'), project, id],
      dailyLimit: 2, timeoutMs: 120_000,
    }, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(join(folder, 'RESOURCE.md'), guide + '\n', { flag: 'wx' })
  }
}
