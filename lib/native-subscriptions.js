import { request as httpRequest } from 'node:http'

export class NativeRouteUnavailable extends Error {
  constructor(reason = 'NATIVE_TRANSPORT_FAILED', reasonKind = 'transport') {
    super(reason)
    this.name = 'NativeRouteUnavailable'
    this.code = reason
    this.reason = reasonKind
  }
}

export class NativeRouteRejected extends Error {
  constructor() {
    super('NATIVE_AUTH_REJECTED')
    this.name = 'NativeRouteRejected'
    this.code = 'NATIVE_AUTH_REJECTED'
    this.reason = 'auth'
  }
}

const RPC_PREFIX = 'subscriptions-auth.'
const STATUS_METHOD = `${RPC_PREFIX}status`
const USAGE_METHOD = `${RPC_PREFIX}usage`
const RPC_ID_PATTERN = /^[A-Za-z0-9:._-]{1,120}$/
const MAX_BODY_BYTES = 4 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_BUDGET_MS = 20_000
const DEFAULT_CONCURRENCY = 4
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0.0.0.0'])
const LOGOUT_PATTERN = /MISSING_CREDENTIAL|not logged in|no stored session|logged out|unknown account/i
const AUTH_PATTERN = /INVALID_CREDENTIAL|invalid_grant|401/i
const KINDS = new Set(['session', 'weekly', 'other'])

export function loopbackFetch(url, options) {
  const signal = options.signal
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error === undefined) resolve(value)
      else reject(error)
    }
    const request = httpRequest(url, { method: options.method, headers: options.headers, signal }, async (response) => {
      try {
        const chunks = []
        let size = 0
        for await (const chunk of response) {
          size += chunk.length
          if (size > MAX_BODY_BYTES) {
            response.destroy()
            finish(new NativeRouteUnavailable('NATIVE_RESPONSE_TOO_LARGE', 'transport'))
            return
          }
          chunks.push(chunk)
        }
        const raw = Buffer.concat(chunks).toString('utf8')
        finish(undefined, {
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: Number(response.statusCode),
          headers: { get: (name) => typeof response.headers[String(name).toLowerCase()] === 'string' ? response.headers[String(name).toLowerCase()] : null },
          json: async () => JSON.parse(raw)
        })
      } catch (error) {
        finish(error)
      }
    })
    request.once('error', (error) => finish(error))
    if (signal !== undefined) signal.addEventListener('abort', () => {
      request.destroy()
      finish(new NativeRouteUnavailable('NATIVE_BUDGET_EXCEEDED', 'NATIVE_BUDGET_EXCEEDED'))
    }, { once: true })
    request.end(options.body)
  })
}

function raceStall(promise, budgetSignal, onAbort) {
  return new Promise((resolve, reject) => {
    let settled = false
    const abort = () => {
      if (settled) return
      settled = true
      budgetSignal.removeEventListener('abort', abort)
      try { onAbort() } catch {}
      reject(new NativeRouteUnavailable('NATIVE_BUDGET_EXCEEDED', 'budget'))
    }
    if (budgetSignal.aborted) {
      abort()
      return
    }
    budgetSignal.addEventListener('abort', abort, { once: true })
    promise.then((value) => {
      if (settled) return
      settled = true
      budgetSignal.removeEventListener('abort', abort)
      resolve(value)
    }, (error) => {
      if (settled) return
      settled = true
      budgetSignal.removeEventListener('abort', abort)
      reject(error)
    })
  })
}

function compositeSignal(parent, timeoutMs) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (parent !== undefined && parent !== null) {
    if (parent.aborted) controller.abort()
    else parent.addEventListener('abort', abort, { once: true })
  }
  const timer = setTimeout(abort, timeoutMs)
  timer.unref?.()
  controller.signal.addEventListener('abort', () => {
    clearTimeout(timer)
    if (parent !== undefined && parent !== null) parent.removeEventListener('abort', abort)
  }, { once: true })
  return { controller, signal: controller.signal }
}

function headerValue(headers, name) {
  if (headers === undefined || headers === null || typeof headers !== 'object') return undefined
  const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name)
  const value = key === undefined ? undefined : headers[key]
  return typeof value === 'string' ? value : undefined
}

