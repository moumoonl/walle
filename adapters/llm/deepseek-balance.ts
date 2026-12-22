import { createHash } from 'node:crypto'

export type CnyBalance = { available: boolean, total: number, granted: number, toppedUp: number }
export type BalanceResult = CnyBalance | { error: string }

function amount(value: unknown) {
  if (typeof value !== 'string' || !/^-?\d{1,12}(?:\.\d{1,18})?$/.test(value)) throw Error()
  return Number(value)
}

function parse(raw: unknown): BalanceResult {
  const { is_available, balance_infos } = raw as Record<string, unknown>
  if (typeof is_available !== 'boolean' || !Array.isArray(balance_infos)) throw Error()
  const rows = balance_infos.filter(row => row?.currency === 'CNY')
  if (!rows.length) return { error: '未返回人民币余额，请核对专用账户的币种' }
  if (rows.length !== 1) throw Error()
  const row = rows[0]
  return { available: is_available, total: amount(row.total_balance),
    granted: amount(row.granted_balance), toppedUp: amount(row.topped_up_balance) }
}

// 仅为官方直连接口复用当前 Key。兼容代理的凭据绝不转交给其他域名。
export function deepSeekBalance(env: NodeJS.ProcessEnv, send: typeof fetch = fetch) {
  const key = env.WALLE_CHAT_KEY?.trim()
  if (!key || !/^https:\/\/api\.deepseek\.com\/(?:v1\/)?chat\/completions\/?$/.test(env.WALLE_CHAT_URL ?? '')) return
  return {
    // 换 Key 后重新采样，避免跨账户计算差额。指纹不进入模型上下文。
    scope: createHash('sha256').update('walle:deepseek:balance:').update(key).digest('hex'),
    async read(cancel?: AbortSignal): Promise<BalanceResult> {
      const timeout = AbortSignal.timeout(5000)
      try {
        const response = await send('https://api.deepseek.com/user/balance', {
          method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer ' + key },
          signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout,
        })
        if (!response.ok) return { error: 'HTTP ' + response.status }
        try { return parse(await response.json()) }
        catch { return { error: '余额响应无效' } }
      } catch {
        return { error: timeout.aborted ? '余额查询超时' : '余额查询未完成' }
      }
    },
  }
}
export type BalanceSource = NonNullable<ReturnType<typeof deepSeekBalance>>
