import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  eligibleKeysForMode,
  keyKindOf,
  selectKey,
} from '../lib/pool-store.js'
import { createPoolRuntime } from '../lib/proxy.js'
import {
  VibeAcpRuntime,
  buildVibeChildEnv,
  prepareRunnerVibeHome,
  reapOrphanVibeProcesses,
  resolveModelSpec,
  resolveVibeEffort,
  vibeGroupName,
  vibeProgrammaticNames,
} from '../lib/acp-runtime.js'
import { McpBridge } from '../lib/mcp-bridge.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FAKE_VIBE_ACP = join(HERE, 'fake-vibe-acp.mjs')
chmodSync(FAKE_VIBE_ACP, 0o755)

const makeKey = (id, faceUsd, extra = {}) => ({
  id,
  account: `${id}@example.com`,
  key: `testk_acp_${id}_0000`,
  faceUsd,
  usedUsd: 0,
  status: 'active',
  tokens: { input: 0, output: 0, cached: 0 },
  requests: 0,
  ...extra,
})

async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

test('keyKindOf and eligibleKeysForMode separate $300 Vibe and $30 Studio pools', () => {
  const studio = makeKey('s1', 30)
  const vibe = makeKey('v1', 300)
  const explicit = makeKey('x1', 30, { kind: 'vibe' })
  assert.equal(keyKindOf(studio), 'studio')
  assert.equal(keyKindOf(vibe), 'vibe')
  assert.equal(keyKindOf(explicit), 'vibe')

  const keys = [studio, vibe]
  assert.deepEqual(eligibleKeysForMode(keys, { mode: 'acp' }).map((k) => k.id), ['v1'])
  assert.deepEqual(
    eligibleKeysForMode([studio, makeKey('v1', 300, { status: 'exhausted' })], { mode: 'acp' }),
    [],
  )
  assert.deepEqual(
    eligibleKeysForMode(keys, { mode: 'direct', directKeyScope: 'auto', nowMs: Date.parse('2026-11-24T00:00:00Z') }).map((k) => k.id),
    ['s1', 'v1'],
  )
  assert.deepEqual(
    eligibleKeysForMode(keys, { mode: 'direct', directKeyScope: 'auto', nowMs: Date.parse('2026-12-01T00:00:00Z') }).map((k) => k.id),
    ['s1'],
  )
})

test('selectKey namespaces affinity per mode so toggling modes never cross-pins', () => {
  const store = {
    currentId: 's1',
    affinity: {},
    keys: [makeKey('s1', 30), makeKey('v1', 300)],
  }
  const acpKey = selectKey(store, 'h:conv-1', { mode: 'acp' })
  assert.equal(acpKey.id, 'v1')
  const directKey = selectKey(store, 'h:conv-1', { mode: 'direct', directKeyScope: 'studio' })
  assert.equal(directKey.id, 's1')
  assert.equal(store.affinity['acp:h:conv-1'], 'v1')
  assert.equal(store.affinity['direct:h:conv-1'], 's1')
})

