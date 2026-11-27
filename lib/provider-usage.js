import { request as httpRequest } from 'node:http'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createSnapshotStore, rowHasData, sanitizeProviderStatus } from './snapshot-store.js'

function fetchLoopback(url, options) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: options.method, headers: options.headers, signal: options.signal }, async (response) => {
      try {
        const chunks = []
        let size = 0
        for await (const chunk of response) {
          size += chunk.length
          if (size > 8 * 1024 * 1024) {
            response.destroy()
            throw new Error('NATIVE_UNAVAILABLE')
          }
          chunks.push(chunk)
        }
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, json: async () => JSON.parse(raw) })
      } catch (error) { reject(error) }
    })
    request.once('error', reject)
    request.end(options.body)
  })
}

const TTL_MS = 60_000
const STALE_MS = 5 * 60_000
const FAMILIES = new Set(['codex', 'chatgpt', 'grok', 'glm', 'kiro', 'antigravity', 'cursor', 'ollama', 'kimi', 'copilot', 'devin', 'cline', 'command-code'])
const FIELDS = ['fiveHour', 'sevenDay', 'monthly', 'daily', 'unscoped']
const sanitizeText = (value) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : undefined
const finiteNumber = (value) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value)) ? Number(value) : undefined
const accountKey = (row) => `${row.provider}\0${row.accountId}`
const hasData = (row) => FIELDS.some((field) => row[field]) || row.balances?.length > 0
const PERIOD_MS = { fiveHour: 5 * 3_600_000, sevenDay: 7 * 24 * 3_600_000, daily: 24 * 3_600_000, monthly: 31 * 24 * 3_600_000, unscoped: STALE_MS }
const KEYED_PROVIDERS = new Set(['opencode-go', 'openrouter', 'deepseek-official'])
const RETIRED_PROVIDERS = new Set(['alibaba-token-plan'])
const EARLY_SOURCE_KEYS = { 'opencode-go': 'opencode', openrouter: 'openrouter', 'deepseek-official': 'deepseek', ollama: 'ollama' }
const MAX_AGE_MS = Math.max(...Object.values(PERIOD_MS))
export const RESTORE_TTL_MS = 24 * 3_600_000
export const EARLY_BOUNDS = { minMs: 50, maxMs: 5_000, defaultMs: 400 }
const PENDING_SOURCE = Symbol('pending-source')

export function isWindowExpired(window, now = Date.now()) {
  if (window === null || typeof window !== 'object') return false
  const resetAt = finiteNumber(window.resetAt)
  return resetAt !== undefined && resetAt > 0 && resetAt <= now
}

export function windowTooOld(window, field, now = Date.now()) {
  if (window === null || typeof window !== 'object') return false
  const updatedAt = finiteNumber(window.updatedAt) ?? finiteNumber(window.fetchedAt)
  if (updatedAt === undefined || updatedAt <= 0) return false
  const limit = PERIOD_MS[field] ?? MAX_AGE_MS
  return now - updatedAt > limit
}

function pruneWindows(row, field, now) {
  const window = row[field]
  if (window === undefined) return row
  if (isWindowExpired(window, now) || windowTooOld({ ...window, updatedAt: row.updatedAt }, field, now)) {
    const next = { ...row }
    delete next[field]
    return next
  }
  return row
}

function pruneReport(row, now) {
  let next = row
  for (const field of FIELDS) next = pruneWindows(next, field, now)
  return next
}
const staleReport = (row) => ({ ...row, stale: true, ...Object.fromEntries(FIELDS.filter((field) => row[field]).map((field) => [field, { ...row[field], stale: true }])) })
const clampPercent = (value) => Math.min(100, Math.max(0, value))

function durationField(minutes) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return undefined
  if (minutes === 300) return 'fiveHour'
  if (minutes === 10080) return 'sevenDay'
  if (minutes === 1440) return 'daily'
  if (minutes >= 40320 && minutes <= 44640) return 'monthly'
  return undefined
}

function windowField(row) {
  const minutes = finiteNumber(row.windowMinutes)
  const byDuration = durationField(minutes)
  const byKind = row.kind === 'weekly' ? 'sevenDay' : row.kind === 'monthly' ? 'monthly' : row.kind === 'daily' ? 'daily' : undefined
  const bySlot = row.kind === 'session' && minutes === 300 ? 'fiveHour' : undefined
  if (minutes !== undefined) {
    if (byKind !== undefined) return byKind
    if (bySlot !== undefined) return bySlot
    if (byDuration !== undefined) return byDuration
    if (row.kind === 'product' || (row.kind === 'primary' && row.unit === 'usd')) return 'unscoped'
    return undefined
  }
  if (byKind !== undefined) return byKind
  if (row.kind === 'product' || (row.kind === 'primary' && row.unit === 'usd')) return 'unscoped'
  return undefined
}

export function mergePeriodWindow(current, candidate) {
  if (candidate === undefined || candidate === null || typeof candidate !== 'object') return current
  if (current === undefined || current === null || typeof current !== 'object') return undefined
  const currentStale = current.stale === true
  const candidateStale = candidate.stale === true
  if (currentStale !== candidateStale) return candidateStale ? current : candidate
  const currentPercent = finiteNumber(current.percent)
  const candidatePercent = finiteNumber(candidate.percent)
  if (currentPercent === undefined) return candidatePercent === undefined ? current : candidate
  if (candidatePercent === undefined) return current
  return candidatePercent > currentPercent ? candidate : current
}

function nativeWindowField(window) {
  if (window.kind === 'session') {
    return durationField(finiteNumber(window.durationMs) === undefined ? undefined : finiteNumber(window.durationMs) / 60_000) ?? 'unscoped'
  }
  if (window.kind === 'weekly') return 'sevenDay'
  return durationField(finiteNumber(window.durationMs) === undefined ? undefined : finiteNumber(window.durationMs) / 60_000) ?? 'unscoped'
}

function nativeWindowReport(window, base, now) {
  const resetAt = finiteNumber(window.resetsAt)
  const expired = resetAt !== undefined && resetAt > 0 && resetAt <= now
  const report = {
    percent: clampPercent(finiteNumber(window.usedPercent)),
    stale: base.stale || expired
  }
  if (resetAt !== undefined && resetAt > 0) report.resetAt = resetAt
  const scope = sanitizeText(window.scope)
  if (scope !== undefined) report.scope = scope
  return report
}

export function normalizeNativeUsage(account, provider, now = Date.now()) {
  const key = sanitizeText(account?.key)
  if (key === undefined) throw new Error('NATIVE_UNAVAILABLE')
  const base = {
    provider, accountId: key,
    ...(finiteNumber(account.index) !== undefined ? { accountIndex: finiteNumber(account.index) } : {}),
    ...(sanitizeText(account.account) !== undefined ? { accountLabel: sanitizeText(account.account) } : {})
  }
  if (account.error === 'logout') return { logout: true, ...base }
  const usage = account.usage
  if (usage === null || typeof usage !== 'object') return { failed: true, error: account.error ?? 'failed', ...base }
  if (usage.supported === false) return { unsupported: true, ...base }
  const fetchedAt = finiteNumber(usage.fetchedAt)
  const staleAt = finiteNumber(usage.staleAt)
  const aged = staleAt !== undefined && now > staleAt
  const stale = usage.stale === true || usage.refreshFailed === true || aged || (usage.fetchedAt !== undefined && fetchedAt === undefined)
  const report = {
    ...base,
    updatedAt: fetchedAt !== undefined && fetchedAt > 0 ? fetchedAt : null,
    status: stale ? 'stale' : 'ready',
    stale,
    ...(sanitizeText(usage.plan) !== undefined ? { plan: sanitizeText(usage.plan) } : {})
  }
  const groups = new Map()
  for (const window of Array.isArray(usage.windows) ? usage.windows : []) {
    if (window === null || typeof window !== 'object' || finiteNumber(window.usedPercent) === undefined) continue
    const field = nativeWindowField(window)
    const scope = sanitizeText(window.scope)
    const scoped = scope !== undefined && provider !== 'codex'
    const groupKey = scoped ? scope : ''
    const group = groups.get(groupKey) ?? { ...report, ...(groupKey.length > 0 ? { meterLabel: groupKey } : {}) }
    const reading = nativeWindowReport(window, report, now)
    group[field] = mergePeriodWindow(group[field], reading) ?? reading
    groups.set(groupKey, group)
  }
  const rows = groups.size > 0 ? [...groups.values()] : [{ ...report }]
  for (const row of rows) if (!hasData(row)) { row.noLimits = true; row.status = 'unknown' }
  return { rows }
}

