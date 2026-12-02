import './esm-node-path.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import { registerMistralPool } from '../lib/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FAKE_VIBE_ACP = join(HERE, 'fake-vibe-acp.mjs')
chmodSync(FAKE_VIBE_ACP, 0o755)

function makeMockPi() {
  const providers = new Map()
  const commands = new Map()
  const handlers = new Map()
  const pi = {
    registerProvider(name, config) {
      providers.set(name, config)
    },
    unregisterProvider(name) {
      providers.delete(name)
    },
    registerCommand(name, opts) {
      commands.set(name, opts)
    },
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    async emit(event, payload, ctx) {
      for (const fn of handlers.get(event) ?? []) {
        await fn(payload, ctx)
      }
    },
    providers,
    commands,
    handlers,
  }
  return pi
}

function makeMockCtx({ sessionId = 'pi-sess-1', model = { provider: 'mistral-vibe', id: 'deepseek-v4-1-flash-1017' }, hasUI = true, selectQueue = [], inputQueue = [], confirmQueue = [] } = {}) {
  const notifications = []
  const statuses = new Map()
  return {
    hasUI,
    model,
    sessionManager: {
      getSessionId: () => sessionId,
    },
    ui: {
      notifications,
      statuses,
      notify(message, type = 'info') {
        notifications.push({ message, type })
      },
      setStatus(key, text) {
        if (text === undefined) statuses.delete(key)
        else statuses.set(key, text)
      },
      async select() {
        return selectQueue.shift()
      },
      async input() {
        return inputQueue.shift()
      },
      async confirm() {
        return confirmQueue.length > 0 ? confirmQueue.shift() : true
      },
    },
  }
}

function assertStrictStreamEvents(events) {
  assert.ok(events.length >= 2, 'stream must emit at least start and terminal event')
  assert.equal(events[0].type, 'start', 'first event must be start')
  const last = events.at(-1)
  assert.ok(last.type === 'done' || last.type === 'error', 'last event must be done or error')

  const open = new Map()
  for (let i = 1; i < events.length - 1; i += 1) {
    const ev = events[i]
    if (ev.type === 'thinking_start') {
      assert.equal(open.has(ev.contentIndex), false)
      open.set(ev.contentIndex, 'thinking')
    } else if (ev.type === 'thinking_delta') {
      assert.equal(open.get(ev.contentIndex), 'thinking')
    } else if (ev.type === 'thinking_end') {
      assert.equal(open.get(ev.contentIndex), 'thinking')
      open.delete(ev.contentIndex)
    } else if (ev.type === 'text_start') {
      assert.equal(open.has(ev.contentIndex), false)
      open.set(ev.contentIndex, 'text')
    } else if (ev.type === 'text_delta') {
      assert.equal(open.get(ev.contentIndex), 'text')
    } else if (ev.type === 'text_end') {
      assert.equal(open.get(ev.contentIndex), 'text')
      open.delete(ev.contentIndex)
    } else if (ev.type === 'toolcall_start') {
      assert.equal(open.has(ev.contentIndex), false)
      open.set(ev.contentIndex, 'toolCall')
    } else if (ev.type === 'toolcall_delta') {
      assert.equal(open.get(ev.contentIndex), 'toolCall')
    } else if (ev.type === 'toolcall_end') {
      assert.equal(open.get(ev.contentIndex), 'toolCall')
      assert.equal(typeof ev.toolCall.arguments, 'object')
      assert.notEqual(ev.toolCall.arguments, null)
      assert.equal(Array.isArray(ev.toolCall.arguments), false)
      open.delete(ev.contentIndex)
    }
  }
  assert.equal(open.size, 0, 'all content blocks must close cleanly before terminal event')
}

async function drainStream(stream) {
  const events = []
  for await (const ev of stream) events.push(ev)
  const result = await stream.result()
  return { events, result }
}

