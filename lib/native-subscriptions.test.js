import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import * as native from './native-subscriptions.js'

const now = 1793688000000
const rpcId = 'rpc-1'
const accountWindow = (percent, extra = {}) => ({ kind: 'session', usedPercent: percent, ...extra })

function rpcResult(value) {
  return { type: 'server-response', rpcId, result: { ok: true, value } }
}

function rpcFailure(code, message = 'failed') {
  return { type: 'server-response', rpcId, result: { ok: false, error: { code, message, details: {} } } }
}

function statusPayload(providers) {
  return rpcResult({ providers })
}

function bridge(handler) {
  const calls = []
  const fetchFn = async (url, options) => {
    const body = JSON.parse(options.body)
    calls.push({ url, body, options })
    const answer = handler(body, calls.length)
    if (answer instanceof Error) throw answer
    return { ok: true, status: 200, json: async () => answer }
  }
  return { calls, fetchFn }
}

const request = (overrides = {}) => ({ socket: { localPort: 3080 }, headers: {}, ...overrides })

test('the modern usage request carries account identity, the rpc envelope and the documented endpoint', async () => {
  const { calls, fetchFn } = bridge((body) => {
    if (body.method.endsWith('.status')) return statusPayload({ codex: { busy: false, accounts: [{ key: 'workspace-one', isDefault: true, expiresAt: now }] } })
    return rpcResult({ supported: true, stale: false, fetchedAt: now, staleAt: now + 300_000, windows: [accountWindow(12)] })
  })
  const snapshot = await native.requestNativeSubscriptions(request(), true, { fetchFn, now: () => now, rpcId: () => rpcId })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'http://127.0.0.1:3080/api/subscriptions-auth.status')
  assert.equal(calls[1].url, 'http://127.0.0.1:3080/api/subscriptions-auth.usage')
  assert.deepEqual(calls[0].body, { type: 'client-request', rpcId, method: 'subscriptions-auth.status' })
  assert.equal('payload' in calls[0].body, false)
  assert.deepEqual(calls[1].body, { type: 'client-request', rpcId, method: 'subscriptions-auth.usage', payload: { provider: 'codex', account: 'workspace-one', force: true } })
  assert.equal(calls[1].options.method, 'POST')
  assert.equal(calls[1].options.redirect, 'error')
  assert.equal(calls[1].options.headers['content-type'], 'application/json')
  assert.equal(snapshot.providers.codex.accounts[0].key, 'workspace-one')
  assert.equal(snapshot.providers.codex.accounts[0].usage.windows[0].usedPercent, 12)
})

test('a manual refresh asks the plugin to force each account and an automatic poll does not', async () => {
  const { calls, fetchFn } = bridge((body) => body.method.endsWith('.status')
    ? statusPayload({ codex: { busy: false, accounts: [{ key: 'one' }, { key: 'two' }] } })
    : rpcResult({ supported: true, windows: [accountWindow(5)] }))
  await native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId })
  assert.deepEqual(calls.filter((call) => call.body.method.endsWith('.usage')).map((call) => call.body.payload), [
    { provider: 'codex', account: 'one', force: false },
    { provider: 'codex', account: 'two', force: false }
  ])
})

test('a response whose rpcId or envelope shape does not match is never trusted', async () => {
  for (const answer of [
    { type: 'server-response', rpcId: 'other', result: { ok: true, value: { providers: {} } } },
    { rpcId, result: { ok: true, value: { providers: {} } } },
    { type: 'server-response', rpcId, value: { providers: {} } }
  ]) {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => answer })
    await assert.rejects(native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId }), (error) => error instanceof native.NativeRouteUnavailable)
  }
})

test('a failed or missing status result surfaces as a transport failure', async () => {
  for (const answer of [
    rpcFailure('gateway/bad-request', 'invalid client-request message'),
    { type: 'server-response', rpcId, result: { ok: true, value: { accounts: {} } } },
    { type: 'server-response', rpcId, result: { ok: false } }
  ]) {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => answer })
    await assert.rejects(native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId }), (error) => error instanceof native.NativeRouteUnavailable)
  }
})