export function normalizeNativeSnapshot(snapshot, now = Date.now()) {
  if (!snapshot?.accounts || typeof snapshot.accounts !== 'object' || Array.isArray(snapshot.accounts)) throw new Error('NATIVE_UNAVAILABLE')
  const reports = []
  for (const [provider, family] of Object.entries(snapshot.accounts)) {
    if (!FAMILIES.has(provider) || !Array.isArray(family?.accounts)) continue
    for (const [index, account] of family.accounts.entries()) {
      if (!account || typeof account !== 'object' || !sanitizeText(account.id)) continue
      const quota = account.quota ?? {}
      const updatedAt = finiteNumber(quota.updatedAt)
      const base = {
        provider, accountId: sanitizeText(account.id), accountIndex: index + 1,
        accountLabel: sanitizeText(account.account) ?? sanitizeText(quota.account),
        plan: sanitizeText(quota.planLabel) ?? sanitizeText(quota.planType) ?? sanitizeText(account.planLabel) ?? sanitizeText(account.planType),
        updatedAt: ['ready', 'stale'].includes(quota.status) && updatedAt && updatedAt > 0 ? updatedAt : null,
        status: quota.status === 'ready' ? 'ready' : quota.status === 'stale' ? 'stale' : 'unknown',
        stale: quota.status !== 'ready' || !updatedAt || now - updatedAt > STALE_MS
      }
      const groups = new Map()
      const balances = []
      for (const row of Array.isArray(quota.rows) ? quota.rows : []) {
        if (!row || row.kind === 'heading') continue
        const remaining = finiteNumber(row.remaining)
        if (row.kind === 'prepaid' && remaining !== undefined) {
          balances.push({ label: sanitizeText(row.product) ?? sanitizeText(row.key) ?? 'credits', remaining, unit: sanitizeText(row.unit) ?? 'credits' })
          continue
        }
        const field = windowField(row)
        const used = finiteNumber(row.usedPercent) ?? (finiteNumber(row.remainingPercent) !== undefined ? 100 - finiteNumber(row.remainingPercent) : undefined)
        if (!field || used === undefined) continue
        const product = row.kind === 'product' || provider === 'antigravity' ? sanitizeText(row.product) ?? '' : ''
        const group = groups.get(product) ?? { ...base, ...(product ? { meterLabel: product } : {}) }
        const resetAt = finiteNumber(row.resetAt)
        const expired = resetAt !== undefined && resetAt > 0 && resetAt <= now
        const window = {
          percent: clampPercent(used), stale: base.stale || expired,
          ...(resetAt !== undefined && resetAt > 0 ? { resetAt } : {}),
          ...(sanitizeText(row.unit) ? { unit: sanitizeText(row.unit) } : {}),
          ...(finiteNumber(row.used) !== undefined ? { used: finiteNumber(row.used) } : {}),
          ...(finiteNumber(row.total) !== undefined ? { limit: finiteNumber(row.total) } : {})
        }
        if (expired) group.stale = true
        group[field] = mergePeriodWindow(group[field], window) ?? window
        groups.set(product, group)
      }
      const rows = groups.size ? [...groups.values()] : [{ ...base }]
      if (balances.length) rows[0].balances = balances
      for (const row of rows) {
        if (!hasData(row)) { row.noLimits = true; row.status = 'unknown' }
        reports.push(row)
      }
    }
  }
  return { generatedAt: now, reports }
}

export async function requestNativeSnapshot(req, refresh = false, fetchFn = fetchLoopback) {
  const port = Number(req?.socket?.localPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('NATIVE_UNAVAILABLE')
  const origin = `http://127.0.0.1:${port}`
  const authority = typeof req.headers?.host === 'string' ? req.headers.host : `127.0.0.1:${port}`
  const call = async (method, payload) => {
    const response = await fetchFn(`${origin}/api/oauth-subs-auth/${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(55_000),
      headers: { 'content-type': 'application/json', host: authority, origin: `http://${authority}`, ...(typeof req.headers?.cookie === 'string' ? { cookie: req.headers.cookie } : {}) },
      body: JSON.stringify({ payload })
    })
    if (!response.ok) throw new Error('NATIVE_UNAVAILABLE')
    const body = await response.json()
    if (body?.result?.ok !== true) throw new Error('NATIVE_UNAVAILABLE')
    return body.result.value
  }
  let snapshot
  try {
    snapshot = await call('status', { fresh: refresh, revalidateQuota: !refresh })
  } catch {
    if (refresh || req === undefined) throw new Error('NATIVE_UNAVAILABLE')
    snapshot = await call('status', { fresh: false, revalidateQuota: false })
  }
  if (!snapshot?.accounts) throw new Error('NATIVE_UNAVAILABLE')
  {
    const now = Date.now()
    await Promise.all(Object.entries(snapshot.accounts).filter(([provider]) => FAMILIES.has(provider)).flatMap(([provider, family]) =>
      (Array.isArray(family?.accounts) ? family.accounts : []).filter((account) => sanitizeText(account?.id) && (refresh || account.quota?.status !== 'ready' || !finiteNumber(account.quota?.updatedAt) || now - finiteNumber(account.quota.updatedAt) >= TTL_MS)).map(async (account) => {
        const previous = account.quota
        let quota
        try { quota = await call('quota', { provider, id: account.id }) }
        catch { quota = { status: 'error' } }
        account.quota = (quota?.status !== 'ready' || !quota.rows?.length) && ['ready', 'stale'].includes(previous?.status) && previous.rows?.length
          ? { ...previous, status: 'stale' }
          : quota
      })
    ))
  }
  return snapshot
}

const OPENCODE_PROVIDER = 'opencode-go'
const OPENCODE_ORIGIN = 'https://opencode.ai'
const OPENCODE_TIMEOUT_MS = 15_000
const MICRO_CENTS = 100_000_000

function instantOf(value) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return finiteNumber(value)
}

function opencodeWindow(meter, now) {
  if (meter === null || typeof meter !== 'object') return undefined
  const usedMicroCents = finiteNumber(meter.usedMicroCents)
  const limitMicroCents = finiteNumber(meter.limitMicroCents)
  let percent = finiteNumber(meter.usagePercent) ?? finiteNumber(meter.usedPercent) ?? finiteNumber(meter.percent)
  if (percent === undefined && usedMicroCents !== undefined && limitMicroCents !== undefined && limitMicroCents > 0) percent = (usedMicroCents / limitMicroCents) * 100
  if (percent === undefined) return undefined
  const resetAt = instantOf(meter.resetsAt ?? meter.resetAt)
  const expired = resetAt !== undefined && resetAt > 0 && resetAt <= now
  return {
    percent: clampPercent(percent),
    stale: expired,
    ...(resetAt !== undefined && resetAt > 0 ? { resetAt } : {}),
    ...(usedMicroCents !== undefined && limitMicroCents !== undefined
      ? { used: usedMicroCents / MICRO_CENTS, limit: limitMicroCents / MICRO_CENTS, unit: 'usd' }
      : {})
  }
}

function opencodeBase(now) {
  return { provider: OPENCODE_PROVIDER, accountId: 'api-key', accountIndex: 1, updatedAt: now, status: 'ready', stale: false }
}

export function normalizeOpencodeGoConsole(payload, now = Date.now()) {
  const access = payload !== null && typeof payload === 'object' ? payload.access : undefined
  const meters = access !== null && typeof access === 'object' ? access.meters : undefined
  if (meters === null || typeof meters !== 'object' || Array.isArray(meters)) throw new Error('OPENCODE_UNAVAILABLE')
  const report = opencodeBase(now)
  const plan = sanitizeText(payload.renewalProduct) ?? sanitizeText(payload.product)
  if (plan !== undefined) report.plan = plan
  const windows = [
    ['fiveHour', meters.fiveHour ?? meters.fiveHours ?? meters.rolling],
    ['sevenDay', meters.week ?? meters.weekly],
    ['monthly', meters.month ?? meters.monthly]
  ]
  for (const [field, meter] of windows) {
    const window = opencodeWindow(meter, now)
    if (window !== undefined) report[field] = window
  }
  if (!hasData(report)) throw new Error('OPENCODE_UNAVAILABLE')
  return report
}

export function normalizeOpencodeGoPercent(payload, now = Date.now()) {
  const usage = payload !== null && typeof payload === 'object' ? payload.usage ?? payload : undefined
  if (usage === null || typeof usage !== 'object') throw new Error('OPENCODE_UNAVAILABLE')
  const report = opencodeBase(now)
  for (const [field, name] of [['fiveHour', 'rolling'], ['sevenDay', 'weekly'], ['monthly', 'monthly']]) {
    const window = opencodeWindow(usage[name], now)
    if (window !== undefined) report[field] = window
  }
  if (!hasData(report)) throw new Error('OPENCODE_UNAVAILABLE')
  return report
}

export async function fetchOpencodeGoUsage(apiKey, { fetchFn = fetch, now = Date.now } = {}) {
  const key = String(apiKey ?? '').trim()
  if (key.length === 0) throw new Error('OPENCODE_UNAVAILABLE')
  const headers = { authorization: `Bearer ${key}`, accept: 'application/json' }
  const request = async (url) => fetchFn(url, { headers, redirect: 'error', signal: AbortSignal.timeout(OPENCODE_TIMEOUT_MS) })
  try {
    const consoleResponse = await request(`${OPENCODE_ORIGIN}/console/api/go/status`)
    if (consoleResponse.ok) {
      try { return normalizeOpencodeGoConsole(await consoleResponse.json(), now()) } catch {}
    }
  } catch {}
  const percentResponse = await request(`${OPENCODE_ORIGIN}/zen/go/v1/usage`)
  if (!percentResponse.ok) throw new Error('OPENCODE_UNAVAILABLE')
  return normalizeOpencodeGoPercent(await percentResponse.json(), now())
}

const OPENROUTER_PROVIDER = 'openrouter'
const OPENROUTER_ORIGIN = 'https://openrouter.ai'
const OPENROUTER_TIMEOUT_MS = 15_000

function openrouterBase(now) {
  return { provider: OPENROUTER_PROVIDER, accountId: 'api-key', accountIndex: 1, accountLabel: 'DSH', updatedAt: now, status: 'ready', stale: false }
}

