// Tests for Pi bridge model projection, context conversion, streamSimple retry policy,
// /qoder subcommands, footer status, and session lifecycle.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_STREAM_RETRIES,
  QODER_PI_API,
  QODER_PI_BASE_URL,
  QODER_PI_PLACEHOLDER_KEY,
  RETRYABLE_STREAM_CODES,
  buildPiModels,
  convertPiContextToGenerateOptions,
  createPiStreamSimple,
  mapPiReasoningToEffort,
  parseContextTokens,
  registerQoderExtension,
} from '../lib/pi-bridge.js'
import { FALLBACK_MODELS } from '../lib/catalog.js'
import { defaultConfig, loadConfigFile } from '../lib/config.js'
import { LlmError } from '../lib/llm-types.js'
import { QoderRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-qoder.mjs')
chmodSync(fake, 0o755)

const runtimes = []
after(async () => {
  for (const rt of runtimes) await rt.dispose().catch(() => undefined)
})

function makeModel(id = 'auto') {
  return {
    id,
    name: id,
    api: QODER_PI_API,
    provider: 'qoder-intl',
    baseUrl: QODER_PI_BASE_URL,
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 65_536,
  }
}

async function drainStream(stream) {
  const events = []
  for await (const ev of stream) events.push(ev)
  const result = await stream.result()
  return { events, result }
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function usageFixtureText() {
  return [
    'Qoder Plan: Pro',
    'Plan Expires At: 2027-01-31T00:00:00Z',
    'Plan Credits Used: 250 / 2,000',
    'Add-on Credits Used: 10 / 500',
    'Org Resource Package: 100 / 1,000',
    'Total Code Changes: 42',
  ].join('\n')
}

test('constants and reasoning mapping enforce safe Qoder retry boundaries', () => {
  assert.equal(QODER_PI_API, 'qoder-acp')
  assert.equal(QODER_PI_BASE_URL, 'https://qoder.com')
  assert.equal(QODER_PI_PLACEHOLDER_KEY, 'qoder-acp-local')
  assert.equal(MAX_STREAM_RETRIES, 2)
  assert.deepEqual([...RETRYABLE_STREAM_CODES].sort(), ['SERVER', 'TIMEOUT', 'TRANSPORT'])
  for (const banned of ['RATE_LIMIT', 'QUOTA', 'AUTH', 'INVALID_MODEL_CONFIG', 'PROVIDER_ERROR']) {
    assert.equal(RETRYABLE_STREAM_CODES.has(banned), false)
  }
  assert.equal(mapPiReasoningToEffort('low'), 'low')
  assert.equal(mapPiReasoningToEffort('medium'), 'medium')
  assert.equal(mapPiReasoningToEffort('high'), 'high')
  assert.equal(mapPiReasoningToEffort('xhigh'), 'max')
  assert.equal(mapPiReasoningToEffort('max'), 'max')
  assert.equal(mapPiReasoningToEffort('minimal'), 'low')
  assert.equal(mapPiReasoningToEffort('off'), 'low')
  assert.equal(mapPiReasoningToEffort(undefined), undefined)
  assert.equal(parseContextTokens('auto'), 0)
  assert.equal(parseContextTokens('200k'), 204_800)
  assert.equal(parseContextTokens('256k'), 262_144)
  assert.equal(parseContextTokens('1m'), 1_048_576)
  assert.equal(parseContextTokens('invalid'), undefined)
})

test('buildPiModels uses FALLBACK_MODELS before warmup and live catalog with multiplier names after', () => {
  const home = mkdtempSync(join(tmpdir(), 'pi-qoder-models-'))
  const config = { ...defaultConfig(), command: fake, configDir: join(home, 'cfg'), warmup: false }
  const rt = new QoderRuntime({ config, systemHome: join(home, 'sys'), log: { info() {}, warn() {} }, onModelsChanged: () => {} })
  runtimes.push(rt)

  const fallbackModels = buildPiModels(rt, true)
  assert.equal(fallbackModels.length, FALLBACK_MODELS.length)
  assert.deepEqual(fallbackModels.map(m => m.id), FALLBACK_MODELS.map(m => m.id))
  for (const m of fallbackModels) {
    assert.equal(m.type, 'chat')
    assert.equal(m.api, QODER_PI_API)
    assert.equal(m.baseUrl, QODER_PI_BASE_URL)
    assert.deepEqual(m.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
    assert.equal(m.maxTokens, 65_536)
    assert.deepEqual(m.input, ['text', 'image'])
    assert.equal(m.reasoning, true)
    assert.equal(m.thinkingLevelMap.xhigh, 'max')
    assert.equal(m.thinkingLevelMap.max, 'max')
    assert.equal(m.thinkingLevelMap.low, 'low')
  }
  assert.equal(fallbackModels.find(m => m.id === 'qmodel_latest').contextWindow, 1_000_000)

  rt.catalog.observe([
    { modelId: 'cmodel', name: 'Cantus', _meta: { credits: '8.00x Credit', supportsImages: true, maxInputTokens: 200_000, effortOptions: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }] } },
    { modelId: 'qmodel_latest', name: 'Qwen4-Max', _meta: { credits: '0.00x Credit Free', supportsImages: false, maxInputTokens: 1_000_000, effortOptions: [{ value: 'low' }, { value: 'high' }] } },
  ], [], [])

  const named = buildPiModels(rt, true)
  assert.equal(named.length, 2)
  assert.equal(named[0].name, 'Cantus · 8x')
  assert.equal(named[1].name, 'Qwen4-Max · Free')
  assert.deepEqual(named[1].input, ['text'])
  assert.equal(named[1].thinkingLevelMap.medium, null)

  const plain = buildPiModels(rt, false)
  assert.equal(plain[0].name, 'Cantus')
  assert.equal(plain[1].name, 'Qwen4-Max')
})

test('convertPiContextToGenerateOptions preserves blocks, tool results, images, and deterministic ids', () => {
  const readTool = { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }
  const bashTool = { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } }
  const sysMsg = { role: 'system', content: 'You are Pi.', toolsAdded: [readTool], timestamp: 100 }
  const user1 = {
    role: 'user',
    content: [{ type: 'text', text: 'Read file' }, { type: 'image', data: 'aW1n', mimeType: 'image/png' }],
    timestamp: 101,
  }
  const assistant1 = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'Need to inspect', thinkingSignature: 'tsig-1' },
      { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'a.txt' }, thoughtSignature: 'gsig-1' },
    ],
    api: QODER_PI_API,
    provider: 'qoder-intl',
    model: 'auto',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'toolUse',
    timestamp: 102,
  }
  const toolRes1 = {
    role: 'toolResult',
    toolCallId: 'tc-1',
    toolName: 'read',
    content: [{ type: 'text', text: 'file-body' }, { type: 'image', data: 'dGltZ', mimeType: 'image/png' }],
    isError: false,
    timestamp: 103,
  }
  const midSys = { role: 'system', content: 'Extra rule', sections: { reminder: 'Be brief' }, toolsAdded: [bashTool], timestamp: 104 }

  const opts1 = convertPiContextToGenerateOptions(
    { id: 'auto', provider: 'qoder-intl' },
    { messages: [sysMsg, user1, assistant1, toolRes1] },
    { sessionId: 'sess-x', reasoning: 'xhigh', cwd: '/tmp' },
  )
  assert.equal(opts1.system, 'You are Pi.')
  assert.equal(opts1.model, 'auto')
  assert.equal(opts1.provider, 'qoder-intl')
  assert.equal(opts1.reasoningEffort, 'max')
  assert.equal(opts1.sessionId, 'sess-x')
  assert.equal(opts1.cwd, '/tmp')
  assert.deepEqual(opts1.tools.map(t => t.name), ['read'])
  assert.equal(opts1.messages[0].role, 'user')
  assert.equal(opts1.messages[0].content[1].type, 'image')
  assert.equal(opts1.messages[0].content[1].data, 'aW1n')
  assert.equal(opts1.messages[1].role, 'assistant')
  assert.equal(opts1.messages[1].content[0].type, 'reasoning')
  assert.equal(opts1.messages[1].content[1].thoughtSignature, 'gsig-1')
  assert.equal(opts1.messages[2].role, 'tool')
  assert.equal(opts1.messages[2].toolCallId, 'tc-1')
  assert.equal(opts1.messages[2].content.length, 2)

  const opts2 = convertPiContextToGenerateOptions(
    { id: 'auto', provider: 'qoder-intl' },
    { messages: [sysMsg, user1, assistant1, toolRes1, midSys, { role: 'user', content: 'next', timestamp: 105 }] },
    { reasoning: 'medium' },
  )
  assert.equal(opts2.messages[0].id, opts1.messages[0].id, 'prefix user id is stable')
  assert.equal(opts2.messages[1].id, opts1.messages[1].id, 'prefix assistant id is stable')
  assert.equal(opts2.messages[3].role, 'system')
  assert.equal(opts2.messages[3].source.kind, 'system-update')
  assert.match(opts2.messages[3].content[0].text, /Extra rule/)
  assert.match(opts2.messages[3].content[0].text, /Be brief/)
  assert.deepEqual(opts2.tools.map(t => t.name), ['read', 'bash'])
  assert.equal(opts2.reasoningEffort, 'medium')
})