test('registerMistralPool registers 9-model mistral-vibe provider, refreshModels, and maps efforts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pi-ext-reg-'))
  const upstream = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mistral-medium-2508', name: 'Mistral Medium' }] }))
      return
    }
    res.writeHead(404).end('{}')
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))

  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'direct',
      billingProbe: false,
      port: 0,
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      keys: [{ id: 's1', kind: 'studio', faceUsd: 30, key: 'testk_reg_0001', status: 'active' }],
    }),
  )

  const pi = makeMockPi()
  const { runtime } = registerMistralPool(pi, { home })
  try {
    const provider = pi.providers.get('mistral-vibe')
    assert.ok(provider)
    assert.equal(provider.name, 'Mistral Vibe')
    assert.equal(provider.api, 'mistral-pool')
    assert.equal(provider.models.length, 9)
    assert.ok(provider.models.some((m) => m.id === 'deepseek-v4-1-flash-1017' && m.reasoning === true))
    assert.ok(provider.models.some((m) => m.id === 'codestral-latest' && m.reasoning === false))

    const offlineRefreshed = await provider.refreshModels({ allowNetwork: false, signal: new AbortController().signal })
    assert.equal(offlineRefreshed.length, 9)
    const onlineRefreshed = await provider.refreshModels({ allowNetwork: true, force: true, signal: new AbortController().signal })
    assert.equal(onlineRefreshed.length, 9)
  } finally {
    await runtime.dispose()
    await new Promise((r) => upstream.close(r))
  }
})

