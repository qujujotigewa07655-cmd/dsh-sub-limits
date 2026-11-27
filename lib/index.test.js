import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from './index.js'

const PROVIDERS_ROUTE = '/api/sub-limits/providers'
const originalHome = process.env.DSH_HOME
const originalProfile = process.env.DSH_PROFILE_DIR

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

async function withHome(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-sub-limits-index-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  process.env.DSH_HOME = directory
  delete process.env.DSH_PROFILE_DIR
  t.after(() => {
    restoreEnv('DSH_HOME', originalHome)
    restoreEnv('DSH_PROFILE_DIR', originalProfile)
  })
  return directory
}

function createAppliedRoutes(extra = {}) {
  const { ctx, routes } = createContext({ requestRejection: () => undefined }, extra)
  apply(ctx, {})
  return routes
}

function createContext(connection, extra = {}) {
  const routes = new Map()
  const services = { webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } } }
  if (connection !== undefined) services.connection = connection
  const effect = (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} }
  const make = (scope) => ({
    logger: { warn: () => {} },
    webServer: services.webServer,
    get: (name) => scope[name] ?? extra[name] ?? services[name],
    inject: (names, callback) => {
      if (names.every((name) => scope[name] !== undefined || extra[name] !== undefined || services[name] !== undefined)) callback(make(scope))
      return () => {}
    },
    effect,
    on: () => () => {}
  })
  return { ctx: make({}), routes }
}

function serve(routes, { query = '', headers = {}, localPort = 3080 } = {}) {
  return new Promise((resolve) => {
    const chunks = []
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) { this.headers[name.toLowerCase()] = value },
      end(chunk) { if (chunk !== undefined) chunks.push(Buffer.from(String(chunk))); resolve({ status: this.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }) }
    }
    routes.get(PROVIDERS_ROUTE)({ method: 'GET', url: `${PROVIDERS_ROUTE}${query}`, headers, socket: { localPort } }, res)
  })
}

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return server.address().port
}

function rpcServer(handler) {
  return createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const answer = handler(req, body)
    if (answer === undefined) {
      res.writeHead(answer === undefined ? 405 : 404, { allow: 'POST' }).end()
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: answer } }))
  })
}

test('the providers route reports native quotas from a plugin that only serves the newer route', async (t) => {
  await withHome(t)
  const calls = []
  const bridge = rpcServer((req, body) => {
    calls.push({ path: req.url, method: body.method })
    if (req.url.endsWith('.status')) return { providers: { codex: { busy: false, accounts: [{ key: 'account-one', isDefault: true }] } } }
    return { supported: true, fetchedAt: Date.now(), windows: [{ kind: 'session', usedPercent: 37, durationMs: 18_000_000 }] }
  })
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  const answer = await serve(routes, { query: '?refresh=1', localPort: port })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.ok, true)
  assert.equal(answer.body.reports[0].accountId, 'account-one')
  assert.equal(answer.body.reports[0].fiveHour.percent, 37)
  assert.deepEqual(calls.map((call) => call.method), ['subscriptions-auth.status', 'subscriptions-auth.usage'])
})

