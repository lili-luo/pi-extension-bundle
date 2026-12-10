import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { defaultConfig, getDumateConfigPath, getDumateSessionPath, saveConfigFile } from '../lib/config.js'
import {
  buildPiModels,
  createPiStreamSimple,
  DUMATE_PI_API,
  formatFooterStatus,
  registerDumateExtension,
} from '../lib/pi-bridge.js'
import { DumateRuntime } from '../lib/runtime.js'

function sseResponse(events, headers = {}) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(ev))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      ...headers,
    },
  })
}

function makeMockPi() {
  const providers = new Map()
  const commands = new Map()
  const handlers = new Map()
  return {
    providers,
    commands,
    handlers,
    pi: {
      registerProvider(name, config) {
        providers.set(name, config)
      },
      registerCommand(name, spec) {
        commands.set(name, spec)
      },
      on(event, fn) {
        const list = handlers.get(event) ?? []
        list.push(fn)
        handlers.set(event, list)
      },
    },
  }
}

function makeCommandCtx(provider = 'dumate', hasUI = false) {
  const notices = []
  const statuses = new Map()
  return {
    notices,
    statuses,
    ctx: {
      hasUI,
      model: provider ? { provider, id: 'dm-auto-model/text.L0' } : undefined,
      ui: {
        notify(msg, type = 'info') {
          notices.push({ msg, type })
        },
        setStatus(key, text) {
          if (text === undefined) statuses.delete(key)
          else statuses.set(key, text)
        },
        async select() { return undefined },
        async confirm() { return true },
        async input() { return undefined },
      },
    },
  }
}