test('prepareRunnerVibeHome writes isolated VIBE_HOME with pi-bridge agent and mcp_pi_ naming', async () => {
  const home = await mkdtemp(join(tmpdir(), 'vibe-home-prep-'))
  const sourceHome = join(home, 'src-vibe')
  await mkdir(sourceHome, { recursive: true })
  await writeFile(join(sourceHome, 'model_catalog_cache.json'), '{"models":[]}', 'utf8')

  const vibeHome = join(home, 'runner-vibe')
  const { spec, resolvedEffort } = prepareRunnerVibeHome({
    vibeHome,
    upstream: 'https://api.mistral.ai',
    modelId: 'zai-glm-5-3',
    effort: 'xhigh',
    serverName: 'pi_abcd1234',
    sourceVibeHome: sourceHome,
  })
  assert.equal(spec.alias, 'zai-glm-5-3')
  assert.equal(resolvedEffort, 'max')
  assert.equal(vibeGroupName('pi_abcd1234'), 'mcp_pi_abcd1234')

  const toml = await readFile(join(vibeHome, 'config.toml'), 'utf8')
  assert.match(toml, /default_agent = "pi-bridge"/)
  assert.match(toml, /bypass_tool_permissions = true/)
  assert.match(toml, /enabled_tools = \["pi_abcd1234_\*"\]/)
  assert.match(toml, /auto_compact_threshold = 950000/)
  assert.match(toml, /preserve_api_base = true/)
  assert.equal(await readFile(join(vibeHome, 'model_catalog_cache.json'), 'utf8'), '{"models":[]}')
  const agentToml = await readFile(join(vibeHome, 'agents', 'pi-bridge.toml'), 'utf8')
  assert.match(agentToml, /system_prompt_id = "pi_bridge"/)

  const medSpec = resolveModelSpec('mistral-medium-latest')
  assert.equal(medSpec.maxContextLength, 262_144)
  assert.deepEqual(medSpec.thinkingLevels, ['off', 'high'])
  assert.equal(medSpec.supportsImages, true)

  const codestralHome = join(home, 'runner-codestral')
  const { spec: codeSpec, resolvedEffort: codeEffort } = prepareRunnerVibeHome({
    vibeHome: codestralHome,
    upstream: 'https://api.mistral.ai',
    modelId: 'codestral-latest',
    effort: 'high',
    serverName: 'pi_code',
    sourceVibeHome: sourceHome,
  })
  assert.deepEqual(codeSpec.thinkingLevels, ['off'])
  assert.equal(codeSpec.supportsImages, false)
  assert.equal(codeEffort, 'off')
})

test('buildVibeChildEnv strips ambient secrets and sets VIBE_HOME and MISTRAL_API_KEY', () => {
  const env = buildVibeChildEnv({
    vibeHome: '/tmp/vibe-iso',
    apiKey: 'testk_secret',
    base: { PATH: '/usr/bin', MISTRAL_API_KEY: 'ambient', DEEPSEEK_API_KEY: 'leak', HTTPS_PROXY: 'http://127.0.0.1:7890' },
  })
  assert.equal(env.VIBE_HOME, '/tmp/vibe-iso')
  assert.equal(env.MISTRAL_API_KEY, 'testk_secret')
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(env.DEEPSEEK_API_KEY, undefined)
  assert.equal(resolveVibeEffort('minimal', ['low', 'high']), 'low')
  const names = vibeProgrammaticNames([{ name: 'read' }, { name: 'web-search' }, { name: '1tool' }])
  assert.equal(names.get('read'), 'read')
  assert.equal(names.get('web-search'), 'web_search')
  assert.equal(names.get('1tool'), '_1tool')
})

