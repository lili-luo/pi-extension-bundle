// Comprehensive tests for Pi Coding Agent v1.7.0 extension bridge (`src/pi-bridge.ts` & `src/index.ts`).
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConfig, loadConfigFile } from '../lib/config.js'
import { LlmError } from '../lib/llm-types.js'
import {
  buildPiModels,
  computeRetryDelayMs,
  convertPiContextToGenerateOptions,
  createPiStreamSimple,
  DEVIN_PI_API,
  DEVIN_PI_PLACEHOLDER_KEY,
  mapPiReasoningToEffort,
  MAX_STREAM_RETRIES,
  parseDevinEngineMode,
  registerDevinExtension,
  resolveInlineImage,
  RETRYABLE_STREAM_CODES,
} from '../lib/pi-bridge.js'
import { encodeConnectFrame } from '../lib/proxy/connect.js'
import { finishMessage, messageField, stringField, varintField } from '../lib/proxy/proto.js'
import { DevinRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-devin.mjs')
chmodSync(fake, 0o755)
const runtimes = []

after(async () => {
  for (const runtime of runtimes) await runtime.dispose()
})

function writeKey(home, accountId, key) {
  const path = join(home, 'accounts', accountId, 'data', 'devin', 'credentials.toml')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `windsurf_api_key = "${key}"\n`)
}

const enc = new TextEncoder()
const varint = (v) => {
  const out = []
  v = BigInt.asUintN(64, BigInt(v))
  for (;;) {
    const b = Number(v & 0x7fn)
    v >>= 7n
    if (v === 0n) { out.push(b); return out }
    out.push(b | 0x80)
  }
}
const tag = (f, w) => varint((f << 3) | w)
const fStr = (f, s) => { const b = enc.encode(s); return [...tag(f, 2), ...varint(b.length), ...b] }
const fMsg = (f, body) => [...tag(f, 2), ...varint(body.length), ...body]
const fVar = (f, v) => [...tag(f, 0), ...varint(v)]
const ts = (iso) => fVar(1, Math.floor(Date.parse(iso) / 1000))

const f64F = (f, v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); return [...tag(f, 1), ...b] }

function quotaPayload() {
  const planInfo = [
    ...fStr(2, 'Max'),
    ...fVar(35, 2), // billing_strategy = quota
  ]
  const planStatus = [
    ...fMsg(1, planInfo),
    ...fMsg(2, ts('2026-12-01T00:00:00Z')),
    ...fMsg(3, ts('2027-01-01T00:00:00Z')),
    ...fVar(14, 88), // dailyRemainingPercent
    ...fVar(15, 72), // weeklyRemainingPercent
    ...fVar(16, -1260000), // -$1.26 overage balance
    ...fVar(17, Math.floor(Date.parse('2026-12-09T00:00:00Z') / 1000)),
    ...fVar(18, Math.floor(Date.parse('2026-12-13T00:00:00Z') / 1000)),
  ]
  const userStatus = [...fStr(3, 'tester'), ...fMsg(13, planStatus)]
  return new Uint8Array(fMsg(1, userStatus))
}

function makeRuntime({ config: configExtra = {}, fetchProxy, fetchProto, accountKey } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pi-devin-bridge-'))
  if (accountKey !== undefined) writeKey(home, 'a', accountKey)
  const logs = []
  const config = {
    ...defaultConfig(),
    command: process.execPath,
    home,
    accounts: accountKey !== undefined
      ? [{ id: 'a', displayName: '', enabled: true, visibleModels: [], priority: 1, weight: 1 }]
      : [],
    warmup: false,
    ...configExtra,
  }
  const runtime = new DevinRuntime({
    command: () => process.execPath,
    cwd: () => here,
    env: () => ({ ...process.env, PI_DEVIN_ACP_HOME: home }),
    spawn: (_argv, _cwd, env) => {
      const child = spawn(process.execPath, [fake], {
        cwd: here,
        env: { ...process.env, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', d => {
        const s = d.toString()
        stderr += s
        logs.push(...s.split('\n').filter(Boolean))
      })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))),
        terminate: () => child.kill(),
        stderrTail: () => stderr,
      }
    },
    runCommand: async (argv) => {
      if (argv.includes('--version')) return { code: 0, stdout: 'devin 3000.16.16 (abc)', stderr: '' }
      return { code: 0, stdout: 'Logged in as tester@example.com', stderr: '' }
    },
    resolveImage: resolveInlineImage,
    fetchProto: fetchProto ?? (async () => ({ status: 200, body: quotaPayload() })),
    ...(fetchProxy !== undefined ? { fetchProxy } : {}),
    log: { info: m => logs.push(m), warn: m => logs.push(m) },
    onModelsChanged: () => undefined,
  }, config)
  runtimes.push(runtime)
  return { home, config, runtime, logs }
}

