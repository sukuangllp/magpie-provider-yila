import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const ORIGIN = 'https://yila.ai'
const WORKBENCH = ORIGIN + '/zh/research'

export class YilaError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function osascript(script, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
      timeout: 20_000,
    })
    let output = ''
    let diagnostic = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { diagnostic += chunk })
    child.stdin.on('error', () => {})
    child.once('error', () => reject(
      signal?.aborted ? signal.reason : new YilaError(503, '无法启动 Safari 自动化。'),
    ))
    child.once('close', (code) => {
      if (signal?.aborted) return reject(signal.reason)
      if (code === 0) return resolve(output.trim())
      if (/Apple Events|Apple 事件/.test(diagnostic) && /JavaScript/.test(diagnostic)) {
        return reject(new YilaError(503, '请在 Safari 的「开发」菜单允许来自 Apple 事件的 JavaScript。'))
      }
      if (/-1743|not authorized|不允许发送/i.test(diagnostic)) {
        return reject(new YilaError(503, '请在 macOS「隐私与安全性 → 自动化」允许 Magpie 控制 Safari。'))
      }
      reject(new YilaError(503, '无法调用 Safari 中的 Yila 标签页。请确认 Safari 正在运行。'))
    })
    child.stdin.end(script)
  })
}

async function safari(action, marker, source, signal) {
  if (process.platform !== 'darwin') throw new YilaError(503, 'Yila Safari 插件需要 macOS。')
  const script = `
    function run() {
      const app = Application("Safari");
      if (!app.running()) return "";
      const action = ${JSON.stringify(action)};
      const marker = ${JSON.stringify(marker)};
      const source = ${JSON.stringify(source)};
      const windows = app.windows() || [];
      if (action === "open") {
        if (!windows.length) return "";
        const tab = app.Tab({url: ${JSON.stringify(WORKBENCH)} + "#" + marker});
        windows[0].tabs.push(tab);
        return "opened";
      }
      for (const browserWindow of windows) {
        for (const tab of browserWindow.tabs() || []) {
          const url = tab.url() || "";
          if (!/^https:\\/\\/yila\\.ai(?:[\\/#?]|$)/.test(url)) continue;
          if (marker && !url.endsWith("#" + marker) &&
              app.doJavaScript("window.name", {in: tab}) !== marker) continue;
          if (action === "close") { app.close(tab); return "closed"; }
          return app.doJavaScript(source, {in: tab}) || "";
        }
      }
      return "";
    }
  `
  return osascript(script, signal)
}

function evaluate(marker, callback, argument, signal) {
  const source = `JSON.stringify(location.origin === ${JSON.stringify(ORIGIN)} ?
    (${callback.toString()})(${JSON.stringify(argument)}) : null)`
  return safari('evaluate', marker, source, signal).then((result) => result ? JSON.parse(result) : null)
}

function fingerprint(accountId) {
  return createHash('sha256').update(accountId).digest('hex')
}

async function readBrowserData(marker, includeCredits, signal) {
  const probe = randomUUID()
  const started = await evaluate(marker, ({ id, includeCredits }) => {
    const probes = window.__magpieYilaAccountProbes ??= Object.create(null)
    probes[id] = { pending: true }
    const signal = AbortSignal.timeout(8_000)
    const read = async (path) => {
      try {
        const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal })
        return { status: response.status, body: response.ok ? await response.json() : null }
      } catch {
        return { status: 502 }
      }
    }
    const readCredits = async () => {
      const readGrantPage = (page) => read('/api/user/credits?page=' + page + '&pageSize=20&transactionType=grant')
      const [credits, firstPage, session] = await Promise.all([
        read('/api/credits'), readGrantPage(1), read('/api/auth/get-session'),
      ])
      const data = credits.body?.data
      if (credits.status !== 200 || credits.body?.code !== 0 || !data) return credits
      const email = session.body?.user?.email

      // Return only the fields used for the quota card, never the raw ledger.
      const { available, held, balance } = data
      const grants = (Array.isArray(data.history) ? data.history : [])
        .filter((row) => row?.transactionType === 'grant')
        .map(({ transactionScene: kind, credits, remainingCredits, expiresAt, status, deletedAt, createdAt }) =>
          ({ kind, credits, remainingCredits, expiresAt, status, deletedAt, createdAt }))
      const first = firstPage.body?.data
      const grantCount = first?.total
      let ledger = null
      if (firstPage.body?.code === 0 && Number.isSafeInteger(grantCount) &&
          grantCount > 0 && grantCount === grants.length && Array.isArray(first.items)) {
        const pageCount = Math.ceil(grantCount / 20)
        const more = await Promise.all(Array.from({ length: pageCount - 1 }, (_, i) => readGrantPage(i + 2)))
        if (more.every((page) => page.body?.code === 0 && page.body.data?.total === grantCount &&
            Array.isArray(page.body.data.items))) {
          ledger = first.items.concat(...more.map((page) => page.body.data.items))
            .map(({ kind, credits, createdAt }) => ({ kind, credits, createdAt }))
        }
      }
      return { status: 200, body: { code: 0, data: { available, held, balance, grants, ledger, email } } }
    }
    Promise.all([
      read('/api/research/model-tier'),
      includeCredits ? readCredits().catch(() => ({ status: 502 })) : null,
    ]).then(([account, credits]) => { probes[id] = { account, credits } })
    return true
  }, { id: probe, includeCredits }, signal)
  if (!started) throw new YilaError(503, '请在 Safari 中打开 Yila 工作台。')
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const result = await evaluate(marker, (id) => {
      const probes = window.__magpieYilaAccountProbes
      const result = probes?.[id]
      if (result && !result.pending) delete probes[id]
      return result ?? null
    }, probe, signal)
    if (result && !result.pending) {
      const { status, body } = result.account
      if (status === 401 || (body?.code === 0 && !body.data?.accountId)) {
        throw new YilaError(401, 'Yila 网页登录已失效，请在 Safari 重新登录。')
      }
      if (status !== 200 || body?.code !== 0 || typeof body.data?.accountId !== 'string') {
        throw new YilaError(502, 'Yila 暂时无法读取账号的模型权限。')
      }
      return { account: body.data, credits: result.credits }
    }
    await sleep(300, undefined, { signal })
  }
  throw new YilaError(504, '读取 Safari 中的 Yila 账号超时。')
}

