import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { YilaError } from './safari.mjs'

async function endpoint(directory) {
  let address = process.env.MAGPIE_ADDR
  if (!address && directory) {
    try {
      const gateway = JSON.parse(await readFile(join(directory, 'gateway.json'), 'utf8'))
      address = gateway.addr
    } catch {}
  }
  const port = /:([0-9]{1,5})$/.exec(address ?? '')?.[1]
  return new URL('http://127.0.0.1:' + (port ?? 3425) + '/mcp/yila')
}

async function readResult(response, id) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    return response.json()
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      pending += value
      if (pending.length > 1_000_000) break
      const events = pending.split(/\r?\n\r?\n/)
      pending = events.pop()
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const message = JSON.parse(data)
        if (message.id === id) return message
      }
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
  throw new YilaError(502, 'Yila MCP 没有返回完整的结果。')
}

async function readOrientation(directory, options = {}) {
  const url = await endpoint(directory)
  const request = options.fetch ?? globalThis.fetch
  const signal = AbortSignal.any([AbortSignal.timeout(9_000), ...(options.signal ? [options.signal] : [])])
  const headers = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  }
  let nextId = 0
  async function send(method, params, notification = false) {
    const id = notification ? undefined : ++nextId
    const response = await request(url, {
      method: 'POST', headers, signal, redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    if ([401, 403, 404].includes(response.status)) {
      throw new YilaError(503, '请在 Magpie「资料库 → MCP → Yila」完成登录。')
    }
    if (!response.ok) throw new YilaError(502, 'Magpie 的 Yila MCP 暂时无法读取额度。')
    if (notification) {
      void response.body?.cancel().catch(() => {})
      return
    }
    const session = response.headers.get('mcp-session-id')
    if (session) headers['mcp-session-id'] = session
    const reply = await readResult(response, id)
    if (reply.id !== id || reply.error || reply.result?.isError || !reply.result) {
      throw new YilaError(502, 'Yila MCP 额度查询失败。')
    }
    return reply.result
  }
  try {
    const initialized = await send('initialize', {
      protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'Magpie Yila quota', version: '1' },
    })
    if (typeof initialized.protocolVersion !== 'string') {
      throw new YilaError(502, 'Magpie 的 Yila MCP 尚未完成初始化。')
    }
    headers['mcp-protocol-version'] = initialized.protocolVersion
    await send('notifications/initialized', undefined, true)
    return await send('tools/call', { name: 'yila_get_orientation', arguments: {} })
  } finally {
    if (headers['mcp-session-id']) {
      void request(url, {
        method: 'DELETE', headers, signal: AbortSignal.timeout(1000), redirect: 'error',
      }).then(response => response.body?.cancel()).catch(() => {})
    }
  }
}

export async function readMcpCredits(directory, options) {
  const result = await readOrientation(directory, options)
  const { balance, account } = result.structuredContent ?? {}
  const email = typeof account?.email === 'string' ? account.email.trim().toLowerCase() : ''
  if (!Number.isSafeInteger(balance) || balance < 0 || !email) {
    throw new YilaError(502, 'Yila MCP 没有返回有效的账户积分余额。')
  }
  return { balance, emailHash: createHash('sha256').update(email).digest('hex') }
}
