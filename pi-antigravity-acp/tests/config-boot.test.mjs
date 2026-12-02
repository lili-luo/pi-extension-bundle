// Tests for config persistence, env overrides, legacy migration write-back, empty account pools,
// and importing non-system accounts from an existing DSH fixture (`importFromDshConfig`).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildLayouts, pluginHome, SYSTEM_ACCOUNT_ID } from '../lib/accounts.js'
import {
  defaultConfig,
  getConfigPath,
  getPiAgentDir,
  getPluginHomeDir,
  importFromDshConfig,
  loadConfigFile,
  saveConfigFile,
  validateConfig,
} from '../lib/config.js'
import { liveAccounts, name as EXTENSION_NAME, writeMigrationBack } from '../lib/index.js'
import { CONFIG_VERSION, migrateConfig } from '../lib/migrate.js'
import { AntigravityRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-agy.mjs')
chmodSync(fake, 0o755)
const runtimes = []

after(async () => {
  for (const runtime of runtimes) await runtime.dispose()
})

function withEnv(vars, fn) {
  const saved = {}
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key]
    if (vars[key] === undefined) delete process.env[key]
    else process.env[key] = vars[key]
  }
  try {
    return fn()
  } finally {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
    }
  }
}

test('extension identity and path resolution respect PI_* environment overrides', () => {
  assert.equal(EXTENSION_NAME, 'pi-antigravity-acp')
  const root = mkdtempSync(join(tmpdir(), 'pi-agy-env-'))
  withEnv({
    PI_CODING_AGENT_DIR: join(root, 'custom-agent'),
    PI_ANTIGRAVITY_ACP_CONFIG: undefined,
    PI_ANTIGRAVITY_ACP_HOME: undefined,
  }, () => {
    assert.equal(getPiAgentDir(), join(root, 'custom-agent'))
    assert.equal(getConfigPath(), join(root, 'custom-agent', 'antigravity-acp.json'))
    assert.equal(getPluginHomeDir(), join(root, 'custom-agent', 'antigravity-acp'))
  })

  withEnv({
    PI_ANTIGRAVITY_ACP_CONFIG: join(root, 'override.json'),
    PI_ANTIGRAVITY_ACP_HOME: join(root, 'override-home'),
  }, () => {
    assert.equal(getConfigPath(), join(root, 'override.json'))
    assert.equal(getPluginHomeDir(), join(root, 'override-home'))
  })
})

test('saveConfigFile persists validated JSON with 0o600 permissions and strips legacy migration keys', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-agy-save-'))
  const cfgPath = join(root, 'nested', 'antigravity-acp.json')
  const raw = {
    ...defaultConfig(),
    configVersion: 1,
    useSystemAccount: true,
    systemProfile: { displayName: 'Legacy Mac' },
    defaultEffort: 'medium',
    engineMode: 'native',
    accounts: [{ id: 'work', displayName: 'Work', home: join(root, 'work') }],
  }
  saveConfigFile(raw, cfgPath)
  assert.ok(existsSync(cfgPath))
  if (process.platform !== 'win32') {
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600)
  }
  const disk = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assert.equal(Object.hasOwn(disk, 'useSystemAccount'), false)
  assert.equal(Object.hasOwn(disk, 'systemProfile'), false)
  assert.equal(disk.defaultEffort, 'medium')
  assert.equal(disk.engineMode, 'native')

  const loaded = loadConfigFile(cfgPath)
  assert.equal(loaded.existed, true)
  assert.equal(loaded.warning, undefined)
  assert.equal(loaded.config.accounts[0].id, 'work')
})

test('user-authored config with accounts defaults configVersion to 2 so machine account is not silently injected', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-agy-user-cfg-'))
  const cfgPath = join(root, 'antigravity-acp.json')
  writeFileSync(cfgPath, JSON.stringify({
    accounts: [{ id: 'work', displayName: 'Work', home: join(root, 'work'), enabled: true }],
  }))
  const loaded = loadConfigFile(cfgPath)
  assert.equal(loaded.config.configVersion, CONFIG_VERSION)
  const migrated = migrateConfig(loaded.config, ['gemini-4-argon', 'claude-opus-5-5'])
  assert.equal(migrated.changed, false)
  assert.deepEqual(migrated.config.accounts.map(a => a.id), ['work'])

  const missing = loadConfigFile(join(root, 'absent.json'))
  assert.equal(missing.existed, false)
  assert.equal(missing.config.configVersion, 0)
  const freshMigrated = migrateConfig(missing.config, ['gemini-4-argon'])
  assert.equal(freshMigrated.config.configVersion, CONFIG_VERSION)
  assert.equal(freshMigrated.config.accounts[0].id, SYSTEM_ACCOUNT_ID)
  assert.equal(freshMigrated.config.accounts[0].system, true)

  const corruptPath = join(root, 'bad.json')
  writeFileSync(corruptPath, '{not-json')
  const corrupt = loadConfigFile(corruptPath)
  assert.equal(corrupt.existed, true)
  assert.match(corrupt.warning ?? '', /failed to read config/)
  assert.equal(migrateConfig(corrupt.config, ['gemini-4-argon']).config.accounts[0].id, SYSTEM_ACCOUNT_ID)
})