export function normalizeOpenrouterUsage(creditsPayload, keyPayload, now = Date.now()) {
  const credits = creditsPayload !== null && typeof creditsPayload === 'object' ? creditsPayload.data : undefined
  const keyInfo = keyPayload !== null && typeof keyPayload === 'object' ? keyPayload.data : undefined
  const balances = []
  const purchased = finiteNumber(credits?.total_credits)
  const spent = finiteNumber(credits?.total_usage)
  if (purchased !== undefined && spent !== undefined) {
    balances.push({ label: 'account', remaining: purchased - spent, used: spent, limit: purchased, unit: 'usd' })
  }
  const keyRemaining = finiteNumber(keyInfo?.limit_remaining)
  if (keyRemaining !== undefined) {
    const keyUsed = finiteNumber(keyInfo?.usage)
    const keyLimit = finiteNumber(keyInfo?.limit)
    balances.push({
      label: 'key', remaining: keyRemaining, unit: 'usd',
      ...(keyUsed !== undefined ? { used: keyUsed } : {}),
      ...(keyLimit !== undefined ? { limit: keyLimit } : {})
    })
  }
  if (balances.length === 0) throw new Error('OPENROUTER_UNAVAILABLE')
  return { ...openrouterBase(now), balances }
}

export async function fetchOpenrouterUsage(apiKey, { fetchFn = fetch, now = Date.now } = {}) {
  const key = String(apiKey ?? '').trim()
  if (key.length === 0) throw new Error('OPENROUTER_UNAVAILABLE')
  const headers = { authorization: `Bearer ${key}`, accept: 'application/json' }
  const request = async (path) => {
    try {
      const response = await fetchFn(`${OPENROUTER_ORIGIN}${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(OPENROUTER_TIMEOUT_MS) })
      if (!response.ok) return undefined
      return await response.json()
    } catch { return undefined }
  }
  const [credits, keyInfo] = await Promise.all([request('/api/v1/credits'), request('/api/v1/key')])
  const report = normalizeOpenrouterUsage(credits, keyInfo, now())
  if ((credits === undefined) !== (keyInfo === undefined)) return { ...report, status: 'stale', stale: true, partial: true }
  return report
}

const DEEPSEEK_PROVIDER = 'deepseek-official'
const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance'
const DEEPSEEK_TIMEOUT_MS = 15_000

function deepseekBase(now) {
  return { provider: DEEPSEEK_PROVIDER, accountId: 'api-key', accountIndex: 1, accountLabel: 'DSH', updatedAt: now, status: 'ready', stale: false }
}

function deepseekPeakAt(instant) {
  const date = new Date(instant)
  const day = date.getUTCDay()
  if (day === 0 || day === 6) return false
  const hour = date.getUTCHours()
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10)
}

function deepseekNextChange(instant) {
  const current = deepseekPeakAt(instant)
  let cursor = Math.floor(instant / 3_600_000) * 3_600_000 + 3_600_000
  for (let step = 0; step < 24 * 8; step += 1) {
    if (deepseekPeakAt(cursor) !== current) return cursor
    cursor += 3_600_000
  }
  return undefined
}

export function deepseekPricing(now = Date.now()) {
  const until = deepseekNextChange(now)
  return { pricing: deepseekPeakAt(now) ? 'peak' : 'off-peak', ...(until !== undefined ? { pricingUntil: until } : {}) }
}

export function normalizeDeepseekBalance(payload, now = Date.now()) {
  const info = Array.isArray(payload?.balance_infos) ? payload.balance_infos.find((entry) => entry !== null && typeof entry === 'object') : undefined
  const total = finiteNumber(info?.total_balance)
  const currency = sanitizeText(info?.currency)?.toLowerCase()
  if (total === undefined || currency === undefined) throw new Error('DEEPSEEK_UNAVAILABLE')
  const balances = [{ label: 'balance', remaining: total, unit: currency }]
  const granted = finiteNumber(info.granted_balance)
  if (granted !== undefined) balances.push({ label: 'granted', remaining: granted, unit: currency })
  const toppedUp = finiteNumber(info.topped_up_balance)
  if (toppedUp !== undefined) balances.push({ label: 'topped up', remaining: toppedUp, unit: currency })
  return { ...deepseekBase(now), ...deepseekPricing(now), balances }
}

export async function fetchDeepseekBalance(apiKey, { fetchFn = fetch, now = Date.now } = {}) {
  const key = String(apiKey ?? '').trim()
  if (key.length === 0) throw new Error('DEEPSEEK_UNAVAILABLE')
  const response = await fetchFn(DEEPSEEK_BALANCE_URL, {
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(DEEPSEEK_TIMEOUT_MS)
  })
  if (!response.ok) throw new Error('DEEPSEEK_UNAVAILABLE')
  return normalizeDeepseekBalance(await response.json(), now())
}

const OLLAMA_PROVIDER = 'ollama'
const OLLAMA_BALANCE_URL = 'https://ollama.com/api/balance'
const OLLAMA_TIMEOUT_MS = 15_000

function ollamaBase(now) {
  return { provider: OLLAMA_PROVIDER, accountId: 'api-key', accountIndex: 1, accountLabel: 'Cloud', updatedAt: now, status: 'ready', stale: false }
}

function ollamaWindow(entry, now) {
  if (entry === null || typeof entry !== 'object') return undefined
  const remaining = finiteNumber(entry.remaining_percent)
  if (remaining === undefined || remaining < 0 || remaining > 100) return undefined
  const resetAt = instantOf(entry.resets_at)
  const expired = resetAt !== undefined && resetAt > 0 && resetAt <= now
  return {
    percent: clampPercent(100 - remaining),
    stale: expired,
    ...(resetAt !== undefined && resetAt > 0 ? { resetAt } : {})
  }
}

export function normalizeOllamaCloudBalance(payload, now = Date.now()) {
  const included = payload !== null && typeof payload === 'object' ? payload.included : undefined
  const report = ollamaBase(now)
  const session = ollamaWindow(included?.session, now)
  const weekly = ollamaWindow(included?.weekly, now)
  if (session !== undefined) report.fiveHour = session
  if (weekly !== undefined) report.sevenDay = weekly
  const purchased = finiteNumber(payload?.purchased?.balance_usd)
  if (purchased !== undefined) report.balances = [{ label: 'purchased', remaining: purchased, unit: 'usd' }]
  if (!hasData(report)) throw new Error('OLLAMA_UNAVAILABLE')
  return report
}

export async function fetchOllamaCloudUsage(apiKey, { fetchFn = fetch, now = Date.now } = {}) {
  const key = String(apiKey ?? '').trim()
  if (key.length === 0) throw new Error('OLLAMA_UNAVAILABLE')
  const response = await fetchFn(OLLAMA_BALANCE_URL, {
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS)
  })
  if (!response.ok) throw new Error('OLLAMA_UNAVAILABLE')
  return normalizeOllamaCloudBalance(await response.json(), now())
}

const SUBSCRIPTIONS_SOURCE = 'dsh-subscriptions'
const BRIDGE_SOURCE = 'dsh-oauth-subs'
const KNOWN_NATIVE_PROVIDERS = new Set(['codex', 'claude', 'grok', 'copilot', 'antigravity', ...FAMILIES])
const ROUTE_ABSENT_CODES = new Set(['NATIVE_ROUTE_ABSENT', 'NATIVE_UNAVAILABLE', 'NATIVE_TRANSPORT_UNAVAILABLE'])
const NATIVE_ABSENCE_MARKERS = ['NATIVE_ROUTE_ABSENT', 'NATIVE_TRANSPORT_UNAVAILABLE']

export function nativeSubscriptionsProvider(account, provider, now = Date.now()) {
  if (account.error === 'timeout') return { status: 'timeout' }
  const normalized = normalizeNativeUsage(account, provider, now)
  if (normalized.logout === true) return { status: 'logout' }
  if (normalized.unsupported === true) return { status: 'unsupported' }
  if (normalized.failed === true) return { status: 'failed' }
  return { status: 'ready', reports: normalized.rows }
}

function routeAbsent(error) {
  if (error === undefined || error === null || typeof error !== 'object') return false
  if (ROUTE_ABSENT_CODES.has(error.code)) return true
  return typeof error.message === 'string' && NATIVE_ABSENCE_MARKERS.includes(error.message.trim())
}

export class NativeInvalidSnapshot extends Error {
  constructor() {
    super('NATIVE_INVALID_SNAPSHOT')
    this.name = 'NativeInvalidSnapshot'
    this.code = 'NATIVE_INVALID_SNAPSHOT'
  }
}

export class NativeAuthRejected extends Error {
  constructor() {
    super('NATIVE_AUTH_REJECTED')
    this.name = 'NativeAuthRejected'
    this.code = 'NATIVE_AUTH_REJECTED'
  }
}

export const SOURCE_TIMEOUT_BOUNDS = { minMs: 250, maxMs: 60_000, defaultMs: 20_000 }
export const SOURCE_POLL_BOUNDS = { minMs: 15_000, maxMs: 30 * 60_000, defaultMs: 60_000 }
const SOURCE_NAMES = { subscriptions: 'dsh-subscriptions', bridge: 'dsh-oauth-subs' }
const SOURCE_TIMEOUT_CODES = {
  subscriptions: 'NATIVE_TIMEOUT',
  bridge: 'NATIVE_TIMEOUT',
  opencode: 'OPENCODE_TIMEOUT',
  openrouter: 'OPENROUTER_TIMEOUT',
  deepseek: 'DEEPSEEK_TIMEOUT',
  ollama: 'OLLAMA_TIMEOUT'
}
const TIMEOUT_CODE_PATTERN = /_TIMEOUT$/

function boundNumber(value, bounds, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(bounds.maxMs, Math.max(bounds.minMs, Math.trunc(parsed)))
}

export function clampSourceTimeout(value) {
  return boundNumber(value, SOURCE_TIMEOUT_BOUNDS, SOURCE_TIMEOUT_BOUNDS.defaultMs)
}

export function clampPollInterval(value) {
  return boundNumber(value, SOURCE_POLL_BOUNDS, SOURCE_POLL_BOUNDS.defaultMs)
}

export function credentialFingerprint(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) return undefined
  return createHash('sha256').update(`dsh-sub-limits:${text}`).digest('hex').slice(0, 12)
}

export class SourceTimeout extends Error {
  constructor(code) {
    super('source timed out')
    this.name = 'SourceTimeout'
    this.code = code && TIMEOUT_CODE_PATTERN.test(code) ? code : 'NATIVE_TIMEOUT'
  }
}

export class CredentialUnavailable extends Error {
  constructor() {
    super('CREDENTIAL_BACKEND_UNAVAILABLE')
    this.name = 'CredentialUnavailable'
    this.code = 'CREDENTIAL_BACKEND_UNAVAILABLE'
    this.reason = 'credentials'
  }
}

async function runBounded(fn, timeoutMs) {
  let timer
  const controller = new AbortController()
  const budget = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new SourceTimeout('NATIVE_TIMEOUT'))
    }, timeoutMs)
  })
  try {
    return await Promise.race([fn(controller.signal), budget])
  } finally {
    clearTimeout(timer)
  }
}

const okStatus = (at) => ({ state: 'ok', at })
const sourceStatus = (state, code, at) => ({ state, ...(code === undefined ? {} : { code }), ...(at === undefined ? {} : { at }) })

function failureCode(error, timeoutCode) {
  if (error instanceof SourceTimeout) return timeoutCode
  if (error === undefined || error === null || typeof error !== 'object') return undefined
  if (error instanceof CredentialUnavailable) return error.code
  if (typeof error.code === 'string' && error.code.length > 0) return error.code
  const message = typeof error.message === 'string' ? error.message.trim() : ''
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : undefined
}

function classifyFailure(error) {
  const code = failureCode(error)
  if (error instanceof SourceTimeout) return { state: 'timeout', code }
  if (error instanceof NativeAuthRejected || (error !== undefined && error !== null && error.code === 'NATIVE_AUTH_REJECTED')) return { state: 'refused', code: 'NATIVE_AUTH_REJECTED' }
  if (error !== undefined && error !== null && error.reason === 'budget') return { state: 'timeout', code: 'NATIVE_BUDGET_EXCEEDED' }
  return { state: 'refused', code }
}

function rowProviderIdentityOk(row) {
  if (!KEYED_PROVIDERS.has(row.provider)) return true
  const identity = typeof row.credential === 'string' ? row.credential : row.keyId
  return typeof identity === 'string' && /^[a-f0-9]{8,32}$/.test(identity)
}

function poolKeyOf(row) {
  const pools = Array.isArray(row.pools) ? row.pools : row.meterLabel !== undefined ? [row.meterLabel] : []
  return pools.filter((pool) => typeof pool === 'string' && pool.length > 0).join('\u0001')
}

function snapshotKeyed(row) {
  if (poolKeyOf(row).length === 0) return row
  return { ...row, pools: Array.isArray(row.pools) ? row.pools : [row.meterLabel] }
}

function dedupeByAccount(rows) {
  const seen = new Map()
  for (const row of rows ?? []) {
    const key = `${row.provider}\0${row.accountId}\0${poolKeyOf(row)}`
    const existing = seen.get(key)
    if (existing === undefined) { seen.set(key, row); continue }
    const fresh = row.updatedAt !== null && existing.updatedAt !== null ? row.updatedAt >= existing.updatedAt : existing.updatedAt === null
    seen.set(key, fresh ? { ...existing, ...row } : existing)
  }
  return [...seen.values()]
}

function mergeRestored(live, restored, lastGood = new Map()) {
  if ((!Array.isArray(restored) || restored.length === 0) && lastGood.size === 0) return live
  const scorePrevious = (candidate) => (candidate.native === true ? 2 : 0) + (rowHasData(candidate) ? 1 : 0)
  const seenPrevious = new Map()
  for (const row of [...(restored ?? []), ...[...lastGood.values()].flat()]) {
    if (row === null || typeof row !== 'object') continue
    const key = `${row.provider}\0${row.accountId}\0${poolKeyOf(row)}`
    const existing = seenPrevious.get(key)
    if (existing === undefined) { seenPrevious.set(key, row); continue }
    if (scorePrevious(row) > scorePrevious(existing)) seenPrevious.set(key, row)
  }
  const previousRows = [...seenPrevious.values()]
  const liveKeys = new Set()
  for (const row of live) for (const field of ['fiveHour', 'sevenDay', 'monthly', 'daily', 'unscoped']) if (row[field]) liveKeys.add(`${row.provider}\0${row.accountId}\0${field}`)
  const out = dedupeByAccount(live.map((row) => ({ ...row })))
  const byAccount = new Map()
  for (const row of out) {
    const key = `${row.provider}\0${row.accountId}\0${poolKeyOf(row)}`
    byAccount.set(key, [...(byAccount.get(key) ?? []), row])
  }
  for (const previous of previousRows) {
    if (!rowHasData(previous)) continue
    if (!live.some((row) => row.provider === previous.provider && row.status !== 'absent')) continue
    const key = `${previous.provider}\0${previous.accountId}\0${poolKeyOf(previous)}`
    const same = byAccount.get(key)
    const fresh = { ...previous, stale: true }
    if (same === undefined || same.length === 0) {
      const row = { ...fresh }
      for (const field of ['fiveHour', 'sevenDay', 'monthly', 'daily', 'unscoped']) if (row[field]) row[field] = { ...row[field], stale: true }
      out.push(row)
      byAccount.set(key, [row])
      continue
    }
    const target = same[0]
    let merged = false
    const failureMarksStale = target.status !== 'ready' || target.stale === true
    for (const field of ['fiveHour', 'sevenDay', 'monthly', 'daily', 'unscoped']) {
      if (!previous[field]) continue
      const live = liveKeys.has(`${previous.provider}\0${previous.accountId}\0${field}`)
      if (live && !failureMarksStale) continue
      target[field] = { ...(live && target[field] ? target[field] : previous[field]), ...(live && target[field]?.resetAt !== undefined ? { resetAt: target[field].resetAt } : {}), stale: true }
      merged = true
    }
    if (merged) {
      if (!target.updatedAt && previous.updatedAt) target.updatedAt = previous.updatedAt
      if (target.status === 'ready') target.status = 'stale'
      target.stale = true
    }
  }
  return out
}

function normalizeSourceStatuses(providers) {
  if (providers === null || typeof providers !== 'object' || Array.isArray(providers)) return undefined
  const out = {}
  for (const [key, value] of Object.entries(providers)) {
    const clean = sanitizeProviderStatus(value)
    if (clean !== undefined) out[key] = clean
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function createProviderUsage({
  snapshotPath = undefined,
  home = undefined,
  profile = undefined,
  requestSnapshot = requestNativeSnapshot,
  nativeSnapshot = undefined,
  now = Date.now,
  configuredProviders = () => [],
  opencodeKey = async () => undefined,
  fetchOpencode = fetchOpencodeGoUsage,
  openrouterKey = async () => undefined,
  fetchOpenrouter = fetchOpenrouterUsage,
  deepseekKey = async () => undefined,
  fetchDeepseek = fetchDeepseekBalance,
  ollamaKey = async () => undefined,
  fetchOllama = fetchOllamaCloudUsage,
  sourceTimeoutMs = undefined,
  pollIntervalMs = undefined
} = {}) {
  const timeoutMs = clampSourceTimeout(sourceTimeoutMs)
  const pollMs = clampPollInterval(pollIntervalMs)
  const profileHome = typeof home === 'string' && home.trim().length > 0
    ? home.trim()
    : typeof profile === 'string' && profile.trim().length > 0 ? profile.trim() : undefined
  const targetPath = typeof snapshotPath === 'string' && snapshotPath.length > 0 ? snapshotPath : undefined
  const snapshots = targetPath === undefined && profileHome === undefined
    ? null
    : createSnapshotStore({ ...(targetPath === undefined ? {} : { snapshotPath: targetPath }), ...(profileHome === undefined ? {} : { profile: profileHome }), now })

  let cached = { source: BRIDGE_SOURCE, generatedAt: null, reports: [] }
  let opencode = null
  let openrouter = null
  let deepseek = null
  let ollama = null
  let opencodeKeyId
  let openrouterKeyId
  let deepseekKeyId
  let ollamaKeyId
  let expiresAt = 0
  let inFlight = null
  let inFlightForced = false
  let restored = []
  let restoredLoaded = false
  let lastEnumerated = []
  const storage = []
  const priorBridge = new Map()
  const priorSubscriptions = new Map()

  const remember = (store, rows) => {
    if (store === priorSubscriptions && cached.authoritativeEmpty === true) return
    for (const row of rows) {
      if (!rowHasData(row) || !KNOWN_NATIVE_PROVIDERS.has(row.provider)) continue
      const saved = { ...row }
      delete saved.stale
      for (const field of FIELDS) if (saved[field]) delete saved[field].stale
      const key = accountKey(saved)
      const previous = store.get(key) ?? []
      const merged = saved.updatedAt !== null && previous.length > 0 && previous[0].updatedAt !== null && previous[0].updatedAt > saved.updatedAt ? { ...saved, updatedAt: previous[0].updatedAt, ...Object.fromEntries(FIELDS.filter((field) => previous[0][field]).map((field) => [field, previous[0][field]])) } : saved
      for (const field of FIELDS) if (merged[field]) delete merged[field].stale
      store.set(key, [merged])
    }
  }
  let authRejected = false

  const carriedNativeRows = (failure, failureState) => {
    const refused = failureState !== undefined && failureState.state === 'refused'
    const code = refused ? failureState.code : undefined
    if (code === 'NATIVE_AUTH_REJECTED') return []
    const authoritativeEmpty = cached.authoritativeEmpty === true
    if (authoritativeEmpty) return []
    const previous = [
      ...(cached.reports ?? []).filter((row) => KNOWN_NATIVE_PROVIDERS.has(row.provider)),
      ...restored.filter((row) => KNOWN_NATIVE_PROVIDERS.has(row.provider))
    ]
    const status = failureState !== undefined && failureState.state === 'timeout' ? 'timeout' : 'stale'
    return carriedBridge(previous.map((row) => ({ ...row, status: rowHasData(row) ? status : row.status ?? 'unknown' })))
  }

  const reconcileCodexIdentities = (providers) => {
    const accounts = providers?.codex?.accounts
    if (!Array.isArray(accounts) || accounts.length === 0) return
    const current = new Map()
    const labels = new Map()
    for (const account of accounts) {
      const key = sanitizeText(account?.key)
      if (key === undefined) continue
      current.set(key, account)
      const label = sanitizeText(account?.account)?.toLowerCase()
      if (label !== undefined) labels.set(label, [...(labels.get(label) ?? []), account])
    }
    const migrate = (row) => {
      if (row?.provider !== 'codex' || current.has(row.accountId)) return row
      const label = sanitizeText(row.accountLabel)?.toLowerCase()
      const matches = label === undefined ? [] : labels.get(label) ?? []
      if (matches.length !== 1) return undefined
      const account = matches[0]
      return {
        ...row,
        accountId: account.key,
        accountIndex: finiteNumber(account.index) ?? row.accountIndex,
        ...(sanitizeText(account.account) === undefined ? {} : { accountLabel: sanitizeText(account.account) })
      }
    }
    const reconciled = new Map()
    for (const rows of priorSubscriptions.values()) {
      for (const row of rows) {
        const next = migrate(row)
        if (next === undefined) continue
        const key = accountKey(next)
        reconciled.set(key, [...(reconciled.get(key) ?? []), next])
      }
    }
    priorSubscriptions.clear()
    for (const [key, rows] of reconciled) priorSubscriptions.set(key, dedupeByAccount(rows))
    restored = dedupeByAccount(restored.map(migrate).filter((row) => row !== undefined))
    cached.reports = dedupeByAccount((cached.reports ?? []).map(migrate).filter((row) => row !== undefined))
  }
  const carriedSubscriptions = () => [...priorSubscriptions.values()].filter((rows) => rows.some((row) => rowHasData(row))).map((rows) => rows.map((row) => ({ ...staleReport(row), status: 'stale' }))).flat()
  const carriedBridge = (rows) => rows.map((row) => ({ ...staleReport(row), status: rowHasData(row) ? 'stale' : 'unknown' }))

  const loadRestored = async () => {
    if (restoredLoaded) return
    restoredLoaded = true
    if (snapshots === null) {
      remember(priorBridge, cached.reports ?? [])
      return
    }
    const read = await snapshots.load(profileHome === undefined ? {} : { home: profileHome })
    if (read.status === 'refused') {
      storage.push('load-refused')
      return
    }
    const legacyRead = read.status === 'legacy'
    if (legacyRead) storage.push('load-legacy')
    if (read.snapshot === null) return
    const ageMs = finiteNumber(read.snapshot.savedAt) !== undefined && finiteNumber(read.snapshot.savedAt) > 0 ? now() - finiteNumber(read.snapshot.savedAt) : undefined
    const ttlAlive = ageMs === undefined || ageMs <= RESTORE_TTL_MS
    let rows = (read.snapshot.reports ?? []).map((row) => pruneReport(row, now()))
    if (!ttlAlive) {
      storage.push('restore-expired')
      restored = []
      return
    }
    rows = rows.filter((row) => !RETIRED_PROVIDERS.has(row.provider))
    const identified = rows.filter((row) => rowProviderIdentityOk(row))
    const unidentified = rows.length - identified.length
    if (unidentified > 0) storage.push('identity', `unidentified=${unidentified}`)
    restored = identified
    rows = identified
    cached = {
      source: read.snapshot.source,
      ...(read.snapshot.nativeSource === undefined ? {} : { nativeSource: read.snapshot.nativeSource }),
      generatedAt: read.snapshot.generatedAt,
      stale: true,
      restored: true,
      reports: rows.map((row) => ({ ...staleReport(row), status: rowHasData(row) ? 'stale' : 'unknown' }))
    }
    if (read.snapshot.source === SUBSCRIPTIONS_SOURCE) remember(priorSubscriptions, rows)
    else remember(priorBridge, rows)
    for (const row of rows) {
      const keyId = typeof row.keyId === 'string' ? row.keyId : undefined
      if (row.provider === OPENCODE_PROVIDER) {
        opencode = rowHasData(row) ? { ...row, stale: true } : null
        if (keyId !== undefined) opencodeKeyId = keyId
      } else if (row.provider === OPENROUTER_PROVIDER) {
        openrouter = rowHasData(row) ? { ...row, stale: true } : null
        if (keyId !== undefined) openrouterKeyId = keyId
      } else if (row.provider === DEEPSEEK_PROVIDER) {
        deepseek = rowHasData(row) ? { ...row, stale: true } : null
        if (keyId !== undefined) deepseekKeyId = keyId
      }
    }
  }

  const resolveCredential = async (resolver) => {
    let value
    try {
      value = await resolver()
    } catch {
      return { status: 'unavailable' }
    }
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (trimmed.length === 0) return { status: 'absent' }
    return { status: 'present', key: trimmed, keyId: credentialFingerprint(trimmed) }
  }

  const collectOpencode = async () => {
    const credential = await resolveCredential(opencodeKey)
    if (credential.status === 'unavailable') return { state: 'unavailable', credential: 'error' }
    if (credential.status === 'absent') return { state: 'absent', credential: 'absent', keyId: undefined }
    if (opencodeKeyId !== undefined && credential.keyId !== opencodeKeyId) { opencode = null; restored = restored.filter((row) => row.provider !== OPENCODE_PROVIDER) }
    try {
      const report = await runBounded(async () => fetchOpencode(credential.key, { now }), timeoutMs)
      return { state: 'ok', report: { ...report, keyId: credential.keyId, credential: credential.keyId }, keyId: credential.keyId }
    } catch (error) {
      opencodeKeyId = credential.keyId
      const failure = classifyFailure(error)
      return { state: failure.state, code: failure.code ?? SOURCE_TIMEOUT_CODES.opencode, keyId: credential.keyId }
    }
  }

  const collectOpenrouter = async () => {
    if (!configuredProviders().includes(OPENROUTER_PROVIDER)) return { state: 'absent', configured: false }
    const credential = await resolveCredential(openrouterKey)
    if (credential.status === 'unavailable') return { state: 'unavailable', credential: 'error', keyId: openrouterKeyId }
    if (credential.status === 'absent') return { state: 'absent', credential: 'absent', keyId: undefined }
    if (openrouterKeyId !== undefined && credential.keyId !== openrouterKeyId) { openrouter = null; restored = restored.filter((row) => row.provider !== OPENROUTER_PROVIDER) }
    try {
      const report = await runBounded(async () => fetchOpenrouter(credential.key, { now }), timeoutMs)
      const state = report.partial === true ? 'degraded' : 'ok'
      return { state, report: { ...report, keyId: credential.keyId, credential: credential.keyId }, keyId: credential.keyId, ...(state === 'degraded' ? { code: 'OPENROUTER_PARTIAL' } : {}) }
    } catch (error) {
      openrouterKeyId = credential.keyId
      const failure = classifyFailure(error)
      return { state: failure.state, code: failure.code ?? SOURCE_TIMEOUT_CODES.openrouter, keyId: credential.keyId }
    }
  }

  const collectDeepseek = async () => {
    if (!configuredProviders().includes(DEEPSEEK_PROVIDER)) return { state: 'absent', configured: false }
    const credential = await resolveCredential(deepseekKey)
    if (credential.status === 'unavailable') return { state: 'unavailable', credential: 'error', keyId: deepseekKeyId }
    if (credential.status === 'absent') return { state: 'absent', credential: 'absent', keyId: undefined }
    if (deepseekKeyId !== undefined && credential.keyId !== deepseekKeyId) { deepseek = null; restored = restored.filter((row) => row.provider !== DEEPSEEK_PROVIDER) }
    try {
      const report = await runBounded(async () => fetchDeepseek(credential.key, { now }), timeoutMs)
      return { state: 'ok', report: { ...report, keyId: credential.keyId, credential: credential.keyId }, keyId: credential.keyId }
    } catch (error) {
      deepseekKeyId = credential.keyId
      const failure = classifyFailure(error)
      return { state: failure.state, code: failure.code ?? SOURCE_TIMEOUT_CODES.deepseek, keyId: credential.keyId }
    }
  }

  const collectOllama = async () => {
    const credential = await resolveCredential(ollamaKey)
    if (credential.status === 'unavailable') return { state: 'unavailable', credential: 'error', keyId: ollamaKeyId }
    if (credential.status === 'absent') return { state: 'absent', credential: 'absent', keyId: undefined }
    if (ollamaKeyId !== undefined && credential.keyId !== ollamaKeyId) { ollama = null; restored = restored.filter((row) => row.provider !== OLLAMA_PROVIDER) }
    try {
      const report = await runBounded(async () => fetchOllama(credential.key, { now }), timeoutMs)
      return { state: 'ok', report: { ...report, keyId: credential.keyId, credential: credential.keyId }, keyId: credential.keyId }
    } catch (error) {
      ollamaKeyId = credential.keyId
      const failure = classifyFailure(error)
      return { state: failure.state, code: failure.code ?? SOURCE_TIMEOUT_CODES.ollama, keyId: credential.keyId }
    }
  }

  const collectBridge = async (req, refresh) => {
    const incoming = normalizeNativeSnapshot(await requestSnapshot(req, refresh), now())
    const accounts = new Map()
    for (const row of incoming.reports) accounts.set(accountKey(row), [...(accounts.get(accountKey(row)) ?? []), row])
    const reports = []
    for (const rows of accounts.values()) {
      const modern = priorSubscriptions.get(accountKey(rows[0]))
      const previous = priorBridge.get(accountKey(rows[0]))
      if (modern?.length && modern.some((row) => rowHasData(row))) {
        reports.push(...modern.map((row) => ({ ...staleReport(row), status: 'stale' })))
        continue
      }
      if (rows.every((row) => row.status !== 'ready' || !rowHasData(row)) && previous?.length) {
        reports.push(...previous.map((row) => ({ ...staleReport(row), status: 'stale' })))
      } else reports.push(...rows)
    }
    const fresh = new Set(incoming.reports)
    for (const row of reports) if (!fresh.has(row)) row.carried = true
    return { source: BRIDGE_SOURCE, nativeSource: 'bridge', generatedAt: incoming.generatedAt, reports, stale: reports.some((row) => row.stale) }
  }

  const collectSubscriptions = async (req, refresh) => {
    const snapshot = await nativeSnapshot(req, refresh)
    if (snapshot !== null && typeof snapshot === 'object' && snapshot.failed === 'auth') throw Object.assign(new NativeAuthRejected(), { reason: 'auth' })
    if (snapshot === null || typeof snapshot !== 'object' || snapshot.providers === null || typeof snapshot.providers !== 'object' || Array.isArray(snapshot.providers)) throw new NativeInvalidSnapshot()
    reconcileCodexIdentities(snapshot.providers)
    const reports = []
    for (const [provider, entry] of Object.entries(snapshot.providers)) {
      if (entry === null || typeof entry !== 'object' || !Array.isArray(entry.accounts)) continue
      for (const account of entry.accounts) {
        if (account === null || typeof account !== 'object') continue
        const state = nativeSubscriptionsProvider(account, provider, now())
        if (state.status === 'ready') { reports.push(...state.reports); continue }
        if (state.status === 'logout') {
          priorSubscriptions.delete(`${provider}\0${sanitizeText(account.key) ?? ''}`)
          continue
        }
        const previous = priorSubscriptions.get(`${provider}\0${sanitizeText(account.key) ?? ''}`)
        if (state.status === 'unsupported') {
          reports.push({ provider, accountId: sanitizeText(account.key), accountIndex: finiteNumber(account.index) ?? 1, updatedAt: null, status: 'unsupported', stale: true })
          continue
        }
        if (previous?.length) {
          reports.push(...previous.map((row) => ({ ...staleReport(row), status: 'stale' })))
          continue
        }
        reports.push({
          provider,
          accountId: sanitizeText(account.key),
          accountIndex: finiteNumber(account.index) ?? 1,
          ...(sanitizeText(account.account) !== undefined ? { accountLabel: sanitizeText(account.account) } : {}),
          updatedAt: null,
          status: state.status === 'timeout' ? 'timeout' : 'unknown',
          stale: true
        })
      }
    }
    remember(priorSubscriptions, reports)
    lastEnumerated = Object.keys(snapshot.providers)
    const generatedAt = finiteNumber(snapshot.fetchedAt) ?? now()
    return { source: SUBSCRIPTIONS_SOURCE, nativeSource: 'subscriptions', generatedAt, reports, accountsSeen: Object.values(snapshot.providers).reduce((total, entry) => total + (Array.isArray(entry?.accounts) ? entry.accounts.length : 0), 0), stale: reports.some((row) => row.stale) }
  }

  const nativeSource = async (req, refresh) => {
    let failure
    if (typeof nativeSnapshot === 'function') {
      try {
        const next = await collectSubscriptions(req, refresh)
        return { kind: 'subscriptions', next }
      } catch (modernError) {
        failure = modernError
      }
    }
    if (failure !== undefined && !routeAbsent(failure)) return { kind: 'failed', failure, bridged: false }
    try {
      const next = await collectBridge(req, refresh)
      remember(priorBridge, next.reports)
      return { kind: 'bridge', next }
    } catch (bridgeError) {
      return { kind: 'failed', failure: failure ?? bridgeError, bridged: failure === undefined || failure === null }
    }
  }

  const runSource = async (code, fn) => {
    try {
      const value = await runBounded(fn, timeoutMs)
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: error instanceof SourceTimeout ? new SourceTimeout(code) : error }
    }
  }

  const earlyResult = (reads, settled, pending, at) => {
    const valueAt = (index) => {
      const entry = settled[index]
      if (entry === undefined || entry.status !== 'fulfilled' || entry.value === PENDING_SOURCE) return { state: 'pending' }
      return entry.value !== null && typeof entry.value === 'object' && '__rejected' in entry.value ? { state: 'refused' } : entry.value
    }
    const states = { opencode: valueAt(0), openrouter: valueAt(1), deepseek: valueAt(2), ollama: valueAt(3) }
    const fresh = { [OPENCODE_PROVIDER]: states.opencode, [OPENROUTER_PROVIDER]: states.openrouter, [DEEPSEEK_PROVIDER]: states.deepseek, [OLLAMA_PROVIDER]: states.ollama }
    const lastGood = { [OPENCODE_PROVIDER]: opencode, [OPENROUTER_PROVIDER]: openrouter, [DEEPSEEK_PROVIDER]: deepseek, [OLLAMA_PROVIDER]: ollama }
    const quickRows = readsState.quick ?? {}
    const snapshotRows = []
    for (const provider of [OPENCODE_PROVIDER, OPENROUTER_PROVIDER, DEEPSEEK_PROVIDER, OLLAMA_PROVIDER]) {
      const entry = fresh[provider]
      if (['ok', 'degraded'].includes(entry.state) && entry.report !== undefined && rowHasData(entry.report)) { snapshotRows.push(snapshotKeyed(entry.report)); continue }
      const ready = quickRows[EARLY_SOURCE_KEYS[provider]]
      if (ready !== undefined && rowHasData(ready)) { snapshotRows.push(snapshotKeyed({ ...ready, credential: ready.keyId ?? ready.credential })); continue }
      if (['refused', 'timeout', 'unavailable', 'pending'].includes(entry.state)) {
        const row = lastGood[provider]
        if (row !== null && rowHasData(row) && row.credential !== undefined && row.credential === entry.keyId) snapshotRows.push(snapshotKeyed({ ...staleReport(row), status: 'stale' }))
      }
    }
    const nativeRows = carriedBridge((cached.reports ?? []).filter((row) => KNOWN_NATIVE_PROVIDERS.has(row.provider)))
    const providers = {}
    for (const [key, entry] of [[OPENCODE_PROVIDER, states.opencode], [OPENROUTER_PROVIDER, states.openrouter], [DEEPSEEK_PROVIDER, states.deepseek], [OLLAMA_PROVIDER, states.ollama]]) {
      if (entry.state === 'ok') providers[key] = okStatus(at)
      else if (entry.state === 'absent') providers[key] = { state: 'absent' }
      else if (entry.state !== 'pending') providers[key] = sourceStatus(entry.state, entry.code, at)
    }
    return {
      source: cached.source === BRIDGE_SOURCE ? BRIDGE_SOURCE : SUBSCRIPTIONS_SOURCE,
      nativeSource: cached.source === BRIDGE_SOURCE ? 'bridge' : 'subscriptions',
      generatedAt: cached.generatedAt ?? at,
      stale: true,
      partial: true,
      partialEarly: true,
      earlyAt: at,
      pending: ['subscriptions', ...Object.entries(states).filter(([, entry]) => entry.state === 'pending').map(([key]) => key)],
      code: undefined,
      reports: mergeRestored([...nativeRows, ...snapshotRows], [], new Map()).map((row) => pruneReport(row, at)),
      providers,
      sources: { [cached.source === BRIDGE_SOURCE ? SOURCE_NAMES.bridge : SOURCE_NAMES.subscriptions]: { state: 'pending', at } }
    }
  }

  const nativeStatus = (result, reports, at) => {
    const providers = reports.filter((row) => KNOWN_NATIVE_PROVIDERS.has(row.provider))
    const perProvider = {}
    const nativeProviders = new Set(providers.map((row) => row.provider))
    const allNativeProviders = new Set([...nativeProviders, ...(restored ?? []).map((row) => row.provider), ...(cached.reports ?? []).map((row) => row.provider)].filter((provider) => KNOWN_NATIVE_PROVIDERS.has(provider)))
    const enumerated = nativeProviders.size > 0

    if (result.ok) {
      for (const provider of allNativeProviders) {
        const rows = providers.filter((row) => row.provider === provider)
        const usable = rows.some((row) => row.status !== 'unknown' && row.status !== 'unsupported' && (rowHasData(row) || row.noLimits === true))
        perProvider[provider] = usable
          ? okStatus(at)
          : sourceStatus(rows.some((row) => row.status === 'unsupported') ? 'unsupported' : 'degraded', 'NATIVE_NO_DATA', at)
      }
      return perProvider
    }
    const failure = classifyFailure(result.error)
    const code = failure.state === 'timeout' ? 'NATIVE_TIMEOUT' : failure.code
    const targets = new Set([...nativeProviders, ...(cached.reports ?? []).map((row) => row.provider), ...(restored ?? []).map((row) => row.provider), ...(lastEnumerated ?? [])])
    for (const provider of targets) {
      if (KNOWN_NATIVE_PROVIDERS.has(provider)) perProvider[provider] = sourceStatus(failure.state, code, at)
    }
    return perProvider
  }

  const configuredStatus = (key, result, at) => (result.ok
    ? okStatus(at)
    : sourceStatus(classifyFailure(result.error).state === 'timeout' ? 'timeout' : 'refused', failureCode(result.error) ?? SOURCE_TIMEOUT_CODES[key], at))

  const publicReport = (row) => {
    if (row === null || typeof row !== 'object') return row
    const visible = { ...row }
    delete visible.credential
    delete visible.keyId
    return visible
  }
  const publicStatuses = (statuses) => {
    if (statuses === null || typeof statuses !== 'object' || Array.isArray(statuses)) return statuses
    const visible = {}
    for (const [name, status] of Object.entries(statuses)) {
      if (status === null || typeof status !== 'object') { visible[name] = status; continue }
      const copy = { ...status }
      delete copy.keyId
      visible[name] = copy
    }
    return visible
  }
  const browserView = (next) => (next === null || typeof next !== 'object' ? next : {
    ...next,
    reports: Array.isArray(next.reports) ? next.reports.map(publicReport) : [],
    ...(next.providers === undefined ? {} : { providers: publicStatuses(next.providers) }),
    ...(next.sources === undefined ? {} : { sources: publicStatuses(next.sources) })
  })

  const persist = async (next) => {
    if (snapshots === null) return
    const refusedAuth = next.code === 'NATIVE_AUTH_REJECTED'
    if (next.code !== undefined && !refusedAuth) return
    const loggedOut = next.code === undefined && next.nativeSource === 'subscriptions' && next.accountsSeen === 0 && next.authoritativeEmpty === true
    const answeredWithoutAccounts = next.nativeSource !== undefined && next.code === undefined && next.accountsSeen > 0 && (next.reports ?? []).length === 0
    const authorizedEmpty = refusedAuth && next.authoritativeEmpty === true
    if (!next.reports.some((row) => rowHasData(row)) && !answeredWithoutAccounts && !loggedOut && !authorizedEmpty) return
    const statuses = normalizeSourceStatuses(publicStatuses(next.providers))
    const sources = normalizeSourceStatuses(publicStatuses(next.sources))
    const persistedReports = authorizedEmpty ? (next.reports ?? []).filter((row) => !KNOWN_NATIVE_PROVIDERS.has(row.provider)) : next.reports
    const saved = await snapshots.save({
      source: next.source,
      ...(next.nativeSource === undefined ? {} : { nativeSource: next.nativeSource }),
      generatedAt: next.generatedAt,
      reports: persistedReports,
      ...(statuses === undefined ? {} : { providers: statuses }),
      ...(sources === undefined ? {} : { sources })
    })
    if (!saved.ok) {
      next.persistReason = saved.reason
      next.persistError = true
      next.persistenceError = true
    }
  }

  const collect = async (req, refresh, earlyMs = undefined) => {
    let next
    try {
      next = await collectOnce(req, refresh, earlyMs)
    } catch (error) {
      const code = failureCode(error) ?? 'NATIVE_UNAVAILABLE'
      const refusedAuth = code === 'NATIVE_AUTH_REJECTED'
      if (refusedAuth) {
        restored = restored.filter((row) => !KNOWN_NATIVE_PROVIDERS.has(row.provider))
        priorSubscriptions.clear()
        priorBridge.clear()
        authRejected = true
      }
      next = {
        ...cached,
        source: cached.source === BRIDGE_SOURCE ? BRIDGE_SOURCE : SUBSCRIPTIONS_SOURCE,
        nativeSource: cached.source === BRIDGE_SOURCE ? 'bridge' : 'subscriptions',
        stale: true,
        code,
        ...(refusedAuth ? { authoritativeEmpty: true } : {}),
        reports: refusedAuth
          ? (cached.reports ?? []).filter((row) => !KNOWN_NATIVE_PROVIDERS.has(row.provider))
          : [...carriedSubscriptions(), ...carriedBridge((cached.reports ?? []).filter((row) => KNOWN_NATIVE_PROVIDERS.has(row.provider)))],
        providers: { ...(cached.providers ?? {}) },
        sources: { ...(cached.sources ?? {}) },
        partial: true,
        generatedAt: now()
      }
    }
    cached = next
    expiresAt = now() + pollMs
    return browserView(next)
  }

  const readsState = { pending: new Set(['subscriptions', 'opencode', 'openrouter', 'deepseek', 'ollama']), quick: {}, generation: 0 }
  const collectOnce = async (req, refresh) => {
    await loadRestored()
    const startedAt = now()
    const nativeRun = runSource('NATIVE_TIMEOUT', () => nativeSource(req, refresh))
    const sourceNames = ['opencode', 'openrouter', 'deepseek', 'ollama', 'subscriptions']
    const readFactories = [collectOpencode, collectOpenrouter, collectDeepseek, collectOllama, () => nativeRun]
    readsState.pending = new Set(sourceNames)
    const reads = readFactories.map((factory, index) => Promise.resolve(factory()).then((value) => {
      if (value !== null && typeof value === 'object' && ['ok', 'degraded'].includes(value.state) && value.report !== undefined) readsState.quick[sourceNames[index]] = value.report
      return value
    }).finally(() => { readsState.pending.delete(sourceNames[index]) }))

    const early = false
    const [opencodeResult, openrouterResult, deepseekResult, ollamaResult, nativeResult] = await Promise.allSettled(reads)
    const unwrap = (settled) => settled.status === 'fulfilled' ? settled.value : { ok: false, error: settled.reason }
    const nativeAnswer = unwrap(nativeResult)
    const native = nativeAnswer.ok ? nativeAnswer.value : { kind: 'failed', failure: nativeAnswer.error instanceof SourceTimeout ? nativeAnswer.error : nativeAnswer.error }
    let next
    let nativeFailure
    if (native.kind === 'subscriptions' || native.kind === 'bridge') next = native.next
    else nativeFailure = native.failure
    if (next === undefined) {
      const failureState = classifyFailure(nativeFailure)
      const carriedNative = carriedNativeRows(nativeFailure, failureState)
      const cachedRows = failureState.state === 'timeout' && cached.source === BRIDGE_SOURCE
        ? (cached.reports ?? []).filter((row) => KNOWN_NATIVE_PROVIDERS.has(row.provider)).map((row) => ({ ...staleReport(row), status: 'timeout' }))
        : (cached.reports ?? []).filter((row) => row.status !== 'unsupported' && (cached.source === BRIDGE_SOURCE || !KNOWN_NATIVE_PROVIDERS.has(row.provider)))
      if (cached.authoritativeEmpty === true) { carriedNative.length = 0 }
      const carriedFromModern = carriedNative.length > 0
      next = {
        ...cached,
        source: cached.source === BRIDGE_SOURCE ? BRIDGE_SOURCE : SUBSCRIPTIONS_SOURCE,
        nativeSource: cached.source === BRIDGE_SOURCE ? 'bridge' : 'subscriptions',
        stale: true,
        code: failureState.state === 'timeout' ? SOURCE_TIMEOUT_CODES.subscriptions : failureCode(nativeFailure) ?? 'NATIVE_UNAVAILABLE',
        reports: carriedFromModern ? carriedNative : [...carriedNative, ...carriedSubscriptions(), ...carriedBridge(cachedRows)],
        generatedAt: now()
      }
      if (cachedRows.length === 0 && carriedSubscriptions().length === 0 && restored.length > 0) next.reports = carriedBridge(restored.map((row) => ({ ...staleReport(row), status: rowHasData(row) ? 'stale' : 'unknown' })))
    }
    const nativeFailureActive = native.kind !== 'subscriptions' && native.kind !== 'bridge'
    const nativeFailureState = native.kind === 'failed' ? classifyFailure(nativeFailure) : undefined
    const nativeRemoved = !nativeFailureActive && native.next !== undefined && (native.next.reports ?? []).length === 0 && (native.next.accountsSeen ?? 0) > 0
    next.accountsSeen = nativeFailureActive ? 0 : (native.next?.accountsSeen ?? 0)
    const answeredEmpty = !nativeFailureActive && native.kind === 'subscriptions' && native.next !== undefined
    next.authoritativeEmpty = nativeFailureActive ? cached.authoritativeEmpty === true : (answeredEmpty && (native.next.accountsSeen ?? 0) === 0)
    const authoritativeGone = next.authoritativeEmpty === true || nativeRemoved
    if (authoritativeGone) next.reports = []
    const nativeRefused = authRejected || (nativeFailureActive && nativeFailureState !== undefined && nativeFailureState.state === 'refused' && nativeFailureState.code === 'NATIVE_AUTH_REJECTED')
    if (nativeRefused) {
      next.authoritativeEmpty = true
      next.reports = next.reports.filter((row) => !KNOWN_NATIVE_PROVIDERS.has(row.provider))
    }
    const carriedByRestored = !authoritativeGone && !nativeRefused && nativeFailureActive && !next.reports.some((row) => rowHasData(row) && KNOWN_NATIVE_PROVIDERS.has(row.provider))
    if (carriedByRestored) next.reports = carriedBridge(restored.map((row) => ({ ...row, stale: true })))
    if (nativeRefused) {
      restored = restored.filter((row) => !KNOWN_NATIVE_PROVIDERS.has(row.provider))
      priorSubscriptions.clear()
      priorBridge.clear()
      next.reports = dedupeByAccount(next.reports)
    }
    next.reports = dedupeByAccount(mergeRestored(next.reports, authoritativeGone || nativeRefused ? [] : restored, authoritativeGone || nativeRefused ? new Map() : new Map([...priorBridge, ...priorSubscriptions])))
      .map((row) => pruneReport(row, now()))
      .filter((row) => rowHasData(row) || row.noLimits === true || ['unsupported', 'timeout', 'unknown', 'failed'].includes(row.status))
    const opencodeState = unwrap(opencodeResult)
    if (opencodeState.state === 'ok') opencode = opencodeState.report
    else if (opencodeState.state === 'absent') opencode = null
    next.reports = next.reports.filter((row) => row.provider !== OPENCODE_PROVIDER)
    if (opencodeState.state === 'ok' && opencode !== null) next.reports.push(opencode)
    else if (['refused', 'timeout', 'unavailable'].includes(opencodeState.state)) {
      const identityMatches = opencode !== null && (opencode.credential ?? opencode.keyId) !== undefined && (opencodeState.keyId === undefined || (opencode.credential ?? opencode.keyId) === opencodeState.keyId)
      if (!identityMatches) opencode = null
      next.reports.push(opencode !== null ? { ...staleReport(opencode), status: 'stale', keyId: opencodeState.keyId ?? opencode.keyId } : { ...opencodeBase(null), status: 'unknown' })
    }
    const openrouterState = unwrap(openrouterResult)
    if (['ok', 'degraded'].includes(openrouterState.state)) openrouter = openrouterState.report
    else if (openrouterState.state === 'absent') openrouter = null
    next.reports = next.reports.filter((row) => row.provider !== OPENROUTER_PROVIDER)
    if (['ok', 'degraded'].includes(openrouterState.state) && openrouter !== null) next.reports.push(openrouter)
    else if (['refused', 'timeout', 'unavailable'].includes(openrouterState.state)) {
      const identityMatches = openrouter !== null && (openrouter.credential ?? openrouter.keyId) !== undefined && (openrouterState.keyId === undefined || (openrouter.credential ?? openrouter.keyId) === openrouterState.keyId)
      if (!identityMatches) openrouter = null
      next.reports.push(openrouter !== null ? { ...staleReport(openrouter), status: 'stale', keyId: openrouterState.keyId ?? openrouter.keyId } : { ...openrouterBase(null), status: 'unknown' })
    }
    const deepseekState = unwrap(deepseekResult)
    if (deepseekState.state === 'ok') deepseek = deepseekState.report
    else if (deepseekState.state === 'absent') deepseek = null
    next.reports = next.reports.filter((row) => row.provider !== DEEPSEEK_PROVIDER)
    if (deepseekState.state === 'ok' && deepseek !== null) next.reports.push(deepseek)
    else if (['refused', 'timeout', 'unavailable'].includes(deepseekState.state)) {
      const identityMatches = deepseek !== null && (deepseek.credential ?? deepseek.keyId) !== undefined && (deepseekState.keyId === undefined || (deepseek.credential ?? deepseek.keyId) === deepseekState.keyId)
      if (!identityMatches) deepseek = null
      next.reports.push(deepseek !== null
        ? { ...staleReport(deepseek), status: 'stale', ...deepseekPricing(now()) }
        : { ...deepseekBase(null), status: 'unknown', ...deepseekPricing(now()) })
    }
    const ollamaState = unwrap(ollamaResult)
    if (ollamaState.state === 'ok') ollama = ollamaState.report
    else if (ollamaState.state === 'absent') ollama = null
    next.reports = next.reports.filter((row) => row.provider !== OLLAMA_PROVIDER)
    if (ollamaState.state === 'ok' && ollama !== null) next.reports.push(ollama)
    else if (['refused', 'timeout', 'unavailable'].includes(ollamaState.state)) {
      const identityMatches = ollama !== null && (ollama.credential ?? ollama.keyId) !== undefined && (ollamaState.keyId === undefined || (ollama.credential ?? ollama.keyId) === ollamaState.keyId)
      if (!identityMatches) ollama = null
      next.reports.push(ollama !== null ? { ...staleReport(ollama), status: 'stale', keyId: ollamaState.keyId ?? ollama.keyId } : { ...ollamaBase(null), status: 'unknown' })
    }
    const at = now()
    const enumeratedRows = nativeFailureActive ? [] : (native.next.reports ?? []).filter((row) => row.carried !== true)
    const providers = { ...nativeStatus(nativeFailureActive ? { ok: false, error: nativeFailure } : nativeAnswer, enumeratedRows, at) }

    for (const [key, entry] of [
      [OPENCODE_PROVIDER, opencodeState],
      [OPENROUTER_PROVIDER, openrouterState],
      [DEEPSEEK_PROVIDER, deepseekState],
      [OLLAMA_PROVIDER, ollamaState]
    ]) {
      if (entry.configured === false) continue
      if (entry.state === 'ok') providers[key] = okStatus(at)
      else if (entry.state === 'degraded') providers[key] = sourceStatus('degraded', entry.code ?? 'OPENROUTER_PARTIAL', at)
      else if (entry.state === 'absent') providers[key] = { state: 'absent', credential: 'absent' }
      else providers[key] = { ...sourceStatus(entry.state, entry.code ?? SOURCE_TIMEOUT_CODES[key], at), ...(entry.credential === undefined ? {} : { credential: entry.credential }) }
    }
    next.providers = providers
    const nativeKind = native.kind === 'subscriptions' ? 'subscriptions' : native.kind === 'bridge' ? 'bridge' : null
    let nativeKey = nativeKind === null ? (cached.source === BRIDGE_SOURCE ? SOURCE_NAMES.bridge : SOURCE_NAMES.subscriptions) : SOURCE_NAMES[nativeKind]
    if (nativeFailureActive && nativeFailure !== undefined && nativeFailure !== null && native.bridged === true) nativeKey = SOURCE_NAMES.bridge
    if (nativeFailure !== undefined && nativeFailureState.state === 'refused' && nativeFailureState.code === 'NATIVE_AUTH_REJECTED') {
      next.source = SUBSCRIPTIONS_SOURCE
      next.nativeSource = 'subscriptions'
      next.code = 'NATIVE_AUTH_REJECTED'
      authRejected = true
      next.reports = next.reports.filter((row) => !KNOWN_NATIVE_PROVIDERS.has(row.provider))
      next.generatedAt = next.generatedAt ?? now()
    }
    next.sources = {
      [nativeKey]: native.kind === 'failed'
        ? sourceStatus(nativeFailureState.state === 'timeout' ? 'timeout' : 'refused', nativeFailureState.code, at)
        : okStatus(at)
    }
    next.partial = next.code !== undefined
      || Object.values(providers).some((entry) => entry.state !== 'ok' && entry.state !== 'absent')
      || [opencodeState, openrouterState, deepseekState, ollamaState].some((entry) => ['refused', 'timeout', 'unavailable', 'degraded'].includes(entry.state))
    next.stale = next.code !== undefined || next.partial || next.reports.some((row) => row.stale)
    await persist(next)
    if (storage.length > 0) next.storage = [...storage]
    cached = next
    expiresAt = now() + pollMs
    return next
  }

  let loaded = null
  const collectQuick = async (earlyMs, background) => {
    const settledFirst = Promise.resolve(background).then((value) => ({ done: true, value }), (error) => ({ done: true, error }))
    const timedOut = new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ done: false }), Math.max(1, earlyMs))
      timer.unref?.()
    })
    const race = await Promise.race([settledFirst, timedOut])
    if (race.done === true && race.error === undefined && race.value !== undefined) return race.value
    expiresAt = 0
    return browserView(earlyResult([], [], readsState.pending, now()))
  }
  const get = async (req, refresh = false, options = undefined) => {
    const earlyMs = typeof options?.earlyMs === 'number' && options.earlyMs > 0 ? Math.min(EARLY_BOUNDS.maxMs, Math.max(EARLY_BOUNDS.minMs, options.earlyMs)) : undefined
    if (!restoredLoaded) {
      if (loaded === null) loaded = loadRestored().finally(() => { loaded = null })
      await loaded
    }
    if (!refresh && expiresAt > now()) return browserView(cached)
    if (inFlight !== null) {
      const running = inFlight
      if (refresh && !inFlightForced) {
        const done = await Promise.race([running.then(() => true, () => true), new Promise((resolve) => { const timer = setTimeout(() => resolve(false), Math.max(1, earlyMs ?? EARLY_BOUNDS.defaultMs)); timer.unref?.() })])
        if (!done) {
          expiresAt = 0
          return browserView({ ...cached, coalesced: true, pending: [...readsState.pending] })
        }
      }
      return running.then(browserView)
    }
    inFlightForced = refresh
    const early = earlyMs === undefined ? undefined : earlyMs
    const background = collect(req, refresh)
    inFlight = background
    const clear = () => { inFlight = null; inFlightForced = false }
    background.then(clear, clear)
    if (early === undefined) return background.then(browserView)
    return collectQuick(early, background).then(browserView)
  }
  return get
}