test('an absent endpoint is reported as an unsupported transport, not as a quota failure', async () => {
  const fetchFn = async () => ({ ok: false, status: 404, json: async () => ({}) })
  await assert.rejects(native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId }), (error) => error instanceof native.NativeRouteUnavailable && error.code === 'NATIVE_ROUTE_ABSENT' && error.reason === 'absent')
})

test('logout between status and usage drops the account instead of keeping its windows', async () => {
  const { fetchFn } = bridge((body) => body.method.endsWith('.status')
    ? statusPayload({ codex: { busy: false, accounts: [{ key: 'gone' }] } })
    : rpcFailure('internal', 'MISSING_CREDENTIAL: account "gone" is not logged in'))
  const snapshot = await native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId })
  assert.equal(snapshot.providers.codex.accounts[0].key, 'gone')
  assert.equal(snapshot.providers.codex.accounts[0].usage, undefined)
  assert.equal(snapshot.providers.codex.accounts[0].error, 'logout')
})

test('a credential rejection keeps the login and marks only that read as failed', async () => {
  const { fetchFn } = bridge((body) => body.method.endsWith('.status')
    ? statusPayload({ codex: { busy: false, accounts: [{ key: 'one' }] } })
    : rpcFailure('internal', 'INVALID_CREDENTIAL: refresh token was rejected'))
  const snapshot = await native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId })
  const account = snapshot.providers.codex.accounts[0]
  assert.equal(account.error, 'auth')
  assert.equal(account.usage, undefined)
})

test('a provider without a usage endpoint stays unsupported and is not treated as an error', async () => {
  const { fetchFn } = bridge((body) => body.method.endsWith('.status')
    ? statusPayload({ copilot: { busy: false, accounts: [{ key: 'octocat' }] } })
    : rpcResult({ supported: false }))
  const snapshot = await native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId })
  const account = snapshot.providers.copilot.accounts[0]
  assert.equal(account.usage.supported, false)
  assert.equal(account.error, undefined)
})

test('one provider failing does not drop the accounts of the others', async () => {
  const { fetchFn } = bridge((body) => {
    if (body.method.endsWith('.status')) return statusPayload({
      codex: { busy: false, accounts: [{ key: 'one' }] },
      claude: { busy: false, accounts: [{ key: 'two' }] },
      grok: { busy: false, accounts: [] }
    })
    if (body.payload.provider === 'codex') return rpcFailure('internal', 'usage endpoint returned 500')
    return rpcResult({ supported: true, fetchedAt: now, windows: [accountWindow(44)] })
  })
  const snapshot = await native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId })
  assert.equal(snapshot.providers.codex.accounts[0].error, 'failed')
  assert.equal(snapshot.providers.claude.accounts[0].usage.windows[0].usedPercent, 44)
  assert.deepEqual(snapshot.providers.grok.accounts, [])
  assert.equal(snapshot.fetchedAt, now)
})

test('the shared bridge keeps a total budget and a concurrency ceiling', async () => {
  const accounts = Array.from({ length: 9 }, (_, index) => ({ key: `a${index}` }))
  let active = 0
  let peak = 0
  const fetchFn = async (url) => {
    if (url.endsWith('.status')) return { ok: true, status: 200, json: async () => statusPayload({ codex: { busy: false, accounts } }) }
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active -= 1
    return { ok: true, status: 200, json: async () => rpcResult({ supported: true, windows: [accountWindow(1)] }) }
  }
  await native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId, concurrency: 3 })
  assert.equal(peak <= 3, true, `peak concurrency ${peak}`)

  const stalled = async (url) => {
    if (url.endsWith('.status')) return { ok: true, status: 200, json: async () => statusPayload({ codex: { busy: false, accounts } }) }
    return new Promise(() => {})
  }
  const started = Date.now()
  const budget = await Promise.race([
    native.requestNativeSubscriptions(request(), true, { fetchFn: stalled, now: () => now, rpcId: () => rpcId, budgetMs: 80 }).then(() => 'resolved', (error) => error),
    new Promise((resolve) => setTimeout(() => resolve('unbounded'), 1_500))
  ])
  assert.equal(budget instanceof native.NativeRouteUnavailable, true, 'a stalled bridge must end within the budget')
  assert.equal(budget.code, 'NATIVE_BUDGET_EXCEEDED')
  assert.equal(budget.reason, 'budget')
  assert.equal(Date.now() - started < 1_500, true)
})

