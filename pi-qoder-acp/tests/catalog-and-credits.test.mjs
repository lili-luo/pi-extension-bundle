// Unit tests for FALLBACK_MODELS, ModelCatalog caching/badges, /usage credit parsing, and failure classification.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FALLBACK_MODELS,
  ModelCatalog,
  creditBadgeFor,
  creditMultiplierBadgeFor,
  nearestEffort,
  parseCreditMultiplier,
} from '../lib/catalog.js'
import { EFFORTS } from '../lib/config.js'
import {
  parseUsageScreen,
  probeCliUsageScreen,
  stripAnsi,
} from '../lib/credits.js'
import { classifyQoderError } from '../lib/failure.js'
import { LlmError } from '../lib/llm-types.js'
import { isQueueLimitError, mapError } from '../lib/runtime.js'
import { childEnvironment, validateAccountEnv } from '../lib/preflight.js'
import { withSiteEnvironment } from '../lib/site.js'
import { extractUsageFromPromptResult, promptContextTokens, toTokenUsage } from '../lib/usage.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-qoder.mjs')
chmodSync(fake, 0o755)

test('FALLBACK_MODELS provides ready-to-select Qoder Intl models with accurate windows and efforts', () => {
  const byId = new Map(FALLBACK_MODELS.map(m => [m.id, m]))
  for (const id of ['cmodel', 'smodel', 'auto', 'ultimate', 'efficient', 'fast', 'qmodel_latest', 'kmodel', 'gmodel']) {
    assert.ok(byId.has(id), `missing fallback model ${id}`)
    const m = byId.get(id)
    assert.equal(m.modelId, id)
    assert.ok(m.name.length > 0)
    assert.equal(m.supportsImages, true)
    assert.deepEqual(m.effortValues, [...EFFORTS])
    assert.ok(m.contextWindow >= 128_000)
  }
  assert.equal(byId.get('cmodel').name, 'Cantus')
  assert.equal(byId.get('cmodel').contextWindow, 1_000_000)
  assert.equal(byId.get('smodel').name, 'Sonus')
  assert.equal(byId.get('qmodel_latest').contextWindow, 1_000_000)
  assert.equal(byId.get('kmodel').contextWindow, 1_000_000)
  assert.equal(byId.get('fast').contextWindow, 1_000_000)
  assert.equal(byId.get('efficient').contextWindow, 200_000)
})

test('creditMultiplierBadgeFor and creditBadgeFor map multipliers to labels and colors', () => {
  assert.deepEqual(parseCreditMultiplier('Reasoning · 8.00x Credit'), { value: 8, label: '8x' })
  assert.deepEqual(parseCreditMultiplier('Vision · 0.00x Credit'), { value: 0, label: '0x' })
  assert.deepEqual(creditMultiplierBadgeFor('8x Credit'), { label: '8x', color: 'warning' })
  assert.deepEqual(creditMultiplierBadgeFor('0.00x Credit Free'), { label: 'Free', color: 'success' })
  assert.deepEqual(creditMultiplierBadgeFor('0.5x Credit'), { label: '0.5x', color: 'neutral' })
  assert.deepEqual(creditBadgeFor('1x Credit'), { label: '1x', color: 'info' })
  assert.equal(creditMultiplierBadgeFor(''), undefined)
  assert.equal(nearestEffort('max', ['low', 'medium', 'high']), 'high')
  assert.equal(nearestEffort('low', ['medium', 'high']), 'medium')
})

