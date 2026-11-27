import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as usage from './provider-usage.js'
import { createServer } from 'node:http'

for (const authority of ['catadogs.duckdns.org', '192.168.1.184:3080', 'localhost:3080', '127.0.0.1:3080']) {
  test(`native bridge preserves browser authentication for ${authority}`, async (t) => {
    const calls = []
    const server = createServer((req, res) => {
      calls.push({ path: req.url, host: req.headers.host, origin: req.headers.origin })
      if (req.headers.host !== authority || req.headers.cookie !== 'authority-bound-session=test') {
        res.writeHead(401).end()
        return
      }
      res.setHeader('content-type', 'application/json')
      const value = req.url.endsWith('/status') ? account(good) : { ...good, updatedAt: Date.now() }
      res.end(JSON.stringify({ result: { ok: true, value } }))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    })
    const result = await usage.requestNativeSnapshot({ socket: { localPort: server.address().port }, headers: { host: authority, cookie: 'authority-bound-session=test' } }, true)
    assert.equal(result.accounts.codex.accounts[0].quota.status, 'ready')
    assert.equal(result.accounts.codex.accounts[0].quota.rows[0].usedPercent, 23)
    assert.deepEqual(calls, [
      { path: '/api/oauth-subs-auth/status', host: authority, origin: `http://${authority}` },
      { path: '/api/oauth-subs-auth/quota', host: authority, origin: `http://${authority}` }
    ])
  })
}

test('native bridge refuses redirects without forwarding browser cookies', async (t) => {
  let redirected = false
  const server = createServer((req, res) => {
    if (req.url === '/redirect-target') {
      redirected = true
      res.end('{}')
    } else res.writeHead(302, { location: '/redirect-target' }).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  await assert.rejects(usage.requestNativeSnapshot({ socket: { localPort: server.address().port }, headers: { host: 'catadogs.duckdns.org', cookie: 'authority-bound-session=test' } }, true), /NATIVE_UNAVAILABLE/)
  assert.equal(redirected, false)
})

const now = 1793688000000
const account = (quota) => ({ accounts: { codex: { accounts: [{ id: 'one', account: 'test@example.com', quota }] } } })
const good = { status: 'ready', updatedAt: now, rows: [{ kind: 'primary', usedPercent: 23, windowMinutes: 300, resetAt: now + 3600000 }, { kind: 'weekly', usedPercent: 51, windowMinutes: 10080 }] }

test('Antigravity fallback percentages do not invent a five-hour duration', () => {
  const result = usage.normalizeNativeSnapshot({ accounts: { antigravity: { accounts: [{ id: 'a', quota: { status: 'ready', updatedAt: now, rows: [{ kind: 'product', product: 'Gemini', usedPercent: 33, resetAt: now + 3600000 }] } }] } } }, now)
  assert.equal(result.reports[0].fiveHour, undefined)
  assert.equal(result.reports[0].unscoped.percent, 33)
  assert.equal(result.reports[0].unscoped.resetAt, now + 3600000)
})

test('native quota adapter preserves windows and ignores missing percentages', () => {
  assert.equal(typeof usage.normalizeNativeSnapshot, 'function')
  const result = usage.normalizeNativeSnapshot(account(good), now)
  assert.equal(result.reports[0].fiveHour.percent, 23)
  assert.equal(result.reports[0].sevenDay.percent, 51)
  assert.equal(result.reports[0].fiveHour.resetAt, now + 3600000)
  const empty = usage.normalizeNativeSnapshot(account({ status: 'ready', rows: [{ kind: 'primary', usedPercent: null }] }), now)
  assert.equal(empty.reports[0].fiveHour, undefined)
  assert.equal(empty.reports[0].status, 'unknown')
})

test('Antigravity pools retain independent primary and weekly windows', () => {
  assert.equal(typeof usage.normalizeNativeSnapshot, 'function')
  const result = usage.normalizeNativeSnapshot({ accounts: { antigravity: { accounts: [{ id: 'a', quota: { status: 'ready', updatedAt: now, rows: [{ kind: 'heading', product: 'Gemini Models' }, { kind: 'primary', product: 'Gemini Models', usedPercent: 15, windowMinutes: 300 }, { kind: 'weekly', product: 'Gemini Models', usedPercent: 45 }, { kind: 'primary', product: 'Claude and GPT models', usedPercent: 70, windowMinutes: 300 }] } }] } } }, now)
  assert.equal(result.reports.length, 2)
  assert.equal(result.reports[0].sevenDay.percent, 45)
  assert.equal(result.reports[1].fiveHour.percent, 70)
})

test('native collector persists last-good quotas and marks failures stale without leaking errors', async (t) => {
  assert.equal(typeof usage.createProviderUsage, 'function')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-native-'))
  assert.ok(directory.startsWith(join(tmpdir(), 'dsh-native-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  let fail = false
  const collect = usage.createProviderUsage({ snapshotPath: path, now: () => now, requestSnapshot: async () => { if (fail) throw new Error('secret-token'); return account(good) } })
  assert.equal((await collect({}, true)).reports[0].fiveHour.percent, 23)
  fail = true
  const stale = await collect({}, true)
  assert.equal(stale.stale, true)
  assert.equal(stale.reports[0].fiveHour.percent, 23)
  assert.equal(stale.reports[0].stale, true)
  assert.equal(stale.reports[0].fiveHour.stale, true)
  assert.equal(JSON.stringify(stale).includes('secret-token'), false)
  assert.equal((await readFile(path, 'utf8')).includes('accessToken'), false)
  const restarted = usage.createProviderUsage({ snapshotPath: path, now: () => now, requestSnapshot: async () => { throw new Error('offline') } })
  assert.equal((await restarted({}, true)).reports[0].fiveHour.percent, 23)
})

test('partial account failure retains only that account last-good data', async () => {
  assert.equal(typeof usage.createProviderUsage, 'function')
  let value = account(good)
  const collect = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => value })
  await collect({}, true)
  value = account({ status: 'error', error: 'secret-token', rows: [] })
  const stale = await collect({}, true)
  assert.equal(stale.reports[0].fiveHour.percent, 23)
  assert.equal(stale.reports[0].stale, true)
  value = { accounts: { codex: { accounts: [] } } }
  assert.equal((await collect({}, true)).reports.length, 0)
})

test('bridge pins the local origin and never forwards credentials on redirects', async () => {
  assert.equal(typeof usage.requestNativeSnapshot, 'function')
  let target, options
  await usage.requestNativeSnapshot({ socket: { localPort: 3080 }, headers: { cookie: 'session=test', host: 'attacker.invalid' } }, true, async (url, init) => {
    target = url; options = init
    return { ok: true, json: async () => ({ result: { ok: true, value: { accounts: {} } } }) }
  })
  assert.equal(target, 'http://127.0.0.1:3080/api/oauth-subs-auth/status')
  assert.equal(options.redirect, 'error')
  assert.equal(options.headers.cookie, 'session=test')
  assert.equal(JSON.parse(options.body).payload.fresh, true)
})

test('manual refresh requests account quotas only for supported native families', async () => {
  const calls = []
  const fetchFn = async (url, options) => {
    calls.push({ url, payload: JSON.parse(options.body).payload })
    const value = url.endsWith('/status') ? { accounts: { codex: { accounts: [{ id: 'one', quota: { status: 'idle' } }] }, ['unknown-family']: { accounts: [{ id: 'key' }] } } } : good
    return { ok: true, json: async () => ({ result: { ok: true, value } }) }
  }
  const result = await usage.requestNativeSnapshot({ socket: { localPort: 3080 }, headers: {} }, true, fetchFn)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].payload, { provider: 'codex', id: 'one' })
  assert.equal(result.accounts.codex.accounts[0].quota.status, 'ready')
})

test('failed revalidated status falls back to the cheap cached snapshot', async () => {
  const calls = []
  const fetchFn = async (url, options) => {
    const payload = JSON.parse(options.body).payload
    calls.push(payload)
    if (payload.revalidateQuota) throw Object.assign(new Error('timeout'), { code: 'ABORT_ERR' })
    return { ok: true, json: async () => ({ result: { ok: true, value: { accounts: { codex: { accounts: [{ id: 'one', quota: { ...good, updatedAt: Date.now() } }] } } } } }) }
  }
  const result = await usage.requestNativeSnapshot({ socket: { localPort: 3080 }, headers: {} }, false, fetchFn)
  assert.deepEqual(calls, [{ fresh: false, revalidateQuota: true }, { fresh: false, revalidateQuota: false }])
  assert.equal(result.accounts.codex.accounts[0].quota.status, 'ready')
})

test('invalid JSON numeric types never fabricate quota percentages', () => {
  for (const invalid of [false, true, [], [7], {}, '   ']) {
    for (const field of ['usedPercent', 'remainingPercent']) {
      const result = usage.normalizeNativeSnapshot(account({ status: 'ready', updatedAt: now, rows: [{ kind: 'primary', windowMinutes: 300, [field]: invalid }] }), now)
      assert.equal(result.reports[0].fiveHour, undefined, `${field}: ${JSON.stringify(invalid)}`)
    }
  }
  const valid = usage.normalizeNativeSnapshot(account({ ...good, rows: [{ kind: 'primary', windowMinutes: '300', usedPercent: '23.5' }] }), now)
  assert.equal(valid.reports[0].fiveHour.percent, 23.5)
})

test('automatic poll refreshes aged native quotas instead of trusting status revalidation', async () => {
  const aged = { ...good, updatedAt: Date.now() - 900_000 }
  const current = { ...good, updatedAt: Date.now(), rows: [{ kind: 'primary', windowMinutes: 300, usedPercent: 62 }] }
  const methods = []
  const result = await usage.requestNativeSnapshot({ socket: { localPort: 3080 }, headers: {} }, false, async (url) => {
    methods.push(url.split('/').at(-1))
    return { ok: true, json: async () => ({ result: { ok: true, value: url.endsWith('/status') ? account(aged) : current } }) }
  })
  assert.equal(result.accounts.codex.accounts[0].quota.updatedAt, current.updatedAt)
  assert.equal(usage.normalizeNativeSnapshot(result).reports[0].fiveHour.percent, 62)
  assert.deepEqual(methods, ['status', 'quota'])
})

test('automatic poll does not force a quota younger than the native cache interval', async () => {
  const current = { ...good, updatedAt: Date.now() }
  let calls = 0
  const result = await usage.requestNativeSnapshot({ socket: { localPort: 3080 }, headers: {} }, false, async () => {
    calls += 1
    return { ok: true, json: async () => ({ result: { ok: true, value: account(current) } }) }
  })
  assert.equal(result.accounts.codex.accounts[0].quota.updatedAt, current.updatedAt)
  assert.equal(calls, 1)
})

test('expired collector cache recovers automatically after a transient failure', async () => {
  let at = now
  let fail = false
  let snapshot = account(good)
  const collect = usage.createProviderUsage({ now: () => at, requestSnapshot: async () => { if (fail) throw new Error('offline'); return snapshot } })
  await collect({})
  at += 61_000
  fail = true
  assert.equal((await collect({})).code, 'NATIVE_UNAVAILABLE')
  at += 61_000
  fail = false
  snapshot = account({ ...good, updatedAt: at })
  const recovered = await collect({})
  assert.equal(recovered.code, undefined)
  assert.equal(recovered.stale, false)
  assert.equal(recovered.generatedAt, at)
})

test('failed account refresh marks every preserved window stale', async () => {
  let snapshot = account(good)
  const collect = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => snapshot })
  await collect({}, true)
  snapshot = account({ status: 'error', rows: [] })
  const result = await collect({}, true)
  assert.equal(result.reports[0].fiveHour.stale, true)
  assert.equal(result.reports[0].sevenDay.stale, true)
  assert.equal(result.reports[0].updatedAt, now)
})

