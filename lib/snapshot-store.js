import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

export const SNAPSHOT_VERSION = 1
export const SNAPSHOT_BASENAME = 'provider-usage-snapshot.json'
export const LEGACY_SNAPSHOT_BASENAME = 'sub-limits-provider-usage.json'
export const MAX_SNAPSHOT_BYTES = 512 * 1024
const SOURCES = new Set(['dsh-subscriptions', 'dsh-oauth-subs'])
const NATIVE_SOURCES = new Set(['subscriptions', 'bridge'])
const FIELDS = ['fiveHour', 'sevenDay', 'monthly', 'daily', 'unscoped']
const STATES = new Set(['ok', 'degraded', 'stale', 'refused', 'failed', 'timeout', 'unsupported', 'absent', 'unavailable', 'unknown'])
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,31}$/
const KNOWN_CODES = new Set(['NATIVE_UNAVAILABLE', 'NATIVE_TRANSPORT_FAILED', 'NATIVE_HTTP_401', 'NATIVE_HTTP_403', 'NATIVE_HTTP_500', 'NATIVE_ROUTE_ABSENT', 'NATIVE_BUDGET_EXCEEDED', 'NATIVE_TIMEOUT', 'NATIVE_INVALID_SNAPSHOT', 'NATIVE_AUTH_REJECTED', 'NATIVE_NO_DATA', 'OPENCODE_UNAVAILABLE', 'OPENROUTER_UNAVAILABLE', 'OPENROUTER_TIMEOUT', 'OPENROUTER_PARTIAL', 'ALIBABA_UNAVAILABLE', 'DEEPSEEK_UNAVAILABLE', 'OLLAMA_UNAVAILABLE', 'OLLAMA_TIMEOUT', 'CREDENTIAL_BACKEND_UNAVAILABLE'])
const SECRET_FIELDS = new Set(['apikey', 'authorization', 'cookie', 'secret', 'token', 'password', 'session', 'accesstoken', 'refreshtoken', 'headers', 'error', 'message', 'stack'])
const SECRET_CONTAINERS = new Set(['credential', 'credentials'])

const text = (value, limit = 120) => typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined
const finite = (value) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value)) ? Number(value) : undefined

export function profileIdentity(home) {
  const value = typeof home === 'string' ? home.trim().replace(/\/+$/, '') : ''
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function sanitizeBalance(balance) {
  if (balance === null || typeof balance !== 'object') return undefined
  const remaining = finite(balance.remaining)
  if (remaining === undefined) return undefined
  const result = { label: text(balance.label) ?? 'credits', remaining }
  const used = finite(balance.used)
  const limit = finite(balance.limit)
  if (used !== undefined) result.used = used
  if (limit !== undefined) result.limit = limit
  const unit = text(balance.unit, 12)
  if (unit !== undefined) result.unit = unit
  return result
}

function sanitizeWindow(window) {
  if (window === null || typeof window !== 'object') return undefined
  const percent = finite(window.percent)
  if (percent === undefined) return undefined
  const result = { percent: Math.min(100, Math.max(0, percent)), stale: window.stale === true }
  const resetAt = finite(window.resetAt)
  if (resetAt !== undefined && resetAt > 0) result.resetAt = resetAt
  const used = finite(window.used)
  const limit = finite(window.limit)
  if (used !== undefined) result.used = used
  if (limit !== undefined) result.limit = limit
  const unit = text(window.unit, 12)
  if (unit !== undefined) result.unit = unit
  const scope = text(window.scope)
  if (scope !== undefined) result.scope = scope
  return result
}

export function sanitizeRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined
  const provider = text(row.provider)
  const accountId = text(row.accountId, 200)
  if (provider === undefined || accountId === undefined) return undefined
  const result = { provider, accountId }
  const index = finite(row.accountIndex)
  if (index !== undefined) result.accountIndex = index
  for (const field of ['accountLabel', 'plan', 'meterLabel', 'pricing', 'status']) {
    const value = text(row[field])
    if (value !== undefined) result[field] = value
  }
  const updatedAt = finite(row.updatedAt)
  result.updatedAt = updatedAt !== undefined && updatedAt > 0 ? updatedAt : null
  result.stale = row.stale !== false
  for (const field of FIELDS) {
    const window = sanitizeWindow(row[field])
    if (window !== undefined) result[field] = window
  }
  if (Array.isArray(row.balances)) {
    const balances = row.balances.map(sanitizeBalance).filter((entry) => entry !== undefined)
    if (balances.length > 0) result.balances = balances
  }
  if (row.noLimits === true) result.noLimits = true
  const keyId = text(row.keyId, 64)
  if (keyId !== undefined) result.keyId = keyId
  return result
}

