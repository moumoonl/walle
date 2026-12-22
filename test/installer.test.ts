import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'

const repo = join(import.meta.dirname, '..')
const unix = { skip: process.platform === 'win32' }

function sandbox(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'walle-install-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const path = (name: string) => join(base, name)
  const bin = path('.local/bin')
  mkdirSync(bin, {recursive:true})
  const fake = (name: string, code: string) => writeFileSync(join(bin,name), '#!/bin/bash\nset -eu\n'+code+'\n', {mode:0o700})
  // No network, installs, package scripts or systemd access in these tests.
  for (const name of ['curl','git','npm','apt-get','sudo','systemctl']) fake(name, 'exit 99')
  const run = (script: string, fail = false) => {
    const result = spawnSync('/bin/bash', ['-euc', 'source "$REPO/deploy/downloads.sh"\n'+script], {
      cwd:base, encoding:'utf8', timeout:15000,
      env:{ HOME:base, TMPDIR:base, REPO:repo, PATH:bin+':'+dirname(process.execPath)+':/usr/bin:/bin', REAL_NODE:process.execPath },
    })
    const log=result.stdout+result.stderr
    assert.equal(result.signal,null,log)
    if (fail) assert.notEqual(result.status,0,log)
    else assert.equal(result.status,0,log)
    return log
  }
  return {run,path,fake}
}

test('下载不到压缩包时切到有限时和进度的 Git，全部失败时返回非零', unix, t => {
  const {run,fake} = sandbox(t)
  fake('curl', 'echo "$@" >&2; exit 28')
  fake('timeout','echo "$1" >&2; shift; exec "$@"')
  const script = 'source "$REPO/install.sh"\nwork=$(mktemp -d)\nfetch_walle "$work"'
  assert.match(run(script,true),/未取得源码/)
  fake('git', `
    if [[ "$1" == -C ]]; then echo sample; exit; fi
    echo "$@" >&2
    mkdir -p "\${!#}/deploy"
    echo sample > "\${!#}/deploy/downloads.sh"`)
  const log = run(script+'\ntest -s "$work/repo/deploy/downloads.sh"')
  assert.match(log,/--progress-bar/)
  assert.match(log,/--max-time 60/)
  assert.match(log,/--progress --depth 1/)
  assert.match(log,/部署版本 sample/)
})

test('用 GET 测速和排序，失败的来源仍可兜底，进度只在完成时显示 100%', unix, t => {
  const {run,fake} = sandbox(t)
  fake('curl', `
    [[ "$*" == *--max-time* && "$*" != *-I* ]] || exit 99
    case "\${!#}" in *slow*) echo 1.2 ;; *fast*) echo 0.08 ;; *) exit 28 ;; esac`)
  const log = run('walle_sources file https://slow https://unavailable https://fast\nfor i in {0..7}; do walle_stage "$i" "步骤"; done')
  assert.match(log,/https:\/\/fast\nhttps:\/\/slow\nhttps:\/\/unavailable/)
  assert.match(log,/0%  1\/7/)
  assert.match(log,/85%  7\/7/)
  assert.equal(log.match(/100%/g)?.length,1)
})

test('拒绝损坏的 Node.js 下载，换源后仅解压校验成功的文件', unix, t => {
  const {run,fake,path} = sandbox(t)
  fake('dpkg','echo arm64')
  fake('curl', `
    if [[ "$*" == *time_total* ]]; then echo 1; exit; fi
    while [[ "$1" != --output ]]; do shift; done
    echo invalid > "$2"`)
  fake('tar','touch "$HOME/unpacked"')
  const log=run('walle_node',true)
  assert.match(log,/linux-arm64/)
  assert.equal(log.match(/正在下载 node/g)?.length,3)
  assert.equal(existsSync(path('unpacked')),false)
  fake('sha256sum', 'read -r digest name; [[ ${#digest} == 64 && -s $name ]] || exit 1; if [[ ! -f $HOME/tried ]]; then touch "$HOME/tried"; exit 1; fi')
  assert.equal(run('walle_node').match(/正在下载 node/g)?.length,2)
  assert.ok(existsSync(path('unpacked')))
})