test('streamSimple in direct mode handles TranscriptContext, raw Context, mid-transcript system, images, thinkingSignature, toolCalls, efforts, and hooks', async () => {
  const seenRequests = []
  const upstream = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      seenRequests.push({ headers: req.headers, body: parsed })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-mock-upstream': '1' })
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1"}}\n\n')
      res.write('event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Plan "}\n\n')
      res.write('event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"Plan "}]}}\n\n')
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Checking file."}\n\n')
      res.write('event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"id":"msg_1","type":"message","content":[{"type":"output_text","text":"Checking file."}]}}\n\n')
      res.write('event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_1","call_id":"call_read_1","type":"function_call","name":"read","arguments":""}}\n\n')
      res.write('event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"path\\":\\"marker"}\n\n')
      res.write('event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":".txt\\"}"}\n\n')
      res.write('event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"id":"fc_1","call_id":"call_read_1","type":"function_call","name":"read","arguments":"{\\"path\\":\\"marker.txt\\"}"}}\n\n')
      res.write('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":500,"output_tokens":100,"input_tokens_details":{"cached_tokens":100}}}}\n\n')
      res.end()
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))

  const home = await mkdtemp(join(tmpdir(), 'pi-ext-direct-'))
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'direct',
      billingProbe: false,
      port: 0,
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      keys: [{ id: 's1', kind: 'studio', faceUsd: 30, key: 'testk_dir_0001', status: 'active' }],
    }),
  )

  const pi = makeMockPi()
  const { runtime } = registerMistralPool(pi, { home })
  const ctx = makeMockCtx({ sessionId: 'fallback-sess-99' })
  await pi.emit('session_start', { type: 'session_start', reason: 'startup' }, ctx)

  try {
    const provider = pi.providers.get('mistral-vibe')
    const modelCfg = provider.models.find((m) => m.id === 'deepseek-v4-1-flash-1017')
    const model = { ...modelCfg, provider: 'mistral-vibe', api: provider.api, baseUrl: provider.baseUrl }

    const readTool = {
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }
    const pngBase64 = Buffer.from('fake-png-bytes').toString('base64')
    const signatureJson = JSON.stringify({ id: 'rs_prev', type: 'reasoning', summary: [] })

    let payloadSeen = false
    let responseSeen = false
    let rawEventCount = 0

    // Normalized TranscriptContext with leading system, mid-transcript system, inline image, prior thinkingSignature, and toolResult
    const stream1 = provider.streamSimple(
      model,
      {
        messages: [
          { role: 'system', content: 'Base system prompt', toolsAdded: [readTool], timestamp: 0 },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Inspect this' },
              { type: 'image', data: pngBase64, mimeType: 'image/png' },
            ],
            timestamp: 1,
          },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'earlier', thinkingSignature: signatureJson },
              { type: 'toolCall', id: 'prev_call|fc_prev', name: 'read', arguments: { path: 'old.txt' } },
            ],
            api: 'mistral-pool',
            provider: 'mistral-vibe',
            model: model.id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'toolUse',
            timestamp: 2,
          },
          {
            role: 'toolResult',
            toolCallId: 'prev_call|fc_prev',
            toolName: 'read',
            content: [{ type: 'text', text: 'OLD_CONTENT' }],
            isError: false,
            timestamp: 3,
          },
          { role: 'system', content: 'Mid-transcript instruction', timestamp: 4 },
          { role: 'user', content: 'Now read marker.txt', timestamp: 5 },
        ],
      },
      {
        reasoning: 'xhigh',
        onPayload: (payload) => {
          payloadSeen = true
          return { ...payload, metadata: { injected: true } }
        },
        onResponse: (resp) => {
          responseSeen = resp.status === 200 && resp.headers['x-mock-upstream'] === '1'
        },
        onProviderStreamEvent: () => {
          rawEventCount += 1
        },
      },
    )

    assert.ok(stream1 instanceof createAssistantMessageEventStream().constructor)
    const { events, result } = await drainStream(stream1)
    assertStrictStreamEvents(events)
    assert.equal(payloadSeen, true)
    assert.equal(responseSeen, true)
    assert.ok(rawEventCount > 0)

    assert.equal(result.stopReason, 'toolUse')
    assert.equal(result.responseId, 'resp_1')
    assert.equal(result.usage.input, 400)
    assert.equal(result.usage.output, 100)
    assert.equal(result.usage.cacheRead, 100)
    assert.ok(result.usage.cost.total > 0)
    const tc = result.content.find((b) => b.type === 'toolCall')
    assert.equal(tc.id, 'call_read_1')
    assert.equal(tc.name, 'read')
    assert.deepEqual(tc.arguments, { path: 'marker.txt' })
    const th = result.content.find((b) => b.type === 'thinking')
    assert.ok(th.thinkingSignature && JSON.parse(th.thinkingSignature).id === 'rs_1')

    const req1 = seenRequests[0]
    assert.equal(req1.headers['x-pi-session'], 'fallback-sess-99')
    assert.equal(req1.body.instructions, 'Base system prompt')
    assert.equal(req1.body.tools[0].name, 'read')
    assert.deepEqual(req1.body.metadata, { injected: true })
    assert.equal(req1.body.reasoning.effort, 'xhigh')
    assert.ok(req1.body.input.some((it) => it.type === 'input_image' || (Array.isArray(it.content) && it.content.some((p) => p.type === 'input_image'))))
    assert.ok(req1.body.input.some((it) => it.type === 'reasoning' && it.id === 'rs_prev'))
    assert.ok(req1.body.input.some((it) => it.type === 'function_call' && it.call_id === 'prev_call'))
    assert.ok(req1.body.input.some((it) => it.type === 'function_call_output' && it.call_id === 'prev_call'))
    assert.ok(req1.body.input.some((it) => it.role === 'developer' && it.content[0].text === 'Mid-transcript instruction'))

    // Verify raw Context fallback + effort matrix (off, minimal, low, medium, high, xhigh)
    const largeCfg = provider.models.find((m) => m.id === 'mistral-large-4')
    const largeModel = { ...largeCfg, provider: 'mistral-vibe', api: provider.api, baseUrl: provider.baseUrl }
    for (const [lvl, expectedEffort] of [
      ['off', 'low'],
      ['minimal', 'low'],
      ['low', 'low'],
      ['medium', 'medium'],
      ['high', 'high'],
      ['xhigh', 'high'],
    ]) {
      const s = provider.streamSimple(
        largeModel,
        {
          systemPrompt: 'Raw system prompt',
          tools: [readTool],
          messages: [{ role: 'user', content: `effort=${lvl}`, timestamp: 10 }],
        },
        { reasoning: lvl, sessionId: `explicit-sess-${lvl}` },
      )
      await drainStream(s)
      const latestReq = seenRequests.at(-1)
      assert.equal(latestReq.headers['x-pi-session'], `explicit-sess-${lvl}`)
      assert.equal(latestReq.body.instructions, 'Raw system prompt')
      assert.equal(latestReq.body.tools[0].name, 'read')
      assert.equal(latestReq.body.reasoning?.effort, expectedEffort)
    }

    // Verify 'off' omits reasoning when model supports 'off'
    const sOff = provider.streamSimple(
      model,
      { messages: [{ role: 'user', content: 'effort=off', timestamp: 20 }] },
      { reasoning: 'off', sessionId: 'explicit-off' },
    )
    await drainStream(sOff)
    assert.equal(seenRequests.at(-1).body.reasoning, undefined)
  } finally {
    await pi.emit('session_shutdown', { type: 'session_shutdown', reason: 'quit' }, ctx)
    await new Promise((r) => upstream.close(r))
  }
})

