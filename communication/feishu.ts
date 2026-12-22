import type { Channel, Incoming } from '../src/communication.ts'

type Event = {
  app_id?: string
  sender?: { sender_type?: string, sender_id?: { open_id?: string }, tenant_key?: string }
  message?: { message_id?: string, message_type?: string, chat_type?: string, content?: string }
}

export function privateMessage(app: string, event: Event): Incoming | undefined {
  const { app_id, sender, message } = event
  const user = sender?.sender_id?.open_id
  if ((app_id && app_id !== app) || sender?.sender_type !== 'user' || !user ||
      message?.chat_type !== 'p2p' || !message.message_id) return
  let text: string | undefined
  if (message.message_type === 'text') {
    try {
      const content = JSON.parse(message.content ?? '')
      if (typeof content?.text === 'string') text = content.text
    } catch { return }
  }
  return { peer: JSON.stringify([sender.tenant_key ?? '', user]), id: message.message_id, text }
}

export function credentials() {
  const appId = process.env.FEISHU_APP_ID ?? ''
  const appSecret = process.env.FEISHU_APP_SECRET ?? ''
  if (!/^cli_[0-9a-fA-F]{16}$/.test(appId) || !appSecret) throw Error('缺少有效的飞书配置。')
  return { appId, appSecret }
}

type Credentials = ReturnType<typeof credentials>
export const accountId = (config: Credentials) => 'feishu:' + config.appId

export async function checkCredentials({ appId, appSecret }: Credentials) {
  const result = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  })
  if (!result.ok || !(await result.json() as { tenant_access_token?: string }).tenant_access_token) {
    throw Error('飞书凭据验证失败。')
  }
}

// 只有启用通信进程才需要安装 SDK。SDK 错误可能含凭据和消息正文，日志仅记录状态。
const sdkName = '@larksuiteoapi/node-sdk'
export async function feishu(config: Credentials, sdk = import(sdkName)): Promise<Channel> {
  const { Client, WSClient, EventDispatcher, defaultHttpInstance } = await sdk
  // 本进程只承载通信。避免平台的单次请求挂起后阻塞全部投递与告警。
  if (defaultHttpInstance) defaultHttpInstance.defaults.timeout = 12_000
  const silent = () => {}
  const logger = { debug: silent, info: silent, warn: silent, error: silent, trace: silent, fatal: silent }
  const client = new Client({ ...config, logger })
  const stream = new WSClient({ ...config, logger,
    onReady: () => console.log('飞书长连接已建立。'),
    onReconnecting: () => console.warn('飞书长连接重连中。'),
    onReconnected: () => console.log('飞书长连接已恢复。'),
    onError: () => { console.error('长连接建立失败，请检查网络和应用设置。'); process.exit(1) },
  })
  return {
    account: accountId(config),
    async connect(receive) {
      const eventDispatcher = new EventDispatcher({ logger }).register({
        'im.message.receive_v1': async (event: Event) => {
          const input = privateMessage(config.appId, event)
          if (input) receive(input)
        },
      })
      await stream.start({ eventDispatcher })
    },
    async send(peer, text, uuid) {
      const [, user] = JSON.parse(peer)
      const result = await client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: user, msg_type: 'text', content: JSON.stringify({ text }), uuid },
      })
      if (result?.code !== 0 || !result.data?.message_id) throw Error('飞书未确认消息。')
    },
    close() { stream.close({ force: true }) },
  }
}