function parseAuthority(value, port) {
  if (typeof value !== 'string' || value.length === 0) return { host: '127.0.0.1', port: String(port) }
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(value.trim())
  if (match === null) return undefined
  const host = match[1].toLowerCase()
  const parsedPort = match[2] === undefined ? '80' : match[2]
  return { host, port: parsedPort }
}

function trustedAuthority(host, port, localPort) {
  if (!LOCAL_HOSTS.has(host)) return false
  return Number(port) === localPort
}

export function assertTrustedBridge(req, admitted = false) {
  if (req === undefined || req === null || typeof req !== 'object') throw new NativeRouteUnavailable()
  const localPort = Number(req.socket?.localPort)
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new NativeRouteUnavailable()
  const headers = req.headers ?? {}
  const host = headerValue(headers, 'host')
  const cookie = headerValue(headers, 'cookie')
  const origin = headerValue(headers, 'origin')
  if (headerValue(headers, 'sec-fetch-site') === 'cross-site') throw new NativeRouteUnavailable('NATIVE_UNTRUSTED_ORIGIN', 'boundary')
  const localOrigin = `http://127.0.0.1:${localPort}`
  if (admitted && host !== undefined) {
    if (!/^(?:\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d{1,5})?$/i.test(host)) throw new NativeRouteUnavailable('NATIVE_UNTRUSTED_AUTHORITY', 'boundary')
    return { origin: localOrigin, authority: host, ...(cookie === undefined ? {} : { cookie }) }
  }
  const authority = parseAuthority(host, localPort)
  if (authority === undefined || !trustedAuthority(authority.host, authority.port, localPort)) throw new NativeRouteUnavailable('NATIVE_UNTRUSTED_AUTHORITY', 'boundary')
  if (origin !== undefined) {
    let parsed
    try { parsed = new URL(origin) } catch { throw new NativeRouteUnavailable('NATIVE_UNTRUSTED_ORIGIN', 'boundary') }
    const originAuthority = parseAuthority(parsed.host, localPort)
    const originHost = parsed.hostname.startsWith('[') ? parsed.hostname.toLowerCase() : parsed.hostname.toLowerCase()
    if (parsed.protocol !== 'http:' || originHost !== authority.host) throw new NativeRouteUnavailable('NATIVE_UNTRUSTED_ORIGIN', 'boundary')
    if (originAuthority === undefined || Number(originAuthority.port) !== localPort) throw new NativeRouteUnavailable('NATIVE_UNTRUSTED_ORIGIN', 'boundary')
  }
  const forwarded = headerValue(headers, 'x-forwarded-host')
  if (forwarded !== undefined) {
    const forwardedAuthority = parseAuthority(forwarded, localPort)
    if (forwardedAuthority === undefined || !trustedAuthority(forwardedAuthority.host, forwardedAuthority.port, localPort)) throw new NativeRouteUnavailable('NATIVE_UNTRUSTED_AUTHORITY', 'boundary')
  }
  return {
    origin: `http://127.0.0.1:${localPort}`,
    authority: `${authority.host.includes(':') ? authority.host : `127.0.0.1`}:${localPort}`,
    ...(cookie === undefined ? {} : { cookie })
  }
}

function decodeEnvelope(body, rpcId, method) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new NativeRouteUnavailable('NATIVE_INVALID_ENVELOPE', 'malformed')
  if (body.type !== 'server-response') throw new NativeRouteUnavailable('NATIVE_INVALID_ENVELOPE', 'malformed')
  if (body.rpcId !== rpcId) throw new NativeRouteUnavailable('NATIVE_RPC_ID_MISMATCH', 'malformed')
  const result = body.result
  if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new NativeRouteUnavailable('NATIVE_INVALID_ENVELOPE', 'malformed')
  if (result.ok === true) return { ok: true, value: result.value }
  if (result.ok === false) {
    const error = result.error !== null && typeof result.error === 'object' ? result.error : {}
    return { ok: false, code: typeof error.code === 'string' ? error.code : 'unknown', message: typeof error.message === 'string' ? error.message : '', method }
  }
  throw new NativeRouteUnavailable('NATIVE_INVALID_ENVELOPE', 'malformed')
}