test('streamSimple in ACP mode runs Pi tool call loop via fake-vibe-acp and cleans up on session_shutdown', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pi-ext-acp-'))
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'acp',
      billingProbe: false,
      port: 0,
      vibeCommand: FAKE_VIBE_ACP,
      keys: [{ id: 'v1', kind: 'vibe', faceUsd: 300, key: 'testk_vibe_1234', status: 'active' }],
    }),
  )

  const pi = makeMockPi()
  const { runtime } = registerMistralPool(pi, { home, sourceVibeHome: join(home, 'no-src') })
  const ctx = makeMockCtx({ sessionId: 'pi-acp-sess-1' })
  await pi.emit('session_start', { type: 'session_start', reason: 'startup' }, ctx)

  try {
    const provider = pi.providers.get('mistral-vibe')
    const modelCfg = provider.models.find((m) => m.id === 'zai-glm-5-3-flash')
    const model = { ...modelCfg, provider: 'mistral-vibe', api: provider.api, baseUrl: provider.baseUrl }
    const readTool = {
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }

    const s1 = provider.streamSimple(
      model,
      {
        messages: [
          { role: 'system', content: 'You are Pi', toolsAdded: [readTool], timestamp: 0 },
          { role: 'user', content: 'TRIGGER_TOOL please', timestamp: 1 },
        ],
      },
      { reasoning: 'high' },
    )
    const r1 = await drainStream(s1)
    assertStrictStreamEvents(r1.events)
    assert.equal(r1.result.stopReason, 'toolUse')
    const call = r1.result.content.find((b) => b.type === 'toolCall')
    assert.equal(call.name, 'read')
    assert.deepEqual(call.arguments, { path: 'hello.txt' })
    assert.ok(runtime.acpRuntime.status().liveSessions === 1)

    const s2 = provider.streamSimple(
      model,
      {
        messages: [
          { role: 'system', content: 'You are Pi', toolsAdded: [readTool], timestamp: 0 },
          { role: 'user', content: 'TRIGGER_TOOL please', timestamp: 1 },
          r1.result,
          { role: 'toolResult', toolCallId: call.id, toolName: 'read', content: [{ type: 'text', text: 'MARKER_TOKEN_987' }], isError: false, timestamp: 2 },
        ],
      },
      { reasoning: 'high' },
    )
    const r2 = await drainStream(s2)
    assertStrictStreamEvents(r2.events)
    assert.equal(r2.result.stopReason, 'stop')
    assert.equal(r2.result.content.find((b) => b.type === 'text').text, 'tool:MARKER_TOKEN_987')
    assert.ok(r2.result.usage.cost.total > 0)
  } finally {
    await pi.emit('session_shutdown', { type: 'session_shutdown', reason: 'quit' }, ctx)
    assert.equal(runtime.acpRuntime.status().liveSessions, 0)
    assert.equal(runtime.server.listening, false)
  }
})

