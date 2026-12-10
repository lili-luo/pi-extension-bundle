import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildCookieHeader, decryptCookiePayload, parseCookieString, resolveModelsUrl } from '../lib/auth.js'
import { findBrowser } from '../lib/browser-login.js'
import {
  buildPiThinkingLevelMap,
  canonicalModelId,
  discoverDumateCatalog,
  discoverDumateModels,
  fallbackWireModelId,
  importGatewayModels,
  normalizeDumateRequestBody,
  RATE_LIMIT_FALLBACK_MAP,
  reasoningSpecFor,
  resolveWireModelId,
  wireSupportsToolImage,
} from '../lib/catalog.js'
import {
  baiduSessionCookies,
  defaultConfig,
  getDumateHomeDir,
  hasLoginSession,
  hasSessionHint,
  importFromDsh,
  loadConfigFile,
  pickLoginCookies,
  readSavedSession,
  saveConfigFile,
  writeSavedSession,
} from '../lib/config.js'
import { parseGrowthGroups, runGrowthAutoCycle } from '../lib/growth-plan.js'
import { OpenAiSseParser } from '../lib/sse.js'

test('pruned built-in roster exposes exactly 8 reliable real models ordered by output rate', () => {
  const models = discoverDumateModels({ userDataDir: '/definitely/missing/dumate', showRate: true })
  assert.equal(models.length, 8)
  assert.equal(models[0].id, 'qwen3.5-35b-a3b')
  assert.match(models[0].name, /0\.037pt\/k/)
  assert.equal(models[0].supportsImage, true)

  const flash = models.find(m => m.id === 'deepseek-v41-flash')
  assert.ok(flash)
  assert.equal(flash.supportsToolImage, true)
  assert.equal(flash.reasoning, true)
  assert.equal(flash.pointsPer1kOut, 2)

  assert.equal(resolveWireModelId('deepseek-v41-flash'), 'dm-auto-model/text.L0')
  assert.equal(fallbackWireModelId('dm-auto-model/text.L0'), 'deepseek-v41-flash')
  assert.equal(RATE_LIMIT_FALLBACK_MAP['qwen4-max'], 'dm-auto-model/text.L2')
  assert.equal(RATE_LIMIT_FALLBACK_MAP['kimi-k31'], 'dm-auto-model/text.L1')
  assert.equal(canonicalModelId('dm-auto-model/text.L0'), 'deepseek-v41-flash')
  assert.equal(wireSupportsToolImage('dm-auto-model/text.L0', true), true)
  assert.equal(wireSupportsToolImage('deepseek-v41-flash', true), false)

  for (const hidden of [
    'deepseek-v4-pro',
    'glm-53',
    'glm-53-flash',
    'kimi-k3',
    'model-text',
    'model-mm',
    'dm-auto-model/text.L0',
    'dm-auto-model/text.L1',
    'dm-auto-model/text.L2',
    'dm-auto-model/mm.L0',
    'dm-auto-model/mm.L1',
    'dm-auto-model/mm.L2',
    'glm-5',
    'deepseek-v4-flash-0731',
    'qwen2.5-vl-32b-instruct',
    'ernie-4.5-turbo-vl-32k',
    'qwen3.5-397b-a17b',
  ]) {
    assert.equal(models.some(m => m.id === hidden), false, `expected throttled/alias model ${hidden} to be hidden`)
  }
})