test('the providers route reads a configured OpenRouter credential without exposing it', async (t) => {
  await withHome(t)
  const bridge = rpcServer((req) => req.url.endsWith('.status') ? { providers: {} } : undefined)
  const port = await listen(t, bridge)
  const originalFetch = globalThis.fetch
  const targets = []
  globalThis.fetch = async (url, options) => {
    targets.push(url)
    if (url === 'https://openrouter.ai/api/v1/credits') return { ok: true, json: async () => ({ data: { total_credits: 41, total_usage: 35.287368955 } }) }
    if (url === 'https://openrouter.ai/api/v1/key') return { ok: true, json: async () => ({ data: { limit: 10, limit_remaining: 3.8852277539999998, usage: 6.114772246 } }) }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const credentials = { resolve: async (name) => name === 'OPENROUTER_API_KEY' ? { value: 'sk-or-route-secret' } : undefined }
  const llm = { listConfigurableProviders: () => [{ provider: 'openrouter' }] }
  const { ctx, routes } = createContext({ requestRejection: () => undefined }, { credentials, llm })
  apply(ctx, {})
  const answer = await serve(routes, { query: '?refresh=1', localPort: port })
  const report = answer.body.reports.find((row) => row.provider === 'openrouter')
  assert.equal(report.balances[0].remaining, 5.712631045000002)
  assert.equal(report.balances[1].remaining, 3.8852277539999998)
  assert.deepEqual(targets.filter((url) => url.startsWith('https://openrouter.ai/')), ['https://openrouter.ai/api/v1/credits', 'https://openrouter.ai/api/v1/key'])
  assert.equal(JSON.stringify(answer.body).includes('sk-or-route-secret'), false)
  assert.equal(/"[a-f0-9]{12}"/.test(JSON.stringify(answer.body)), false)
})

test('an admitted HTTPS proxy request keeps its session authority on loopback', async (t) => {
  await withHome(t)
  const authority = 'dsh.example.test'
  const cookie = 'synthetic-session=opaque'
  const calls = []
  const bridge = rpcServer((req, body) => {
    calls.push({ path: req.url, host: req.headers.host, cookie: req.headers.cookie, forwarded: req.headers['x-forwarded-host'] })
    if (req.headers.host !== authority || req.headers.cookie !== cookie) return undefined
    if (body.method === 'subscriptions-auth.status') return { providers: { codex: { accounts: [{ key: 'proxied-account' }] } } }
    return { supported: true, fetchedAt: Date.now(), windows: [{ kind: 'session', usedPercent: 37, durationMs: 18_000_000 }] }
  })
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: (req) => {
    if (req.headers.host !== authority || req.headers.origin !== `https://${authority}` || req.headers['sec-fetch-site'] === 'cross-site') return 403
    return req.headers.cookie === cookie ? undefined : 401
  } })
  apply(ctx, {})
  const headers = { host: authority, origin: `https://${authority}`, 'x-forwarded-host': authority, 'sec-fetch-site': 'same-origin' }
  assert.equal((await serve(routes, { headers, localPort: port })).status, 401)
  assert.equal((await serve(routes, { headers: { ...headers, cookie, 'sec-fetch-site': 'cross-site' }, localPort: port })).status, 403)
  assert.equal(calls.length, 0)
  const answer = await serve(routes, { headers: { ...headers, cookie }, localPort: port })
  assert.equal(answer.body.ok, true, answer.body.code)
  assert.equal(answer.body.reports.find((row) => row.accountId === 'proxied-account')?.fiveHour?.percent, 37)
  assert.deepEqual(calls, ['/api/subscriptions-auth.status', '/api/subscriptions-auth.usage'].map((path) => ({ path, host: authority, cookie, forwarded: undefined })))
})

test('the legacy bridge stays in use when the newer route does not exist', async (t) => {
  await withHome(t)
  const bridge = rpcServer((req, body) => {
    if (req.url.startsWith('/api/subscriptions-auth.')) return undefined
    const payload = body.payload ?? {}
    if (req.url.endsWith('/status')) return { accounts: { codex: { accounts: [{ id: 'legacy', quota: { status: 'ready', updatedAt: Date.now(), rows: [{ kind: 'primary', windowMinutes: 300, usedPercent: 12 }] } }] } } }
    if (payload.id !== undefined) return { status: 'ready', updatedAt: Date.now(), rows: [{ kind: 'primary', windowMinutes: 300, usedPercent: 12 }] }
    return undefined
  })
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  const answer = await serve(routes, { localPort: port })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.nativeSource, 'bridge')
  assert.equal(answer.body.reports[0].accountId, 'legacy')
  assert.equal(answer.body.reports[0].fiveHour.percent, 12)
})

test('a bridge that does not serve the newer route falls back to the legacy one for the same process', async (t) => {
  await withHome(t)
  const reached = []
  const bridge = rpcServer((req, body) => {
    reached.push(req.url)
    return req.url.startsWith('/api/subscriptions-auth.') ? undefined : body.method
  })
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  const answer = await serve(routes, { localPort: port })
  assert.equal(answer.status, 200)
  assert.equal(reached.some((path) => path.startsWith('/api/oauth-subs-auth/')), true, JSON.stringify({ code: answer.body.code, source: answer.body.source, reached }))
  assert.deepEqual([...new Set(reached)], ['/api/subscriptions-auth.status', '/api/oauth-subs-auth/status'])
})

