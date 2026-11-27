import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import vm from 'node:vm'

const source = await readFile(new URL('./client.js', import.meta.url), 'utf8')
const content = (node) => node == null || node === false ? '' : typeof node !== 'object' ? String(node) : Array.isArray(node) ? node.map(content).join(' ') : content(node.props?.children)
const walk = (node) => node == null || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(walk) : [node, ...walk(node.props?.children)]
const snapshot = { ok: true, stale: false, generatedAt: Date.now(), reports: [
  { provider: 'codex', accountId: 'a', fiveHour: { percent: 45 }, sevenDay: { percent: 12 } },
  { provider: 'antigravity', accountId: 'b', fiveHour: { percent: 0 }, sevenDay: { percent: 95 } }
] }

const flush = async (times = 8) => {
  for (let step = 0; step < times; step += 1) await new Promise((resolve) => setImmediate(resolve))
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const jsonResponse = (value, ok = true) => ({ ok, status: ok ? 200 : 500, text: async () => typeof value === 'string' ? value : JSON.stringify(value) })
const aborted = (signal) => signal !== undefined && signal !== null && signal.aborted === true

function harness(options = {}) {
  const hooks = { effects: [], unmounts: [] }
  const values = []
  const refs = []
  let cursor = 0
  let dirty = false
  const initial = options.initial === undefined ? snapshot : options.initial
  const intervals = options.intervals === true
  const React = {
    createElement: (type, props, ...children) => typeof type === 'function' ? type({ ...props, children }) : { type, props: { ...props, children } },
    useState: (value) => {
      const index = cursor++
      if (!(index in values)) values[index] = index === 0 ? initial : typeof value === 'function' ? value() : value
      return [values[index], (next) => {
        const resolved = typeof next === 'function' ? next(values[index]) : next
        if (!Object.is(resolved, values[index])) { values[index] = resolved; dirty = true }
      }]
    },
    useRef: (value) => {
      const index = cursor++
      if (!(index in refs)) refs[index] = { current: value }
      return refs[index]
    },
    useEffect: (fn) => { hooks.effects.push(fn) },
    useCallback: (fn) => fn
  }
  const urls = []
  const respond = options.fetch ?? options.respond ?? (() => jsonResponse(snapshot))
  const fetchImpl = async (url, init) => {
    urls.push(url)
    return respond(url, init)
  }
  let plugin
  const context = {
    window: { __ModuleLoader__: { load: (entry) => { plugin = entry.factory(() => React) } } },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } },
    fetch: fetchImpl,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: intervals ? setInterval : (fn, ms) => ({ timer: 'poll', ms }),
    clearInterval: intervals ? clearInterval : () => {},
    Date: options.clock ?? Date
  }
  Object.assign(context, options.globals ?? {})
  vm.runInNewContext(source, context)
  const dictionaries = {}
  let component
  plugin.apply({
    effect: (fn) => {
      fn()
      return () => {}
    },
    locale: {
      register: (_, language, values) => { dictionaries[language] = values; return () => {} },
      bind: () => (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), dictionaries[options.locale ?? 'en'][key] ?? key)
    },
    slots: { inject: (_, fn) => fn(), register: (slotOptions, render) => { if (slotOptions.name === 'sidebar.footer.action') component = render; return () => {} } }
  })
  let tree
  const draw = (props = {}) => {
    cursor = 0
    tree = component({ wide: true, ...props })
    return tree
  }
  const render = (props = {}) => {
    let guard = 0
    do {
      dirty = false
      draw(props)
      guard += 1
    } while (dirty && guard < 40)
    return tree
  }
  const mount = () => {
    render()
    for (const effect of hooks.effects) {
      const cleanup = effect()
      if (typeof cleanup === 'function') hooks.unmounts.push(cleanup)
    }
  }
  const unmount = () => { for (const cleanup of hooks.unmounts) cleanup() }
  const find = (node, className) => walk(node).find((entry) => entry.props?.className === className)
  const button = () => find(render(), 'sub-limits-pu-icon')
  const footer = () => walk(render()).find((node) => node.props?.className === 'sub-limits-note' && content(node).startsWith('Refresh attempt:'))
  const expand = () => find(render(), 'sub-limits-pu-toggle').props.onClick()
  return { render, mount, unmount, urls, hooks, values, find, button, footer, expand }
}

function providerView(locale, data = snapshot, fetchFn) {
  const panel = harness({ locale, initial: data, fetch: fetchFn })
  return { render: () => panel.render() }
}

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((settle, fail) => { resolve = settle; reject = fail })
  return { promise, resolve, reject }
}

for (const outcome of ['success', 'failure']) {
  test(`refresh indicates an active request until ${outcome}`, async () => {
    const pending = deferred()
    const panel = harness({ fetch: (url) => { assert.equal(url, '/api/sub-limits/providers?refresh=1'); return pending.promise } })
    assert.notEqual(panel.button().props['data-loading'], 'true')
    panel.button().props.onClick()
    try {
      assert.equal(panel.button().props['data-loading'], 'true')
      assert.equal(panel.button().props['aria-busy'], 'true')
      assert.equal(panel.button().props.disabled, true)
    } finally {
      if (outcome === 'success') pending.resolve(jsonResponse(snapshot))
      else pending.reject(new Error('Network unavailable'))
      await sleep(1100)
    }
    assert.equal(panel.button().props['data-loading'], 'false')
    assert.equal(panel.button().props['aria-busy'], 'false')
    assert.equal(panel.button().props.disabled, false)
    assert.equal(panel.button().props['data-done'], outcome === 'success' ? 'true' : 'false')
  })
}