function makeStubRuntime(chunksOrErrorsFn) {
  let calls = 0
  return {
    get calls() { return calls },
    async * stream(reqOptions) {
      calls += 1
      const step = await chunksOrErrorsFn(calls, reqOptions)
      for (const item of step) {
        if (item instanceof Error) throw item
        yield item
      }
    },
  }
}

async function drainStream(eventStream) {
  const events = []
  for await (const ev of eventStream) events.push(ev)
  const result = await eventStream.result()
  return { events, result }
}

test('Pi reasoning level mapping, engine parser, and starter/discovered model projection', async () => {
  assert.equal(mapPiReasoningToEffort(undefined), undefined)
  assert.equal(mapPiReasoningToEffort('off'), 'off')
  assert.equal(mapPiReasoningToEffort('minimal'), 'minimal')
  assert.equal(mapPiReasoningToEffort('low'), 'low')
  assert.equal(mapPiReasoningToEffort('medium'), 'medium')
  assert.equal(mapPiReasoningToEffort('high'), 'high')
  assert.equal(mapPiReasoningToEffort('xhigh'), 'xhigh')
  assert.equal(mapPiReasoningToEffort('max'), 'max')
  assert.equal(mapPiReasoningToEffort('unknown'), undefined)

  assert.equal(parseDevinEngineMode('acp'), 'native')
  assert.equal(parseDevinEngineMode('native'), 'native')
  assert.equal(parseDevinEngineMode('proxy'), 'proxy')
  assert.equal(parseDevinEngineMode('bridge'), undefined)

  // Before discovery, starter fallback models are exposed so `pi --list-models` works cleanly.
  const { runtime } = makeRuntime({ accountKey: 'key-a' })
  const fallback = buildPiModels(runtime)
  assert.ok(fallback.length >= 4)
  assert.equal(fallback[0].api, DEVIN_PI_API)
  assert.deepEqual(fallback[0].input, ['text', 'image'])
  assert.equal(fallback.find(m => m.id === 'claude-opus-5-5')?.contextWindow, 1_000_000)

  // After warmup discovery, live catalog replaces starter fallback with real efforts and windows.
  await runtime.warmup()
  await runtime.thoughtLevelsSettled()
  const discovered = buildPiModels(runtime)
  const opus = discovered.find(m => m.id === 'claude-opus-5-5')
  assert.ok(opus)
  assert.equal(opus.reasoning, true)
  assert.equal(opus.thinkingLevelMap?.xhigh, 'xhigh')
  assert.equal(opus.thinkingLevelMap?.max, 'max')
  assert.equal(opus.thinkingLevelMap?.off, null)
  const glm = discovered.find(m => m.id === 'glm-5-2-1m')
  assert.ok(glm)
  assert.equal(glm.contextWindow, 1_000_000)
  assert.equal(glm.thinkingLevelMap?.off, 'off')
  assert.deepEqual(glm.input, ['text'])
  const kimi = discovered.find(m => m.id === 'kimi-k2-6')
  assert.ok(kimi)
  assert.equal(kimi.reasoning, false)
  assert.deepEqual(kimi.input, ['text', 'image'])
})