test('live /v1/models import filters internal, gated, and redundant alias entries', () => {
  assert.equal(
    resolveModelsUrl('https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions'),
    'https://dumate-svc.baidu.com/gateway/apis/v1/models',
  )
  const sample = [
    { id: 'BG-6.2-S', limit: { input: 1050000, output: 128000 }, modalities: { input: ['text', 'image'], output: ['text'] }, thinking: { mode: 'never' } },
    { id: 'glm-54', limit: { input: 1000000, output: 128000 }, modalities: { input: ['text', 'image'], output: ['text'] }, thinking: { mode: 'always', levels: ['low', 'medium', 'high'], default_effort: 'medium' } },
    { id: 'model-text', limit: { input: 1000000, output: 384000 }, modalities: { input: ['text', 'image'], output: ['text'], tool_result: ['text', 'image'] }, thinking: { mode: 'never' } },
    { id: 'dm-auto-model/mm.L1', limit: { input: 1000000, output: 384000 }, modalities: { input: ['text', 'image'], output: ['text'], tool_result: ['text', 'image'] }, thinking: { mode: 'never' } },
    { id: 'glm-5', limit: { input: 1000000, output: 128000 }, modalities: { input: ['text'], output: ['text'] }, thinking: { mode: 'never' } },
    { id: 'qwen3.5-397b-a17b', limit: { input: 200000, output: 32000 }, modalities: { input: ['text'], output: ['text'] }, thinking: { mode: 'never' } },
    { id: 'qwen3-embedding-4b', limit: { input: 200000, output: 32000 }, modalities: { input: ['text'], output: ['text'] }, thinking: { mode: 'never' } },
    { id: 'qwen4-max', limit: { input: 983000, output: 128000 }, modalities: { input: ['text', 'image'], output: ['text'] }, thinking: { mode: 'switchable' } },
    { id: 'dm-auto-model/text.L0', limit: { input: 1000000, output: 384000 }, modalities: { input: ['text', 'image'], output: ['text'], tool_result: ['text', 'image'] }, thinking: { mode: 'never' } },
  ]
  const filtered = importGatewayModels(sample)
  assert.deepEqual(filtered.map(m => m.id), ['qwen4-max'])
  assert.equal(filtered.find(m => m.id === 'qwen4-max')?.supportsToolImage, true)

  const gatedAllowed = importGatewayModels(sample, { allowGated: true })
  assert.equal(gatedAllowed.some(m => m.id === 'glm-54'), true)
  assert.equal(gatedAllowed.some(m => m.id === 'model-text'), false)
  assert.equal(gatedAllowed.some(m => m.id === 'dm-auto-model/text.L0'), false)

  const cat = discoverDumateCatalog({ liveGatewayModels: sample, showRate: true })
  assert.equal(cat.source, 'gateway-live')
  assert.equal(cat.models.length, 1)
})

test('thinkingLevelMap and normalizeDumateRequestBody align across all four backend families', () => {
  const v41Spec = reasoningSpecFor('dm-auto-model/text.L0')
  assert.ok(v41Spec)
  assert.deepEqual(buildPiThinkingLevelMap(v41Spec), {
    off: 'off',
    minimal: null,
    low: 'high',
    medium: 'high',
    high: 'high',
    xhigh: 'max',
    max: 'max',
  })

  const glmSpec = reasoningSpecFor('glm-53-flash')
  assert.ok(glmSpec)
  assert.deepEqual(buildPiThinkingLevelMap(glmSpec), {
    off: null,
    minimal: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: null,
    max: null,
  })

  const kimiSpec = reasoningSpecFor('kimi-k31')
  assert.ok(kimiSpec)
  assert.equal(buildPiThinkingLevelMap(kimiSpec).off, 'off')
  assert.equal(buildPiThinkingLevelMap(kimiSpec).medium, 'medium')
  assert.equal(buildPiThinkingLevelMap(kimiSpec).max, null)

  const qwenSpec = reasoningSpecFor('qwen4-max')
  assert.ok(qwenSpec)
  assert.equal(buildPiThinkingLevelMap(qwenSpec).off, 'off')
  assert.equal(buildPiThinkingLevelMap(qwenSpec).high, 'high')
  assert.equal(buildPiThinkingLevelMap(qwenSpec).max, null)

  const flashMax = normalizeDumateRequestBody({ model: 'dm-auto-model/text.L0', stream: true, reasoning_effort: 'max' })
  assert.equal(flashMax.reasoning_effort, 'max')
  assert.deepEqual(flashMax.thinking, { type: 'enabled' })
  assert.equal(flashMax.enable_thinking, true)

  const qwenToggle = normalizeDumateRequestBody({ model: 'qwen4-max', stream: true, reasoning_effort: 'high' })
  assert.equal(qwenToggle.reasoning_effort, 'high')
  assert.deepEqual(qwenToggle.thinking, { type: 'enabled' })
  assert.equal(qwenToggle.enable_thinking, true)

  const qwenToggleOff = normalizeDumateRequestBody({ model: 'qwen4-max', stream: true, reasoning_effort: 'off' })
  assert.equal(qwenToggleOff.reasoning_effort, 'none')
  assert.deepEqual(qwenToggleOff.thinking, { type: 'disabled' })
  assert.equal(qwenToggleOff.enable_thinking, false)

  const qwen35Spec = reasoningSpecFor('qwen3.5-35b-a3b')
  assert.ok(qwen35Spec)
  assert.equal(qwen35Spec.wireStyle, 'toggle')
  assert.equal(discoverDumateModels({ userDataDir: '/missing' }).find(m => m.id === 'qwen3.5-27b')?.supportsToolImage, true)
  assert.equal(discoverDumateModels({ userDataDir: '/missing' }).find(m => m.id === 'qwen3.5-35b-a3b')?.supportsToolImage, false)
})