for (const outcome of ['success', 'failure']) {
  test(`fast ${outcome} leaves time for visible rotation`, async () => {
    const panel = harness({ respond: () => { if (outcome === 'failure') throw new Error('Network unavailable'); return jsonResponse(snapshot) } })
    panel.button().props.onClick()
    await flush()
    assert.equal(panel.button().props['data-loading'], 'true')
    assert.equal(panel.button().props.disabled, true)
    await sleep(1100)
    assert.equal(panel.button().props['data-loading'], 'false')
    assert.equal(panel.button().props.disabled, false)
    assert.equal(panel.button().props['data-done'], outcome === 'success' ? 'true' : 'false')
  })
}

for (const [outcome, status] of [['success', 'Updated'], ['stale', 'Some data are stale'], ['unavailable', 'Refresh failed'], ['partial', 'Partial data'], ['failure', 'Refresh failed']]) {
  test(`manual ${outcome} updates the attempt time without replacing the snapshot time`, async () => {
    const saved = { ...snapshot, generatedAt: 1600000000000 }
    let at = Date.parse('2030-01-02T03:04:05Z')
    const clock = class extends Date { static now() { return at } }
    const panel = harness({ initial: saved, clock, respond: () => {
      if (outcome === 'failure') throw new Error('Network unavailable')
      return jsonResponse({ ...saved, stale: outcome !== 'success', ...(outcome === 'partial' ? { partial: true } : {}), ...(outcome === 'unavailable' ? { ok: false, code: 'NATIVE_UNAVAILABLE' } : {}) })
    } })
    panel.expand()
    panel.button().props.onClick()
    try {
      assert.ok(content(panel.render()).includes(new Date(at).toLocaleString()), `show this attempt immediately: ${content(panel.render())}`)
      assert.match(content(panel.render()), /Refresh attempt:.*loading/)
      at += 2000
    } finally {
      await sleep(1100)
    }
    const footer = panel.footer()
    assert.ok(content(footer).includes(new Date(at).toLocaleString()), 'show the completion time even when data did not change')
    assert.ok(content(footer).includes(status), `status ${status} in ${content(footer)}`)
    assert.ok(footer.props.title.includes(new Date(saved.generatedAt).toLocaleString()), 'keep the original snapshot time in the tooltip')
    assert.equal(footer.props['aria-live'], 'polite')
  })
}

test('default sidebar compares five-hour quotas rather than the largest unrelated weekly quota', () => {
  const summary = content(providerView('en').render())
  assert.match(summary, /codex/)
  assert.match(summary, /45% used/)
  assert.doesNotMatch(summary, /95%/)
})

test('Russian provider summary distinguishes consumed quota from remaining quota', () => {
  const summary = content(providerView('ru').render())
  assert.match(summary, /codex/)
  assert.match(summary, /израсходовано 45%/)
})

test('weekly selection switches both the summary and account row to the same period', () => {
  const view = providerView('en')
  let tree = view.render()
  walk(tree).find((node) => node.props?.className === 'sub-limits-pu-toggle').props.onClick()
  tree = view.render()
  const weekly = walk(tree).find((node) => node.type === 'button' && content(node).trim() === '7D')
  assert.ok(weekly, 'weekly period control')
  weekly.props.onClick()
  tree = view.render()
  assert.match(content(tree), /antigravity.*95% used/)
  const codex = walk(tree).find((node) => node.props?.className === 'sub-limits-pu-row' && content(node).includes('codex'))
  assert.match(content(codex), /12%/)
  assert.doesNotMatch(content(codex), /45%/)
})

test('the summary never substitutes a weekly value for a missing five-hour reading', () => {
  const view = providerView('en', { ...snapshot, reports: [{ provider: 'weekly-only', accountId: 'a', sevenDay: { percent: 95 } }] })
  let tree = view.render()
  assert.doesNotMatch(content(tree), /95%/)
  walk(tree).find((node) => node.props?.className === 'sub-limits-pu-toggle').props.onClick()
  tree = view.render()
  assert.doesNotMatch(content(tree), /95% used/, 'the summary stays on the selected period')
})