test('convertPiContextToGenerateOptions handles TranscriptContext, system updates, tools, images, and cwd', () => {
  const tool = { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }
  const context = {
    messages: [
      { role: 'system', content: 'Base system prompt', timestamp: 1 },
      { role: 'user', content: [{ type: 'text', text: 'Inspect image' }, { type: 'image', data: 'aW1n', mimeType: 'image/png' }], timestamp: 2 },
      { role: 'assistant', provider: 'devin', model: 'swe-2', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'a.ts' } }], timestamp: 3 },
      { role: 'toolResult', toolCallId: 'tc-1', toolName: 'read', content: [{ type: 'text', text: 'OK' }], isError: false, timestamp: 4 },
      { role: 'system', content: 'Update note', toolsAdded: [tool], timestamp: 5 },
      { role: 'user', content: 'Continue', timestamp: 6 },
    ],
  }
  const out = convertPiContextToGenerateOptions(
    { id: 'swe-2', provider: 'devin' },
    context,
    { reasoning: 'xhigh', sessionId: 'sess-1', cwd: '/tmp/workspace' },
  )
  assert.equal(out.provider, 'devin')
  assert.equal(out.model, 'swe-2')
  assert.equal(out.system, 'Base system prompt')
  assert.equal(out.reasoningEffort, 'xhigh')
  assert.equal(out.sessionId, 'sess-1')
  assert.equal(out.cwd, '/tmp/workspace')
  assert.equal(out.tools?.length, 1)
  assert.equal(out.tools?.[0].name, 'read')
  assert.equal(out.messages[0].content[1].data, 'aW1n')
  assert.equal(out.messages[1].content[1].type, 'tool-call')
  assert.equal(out.messages[2].role, 'tool')
})

