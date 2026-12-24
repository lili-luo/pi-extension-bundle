// End-to-end offline tests of QoderRuntime against tests/fake-qoder.mjs.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { QoderRuntime, isQueueLimitError } from '../lib/runtime.js'
import { defaultConfig } from '../lib/config.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-qoder.mjs')
chmodSync(fake, 0o755)

const runtimes = []
after(async () => {
  for (const rt of runtimes) await rt.dispose().catch(() => undefined)
})

function readJsonl(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function makeHarness(opts = {}) {
  const home = mkdtempSync(join(tmpdir(), `pi-qoder-rt-${opts.label ?? 't'}-`))
  const promptLog = join(home, 'prompts.jsonl')
  const initLog = join(home, 'init.jsonl')
  const eventLog = join(home, 'events.jsonl')
  const extraEnv = {
    FAKE_QODER_SITE: 'intl',
    FAKE_QODER_LOG: promptLog,
    FAKE_QODER_INIT: initLog,
    FAKE_QODER_EVENTS: eventLog,
    ...(opts.noHttpMcp ? { FAKE_QODER_NO_HTTP_MCP: '1' } : {}),
    ...(opts.extraEnv ?? {}),
  }
  const config = {
    ...defaultConfig(),
    site: 'intl',
    command: fake,
    configDir: join(home, 'runtime-config'),
    extraEnv,
    warmup: false,
    maxLiveSessions: 16,
    maxConcurrentRequests: 8,
    maxConcurrentPerAccount: opts.maxConcurrentPerAccount ?? 2,
    parkSettleMs: 60,
    queueNoticeMs: 60_000,
    accounts: opts.accounts ?? [],
    useSystemAccount: opts.useSystemAccount ?? true,
    rotateOnRateLimit: opts.rotateOnRateLimit ?? false,
    mcpTransport: opts.mcpTransport ?? 'auto',
    ...(opts.config ?? {}),
  }
  const systemHome = opts.systemHome ?? join(home, 'system-home')
  mkdirSync(systemHome, { recursive: true })
  const logs = []
  const rt = new QoderRuntime({
    config,
    systemHome,
    ...(opts.creditsProbe !== undefined ? { creditsProbe: opts.creditsProbe } : {}),
    log: { info: m => logs.push(`INFO ${m}`), warn: m => logs.push(`WARN ${m}`) },
    onModelsChanged: opts.onModelsChanged ?? (() => {}),
  })
  runtimes.push(rt)
  return {
    rt,
    config,
    home,
    systemHome,
    logs,
    prompts: () => readJsonl(promptLog),
    inits: () => readJsonl(initLog),
    events: () => readJsonl(eventLog),
  }
}

const readTool = {
  name: 'read_file',
  description: 'Read a text file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}

const userMsg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
const assistantToolMsg = (id, block) => ({
  id,
  role: 'assistant',
  content: [block],
  source: { kind: 'model', provider: 'qoder-intl' },
})
const toolMsg = (id, toolCallId, text) => ({
  id,
  role: 'tool',
  toolCallId,
  content: [{ type: 'text', text }],
})
const assistantTextMsg = (id, text) => ({
  id, role: 'assistant', content: [{ type: 'text', text }],
  source: { kind: 'model', provider: 'qoder-intl', model: 'auto' },
})

async function collect(stream) {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

function finishOf(chunks) {
  return chunks.filter(c => c.type === 'finish').at(-1)?.reason
}

function callsOf(chunks) {
  return chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
}

function textOf(chunks) {
  return chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
}

test('warmup populates live catalog from fake Qoder Intl and merges picker metadata', async () => {
  const changes = []
  const { rt } = makeHarness({ onModelsChanged: () => changes.push(1) })
  assert.equal(rt.catalog.list().length, 0)
  await rt.warmup()
  const ids = rt.catalog.list().map(m => m.id)
  assert.ok(ids.includes('auto') && ids.includes('cmodel') && ids.includes('qmodel_latest'))
  assert.ok(changes.length > 0)
  assert.equal(rt.status().state, 'ready')
  assert.equal(rt.site.id, 'intl')
  assert.equal(rt.status().defaultEffort, 'high')
  assert.equal(rt.contextWindowFor('qmodel_latest'), 1_000_000)
})

test('HTTP MCP tool call parks, returns to caller, and resumes the same ACP prompt', async () => {
  const { rt, prompts, events, inits } = makeHarness({ label: 'http' })
  const base = { provider: 'qoder-intl', model: 'auto', sessionId: 'http-sess', tools: [readTool] }
  const step1 = await collect(rt.stream({ ...base, messages: [userMsg('u1', 'CALL read_file {"path":"/etc/hosts"}')] }))
  assert.equal(finishOf(step1).kind, 'tool-calls')
  const [call] = callsOf(step1)
  assert.equal(call.name, 'read_file')
  assert.deepEqual(JSON.parse(call.arguments), { path: '/etc/hosts' })

  const sessEvent = events().find(e => e.kind === 'session/new')
  assert.equal(sessEvent.value.transport, 'http')
  assert.equal(sessEvent.value.secretPresent, true)
  assert.equal(sessEvent.value.serverName.startsWith('pi_qoder_'), true)
  assert.equal(inits()[0].clientInfo.name, 'pi.qoder')
  assert.equal(inits()[0].launch.toolsFlagIsLast, true)
  assert.equal(inits()[0].launch.toolsFlag, '')
  assert.equal(inits()[0].env.qoderForceFileStorage, 'true')

  const history = [
    userMsg('u1', 'CALL read_file {"path":"/etc/hosts"}'),
    assistantToolMsg('a1', call),
    toolMsg('t1', call.id, 'etc-hosts-body'),
  ]
  const step2 = await collect(rt.stream({ ...base, messages: history }))
  assert.equal(finishOf(step2).kind, 'stop')
  assert.equal(textOf(step2), 'RESULT(read_file)=etc-hosts-body')
  assert.equal(prompts().length, 1, 'tool result resumes parked turn instead of new prompt')
})

test('stdio MCP fallback works when HTTP MCP is not advertised and when forced', async () => {
  const { rt, events } = makeHarness({ label: 'stdio', noHttpMcp: true })
  const base = { provider: 'qoder-intl', model: 'auto', tools: [readTool] }
  const step1 = await collect(rt.stream({ ...base, sessionId: 'stdio-fb', messages: [userMsg('u1', 'CALL read_file {"path":"a.txt"}')] }))
  assert.equal(finishOf(step1).kind, 'tool-calls')
  const sessEvent = events().find(e => e.kind === 'session/new')
  assert.equal(sessEvent.value.transport, 'stdio')
  assert.equal(sessEvent.value.secretPresent, true)
  assert.ok(sessEvent.value.mcpServer.envNames.includes('QODER_MCP_SECRET'))

  const [call] = callsOf(step1)
  const step2 = await collect(rt.stream({
    ...base,
    sessionId: 'stdio-fb',
    messages: [userMsg('u1', 'CALL read_file {"path":"a.txt"}'), assistantToolMsg('a1', call), toolMsg('t1', call.id, 'via-stdio-shim')],
  }))
  assert.equal(textOf(step2), 'RESULT(read_file)=via-stdio-shim')

  // Forced stdio even when HTTP is advertised.
  const forced = makeHarness({ label: 'stdio-forced', mcpTransport: 'stdio' })
  const f1 = await collect(forced.rt.stream({ ...base, sessionId: 'forced-stdio', messages: [userMsg('u1', 'CALL read_file {"path":"c.txt"}')] }))
  assert.equal(finishOf(f1).kind, 'tool-calls')
  const fSess = forced.events().find(e => e.kind === 'session/new')
  assert.equal(fSess.value.transport, 'stdio')
})

test('permission matrix allows declared MCP calls and rejects builtin/foreign/undeclared tools', async () => {
  const { rt, events } = makeHarness({ label: 'perm' })
  const cases = [
    ['mcp', 'proceed_once'],
    ['mcp-other-ns', 'proceed_once'],
    ['builtin', 'cancel'],
    ['undeclared', 'cancel'],
    ['foreign', 'cancel'],
    ['identity-conflict', 'cancel'],
    ['badshape', 'cancel'],
    ['ghost', 'cancel'],
  ]
  for (const [scenario, expected] of cases) {
    const sessionId = `perm-${scenario}`
    const chunks = await collect(rt.stream({
      provider: 'qoder-intl',
      model: 'auto',
      sessionId,
      tools: [readTool],
      messages: [userMsg(`u-${scenario}`, `PERMIT ${scenario}`)],
    })).catch(() => [])
    const answers = events().filter(e => e.kind === 'permission' && e.value?.scenario === scenario)
    assert.ok(answers.length > 0, `recorded permission answer for ${scenario}`)
    assert.equal(answers.at(-1).value.answer?.outcome?.optionId, expected, `scenario ${scenario} optionId`)
    if (expected === 'proceed_once') {
      assert.equal(finishOf(chunks)?.kind, 'stop')
    }
  }
})

test('10605 QUEUE sets long cooldown, flags queueSuspected, and never rotates accounts even with rotateOnRateLimit', async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'pi-qoder-acc-a-'))
  const homeB = mkdtempSync(join(tmpdir(), 'pi-qoder-acc-b-'))
  const accounts = [
    { id: 'acc-a', displayName: 'Account A', home: homeA, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
    { id: 'acc-b', displayName: 'Account B', home: homeB, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
  ]
  const { rt, prompts, logs } = makeHarness({ label: 'queue', accounts, useSystemAccount: false, rotateOnRateLimit: true })

  let caught
  try {
    await collect(rt.stream({ provider: 'qoder-intl', model: 'auto', sessionId: 'q-s1', tools: [], messages: [userMsg('u1', 'QUEUE')] }))
  } catch (error) {
    caught = error
  }
  assert.ok(caught, '10605 must reject the request')
  assert.equal(caught.code, 'RATE_LIMIT')
  assert.equal(isQueueLimitError(caught), true)
  assert.ok((caught.providerRetryAfterMs ?? 0) >= 60_000)
  assert.equal(prompts().length, 1, 'failed 10605 prompt is not replayed on the second account')
  assert.equal(rt.usage('q-s1')?.queueSuspected, true, 'queueSuspected flag stays set during cooldown')
  assert.ok(logs.some(l => l.includes('without account rotation')))

  // A separate fresh conversation may still be served by the healthy account.
  const next = await collect(rt.stream({ provider: 'qoder-intl', model: 'auto', sessionId: 'q-s2', tools: [], messages: [userMsg('u2', 'hello there')] }))
  assert.equal(finishOf(next).kind, 'stop')
  assert.equal(prompts().length, 2)
  assert.notEqual(prompts()[1].env.qoderConfigDir, prompts()[0].env.qoderConfigDir)
  assert.match(prompts()[0].env.qoderConfigDir, /\/qoder$/)
  assert.equal(prompts()[0].env.qoderForceFileStorage, 'true')
})

test('RATE429 classifies as RATE_LIMIT without 10605 queue flag and EMPTY surfaces EMPTY_RESPONSE', async () => {
  const { rt } = makeHarness({ label: 'rate429' })
  let rateErr
  try {
    await collect(rt.stream({ provider: 'qoder-intl', model: 'auto', sessionId: 'r429', tools: [], messages: [userMsg('u1', 'RATE429')] }))
  } catch (error) {
    rateErr = error
  }
  assert.ok(rateErr, '429 prompt rejects')
  assert.equal(rateErr.code, 'RATE_LIMIT')
  assert.equal(isQueueLimitError(rateErr), false)
  assert.notEqual(rt.usage('r429')?.queueSuspected, true)

  let emptyErr
  try {
    await collect(rt.stream({ provider: 'qoder-intl', model: 'cmodel', sessionId: 'empt', tools: [], messages: [userMsg('u1', 'EMPTY')] }))
  } catch (error) {
    emptyErr = error
  }
  assert.ok(emptyErr, 'EMPTY rejects')
  assert.equal(emptyErr.code, 'EMPTY_RESPONSE')
})

test('sandbox accounts get isolated QODER_CONFIG_DIR directories in spawned Qoder children', async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'pi-qoder-cfg-a-'))
  const homeB = mkdtempSync(join(tmpdir(), 'pi-qoder-cfg-b-'))
  const accA = { id: 'iso-a', displayName: 'Iso A', home: homeA, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }
  const accB = { id: 'iso-b', displayName: 'Iso B', home: homeB, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 }
  const { rt, prompts } = makeHarness({ label: 'cfgdir', accounts: [accA, accB], useSystemAccount: false })

  await collect(rt.stream({ provider: 'qoder-intl', model: 'auto', sessionId: 'iso-s1', tools: [], messages: [userMsg('u1', 'ping one')] }))
  rt.configure({ accounts: [accA, { ...accB, enabled: false }] })
  await collect(rt.stream({ provider: 'qoder-intl', model: 'auto', sessionId: 'iso-s2', tools: [], messages: [userMsg('u2', 'ping two')] }))

  rt.configure({ accounts: [{ ...accA, enabled: false }, accB] })
  await collect(rt.stream({ provider: 'qoder-intl', model: 'auto', sessionId: 'iso-s3', tools: [], messages: [userMsg('u3', 'ping three')] }))

  const rows = prompts()
  assert.equal(rows.length, 3)
  assert.equal(rows[0].env.qoderConfigDir, join(homeA, 'qoder'))
  assert.equal(rows[1].env.qoderConfigDir, join(homeA, 'qoder'))
  assert.equal(rows[2].env.qoderConfigDir, join(homeB, 'qoder'))
  for (const row of rows) {
    assert.equal(row.env.qoderForceFileStorage, 'true')
    assert.equal(row.env.qoderMcpLazy, undefined)
  }
})

