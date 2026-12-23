import { runtimeFiles } from '../src/instance.ts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// 以 walle 用户运行。只更新一键部署中已知版本的文件，永不复制用户目录或数据目录。
const home = resolve(process.env.HOME)
const team = join(home, 'team')
const release = dirname(import.meta.dirname)
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const stat = file => lstatSync(file, { throwIfNoEntry: false })
const changes = []
const rescue=join(team,'.walle/rescue')
const state=join(rescue,'state.json')
const record=existsSync(state) ? JSON.parse(readFileSync(state,'utf8')) : {}
const independent=!!(record.active || record.pending || existsSync(join(rescue,'active')))
if (independent) console.log('实例已有自主版本或在途发布。本次仅更新母版，实例版本和数据保持不变。')
for (const line of readFileSync(join(release, 'deploy/upgrade-base.sha256'), 'utf8').trim().split('\n')) {
  const [name, ...accepted] = line.split(' ')
  const source = join(release, name)
  const next = digest(source)
  for (const dir of ['walle', 'team']) {
    if (dir === 'team' && (independent || !runtimeFiles.includes(name) || name==='README.md')) continue
    const file = join(home, dir, name)
    for (let folder = dirname(file); folder !== home; folder = dirname(folder)) {
      const entry = stat(folder)
      if (entry && !entry.isDirectory()) throw Error('目录异常，停止升级 ' + folder)
    }
    const entry = stat(file)
    if (entry && (!entry.isFile() || entry.nlink > 1)) throw Error('保留特殊文件，停止升级 ' + file)
    const current = entry ? digest(file) : '-'
    if (current === next) continue
    if (!accepted.includes(current)) throw Error('发现本地改动，未覆盖。请手动合并 ' + file)
    changes.push({ file, source, original: !!entry, name: join(dir, name) })
  }
}
if (!changes.length) {
  console.log('工作代码已是当前版本。')
  process.exit(0)
}
const backup = mkdtempSync(join(home, 'walle-backup.'))
const copy = (from, to) => {
  mkdirSync(dirname(to), { recursive: true })
  copyFileSync(from, to)
}
for (const change of changes) {
  if (change.original) copy(change.file, join(backup, change.name))
}
console.log('待替换的旧代码已备份到 ' + backup)
const written = []
try {
  for (const change of changes) {
    written.push(change)
    copy(change.source, change.file)
  }
  const run = args => execFileSync(process.execPath, args, { cwd: team, stdio: 'inherit', timeout: 30000 })
  if (written.some(change=>change.name.startsWith('team/'))) {
    run(['--input-type=module', '-e', 'await import("./communication/main.ts"); await import("./walle.ts")'])
    run(['guard.mjs', 'checkpoint'])
  }
} catch (error) {
  console.error('升级检查失败，恢复原文件。')
  for (const { file, original, name } of written.reverse()) {
    if (original) copy(join(backup, name), file)
    else if (stat(file)) {
      const failed = join(backup, 'failed', name)
      mkdirSync(dirname(failed), { recursive: true })
      renameSync(file, failed)
    }
  }
  throw error
}