function usageWindow(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const percent = raw.usedPercent
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return undefined
  const window = { kind: typeof raw.kind === 'string' && KINDS.has(raw.kind) ? raw.kind : 'other', usedPercent: Math.min(100, Math.max(0, percent)) }
  if (typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs > 0) window.durationMs = raw.durationMs
  if (typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) && raw.resetsAt > 0) window.resetsAt = raw.resetsAt
  if (typeof raw.scope === 'string' && raw.scope.trim().length > 0) window.scope = raw.scope.trim().slice(0, 120)
  return window
}

function usageValue(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new NativeRouteUnavailable('NATIVE_INVALID_USAGE', 'malformed')
  if (raw.supported === false) return { supported: false }
  const usage = { supported: true }
  for (const field of ['fetchedAt', 'staleAt', 'retryAt']) {
    if (typeof raw[field] === 'number' && Number.isFinite(raw[field]) && raw[field] > 0) usage[field] = raw[field]
  }
  if (raw.stale === true) usage.stale = true
  if (raw.refreshFailed === true) usage.refreshFailed = true
  if (typeof raw.plan === 'string' && raw.plan.trim().length > 0) usage.plan = raw.plan.trim().slice(0, 120)
  const windows = Array.isArray(raw.windows) ? raw.windows.map(usageWindow).filter((window) => window !== undefined) : []
  if (windows.length > 0) usage.windows = windows
  return usage
}

function statusValue(raw) {
  const providers = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw.providers : undefined
  if (providers === null || typeof providers !== 'object' || Array.isArray(providers)) throw new NativeRouteUnavailable('NATIVE_INVALID_STATUS', 'malformed')
  const result = {}
  for (const [provider, entry] of Object.entries(providers)) {
    if (provider.length === 0 || provider.length > 80) continue
    const accounts = entry !== null && typeof entry === 'object' && Array.isArray(entry.accounts) ? entry.accounts : []
    result[provider] = {
      busy: entry?.busy === true,
      accounts: accounts.flatMap((account, index) => {
        const key = account !== null && typeof account === 'object' && typeof account.key === 'string' ? account.key.trim() : ''
        if (key.length === 0 || key.length > 200) return []
        return [{
          key,
          index: index + 1,
          isDefault: account.isDefault === true,
          ...(typeof account.account === 'string' && account.account.trim() ? { account: account.account.trim().slice(0, 200) } : {}),
          ...(typeof account.plan === 'string' && account.plan.trim() ? { plan: account.plan.trim().slice(0, 120) } : {})
        }]
      })
    }
  }
  return { providers: result }
}

function errorClass(result) {
  if (result.code === 'gateway/bad-request') return 'rejected'
  if (LOGOUT_PATTERN.test(result.message)) return 'logout'
  if (AUTH_PATTERN.test(result.message) || result.code === 'unauthorized' || result.code === 'auth') return 'auth'
  return 'failed'
}