test('beginLogin / pollLogin / cancelLogin complete headless browser-link authorization lifecycle', async () => {
  const accHome = mkdtempSync(join(tmpdir(), 'pi-qoder-login-'))
  const account = { id: 'acc-login', displayName: 'Login Account', home: accHome, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }
  const { rt } = makeHarness({ label: 'login', accounts: [account], useSystemAccount: false })

  const start = await rt.beginLogin('acc-login')
  assert.equal(start.accountId, 'acc-login')
  assert.match(start.url, /^https:\/\/qoder\.com\/device\/selectAccounts\?/)
  assert.ok(Date.parse(start.expiresAt) > Date.now())

  const pending = await rt.pollLogin('acc-login')
  assert.equal(pending.state, 'pending')

  rt.cancelLogin('acc-login')
  const idle = await rt.pollLogin('acc-login')
  assert.equal(idle.state, 'idle')

  // Complete a fresh login by writing the OAuth credentials file that the browser flow produces.
  await rt.beginLogin('acc-login')
  const configDir = join(accHome, 'qoder')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'qoder_oauth_creds.json'), JSON.stringify({
    version: 1,
    accounts: { global: { region: 'global', email: 'user@example.com', userName: 'Example User', userId: 'uid-login-1' } },
  }))
  const done = await rt.pollLogin('acc-login')
  assert.equal(done.state, 'ok')
  assert.equal(done.email, 'user@example.com')
  assert.equal(rt.accounts()[0].email, 'user@example.com')
})

