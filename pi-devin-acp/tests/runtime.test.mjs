/**
 * Protocol-level tests of the Devin runtime against a fake ACP agent: account
 * authentication, catalog discovery and persistence, thought levels as
 * reasoning efforts, turn streaming, incremental continuation, account
 * failover, API-key and browser sign-in, and the boot migration.
 */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'

import { DevinRuntime, classifyError } from '../lib/runtime.js'
import { DevinCatalog, nearestEffort } from '../lib/catalog.js'
import { validateConfig, migrateConfig, CONFIG_VERSION, current } from '../lib/config.js'
import { reapOrphanDevinProcesses } from '../lib/preflight.js'
import { AccountPool, buildLayouts } from '../lib/accounts.js'

const here = dirname(fileURLToPath(import.meta.url))
const fakeAgent = join(here, 'fake-devin.mjs')

/** Captured fake-agent stderr lines across every spawned process. */
let agentLog = []
let homes = []

function spawnFake(env) {
  const handle = spawn(process.execPath, [fakeAgent], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  let stderr = ''
  handle.stderr.on('data', (d) => {
    stderr += d.toString()
    agentLog.push(...d.toString().split('\n').filter(Boolean))
  })
  return {
    stdin: handle.stdin,
    stdout: handle.stdout,
    exited: new Promise(resolve => handle.once('exit', (code, signal) => resolve({ code, signal }))),
    terminate: () => handle.kill(),
    stderrTail: () => stderr,
  }
}

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-devin-test-'))
  homes.push(home)
  return home
}

function writeKey(home, accountId, key) {
  const path = join(home, 'accounts', accountId, 'data', 'devin', 'credentials.toml')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `windsurf_api_key = "${key}"\n`)
}

const account = (id, extra = {}) => ({ id, displayName: '', enabled: true, visibleModels: [], priority: 1, weight: 1, ...extra })

function makeRuntime({ home = freshHome(), accounts = [account('a')], env = {}, spawnTerminal, isSubagentSession, availableMemory, keepaliveTiming, resolveImage, onSpawn, command, runCommand, fetchProxy, fetchProto, ...overrides } = {}) {
  const configuredCommand = command === undefined ? process.execPath : command()
  const config = {
    provider: 'devin', displayName: '', modelDisplayNames: {}, command: configuredCommand, env: {}, home,
    accounts, configVersion: CONFIG_VERSION,
    defaultMode: 'auto', permissionPolicy: 'auto-allow', contextWindow: 0, visibleModels: [],
    maxLiveSessions: 4, idleSessionTtlMs: 600_000, idleProcessTtlMs: 600_000,
    handshakeTimeoutMs: 10_000, sessionSetupTimeoutMs: 10_000, warmup: false,
    ...overrides,
  }
  const host = {
    command: command === undefined ? () => process.execPath : command,
    cwd: () => here,
    env: () => ({ ...env, PI_DEVIN_ACP_HOME: home }),
    spawn: (argv, cwd, processEnv) => {
      onSpawn?.(argv, cwd)
      return spawnFake(processEnv)
    },
    ...spawnTerminal !== undefined ? { spawnTerminal } : {},
    ...isSubagentSession !== undefined ? { isSubagentSession } : {},
    ...availableMemory !== undefined ? { availableMemory } : {},
    ...keepaliveTiming !== undefined ? { keepaliveTiming } : {},
    runCommand: runCommand ?? (async (argv) => ({ code: 0, stdout: argv.includes('--version') ? 'devin 3000.14.30821 (abc)' : 'Logged in as tester@example.com', stderr: '' })),
    resolveImage: resolveImage ?? (async () => undefined),
    log: { info: message => agentLog.push(message), warn: message => agentLog.push(message) },
    onModelsChanged: () => undefined,
    ...fetchProxy !== undefined ? { fetchProxy } : {},
    ...fetchProto !== undefined ? { fetchProto } : {},
  }
  return { runtime: new DevinRuntime(host, config), home }
}

const userMessage = (text, id) => ({ ...(id === undefined ? {} : { id }), role: 'user', content: [{ type: 'text', text }] })

async function collect(iterable, into = []) {
  for await (const chunk of iterable) into.push(chunk)
  return into
}

const requests = method => agentLog.filter(line => line.startsWith(`[fake] request ${method} `))

test.beforeEach(() => { agentLog = [] })
test.after(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }) })

test('a turn authenticates the account process with its key, then streams text, usage, and finish', async () => {
  const { runtime, home } = makeRuntime()
  writeKey(home, 'a', 'key-a')
  const chunks = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-1', messages: [userMessage('hello devin')] }))
  await runtime.dispose()

  const auth = requests('authenticate')
  assert.equal(auth.length, 1)
  assert.match(auth[0], /"methodId":"windsurf-api-key"/)
  assert.match(auth[0], /"_meta":\{"api_key":"key-a"\}/)
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.match(chunks.find(chunk => chunk.type === 'text-delta').text, /hello turn 1 from key-a/)
  assert.equal(chunks.find(chunk => chunk.type === 'usage').usage.totalTokens, 33)
  assert.equal(runtime.usage('sess-1').accountId, 'a')
})

const PICKER_ORDER = [
  'swe-2-flash', 'claude-opus-5-5', 'glm-5-2-1m', 'kimi-k2-6', 'swe-2', 'fusion-claude-opus-5-5-medium-sidekick-swe-2-medium',
]

test('warmup reads every account catalog through deleted probe sessions and persists it under route ids', async () => {
  const { runtime, home } = makeRuntime()
  writeKey(home, 'a', 'key-a')
  await runtime.warmup()
  const status = runtime.status()
  await runtime.thoughtLevelsSettled()
  await runtime.dispose()

  assert.equal(status.state, 'ready')
  assert.deepEqual(status.availableModels.map(model => model.id), PICKER_ORDER, 'route ids drop the default thought level; fusion pairings keep theirs')
  assert.equal(status.availableModels.every(model => model.enabled), true, 'an empty allowlist offers every model')
  assert.equal(status.availableModels.find(model => model.id === 'swe-2-flash').supportsImages, false)
  assert.equal(status.availableModels.find(model => model.id === 'glm-5-2-1m').contextWindow, 1_000_000)
  assert.equal(status.accounts[0].availableModels.length, 6)
  assert.equal(requests('session/delete').length, requests('session/new').length, 'every probe session is deleted from the Devin session store')
  assert.equal(requests('session/prompt').length, 0, 'warmup never sends a prompt')

  const persisted = JSON.parse(readFileSync(join(home, 'catalog.json'), 'utf8'))
  assert.equal(persisted.accounts.a.models.length, 6)
  const { runtime: restarted } = makeRuntime({ home })
  assert.deepEqual(restarted.listModels().map(model => model.id), PICKER_ORDER, 'a restart shows the persisted catalog in picker order before any warmup')
  await restarted.dispose()
})