test('an account without the selected period still shows its best window and a bar', () => {
  const at = Date.parse('2030-01-02T03:04:05Z')
  const clock = class extends Date { static now() { return at } }
  const data = { ok: true, stale: false, generatedAt: at, reports: [
    { provider: 'codex', accountId: 'a', accountIndex: 1, updatedAt: at, status: 'ready', stale: false,
      fiveHour: { percent: 0, resetAt: at + 4 * 3_600_000 },
      sevenDay: { percent: 5, resetAt: at + 6 * 24 * 3_600_000 } }
  ] }
  const panel = harness({ locale: 'en', initial: data, clock })
  panel.expand()
  let tree = panel.render()
  walk(tree).find((node) => node.type === 'button' && content(node).trim() === '30D').props.onClick()
  tree = panel.render()
  const row = walk(tree).find((node) => node.props?.className === 'sub-limits-pu-row')
  const line = walk(row).find((node) => node.props?.className === 'sub-limits-pu-line')
  assert.match(content(line), /5%/, 'the account shows its weekly reading')
  const periodTag = walk(line).find((node) => node.props?.['data-period'] === '7D')
  assert.ok(periodTag, 'the shown window is labelled')
  assert.equal(content(periodTag).trim(), '7D')
  const fill = walk(row).find((node) => node.props?.className === 'sub-limits-pu-bar-fill')
  assert.ok(fill, 'the row keeps a bar')
  assert.equal(fill.props.style.width, '5%')
})

test('a row without any percentage keeps the balance bar and no period tag', () => {
  const at = Date.parse('2030-01-02T03:04:05Z')
  const clock = class extends Date { static now() { return at } }
  const data = { ok: true, stale: false, generatedAt: at, reports: [
    { provider: 'openrouter', accountId: 'api-key', accountIndex: 1, accountLabel: 'DSH', updatedAt: at, status: 'ready', stale: false,
      balances: [{ label: 'account', remaining: 5, used: 36, limit: 41, unit: 'usd' }] }
  ] }
  const panel = harness({ locale: 'en', initial: data, clock })
  panel.expand()
  walk(panel.render()).find((node) => node.type === 'button' && content(node).trim() === '30D').props.onClick()
  const row = walk(panel.render()).find((node) => node.props?.className === 'sub-limits-pu-row')
  const line = walk(row).find((node) => node.props?.className === 'sub-limits-pu-line')
  assert.equal(walk(line).find((node) => node.props?.['data-period'] !== undefined), undefined, 'a money balance is not a period reading')
  const fill = walk(row).find((node) => node.props?.className === 'sub-limits-pu-bar-fill')
  assert.equal(Math.round(parseFloat(fill.props.style.width)), 88)
})

test('stale readings never outrank fresh accounts in the current quota summary', () => {
  const view = providerView('en', { ...snapshot, stale: true, reports: [
    { provider: 'old', accountId: 'a', stale: true, fiveHour: { percent: 100 } },
    { provider: 'current', accountId: 'b', fiveHour: { percent: 4 } }
  ] })
  const summary = content(view.render())
  assert.match(summary, /current.*4% used/)
  assert.doesNotMatch(summary, /100%/)
})

test('stale compact bars retain muted consumption tones independently of freshness', () => {
  const view = providerView('en', { ...snapshot, stale: true, reports: [
    { provider: 'codex', accountId: 'a', stale: true, fiveHour: { percent: 33 } },
    { provider: 'ollama', accountId: 'b', fiveHour: { percent: 51, stale: true } },
    { provider: 'high', accountId: 'c', stale: true, fiveHour: { percent: 95 } }
  ] })
  walk(view.render()).find((node) => node.props?.className === 'sub-limits-pu-toggle').props.onClick()
  const fills = walk(view.render()).filter((node) => node.props?.className === 'sub-limits-pu-bar-fill')
  assert.deepEqual(fills.map((node) => node.props['data-tone']), ['ok', 'warn', 'danger'])
  assert.deepEqual(fills.map((node) => node.props['data-stale']), ['true', 'true', 'true'])
  assert.deepEqual(fills.map((node) => node.props.style.width), ['33%', '51%', '95%'])
})

test('expanded stale windows keep consumption hues and freshness markers', () => {
  const view = providerView('en', { ...snapshot, reports: [
    { provider: 'codex', accountId: 'a', stale: true, fiveHour: { percent: 33 }, sevenDay: { percent: 95 }, monthly: { percent: 51, stale: false } }
  ] })
  walk(view.render()).find((node) => node.props?.className === 'sub-limits-pu-toggle').props.onClick()
  walk(view.render()).find((node) => node.props?.className === 'sub-limits-pu-line').props.onClick()
  const meters = walk(view.render()).filter((node) => node.props?.className === 'sub-limits-pu-meter')
  const fills = meters.map((meter) => walk(meter).find((node) => node.props?.className === 'sub-limits-pu-bar-fill'))
  assert.deepEqual(fills.map((node) => node.props['data-tone']), ['ok', 'danger', 'warn'])
  assert.deepEqual(fills.map((node) => node.props['data-stale']), ['true', 'true', 'false'])
})

test('all-window mode keeps a periodless dollar allowance visible', () => {
  const view = providerView('en', { ...snapshot, reports: [{ provider: 'ollama', accountId: 'a', unscoped: { percent: 20, unit: 'usd', used: 2, limit: 10 } }] })
  let tree = view.render()
  walk(tree).find((node) => node.props?.className === 'sub-limits-pu-toggle').props.onClick()
  tree = view.render()
  const all = walk(tree).find((node) => node.type === 'button' && content(node).trim() === 'All')
  assert.ok(all, 'all periods control')
  all.props.onClick()
  tree = view.render()
  const row = walk(tree).find((node) => node.props?.className === 'sub-limits-pu-row')
  row.props.children[0].props.onClick()
  assert.match(content(view.render()), /\$2\.00.*\$10\.00/)
})