test('streamSimple auto-offloads >20 images and reactive 400/3051 errors in both direct and ACP modes', async () => {
  const pngB64 = Buffer.from('tiny-png').toString('base64')
  const makePiImages = (count) => Array.from({ length: count }, () => ({ type: 'image', data: pngB64, mimeType: 'image/png' }))

  // 1. Direct mode: 21 images -> automatic offload of 4 -> retry sends 17 images and succeeds; plus reactive 3051 -> offload and succeed
  let directAttempt = 0
  const directPayloads = []
  const upstream = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      directPayloads.push(parsed)
      directAttempt += 1
      if (directAttempt === 2) {
        // Trigger reactive 3051 on second test call
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: '3051', message: 'too many images' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"images-ok"}\n\n')
      res.write('event: response.completed\ndata: {"type":"response.completed","response":{"model":"deepseek-v4-1-flash-1017","usage":{"input_tokens":10,"output_tokens":5}}}\n\n')
      res.end()
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))

  const home = await mkdtemp(join(tmpdir(), 'pi-ext-img-'))
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'direct',
      billingProbe: false,
      port: 0,
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      vibeCommand: FAKE_VIBE_ACP,
      keys: [
        { id: 's1', kind: 'studio', faceUsd: 30, key: 'testk_s_0001', status: 'active' },
        { id: 'v1', kind: 'vibe', faceUsd: 300, key: 'testk_v_0001', status: 'active' },
      ],
    }),
  )

  const pi = makeMockPi()
  const { runtime } = registerMistralPool(pi, { home, sourceVibeHome: join(home, 'no-src') })
  const ctx = makeMockCtx({ sessionId: 'img-sess' })
  await pi.emit('session_start', { type: 'session_start', reason: 'startup' }, ctx)

  try {
    const provider = pi.providers.get('mistral-vibe')
    const model = { ...provider.models.find((m) => m.id === 'deepseek-v4-1-flash-1017'), provider: 'mistral-vibe', api: provider.api, baseUrl: provider.baseUrl }

    // 21 images in direct mode -> auto-offloads 4, sends 17
    const r21 = await drainStream(provider.streamSimple(model, {
      messages: [{ role: 'user', content: [...makePiImages(21), { type: 'text', text: 'check 21' }], timestamp: 1 }],
    }))
    assertStrictStreamEvents(r21.events)
    assert.equal(r21.result.stopReason, 'stop')
    assert.equal(directPayloads[0].input[0].content.filter((p) => p.type === 'input_image').length, 17)

    // Reactive 3051 with 9 images -> auto-offloads 4, retries with 5 and succeeds without exhausting key
    const r3051 = await drainStream(provider.streamSimple(model, {
      messages: [{ role: 'user', content: [...makePiImages(9), { type: 'text', text: 'check 3051' }], timestamp: 2 }],
    }))
    assertStrictStreamEvents(r3051.events)
    assert.equal(r3051.result.stopReason, 'stop')
    assert.equal(directPayloads.at(-1).input[0].content.filter((p) => p.type === 'input_image').length, 5)
    assert.equal(runtime.getStore().keys.find((k) => k.id === 's1').status, 'active')

    // 2. ACP mode: 21 images across turns -> auto-offloads oldest 4 and succeeds!
    await runtime.setMode('acp')
    const acpMsgs = []
    for (let t = 0; t < 5; t += 1) {
      acpMsgs.push({ role: 'user', content: [...makePiImages(4), { type: 'text', text: `ECHO_IMAGE_COUNT:t${t}` }], timestamp: t })
      acpMsgs.push({
        role: 'assistant',
        content: [{ type: 'text', text: `ok:turn=${t + 1}` }],
        api: provider.api,
        provider: 'mistral-vibe',
        model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: t,
      })
    }
    acpMsgs.push({ role: 'user', content: [{ type: 'image', data: pngB64, mimeType: 'image/png' }, { type: 'text', text: 'ECHO_IMAGE_COUNT:t5' }], timestamp: 10 })
    const rAcp21 = await drainStream(provider.streamSimple(model, { messages: acpMsgs }))
    assertStrictStreamEvents(rAcp21.events)
    assert.equal(rAcp21.result.stopReason, 'stop')
    assert.match(rAcp21.result.content.find((b) => b.type === 'text').text, /imgs=1/)
  } finally {
    await pi.emit('session_shutdown', { type: 'session_shutdown', reason: 'quit' }, ctx)
    await new Promise((r) => upstream.close(r))
  }
})