export function sanitizeProviderStatus(status) {
  if (status === null || typeof status !== 'object') return undefined
  const state = STATES.has(status.state) ? status.state : 'unknown'
  const result = { state }
  const at = finite(status.at)
  if (at !== undefined && at > 0) result.at = at
  const code = text(status.code, 64)
  if (code !== undefined && CODE_PATTERN.test(code) && (KNOWN_CODES.has(code) || /^NATIVE_HTTP_\d{3}$/.test(code))) result.code = code
  if (status.credential === 'error' || status.credential === 'absent') result.credential = status.credential
  return result
}

function sanitizeStatuses(statuses) {
  if (statuses === null || typeof statuses !== 'object' || Array.isArray(statuses)) return undefined
  const result = {}
  for (const [name, status] of Object.entries(statuses)) {
    const key = text(name, 80)
    if (key === undefined) continue
    const clean = sanitizeProviderStatus(status)
    if (clean !== undefined) result[key] = clean
  }
  return Object.keys(result).length > 0 ? result : undefined
}

export function sanitizeReports(reports) {
  if (!Array.isArray(reports)) return []
  return reports.map(sanitizeRow).filter((row) => row !== undefined)
}

function hasData(row) {
  return FIELDS.some((field) => row[field] !== undefined) || Array.isArray(row.balances)
}

function hasSecret(value) {
  if (value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(hasSecret)
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_FIELDS.has(key.toLowerCase())) return true
    if (SECRET_CONTAINERS.has(key.toLowerCase()) && entry !== null && typeof entry === 'object') return true
    if (hasSecret(entry)) return true
  }
  return false
}

const refused = (reason) => ({ status: 'refused', snapshot: null, reason })

function validateStructure(file) {
  if (file === null || typeof file !== 'object' || Array.isArray(file)) return 'structure'
  if (finite(file.version) !== SNAPSHOT_VERSION) return 'version'
  if (typeof file.profile !== 'string' || file.profile.length === 0) return 'structure'
  if (!SOURCES.has(file.source)) return 'source'
  if (!Array.isArray(file.reports)) return 'structure'
  if (hasSecret(file)) return 'structure'
  return undefined
}

function normalizeFile(file, home) {
  if (file === null || typeof file !== 'object' || !Array.isArray(file.reports)) return null
  const generatedAt = finite(file.generatedAt)
  const savedAt = finite(file.savedAt)
  const reports = sanitizeReports(file.reports)
  const snapshot = {
    version: SNAPSHOT_VERSION,
    profile: profileIdentity(home),
    source: file.source,
    ...(NATIVE_SOURCES.has(file.nativeSource) ? { nativeSource: file.nativeSource } : {}),
    generatedAt: generatedAt !== undefined && generatedAt > 0 ? generatedAt : null,
    savedAt: savedAt !== undefined && savedAt > 0 ? savedAt : null,
    reports
  }
  const providers = sanitizeStatuses(file.providers)
  if (providers !== undefined) snapshot.providers = providers
  const sources = sanitizeStatuses(file.sources)
  if (sources !== undefined) snapshot.sources = sources
  return snapshot
}