test('warmup probes each model\'s thought levels once in the background and a restart offers them as efforts', async () => {
  const { runtime, home } = makeRuntime()
  writeKey(home, 'a', 'key-a')
  await runtime.warmup()
  await runtime.thoughtLevelsSettled()
  await runtime.dispose()

  const modelSelections = requests('session/set_config_option').filter(line => /"configId":"model"/.test(line))
  assert.equal(modelSelections.length, 5, 'each model except the session default is selected once')
  const persisted = JSON.parse(readFileSync(join(home, 'catalog.json'), 'utf8'))
  assert.deepEqual(persisted.thoughtLevels['claude-opus-5-5-medium'], { options: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' })
  assert.deepEqual(persisted.thoughtLevels['kimi-k2-6'], { options: [] }, 'a model without a thought level is recorded as probed')

  agentLog = []
  const { runtime: restarted } = makeRuntime({ home })
  const opus = restarted.findModel('claude-opus-5-5')
  assert.deepEqual(opus?.efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(opus?.defaultEffort, 'medium')
  assert.deepEqual(restarted.findModel('glm-5-2-1m')?.efforts, ['off', 'high', 'max'])
  assert.deepEqual(restarted.findModel('kimi-k2-6')?.efforts, [])
  assert.equal(restarted.findModel('claude-opus-5-5-medium')?.defaultEffort, 'medium', 'an option value still resolves')
  assert.deepEqual(restarted.status().availableModels.find(model => model.id === 'swe-2').efforts, ['medium', 'high', 'max'])
  await restarted.warmup()
  await restarted.thoughtLevelsSettled()
  await restarted.dispose()
  assert.equal(requests('session/set_config_option').length, 0, 'recorded levels are not probed again')
})

test('the Devin session mode follows the request runtime-context permission preset', async () => {
  const { runtime, home } = makeRuntime()
  writeKey(home, 'a', 'key-a')
  const policyMessage = (text) => ({ role: 'system', content: [{ type: 'text', text }], source: { kind: 'runtime-context' } })
  const modeOf = (sessionId) => collect(runtime.stream({
    provider: 'devin',
    model: 'swe-2-high',
    sessionId,
    messages: [policyMessage('Current DSH file policy: read-only. Any available operation ...'), userMessage('hello')],
  })).then(() => requests('session/set_config_option').filter(line => /"configId":"mode"/.test(line)).at(-1))

  assert.match(await modeOf('sess-readonly'), /"value":"plan"/)
  await collect(runtime.stream({
    provider: 'devin',
    model: 'swe-2-high',
    sessionId: 'sess-workspace',
    messages: [policyMessage('Current DSH file policy: workspace-write. ...'), userMessage('hello')],
  }))
  assert.match(requests('session/set_config_option').filter(line => /"configId":"mode"/.test(line)).at(-1), /"value":"accept-edits"/)
  await collect(runtime.stream({
    provider: 'devin',
    model: 'swe-2-high',
    sessionId: 'sess-auto-review',
    messages: [
      policyMessage('Current DSH file policy: danger-full-access. ...'),
      policyMessage('Approval prompts are enabled in this session: operations that require approval may ask through the configured answerers.'),
      userMessage('hello'),
    ],
  }))
  assert.match(requests('session/set_config_option').filter(line => /"configId":"mode"/.test(line)).at(-1), /"value":"smart"/)
  await collect(runtime.stream({
    provider: 'devin',
    model: 'swe-2-high',
    sessionId: 'sess-bypass',
    messages: [
      policyMessage('Current DSH file policy: danger-full-access. ...'),
      policyMessage('Approval prompts are disabled in this session: actions that require approval are rejected automatically.'),
      userMessage('hello'),
    ],
  }))
  assert.match(requests('session/set_config_option').filter(line => /"configId":"mode"/.test(line)).at(-1), /"value":"bypass"/)
  await runtime.dispose()
})

test('a turn selects the model by route id and runs at the requested effort, switching it in place on the next turn', async () => {
  const { runtime, home } = makeRuntime()
  writeKey(home, 'a', 'key-a')
  await runtime.warmup()
  const text = async (request) => (await collect(runtime.stream({ provider: 'devin', sessionId: 'sess-effort', ...request }))).find(chunk => chunk.type === 'text-delta').text
  const history = [userMessage('one', 'm1')]
  assert.match(await text({ model: 'claude-opus-5-5', reasoningEffort: 'high', messages: history }), /on claude-opus-5-5-medium@high/)
  history.push({ id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, userMessage('two', 'm2'))
  assert.match(await text({ model: 'claude-opus-5-5', reasoningEffort: 'max', messages: history }), /on claude-opus-5-5-medium@max/)
  history.push({ id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, userMessage('three', 'm3'))
  assert.match(await text({ model: 'claude-opus-5-5', messages: history }), /@medium/, 'a request without an effort returns to the model default')
  const promptSessions = requests('session/prompt').map(line => /"sessionId":"([^"]+)"/.exec(line)[1])
  assert.equal(new Set(promptSessions).size, 1, 'effort changes keep the same Devin session')

  assert.match(await text({ sessionId: 'sess-nearest', model: 'swe-2', reasoningEffort: 'minimal', messages: [userMessage('hi')] }), /on swe-2-high@medium/, 'an effort the model lacks moves to the nearest offered level')
  assert.match(await text({ sessionId: 'sess-off', model: 'glm-5-2-1m', reasoningEffort: 'off', messages: [userMessage('hi')] }), /on glm-5-2-1m@none/)
  assert.match(await text({ sessionId: 'sess-flat', model: 'kimi-k2-6', reasoningEffort: 'high', messages: [userMessage('hi')] }), /on kimi-k2-6@-/, 'a model without thought levels ignores the effort')
  assert.match(await text({ sessionId: 'sess-legacy', model: 'claude-opus-5-5-medium', messages: [userMessage('hi')] }), /on claude-opus-5-5-medium@medium/, 'a stored option value keeps working')
  await runtime.dispose()
})

test('route ids keep the option value when dropping the level would collide or the level is not offered', () => {
  const catalog = new DevinCatalog()
  catalog.observe('a', { id: 'model', options: [{ value: 'glm-5-2' }, { value: 'glm-5-2-high' }, { value: 'tier-max' }, { value: 'swe-2-high' }, { value: 'adaptive' }] })
  catalog.observeLevels([
    { id: 'model', currentValue: 'tier-max', options: [] },
    { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
  ])
  assert.deepEqual(catalog.list().map(model => model.id), ['glm-5-2', 'glm-5-2-high', 'tier-max', 'swe-2', 'adaptive'])
  assert.equal(catalog.resolve('swe-2'), 'swe-2-high')
  assert.equal(catalog.find('SWE-2-HIGH').id, 'swe-2')
  assert.equal(nearestEffort('xhigh', ['medium', 'high', 'max']), 'high', 'a tie prefers the lower effort')
})

test('the provider allowlist narrows the picker while the status keeps every candidate', async () => {
  const { runtime, home } = makeRuntime({
    visibleModels: ['swe-2-high', 'claude-opus-5-5'],
    modelDisplayNames: { 'swe-2-high': 'SWE two' },
    accounts: [account('a', { visibleModels: ['swe-2-high'] })],
  })
  writeKey(home, 'a', 'key-a')
  await runtime.warmup()
  assert.deepEqual(runtime.listModels().map(model => model.id), ['swe-2'], 'lists stored as option values keep matching')
  const status = runtime.status()
  assert.equal(status.availableModels.length, 6)
  assert.deepEqual(status.visibleModels, ['swe-2', 'claude-opus-5-5'], 'the status reports stored lists under route ids')
  assert.deepEqual(status.accounts[0].visibleModels, ['swe-2'])
  assert.deepEqual(status.modelDisplayNames, { 'swe-2': 'SWE two' })
  assert.equal(status.availableModels.find(model => model.id === 'swe-2').name, 'SWE two')
  await runtime.dispose()
})

test('disabling the only account empties the picker while the status keeps every catalog candidate', async () => {
  const { runtime, home } = makeRuntime()
  writeKey(home, 'a', 'key-a')
  try {
    await runtime.warmup()
    runtime.configure({ accounts: [account('a', { enabled: false })] })
    assert.equal(runtime.listModels().length, 0)
    assert.equal(runtime.status().availableModels.length, 6)
  } finally {
    await runtime.dispose()
  }
})

test('buildLayouts rejects malformed and case-colliding account ids', () => {
  assert.throws(() => buildLayouts({ home: '/tmp/x', accounts: [account('..')] }), /account id/)
  assert.throws(() => buildLayouts({ home: '/tmp/x', accounts: [account('Main'), account('main')] }), /declared twice/)
})

test('a second request on the same session continues incrementally', async () => {
  const { runtime, home } = makeRuntime()
  writeKey(home, 'a', 'key-a')
  const base = { provider: 'devin', model: 'swe-2-high', sessionId: 'sess-3' }
  await collect(runtime.stream({ ...base, messages: [userMessage('first', 'm1')] }))
  const second = await collect(runtime.stream({
    ...base,
    messages: [userMessage('first', 'm1'), { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'hello turn 1' }] }, userMessage('second', 'm2')],
  }))
  await runtime.dispose()
  assert.equal(requests('session/new').length, 1, 'the same ACP session is reused')
  assert.match(second.find(chunk => chunk.type === 'text-delta').text, /hello turn 2/)
  assert.doesNotMatch(requests('session/prompt').at(-1), /pi_history/, 'continuation sends only fresh input')
})

test('a quota failure before any output moves the conversation to the next account and cools the first one down', async () => {
  const home = freshHome()
  const { runtime } = makeRuntime({ home, accounts: [account('a', { priority: 1 }), account('b', { priority: 2 })], env: { FAKE_DEVIN_QUOTA_KEY: 'key-a' } })
  writeKey(home, 'a', 'key-a')
  writeKey(home, 'b', 'key-b')
  const chunks = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-4', messages: [userMessage('hi')] }))
  const rows = runtime.accounts()
  await runtime.dispose()
  assert.match(chunks.find(chunk => chunk.type === 'text-delta').text, /from key-b/)
  assert.equal(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'error'), false, 'the quota failure never reaches the transcript')
  assert.ok(rows.find(row => row.id === 'a').cooldown, 'the exhausted account is parked')
  assert.match(rows.find(row => row.id === 'a').cooldown.reason, /额度用尽/)
  assert.equal(rows.find(row => row.id === 'b').cooldown, undefined)
})

test('a request without any signed-in account fails with an actionable AUTH error', async () => {
  const { runtime } = makeRuntime()
  await assert.rejects(collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-5', messages: [userMessage('hi')] })), (error) => {
    assert.equal(error.failure.code, 'AUTH')
    assert.match(error.message, /没有已登录的 Devin 账号/)
    return true
  })
  await runtime.dispose()
})

test('setApiKey refuses a rejected key without writing it and stores an accepted one with mode 0600', async () => {
  const { runtime, home } = makeRuntime()
  const credentials = join(home, 'accounts', 'a', 'data', 'devin', 'credentials.toml')
  const rejected = await runtime.setApiKey('a', 'bad-key')
  assert.equal(rejected.success, false)
  assert.match(rejected.error, /认证失败/)
  assert.equal(existsSync(credentials), false)

  const accepted = await runtime.setApiKey('a', 'good-key-1234')
  assert.equal(accepted.success, true)
  assert.equal(accepted.models, 6)
  assert.equal(readFileSync(credentials, 'utf8'), 'windsurf_api_key = "good-key-1234"\n')
  if (process.platform !== 'win32') assert.equal(statSync(credentials).mode & 0o777, 0o600)
  const row = runtime.accounts()[0]
  assert.equal(row.signedIn, true)
  assert.equal(row.source, 'api-key')
  assert.equal(row.keyHint, '…1234')
  await runtime.dispose()
})

test('browser sign-in reads the URL from the login terminal, sends the code, and adopts the sandboxed credential', async () => {
  const home = freshHome()
  let spawned
  const spawnTerminal = async (argv, cwd, env) => {
    const output = new PassThrough()
    const events = new EventEmitter()
    let resolveDone
    const done = new Promise((resolve) => { resolveDone = resolve })
    spawned = { argv, cwd, env, writes: [] }
    setTimeout(() => output.write('\u001b[?2004hVisit \u001b]8;;https://app.devin.ai/auth/cli/continue?state=s1&prompt=select_account\u0007https://app.devin.ai/auth/cli/continue?state=s1&prompt=select_account\u001b]8;;\u0007 to sign in, then copy the code and paste it below.\r\n'), 10)
    return {
      output,
      write: async (data) => {
        spawned.writes.push(data)
        const path = join(env.XDG_DATA_HOME, 'devin', 'credentials.toml')
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, 'windsurf_api_key = "browser-key"\napi_server_url = "https://server.example"\n')
        events.emit('code')
        resolveDone({ code: 0 })
      },
      done,
      terminate: async () => resolveDone({ code: null }),
    }
  }
  const { runtime } = makeRuntime({ home, spawnTerminal })
  const ticket = await runtime.beginLogin('a')
  assert.equal(ticket.url, 'https://app.devin.ai/auth/cli/continue?state=s1&prompt=select_account')
  assert.deepEqual(spawned.argv.slice(1), ['auth', 'login', '--force-manual-token-flow', '--process-model', 'in-process'])
  assert.equal(spawned.env.XDG_DATA_HOME, join(home, 'accounts', 'a', 'data'))
  assert.match(ticket.command, /^XDG_DATA_HOME=\S+ XDG_CONFIG_HOME=\S+ \S+ auth login --force-manual-token-flow --process-model in-process$/)
  assert.equal(runtime.accounts()[0].loginPending, true)

  const result = await runtime.completeLogin('a', ' code-123 ')
  assert.deepEqual(spawned.writes, ['code-123\r'])
  assert.equal(result.success, true)
  assert.equal(result.identity, 'tester@example.com')
  assert.equal(result.models, 6)
  assert.match(requests('authenticate').at(-1), /"api_key":"browser-key","api_server_url":"https:\/\/server.example"/)
  const row = runtime.accounts()[0]
  assert.equal(row.source, 'login')
  assert.equal(row.identity, 'tester@example.com')
  assert.equal(row.loginPending, false)
  await runtime.dispose()
})

