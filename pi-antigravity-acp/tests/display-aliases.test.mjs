// Tests for provider and model display aliases projected into Pi models while keeping canonical route ids.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConfig, validateConfig } from '../lib/config.js'
import { buildPiModels } from '../lib/pi-bridge.js'
import { AntigravityRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-agy.mjs')
const runtimes = []

after(async () => {
  for (const runtime of runtimes) await runtime.dispose()
})

function makeRuntime(extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pi-agy-alias-'))
  const runtime = new AntigravityRuntime({
    config: {
      ...defaultConfig(),
      command: fake,
      home,
      autoPatch: false,
      patchScript: join(home, 'missing.py'),
      warmup: false,
      ...extra,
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
  return runtime
}

test('modelDisplayNames project aliases onto Pi models without changing canonical route ids', () => {
  let changedCount = 0
  const runtime = makeRuntime({
    displayName: ' My Google ',
    modelDisplayNames: { 'gemini-4-hydrogen': ' My Reasoner ', 'offline-model': 'Saved Alias' },
  })
  assert.equal(runtime.displayName(), 'My Google')
  const before = buildPiModels(runtime)
  const hydrogenBefore = before.find(m => m.id === 'gemini-4-hydrogen')
  assert.equal(hydrogenBefore.name, 'My Reasoner')
  assert.equal(hydrogenBefore.id, 'gemini-4-hydrogen')
  assert.equal(before.find(m => m.id === 'offline-model'), undefined, 'unoffered alias stays hidden until advertised')

  const status = runtime.configure({
    displayName: '  ',
    modelDisplayNames: { 'gemini-4-hydrogen': '', 'claude-opus-5-5': '  Opus Alias  ' },
  })
  changedCount++
  assert.ok(changedCount === 1)
  assert.equal(status.displayName, 'Antigravity')
  assert.deepEqual(status.modelDisplayNames, { 'claude-opus-5-5': 'Opus Alias' })
  assert.equal(status.models.find(m => m.id === 'gemini-4-hydrogen').name, 'Gemini 4 Hydrogen')
  assert.equal(buildPiModels(runtime).find(m => m.id === 'claude-opus-5-5').name, 'Opus Alias')
})

test('validateConfig ignores prototype-polluting modelDisplayNames keys and trims non-empty aliases', () => {
  const malicious = JSON.parse('{"__proto__":"Safe","constructor":"Name","prototype":"Proto","gemini-4-argon":"  Trimmed Argon  ","empty":"   "}')
  const cfg = validateConfig({
    displayName: '   ',
    modelDisplayNames: malicious,
  })
  assert.equal(cfg.displayName, 'Antigravity')
  assert.deepEqual(Object.keys(cfg.modelDisplayNames), ['gemini-4-argon'])
  assert.equal(cfg.modelDisplayNames['gemini-4-argon'], 'Trimmed Argon')
  assert.equal(({}).constructor.name, 'Object')
  assert.equal(({}).__proto__, Object.prototype)
})
