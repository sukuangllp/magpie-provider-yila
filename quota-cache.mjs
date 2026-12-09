import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export function quotaCache(directory) {
  const path = (fingerprint) => directory && /^[a-f0-9]{64}$/.test(fingerprint)
    ? join(directory, `yila-quota-${fingerprint}.json`) : null
  return {
    async read(fingerprint) {
      try {
        const source = path(fingerprint)
        if (!source) return null
        const { readAt, credits } = JSON.parse(await readFile(source, 'utf8'))
        if (!Number.isFinite(Date.parse(readAt)) ||
            !Number.isSafeInteger(credits?.available) || credits.available < 0) return null
        return { readAt, credits }
      } catch {
        return null
      }
    },
    async save(fingerprint, credits, readAt = new Date().toISOString()) {
      const target = path(fingerprint)
      if (!target) return
      const temp = target + '.' + randomUUID() + '.tmp'
      try {
        const value = { readAt, credits }
        await writeFile(temp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' })
        await rename(temp, target)
      } catch {
        await rm(temp, { force: true }).catch(() => {})
      }
    },
  }
}