test('configure assigns ids to new accounts and the machine account cannot start a sandboxed sign-in', async () => {
  const { runtime } = makeRuntime({ accounts: [] })
  runtime.configure({ accounts: [account('', { system: true }), account('')] })
  assert.deepEqual(runtime.storedAccounts().map(profile => profile.id), ['default', 'acc-1'])
  assert.equal(runtime.storedAccounts()[0].system, true)
  await assert.rejects(runtime.setApiKey('default', 'some-key-123'), /devin auth login/)
  assert.throws(() => runtime.configure({ accounts: [account('x'), account('x')] }), /declared twice/)
  await runtime.dispose()
})

test('classifyError maps a rejected key and the ACP login wall onto AUTH, and credit exhaustion onto QUOTA', () => {
  assert.equal(classifyError(new Error('authenticate: Authentication failed: that API key was rejected')).code, 'AUTH')
  assert.equal(classifyError(new Error('ACP host has not authenticated. Call the `authenticate` ACP method')).code, 'AUTH')
  assert.equal(classifyError(new Error('You have run out of credits')).code, 'QUOTA')
  assert.equal(classifyError(new Error('HTTP 429 Too Many Requests')).code, 'RATE_LIMIT')
})

test('migrateConfig adds the machine account and clears an allowlist pinned to the old static models', () => {
  const migrated = migrateConfig({ accounts: [], visibleModels: ['swe-1-6-fast', 'swe-1-6', 'adaptive', 'claude-sonnet-4-6', 'claude-opus-4-6'], configVersion: 0 })
  assert.deepEqual(migrated.visibleModels, [])
  assert.equal(migrated.accounts[0].system, true)
  assert.equal(migrated.configVersion, CONFIG_VERSION)
  assert.deepEqual(migrateConfig({ accounts: [], visibleModels: ['swe-2-high', 'adaptive'], configVersion: 0 }).visibleModels, ['swe-2-high', 'adaptive'])
  assert.equal(migrateConfig({ accounts: [], visibleModels: [], configVersion: CONFIG_VERSION }), undefined)
})

test('AccountPool keeps the sticky account, prefers the lower priority tier, balances by weight, and skips cooled accounts', () => {
  const layouts = buildLayouts({ home: '/tmp/x', accounts: [account('a', { priority: 1 }), account('b', { priority: 1, weight: 3 }), account('c', { priority: 2 })], exists: () => false })
  const pool = new AccountPool()
  pool.sync(layouts)
  const all = () => true
  const load = { a: 1, b: 1, c: 0 }
  assert.equal(pool.choose(undefined, all, id => load[id]).id, 'b', 'weight 3 carries more load before a weight-1 peer')
  assert.equal(pool.choose('a', all, id => load[id]).id, 'a', 'the sticky account stays while usable')
  pool.exhaust('a', Date.now() + 60_000, 'quota')
  pool.exhaust('b', Date.now() + 60_000, 'quota')
  assert.equal(pool.choose('a', all).id, 'c', 'a cooled tier falls through to the next priority')
  pool.clear('a')
  assert.equal(pool.choose(undefined, all).id, 'a')
})

test('validateConfig defaults idleSessionTtlMs to 8m, subagentSessionTtlMs to 45s, and idleProcessTtlMs to 120s', () => {
  const defaults = validateConfig({})
  assert.equal(defaults.idleSessionTtlMs, 480_000)
  assert.equal(defaults.subagentSessionTtlMs, 45_000)
  assert.equal(defaults.idleProcessTtlMs, 120_000)
  assert.equal(defaults.permissionPolicy, 'auto-allow')
})

