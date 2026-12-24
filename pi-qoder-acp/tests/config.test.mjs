// Unit tests for pure TypeScript configuration, persistence, proxy guards, and DSH import.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EFFORTS,
  MCP_TRANSPORTS,
  asEffort,
  asMcpTransport,
  current,
  defaultConfig,
  envWithProxy,
  getConfigPath,
  getPiAgentDir,
  getPluginHomeDir,
  importFromDshConfig,
  loadConfigFile,
  normalizeProxyUrl,
  proxyUrlFromEnv,
  saveConfigFile,
  validateConfig,
} from '../lib/config.js'
import { validateAccountEnv } from '../lib/preflight.js'

function tmpDir(label) {
  return mkdtempSync(join(tmpdir(), `pi-qoder-cfg-${label}-`))
}

test('defaultConfig targets Qoder International with conservative concurrency defaults', () => {
  const cfg = defaultConfig()
  assert.equal(cfg.site, 'intl')
  assert.equal(cfg.provider, 'qoder-intl')
  assert.equal(cfg.displayName, 'Qoder Intl')
  assert.equal(cfg.command, '')
  assert.equal(cfg.configDir, '')
  assert.deepEqual(cfg.extraEnv, {})
  assert.equal(cfg.contextWindow, 0)
  assert.equal(cfg.defaultEffort, 'high')
  assert.equal(cfg.mcpTransport, 'auto')
  assert.equal(cfg.maxLiveSessions, 8)
  assert.equal(cfg.maxConcurrentRequests, 8)
  assert.equal(cfg.maxConcurrentPerAccount, 2)
  assert.equal(cfg.maxIdleMs, 15 * 60_000)
  assert.equal(cfg.queueNoticeMs, 45_000)
  assert.equal(cfg.idleSessionTtlMs, 8 * 60_000)
  assert.equal(cfg.subagentSessionTtlMs, 45_000)
  assert.equal(cfg.parkSettleMs, 250)
  assert.equal(cfg.warmup, true)
  assert.deepEqual(cfg.hiddenModels, [])
  assert.deepEqual(cfg.visibleModels, [])
  assert.deepEqual(cfg.accounts, [])
  assert.equal(cfg.useSystemAccount, true)
  assert.deepEqual(cfg.systemProfile, { env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 })
  assert.equal(cfg.rotateOnRateLimit, false)
  assert.equal(cfg.showCreditMultiplier, true)
  assert.deepEqual(cfg.checkin, { enabled: false, time: '10:05' })
  assert.deepEqual([...EFFORTS], ['low', 'medium', 'high', 'max'])
  assert.deepEqual([...MCP_TRANSPORTS], ['auto', 'http', 'stdio'])
})

test('path helpers honor PI_QODER_ACP_CONFIG, PI_QODER_ACP_HOME, and PI_CODING_AGENT_DIR', () => {
  const base = tmpDir('paths')
  const keys = ['PI_QODER_ACP_CONFIG', 'PI_QODER_ACP_HOME', 'PI_CODING_AGENT_DIR']
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]))
  try {
    delete process.env.PI_QODER_ACP_CONFIG
    delete process.env.PI_QODER_ACP_HOME
    process.env.PI_CODING_AGENT_DIR = join(base, 'agent-dir')
    assert.equal(getPiAgentDir(), join(base, 'agent-dir'))
    assert.equal(getConfigPath(), join(base, 'agent-dir', 'qoder-acp.json'))
    assert.equal(getPluginHomeDir(), join(base, 'agent-dir', 'qoder-acp'))
    process.env.PI_QODER_ACP_CONFIG = join(base, 'custom.json')
    process.env.PI_QODER_ACP_HOME = join(base, 'custom-home')
    assert.equal(getConfigPath(), join(base, 'custom.json'))
    assert.equal(getPluginHomeDir(), join(base, 'custom-home'))
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
})

test('saveConfigFile writes 0600 atomically and loadConfigFile roundtrips and handles corrupt JSON', () => {
  const dir = tmpDir('persist')
  const file = join(dir, 'nested', 'qoder-acp.json')
  const initial = loadConfigFile(file)
  assert.equal(initial.existed, false)
  assert.equal(initial.path, file)
  assert.equal(initial.config.provider, 'qoder-intl')

  const next = validateConfig({
    ...initial.config,
    defaultEffort: 'max',
    mcpTransport: 'http',
    maxConcurrentPerAccount: 4,
    showCreditMultiplier: false,
    accounts: [{ id: 'acc-one', displayName: 'Work', home: '', enabled: true, env: { HTTPS_PROXY: 'http://127.0.0.1:8080' }, contextWindow: 200000, visibleModels: ['auto'], priority: 2, weight: 3 }],
  })
  saveConfigFile(next, file)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(parsed.accounts[0].env.HTTPS_PROXY, 'http://127.0.0.1:8080')

  const reloaded = loadConfigFile(file)
  assert.equal(reloaded.existed, true)
  assert.equal(reloaded.warning, undefined)
  assert.equal(reloaded.config.defaultEffort, 'max')
  assert.equal(reloaded.config.mcpTransport, 'http')
  assert.equal(reloaded.config.maxConcurrentPerAccount, 4)
  assert.equal(reloaded.config.showCreditMultiplier, false)
  assert.equal(reloaded.config.accounts[0].id, 'acc-one')

  writeFileSync(file, '{ not valid json')
  chmodSync(file, 0o600)
  const corrupt = loadConfigFile(file)
  assert.equal(corrupt.existed, true)
  assert.equal(corrupt.config.provider, 'qoder-intl')
  assert.match(corrupt.warning ?? '', /failed to read config/)
})