test('createPiStreamSimple drives ACP native and Connect-RPC proxy modes with balanced events and retry', async () => {
  // 1. Native ACP mode against fake-devin.mjs passing cwd to session/new
  const { runtime: acpRuntime, logs } = makeRuntime({ accountKey: 'key-a' })
  await acpRuntime.warmup()
  const [swe] = buildPiModels(acpRuntime).filter(m => m.id === 'swe-2')
  const acpStream = createPiStreamSimple({
    runtime: acpRuntime,
    getSessionId: () => 'pi-acp-1',
    getCwd: () => '/tmp/pi-project',
    sleep: async () => true,
  })
  const acpRes = await drainStream(acpStream(swe, { messages: [{ role: 'user', content: 'hello acp', timestamp: 1 }] }, { reasoning: 'high' }))
  assert.equal(acpRes.result.stopReason, 'stop')
  assert.match(acpRes.result.content.find(c => c.type === 'text').text, /hello turn 1 from key-a on swe-2-high@high/)
  assert.equal(acpRes.result.content.find(c => c.type === 'thinking')?.thinking, 'thinking about it ')
  assert.ok(logs.some(line => line.includes('session/new') && line.includes('/tmp/pi-project')))

  // 2. Proxy mode with tool-call delta, usage, and inline image
  let seenBody = false
  const { runtime: proxyRuntime } = makeRuntime({
    accountKey: 'key-a',
    config: { engineMode: 'proxy' },
    fetchProxy: async (_url, init) => {
      seenBody = init.body.length > 0 && init.headers.authorization === 'Basic key-a-key-a'
      async function* frames() {
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, 'Let me read that.'),
          ...messageField(6, (into) => {
            into.push(...stringField(1, 'call-1'), ...stringField(2, 'read'), ...stringField(3, '{"path":"README.md"}'))
          }),
          ...varintField(5, 10),
          ...messageField(7, (into) => {
            into.push(...varintField(2, 12), ...varintField(3, 8))
          }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      }
      return { status: 200, stream: frames() }
    },
  })
  const proxyStream = createPiStreamSimple({ runtime: proxyRuntime, getSessionId: () => 'pi-proxy-1', sleep: async () => true })
  const proxyRes = await drainStream(proxyStream(swe, {
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: 'read readme' }, { type: 'image', data: 'aW1n', mimeType: 'image/png' }],
      timestamp: 1,
    }],
    tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
  }))
  assert.equal(seenBody, true)
  assert.equal(proxyRes.result.stopReason, 'toolUse')
  const toolCall = proxyRes.result.content.find(c => c.type === 'toolCall')
  assert.equal(toolCall.name, 'read')
  assert.deepEqual(toolCall.arguments, { path: 'README.md' })
  assert.equal(proxyRes.result.usage.input, 12)
  assert.equal(proxyRes.result.usage.output, 8)

  // 3. Pre-visible retry succeeds on retryable error, and stops immediately after visible text
  const stub = makeStubRuntime(async (attempt) => {
    if (attempt === 1) return [new LlmError('timeout', 'TIMEOUT', { providerRetryAfterMs: 250 })]
    return [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Recovered' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'Recovered' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
  })
  const retried = await drainStream(createPiStreamSimple({ runtime: stub, sleep: async () => true })(swe, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(stub.calls, 2)
  assert.equal(retried.result.stopReason, 'stop')
  assert.equal(retried.result.content[0].text, 'Recovered')

  const stubAfterVisible = makeStubRuntime(async () => [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Partial ' },
    new LlmError('drop', 'TRANSPORT'),
  ])
  const failed = await drainStream(createPiStreamSimple({ runtime: stubAfterVisible, sleep: async () => true })(swe, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(stubAfterVisible.calls, 1)
  assert.equal(failed.result.stopReason, 'error')
  assert.equal(RETRYABLE_STREAM_CODES.size, 4)
  assert.equal(MAX_STREAM_RETRIES, 4)
  assert.equal(computeRetryDelayMs(new Error('x'), 0, () => 0), 2_000)
})

test('registerDevinExtension wires provider, /devin commands, quota, accounts, import-dsh, footer, and shutdown', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'pi-devin-ext-'))
  const configPath = join(tmpRoot, 'devin-acp.json')
  const { config, runtime } = makeRuntime({ accountKey: 'key-a' })
  const configState = { config, configPath }

  const providers = new Map()
  const commands = new Map()
  const listeners = new Map()
  const pi = {
    registerProvider(id, cfg) { providers.set(id, cfg) },
    registerCommand(name, def) { commands.set(name, def) },
    on(event, handler) { listeners.set(event, handler) },
  }

  let refreshes = 0
  const { handleCommand, isSubagentSession } = registerDevinExtension(pi, runtime, configState, {
    onRefreshProvider: () => { refreshes += 1 },
  })

  assert.ok(providers.has('devin'))
  assert.equal(providers.get('devin').apiKey, DEVIN_PI_PLACEHOLDER_KEY)
  const devinCmd = commands.get('devin')
  assert.ok(devinCmd.getArgumentCompletions('mode ').some(c => c.value === 'mode acp'))
  assert.ok(devinCmd.getArgumentCompletions('mode p').some(c => c.value === 'mode proxy'))
  assert.ok(devinCmd.getArgumentCompletions('keepalive 2').some(c => c.value === 'keepalive 2h'))
  assert.ok(devinCmd.getArgumentCompletions('accounts i').some(c => c.value === 'accounts import-dsh'))

  const notices = []
  const statuses = []
  const selectQueue = []
  const confirmQueue = []
  const makeCtx = (overrides = {}) => ({
    cwd: tmpRoot,
    hasUI: true,
    model: { provider: 'devin', id: 'swe-2-1', name: 'SWE-2.1' },
    sessionManager: { getSessionId: () => 'pi-devin-sess' },
    ui: {
      notify(msg, level) { notices.push({ msg, level }) },
      setStatus(key, val) { statuses.push({ key, val }) },
      async select() { return selectQueue.shift() },
      async input() { return undefined },
      async confirm() { return confirmQueue.shift() },
    },
    ...overrides,
  })

  // Footer status & subagent tracking
  await listeners.get('session_start')({}, makeCtx())
  assert.equal(statuses.at(-1).val, 'devin: acp')
  assert.equal(isSubagentSession('pi-devin-sess'), false)
  await listeners.get('session_start')({}, makeCtx({
    sessionManager: { getSessionId: () => 'pi-sub', getHeader: () => ({ parentSession: 'pi-devin-sess' }) },
  }))
  assert.equal(isSubagentSession('pi-sub'), true)
  await listeners.get('model_select')({}, makeCtx({ model: { provider: 'openai', id: 'gpt-5' } }))
  assert.equal(statuses.at(-1).val, undefined)
  await listeners.get('session_tree')({}, makeCtx())
  assert.equal(statuses.at(-1).val, 'devin: acp')

  // /devin mode, keepalive, status, quota, models, refresh
  await handleCommand('mode proxy', makeCtx())
  assert.equal(runtime.engineMode(), 'proxy')
  assert.equal(statuses.at(-1).val, 'devin: proxy')
  assert.equal(loadConfigFile(configPath).config.engineMode, 'proxy')

  assert.equal(defaultConfig().cacheKeepalive, '30m')
  await handleCommand('keepalive 2h', makeCtx())
  assert.equal(runtime.cacheKeepalive(), '2h')
  assert.equal(loadConfigFile(configPath).config.cacheKeepalive, '2h')
  await handleCommand('status', makeCtx())
  assert.match(notices.at(-1).msg, /Engine: Proxy \(GetChatMessage\) \| Keepalive: 2h/)
  selectQueue.push('always — Renew indefinitely while session stays idle')
  await handleCommand('keepalive', makeCtx())
  assert.equal(runtime.cacheKeepalive(), 'always')
  await handleCommand('keepalive invalid', makeCtx())
  assert.equal(notices.at(-1).level, 'error')
  await handleCommand('keepalive 30m', makeCtx())

  await handleCommand('mode acp', makeCtx())
  assert.equal(runtime.engineMode(), 'native')

  await handleCommand('status', makeCtx())
  assert.match(notices.at(-1).msg, /Engine: ACP \(native\)/)

  await handleCommand('quota --force', makeCtx())
  assert.match(notices.at(-1).msg, /Daily remaining: 88%/)
  assert.match(notices.at(-1).msg, /Weekly remaining: 72%/)
  assert.match(notices.at(-1).msg, /On-demand balance: -\$1\.26/)

  await handleCommand('refresh', makeCtx())
  assert.ok(refreshes >= 1)

  await handleCommand('models allow swe-2', makeCtx())
  assert.deepEqual(loadConfigFile(configPath).config.visibleModels, ['swe-2'])
  await handleCommand('models reset', makeCtx())
  assert.deepEqual(loadConfigFile(configPath).config.visibleModels, [])

  // /devin accounts add, apikey, disable, enable, priority, list, import-dsh, remove
  await handleCommand('accounts add work Work', makeCtx({ hasUI: false }))
  assert.ok(runtime.accounts().some(a => a.id === 'work'))
  await handleCommand('accounts apikey work key-work', makeCtx())
  assert.equal(runtime.accounts().find(a => a.id === 'work').signedIn, true)
  await handleCommand('accounts disable work', makeCtx())
  assert.equal(runtime.accounts().find(a => a.id === 'work').enabled, false)
  await handleCommand('accounts enable work', makeCtx())
  assert.equal(runtime.accounts().find(a => a.id === 'work').enabled, true)
  await handleCommand('accounts priority work 2 5', makeCtx())
  assert.equal(runtime.accounts().find(a => a.id === 'work').priority, 2)
  assert.equal(runtime.accounts().find(a => a.id === 'work').weight, 5)
  await handleCommand('accounts list', makeCtx())
  assert.match(notices.at(-1).msg, /work/)

  // import-dsh copies non-system DSH account credentials into Pi home
  const dshFixture = mkdtempSync(join(tmpdir(), 'pi-devin-dsh-'))
  const dshCredPath = join(dshFixture, 'cache', 'devin-acp', 'accounts', 'dsh-acc-1', 'data', 'devin', 'credentials.toml')
  mkdirSync(dirname(dshCredPath), { recursive: true })
  writeFileSync(dshCredPath, 'windsurf_api_key = "key-imported"\n')
  await handleCommand(`accounts import-dsh ${dshFixture}`, makeCtx())
  assert.ok(runtime.accounts().some(a => a.id === 'dsh-acc-1'))
  assert.equal(existsSync(join(config.home, 'accounts', 'dsh-acc-1', 'data', 'devin', 'credentials.toml')), true)

  confirmQueue.push(true)
  await handleCommand('accounts remove work', makeCtx())
  assert.equal(runtime.accounts().some(a => a.id === 'work'), false)

  // Interactive menu check
  selectQueue.push('mode — Switch engine mode (ACP / proxy)', 'proxy — Direct `GetChatMessage` where Pi runs every tool')
  await handleCommand('', makeCtx())
  assert.equal(runtime.engineMode(), 'proxy')

  await listeners.get('session_shutdown')()
  assert.equal(runtime.status().liveSessions, 0)
})