test('expired provider windows are retained as stale readings without inventing a reset', () => {
  const result = usage.normalizeNativeSnapshot(account({ ...good, rows: [{ kind: 'primary', windowMinutes: 300, usedPercent: 100, resetAt: now - 1000 }] }), now)
  assert.equal(result.reports[0].fiveHour.percent, 100)
  assert.equal(result.reports[0].fiveHour.stale, true)
  assert.equal(result.reports[0].stale, true)
})

test('native dollar allowances retain their period and purchased currency', () => {
  const result = usage.normalizeNativeSnapshot(account({ ...good, rows: [
    { kind: 'primary', usedPercent: 20, used: 2, total: 10, unit: 'usd', resetAt: now + 86400000 },
    { kind: 'prepaid', key: 'purchased', remaining: 3, unit: 'usd' }
  ] }), now)
  assert.equal(result.reports[0].fiveHour, undefined)
  assert.equal(result.reports[0].unscoped.percent, 20)
  assert.equal(result.reports[0].unscoped.unit, 'usd')
  assert.equal(result.reports[0].unscoped.used, 2)
  assert.equal(result.reports[0].unscoped.limit, 10)
  assert.equal(result.reports[0].balances[0].unit, 'usd')
  assert.equal(result.reports[0].balances[0].remaining, 3)
})

test('a failed quota refresh preserves the native successful time on a cold collector', async () => {
  const result = await usage.requestNativeSnapshot({ socket: { localPort: 3080 }, headers: {} }, true, async (url) => ({
    ok: true, json: async () => ({ result: { ok: true, value: url.endsWith('/status') ? account(good) : { status: 'error', updatedAt: Date.now(), rows: good.rows } } })
  }))
  const normalized = usage.normalizeNativeSnapshot(result)
  assert.equal(normalized.reports[0].updatedAt, now)
  assert.equal(normalized.reports[0].status, 'stale')
  assert.equal(normalized.reports[0].fiveHour.percent, 23)
})

test('failed cheap status on manual refresh propagates the failure', async () => {
  let calls = 0
  const fetchFn = async () => { calls += 1; throw new Error('down') }
  await assert.rejects(usage.requestNativeSnapshot({ socket: { localPort: 3080 }, headers: {} }, true, fetchFn), /NATIVE_UNAVAILABLE/)
  assert.equal(calls, 1)
})

const opencodeConsole = {
  product: 'go',
  renewalProduct: 'go',
  access: {
    startsAt: '2026-11-06T16:17:42.000Z',
    endsAt: '2026-12-06T16:17:42.000Z',
    meters: {
      fiveHour: { resetsAt: '2026-11-07T17:04:00.000Z', limitMicroCents: '1200000000', usedMicroCents: '3049328' },
      week: { resetsAt: '2026-11-09T00:00:00.000Z', limitMicroCents: '3000000000', usedMicroCents: '242248638' },
      month: { resetsAt: '2026-12-06T16:17:42.000Z', limitMicroCents: '6000000000', usedMicroCents: '150000000' }
    }
  }
}
const opencodePercent = {
  usage: {
    rolling: { status: 'ok', percent: 11, resetsAt: '2026-11-07T17:04:00.000Z' },
    weekly: { status: 'ok', percent: 8, resetsAt: '2026-11-09T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 4, resetsAt: '2026-12-06T16:17:42.000Z' }
  }
}

test('opencode go console meters become 5h, 7d and 30d dollar windows', () => {
  const report = usage.normalizeOpencodeGoConsole(opencodeConsole, now)
  assert.equal(report.provider, 'opencode-go')
  assert.equal(report.plan, 'go')
  assert.equal(report.fiveHour.percent, 0.25411066666666666)
  assert.equal(Math.round(report.fiveHour.percent * 100) / 100, 0.25)
  assert.equal(report.fiveHour.used, 0.03049328)
  assert.equal(report.fiveHour.limit, 12)
  assert.equal(report.fiveHour.unit, 'usd')
  assert.equal(report.fiveHour.resetAt, Date.parse('2026-11-07T17:04:00.000Z'))
  assert.equal(Math.round(report.sevenDay.percent), 8)
  assert.equal(Math.round(report.monthly.percent), 3)
})

test('opencode go percent payload carries the three subscription windows', () => {
  const report = usage.normalizeOpencodeGoPercent(opencodePercent, now)
  assert.equal(report.fiveHour.percent, 11)
  assert.equal(report.sevenDay.percent, 8)
  assert.equal(report.monthly.percent, 4)
  assert.equal(report.fiveHour.resetAt, Date.parse('2026-11-07T17:04:00.000Z'))
  assert.throws(() => usage.normalizeOpencodeGoPercent({ usage: {} }, now), /OPENCODE_UNAVAILABLE/)
  assert.throws(() => usage.normalizeOpencodeGoConsole({ access: null }, now), /OPENCODE_UNAVAILABLE/)
})

test('opencode go keeps its percentages when the console route is unavailable', async () => {
  const targets = []
  const fetchFn = async (url) => {
    targets.push(url)
    if (url.includes('/console/api/go/status')) return { ok: false, status: 401, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => opencodePercent }
  }
  const report = await usage.fetchOpencodeGoUsage('sk-test-key', { fetchFn, now: () => now })
  assert.deepEqual(targets, ['https://opencode.ai/console/api/go/status', 'https://opencode.ai/zen/go/v1/usage'])
  assert.equal(report.fiveHour.percent, 11)
})

test('opencode go subscriptions join the provider usage panel', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-opencode-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  const collect = usage.createProviderUsage({
    snapshotPath: path, now: () => now, requestSnapshot: async () => account(good),
    opencodeKey: async () => 'sk-secret-key', fetchOpencode: async () => usage.normalizeOpencodeGoConsole(opencodeConsole, now)
  })
  const result = await collect({}, true)
  const report = result.reports.find((row) => row.provider === 'opencode-go')
  assert.equal(report.fiveHour.percent, 0.25411066666666666)
  assert.equal(result.reports.find((row) => row.provider === 'codex').fiveHour.percent, 23)
  assert.equal((await readFile(path, 'utf8')).includes('sk-secret-key'), false)
})

test('a failed opencode go read keeps the last percentages as stale', async () => {
  let fail = false
  const collect = usage.createProviderUsage({
    now: () => now, requestSnapshot: async () => account(good), opencodeKey: async () => 'sk-secret-key',
    fetchOpencode: async () => { if (fail) throw new Error('offline'); return usage.normalizeOpencodeGoPercent(opencodePercent, now) }
  })
  await collect({}, true)
  fail = true
  const report = (await collect({}, true)).reports.find((row) => row.provider === 'opencode-go')
  assert.equal(report.fiveHour.percent, 11)
  assert.equal(report.stale, true)
  assert.equal(report.fiveHour.stale, true)
})

test('opencode go without a stored key shows no row, and a rejected key stays unknown', async () => {
  const absent = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => account(good) })
  assert.equal((await absent({}, true)).reports.some((row) => row.provider === 'opencode-go'), false)
  const rejected = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => account(good), opencodeKey: async () => 'sk-bad', fetchOpencode: async () => { throw new Error('offline') } })
  const report = (await rejected({}, true)).reports.find((row) => row.provider === 'opencode-go')
  assert.equal(report.status, 'unknown')
  assert.equal(report.noLimits, undefined)
})

test('a failed snapshot rename removes the temporary file', async (t) => {
  const { mkdir, readdir } = await import('node:fs/promises')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-sub-limits-tmp-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  await mkdir(path)
  const collect = usage.createProviderUsage({ snapshotPath: path, now: () => now, requestSnapshot: async () => account(good) })
  const result = await collect({}, true)
  assert.equal(result.persistenceError, true)
  assert.deepEqual((await readdir(directory)).filter((name) => name.endsWith('.tmp')), [])
})

const openrouterCredits = { data: { total_credits: 41, total_usage: 35.287368955 } }
const openrouterKeyInfo = { data: { label: 'sk-or-v1-8d7...086', limit: 10, limit_reset: null, limit_remaining: 3.8852277539999998, usage: 6.114772246, is_free_tier: false } }

test('openrouter reports the account balance first and the key limit second', () => {
  const report = usage.normalizeOpenrouterUsage(openrouterCredits, openrouterKeyInfo, now)
  assert.equal(report.provider, 'openrouter')
  assert.equal(report.accountId, 'api-key')
  assert.equal(report.accountLabel, 'DSH')
  assert.equal(report.status, 'ready')
  assert.equal(report.stale, false)
  assert.deepEqual(report.balances, [
    { label: 'account', remaining: 5.712631045000002, used: 35.287368955, limit: 41, unit: 'usd' },
    { label: 'key', remaining: 3.8852277539999998, used: 6.114772246, limit: 10, unit: 'usd' }
  ])
})