test('creditsFor and peekCredits read real PTY /usage credits and serve cached snapshots', { timeout: 45_000 }, async () => {
  const accHome = mkdtempSync(join(tmpdir(), 'pi-qoder-cr-'))
  const qoderCfg = join(accHome, 'qoder')
  mkdirSync(qoderCfg, { recursive: true })
  writeFileSync(join(qoderCfg, 'qoder_oauth_creds.json'), JSON.stringify({
    version: 1,
    accounts: { global: { region: 'global', email: 'user@example.com', userId: 'uid-cr-1' } },
  }))
  const account = { id: 'acc-cr', displayName: 'Credit Account', home: accHome, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }
  const { rt } = makeHarness({ label: 'credits', accounts: [account], useSystemAccount: false })

  const snap = await rt.creditsFor({ accountId: 'acc-cr', force: true })
  assert.equal(snap.status, 'ok', `credits snapshot failed: ${snap.status === 'error' ? snap.error : ''}`)
  assert.equal(snap.planName, 'Pro')
  assert.equal(snap.remaining, 3140)
  assert.equal(snap.total, 3500)
  assert.equal(snap.groups.length, 3)
  assert.equal(snap.accountLabel, 'user@example.com')

  // Second query by string overload hits cache (cached: true) and peekCredits returns immediately.
  const cached = await rt.creditsFor('acc-cr')
  assert.equal(cached.status, 'ok')
  assert.equal(cached.cached, true)
  assert.equal(cached.remaining, 3140)
  assert.equal(rt.peekCredits('acc-cr')?.remaining, 3140)
})