test('proxy turn updates footer countdown and /devin status cache line', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { validateConfig } = await import('../lib/config.js')
  const { encodeConnectFrame } = await import('../lib/proxy/connect.js')
  const { finishMessage, messageField, stringField, varintField } = await import('../lib/proxy/proto.js')
  const { CLI_MODEL_CONFIGS_PATH } = await import('../lib/proxy/request.js')
  const { DevinRuntime } = await import('../lib/runtime.js')
  const { formatCacheCompact, formatStatusReport, registerDevinExtension } = await import('../lib/pi-bridge.js')

  assert.equal(formatCacheCompact(45_000), '45s')
  assert.equal(formatCacheCompact(263_000), '4:23')
  assert.equal(formatCacheCompact(1_680_000), '28m')
  assert.equal(formatCacheCompact(3_600_000), '1h00m')

  const root = mkdtempSync(join(tmpdir(), 'pi-devin-cache-ui-'))
  const home = join(root, 'home')
  const configPath = join(root, 'devin-acp.json')
  mkdirSync(join(home, 'accounts', 'a', 'data', 'devin'), { recursive: true })
  writeFileSync(join(home, 'accounts', 'a', 'data', 'devin', 'credentials.toml'), 'windsurf_api_key = "key-a"\n')

  const configsPayload = finishMessage([
    ...messageField(1, (cfg) => {
      cfg.push(
        ...stringField(22, 'gpt-6-2-astra-medium'),
        ...messageField(23, (info) => { info.push(...stringField(23, 'gpt-6-2-astra')) }),
        ...messageField(35, (traits) => {
          traits.push(...messageField(1, (ka) => { ka.push(...varintField(2, 1680), ...varintField(3, 2)) }))
        }),
      )
    }),
  ])

  const config = validateConfig({
    home,
    engineMode: 'proxy',
    accounts: [{ id: 'a', displayName: 'Primary', enabled: true, visibleModels: [] }],
  })
  const runtime = new DevinRuntime({
    command: () => '/bin/false',
    cwd: () => root,
    env: () => ({}),
    spawn: async () => { throw new Error('unexpected acp spawn') },
    resolveImage: async () => undefined,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
    fetchProto: async (url) => {
      if (url.endsWith(CLI_MODEL_CONFIGS_PATH)) return { status: 200, body: configsPayload }
      return { status: 404, body: undefined }
    },
    fetchProxy: async () => ({
      status: 200,
      stream: (async function* () {
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, 'cached ok'),
          ...messageField(7, (into) => { into.push(...varintField(2, 5), ...varintField(3, 4)) }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      })(),
    }),
  }, config)
  await runtime.refreshAccounts()
  await runtime.refreshModelCacheTtls(true)

  const providers = new Map()
  const commands = new Map()
  const listeners = new Map()
  const statuses = []
  const notices = []
  const pi = {
    registerProvider(id, def) { providers.set(id, def) },
    registerCommand(name, def) { commands.set(name, def) },
    on(event, fn) { listeners.set(event, fn) },
  }
  const makeUiCtx = (sessionId = 'sess-ui-cache') => ({
    cwd: root,
    model: { provider: 'devin', id: 'gpt-6-2-astra' },
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      setStatus(key, val) { statuses.push({ key, val }) },
      notify(msg, level) { notices.push({ msg, level }) },
    },
  })

  try {
    const bridge = registerDevinExtension(pi, runtime, { config, configPath })
    const modelSelect = listeners.get('model_select')
    assert.ok(modelSelect)
    await modelSelect({}, makeUiCtx())
    assert.equal(statuses.at(-1).val, 'devin: proxy')

    const providerDef = providers.get('devin')
    const baseModel = providerDef.models.find(m => m.id === 'gpt-6-2-astra')
    assert.ok(baseModel)
    const stream = providerDef.streamSimple(
      { ...baseModel, provider: 'devin' },
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: Date.now() }] },
    )
    const { result } = await drainStream(stream)
    assert.equal(result.stopReason, 'stop')

    assert.match(statuses.at(-1).val, /^devin: proxy · cache (28m|27m)$/)
    await bridge.handleCommand('status', makeUiCtx())
    assert.match(notices.at(-1).msg, /Prompt cache: (28m|27m) remaining \(server-config\)/)

    const reportExpired = formatStatusReport(runtime.status(), {
      expiresAt: new Date(1_700_000_000_000).toISOString(),
      ttlMs: 300_000,
      updatedAt: new Date(1_699_999_700_000).toISOString(),
      source: 'default',
      model: 'swe-2-1',
    }, 1_700_000_001_000)
    assert.match(reportExpired, /Prompt cache: expired \(default\)/)

    const reportKeepalive = formatStatusReport(runtime.status(), {
      expiresAt: new Date(1_700_000_263_000).toISOString(),
      ttlMs: 300_000,
      updatedAt: new Date(1_699_999_963_000).toISOString(),
      source: 'server-config',
      model: 'swe-2-1',
      keepalive: true,
      pings: 2,
    }, 1_700_000_000_000)
    assert.match(reportKeepalive, /Prompt cache: 4:23 remaining \(server-config\) · keepalive active \(renewed 2x\)/)

    // /devin fusion add, list, disable, enable, remove & status breakdown
    const { loadConfigFile } = await import('../lib/config.js')
    await bridge.handleCommand('fusion add claude-opus-5-5 swe-2-1 "Opus + SWE" --lead-effort=high --max-steps=8 --prompt="Verify edits"', makeUiCtx())
    assert.match(notices.at(-1).msg, /Added Proxy Fusion preset "custom-fusion-opus-swe"/)
    assert.ok(runtime.fusionPresetsList().some(p => p.id === 'custom-fusion-opus-swe'))
    assert.equal(loadConfigFile(configPath).config.fusionPresets[0].maxSidekickSteps, 8)
    assert.equal(loadConfigFile(configPath).config.fusionPresets[0].sidekickPrompt, 'Verify edits')
    assert.ok(providers.get('devin').models.some(m => m.id === 'custom-fusion-opus-swe'))

    await bridge.handleCommand('fusion list', makeUiCtx())
    assert.match(notices.at(-1).msg, /Custom Proxy Fusion presets \(1\):/)

    await bridge.handleCommand('fusion disable custom-fusion-opus-swe', makeUiCtx())
    assert.equal(runtime.fusionPresetsList()[0].enabled, false)
    assert.equal(providers.get('devin').models.some(m => m.id === 'custom-fusion-opus-swe'), false)

    await bridge.handleCommand('fusion enable opus-swe', makeUiCtx())
    assert.equal(runtime.fusionPresetsList()[0].enabled, true)

    const reportWithFusion = formatStatusReport(runtime.status(), null, Date.now(), {
      sessionId: 'sess-ui-cache',
      model: 'custom-fusion-opus-swe',
      mode: 'proxy',
      accountId: 'a',
      inputTokens: 300,
      outputTokens: 80,
      reasoningTokens: 0,
      cacheReadTokens: 1_000,
      totalTokens: 1_380,
      turns: 2,
      updatedAt: new Date().toISOString(),
      fusion: {
        presetId: 'custom-fusion-opus-swe',
        presetName: 'Opus + SWE',
        leadModel: 'claude-opus-5-5',
        sidekickModel: 'swe-2-1',
        leadInputTokens: 200,
        leadOutputTokens: 50,
        leadCacheReadTokens: 600,
        leadTurns: 1,
        sidekickInputTokens: 100,
        sidekickOutputTokens: 30,
        sidekickCacheReadTokens: 400,
        sidekickTurns: 1,
      },
    })
    assert.match(reportWithFusion, /Fusion presets: 1 enabled \/ 1 configured/)
    assert.match(reportWithFusion, /Fusion usage \(Opus \+ SWE\): Lead claude-opus-5-5=850 tok \(1x\) \| Sidekick swe-2-1=530 tok \(1x\)/)

    await bridge.handleCommand('fusion remove custom-fusion-opus-swe', makeUiCtx())
    assert.equal(runtime.fusionPresetsList().length, 0)

    await listeners.get('session_shutdown')()
  } finally {
    await runtime.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
