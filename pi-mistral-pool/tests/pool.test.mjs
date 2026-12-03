import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CNY_PER_USD,
  DEFAULT_PORT,
  PRICING_VERSION,
  BILLING_BLIND_MS,
  BILLING_REFRESH_MS,
  BILLING_TRUST_MS,
  addKey,
  addModel,
  affinityOf,
  aliasOf,
  applyUsage,
  billingBalance,
  billingDueAt,
  blendedPrice,
  computeCost,
  createUsageTap,
  deleteKey,
  deriveBlendedRate,
  disableKey,
  enableKey,
  exhaust,
  extractUsageDoc,
  importFromDshStore,
  isKeyExhausted,
  isLoopbackSite,
  isUsable,
  keyPriorityOf,
  keyWeightOf,
  leastLoaded,
  maskKey,
  migratePricing,
  modelPrice,
  nextKeyId,
  normalizeUsage,
  pickNext,
  poolSite,
  priceFor,
  probeAllBilling,
  probeBilling,
  publicState,
  rebase,
  rememberAffinity,
  remainingUsd,
  removeModel,
  resetModels,
  resolvePoolPaths,
  resolvePrice,
  selectKey,
  sumUsageCost,
  updateKey,
  updateKeySchedule,
  updateModel,
} from '../lib/pool-store.js'
import {
  DEFAULT_MODELS,
  MistralAdapter,
  effectiveModels,
  normalizeModelEntry,
  presetForModel,
  resolveMaxRequestImages,
} from '../lib/adapter.js'
import { streamDirectResponses } from '../lib/direct-stream.js'
import { createPoolRuntime, forwardableHeaders, isAllowedOrigin, parseRequestUrl } from '../lib/proxy.js'

const key = (id, extra = {}) => ({
  id,
  account: `${id}@example.com`,
  key: `testk_pool_${id}_0000`,
  faceUsd: 30,
  usedUsd: 0,
  status: 'active',
  tokens: { input: 0, output: 0, cached: 0 },
  requests: 0,
  ...extra,
})

test('DEFAULT_PORT is 28402 to avoid colliding with DSH 28401 and resolvePoolPaths respects env overrides', () => {
  assert.equal(DEFAULT_PORT, 28402)
  const prevCfg = process.env.PI_MISTRAL_POOL_CONFIG
  const prevHome = process.env.PI_MISTRAL_POOL_HOME
  try {
    process.env.PI_MISTRAL_POOL_HOME = '/tmp/pi-pool-home-test'
    delete process.env.PI_MISTRAL_POOL_CONFIG
    const p1 = resolvePoolPaths()
    assert.equal(p1.storeFile, '/tmp/pi-pool-home-test/mistral-pool.json')
    assert.equal(p1.cacheDir, '/tmp/pi-pool-home-test/mistral-pool')

    process.env.PI_MISTRAL_POOL_CONFIG = '/tmp/custom-dir/custom-pool.json'
    const p2 = resolvePoolPaths()
    assert.equal(p2.storeFile, '/tmp/custom-dir/custom-pool.json')
    assert.equal(p2.cacheDir, '/tmp/pi-pool-home-test/mistral-pool')

    delete process.env.PI_MISTRAL_POOL_HOME
    const p3 = resolvePoolPaths()
    assert.equal(p3.home, '/tmp/custom-dir')
    assert.equal(p3.cacheDir, '/tmp/custom-dir/mistral-pool')
  } finally {
    if (prevCfg === undefined) delete process.env.PI_MISTRAL_POOL_CONFIG
    else process.env.PI_MISTRAL_POOL_CONFIG = prevCfg
    if (prevHome === undefined) delete process.env.PI_MISTRAL_POOL_HOME
    else process.env.PI_MISTRAL_POOL_HOME = prevHome
  }
})

test('maskKey keeps the prefix and last four characters only', () => {
  assert.equal(maskKey('testk_0123456789abcdef0123456789abcdef_test'), 'testk_…test')
  assert.equal(maskKey('short'), '****')
})

test('computeCost bills cached tokens at their own rate', () => {
  const price = { in: 2, out: 8, cached: 0.5 }
  const { usd, priced } = computeCost({ input: 1_000_000, cached: 400_000, output: 100_000 }, price)
  assert.equal(priced, true)
  assert.equal(usd, (600_000 * 2 + 400_000 * 0.5 + 100_000 * 8) / 1_000_000)
})

test('computeCost reports an unpriced model instead of inventing a price', () => {
  assert.deepEqual(computeCost({ input: 10, output: 10 }, null), { usd: 0, priced: false })
  assert.deepEqual(computeCost({ input: 10, output: 10 }, {}), { usd: 0, priced: false })
})

