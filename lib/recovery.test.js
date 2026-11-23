import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProviderUsage } from './provider-usage.js'
import { createSnapshotStore, SNAPSHOT_VERSION } from './snapshot-store.js'

const now = 1793688000000
const libDirectory = fileURLToPath(new URL('.', import.meta.url))

const CHILD = `
import { createProviderUsage } from ${JSON.stringify(join(libDirectory, 'provider-usage.js'))}
const [home, port, mode] = process.argv.slice(1)
const collect = createProviderUsage({
  home,
  now: () => Number(process.env.CHILD_NOW),
  configuredProviders: () => (mode === 'deepseek' || mode === 'healthy') ? ['deepseek-official'] : [],
  deepseekKey: async () => 'sk-restored-key',
  fetchDeepseek: async () => mode === 'healthy'
    ? { provider: 'deepseek-official', accountId: 'api-key', accountIndex: 1, updatedAt: Number(process.env.CHILD_NOW), status: 'ready', stale: false, balances: [{ label: 'balance', remaining: 4.5, unit: 'usd' }] }
    : (() => { throw Object.assign(new Error('offline'), { code: 'DEEPSEEK_UNAVAILABLE' }) })(),
  nativeSnapshot: async () => { throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' }) },
  requestSnapshot: async () => { throw Object.assign(new Error('down'), { code: 'NATIVE_UNAVAILABLE' }) }
})
const result = await collect({ socket: { localPort: Number(port) }, headers: { host: '127.0.0.1:' + port } }, true)
process.stdout.write(JSON.stringify({
  code: result.code ?? null,
  nativeSource: result.nativeSource ?? null,
  partial: result.partial === true,
  stale: result.stale === true,
  generatedAt: result.generatedAt ?? null,
  reports: result.reports.map((row) => ({ provider: row.provider, accountId: row.accountId, status: row.status, stale: row.stale, fiveHour: row.fiveHour ?? null, sevenDay: row.sevenDay ?? null, balances: row.balances ?? null })),
  persisted: result.persistError !== true
}))
`

function runChild(home, port, mode = 'none') {
  const label = typeof mode === 'string' ? mode : mode?.configured?.includes('deepseek-official') === true ? 'deepseek' : 'none'
  return new Promise((resolve, reject) => {
    const child = execFile('/opt/node24/bin/node', ['--input-type=module', '-e', CHILD, home, String(port), label], { env: { ...process.env, CHILD_NOW: String(now) }, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error) { reject(new Error(`${error.message}\n${stderr}`)); return }
      resolve(JSON.parse(stdout))
    })
    child.stdin?.end()
  })
}

async function profile(t, label) {
  const root = await mkdtemp(join(tmpdir(), `dsh-recovery-${label}-`))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'web')
  await mkdir(home, { recursive: true })
  return home
}

test('a fresh process restores the last good snapshot from disk while every source keeps failing', async (t) => {
  const home = await profile(t, 'restore')
  const collect = createProviderUsage({
    home,
    now: () => now,
    configuredProviders: () => [],
    nativeSnapshot: async () => ({ source: 'dsh-subscriptions', fetchedAt: now, providers: {
      codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 41, durationMs: 18_000_000 }, { kind: 'weekly', usedPercent: 66 }] } }] },
      grok: { accounts: [{ key: 'two', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 12, durationMs: 18_000_000 }] } }] }
    } })
  })
  const live = await collect({ socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }, true)
  assert.equal(live.code, undefined)
  assert.equal(live.reports.length, 2)
  const stored = JSON.parse(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8'))
  assert.equal(stored.version, SNAPSHOT_VERSION)
  assert.equal(stored.reports.length, 2)
  const restored = await runChild(home, 3080)
  assert.equal(restored.code, 'NATIVE_TRANSPORT_FAILED')
  assert.equal(restored.nativeSource, 'subscriptions')
  assert.equal(restored.partial, true)
  assert.equal(restored.stale, true)
  assert.equal(restored.reports.length, 2)
  const codex = restored.reports.find((entry) => entry.accountId === 'one')
  assert.equal(codex.status, 'stale')
  assert.equal(codex.stale, true)
  assert.equal(codex.fiveHour.percent, 41)
  assert.equal(codex.sevenDay.percent, 66)
  const grok = restored.reports.find((entry) => entry.accountId === 'two')
  assert.equal(grok.fiveHour.percent, 12)
})

