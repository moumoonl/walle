import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const repo = join(import.meta.dirname, '..')
test('VPS 外置配置校验新密钥，取消或失败保留原文件，修改限额保留其他配置', { skip: process.platform === 'win32' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'walle-vps-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, 'walle.env')
  const root = join(home, 'team')
  execFileSync(process.execPath, [join(repo, 'walle.ts'), 'new', root], { env: {} })
  const mock = join(home, 'mock.mjs')
  writeFileSync(mock, `
    globalThis.fetch = async (url, init) => {
      if (url !== 'https://api.deepseek.com/models' || init.body || init.redirect !== 'error') throw Error()
      if (init.headers.Authorization !== 'Bearer sample-secret') return new Response('upstream-detail',{status:401})
      return Response.json({data:[{id:'deepseek-flash'}]})
    }
  `)
  function configure(lines: string[], expected = 0) {
    const out = spawnSync('/bin/bash', [join(repo,'deploy/configure.sh')], {
      cwd: home, encoding:'utf8', input:lines.join('\n')+'\n', timeout: 15_000,
      env: { HOME:home, PATH:dirname(process.execPath)+':/usr/bin:/bin', NODE_OPTIONS:'--import='+mock },
    })
    assert.equal(out.status, expected, out.stdout + out.stderr)
    assert.doesNotMatch(out.stdout + out.stderr, /sample-secret|bad-secret|upstream-detail/)
    return out.stdout + out.stderr
  }
  assert.match(configure(['bad-secret','/quit'], 2), /401/)
  assert.equal(existsSync(file), false)
  assert.match(configure(['sample-secret','-5','12','0']), /请填不小于/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(existsSync(join(root,'.walle')), false)
  appendFileSync(file, 'WALLE_SIMULATOR_DAILY_LIMIT=7\n')
  const original = readFileSync(file, 'utf8')
  assert.match(original, /WALLE_CHAT_DAILY_LIMIT=12\nWALLE_MAX_WORKERS=0/)
  configure(['','20','3','n'], 2)
  configure(['bad-secret','/quit'], 2)
  assert.equal(readFileSync(file,'utf8'), original)
  configure(['','20','3','y'])
  const edited = readFileSync(file,'utf8')
  assert.match(edited, /WALLE_CHAT_DAILY_LIMIT=20\nWALLE_MAX_WORKERS=3/)
  assert.match(edited, /WALLE_SIMULATOR_DAILY_LIMIT=7/)
  assert.match(edited, /WALLE_CHAT_KEY=sample-secret/)
  configure(['','',''], 3)
})