test('blendedPrice turns a per-token rate into a per-million table', () => {
  const price = blendedPrice(0.000002)
  assert.equal(price.in, 2)
  assert.equal(price.out, 2)
  assert.equal(computeCost({ input: 500_000, output: 0 }, price).usd, 1)
})

test('applyUsage accumulates tokens, requests and spend', () => {
  const record = key('a')
  applyUsage(record, { input: 1000, output: 100, cached: 0 }, { in: 1, out: 2 })
  assert.equal(record.tokens.input, 1000)
  assert.equal(record.requests, 1)
  assert.equal(record.usedUsd, (1000 * 1 + 100 * 2) / 1_000_000)
  applyUsage(record, { input: 0, output: 0 }, null)
  assert.equal(record.unpriced, true)
})

test('remainingUsd clamps at zero and returns null without a face value', () => {
  assert.equal(remainingUsd({ faceUsd: 30, usedUsd: 12 }), 18)
  assert.equal(remainingUsd({ faceUsd: 30, usedUsd: 42 }), 0)
  assert.equal(remainingUsd({ faceUsd: 0, usedUsd: 1 }), null)
})

test('isUsable respects status and an exhausted balance', () => {
  assert.equal(isUsable(key('a')), true)
  assert.equal(isUsable(key('a', { status: 'exhausted' })), false)
  assert.equal(isUsable(key('a', { usedUsd: 30 })), false)
  assert.equal(isUsable(key('a', { faceUsd: 0, usedUsd: 999 })), true)
  assert.equal(isUsable(null), false)
})

test('pickNext round-robins and skips unusable keys', () => {
  const keys = [key('a'), key('b', { status: 'exhausted' }), key('c')]
  assert.equal(pickNext(keys, 'a').id, 'c')
  assert.equal(pickNext(keys, 'c').id, 'a')
  assert.equal(pickNext([key('a', { status: 'exhausted' })], 'a'), null)
  assert.equal(pickNext([], 'a'), null)
})

test('selectKey adopts the first usable key when the cursor is dead', () => {
  const store = { currentId: 'b', keys: [key('a'), key('b', { status: 'exhausted' })] }
  assert.equal(selectKey(store).id, 'a')
  assert.equal(store.currentId, 'a')
})

test('exhaust marks the key and moves the cursor', () => {
  const store = { currentId: 'a', keys: [key('a'), key('b')] }
  const next = exhaust(store, store.keys[0], '402')
  assert.equal(next.id, 'b')
  assert.equal(store.currentId, 'b')
  assert.equal(store.keys[0].status, 'exhausted')
  assert.equal(store.keys[0].lastError, '402')
})

test('isKeyExhausted distinguishes quota from a plain rate limit', () => {
  assert.equal(isKeyExhausted(401, ''), true)
  assert.equal(isKeyExhausted(402, '{}'), true)
  assert.equal(isKeyExhausted(403, ''), true)
  assert.equal(isKeyExhausted(429, '{"message":"insufficient credits"}'), true)
  assert.equal(isKeyExhausted(429, '{"message":"rate limit exceeded, retry in 1s"}'), true)
  assert.equal(isKeyExhausted(429, '{"message":"too many requests"}'), false)
  assert.equal(isKeyExhausted(500, 'boom'), false)
})

test('normalizeUsage understands both API shapes', () => {
  assert.deepEqual(normalizeUsage({ input_tokens: 5, output_tokens: 2 }), { input: 5, output: 2, cached: 0 })
  assert.deepEqual(
    normalizeUsage({ prompt_tokens: 9, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } }),
    { input: 9, output: 3, cached: 4 },
  )
  assert.equal(normalizeUsage({}), null)
  assert.equal(normalizeUsage(null), null)
})

test('extractUsageDoc reads the responses envelope', () => {
  const hit = extractUsageDoc({ response: { model: 'm', usage: { input_tokens: 1, output_tokens: 2 } } })
  assert.equal(hit.model, 'm')
  assert.equal(hit.usage.input, 1)
  assert.equal(extractUsageDoc({ hello: 1 }), null)
})

test('createUsageTap parses SSE and de-duplicates the final total', () => {
  const seen = []
  const tap = createUsageTap((hit) => seen.push(hit))
  tap.push('event: response.output_text.delta\ndata: {"delta":"hi"}\n\n')
  tap.push('event: response.completed\ndata: {"response":{"model":"m","usage":{"input_tokens":10,"output_tokens":4}}}\n\n')
  tap.push('event: response.completed\ndata: {"response":{"model":"m","usage":{"input_tokens":10,"output_tokens":4}}}\n\n')
  tap.end()
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].usage, { input: 10, output: 4, cached: 0 })
})