test('createPoolRuntime toggles ACP <-> Direct and routes Vibe $300 keys in ACP mode', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pool-mode-'))
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'acp',
      billingProbe: false,
      port: 0,
      upstream: 'https://api.mistral.ai',
      currentId: 's1',
      keys: [makeKey('s1', 30), makeKey('v1', 300)],
    }),
  )
  const runtime = createPoolRuntime({ home, vibeCommand: FAKE_VIBE_ACP, sourceVibeHome: join(home, 'no-src') })
  const { port } = await runtime.start()

  try {
    const acpChunks = await collect(
      runtime.streamAcp({
        provider: 'mistral-vibe',
        model: 'zai-glm-5-3',
        reasoningEffort: 'max',
        sessionId: 'sess-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      }),
    )
    const textChunk = acpChunks.find((c) => c.type === 'text-delta')
    assert.ok(textChunk)
    assert.match(textChunk.text, /key=0000:model=zai-glm-5-3:has_ctx=true:body=hello/)
    assert.deepEqual(acpChunks.find((c) => c.type === 'usage').usage, { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0 })

    let stateRes = await fetch(`http://127.0.0.1:${port}/__pool/state`, { headers: { 'x-pi-pool': '1' } })
    let state = await stateRes.json()
    assert.equal(state.mode, 'acp')
    assert.equal(state.currentId, 'v1')
    assert.equal(state.acp.liveSessions, 1)

    stateRes = await fetch(`http://127.0.0.1:${port}/__pool/action`, {
      method: 'POST',
      headers: { 'x-pi-pool': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set-mode', mode: 'direct' }),
    })
    state = await stateRes.json()
    assert.equal(state.mode, 'direct')
    assert.equal(state.acp.liveSessions, 0)
  } finally {
    await runtime.dispose()
  }
})

test('ACP mode rotates past 402 Vibe key exhaustion without consuming $30 Studio keys', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pool-acp-failover-'))
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'acp',
      billingProbe: false,
      port: 0,
      upstream: 'https://api.mistral.ai',
      currentId: 'v1',
      keys: [
        makeKey('s1', 30),
        makeKey('v1', 300, { key: 'testk_dead_v1' }),
        makeKey('v2', 300, { key: 'testk_good_v2' }),
      ],
    }),
  )
  const runtime = createPoolRuntime({ home, vibeCommand: FAKE_VIBE_ACP, sourceVibeHome: join(home, 'no-src') })
  const { port } = await runtime.start()

  try {
    const chunks = await collect(
      runtime.streamAcp({
        provider: 'mistral-vibe',
        model: 'deepseek-v4-1-flash-1017',
        sessionId: 'sess-failover',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'test failover' }] }],
      }),
    )
    const textChunk = chunks.find((c) => c.type === 'text-delta')
    assert.match(textChunk.text, /key=d_v2/)
    assert.equal(chunks.at(-1).reason.kind, 'stop')

    const saved = JSON.parse(await readFile(join(home, 'mistral-pool.json'), 'utf8'))
    assert.equal(saved.keys.find((k) => k.id === 'v1').status, 'exhausted')
    assert.equal(saved.keys.find((k) => k.id === 's1').status, 'active')

    saved.keys.find((k) => k.id === 'v2').status = 'exhausted'
    await writeFile(join(home, 'mistral-pool.json'), JSON.stringify(saved))
    await fetch(`http://127.0.0.1:${port}/__pool/action`, {
      method: 'POST',
      headers: { 'x-pi-pool': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reload' }),
    })

    const failChunks = await collect(
      runtime.streamAcp({
        provider: 'mistral-vibe',
        model: 'deepseek-v4-1-flash-1017',
        sessionId: 'sess-failover-2',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'still failing' }] }],
      }),
    )
    assert.equal(failChunks.at(-1).reason.kind, 'error')
    assert.equal(failChunks.at(-1).reason.failure.code, 'QUOTA')
  } finally {
    await runtime.dispose()
  }
})