test('the bridge only speaks to the loopback port the browser reached, over plain local HTTP', async (t) => {
  const seen = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    seen.push({ url: req.url, host: req.headers.host, origin: req.headers.origin, cookie: req.headers.cookie, body })
    res.setHeader('content-type', 'application/json')
    const value = req.url.endsWith('.status') ? { providers: {} } : { supported: false }
    res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  await native.requestNativeSubscriptions({ socket: { localPort: server.address().port }, headers: { host: `127.0.0.1:${server.address().port}`, cookie: 'browser-session=test' } }, false, { now: () => now, rpcId: () => rpcId })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, '/api/subscriptions-auth.status')
  assert.deepEqual(seen.map((entry) => entry.body.method), ['subscriptions-auth.status'])
  assert.equal(seen[0].origin, undefined)
  assert.equal(seen[0].host, `127.0.0.1:${server.address().port}`)
})

test('an authority outside the trusted local boundary is refused before any request', async () => {
  let called = 0
  const fetchFn = async () => { called += 1; return { ok: true, json: async () => statusPayload({}) } }
  for (const headers of [{ host: 'evil.example:3080' }, { host: '127.0.0.1:3080', origin: 'https://evil.example' }, { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' }]) {
    await assert.rejects(native.requestNativeSubscriptions({ socket: { localPort: 3080 }, headers }, false, { fetchFn, now: () => now, rpcId: () => rpcId }), (error) => error instanceof native.NativeRouteUnavailable)
  }
  assert.equal(called, 0)
})

test('a bridge without a loopback port is unavailable instead of reaching another host', async () => {
  let called = 0
  const fetchFn = async () => { called += 1; return { ok: true, json: async () => statusPayload({}) } }
  await assert.rejects(native.requestNativeSubscriptions({ socket: {}, headers: {} }, false, { fetchFn, now: () => now, rpcId: () => rpcId }), (error) => error instanceof native.NativeRouteUnavailable)
  await assert.rejects(native.requestNativeSubscriptions(undefined, false, { fetchFn, now: () => now, rpcId: () => rpcId }), (error) => error instanceof native.NativeRouteUnavailable)
  assert.equal(called, 0)
})

test('a transport that cannot be called degrades safely instead of fetching over the network', async () => {
  await assert.rejects(native.requestNativeSubscriptions(request(), false, { fetchFn: null, now: () => now, rpcId: () => rpcId }), (error) => error instanceof native.NativeRouteUnavailable && error.code === 'NATIVE_TRANSPORT_UNSUPPORTED' && error.reason === 'unsupported')
  await assert.rejects(native.requestNativeSubscriptions({ socket: { localPort: 1 }, headers: { host: '127.0.0.1:1' } }, false, { now: () => now, rpcId: () => rpcId }), (error) => error instanceof native.NativeRouteUnavailable && error.code === 'NATIVE_TRANSPORT_FAILED')
  assert.equal(typeof globalThis.fetch, 'function')
})

test('a redirect answer is refused rather than followed', async () => {
  const fetchFn = async () => ({ ok: false, status: 302, headers: { location: 'https://elsewhere.example' }, json: async () => ({}) })
  await assert.rejects(native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId }), (error) => error instanceof native.NativeRouteUnavailable)
})