test('manual refresh during a pending poll still sends ?refresh=1', async () => {
  const poll = deferred()
  const panel = harness({ fetch: () => poll.promise, globals: { setInterval: () => ({ timer: 'poll' }), clearInterval: () => {} } })
  try {
    panel.mount()
    await flush()
    assert.deepEqual(panel.urls, ['/api/sub-limits/providers?early=1'])
    panel.button().props.onClick()
    poll.resolve(jsonResponse(snapshot))
    await sleep(1100)
    assert.deepEqual(panel.urls, ['/api/sub-limits/providers?early=1', '/api/sub-limits/providers?refresh=1'])
  } finally {
    panel.unmount()
  }
})

test('openrouter money renders without a quota window, account balance leading', () => {
  const at = Date.now()
  const data = { ok: true, stale: false, generatedAt: at, reports: [
    { provider: 'openrouter', accountId: 'api-key', accountIndex: 1, accountLabel: 'DSH', updatedAt: at, status: 'ready', stale: false, balances: [
      { label: 'account', remaining: 5.712631045, used: 35.287368955, limit: 41, unit: 'usd' },
      { label: 'key', remaining: 3.885227754, used: 6.114772246, limit: 10, unit: 'usd' }
    ] }
  ] }
  const view = providerView('en', data)
  assert.ok(content(view.render()).includes('$5.71'))
  walk(view.render()).find((node) => node.props?.className === 'sub-limits-pu-toggle').props.onClick()
  let tree = view.render()
  const line = walk(tree).find((node) => node.props?.className === 'sub-limits-pu-line')
  assert.equal(line.type, 'button')
  assert.ok(content(line).includes('$5.71'))
  const bar = walk(tree).find((node) => node.props?.className === 'sub-limits-pu-bar-fill')
  assert.equal(Math.round(parseFloat(bar.props.style.width)), 86)
  line.props.onClick()
  tree = view.render()
  const details = content(walk(tree).find((node) => node.props?.className === 'sub-limits-pu-detail'))
  assert.ok(details.includes('account'))
  assert.ok(details.includes('$5.71'))
  assert.ok(details.includes('$35.29 / $41.00'))
  assert.ok(details.includes('key'))
  assert.ok(details.includes('$3.89'))
  assert.ok(details.includes('$6.11 / $10.00'))
})

test('alibaba monthly credits render as a 30d window with the tier total', () => {
  const at = Date.now()
  const data = { ok: true, stale: false, generatedAt: at, reports: [
    { provider: 'alibaba-token-plan', accountId: 'api-key', accountIndex: 1, accountLabel: 'Token Plan', meterLabel: 'essential', updatedAt: at, status: 'ready', stale: false,
      monthly: { percent: 0.4986094304157778, used: 224.37424368710001, limit: 45000, unit: 'credits', resetAt: at + 30 * 24 * 3600000, stale: false } }
  ] }
  const view = providerView('en', data)
  walk(view.render()).find((node) => node.props?.className === 'sub-limits-pu-toggle').props.onClick()
  let tree = view.render()
  const chips = walk(tree).filter((node) => node.props?.className === 'sub-limits-route-chip')
  const monthlyChip = chips.find((node) => content(node).includes('30D'))
  assert.ok(monthlyChip, 'the panel offers a 30d period')
  monthlyChip.props.onClick()
  tree = view.render()
  const line = walk(tree).find((node) => node.props?.className === 'sub-limits-pu-line')
  assert.equal(line.type, 'button')
  assert.ok(content(line).includes('alibaba-token-plan'))
  assert.ok(content(line).includes('Token Plan'))
  assert.ok(content(line).includes('0%'))
  line.props.onClick()
  tree = view.render()
  const details = content(walk(tree).find((node) => node.props?.className === 'sub-limits-pu-detail'))
  assert.ok(details.includes('30D'))
  assert.ok(details.includes('224.37 credits / 45000 credits'))
  assert.ok(details.includes('30d'))
})

test('weekly and monthly reset countdowns use days and hours while five-hour windows keep hours and minutes', () => {
  const at = Date.parse('2030-01-02T03:04:05Z')
  const clock = class extends Date { static now() { return at } }
  const data = { ok: true, stale: false, generatedAt: at, reports: [
    { provider: 'codex', accountId: 'a', accountIndex: 1, updatedAt: at, status: 'ready', stale: false,
      fiveHour: { percent: 45, resetAt: at + 5 * 3_600_000 + 30 * 60_000 },
      sevenDay: { percent: 12, resetAt: at + 7 * 24 * 3_600_000 + 2 * 3_600_000 },
      monthly: { percent: 3, resetAt: at + 30 * 24 * 3_600_000 + 3 * 3_600_000 } }
  ] }
  const panel = harness({ locale: 'en', initial: data, clock })
  panel.expand()
  walk(panel.render()).find((node) => node.props?.className === 'sub-limits-pu-line').props.onClick()
  const meters = walk(panel.render()).filter((node) => node.props?.className === 'sub-limits-pu-meter')
  assert.deepEqual(meters.map((meter) => content(meter).match(/resets .+/)?.[0]), [
    'resets 5h 30m',
    'resets 7d 2h',
    'resets 30d 3h'
  ])
})