test('context tier keeps CLI silently unlocked at 1M while scaling declared window and live session usage', async () => {
  const { rt, inits } = makeHarness({ label: 'ctx-tier', config: { contextWindow: 512_000 } })
  const chunks = await collect(rt.stream({
    provider: 'qoder-intl',
    model: 'qmodel_latest',
    messages: [userMsg('u1', 'USAGE 128000 100 0 0')],
    sessionId: 'sess-tier',
  }))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  const argv = inits()[0]?.argv ?? []
  const flagIdx = argv.indexOf('--context-window')
  assert.ok(flagIdx >= 0, 'passes --context-window to qoder --acp')
  assert.equal(argv[flagIdx + 1], '1000000', 'CLI stays silently unlocked at 1M even when 512K tier is chosen')
  assert.equal(rt.contextWindowFor('qmodel_latest'), 512_000)
  assert.equal(rt.contextWindowFor('kmodel'), 256_000)
  assert.equal(rt.contextWindowFor('efficient'), 200_000)
  assert.equal(rt.usage('sess-tier')?.contextWindow, 512_000)

  const st900 = rt.configure({ contextWindow: 900_000 })
  assert.equal(st900.configuredContextWindow, 900_000)
  assert.equal(st900.contextWindows.qmodel_latest, 900_000)
  assert.equal(st900.contextWindows.kmodel, 256_000)
  assert.equal(rt.contextWindowFor('efficient'), 200_000)
  assert.equal(rt.usage('sess-tier')?.contextWindow, 900_000)
})