test('usage windows keep the plugin shape and an unknown period stays unknown', async () => {
  const { fetchFn } = bridge((body) => body.method.endsWith('.status')
    ? statusPayload({ grok: { busy: false, accounts: [{ key: 'grok' }] } })
    : rpcResult({
      supported: true,
      fetchedAt: now - 1_000,
      stale: true,
      refreshFailed: true,
      windows: [
        { kind: 'session', usedPercent: 80, resetsAt: now + 3_600_000 },
        { kind: 'other', usedPercent: 30, durationMs: 30 * 24 * 3_600_000 },
        { kind: 'weekly', scope: 'Opus', usedPercent: 61, durationMs: 7 * 24 * 3_600_000 }
      ]
    }))
  const snapshot = await native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId })
  const usage = snapshot.providers.grok.accounts[0].usage
  assert.equal(usage.stale, true)
  assert.equal(usage.refreshFailed, true)
  assert.equal(usage.fetchedAt, now - 1_000)
  assert.deepEqual(usage.windows, [
    { kind: 'session', usedPercent: 80, resetsAt: now + 3_600_000 },
    { kind: 'other', usedPercent: 30, durationMs: 30 * 24 * 3_600_000 },
    { kind: 'weekly', scope: 'Opus', usedPercent: 61, durationMs: 7 * 24 * 3_600_000 }
  ])
})

test('windows whose percentages are not usable numbers are dropped, not zeroed', async () => {
  const { fetchFn } = bridge((body) => body.method.endsWith('.status')
    ? statusPayload({ claude: { busy: false, accounts: [{ key: 'claude' }] } })
    : rpcResult({ supported: true, windows: [
      { kind: 'session', usedPercent: '40' },
      { kind: 'session', usedPercent: null },
      { kind: 'weekly', usedPercent: Number.NaN },
      { kind: 'weekly', usedPercent: 140 },
      { kind: 'weekly', usedPercent: 51, resetsAt: 'soon' }
    ] }))
  const snapshot = await native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId })
  assert.deepEqual(snapshot.providers.claude.accounts[0].usage.windows, [
    { kind: 'weekly', usedPercent: 100 },
    { kind: 'weekly', usedPercent: 51 }
  ])
})

test('only 404 and 405 mean the newer route does not exist', async () => {
  const routeAbsent = async (status) => {
    const fetchFn = async () => ({ ok: false, status, json: async () => ({}) })
    return native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId }).then(() => 'resolved', (error) => error.code)
  }
  for (const status of [404, 405]) assert.equal(await routeAbsent(status), 'NATIVE_ROUTE_ABSENT', `HTTP ${status}`)
  for (const status of [400, 409, 415, 422, 429, 500, 502, 503]) {
    const code = await routeAbsent(status)
    assert.notEqual(code, 'NATIVE_ROUTE_ABSENT', `HTTP ${status} must not be a missing route`)
  }
  assert.equal(await routeAbsent(401), 'NATIVE_AUTH_REJECTED')
  assert.equal(await routeAbsent(403), 'NATIVE_AUTH_REJECTED')
})

test('a transport failure, timeout, network error or broken envelope is never a missing route', async () => {
  const cases = {
    network: { fetchFn: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) } },
    malformedJson: { fetchFn: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <') } }) },
    rpcMismatch: { fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ type: 'server-response', rpcId: 'someone-else', result: { ok: true, value: { providers: {} } } }) }) },
    badEnvelope: { fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ providers: {} }) }) },
    internalError: { fetchFn: async () => ({ ok: true, status: 200, json: async () => rpcFailure('internal', 'usage endpoint blew up') }) }
  }
  for (const [label, options] of Object.entries(cases)) {
    const code = await native.requestNativeSubscriptions(request(), false, { ...options, now: () => now, rpcId: () => rpcId }).then(() => 'resolved', (error) => error.code)
    assert.notEqual(code, 'NATIVE_ROUTE_ABSENT', label)
    assert.equal(code === 'resolved', false, label)
  }
  const stalled = async () => new Promise(() => {})
  const timeout = await native.requestNativeSubscriptions(request(), true, { fetchFn: stalled, now: () => now, rpcId: () => rpcId, budgetMs: 60 }).then(() => 'resolved', (error) => error.code)
  assert.equal(timeout, 'NATIVE_BUDGET_EXCEEDED')
})

