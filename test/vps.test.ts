import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const repo = join(import.meta.dirname, '..')
test('VPS 外置配置校验新密钥，取消或失败保留原文件，保留旧限制直到用户明确移除', { skip: process.platform === 'win32' }, t => {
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
  const initial = configure(['sample-secret'])
  assert.doesNotMatch(initial, /每日最多请求|并发上限|长期目标/)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /WALLE_CHAT_DAILY_LIMIT|WALLE_MAX_WORKERS/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(existsSync(join(root,'.walle')), false)
  configure([''], 3)
  appendFileSync(file, 'WALLE_SIMULATOR_DAILY_LIMIT=7\nWALLE_CHAT_DAILY_LIMIT=12\nWALLE_MAX_WORKERS=0\nWALLE_CHAT_DAILY_TOKENS=20000\nWALLE_CHAT_INPUT_BOUND=512\n')
  const original = readFileSync(file, 'utf8')
  assert.match(original, /WALLE_CHAT_DAILY_LIMIT=12\nWALLE_MAX_WORKERS=0/)
  configure(['','y','n'], 2)
  configure(['','n','n'], 2)
  configure(['bad-secret','/quit'], 2)
  assert.equal(readFileSync(file,'utf8'), original)
  configure(['','y','y'])
  const edited = readFileSync(file,'utf8')
  assert.doesNotMatch(edited, /WALLE_CHAT_DAILY_LIMIT|WALLE_MAX_WORKERS/)
  assert.match(edited, /WALLE_CHAT_DAILY_TOKENS=20000/)
  assert.match(edited, /WALLE_SIMULATOR_DAILY_LIMIT=7/)
  assert.match(edited, /WALLE_CHAT_KEY=sample-secret/)
  configure(['','',''], 3)
})

test('飞书可单独安装，密钥校验失败不覆盖原值，配对和解绑不需要模型凭据', { skip: process.platform === 'win32' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'walle-channel-config-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'team')
  execFileSync(process.execPath, [join(repo, 'walle.ts'), 'new', root, '--no-setup'], { env: {} })
  const dir = join(root, 'communication')
  const file = join(home, 'feishu.env')
  const id = 'cli_0123456789abcdef'
  const mock = join(home, 'local.mjs')
  writeFileSync(mock, `
    globalThis.fetch = async (url, options) => {
      if (url !== 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal' ||
          options.redirect !== 'error' || JSON.parse(options.body).app_secret !== 'test-secret') {
        return new Response('upstream-detail',{ status:401 })
      }
      return Response.json({tenant_access_token:'test-token'})
    }
  `)
  const env = { HOME: home, PATH: home + ':' + dirname(process.execPath) + ':/usr/bin:/bin', NODE_OPTIONS: '--import='+mock }
  // 模拟可选依赖安装，离线测试从不连接 npm 或飞书。
  writeFileSync(join(home, 'curl'), '#!/bin/bash\necho 0.02\n', { mode: 0o700 })
  writeFileSync(join(home, 'npm'), '#!/bin/bash\nset -eu\nmkdir -p node_modules/@larksuiteoapi/node-sdk\ntouch node_modules/@larksuiteoapi/node-sdk/index.js\n', { mode: 0o700 })
  function configure(input: string, expected: number) {
    const result = spawnSync('/bin/bash', [join(dir, 'configure.sh')], { env, input, encoding: 'utf8' })
    assert.equal(result.status, expected, result.stdout + result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /test-secret|test-token|bad-secret|upstream-detail/)
  }
  configure(id+'\ntest-secret\n', 0)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const saved = readFileSync(file, 'utf8')
  configure(id+'\nbad-secret\n', 1)
  configure('/quit\n', 2)
  assert.equal(readFileSync(file, 'utf8'), saved)
  assert.equal(existsSync(join(home, 'walle.env')), false)
  const cli = (op: string) => execFileSync(process.execPath, ['--env-file='+file,join(dir,'main.ts'),op], { env,encoding:'utf8' })
  assert.match(cli('pair'), /绑定 [a-f0-9]{24}/)
  assert.ok(JSON.parse(cli('status')).pairing)
  cli('unpair')
  assert.equal(JSON.parse(cli('status')).pairing, false)
})