test('ACP mode bridges parked tool calls, parallel batches, long-tool relay (pi_await_result), and incremental turns', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pool-acp-tools-'))
  await writeFile(
    join(home, 'mistral-pool.json'),
    JSON.stringify({
      version: 1,
      mode: 'acp',
      billingProbe: false,
      port: 0,
      upstream: 'https://api.mistral.ai',
      currentId: 'v1',
      pricing: { 'zai-glm-5-3-flash': { in: 1, out: 4, cached: 0.1 } },
      keys: [makeKey('v1', 300)],
    }),
  )
  const runtime = createPoolRuntime({
    home,
    vibeCommand: FAKE_VIBE_ACP,
    sourceVibeHome: join(home, 'no-src'),
    relayAfterMs: 80,
    parkSettleMs: 40,
  })
  await runtime.start()

  try {
    const tools = [
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
      { name: 'grep', description: 'Search text', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    ]
    const msg1 = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_TOOL' }] }

    const step1 = await collect(
      runtime.streamAcp({
        provider: 'mistral-vibe',
        model: 'zai-glm-5-3-flash',
        sessionId: 'sess-tools',
        tools,
        messages: [msg1],
      }),
    )
    assert.equal(step1.at(-1).reason.kind, 'tool-calls')
    const callBlock = step1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block
    assert.equal(callBlock.name, 'read')
    assert.deepEqual(step1.find((c) => c.type === 'usage').usage, { inputTokens: 100, outputTokens: 15, cacheReadTokens: 20 })

    // Delay > relayAfterMs (80ms) so fake-vibe-acp receives [PI_RELAY] and calls pi_await_result!
    await new Promise((r) => setTimeout(r, 140))

    const a1 = { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'mistral-vibe', model: 'zai-glm-5-3-flash' }, content: [callBlock] }
    const t1 = { id: 't1', role: 'tool', source: { kind: 'tool', callId: callBlock.id }, toolCallId: callBlock.id, content: [{ type: 'text', text: 'FILE_BODY' }] }
    const step2 = await collect(
      runtime.streamAcp({
        provider: 'mistral-vibe',
        model: 'zai-glm-5-3-flash',
        sessionId: 'sess-tools',
        tools,
        messages: [msg1, a1, t1],
      }),
    )
    assert.equal(step2.at(-1).reason.kind, 'stop')
    assert.equal(step2.find((c) => c.type === 'text-delta').text, 'tool:relayed:FILE_BODY')
    assert.deepEqual(step2.find((c) => c.type === 'usage').usage, { inputTokens: 80, outputTokens: 12, cacheReadTokens: 120 })

    const a2 = { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'mistral-vibe', model: 'zai-glm-5-3-flash' }, content: [{ type: 'text', text: 'tool:relayed:FILE_BODY' }] }
    const msg2 = { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_PARALLEL' }] }
    const step3 = await collect(
      runtime.streamAcp({
        provider: 'mistral-vibe',
        model: 'zai-glm-5-3-flash',
        sessionId: 'sess-tools',
        tools,
        messages: [msg1, a1, t1, a2, msg2],
      }),
    )
    assert.equal(step3.at(-1).reason.kind, 'tool-calls')
    const parallelCalls = step3.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call').map((c) => c.block)
    assert.equal(parallelCalls.length, 2)

    const a3 = { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'mistral-vibe', model: 'zai-glm-5-3-flash' }, content: parallelCalls }
    const t2 = { id: 't2', role: 'tool', source: { kind: 'tool', callId: parallelCalls[0].id }, toolCallId: parallelCalls[0].id, content: [{ type: 'text', text: 'A' }] }
    const t3 = { id: 't3', role: 'tool', source: { kind: 'tool', callId: parallelCalls[1].id }, toolCallId: parallelCalls[1].id, content: [{ type: 'text', text: 'B' }] }
    const step4 = await collect(
      runtime.streamAcp({
        provider: 'mistral-vibe',
        model: 'zai-glm-5-3-flash',
        sessionId: 'sess-tools',
        tools,
        messages: [msg1, a1, t1, a2, msg2, a3, t2, t3],
      }),
    )
    assert.equal(step4.at(-1).reason.kind, 'stop')
    assert.equal(step4.find((c) => c.type === 'text-delta').text, 'parallel:A+B')
  } finally {
    await runtime.dispose()
  }
})

test('ACP permission defense, cancellation, lifecycle TTLs, global coordinator, and orphan reaping', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pool-acp-life-'))
  const cacheDir = join(home, 'mistral-pool')
  await mkdir(join(cacheDir, 'runners', 'stale-runner'), { recursive: true })
  await writeFile(
    join(cacheDir, 'live-pids.json'),
    JSON.stringify([
      { pid: 44444, cmd: FAKE_VIBE_ACP, runnerDir: 'x' },
      { pid: 55555, cmd: '/usr/bin/other-app', runnerDir: 'y' },
    ]),
  )
  const killed = []
  const reaped = reapOrphanVibeProcesses(cacheDir, {
    platform: 'darwin',
    listProcesses: () => `  44444     1 node ${FAKE_VIBE_ACP}\n  55555     1 /usr/bin/other-app\n  66666   100 node ${FAKE_VIBE_ACP}\n`,
    killPid: (pid) => killed.push(pid),
  })
  assert.equal(reaped, 1)
  assert.deepEqual(killed, [44444])

  const runtime = new VibeAcpRuntime({
    piHome: home,
    cacheDir,
    sourceVibeHome: join(home, 'no-src'),
    getUpstream: () => 'https://api.mistral.ai',
    getVibeCommand: () => FAKE_VIBE_ACP,
    selectVibeKey: () => makeKey('v1', 300),
    exhaustKey: () => {},
    recordUsage: () => {},
    isSubagentSession: (sid) => sid.startsWith('sub-'),
    idleSessionTtlMs: 500,
    subagentSessionTtlMs: 30,
    globalSoftLimit: 2,
  })

  try {
    assert.equal(runtime.status().liveSessions, 0)

    const permChunks = await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'zai-glm-5-3',
      sessionId: 'main-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_PERMISSION' }] }],
    }))
    assert.equal(permChunks.find((c) => c.type === 'text-delta').text, 'perm:reject_once/allow_once')

    await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'zai-glm-5-3',
      sessionId: 'main-1',
      purpose: 'title',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }],
    }))
    assert.equal(runtime.status().liveSessions, 1)

    await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'zai-glm-5-3',
      sessionId: 'sub-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'sub work' }] }],
    }))
    assert.equal(runtime.status().liveSessions, 2)
    await new Promise((r) => setTimeout(r, 60))
    runtime.sweep(Date.now())
    assert.equal(runtime.status().liveSessions, 1)

    await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'zai-glm-5-3',
      sessionId: 'main-2',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'm2' }] }],
    }))
    await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'zai-glm-5-3',
      sessionId: 'main-3',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'm3' }] }],
    }))
    assert.ok(runtime.status().liveSessions <= 2)

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 120)
    const cancelChunks = await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'zai-glm-5-3',
      sessionId: 'main-cancel',
      signal: ac.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_SLOW_HANG' }] }],
    }))
    assert.equal(cancelChunks.at(-1).reason.kind, 'aborted')
  } finally {
    await runtime.dispose()
  }
})