export async function requestNativeSubscriptions(req, refresh = false, {
  fetchFn = loopbackFetch,
  now = Date.now,
  rpcId = () => `sub-limits-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`,
  budgetMs = DEFAULT_BUDGET_MS,
  concurrency = DEFAULT_CONCURRENCY,
  admittedByHost = false
} = {}) {
  const bridge = assertTrustedBridge(req, admittedByHost)
  if (typeof fetchFn !== 'function') throw new NativeRouteUnavailable('NATIVE_TRANSPORT_UNSUPPORTED', 'unsupported')
  if (fetchFn === loopbackFetch && typeof httpRequest !== 'function') throw new NativeRouteUnavailable('NATIVE_TRANSPORT_UNSUPPORTED', 'unsupported')
  const startedAt = now()
  const deadline = startedAt + Math.max(1, budgetMs)
  let currentProvider = ''
  let currentAccount = ''
  const setTarget = (provider, account) => { currentProvider = provider; currentAccount = account }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1, budgetMs))
  timer.unref?.()
  const call = async (method) => {
    const remaining = deadline - now()
    if (remaining <= 0) throw new NativeRouteUnavailable('NATIVE_BUDGET_EXCEEDED', 'budget')
    const id = String(rpcId())
    if (!RPC_ID_PATTERN.test(id)) throw new NativeRouteUnavailable('NATIVE_INVALID_RPC_ID', 'invalid')
    const payload = method === USAGE_METHOD ? { provider: currentProvider, account: currentAccount, force: refresh === true } : undefined
    const requestStall = compositeSignal(controller.signal, Math.max(1, Math.min(REQUEST_TIMEOUT_MS, remaining)))
    let response
    try {
      response = await raceStall(fetchFn(`${bridge.origin}/api/${method}`, {
        method: 'POST',
        redirect: 'error',
        signal: requestStall.signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          host: bridge.authority,
          ...(bridge.cookie === undefined ? {} : { cookie: bridge.cookie })
        },
        body: JSON.stringify({ type: 'client-request', rpcId: id, method, payload })
      }), controller.signal, () => requestStall.controller.abort())
    } catch {
      throw new NativeRouteUnavailable(controller.signal.aborted ? 'NATIVE_BUDGET_EXCEEDED' : 'NATIVE_TRANSPORT_FAILED', controller.signal.aborted ? 'budget' : 'network')
    }
    if (response.status === 401 || response.status === 403) throw new NativeRouteRejected()
    if (response.status === 404 || response.status === 405) throw new NativeRouteUnavailable('NATIVE_ROUTE_ABSENT', 'absent')
    if (!response.ok) throw new NativeRouteUnavailable(`NATIVE_HTTP_${response.status}`, 'transport')
    let body
    try { body = await response.json() } catch { throw new NativeRouteUnavailable('NATIVE_INVALID_JSON', 'malformed') }
    return decodeEnvelope(body, id, method)
  }
  const statusAnswer = await call(STATUS_METHOD)
  if (!statusAnswer.ok) {
    const kind = errorClass(statusAnswer)
    if (kind === 'rejected') throw new NativeRouteUnavailable('NATIVE_ROUTE_REJECTED', 'rejected')
    if (kind === 'auth') throw new NativeRouteRejected()
    throw new NativeRouteUnavailable('NATIVE_STATUS_FAILED', 'server')
  }
  const status = statusValue(statusAnswer.value)
  const providers = {}
  const queue = []
  for (const [provider, entry] of Object.entries(status.providers)) {
    providers[provider] = { accounts: entry.accounts.map((account) => ({ ...account })) }
    for (const account of providers[provider].accounts) queue.push({ provider, account })
  }
  const limit = Math.max(1, Math.min(8, Number.isInteger(concurrency) ? concurrency : DEFAULT_CONCURRENCY))
  let cursor = 0
  const worker = async () => {
    while (cursor < queue.length) {
      const item = queue[cursor]
      cursor += 1
      setTarget(item.provider, item.account.key)
      try {
        const answer = await call(USAGE_METHOD)
        if (answer.ok) item.account.usage = usageValue(answer.value)
        else item.account.error = errorClass(answer)
      } catch (error) {
        if (error instanceof NativeRouteRejected) item.account.error = 'auth'
        else if (error instanceof NativeRouteUnavailable && error.reason === 'budget') {
          item.account.error = 'timeout'
          for (const rest of queue.slice(cursor)) rest.account.error = 'timeout'
          cursor = queue.length
          throw error
        } else item.account.error = 'failed'
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, queue.length) }, () => worker())
  const settled = await Promise.allSettled(workers)
  clearTimeout(timer)
  const aborted = settled.find((entry) => entry.status === 'rejected' && entry.reason?.code === 'NATIVE_BUDGET_EXCEEDED')
  if (aborted !== undefined && queue.every((item) => ['timeout', 'failed'].includes(item.account.error) && item.account.usage === undefined)) throw new NativeRouteUnavailable('NATIVE_BUDGET_EXCEEDED', 'budget')
  const failed = settled.find((entry) => entry.status === 'rejected' && !(entry.reason instanceof NativeRouteUnavailable))
  if (failed !== undefined) throw new NativeRouteUnavailable('NATIVE_USAGE_FAILED', 'server')
  return { source: 'dsh-subscriptions', fetchedAt: startedAt, providers }
}