test('an expired reset countdown is omitted instead of showing zero time', () => {
  const at = Date.parse('2030-01-02T03:04:05Z')
  const clock = class extends Date { static now() { return at } }
  const data = { ok: true, stale: false, generatedAt: at, reports: [
    { provider: 'codex', accountId: 'a', accountIndex: 1, updatedAt: at, status: 'ready', stale: false,
      fiveHour: { percent: 45, resetAt: at - 60_000 } }
  ] }
  const panel = harness({ locale: 'en', initial: data, clock })
  panel.expand()
  walk(panel.render()).find((node) => node.props?.className === 'sub-limits-pu-line').props.onClick()
  const details = content(walk(panel.render()).find((node) => node.props?.className === 'sub-limits-pu-detail'))
  assert.match(details, /stale reading/)
  assert.doesNotMatch(details, /resets 0[hdm]/)
})

test('deepseek balance and the pricing window render together', () => {
  const at = Date.now()
  const data = { ok: true, stale: false, generatedAt: at, reports: [
    { provider: 'deepseek-official', accountId: 'api-key', accountIndex: 1, accountLabel: 'DSH', updatedAt: at, status: 'ready', stale: false,
      pricing: 'off-peak', pricingUntil: at + 41 * 3600000 + 30 * 60000,
      balances: [
        { label: 'balance', remaining: 10.8, unit: 'usd' },
        { label: 'granted', remaining: 0.92, unit: 'usd' },
        { label: 'topped up', remaining: 9.87, unit: 'usd' }
      ] }
  ] }
  const view = providerView('en', data)
  walk(view.render()).find((node) => node.props?.className === 'sub-limits-pu-toggle').props.onClick()
  let tree = view.render()
  const line = walk(tree).find((node) => node.props?.className === 'sub-limits-pu-line')
  assert.equal(line.type, 'button')
  assert.ok(content(line).includes('$10.80'))
  assert.ok(content(line).includes('off-peak'))
  line.props.onClick()
  tree = view.render()
  const details = content(walk(tree).find((node) => node.props?.className === 'sub-limits-pu-detail'))
  assert.ok(details.includes('balance'))
  assert.ok(details.includes('$10.80'))
  assert.ok(details.includes('granted'))
  assert.ok(details.includes('$0.92'))
  assert.ok(details.includes('topped up'))
  assert.ok(details.includes('$9.87'))
  assert.match(details, /off-peak · changes in 41h 30m/)
})

const rowOf = (tree) => walk(tree).find((node) => node.props?.className === 'sub-limits-pu-row')
const rowsOf = (tree) => walk(tree).filter((node) => node.props?.className === 'sub-limits-pu-row')

test('malformed JSON and unusable rows keep the last valid snapshot on screen', async () => {
  const panel = harness({ respond: (url) => {
    if (url.includes('refresh=1')) return jsonResponse('{ not json')
    return jsonResponse({ ok: true, stale: false, generatedAt: Date.now(), reports: [null, 'oops', 42, { provider: 'codex', fiveHour: { percent: 'x' } }, { provider: 'antigravity', fiveHour: { percent: '51' } }] })
  } })
  panel.expand()
  assert.match(content(panel.render()), /codex.*45%/)
  panel.button().props.onClick()
  await sleep(1100)
  assert.match(content(panel.render()), /codex.*45%/, 'the malformed body keeps the previous snapshot')
  assert.match(content(panel.footer()), /Refresh failed/)
  assert.match(content(panel.render()), /Malformed response/, 'the malformed body is named')
  const rows = rowsOf(panel.render())
  assert.equal(rows.length, 2, 'the previous snapshot rows stay')
  assert.doesNotMatch(content(panel.render()), /Invalid|undefined|NaN/)
})

test('a non-ok answer without reports keeps the previous snapshot and shows the code', async () => {
  const panel = harness({ respond: () => jsonResponse({ ok: false, code: 'NATIVE_AUTH_REJECTED', generatedAt: null, reports: [] }) })
  panel.mount()
  await flush()
  panel.expand()
  assert.match(content(panel.render()), /codex.*45%/, 'the previous snapshot stays on screen')
  const note = walk(panel.render()).find((node) => node.props?.className === 'sub-limits-note' && content(node).includes('NATIVE_AUTH_REJECTED'))
  assert.ok(note, `the refusal stays visible: ${content(panel.render())}`)
})

test('a first load without a valid snapshot shows the unavailable state instead of a broken panel', async () => {
  const panel = harness({ initial: null, respond: () => jsonResponse('<html>502</html>') })
  panel.mount()
  await flush()
  panel.expand()
  assert.match(content(panel.render()), /kvotes|quota.*unavailable|unavailable/i)
  assert.equal(rowsOf(panel.render()).length, 0)
})

