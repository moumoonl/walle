import { readFileSync } from 'node:fs'

// Read from a pipe so the API key never appears in argv or shell history.
const key = readFileSync(0, 'utf8')
try {
  const response = await fetch('https://api.deepseek.com/models', {
    headers: { Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(15_000), redirect: 'error', credentials: 'omit',
  })
  if (!response.ok) {
    console.error('DeepSeek 模型列表查询失败，HTTP ' + response.status + '。请核对 Key 和账号权限。')
    process.exitCode = 1
  } else if (!(await response.json()).data.some(m => m.id === 'deepseek-flash' || m.id === 'deepseek-v4-flash')) {
    console.error('模型列表没有可用的 DeepSeek Flash。请检查账号。')
    process.exitCode = 1
  } else {
    console.log('已通过模型列表检查。实际余额和工作能力需在启动后核对。')
  }
} catch {
  console.error('未能核实 DeepSeek 模型列表，请检查网络。可输入 /quit 暂停安装。')
  process.exitCode = 1
}
