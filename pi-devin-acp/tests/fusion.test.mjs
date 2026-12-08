/**
 * Unit and end-to-end runtime tests for Dual-Engine Fusion in pi-devin-acp:
 * config validation, preset normalization, Dual-Context Proxy Fusion
 * (Lead <-> Sidekick handoffs, sticky cache identity, step caps, error
 * recovery, mid-Sidekick user interruption, official `fusion-*` routing),
 * and per-role usage + cache TTL reporting.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { DevinRuntime } from '../lib/runtime.js'
import { CONFIG_VERSION, validateConfig } from '../lib/config.js'
import { encodeConnectFrame, takeConnectFrames } from '../lib/proxy/connect.js'
import {
  fieldMap, finishMessage, messageField, stringField, stringValue, submessage, varintField, varintValue,
} from '../lib/proxy/proto.js'
import { CLI_MODEL_CONFIGS_PATH } from '../lib/proxy/request.js'
import {
  FUSION_SIDEKICK_TOOL_NAME,
  normalizeFusionPresets,
  resolveFusionSpec,
} from '../lib/proxy/fusion.js'

const homes = []
function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'pi-devin-fusion-'))
  homes.push(home)
  return home
}

function writeKey(home, accountId, key) {
  const path = join(home, 'accounts', accountId, 'data', 'devin', 'credentials.toml')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `windsurf_api_key = "${key}"\n`)
}

function makeProxyRuntime({ home = freshHome(), fusionPresets = [], availableMemory, keepaliveTiming, fetchProxy, fetchProto, ...overrides } = {}) {
  const accounts = [{ id: 'a', displayName: '', enabled: true, visibleModels: [], priority: 1, weight: 1 }]
  const config = {
    provider: 'devin',
    displayName: '',
    modelDisplayNames: {},
    command: '/bin/false',
    env: {},
    home,
    accounts,
    configVersion: CONFIG_VERSION,
    engineMode: 'proxy',
    cacheKeepalive: '30m',
    defaultMode: 'auto',
    permissionPolicy: 'auto-allow',
    contextWindow: 0,
    visibleModels: [],
    fusionPresets,
    quotaEnabled: false,
    quotaRefreshMs: 120_000,
    maxLiveSessions: 4,
    idleSessionTtlMs: 600_000,
    subagentSessionTtlMs: 45_000,
    idleProcessTtlMs: 600_000,
    handshakeTimeoutMs: 5_000,
    sessionSetupTimeoutMs: 5_000,
    warmup: false,
    ...overrides,
  }
  const host = {
    command: () => '/bin/false',
    cwd: () => home,
    env: () => ({ PI_DEVIN_ACP_HOME: home }),
    spawn: async () => { throw new Error('proxy Fusion must never spawn devin acp') },
    runCommand: async () => ({ code: 1, stdout: '', stderr: '' }),
    resolveImage: async () => undefined,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
    ...availableMemory !== undefined ? { availableMemory } : {},
    ...keepaliveTiming !== undefined ? { keepaliveTiming } : {},
    ...fetchProxy !== undefined ? { fetchProxy } : {},
    ...fetchProto !== undefined ? { fetchProto } : {},
  }
  return { runtime: new DevinRuntime(host, config), home }
}

function replyBytes({ text, thinking, toolCalls = [], stopReason, input = 10, output = 5, cacheWrite, cacheRead } = {}) {
  const fields = []
  if (text) fields.push(...stringField(3, text))
  if (thinking) fields.push(...stringField(9, thinking))
  if (stopReason !== undefined && stopReason !== 0) fields.push(...varintField(5, stopReason))
  for (const call of toolCalls) {
    fields.push(...messageField(6, (nested) => {
      nested.push(
        ...stringField(1, call.id),
        ...stringField(2, call.name),
        ...stringField(3, call.argumentsJson),
      )
    }))
  }
  fields.push(...messageField(7, (u) => {
    u.push(...varintField(2, input), ...varintField(3, output))
    if (cacheWrite !== undefined) u.push(...varintField(4, cacheWrite))
    if (cacheRead !== undefined) u.push(...varintField(5, cacheRead))
  }))
  return finishMessage(fields)
}

function decodeProxyRequest(init) {
  const [frame] = takeConnectFrames({ bytes: Uint8Array.from(init.body) })
  const map = fieldMap(frame.body)
  return {
    fingerprint: stringValue(submessage(map, 1), 31) ?? '',
    systemPrompt: stringValue(map, 2) ?? '',
    trajectoryId: stringValue(submessage(map, 15), 1) ?? '',
    cascadeId: stringValue(map, 16) ?? '',
    modelUid: stringValue(map, 21) ?? '',
    toolNames: (map.get(10) ?? []).map(f => stringValue(fieldMap(f.bytes), 1) ?? ''),
    prompts: (map.get(3) ?? []).map((f) => {
      const p = fieldMap(f.bytes)
      return {
        id: stringValue(p, 1) ?? '',
        source: Number(varintValue(p, 2) ?? 0n),
        text: stringValue(p, 3) ?? '',
        toolCallId: stringValue(p, 7) ?? '',
        isError: Number(varintValue(p, 9) ?? 0n) !== 0,
      }
    }),
  }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function assertMonotonicBalancedBlocks(chunks) {
  const open = new Set()
  const started = []
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') {
      assert.equal(open.has(chunk.index), false, `duplicate block-start index ${chunk.index}`)
      if (started.length > 0) assert.ok(chunk.index > started.at(-1), `non-monotonic index ${chunk.index}`)
      open.add(chunk.index)
      started.push(chunk.index)
    } else if (chunk.type === 'block-end') {
      assert.equal(open.delete(chunk.index), true, `unmatched block-end index ${chunk.index}`)
    }
  }
  assert.equal(open.size, 0, 'all started blocks must be closed')
}

const sampleTools = [
  { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
]
const userMsg = (text, id = `u-${text}`) => ({ id, role: 'user', content: [{ type: 'text', text }] })
const toolResultMsg = (callId, text, id = `tr-${callId}`) => ({ id, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] })

test.after(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }) })

test('Pi Fusion preset normalization, spec resolution, and validateConfig filtering', () => {
  const normalized = normalizeFusionPresets([
    { id: '', name: '  Opus + SWE  ', leadModel: 'claude-opus-5-5', leadEffort: 'high', sidekickModel: 'swe-2-1', sidekickEffort: 'low', maxSidekickSteps: 8, sidekickPrompt: '  run tests ', enabled: true },
    { id: '', name: 'Opus + SWE', leadModel: 'claude-opus-5-5', sidekickModel: 'swe-2-1', enabled: true },
    { id: 'bad-id', name: 'Ignored nested', leadModel: 'fusion-a-sidekick-b', sidekickModel: 'swe-2', enabled: true },
  ])
  assert.equal(normalized.length, 2)
  assert.equal(normalized[0].id, 'custom-fusion-opus-swe')
  assert.equal(normalized[1].id, 'custom-fusion-opus-swe-2')
  assert.equal(normalized[0].maxSidekickSteps, 8)
  assert.equal(normalized[1].maxSidekickSteps, undefined)
  assert.equal(normalized[0].sidekickPrompt, 'run tests')

  const customSpec = resolveFusionSpec('custom-fusion-opus-swe', normalized)
  const autoSpec = resolveFusionSpec('custom-fusion-opus-swe-2', normalized)
  assert.ok(customSpec && autoSpec)
  assert.equal(autoSpec.maxSidekickSteps, 0)
  assert.equal(customSpec.custom, true)
  assert.equal(customSpec.leadModel, 'claude-opus-5-5')
  assert.equal(customSpec.leadEffort, 'high')
  assert.equal(customSpec.sidekickModel, 'swe-2-1')
  assert.equal(customSpec.sidekickEffort, 'low')

  const officialSpec = resolveFusionSpec('fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium', normalized)
  assert.ok(officialSpec)
  assert.equal(officialSpec.custom, false)
  assert.equal(officialSpec.leadModel, 'claude-opus-5-5-medium')
  assert.equal(officialSpec.sidekickModel, 'swe-2-1-medium')

  const validated = validateConfig({
    fusionPresets: [
      { id: 'bad-prefix', name: 'A', leadModel: 'gpt-6-2-astra', sidekickModel: 'swe-2-1', maxSidekickSteps: 150 },
      { id: '', name: 'Auto', leadModel: 'gpt-6-2-astra', sidekickModel: 'swe-2-1' },
      { leadModel: '', sidekickModel: 'swe-2-1' },
    ],
  })
  assert.equal(validated.fusionPresets.length, 2)
  assert.equal(validated.fusionPresets[0].id, '')
  assert.equal(validated.fusionPresets[0].maxSidekickSteps, 100)
  assert.equal(validated.fusionPresets[1].maxSidekickSteps, undefined)
})

test('Pi Dual-context Proxy Fusion runs multi-step Sidekick delegation, sticky cache, and Lead/Sidekick accounting', async () => {
  const home = freshHome()
  writeKey(home, 'a', 'key-a')
  const captured = []
  let seq = 0

  const configsPayload = finishMessage([
    ...messageField(1, (cfg) => {
      cfg.push(
        ...stringField(22, 'claude-opus-5-5-medium'),
        ...messageField(23, (info) => { info.push(...stringField(23, 'claude-opus-5-5')) }),
        ...messageField(35, (traits) => {
          traits.push(...messageField(1, (ka) => { ka.push(...varintField(2, 1680), ...varintField(3, 2)) }))
        }),
      )
    }),
  ])

  const { runtime } = makeProxyRuntime({
    home,
    fetchProto: async (url) => (url.endsWith(CLI_MODEL_CONFIGS_PATH) ? { status: 200, body: configsPayload } : { status: 404 }),
    fetchProxy: async (_url, init) => {
      const req = decodeProxyRequest(init)
      captured.push(req)
      seq += 1
      let body
      if (seq === 1) {
        body = replyBytes({
          thinking: 'Delegate to Sidekick.',
          stopReason: 10,
          toolCalls: [{ id: 'fs-1', name: FUSION_SIDEKICK_TOOL_NAME, argumentsJson: JSON.stringify({ task: 'Read foo.ts', context: 'Check exports' }) }],
          input: 100,
          output: 20,
          cacheRead: 50,
        })
      } else if (seq === 2) {
        body = replyBytes({
          thinking: 'Reading foo.ts.',
          text: 'Inspecting foo.ts.',
          stopReason: 10,
          toolCalls: [{ id: 'host-read-1', name: 'read_file', argumentsJson: JSON.stringify({ path: 'foo.ts' }) }],
          input: 40,
          output: 12,
        })
      } else if (seq === 3) {
        body = replyBytes({ text: 'foo.ts exports alpha().', input: 15, output: 18, cacheRead: 45 })
      } else if (seq === 4) {
        body = replyBytes({ text: 'Reviewed: foo.ts exports alpha().', input: 25, output: 15, cacheRead: 110 })
      } else {
        body = replyBytes({ text: 'Direct follow-up.', input: 10, output: 8, cacheRead: 150 })
      }
      return {
        status: 200,
        stream: (async function* () {
          yield encodeConnectFrame(body)
          yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
        })(),
      }
    },
  })

  try {
    await runtime.refreshAccounts()
    await runtime.refreshModelCacheTtls(true)
    runtime.configure({
      fusionPresets: [{
        id: '',
        name: 'Opus + SWE-2.1',
        leadModel: 'claude-opus-5-5',
        leadEffort: 'high',
        sidekickModel: 'swe-2-1',
        sidekickEffort: 'low',
        maxSidekickSteps: 4,
        sidekickPrompt: 'Verify after reading.',
        enabled: true,
      }],
    })
    const [stored] = runtime.storedFusionPresets()
    assert.equal(stored.id, 'custom-fusion-opus-swe-2.1')

    const sysMsg = { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'Workspace is /repo.' }] }
    const u1 = userMsg('Explain foo.ts', 'u-1')
    const step1 = await collect(runtime.stream({
      provider: 'devin', model: stored.id, sessionId: 'sess-pi-fusion-1',
      system: 'Base prompt', messages: [sysMsg, u1], tools: sampleTools,
    }))
    assertMonotonicBalancedBlocks(step1)
    const step1ToolCalls = step1.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
    assert.equal(step1ToolCalls.length, 1)
    assert.equal(step1ToolCalls[0].name, 'read_file')
    assert.match(captured[1].systemPrompt, /User execution rules: Verify after reading\./)
    assert.match(captured[1].systemPrompt, /Workspace is \/repo\./)

    const aRead = { id: 'a-read', role: 'assistant', content: [{ type: 'text', text: 'Inspecting foo.ts.' }, step1ToolCalls[0]] }
    const trRead = toolResultMsg('host-read-1', 'export function alpha() {}')
    const step2 = await collect(runtime.stream({
      provider: 'devin', model: stored.id, sessionId: 'sess-pi-fusion-1',
      system: 'Base prompt', messages: [sysMsg, u1, aRead, trRead], tools: sampleTools,
    }))
    assertMonotonicBalancedBlocks(step2)
    assert.equal(step2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Reviewed: foo.ts exports alpha().')

    const aFinal = { id: 'a-final', role: 'assistant', content: [{ type: 'text', text: 'Reviewed: foo.ts exports alpha().' }] }
    const u2 = userMsg('Thanks!', 'u-2')
    const step3 = await collect(runtime.stream({
      provider: 'devin', model: stored.id, sessionId: 'sess-pi-fusion-1',
      system: 'Base prompt', messages: [sysMsg, u1, aRead, trRead, aFinal, u2], tools: sampleTools,
    }))
    assert.equal(step3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Direct follow-up.')
    assert.equal(captured[4].cascadeId, captured[0].cascadeId)
    assert.equal(captured[4].prompts[0].id, captured[0].prompts[0].id)

    const usage = runtime.usage('sess-pi-fusion-1')
    assert.ok(usage?.fusion)
    assert.equal(usage.fusion.leadTurns, 3)
    assert.equal(usage.fusion.sidekickTurns, 2)
    const cache = runtime.cacheStatus('sess-pi-fusion-1')
    assert.ok(cache)
    assert.equal(cache.ttlMs, 1_680_000)
    assert.equal(cache.model, 'claude-opus-5-5')
  } finally {
    await runtime.dispose()
  }
})

test('Pi Proxy Fusion handles maxSidekickSteps=1 cap, Sidekick failure recovery, user interruption, and official fusion-* ids', async () => {
  const home = freshHome()
  writeKey(home, 'a', 'key-a')
  let phase = 'stepcap'
  let callNum = 0

  const { runtime } = makeProxyRuntime({
    home,
    fusionPresets: [{
      id: 'custom-fusion-cap-test', name: 'Cap Test',
      leadModel: 'claude-opus-5-5', sidekickModel: 'swe-2-1', maxSidekickSteps: 1, enabled: true,
    }],
    fetchProxy: async (_url, init) => {
      const req = decodeProxyRequest(init)
      callNum += 1
      if (phase === 'stepcap') {
        if (callNum === 1) {
          return {
            status: 200,
            stream: (async function* () {
              yield encodeConnectFrame(replyBytes({ stopReason: 10, toolCalls: [{ id: 'fs-cap', name: FUSION_SIDEKICK_TOOL_NAME, argumentsJson: '{"task":"Loop"}' }] }))
              yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
            })(),
          }
        }
        if (callNum === 2) {
          return {
            status: 200,
            stream: (async function* () {
              yield encodeConnectFrame(replyBytes({ stopReason: 10, toolCalls: [{ id: 'sk-1', name: 'read_file', argumentsJson: '{"path":"a.ts"}' }] }))
              yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
            })(),
          }
        }
        if (callNum === 3) {
          assert.deepEqual(req.toolNames, [])
          return {
            status: 200,
            stream: (async function* () {
              yield encodeConnectFrame(replyBytes({ text: 'Cap wrap-up.' }))
              yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
            })(),
          }
        }
        return {
          status: 200,
          stream: (async function* () {
            yield encodeConnectFrame(replyBytes({ text: 'Lead finished after cap.' }))
            yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
          })(),
        }
      }
      if (phase === 'sidekick-fail') {
        if (callNum === 1) {
          return {
            status: 200,
            stream: (async function* () {
              yield encodeConnectFrame(replyBytes({ stopReason: 10, toolCalls: [{ id: 'fs-fail', name: FUSION_SIDEKICK_TOOL_NAME, argumentsJson: '{"task":"Fail"}' }] }))
              yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
            })(),
          }
        }
        if (callNum === 2) return { status: 500, stream: (async function* () {})() }
        assert.equal(req.prompts.at(-1).isError, true)
        return {
          status: 200,
          stream: (async function* () {
            yield encodeConnectFrame(replyBytes({ text: 'Recovered in Lead.' }))
            yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
          })(),
        }
      }
      if (phase === 'interrupt') {
        if (callNum === 1) {
          return {
            status: 200,
            stream: (async function* () {
              yield encodeConnectFrame(replyBytes({ stopReason: 10, toolCalls: [{ id: 'fs-int', name: FUSION_SIDEKICK_TOOL_NAME, argumentsJson: '{"task":"Inspect"}' }] }))
              yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
            })(),
          }
        }
        if (callNum === 2) {
          return {
            status: 200,
            stream: (async function* () {
              yield encodeConnectFrame(replyBytes({ stopReason: 10, toolCalls: [{ id: 'sk-int', name: 'read_file', argumentsJson: '{"path":"b.ts"}' }] }))
              yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
            })(),
          }
        }
        assert.equal(req.prompts.filter(p => p.source === 1).length, 2)
        return {
          status: 200,
          stream: (async function* () {
            yield encodeConnectFrame(replyBytes({ text: 'Answered new user prompt.' }))
            yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
          })(),
        }
      }
      if (callNum === 1) {
        assert.equal(req.modelUid, 'claude-opus-5-5-medium')
        return {
          status: 200,
          stream: (async function* () {
            yield encodeConnectFrame(replyBytes({ stopReason: 10, toolCalls: [{ id: 'fs-off', name: FUSION_SIDEKICK_TOOL_NAME, argumentsJson: '{"task":"Run"}' }] }))
            yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
          })(),
        }
      }
      if (callNum === 2) {
        assert.equal(req.modelUid, 'swe-2-1-medium')
        return {
          status: 200,
          stream: (async function* () {
            yield encodeConnectFrame(replyBytes({ text: 'Done.' }))
            yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
          })(),
        }
      }
      return {
        status: 200,
        stream: (async function* () {
          yield encodeConnectFrame(replyBytes({ text: 'Official Fusion in proxy mode ok.' }))
          yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
        })(),
      }
    },
  })

  try {
    await runtime.refreshAccounts()

    const s1 = await collect(runtime.stream({ provider: 'devin', model: 'custom-fusion-cap-test', sessionId: 'sess-cap', messages: [userMsg('Go', 'u-1')], tools: sampleTools }))
    assert.equal(s1.at(-1).reason.kind, 'tool-calls')
    const s2 = await collect(runtime.stream({ provider: 'devin', model: 'custom-fusion-cap-test', sessionId: 'sess-cap', messages: [userMsg('Go', 'u-1'), toolResultMsg('sk-1', 'ok')], tools: sampleTools }))
    assert.equal(s2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Lead finished after cap.')

    phase = 'sidekick-fail'
    callNum = 0
    const sFail = await collect(runtime.stream({ provider: 'devin', model: 'custom-fusion-cap-test', sessionId: 'sess-fail', messages: [userMsg('Go', 'u-2')], tools: sampleTools }))
    assert.equal(sFail.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Recovered in Lead.')

    phase = 'interrupt'
    callNum = 0
    await collect(runtime.stream({ provider: 'devin', model: 'custom-fusion-cap-test', sessionId: 'sess-int', messages: [userMsg('Go', 'u-3')], tools: sampleTools }))
    const sInt = await collect(runtime.stream({ provider: 'devin', model: 'custom-fusion-cap-test', sessionId: 'sess-int', messages: [userMsg('Go', 'u-3'), { id: 'a-old', role: 'assistant', content: [{ type: 'text', text: 'cancelled' }] }, userMsg('New direction', 'u-4')], tools: sampleTools }))
    assert.equal(sInt.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Answered new user prompt.')

    phase = 'official'
    callNum = 0
    const sOff = await collect(runtime.stream({ provider: 'devin', model: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium', sessionId: 'sess-off', messages: [userMsg('Go', 'u-5')], tools: sampleTools }))
    assert.equal(sOff.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Official Fusion in proxy mode ok.')
  } finally {
    await runtime.dispose()
  }
})

test('Pi Proxy Fusion preserves sticky Lead identity across >60s in-flight streams and low-memory sweeps, and cleans up completed Sidekick sessions', async () => {
  const home = freshHome()
  writeKey(home, 'a', 'key-a')
  const captured = []
  let seq = 0
  let releaseCall1
  const call1InFlight = new Promise((resolve) => { releaseCall1 = resolve })
  let continueCall1
  const allowCall1Finish = new Promise((resolve) => { continueCall1 = resolve })

  const { runtime } = makeProxyRuntime({
    home,
    idleSessionTtlMs: 480_000,
    availableMemory: () => 98 * 1024 * 1024,
    fusionPresets: [{
      id: 'custom-fusion-sticky-sweep',
      name: 'Sticky Sweep',
      leadModel: 'claude-opus-5-5',
      leadEffort: 'medium',
      sidekickModel: 'swe-2-1',
      sidekickEffort: 'medium',
      maxSidekickSteps: 0,
      sidekickPrompt: '',
      enabled: true,
    }],
    fetchProxy: async (_url, init) => {
      const req = decodeProxyRequest(init)
      captured.push(req)
      seq += 1
      const current = seq
      return {
        status: 200,
        stream: (async function* () {
          if (current === 1) {
            releaseCall1()
            await allowCall1Finish
            yield encodeConnectFrame(replyBytes({
              stopReason: 10,
              toolCalls: [{ id: 'sk-1', name: FUSION_SIDEKICK_TOOL_NAME, argumentsJson: '{"task":"Check file"}' }],
            }))
          } else if (current === 2) {
            yield encodeConnectFrame(replyBytes({
              stopReason: 10,
              toolCalls: [{ id: 'host-1', name: 'read_file', argumentsJson: '{"path":"a.ts"}' }],
            }))
          } else if (current === 3) {
            yield encodeConnectFrame(replyBytes({ text: 'Done inspecting a.ts.' }))
          } else if (current === 4) {
            yield encodeConnectFrame(replyBytes({ text: 'Lead finished turn 1.' }))
          } else {
            yield encodeConnectFrame(replyBytes({ text: 'Lead finished turn 2.' }))
          }
          yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
        })(),
      }
    },
  })

  try {
    await runtime.refreshAccounts()
    const t1Task = collect(runtime.stream({
      provider: 'devin',
      model: 'custom-fusion-sticky-sweep',
      sessionId: 'sess-fusion-sticky',
      messages: [userMsg('Start fusion', 'u-f1')],
      tools: sampleTools,
    }))
    await call1InFlight

    const fusionState = runtime.fusionStates.get('main:sess-fusion-sticky')
    const leadEntry = runtime.proxySessions.get('main:sess-fusion-sticky:lead')
    assert.ok(fusionState && leadEntry)
    assert.equal(fusionState.inFlight, 1)
    assert.equal(leadEntry.inFlight, 1)

    fusionState.lastUsed = Date.now() - 180_000
    leadEntry.lastUsed = Date.now() - 180_000
    runtime.sweep()
    assert.equal(runtime.fusionStates.has('main:sess-fusion-sticky'), true)
    assert.equal(runtime.proxySessions.has('main:sess-fusion-sticky:lead'), true)

    continueCall1()
    const t1 = await t1Task
    assert.equal(t1.at(-1).reason.kind, 'tool-calls')
    assert.equal(runtime.proxySessions.has('main:sess-fusion-sticky:sidekick'), true)

    const sidekickEntry = runtime.proxySessions.get('main:sess-fusion-sticky:sidekick')
    fusionState.lastUsed = Date.now() - 240_000
    leadEntry.lastUsed = Date.now() - 240_000
    sidekickEntry.lastUsed = Date.now() - 240_000
    runtime.sweep()
    assert.equal(runtime.fusionStates.has('main:sess-fusion-sticky'), true)
    assert.equal(runtime.proxySessions.has('main:sess-fusion-sticky:lead'), true)
    assert.equal(runtime.proxySessions.has('main:sess-fusion-sticky:sidekick'), true)

    const t2 = await collect(runtime.stream({
      provider: 'devin',
      model: 'custom-fusion-sticky-sweep',
      sessionId: 'sess-fusion-sticky',
      messages: [userMsg('Start fusion', 'u-f1'), toolResultMsg('host-1', 'file body')],
      tools: sampleTools,
    }))
    assert.equal(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Lead finished turn 1.')
    assert.equal(runtime.proxySessions.has('main:sess-fusion-sticky:sidekick'), false, 'completed sidekick session is removed')
    assert.equal(fusionState.inFlight, 0)
    assert.equal(leadEntry.inFlight, 0)

    fusionState.lastUsed = Date.now() - 240_000
    leadEntry.lastUsed = Date.now() - 240_000
    runtime.sweep()

    const t3 = await collect(runtime.stream({
      provider: 'devin',
      model: 'custom-fusion-sticky-sweep',
      sessionId: 'sess-fusion-sticky',
      messages: [
        userMsg('Start fusion', 'u-f1'),
        { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'Lead finished turn 1.' }] },
        userMsg('Follow up', 'u-f2'),
      ],
      tools: sampleTools,
    }))
    assert.equal(t3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Lead finished turn 2.')
    assert.equal(captured.length, 5)
    assert.equal(captured[0].fingerprint, captured[3].fingerprint)
    assert.equal(captured[0].trajectoryId, captured[3].trajectoryId)
    assert.equal(captured[0].cascadeId, captured[3].cascadeId)
    assert.equal(captured[0].fingerprint, captured[4].fingerprint)
    assert.equal(captured[0].trajectoryId, captured[4].trajectoryId)
    assert.equal(captured[0].cascadeId, captured[4].cascadeId)
  } finally {
    await runtime.dispose()
  }
})