test('loading, partial refusal and staleness stay distinguishable', async () => {
  const at = Date.now()
  const partial = { ok: true, stale: true, partial: true, generatedAt: at, providers: {
    opencode: { state: 'ok', at }, deepseek: { state: 'ok', at }, 'deepseek-official': { state: 'refused', code: 'DEEPSEEK_UNAVAILABLE' }, antigravity: { state: 'timeout', code: 'NATIVE_TIMEOUT' }
  }, reports: [
    { provider: 'opencode', accountId: 'a', fiveHour: { percent: 20 } },
    { provider: 'codex', accountId: 'b', fiveHour: { percent: 55 }, stale: true }
  ] }
  const panel = harness({ initial: partial })
  assert.match(content(panel.render()), /Partial data/)
  assert.match(content(panel.render()), /stale/)
  const statuses = walk(panel.render()).filter((node) => node.props?.['data-source-state'] !== undefined)
  assert.ok(statuses.length >= 2, `source states render: ${content(panel.render())}`)
  assert.ok(statuses.some((node) => node.props['data-source-state'] === 'refused'))
  assert.ok(statuses.some((node) => node.props['data-source-state'] === 'timeout'))
  panel.expand()
  assert.match(content(panel.render()), /stale/)
  const loadingPanel = harness({ initial: null, fetch: () => new Promise(() => {}) })
  loadingPanel.mount()
  assert.match(content(loadingPanel.render()), /loading/)
  assert.notEqual(content(loadingPanel.render()), content(panel.render()))
})

test('a pending source is never presented as a fresh reading', () => {
  const panel = harness({ initial: { ok: true, stale: true, partial: true, partialEarly: true, generatedAt: Date.now(), pending: ['subscriptions'], reports: [
    { provider: 'opencode', accountId: 'a', fiveHour: { percent: 20 } }
  ] } })
  assert.match(content(panel.render()), /Pending/)
  assert.match(content(panel.render()), /20%/)
})

test('the summary never mixes a dollar balance into the credit comparison', () => {
  const data = { ok: true, stale: false, generatedAt: Date.now(), reports: [
    { provider: 'alibaba-token-plan', accountId: 'c', accountIndex: 1, accountLabel: 'Token Plan', meterLabel: 'essential', monthly: { percent: 1, used: 450, limit: 45000, unit: 'credits' } },
    { provider: 'deepseek-official', accountId: 'd', accountIndex: 2, accountLabel: 'DSH', balances: [{ label: 'balance', remaining: 1.37, unit: 'usd' }] }
  ] }
  const summaryOf = (value) => {
    const panel = harness({ locale: 'en', initial: value })
    panel.expand()
    walk(panel.render()).find((node) => node.type === 'button' && content(node).trim() === '30D').props.onClick()
    const head = walk(panel.render()).find((node) => node.props?.className === 'sub-limits-pu-summary')
    return content(head)
  }
  const mixed = summaryOf(data)
  assert.match(mixed, /1% used/)
  assert.doesNotMatch(mixed, /\$/, 'different units never share one comparison')
  const dollarOnly = summaryOf({ ...data, reports: [data.reports[1]] })
  assert.match(dollarOnly, /\$1\.37/)
  assert.doesNotMatch(dollarOnly, /%/)
})

test('a window whose reset time passed is not reported as a fresh reading', () => {
  const at = Date.now()
  const data = { ok: true, stale: false, generatedAt: at, reports: [
    { provider: 'codex', accountId: 'a', updatedAt: at, status: 'ready', stale: false, fiveHour: { percent: 45, resetAt: at + 3600000 } },
    { provider: 'antigravity', accountId: 'b', updatedAt: at, status: 'ready', stale: false, fiveHour: { percent: 99, resetAt: at - 60000 } }
  ] }
  const panel = harness({ initial: data })
  assert.match(content(panel.render()), /codex.*45%/)
  assert.doesNotMatch(content(panel.render()), /99% used/)
  panel.expand()
  const lines = walk(panel.render()).filter((node) => node.props?.className === 'sub-limits-pu-line')
  const lineOf = (provider) => lines.find((node) => content(node).includes(provider))
  assert.equal(lineOf('antigravity').props.children.find((node) => node.props?.className === 'sub-limits-pu-value').props['data-tone'], 'idle', 'an expired window is muted')
  assert.equal(lineOf('codex').props.children.find((node) => node.props?.className === 'sub-limits-pu-value').props['data-tone'], 'ok', 'a live window keeps its consumption tone')
})

test('a reading older than its period is dropped rather than shown as fresh', () => {
  const at = Date.now()
  const data = { ok: true, stale: false, generatedAt: at, reports: [
    { provider: 'codex', accountId: 'a', updatedAt: at, stale: false, fiveHour: { percent: 30, updatedAt: at - 6 * 3600000 } },
    { provider: 'antigravity', accountId: 'b', updatedAt: at, stale: false, sevenDay: { percent: 70, updatedAt: at - 6 * 3600000 } }
  ] }
  const panel = harness({ initial: data })
  panel.expand()
  const codex = rowsOf(panel.render())[0]
  assert.match(content(codex), /—/, 'a five-hour window older than five hours is dropped')
  assert.doesNotMatch(content(panel.render()), /30% used/)
})