test('openrouter keeps the account balance when the key has no limit', () => {
  const report = usage.normalizeOpenrouterUsage(openrouterCredits, { data: { limit: null, limit_remaining: null, usage: 6 } }, now)
  assert.equal(report.balances.length, 1)
  assert.equal(report.balances[0].label, 'account')
  assert.equal(report.balances[0].remaining, 5.712631045000002)
})

test('openrouter falls back to the key balance when credits are unavailable', () => {
  const report = usage.normalizeOpenrouterUsage(undefined, openrouterKeyInfo, now)
  assert.equal(report.balances.length, 1)
  assert.equal(report.balances[0].label, 'key')
  assert.equal(report.balances[0].remaining, 3.8852277539999998)
  assert.throws(() => usage.normalizeOpenrouterUsage({}, {}, now), /OPENROUTER_UNAVAILABLE/)
})

test('openrouter reads both real routes and tolerates one of them failing', async () => {
  const targets = []
  const fetchFn = async (url, options) => {
    targets.push(url)
    assert.equal(options.headers.authorization, 'Bearer sk-or-secret')
    assert.equal(options.redirect, 'error')
    if (url.endsWith('/api/v1/credits')) return { ok: true, json: async () => openrouterCredits }
    return { ok: false, status: 500, json: async () => ({}) }
  }
  const report = await usage.fetchOpenrouterUsage('sk-or-secret', { fetchFn, now: () => now })
  assert.deepEqual(targets, ['https://openrouter.ai/api/v1/credits', 'https://openrouter.ai/api/v1/key'])
  assert.equal(report.balances.length, 1)
  assert.equal(report.balances[0].label, 'account')
  assert.equal(report.partial, true)
  assert.equal(report.status, 'stale')
  assert.equal(report.stale, true)
})

test('a partial openrouter read is reported as degraded and persisted with its reason', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-openrouter-partial-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  const collect = usage.createProviderUsage({
    snapshotPath: path, now: () => now, requestSnapshot: async () => ({ accounts: {} }), configuredProviders: () => ['openrouter'],
    openrouterKey: async () => 'sk-or-secret',
    fetchOpenrouter: async (key, options) => usage.fetchOpenrouterUsage(key, {
      ...options,
      fetchFn: async (url) => url.endsWith('/api/v1/credits')
        ? { ok: true, json: async () => openrouterCredits }
        : { ok: false, status: 500, json: async () => ({}) }
    })
  })
  const result = await collect({}, true)
  const report = result.reports.find((row) => row.provider === 'openrouter')
  assert.equal(report.balances[0].label, 'account')
  assert.equal(report.stale, true)
  assert.equal(result.partial, true)
  assert.equal(result.providers.openrouter.state, 'degraded')
  assert.equal(result.providers.openrouter.code, 'OPENROUTER_PARTIAL')
  const stored = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(stored.providers.openrouter.state, 'degraded')
  assert.equal(stored.providers.openrouter.code, 'OPENROUTER_PARTIAL')
})

test('openrouter balances join the provider usage panel without leaking the key', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-openrouter-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  const collect = usage.createProviderUsage({
    snapshotPath: path, now: () => now, requestSnapshot: async () => account(good), configuredProviders: () => ['openrouter'],
    openrouterKey: async () => 'sk-or-secret', fetchOpenrouter: async () => usage.normalizeOpenrouterUsage(openrouterCredits, openrouterKeyInfo, now)
  })
  const result = await collect({}, true)
  const report = result.reports.find((row) => row.provider === 'openrouter')
  assert.equal(report.balances[0].remaining, 5.712631045000002)
  assert.equal(report.balances[1].remaining, 3.8852277539999998)
  assert.equal(result.providers.openrouter.state, 'ok')
  assert.equal(JSON.stringify(result).includes('sk-or-secret'), false)
  assert.equal(/"[a-f0-9]{12}"/.test(JSON.stringify(result)), false)
  const stored = await readFile(path, 'utf8')
  assert.equal(stored.includes('sk-or-secret'), false)
  assert.equal(typeof JSON.parse(stored).reports.find((row) => row.provider === 'openrouter').keyId, 'string')
})

test('a failed openrouter read keeps the last balances stale and a rotated key drops them', async () => {
  let key = 'sk-or-one'
  let fail = false
  const collect = usage.createProviderUsage({
    now: () => now, requestSnapshot: async () => ({ accounts: {} }), configuredProviders: () => ['openrouter'],
    openrouterKey: async () => key,
    fetchOpenrouter: async () => {
      if (fail) throw Object.assign(new Error('OPENROUTER_UNAVAILABLE'), { code: 'OPENROUTER_UNAVAILABLE' })
      return usage.normalizeOpenrouterUsage(openrouterCredits, openrouterKeyInfo, now)
    }
  })
  const first = (await collect({}, true)).reports.find((row) => row.provider === 'openrouter')
  assert.equal(first.balances[0].remaining, 5.712631045000002)
  fail = true
  const stale = (await collect({}, true)).reports.find((row) => row.provider === 'openrouter')
  assert.equal(stale.status, 'stale')
  assert.equal(stale.balances[0].remaining, 5.712631045000002)
  key = 'sk-or-two'
  const rotated = (await collect({}, true)).reports.find((row) => row.provider === 'openrouter')
  assert.equal(rotated.status, 'unknown')
  assert.equal(rotated.balances, undefined)
})

test('an unconfigured openrouter is never read and a missing key shows no row', async () => {
  let calls = 0
  const unconfigured = usage.createProviderUsage({
    now: () => now, requestSnapshot: async () => ({ accounts: {} }), configuredProviders: () => [],
    openrouterKey: async () => 'sk-or-secret', fetchOpenrouter: async () => { calls += 1; return usage.normalizeOpenrouterUsage(openrouterCredits, openrouterKeyInfo, now) }
  })
  assert.equal((await unconfigured({}, true)).reports.some((row) => row.provider === 'openrouter'), false)
  assert.equal(calls, 0)
  const missing = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => ({ accounts: {} }), configuredProviders: () => ['openrouter'] })
  assert.equal((await missing({}, true)).reports.some((row) => row.provider === 'openrouter'), false)
})

test('a restored openrouter balance stays stale while the same key keeps failing', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-openrouter-restore-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  const keyId = usage.credentialFingerprint('sk-or-secret')
  await writeFile(path, JSON.stringify({
    version: 1, profile: (await import('./snapshot-store.js')).profileIdentity(directory), source: 'dsh-subscriptions',
    nativeSource: 'subscriptions', generatedAt: now, savedAt: now,
    reports: [{ provider: 'openrouter', accountId: 'api-key', accountIndex: 1, accountLabel: 'DSH', updatedAt: now, status: 'ready', stale: false, keyId,
      balances: [{ label: 'account', remaining: 5.712631045, used: 35.287368955, limit: 41, unit: 'usd' }] }]
  }))
  const collect = usage.createProviderUsage({
    snapshotPath: path, now: () => now, requestSnapshot: async () => ({ accounts: {} }), configuredProviders: () => ['openrouter'],
    openrouterKey: async () => 'sk-or-secret', fetchOpenrouter: async () => { throw Object.assign(new Error('OPENROUTER_UNAVAILABLE'), { code: 'OPENROUTER_UNAVAILABLE' }) }
  })
  const report = (await collect({}, true)).reports.find((row) => row.provider === 'openrouter')
  assert.equal(report.status, 'stale')
  assert.equal(report.balances[0].remaining, 5.712631045)
})

const deepseekBalance = { is_available: true, balance_infos: [{ currency: 'USD', total_balance: '10.80', granted_balance: '0.92', topped_up_balance: '9.87' }] }

test('deepseek balance splits the total, granted and topped-up amounts', () => {
  const at = Date.parse('2026-11-14T07:30:00Z')
  const report = usage.normalizeDeepseekBalance(deepseekBalance, at)
  assert.equal(report.provider, 'deepseek-official')
  assert.equal(report.accountId, 'api-key')
  assert.equal(report.status, 'ready')
  assert.equal(report.stale, false)
  assert.equal(report.updatedAt, at)
  assert.equal(report.balances.length, 3)
  assert.equal(report.balances[0].label, 'balance')
  assert.equal(report.balances[0].remaining, 10.8)
  assert.equal(report.balances[0].unit, 'usd')
  assert.equal(report.balances[1].label, 'granted')
  assert.equal(report.balances[1].remaining, 0.92)
  assert.equal(report.balances[2].label, 'topped up')
  assert.equal(report.balances[2].remaining, 9.87)
})

test('deepseek pricing follows the documented peak windows', () => {
  assert.equal(usage.deepseekPricing(Date.parse('2026-11-10T02:30:00Z')).pricing, 'peak')
  assert.equal(usage.deepseekPricing(Date.parse('2026-11-10T05:00:00Z')).pricing, 'off-peak')
  assert.equal(usage.deepseekPricing(Date.parse('2026-11-10T10:00:00Z')).pricing, 'off-peak')
  assert.equal(usage.deepseekPricing(Date.parse('2026-11-13T23:30:00Z')).pricing, 'off-peak')
  assert.equal(usage.deepseekPricing(Date.parse('2026-11-14T07:30:00Z')).pricing, 'off-peak')
})

test('deepseek pricing switches on the documented boundaries', () => {
  assert.equal(usage.deepseekPricing(Date.parse('2026-11-10T02:30:00Z')).pricingUntil, Date.parse('2026-11-10T04:00:00Z'))
  assert.equal(usage.deepseekPricing(Date.parse('2026-11-10T05:00:00Z')).pricingUntil, Date.parse('2026-11-10T06:00:00Z'))
  assert.equal(usage.deepseekPricing(Date.parse('2026-11-13T23:30:00Z')).pricingUntil, Date.parse('2026-11-16T01:00:00Z'))
  assert.equal(usage.deepseekPricing(Date.parse('2026-11-14T07:30:00Z')).pricingUntil, Date.parse('2026-11-16T01:00:00Z'))
})

test('deepseek refuses a payload without a usable balance', () => {
  assert.throws(() => usage.normalizeDeepseekBalance({}, now), /DEEPSEEK_UNAVAILABLE/)
  assert.throws(() => usage.normalizeDeepseekBalance({ balance_infos: [] }, now), /DEEPSEEK_UNAVAILABLE/)
  assert.throws(() => usage.normalizeDeepseekBalance({ balance_infos: [{ total_balance: '1.00' }] }, now), /DEEPSEEK_UNAVAILABLE/)
})