test('subagent sessions expire at subagentSessionTtlMs while one-shot calls close immediately and main stays live', async () => {
  const { runtime, home } = makeRuntime({
    idleSessionTtlMs: 60_000,
    subagentSessionTtlMs: 15,
    isSubagentSession: id => id === 'sub-1',
  })
  try {
    writeKey(home, 'a', 'key-a')
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'main-1', messages: [userMessage('hi main')] }))
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sub-1', messages: [userMessage('hi sub')] }))
    assert.equal(runtime.status().liveSessions, 2)

    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', purpose: 'title', sessionId: 'main-1', messages: [userMessage('title')] }))
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', messages: [userMessage('no session')] }))
    assert.equal(runtime.status().liveSessions, 2, 'auxiliary and keyless calls tear down immediately at turn end')

    await new Promise(resolve => setTimeout(resolve, 35))
    runtime.sweep()
    assert.equal(runtime.status().liveSessions, 1, 'subagent conversation expired while main session stays live')
  } finally {
    await runtime.dispose()
  }
})

test('warmupOnBoot probes once on cold cache and spawns zero ACP processes on warm restart', async () => {
  let coldSpawns = 0
  const { runtime: cold, home } = makeRuntime({ onSpawn: () => { coldSpawns += 1 } })
  writeKey(home, 'a', 'key-a')
  await cold.warmupOnBoot()
  await cold.thoughtLevelsSettled()
  assert.equal(coldSpawns, 1, 'cold boot spawns one ACP discovery process')
  assert.ok(cold.listModels().length > 0)
  await cold.dispose()

  let warmSpawns = 0
  const { runtime: warm } = makeRuntime({ home, onSpawn: () => { warmSpawns += 1 } })
  try {
    await warm.warmupOnBoot()
    assert.equal(warmSpawns, 0, 'warm restart skips spawning ACP processes when binary signature matches')
    assert.ok(warm.listModels().some(m => PICKER_ORDER.includes(m.id)))
  } finally {
    await warm.dispose()
  }
})

test('reapOrphanDevinProcesses signals only PPID=1 devin acp --process-model processes', () => {
  const killed = []
  const psOutput = [
    '  401     1 /opt/homebrew/bin/devin acp --process-model in-process',
    '  402 99999 /opt/homebrew/bin/devin acp --process-model in-process',
    '  403     1 /opt/homebrew/bin/devin',
    '  404     1 /usr/bin/node server.js',
  ].join('\n')
  const reaped = reapOrphanDevinProcesses({
    platform: 'darwin',
    listProcesses: () => psOutput,
    killPid: pid => killed.push(pid),
  })
  assert.equal(reaped, 1)
  assert.deepEqual(killed, [401])
})

test('status() heals a preflight that ran before the CLI was installed, then warms the account up', async () => {
  const home = freshHome()
  const fakeBinary = join(home, 'bin', 'devin')
  writeKey(home, 'a', 'key-a')
  // A configured command that does not exist yet: the boot probe reports
  // `missing-cli`, exactly like a host started before `devin` was installed.
  const { runtime } = makeRuntime({ home, command: () => fakeBinary })
  try {
    await runtime.warmup()
    assert.equal(runtime.status().state, 'missing-cli')
    assert.equal(runtime.status().cliFound, false)

    // Installing the CLI now must heal the card on the next poll, with no
    // restart: the preflight re-probes, then warmup signs the account in and
    // reloads the model catalog.
    mkdirSync(dirname(fakeBinary), { recursive: true })
    writeFileSync(fakeBinary, '#!/bin/sh\n')
    let healed = runtime.status()
    for (let attempt = 0; attempt < 100 && healed.state === 'missing-cli'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 20))
      healed = runtime.status()
    }
    assert.equal(healed.cliFound, true)
    assert.notEqual(healed.state, 'missing-cli')
    assert.equal(runtime.accounts().find(row => row.id === 'a').signedIn, true)
  } finally {
    await runtime.dispose()
  }
})

test('dispose() singleflights concurrent calls and awaits in-flight warmupOnBoot() / refreshPreflight()', async () => {
  let releaseVersion
  let versionStarted = false
  let spawned = 0
  const { runtime, home } = makeRuntime({
    onSpawn: () => { spawned += 1 },
    runCommand: async (argv) => {
      if (argv.includes('--version')) {
        versionStarted = true
        await new Promise((resolve) => { releaseVersion = resolve })
        return { code: 0, stdout: 'devin 3000.14.30821 (abc)', stderr: '' }
      }
      return { code: 0, stdout: 'Logged in as tester@example.com', stderr: '' }
    },
  })
  writeKey(home, 'a', 'key-a')
  const warmupTask = runtime.warmupOnBoot()
  while (!versionStarted) await new Promise(resolve => setTimeout(resolve, 5))

  let disposeDone = false
  const d1 = runtime.dispose().then(() => { disposeDone = true })
  const d2 = runtime.dispose()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(disposeDone, false, 'dispose() awaits in-flight warmupOnBoot / preflight before settling')

  releaseVersion()
  await Promise.all([warmupTask, d1, d2])
  assert.equal(disposeDone, true)
  assert.equal(spawned, 0, 'cancelled warmup never spawns an ACP process after dispose()')
})

test('a mid-stream quota error on a single account emits QUOTA with cooldown, cools the account, and never returns a duplicate-reply false stop on retry', async () => {
  const home = freshHome()
  const { runtime } = makeRuntime({ home, accounts: [account('a')], env: { FAKE_DEVIN_MIDSTREAM_QUOTA_KEY: 'key-a' } })
  writeKey(home, 'a', 'key-a')
  const messages = [userMessage('deep architecture review', 'm-quota-1')]
  try {
    const chunks = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-mid-quota-1', messages }))
    const finish = chunks.at(-1)
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'QUOTA')
    assert.ok(finish.reason.failure.providerRetryAfterMs > 15_000, 'single-account exhaustion signals llm-retry to stop')
    const row = runtime.accounts().find(entry => entry.id === 'a')
    assert.ok(row.cooldown, 'the exhausted account enters cooldown even after partial output')
    assert.match(row.cooldown.reason, /额度用尽/)

    await assert.rejects(
      collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-mid-quota-1', messages })),
      (error) => {
        assert.equal(error.failure.code, 'QUOTA')
        assert.match(error.message, /没有可用的 Devin 账号/)
        return true
      },
    )
  } finally {
    await runtime.dispose()
  }
})

test('a mid-stream quota error with a backup account emits QUOTA without providerRetryAfterMs and retries onto the backup account', async () => {
  const home = freshHome()
  const { runtime } = makeRuntime({
    home,
    accounts: [account('a', { priority: 1 }), account('b', { priority: 2 })],
    env: { FAKE_DEVIN_MIDSTREAM_QUOTA_KEY: 'key-a' },
  })
  writeKey(home, 'a', 'key-a')
  writeKey(home, 'b', 'key-b')
  const messages = [userMessage('deep architecture review', 'm-quota-2')]
  try {
    const first = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-mid-quota-2', messages }))
    const finish = first.at(-1)
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'QUOTA')
    assert.equal(finish.reason.failure.providerRetryAfterMs, undefined, 'backup account keeps retry eligible')
    assert.ok(runtime.accounts().find(entry => entry.id === 'a').cooldown)
    assert.equal(runtime.accounts().find(entry => entry.id === 'b').cooldown, undefined)

    const retry = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-mid-quota-2', messages }))
    assert.equal(retry.at(-1).reason.kind, 'stop')
    assert.match(retry.find(chunk => chunk.type === 'text-delta').text, /from key-b/)
    assert.doesNotMatch(retry.find(chunk => chunk.type === 'text-delta').text, /已在当前 Devin 会话中回复过这条消息/)
  } finally {
    await runtime.dispose()
  }
})