test('createUsageTap parses a whole JSON body once', () => {
  const seen = []
  const tap = createUsageTap((hit) => seen.push(hit))
  tap.expectJson()
  tap.push('{"model":"m","usage":{"input_tokens":3,')
  tap.push('"output_tokens":1}}')
  tap.end()
  assert.equal(seen.length, 1)
})

test('forwardableHeaders drops hop-by-hop headers and swaps the credential', () => {
  const headers = forwardableHeaders(
    { host: '127.0.0.1:28402', authorization: 'Bearer old', 'content-length': '3', 'x-keep': 'yes' },
    'new',
  )
  assert.equal(headers.host, undefined)
  assert.equal(headers['content-length'], undefined)
  assert.equal(headers.authorization, 'Bearer new')
  assert.equal(headers['x-keep'], 'yes')
  assert.equal(headers['accept-encoding'], 'identity')
})

test('priceFor tolerates provider prefixes and published mistral tariffs', () => {
  assert.deepEqual(priceFor({ m: { in: 1 } }, 'provider/m'), { in: 1 })
  assert.deepEqual(priceFor({}, 'mistral-large-latest'), { in: 2, out: 6, cached: 0.2 })
  assert.deepEqual(priceFor({}, 'provider/codestral-2508'), { in: 0.3, out: 0.9, cached: 0.03 })
  assert.deepEqual(priceFor({}, 'devstral-latest'), { in: 0.4, out: 2, cached: 0.04 })
  assert.equal(priceFor({}, 'some-unknown-model'), null)
})

test('deriveBlendedRate converts CNY cost into USD and prefers loopback proxy rows', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pool-rate-'))
  const own = poolSite(DEFAULT_PORT)
  await writeFile(
    join(home, '.dsh-usage-stats.json'),
    JSON.stringify({
      byDayModelsSite: {
        '2026-11-19': {
          flash: { [own]: { calls: 100, cost: 1, input: 1_000_000, output: 0 } },
          'glm-5.3': { 'site:https://api.mistral.ai': { calls: 1, cost: 100, input: 1_000_000, output: 0 } },
        },
      },
    }),
  )
  const rate = await deriveBlendedRate(home, { port: DEFAULT_PORT })
  assert.equal(rate.site, own)
  assert.equal(rate.samples, 100)
  assert.equal(rate.usdPerToken, 1 / DEFAULT_CNY_PER_USD / 1_000_000)
  assert.equal(rate.models.flash.usdPerToken, 1 / DEFAULT_CNY_PER_USD / 1_000_000)
  assert.ok(isLoopbackSite('site:http://127.0.0.1:28402'))
  assert.ok(isLoopbackSite('site:http://localhost:8080'))
  assert.ok(!isLoopbackSite('site:https://api.mistral.ai'))
})

test('deriveBlendedRate prices cached input at discount and returns null when absent', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pool-rate-cached-'))
  assert.equal(await deriveBlendedRate(home), null)
  await writeFile(
    join(home, '.dsh-usage-stats.json'),
    JSON.stringify({
      byDayModelsSite: {
        '2026-11-19': {
          m: {
            'site:https://api.mistral.ai': {
              calls: 1,
              cost: 2,
              input: 1_000_000,
              cacheHit: 900_000,
              cacheMiss: 100_000,
              output: 0,
            },
          },
        },
      },
    }),
  )
  const rate = await deriveBlendedRate(home)
  assert.equal(rate.usdPerToken, 2 / DEFAULT_CNY_PER_USD / 190_000)
})