test('deepseek reads the balance route once', async () => {
  const targets = []
  const fetchFn = async (url, options) => {
    targets.push(url)
    assert.equal(options.headers.authorization, 'Bearer sk-ds-test')
    assert.equal(options.redirect, 'error')
    return { ok: true, json: async () => deepseekBalance }
  }
  const report = await usage.fetchDeepseekBalance('sk-ds-test', { fetchFn, now: () => Date.parse('2026-11-14T07:30:00Z') })
  assert.deepEqual(targets, ['https://api.deepseek.com/user/balance'])
  assert.equal(report.balances[0].remaining, 10.8)
  assert.equal(report.pricing, 'off-peak')
  await assert.rejects(usage.fetchDeepseekBalance('   ', { fetchFn }), /DEEPSEEK_UNAVAILABLE/)
  await assert.rejects(usage.fetchDeepseekBalance('sk-ds-bad', { fetchFn: async () => ({ ok: false, status: 401, json: async () => ({}) }) }), /DEEPSEEK_UNAVAILABLE/)
})

test('deepseek balance joins the provider usage panel without leaking the key', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-deepseek-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  const at = () => Date.parse('2026-11-14T07:30:00Z')
  const fresh = { ...good, updatedAt: at(), rows: good.rows.map((row) => ({ ...row, ...(row.resetAt === undefined ? {} : { resetAt: at() + 3_600_000 }) })) }
  const collect = usage.createProviderUsage({
    snapshotPath: path, now: at, requestSnapshot: async () => account(fresh), configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-ds-secret',
    fetchDeepseek: async () => usage.normalizeDeepseekBalance(deepseekBalance, at())
  })
  const result = await collect({}, true)
  const report = result.reports.find((row) => row.provider === 'deepseek-official')
  assert.equal(report.balances[0].remaining, 10.8)
  assert.equal(report.pricing, 'off-peak')
  assert.equal(report.pricingUntil, Date.parse('2026-11-16T01:00:00Z'))
  assert.equal(result.reports.find((row) => row.provider === 'codex').fiveHour.percent, 23)
  assert.equal((await readFile(path, 'utf8')).includes('sk-ds-secret'), false)
})

test('a failed deepseek read keeps the last balance as stale with a fresh window', async () => {
  const at = () => Date.parse('2026-11-14T07:30:00Z')
  const fresh = { ...good, updatedAt: at(), rows: good.rows.map((row) => ({ ...row, ...(row.resetAt === undefined ? {} : { resetAt: at() + 3_600_000 }) })) }
  let fail = false
  const collect = usage.createProviderUsage({
    now: at, requestSnapshot: async () => account(fresh), configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-ds-secret',
    fetchDeepseek: async () => { if (fail) throw new Error('offline'); return usage.normalizeDeepseekBalance(deepseekBalance, at()) }
  })
  await collect({}, true)
  fail = true
  const report = (await collect({}, true)).reports.find((row) => row.provider === 'deepseek-official')
  assert.equal(report.balances[0].remaining, 10.8)
  assert.equal(report.status, 'stale')
  assert.equal(report.stale, true)
  assert.equal(report.pricing, 'off-peak')
  assert.equal(report.pricingUntil, Date.parse('2026-11-16T01:00:00Z'))
})

test('a rejected deepseek key stays unknown and an unconfigured one is never read', async () => {
  let calls = 0
  const fetchDeepseek = async () => { calls += 1; throw new Error('unauthorized') }
  const cold = usage.createProviderUsage({
    now: () => now, requestSnapshot: async () => account(good), configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-ds-bad', fetchDeepseek
  })
  const unknown = (await cold({}, true)).reports.find((row) => row.provider === 'deepseek-official')
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.balances, undefined)
  assert.equal(calls, 1)
  const unconfigured = usage.createProviderUsage({
    now: () => now, requestSnapshot: async () => account(good), configuredProviders: () => [],
    deepseekKey: async () => 'sk-ds-secret', fetchDeepseek
  })
  const result = await unconfigured({}, true)
  assert.equal(calls, 1)
  assert.equal(result.reports.some((row) => row.provider === 'deepseek-official'), false)
  const keyless = usage.createProviderUsage({
    now: () => now, requestSnapshot: async () => account(good), configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => '  ', fetchDeepseek
  })
  assert.equal((await keyless({}, true)).reports.some((row) => row.provider === 'deepseek-official'), false)
  assert.equal(calls, 1)
})

test('a modern subscriptions status without the legacy bridge is read through the native adapter', async () => {
  const collect = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => { throw new Error('NATIVE_UNAVAILABLE') }, nativeSnapshot: async () => ({
    source: 'dsh-subscriptions', fetchedAt: now, providers: { codex: { accounts: [{ key: 'account-one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 41, durationMs: 18_000_000, resetsAt: now + 7_200_000 }, { kind: 'weekly', usedPercent: 18 }] } }] } }
  }) })
  const result = await collect({}, true)
  assert.equal(result.code, undefined)
  assert.equal(result.nativeSource, 'subscriptions')
  assert.equal(result.reports[0].accountId, 'account-one')
  assert.equal(result.reports[0].fiveHour.percent, 41)
  assert.equal(result.reports[0].sevenDay.percent, 18)
})

test('a modern subscriptions status is preferred while the legacy bridge still answers', async () => {
  let modern = 0
  let legacyBridge = 0
  const collect = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => { legacyBridge += 1; return account(good) }, nativeSnapshot: async () => {
    modern += 1
    return { source: 'dsh-subscriptions', fetchedAt: now, providers: { codex: { accounts: [{ key: 'account-one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 41, durationMs: 18_000_000 }] } }] } } }
  } })
  const result = await collect({}, true)
  assert.equal(modern, 1)
  assert.equal(legacyBridge, 0)
  assert.equal(result.reports[0].fiveHour.percent, 41)
})

test('the legacy bridge is used only when the newer route is proven absent', async () => {
  let nativeCalls = 0
  const absent = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => account(good), nativeSnapshot: async () => { nativeCalls += 1; throw Object.assign(new Error('absent'), { code: 'NATIVE_TRANSPORT_UNAVAILABLE' }) } })
  const result = await absent({}, true)
  assert.equal(nativeCalls, 1)
  assert.equal(result.nativeSource, 'bridge')
  assert.equal(result.reports[0].fiveHour.percent, 23)
})

test('auth and transport failures never fall back to the legacy bridge', async () => {
  let bridgeCalls = 0
  for (const failure of [
    Object.assign(new Error('rejected'), { code: 'NATIVE_AUTH_REJECTED' }),
    Object.assign(new Error('hang'), { code: 'NATIVE_BUDGET_EXCEEDED' }),
    Object.assign(new Error('rejected'), { code: 'NATIVE_UNTRUSTED_AUTHORITY' }),
    Object.assign(new Error('origin'), { code: 'NATIVE_UNTRUSTED_ORIGIN' }),
    Object.assign(new Error('envelope'), { code: 'NATIVE_INVALID_ENVELOPE' })
  ]) {
    const collect = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => { bridgeCalls += 1; return account(good) }, nativeSnapshot: async () => { throw failure } })
    const result = await collect({}, true)
    assert.equal(['NATIVE_UNAVAILABLE', 'NATIVE_AUTH_REJECTED', failure.code].includes(result.code), true, `${failure.code} → ${result.code}`)
    assert.equal(result.reports.length, 0, failure.code)
  }
  assert.equal(bridgeCalls, 0)
})

test('a partial provider failure keeps last-good windows of that source and leaves others fresh', async () => {
  let codexDown = false
  const collect = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => { throw new Error('NATIVE_UNAVAILABLE') }, nativeSnapshot: async () => ({
    source: 'dsh-subscriptions',
    fetchedAt: now,
    providers: {
      codex: codexDown ? { accounts: [{ key: 'one', error: 'failed' }] } : { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 23, durationMs: 18_000_000 }] } }] },
      claude: { accounts: [{ key: 'two', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 55, durationMs: 18_000_000 }] } }] }
    }
  }) })
  assert.equal((await collect({}, true)).nativeSource, 'subscriptions')
  const healthy = await collect({}, true)
  assert.equal(healthy.reports.find((row) => row.accountId === 'two').fiveHour.percent, 55)
  codexDown = true
  const partial = await collect({}, true)
  const codex = partial.reports.find((row) => row.provider === 'codex')
  assert.equal(codex.fiveHour.percent, 23)
  assert.equal(codex.stale, true)
  assert.equal(partial.reports.find((row) => row.accountId === 'two').stale, false)
  assert.equal(healthy.reports.find((row) => row.accountId === 'two').fiveHour.percent, 55)
})

test('a logged-out account leaves the panel while its neighbours stay', async () => {
  let loggedOut = false
  const collect = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => { throw new Error('NATIVE_UNAVAILABLE') }, nativeSnapshot: async () => ({
    source: 'dsh-subscriptions',
    fetchedAt: now,
    providers: { codex: { accounts: loggedOut
      ? [{ key: 'one', error: 'logout' }, { key: 'two', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 12, durationMs: 18_000_000 }] } }]
      : [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 23, durationMs: 18_000_000 }] } }, { key: 'two', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 12, durationMs: 18_000_000 }] } }] } }
  }) })
  const before = await collect({}, true)
  assert.equal(before.reports.filter((row) => row.provider === 'codex').length, 2)
  loggedOut = true
  const after = await collect({}, true)
  assert.deepEqual(after.reports.filter((row) => row.provider === 'codex').map((row) => row.accountId), ['two'])
})

test('a provider without a usage endpoint is reported as unsupported instead of unknown data', async () => {
  const collect = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => { throw new Error('NATIVE_UNAVAILABLE') }, nativeSnapshot: async () => ({
    source: 'dsh-subscriptions', fetchedAt: now, providers: { copilot: { accounts: [{ key: 'octocat', usage: { supported: false } }] } }
  }) })
  const report = (await collect({}, true)).reports[0]
  assert.equal(report.status, 'unsupported')
  assert.equal(report.noLimits, undefined)
  assert.equal(report.fiveHour, undefined)
})