test('a profile never publishes the snapshot of another profile', async (t) => {
  const other = await profile(t, 'other')
  const collect = createProviderUsage({
    home: other,
    now: () => now,
    configuredProviders: () => [],
    nativeSnapshot: async () => ({ source: 'dsh-subscriptions', fetchedAt: now, providers: { codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 41, durationMs: 18_000_000 }] } }] } } })
  })
  await collect({ socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }, true)
  const same = await runChild(other, 3081)
  assert.equal(same.reports.length, 1)
  assert.equal(same.reports[0].fiveHour.percent, 41)
  const elsewhere = await profile(t, 'elsewhere')
  const foreign = await runChild(elsewhere, 3081)
  assert.deepEqual(foreign.reports, [])
  assert.equal(foreign.partial, true)
  assert.equal(foreign.code, 'NATIVE_TRANSPORT_FAILED')
})

test('a snapshot saved by another profile directory is refused, not published', async (t) => {
  const mine = await profile(t, 'mine')
  const theirs = await profile(t, 'theirs')
  const save = createSnapshotStore({ snapshotPath: join(theirs, 'provider-usage-snapshot.json'), profile: theirs, now: () => now })
  await save.start()
  await save.save({ source: 'dsh-subscriptions', generatedAt: now, reports: [{ provider: 'codex', accountId: 'one', updatedAt: now, status: 'ready', stale: false, fiveHour: { percent: 41 } }] })
  await writeFile(join(mine, 'provider-usage-snapshot.json'), await readFile(join(theirs, 'provider-usage-snapshot.json'), 'utf8'))
  const restored = await runChild(mine, 3080)
  assert.deepEqual(restored.reports, [])
})

test('the recovery path replaces the snapshot atomically and keeps its private permissions', async (t) => {
  const home = await profile(t, 'mode')
  const collect = createProviderUsage({
    home,
    now: () => now,
    configuredProviders: () => [],
    nativeSnapshot: async () => ({ source: 'dsh-subscriptions', fetchedAt: now, providers: { codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now, windows: [{ kind: 'session', usedPercent: 41, durationMs: 18_000_000 }] } }] } } })
  })
  await collect({ socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }, true)
  const path = join(home, 'provider-usage-snapshot.json')
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const again = createProviderUsage({
    home,
    now: () => now + 1,
    configuredProviders: () => [],
    nativeSnapshot: async () => ({ source: 'dsh-subscriptions', fetchedAt: now + 1, providers: { codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: now + 1, windows: [{ kind: 'session', usedPercent: 55, durationMs: 18_000_000 }] } }] } } })
  })
  await again({ socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }, true)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const stored = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(stored.reports[0].fiveHour.percent, 55)
})

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function profileHome(t, label) {
  const root = await mkdtemp(join(tmpdir(), `dsh-t14-${label}-`))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'web')
  await mkdir(home, { recursive: true })
  return home
}