test('probeBilling reads subscription balance, falls back to usage, and handles 404', async () => {
  let mode = 'sub'
  const calls = []
  const server = createServer((req, res) => {
    calls.push(req.url)
    if (mode === '404') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    if (mode === 'sub') {
      res.end(JSON.stringify({ plan_name: 'PRO', credit_balance: 293.81, monthly_budget: 300, currency: 'USD' }))
      return
    }
    if (req.url.startsWith('/v1/billing/usage')) {
      res.end(JSON.stringify({ currency: 'USD', data: [{ total_cost: 1.5 }, { total_cost: 2.25 }] }))
      return
    }
    res.end(JSON.stringify({ plan_name: 'INDIVIDUAL', payg_enabled: false }))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const upstream = `http://127.0.0.1:${server.address().port}`
  try {
    const hit1 = await probeBilling({ key: 'testk_x_1' }, { upstream })
    assert.equal(hit1.source, 'subscription')
    assert.equal(hit1.creditUsd, 293.81)
    assert.equal(calls.length, 1)

    mode = 'usage'
    calls.length = 0
    const hit2 = await probeBilling({ key: 'testk_x_1' }, { upstream })
    assert.equal(hit2.source, 'subscription+usage')
    assert.equal(hit2.creditUsd, null)
    assert.equal(hit2.monthToDateUsd, 3.75)
    assert.equal(calls.length, 2)

    mode = '404'
    assert.equal(await probeBilling({ key: 'testk_x_1' }, { upstream }), null)
    assert.equal(await probeBilling({ key: '' }), null)
  } finally {
    await new Promise((done) => server.close(done))
  }
})

test('billingBalance, billingDueAt, probeAllBilling, and publicState work consistently', async () => {
  assert.equal(billingBalance({ official: { creditUsd: 12.5, at: Date.now() } }), 12.5)
  assert.equal(billingBalance({ official: { creditUsd: 12.5, at: Date.now() - BILLING_TRUST_MS - 1 } }), null)
  assert.equal(billingBalance({ official: { creditUsd: -0.4, at: Date.now() } }), 0)

  assert.equal(billingDueAt({}), 0)
  const at = Date.now()
  assert.equal(billingDueAt({ billing: { at, credits: 0 } }), at + BILLING_BLIND_MS)
  assert.equal(billingDueAt({ billing: { at, credits: 3 } }), at + BILLING_REFRESH_MS)

  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ plan_name: 'PRO', credit_balance: 0 }))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  try {
    const store = { keys: [key('a'), key('b')], currentId: 'a', affinity: {}, pricing: {} }
    const result = await probeAllBilling(store, { upstream: `http://127.0.0.1:${server.address().port}` })
    assert.equal(result.probed, 2)
    assert.equal(result.credits, 2)
    assert.equal(store.keys[0].status, 'active')
    assert.equal(isUsable(store.keys[0]), false)
    const state = publicState(store)
    assert.equal(state.keys[0].balanceSource, 'official')
    assert.equal(state.keys[0].remainingUsd, 0)
    assert.equal(state.keys[0].usedUsd, 30)
  } finally {
    await new Promise((done) => server.close(done))
  }
})

test('sumUsageCost, aliasOf, resolvePrice, rebase, and migratePricing operate accurately', () => {
  assert.equal(sumUsageCost({ data: [{ total_cost: 1 }, { total_cost: 2 }] }), 3)
  assert.equal(sumUsageCost([{ cost: 1.5 }]), 1.5)
  assert.equal(sumUsageCost({ data: [] }), null)

  assert.equal(aliasOf('zai-glm-5-3'), 'glm-5.3')
  assert.equal(aliasOf('deepseek-v4-1-flash-1017'), 'flash')
  assert.equal(aliasOf('mistral-large-4'), 'mistral-large-4')

  const store = {
    pricing: {},
    rates: { usdPerToken: 1e-6, models: { flash: { usdPerToken: 2e-7 }, 'glm-5.3': { usdPerToken: 4e-6 } } },
    keys: [
      key('a', { usedUsd: 172.36, tokens: { input: 1_000_000, output: 0, cached: 0 } }),
      key('b', {
        usedUsd: 50,
        tokens: { input: 2_000_000, output: 0, cached: 0 },
        models: {
          'zai-glm-5-3': { input: 1_000_000, output: 0, cached: 0, requests: 1, usd: 0 },
          'deepseek-v4-1-flash-1017': { input: 1_000_000, output: 0, cached: 0, requests: 1, usd: 0 },
        },
      }),
    ],
  }
  assert.equal(resolvePrice(store, 'zai-glm-5-3').in, 4)
  assert.equal(modelPrice({ models: {} }, 'flash'), null)
  assert.equal(migratePricing(store), true)
  assert.equal(store.pricingVersion, PRICING_VERSION)
  assert.ok(Math.abs(store.keys[0].usedUsd - 1) < 1e-6)
  assert.ok(Math.abs(store.keys[1].usedUsd - 4.2) < 1e-6)
  assert.equal(migratePricing(store), false)
  const again = rebase(store)
  assert.ok(Math.abs(again - 5.2) < 1e-6)
})

test('publicState never leaks a full key', () => {
  const state = publicState({
    port: 1,
    upstream: 'u',
    currentId: 'a',
    keys: [{ ...key('a'), key: 'testk_secret_secret_1234' }],
  })
  assert.equal(state.keys[0].masked.includes('secret_secret'), false)
  assert.equal(state.keys[0].current, true)
})