export async function readAccount(marker = '', signal) {
  const { account } = await readBrowserData(marker, false, signal)
  const tiers = ['lite']
  if (account.enabled && account.entitled && account.proEnabled) tiers.push('pro')
  if (account.enabled && account.expertEntitled && account.expertEnabled && account.expertSupported) tiers.push('expert')
  return { fingerprint: fingerprint(account.accountId), tiers }
}

export function summarizeCredits(data, now = Date.now()) {
  const { available, held, balance, grants, ledger } = data ?? {}
  if (!Number.isSafeInteger(available) || available < 0) {
    throw new YilaError(502, 'Yila 没有返回有效的可用积分。')
  }
  const wallet = { available, held, balance }
  if (!Array.isArray(grants) || !Array.isArray(ledger) || grants.length !== ledger.length) return wallet
  const key = (entry) => JSON.stringify([entry.kind, entry.credits, Date.parse(entry.createdAt)])
  const unverified = ledger.map(key).sort()
  if (!grants.map(key).sort().every((value, index) => value === unverified[index])) return wallet

  let total = 0
  let remaining = 0
  for (const grant of grants) {
    if (grant.deletedAt || grant.status !== 'active') continue
    if (grant.expiresAt != null) {
      const expiry = Date.parse(grant.expiresAt)
      if (!Number.isFinite(expiry)) return wallet
      if (expiry <= now) continue
    }
    const { credits, remainingCredits } = grant
    if (!Number.isSafeInteger(credits) || !Number.isSafeInteger(remainingCredits) ||
        credits <= 0 || remainingCredits < 0 || remainingCredits > credits) return wallet
    total += credits
    remaining += remainingCredits
  }
  if (!Number.isSafeInteger(total) || total <= 0 || remaining !== balance) return wallet
  return { ...wallet, total, consumed: total - remaining }
}

export async function readCredits(expectedFingerprint, signal) {
  const { account, credits } = await readBrowserData('', true, signal)
  if (fingerprint(account.accountId) !== expectedFingerprint) {
    throw new YilaError(401, 'Safari 中的 Yila 账号已更换，请重新连接 Magpie provider。')
  }
  if (credits?.status === 401) throw new YilaError(401, 'Yila 网页登录已失效，请在 Safari 重新登录。')
  if (credits?.status !== 200 || credits.body?.code !== 0) {
    throw new YilaError(502, 'Yila 暂时无法读取积分余额。')
  }
  const data = credits.body.data
  const email = typeof data?.email === 'string' ? data.email.trim().toLowerCase() : ''
  return { ...summarizeCredits(data), ...(email ? { emailHash: fingerprint(email) } : {}) }
}

async function waitForPage(marker, callback, argument, ms, signal) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const result = await evaluate(marker, callback, argument, signal)
    if (result !== null && result !== false) return result
    await sleep(1000, undefined, { signal })
  }
  return null
}