test('unmount aborts both phases and clears every timer', async () => {
  let intervals = 0
  let clears = 0
  let timeouts = 0
  const signals = []
  const partial = { ok: true, stale: true, partialEarly: true, pending: ['subscriptions'], reports: [{ provider: 'opencode', accountId: 'a', fiveHour: { percent: 20 } }] }
  const panel = harness({
    fetch: (url, init) => {
      signals.push({ url, signal: init?.signal })
      return url === '/api/sub-limits/providers?early=1' ? Promise.resolve(jsonResponse(partial)) : new Promise(() => {})
    },
    globals: {
      setInterval: (fn, ms) => { intervals += 1; return { timer: 'poll', ms } },
      clearInterval: (id) => { clears += 1 },
      setTimeout: (fn, ms) => { timeouts += 1; return setTimeout(fn, ms) },
      clearTimeout: (id) => { clears += 1; return clearTimeout(id) }
    }
  })
  panel.mount()
  await flush()
  await flush()
  assert.equal(intervals, 1, 'the poll timer is armed once')
  assert.equal(signals.length, 2, `early phase then one follow-up: ${signals.map((entry) => entry.url)}`)
  assert.equal(signals[1].url, '/api/sub-limits/providers', 'the follow-up asks for the running cycle')
  assert.ok(signals.every((entry) => aborted(entry.signal) === false), 'both phases carry a live abort signal')
  panel.unmount()
  assert.ok(clears >= 1, 'the poll timer is cleared')
  assert.ok(signals.every((entry) => aborted(entry.signal)), 'unmount aborts both phases')
  assert.ok(aborted(signals[1].signal), 'unmount aborts the in-flight follow-up')
  assert.ok(timeouts === 0, 'mounting arms no stray timeout')
})

test('a partial early answer renders ready rows and loads the running cycle once', async () => {
  const follow = deferred()
  const panel = harness({ respond: (url) => {
    if (url === '/api/sub-limits/providers?early=1') return jsonResponse({ ok: true, stale: true, partialEarly: true, generatedAt: Date.now(), pending: ['subscriptions'], reports: [{ provider: 'deepseek-official', accountId: 'd', balances: [{ label: 'balance', remaining: 30, unit: 'usd' }] }] })
    return follow.promise
  } })
  panel.mount()
  await flush()
  assert.deepEqual(panel.urls, ['/api/sub-limits/providers?early=1', '/api/sub-limits/providers'])
  assert.match(content(panel.render()), /\$30\.00/, 'ready rows show immediately')
  follow.resolve(jsonResponse({ ok: true, stale: false, generatedAt: Date.now(), reports: [{ provider: 'codex', accountId: 'a', fiveHour: { percent: 55 } }] }))
  await flush()
  assert.deepEqual(panel.urls, ['/api/sub-limits/providers?early=1', '/api/sub-limits/providers'], 'the follow-up runs once')
  assert.match(content(panel.render()), /codex.*55%/)
})

test('the refresh button stays quiet while the background follow-up finishes', async () => {
  const follow = deferred()
  const panel = harness({ respond: (url) => {
    if (url === '/api/sub-limits/providers?early=1') return jsonResponse({ ok: true, stale: true, partialEarly: true, pending: ['subscriptions'], reports: [{ provider: 'deepseek-official', accountId: 'd', balances: [{ label: 'balance', remaining: 30, unit: 'usd' }] }] })
    return follow.promise
  } })
  panel.mount()
  await flush()
  assert.equal(panel.button().props['data-loading'], 'false')
  assert.equal(panel.button().props.disabled, false)
  assert.equal(panel.button().props['aria-busy'], 'false')
  assert.match(content(panel.render()), /Pending/)
  await sleep(1100)
  assert.equal(panel.button().props['data-loading'], 'false', 'the background phase does not spin the button')
  follow.resolve(jsonResponse(snapshot))
  await flush()
  assert.equal(panel.button().props['data-loading'], 'false')
  assert.deepEqual(panel.urls, ['/api/sub-limits/providers?early=1', '/api/sub-limits/providers'])
})

test('a failed follow-up keeps the early rows and marks them stale', async () => {
  const follow = deferred()
  const panel = harness({ respond: (url) => {
    if (url === '/api/sub-limits/providers?early=1') return jsonResponse({ ok: true, stale: true, partialEarly: true, pending: ['subscriptions'], reports: [{ provider: 'deepseek-official', accountId: 'd', balances: [{ label: 'balance', remaining: 30, unit: 'usd' }] }] })
    return follow.promise
  } })
  panel.mount()
  await flush()
  follow.reject(new Error('Network unavailable'))
  await flush()
  assert.match(content(panel.render()), /\$30\.00/)
  assert.match(content(panel.render()), /stale/)
  assert.equal(panel.urls.length, 2)
})

test('a malformed follow-up keeps the early rows', async () => {
  const panel = harness({ respond: (url) => {
    if (url === '/api/sub-limits/providers?early=1') return jsonResponse({ ok: true, stale: true, partialEarly: true, pending: ['subscriptions'], reports: [{ provider: 'deepseek-official', accountId: 'd', balances: [{ label: 'balance', remaining: 30, unit: 'usd' }] }] })
    return jsonResponse('[null]')
  } })
  panel.mount()
  await flush()
  assert.match(content(panel.render()), /\$30\.00/)
  assert.equal(panel.urls.length, 2)
})

const readManifest = async () => JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