test('config storage, permissions, and explicit importFromDsh stay strictly isolated', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-dumate-cfg-'))
  const dshHome = join(root, 'fake-dsh')
  const piHome = join(root, 'fake-pi-dumate')
  try {
    const prevEnv = process.env.PI_DUMATE_HOME
    process.env.PI_DUMATE_HOME = piHome
    try {
      assert.equal(getDumateHomeDir(), piHome)
    } finally {
      if (prevEnv === undefined) delete process.env.PI_DUMATE_HOME
      else process.env.PI_DUMATE_HOME = prevEnv
    }

    const cfgPath = join(piHome, 'config.json')
    const cfg = defaultConfig()
    assert.equal(cfg.autoGrowthPlan, false)
    assert.equal(cfg.autoFallbackOnRateLimit, true)
    saveConfigFile(cfg, cfgPath)
    assert.equal(statSync(cfgPath).mode & 0o777, 0o644)

    saveConfigFile({ ...cfg, manualCookie: 'bce-sessionid=s; bce-user-info=u' }, cfgPath)
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600)
    assert.equal(loadConfigFile(cfgPath).manualCookie, 'bce-sessionid=s; bce-user-info=u')

    const sessPath = join(piHome, 'session.json')
    writeSavedSession('bce-sessionid=abc; bce-user-info=xyz', '测试账号', sessPath)
    assert.equal(statSync(sessPath).mode & 0o777, 0o600)
    assert.equal(readSavedSession(sessPath)?.accountName, '测试账号')

    // Populate a fake DSH storage and verify explicit one-way import
    const dshStorage = join(dshHome, 'storages', 'dsh-llm-dumate')
    mkdirSync(dshStorage, { recursive: true })
    const origSession = JSON.stringify({
      schema: 1,
      accountName: 'DSH导入账号',
      cookie: 'bce-sessionid=dsh-sid; bce-user-info=dsh-csrf',
      savedAt: '2026-12-10T00:00:00.000Z',
    })
    writeFileSync(join(dshStorage, 'session.json'), origSession)
    writeFileSync(join(dshStorage, 'catalog-cache.json'), JSON.stringify({
      schema: 1,
      syncedAt: '2026-12-10T00:00:00.000Z',
      models: [{ id: 'qwen4-max', limit: { input: 983000, output: 128000 }, modalities: { input: ['text'], output: ['text'] } }],
    }))

    const target2 = join(root, 'imported-pi')
    const res = importFromDsh({ dshHome, targetHome: target2 })
    assert.equal(res.ok, true)
    assert.equal(res.sessionImported, true)
    assert.equal(res.catalogImported, true)
    assert.equal(res.accountName, 'DSH导入账号')
    assert.equal(statSync(join(target2, 'session.json')).mode & 0o777, 0o600)
    assert.equal(readSavedSession(join(target2, 'session.json'))?.accountName, 'DSH导入账号')
    assert.equal(readFileSync(join(dshStorage, 'session.json'), 'utf8'), origSession)
    assert.equal(existsSync(join(target2, 'catalog-cache.json')), true)

    // Refuse writing inside DSH home
    const refused = importFromDsh({ dshHome, targetHome: join(dshHome, 'sub') })
    assert.equal(refused.ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('desktop AES-256-GCM decryption, cookie filtering, and browser override validation', () => {
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const plain = JSON.stringify([{ name: 'bce-sessionid', value: 'abc', domain: '.baidu.com' }])
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const blob = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64')
  const cookies = decryptCookiePayload(key, blob)
  assert.equal(cookies[0].name, 'bce-sessionid')

  const header = buildCookieHeader([
    { name: 'bce-sessionid', value: 'ok', domain: '.baidu.com' },
    { name: 'HMACCOUNT', value: 'skip', domain: '.hm.baidu.com' },
  ], 'console.bce.baidu.com')
  assert.equal(header, 'bce-sessionid=ok')
  assert.equal(parseCookieString('Cookie: a=1; bce-sessionid="x y"').length, 2)

  const picked = pickLoginCookies([
    { name: 'bce-user-info', value: 'csrf', domain: 'console.bce.baidu.com' },
    { name: 'bce-sessionid', value: 'sess', domain: '.bce.baidu.com' },
    { name: 'other', value: 'nope', domain: 'example.com' },
  ])
  assert.equal(hasLoginSession(picked), true)
  assert.equal(hasSessionHint(baiduSessionCookies([{ name: 'BDUSS', value: 'bd', domain: '.baidu.com' }])), true)

  const prev = process.env.DUMATE_BROWSER_PATH
  process.env.DUMATE_BROWSER_PATH = join(tmpdir(), 'missing-browser-bin')
  try {
    assert.throws(() => findBrowser(), /DUMATE_BROWSER_PATH/)
  } finally {
    if (prev === undefined) delete process.env.DUMATE_BROWSER_PATH
    else process.env.DUMATE_BROWSER_PATH = prev
  }
})

test('SSE parser handles reasoning, text, parallel interleaved tool calls, and cached/reasoning usage', () => {
  const parser = new OpenAiSseParser()
  const payload = [
    'data: {"choices":[{"delta":{"reasoning_content":"思考一下"}}]}',
    '',
    'data: {"choices":[{"delta":{"content":"准备调用工具"}}]}',
    '',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read","arguments":"{\\"path\\":"}},{"index":1,"id":"call_b","function":{"name":"grep","arguments":"{\\"q\\":"}}]}}]}',
    '',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}},{"index":1,"function":{"arguments":"\\"foo\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens_details":{"reasoning_tokens":12}}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n')

  const chunks = [...parser.push(payload), ...parser.end()]
  const toolEnds = chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(toolEnds.length, 2)
  assert.equal(toolEnds[0].block.id, 'call_a')
  assert.equal(toolEnds[0].block.name, 'read')
  assert.equal(toolEnds[0].block.arguments, '{"path":"a.ts"}')
  assert.equal(toolEnds[1].block.id, 'call_b')
  assert.equal(toolEnds[1].block.name, 'grep')
  assert.equal(toolEnds[1].block.arguments, '{"q":"foo"}')

  const usage = chunks.find(c => c.type === 'usage')?.usage
  assert.ok(usage)
  assert.equal(usage.inputTokens, 60)
  assert.equal(usage.cacheReadTokens, 40)
  assert.equal(usage.outputTokens, 30)
  assert.equal(usage.reasoningTokens, 12)
  assert.equal(chunks.at(-1)?.reason, 'tool-calls')

  // Truncated EOF without [DONE] / finish_reason errors and omits incomplete tool calls
  const trunc = new OpenAiSseParser()
  const truncChunks = [
    ...trunc.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_part","function":{"name":"run","arguments":"{\\"a\\":"}}]}}]}\n\n'),
    ...trunc.end(),
  ]
  assert.equal(truncChunks.some(c => c.type === 'block-end' && c.block.type === 'tool-call'), false)
  assert.equal(truncChunks.at(-1)?.reason, 'error')

  // Split tool name + missing index correlated by id + split CRLF + interleaved reasoning
  const split = new OpenAiSseParser()
  const splitChunks = [
    ...split.push('data: {"choices":[{"delta":{"reasoning_content":"A"}}]}\r'),
    ...split.push('\n\r\ndata: {"choices":[{"delta":{"content":"mid"}}]}\n\ndata: {"choices":[{"delta":{"reasoning_content":"B"}}]}\n\n'),
    ...split.push('data: {"choices":[{"delta":{"tool_calls":[{"id":"c_sp","function":{"name":"get_"}}]}}]}\n\n'),
    ...split.push('data: {"choices":[{"delta":{"tool_calls":[{"id":"c_sp","function":{"name":"price","arguments":"{\\"k\\":1}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'),
    ...split.end(),
  ]
  const textEnds = splitChunks.filter(c => c.type === 'block-end' && c.block.type !== 'tool-call').map(c => `${c.block.type}:${c.block.text}`)
  assert.deepEqual(textEnds, ['reasoning:A', 'text:mid', 'reasoning:B'])
  const toolEnd = splitChunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(toolEnd.length, 1)
  assert.equal(toolEnd[0].block.name, 'get_price')
})

test('growth-plan classifies tasks and completes automatable waves with draws', async () => {
  const parsed = parseGrowthGroups({
    groups: [
      {
        group_code: 'starter',
        group_name: '搭子初启',
        bonus_reward_count: 1,
        tasks: [
          { task_id: 1, task_type: 'QUERY_INPUT', title: '问搭子', query: '你好', repeat_count: 1, completed_count: 0, reward_count: 1 },
          { task_id: 2, task_type: 'DUAL_LOGIN', title: '双端登录', repeat_count: 1, completed_count: 0, reward_points: 1000 },
        ],
      },
    ],
  })
  assert.equal(parsed.groups.length, 1)
  assert.equal(parsed.tasks.length, 2)
  assert.equal(parsed.tasks[0].automatable, true)
  assert.equal(parsed.tasks[1].automatable, false)

  let wave1Done = false
  let wave2Done = false
  let remainingDraws = 0
  let drawsMade = 0
  const completedIds = []
  const fakeFetch = async (url, init) => {
    const href = String(url)
    if (href.includes('/growth-plan/tasks')) {
      const tasks = [
        { task_id: 101, task_type: 'USE_SKILL', title: '体验技能', repeat_count: 1, completed_count: wave1Done ? 1 : 0, reward_count: 1 },
        { task_id: 202, task_type: 'DUAL_LOGIN', title: '下载客户端', repeat_count: 1, completed_count: 0, reward_points: 5000 },
      ]
      if (wave1Done) {
        tasks.push({ task_id: 102, task_type: 'USE_SKILL', title: '进阶技能', repeat_count: 1, completed_count: wave2Done ? 1 : 0, reward_count: 1 })
      }
      return new Response(JSON.stringify({ code: 0, success: true, result: { groups: [{ group_code: 'adv', group_name: '进阶挑战', tasks }] } }), { status: 200 })
    }
    if (href.includes('/growth-plan/draw/status')) {
      return new Response(JSON.stringify({ code: 0, success: true, result: { remaining_draws: remainingDraws, my_prizes: [] } }), { status: 200 })
    }
    if (href.includes('/growth-plan/task/complete')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      completedIds.push(body.task_id)
      if (body.task_id === 101) { wave1Done = true; remainingDraws += 1 }
      if (body.task_id === 102) { wave2Done = true; remainingDraws += 1 }
      return new Response(JSON.stringify({ code: 0, success: true, result: { reward_count: 1 } }), { status: 200 })
    }
    if (href.includes('/growth-plan/draw')) {
      remainingDraws = Math.max(0, remainingDraws - 1)
      drawsMade += 1
      return new Response(JSON.stringify({ code: 0, success: true, result: { draw_record_id: `r-${drawsMade}`, prize_name: drawsMade === 1 ? '50积分' : '100积分', prize_type: 'POINTS' } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 404 }), { status: 404 })
  }

  const res = await runGrowthAutoCycle({
    manualCookie: 'bce-sessionid=sid; bce-user-info=csrf',
    fetchImpl: fakeFetch,
    pauseMs: 0,
  })
  assert.equal(res.ok, true)
  assert.deepEqual(completedIds, [101, 102])
  assert.equal(res.tasksDoneCount, 2)
  assert.equal(res.drawsCount, 2)
  assert.deepEqual(res.prizesWon.map(p => p.prizeName), ['50积分', '100积分'])
})
