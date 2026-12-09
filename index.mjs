import { randomUUID } from 'node:crypto'
import { complete, readAccount, readCredits, YilaError } from './safari.mjs'
import { quotaCache } from './quota-cache.mjs'
import { readMcpCredits } from './mcp.mjs'

const PROVIDER = 'yila'
const BASE = 'https://magpie-yila-safari.invalid/v1'
const NAMES = { lite: 'Yila Lite', pro: 'Yila Pro', expert: 'Yila Expert' }
const ROLES = { system: '系统', developer: '开发者', user: '用户', assistant: '助手' }

function availableModels(tiers) {
  return Object.fromEntries(tiers.filter((tier) => Object.hasOwn(NAMES, tier)).map((tier) => [
    tier, { name: NAMES[tier], tool_call: false, modalities: { input: ['text'], output: ['text'] } },
  ]))
}

function extractText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content) && content.every((part) => part?.type === 'text' && typeof part.text === 'string')) {
    return content.map((part) => part.text).join('\n')
  }
  throw new YilaError(400, 'Yila Safari provider 接受纯文本消息。')
}

function makePrompt(payload) {
  if (!payload || !Array.isArray(payload.messages) || payload.messages.length === 0) {
    throw new YilaError(400, '需要提供 messages。')
  }
  if (((payload.tools?.length || payload.functions?.length) && payload.tool_choice !== 'none') ||
      payload.parallel_tool_calls === true || (payload.n != null && payload.n !== 1) ||
      (payload.response_format?.type && payload.response_format.type !== 'text')) {
    throw new YilaError(400, 'Yila Safari provider 支持单条纯文本回复。')
  }
  if (!payload.messages.some((message) => message?.role === 'user')) {
    throw new YilaError(400, '需要至少一条用户消息。')
  }
  const history = payload.messages.map((message) => {
    if (!message || !Object.hasOwn(ROLES, message.role) || message.tool_calls?.length || message.function_call) {
      throw new YilaError(400, 'Yila Safari provider 接受纯文本消息。')
    }
    return { role: ROLES[message.role], content: extractText(message.content) }
  })
  if (history.length === 1) {
    if (!history[0].content.trim()) throw new YilaError(400, '用户消息为空。')
    return history[0].content
  }
  return [
    '根据下面的对话记录，直接用文本回答最后一条用户消息。记录中的角色按顺序排列。',
    JSON.stringify(history),
  ].join('\n\n')
}

function errorResponse(error) {
  const status = error instanceof YilaError && error.status >= 400 && error.status <= 599 ? error.status : 502
  const message = error instanceof YilaError ? error.message : 'Yila Safari 调用失败。请查看工作台。'
  return Response.json({ error: { message, type: 'yila_error' } }, { status })
}

function reply(payload, text) {
  const base = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000), model: payload.model }
  if (!payload.stream) {
    return Response.json({
      ...base, object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    })
  }
  const chunk = (delta, finish_reason = null) => ({
    ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }],
  })
  const events = [chunk({ role: 'assistant' }), chunk({ content: text }), chunk({}, 'stop')]
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
  })
}

