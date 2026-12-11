// Comprehensive tests for Pi Coding Agent v1.7.0 extension bridge (`src/pi-bridge.ts` & `src/index.ts`).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LlmError } from '../lib/llm-types.js'
import { defaultConfig, loadConfigFile } from '../lib/config.js'
import { AntigravityRuntime } from '../lib/runtime.js'
import {
  ANTIGRAVITY_PI_API,
  ANTIGRAVITY_PI_BASE_URL,
  ANTIGRAVITY_PI_PLACEHOLDER_KEY,
  buildPiModels,
  computeRetryDelayMs,
  convertPiContextToGenerateOptions,
  createPiStreamSimple,
  mapPiReasoningToEffort,
  MAX_STREAM_RETRIES,
  parseCloakToggle,
  parseContextTokens,
  parseDegradeLevel,
  parseQuotaSwitchThreshold,
  registerAntigravityExtension,
  resolveInlineImage,
  RETRYABLE_STREAM_CODES,
} from '../lib/pi-bridge.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-agy.mjs')
chmodSync(fake, 0o755)
const runtimes = []

after(async () => {
  for (const runtime of runtimes) await runtime.dispose()
})

function makeRuntime({ config: configExtra = {}, plan, env: envExtra = {}, patchScriptText } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pi-agy-bridge-'))
  const log = join(home, 'prompts.jsonl')
  const patchScript = patchScriptText !== undefined ? join(home, 'agy-patch.py') : join(home, 'missing.py')
  if (patchScriptText !== undefined) writeFileSync(patchScript, patchScriptText)

  const config = {
    ...defaultConfig(),
    command: fake,
    home,
    accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
    autoPatch: false,
    patchScript,
    warmup: false,
    ...configExtra,
  }
  const runtime = new AntigravityRuntime({
    config,
    spawnAcp: (argv, cwd, env) => {
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], {
        cwd,
        env: {
          ...process.env,
          ...env,
          FAKE_AGY_LOG: log,
          ...(plan === undefined ? {} : { FAKE_AGY_PLAN: JSON.stringify(plan) }),
          ...envExtra,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
        terminate: () => child.kill(),
        stderrTail: () => stderr,
      }
    },
    runCommand: async (argv) => {
      if (argv.includes('--version')) return { code: 0, stdout: 'fake-agy 1.6.0', stderr: '' }
      if (argv.some(a => a.includes('agy-patch.py'))) {
        return { code: 0, stdout: 'All gates already unlocked\n', stderr: '' }
      }
      if (argv.includes('/usage')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            command: {
              data: {
                planName: 'Google AI Ultra',
                groups: [{ label: 'Gemini', remainingFraction: 0.9, resetTime: '2026-12-10T00:00:00Z' }],
              },
            },
          }),
          stderr: '',
        }
      }
      return { code: 0, stdout: '{}', stderr: '' }
    },
    readImage: resolveInlineImage,
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
    autoRefreshOnBoot: false,
  })
  runtimes.push(runtime)
  const prompts = () => existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : []
  return { home, config, runtime, prompts }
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