test('a newer route that answers with a rejection fails the poll instead of switching to the legacy one', async (t) => {
  await withHome(t)
  const reached = []
  const bridge = createServer((req, res) => {
    reached.push(req.url)
    res.writeHead(401).end()
  })
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  const answer = await serve(routes, { localPort: port })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.code, 'NATIVE_AUTH_REJECTED')
  assert.equal(answer.body.nativeSource, 'subscriptions')
  assert.equal(answer.body.reports.length, 0)
  assert.deepEqual(reached, ['/api/subscriptions-auth.status'])
})

test('a saved snapshot from the legacy bridge is not presented as native subscription data', async (t) => {
  const home = await withHome(t)
  await writeFile(join(home, 'sub-limits-provider-usage.json'), JSON.stringify({ source: 'dsh-oauth-subs', generatedAt: 1, reports: [{ provider: 'codex', accountId: 'old', fiveHour: { percent: 12 } }] }))
  const bridge = rpcServer((req, body) => req.url.endsWith('.status') ? { providers: {} } : undefined)
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  const answer = await serve(routes, { localPort: port })
  assert.equal(answer.body.reports.length, 0)
  assert.equal(answer.body.nativeSource, 'subscriptions')
})

test('a forbidden method answers a real 405 with an Allow header', async (t) => {
  await withHome(t)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  let status = null
  let allow
  let body
  await new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; if (name.toLowerCase() === 'allow') allow = value },
      end(chunk) { if (chunk !== undefined) body = String(chunk); status = this.statusCode; resolve() }
    }
    routes.get(PROVIDERS_ROUTE)({ method: 'POST', url: PROVIDERS_ROUTE, headers: {}, socket: { localPort: 3080 } }, res)
  })
  assert.equal(status, 405)
  assert.equal(allow, 'GET, HEAD')
  assert.equal(body, undefined)
})

test('the providers route refuses an untrusted browser authority before any quota work', async (t) => {
  await withHome(t)
  const { ctx, routes } = createContext({ requestRejection: () => 403 })
  apply(ctx, {})
  const answer = await serve(routes)
  assert.equal(answer.status, 403)
})

test('the providers route answers 503 when the connection service is missing', async (t) => {
  await withHome(t)
  const { ctx, routes } = createContext(undefined)
  apply(ctx, {})
  const answer = await serve(routes)
  assert.equal(answer.status, 503)
  assert.equal(answer.body.ok, false)
})

test('the providers route keeps reports and distinguishes source states when the native route fails', async (t) => {
  await withHome(t)
  const bridge = createServer((req, res) => {
    res.writeHead(500).end()
  })
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  const answer = await serve(routes, { localPort: port })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.code, 'NATIVE_HTTP_500')
  assert.equal(Array.isArray(answer.body.reports), true)
  assert.equal(answer.body.partial, true)
  const failed = Object.values(answer.body.sources)[0]
  assert.equal(failed.state, 'refused')
  assert.equal(failed.code.length > 0, true)
  assert.equal((answer.body.storage ?? []).includes('load-refused'), false)
})

test('the providers route serves restored rows after a restart while the native route keeps failing', async (t) => {
  const home = await withHome(t)
  await writeFile(join(home, 'provider-usage-snapshot.json'), JSON.stringify({
    version: 1, profile: (await import('./snapshot-store.js')).profileIdentity(home), source: 'dsh-subscriptions',
    nativeSource: 'subscriptions', generatedAt: Date.now() - 60_000, savedAt: Date.now() - 60_000,
    reports: [{ provider: 'codex', accountId: 'one', accountIndex: 1, updatedAt: Date.now() - 60_000, status: 'stale', stale: true, fiveHour: { percent: 41, stale: true, resetAt: Date.now() + 3_600_000 } }]
  }))
  const bridge = createServer((req, res) => { res.writeHead(500).end() })
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  const answer = await serve(routes, { localPort: port })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.reports.length, 1)
  assert.equal(answer.body.reports[0].accountId, 'one')
  assert.equal(answer.body.reports[0].fiveHour.percent, 41)
  assert.equal(answer.body.code, 'NATIVE_HTTP_500')
})