export async function complete({ model, prompt, account, signal }) {
  const marker = 'magpie-yila-' + randomUUID()
  let submitted = false
  let keepTab = false
  if (await safari('open', marker, '', signal) !== 'opened') {
    throw new YilaError(503, '请先打开 Safari 中的 Yila 工作台。')
  }
  try {
    const ready = await waitForPage(marker, (name) => {
      if (!document.querySelector('[data-playbook-composer] textarea')) return null
      window.name = name
      return true
    }, marker, 35_000, signal)
    if (!ready) throw new YilaError(503, 'Yila 工作台未能加载文本输入框。请检查 Safari 登录状态。')

    const current = await readAccount(marker, signal)
    if (current.fingerprint !== account) {
      throw new YilaError(401, 'Safari 中的 Yila 账号已更换，请重新连接 Magpie provider。')
    }
    if (!current.tiers.includes(model)) throw new YilaError(403, '当前 Yila 账号无权使用此档位。')

    const initial = await evaluate(marker, (tier) => {
      const trigger = [...document.querySelectorAll('[data-playbook-composer] button[aria-label]')]
        .find((button) => /:\s*(Lite|Pro|Expert)\b/i.test(button.getAttribute('aria-label')))
      if (!trigger || trigger.disabled) return null
      const current = trigger.getAttribute('aria-label').match(/:\s*(Lite|Pro|Expert)\b/i)[1].toLowerCase()
      if (current !== tier) {
        // The web app stores the selected tier for the account across Safari tabs.
        // Keep Magpie's selection in this tab's running app.
        const setItem = Storage.prototype.setItem
        Storage.prototype.setItem = function (key, value) {
          if (this === localStorage && key.startsWith('yila.research.modelTier:')) return
          return setItem.call(this, key, value)
        }
        trigger.click()
      }
      return current
    }, model, signal)
    if (initial === null && model !== 'lite') throw new YilaError(503, 'Yila 的模型选择菜单不可用。')
    if (initial !== null && initial !== model) {
      const chosen = await waitForPage(marker, (tier) => {
        const option = [...document.querySelectorAll('[role="menuitem"][aria-label]')]
          .find((element) => element.getAttribute('aria-label').split(',')[0].toLowerCase() === tier)
        if (!option) return null
        option.click()
        return true
      }, model, 6_000, signal)
      if (!chosen) throw new YilaError(503, '无法在 Yila 工作台选中所需档位。')
    }

    const filled = await evaluate(marker, ({ tier, message }) => {
      const box = document.querySelector('[data-playbook-composer] textarea')
      if (!box || box.disabled || box.readOnly || box.value.trim()) return false
      const tiers = [...document.querySelectorAll('[data-playbook-composer] button[aria-label]')]
        .map((button) => button.getAttribute('aria-label').match(/:\s*(Lite|Pro|Expert)\b/i)?.[1]?.toLowerCase())
        .filter(Boolean)
      if (tiers.length && !tiers.includes(tier)) return false
      if (!tiers.length && tier !== 'lite') return false
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, message)
      box.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }, { tier: model, message: prompt }, signal)
    if (!filled) throw new YilaError(503, 'Yila 编辑器未就绪，未提交请求。')

    const sent = await waitForPage(marker, () => {
      const region = document.querySelector('[data-playbook-composer]')
      const send = [...(region?.querySelectorAll('button[aria-label]') ?? [])]
        .find((button) => /^(Draft the plan|起草计划|起草計劃|Send|发送|傳送)$/i.test(button.getAttribute('aria-label')))
      if (!send || send.disabled) return null
      send.click()
      return true
    }, null, 8_000, signal)
    if (!sent) throw new YilaError(503, 'Yila 工作台发送按钮不可用，未提交请求。')
    submitted = true

    const readyReply = await waitForPage(marker, () => {
      if (document.querySelector('[data-testid="insufficient-credits-card"], [data-testid="agent-budget-pause-card"]')) {
        return { status: 402, message: 'Yila 任务因积分不足或达到额度上限而暂停。' }
      }
      if (document.querySelector('[data-testid="multi-question-gate"], [data-gate-skip]')) {
        return { status: 409, message: 'Yila 任务需要你在 Safari 中确认或补充信息。' }
      }
      if (document.querySelector('[data-testid="refused-turn-card"], [data-testid="run-load-error"]')) {
        return { status: 502, message: 'Yila 拒绝或未能加载该任务。' }
      }
      return Boolean(document.querySelector('[data-conversation-turn-id] [data-reply-copy]'))
    }, null, 180_000, signal)
    if (readyReply?.status) throw new YilaError(readyReply.status, readyReply.message)
    if (!readyReply) throw new YilaError(504, '等待 Yila 回复超时。任务保留在 Safari 中。')

    const copying = await evaluate(marker, () => {
      const copy = [...document.querySelectorAll('[data-conversation-turn-id] [data-reply-copy]')].at(-1)
      if (!copy || !navigator.clipboard) return false
      window.__magpieYilaReply = null
      Object.defineProperties(navigator.clipboard, {
        writeText: { configurable: true, value: async (text) => {
          window.__magpieYilaReply = text
        } },
        write: { configurable: true, value: async (items) => {
          const item = items.find((entry) => entry.types.includes('text/plain'))
          if (item) window.__magpieYilaReply = await (await item.getType('text/plain')).text()
        } },
      })
      copy.click()
      return true
    }, null, signal)
    if (!copying) throw new YilaError(502, 'Yila 回复已生成，插件无法读取回复文本。')
    const answer = await waitForPage(marker, () => window.__magpieYilaReply || null, null, 5_000, signal)
    if (typeof answer !== 'string' || !answer.trim()) {
      throw new YilaError(502, 'Yila 回复已生成，插件未能取得回复文本。')
    }
    return answer
  } catch (error) {
    keepTab = submitted
    throw error
  } finally {
    if (!keepTab) await safari('close', marker, '', undefined).catch(() => {})
  }
}