test('the usage budget is reported as budget, not as a provider failure', async () => {
  const accounts = [{ key: 'a' }, { key: 'b' }]
  const fetchFn = async (url) => {
    if (url.endsWith('.status')) return { ok: true, status: 200, json: async () => statusPayload({ codex: { busy: false, accounts } }) }
    return new Promise(() => {})
  }
  const error = await native.requestNativeSubscriptions(request(), true, { fetchFn, now: () => now, rpcId: () => rpcId, budgetMs: 80 }).then(() => undefined, (failure) => failure)
  assert.equal(error.code, 'NATIVE_BUDGET_EXCEEDED')
  assert.equal(error.reason, 'budget')
})

test('an authorization refusal is reported as its own status instead of a provider failure', async () => {
  for (const status of [401, 403]) {
    const fetchFn = async () => ({ ok: false, status, json: async () => ({}) })
    const error = await native.requestNativeSubscriptions(request(), false, { fetchFn, now: () => now, rpcId: () => rpcId }).then(() => undefined, (failure) => failure)
    assert.equal(error.code, 'NATIVE_AUTH_REJECTED')
    assert.equal(error.reason, 'auth')
  }
  const unauthorized = async (url) => url.endsWith('.status')
    ? { ok: true, status: 200, json: async () => statusPayload({ codex: { busy: false, accounts: [{ key: 'one' }] } }) }
    : { ok: true, status: 200, json: async () => rpcFailure('unauthorized', 'browser session rejected') }
  const snapshot = await native.requestNativeSubscriptions(request(), false, { fetchFn: unauthorized, now: () => now, rpcId: () => rpcId })
  assert.equal(snapshot.providers.codex.accounts[0].error, 'auth')
})

test('an Origin without a port is accepted only when it names the same local server', async () => {
  const accepted = ['http://127.0.0.1:3080']
  for (const origin of accepted) {
    const snapshot = await native.requestNativeSubscriptions({ socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080', origin } }, false, {
      fetchFn: async () => ({ ok: true, status: 200, json: async () => statusPayload({}) }), now: () => now, rpcId: () => rpcId
    })
    assert.deepEqual(snapshot.providers, {})
  }
  for (const origin of ['http://127.0.0.1', 'https://127.0.0.1:3080', 'http://127.0.0.1:3081', 'http://example.invalid:3080', 'null', 'not a url']) {
    let called = 0
    const error = await native.requestNativeSubscriptions({ socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080', origin } }, false, {
      fetchFn: async () => { called += 1; return { ok: true, status: 200, json: async () => statusPayload({}) } }, now: () => now, rpcId: () => rpcId
    }).then(() => undefined, (failure) => failure)
    assert.equal(error.code, 'NATIVE_UNTRUSTED_ORIGIN', origin)
    assert.equal(called, 0, origin)
  }
})

test('a real request reaches only the documented route on the serving port', async (t) => {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push({ method: req.method, url: req.url, host: req.headers.host, body })
    res.setHeader('content-type', 'application/json')
    const value = req.url.endsWith('.status')
      ? { providers: { codex: { busy: false, accounts: [{ key: 'account-one', isDefault: true }] } } }
      : { supported: true, fetchedAt: Date.now(), windows: [{ kind: 'session', usedPercent: 21, durationMs: 18_000_000 }] }
    res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const port = server.address().port
  const snapshot = await native.requestNativeSubscriptions({ socket: { localPort: port }, headers: { host: `127.0.0.1:${port}`, cookie: 'session=test' } }, false, { now: () => now, rpcId: () => rpcId })
  assert.equal(snapshot.providers.codex.accounts[0].usage.windows[0].usedPercent, 21)
  assert.deepEqual(requests.map((entry) => entry.url), ['/api/subscriptions-auth.status', '/api/subscriptions-auth.usage'])
  assert.deepEqual(requests.map((entry) => entry.method), ['POST', 'POST'])
  for (const entry of requests) {
    assert.equal(entry.host, `127.0.0.1:${port}`)
    assert.equal(entry.body.type, 'client-request')
    assert.equal(entry.body.rpcId, rpcId)
  }
  assert.equal(requests[0].body.method, 'subscriptions-auth.status')
  assert.equal(requests[1].body.method, 'subscriptions-auth.usage')
  assert.deepEqual(requests[1].body.payload, { provider: 'codex', account: 'account-one', force: false })
})