test('a corrupted saved snapshot never breaks the providers route', async (t) => {
  const home = await withHome(t)
  await writeFile(join(home, 'provider-usage-snapshot.json'), '{"version":1,"reports":[')
  const bridge = rpcServer((req, body) => req.url.endsWith('.status') ? { providers: { codex: { accounts: [{ key: 'one' }] } } } : { supported: true, fetchedAt: Date.now(), windows: [{ kind: 'session', usedPercent: 13, durationMs: 18_000_000 }] })
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  const answer = await serve(routes, { localPort: port })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.ok, true)
  assert.equal(answer.body.reports[0].fiveHour.percent, 13)
  assert.deepEqual(answer.body.storage, ['load-refused'])
})

test('a hung source answers the route early and then serves the finished background result', async (t) => {
  await withHome(t)
  let release
  const bridge = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (req.url.endsWith('.status')) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { providers: { codex: { accounts: [{ key: 'one' }] } } } } }))
      return
    }
    await new Promise((resolve) => { release = resolve })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { supported: true, fetchedAt: Date.now(), windows: [{ kind: 'session', usedPercent: 44, durationMs: 18_000_000 }] } } }))
  })
  const port = await listen(t, bridge)
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  apply(ctx, {})
  const startedAt = Date.now()
  const early = await serve(routes, { query: '?refresh=1&early=1', localPort: port })
  const elapsed = Date.now() - startedAt
  assert.equal(early.status, 200)
  assert.equal(early.body.partialEarly, true)
  assert.equal(elapsed < 1_000, true, `early answer took ${elapsed}ms`)
  assert.equal(Array.isArray(early.body.reports), true)
  release()
  await new Promise((resolve) => setTimeout(resolve, 150))
  const settled = await serve(routes, { localPort: port })
  assert.equal(Number.isInteger(settled.body.partialEarly), false)
  assert.equal(settled.body.reports[0].fiveHour.percent, 44)
})

