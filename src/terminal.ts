import { createInterface } from 'node:readline'
import type { Interface, Key } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'

export const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY)
export const visual = () => Boolean(process.stdout.isTTY)
const styled = visual() && process.env.TERM !== 'dumb' && !process.env.NO_COLOR
const paint = (code: string) => (text: string) => styled ? '\x1b[' + code + 'm' + text + '\x1b[0m' : text
export const accent = paint('1;36')
export const bold = paint('1')
export const muted = paint('90')
export const warn = paint('33')
export const success = paint('1;32')
export const clean = (s: string) => stripVTControlCharacters(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
export const key = (label: string, action: string) => accent('[' + label + ']') + ' ' + action
export const prompt = (label: string) => '  ' + accent('›') + ' ' + bold(label) + '  '
export const block = (text: string) => text.split('\n').map(line => '  ' + accent('│') + '  ' + line).join('\n')

export function heading(title: string, current?: number, count?: number) {
  const width = Math.min(process.stdout.columns || 72, 66) - 4
  const progress = current && count ? '    ' + current + ' / ' + count : ''
  const size = count ? Math.max(1, Math.floor(width / count) - 1) : 0
  const rule = count && current
    ? Array.from({ length: count }, (_, i) => (i < current ? accent : muted)('━'.repeat(size))).join(' ')
    : muted('─'.repeat(Math.max(1, width)))
  return '\n  ' + accent('WALLE') + muted('  /  ') + bold(title) + accent(progress) + '\n  ' + rule + '\n'
}

// 短表单在独立屏幕原位切换。长回答、窄窗口和重定向保留普通滚动，方便向上核对。
export function wizardScreen() {
  let active = false
  function close() {
    if (active) process.stdout.write('\x1b[?1049l')
    active = false
  }
  return {
    show(text: string) {
      const { columns, rows } = process.stdout
      if (styled && columns >= 48 && rows >= 16) {
        const height = stripVTControlCharacters(text).split('\n').reduce((n, line) => {
          const width = columnsOf(line)
          return n + 1 + Math.floor(width / columns)
        }, 0)
        if (height + 2 <= rows) {
          if (!active) process.stdout.write('\x1b[?1049h')
          active = true
          process.stdout.write('\x1b[H\x1b[2J')
        } else close()
      } else close()
      console.log(text)
    },
    close,
  }
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' })
function columnsOf(text: string) {
  let width = 0
  for (const { segment } of segmenter.segment(stripVTControlCharacters(text))) {
    width += /[\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\u{20000}-\u{3ffff}\p{Emoji_Presentation}\ufe0f]/u.test(segment) ? 2 : 1
  }
  return width
}

export const section = (title: string, body: string) => '\n  ' + accent(title) + '\n' + block(body || muted('暂无记录'))
export const count = (n: number | null | undefined) => n == null ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: 6 })
export const stamp = (at?: string | null) => {
  if (!at) return '尚未记录'
  const time = Date.parse(at)
  return Number.isFinite(time) ? new Date(time + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : clean(at)
}
export function bar(value: number, max: number) {
  if (!(max > 0)) return ''
  const width = (process.stdout.columns || 80) < 64 ? 8 : 16
  const done = Math.max(0, Math.min(width, Math.round(value / max * width)))
  return accent('━'.repeat(done)) + muted('─'.repeat(width - done)) + ' ' + Math.round(value / max * 100) + '%'
}

// 表格只接收纯文本。显示宽度按字素计算，放不下时改为带字段名的逐项展示。
export function table(labels: string[], data: string[][], columns = process.stdout.columns || 80) {
  if (!data.length) return muted('暂无记录')
  const rows = data.map(row => row.map(cell => clean(cell).replaceAll('\n', ' ')))
  const widths = labels.map(columnsOf)
  for (const row of rows) row.forEach((cell, i) => { widths[i] = Math.max(widths[i], columnsOf(cell)) })
  if (widths.reduce((a, b) => a + b + 2, 4) >= columns) {
    return rows.map(row => row.map((cell, i) => muted(labels[i]) + ' ' + cell).join('  ·  ')).join('\n')
  }
  const format = (row: string[]) => row.map((cell, i) => cell + ' '.repeat(widths[i] - columnsOf(cell))).join('  ').trimEnd()
  return [muted(format(labels)), ...rows.map(format)].join('\n')
}

export function problem(message: string, hint = '输入 walle help 查看可用命令。') {
  return '\n  ' + warn('! 操作未完成') + '\n' + block(clean(message)) + '\n  ' + muted(hint)
}

// 只在空输入框中导航。开始打字后，方向键仍交给 readline 编辑文本。
export async function selectLine(rl: Interface, lines: AsyncIterator<string>, label: string, choices: [string, string][]) {
  const menu = rl as Interface & { history: string[] }
  const original = menu.history
  let selected = 0
  const focus = () => rl.setPrompt(prompt(label + (selected ? '  ‹ ' + choices[selected][1] + ' ›' : '')))
  const onKey = (_: string, key: Key) => {
    if (key.name === 'return' || key.name === 'enter') return
    const delta = key.name === 'right' || key.name === 'down' ? 1 : key.name === 'left' || key.name === 'up' ? -1 : 0
    if (delta && !rl.line) selected = (selected + delta + choices.length) % choices.length
    else if (selected) selected = 0
    else return
    focus()
    rl.prompt(true)
  }
  menu.history = []
  process.stdin.on('keypress', onKey)
  try {
    focus()
    rl.prompt()
    const line = await lines.next()
    if (!line.done && !line.value.trim() && selected) line.value = choices[selected][0]
    return line
  } finally {
    process.stdin.off('keypress', onKey)
    menu.history = original
  }
}

type Pulse = {
  paused: boolean, pending: number, requests: number, saved: number, failed: number, limited: boolean,
  stale?: number, errors?: { role: string, id: number, reason: string }[]
}

export function pulse(row: Pulse) {
  return [
    (row.paused ? '已暂停' : row.limited ? '资源受限' : '巡检') + '  ·  待处理 ' + row.pending +
      '  ·  请求 ' + row.requests + '  ·  保存 ' + row.saved + '  ·  失败 ' + row.failed +
      (row.stale ? '  ·  过期 ' + row.stale : ''),
    ...(row.errors ?? []).map(e => warn(clean('#' + e.id + '  ' + e.role + '  ' + e.reason))),
  ].join('\n')
}

// 独立读取 journalctl 的 JSON 行，不依赖业务模块。无法解析的消息仍按原文展示。
if (import.meta.main && process.argv[2] === 'journal') {
  let rows = 0
  for await (const line of createInterface({ input: process.stdin })) {
    let text = clean(line)
    try {
      const entry = JSON.parse(line)
      const at = new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000).toISOString()
      const message = typeof entry.MESSAGE === 'string' ? entry.MESSAGE : '非文本记录'
      text = clean(message)
      try {
        const row = JSON.parse(message)
        if (Number.isInteger(row?.requests) && Number.isInteger(row.pending) && Number.isInteger(row.saved) &&
            Number.isInteger(row.failed)) text = pulse(row)
      } catch { /* 普通日志 */ }
      text = muted(stamp(at)) + '  ' + text
    } catch { /* 保留无法解析的记录 */ }
    console.log(block(text))
    rows++
  }
  if (!rows) console.log('  暂无日志。')
}

export function demoOutput(title: string) {
  const events: string[] = []
  return {
    log(...args: unknown[]) { events.push(clean(args.join(' '))) },
    flush() {
      if (process.argv.includes('--json')) console.log(JSON.stringify({ title, events }))
      else if (visual()) console.log(heading(title) + '\n' + block(events.join('\n')))
      else console.log(events.join('\n'))
    },
  }
}