test('an unknown usage period stays unknown and a competing stale window does not win', async () => {
  let fetchedAt = now
  let windows = [{ kind: 'session', usedPercent: 30, durationMs: 18_000_000 }, { kind: 'other', usedPercent: 66, durationMs: 30 * 24 * 3_600_000 }]
  const collect = usage.createProviderUsage({ now: () => now, requestSnapshot: async () => { throw new Error('NATIVE_UNAVAILABLE') }, nativeSnapshot: async () => ({
    source: 'dsh-subscriptions', fetchedAt, providers: { grok: { accounts: [{ key: 'g', usage: { supported: true, fetchedAt, windows } }] } }
  }) })
  const first = (await collect({}, true)).reports[0]
  assert.equal(first.fiveHour.percent, 30)
  assert.equal(first.fifteenDay, undefined)
  windows = [{ kind: 'session', usedPercent: 30, durationMs: 18_000_000 }, { kind: 'other', usedPercent: 91, durationMs: 30 * 24 * 3_600_000 }]
  fetchedAt = now + 1
  const second = (await collect({}, true)).reports[0]
  assert.equal(second.unscoped, undefined)
  const staleWindow = { kind: 'session', usedPercent: 99, durationMs: 18_000_000, resetsAt: now - 1 }
  windows = [staleWindow, { kind: 'session', usedPercent: 30, durationMs: 18_000_000 }]
  fetchedAt = now + 2
  const third = (await collect({}, true)).reports[0]
  assert.equal(third.fiveHour.percent, 30)
})

test('competing windows of one period keep the fresher reading', async () => {
  const fresher = usage.mergePeriodWindow({ percent: 40, stale: false }, { percent: 95, stale: true })
  assert.equal(fresher.percent, 40)
  assert.equal(fresher.stale, false)
  const stale = usage.mergePeriodWindow({ percent: 95, stale: true }, { percent: 40, stale: false })
  assert.equal(stale.percent, 40)
  assert.equal(stale.stale, false)
  const bothStale = usage.mergePeriodWindow({ percent: 95, stale: true }, { percent: 40, stale: true })
  assert.equal(bothStale.percent, 95)
  assert.equal(bothStale.stale, true)
  assert.equal(usage.mergePeriodWindow(undefined, { percent: 12 }), undefined)
})

const modernSnapshot = (providers, fetchedAt = now) => ({ source: 'dsh-subscriptions', fetchedAt, providers })
const modernAccount = (provider, key, percent) => ({ [provider]: { accounts: [{ key, usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: percent, durationMs: 18_000_000 }] } }] } })

test('only a proven missing route lets the legacy bridge answer, never an auth, transport or malformed failure', async () => {
  const failures = [
    ['network error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
    ['transport', Object.assign(new Error('NATIVE_TRANSPORT_FAILED'), { code: 'NATIVE_TRANSPORT_FAILED' })],
    ['budget', Object.assign(new Error('NATIVE_BUDGET_EXCEEDED'), { code: 'NATIVE_BUDGET_EXCEEDED' })],
    ['http 500', Object.assign(new Error('NATIVE_HTTP_500'), { code: 'NATIVE_HTTP_500' })],
    ['rpc mismatch', Object.assign(new Error('NATIVE_RPC_ID_MISMATCH'), { code: 'NATIVE_RPC_ID_MISMATCH' })],
    ['malformed', Object.assign(new Error('NATIVE_INVALID_ENVELOPE'), { code: 'NATIVE_INVALID_ENVELOPE' })],
    ['auth', Object.assign(new Error('NATIVE_AUTH_REJECTED'), { code: 'NATIVE_AUTH_REJECTED' })]
  ]
  for (const [label, failure] of failures) {
    let legacyCalled = false
    const collect = usage.createProviderUsage({
      now: () => now,
      requestSnapshot: async () => { legacyCalled = true; return account(good) },
      nativeSnapshot: async () => { throw failure }
    })
    const result = await collect({}, true)
    assert.equal(legacyCalled, false, label)
    assert.equal(result.code === 'NATIVE_UNAVAILABLE' || result.code === failure.code, true, `${label} → ${result.code}`)
    assert.equal(result.reports.length, 0, label)
  }
  for (const error of ['NATIVE_TRANSPORT_UNAVAILABLE', 'NATIVE_UNAVAILABLE']) {
    let legacyCalled = false
    const collect = usage.createProviderUsage({
      now: () => now,
      requestSnapshot: async () => { legacyCalled = true; return account(good) },
      nativeSnapshot: async () => { throw Object.assign(new Error(error), { code: error }) }
    })
    const result = await collect({}, true)
    assert.equal(legacyCalled, true, error)
    assert.equal(result.reports[0].fiveHour.percent, 23, error)
  }
})

test('a malformed native snapshot has its own code and is not treated as a missing route', async () => {
  let legacyCalled = false
  for (const snapshot of [{}, { providers: null }, { providers: [] }, { providers: 'nope' }, null]) {
    const collect = usage.createProviderUsage({
      now: () => now,
      requestSnapshot: async () => { legacyCalled = true; return account(good) },
      nativeSnapshot: async () => snapshot
    })
    const result = await collect({}, true)
    assert.equal(result.code, 'NATIVE_INVALID_SNAPSHOT', JSON.stringify(snapshot))
    assert.equal(result.reports.length, 0, JSON.stringify(snapshot))
  }
  assert.equal(legacyCalled, false)
})

test('last good modern rows survive a cycle served by another source and a failed poll', async () => {
  let mode = 'modern'
  const collect = usage.createProviderUsage({
    now: () => now,
    requestSnapshot: async () => account(good),
    nativeSnapshot: async () => {
      if (mode === 'absent') throw Object.assign(new Error('absent'), { code: 'NATIVE_ROUTE_ABSENT' })
      if (mode === 'modern') return modernSnapshot({ codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 41, durationMs: 18_000_000 }] } }] } })
      throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' })
    }
  })
  assert.equal((await collect({}, true)).reports[0].fiveHour.percent, 41)
  mode = 'absent'
  const viaBridge = await collect({}, true)
  assert.equal(viaBridge.nativeSource, 'bridge')
  assert.equal(viaBridge.reports[0].accountId, 'one')
  mode = 'modern-failed'
  const failedPoll = await collect({}, true)
  const carried = failedPoll.reports.find((row) => row.provider === 'codex' && row.accountId === 'one')
  assert.equal(carried.fiveHour.percent, 41)
  assert.equal(carried.stale, true)
})

test('modern success followed by a modern failure still reads back through a new instance', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-modern-carry-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  let mode = 'modern'
  const nativeSnapshot = async () => {
    if (mode === 'modern') return modernSnapshot({ codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 41, durationMs: 18_000_000 }] } }] } })
    throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' })
  }
  const first = usage.createProviderUsage({ snapshotPath: path, now: () => now, requestSnapshot: async () => { throw new Error('NATIVE_UNAVAILABLE') }, nativeSnapshot })
  assert.equal((await first({}, true)).reports[0].fiveHour.percent, 41)
  mode = 'failed'
  const failedPoll = await first({}, true)
  const carried = failedPoll.reports.find((entry) => entry.provider === 'codex' && entry.accountId === 'one')
  assert.equal(carried.fiveHour.percent, 41)
  assert.equal(carried.stale, true)
  const saved = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(saved.reports.length, 1)
  const restarted = usage.createProviderUsage({ snapshotPath: path, now: () => now, requestSnapshot: async () => { throw new Error('NATIVE_UNAVAILABLE') }, nativeSnapshot: async () => { throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' }) } })
  const readBack = await restarted({}, true)
  const row = readBack.reports.find((entry) => entry.provider === 'codex' && entry.accountId === 'one')
  assert.equal(row.fiveHour.percent, 41)
  assert.equal(row.stale, true)
})

test('an authoritative empty account list is persisted, while a failed poll never empties the snapshot', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-modern-empty-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  let accounts = [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 41, durationMs: 18_000_000 }] } }]
  const collect = usage.createProviderUsage({
    snapshotPath: path,
    now: () => now,
    requestSnapshot: async () => { throw new Error('NATIVE_UNAVAILABLE') },
    nativeSnapshot: async () => modernSnapshot({ codex: { accounts } })
  })
  assert.equal((await collect({}, true)).reports.length, 1)
  accounts = []
  const empty = await collect({}, true)
  assert.equal(empty.reports.length, 0)
  const saved = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(saved.reports.length, 0, 'the empty list is the provider saying the account is gone')
  const failing = usage.createProviderUsage({
    snapshotPath: path,
    now: () => now,
    requestSnapshot: async () => { throw new Error('NATIVE_UNAVAILABLE') },
    nativeSnapshot: async () => { throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' }) }
  })
  const failed = await failing({}, true)
  assert.equal(failed.code, 'NATIVE_TRANSPORT_FAILED')
  const kept = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(kept.reports.length, 0, 'a failed poll does not invent rows')
})

test('a budget failure carries the account as timeout instead of a provider failure', async () => {
  const collect = usage.createProviderUsage({
    now: () => now,
    requestSnapshot: async () => account(good),
    nativeSnapshot: async () => ({ source: 'dsh-subscriptions', fetchedAt: now, providers: { codex: { accounts: [{ key: 'one', error: 'timeout', usage: undefined }] } } })
  })
  const row = (await collect({}, true)).reports[0]
  assert.equal(row.status, 'timeout')
  assert.equal(row.accountId, 'one')
})

test('an authorization refusal of the modern source is surfaced, not hidden behind the legacy bridge', async () => {
  let legacyCalled = false
  const collect = usage.createProviderUsage({
    now: () => now,
    requestSnapshot: async () => { legacyCalled = true; return account(good) },
    nativeSnapshot: async () => ({ source: 'dsh-subscriptions', failed: 'auth', fetchedAt: now, providers: {} })
  })
  const result = await collect({}, true)
  assert.equal(legacyCalled, false)
  assert.equal(result.nativeSource, 'subscriptions')
  assert.equal(result.code, 'NATIVE_AUTH_REJECTED')
  assert.deepEqual(result.reports, [])
})

const quietError = (code) => Object.assign(new Error(code), { code })