test('proxy rotates past a quota error, tracks usage, and answers 400 to malformed targets', async () => {
  let call = 0
  const upstreamHits = []
  const upstream = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      upstreamHits.push({ url: req.url, authorization: req.headers.authorization, body })
      call += 1
      if (call === 1) {
        res.writeHead(402, { 'content-type': 'application/json' })
        res.end('{"message":"insufficient credits"}')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('event: response.completed\ndata: {"response":{"model":"zai-glm-5-3","usage":{"input_tokens":1000,"output_tokens":500}}}\n\n')
    })
  })
  await new Promise((done) => upstream.listen(0, '127.0.0.1', done))

  const home = await mkdtemp(join(tmpdir(), 'pool-proxy-int-'))
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'direct',
      billingProbe: false,
      port: 0,
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      currentId: 'a',
      keys: [key('a'), key('b')],
    }),
  )
  const runtime = createPoolRuntime({ home })
  const started = await runtime.start()
  const port = started.port
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer placeholder' },
      body: JSON.stringify({ model: 'zai-glm-5-3', stream: true }),
    })
    assert.equal(res.status, 200)
    await res.text()
    assert.equal(upstreamHits.length, 2)
    assert.equal(upstreamHits[0].authorization, 'Bearer testk_pool_a_0000')
    assert.equal(upstreamHits[1].authorization, 'Bearer testk_pool_b_0000')

    const disk = JSON.parse(await readFile(join(home, 'mistral-pool.json'), 'utf8'))
    assert.equal(disk.keys[0].status, 'exhausted')
    assert.equal(disk.currentId, 'b')

    const sendRawHttpRequest = (target) => new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port })
      const chunks = []
      socket.once('error', reject)
      socket.on('data', (chunk) => chunks.push(chunk))
      socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      socket.once('connect', () => {
        socket.end(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
      })
    })
    for (const target of ['//[', '//', 'http://[::1']) {
      const raw = await sendRawHttpRequest(target)
      assert.match(raw, /^HTTP\/1\.1 400 Bad Request/)
      assert.match(raw, /"bad request target"/)
    }
    const dash = await sendRawHttpRequest('/')
    assert.match(dash, /^HTTP\/1\.1 200 OK/)
    const normal = await sendRawHttpRequest('/normal')
    assert.match(normal, /^HTTP\/1\.1 404 Not Found/)
    assert.equal(parseRequestUrl('/v1/responses')?.pathname, '/v1/responses')
    assert.equal(parseRequestUrl(undefined)?.pathname, '/')
    assert.equal(parseRequestUrl('/normal')?.pathname, '/normal')
    assert.equal(parseRequestUrl('//['), null)
    assert.equal(parseRequestUrl('//'), null)
    assert.equal(parseRequestUrl('http://[::1'), null)
  } finally {
    await runtime.dispose()
    await new Promise((done) => upstream.close(done))
  }
})

test('affinityOf, selectKey, rememberAffinity, priority, and weight work accurately', () => {
  assert.equal(affinityOf({ 'x-pi-session': 's1' }, Buffer.from('{}')), 'h:s1')
  assert.equal(affinityOf({ 'x-dsh-session': 'abc' }, Buffer.from('{}')), 'h:abc')
  assert.equal(affinityOf({ 'x-session-id': ' s2 ' }, null), 'h:s2')

  const first = JSON.stringify({
    messages: [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'Fix the billing bug.' },
    ],
  })
  const later = JSON.stringify({
    messages: [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'Fix the billing bug.' },
      { role: 'assistant', content: 'Looking into it.' },
    ],
  })
  assert.equal(affinityOf({}, Buffer.from(first)), affinityOf({}, Buffer.from(later)))
  assert.equal(affinityOf({}, Buffer.from('not json')), '')

  const capStore = { currentId: 'a', affinity: {}, keys: [key('a')] }
  for (let i = 0; i < 205; i += 1) rememberAffinity(capStore, `s${i}`, 'a')
  assert.equal(Object.keys(capStore.affinity).length, 200)
  assert.equal(capStore.affinity.s0, undefined)

  assert.equal(keyPriorityOf({}), 0)
  assert.equal(keyWeightOf({}), 1)
  const schedStore = { currentId: null, affinity: {}, keys: [] }
  const low = addKey(schedStore, { key: 'testk_low_1111', priority: 1, weight: 1 })
  const highHeavy = addKey(schedStore, { key: 'testk_high_h_2222', priority: 10, weight: 3 })
  const highLight = addKey(schedStore, { key: 'testk_high_l_3333', priority: 10, weight: 1 })
  const hits = new Map()
  for (const s of ['c1', 'c2', 'c3', 'c4']) {
    const picked = selectKey(schedStore, s)
    assert.equal(picked.priority, 10)
    hits.set(picked.id, (hits.get(picked.id) ?? 0) + 1)
  }
  assert.equal(hits.get(highHeavy.id), 3)
  assert.equal(hits.get(highLight.id), 1)
  assert.equal(hits.get(low.id) ?? 0, 0)

  exhaust(schedStore, highHeavy, '402')
  exhaust(schedStore, highLight, '402')
  assert.equal(selectKey(schedStore, 'c5').id, low.id)
  updateKeySchedule(schedStore, low.id, { priority: 20, weight: 2.5 })
  assert.equal(low.priority, 20)
  assert.equal(low.weight, 2.5)
})