test('a write refusal is logged once with a neutral reason and no file contents', async (t) => {
  const base = await withHome(t)
  await writeFile(join(base, 'blocked'), 'secret marker content')
  const blocked = join(base, 'blocked', 'profile')
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = blocked
  t.after(() => { if (saved === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved })
  const warnings = []
  const { ctx, routes } = createContext({ requestRejection: () => undefined })
  ctx.logger = { warn: (message) => warnings.push(String(message)) }
  apply(ctx, {})
  const bridge = rpcServer((req, body) => req.url.endsWith('.status') ? { providers: { codex: { accounts: [{ key: 'one' }] } } } : { supported: true, fetchedAt: Date.now(), windows: [{ kind: 'session', usedPercent: 21, durationMs: 18_000_000 }] })
  const port = await listen(t, bridge)
  const first = await serve(routes, { query: '?refresh=1', localPort: port })
  assert.equal(first.status, 200)
  assert.equal(first.body.persistError, true)
  assert.equal(first.body.persistReason, 'unwritable')
  assert.equal(first.body.reports[0].fiveHour.percent, 21)
  await serve(routes, { query: '?refresh=1', localPort: port })
  const persistWarnings = warnings.filter((line) => line.includes('snapshot write refused'))
  assert.equal(persistWarnings.length, 1)
  assert.equal(persistWarnings[0].includes('unwritable'), true)
  assert.equal(persistWarnings[0].includes('secret marker content'), false)
  assert.equal(JSON.stringify(first.body).includes('secret marker content'), false)
})

async function withProfiles(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sub-limits-profiles-'))
  const home = join(root, 'home')
  const profileA = join(root, 'profiles', 'a')
  const profileB = join(root, 'profiles', 'b')
  for (const directory of [home, profileA, profileB]) await mkdir(directory, { recursive: true })
  const saved = { home: process.env.DSH_HOME, profile: process.env.DSH_PROFILE_DIR }
  process.env.DSH_HOME = home
  t.after(() => {
    if (saved.home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.home
    if (saved.profile === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = saved.profile
  })
  return { root, home, profileA, profileB }
}

function bridgeWithQuota(percent) {
  return rpcServer((req, body) => req.url.endsWith('.status') ? { providers: { codex: { accounts: [{ key: 'one' }] } } } : { supported: true, fetchedAt: Date.now(), windows: [{ kind: 'session', usedPercent: percent, durationMs: 18_000_000 }] })
}

test('two DSH_PROFILE_DIR values under one DSH_HOME keep separate snapshots and identities', async (t) => {
  const { home, profileA, profileB } = await withProfiles(t)
  const port = await listen(t, bridgeWithQuota(61))
  process.env.DSH_PROFILE_DIR = profileA
  const first = await serve(createAppliedRoutes(), { query: '?refresh=1', localPort: port })
  assert.equal(first.body.reports[0].fiveHour.percent, 61)
  process.env.DSH_PROFILE_DIR = profileB
  const other = await serve(createAppliedRoutes(), { query: '?refresh=1', localPort: port })
  assert.equal(other.body.reports.find((row) => row.provider === 'codex').fiveHour.percent, 61)
  const storedA = JSON.parse(await readFile(join(profileA, 'provider-usage-snapshot.json'), 'utf8'))
  const storedB = JSON.parse(await readFile(join(profileB, 'provider-usage-snapshot.json'), 'utf8'))
  assert.notEqual(storedA.profile, storedB.profile)
  assert.equal(storedA.profile, (await import('./snapshot-store.js')).profileIdentity(profileA))
  assert.equal(storedB.profile, (await import('./snapshot-store.js')).profileIdentity(profileB))
  assert.equal(existsSync(join(home, 'provider-usage-snapshot.json')), false)
})

test('a shared legacy snapshot in DSH_HOME is never published into an explicit profile', async (t) => {
  const { home, profileB } = await withProfiles(t)
  await writeFile(join(home, 'sub-limits-provider-usage.json'), JSON.stringify({
    version: 1, profile: (await import('./snapshot-store.js')).profileIdentity(home), source: 'dsh-subscriptions',
    nativeSource: 'subscriptions', generatedAt: Date.now() - 60_000, savedAt: Date.now() - 60_000,
    reports: [{ provider: 'codex', accountId: 'one', accountIndex: 1, updatedAt: Date.now() - 60_000, status: 'stale', stale: true, fiveHour: { percent: 77, stale: true, resetAt: Date.now() + 3_600_000 } }]
  }))
  process.env.DSH_PROFILE_DIR = profileB
  const failing = createServer((req, res) => { res.writeHead(500).end() })
  const port = await listen(t, failing)
  const answer = await serve(createAppliedRoutes(), { localPort: port })
  assert.deepEqual(answer.body.reports.filter((row) => row.provider === 'codex'), [])
  assert.equal(existsSync(join(profileB, 'provider-usage-snapshot.json')), false)
})

test('without DSH_PROFILE_DIR the snapshot stays in DSH_HOME as before', async (t) => {
  const { home } = await withProfiles(t)
  delete process.env.DSH_PROFILE_DIR
  const port = await listen(t, bridgeWithQuota(42))
  const answer = await serve(createAppliedRoutes(), { query: '?refresh=1', localPort: port })
  assert.equal(answer.body.reports[0].fiveHour.percent, 42)
  const stored = JSON.parse(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8'))
  assert.equal(stored.profile, (await import('./snapshot-store.js')).profileIdentity(home))
})

test('two Host profileContext values without DSH_PROFILE_DIR keep separate snapshots and identities', async (t) => {
  const { home, profileA, profileB } = await withProfiles(t)
  delete process.env.DSH_PROFILE_DIR
  const port = await listen(t, bridgeWithQuota(63))
  const routesA = createAppliedRoutes({ profileContext: { name: 'a', dir: profileA, home } })
  const first = await serve(routesA, { query: '?refresh=1', localPort: port })
  assert.equal(first.body.reports[0].fiveHour.percent, 63)
  const routesB = createAppliedRoutes({ profileContext: { name: 'b', dir: profileB, home } })
  const second = await serve(routesB, { query: '?refresh=1', localPort: port })
  assert.equal(second.body.reports.find((row) => row.provider === 'codex').fiveHour.percent, 63)
  const storedA = JSON.parse(await readFile(join(profileA, 'provider-usage-snapshot.json'), 'utf8'))
  const storedB = JSON.parse(await readFile(join(profileB, 'provider-usage-snapshot.json'), 'utf8'))
  assert.notEqual(storedA.profile, storedB.profile)
  assert.equal(storedA.profile, (await import('./snapshot-store.js')).profileIdentity(profileA))
  assert.equal(storedB.profile, (await import('./snapshot-store.js')).profileIdentity(profileB))
  assert.equal(existsSync(join(home, 'provider-usage-snapshot.json')), false)
})
