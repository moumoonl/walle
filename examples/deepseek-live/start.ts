import { createServer, type IncomingMessage } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createTrial, freshProject } from './session.ts'

async function input(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 16384) throw Error()
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function openTrial(trial: ReturnType<typeof createTrial>, question = '') {
  const prefix = '/' + randomBytes(24).toString('hex') + '/'
  const nonce = randomBytes(20).toString('base64')
  if (question.length > 2000 || /[\r\n]|sk-[a-zA-Z0-9_-]{12,}/i.test(question)) throw Error('请只预填一行普通问题。')
  const initial = question.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const html = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
    .replace('id="question"', () => 'id="question" value="' + initial + '"')
    .replace('<script>', '<script nonce="' + nonce + '">')
  let origin = ''
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'nonce-" + nonce +
      "'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'")
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(data))
    }
    if (origin !== 'http://' + req.headers.host || !req.url?.startsWith(prefix)) return json(404, {})
    const path = req.url.slice(prefix.length)
    try {
      if (req.method === 'GET' && !path) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }
      if (req.method === 'GET' && path === 'state') return json(200, trial.state())
      if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-walle'] !== '1' ||
          req.headers['content-type'] !== 'application/json') return json(403, {})
      const data = await input(req)
      let error: string | undefined
      if (path === 'start') error = await trial.start(data.key, data.question)
      else if (path === 'message') error = trial.message(data.text)
      else if (path === 'stop') void trial.end()
      else return json(404, {})
      if (error) return json(400, { error })
      json(200, { ok: true })
    } catch { json(400, { error: '请求未完成，请查看本地验收状态。' }) }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  origin = 'http://127.0.0.1:' + address.port
  function close() {
    server.close()
    server.closeAllConnections()
    return trial.end()
  }
  return { url: origin + prefix, close }
}

async function main() {
  const [arg, extra] = process.argv.slice(2)
  if (extra || (arg && !/^--limit=\d+$/.test(arg))) throw Error()
  const root = freshProject()
  const trial = createTrial(root, fetch, arg ? Number(arg.slice(8)) : undefined)
  const { url, close } = await openTrial(trial, process.env.WALLE_TRIAL_QUESTION)
  console.log('本次独立工作区 ' + root)
  console.log('仅在本机打开 ' + url)
  console.log('窗口 30 分钟后关闭。按 Ctrl+C 可提前结束。')
  const timer = setTimeout(() => void close(), 30 * 60_000)
  for (const name of ['SIGINT', 'SIGTERM'] as const) {
    process.once(name, () => {
      clearTimeout(timer)
      void close()
    })
  }
}

if (import.meta.main) main().catch(() => {
  console.error('无法打开验收窗口，请确认已安装依赖且允许访问本机回环端口。')
  process.exitCode = 1
})
