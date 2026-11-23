import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as store from './snapshot-store.js'

const now = 1793688000000
const profileId = (home) => createHash('sha256').update(home.trim().replace(/\/+$/, '')).digest('hex').slice(0, 16)

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-snapshot-store-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const home = join(directory, 'profile-a')
  await mkdir(home, { recursive: true })
  return { directory, home, path: join(home, 'provider-usage-snapshot.json'), legacyPath: join(home, 'sub-limits-provider-usage.json') }
}

const row = (overrides = {}) => ({
  provider: 'codex', accountId: 'one', accountIndex: 1, updatedAt: now, status: 'ready', stale: false,
  fiveHour: { percent: 23, stale: false }, ...overrides
})

test('a snapshot store exposes a versioned schema and a profile identity derived from the home path', () => {
  assert.equal(typeof store.createSnapshotStore, 'function')
  assert.equal(store.SNAPSHOT_VERSION, 1)
  const first = store.profileIdentity('/home/one/.dsh')
  const second = store.profileIdentity('/home/two/.dsh')
  assert.equal(typeof first, 'string')
  assert.equal(first.length > 0, true)
  assert.notEqual(first, second)
  assert.equal(first, store.profileIdentity('/home/one/.dsh/'))
  assert.equal(first.includes('/home/one'), false)
  assert.equal(store.profileIdentity('').length > 0, true)
})

test('a saved snapshot carries version, profile identity, source and timestamps', async (t) => {
  const { home, path } = await workspace(t)
  const snapshots = store.createSnapshotStore({ snapshotPath: path, profile: home, now: () => now })
  await snapshots.start()
  const collectedAt = now + 1_000
  const saved = await snapshots.save({ source: 'dsh-subscriptions', nativeSource: 'subscriptions', generatedAt: now, stale: false, reports: [row()] })
  assert.equal(saved.ok, true)
  const file = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(file.version, store.SNAPSHOT_VERSION)
  assert.equal(file.profile, profileId(home))
  assert.equal(file.source, 'dsh-subscriptions')
  assert.equal(file.nativeSource, 'subscriptions')
  assert.equal(file.generatedAt, now)
  assert.equal(file.savedAt > 0, true)
  assert.equal(file.reports.length, 1)
  assert.equal(file.reports[0].fiveHour.percent, 23)
  assert.equal(collectedAt > now, true)
})

test('a saved snapshot file is written with private permissions', async (t) => {
  const { home, path } = await workspace(t)
  const snapshots = store.createSnapshotStore({ snapshotPath: path, profile: home, now: () => now })
  await snapshots.start()
  await snapshots.save({ source: 'dsh-subscriptions', generatedAt: now, reports: [row()] })
  const mode = (await stat(path)).mode & 0o777
  assert.equal(mode, 0o600)
  const entries = await readdir(home)
  assert.deepEqual(entries.filter((entry) => entry.endsWith('.tmp')), [])
})

test('a write that cannot be renamed leaves no temporary file behind', async (t) => {
  const { home, path } = await workspace(t)
  const snapshots = store.createSnapshotStore({ snapshotPath: path, profile: home, now: () => now })
  await snapshots.start()
  const saved = await snapshots.save({ source: 'dsh-subscriptions', generatedAt: now, reports: [row()] }, { renameFn: async () => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }) } })
  assert.equal(saved.ok, false)
  const entries = await readdir(home)
  assert.deepEqual(entries, [])
})

test('a corrupt or unsupported snapshot is refused instead of published', async (t) => {
  const { home, path } = await workspace(t)
  const snapshots = store.createSnapshotStore({ snapshotPath: path, profile: home, now: () => now })
  for (const [label, content] of [
    ['truncated json', '{"version":1,"reports":['],
    ['not an object', '[1,2,3]'],
    ['missing profile', JSON.stringify({ version: 1, source: 'dsh-subscriptions', reports: [row()] })],
    ['future version', JSON.stringify({ version: 99, profile: profileId(home), source: 'dsh-subscriptions', reports: [row()] })],
    ['foreign profile', JSON.stringify({ version: 1, profile: profileId('/somewhere/else'), source: 'dsh-subscriptions', reports: [row()] })],
    ['wrong shape', JSON.stringify({ version: 1, profile: profileId(home), source: 'dsh-subscriptions', reports: { a: 1 } })],
    ['unknown source', JSON.stringify({ version: 1, profile: profileId(home), source: 'someone-else', reports: [row()] })]
  ]) {
    await writeFile(path, content)
    const read = await snapshots.load({ home })
    assert.equal(read.status, 'refused', label)
    assert.equal(read.snapshot, null, label)
    assert.equal(typeof read.reason, 'string', label)
  }
})