test('a mid-stream transient SERVER error resets the conversation so retrying the same prompt starts a fresh session instead of returning duplicate-reply', async () => {
  const home = freshHome()
  const { runtime } = makeRuntime({ home, accounts: [account('a')], env: { FAKE_DEVIN_MIDSTREAM_SERVER_ONCE: '1' } })
  writeKey(home, 'a', 'key-a')
  const messages = [userMessage('analyze crawlerhub', 'm-server-1')]
  try {
    const first = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-mid-server', messages }))
    const finish = first.at(-1)
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'SERVER')
    assert.equal(runtime.accounts().find(entry => entry.id === 'a').cooldown, undefined)

    const retry = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-mid-server', messages }))
    await runtime.dispose()
    assert.equal(retry.at(-1).reason.kind, 'stop')
    assert.match(retry.find(chunk => chunk.type === 'text-delta').text, /hello turn 2 from key-a/)
    assert.equal(requests('session/new').length, 2, 'retry opens a fresh ACP session instead of reusing tainted state')
    assert.equal(requests('session/prompt').length, 2)
  } finally {
    await runtime.dispose()
  }
})

test('re-running the exact same message prefix regenerates in a fresh ACP session instead of returning a duplicate-reply placeholder', async () => {
  const home = freshHome()
  const { runtime } = makeRuntime({ home, accounts: [account('a')] })
  writeKey(home, 'a', 'key-a')
  const messages = [userMessage('evaluate crawlerhub', 'm-regen-1')]
  try {
    const first = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-regen', messages }))
    assert.equal(first.at(-1).reason.kind, 'stop')
    assert.match(first.find(chunk => chunk.type === 'text-delta').text, /hello turn 1 from key-a/)

    const regen = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-regen', messages }))
    await runtime.dispose()
    assert.equal(regen.at(-1).reason.kind, 'stop')
    const replyText = regen.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.match(replyText, /hello turn 2 from key-a/)
    assert.doesNotMatch(replyText, /已在当前 Devin 会话中回复过这条消息/)
    assert.equal(requests('session/new').length, 2, 'same-prefix regeneration opens a fresh ACP session')
    assert.equal(requests('session/prompt').length, 2)
  } finally {
    await runtime.dispose()
  }
})

test('a mid-stream quota error after native tool activity sets providerRetryAfterMs even when a backup account exists', async () => {
  const home = freshHome()
  const { runtime } = makeRuntime({
    home,
    accounts: [account('a', { priority: 1 }), account('b', { priority: 2 })],
    env: { FAKE_DEVIN_MIDSTREAM_QUOTA_KEY: 'key-a', FAKE_DEVIN_MIDSTREAM_TOOL_BEFORE_QUOTA: '1' },
  })
  writeKey(home, 'a', 'key-a')
  writeKey(home, 'b', 'key-b')
  const messages = [userMessage('mutate workspace and fail on quota', 'm-tool-quota')]
  try {
    const chunks = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-tool-quota', messages }))
    const finish = chunks.at(-1)
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'QUOTA')
    assert.ok(finish.reason.failure.providerRetryAfterMs > 15_000, 'tool side effects block automatic llm-retry even with a backup account')
    assert.ok(runtime.accounts().find(entry => entry.id === 'a').cooldown)
    assert.equal(runtime.accounts().find(entry => entry.id === 'b').cooldown, undefined)
  } finally {
    await runtime.dispose()
  }
})

test('a mid-stream transient SERVER error after native tool activity sets providerRetryAfterMs to suppress automatic retry', async () => {
  const home = freshHome()
  const { runtime } = makeRuntime({
    home,
    accounts: [account('a')],
    env: { FAKE_DEVIN_MIDSTREAM_SERVER_ONCE: '1', FAKE_DEVIN_MIDSTREAM_TOOL_BEFORE_SERVER: '1' },
  })
  writeKey(home, 'a', 'key-a')
  const messages = [userMessage('edit file then hit 502', 'm-tool-server')]
  try {
    const chunks = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-tool-server', messages }))
    const finish = chunks.at(-1)
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'SERVER')
    assert.ok(finish.reason.failure.providerRetryAfterMs > 15_000, 'tool side effects suppress automatic retry on SERVER errors too')
  } finally {
    await runtime.dispose()
  }
})

test('proxy mode calls GetChatMessage and does not spawn devin acp', async () => {
  const { encodeConnectFrame } = await import('../lib/proxy/connect.js')
  const { finishMessage, messageField, stringField, varintField } = await import('../lib/proxy/proto.js')
  const frame = (parts) => encodeConnectFrame(finishMessage(parts))
  const end = Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
  let spawned = 0
  const headers = []
  const home = freshHome()
  const { runtime } = makeRuntime({
    home,
    onSpawn: () => { spawned += 1 },
    fetchProxy: async (_url, init) => {
      headers.push(init.headers.authorization)
      assert.equal(init.headers['content-type'], 'application/connect+proto')
      async function* stream() {
        yield frame([
          ...stringField(9, 'think'),
          ...stringField(3, 'hello'),
          ...messageField(6, (into) => { into.push(...stringField(1, 'call-1'), ...stringField(2, 'read'), ...stringField(3, '{"path":')) }),
        ])
        yield frame([
          ...messageField(6, (into) => { into.push(...stringField(1, 'call-1'), ...stringField(3, '"a"}')) }),
          ...varintField(5, 10),
          ...messageField(7, (into) => { into.push(...varintField(2, 11), ...varintField(3, 7)) }),
        ])
        yield end
      }
      return { status: 200, stream: stream() }
    },
  })
  writeKey(home, 'a', 'key-a')
  runtime.configure({ engineMode: 'proxy' })
  try {
    assert.equal(runtime.status().engineMode, 'proxy')
    const chunks = await collect(runtime.stream({
      provider: 'devin',
      model: 'swe-2-high',
      sessionId: 'sess-proxy',
      messages: [userMessage('hello proxy')],
      tools: [{ name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: {} } }],
    }))
    assert.equal(spawned, 0)
    assert.deepEqual(headers, ['Basic key-a-key-a'])
    assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'hello')
    assert.equal(chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').block.arguments, '{"path":"a"}')
    assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
    assert.equal(runtime.usage('sess-proxy').accountId, 'a')
    assert.equal(runtime.usage('sess-proxy').mode, 'proxy')
  } finally {
    await runtime.dispose()
  }
})

test('proxy mode moves an auth failure to the next account before any output', async () => {
  const { encodeConnectFrame } = await import('../lib/proxy/connect.js')
  const { finishMessage, messageField, stringField, varintField } = await import('../lib/proxy/proto.js')
  const home = freshHome()
  let calls = 0
  const { runtime } = makeRuntime({
    home,
    accounts: [account('a'), account('b', { priority: 2 })],
    fetchProxy: async (_url, init) => {
      calls += 1
      if (init.headers.authorization === 'Basic key-a-key-a') {
        return { status: 401, bytes: Buffer.from(JSON.stringify({ code: 'unauthenticated', message: 'expired' })) }
      }
      async function* stream() {
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, 'from-b'),
          ...messageField(7, (into) => { into.push(...varintField(2, 2), ...varintField(3, 3)) }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      }
      return { status: 200, stream: stream() }
    },
  })
  writeKey(home, 'a', 'key-a')
  writeKey(home, 'b', 'key-b')
  runtime.configure({ engineMode: 'proxy' })
  try {
    const chunks = await collect(runtime.stream({
      provider: 'devin', model: 'swe-2-high', sessionId: 'sess-proxy-failover', messages: [userMessage('switch')],
    }))
    assert.equal(calls, 2)
    assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'from-b')
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.equal(runtime.usage('sess-proxy-failover').accountId, 'b')
    assert.ok(runtime.accounts().find(entry => entry.id === 'a').cooldown)
  } finally {
    await runtime.dispose()
  }
})

test('retired bridge engineMode in validateConfig falls back to proxy cleanly', async () => {
  const parsed = validateConfig({ engineMode: 'bridge' })
  assert.equal(current(parsed.engineMode), 'proxy')
  const { runtime } = makeRuntime({ home: freshHome(), engineMode: parsed.engineMode })
  try {
    assert.equal(runtime.status().engineMode, 'proxy')
  } finally {
    await runtime.dispose()
  }
  const { runtime: rawRuntime } = makeRuntime({ home: freshHome(), engineMode: 'bridge' })
  try {
    assert.equal(rawRuntime.status().engineMode, 'proxy')
  } finally {
    await rawRuntime.dispose()
  }
})