export function createSnapshotStore({ snapshotPath, profile, now = Date.now } = {}) {
  const path = typeof snapshotPath === 'string' && snapshotPath.length > 0
    ? snapshotPath
    : join(typeof profile === 'string' && profile.length > 0 ? profile : '.', SNAPSHOT_BASENAME)
  const legacyPath = join(dirname(path), LEGACY_SNAPSHOT_BASENAME)

  const primaryPath = () => join(typeof profile === 'string' && profile.length > 0 ? profile : '.', SNAPSHOT_BASENAME)
  const legacyPathFor = (home) => join(home, LEGACY_SNAPSHOT_BASENAME)
  const storeHome = typeof profile === 'string' && profile.trim().length > 0 ? profile.trim().replace(/\/+$/, '') : dirname(path)
  const homeOf = (target) => (primaryPath() === target ? storeHome : dirname(target))

  const readOne = async (target, format) => {
    if (format === 'legacy' && homeOf(target) !== storeHome) return refused('profile')
    let info
    try {
      info = await stat(target)
    } catch (error) {
      if (error?.code === 'ENOENT') return { status: 'empty', snapshot: null }
      return refused('unreadable')
    }
    if (typeof info.size === 'number' && info.size > MAX_SNAPSHOT_BYTES) return refused('size')
    let raw
    try {
      raw = await readFile(target, 'utf8')
    } catch {
      return refused('unreadable')
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return refused('malformed')
    }
    if (format === 'legacy') return readLegacy(parsed, target)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return refused('structure')
    if (validateStructure(parsed) !== undefined) {
      if (parsed.version === undefined && SOURCES.has(parsed.source) && Array.isArray(parsed.reports)) return readLegacy(parsed, target)
      return refused(validateStructure(parsed))
    }
    const invalid = validateStructure(parsed)
    if (invalid !== undefined) return refused(invalid)
    if (parsed.profile !== profileIdentity(homeOf(target))) return refused('profile')
    return { status: 'loaded', snapshot: normalizeFile(parsed, homeOf(target)) }
  }

  const readLegacy = (parsed, target) => {
    const home = homeOf(target)
    if (home !== storeHome) return refused('profile')
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return refused('structure')
    if (!SOURCES.has(parsed.source) || !Array.isArray(parsed.reports)) return refused('structure')
    if (hasSecret(parsed)) return refused('structure')
    return { status: 'legacy', snapshot: normalizeFile(parsed, home), reason: 'legacy' }
  }

  const load = async ({ home } = {}) => {
    const target = typeof home === 'string' && home.trim().length > 0 ? home.trim().replace(/\/+$/, '') : storeHome
    const configured = typeof profile === 'string' && profile.trim().length > 0
    const current = await readOne(configured ? join(target, SNAPSHOT_BASENAME) : path, 'current')
    if (current.status === 'loaded') return current
    const previous = await readOne(configured ? legacyPathFor(target) : legacyPath, 'legacy')
    if (previous.status === 'legacy') return previous
    return previous.status === 'refused' ? previous : current
  }

  const save = async (snapshot, { renameFn = rename } = {}) => {
    if (snapshot === null || typeof snapshot !== 'object') return { ok: false, reason: 'structure' }
    if (!SOURCES.has(snapshot.source)) return { ok: false, reason: 'source' }
    const generatedAt = finite(snapshot.generatedAt)
    const body = {
      version: SNAPSHOT_VERSION,
      profile: profileIdentity(storeHome),
      source: snapshot.source,
      ...(NATIVE_SOURCES.has(snapshot.nativeSource) ? { nativeSource: snapshot.nativeSource } : {}),
      generatedAt: generatedAt !== undefined && generatedAt > 0 ? generatedAt : null,
      savedAt: now(),
      reports: sanitizeReports(snapshot.reports)
    }
    const providers = sanitizeStatuses(snapshot.providers)
    if (providers !== undefined) body.providers = providers
    const sources = sanitizeStatuses(snapshot.sources)
    if (sources !== undefined) body.sources = sources
    if (hasSecret(body)) return { ok: false, reason: 'structure' }
    const serialized = JSON.stringify(body)
    if (Buffer.byteLength(serialized) > MAX_SNAPSHOT_BYTES) return { ok: false, reason: 'size' }
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    } catch {
      return { ok: false, reason: 'unwritable' }
    }
    try {
      const handle = await open(temp, 'wx', 0o600)
      try {
        await handle.writeFile(serialized, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await renameFn(temp, path)
    } catch {
      try { await rm(temp, { force: true }) } catch {}
      return { ok: false, reason: 'unwritable' }
    }
    return { ok: true, snapshot: body }
  }

  const start = async () => {
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    } catch {}
  }

  return { path, legacyPath, load, save, start }
}

export async function writeSnapshotFile(target, snapshot) {
  const serialized = JSON.stringify(snapshot)
  if (Buffer.byteLength(serialized) > MAX_SNAPSHOT_BYTES) return false
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(temp, serialized, { mode: 0o600 })
    await rename(temp, target)
    return true
  } catch {
    try { await rm(temp, { force: true }) } catch {}
    return false
  }
}

export function rowHasData(row) {
  return row !== null && typeof row === 'object' && hasData(row)
}