const modernOk = (percent, at = now) => ({ source: 'dsh-subscriptions', fetchedAt: at, providers: {
  codex: { accounts: [{ key: 'one', usage: { supported: true, fetchedAt: at, windows: [{ kind: 'session', usedPercent: percent, durationMs: 18_000_000 }] } }] }
} })
const failingNative = async () => { throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' }) }
const failingBridge = async () => { throw Object.assign(new Error('down'), { code: 'NATIVE_UNAVAILABLE' }) }

function deepseekReport(remaining) {
  return { provider: 'deepseek-official', accountId: 'api-key', accountIndex: 1, updatedAt: now, status: 'ready', stale: false, balances: [{ label: 'balance', remaining, unit: 'usd' }] }
}

test('a background native failure keeps exactly one stale native row in the versioned snapshot', async (t) => {
  const home = await profileHome(t, 'carry')
  const legacyAt = Date.now()
  await writeFile(join(home, 'sub-limits-provider-usage.json'), JSON.stringify({ source: 'dsh-oauth-subs', generatedAt: legacyAt, reports: [{ provider: 'codex', accountId: 'one', accountIndex: 1, updatedAt: legacyAt, fiveHour: { percent: 41, stale: false } }] }))
  let mode = 'ok'
  let deepseekCalls = 0
  const collect = createProviderUsage({
    home,
    now: Date.now,
    configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-test',
    fetchDeepseek: async () => {
      deepseekCalls += 1
      if (deepseekCalls === 1) { await delay(650); return deepseekReport(30) }
      return deepseekReport(10)
    },
    nativeSnapshot: async () => {
      if (mode === 'ok') return modernOk(55, Date.now())
      throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' })
    },
    requestSnapshot: failingBridge
  })
  const req = { socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }
  const started = Date.now()
  const early = await collect(req, true, { earlyMs: 250 })
  assert.equal(early.partialEarly, true, `the early answer must be partial, got ${JSON.stringify({ code: early.code, reports: early.reports.map((row) => [row.provider, row.status]) })} after ${Date.now() - started}ms`)
  const earlyCodex = early.reports.filter((row) => row.provider === 'codex')
  assert.equal(earlyCodex.length, 1, 'the early answer carries one row per account')
  assert.equal(early.pending.includes('deepseek'), true, 'the slow external source is still running at the deadline')
  assert.equal(early.reports.some((row) => row.provider === 'deepseek-official' && row.status === 'ready'), false)
  assert.equal(deepseekCalls, 1)
  assert.equal(JSON.stringify(early.reports).includes('credential'), false)
  assert.equal(JSON.stringify(early.reports).includes('keyId'), false)
  mode = 'fail'
  await collect(req, true)
  const final = await collect(req, true)
  assert.equal(final.coalesced === true || final.code === 'NATIVE_TRANSPORT_FAILED', true, 'join')
  assert.equal(final.code, 'NATIVE_TRANSPORT_FAILED', `the background ended with a native transport failure, got ${JSON.stringify({ code: final.code, partialEarly: final.partialEarly, reports: final.reports.map((row) => [row.provider, row.status]) })}`)
  assert.equal(final.partialEarly, undefined, 'the final answer comes from the completed background cycle')
  const codex = final.reports.filter((row) => row.provider === 'codex')
  assert.equal(codex.length, 1, 'exactly one native row survives the failure')
  assert.equal(codex[0].fiveHour.percent, 55, 'the carried row is the last native reading of this cycle, not the older legacy file')
  assert.equal(codex[0].stale, true)
  const stored = JSON.parse(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8'))
  assert.equal(stored.version, SNAPSHOT_VERSION)
  const storedCodex = stored.reports.filter((row) => row.provider === 'codex')
  assert.equal(storedCodex.length, 1, 'the versioned snapshot keeps exactly one native row')
  assert.equal(storedCodex[0].fiveHour.percent, 55, 'the last successful native reading is preserved')
  assert.equal(codex[0].stale, true, 'the failed cycle presents it as stale')
  const snapshotBytes = await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8')
  await rm(join(home, 'sub-limits-provider-usage.json'))
  const restored = await runChild(home, 3080, 'failing-native')
  const restoredCodex = restored.reports.filter((row) => row.provider === 'codex')
  assert.equal(restoredCodex.length, 1)
  assert.equal(restoredCodex[0].status, 'stale')
  assert.equal(restoredCodex[0].fiveHour.percent, 55)
  assert.equal(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8'), snapshotBytes, 'the failed cycle leaves the snapshot bytes untouched')
  assert.deepEqual(JSON.parse(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8')).reports, stored.reports)
})

test('a restarted process restores the native row of a versioned snapshot without any legacy file', async (t) => {
  const home = await profileHome(t, 'cold')
  const store = createSnapshotStore({ profile: home })
  const saved = await store.save({ source: 'dsh-oauth-subs', nativeSource: 'bridge', generatedAt: now, reports: [{ provider: 'codex', accountId: 'one', accountIndex: 1, updatedAt: now, stale: true, status: 'stale', fiveHour: { percent: 41, stale: true } }] })
  assert.equal(saved.ok, true)
  const collect = createProviderUsage({ home, now: () => now, configuredProviders: () => [], nativeSnapshot: failingNative, requestSnapshot: failingBridge })
  const result = await collect({ socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }, true)
  const codex = result.reports.filter((row) => row.provider === 'codex')
  assert.equal(codex.length, 1)
  assert.equal(codex[0].fiveHour.percent, 41)
  assert.equal(codex[0].stale, true)
})

test('a completed logout never brings the account row back', async (t) => {
  const home = await profileHome(t, 'logout')
  let accounts = [{ key: 'one', usage: { supported: true, fetchedAt: Date.now(), windows: [{ kind: 'session', usedPercent: 55, durationMs: 18_000_000, resetsAt: Date.now() + 3_600_000 }] } }]
  let failing = false
  const collect = createProviderUsage({
    home,
    now: Date.now,
    configuredProviders: () => [],
    nativeSnapshot: async () => {
      if (failing) throw Object.assign(new Error('down'), { code: 'NATIVE_TRANSPORT_FAILED' })
      return { source: 'dsh-subscriptions', fetchedAt: Date.now(), providers: { codex: { accounts } } }
    },
    requestSnapshot: failingBridge
  })
  const req = { socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }
  assert.equal((await collect(req, true)).reports.filter((row) => row.provider === 'codex').length, 1)
  accounts = []
  const loggedOut = await collect(req, true)
  assert.equal(loggedOut.accountsSeen, 0)
  assert.equal(loggedOut.reports.filter((row) => row.provider === 'codex').length, 0)
  const logoutAgain = await collect(req, true)
  assert.equal(logoutAgain.reports.filter((row) => row.provider === 'codex').length, 0)
  failing = true
  const afterFailure = await collect(req, true)
  assert.equal(afterFailure.reports.filter((row) => row.provider === 'codex').length, 0)
  const stored = JSON.parse(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8'))
  assert.equal(stored.reports.filter((row) => row.provider === 'codex').length, 0, 'the versioned snapshot drops the logged-out row')
  const restored = await runChild(home, 3080, 'failing-native')
  assert.equal(restored.reports.filter((row) => row.provider === 'codex').length, 0)
})

test('separate quota pools of one account are not merged in the response or the snapshot', async (t) => {
  const home = await profileHome(t, 'pools')
  const collect = createProviderUsage({
    home,
    now: Date.now,
    configuredProviders: () => [],
    nativeSnapshot: async () => {
      const at = Date.now()
      return { source: 'dsh-subscriptions', fetchedAt: at, providers: { antigravity: { accounts: [{ key: 'a', usage: { supported: true, fetchedAt: at, windows: [
        { kind: 'session', usedPercent: 30, durationMs: 18_000_000, resetsAt: at + 3_600_000, scope: 'Gemini Models' },
        { kind: 'session', usedPercent: 70, durationMs: 18_000_000, resetsAt: at + 7_200_000, scope: 'Claude and GPT models' }
      ] } }] } } }
    },
    requestSnapshot: failingBridge
  })
  const req = { socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }
  const result = await collect(req, true)
  const pools = result.reports.filter((row) => row.provider === 'antigravity')
  assert.equal(pools.length, 2)
  assert.deepEqual(pools.map((row) => [row.meterLabel, row.fiveHour.percent]).sort((a, b) => a[0].localeCompare(b[0])), [['Claude and GPT models', 70], ['Gemini Models', 30]])
  assert.deepEqual(pools.map((row) => [row.meterLabel, row.fiveHour.resetAt]).sort((a, b) => a[0].localeCompare(b[0])), [['Claude and GPT models', pools.find((row) => row.meterLabel === 'Claude and GPT models').fiveHour.resetAt], ['Gemini Models', pools.find((row) => row.meterLabel === 'Gemini Models').fiveHour.resetAt]])
  const stored = JSON.parse(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8'))
  assert.equal(stored.reports.filter((row) => row.provider === 'antigravity').length, 2)
})

test('rotation and an authorization refusal never republish the previous snapshot', async (t) => {
  const home = await profileHome(t, 'rotate')
  const refusedHome = await profileHome(t, 'refused')
  const collect = createProviderUsage({
    home,
    now: Date.now,
    configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-first',
    fetchDeepseek: async () => deepseekReport(50),
    nativeSnapshot: failingNative,
    requestSnapshot: failingBridge
  })
  const req = { socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }
  assert.equal((await collect(req, true)).reports.find((row) => row.provider === 'deepseek-official').balances[0].remaining, 50)
  const rotatedCollect = createProviderUsage({
    home,
    now: Date.now,
    configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-second',
    fetchDeepseek: async () => { throw Object.assign(new Error('offline'), { code: 'DEEPSEEK_UNAVAILABLE' }) },
    nativeSnapshot: failingNative,
    requestSnapshot: failingBridge
  })
  const rotated = await rotatedCollect(req, true)
  assert.equal(rotated.reports.some((row) => row.provider === 'deepseek-official' && row.balances?.[0]?.remaining === 50), false)
  let rotatedStored = null
  try { rotatedStored = JSON.parse(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8')) } catch {}
  assert.equal(rotatedStored?.reports?.some((row) => row.provider === 'deepseek-official' && row.balances?.[0]?.remaining === 50) === true, false)
  const restoredAfterRotation = await runChild(home, 3081)
  assert.equal(restoredAfterRotation.reports.some((row) => row.provider === 'deepseek-official' && row.balances?.[0]?.remaining === 50), false)
  const authCollect = createProviderUsage({
    home: refusedHome,
    now: Date.now,
    configuredProviders: () => [],
    nativeSnapshot: async () => { throw Object.assign(new Error('rejected'), { code: 'NATIVE_AUTH_REJECTED', reason: 'auth' }) },
    requestSnapshot: failingBridge
  })
  const refused = await authCollect(req, true)
  assert.equal(refused.code, 'NATIVE_AUTH_REJECTED')
  assert.equal(refused.reports.some((row) => row.provider === 'codex'), false)
})

test('a fast external source is already settled before the early deadline and the final answer reuses it', async (t) => {
  const home = await profileHome(t, 'fast')
  let nativeCalls = 0
  let mode = 'ok'
  let deepseekCalls = 0
  const collect = createProviderUsage({
    home,
    now: () => now,
    configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-test',
    fetchDeepseek: async () => { deepseekCalls += 1; return deepseekReport(deepseekCalls === 1 ? 30 : 10) },
    nativeSnapshot: async () => { nativeCalls += 1; await delay(800); return modernOk(55) },
    requestSnapshot: failingBridge
  })
  const req = { socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }
  const started = Date.now()
  const early = await collect(req, true, { earlyMs: 300 })
  const earlyElapsed = Date.now() - started
  assert.equal(early.partialEarly, true)
  assert.equal(earlyElapsed < 800, true, `the early answer waited ${earlyElapsed}ms for the slow native source`)
  const earlyDeepseek = early.reports.find((row) => row.provider === 'deepseek-official')
  assert.equal(earlyDeepseek.balances[0].remaining, 30, 'a source finished before the deadline is present in the early answer')
  assert.equal(deepseekCalls, 1)
  const final = await collect(req, false)
  assert.equal(final.partialEarly, undefined)
  assert.equal(final.reports.find((row) => row.provider === 'deepseek-official').balances[0].remaining, 30, 'the final answer comes from the same background cycle')
  assert.equal(deepseekCalls, 1)
  assert.equal(nativeCalls, 1)
})

test('the browser payload carries no credential fingerprint and snapshotKey drives no recovery', async (t) => {
  const home = await profileHome(t, 'privacy')
  const collect = createProviderUsage({
    home,
    now: Date.now,
    configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-secret-value',
    fetchDeepseek: async () => deepseekReport(12),
    nativeSnapshot: async () => modernOk(33),
    requestSnapshot: failingBridge
  })
  const result = await collect({ socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }, true)
  const text = JSON.stringify(result)
  assert.equal(/"[a-f0-9]{12}"/.test(JSON.stringify(result)), false, 'a credential fingerprint is never quoted in the payload')
  assert.equal(/"(keyId|credentialKey)"/.test(JSON.stringify(result)), false)
  assert.equal(JSON.stringify(result).includes('"keyId"'), false, 'the browser payload never carries a row fingerprint')
  assert.equal(text.includes('sk-secret-value'), false)
  assert.equal(text.includes('"snapshotKey"'), false, 'no snapshotKey is exposed to the browser')
  assert.equal(/"(credential)":"(?!absent|error")/.test(text), false, 'the payload carries no credential material, only the absent/error status word')
  const stored = JSON.parse(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8'))
  assert.equal(JSON.stringify(stored).includes('snapshotKey'), false)
  assert.equal(JSON.stringify(stored).includes('"credentialKey"'), false)
  assert.equal(typeof stored.reports.find((row) => row.provider === 'deepseek-official').keyId, 'string', 'the private server snapshot keeps the fingerprint needed for rotation')
  const restored = await runChild(home, 3080, 'deepseek')
  assert.equal(JSON.stringify(restored).includes('"credential"'), false)
  assert.equal(/"[a-f0-9]{12}"/.test(JSON.stringify(restored)), false)
})

test('an authorization refusal empties the persisted native subset while a healthy external source stays', async (t) => {
  const home = await profileHome(t, 'auth-empty')
  let mode = 'ok'
  const collect = createProviderUsage({
    home,
    now: Date.now,
    configuredProviders: () => ['deepseek-official'],
    deepseekKey: async () => 'sk-test',
    fetchDeepseek: async () => deepseekReport(4.5),
    nativeSnapshot: async () => {
      if (mode === 'ok') return modernOk(55, Date.now())
      throw Object.assign(new Error('NATIVE_AUTH_REJECTED'), { code: 'NATIVE_AUTH_REJECTED' })
    },
    requestSnapshot: failingBridge
  })
  const req = { socket: { localPort: 3080 }, headers: { host: '127.0.0.1:3080' } }
  const warm = await collect(req, true)
  assert.equal(warm.reports.find((row) => row.provider === 'codex').fiveHour.percent, 55)
  mode = 'auth'
  const refused = await collect(req, true)
  assert.equal(refused.code, 'NATIVE_AUTH_REJECTED')
  assert.equal(refused.reports.some((row) => row.provider === 'codex'), false)
  assert.equal(refused.reports.find((row) => row.provider === 'deepseek-official').balances[0].remaining, 4.5)
  const stored = JSON.parse(await readFile(join(home, 'provider-usage-snapshot.json'), 'utf8'))
  assert.equal(stored.reports.some((row) => row.provider === 'codex'), false, 'the refused native rows are erased from disk')
  assert.equal(stored.reports.some((row) => row.provider === 'deepseek-official'), true, 'the healthy external row is persisted')
  const restarted = await runChild(home, 3080, 'healthy')
  assert.equal(restarted.reports.some((row) => row.provider === 'codex'), false, 'a new process never revives the refused rows')
  assert.equal(restarted.reports.find((row) => row.provider === 'deepseek-official').balances[0].remaining, 4.5)
})
