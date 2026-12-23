import { stripVTControlCharacters } from 'node:util'

export const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY)
const styled = interactive() && process.env.TERM !== 'dumb' && !process.env.NO_COLOR
const paint = (code: string) => (text: string) => styled ? '\x1b[' + code + 'm' + text + '\x1b[0m' : text
export const accent = paint('1;36')
export const bold = paint('1')
export const muted = paint('90')
export const warn = paint('33')
export const success = paint('1;32')
export const clean = (s: string) => stripVTControlCharacters(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ')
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
          const width = [...line].reduce((w, c) => w + (/^[\x00-\x7f─━│]$/.test(c) ? 1 : 2), 0)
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