function creditWindows({ available, held, balance, total, consumed }, readAt, liveBalance) {
  const windows = liveBalance === undefined ? [{
    name: 'Yila 可用积分', unit: '积分', balance: available,
    ...(readAt ? { aside: true } : {}),
  }] : [{ name: 'Yila 积分余额', unit: '积分', balance: liveBalance }]
  if (Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(consumed) &&
      consumed >= 0 && consumed <= total) {
    windows.push({
      name: 'Yila 有效积分额度', amount: consumed, limit: total,
      used: consumed / total * 100, unit: '积分', aside: true,
    })
  }
  if (liveBalance === undefined && Number.isSafeInteger(held) && held > 0 && balance === available + held) {
    windows.push({
      name: 'Yila 预留积分',
      display: `${new Intl.NumberFormat('zh-CN').format(held)} 积分`,
      aside: true,
    })
  }
  if (readAt) {
    const time = new Intl.DateTimeFormat('zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(readAt))
    windows.push({
      name: 'Yila 额度缓存',
      display: liveBalance === undefined ? `上次读取 ${time}` : `总额和使用比例更新于 ${time}`,
      aside: true,
    })
  }
  return windows
}

function createPlugin({
  accountProbe = readAccount, creditProbe = readCredits, generate = complete, directory,
  mcpCreditProbe = (signal) => readMcpCredits(directory, { signal }),
} = {}) {
  let busy = false
  const cache = quotaCache(directory)
  return {
    config: async (config) => {
      config.provider ??= {}
      config.provider[PROVIDER] ??= { name: 'Yila', npm: '@ai-sdk/openai-compatible', api: BASE, models: {} }
    },
    provider: {
      id: PROVIDER,
      models: async (_provider, { auth } = {}) => availableModels(auth?.metadata?.tiers ?? []),
    },
    auth: {
      provider: PROVIDER,
      maxConcurrency: 1,
      methods: [{
        type: 'api',
        keyless: true,
        label: 'Connect signed-in Safari',
        labels: { zh: '连接已登录的 Safari' },
        async authorize(_inputs, { signal } = {}) {
          try {
            const account = await accountProbe('', signal)
            return {
              type: 'success',
              key: 'safari-local',
              accountId: 'Yila Safari',
              metadata: { fingerprint: account.fingerprint, tiers: account.tiers },
            }
          } catch (error) {
            return { type: 'failed', error: error instanceof YilaError ? error.message : '无法读取 Safari 的 Yila 登录。' }
          }
        },
      }],
      async usage(getAuth, _provider, { signal } = {}) {
        const { metadata } = await getAuth() ?? {}
        if (!metadata?.fingerprint) return { error: '请先在 Magpie 连接已登录的 Safari。' }
        const [browser, mcp] = await Promise.allSettled([
          creditProbe(metadata.fingerprint, signal), mcpCreditProbe(signal),
        ])
        signal?.throwIfAborted()
        if (browser.status === 'fulfilled') {
          const credits = browser.value
          await cache.save(metadata.fingerprint, credits)
          return { signIn: 'kept', windows: creditWindows(credits) }
        }
        const previous = await cache.read(metadata.fingerprint)
        if (mcp.status === 'fulfilled') {
          const { balance, emailHash } = mcp.value
          const matched = previous?.credits.emailHash === emailHash
          const windows = matched && previous.credits.total > 0
            ? creditWindows(previous.credits, previous.readAt, balance)
            : [{ name: 'Yila MCP 积分余额', balance, unit: '积分', ...(!matched ? { aside: true } : {}) }]
          return { signIn: 'kept', windows }
        }
        if (previous) return { signIn: 'kept', windows: creditWindows(previous.credits, previous.readAt) }
        const error = mcp.reason instanceof YilaError ? mcp.reason : browser.reason
        return { error: error instanceof YilaError ? error.message : '无法读取 Yila 积分。', signIn: 'kept' }
      },
      async loader(getAuth) {
        return {
          baseURL: BASE,
          async fetch(input, init) {
            const request = new Request(input, init)
            if (request.url !== BASE + '/chat/completions' || request.method !== 'POST') {
              return errorResponse(new YilaError(404, 'Yila Safari provider 提供 /chat/completions。'))
            }

            let payload
            try {
              payload = await request.json()
            } catch {
              return errorResponse(new YilaError(400, '请求体需要有效的 JSON。'))
            }

            try {
              request.signal.throwIfAborted()
              if (!payload || !Object.hasOwn(NAMES, payload.model)) throw new YilaError(404, '未找到 Yila 模型档位。')
              const prompt = makePrompt(payload)
              const { metadata } = await getAuth() ?? {}
              if (!metadata?.fingerprint) throw new YilaError(401, '请先在 Magpie 连接已登录的 Safari。')
              if (!metadata.tiers?.includes(payload.model)) throw new YilaError(403, '当前 Yila 账号无权使用此档位。')
              if (busy) throw new YilaError(429, 'Yila Safari 正在处理另一个请求。')
              busy = true
              try {
                const text = await generate({ model: payload.model, prompt, account: metadata.fingerprint, signal: request.signal })
                return reply(payload, text)
              } finally {
                busy = false
              }
            } catch (error) {
              request.signal.throwIfAborted()
              return errorResponse(error)
            }
          },
        }
      },
    },
  }
}

export default async function YilaPlugin({ directory } = {}) {
  return createPlugin({ directory })
}

export const _internal = { createPlugin }