test('proxy mode reuses sticky session identity across steps and cacheStatus computes server-config / 1h / default TTLs', async () => {
  const { encodeConnectFrame, takeConnectFrames } = await import('../lib/proxy/connect.js')
  const { fieldMap, finishMessage, messageField, stringField, stringValue, submessage, varintField } = await import('../lib/proxy/proto.js')
  const { CLI_MODEL_CONFIGS_PATH } = await import('../lib/proxy/request.js')
  const home = freshHome()
  const bodies = []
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
  const { runtime } = makeRuntime({
    home,
    fetchProto: async (url) => {
      if (url.endsWith(CLI_MODEL_CONFIGS_PATH)) return { status: 200, body: configsPayload }
      return { status: 404, body: undefined }
    },
    fetchProxy: async (_url, init) => {
      const [frame] = takeConnectFrames({ bytes: Uint8Array.from(init.body) })
      bodies.push(fieldMap(frame.body))
      async function* stream() {
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, 'ok'),
          ...messageField(7, (into) => { into.push(...varintField(2, 5), ...varintField(3, 4)) }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      }
      return { status: 200, stream: stream() }
    },
  })
  writeKey(home, 'a', 'key-a')
  runtime.configure({ engineMode: 'proxy' })
  try {
    await runtime.refreshAccounts()
    await runtime.refreshModelCacheTtls(true)
    const msg1 = { id: 'id-1', role: 'user', content: [{ type: 'text', text: 'step 1' }] }
    const msg2 = { id: 'id-2', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
    const msg3 = { id: 'id-3', role: 'user', content: [{ type: 'text', text: 'step 2' }] }
    await collect(runtime.stream({ provider: 'devin', model: 'gpt-6-2-astra', sessionId: 'sess-sticky', messages: [msg1] }))
    await collect(runtime.stream({ provider: 'devin', model: 'gpt-6-2-astra', sessionId: 'sess-sticky', messages: [msg1, msg2, msg3] }))
    assert.equal(bodies.length, 2)
    assert.equal(stringValue(submessage(bodies[0], 1), 31), stringValue(submessage(bodies[1], 1), 31))
    assert.equal(stringValue(submessage(bodies[0], 15), 1), stringValue(submessage(bodies[1], 15), 1))
    assert.equal(stringValue(bodies[0], 16), stringValue(bodies[1], 16))
    const ids0 = (bodies[0].get(3) ?? []).map(f => stringValue(fieldMap(f.bytes), 1))
    const ids1 = (bodies[1].get(3) ?? []).map(f => stringValue(fieldMap(f.bytes), 1))
    assert.equal(ids0[0], ids1[0])

    const serverCache = runtime.cacheStatus('sess-sticky')
    assert.ok(serverCache)
    assert.equal(serverCache.ttlMs, 1_680_000)
    assert.equal(serverCache.source, 'server-config')

    const oneHour = runtime.cacheStatus('sess-sticky', { lastCallAtMs: 1_700_000_000_000, cacheCreation1hTokens: 500 }, {
      sessionId: 'sess-sticky', model: 'claude-opus-5-5', mode: 'accept-edits', accountId: 'a',
      inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 2, turns: 1,
      updatedAt: '2026-12-08T00:00:00.000Z',
    })
    assert.equal(oneHour.ttlMs, 3_600_000)
    assert.equal(oneHour.source, '1h-write')

    const fallback = runtime.cacheStatus('sess-sticky', null, {
      sessionId: 'sess-sticky', model: 'swe-2-1', mode: 'proxy', accountId: 'a',
      inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 2, turns: 1,
      updatedAt: '2026-12-08T00:00:00.000Z',
    })
    assert.equal(fallback.ttlMs, 300_000)
    assert.equal(fallback.source, 'default')
  } finally {
    await runtime.dispose()
  }
})

test('proxy mode pins each session to one sticky account and balances concurrent sessions across equal-priority accounts', async () => {
  const { encodeConnectFrame, takeConnectFrames } = await import('../lib/proxy/connect.js')
  const { fieldMap, finishMessage, messageField, stringField, stringValue, submessage, varintField } = await import('../lib/proxy/proto.js')
  const home = freshHome()
  const calls = []
  const { runtime } = makeRuntime({
    home,
    accounts: [account('a'), account('b')],
    fetchProxy: async (_url, init) => {
      const [frame] = takeConnectFrames({ bytes: Uint8Array.from(init.body) })
      const msg = fieldMap(frame.body)
      calls.push({
        auth: init.headers.authorization,
        fingerprint: stringValue(submessage(msg, 1), 31),
        trajectoryId: stringValue(submessage(msg, 15), 1),
        cascadeId: stringValue(msg, 16),
      })
      async function* stream() {
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, 'ok'),
          ...messageField(7, (into) => { into.push(...varintField(2, 5), ...varintField(3, 4)) }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      }
      return { status: 200, stream: stream() }
    },
  })
  writeKey(home, 'a', 'key-a')
  writeKey(home, 'b', 'key-b')
  runtime.configure({ engineMode: 'proxy' })
  try {
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-1', messages: [userMessage('s1-1')] }))
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-2', messages: [userMessage('s2-1')] }))
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-1', messages: [userMessage('s1-1'), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, userMessage('s1-2')] }))
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-2', messages: [userMessage('s2-1'), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, userMessage('s2-2')] }))

    assert.equal(calls.length, 4)
    assert.equal(calls[0].auth, 'Basic key-a-key-a')
    assert.equal(calls[1].auth, 'Basic key-b-key-b')
    assert.equal(calls[2].auth, 'Basic key-a-key-a')
    assert.equal(calls[3].auth, 'Basic key-b-key-b')
    assert.equal(calls[0].fingerprint, calls[2].fingerprint)
    assert.equal(calls[0].trajectoryId, calls[2].trajectoryId)
    assert.equal(calls[0].cascadeId, calls[2].cascadeId)
    assert.equal(calls[1].fingerprint, calls[3].fingerprint)
    assert.equal(calls[1].trajectoryId, calls[3].trajectoryId)
    assert.equal(calls[1].cascadeId, calls[3].cascadeId)
  } finally {
    await runtime.dispose()
  }
})

test('proxy mode evicts oldest images monotonically on HTTP 413 and too-many-images without cooling the account', async () => {
  const { encodeConnectFrame, takeConnectFrames } = await import('../lib/proxy/connect.js')
  const { fieldMap, finishMessage, messageField, stringField, varintField } = await import('../lib/proxy/proto.js')
  const home = freshHome()
  let mode = 'http413'
  const imageCountsPerCall = []
  const { runtime } = makeRuntime({
    home,
    resolveImage: async () => ({ data: 'QQQ', mimeType: 'image/png' }),
    fetchProxy: async (_url, init) => {
      const [frame] = takeConnectFrames({ bytes: Uint8Array.from(init.body) })
      const msg = fieldMap(frame.body)
      const count = (msg.get(3) ?? []).reduce((sum, f) => sum + (fieldMap(f.bytes).get(10)?.length ?? 0), 0)
      imageCountsPerCall.push(count)
      if (count > 1) {
        if (mode === 'http413') {
          return { status: 413, bytes: Buffer.from(JSON.stringify({ code: 'invalid_argument', message: 'request entity too large' })) }
        }
        async function* errStream() {
          const err = Buffer.from(JSON.stringify({ error: { code: 'invalid_argument', message: 'too many images in request' } }))
          const frameBytes = Buffer.alloc(5 + err.length)
          frameBytes[0] = 0x02
          frameBytes.writeUInt32BE(err.length, 1)
          err.copy(frameBytes, 5)
          yield frameBytes
        }
        return { status: 200, stream: errStream() }
      }
      async function* stream() {
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, 'evicted-ok'),
          ...messageField(7, (into) => { into.push(...varintField(2, 5), ...varintField(3, 3)) }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      }
      return { status: 200, stream: stream() }
    },
  })
  writeKey(home, 'a', 'key-a')
  runtime.configure({ engineMode: 'proxy' })
  const img = (id) => ({
    type: 'image',
    attachment: { attachmentId: `sha256:${id}`, width: 10, height: 10 },
  })
  const messages = [
    { id: 'u1', role: 'user', content: [img('i1'), { type: 'text', text: 'one' }] },
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { id: 'u2', role: 'user', content: [img('i2'), img('i3'), { type: 'text', text: 'two' }] },
  ]
  try {
    const chunks1 = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-img-limit-1', messages }))
    assert.equal(chunks1.at(-1).reason.kind, 'stop')
    assert.deepEqual(imageCountsPerCall, [3, 1])
    assert.equal(runtime.accounts()[0].cooldown, undefined)

    // Subsequent step keeps the monotonic eviction boundary and does not re-send previously evicted images.
    const nextChunks = await collect(runtime.stream({
      provider: 'devin',
      model: 'swe-2-high',
      sessionId: 'sess-img-limit-1',
      messages: [...messages, { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'evicted-ok' }] }, userMessage('follow-up', 'u3')],
    }))
    assert.equal(nextChunks.at(-1).reason.kind, 'stop')
    assert.equal(imageCountsPerCall.at(-1), 1)

    mode = 'connect-too-many-images'
    imageCountsPerCall.length = 0
    const chunks2 = await collect(runtime.stream({ provider: 'devin', model: 'swe-2-high', sessionId: 'sess-img-limit-2', messages }))
    assert.equal(chunks2.at(-1).reason.kind, 'stop')
    assert.deepEqual(imageCountsPerCall, [3, 1])
    assert.equal(runtime.accounts()[0].cooldown, undefined)
  } finally {
    await runtime.dispose()
  }
})