test('addKey, updateKey, enableKey, disableKey, deleteKey, and /__pool/action endpoints work', async () => {
  const store = { keys: [key('a', { faceUsd: 300, kind: 'vibe' })], affinity: {} }
  const b = addKey(store, { key: 'testk_added_9999', kind: 'studio', setCurrent: true })
  assert.equal(b.id, 'key-01')
  assert.equal(b.faceUsd, 30)
  assert.equal(store.currentId, 'key-01')
  assert.throws(() => addKey(store, { key: 'testk_added_9999' }), (e) => e.status === 409)
  assert.throws(() => addKey(store, { key: 'bad key' }), (e) => e.status === 400)

  updateKey(store, b.id, { account: 'u@example.com', memo: 'Studio', priority: 5, weight: 2 })
  assert.equal(b.account, 'u@example.com')
  disableKey(store, b.id)
  assert.equal(b.status, 'disabled')
  enableKey(store, b.id)
  assert.equal(b.status, 'active')
  deleteKey(store, b.id)
  assert.equal(store.keys.length, 1)

  const home = await mkdtemp(join(tmpdir(), 'pool-admin-'))
  await writeFile(join(home, 'mistral-pool.json'), JSON.stringify({ version: 1, mode: 'acp', billingProbe: false, port: 0, keys: [] }))
  const runtime = createPoolRuntime({ home })
  const { port } = await runtime.start()
  try {
    const addRes = await fetch(`http://127.0.0.1:${port}/__pool/action`, {
      method: 'POST',
      headers: { 'x-pi-pool': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add-key', key: 'testk_admin_1234', account: 'fresh@example.com', faceUsd: 300 }),
    })
    assert.equal(addRes.status, 200)
    const addState = await addRes.json()
    assert.equal(addState.keys.length, 1)
    assert.equal(addState.keys[0].masked, 'testk_…1234')
    assert.equal(JSON.stringify(addState).includes('testk_admin_1234'), false)

    const keyId = addState.keys[0].id
    const updRes = await fetch(`http://127.0.0.1:${port}/__pool/action`, {
      method: 'POST',
      headers: { 'x-pi-pool': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'update-key', id: keyId, priority: 9, weight: 4 }),
    })
    assert.equal(updRes.status, 200)
    const updState = await updRes.json()
    assert.equal(updState.keys[0].priority, 9)
    assert.equal(updState.keys[0].weight, 4)

    const disRes = await fetch(`http://127.0.0.1:${port}/__pool/action`, {
      method: 'POST',
      headers: { 'x-pi-pool': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'disable', id: keyId }),
    })
    assert.equal((await disRes.json()).keys[0].status, 'disabled')

    const delRes = await fetch(`http://127.0.0.1:${port}/__pool/action`, {
      method: 'POST',
      headers: { 'x-pi-pool': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'delete-key', id: keyId }),
    })
    assert.equal((await delRes.json()).keys.length, 0)
  } finally {
    await runtime.dispose()
  }
})

test('model catalog CRUD, presets, and /__pool/action model endpoints work across all 9 defaults', async () => {
  const store = { keys: [key('a', { faceUsd: 300 })] }
  const defaults = effectiveModels(store)
  assert.equal(defaults.length, DEFAULT_MODELS.length)
  assert.equal(defaults.length, 9)
  for (const id of [
    'zai-glm-5-3',
    'zai-glm-5-3-flash',
    'deepseek-v4-1-flash-1017',
    'mistral-large-4',
    'mistral-medium-latest',
    'mistral-small-latest',
    'devstral-latest',
    'codestral-latest',
    'magistral-medium-latest',
  ]) {
    assert.ok(defaults.some((m) => m.id === id))
  }

  addModel(store, { id: 'pixtral-large-latest', name: 'Pixtral Large' })
  assert.equal(effectiveModels(store).length, 10)
  assert.throws(() => addModel(store, { id: 'pixtral-large-latest' }), (e) => e.status === 409)
  removeModel(store, 'pixtral-large-latest')
  assert.equal(effectiveModels(store).length, 9)
  resetModels(store)
  assert.equal(store.models, undefined)

  assert.equal(presetForModel('mistral-medium-2505').contextWindow, 131_072)
  assert.equal(presetForModel('labs-leanstral-1-5-1').contextWindow, 262_144)
  assert.equal(resolveMaxRequestImages('pixtral-large-latest'), 8)
  assert.equal(resolveMaxRequestImages('deepseek-v4-1-flash-1017'), 20)
  const norm = normalizeModelEntry({ id: 'codestral-latest' })
  assert.equal(norm.maxTokens, 8_192)
  assert.deepEqual(norm.input, ['text'])
  assert.throws(() => updateModel({ keys: [] }, 'zai-glm-5-3', { input: [] }), (e) => e.status === 400)
})