test('zero disables only per-account admission while global request capacity remains', async () => {
  const { rt, prompts } = makeHarness({ label: 'unlimited', maxConcurrentPerAccount: 0 })
  const results = await Promise.all([1, 2, 3].map(index => collect(rt.stream({
    provider: 'qoder-intl', model: 'auto', sessionId: `unlimited-${index}`,
    messages: [userMsg(`u${index}`, 'SLEEP 400')], tools: [],
  }))))
  assert.equal(prompts().length, 3)
  assert.ok(results.every(chunks => finishOf(chunks).kind === 'stop'))
  assert.equal(rt.configure({ maxConcurrentPerAccount: -1 }).maxConcurrentPerAccount, 1)
  assert.equal(rt.configure({ maxConcurrentPerAccount: 0.1 }).maxConcurrentPerAccount, 1)
  assert.equal(rt.configure({ maxConcurrentPerAccount: 0 }).maxConcurrentPerAccount, 0)
  assert.equal(rt.configure({ maxConcurrentPerAccount: 2 }).maxConcurrentPerAccount, 2)
})

test('invalid account layouts fail before any live override is committed', () => {
  const { rt } = makeHarness({ label: 'atomic-layout' })
  const before = rt.status()
  assert.throws(() => rt.configure({
    maxConcurrentPerAccount: 0,
    accounts: [{ id: 'default', displayName: 'Conflict', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [] }],
  }), /duplicate account id.*default/)
  assert.equal(rt.status().maxConcurrentPerAccount, before.maxConcurrentPerAccount)
  assert.deepEqual(rt.status().accounts.map(a => a.id), before.accounts.map(a => a.id))
  assert.doesNotThrow(() => rt.validateConfiguration({ maxConcurrentPerAccount: 0 }))
})

test('main-session credits accumulate across model and history rebuilds without regressing', async () => {
  const { rt, prompts } = makeHarness({ label: 'ledger' })
  const base = { provider: 'qoder-intl', sessionId: 'credits-ledger', tools: [] }
  let history = [userMsg('u1', 'CREDITS 2')]
  let chunks = await collect(rt.stream({ ...base, model: 'auto', messages: history }))
  assert.equal(rt.usage(base.sessionId).totalCredits, 2)
  history = [...history, assistantTextMsg('a1', textOf(chunks)), userMsg('u2', 'CREDITS 3')]
  chunks = await collect(rt.stream({ ...base, model: 'auto', messages: history }))
  assert.equal(rt.usage(base.sessionId).totalCredits, 3)
  assert.equal(prompts()[0].session, prompts()[1].session)
  history = [...history, assistantTextMsg('a2', textOf(chunks)), userMsg('u3', 'CREDITS 1')]
  chunks = await collect(rt.stream({ ...base, model: 'fast', messages: history }))
  assert.equal(finishOf(chunks).kind, 'stop')
  assert.notEqual(prompts()[1].session, prompts()[2].session)
  assert.equal(rt.usage(base.sessionId).totalCredits, 4)
  chunks = await collect(rt.stream({ ...base, model: 'fast', messages: [userMsg('compact', 'CREDITS 0.5')] }))
  assert.equal(rt.usage(base.sessionId).totalCredits, 4.5)
})

test('a parked parent yields its account permit and reacquires before tool-result delivery', async () => {
  const { rt, prompts } = makeHarness({ label: 'parked-permit', maxConcurrentPerAccount: 1, config: { admissionTimeoutMs: 250 } })
  const input = userMsg('u1', 'CALL read_file {"path":"a.txt"}')
  const base = { provider: 'qoder-intl', model: 'auto', tools: [readTool] }
  const parked = await collect(rt.stream({ ...base, sessionId: 'parked-parent', messages: [input] }))
  assert.equal(finishOf(parked).kind, 'tool-calls')
  const [call] = callsOf(parked)
  const child = await collect(rt.stream({ ...base, sessionId: 'parked-child', messages: [userMsg('child', 'hello')] }))
  assert.equal(finishOf(child).kind, 'stop')
  const resumed = await collect(rt.stream({ ...base, sessionId: 'parked-parent', messages: [
    input, assistantToolMsg('a1', call), toolMsg('t1', call.id, 'finished'),
  ] }))
  assert.equal(finishOf(resumed).kind, 'stop')
  assert.equal(textOf(resumed), 'RESULT(read_file)=finished')
  assert.equal(prompts().length, 2)
})