test('two slow sources are collected in parallel and neither hides the other', async () => {
  const timers = []
  const collect = usage.createProviderUsage({
    now: () => now,
    requestSnapshot: async () => { timers.push('legacy-start'); await new Promise((resolve) => setTimeout(resolve, 60)); timers.push('legacy-end'); return account(good) },
    configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-ds',
    fetchDeepseek: async () => { timers.push('deepseek-start'); await new Promise((resolve) => setTimeout(resolve, 60)); timers.push('deepseek-end'); return usage.normalizeDeepseekBalance({ balance_infos: [{ total_balance: '7.50', granted_balance: '1.00', currency: 'USD' }] }) }
  })
  const result = await collect({}, true)
  assert.deepEqual(timers, ['legacy-start', 'deepseek-start', 'legacy-end', 'deepseek-end'])
  assert.equal(result.reports.find((row) => row.provider === 'codex').fiveHour.percent, 23)
  assert.equal(result.reports.find((row) => row.provider === 'deepseek-official').balances[0].remaining, 7.5)
  assert.equal(result.partial, false)
})

test('a hung source is bounded in time and the available sources are still served', async () => {
  let nativeStarted = 0
  const collect = usage.createProviderUsage({
    now: () => now,
    sourceTimeoutMs: 60,
    requestSnapshot: async () => { nativeStarted += 1; return new Promise(() => {}) },
    configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-ds',
    fetchDeepseek: async () => usage.normalizeDeepseekBalance({ balance_infos: [{ total_balance: '3.00', currency: 'USD' }] })
  })
  const startedAt = Date.now()
  const result = await collect({}, true)
  const elapsed = Date.now() - startedAt
  assert.equal(elapsed < 2_000, true, `elapsed ${elapsed}`)
  assert.equal(nativeStarted, 1)
  assert.equal(result.sources['dsh-oauth-subs'].state, 'timeout')
  assert.equal(result.providers['deepseek-official'].state, 'ok')
  assert.equal(result.reports.find((row) => row.provider === 'deepseek-official').balances[0].remaining, 3)
  assert.equal(result.partial, true)
  assert.equal(result.code, 'NATIVE_TIMEOUT')
})

test('source timeouts are clamped into a supported range', () => {
  const collect = usage.createProviderUsage({ now: () => now, sourceTimeoutMs: 5, requestSnapshot: async () => account(good) })
  assert.equal(typeof collect, 'function')
  assert.equal(usage.SOURCE_TIMEOUT_BOUNDS.minMs > 0, true)
  assert.equal(usage.SOURCE_TIMEOUT_BOUNDS.maxMs >= usage.SOURCE_TIMEOUT_BOUNDS.minMs, true)
  assert.equal(usage.clampSourceTimeout(undefined), usage.SOURCE_TIMEOUT_BOUNDS.defaultMs)
  assert.equal(usage.clampSourceTimeout('nonsense'), usage.SOURCE_TIMEOUT_BOUNDS.defaultMs)
  assert.equal(usage.clampSourceTimeout(1), usage.SOURCE_TIMEOUT_BOUNDS.minMs)
  assert.equal(usage.clampSourceTimeout(10 ** 9), usage.SOURCE_TIMEOUT_BOUNDS.maxMs)
  assert.equal(usage.clampSourceTimeout(7_000), 7_000)
})

test('a failed source keeps its last good rows as stale while the fresh source stays fresh', async () => {
  let value
  let fail = false
  const collect = usage.createProviderUsage({
    now: () => now,
    configuredProviders: () => ['deepseek-official'],
    requestSnapshot: async () => { if (fail) throw quietError('NATIVE_TRANSPORT_FAILED'); return account(value ?? good) },
    deepseekKey: async () => 'sk-ds',
    fetchDeepseek: async () => usage.normalizeDeepseekBalance({ balance_infos: [{ total_balance: '3.00', currency: 'USD' }] })
  })
  await collect({}, true)
  fail = true
  value = { ...good, rows: [{ kind: 'primary', windowMinutes: 300, usedPercent: 51 }] }
  const result = await collect({}, true)
  const codex = result.reports.find((row) => row.provider === 'codex')
  assert.equal(codex.status, 'stale')
  assert.equal(codex.fiveHour.percent, 23)
  assert.equal(result.providers.codex.state, 'refused')
  assert.equal(result.sources['dsh-oauth-subs'].state, 'refused')
  assert.equal(result.providers.codex.code, 'NATIVE_TRANSPORT_FAILED')
  assert.equal(result.providers['deepseek-official'].state, 'ok')
  assert.equal(result.reports.find((row) => row.provider === 'deepseek-official').stale, false)
  assert.equal(result.partial, true)
})

test('sources are reported individually so a full outage is distinguishable from a partial one', async () => {
  let value = account(good)
  const collect = usage.createProviderUsage({ now: () => now, configuredProviders: () => [], requestSnapshot: async () => value })
  const healthy = await collect({}, true)
  assert.equal(healthy.providers.codex.state, 'ok')
  assert.equal(healthy.providers.codex.at, now)
  assert.equal(healthy.sources['dsh-oauth-subs'].state, 'ok')
  assert.equal(healthy.partial, false)
  assert.equal(healthy.code, undefined)
  value = { accounts: { codex: { accounts: [{ id: 'one', quota: { status: 'ready', updatedAt: now, rows: [] } }] } } }
  const empty = await collect({}, true)
  assert.equal(empty.providers.codex.state, 'degraded')
  assert.equal(empty.providers.codex.code, 'NATIVE_NO_DATA')
  const failing = usage.createProviderUsage({ now: () => now, configuredProviders: () => [], requestSnapshot: async () => { throw quietError('NATIVE_UNAVAILABLE') } })
  const cold = await failing({}, true)
  assert.equal(cold.code, 'NATIVE_UNAVAILABLE')
  assert.equal(cold.partial, true)
  assert.equal(cold.providers.codex, undefined)
})

test('a manual refresh during an automatic poll coalesces into a single read per source', async () => {
  let release
  let calls = 0
  const collect = usage.createProviderUsage({
    now: () => Date.now(),
    configuredProviders: () => [],
    requestSnapshot: async () => { calls += 1; await new Promise((resolve) => { release = resolve }); return account(good) }
  })
  const automatic = collect({}, false)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const manual = collect({}, true)
  const parallel = collect({}, true)
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(calls, 1)
  release()
  await Promise.all([automatic, manual, parallel])
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(calls, 1)
})

test('an automatic poll during a manual refresh never repeats the same read', async () => {
  let calls = 0
  let release
  const collect = usage.createProviderUsage({
    now: () => now,
    configuredProviders: () => [],
    requestSnapshot: async () => { calls += 1; await new Promise((resolve) => { release = resolve }); return account(good) }
  })
  const manual = collect({}, true)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const automatic = collect({}, false)
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(calls, 1)
  release()
  await Promise.all([manual, automatic])
  assert.equal(calls, 1)
})

const credentialError = (code) => Object.assign(new Error('credentials unavailable'), { code })
test('an OpenCode key that disappears or changes drops the stale row of the previous key', async () => {
  let key = 'sk-oc-one'
  let fail = false
  const collect = usage.createProviderUsage({
    now: () => now,
    configuredProviders: () => [],
    requestSnapshot: async () => ({ accounts: {} }),
    opencodeKey: async () => key,
    fetchOpencode: async () => {
      if (fail) throw quietError('OPENCODE_UNAVAILABLE')
      return { ...usage.normalizeOpencodeGoPercent(opencodePercent, now), keyId: usage.credentialFingerprint(key) }
    }
  })
  assert.equal((await collect({}, true)).reports.length, 1)
  fail = true
  assert.equal((await collect({}, true)).reports[0].status, 'stale')
  key = 'sk-oc-two'
  assert.equal((await collect({}, true)).reports[0].status, 'unknown')
  key = '   '
  assert.deepEqual((await collect({}, true)).reports, [])
})

test('a temporary credential backend failure is distinct from a missing key', async () => {
  let mode = 'ok'
  const collect = usage.createProviderUsage({
    now: () => now,
    configuredProviders: () => ['deepseek-official'],
    requestSnapshot: async () => ({ accounts: {} }),
    deepseekKey: async () => { if (mode === 'error') throw credentialError('CREDENTIAL_BACKEND_UNAVAILABLE'); return mode === 'empty' ? undefined : 'sk-ds' },
    fetchDeepseek: async () => usage.normalizeDeepseekBalance({ balance_infos: [{ total_balance: '5.00', currency: 'USD' }] })
  })
  const healthy = await collect({}, true)
  assert.equal(healthy.providers['deepseek-official'].state, 'ok')
  mode = 'error'
  const unavailable = await collect({}, true)
  assert.equal(unavailable.providers['deepseek-official'].state, 'unavailable')
  assert.equal(unavailable.providers['deepseek-official'].credential, 'error')
  assert.equal(unavailable.partial, true)
  const deepseekRow = unavailable.reports.find((row) => row.provider === 'deepseek-official')
  assert.equal(deepseekRow.status, 'stale')
  assert.equal(deepseekRow.balances[0].remaining, 5)
  mode = 'empty'
  const removed = await collect({}, true)
  assert.equal(removed.providers['deepseek-official'].state, 'absent')
  assert.equal(removed.providers['deepseek-official'].credential, 'absent')
  assert.equal(removed.reports.some((row) => row.provider === 'deepseek-official'), false)
})

test('a poll that cannot read its snapshot still answers with live data and flags the read failure', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-snapshot-read-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'sub-limits-provider-usage.json'), '{"version":1,"reports":[')
  const collect = usage.createProviderUsage({ home: directory, now: () => now, configuredProviders: () => [], requestSnapshot: async () => account(good) })
  const result = await collect({}, true)
  assert.deepEqual(result.storage, ['load-refused'])
  assert.equal(result.code, undefined)
  assert.equal(result.reports[0].fiveHour.percent, 23)
  assert.equal(JSON.stringify(result).includes('Unexpected end of JSON'), false)
})

test('an unwritable snapshot directory never fails the panel', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-snapshot-write-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const blocker = join(directory, 'blocked')
  await writeFile(blocker, 'not a directory')
  const collect = usage.createProviderUsage({ home: join(blocker, 'profile'), now: () => now, configuredProviders: () => [], requestSnapshot: async () => account(good) })
  const result = await collect({}, true)
  assert.equal(result.code, undefined)
  assert.equal(result.reports[0].fiveHour.percent, 23)
  assert.equal(result.persistError, true)
})