function makeAcpImage(id, offloaded = false) {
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

test('ACP mode enforces 20-image budget across turns/tool screenshots, recovers from 3051, and surfaces -31007 guidance', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pool-acp-images-'))
  const exhaustedKeys = []
  const runtime = new VibeAcpRuntime({
    piHome: home,
    cacheDir: join(home, 'mistral-pool'),
    sourceVibeHome: join(home, 'no-src'),
    getUpstream: () => 'https://api.mistral.ai',
    getVibeCommand: () => FAKE_VIBE_ACP,
    selectVibeKey: () => makeKey('v1', 300),
    exhaustKey: (k, reason) => exhaustedKeys.push({ id: k.id, reason }),
    recordUsage: () => {},
    resolveImage: async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }),
    resolveImagePath: (ref) => `/ro/acp/${ref.name}`,
  })

  try {
    const history20 = []
    for (let t = 0; t < 5; t += 1) {
      history20.push({
        id: `u${t}`,
        role: 'user',
        source: { kind: 'user' },
        content: [
          ...Array.from({ length: 4 }, (_, j) => makeAcpImage(`t${t}i${j}`)),
          { type: 'text', text: `ECHO_IMAGE_COUNT:turn${t}` },
        ],
      })
      const chunks = await collect(runtime.stream({
        provider: 'mistral-vibe',
        model: 'deepseek-v4-1-flash-1017',
        sessionId: 'sess-img-turns',
        messages: [...history20],
      }))
      assert.equal(chunks.at(-1).reason.kind, 'stop')
      const reply = chunks.find((c) => c.type === 'text-delta').text
      assert.match(reply, /imgs=4/)
      history20.push({
        id: `a${t}`,
        role: 'assistant',
        source: { kind: 'model', provider: 'mistral-vibe', model: 'deepseek-v4-1-flash-1017' },
        content: [{ type: 'text', text: reply }],
      })
    }

    const history21 = [
      ...history20,
      {
        id: 'u5',
        role: 'user',
        source: { kind: 'user' },
        content: [makeAcpImage('t5i0'), { type: 'text', text: 'ECHO_IMAGE_COUNT:turn5' }],
      },
    ]
    const over21 = await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'deepseek-v4-1-flash-1017',
      sessionId: 'sess-img-turns',
      messages: history21,
    }))
    assert.equal(over21.at(-1).reason.kind, 'error')
    assert.equal(over21.at(-1).reason.failure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(over21.at(-1).reason.failure.offloadImages, 4)

    const retried21 = history21.map((m, idx) => (idx === 0
      ? { ...m, content: m.content.map((b) => (b.type === 'image' ? { ...b, offloaded: true } : b)) }
      : idx === history21.length - 1
        ? { ...m, content: m.content.map((b) => (b.type === 'text' ? { ...b, text: 'ECHO_IMAGE_COUNT:ECHO_RO_PATH:turn5' } : b)) }
        : m))
    const ok21 = await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'deepseek-v4-1-flash-1017',
      sessionId: 'sess-img-turns',
      messages: retried21,
    }))
    assert.equal(ok21.at(-1).reason.kind, 'stop')
    assert.match(ok21.find((c) => c.type === 'text-delta').text, /has_ctx=true:imgs=1:ro=\/ro\/acp\/t0i0\.png/)

    const reactive3051 = await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'deepseek-v4-1-flash-1017',
      sessionId: 'sess-3051',
      messages: [{
        id: 'r1',
        role: 'user',
        source: { kind: 'user' },
        content: [...Array.from({ length: 6 }, (_, i) => makeAcpImage(`r${i}`)), { type: 'text', text: 'TRIGGER_UPSTREAM_3051' }],
      }],
    }))
    assert.equal(reactive3051.at(-1).reason.kind, 'error')
    assert.equal(reactive3051.at(-1).reason.failure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(reactive3051.at(-1).reason.failure.offloadImages, 4)

    const tooManyLocal = await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'deepseek-v4-1-flash-1017',
      sessionId: 'sess-31007',
      messages: [{
        id: 'l1',
        role: 'user',
        source: { kind: 'user' },
        content: [...Array.from({ length: 10 }, (_, i) => makeAcpImage(`l${i}`)), { type: 'text', text: 'TRIGGER_VIBE_TOO_MANY_IMAGES' }],
      }],
    }))
    assert.equal(tooManyLocal.at(-1).reason.kind, 'error')
    assert.equal(tooManyLocal.at(-1).reason.failure.code, 'INVALID_REQUEST')
    assert.match(tooManyLocal.at(-1).reason.failure.message, /8 张图片/)
    assert.match(tooManyLocal.at(-1).reason.failure.message, /\/mistral mode direct/)
    assert.equal(exhaustedKeys.length, 0)
  } finally {
    await runtime.dispose()
  }
})