test('EADDRINUSE falls back to ephemeral port 0 and direct streamSimple uses the fallback port', async () => {
  const blocker = createServer((_, res) => res.end('busy'))
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r))
  const occupiedPort = blocker.address().port

  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"fallback-port-ok"}\n\n')
      res.write('event: response.completed\ndata: {"type":"response.completed","response":{"model":"zai-glm-5-3","usage":{"input_tokens":5,"output_tokens":3}}}\n\n')
      res.end()
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))

  const home = await mkdtemp(join(tmpdir(), 'pi-ext-eaddrinuse-'))
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'direct',
      billingProbe: false,
      port: occupiedPort,
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      keys: [{ id: 's1', kind: 'studio', faceUsd: 30, key: 'testk_port_0001', status: 'active' }],
    }),
  )

  const pi = makeMockPi()
  const { runtime } = registerMistralPool(pi, { home })
  const ctx = makeMockCtx({ sessionId: 'port-fallback-sess' })
  await pi.emit('session_start', { type: 'session_start', reason: 'startup' }, ctx)

  try {
    assert.notEqual(runtime.port, occupiedPort)
    assert.ok(runtime.port > 0)
    const provider = pi.providers.get('mistral-vibe')
    assert.equal(provider.baseUrl, `http://127.0.0.1:${runtime.port}/v1`)

    const model = { ...provider.models[0], provider: 'mistral-vibe', api: provider.api, baseUrl: provider.baseUrl }
    const { events, result } = await drainStream(provider.streamSimple(model, {
      messages: [{ role: 'user', content: 'hi', timestamp: 1 }],
    }))
    assertStrictStreamEvents(events)
    assert.equal(result.stopReason, 'stop')
    assert.equal(result.content.find((b) => b.type === 'text').text, 'fallback-port-ok')
  } finally {
    await pi.emit('session_shutdown', { type: 'session_shutdown', reason: 'quit' }, ctx)
    await new Promise((r) => blocker.close(r))
    await new Promise((r) => upstream.close(r))
  }
})