test('liveAccounts and writeMigrationBack fold legacy files cleanly and skip clean v2 files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-agy-migrate-boot-'))
  const cfgPath = join(root, 'antigravity-acp.json')
  const rawLegacy = validateConfig({
    configVersion: 1,
    accounts: [{ id: 'work', displayName: 'Work', home: join(root, 'work'), families: ['gemini'] }],
  })
  const migrated = migrateConfig(rawLegacy, ['gemini-4-argon', 'claude-opus-5-5'])
  assert.equal(migrated.changed, true)

  const warnings = []
  const status = await writeMigrationBack({
    existed: true,
    configPath: cfgPath,
    migrated,
    config: rawLegacy,
    warn: msg => warnings.push(msg),
  })
  assert.equal(status, 'written')
  assert.deepEqual(warnings, [])

  const reloaded = loadConfigFile(cfgPath)
  assert.equal(reloaded.config.configVersion, CONFIG_VERSION)
  assert.deepEqual(reloaded.config.accounts.map(a => a.id), ['default', 'work'])
  assert.deepEqual(reloaded.config.accounts[1].visibleModels, ['gemini-4-argon'])

  const view = liveAccounts(reloaded.config, ['gemini-4-argon', 'claude-opus-5-5']).get()
  assert.deepEqual(view[1].visibleModels, ['gemini-4-argon'])

  const noOp = migrateConfig(reloaded.config, ['gemini-4-argon', 'claude-opus-5-5'])
  assert.equal(await writeMigrationBack({
    existed: true,
    configPath: cfgPath,
    migrated: noOp,
    config: reloaded.config,
    warn: msg => warnings.push(msg),
  }), 'skipped')
})

test('importFromDshConfig imports non-system YAML and cache accounts from a temp fixture without touching system rows', () => {
  const dshRoot = mkdtempSync(join(tmpdir(), 'pi-agy-dsh-fixture-'))
  const workCache = join(dshRoot, 'cache', 'antigravity-acp', 'accounts', 'work')
  const orphanCache = join(dshRoot, 'cache', 'antigravity-acp', 'accounts', 'spare')
  const existingCache = join(dshRoot, 'cache', 'antigravity-acp', 'accounts', 'already')
  const emptyDir = join(dshRoot, 'cache', 'antigravity-acp', 'accounts', 'empty-ignored')
  for (const dir of [join(workCache, 'home'), join(orphanCache, 'gemini'), join(existingCache, 'home')]) {
    mkdirSync(dir, { recursive: true })
  }
  mkdirSync(emptyDir, { recursive: true })

  const patchDir = join(dshRoot, 'profiles', 'headless')
  mkdirSync(patchDir, { recursive: true })
  writeFileSync(join(patchDir, 'cordis.patch.yml'), `plugins:
  llm-antigravity-acp:
    provider: antigravity
    accounts:
      - id: default
        system: true
        displayName: This Mac
      - id: work
        displayName: "Work Account"
        home: ""
        enabled: true
        priority: 2
        weight: 3
        visibleModels:
          - claude-opus-5-5
        env:
          HTTPS_PROXY: "http://127.0.0.1:7890"
      - id: already
        displayName: Already Added
        home: ""
      - id: deleted-missing
        home: ${join(dshRoot, 'never-created')}
`)

  const result = importFromDshConfig({
    dshHome: dshRoot,
    existing: [{ id: 'already', displayName: 'Already', home: existingCache, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }],
  })
  assert.deepEqual(result.skipped, ['already'])
  assert.deepEqual(result.imported.map(a => a.id).sort(), ['spare', 'work'])

  const importedWork = result.imported.find(a => a.id === 'work')
  assert.equal(importedWork.displayName, 'Work Account')
  assert.equal(importedWork.home, workCache)
  assert.equal(importedWork.system, false)
  assert.equal(importedWork.priority, 2)
  assert.equal(importedWork.weight, 3)
  assert.deepEqual(importedWork.visibleModels, ['claude-opus-5-5'])
  assert.deepEqual(importedWork.env, { HTTPS_PROXY: 'http://127.0.0.1:7890' })

  const importedSpare = result.imported.find(a => a.id === 'spare')
  assert.equal(importedSpare.home, orphanCache)
  assert.equal(importedSpare.enabled, true)
})

test('runtime boots cleanly with empty accounts and wakes once configure adds a usable account', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pi-agy-empty-boot-'))
  const runtime = new AntigravityRuntime({
    config: {
      ...defaultConfig(),
      command: fake,
      home,
      accounts: [],
      autoPatch: false,
      patchScript: join(home, 'missing.py'),
      warmup: false,
    },
    spawnAcp: (argv, cwd, env) => {
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
        terminate: () => child.kill(),
        stderrTail: () => '',
      }
    },
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? 'fake-agy 0.0.1' : '{}', stderr: '' }),
    readImage: async () => undefined,
    canReadImages: () => false,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
    autoRefreshOnBoot: false,
  })
  runtimes.push(runtime)

  assert.deepEqual(runtime.status().accounts, [])
  assert.equal(buildLayouts({ home, accounts: [] }).length, 0)
  assert.equal(pluginHome(home).includes(home), true)

  await assert.rejects(async () => {
    for await (const _chunk of runtime.stream({
      provider: 'antigravity',
      model: 'gemini-4-argon',
      sessionId: 'empty-1',
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      // unreachable
    }
  }, err => err?.code === 'AUTH')

  runtime.configure({
    accounts: [{ id: SYSTEM_ACCOUNT_ID, displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
  })
  const chunks = []
  for await (const chunk of runtime.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'empty-1',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {
    chunks.push(chunk)
  }
  assert.equal(chunks.at(-1).reason.kind, 'stop')
})