test('checkin schedule and unlimited per-account concurrency persist without changing opt-in defaults', () => {
  const file = join(tmpDir('checkin-persist'), 'qoder-acp.json')
  const cfg = validateConfig({ maxConcurrentPerAccount: 0, checkin: { enabled: true, time: '11:30' } })
  assert.equal(cfg.maxConcurrentPerAccount, 0)
  assert.deepEqual(cfg.checkin, { enabled: true, time: '11:30' })
  saveConfigFile(cfg, file)
  assert.equal(loadConfigFile(file).config.maxConcurrentPerAccount, 0)
  assert.deepEqual(loadConfigFile(file).config.checkin, { enabled: true, time: '11:30' })
  const safe = validateConfig({ checkin: { enabled: 'yes', time: '25:99' } })
  assert.deepEqual(safe.checkin, { enabled: false, time: '10:05' })
  const cn = validateConfig({ site: 'cn' })
  assert.equal(cn.provider, 'qoder')
  assert.equal(cn.displayName, 'Qoder')
})

test('validateConfig clamps invalid fields, current unwraps wrappers, and as* narrow enums', () => {
  const cfg = validateConfig({
    site: 'unknown-site',
    defaultEffort: 'ultra',
    mcpTransport: 'carrier-pigeon',
    maxConcurrentPerAccount: 999,
    contextWindow: -10,
    extraEnv: { OK: 'yes', BAD: 42 },
    accounts: [{ id: 'a1', env: { P: '1', X: false }, bogus: true }],
    systemProfile: { env: { SP: 'v' }, priority: 5, weight: 2 },
  })
  assert.equal(cfg.site, 'intl')
  assert.equal(cfg.defaultEffort, 'high')
  assert.equal(cfg.mcpTransport, 'auto')
  assert.equal(cfg.maxConcurrentPerAccount, 2)
  assert.equal(cfg.contextWindow, 0)
  assert.deepEqual(cfg.extraEnv, { OK: 'yes' })
  assert.equal(cfg.accounts[0].env.X, undefined)
  assert.equal(cfg.systemProfile.priority, 5)
  assert.equal(current(cfg.defaultEffort), 'high')
  assert.equal(current({ get: () => 'max' }), 'max')
  assert.equal(asEffort('low'), 'low')
  assert.equal(asEffort('xhigh'), undefined)
  assert.equal(asMcpTransport('stdio'), 'stdio')
  assert.equal(asMcpTransport('sse'), undefined)
})

test('proxy helpers accept http(s) URLs and immediately reject socks5h://', () => {
  assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890')
  assert.equal(normalizeProxyUrl('clear'), '')
  assert.throws(() => normalizeProxyUrl('socks5h://127.0.0.1:1080'), /socks5h:\/\//i)
  assert.throws(() => normalizeProxyUrl('socks5://127.0.0.1:1080'), /scheme/i)
  assert.throws(() => envWithProxy({}, 'socks5h://127.0.0.1:1080'), /socks5h/i)

  const env = envWithProxy({ PAT: 'keep-me' }, 'https://proxy.example.com:8443')
  assert.equal(proxyUrlFromEnv(env), 'https://proxy.example.com:8443')
  assert.equal(env.PAT, 'keep-me')
  assert.match(env.NO_PROXY, /127\.0\.0\.1/)

  const accountError = validateAccountEnv({ HTTPS_PROXY: 'socks5h://127.0.0.1:1080' }, 'intl')
  assert.match(accountError ?? '', /socks5h/)
  assert.equal(validateAccountEnv({ HTTPS_PROXY: 'http://127.0.0.1:1080' }, 'intl'), undefined)
})

test('importFromDshConfig reads only non-system sandbox accounts from qoder-intl-acp storage', () => {
  const dshHome = tmpDir('dsh-import')
  const root = join(dshHome, 'storages', 'qoder-intl-acp', 'accounts')
  for (const name of ['acc-alpha', 'acc-beta', 'default', '.cache']) {
    const dir = join(root, name)
    mkdirSync(join(dir, 'qoder'), { recursive: true })
    if (name === 'default') {
      writeFileSync(join(dir, 'qoder', 'marker.json'), JSON.stringify({ system: true }))
    }
  }
  writeFileSync(join(root, 'not-a-dir'), 'file')

  const res = importFromDshConfig({
    dshHome,
    existing: [{ id: 'acc-beta', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [] }],
  })
  assert.deepEqual(res.imported.map(a => a.id), ['acc-alpha'])
  assert.deepEqual(res.skipped, ['acc-beta'])
  assert.equal(res.imported[0].home, join(root, 'acc-alpha'))
  assert.equal(res.imported[0].enabled, true)
  assert.ok(existsSync(join(res.imported[0].home, 'qoder')))

  const empty = importFromDshConfig({ dshHome: join(dshHome, 'nonexistent') })
  assert.deepEqual(empty.imported, [])
})