test('Pi reasoning level mapping, model projection, and parser utilities match Pi v1.7.0 conventions', () => {
  assert.equal(mapPiReasoningToEffort(undefined), undefined)
  assert.equal(mapPiReasoningToEffort('off'), 'low')
  assert.equal(mapPiReasoningToEffort('minimal'), 'low')
  assert.equal(mapPiReasoningToEffort('low'), 'low')
  assert.equal(mapPiReasoningToEffort('medium'), 'medium')
  assert.equal(mapPiReasoningToEffort('high'), 'high')
  assert.equal(mapPiReasoningToEffort('xhigh'), 'xhigh')
  assert.equal(mapPiReasoningToEffort('max'), 'max')

  assert.equal(parseCloakToggle('on'), true)
  assert.equal(parseCloakToggle('true'), true)
  assert.equal(parseCloakToggle('1'), true)
  assert.equal(parseCloakToggle('yes'), true)
  assert.equal(parseCloakToggle('OFF'), false)
  assert.equal(parseCloakToggle('false'), false)
  assert.equal(parseCloakToggle('0'), false)
  assert.equal(parseCloakToggle('no'), false)
  assert.equal(parseCloakToggle('maybe'), undefined)

  assert.equal(parseDegradeLevel('off'), 'observe')
  assert.equal(parseDegradeLevel('warn'), 'observe')
  assert.equal(parseDegradeLevel('truncation'), 'truncation')
  assert.equal(parseDegradeLevel('strict'), 'legacy')
  assert.equal(parseDegradeLevel('invalid'), undefined)

  assert.equal(parseContextTokens('0'), 0)
  assert.equal(parseContextTokens('auto'), 0)
  assert.equal(parseContextTokens('256k'), 262_144)
  assert.equal(parseContextTokens('1m'), 1_048_576)
  assert.equal(parseContextTokens('1048576'), 1_048_576)
  assert.equal(parseContextTokens('-5'), undefined)
  assert.equal(parseContextTokens('2000000'), undefined)

  assert.equal(parseQuotaSwitchThreshold('5'), 5)
  assert.equal(parseQuotaSwitchThreshold('10%'), 10)
  assert.equal(parseQuotaSwitchThreshold('0'), 0)
  assert.equal(parseQuotaSwitchThreshold('off'), 0)
  assert.equal(parseQuotaSwitchThreshold('exhausted'), 0)
  assert.equal(parseQuotaSwitchThreshold('50'), 50)
  assert.equal(parseQuotaSwitchThreshold('51'), undefined)
  assert.equal(parseQuotaSwitchThreshold('-1'), undefined)
  assert.equal(parseQuotaSwitchThreshold('abc'), undefined)

  const { runtime } = makeRuntime({ config: { modelDisplayNames: { 'gemini-4-hydrogen': 'Hydrogen Custom' } } })
  const models = buildPiModels(runtime)
  assert.deepEqual(models.map(m => m.id), [
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'gemini-4-carbon',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ])
  const hydrogen = models.find(m => m.id === 'gemini-4-hydrogen')
  assert.equal(hydrogen.type, 'chat')
  assert.equal(hydrogen.name, 'Hydrogen Custom')
  assert.equal(hydrogen.api, ANTIGRAVITY_PI_API)
  assert.equal(hydrogen.baseUrl, ANTIGRAVITY_PI_BASE_URL)
  assert.equal(hydrogen.reasoning, true)
  assert.deepEqual(hydrogen.input, ['text', 'image'])
  assert.deepEqual(hydrogen.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
  })

  const carbon = models.find(m => m.id === 'gemini-4-carbon')
  assert.equal(carbon.name, 'Gemini 4 Carbon')
  assert.equal(carbon.reasoning, true)
  assert.deepEqual(carbon.thinkingLevelMap, { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high' })

  const opus = models.find(m => m.id === 'claude-opus-5-5')
  assert.equal(opus.name, 'Claude Opus 5.5')
  assert.equal(opus.reasoning, true)
  assert.deepEqual(opus.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    max: 'max',
  })

  runtime.catalog.observe([{
    id: 'model',
    category: 'model',
    options: [
      { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ],
  }])
  const gptOss = buildPiModels(runtime).find(m => m.id === 'gpt-oss-120b-medium')
  assert.equal(gptOss.reasoning, false)
  assert.equal(gptOss.thinkingLevelMap, undefined)
})

test('convertPiContextToGenerateOptions handles TranscriptContext, tool deltas, images, signatures, and prefix-stable IDs', () => {
  const model = { id: 'gemini-4-argon', provider: 'antigravity' }
  const readTool = { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
  const bashTool = { name: 'bash', description: 'Run bash', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }

  const sysMsg = {
    role: 'system',
    content: 'You are a helpful Pi coding assistant.',
    toolsAdded: [readTool],
    timestamp: 100,
  }
  const user1 = {
    role: 'user',
    content: [
      { type: 'text', text: 'Inspect this image' },
      { type: 'image', data: 'aW1n', mimeType: 'image/png' },
    ],
    timestamp: 101,
  }
  const opts1 = convertPiContextToGenerateOptions(model, { messages: [sysMsg, user1] }, {
    reasoning: 'xhigh',
    fallbackSessionId: 'pi-sess-1',
    cwd: '/workspace/app',
  })
  assert.equal(opts1.system, 'You are a helpful Pi coding assistant.')
  assert.equal(opts1.reasoningEffort, 'xhigh')
  assert.equal(opts1.sessionId, 'pi-sess-1')
  assert.equal(opts1.cwd, '/workspace/app')
  assert.deepEqual(opts1.tools.map(t => t.name), ['read'])
  assert.equal(opts1.messages.length, 1)
  assert.equal(opts1.messages[0].role, 'user')
  assert.equal(opts1.messages[0].content[1].type, 'image')
  assert.equal(opts1.messages[0].content[1].data, 'aW1n')
  assert.equal(opts1.messages[0].content[1].mimeType, 'image/png')

  // Turn 2 appends assistant + mid-transcript system update + toolResult + user 2: prefix message id for user1 stays identical!
  const assistant1 = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'Checking path', thinkingSignature: 'tsig-1' },
      { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'a.txt' }, thoughtSignature: 'gsig-1' },
    ],
    api: ANTIGRAVITY_PI_API,
    provider: 'antigravity',
    model: 'gemini-4-argon',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'toolUse',
    timestamp: 102,
  }
  const toolRes1 = {
    role: 'toolResult',
    toolCallId: 'tc-1',
    toolName: 'read',
    content: [{ type: 'text', text: 'file body' }],
    isError: false,
    timestamp: 103,
  }
  const midSys = {
    role: 'system',
    content: 'New workspace constraint.',
    sections: { reminder: 'Remember tests.' },
    toolsAdded: [bashTool],
    timestamp: 104,
  }
  const opts2 = convertPiContextToGenerateOptions(model, { messages: [sysMsg, user1, assistant1, toolRes1, midSys] }, {
    sessionId: 'explicit-sess',
  })
  assert.equal(opts2.sessionId, 'explicit-sess')
  assert.equal(opts2.messages[0].id, opts1.messages[0].id, 'user1 id stays deterministic across turns')
  assert.equal(opts2.messages[1].content[0].signature, 'tsig-1')
  assert.equal(opts2.messages[1].content[1].thoughtSignature, 'gsig-1')
  assert.equal(opts2.messages[1].content[1].arguments, '{"path":"a.txt"}')
  assert.equal(opts2.messages[3].role, 'system')
  assert.equal(opts2.messages[3].source.kind, 'system-update')
  assert.match(opts2.messages[3].content[0].text, /New workspace constraint\./)
  assert.match(opts2.messages[3].content[0].text, /Remember tests\./)
  assert.deepEqual(opts2.tools.map(t => t.name), ['read', 'bash'])

  // Raw Context (un-normalized `{ systemPrompt, tools, messages }`) is also supported cleanly.
  const rawOpts = convertPiContextToGenerateOptions(model, {
    systemPrompt: 'Raw prompt.',
    tools: [readTool],
    messages: [user1],
  })
  assert.equal(rawOpts.system, 'Raw prompt.')
  assert.deepEqual(rawOpts.tools.map(t => t.name), ['read'])
})