test('createPiStreamSimple emits text/thinking/tool/usage events and retries only safe codes', async () => {
  // 1. Text + thinking + usage + tool call success path
  const rtFull = {
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: 'think ' }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think hard' } }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 1, id: 'c1', name: 'bash', argumentsDelta: '{"command":"ls"}' }
      yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"ls"}' } }
      yield { type: 'usage', usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
  }
  const sFull = createPiStreamSimple({ runtime: rtFull })
  const full = await drainStream(sFull(makeModel(), { messages: [{ role: 'user', content: 'ls', timestamp: 1 }] }))
  assert.equal(full.result.stopReason, 'toolUse')
  assert.equal(full.result.content[0].thinking, 'think hard')
  assert.equal(full.result.content[1].name, 'bash')
  assert.deepEqual(full.result.content[1].arguments, { command: 'ls' })
  assert.equal(full.result.usage.totalTokens, 70)
  assert.ok(full.events.some(e => e.type === 'thinking_start') && full.events.some(e => e.type === 'toolcall_end') && full.events.at(-1).type === 'done')

  // 2. TIMEOUT once before output -> retries and succeeds cleanly
  let timeoutAttempts = 0
  const sleeps = []
  const rtTimeout = {
    async *stream() {
      timeoutAttempts += 1
      if (timeoutAttempts === 1) {
        yield { type: 'block-start', index: 0, blockType: 'thinking' }
        yield { type: 'reasoning-delta', index: 0, text: 'partial thought that must not duplicate' }
        throw new LlmError('socket timeout', 'TIMEOUT')
      }
      yield * textChunks('recovered answer')
    },
  }
  const sTimeout = createPiStreamSimple({ runtime: rtTimeout, sleep: async (ms) => { sleeps.push(ms); return true } })
  const tRes = await drainStream(sTimeout(makeModel(), { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(timeoutAttempts, 2)
  assert.equal(sleeps.length, 1)
  assert.equal(tRes.result.stopReason, 'stop')
  const textBlocks = tRes.result.content.filter(b => b.type === 'text')
  assert.equal(textBlocks.length, 1)
  assert.equal(textBlocks[0].text, 'recovered answer')

  // 3. Non-retryable codes must never retry even when pre-visible
  for (const code of ['RATE_LIMIT', 'QUOTA', 'AUTH', 'EMPTY_RESPONSE']) {
    let attempts = 0
    const rt = { async *stream() { attempts += 1; throw new LlmError(`fail ${code}`, code) } }
    const s = createPiStreamSimple({ runtime: rt, sleep: async () => true })
    const res = await drainStream(s(makeModel(), { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
    assert.equal(attempts, 1, `${code} must not be retried`)
    assert.equal(res.result.stopReason, 'error')
    assert.match(res.result.errorMessage, new RegExp(code))
  }

  // 4. 10605 queue error carrying even TIMEOUT code must never retry (isQueueLimit guard)
  let qAttempts = 0
  const rtQ = {
    async *stream() {
      qAttempts += 1
      throw LlmError.fromFailure({ message: '10605 queue_failed', code: 'TIMEOUT', isQueueLimit: true })
    },
  }
  const qRes = await drainStream(createPiStreamSimple({ runtime: rtQ, sleep: async () => true })(makeModel(), { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(qAttempts, 1)
  assert.equal(qRes.result.stopReason, 'error')

  // 5. SERVER after visible text -> no retry
  let svAttempts = 0
  const rtSv = {
    async *stream() {
      svAttempts += 1
      yield * textChunks('already visible')
      throw new LlmError('mid stream reset', 'SERVER')
    },
  }
  const svRes = await drainStream(createPiStreamSimple({ runtime: rtSv, sleep: async () => true })(makeModel(), { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(svAttempts, 1)
  assert.equal(svRes.result.stopReason, 'error')

  // 6. Finish error chunk with retryable code and with non-retryable code
  let finAttempts = 0
  const rtFin = {
    async *stream() {
      finAttempts += 1
      if (finAttempts === 1) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream 503', code: 'SERVER' } } }
        return
      }
      yield * textChunks('after finish retry')
    },
  }
  const finRes = await drainStream(createPiStreamSimple({ runtime: rtFin, sleep: async () => true })(makeModel(), { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(finAttempts, 2)
  assert.equal(finRes.result.stopReason, 'stop')

  let rlAttempts = 0
  const rtFinRl = {
    async *stream() {
      rlAttempts += 1
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limit 429', code: 'RATE_LIMIT' } } }
    },
  }
  await drainStream(createPiStreamSimple({ runtime: rtFinRl, sleep: async () => true })(makeModel(), { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(rlAttempts, 1)
})

function createMockPi() {
  const providers = []
  const commands = new Map()
  const handlers = new Map()
  return {
    providers,
    commands,
    handlers,
    registerProvider(id, cfg) { providers.push({ id, cfg }) },
    registerCommand(name, def) { commands.set(name, def) },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    async emit(event, ctx) {
      for (const fn of handlers.get(event) ?? []) await fn({ type: event }, ctx)
    },
  }
}

function createMockCtx(sessionId = 'sess-ui') {
  const notifications = []
  const statuses = new Map()
  const selectQueue = []
  const inputQueue = []
  return {
    hasUI: false,
    cwd: '/tmp',
    model: { provider: 'qoder-intl', id: 'auto' },
    notifications,
    statuses,
    selectQueue,
    inputQueue,
    sessionManager: { getSessionId: () => sessionId, getHeader: () => ({}) },
    ui: {
      notify(message, type = 'info') { notifications.push({ message, type }) },
      setStatus(key, value) { statuses.set(key, value) },
      async select() { return selectQueue.shift() },
      async input() { return inputQueue.shift() },
      async confirm() { return true },
    },
    lastNotification() { return notifications.at(-1)?.message ?? '' },
  }
}

test('/qoder subcommands, autocomplete, footer status, and session lifecycle', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pi-qoder-ext-'))
  const configPath = join(home, 'qoder-acp.json')
  const config = {
    ...defaultConfig(),
    command: fake,
    configDir: join(home, 'cfg'),
    warmup: false,
    accounts: [],
  }
  // Seed system-account OAuth credential metadata so runtime.credits accepts cached identity.
  const systemHome = join(home, 'sys-home')
  mkdirSync(join(systemHome, '.qoder'), { recursive: true })
  writeFileSync(join(systemHome, '.qoder', 'qoder_oauth_creds.json'), JSON.stringify({
    version: 1,
    accounts: { global: { region: 'global', email: 'user@example.com', userName: 'Example User', userId: 'uid-1' } },
  }))
  saveConfigForTest(config, configPath)

  const pi = createMockPi()
  const rt = new QoderRuntime({
    config,
    systemHome,
    creditsProbe: async () => usageFixtureText(),
    log: { info() {}, warn() {} },
    onModelsChanged: () => {},
  })
  runtimes.push(rt)

  const configState = { config, configPath }
  const bridge = registerQoderExtension(pi, rt, configState, { sleep: async () => undefined, loginPollIntervalMs: 1 })
  const handle = bridge.handleCommand

  // Provider registered immediately with fallback models.
  assert.ok(pi.providers.length >= 1)
  assert.equal(pi.providers[0].id, 'qoder-intl')
  assert.equal(pi.providers[0].cfg.api, QODER_PI_API)
  assert.equal(pi.providers[0].cfg.apiKey, QODER_PI_PLACEHOLDER_KEY)
  assert.ok(pi.providers[0].cfg.models.length >= FALLBACK_MODELS.length)
  const refreshed = await pi.providers.at(-1).cfg.refreshModels({ allowNetwork: false, signal: new AbortController().signal })
  assert.ok(refreshed.length > 0)

  // status
  let ctx = createMockCtx()
  await handle('status', ctx)
  assert.match(ctx.lastNotification(), /Qoder Intl/)
  assert.match(ctx.lastNotification(), /Site: intl/)
  assert.match(ctx.lastNotification(), /MCP transport: auto/)
  assert.match(ctx.lastNotification(), /user@example\.com/)

  // quota (real credits reader with fake probe + disk cache)
  ctx = createMockCtx()
  await handle('quota --force', ctx)
  assert.match(ctx.lastNotification(), /Pro/)
  assert.match(ctx.lastNotification(), /3140 \/ 3500 credits/)
  assert.match(ctx.lastNotification(), /90% remaining/)
  assert.match(ctx.lastNotification(), /2027-01-31/)
  assert.match(ctx.lastNotification(), /addon/)
  assert.equal(ctx.lastNotification().includes('429'), false)

  // models list / allow / reset
  await handle('models list', ctx)
  assert.match(ctx.lastNotification(), /cmodel/)
  await handle('models allow cmodel kmodel', ctx)
  assert.deepEqual(configState.config.visibleModels, ['cmodel', 'kmodel'])
  assert.deepEqual(loadConfigFile(configPath).config.visibleModels, ['cmodel', 'kmodel'])
  await handle('models reset', ctx)
  assert.deepEqual(configState.config.visibleModels, [])

  // effort / context / mcp / concurrency / rotate
  await handle('effort max', ctx)
  assert.equal(configState.config.defaultEffort, 'max')
  assert.equal(rt.defaultEffort(), 'max')
  await handle('effort nonsense', ctx)
  assert.equal(ctx.notifications.at(-1).type, 'error')

  await handle('context 200k', ctx)
  assert.equal(configState.config.contextWindow, 204_800)
  await handle('context auto', ctx)
  assert.equal(configState.config.contextWindow, 0)

  await handle('mcp stdio', ctx)
  assert.equal(rt.mcpTransport(), 'stdio')
  await handle('mcp invalid', ctx)
  assert.equal(ctx.notifications.at(-1).type, 'error')

  await handle('concurrency 5', ctx)
  assert.equal(rt.maxConcurrentPerAccount(), 5)
  await handle('concurrency 99', ctx)
  assert.equal(rt.maxConcurrentPerAccount(), 5)
  assert.equal(ctx.notifications.at(-1).type, 'error')
  await handle('concurrency off', ctx)
  assert.equal(rt.maxConcurrentPerAccount(), 0)
  assert.equal(configState.config.maxConcurrentPerAccount, 0)
  assert.match(ctx.lastNotification(), /global maxConcurrentRequests limit/)
  await handle('concurrency 2', ctx)
  assert.equal(rt.maxConcurrentPerAccount(), 2)

  await handle('rotate on', ctx)
  assert.equal(rt.rotateOnRateLimit(), true)
  await handle('rotate off', ctx)
  assert.equal(rt.rotateOnRateLimit(), false)

  // Check-in commands stay local until a configured account is explicitly run.
  await handle('checkin-status', ctx)
  assert.match(ctx.lastNotification(), /Auto: off/)
  assert.match(ctx.lastNotification(), /credential=no/)
  await handle('checkin-auto on 11:30', ctx)
  assert.deepEqual(configState.config.checkin, { enabled: true, time: '11:30' })
  assert.deepEqual(loadConfigFile(configPath).config.checkin, { enabled: true, time: '11:30' })
  await handle('checkin-auto 25:99', ctx)
  assert.equal(ctx.notifications.at(-1).type, 'warning')
  assert.deepEqual(configState.config.checkin, { enabled: true, time: '11:30' })
  await handle('checkin', ctx)
  assert.match(ctx.lastNotification(), /auth_required/)
  await handle('checkin-credential default', ctx)
  assert.match(ctx.lastNotification(), /dialog UI/)

  const credentialCtx = createMockCtx()
  credentialCtx.hasUI = true
  credentialCtx.inputQueue.push('Bearer dt-test-private', '', '{"Cosy-MachineId":"example-device"}')
  await handle('checkin-credential default', credentialCtx)
  assert.ok(credentialCtx.notifications.some(n => /no password masking/i.test(n.message)))
  assert.ok(credentialCtx.notifications.every(n => !n.message.includes('dt-test-private') && !n.message.includes('example-device')))
  await handle('checkin-status', credentialCtx)
  assert.match(credentialCtx.lastNotification(), /credential=yes/)
  assert.match(credentialCtx.lastNotification(), /device=no/, 'partial device JSON does not masquerade as complete')
  await handle('checkin-credential default clear', credentialCtx)
  await handle('checkin-status', credentialCtx)
  assert.match(credentialCtx.lastNotification(), /credential=no/)
  await handle('checkin-auto off', ctx)
  assert.equal(configState.config.checkin.enabled, false)

  // accounts lifecycle and socks5h rejection
  await handle('accounts add acc-one Work', ctx)
  assert.equal(configState.config.accounts.some(a => a.id === 'acc-one'), true)

  await handle('accounts proxy acc-one socks5h://127.0.0.1:1080', ctx)
  assert.equal(ctx.notifications.at(-1).type, 'error')
  assert.match(ctx.lastNotification(), /socks5h/)
  assert.equal(configState.config.accounts.find(a => a.id === 'acc-one').env.HTTPS_PROXY, undefined)

  await handle('accounts proxy acc-one http://127.0.0.1:7890', ctx)
  assert.equal(configState.config.accounts.find(a => a.id === 'acc-one').env.HTTPS_PROXY, 'http://127.0.0.1:7890')

  await handle('accounts proxy default socks5h://127.0.0.1:1080', ctx)
  assert.equal(ctx.notifications.at(-1).type, 'error')
  assert.equal(configState.config.systemProfile.env.HTTPS_PROXY, undefined)

  await handle('accounts priority acc-one 3 4', ctx)
  assert.equal(configState.config.accounts[0].priority, 3)
  assert.equal(configState.config.accounts[0].weight, 4)
  await handle('accounts disable acc-one', ctx)
  assert.equal(configState.config.accounts[0].enabled, false)
  await handle('accounts enable acc-one', ctx)
  assert.equal(configState.config.accounts[0].enabled, true)
  await handle('accounts list', ctx)
  assert.match(ctx.lastNotification(), /acc-one/)

  // import-dsh (explicit command only)
  const dshHome = join(home, 'fake-dsh-home')
  mkdirSync(join(dshHome, 'storages', 'qoder-intl-acp', 'accounts', 'dsh-sandbox-1', 'qoder'), { recursive: true })
  await handle(`accounts import-dsh ${dshHome}`, ctx)
  assert.ok(configState.config.accounts.some(a => a.id === 'dsh-sandbox-1'))

  // accounts login (stub runtime login transport to keep command test fast)
  let polls = 0
  rt.beginLogin = async (accountId) => ({ accountId, url: 'https://qoder.com/device/selectAccounts?fake=1', expiresAt: new Date(Date.now() + 60_000).toISOString() })
  rt.pollLogin = async (accountId) => {
    polls += 1
    if (polls < 2) return { accountId, state: 'pending', email: '', status: rt.status() }
    return { accountId, state: 'ok', email: 'user@example.com', status: rt.status() }
  }
  ctx = createMockCtx()
  await handle('login acc-one', ctx)
  assert.ok(ctx.notifications.some(n => n.message.includes('https://qoder.com/device/selectAccounts?fake=1')))
  assert.ok(ctx.notifications.some(n => n.message.includes('user@example.com') && n.message.includes('Signed in')))

  // refresh uses real warmup against fake-qoder and real credits reader
  await handle('refresh', ctx)
  assert.equal(rt.catalog.list().length > 0, true)
  assert.ok(ctx.notifications.some(n => n.message.includes('Refreshed Qoder catalog')))

  // remove account
  await handle('accounts remove acc-one --yes', ctx)
  assert.equal(configState.config.accounts.some(a => a.id === 'acc-one'), false)

  // Footer status: credits cached + account count + queued flag
  await rt.credits({ accountId: 'default', force: true })
  const fctx = createMockCtx('sess-footer')
  await pi.emit('session_start', fctx)
  assert.match(fctx.statuses.get('qoder-intl') ?? '', /qoder-intl/)
  assert.match(fctx.statuses.get('qoder-intl') ?? '', /cr/)
  assert.match(fctx.statuses.get('qoder-intl') ?? '', /2 accts/)
  assert.equal(rt.accounts().some(a => a.email === 'user@example.com'), true)

  // Inject queue-suspected usage state for this session and re-sync via model_select.
  rt.sessionUsage.set('sess-footer', { sessionId: 'sess-footer', model: 'auto', totalCredits: 42.5, queueSuspected: true, updatedAt: new Date().toISOString() })
  await pi.emit('model_select', fctx)
  assert.match(fctx.statuses.get('qoder-intl') ?? '', /queued/)
  assert.match(fctx.statuses.get('qoder-intl') ?? '', /session 42\.5 cr/)
  assert.match(fctx.statuses.get('qoder-intl') ?? '', /90% left/)

  // Switching away to a different provider clears footer status.
  const otherCtx = createMockCtx('sess-other')
  otherCtx.model = { provider: 'openai', id: 'gpt-test' }
  await pi.emit('model_select', otherCtx)
  assert.equal(otherCtx.statuses.get('qoder-intl'), undefined)

  // Command autocomplete and interactive menu.
  const cmdDef = pi.commands.get('qoder')
  assert.ok(cmdDef.getArgumentCompletions('eff').some(item => item.value === 'effort'))
  assert.ok(cmdDef.getArgumentCompletions('effort m').some(item => item.value === 'effort max'))
  assert.equal(cmdDef.getArgumentCompletions('context 2')[0].value, 'context 200k')
  assert.ok(cmdDef.getArgumentCompletions('context 9').some(item => item.value === 'context 900k'))
  assert.ok(cmdDef.getArgumentCompletions('context 5').some(item => item.value === 'context 512k'))
  assert.ok(cmdDef.getArgumentCompletions('checkin-a').some(item => item.value === 'checkin-auto'))
  assert.ok(cmdDef.getArgumentCompletions('checkin-auto o').some(item => item.value === 'checkin-auto on'))
  assert.ok(cmdDef.getArgumentCompletions('concurrency o').some(item => item.value === 'concurrency off'))
  ctx = createMockCtx()
  ctx.hasUI = true
  ctx.selectQueue.push('900k — 900K')
  await handle('context', ctx)
  assert.equal(configState.config.contextWindow, 900 * 1024)
  ctx.selectQueue.push('auto — Auto (1M; Efficient 200K)')
  await handle('context', ctx)
  assert.equal(configState.config.contextWindow, 0)
  ctx.selectQueue.push('effort — Set default reasoning effort (low / medium / high / max)', 'high')
  await handle('', ctx)
  assert.equal(configState.config.defaultEffort, 'high')

  // session_shutdown disposes runtime cleanly.
  await pi.emit('session_shutdown', createMockCtx())
  await assert.rejects(() => rt.ensureReady(), /disposed/)
})

function saveConfigForTest(config, configPath) {
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
}