test('a failed poll is never written over the last valid snapshot', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-snapshot-keep-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let fail = false
  const collect = usage.createProviderUsage({ home: directory, now: () => now, configuredProviders: () => [], requestSnapshot: async () => { if (fail) throw quietError('NATIVE_TRANSPORT_FAILED'); return account(good) } })
  await collect({}, true)
  const path = join(directory, 'provider-usage-snapshot.json')
  const before = JSON.parse(await readFile(path, 'utf8'))
  fail = true
  await collect({}, true)
  const after = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(after.version, before.version)
  assert.equal(after.generatedAt, before.generatedAt)
  assert.equal(after.reports[0].fiveHour.stale, false)
  assert.equal(after.providers.codex.state, 'ok')
})

test('a logged-out account disappears from the restored snapshot too', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-snapshot-logout-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let logout = false
  const collect = usage.createProviderUsage({
    home: directory,
    now: () => now,
    configuredProviders: () => [],
    nativeSnapshot: async () => ({ source: 'dsh-subscriptions', fetchedAt: now, providers: { codex: { accounts: [{ key: 'one', ...(logout ? { error: 'logout' } : { usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 41, durationMs: 18_000_000 }] } }) }] } } })
  })
  await collect({}, true)
  logout = true
  const after = await collect({}, true)
  assert.deepEqual(after.reports, [])
  const stored = JSON.parse(await readFile(join(directory, 'provider-usage-snapshot.json'), 'utf8'))
  assert.deepEqual(stored.reports, [])
})

test('legacy rows that carry key balances without an identity are never published', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-legacy-identity-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  await writeFile(path, JSON.stringify({
    version: 1, profile: (await import('./snapshot-store.js')).profileIdentity(directory), source: 'dsh-oauth-subs', generatedAt: now, savedAt: now,
    reports: [{ provider: 'deepseek-official', accountId: 'api-key', accountIndex: 1, updatedAt: now, status: 'ready', stale: false, balances: [{ label: 'key', remaining: 6, unit: 'usd' }] }]
  }))
  const collect = usage.createProviderUsage({
    snapshotPath: path, now: () => now,
    configuredProviders: () => ['deepseek-official'],
    requestSnapshot: async () => ({ accounts: {} }),
    deepseekKey: async () => 'sk-new',
    fetchDeepseek: async () => { throw Object.assign(new Error('DEEPSEEK_UNAVAILABLE'), { code: 'DEEPSEEK_UNAVAILABLE' }) }
  })
  const result = await collect({}, true)
  const published = result.reports.filter((row) => row.provider === 'deepseek-official')
  assert.equal(published.some((row) => row.balances !== undefined), false)
  assert.equal(published.every((row) => row.status === 'unknown'), true)
})

test('a healthy source is served before the hung source reaches its own timeout', async () => {
  let release
  const collect = usage.createProviderUsage({
    now: () => Date.now(),
    sourceTimeoutMs: 5_000,
    configuredProviders: () => ['deepseek-official'],
    requestSnapshot: async () => new Promise(() => {}),
    deepseekKey: async () => 'sk-ds',
    fetchDeepseek: async () => usage.normalizeDeepseekBalance({ balance_infos: [{ total_balance: '3.00', currency: 'USD' }] })
  })
  const startedAt = Date.now()
  const early = await collect({}, true, { earlyMs: 120 })
  const elapsed = Date.now() - startedAt
  assert.equal(elapsed < 1_500, true, `early answer took ${elapsed}ms`)
  assert.equal(early.partialEarly, true)
  assert.equal(early.sources['dsh-oauth-subs'].state, 'pending')
  const deepseekRow = early.reports.find((row) => row.provider === 'deepseek-official')
  assert.equal(deepseekRow.balances[0].remaining, 3)
  assert.equal(release === undefined, true)
})

test('a persistence failure is reported as a stable status without file contents', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-persist-status-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const blocker = join(directory, 'blocked')
  await writeFile(blocker, 'not a directory')
  const collect = usage.createProviderUsage({ home: join(blocker, 'profile'), now: () => now, configuredProviders: () => [], requestSnapshot: async () => account(good) })
  const result = await collect({}, true)
  assert.equal(result.persistError, true)
  assert.equal(result.persistReason, 'unwritable')
  assert.equal(['unwritable', 'structure', 'source', 'size'].includes(result.persistReason), true)
  assert.equal(result.reports[0].fiveHour.percent, 23)
  assert.equal(JSON.stringify(result).includes('not a directory'), false)
  assert.equal(JSON.stringify(result).includes('ENOTDIR'), false)
})

test('a key rotated while the source is failing never publishes the previous value after a restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-rotate-restart-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  let key = 'sk-old'
  let fail = false
  const build = () => usage.createProviderUsage({
    snapshotPath: path,
    now: () => now,
    configuredProviders: () => ['deepseek-official'],
    requestSnapshot: async () => ({ accounts: {} }),
    deepseekKey: async () => key,
    fetchDeepseek: async () => {
      if (fail) throw quietError('DEEPSEEK_UNAVAILABLE')
      return usage.normalizeDeepseekBalance({ balance_infos: [{ total_balance: '6.00', currency: 'USD' }] }, now)
    }
  })
  assert.equal((await build()({}, true)).reports[0].balances[0].remaining, 6)
  key = 'sk-new'
  fail = true
  const rotated = await build()({}, true)
  const rotatedRow = rotated.reports.find((row) => row.provider === 'deepseek-official')
  assert.equal(rotatedRow.status, 'unknown')
  assert.equal(rotatedRow.balances, undefined)
  const restarted = await build()({}, true)
  const restartedRow = restarted.reports.find((row) => row.provider === 'deepseek-official')
  assert.equal(restartedRow.balances, undefined)
  assert.equal(restartedRow.status, 'unknown')
})

test('a stored snapshot older than its window is not restored as current data', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-old-snapshot-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  const ancient = now - 400 * 24 * 3_600_000
  await writeFile(path, JSON.stringify({
    version: 1, profile: (await import('./snapshot-store.js')).profileIdentity(directory), source: 'dsh-subscriptions',
    nativeSource: 'subscriptions', generatedAt: ancient, savedAt: ancient,
    reports: [{ provider: 'codex', accountId: 'one', accountIndex: 1, updatedAt: ancient, status: 'ready', stale: false, fiveHour: { percent: 41, stale: false } }]
  }))
  const collect = usage.createProviderUsage({ snapshotPath: path, now: () => now, configuredProviders: () => [], nativeSnapshot: async () => { throw quietError('NATIVE_TRANSPORT_FAILED') } })
  const result = await collect({}, true)
  assert.deepEqual(result.reports, [])
  const freshish = await usage.createProviderUsage({ snapshotPath: path, now: () => now + 3 * 3_600_000, configuredProviders: () => [], requestSnapshot: async () => account(good) })({}, true)
  assert.equal(freshish.reports.some((row) => row.accountId === 'one' && row.fiveHour?.percent === 41), false)
})

test('an early answer and the following collection contain one row per provider and account', async () => {
  let releaseNative
  const deepseekRows = []
  const collect = usage.createProviderUsage({
    now: () => Date.now(),
    sourceTimeoutMs: 5_000,
    configuredProviders: () => ['deepseek-official'],
    requestSnapshot: async () => new Promise((resolve) => { releaseNative = resolve }),
    deepseekKey: async () => 'sk-ds',
    fetchDeepseek: async () => { deepseekRows.push(Date.now()); return usage.normalizeDeepseekBalance({ balance_infos: [{ total_balance: '3.00', currency: 'USD' }] }) }
  })
  const early = await collect({}, true, { earlyMs: 120 })
  const keys = (result) => result.reports.filter((row) => row.provider === 'deepseek-official').map((row) => `${row.provider}\0${row.accountId}`)
  assert.deepEqual(keys(early), [...new Set(keys(early))])
  assert.equal(keys(early).length, 1)
  releaseNative({ accounts: {} })
  const settled = await collect({}, true)
  assert.deepEqual(keys(settled), [...new Set(keys(settled))])
  assert.equal(keys(settled).length, 1)
  assert.equal(deepseekRows.length, 1)
})

test('after an early answer the background collection updates cache and file exactly once', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-early-bg-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  let nativeCalls = 0
  let releaseNative
  const collect = usage.createProviderUsage({
    snapshotPath: path,
    now: () => Date.now(),
    sourceTimeoutMs: 5_000,
    configuredProviders: () => [],
    requestSnapshot: () => { nativeCalls += 1; return new Promise((resolve) => { releaseNative = resolve }) }
  })
  const early = await collect({}, true, { earlyMs: 120 })
  assert.equal(early.partialEarly, true)
  assert.equal(nativeCalls, 1)
  const releasedAt = Date.now()
  const recent = { ...good, updatedAt: releasedAt, rows: good.rows.map((row) => ({ ...row, ...(row.resetAt === undefined ? {} : { resetAt: releasedAt + 3_600_000 }) })) }
  releaseNative(account(recent))
  await new Promise((resolve) => setTimeout(resolve, 20))
  const settled = await collect({}, false)
  assert.equal(nativeCalls, 1)
  assert.equal(settled.reports.find((row) => row.provider === 'codex').fiveHour.percent, 23)
  const saved = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(saved.reports.filter((row) => row.provider === 'codex').length, 1)
})

test('quotas of two meter groups of one account stay separate through an early and a final answer', async () => {
  const pools = (percentA, percentB) => ({ accounts: { antigravity: { accounts: [{ id: 'pooled', quota: { status: 'ready', updatedAt: now, rows: [
    { kind: 'product', product: 'Gemini Models', usedPercent: percentA, windowMinutes: 300 },
    { kind: 'product', product: 'Claude and GPT models', usedPercent: percentB, windowMinutes: 300 }
  ] } }] } } })
  let release
  const collect = usage.createProviderUsage({
    now: () => now,
    configuredProviders: () => [],
    requestSnapshot: () => new Promise((resolve) => { release = resolve })
  })
  const early = await collect({}, true, { earlyMs: 100 })
  assert.equal(early.partialEarly, true)
  release(pools(30, 70))
  const settled = await collect({}, false)
  const rows = settled.reports.filter((row) => row.provider === 'antigravity')
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((row) => row.meterLabel).sort(), ['Claude and GPT models', 'Gemini Models'])
  assert.deepEqual(rows.map((row) => row.fiveHour.percent).sort((left, right) => left - right), [30, 70])
})