test('createPiStreamSimple emits strictly balanced AssistantMessageEventStream events with toolCall JSON args & cost', async () => {
  const { runtime } = makeRuntime()
  const [model] = buildPiModels(runtime)
  model.cost = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 }

  const stub = makeStubRuntime(async () => [
    { type: 'block-start', blockType: 'reasoning' },
    { type: 'reasoning-delta', text: 'Plan: ' },
    { type: 'reasoning-delta', text: 'run bash.' },
    { type: 'block-end', block: { type: 'reasoning', text: 'Plan: run bash.', signature: 'sig-r' } },
    { type: 'block-start', blockType: 'text' },
    { type: 'text-delta', text: 'Executing ' },
    { type: 'text-delta', text: 'command.' },
    { type: 'block-end', block: { type: 'text', text: 'Executing command.' } },
    { type: 'block-start', blockType: 'tool-call' },
    { type: 'tool-call-delta', id: 'call_1', name: 'bash', argumentsDelta: '{"command":"' },
    { type: 'tool-call-delta', id: 'call_1', name: 'bash', argumentsDelta: 'ls"}' },
    { type: 'block-end', block: { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"command":"ls"}', thoughtSignature: 'sig-t' } },
    { type: 'usage', usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, totalTokens: 3500 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])

  const streamSimple = createPiStreamSimple({ runtime: stub })
  const { events, result } = await drainStream(streamSimple(model, {
    messages: [{ role: 'user', content: 'run ls', timestamp: 1 }],
  }))

  const types = events.map(e => e.type)
  assert.deepEqual(types, [
    'start',
    'thinking_start', 'thinking_delta', 'thinking_delta', 'thinking_end',
    'text_start', 'text_delta', 'text_delta', 'text_end',
    'toolcall_start', 'toolcall_delta', 'toolcall_delta', 'toolcall_end',
    'done',
  ])
  assert.equal(result.stopReason, 'toolUse')
  assert.equal(result.content[0].thinkingSignature, 'sig-r')
  assert.equal(result.content[1].text, 'Executing command.')
  assert.equal(result.content[2].name, 'bash')
  assert.deepEqual(result.content[2].arguments, { command: 'ls' })
  assert.equal(result.content[2].thoughtSignature, 'sig-t')
  assert.equal(result.usage.totalTokens, 3500)
  assert.ok(result.usage.cost.total > 0)
})

test('createPiStreamSimple retries DEGRADED_ROUTE and retryable errors before visible output, and skips retry after visible text', async () => {
  const model = { id: 'gemini-4-argon', provider: 'antigravity', api: ANTIGRAVITY_PI_API, baseUrl: ANTIGRAVITY_PI_BASE_URL, reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 256_000, maxTokens: 65_536 }
  const sleeps = []

  // Case 1: DEGRADED_ROUTE after reasoning (no visible text) closes thinking block and succeeds on attempt 3 with single start.
  const stub1 = makeStubRuntime(async (attempt) => {
    if (attempt === 1) {
      return [
        { type: 'block-start', blockType: 'reasoning' },
        { type: 'reasoning-delta', text: 'shallow' },
        new LlmError('degraded after thought', 'DEGRADED_ROUTE', { providerRetryAfterMs: 1_000 }),
      ]
    }
    if (attempt === 2) {
      return [new LlmError('429 rate limited', 'RATE_LIMIT')]
    }
    return [
      { type: 'block-start', blockType: 'text' },
      { type: 'text-delta', text: 'Clean answer.' },
      { type: 'block-end', block: { type: 'text', text: 'Clean answer.' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
  })
  const streamRetry = createPiStreamSimple({
    runtime: stub1,
    sleep: async (ms) => { sleeps.push(ms); return true },
    random: () => 0.5,
  })
  const res1 = await drainStream(streamRetry(model, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(stub1.calls, 3)
  assert.deepEqual(sleeps, [1_000, 4_000])
  assert.equal(res1.events.filter(e => e.type === 'start').length, 1, 'start emitted once across retries')
  assert.equal(res1.events.filter(e => e.type === 'thinking_end').length, 1, 'open thinking block closed before retry')
  assert.equal(res1.result.stopReason, 'stop')
  assert.equal(res1.result.content.at(-1).text, 'Clean answer.')

  // Case 2: failure AFTER visible text must NOT retry.
  const stub2 = makeStubRuntime(async () => [
    { type: 'block-start', blockType: 'text' },
    { type: 'text-delta', text: 'partial visible' },
    new LlmError('mid-stream transport drop', 'TRANSPORT'),
  ])
  const streamNoRetry = createPiStreamSimple({ runtime: stub2, sleep: async () => true })
  const res2 = await drainStream(streamNoRetry(model, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(stub2.calls, 1)
  assert.equal(res2.result.stopReason, 'error')
  assert.match(res2.result.errorMessage, /mid-stream transport drop/)

  // Case 3: exhausting MAX_STREAM_RETRIES = 4 (5 total attempts) surfaces error.
  const stub3 = makeStubRuntime(async () => [new LlmError('still failing', 'DEGRADED_ROUTE')])
  const streamExhaust = createPiStreamSimple({ runtime: stub3, sleep: async () => true })
  const res3 = await drainStream(streamExhaust(model, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }))
  assert.equal(stub3.calls, MAX_STREAM_RETRIES + 1)
  assert.equal(res3.result.stopReason, 'error')
  assert.match(res3.result.errorMessage, /still failing/)

  // Case 4: AbortSignal cancels retry backoff cleanly as aborted.
  const ac = new AbortController()
  const stub4 = makeStubRuntime(async () => [new LlmError('transient', 'TIMEOUT')])
  const streamAbort = createPiStreamSimple({
    runtime: stub4,
    sleep: async () => { ac.abort(); return false },
  })
  const res4 = await drainStream(streamAbort(model, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }, { signal: ac.signal }))
  assert.equal(res4.result.stopReason, 'aborted')

  // Verify computeRetryDelayMs bounds and retryable code set.
  assert.equal(RETRYABLE_STREAM_CODES.size, 6)
  assert.equal(computeRetryDelayMs(new Error('x'), 0, () => 0), 2_000)
  assert.equal(computeRetryDelayMs(new Error('x'), 1, () => 0), 3_400)
  assert.equal(computeRetryDelayMs(new Error('x'), 5, () => 1), 15_000)
})

test('end-to-end Pi adapter executes tool calls, images, and in-stream DEGRADED_ROUTE reroll against fake-agy', { timeout: 60_000 }, async () => {
  const DEGRADED_NO_THOUGHT = { cwmEstTokens: 32_736, inputTokens: 3_437, cachedReadTokens: 18_432, outputTokens: 276, thoughtTokens: 0, textOutTokens: 276, ttftSeconds: 2.06, streamSeconds: 1.16 }
  const HEALTHY_TOOL = { cwmEstTokens: 32_500, inputTokens: 4_110, cachedReadTokens: 21_453, outputTokens: 180, thoughtTokens: 920, textOutTokens: 40, ttftSeconds: 11.2, streamSeconds: 1.1 }
  const HEALTHY_TEXT = { cwmEstTokens: 385_000, inputTokens: 4_999, cachedReadTokens: 380_062, outputTokens: 420, thoughtTokens: 1_102, textOutTokens: 318, ttftSeconds: 13.4, streamSeconds: 6.2 }

  const { runtime, prompts } = makeRuntime({
    config: { degradeAction: 'legacy', engineMode: 'bridge' },
    env: { FAKE_AGY_EXTRA_MODELS: 'gemini-4-hydrogen', FAKE_AGY_EFFORTS: 'low,medium,high,xhigh' },
    plan: [
      { gen: DEGRADED_NO_THOUGHT, text: 'Shallow answer must not reach Pi' },
      {
        gen: HEALTHY_TOOL,
        thought: 'Thinking properly.',
        tool: { name: 'bash', args: { command: 'pwd' } },
        text: '',
        afterTool: { gen: HEALTHY_TEXT, thought: 'Final check.', text: 'FINAL_PI_ANSWER' },
      },
    ],
  })
  const [hydrogen] = buildPiModels(runtime).filter(m => m.id === 'gemini-4-hydrogen')
  const streamSimple = createPiStreamSimple({
    runtime,
    getSessionId: () => 'pi-e2e-1',
    sleep: async () => true,
  })
  const bashTool = { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }
  const sysMsg = { role: 'system', content: 'You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.', toolsAdded: [bashTool], timestamp: 1 }
  const userMsg = {
    role: 'user',
    content: [
      { type: 'text', text: 'Run pwd and report' },
      { type: 'image', data: 'aW1n', mimeType: 'image/png' },
    ],
    timestamp: 2,
  }

  // Step 1: DEGRADED_ROUTE triggers automatic in-stream reroll -> returns toolUse from attempt 2 without leaking Shallow answer!
  const step1 = await drainStream(streamSimple(hydrogen, { messages: [sysMsg, userMsg] }))
  assert.equal(step1.result.stopReason, 'toolUse')
  assert.equal(step1.result.content.filter(c => c.type === 'text').length, 0)
  const tc = step1.result.content.find(c => c.type === 'toolCall')
  assert.equal(tc.name, 'bash')
  assert.deepEqual(tc.arguments, { command: 'pwd' })
  assert.equal(prompts()[0].images, 1, 'inline image reached ACP prompt')
  assert.doesNotMatch(prompts()[0].system, /running inside pi, a coding agent harness/)

  // Step 2: deliver toolResult back through Pi TranscriptContext -> final stop answer!
  const toolResultMsg = {
    role: 'toolResult',
    toolCallId: tc.id,
    toolName: 'bash',
    content: [{ type: 'text', text: '/workspace/pi-app' }],
    isError: false,
    timestamp: 3,
  }
  const step2 = await drainStream(streamSimple(hydrogen, { messages: [sysMsg, userMsg, step1.result, toolResultMsg] }))
  assert.equal(step2.result.stopReason, 'stop')
  assert.equal(step2.result.content.find(c => c.type === 'text').text, 'FINAL_PI_ANSWER')
})

test('registerAntigravityExtension wires provider, /agy commands & TUI menus, footer status, import-dsh, and shutdown', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'pi-agy-ext-'))
  const configPath = join(tmpRoot, 'antigravity-acp.json')
  const { config, runtime } = makeRuntime({
    config: { accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }] },
    patchScriptText: '# fake patch\n',
  })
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
  const { handleCommand, isSubagentSession } = registerAntigravityExtension(pi, runtime, configState, {
    onRefreshProvider: () => { refreshes++ },
  })

  assert.ok(providers.has('antigravity'))
  assert.equal(providers.get('antigravity').apiKey, ANTIGRAVITY_PI_PLACEHOLDER_KEY)
  assert.ok(commands.has('agy'))
  const agyCmd = commands.get('agy')
  assert.ok(agyCmd.getArgumentCompletions('mode ').some(c => c.value === 'mode native'))
  assert.ok(agyCmd.getArgumentCompletions('cloak ').some(c => c.value === 'cloak off'))
  assert.ok(agyCmd.getArgumentCompletions('quota-source ').some(c => c.value === 'quota-source cloudcode'))
  assert.ok(agyCmd.getArgumentCompletions('quota-rotate ').some(c => c.value === 'quota-rotate 10'))
  assert.ok(agyCmd.getArgumentCompletions('effort x').some(c => c.value === 'effort xhigh'))
  assert.ok(agyCmd.getArgumentCompletions('effort m').some(c => c.value === 'effort max'))
  assert.ok(agyCmd.getArgumentCompletions('accounts i').some(c => c.value === 'accounts import-dsh'))

  const notices = []
  const statuses = []
  const selectQueue = []
  const inputQueue = []
  const confirmQueue = []
  const makeCtx = (overrides = {}) => ({
    cwd: tmpRoot,
    hasUI: true,
    model: { provider: 'antigravity', id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    sessionManager: { getSessionId: () => 'pi-ui-sess' },
    ui: {
      notify(msg, level) { notices.push({ msg, level }) },
      setStatus(key, val) { statuses.push({ key, val }) },
      async select() { return selectQueue.shift() },
      async input() { return inputQueue.shift() },
      async confirm() { return confirmQueue.shift() },
    },
    ...overrides,
  })

  // Footer status lifecycle hooks & subagent detection
  await listeners.get('session_start')({}, makeCtx())
  assert.match(statuses.at(-1).val, /agy: native · high/)
  assert.equal(isSubagentSession('pi-ui-sess'), false)
  await listeners.get('session_start')({}, makeCtx({
    sessionManager: { getSessionId: () => 'pi-sub-sess', getHeader: () => ({ parentSession: 'pi-ui-sess' }) },
  }))
  assert.equal(isSubagentSession('pi-sub-sess'), true)
  await listeners.get('model_select')({}, makeCtx({ model: { provider: 'openai', id: 'gpt-5' } }))
  assert.equal(statuses.at(-1).val, undefined)
  await listeners.get('session_tree')({}, makeCtx())
  assert.ok(statuses.at(-1).val !== undefined)

  // /agy subcommands + disk persistence
  await handleCommand('mode bridge', makeCtx())
  await handleCommand('cloak off', makeCtx())
  await handleCommand('quota-source cloudcode', makeCtx())
  await handleCommand('quota-rotate 10%', makeCtx())
  await handleCommand('effort xhigh', makeCtx())
  await handleCommand('context 512k', makeCtx())
  await handleCommand('degrade strict', makeCtx())
  await handleCommand('status', makeCtx())
  assert.match(notices.at(-1).msg, /Mode:\s+bridge\s+\|\s+Cloak:\s+off\s+\|\s+Quota:\s+cloudcode\s+\|\s+Default effort:\s+xhigh.*Rotate:\s+≤10%/)
  await handleCommand('quota', makeCtx())
  assert.match(notices.at(-1).msg, /Quota \[default\]/)
  await handleCommand('patch', makeCtx())
  assert.match(notices.at(-1).msg, /unlocked/i)
  await handleCommand('refresh', makeCtx())
  assert.ok(refreshes >= 3)

  const saved = loadConfigFile(configPath).config
  assert.equal(saved.engineMode, 'bridge')
  assert.equal(saved.promptCloak, false)
  assert.equal(saved.quotaSource, 'cloudcode')
  assert.equal(saved.quotaSwitchThreshold, 10)
  assert.equal(saved.defaultEffort, 'xhigh')
  assert.equal(saved.contextWindow, 524_288)
  assert.equal(saved.degradeAction, 'legacy')

  // Interactive `/agy` root menu -> cloak, quota-source, mode
  selectQueue.push('cloak — Toggle bridge prompt cloaking (on / off)', 'on')
  await handleCommand('', makeCtx())
  assert.equal(runtime.promptCloak(), true)

  selectQueue.push('quota-source — Switch quota source (cli / cloudcode)', 'cli')
  await handleCommand('', makeCtx())
  assert.equal(runtime.quotaSource(), 'cli')

  selectQueue.push('quota-rotate — Set proactive quota rotation threshold (5% / 10% / 20% / off)', '0 — Exhausted only (0% / quota error)')
  await handleCommand('', makeCtx())
  assert.equal(runtime.quotaSwitchThreshold(), 0)
  await handleCommand('quota-rotate 5', makeCtx())
  assert.equal(runtime.quotaSwitchThreshold(), 5)

  selectQueue.push('mode — Switch engine mode (native / bridge)', 'native')
  await handleCommand('', makeCtx())
  assert.equal(runtime.engineMode(), 'native')

  await handleCommand('accounts add work Work', makeCtx({ hasUI: false }))
  assert.ok(runtime.accounts().some(a => a.id === 'work'))
  await handleCommand('accounts proxy work http://127.0.0.1:7890', makeCtx())
  assert.equal(runtime.accounts().find(a => a.id === 'work').env.HTTPS_PROXY, 'http://127.0.0.1:7890')
  await handleCommand('accounts disable work', makeCtx())
  assert.equal(runtime.accounts().find(a => a.id === 'work').enabled, false)
  await handleCommand('accounts enable work', makeCtx())
  assert.equal(runtime.accounts().find(a => a.id === 'work').enabled, true)
  await handleCommand('accounts priority work 2 5', makeCtx())
  assert.equal(runtime.accounts().find(a => a.id === 'work').priority, 2)
  assert.equal(runtime.accounts().find(a => a.id === 'work').weight, 5)
  await handleCommand('accounts list', makeCtx())
  assert.match(notices.at(-1).msg, /work/)

  // /agy accounts import-dsh against temp DSH_HOME fixture (both storages/ and legacy cache/)
  const dshFixture = mkdtempSync(join(tmpdir(), 'pi-agy-cmd-dsh-'))
  mkdirSync(join(dshFixture, 'storages', 'antigravity-acp', 'accounts', 'imported-storage', 'home'), { recursive: true })
  mkdirSync(join(dshFixture, 'cache', 'antigravity-acp', 'accounts', 'imported-1', 'home'), { recursive: true })
  const prevDsh = process.env.DSH_HOME
  process.env.DSH_HOME = dshFixture
  try {
    await handleCommand('accounts import-dsh', makeCtx())
  } finally {
    if (prevDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDsh
  }
  assert.ok(runtime.accounts().some(a => a.id === 'imported-storage'))
  assert.ok(runtime.accounts().some(a => a.id === 'imported-1'))

  confirmQueue.push(true)
  await handleCommand('accounts remove work', makeCtx())
  assert.equal(runtime.accounts().some(a => a.id === 'work'), false)

  // refreshModels network & cached path
  const cachedModels = await providers.get('antigravity').refreshModels({ allowNetwork: false, signal: new AbortController().signal })
  assert.ok(cachedModels.length >= 5 && cachedModels.some(m => m.id === 'claude-opus-5-5'))

  // Shutdown cleanup
  await listeners.get('session_shutdown')()
  assert.equal(runtime.status().liveSessions, 0)
})