test('the manifest declares the new version, the test script and every runtime module', async () => {
  const manifest = await readManifest()
  assert.match(manifest.version, /^1\.[2-9]\.\d+$/, `version 1.2.0 or later: ${manifest.version}`)
  assert.equal(manifest.scripts?.test, 'node --test lib/*.test.js')
  const covered = (file) => manifest.files.some((entry) => entry === file || (entry === 'lib/**/*.js' && file.startsWith('lib/') && file.endsWith('.js')))
  for (const file of ['lib/native-subscriptions.js', 'lib/snapshot-store.js', 'lib/provider-usage.js', 'lib/index.js', 'lib/client.js']) {
    assert.ok(covered(file), `files includes ${file}`)
  }
  assert.ok(!manifest.files.includes('lib/client.test.js'), 'files never lists tests')
  assert.equal(manifest.exports['./lib/*'], './lib/*', 'the runtime modules are reachable through the package exports')
})

const run = (command, args, options = {}) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { ...options, env: options.env ?? process.env })
  const limit = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${command} exceeded ${PACK_TIMEOUT_MS} ms`)) }, PACK_TIMEOUT_MS)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.on('error', (error) => { clearTimeout(limit); reject(error) })
  child.on('close', (code) => {
    clearTimeout(limit)
    if (code === 0) resolve({ stdout, stderr })
    else reject(new Error(`${command} exited ${code}: ${stderr.slice(0, 600)}`))
  })
})
const PACK_TIMEOUT_MS = 120000

test('the packed package imports its host export from an unpacked tarball outside the checkout', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-sub-limits-pack-'))
  try {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const nodeBin = realpathSync(process.execPath)
    const nodeDir = dirname(nodeBin)
    const packed = await run('npm', ['pack', '.', '--ignore-scripts', '--pack-destination', workspace], {
      cwd: root,
      env: { ...process.env, PATH: `${nodeDir}:${process.env.PATH ?? ''}`, npm_config_cache: join(workspace, '.npm') }
    })
    const manifest = await readManifest()
    const archive = join(workspace, `dsh-sub-limits-${manifest.version}.tgz`)
    assert.ok(`${packed.stdout}\n${packed.stderr}`.includes(`dsh-sub-limits-${manifest.version}.tgz`), 'the tarball carries the declared version')
    const listed = await run('tar', ['-tzf', archive])
    const listing = listed.stdout.split('\n').filter(Boolean).sort()
    for (const file of manifest.files.flatMap((entry) => entry.startsWith('lib/') ? ['lib/index.js', 'lib/client.js', 'lib/provider-usage.js', 'lib/native-subscriptions.js', 'lib/snapshot-store.js'] : [entry])) {
      if (file.startsWith('!')) continue
      assert.ok(listing.includes(`package/${file}`), `the tarball ships ${file}: ${listing.join(', ')}`)
    }
    assert.ok(!listing.some((entry) => entry.includes('.test.')), `no tests in the tarball: ${listing.join(', ')}`)
    assert.ok(listing.includes('package/package.json'))
    const unpacked = join(workspace, 'unpacked')
    await run('tar', ['-xzf', archive, '-C', workspace])
    await run('mkdir', ['-p', join(unpacked, 'node_modules')])
    await run('cp', ['-a', join(workspace, 'package'), join(unpacked, 'node_modules')])
    await run('rm', ['-rf', join(unpacked, 'node_modules', 'package', 'node_modules')])
    await run('mv', [join(unpacked, 'node_modules', 'package'), join(unpacked, 'node_modules', 'dsh-sub-limits')])
    const probe = join(unpacked, 'probe.mjs')
    await writeFile(probe, [
      "import { createRequire } from 'node:module'", "const require = createRequire(import.meta.url)", "const plugin = await import('dsh-sub-limits')",
      "const manifest = JSON.parse(require('node:fs').readFileSync(new URL('./node_modules/dsh-sub-limits/package.json', import.meta.url), 'utf8'))",
      "const native = await import('dsh-sub-limits/lib/native-subscriptions.js')",
      "const store = await import('dsh-sub-limits/lib/snapshot-store.js')",
      "process.stdout.write(JSON.stringify({ apply: typeof plugin.apply, version: manifest.version, native: Object.keys(native), store: Object.keys(store).length }))",
      ''
    ].join('\n'))
    const imported = await run(nodeBin, [probe], { cwd: unpacked, env: { ...process.env, NODE_PATH: '' } })
    const parsed = JSON.parse(imported.stdout)
    assert.equal(parsed.apply, 'function', 'the host export is importable from the unpacked package')
    assert.equal(parsed.version, manifest.version)
    assert.ok(parsed.store > 0, 'the snapshot store resolves inside the tarball')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the README documents install, rollback and the real compatibility limits', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  assert.match(readme, /npm test/)
  assert.match(readme, /dsh plugin --profile web add/)
  assert.match(readme, /Rollback|Откат/i)
  assert.match(readme, /0\.2\.2-rc\.5/)
  assert.match(readme, /0\.9\.14/)
  assert.match(readme, /partialEarly/)
  assert.match(readme, /early=1/)
})

test('the locale catalogs parse and carry the metadata of both languages', async () => {
  for (const language of ['en', 'ru']) {
    const body = JSON.parse(await readFile(new URL(`../locale/${language}.json`, import.meta.url), 'utf8'))
    assert.equal(typeof body.meta?.title, 'string')
  }
})
