// Unit and end-to-end tests for dual-window quota rotation (weekly + 5-hour),
// proactive low-quota switching, streamed Individual quota notice interception,
// and seamless post-reasoning Pi streamSimple failover.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConfig } from '../lib/config.js'
import { classifyAgentNotice } from '../lib/conversation.js'
import { buildPiModels, createPiStreamSimple } from '../lib/pi-bridge.js'
import {
  blockingExhaustedBucket,
  effectiveRemainingFraction,
  isBucketActive,
  isShortBucket,
  QUOTA_EXHAUSTED_FRACTION,
} from '../lib/quota.js'
import { AntigravityRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-agy.mjs')
const runtimes = []

function account(id, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), `pi-agy-qrot-${id}-`))
  mkdirSync(join(root, 'gemini', 'agy'), { recursive: true })
  writeFileSync(join(root, 'gemini', 'agy', 'antigravity-oauth-token'), JSON.stringify({ id_token_email: `${id}@example.com` }))
  return {
    root,
    homeDir: join(root, 'home'),
    geminiDir: join(root, 'gemini'),
    profile: { id, displayName: `${id} account`, home: root, enabled: true, env: {}, contextWindow: 0, visibleModels: [], ...extra },
  }
}

function makeRuntime({
  home = mkdtempSync(join(tmpdir(), 'pi-agy-qrot-runtime-')),
  accounts = [],
  envByHome = {},
  usageByHome = {},
  quotaSwitchThreshold = 5,
  quotaTtlMs = 60_000,
} = {}) {
  const infos = []
  const warnings = []
  const config = {
    ...defaultConfig(),
    command: fake,
    home,
    accounts: accounts.map(entry => entry.profile),
    autoPatch: false,
    patchScript: join(home, 'missing.py'),
    parkSettleMs: 80,
    keepAliveMs: 1_000,
    warmup: false,
    quotaTtlMs,
    quotaSource: 'cli',
    quotaSwitchThreshold,
  }
  const runtime = new AntigravityRuntime({
    config,
    spawnAcp: (argv, cwd, env) => {
      const childEnv = { ...process.env, ...env }
      delete childEnv.FAKE_AGY_FAIL
      delete childEnv.FAKE_AGY_PLAN
      childEnv.FAKE_AGY_EXTRA_MODELS = 'gemini-4-neon'
      childEnv.FAKE_AGY_LOG = join(env?.HOME ?? home, 'prompts.jsonl')
      if (env?.HOME !== undefined && envByHome[env.HOME] !== undefined) Object.assign(childEnv, envByHome[env.HOME])
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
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
    runCommand: async (argv, _timeoutMs, env) => {
      if (argv.includes('--version')) return { code: 0, stdout: 'fake-agy 1.5.28', stderr: '' }
      if (argv.includes('find-generic-password')) return { code: 1, stdout: '', stderr: 'not found' }
      if (argv.includes('/usage')) {
        const groups = typeof usageByHome === 'function'
          ? usageByHome(env?.HOME)
          : (env?.HOME !== undefined ? usageByHome[env.HOME] : undefined)
        if (groups !== undefined) {
          return { code: 0, stdout: JSON.stringify({ command: { data: { groups } } }), stderr: '' }
        }
      }
      return { code: 0, stdout: '{}', stderr: '' }
    },
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: {
      info: message => { infos.push(message) },
      warn: message => { warnings.push(message) },
    },
    onModelsChanged: () => undefined,
    autoRefreshOnBoot: false,
  })
  runtimes.push(runtime)
  const prompts = (entry) => {
    const file = join(entry.homeDir, 'prompts.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  }
  return { runtime, infos, warnings, prompts }
}

after(async () => { for (const runtime of runtimes) await runtime.dispose() })

const sys = { id: 'sys', role: 'system', content: [{ type: 'text', text: 'You are Pi.' }], source: { kind: 'system-prompt' } }
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (id, content) => ({ id, role: 'assistant', content, source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}
const finishOf = chunks => chunks.at(-1)
const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
const assistantFrom = (id, chunks) => assistant(id, chunks.filter(c => c.type === 'block-end').map(c => c.block))

function geminiUsageGroups({ weekly, fiveHour, weeklyReset, fiveHourReset }) {
  return [{
    name: 'Gemini',
    description: 'Gemini models',
    buckets: [
      { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: weekly, reset_time: weeklyReset },
      { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: fiveHour, reset_time: fiveHourReset },
    ],
  }]
}

test('quota bucket helpers detect 5h exhaustion independently of weekly remainder and ignore elapsed/disabled windows', () => {
  const now = Date.parse('2026-12-12T00:00:00Z')
  const in2h = '2026-12-12T02:00:00Z'
  const in6d = '2026-12-18T00:00:00Z'
  const past = '2026-12-11T23:00:00Z'

  assert.equal(isShortBucket({ id: 'gemini-5h', window: '5h', name: '5h' }), true)
  assert.equal(isShortBucket({ id: 'gemini-weekly', window: 'weekly', name: 'Weekly' }), false)
  assert.equal(isBucketActive({ id: 'a', name: '5h', window: '5h', remainingFraction: 0, resetTime: in2h }, now), true)
  assert.equal(isBucketActive({ id: 'a', name: '5h', window: '5h', remainingFraction: 0, resetTime: past }, now), false)

  const group = {
    kind: 'gemini',
    name: 'Gemini',
    description: '',
    buckets: [
      { id: 'w', name: 'Weekly', window: 'weekly', remainingFraction: 0.61, resetTime: in6d },
      { id: 'h', name: '5h', window: '5h', remainingFraction: 0, resetTime: in2h },
    ],
  }
  const blocked = blockingExhaustedBucket(group, now, QUOTA_EXHAUSTED_FRACTION)
  assert.equal(blocked?.kind, 'short')
  assert.equal(blocked?.bucket.id, 'h')
  assert.equal(effectiveRemainingFraction(group, now), 0)
})

test('classifyAgentNotice intercepts Individual quota reached notices across chunks and preserves ordinary prose', () => {
  assert.deepEqual(classifyAgentNotice('\n⚠️ ', false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice('\n⚠️ Ind', false), { kind: 'hold' })
  const complete = classifyAgentNotice(
    '\n⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h44m7s.\n',
    false,
  )
  assert.equal(complete.kind, 'error')
  assert.equal(complete.code, 'QUOTA')
  assert.match(complete.message, /Individual quota reached.*Resets in 1h44m7s\./)
  assert.deepEqual(
    classifyAgentNotice('Individual quota reached means the 5-hour cap was hit.', true),
    { kind: 'emit' },
  )
})

test('5-hour 0% with weekly 61% parks the sticky P1 account until 5h reset and rotates the next step to P2', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const weeklyReset = new Date(Date.now() + 6 * 86_400_000).toISOString()
  const fiveHourReset = new Date(Date.now() + 102 * 60_000).toISOString()
  let aFiveHour = 0.8
  const { runtime, prompts } = makeRuntime({
    accounts: [a, b],
    usageByHome: (homeDir) => {
      if (homeDir === a.homeDir) return geminiUsageGroups({ weekly: 0.61, fiveHour: aFiveHour, weeklyReset, fiveHourReset })
      if (homeDir === b.homeDir) return geminiUsageGroups({ weekly: 0.9, fiveHour: 0.85, weeklyReset, fiveHourReset })
      return undefined
    },
  })
  const base = { provider: 'antigravity', model: 'gemini-4-neon', sessionId: 'PI-QROT-5H' }

  const s1 = await collect(runtime.stream({ ...base, messages: [sys, user('u1', 'turn one')] }))
  assert.equal(finishOf(s1).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'a')

  aFiveHour = 0
  await runtime.quotaFor('a', true)
  const rowA = runtime.status().accounts.find(r => r.id === 'a')
  assert.equal(rowA.cooldowns.length, 1)
  assert.equal(rowA.cooldowns[0].family, 'gemini')

  const s2 = await collect(runtime.stream({
    ...base,
    messages: [sys, user('u1', 'turn one'), assistantFrom('a1', s1), user('u2', 'turn two')],
  }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'b')
  assert.equal(prompts(b).length, 1)

  aFiveHour = 1
  await runtime.quotaFor('a', true)
  assert.deepEqual(runtime.status().accounts.find(r => r.id === 'a').cooldowns, [])
})

test('proactive quotaSwitchThreshold rotates low accounts and falls back when every account is below reserve', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const weeklyReset = new Date(Date.now() + 6 * 86_400_000).toISOString()
  const fiveHourReset = new Date(Date.now() + 90 * 60_000).toISOString()
  let bFiveHour = 0.8
  const { runtime } = makeRuntime({
    accounts: [a, b],
    quotaSwitchThreshold: 5,
    usageByHome: (homeDir) => {
      if (homeDir === a.homeDir) return geminiUsageGroups({ weekly: 0.7, fiveHour: 0.03, weeklyReset, fiveHourReset })
      if (homeDir === b.homeDir) return geminiUsageGroups({ weekly: 0.9, fiveHour: bFiveHour, weeklyReset, fiveHourReset })
      return undefined
    },
  })
  await runtime.quotaFor('a', true)
  await runtime.quotaFor('b', true)

  const s1 = await collect(runtime.stream({
    provider: 'antigravity', model: 'gemini-4-neon', sessionId: 'PI-PROACTIVE', messages: [sys, user('u1', 'first')],
  }))
  assert.equal(finishOf(s1).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'b')

  runtime.configure({ quotaSwitchThreshold: 0 })
  const s2 = await collect(runtime.stream({
    provider: 'antigravity', model: 'gemini-4-neon', sessionId: 'PI-ZERO', messages: [sys, user('u1', 'stay P1')],
  }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'a')

  runtime.configure({ quotaSwitchThreshold: 5 })
  bFiveHour = 0.02
  await runtime.quotaFor('b', true)
  const s3 = await collect(runtime.stream({
    provider: 'antigravity', model: 'gemini-4-neon', sessionId: 'PI-ALL-LOW', messages: [sys, user('u1', 'fallback')],
  }))
  assert.equal(finishOf(s3).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'a')
})

test('streamed Individual quota reached notice fails over cleanly and post-reasoning quota recovers in-stream via createPiStreamSimple', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const { runtime } = makeRuntime({
    accounts: [a, b],
    envByHome: {
      [a.homeDir]: {
        FAKE_AGY_PLAN: JSON.stringify([
          {
            thought: 'XHigh reasoning before quota hit...',
            chunks: ['\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h 42m.\n'],
          },
        ]),
      },
      [b.homeDir]: {
        FAKE_AGY_PLAN: JSON.stringify([{ text: 'seamlessly recovered on account b' }]),
      },
    },
  })

  const [neon] = buildPiModels(runtime).filter(m => m.id === 'gemini-4-neon')
  const delays = []
  const streamSimple = createPiStreamSimple({
    runtime,
    getSessionId: () => 'pi-e2e-post-emit-failover',
    sleep: async (ms) => { delays.push(ms); return true },
  })

  const before = Date.now()
  const evStream = streamSimple(neon, {
    messages: [
      { role: 'system', content: 'You are Pi.', timestamp: 1 },
      { role: 'user', content: 'give me more scenarios', timestamp: 2 },
    ],
  }, { reasoning: 'xhigh' })
  for await (const _ev of evStream) { /* drain */ }
  const result = await evStream.result()

  assert.equal(result.stopReason, 'stop')
  assert.equal(result.content.find(c => c.type === 'text')?.text, 'seamlessly recovered on account b')
  assert.equal(runtime.status().lastAccount, 'b')
  assert.equal(delays.length, 1, 'in-stream retry fired once after post-reasoning quota hit')
  assert.ok(delays[0] <= 150, `expected fast ~100ms failover delay, got ${delays[0]}ms`)

  const rowA = runtime.status().accounts.find(r => r.id === 'a')
  assert.equal(rowA.cooldowns.length, 1)
  const waitMs = Date.parse(rowA.cooldowns[0].until) - before
  assert.ok(waitMs > 95 * 60_000 && waitMs < 105 * 60_000)
})

test('quotaForModel follows proactive rotation and falls back to cached low account when backup is exhausted', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const weeklyReset = new Date(Date.now() + 6 * 86_400_000).toISOString()
  const fiveHourReset = new Date(Date.now() + 90 * 60_000).toISOString()
  const { runtime } = makeRuntime({
    accounts: [a, b],
    quotaSwitchThreshold: 5,
    usageByHome: {
      [a.homeDir]: geminiUsageGroups({ weekly: 0.61, fiveHour: 0.03, weeklyReset, fiveHourReset }),
      [b.homeDir]: geminiUsageGroups({ weekly: 0.9, fiveHour: 0, weeklyReset, fiveHourReset }),
    },
  })

  const fallback = await runtime.quotaForModel('gemini-4-neon', true)
  assert.equal(fallback.accountId, 'a')
  assert.equal(fallback.focus.group.buckets.find(x => x.window === '5h').remainingFraction, 0.03)
})