test('streamSimple handles parallel tool calls, cumulative streaming JSON, hooks, and tool-result images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-dumate-stream-'))
  try {
    const capturedBodies = []
    let seenPayloadHook = false
    let seenResponseHook = null
    let providerEvents = 0

    const rt = new DumateRuntime(
      { ...defaultConfig(), userDataDir: join(dir, 'missing') },
      {
        homeDir: dir,
        fetchGatewayToken: async () => ({
          token: 'test-bearer',
          expiresAt: Date.now() + 3600_000,
          accountName: '测试账号',
          source: 'browser',
        }),
        fetchImpl: async (_url, init) => {
          capturedBodies.push(JSON.parse(String(init.body)))
          return sseResponse(
            [
              'data: {"choices":[{"delta":{"reasoning_content":"先分析"}}]}\n\n',
              'data: {"choices":[{"delta":{"content":"好的，同时查两处"}}]}\n\n',
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{\\"file\\":"}},{"index":1,"id":"c2","function":{"name":"ls","arguments":"{\\"dir\\":"}}]}}]}\n\n',
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}},{"index":1,"function":{"arguments":"\\"src\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":120,"completion_tokens":45,"prompt_tokens_details":{"cached_tokens":20},"completion_tokens_details":{"reasoning_tokens":10}}}\n\n',
              'data: [DONE]\n\n',
            ],
            {
              'x-dumate-gw-realmodel': 'deepseek-v4.1-flash-low-latency-1017',
              'x-dumate-gw-realmodel-displayname': 'DeepSeek-V4.1 Flash',
            },
          )
        },
      },
    )

    const streamSimple = createPiStreamSimple({ runtime: rt, maxRetries: 0 })
    const model = {
      id: 'dm-auto-model/text.L0',
      name: 'DeepSeek-V4.1 Flash · 自动 L0',
      api: DUMATE_PI_API,
      provider: 'dumate',
      baseUrl: 'https://dumate-svc.baidu.com/gateway/apis/v1',
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 384_000,
    }
    const transcript = {
      messages: [
        { role: 'system', content: '你是助手', tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object' } }], timestamp: 1 },
        { role: 'user', content: [{ type: 'text', text: '看看这张图' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }], timestamp: 2 },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'prev_1', name: 'shot', arguments: {} }], api: DUMATE_PI_API, provider: 'dumate', model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'toolUse', timestamp: 3 },
        { role: 'toolResult', toolCallId: 'prev_1', toolName: 'shot', content: [{ type: 'text', text: '截图' }, { type: 'image', data: 'REVG', mimeType: 'image/png' }], isError: false, timestamp: 4 },
      ],
    }

    const events = []
    const stream = streamSimple(model, transcript, {
      reasoning: 'max',
      onPayload: async (payload) => {
        seenPayloadHook = true
        return { ...payload, metadata_tag: 'hooked' }
      },
      onResponse: async (res) => {
        seenResponseHook = res
      },
      onProviderStreamEvent: async () => {
        providerEvents += 1
      },
    })

    for await (const ev of stream) events.push(ev)
    const finalMsg = await stream.result()

    assert.equal(seenPayloadHook, true)
    assert.equal(capturedBodies[0].metadata_tag, 'hooked')
    assert.equal(capturedBodies[0].reasoning_effort, 'max')
    assert.deepEqual(capturedBodies[0].thinking, { type: 'enabled' })
    // Tool result image sent natively on dm-auto-model/text.L0
    const toolMsg = capturedBodies[0].messages.find(m => m.role === 'tool')
    assert.equal(Array.isArray(toolMsg.content), true)
    assert.equal(toolMsg.content[1].type, 'image_url')
    assert.equal(toolMsg.content[1].image_url.url, 'data:image/png;base64,REVG')

    assert.equal(seenResponseHook?.status, 200)
    assert.equal(seenResponseHook?.headers['x-dumate-gw-realmodel'], 'deepseek-v4.1-flash-low-latency-1017')
    assert.equal(providerEvents > 0, true)

    // Thinking block must end BEFORE text block starts
    const thinkEndIdx = events.findIndex(e => e.type === 'thinking_end')
    const textStartIdx = events.findIndex(e => e.type === 'text_start')
    assert.equal(thinkEndIdx >= 0 && textStartIdx > thinkEndIdx, true)

    assert.equal(finalMsg.stopReason, 'toolUse')
    const calls = finalMsg.content.filter(b => b.type === 'toolCall')
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0].arguments, { file: 'a.ts' })
    assert.deepEqual(calls[1].arguments, { dir: 'src' })
    assert.equal(finalMsg.usage.input, 100)
    assert.equal(finalMsg.usage.cacheRead, 20)
    assert.equal(finalMsg.usage.output, 45)
    assert.equal(finalMsg.usage.reasoning, 10)
    assert.equal(rt.status().observedBackends[0].realModel, 'deepseek-v4.1-flash-low-latency-1017')

    // On a model without supportsToolImage (`deepseek-v41-flash`), tool-result image degrades safely to text
    // and omitted `options.reasoning` materializes explicit `reasoning_effort: "none"` for switchable models
    const nonToolImgModel = { ...model, id: 'deepseek-v41-flash' }
    const s2 = streamSimple(nonToolImgModel, transcript, {})
    for await (const _ of s2) { /* drain */ }
    const toolMsg2 = capturedBodies[1].messages.find(m => m.role === 'tool')
    assert.equal(typeof toolMsg2.content, 'string')
    assert.match(toolMsg2.content, /Image omitted/)
    assert.equal(capturedBodies[1].reasoning_effort, 'none')
    assert.deepEqual(capturedBodies[1].thinking, { type: 'disabled' })
    assert.equal(capturedBodies[1].enable_thinking, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('smart 429 failover reroutes deepseek-v41-flash -> dm-auto-model/text.L0 and remembers cooldown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-dumate-failover-'))
  try {
    const requestedModels = []
    const fallbackNotices = []
    let nowMs = 1_700_000_000_000

    const rt = new DumateRuntime(
      { ...defaultConfig(), userDataDir: join(dir, 'missing'), autoFallbackOnRateLimit: true },
      {
        homeDir: dir,
        now: () => nowMs,
        onFallbackNotice: (notice) => fallbackNotices.push(notice),
        fetchGatewayToken: async () => ({
          token: 'tok',
          expiresAt: nowMs + 3600_000,
          accountName: '测试账号',
          source: 'browser',
        }),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init.body))
          requestedModels.push(body.model)
          if (body.model === 'deepseek-v41-flash') {
            return new Response(
              JSON.stringify({ error: { code: 'user_rate_limit_exceeded', message: '用户级限流' } }),
              { status: 429, headers: { 'guard-retry-after-ms': '3300000' } },
            )
          }
          return sseResponse(
            [
              'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":2}}\n\n',
              'data: [DONE]\n\n',
            ],
            { 'x-dumate-gw-realmodel': 'deepseek-v4.1-flash-low-latency-1017' },
          )
        },
      },
    )

    const streamSimple = createPiStreamSimple({ runtime: rt, maxRetries: 0 })
    const model = {
      id: 'deepseek-v41-flash',
      name: 'DeepSeek-V4.1 Flash',
      api: DUMATE_PI_API,
      provider: 'dumate',
      baseUrl: 'https://dumate-svc.baidu.com/gateway/apis/v1',
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 384_000,
    }
    const ctx = { messages: [{ role: 'user', content: '回复好', timestamp: 1 }] }

    // Turn 1: hits 429 on deepseek-v41-flash -> seamlessly falls back to dm-auto-model/text.L0
    const s1 = streamSimple(model, ctx, {})
    for await (const _ of s1) { /* drain */ }
    const r1 = await s1.result()
    assert.equal(r1.stopReason, 'stop')
    assert.equal(r1.content[0].text, '好')
    assert.deepEqual(requestedModels, ['deepseek-v41-flash', 'dm-auto-model/text.L0'])
    assert.equal(fallbackNotices.length, 1)
    assert.equal(fallbackNotices[0].reason, 'rate-limit-429')
    assert.equal(fallbackNotices[0].toModel, 'dm-auto-model/text.L0')

    // Turn 2 (within cooldown window): proactively goes straight to dm-auto-model/text.L0 without hitting 429
    nowMs += 60_000
    const s2 = streamSimple(model, ctx, {})
    for await (const _ of s2) { /* drain */ }
    const r2 = await s2.result()
    assert.equal(r2.stopReason, 'stop')
    assert.deepEqual(requestedModels, ['deepseek-v41-flash', 'dm-auto-model/text.L0', 'dm-auto-model/text.L0'])
    assert.equal(fallbackNotices.length, 2)
    assert.equal(fallbackNotices[1].reason, 'cooldown-active')

    // Turn 3 (after disabling fallback): surfaces 429 error with text.L0 hint
    nowMs += 4_000_000
    rt.configure({ autoFallbackOnRateLimit: false })
    const s3 = streamSimple(model, ctx, {})
    for await (const _ of s3) { /* drain */ }
    const r3 = await s3.result()
    assert.equal(r3.stopReason, 'error')
    assert.match(r3.errorMessage, /dm-auto-model\/text\.L0/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('streamSimple retries transient 502 before visible output and refreshes token on 401', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-dumate-retry-'))
  try {
    let fetchCount = 0
    let forcedTokenRefreshes = 0
    const rt = new DumateRuntime(
      { ...defaultConfig(), userDataDir: join(dir, 'missing') },
      {
        homeDir: dir,
        fetchGatewayToken: async (opts) => {
          if (opts?.force) forcedTokenRefreshes += 1
          return { token: `tok-${forcedTokenRefreshes}`, expiresAt: Date.now() + 3600_000, accountName: '测试', source: 'browser' }
        },
        fetchImpl: async () => {
          fetchCount += 1
          if (fetchCount === 1) return new Response('unauthorized', { status: 401 })
          if (fetchCount === 2) return new Response('bad gateway', { status: 502 })
          return sseResponse([
            'data: {"choices":[{"delta":{"content":"恢复成功"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3}}\n\n',
            'data: [DONE]\n\n',
          ])
        },
      },
    )

    const streamSimple = createPiStreamSimple({
      runtime: rt,
      sleep: async () => true,
      maxRetries: 2,
    })
    const model = {
      id: 'qwen3.5-35b-a3b',
      name: 'Qwen3.5-35B-A3B',
      api: DUMATE_PI_API,
      provider: 'dumate',
      baseUrl: 'https://dumate-svc.baidu.com/gateway/apis/v1',
      reasoning: false,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 32_000,
    }
    const s = streamSimple(model, { messages: [{ role: 'user', content: 'ping', timestamp: 1 }] }, {})
    for await (const _ of s) { /* drain */ }
    const msg = await s.result()
    assert.equal(msg.stopReason, 'stop')
    assert.equal(msg.content[0].text, '恢复成功')
    assert.equal(forcedTokenRefreshes, 1)
    assert.equal(fetchCount, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('registerDumateExtension wires 15 models, /dumate commands, import-dsh, and footer lifecycle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-dumate-ext-'))
  const dshHome = join(dir, 'dsh')
  const piHome = join(dir, 'pi-dumate')
  try {
    const configPath = getDumateConfigPath(piHome)
    const cfg = { ...defaultConfig(), userDataDir: join(dir, 'missing-desktop') }
    saveConfigFile(cfg, configPath)

    // Seed fake DSH storage
    const dshStorage = join(dshHome, 'storages', 'dsh-llm-dumate')
    mkdirSync(dshStorage, { recursive: true })
    writeFileSync(join(dshStorage, 'session.json'), JSON.stringify({
      schema: 1,
      accountName: '迁移号',
      cookie: 'bce-sessionid=migrated-sid; bce-user-info=migrated-csrf',
      savedAt: '2026-12-10T01:00:00.000Z',
    }))

    const rt = new DumateRuntime(cfg, {
      homeDir: piHome,
      sessionPath: getDumateSessionPath(piHome),
      fetchGatewayToken: async () => ({
        token: 'tok-live',
        expiresAt: Date.now() + 3600_000,
        accountName: '迁移号',
        source: 'browser',
      }),
      fetchAccountLabel: async () => '迁移号',
      fetchPointsOverview: async () => ({ available: 950, total: 1000, used: 50 }),
      fetchDailyBonusInfo: async () => ({ hasIssued: false, totalTimes: 4 }),
      claimDailyBonus: async () => ({ ok: true, hasIssued: true, totalTimes: 5, message: '签到成功（累计 5 天）' }),
      fetchGatewayModels: async () => undefined,
    })

    const mock = makeMockPi()
    const bridge = registerDumateExtension(mock.pi, rt, { config: cfg, configPath })

    // Provider registered with 15 pruned models
    const prov = mock.providers.get('dumate')
    assert.ok(prov)
    assert.equal(prov.models.length, 15)
    assert.equal(buildPiModels(rt).length, 15)
    const textL0 = prov.models.find(m => m.id === 'dm-auto-model/text.L0')
    assert.equal(textL0.reasoning, true)
    assert.equal(textL0.thinkingLevelMap.max, 'max')

    // Offline refreshModels does not hit network
    const offlineModels = await prov.refreshModels({ allowNetwork: false, signal: new AbortController().signal })
    assert.equal(offlineModels.length, 15)

    // Command & completions registered
    const cmd = mock.commands.get('dumate')
    assert.ok(cmd)
    const topCompletions = cmd.getArgumentCompletions('m')
    assert.equal(topCompletions.some(c => c.value === 'models'), true)

    // Before import-dsh, Pi is signed out (never auto-reads ~/.dsh)
    assert.equal(rt.status().signedIn, false)
    assert.match(formatFooterStatus(rt), /未登录/)

    const { ctx, notices, statuses } = makeCommandCtx('dumate', false)
    // Explicitly run /dumate import-dsh
    await bridge.handleCommand(`import-dsh ${dshHome}`, ctx)
    assert.equal(rt.status().signedIn, true)
    assert.equal(rt.status().accountName, '迁移号')
    assert.match(statuses.get('dumate') ?? '', /950 pts/)

    // /dumate checkin
    await bridge.handleCommand('checkin', ctx)
    assert.match(statuses.get('dumate') ?? '', /✓签到/)

    // /dumate models only + reset
    await bridge.handleCommand('models only qwen3.5-35b-a3b dm-auto-model/text.L0', ctx)
    assert.equal(mock.providers.get('dumate').models.length, 2)
    await bridge.handleCommand('models reset', ctx)
    assert.equal(mock.providers.get('dumate').models.length, 15)

    // /dumate fallback off
    await bridge.handleCommand('fallback off', ctx)
    assert.equal(rt.getConfig().autoFallbackOnRateLimit, false)

    // Footer hides when switching away from dumate model
    const otherCtx = makeCommandCtx('openai', false)
    for (const fn of mock.handlers.get('model_select') ?? []) {
      await fn({}, otherCtx.ctx)
    }
    assert.equal(otherCtx.statuses.has('dumate'), false)

    // /dumate logout clears session
    await bridge.handleCommand('logout', ctx)
    assert.equal(rt.status().signedIn, false)
    assert.equal(notices.length > 0, true)

    // Shutdown cleans up cleanly
    for (const fn of mock.handlers.get('session_shutdown') ?? []) {
      await fn({}, ctx)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Pi runtime guards warmup generation/dispose, records fallback 429 cooldown, exits on [DONE], and protects login handle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-dumate-guards-'))
  try {
    // 1. Stale warmup cannot overwrite state or run check-in after dispose()
    let releaseToken
    let checkinCalls = 0
    const rt1 = new DumateRuntime(
      { ...defaultConfig(), userDataDir: join(dir, 'missing'), manualCookie: 'bce-sessionid=a; bce-user-info=b' },
      {
        homeDir: dir,
        fetchGatewayToken: async () => await new Promise((res) => { releaseToken = () => res({ token: 't', expiresAt: Date.now() + 3600_000, accountName: '旧号', source: 'manual' }) }),
        fetchAccountLabel: async () => '旧号',
        claimDailyBonus: async () => { checkinCalls += 1; return { ok: true, message: 'ok', hasIssued: true } },
      },
    )
    const warmupPromise = rt1.warmup({ runAutoCheckin: true })
    rt1.dispose()
    releaseToken()
    await warmupPromise
    assert.equal(checkinCalls, 0)

    // 2. Second concurrent loginBrowser fails without clearing first login's cancel handle
    let resolveLogin
    let firstAborted = false
    const rt2 = new DumateRuntime(
      { ...defaultConfig(), userDataDir: join(dir, 'missing') },
      {
        homeDir: dir,
        loginWithBrowser: async (opts) => await new Promise((res, rej) => {
          opts.signal?.addEventListener('abort', () => { firstAborted = true; rej(new Error('aborted')) }, { once: true })
          resolveLogin = () => res({ ok: true, accountName: 'A', message: 'ok' })
        }),
      },
    )
    const login1 = rt2.loginBrowser().catch(() => 'aborted')
    await assert.rejects(() => rt2.loginBrowser(), /已经打开/)
    assert.equal(rt2.cancelBrowserLogin(), true)
    assert.equal(firstAborted, true)
    assert.equal(await login1, 'aborted')
    void resolveLogin

    // 3. Stream exits immediately on [DONE] even when HTTP response stream stays open; fallback 429 records cooldown
    let nowMs = 1_700_000_000_000
    const hookModels = []
    let mode = 'open-body'
    const rt3 = new DumateRuntime(
      { ...defaultConfig(), userDataDir: join(dir, 'missing'), autoFallbackOnRateLimit: true },
      {
        homeDir: dir,
        now: () => nowMs,
        fetchGatewayToken: async () => ({ token: 'tok', expiresAt: nowMs + 3600_000, accountName: 'T', source: 'browser' }),
        fetchImpl: async (_url, init) => {
          const b = JSON.parse(String(init.body))
          if (mode === 'both-429') {
            return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
              status: 429,
              headers: { 'guard-retry-after-ms': b.model === 'deepseek-v41-flash' ? '120000' : '180000' },
            })
          }
          const enc = new TextEncoder()
          const openStream = new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"秒回"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'))
              // Intentionally never call controller.close() to simulate a keep-open proxy
            },
          })
          return new Response(openStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        },
      },
    )
    const streamSimple = createPiStreamSimple({ runtime: rt3, maxRetries: 0 })
    const model = {
      id: 'deepseek-v41-flash',
      name: 'DeepSeek-V4.1 Flash',
      api: DUMATE_PI_API,
      provider: 'dumate',
      baseUrl: 'https://dumate-svc.baidu.com/gateway/apis/v1',
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 384_000,
    }
    const sOpen = streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }, {})
    for await (const _ of sOpen) { /* drain */ }
    const openRes = await sOpen.result()
    assert.equal(openRes.stopReason, 'stop')
    assert.equal(openRes.content[0].text, '秒回')

    mode = 'both-429'
    const s429 = streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }, {
      onPayload: async (_p, m) => { hookModels.push(m.id) },
    })
    for await (const _ of s429) { /* drain */ }
    const r429 = await s429.result()
    assert.equal(r429.stopReason, 'error')
    assert.deepEqual(hookModels, ['deepseek-v41-flash', 'dm-auto-model/text.L0'])
    assert.ok(rt3.getCooldown('deepseek-v41-flash'))
    assert.ok(rt3.getCooldown('dm-auto-model/text.L0'))

    // 4. models disable with stale removed ID in config must not reset to all models
    const cfgPath = getDumateConfigPath(dir)
    const staleCfg = { ...defaultConfig(), userDataDir: join(dir, 'missing'), enabledModelIds: ['qwen4-max', 'removed-old-model'] }
    saveConfigFile(staleCfg, cfgPath)
    const rt4 = new DumateRuntime(staleCfg, { homeDir: dir })
    const mock = makeMockPi()
    const bridge = registerDumateExtension(mock.pi, rt4, { config: staleCfg, configPath: cfgPath })
    const { ctx, notices } = makeCommandCtx('dumate', false)
    await bridge.handleCommand('models disable qwen4-max', ctx)
    assert.match(notices.at(-1)?.msg ?? '', /至少需要保留/)
    assert.equal(rt4.models().length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