test('安装失败重跑复用已有目录，npm 源切换且完成后可跳过，恢复检查失败不留下成功标记', unix, t => {
  const {run,path,fake} = sandbox(t)
  mkdirSync(path('team'))
  writeFileSync(path('team/board.sample'),'保留')
  writeFileSync(path('team/package-lock.json'), JSON.stringify({packages:{one:{integrity:'sha512-test',resolved:'https://registry.npmjs.org/test/-/test.tgz'}}}))
  fake('node',`
    case "$1" in
      -e) [[ "$2" == *process.versions.node* ]] && exit 0; exec "$REAL_NODE" "$@" ;;
      -v) echo v24 ;;
      walle.ts) [[ "$2" == check ]] ;;
      guard.mjs) [[ ! -e $HOME/broken ]] ;;
      *) exit 98 ;;
    esac`)
  fake('curl', 'if [[ "${!#}" == *npmjs* ]];then echo 0.1;else echo 0.2;fi')
  fake('npm',`
    [[ "$1" == ci ]] || exit 0
    echo "$*" >> "$HOME/attempts"
    [[ "$*" == *--ignore-scripts* && "$*" == *npmmirror* && -e $HOME/retry ]] || exit 1
    mkdir -p node_modules`)
  const prepare='bash "$REPO/deploy/prepare.sh"'
  assert.match(run(prepare,true),/依赖安装失败/)
  const log=run('touch retry\n'+prepare)
  assert.match(log,/恢复入口/)
  const attempts=readFileSync(path('attempts'),'utf8').trim().split('\n')
  assert.equal(attempts.length,4)
  assert.match(attempts[2],/registry.npmjs.org/)
  assert.match(attempts[3],/registry.npmmirror.com/)
  assert.match(run(prepare),/跳过重复下载/)
  assert.match(run('touch broken\n'+prepare,true),/恢复入口检查失败/)
  assert.equal(existsSync(path('team/node_modules/.walle-lock')),false)
  assert.equal(readFileSync(path('team/board.sample'),'utf8'),'保留')
})

test('README 的安装、网络重试和显式升级命令传参正确，入口截断时不启动安装', unix, t => {
  const {run,fake,path}=sandbox(t)
  const commands=readFileSync(join(repo,'README.md'),'utf8').split('\n')
    .filter(line=>line.includes('raw.githubusercontent.com/moumoonl/walle/main/install.sh'))
  assert.equal(commands.length,3)
  // 保留入口末尾的 Bash 条件语句，只替换需要终端和管理员权限的调用。
  const entry=readFileSync(join(repo,'install.sh'),'utf8').trimEnd()
    .replace('install_walle "$@" </dev/tty','echo "run $*" >> "$HOME/executed"')
  writeFileSync(path('entry'),entry+'\n')
  fake('curl',`
    if [[ "$*" == *' -o '* ]]; then
      [[ "$*" == *--connect-timeout* && "$*" == *--max-time* ]] || exit 88
      while [[ "$1" != -o ]]; do shift; done
      cp "$HOME/entry" "$2"
      [[ -f "$HOME/ok" ]] || exit 28
    else
      [[ "$*" == *--progress-bar* ]] || exit 88
      if [[ ! -f "$HOME/ok" ]]; then sed '$d' "$HOME/entry"; exit 28; fi
      cat "$HOME/entry"
    fi`)
  for (const line of commands) run(line,true)
  assert.ok(!existsSync(path('executed')))
  for (const line of commands) run('touch ok\n'+line)
  assert.equal(readFileSync(path('executed'),'utf8'),'run \nrun \nrun upgrade\n')
})

test('带有自定义来源的锁文件不使用公共镜像测速', unix, t => {
  const {run,fake,path}=sandbox(t)
  writeFileSync(path('package-lock.json'), JSON.stringify({packages:{one:{resolved:'https://example.invalid/internal'}}}))
  fake('curl','touch "$HOME/probed"; exit 1')
  fake('npm','[[ "$*" != *--registry* && "$*" == *--ignore-scripts* ]]')
  run('walle_npm_ci')
  assert.ok(!existsSync(path('probed')))
})