test('ModelCatalog merges observations, applies visibility filters, and persists its disk cache', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-qoder-cat-'))
  const cacheFile = join(dir, 'catalog.json')
  const catalog = new ModelCatalog(cacheFile, [], [])
  assert.equal(catalog.observed, false)
  assert.equal(catalog.list().length, 0)

  const models = [
    { modelId: 'cmodel', name: 'Cantus', description: 'Reasoning Vision', _meta: { credits: '8x Credit', maxInputTokens: 200_000, supportsImages: true, effortOptions: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] } },
    { modelId: 'secret_model', name: 'Hidden One', description: 'internal' },
    { modelId: 'free_model', name: 'Freebie', description: 'Free' },
  ]
  const changed = catalog.observe(models, ['secret_model'], [], [{ id: 'reasoning_effort', category: 'thought_level', options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] }])
  assert.equal(changed, true)
  assert.equal(catalog.observed, true)
  assert.deepEqual(catalog.list().map(m => m.id), ['cmodel', 'free_model'])
  assert.deepEqual(catalog.effortsFor('cmodel'), ['low', 'high', 'max'])
  assert.equal(catalog.contextWindowFor('cmodel'), 200_000)
  assert.ok(existsSync(cacheFile))

  // Allowlist and hidden filters compose.
  catalog.observe(models, [], ['cmodel'], undefined)
  assert.deepEqual(catalog.list().map(m => m.id), ['cmodel'])
  catalog.observe(models, [], [], undefined)
  assert.equal(catalog.list().length, 3)
  catalog.observe(models, ['secret_model'], [], undefined)
  assert.equal(catalog.list().length, 2)

  // A fresh catalog instance hydrates from disk cache before any live session.
  const restored = new ModelCatalog(cacheFile, ['secret_model'], [])
  assert.equal(restored.list().length, 2)
  assert.equal(restored.find('cmodel').name, 'Cantus')
  assert.equal(readFileSync(cacheFile, 'utf8').startsWith('{'), true)
})

test('parseUsageScreen extracts Qoder Intl plan, credits, groups, and error states', () => {
  const raw = [
    '\x1b[36mQoder Plan:\x1b[0m Pro',
    'Plan Expires At: 2027-01-31T00:00:00Z',
    'Plan Credits Used: 250 / 2,000',
    'Add-on Credits Used: 10 / 500',
    'Org Resource Package: 100 / 1,000',
    'Total Code Changes: 42',
  ].join('\r\n')
  const clean = stripAnsi(raw)
  assert.doesNotMatch(clean, /\x1b/)
  const parsed = parseUsageScreen(raw)
  assert.equal(parsed.planName, 'Pro')
  assert.equal(parsed.expiresAt, '2027-01-31T00:00:00.000Z')
  assert.equal(parsed.remaining, 3140)
  assert.equal(parsed.total, 3500)
  assert.equal(parsed.used, 360)
  assert.equal(parsed.groups.length, 3)
  assert.equal(parsed.groups[0].kind, 'plan')
  assert.equal(parsed.groups[1].kind, 'addon')
  assert.equal(parsed.groups[2].kind, 'org')

  assert.throws(() => parseUsageScreen('Account: Not logged in\nPlease sign in'), /未登录/)
  assert.throws(() => parseUsageScreen('企业用量\nenterprise usage'), /企业/)
  assert.throws(() => parseUsageScreen('Usage information is temporarily unavailable'), /暂时未返回/)
  assert.throws(() => parseUsageScreen('Error: upstream exploded'), /Error: upstream exploded/)
})

test('real PTY probeCliUsageScreen runs fake-qoder interactive /usage and parses credits offline', async () => {
  const work = mkdtempSync(join(tmpdir(), 'pi-qoder-pty-'))
  const raw = await probeCliUsageScreen({
    accountId: 'default',
    accountLabel: 'This Mac',
    site: 'intl',
    binary: fake,
    qoderConfigDir: join(work, '.qoder'),
    envOverlay: {},
    probeDir: work,
  }, 18_000)
  const parsed = parseUsageScreen(raw)
  assert.equal(parsed.planName, 'Pro')
  assert.equal(parsed.remaining, 3140)
  assert.equal(parsed.total, 3500)
})