test('a legacy unversioned snapshot is read after the upgrade but never republished as versioned', async (t) => {
  const { home, path, legacyPath } = await workspace(t)
  await writeFile(legacyPath, JSON.stringify({ source: 'dsh-subscriptions', nativeSource: 'subscriptions', generatedAt: now, stale: true, reports: [row()] }))
  const snapshots = store.createSnapshotStore({ snapshotPath: path, profile: home, now: () => now })
  const read = await snapshots.load({ home })
  assert.equal(read.status, 'legacy')
  assert.equal(read.snapshot.reports[0].fiveHour.percent, 23)
  assert.equal(read.snapshot.profile, profileId(home))
  const other = join(home, 'other')
  await mkdir(other, { recursive: true })
  await writeFile(join(other, 'sub-limits-provider-usage.json'), JSON.stringify({ source: 'dsh-subscriptions', generatedAt: now, reports: [row()] }))
  const foreign = await snapshots.load({ home: other })
  assert.equal(foreign.status, 'refused')
  assert.equal(foreign.snapshot, null)
})

test('a matching snapshot is loaded with its identity and an unreadable file is reported instead of thrown', async (t) => {
  const { home, path } = await workspace(t)
  const snapshots = store.createSnapshotStore({ snapshotPath: path, profile: home, now: () => now })
  const missing = await snapshots.load({ home })
  assert.equal(missing.status, 'empty')
  assert.equal(missing.snapshot, null)
  await snapshots.save({ source: 'dsh-subscriptions', generatedAt: now, reports: [row()] })
  const loaded = await snapshots.load({ home })
  assert.equal(loaded.status, 'loaded')
  assert.equal(loaded.snapshot.reports[0].accountId, 'one')
  assert.equal(loaded.snapshot.version, store.SNAPSHOT_VERSION)
  await chmod(path, 0o000)
  const unreadable = await snapshots.load({ home })
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    assert.equal(unreadable.status, 'error')
    assert.equal(unreadable.snapshot, null)
  }
  await chmod(path, 0o600)
})

test('an unparsable reports entry is dropped and a snapshot without usable rows reads as empty', async (t) => {
  const { home, path } = await workspace(t)
  const snapshots = store.createSnapshotStore({ snapshotPath: path, profile: home, now: () => now })
  await writeFile(path, JSON.stringify({
    version: 1, profile: profileId(home), source: 'dsh-subscriptions', generatedAt: now, savedAt: now,
    reports: [null, 'text', { fiveHour: { percent: 1 } }, row()]
  }))
  const read = await snapshots.load({ home })
  assert.equal(read.status, 'loaded')
  assert.equal(read.snapshot.reports.length, 1)
  assert.equal(read.snapshot.reports[0].accountId, 'one')
})

test('keys, cookies and raw provider errors never reach the stored file', async (t) => {
  const { home, path } = await workspace(t)
  const snapshots = store.createSnapshotStore({ snapshotPath: path, profile: home, now: () => now })
  await snapshots.save({
    source: 'dsh-subscriptions',
    generatedAt: now,
    code: 'NATIVE_HTTP_502',
    reports: [row({
      apiKey: 'sk-secret-value', authorization: 'Bearer sk-secret-value', cookie: 'session=secret',
      key: 'sk-secret-value', error: 'Error: connect ECONNREFUSED 127.0.0.1:3080',
      balances: [{ label: 'key', remaining: 1, unit: 'usd', key: 'sk-secret-value' }]
    })],
    providers: {
      codex: { state: 'failed', at: now, code: 'NATIVE_HTTP_502', error: 'Error: connect ECONNREFUSED 127.0.0.1:3080' },
      openrouter: { state: 'ok', at: now },
      grok: { state: 'failed', code: 'RAW_FAILURE' }
    },
    sources: { 'dsh-subscriptions': { state: 'failed', error: 'boom' } }
  })
  const stored = await readFile(path, 'utf8')
  for (const secret of ['sk-secret-value', 'authorization', 'cookie', 'connect ECONNREFUSED', 'boom', 'RAW_FAILURE']) {
    assert.equal(stored.includes(secret), false, secret)
  }
  const { providers, sources } = JSON.parse(stored)
  assert.equal(providers.codex.state, 'failed')
  assert.equal(providers.codex.at, now)
  assert.equal(providers.codex.code, 'NATIVE_HTTP_502')
  assert.equal(providers.codex.code === 'RAW_FAILURE', false)
  assert.equal(sources['dsh-subscriptions'].state, 'failed')
})

test('a stored file outside the private size bound is refused', async (t) => {
  const { home, path } = await workspace(t)
  const snapshots = store.createSnapshotStore({ snapshotPath: path, profile: home, now: () => now })
  await writeFile(path, 'x'.repeat(store.MAX_SNAPSHOT_BYTES + 1))
  const read = await snapshots.load({ home })
  assert.equal(read.status, 'refused')
  assert.equal(read.snapshot, null)
})