test('proxy mode does not retry image eviction when no images remain attached', async () => {
  const home = freshHome()
  let calls = 0
  const { runtime } = makeRuntime({
    home,
    fetchProxy: async () => {
      calls += 1
      return {
        status: 413,
        bytes: Buffer.from(JSON.stringify({ code: 'invalid_argument', message: 'too many images' })),
      }
    },
  })
  writeKey(home, 'a', 'key-a')
  runtime.configure({ engineMode: 'proxy' })
  try {
    const chunks = await collect(runtime.stream({
      provider: 'devin',
      model: 'swe-2-high',
      sessionId: 'sess-no-img-413',
      messages: [userMessage('text only')],
    }))
    const terminal = chunks.at(-1)
    assert.equal(calls, 1)
    assert.equal(terminal.type, 'finish')
    assert.equal(terminal.reason.kind, 'error')
  } finally {
    await runtime.dispose()
  }
})

test('proxy mode preserves sticky session identity across >60s in-flight streams and low-memory sweeps, and drops one-shot title sessions', async () => {
  const { encodeConnectFrame, takeConnectFrames } = await import('../lib/proxy/connect.js')
  const { fieldMap, finishMessage, messageField, stringField, stringValue, submessage, varintField } = await import('../lib/proxy/proto.js')
  const { CLI_MODEL_CONFIGS_PATH } = await import('../lib/proxy/request.js')
  const home = freshHome()
  const calls = []
  let releaseStep1
  const step1InStream = new Promise((resolve) => { releaseStep1 = resolve })
  let step1Continue
  const allowStep1Finish = new Promise((resolve) => { step1Continue = resolve })

  const configsPayload = finishMessage([
    ...messageField(1, (cfg) => {
      cfg.push(
        ...stringField(22, 'swe-2-1-medium'),
        ...messageField(23, (info) => { info.push(...stringField(23, 'swe-2-1')) }),
        ...messageField(35, (traits) => {
          traits.push(...messageField(1, (ka) => { ka.push(...varintField(2, 1680), ...varintField(3, 2)) }))
        }),
      )
    }),
  ])

  const { runtime } = makeRuntime({
    home,
    idleSessionTtlMs: 480_000,
    availableMemory: () => 98 * 1024 * 1024,
    fetchProto: async (url) => (url.endsWith(CLI_MODEL_CONFIGS_PATH) ? { status: 200, body: configsPayload } : { status: 404 }),
    fetchProxy: async (_url, init) => {
      const [frame] = takeConnectFrames({ bytes: Uint8Array.from(init.body) })
      const msg = fieldMap(frame.body)
      calls.push({
        auth: init.headers.authorization,
        fingerprint: stringValue(submessage(msg, 1), 31),
        trajectoryId: stringValue(submessage(msg, 15), 1),
        cascadeId: stringValue(msg, 16),
      })
      const callIndex = calls.length
      async function* stream() {
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, `reply-${callIndex}`),
        ]))
        if (callIndex === 1) {
          releaseStep1()
          await allowStep1Finish
        }
        yield encodeConnectFrame(finishMessage([
          ...messageField(7, (into) => { into.push(...varintField(2, 10), ...varintField(3, 5)) }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      }
      return { status: 200, stream: stream() }
    },
  })
  writeKey(home, 'a', 'key-a')
  runtime.configure({ engineMode: 'proxy' })
  try {
    await runtime.refreshModelCacheTtls(true)

    const msg1 = userMessage('step 1', 'id-1')
    const step1Task = collect(runtime.stream({ provider: 'devin', model: 'swe-2-1', sessionId: 'sess-long', messages: [msg1] }))
    await step1InStream

    const entry = runtime.proxySessions.get('main:sess-long')
    assert.ok(entry)
    assert.equal(entry.inFlight, 1)
    entry.lastUsed = Date.now() - 180_000
    runtime.sweep()
    assert.equal(runtime.proxySessions.has('main:sess-long'), true, 'in-flight proxy session survives sweep even when started >60s ago')

    const beforeFinish = Date.now() - 1
    step1Continue()
    await step1Task
    assert.equal(entry.inFlight, 0)
    assert.ok(entry.lastUsed >= beforeFinish, 'lastUsed refreshes when the stream finishes')

    entry.lastUsed = Date.now() - 240_000
    runtime.sweep()
    assert.equal(runtime.proxySessions.has('main:sess-long'), true)

    entry.lastUsed = Date.now() - 600_000
    runtime.sweep()
    assert.equal(runtime.proxySessions.has('main:sess-long'), true)

    await collect(runtime.stream({
      provider: 'devin',
      model: 'swe-2-1',
      sessionId: 'sess-long',
      messages: [msg1, { id: 'id-2', role: 'assistant', content: [{ type: 'text', text: 'reply-1' }] }, userMessage('step 2', 'id-3')],
    }))
    assert.equal(calls.length, 2)
    assert.equal(calls[0].auth, calls[1].auth)
    assert.equal(calls[0].fingerprint, calls[1].fingerprint)
    assert.equal(calls[0].trajectoryId, calls[1].trajectoryId)
    assert.equal(calls[0].cascadeId, calls[1].cascadeId)

    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-1', purpose: 'title', sessionId: 'sess-long', messages: [userMessage('title')] }))
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-1', messages: [userMessage('ephemeral')] }))
    assert.equal(runtime.proxySessions.size, 1)
    assert.equal(runtime.proxySessions.has('main:sess-long'), true)

    runtime.proxySessions.get('main:sess-long').lastUsed = Date.now() - 1_700_000
    runtime.sweep()
    assert.equal(runtime.proxySessions.has('main:sess-long'), false)
  } finally {
    await runtime.dispose()
  }

  const shortHome = freshHome()
  writeKey(shortHome, 'a', 'key-a')
  const { runtime: shortRuntime } = makeRuntime({
    home: shortHome,
    idleSessionTtlMs: 25,
    fetchProxy: async () => ({
      status: 200,
      stream: (async function* () {
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, 'ok'),
          ...messageField(7, (into) => { into.push(...varintField(2, 2), ...varintField(3, 1)) }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      })(),
    }),
  })
  shortRuntime.configure({ engineMode: 'proxy' })
  try {
    await collect(shortRuntime.stream({ provider: 'devin', model: 'swe-2-1', sessionId: 'sess-short', messages: [userMessage('hi')] }))
    assert.equal(shortRuntime.proxySessions.has('main:sess-short'), true)
    await new Promise(resolve => setTimeout(resolve, 40))
    shortRuntime.sweep()
    assert.equal(shortRuntime.proxySessions.has('main:sess-short'), false)
  } finally {
    await shortRuntime.dispose()
  }
})