test('failure classification maps 10605, socks5h, and AUTH correctly and LlmError preserves failure fields', () => {
  const q = classifyQoderError('Error 10605: Model queue wait failed: 10605 queue_failed', 'intl')
  assert.equal(q.code, 'RATE_LIMIT')
  assert.equal(q.isQueueLimit, true)
  assert.equal(typeof q.providerRetryAfterMs, 'number')

  const mapped = mapError(new Error('Request failed with status 10605 queue_failed'), 'intl')
  assert.equal(mapped.code, 'RATE_LIMIT')
  assert.equal(isQueueLimitError(mapped), true)

  const sock = classifyQoderError('TypeError: Invalid URL protocol socks5h://127.0.0.1:1080', 'intl')
  assert.match(JSON.stringify(sock), /socks5h/)
  assert.equal(validateAccountEnv({ ALL_PROXY: 'socks5h://127.0.0.1:1080' }, 'intl') !== undefined, true)

  const auth = classifyQoderError('Authentication required: please sign in (401 Unauthorized)', 'intl')
  assert.equal(auth.code, 'AUTH')

  const llmErr = LlmError.fromFailure(
    { message: 'queue pressure', code: 'RATE_LIMIT', status: 403, providerRetryAfterMs: 600_000, isQueueLimit: true },
    { status: 403 },
  )
  assert.equal(llmErr instanceof Error, true)
  assert.equal(llmErr.status, 403)
  assert.equal(llmErr.providerRetryAfterMs, 600_000)
  assert.equal(llmErr.failure.code, 'RATE_LIMIT')
  assert.equal(llmErr.failure.isQueueLimit, true)
  assert.equal(llmErr.failure.status, 403)
  assert.equal(isQueueLimitError(llmErr), true)
})

test('Qoder 1.2.4 token telemetry env default, inclusive-input unpacking, and explicit zero cacheReadTokens', () => {
  const siteEnv = withSiteEnvironment({}, 'intl')
  assert.equal(siteEnv.QODER_EXPOSE_TOKEN_USAGE, '1')
  assert.equal(withSiteEnvironment({ QODER_EXPOSE_TOKEN_USAGE: '0' }, 'intl').QODER_EXPOSE_TOKEN_USAGE, '0')
  const childEnv = childEnvironment('intl', {}, { PATH: '/usr/bin' }, 'darwin')
  assert.equal(childEnv.QODER_EXPOSE_TOKEN_USAGE, '1')
  assert.equal(childEnvironment('intl', { QODER_EXPOSE_TOKEN_USAGE: '0' }, { PATH: '/usr/bin' }, 'darwin').QODER_EXPOSE_TOKEN_USAGE, '0')

  // Live Qoder 1.2.4 Turn 2: 3828 total prompt tokens (3739 cached -> 89 uncached, 98% cache hit).
  const warm = extractUsageFromPromptResult({
    stopReason: 'end_turn',
    usage: { inputTokens: 3828, outputTokens: 4, totalTokens: 3832, cachedReadTokens: 3739, cachedWriteTokens: 0 },
  })
  assert.ok(warm !== undefined)
  assert.equal(warm.inputTokens, 89)
  assert.equal(warm.cacheReadTokens, 3739)
  assert.equal(warm.cacheReported, true)
  const warmUsage = toTokenUsage({ calls: 1, sample: warm })
  assert.equal(promptContextTokens(warmUsage), 3828)
  assert.equal(warmUsage.cacheReadTokens, 3739)

  // Cold first step explicitly reporting cachedReadTokens: 0 must preserve cacheReadTokens: 0.
  const cold = extractUsageFromPromptResult({
    stopReason: 'end_turn',
    usage: { inputTokens: 5000, outputTokens: 100, totalTokens: 5100, cachedReadTokens: 0, cachedWriteTokens: 0 },
  })
  assert.ok(cold !== undefined)
  assert.equal(cold.cacheReported, true)
  const coldUsage = toTokenUsage({ calls: 1, sample: cold })
  assert.equal('cacheReadTokens' in coldUsage, true)
  assert.equal(coldUsage.cacheReadTokens, 0)
  assert.equal(promptContextTokens(coldUsage), 5000)
})