test('importFromDshStore imports keys/models explicitly without overwriting Pi port', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-src-'))
  await writeFile(
    join(dshHome, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'direct',
      directKeyScope: 'studio',
      port: 28401,
      upstream: 'https://api.mistral.ai',
      keys: [
        key('key-01', { faceUsd: 300, kind: 'vibe', key: 'testk_dsh_vibe_1111' }),
        key('key-02', { faceUsd: 30, kind: 'studio', key: 'testk_dsh_dup_2222' }),
      ],
    }),
  )
  const target = {
    version: 1,
    mode: 'acp',
    directKeyScope: 'auto',
    port: DEFAULT_PORT,
    upstream: 'https://api.mistral.ai',
    keys: [key('key-01', { faceUsd: 30, kind: 'studio', key: 'testk_dsh_dup_2222' })],
  }
  const summary = await importFromDshStore(target, { dshHome })
  assert.equal(summary.importedKeys, 1)
  assert.equal(summary.skippedDuplicates, 1)
  assert.equal(summary.totalKeys, 2)
  assert.equal(target.port, DEFAULT_PORT)
  assert.equal(target.keys[1].id, 'key-02')
  assert.equal(target.keys[1].key, 'testk_dsh_vibe_1111')

  await assert.rejects(() => importFromDshStore(target, { sourceFile: join(dshHome, 'missing.json') }), (e) => e.status === 404)
})

function makeImgBlock(id, offloaded = false) {
  return {
    type: 'image',
    attachment: {
      attachmentId: `sha256:${id.padEnd(64, '0')}`,
      name: `${id}.png`,
      mediaType: 'image/png',
      width: 64,
      height: 64,
      bytes: 128,
    },
    ...(offloaded ? { offloaded: true } : {}),
  }
}