test('an authorization refusal keeps independent quotas, drops native last-good and never uses the legacy bridge', async () => {
  let mode = 'modern'
  let legacyCalls = 0
  const collect = usage.createProviderUsage({
    now: () => now,
    configuredProviders: () => ['deepseek-official'],
    requestSnapshot: async () => { legacyCalls += 1; return account(good) },
    nativeSnapshot: async () => {
      if (mode === 'modern') return modernSnapshot({ codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 55, durationMs: 18_000_000 }] } }] } })
      if (mode === 'auth') throw Object.assign(new Error('NATIVE_AUTH_REJECTED'), { code: 'NATIVE_AUTH_REJECTED' })
      throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' })
    },
    deepseekKey: async () => 'sk-ds',
    fetchDeepseek: async () => usage.normalizeDeepseekBalance({ balance_infos: [{ total_balance: '3.00', currency: 'USD' }] })
  })
  const warm = await collect({}, true)
  assert.equal(warm.reports.find((row) => row.provider === 'codex').fiveHour.percent, 55)
  assert.equal(warm.reports.find((row) => row.provider === 'deepseek-official').balances[0].remaining, 3)
  mode = 'auth'
  const refused = await collect({}, true)
  assert.equal(refused.code, 'NATIVE_AUTH_REJECTED')
  assert.equal(refused.reports.some((row) => row.provider === 'codex'), false)
  const independent = refused.reports.find((row) => row.provider === 'deepseek-official')
  assert.equal(independent.balances[0].remaining, 3)
  assert.equal(independent.status, 'ready')
  assert.equal(refused.providers['deepseek-official'].state, 'ok')
  assert.equal(legacyCalls, 0)
  mode = 'transport'
  const later = await collect({}, true)
  assert.equal(later.reports.some((row) => row.provider === 'codex'), false)
  assert.equal(later.reports.find((row) => row.provider === 'deepseek-official').balances[0].remaining, 3)
})

test('a confirmed authorization refusal never revives the rejected native rows on the next failure', async () => {
  let mode = 'modern'
  const collect = usage.createProviderUsage({
    now: () => now,
    configuredProviders: () => [],
    requestSnapshot: async () => account(good),
    nativeSnapshot: async () => {
      if (mode === 'modern') return modernSnapshot({ codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 55, durationMs: 18_000_000 }] } }] } })
      if (mode === 'auth') throw Object.assign(new Error('NATIVE_AUTH_REJECTED'), { code: 'NATIVE_AUTH_REJECTED' })
      throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' })
    }
  })
  assert.equal((await collect({}, true)).reports[0].fiveHour.percent, 55)
  mode = 'auth'
  assert.equal((await collect({}, true)).reports.some((row) => row.provider === 'codex'), false)
  mode = 'transport'
  const afterFailure = await collect({}, true)
  assert.equal(afterFailure.code, 'NATIVE_TRANSPORT_FAILED')
  assert.equal(afterFailure.reports.some((row) => row.provider === 'codex'), false)
})

test('a temporary transport failure still restores the previous native rows', async () => {
  let mode = 'modern'
  const collect = usage.createProviderUsage({
    now: () => now,
    configuredProviders: () => [],
    requestSnapshot: async () => account(good),
    nativeSnapshot: async () => {
      if (mode === 'modern') return modernSnapshot({ codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 55, durationMs: 18_000_000 }] } }] } })
      throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' })
    }
  })
  assert.equal((await collect({}, true)).reports[0].fiveHour.percent, 55)
  mode = 'transport'
  const failed = await collect({}, true)
  const carried = failed.reports.find((row) => row.provider === 'codex')
  assert.equal(carried.fiveHour.percent, 55)
  assert.equal(carried.stale, true)
})

test('ollama cloud turns remaining percentages into consumed windows', () => {
  const report = usage.normalizeOllamaCloudBalance({
    included: {
      session: { remaining_percent: 78.47, resets_at: '2026-11-23T15:00:00Z' },
      weekly: { remaining_percent: 84.72, resets_at: '2026-11-30T00:00:00Z' }
    },
    purchased: { balance_usd: 0 }
  }, now)
  assert.equal(report.provider, 'ollama')
  assert.equal(Math.round(report.fiveHour.percent * 100) / 100, 21.53)
  assert.equal(Math.round(report.sevenDay.percent * 100) / 100, 15.28)
  assert.equal(report.fiveHour.resetAt, Date.parse('2026-11-23T15:00:00Z'))
  assert.equal(report.stale, false)
  assert.deepEqual(report.balances, [{ label: 'purchased', remaining: 0, unit: 'usd' }])
})

test('ollama cloud refuses an answer without any usable window or balance', () => {
  assert.throws(() => usage.normalizeOllamaCloudBalance({ included: {}, purchased: {} }, now), /OLLAMA_UNAVAILABLE/)
  assert.throws(() => usage.normalizeOllamaCloudBalance({ included: { session: { remaining_percent: 140 } } }, now), /OLLAMA_UNAVAILABLE/)
})

test('ollama cloud is read with the stored key and keeps last good values on failure', async () => {
  let key = 'ollama-old'
  let fail = false
  const collect = usage.createProviderUsage({
    now: () => now,
    configuredProviders: () => [],
    requestSnapshot: async () => ({ accounts: {} }),
    ollamaKey: async () => key,
    fetchOllama: async (value) => {
      if (fail) throw new Error('OLLAMA_UNAVAILABLE')
      assert.equal(value, key)
      return usage.normalizeOllamaCloudBalance({ included: { session: { remaining_percent: 70 } } }, now)
    }
  })
  const first = await collect({}, true)
  const row = first.reports.find((entry) => entry.provider === 'ollama')
  assert.equal(row.fiveHour.percent, 30)
  fail = true
  const failed = await collect({}, true)
  const stale = failed.reports.find((entry) => entry.provider === 'ollama')
  assert.equal(stale.status, 'stale')
  assert.equal(stale.fiveHour.percent, 30)
  fail = false
  key = 'ollama-new'
  const rotated = await collect({}, true)
  const published = rotated.reports.find((entry) => entry.provider === 'ollama')
  assert.equal(published.fiveHour.percent, 30)
})

test('a canonical codex key replaces the cached email identity without duplicating the account', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-codex-identity-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  const email = 'same@example.com'
  const canonical = JSON.stringify(['workspace-one', 'user', 'user-one'])
  await writeFile(path, JSON.stringify({
    version: 1,
    profile: (await import('./snapshot-store.js')).profileIdentity(directory),
    source: 'dsh-subscriptions',
    nativeSource: 'subscriptions',
    generatedAt: now - 2_000,
    savedAt: now - 2_000,
    reports: [{ provider: 'codex', accountId: email, accountLabel: email, accountIndex: 1, updatedAt: now - 2_000, status: 'stale', stale: true, sevenDay: { percent: 100, stale: true, resetAt: now + 3_600_000 } }]
  }))
  const collect = usage.createProviderUsage({
    snapshotPath: path,
    now: () => now,
    configuredProviders: () => [],
    requestSnapshot: async () => ({ accounts: {} }),
    nativeSnapshot: async () => modernSnapshot({ codex: { accounts: [{ key: canonical, account: email, index: 1, usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 0, durationMs: 18_000_000, resetsAt: now + 7_200_000 }, { kind: 'weekly', usedPercent: 84, resetsAt: now + 3_600_000 }] } }] } })
  })
  const result = await collect({}, true)
  const rows = result.reports.filter((row) => row.provider === 'codex')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].accountId, canonical)
  assert.equal(rows[0].fiveHour.percent, 0)
  assert.equal(rows[0].sevenDay.percent, 84)
  const stored = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(stored.reports.filter((row) => row.provider === 'codex').length, 1)
})

test('a failed read after a canonical codex key change keeps last good data under the new identity', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-codex-identity-failure-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  const email = 'same@example.com'
  const canonical = JSON.stringify(['workspace-one', 'user', 'user-one'])
  await writeFile(path, JSON.stringify({
    version: 1,
    profile: (await import('./snapshot-store.js')).profileIdentity(directory),
    source: 'dsh-subscriptions',
    nativeSource: 'subscriptions',
    generatedAt: now - 2_000,
    savedAt: now - 2_000,
    reports: [{ provider: 'codex', accountId: email, accountLabel: email, accountIndex: 1, updatedAt: now - 2_000, status: 'ready', stale: false, fiveHour: { percent: 23, stale: false, resetAt: now + 3_600_000 } }]
  }))
  const collect = usage.createProviderUsage({
    snapshotPath: path,
    now: () => now,
    configuredProviders: () => [],
    requestSnapshot: async () => ({ accounts: {} }),
    nativeSnapshot: async () => modernSnapshot({ codex: { accounts: [{ key: canonical, account: email, index: 1, error: 'failed' }] } })
  })
  const result = await collect({}, true)
  const rows = result.reports.filter((row) => row.provider === 'codex')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].accountId, canonical)
  assert.equal(rows[0].status, 'stale')
  assert.equal(rows[0].fiveHour.percent, 23)
})

test('an ambiguous legacy codex email is not attached to either current account', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-codex-identity-ambiguous-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'snapshot.json')
  const email = 'shared@example.com'
  const first = JSON.stringify(['workspace-one', 'user', 'user-one'])
  const second = JSON.stringify(['workspace-two', 'user', 'user-two'])
  await writeFile(path, JSON.stringify({
    version: 1,
    profile: (await import('./snapshot-store.js')).profileIdentity(directory),
    source: 'dsh-subscriptions',
    nativeSource: 'subscriptions',
    generatedAt: now - 2_000,
    savedAt: now - 2_000,
    reports: [{ provider: 'codex', accountId: email, accountLabel: email, accountIndex: 1, updatedAt: now - 2_000, status: 'stale', stale: true, sevenDay: { percent: 100, stale: true } }]
  }))
  const collect = usage.createProviderUsage({
    snapshotPath: path,
    now: () => now,
    configuredProviders: () => [],
    requestSnapshot: async () => ({ accounts: {} }),
    nativeSnapshot: async () => modernSnapshot({ codex: { accounts: [
      { key: first, account: email, index: 1, usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 10, durationMs: 18_000_000 }] } },
      { key: second, account: email, index: 2, usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 20, durationMs: 18_000_000 }] } }
    ] } })
  })
  const result = await collect({}, true)
  const rows = result.reports.filter((row) => row.provider === 'codex')
  assert.deepEqual(rows.map((row) => row.accountId).sort(), [first, second].sort())
  assert.equal(rows.some((row) => row.accountId === email), false)
})