test('/mistral commands, interactive menu, footer status, and explicit import-dsh work cleanly', async () => {
  const upstream = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'pixtral-large-latest', name: 'Pixtral Large' }] }))
      return
    }
    if (req.url === '/v1/billing/subscription') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ plan_name: 'PRO', credit_balance: 280 }))
      return
    }
    res.writeHead(404).end('{}')
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))

  const home = await mkdtemp(join(tmpdir(), 'pi-ext-cmd-'))
  const dshHome = await mkdtemp(join(tmpdir(), 'pi-ext-dsh-'))
  await writeFile(
    join(dshHome, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'acp',
      port: 28401,
      keys: [{ id: 'key-01', kind: 'vibe', faceUsd: 300, key: 'testk_from_dsh_9999', account: 'dsh@example.com', status: 'active' }],
    }),
  )
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'acp',
      billingProbe: false,
      port: 0,
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      keys: [],
    }),
  )

  const pi = makeMockPi()
  const { runtime } = registerMistralPool(pi, { home })
  const cmd = pi.commands.get('mistral')
  assert.ok(cmd)

  // Completions check
  assert.ok(cmd.getArgumentCompletions('mo').some((c) => c.value === 'models'))
  assert.ok(cmd.getArgumentCompletions('keys a').some((c) => c.value === 'keys add'))

  const ctx = makeMockCtx({
    hasUI: true,
    selectQueue: ['Status'],
    confirmQueue: [true, true, true],
  })
  await pi.emit('session_start', { type: 'session_start', reason: 'startup' }, ctx)

  try {
    // 1. DSH store MUST NOT be imported automatically on startup
    assert.equal(runtime.getStore().keys.length, 0)
    assert.match(ctx.ui.statuses.get('mistral-pool'), /Mistral: ACP \(0 Vibe keys\)/)

    // 2. Switching away from mistral-vibe clears footer status, switching back restores it
    await pi.emit('model_select', { type: 'model_select', model: { provider: 'openai', id: 'gpt-5' }, previousModel: ctx.model, source: 'set' }, { ...ctx, model: { provider: 'openai', id: 'gpt-5' } })
    assert.equal(ctx.ui.statuses.has('mistral-pool'), false)
    await pi.emit('model_select', { type: 'model_select', model: ctx.model, previousModel: { provider: 'openai', id: 'gpt-5' }, source: 'set' }, ctx)
    assert.ok(ctx.ui.statuses.has('mistral-pool'))

    // 3. Interactive menu -> Status
    await cmd.handler('', ctx)
    assert.match(ctx.ui.notifications.at(-1).message, /Provider: mistral-vibe \| Mode: ACP/)

    // 4. Keys subcommands: add, list, schedule, probe, disable, enable, remove
    await cmd.handler('keys add testk_cli_1111 30 studio cli@example.com CLI 2 3', ctx)
    assert.equal(runtime.getStore().keys.length, 1)
    await cmd.handler('keys list', ctx)
    assert.match(ctx.ui.notifications.at(-1).message, /key-01 \(testk_…1111\)/)
    await cmd.handler('keys schedule key-01 5 2', ctx)
    assert.equal(runtime.getStore().keys[0].priority, 5)
    assert.equal(runtime.getStore().keys[0].weight, 2)
    await cmd.handler('keys probe', ctx)
    assert.match(ctx.ui.notifications.at(-1).message, /1\/1 个 Key 返回官方余额/)
    await cmd.handler('keys disable key-01', ctx)
    assert.equal(runtime.getStore().keys[0].status, 'disabled')
    await cmd.handler('keys enable key-01', ctx)
    assert.equal(runtime.getStore().keys[0].status, 'active')

    // 5. Mode toggle
    await cmd.handler('mode direct', ctx)
    assert.equal(runtime.getMode(), 'direct')
    assert.match(ctx.ui.statuses.get('mistral-pool'), /Mistral: Direct/)
    await cmd.handler('mode acp', ctx)
    assert.equal(runtime.getMode(), 'acp')

    // 6. Models subcommands: list, add, discover, remove, reset
    await cmd.handler('models list', ctx)
    assert.match(ctx.ui.notifications.at(-1).message, /deepseek-v4-1-flash-1017/)
    await cmd.handler('models discover --add', ctx)
    assert.ok(pi.providers.get('mistral-vibe').models.some((m) => m.id === 'pixtral-large-latest'))
    await cmd.handler('models remove pixtral-large-latest', ctx)
    assert.equal(pi.providers.get('mistral-vibe').models.some((m) => m.id === 'pixtral-large-latest'), false)
    await cmd.handler('models reset', ctx)
    assert.equal(pi.providers.get('mistral-vibe').models.length, 9)

    // 7. Explicit import-dsh
    await cmd.handler(`import-dsh ${join(dshHome, 'mistral-pool.json')}`, ctx)
    assert.equal(runtime.getStore().keys.length, 2)
    assert.ok(runtime.getStore().keys.some((k) => k.key === 'testk_from_dsh_9999'))
    assert.notEqual(runtime.getStore().port, 28401)

    await cmd.handler('keys remove key-01', ctx)
    assert.equal(runtime.getStore().keys.length, 1)
    const saved = JSON.parse(await readFile(join(home, 'mistral-pool.json'), 'utf8'))
    assert.equal(saved.keys.length, 1)
  } finally {
    await pi.emit('session_shutdown', { type: 'session_shutdown', reason: 'quit' }, ctx)
    assert.equal(ctx.ui.statuses.has('mistral-pool'), false)
    await new Promise((r) => upstream.close(r))
  }
})