test('streamDirectResponses enforces image budgets, aligns tool images, and recovers from 400/3051', async () => {
  const seenPayloads = []
  let upstreamMode = 'ok'
  const upstream = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      seenPayloads.push(parsed)
      if (upstreamMode === '3051') {
        res.writeHead(400, { 'content-type': 'application/json', 'x-request-id': 'req_3051' })
        res.end(JSON.stringify({ error: { code: '3051', message: 'Invalid argument: too many images' } }))
        return
      }
      if (upstreamMode === '429') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '12', 'x-request-id': 'req_429' })
        res.end(JSON.stringify({ error: { message: 'Rate limited' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n')
      res.write('event: response.completed\ndata: {"type":"response.completed","response":{"model":"deepseek-v4-1-flash-1017","usage":{"input_tokens":10,"output_tokens":2}}}\n\n')
      res.end()
    })
  })
  await new Promise((done) => upstream.listen(0, '127.0.0.1', done))

  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`
  const resolveImage = async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' })
  const collect = async (iter) => {
    const out = []
    for await (const item of iter) out.push(item)
    return out
  }

  try {
    const msg20 = [{ role: 'user', content: Array.from({ length: 20 }, (_, i) => makeImgBlock(`i${i}`)) }]
    const ok20 = await collect(streamDirectResponses({ model: 'deepseek-v4-1-flash-1017', messages: msg20 }, { baseUrl, resolveImage }))
    assert.equal(ok20.at(-1).reason.kind, 'stop')
    assert.equal(seenPayloads.at(-1).input[0].content.filter((p) => p.type === 'input_image').length, 20)

    let readCalls = 0
    const msg21 = [{ role: 'user', content: Array.from({ length: 21 }, (_, i) => makeImgBlock(`i${i}`)) }]
    await assert.rejects(
      async () => collect(streamDirectResponses(
        { model: 'deepseek-v4-1-flash-1017', messages: msg21 },
        { baseUrl, resolveImage: async () => { readCalls += 1; return { data: 'AAAA', mimeType: 'image/png' } } },
      )),
      (err) => err.code === 'IMAGE_OFFLOAD_REQUIRED' && err.failure?.offloadImages === 4,
    )
    assert.equal(readCalls, 0)

    const alignedMsgs = [
      { role: 'tool', toolCallId: 'c1', content: [makeImgBlock('t0'), makeImgBlock('t1'), makeImgBlock('t2')] },
      { role: 'user', content: Array.from({ length: 21 }, (_, i) => makeImgBlock(`u${i}`)) },
    ]
    await assert.rejects(
      async () => collect(streamDirectResponses({ model: 'deepseek-v4-1-flash-1017', messages: alignedMsgs }, { baseUrl, resolveImage })),
      (err) => err.code === 'IMAGE_OFFLOAD_REQUIRED' && err.failure?.offloadImages === 7,
    )

    upstreamMode = '3051'
    const nineMsgs = [{ role: 'user', content: Array.from({ length: 9 }, (_, i) => makeImgBlock(`r${i}`)) }]
    await assert.rejects(
      async () => collect(streamDirectResponses({ model: 'deepseek-v4-1-flash-1017', messages: nineMsgs }, { baseUrl, resolveImage })),
      (err) => err.code === 'IMAGE_OFFLOAD_REQUIRED' && err.failure?.offloadImages === 4,
    )

    upstreamMode = '429'
    await assert.rejects(
      async () => collect(streamDirectResponses({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, { baseUrl })),
      (err) => err.code === 'RATE_LIMIT' && err.failure?.providerRetryAfterMs === 12_000 && err.failure?.requestId === 'req_429',
    )
  } finally {
    if (upstream.listening) await new Promise((done) => upstream.close(done))
  }
})

test('MistralAdapter delegates to direct and acp handlers according to mode', async () => {
  let mode = 'direct'
  const adapter = new MistralAdapter({
    getDisplayName: () => 'Mistral Vibe',
    getModels: () => DEFAULT_MODELS,
    getMode: () => mode,
    streamDirect: async function* () { yield { type: 'text-delta', index: 0, text: 'dir' }; yield { type: 'finish', reason: { kind: 'stop' } } },
    streamAcp: async function* () { yield { type: 'text-delta', index: 0, text: 'acp' }; yield { type: 'finish', reason: { kind: 'stop' } } },
  })
  const list = await adapter.listModels('mistral-vibe')
  assert.equal(list.length, 9)
  const resolved = await adapter.resolveModel('mistral-vibe', 'deepseek-v4-1-flash-1017')
  assert.equal(resolved.context.contextWindow, 1_048_576)

  const out1 = []
  for await (const c of adapter.stream({ model: 'zai-glm-5-3' })) out1.push(c)
  assert.equal(out1[0].text, 'dir')

  mode = 'acp'
  const out2 = []
  for await (const c of adapter.stream({ model: 'zai-glm-5-3' })) out2.push(c)
  assert.equal(out2[0].text, 'acp')
})

test('pool /v1 proxy rejects cross-origin browser callers, normalizes target URLs, and aborts upstream on client disconnect', async () => {
  const seenUrls = []
  let upstreamAborted = false
  let releaseStream
  const upstream = createServer((req, res) => {
    seenUrls.push(req.url)
    if (req.url === '/v1/slow') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"chunk":1}\n\n')
      req.on('close', () => {
        if (!res.writableEnded) upstreamAborted = true
        releaseStream?.()
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'ok', usage: { prompt_tokens: 1, completion_tokens: 1 } }))
  })
  await new Promise((done) => upstream.listen(0, '127.0.0.1', done))

  const home = await mkdtemp(join(tmpdir(), 'pool-proxy-harden-'))
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'direct',
      billingProbe: false,
      port: 0,
      upstream: `http://127.0.0.1:${upstream.address().port}/`,
      currentId: 'k1',
      keys: [key('k1')],
    }),
  )
  const runtime = createPoolRuntime({ home })
  const { port } = await runtime.start()

  try {
    assert.equal(isAllowedOrigin(`http://127.0.0.1:${port}`), true)
    assert.equal(isAllowedOrigin(`http://[::1]:${port}`), true)
    assert.equal(isAllowedOrigin('https://evil.example'), false)
    assert.equal(isAllowedOrigin('null'), false)

    const evilOrigin = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'text/plain' },
      body: '{}',
    })
    assert.equal(evilOrigin.status, 403)

    const nullOrigin = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: 'POST',
      headers: { origin: 'null', 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(nullOrigin.status, 403)

    const crossSite = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(crossSite.status, 403)
    assert.equal(seenUrls.length, 0)

    const ok = await fetch(`http://127.0.0.1:${port}/v1/responses?foo=1`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(ok.status, 200)

    const okIpv6 = await fetch(`http://127.0.0.1:${port}/v1/./responses?bar=2`, {
      method: 'POST',
      headers: { origin: `http://[::1]:${port}`, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(okIpv6.status, 200)
    assert.deepEqual(seenUrls, ['/v1/responses?foo=1', '/v1/responses?bar=2'])

    await new Promise((resolve, reject) => {
      let timer
      releaseStream = () => {
        clearTimeout(timer)
        resolve()
      }
      timer = setTimeout(resolve, 1500)
      const socket = connect({ host: '127.0.0.1', port }, () => {
        socket.write(`POST /v1/slow HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 2\r\n\r\n{}`)
      })
      socket.on('data', (chunk) => {
        if (chunk.toString('utf8').includes('chunk')) {
          socket.destroy()
        }
      })
      socket.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
    await new Promise((done) => setTimeout(done, 80))
    assert.equal(upstreamAborted, true)
  } finally {
    await runtime.dispose()
    if (upstream.listening) await new Promise((done) => upstream.close(done))
  }
})