test('proxy mode background keepalive renews prompt cache at TTL - leadMs without changing session turns and stops when turned off', async () => {
  const { encodeConnectFrame, takeConnectFrames } = await import('../lib/proxy/connect.js')
  const { fieldMap, finishMessage, messageField, stringField, submessage, varintField, varintValue } = await import('../lib/proxy/proto.js')
  const { CLI_MODEL_CONFIGS_PATH } = await import('../lib/proxy/request.js')
  const home = freshHome()
  const requestsLog = []
  const configsPayload = finishMessage([
    ...messageField(1, (cfg) => {
      cfg.push(
        ...stringField(22, 'swe-2-1-medium'),
        ...messageField(23, (info) => { info.push(...stringField(23, 'swe-2-1')) }),
        ...messageField(35, (traits) => {
          traits.push(...messageField(1, (ka) => { ka.push(...varintField(2, 1)) }))
        }),
      )
    }),
  ])

  const { runtime } = makeRuntime({
    home,
    keepaliveTiming: { leadMs: 950, minIntervalMs: 15, minContextTokens: 100, maxSessions: 2 },
    fetchProto: async (url) => (url.endsWith(CLI_MODEL_CONFIGS_PATH) ? { status: 200, body: configsPayload } : { status: 404 }),
    fetchProxy: async (_url, init) => {
      const [frame] = takeConnectFrames({ bytes: Uint8Array.from(init.body) })
      const msg = fieldMap(frame.body)
      const maxTokens = Number(varintValue(submessage(msg, 8), 2))
      requestsLog.push({ maxTokens, cascadeId: msg.get(16)?.[0]?.bytes?.toString() })
      const isPing = maxTokens === 1
      async function* stream() {
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, isPing ? 'p' : 'full-reply'),
          ...messageField(7, (into) => {
            into.push(...varintField(2, isPing ? 2 : 120), ...varintField(3, isPing ? 1 : 20), ...varintField(5, isPing ? 120 : 0))
          }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      }
      return { status: 200, stream: stream() }
    },
  })
  writeKey(home, 'a', 'key-a')
  runtime.configure({ engineMode: 'proxy', cacheKeepalive: 'always' })
  try {
    await runtime.refreshModelCacheTtls(true)
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-1', sessionId: 'sess-ka', messages: [userMessage('hello')] }))
    const initialCache = runtime.cacheStatus('sess-ka')
    assert.ok(initialCache)
    assert.equal(initialCache.keepalive, true)
    assert.equal(initialCache.pings, undefined)

    await new Promise(resolve => setTimeout(resolve, 180))
    const pingCalls = requestsLog.filter(r => r.maxTokens === 1)
    assert.ok(pingCalls.length >= 2, `expected >=2 keepalive pings, got ${pingCalls.length}`)
    assert.equal(runtime.usage('sess-ka').turns, 1, 'keepalive pings never increment user turn count')
    const renewedCache = runtime.cacheStatus('sess-ka')
    assert.ok(renewedCache)
    assert.equal(renewedCache.keepalive, true)
    assert.ok((renewedCache.pings ?? 0) >= 2)
    assert.ok(Date.parse(renewedCache.expiresAt) > Date.parse(initialCache.expiresAt))

    runtime.configure({ cacheKeepalive: 'off' })
    const afterOff = runtime.cacheStatus('sess-ka')
    assert.equal(afterOff.keepalive, undefined)
    const countAtOff = requestsLog.length
    await new Promise(resolve => setTimeout(resolve, 90))
    assert.equal(requestsLog.length, countAtOff, 'no pings fire once keepalive is turned off')
  } finally {
    await runtime.dispose()
  }
})

test('proxy keepalive enforces minContextTokens, maxSessions, cache-miss stop, and max_tokens=1 fallback', async () => {
  const { encodeConnectFrame, takeConnectFrames } = await import('../lib/proxy/connect.js')
  const { fieldMap, finishMessage, messageField, stringField, submessage, varintField, varintValue } = await import('../lib/proxy/proto.js')
  const { CLI_MODEL_CONFIGS_PATH } = await import('../lib/proxy/request.js')
  const home = freshHome()
  let failMaxTokens1 = false
  let missCacheOnPing = false
  const pingEvents = []
  const configsPayload = finishMessage([
    ...messageField(1, (cfg) => {
      cfg.push(
        ...stringField(22, 'swe-2-1-medium'),
        ...messageField(23, (info) => { info.push(...stringField(23, 'swe-2-1')) }),
        ...messageField(35, (traits) => {
          traits.push(...messageField(1, (ka) => { ka.push(...varintField(2, 1)) }))
        }),
      )
    }),
  ])

  const { runtime } = makeRuntime({
    home,
    keepaliveTiming: { leadMs: 960, minIntervalMs: 15, minContextTokens: 100, maxSessions: 2 },
    fetchProto: async (url) => (url.endsWith(CLI_MODEL_CONFIGS_PATH) ? { status: 200, body: configsPayload } : { status: 404 }),
    fetchProxy: async (_url, init) => {
      const [frame] = takeConnectFrames({ bytes: Uint8Array.from(init.body) })
      const msg = fieldMap(frame.body)
      const maxTokens = Number(varintValue(submessage(msg, 8), 2))
      const firstText = stringValueOrEmpty(fieldMap(msg.get(3)[0].bytes), 3)
      if (maxTokens === 1 || pingEvents.length > 0 || (failMaxTokens1 && maxTokens === 128_000 && firstText === 'fallback')) {
        if (maxTokens === 1 && failMaxTokens1) {
          pingEvents.push({ session: firstText, maxTokens, rejected: true })
          return { status: 400, bytes: Buffer.from(JSON.stringify({ code: 'invalid_argument', message: 'max_tokens too small' })) }
        }
      }
      const isPingCall = maxTokens === 1 || (failMaxTokens1 && firstText === 'fallback' && pingEvents.some(e => e.rejected))
      if (isPingCall) pingEvents.push({ session: firstText, maxTokens })
      async function* stream() {
        const inputCount = firstText === 'small' ? 50 : (isPingCall ? (missCacheOnPing ? 120 : 2) : 120)
        const cacheRead = isPingCall ? (missCacheOnPing ? 0 : 120) : 0
        yield encodeConnectFrame(finishMessage([
          ...stringField(3, 'ok'),
          ...messageField(7, (into) => {
            into.push(...varintField(2, inputCount), ...varintField(3, 5), ...(cacheRead > 0 ? varintField(5, cacheRead) : []))
          }),
        ]))
        yield Buffer.from([0x02, 0, 0, 0, 2, 0x7b, 0x7d])
      }
      return { status: 200, stream: stream() }
    },
  })
  function stringValueOrEmpty(m, f) {
    const b = m.get(f)?.[0]?.bytes
    return b ? Buffer.from(b).toString('utf8') : ''
  }

  writeKey(home, 'a', 'key-a')
  runtime.configure({ engineMode: 'proxy', cacheKeepalive: 'always' })
  try {
    await runtime.refreshModelCacheTtls(true)
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-1', sessionId: 'sess-small', messages: [userMessage('small')] }))
    assert.equal(runtime.cacheStatus('sess-small').keepalive, undefined, 'below minContextTokens does not arm keepalive')

    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-1', sessionId: 'sess-1', messages: [userMessage('s1')] }))
    await new Promise(resolve => setTimeout(resolve, 5))
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-1', sessionId: 'sess-2', messages: [userMessage('s2')] }))
    await new Promise(resolve => setTimeout(resolve, 5))
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-1', sessionId: 'sess-3', messages: [userMessage('s3')] }))

    assert.equal(runtime.cacheStatus('sess-1').keepalive, undefined, 'oldest session keepalive evicted above maxSessions=2')
    assert.equal(runtime.cacheStatus('sess-2').keepalive, true)
    assert.equal(runtime.cacheStatus('sess-3').keepalive, true)

    missCacheOnPing = true
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(runtime.cacheStatus('sess-2').keepalive, undefined)
    assert.equal(runtime.cacheStatus('sess-3').keepalive, undefined)
    assert.equal(runtime.accounts()[0].cooldown, undefined)

    missCacheOnPing = false
    failMaxTokens1 = true
    pingEvents.length = 0
    await collect(runtime.stream({ provider: 'devin', model: 'swe-2-1', sessionId: 'sess-fb', messages: [userMessage('fallback')] }))
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.ok(pingEvents.some(e => e.maxTokens === 1 && e.rejected), 'tried max_tokens=1 first')
    assert.ok(pingEvents.some(e => e.maxTokens === 128_000), 'retried with original max_tokens on CLIENT error')
    assert.ok((runtime.cacheStatus('sess-fb').pings ?? 0) >= 1)
  } finally {
    await runtime.dispose()
  }
})