function sendRawHttpRequest(port, target) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    const chunks = []
    socket.once('error', reject)
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.once('connect', () => {
      socket.end(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
    })
  })
}

test('McpBridge answers 400 to malformed request targets without crashing and keeps serving', async () => {
  const bridge = new McpBridge({
    listTools: () => [],
    callTool: async () => ({ content: [] }),
  })
  await bridge.start()
  const port = Number(new URL(bridge.url).port)
  try {
    for (const target of ['//[', '//', 'http://[::1']) {
      const raw = await sendRawHttpRequest(port, target)
      assert.match(raw, /^HTTP\/1\.1 400 Bad Request/)
      assert.match(raw, /bad request target/)
    }
    assert.match(await sendRawHttpRequest(port, '/other'), /^HTTP\/1\.1 404 Not Found/)
    assert.match(await sendRawHttpRequest(port, '/mcp/unknown'), /^HTTP\/1\.1 401 Unauthorized/)
  } finally {
    await bridge.close()
  }
})

test('ACP permission gate rejects title spoofs, substring spoofs, session mismatches, and allow_always-only options', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pool-acp-perm-'))
  const cacheDir = join(home, 'cache-vibe')
  const runtime = new VibeAcpRuntime({
    piHome: home,
    cacheDir,
    sourceVibeHome: join(home, 'no-src'),
    getUpstream: () => 'https://api.mistral.ai',
    getVibeCommand: () => FAKE_VIBE_ACP,
    selectVibeKey: () => makeKey('v1', 300),
    exhaustKey: () => {},
    recordUsage: () => {},
  })
  try {
    const chunks = await collect(runtime.stream({
      provider: 'mistral-vibe',
      model: 'zai-glm-5-3',
      sessionId: 'perm-hardening',
      tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_PERMISSION_HARDENING' }] }],
    }))
    assert.equal(chunks.find((c) => c.type === 'text-delta')?.text, 'hardened:reject_once/reject_once/reject_once/reject_once/allow_once')
  } finally {
    await runtime.dispose()
  }
})
