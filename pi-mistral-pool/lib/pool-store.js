/**
 * Pool store, key routing, billing probes, pricing ledger, model CRUD,
 * and explicit DSH store import for `pi-mistral-pool`.
 *
 * Pure zero-dependency Node ESM.
 * @module pi-mistral-pool/pool-store
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, writeFile, rename, chmod, mkdir, copyFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { effectiveModels, normalizeModelEntry, presetForModel } from './adapter.js'

export const DEFAULT_PROVIDER = 'mistral-vibe'
export const DEFAULT_DISPLAY_NAME = 'Mistral Vibe'
export const DEFAULT_PORT = 28402
export const DEFAULT_UPSTREAM = 'https://api.mistral.ai'
export const STORE_FILE = 'mistral-pool.json'
export const DEFAULT_CNY_PER_USD = 6.79
export const PRICING_VERSION = 2
export const DIRECT_API_CUTOFF_MS = Date.parse('2026-12-01T00:00:00Z')
export const MAX_AFFINITY = 200
export const AFFINITY_PARSE_MAX_BYTES = 64 * 1024
export const CACHED_DISCOUNT = 0.1
export const BILLING_REFRESH_MS = 30 * 60 * 1000
export const BILLING_TIMEOUT_MS = 8_000
export const BILLING_TRUST_MS = 24 * 60 * 60 * 1000
export const BILLING_BLIND_MS = 6 * 60 * 60 * 1000

export const MODEL_ALIASES = {
  'deepseek-v4-1-flash-1017': 'flash',
  'deepseek-v4.1-flash-1017': 'flash',
  'deepseek-v4.1-flash': 'flash',
  'deepseek-v4-flash': 'flash',
  'deepseek-flash': 'flash',
  'zai-glm-5-3': 'glm-5.3',
  'zai-glm-5-3-flash': 'glm-5.3-flash',
  'zai-glm-5-2': 'glm',
}

export const DEFAULT_PRICING = {
  'mistral-large': { in: 2, out: 6, cached: 0.2 },
  'mistral-medium': { in: 0.4, out: 2, cached: 0.04 },
  'mistral-small': { in: 0.2, out: 0.6, cached: 0.02 },
  'codestral': { in: 0.3, out: 0.9, cached: 0.03 },
  'devstral-medium': { in: 0.4, out: 2, cached: 0.04 },
  'devstral-small': { in: 0.1, out: 0.3, cached: 0.01 },
  'devstral': { in: 0.4, out: 2, cached: 0.04 },
  'pixtral-large': { in: 2, out: 6, cached: 0.2 },
  'open-mistral-nemo': { in: 0.15, out: 0.15, cached: 0.015 },
  'magistral-medium': { in: 2, out: 5, cached: 0.2 },
  'magistral-small': { in: 0.5, out: 1.5, cached: 0.05 },
}

function expandTilde(raw) {
  const s = String(raw ?? '').trim()
  if (s === '~') return homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return resolve(homedir(), s.slice(2))
  return resolve(s)
}

/** Resolve the Pi agent home directory used for default pool storage. */
export function resolvePiHome(customHome) {
  if (typeof customHome === 'string' && customHome.trim() !== '') {
    return expandTilde(customHome)
  }
  if (typeof process.env.PI_MISTRAL_POOL_HOME === 'string' && process.env.PI_MISTRAL_POOL_HOME.trim() !== '') {
    return expandTilde(process.env.PI_MISTRAL_POOL_HOME)
  }
  if (typeof process.env.PI_CODING_AGENT_DIR === 'string' && process.env.PI_CODING_AGENT_DIR.trim() !== '') {
    return expandTilde(process.env.PI_CODING_AGENT_DIR)
  }
  return join(homedir(), '.pi', 'agent')
}

/**
 * Resolve `{ home, storeFile, cacheDir }` honoring `PI_MISTRAL_POOL_CONFIG`,
 * `PI_MISTRAL_POOL_HOME`, `PI_CODING_AGENT_DIR`, and explicit options.
 */
export function resolvePoolPaths(options = {}) {
  const rawConfig = typeof options.configFile === 'string' && options.configFile.trim() !== ''
    ? options.configFile.trim()
    : typeof process.env.PI_MISTRAL_POOL_CONFIG === 'string' && process.env.PI_MISTRAL_POOL_CONFIG.trim() !== ''
      ? process.env.PI_MISTRAL_POOL_CONFIG.trim()
      : ''

  const hasExplicitHome = (typeof options.home === 'string' && options.home.trim() !== '')
    || (typeof process.env.PI_MISTRAL_POOL_HOME === 'string' && process.env.PI_MISTRAL_POOL_HOME.trim() !== '')

  const storeFile = rawConfig
    ? expandTilde(rawConfig)
    : join(resolvePiHome(options.home), STORE_FILE)

  const home = hasExplicitHome
    ? resolvePiHome(options.home)
    : rawConfig
      ? dirname(storeFile)
      : resolvePiHome(options.home)

  const cacheDir = typeof options.cacheDir === 'string' && options.cacheDir.trim() !== ''
    ? expandTilde(options.cacheDir)
    : join(home, 'mistral-pool')

  return { home, storeFile, cacheDir }
}

function storeFileFromTarget(target) {
  if (target && typeof target === 'object' && typeof target.storeFile === 'string') {
    return target.storeFile
  }
  if (typeof target === 'string' && target.endsWith('.json')) {
    return expandTilde(target)
  }
  return join(resolvePiHome(target), STORE_FILE)
}

function makeInputError(message, status = 400) {
  const error = new Error(message)
  error.status = status
  return error
}

/** Empty pool, used when no store exists yet. */
export function emptyStore() {
  return {
    version: 1,
    mode: 'acp',
    directKeyScope: 'auto',
    port: DEFAULT_PORT,
    upstream: DEFAULT_UPSTREAM,
    pricing: {},
    currentId: null,
    affinity: {},
    keys: [],
    pricingVersion: 0,
  }
}

/** Classify a pool key as `$300` Vibe or `$30` Studio. */
export function keyKindOf(keyRecord) {
  if (keyRecord?.kind === 'vibe' || keyRecord?.kind === 'studio') return keyRecord.kind
  return Number(keyRecord?.faceUsd ?? 0) >= 100 ? 'vibe' : 'studio'
}

/** Integer priority for a key (higher number = higher priority, default 0). */
export function keyPriorityOf(keyRecord) {
  const n = Number(keyRecord?.priority)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

/** Positive routing weight for a key within the same priority tier (default 1). */
export function keyWeightOf(keyRecord) {
  const n = Number(keyRecord?.weight)
  return Number.isFinite(n) && n > 0 ? n : 1
}

function parsePriorityInput(value, fallback = 0) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < -9999 || n > 9999) {
    throw makeInputError('优先级必须为整数', 400)
  }
  return n
}

function parseWeightInput(value, fallback = 1) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0 || n > 10000) {
    throw makeInputError('权重必须为大于 0 的数字', 400)
  }
  return Math.round(n * 1e4) / 1e4
}

/** Generate the next sequential key id (`key-01`, `key-02`, ...), avoiding collisions. */
export function nextKeyId(keys) {
  const list = Array.isArray(keys) ? keys : []
  const taken = new Set(list.map((k) => k?.id).filter(Boolean))
  let maxNum = 0
  for (const item of list) {
    const match = /^key-(\d+)$/.exec(String(item?.id ?? ''))
    if (match) {
      const n = Number(match[1])
      if (Number.isFinite(n) && n > maxNum) maxNum = n
    }
  }
  let next = maxNum + 1
  while (taken.has(`key-${String(next).padStart(2, '0')}`)) next += 1
  return `key-${String(next).padStart(2, '0')}`
}

/**
 * Validate and append a new key record into `store.keys`.
 * Throws an Error with `.status` (400 or 409) on invalid or duplicate input.
 */
export function addKey(store, input = {}) {
  const rawKey = String(input?.key ?? '').trim()
  if (!rawKey) throw makeInputError('API Key 不能为空', 400)
  if (/\s/.test(rawKey)) throw makeInputError('API Key 不能包含空白字符', 400)

  const existing = Array.isArray(store?.keys) ? store.keys : []
  const dup = existing.find((k) => k?.key === rawKey)
  if (dup) {
    throw makeInputError(
      `该 API Key 已存在于池中（${dup.id}${dup.account ? ` · ${dup.account}` : ''}）`,
      409,
    )
  }

  let explicitKind = ''
  if (input?.kind !== undefined && input?.kind !== null && input?.kind !== '') {
    if (input.kind !== 'vibe' && input.kind !== 'studio') {
      throw makeInputError('类型仅支持 vibe 或 studio', 400)
    }
    explicitKind = input.kind
  }

  let faceUsd
  if (input?.faceUsd !== undefined && input?.faceUsd !== null && String(input.faceUsd).trim() !== '') {
    faceUsd = Number(input.faceUsd)
    if (!Number.isFinite(faceUsd) || faceUsd < 0) {
      throw makeInputError('面值必须为非负数字', 400)
    }
  } else {
    faceUsd = explicitKind === 'studio' ? 30 : 300
  }

  const resolvedKind = explicitKind || (faceUsd >= 100 ? 'vibe' : 'studio')

  let usedUsd = 0
  if (input?.usedUsd !== undefined && input?.usedUsd !== null && String(input.usedUsd).trim() !== '') {
    usedUsd = Number(input.usedUsd)
    if (!Number.isFinite(usedUsd) || usedUsd < 0) {
      throw makeInputError('已用金额必须为非负数字', 400)
    }
  }

  const priority = parsePriorityInput(input?.priority, 0)
  const weight = parseWeightInput(input?.weight, 1)

  const record = {
    id: nextKeyId(existing),
    kind: resolvedKind,
    account: String(input?.account ?? '').trim(),
    memo: String(input?.memo ?? '').trim(),
    key: rawKey,
    faceUsd: Math.round(faceUsd * 1e4) / 1e4,
    usedUsd: Math.round(usedUsd * 1e8) / 1e8,
    priority,
    weight,
    tokens: { input: 0, output: 0, cached: 0 },
    models: {},
    requests: 0,
    status: 'active',
    lastError: '',
    lastUsedAt: 0,
    exhaustedAt: 0,
    unpriced: false,
  }

  store.keys ??= []
  store.keys.push(record)
  if (input?.setCurrent === true) {
    store.currentId = record.id
  }
  return record
}

/** Remove a key record from `store.keys`, releasing pinned conversations and clearing `currentId` if needed. */
export function deleteKey(store, id) {
  const list = Array.isArray(store?.keys) ? store.keys : []
  const idx = list.findIndex((k) => k?.id === id)
  if (idx < 0) throw makeInputError('unknown key', 404)

  const [removed] = list.splice(idx, 1)
  if (store?.affinity && typeof store.affinity === 'object') {
    for (const [affinityKey, pinnedId] of Object.entries(store.affinity)) {
      if (pinnedId === removed.id) delete store.affinity[affinityKey]
    }
  }
  if (store?.currentId === removed.id) {
    store.currentId = null
  }
  return removed
}

/** Enable a key record (restoring an exhausted or disabled key back to active). */
export function enableKey(store, id) {
  const record = (Array.isArray(store?.keys) ? store.keys : []).find((k) => k?.id === id)
  if (!record) throw makeInputError('unknown key', 404)
  record.status = 'active'
  record.exhaustedAt = 0
  record.lastError = ''
  return record
}

/** Disable a key record manually, releasing pinned conversations and clearing `currentId` if needed. */
export function disableKey(store, id) {
  const record = (Array.isArray(store?.keys) ? store.keys : []).find((k) => k?.id === id)
  if (!record) throw makeInputError('unknown key', 404)
  record.status = 'disabled'
  if (store?.affinity && typeof store.affinity === 'object') {
    for (const [affinityKey, pinnedId] of Object.entries(store.affinity)) {
      if (pinnedId === record.id) delete store.affinity[affinityKey]
    }
  }
  if (store?.currentId === record.id) {
    store.currentId = null
  }
  return record
}

/** Update priority and/or weight of an existing key record. */
export function updateKeySchedule(store, id, input = {}) {
  const record = (Array.isArray(store?.keys) ? store.keys : []).find((k) => k?.id === id)
  if (!record) throw makeInputError('unknown key', 404)
  if (input?.priority !== undefined && input?.priority !== null && String(input.priority).trim() !== '') {
    record.priority = parsePriorityInput(input.priority, keyPriorityOf(record))
  }
  if (input?.weight !== undefined && input?.weight !== null && String(input.weight).trim() !== '') {
    record.weight = parseWeightInput(input.weight, keyWeightOf(record))
  }
  return record
}

/** Update any editable fields of an existing key record. */
export function updateKey(store, id, input = {}) {
  const list = Array.isArray(store?.keys) ? store.keys : []
  const record = list.find((k) => k?.id === id)
  if (!record) throw makeInputError('unknown key', 404)

  if (input?.key !== undefined && input?.key !== null && String(input.key).trim() !== '') {
    const rawKey = String(input.key).trim()
    if (/\s/.test(rawKey)) throw makeInputError('API Key 不能包含空白字符', 400)
    const dup = list.find((k) => k?.id !== record.id && k?.key === rawKey)
    if (dup) {
      throw makeInputError(
        `该 API Key 已存在于池中（${dup.id}${dup.account ? ` · ${dup.account}` : ''}）`,
        409,
      )
    }
    record.key = rawKey
  }

  if (input?.account !== undefined) {
    record.account = String(input.account ?? '').trim()
  }
  if (input?.memo !== undefined) {
    record.memo = String(input.memo ?? '').trim()
  }
  if (input?.kind !== undefined && input?.kind !== null && input?.kind !== '') {
    if (input.kind !== 'vibe' && input.kind !== 'studio') {
      throw makeInputError('类型仅支持 vibe 或 studio', 400)
    }
    record.kind = input.kind
  }
  if (input?.faceUsd !== undefined && input?.faceUsd !== null && String(input.faceUsd).trim() !== '') {
    const face = Number(input.faceUsd)
    if (!Number.isFinite(face) || face < 0) {
      throw makeInputError('面值必须为非负数字', 400)
    }
    record.faceUsd = Math.round(face * 1e4) / 1e4
  }
  if (input?.priority !== undefined && input?.priority !== null && String(input.priority).trim() !== '') {
    record.priority = parsePriorityInput(input.priority, keyPriorityOf(record))
  }
  if (input?.weight !== undefined && input?.weight !== null && String(input.weight).trim() !== '') {
    record.weight = parseWeightInput(input.weight, keyWeightOf(record))
  }
  return record
}

/** Add a model entry to `store.models`, cloning defaults first if uncustomized. */
export function addModel(store, input = {}) {
  const id = String(input?.id ?? '').trim()
  if (!id) throw makeInputError('模型 ID 不能为空', 400)
  if (/\s/.test(id)) throw makeInputError('模型 ID 不能包含空白字符', 400)

  const current = effectiveModels(store)
  if (current.some((m) => m.id === id)) {
    throw makeInputError(`模型 ${id} 已存在于目录中`, 409)
  }
  const entry = normalizeModelEntry({ ...input, id })
  store.models = [...current, entry]
  return entry
}

/** Remove a model entry from `store.models`. */
export function removeModel(store, modelId) {
  const id = String(modelId ?? '').trim()
  if (!id) throw makeInputError('unknown model', 404)
  const current = effectiveModels(store)
  const idx = current.findIndex((m) => m.id === id)
  if (idx < 0) throw makeInputError('unknown model', 404)
  const [removed] = current.splice(idx, 1)
  store.models = current
  return removed
}

/** Update capabilities or display name of an existing model entry in `store.models`. */
export function updateModel(store, modelId, input = {}) {
  const id = String(modelId ?? '').trim()
  if (!id) throw makeInputError('unknown model', 404)
  const current = effectiveModels(store)
  const idx = current.findIndex((m) => m.id === id)
  if (idx < 0) throw makeInputError('unknown model', 404)

  const existing = current[idx]
  const next = { ...existing }

  if (input?.name !== undefined) {
    next.name = String(input.name ?? '').trim() || existing.id
  }
  if (input?.contextWindow !== undefined && input?.contextWindow !== null && String(input.contextWindow).trim() !== '') {
    const cw = Number(input.contextWindow)
    if (!Number.isInteger(cw) || cw <= 0) throw makeInputError('上下文窗口必须为正整数', 400)
    next.contextWindow = cw
  }
  if (input?.maxTokens !== undefined && input?.maxTokens !== null && String(input.maxTokens).trim() !== '') {
    const mt = Number(input.maxTokens)
    if (!Number.isInteger(mt) || mt <= 0) throw makeInputError('最大输出 token 数必须为正整数', 400)
    next.maxTokens = mt
  }
  if (input?.input !== undefined) {
    if (!Array.isArray(input.input)) throw makeInputError('输入类型格式无效', 400)
    const filtered = input.input.filter((item) => item === 'text' || item === 'image')
    if (filtered.length === 0) throw makeInputError('至少选择一种输入类型', 400)
    next.input = [...new Set(filtered)]
  }
  if (Array.isArray(input?.efforts)) {
    next.efforts = input.efforts
  }
  if (input?.maxRequestImages !== undefined) {
    if (input.maxRequestImages === null || String(input.maxRequestImages).trim() === '') {
      delete next.maxRequestImages
    } else {
      const mri = Number(input.maxRequestImages)
      if (!Number.isInteger(mri) || mri <= 0) throw makeInputError('单次请求图片上限必须为正整数', 400)
      next.maxRequestImages = mri
    }
  }

  const normalized = normalizeModelEntry(next)
  current[idx] = normalized
  store.models = current
  return normalized
}

/** Reset custom `store.models` back to `DEFAULT_MODELS`. */
export function resetModels(store) {
  delete store.models
  return effectiveModels(store)
}

/**
 * Fetch available model IDs from upstream `GET /v1/models` using usable keys
 * in the pool (trying up to 3 active keys on auth/quota rejection).
 */
export async function discoverUpstreamModels(store, options = {}) {
  const upstream = String(options.upstream ?? store?.upstream ?? DEFAULT_UPSTREAM).replace(/\/+$/, '')
  const candidates = (Array.isArray(store?.keys) ? store.keys : []).filter(isUsable)
  if (candidates.length === 0) {
    throw makeInputError('池中没有可用的 Key，请先使用 /mistral keys add 添加并启用 Key', 400)
  }

  let lastError = null
  for (const candidate of candidates.slice(0, 3)) {
    try {
      const timeoutSignal = AbortSignal.timeout(Number(options.timeoutMs ?? 8_000))
      const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal
      const res = await fetch(`${upstream}/v1/models`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${candidate.key}`,
          accept: 'application/json',
        },
        signal,
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        lastError = makeInputError(`上游返回 HTTP ${res.status}: ${text.slice(0, 120)}`, res.status >= 400 && res.status < 500 ? 400 : 502)
        if (isKeyExhausted(res.status, text)) continue
        throw lastError
      }
      const doc = await res.json()
      const rows = Array.isArray(doc?.data) ? doc.data : []
      return rows
        .map((m) => {
          const id = String(m?.id ?? '').trim()
          if (!id) return null
          const preset = presetForModel(id)
          const vision = m?.capabilities?.vision
          const input = typeof vision === 'boolean'
            ? (vision ? ['text', 'image'] : ['text'])
            : (preset?.input ? [...preset.input] : ['text', 'image'])
          return {
            id,
            name: String(m?.name ?? '').trim() || preset?.name || id,
            contextWindow: Number(m?.max_context_length) || preset?.contextWindow,
            maxTokens: preset?.maxTokens,
            input,
            efforts: preset?.efforts ? [...preset.efforts] : undefined,
            ownedBy: String(m?.owned_by ?? ''),
          }
        })
        .filter(Boolean)
    } catch (error) {
      if (error?.status && error.status !== 401 && error.status !== 402 && error.status !== 403) {
        throw error
      }
      lastError = error
    }
  }
  throw lastError ?? makeInputError('无法从上游拉取模型目录', 502)
}

/**
 * Filter usable keys eligible for the active transport mode.
 */
export function eligibleKeysForMode(keys, options = {}) {
  const list = Array.isArray(keys) ? keys : []
  const mode = options?.mode
  if (!mode) return list.filter(isUsable)
  if (mode === 'acp') {
    const hasVibe = list.some((k) => keyKindOf(k) === 'vibe')
    return list.filter((k) => (!hasVibe || keyKindOf(k) === 'vibe') && isUsable(k))
  }
  const scope = options.directKeyScope ?? 'auto'
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const studioOnly = scope === 'studio' || (scope === 'auto' && nowMs >= DIRECT_API_CUTOFF_MS)
  if (studioOnly && list.some((k) => keyKindOf(k) === 'studio')) {
    return list.filter((k) => keyKindOf(k) === 'studio' && isUsable(k))
  }
  return list.filter(isUsable)
}

/** Mask a key for display: provider prefix plus the last four characters. */
export function maskKey(key) {
  const raw = String(key ?? '')
  if (raw.length <= 8) return '****'
  return `${raw.slice(0, 6)}…${raw.slice(-4)}`
}

/**
 * Cost of one call, in USD, from a local per-million-token price table.
 */
export function computeCost(usage, price) {
  if (!price || !usage) return { usd: 0, priced: false }
  const hasRate = ['in', 'out', 'cached'].some((field) => Number(price[field] ?? 0) > 0)
  if (!hasRate) return { usd: 0, priced: false }
  const input = Number(usage.input ?? 0) || 0
  const cached = Math.min(Number(usage.cached ?? 0) || 0, input)
  const output = Number(usage.output ?? 0) || 0
  const inputRate = Number(price.in ?? 0) || 0
  const cachedRate = price.cached === undefined ? inputRate : Number(price.cached) || 0
  const outputRate = Number(price.out ?? 0) || 0
  const usd = ((input - cached) * inputRate + cached * cachedRate + output * outputRate) / 1_000_000
  return { usd, priced: true }
}

/** Fold one call's usage into a key record; returns the mutated record. */
export function applyUsage(keyRecord, usage, price, model) {
  const out = keyRecord.tokens ?? { input: 0, output: 0, cached: 0 }
  const input = Number(usage?.input ?? 0) || 0
  const output = Number(usage?.output ?? 0) || 0
  const cached = Number(usage?.cached ?? 0) || 0
  out.input += input
  out.output += output
  out.cached += cached
  keyRecord.tokens = out
  keyRecord.requests = (keyRecord.requests ?? 0) + 1
  keyRecord.lastUsedAt = Date.now()
  const { usd, priced } = computeCost(usage, price)
  if (priced) keyRecord.usedUsd = Number(((keyRecord.usedUsd ?? 0) + usd).toFixed(8))
  else keyRecord.unpriced = true
  if (model) {
    const buckets = (keyRecord.models ??= {})
    const bucket = (buckets[model] ??= { input: 0, output: 0, cached: 0, requests: 0, usd: 0 })
    bucket.input += input
    bucket.output += output
    bucket.cached += cached
    bucket.requests += 1
    if (priced) bucket.usd = Number((bucket.usd + usd).toFixed(8))
  }
  return keyRecord
}

/** Remaining face value, or null when the key carries no declared budget. */
export function remainingUsd(keyRecord) {
  const face = Number(keyRecord?.faceUsd ?? 0)
  if (!(face > 0)) return null
  return Math.max(0, face - (Number(keyRecord?.usedUsd ?? 0) || 0))
}

/** Whether a key can serve a request right now. */
export function isUsable(keyRecord) {
  if (!keyRecord) return false
  if (keyRecord.status !== 'active') return false
  const official = billingBalance(keyRecord)
  if (official !== null) return official > 0
  const left = remainingUsd(keyRecord)
  return left === null || left > 0
}

/** Next key to use, starting after `fromId` and wrapping around within highest usable priority tier. */
export function pickNext(keys, fromId) {
  const list = Array.isArray(keys) ? keys : []
  const usable = list.filter(isUsable)
  if (usable.length === 0) return null
  const maxPriority = Math.max(...usable.map(keyPriorityOf))
  const start = Math.max(0, list.findIndex((k) => k.id === fromId))
  for (let step = 1; step <= list.length; step += 1) {
    const candidate = list[(start + step) % list.length]
    if (isUsable(candidate) && keyPriorityOf(candidate) === maxPriority) return candidate
  }
  return null
}

/** First usable key in the highest-priority tier. */
export function pickFirst(keys) {
  const list = Array.isArray(keys) ? keys : []
  const usable = list.filter(isUsable)
  if (usable.length === 0) return null
  const maxPriority = Math.max(...usable.map(keyPriorityOf))
  return usable.find((k) => keyPriorityOf(k) === maxPriority) ?? null
}

/** Stable id for the conversation behind a request. */
export function affinityOf(headers, body) {
  for (const name of ['x-pi-session', 'x-dsh-session', 'x-session-id', 'x-conversation-id', 'x-affinity']) {
    const value = headers?.[name]
    if (typeof value === 'string' && value.trim() !== '') return `h:${value.trim()}`
  }
  if (!body || body.length === 0) return ''
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
  if (bytes.length > AFFINITY_PARSE_MAX_BYTES) {
    return `q:${createHash('sha1').update(bytes.subarray(0, AFFINITY_PARSE_MAX_BYTES)).digest('hex').slice(0, 16)}`
  }
  try {
    const doc = JSON.parse(bytes.toString('utf8'))
    const messages = Array.isArray(doc.messages)
      ? doc.messages
      : Array.isArray(doc.input)
        ? doc.input
        : Array.isArray(doc.prompt)
          ? doc.prompt
          : []
    const parts = []
    for (const message of messages.slice(0, 2)) {
      if (typeof message === 'string') parts.push(message)
      else if (typeof message?.content === 'string') parts.push(message.content)
      else if (Array.isArray(message?.content)) {
        parts.push(message.content.map((part) => part?.text ?? '').join(''))
      }
    }
    const prefix = parts.join('\u0000').slice(0, 2000)
    if (prefix === '') return ''
    return `p:${createHash('sha1').update(prefix).digest('hex').slice(0, 16)}`
  } catch {
    return ''
  }
}

/** Pin one conversation to one key, evicting the oldest pin past the cap. */
export function rememberAffinity(store, affinity, keyId) {
  if (!affinity) return
  store.affinity ??= {}
  delete store.affinity[affinity]
  store.affinity[affinity] = keyId
  const pins = Object.keys(store.affinity)
  for (const stale of pins.slice(0, Math.max(0, pins.length - MAX_AFFINITY))) delete store.affinity[stale]
}

function affinityLoad(map) {
  const load = Object.create(null)
  for (const id of Object.values(map ?? {})) load[id] = (load[id] ?? 0) + 1
  return load
}

/** Usable key carrying the fewest weighted pinned conversations in the highest available priority tier. */
export function leastLoaded(keys, map, preferId) {
  const usable = (Array.isArray(keys) ? keys : []).filter(isUsable)
  if (usable.length === 0) return null
  const maxPriority = Math.max(...usable.map(keyPriorityOf))
  const pool = usable.filter((k) => keyPriorityOf(k) === maxPriority)
  const load = affinityLoad(map)
  const scoreOf = (k) => (load[k.id] ?? 0) / keyWeightOf(k)
  let best = pool[0]
  for (const key of pool) {
    const sKey = scoreOf(key)
    const sBest = scoreOf(best)
    if (sKey + 1e-9 < sBest || (Math.abs(sKey - sBest) <= 1e-9 && keyWeightOf(key) > keyWeightOf(best))) {
      best = key
    }
  }
  if (preferId) {
    const preferred = pool.find((key) => key.id === preferId)
    if (
      preferred &&
      scoreOf(preferred) <= scoreOf(best) + 1e-9 &&
      keyWeightOf(preferred) >= keyWeightOf(best)
    ) {
      return preferred
    }
  }
  return best
}

/** Whether an upstream failure means "this key is out", as opposed to a transient error. */
export function isKeyExhausted(status, bodyText) {
  if (status === 401 || status === 402 || status === 403) return true
  if (status === 429) {
    const text = String(bodyText ?? '').toLowerCase()
    return /insufficient|quota|credit|balance|exceeded/.test(text)
  }
  return false
}

/** Normalize the several usage shapes Mistral returns into one record. */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const input = raw.input_tokens ?? raw.prompt_tokens
  const output = raw.output_tokens ?? raw.completion_tokens
  if (typeof input !== 'number' && typeof output !== 'number') return null
  const cached =
    raw.input_tokens_details?.cached_tokens ??
    raw.prompt_tokens_details?.cached_tokens ??
    raw.cache_read_input_tokens ??
    0
  return {
    input: Number(input ?? 0) || 0,
    output: Number(output ?? 0) || 0,
    cached: Number(cached ?? 0) || 0,
  }
}

/** Pull `{model, usage}` out of one JSON document or SSE event. */
export function extractUsageDoc(doc) {
  if (!doc || typeof doc !== 'object') return null
  const candidates = [doc, doc.response, doc.data]
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    const usage = normalizeUsage(candidate.usage)
    if (usage) return { model: candidate.model ?? doc.model ?? null, usage }
  }
  return null
}

/** Incremental tap over a response body reporting final deduplicated usage once on end. */
export function createUsageTap(onUsage) {
  let buffer = ''
  let jsonBuffer = ''
  let isJson = false
  let pending = null
  const absorb = (doc) => {
    const hit = extractUsageDoc(doc)
    if (hit) pending = hit
  }
  return {
    expectJson() {
      isJson = true
    },
    push(chunk) {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (isJson) {
        jsonBuffer += text
        if (jsonBuffer.length > 4_000_000) jsonBuffer = jsonBuffer.slice(-2_000_000)
        return
      }
      buffer += text
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim()
          if (payload && payload !== '[DONE]') {
            try {
              absorb(JSON.parse(payload))
            } catch {
              /* ignore truncated/keepalive frame */
            }
          }
        }
        index = buffer.indexOf('\n')
      }
      if (buffer.length > 1_000_000) buffer = ''
    },
    end() {
      if (isJson && jsonBuffer.trim() !== '') {
        try {
          absorb(JSON.parse(jsonBuffer))
        } catch {
          /* ignore non-JSON body */
        }
      }
      if (!isJson && buffer.trim() !== '') {
        const line = buffer.trim()
        if (line.startsWith('data:')) {
          try {
            absorb(JSON.parse(line.slice(5).trim()))
          } catch {
            /* ignore */
          }
        }
      }
      buffer = ''
      jsonBuffer = ''
      if (pending) {
        const hit = pending
        pending = null
        onUsage(hit)
      }
    },
  }
}

export function poolSite(port) {
  return `site:http://127.0.0.1:${Number(port) || DEFAULT_PORT}`
}

export function isLoopbackSite(site) {
  return /^site:https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(site ?? ''))
}

export function aliasOf(model) {
  const raw = String(model ?? '').trim()
  if (raw === '') return ''
  return MODEL_ALIASES[raw] ?? MODEL_ALIASES[raw.toLowerCase()] ?? raw
}

/** Derive the pool's price basis from an optional DSH usage ledger file if present. */
export async function deriveBlendedRate(homeDir, options = {}) {
  const port = Number(options.port ?? DEFAULT_PORT) || DEFAULT_PORT
  const cnyPerUsd = Number(options.cnyPerUsd ?? DEFAULT_CNY_PER_USD) || DEFAULT_CNY_PER_USD
  const upstreamHost = (() => {
    try {
      return new URL(options.upstream ?? DEFAULT_UPSTREAM).host
    } catch {
      return 'api.mistral.ai'
    }
  })()
  let stats
  try {
    const ledgerPath = options.ledgerFile ?? join(homeDir, '.dsh-usage-stats.json')
    stats = JSON.parse(await readFile(ledgerPath, 'utf8'))
  } catch {
    return null
  }

  const rows = []
  const byDayModelsSite = stats?.byDayModelsSite
  if (byDayModelsSite && typeof byDayModelsSite === 'object') {
    for (const models of Object.values(byDayModelsSite)) {
      if (!models || typeof models !== 'object') continue
      for (const [model, sites] of Object.entries(models)) {
        if (!sites || typeof sites !== 'object') continue
        for (const [site, entry] of Object.entries(sites)) {
          if (!entry || typeof entry !== 'object') continue
          rows.push({ model, site, entry })
        }
      }
    }
  }

  const own = poolSite(port)
  const loopback = rows.filter((row) => isLoopbackSite(row.site))
  const exact = loopback.filter((row) => row.site === own)
  const fromUpstream = rows.filter((row) => row.site.startsWith('site:') && row.site.includes(upstreamHost))
  const chosen = exact.length > 0 ? exact : loopback.length > 0 ? loopback : fromUpstream
  if (chosen.length === 0) return null
  const site = chosen[0].site

  const perModel = Object.create(null)
  let cost = 0
  let tokens = 0
  let samples = 0
  for (const { model, entry } of chosen) {
    const entryCost = Number(entry.cost ?? 0) || 0
    const input = Number(entry.input ?? 0) || 0
    const output = Number(entry.output ?? 0) || 0
    const cacheHit = Math.min(Number(entry.cacheHit ?? 0) || 0, input)
    const cacheMiss = Math.max(0, input - cacheHit)
    const effective = cacheMiss + output + cacheHit * CACHED_DISCOUNT
    if (entryCost <= 0 || effective <= 0) continue
    const calls = Number(entry.calls ?? 0) || 0
    cost += entryCost
    tokens += effective
    samples += calls
    const bucket = (perModel[model] ??= { cost: 0, tokens: 0, samples: 0 })
    bucket.cost += entryCost
    bucket.tokens += effective
    bucket.samples += calls
  }
  if (tokens <= 0 || cost <= 0) return null

  const models = {}
  for (const [model, bucket] of Object.entries(perModel)) {
    if (bucket.tokens <= 0 || bucket.cost <= 0) continue
    models[model] = { usdPerToken: bucket.cost / cnyPerUsd / bucket.tokens, samples: bucket.samples }
  }
  return {
    usdPerToken: cost / cnyPerUsd / tokens,
    cnyPerToken: cost / tokens,
    cnyPerUsd,
    samples,
    site,
    models,
  }
}

export function priceFor(pricing, model) {
  if (!model) return null
  const raw = String(model)
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  const table = pricing ?? {}
  if (table[raw]) return table[raw]
  if (table[tail]) return table[tail]
  const name = tail.toLowerCase()
  for (const [prefix, price] of Object.entries(DEFAULT_PRICING)) {
    if (name.startsWith(prefix)) return price
  }
  return null
}

export function blendedPrice(rate) {
  if (!rate || !(rate > 0)) return null
  const perMillion = rate * 1_000_000
  return { in: perMillion, out: perMillion, cached: perMillion * CACHED_DISCOUNT }
}

export function modelPrice(rates, model) {
  const alias = aliasOf(model)
  if (alias === '') return null
  const hit = rates?.models?.[alias] ?? rates?.models?.[model]
  if (!hit || !(Number(hit.usdPerToken) > 0)) return null
  return blendedPrice(hit.usdPerToken)
}

export function resolvePrice(store, model) {
  return priceFor(store?.pricing, model) ?? modelPrice(store?.rates, model) ?? blendedPrice(store?.rates?.usdPerToken)
}

function numberField(doc, names) {
  for (const name of names) {
    if (doc?.[name] === null || doc?.[name] === undefined) continue
    const value = Number(doc[name])
    if (Number.isFinite(value)) return value
  }
  return null
}

function stringField(doc, names) {
  for (const name of names) {
    if (typeof doc?.[name] === 'string' && doc[name] !== '') return doc[name]
  }
  return ''
}

export function sumUsageCost(doc) {
  const rows = Array.isArray(doc?.data) ? doc.data : Array.isArray(doc) ? doc : []
  let cost = 0
  let seen = false
  for (const row of rows) {
    const value = numberField(row, ['total_cost', 'cost', 'amount', 'usd', 'total'])
    if (value === null) continue
    cost += value
    seen = true
  }
  return seen ? cost : null
}

/** Read the official plan and balance for one key, when the upstream exposes it. */
export async function probeBilling(keyRecord, options = {}) {
  if (!keyRecord?.key) return null
  const upstream = String(options.upstream ?? DEFAULT_UPSTREAM).replace(/\/+$/, '')
  const timeoutMs = Number(options.timeoutMs ?? BILLING_TIMEOUT_MS)
  const now = options.now instanceof Date ? options.now : new Date()
  const monthStart = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`
  const today = now.toISOString().slice(0, 10)
  const request = async (path) => {
    try {
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal
      const response = await fetch(`${upstream}${path}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${keyRecord.key}`, accept: 'application/json' },
        signal,
      })
      if (!response.ok) return { status: response.status, doc: null }
      const text = await response.text()
      if (text.trim() === '') return { status: response.status, doc: null }
      return { status: response.status, doc: JSON.parse(text) }
    } catch {
      return { status: 0, doc: null }
    }
  }

  const record = {
    at: Date.now(),
    source: '',
    plan: '',
    paygEnabled: null,
    enterprise: null,
    currency: 'USD',
    creditUsd: null,
    monthlyBudgetUsd: null,
    monthToDateUsd: null,
    error: '',
  }

  const subscription = await request('/v1/billing/subscription')
  if (subscription.doc) {
    record.source = 'subscription'
    record.plan = stringField(subscription.doc, ['plan_name', 'plan', 'name'])
    if (typeof subscription.doc.payg_enabled === 'boolean') record.paygEnabled = subscription.doc.payg_enabled
    if (typeof subscription.doc.enterprise === 'boolean') record.enterprise = subscription.doc.enterprise
    record.currency = stringField(subscription.doc, ['currency']) || record.currency
    record.creditUsd = numberField(subscription.doc, ['credit_balance', 'credits', 'balance', 'remaining_credits', 'credit'])
    record.monthlyBudgetUsd = numberField(subscription.doc, ['monthly_budget', 'monthly_limit', 'budget'])
  } else if (subscription.status) {
    record.error = `subscription ${subscription.status}`
  }

  if (record.creditUsd === null) {
    const usage = await request(`/v1/billing/usage?start_date=${monthStart}&end_date=${today}`)
    const cost = usage.doc ? sumUsageCost(usage.doc) : null
    if (cost !== null) {
      record.monthToDateUsd = cost
      record.source = record.source === 'subscription' ? 'subscription+usage' : 'usage'
      record.currency = stringField(usage.doc, ['currency']) || record.currency
    } else if (usage.status) {
      record.error = [record.error, `usage ${usage.status}`].filter(Boolean).join('; ')
    }
  }

  if (record.source === '') return null
  return record
}

export function billingBalance(keyRecord, nowMs = Date.now()) {
  const official = keyRecord?.official
  if (!official || official.creditUsd === null || official.creditUsd === undefined) return null
  if (nowMs - (Number(official.at) || 0) > BILLING_TRUST_MS) return null
  const credit = Number(official.creditUsd)
  return Number.isFinite(credit) ? Math.max(0, credit) : null
}

export async function probeAllBilling(store, options = {}) {
  const keys = Array.isArray(store?.keys) ? store.keys : []
  const plans = new Set()
  let credits = 0
  for (const record of keys) {
    if (options.signal?.aborted) break
    const probed = await probeBilling(record, options)
    if (!probed) continue
    record.official = probed
    if (probed.plan) plans.add(probed.plan)
    if (probed.creditUsd !== null) credits += 1
  }
  store.billing = { at: Date.now(), probed: keys.length, credits, plans: [...plans] }
  return { probed: keys.length, credits, plans: [...plans] }
}

export async function probeKeysBilling(store, targetKeys, options = {}) {
  const list = Array.isArray(targetKeys) ? targetKeys : []
  const probeOpts = { ...options, timeoutMs: options.timeoutMs ?? 4_000 }
  const concurrency = Math.min(3, Math.max(1, list.length))
  let cursor = 0
  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < list.length && !options.signal?.aborted) {
      const record = list[cursor++]
      if (!record) continue
      const probed = await probeBilling(record, probeOpts)
      if (probed) record.official = probed
    }
  })
  await Promise.all(workers)

  const allKeys = Array.isArray(store?.keys) ? store.keys : []
  const plans = new Set()
  let credits = 0
  for (const k of allKeys) {
    if (k?.official?.plan) plans.add(k.official.plan)
    if (billingBalance(k) !== null) credits += 1
  }
  store.billing = { at: Date.now(), probed: list.length, credits, plans: [...plans] }
  return { probed: list.length, credits, plans: [...plans] }
}

export function billingDueAt(store) {
  const billing = store?.billing
  if (!billing) return 0
  const found = Number(billing.credits) > 0
  return (Number(billing.at) || 0) + (found ? BILLING_REFRESH_MS : BILLING_BLIND_MS)
}

export function rebase(store) {
  const rates = store?.rates ?? {}
  let total = 0
  for (const key of store?.keys ?? []) {
    let usd = 0
    let priced = false
    const buckets = key.models && typeof key.models === 'object' ? Object.entries(key.models) : []
    if (buckets.length > 0) {
      for (const [model, bucket] of buckets) {
        const price = priceFor(store.pricing, model) ?? modelPrice(rates, model) ?? blendedPrice(rates.usdPerToken)
        if (!price) continue
        const cost = computeCost({ input: bucket.input, output: bucket.output, cached: bucket.cached }, price)
        if (!cost.priced) continue
        usd += cost.usd
        priced = true
        bucket.usd = Number(cost.usd.toFixed(8))
      }
    } else {
      const price = blendedPrice(rates.usdPerToken)
      if (price) {
        const cost = computeCost(key.tokens ?? {}, price)
        if (cost.priced) {
          usd = cost.usd
          priced = true
        }
      }
    }
    if (!priced) continue
    key.usedUsd = Number(usd.toFixed(8))
    key.unpriced = false
    total += key.usedUsd
  }
  store.pricingVersion = PRICING_VERSION
  return total
}

export function migratePricing(store) {
  const version = Number(store?.pricingVersion ?? 1) || 1
  if (version >= PRICING_VERSION) return false
  if (!(Number(store?.rates?.usdPerToken ?? 0) > 0)) return false
  if (!Array.isArray(store.keys) || store.keys.length === 0) {
    store.pricingVersion = PRICING_VERSION
    return true
  }
  rebase(store)
  return true
}

function normalizeLoadedStore(parsed) {
  return {
    ...emptyStore(),
    ...parsed,
    mode: parsed?.mode === 'direct' ? 'direct' : 'acp',
    directKeyScope: parsed?.directKeyScope === 'studio' || parsed?.directKeyScope === 'all' ? parsed.directKeyScope : 'auto',
    keys: Array.isArray(parsed?.keys) ? parsed.keys : [],
  }
}

/**
 * Synchronously read an existing store without side effects (no directory creation
 * or disk write). Used during startup model registration and `--list-models`.
 */
export function readStoreSync(target) {
  const file = storeFileFromTarget(target)
  try {
    const raw = readFileSync(file, 'utf8')
    return normalizeLoadedStore(JSON.parse(raw))
  } catch {
    return emptyStore()
  }
}

/**
 * Load the pool store, creating an empty one on first run.
 * Unreadable JSON is preserved as `<file>.corrupt` and the pool restarts clean.
 */
export async function loadStore(target) {
  const file = storeFileFromTarget(target)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    const fresh = emptyStore()
    await saveStore(file, fresh)
    return fresh
  }
  try {
    return normalizeLoadedStore(JSON.parse(raw))
  } catch {
    await copyFile(file, `${file}.corrupt`).catch(() => {})
    const fresh = emptyStore()
    await saveStore(file, fresh)
    return fresh
  }
}

let saveSeq = 0
let saveQueue = Promise.resolve()

/** Persist the pool store atomically with owner-only permissions (`0600`). */
export async function saveStore(target, store) {
  const file = storeFileFromTarget(target)
  const snapshot = `${JSON.stringify(store, null, 2)}\n`
  const run = saveQueue.catch(() => {}).then(async () => {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${++saveSeq}.tmp`
    await writeFile(tmp, snapshot, 'utf8')
    await chmod(tmp, 0o600)
    await rename(tmp, file)
  })
  saveQueue = run
  return run
}

/**
 * Import keys and settings from an existing DSH store (`~/.dsh/mistral-pool.json`)
 * ONLY when explicitly invoked by the user (e.g. `/mistral import-dsh`).
 *
 * Never called automatically on startup or store load. Preserves existing Pi port
 * so Pi's loopback proxy (`28402`) never collides with DSH (`28401`).
 */
export async function importFromDshStore(targetStore, options = {}) {
  const dshHome = typeof options.dshHome === 'string' && options.dshHome.trim() !== ''
    ? expandTilde(options.dshHome)
    : join(homedir(), '.dsh')
  const sourceFile = typeof options.sourceFile === 'string' && options.sourceFile.trim() !== ''
    ? expandTilde(options.sourceFile)
    : join(dshHome, STORE_FILE)

  let raw
  try {
    raw = await readFile(sourceFile, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw makeInputError(`未找到 DSH 配置文件：${sourceFile}`, 404)
    }
    throw error
  }

  let dshDoc
  try {
    dshDoc = JSON.parse(raw)
  } catch {
    throw makeInputError(`DSH 配置文件 JSON 解析失败：${sourceFile}`, 400)
  }

  targetStore.keys ??= []
  const existingSecrets = new Set(targetStore.keys.map((k) => k?.key).filter(Boolean))
  const existingIds = new Set(targetStore.keys.map((k) => k?.id).filter(Boolean))

  let importedKeys = 0
  let skippedDuplicates = 0
  for (const rawKeyRecord of Array.isArray(dshDoc?.keys) ? dshDoc.keys : []) {
    const secret = String(rawKeyRecord?.key ?? '').trim()
    if (!secret || /\s/.test(secret)) continue
    if (existingSecrets.has(secret)) {
      skippedDuplicates += 1
      continue
    }
    existingSecrets.add(secret)
    const candidateId = typeof rawKeyRecord?.id === 'string' && rawKeyRecord.id.trim() !== ''
      ? rawKeyRecord.id.trim()
      : ''
    const id = candidateId && !existingIds.has(candidateId) ? candidateId : nextKeyId(targetStore.keys)
    existingIds.add(id)
    const faceUsd = Number(rawKeyRecord?.faceUsd ?? 300)
    const kind = rawKeyRecord?.kind === 'vibe' || rawKeyRecord?.kind === 'studio'
      ? rawKeyRecord.kind
      : faceUsd >= 100
        ? 'vibe'
        : 'studio'
    targetStore.keys.push({
      id,
      kind,
      account: String(rawKeyRecord?.account ?? '').trim(),
      memo: String(rawKeyRecord?.memo ?? '').trim(),
      key: secret,
      faceUsd: Number.isFinite(faceUsd) && faceUsd >= 0 ? Math.round(faceUsd * 1e4) / 1e4 : 300,
      usedUsd: Number.isFinite(Number(rawKeyRecord?.usedUsd)) && Number(rawKeyRecord.usedUsd) >= 0
        ? Math.round(Number(rawKeyRecord.usedUsd) * 1e8) / 1e8
        : 0,
      priority: keyPriorityOf(rawKeyRecord),
      weight: keyWeightOf(rawKeyRecord),
      tokens: rawKeyRecord?.tokens && typeof rawKeyRecord.tokens === 'object'
        ? {
            input: Number(rawKeyRecord.tokens.input ?? 0) || 0,
            output: Number(rawKeyRecord.tokens.output ?? 0) || 0,
            cached: Number(rawKeyRecord.tokens.cached ?? 0) || 0,
          }
        : { input: 0, output: 0, cached: 0 },
      models: rawKeyRecord?.models && typeof rawKeyRecord.models === 'object' ? { ...rawKeyRecord.models } : {},
      requests: Number(rawKeyRecord?.requests ?? 0) || 0,
      status: rawKeyRecord?.status === 'disabled' || rawKeyRecord?.status === 'exhausted' ? rawKeyRecord.status : 'active',
      lastError: String(rawKeyRecord?.lastError ?? ''),
      lastUsedAt: Number(rawKeyRecord?.lastUsedAt ?? 0) || 0,
      exhaustedAt: Number(rawKeyRecord?.exhaustedAt ?? 0) || 0,
      unpriced: Boolean(rawKeyRecord?.unpriced),
      ...(rawKeyRecord?.official ? { official: { ...rawKeyRecord.official } } : {}),
    })
    importedKeys += 1
  }

  let importedModels = 0
  if (!Array.isArray(targetStore.models) && Array.isArray(dshDoc?.models) && dshDoc.models.length > 0) {
    targetStore.models = dshDoc.models.map(normalizeModelEntry).filter(Boolean)
    importedModels = targetStore.models.length
  }
  if (dshDoc?.mode === 'direct' || dshDoc?.mode === 'acp') {
    targetStore.mode = dshDoc.mode
  }
  if (dshDoc?.directKeyScope === 'auto' || dshDoc?.directKeyScope === 'studio' || dshDoc?.directKeyScope === 'all') {
    targetStore.directKeyScope = dshDoc.directKeyScope
  }
  if (typeof dshDoc?.upstream === 'string' && dshDoc.upstream.trim() !== '') {
    targetStore.upstream = dshDoc.upstream.trim()
  }
  if (!targetStore.vibeCommand && typeof dshDoc?.vibeCommand === 'string' && dshDoc.vibeCommand.trim() !== '') {
    targetStore.vibeCommand = dshDoc.vibeCommand.trim()
  }
  if (dshDoc?.pricing && typeof dshDoc.pricing === 'object' && Object.keys(targetStore.pricing ?? {}).length === 0) {
    targetStore.pricing = { ...dshDoc.pricing }
  }

  return {
    sourceFile,
    importedKeys,
    skippedDuplicates,
    totalKeys: targetStore.keys.length,
    importedModels,
  }
}

/** Public view of the pool: masked keys, derived balances, no secrets. */
export function publicState(store, acpStatus = null, extra = {}) {
  const mode = store.mode === 'direct' ? 'direct' : 'acp'
  const directKeyScope = store.directKeyScope ?? 'auto'
  const currentId = store.currentId
  const sessions = affinityLoad(store.affinity)
  const rates = store.rates ?? {}
  const models = {}
  for (const [model, rate] of Object.entries(rates.models ?? {})) {
    models[model] = Number((Number(rate.usdPerToken) || 0) * 1_000_000)
  }
  return {
    providerId: extra.providerId || DEFAULT_PROVIDER,
    displayName: extra.displayName || DEFAULT_DISPLAY_NAME,
    models: effectiveModels(store),
    modelsCustomized: Array.isArray(store.models),
    mode,
    directKeyScope,
    acp: acpStatus,
    port: extra.activePort ?? store.port ?? DEFAULT_PORT,
    configuredPort: store.port ?? DEFAULT_PORT,
    upstream: store.upstream,
    currentId,
    pricing: store.pricing ?? {},
    pricingVersion: Number(store.pricingVersion ?? 0) || 0,
    blendedUsdPerToken: Number(rates.usdPerToken ?? store.blended?.usdPerToken ?? 0) || 0,
    blendedSamples: Number(rates.samples ?? store.blended?.samples ?? 0) || 0,
    billing: store.billing ? { ...store.billing } : null,
    rates: {
      perMillionUsd: (Number(rates.usdPerToken ?? 0) || 0) * 1_000_000,
      cnyPerUsd: Number(rates.cnyPerUsd ?? store.cnyPerUsd ?? DEFAULT_CNY_PER_USD),
      site: rates.site ?? '',
      samples: Number(rates.samples ?? 0) || 0,
      updatedAt: Number(rates.updatedAt ?? 0) || 0,
      models,
    },
    keys: (store.keys ?? []).map((key) => {
      const face = Number(key.faceUsd ?? 0) || 0
      const officialUsd = billingBalance(key)
      return {
        id: key.id,
        kind: keyKindOf(key),
        account: key.account ?? '',
        memo: key.memo ?? '',
        masked: maskKey(key.key),
        faceUsd: face,
        priority: keyPriorityOf(key),
        weight: keyWeightOf(key),
        usedUsd:
          officialUsd !== null && face > 0 ? Math.max(0, face - officialUsd) : Number(key.usedUsd ?? 0) || 0,
        remainingUsd: officialUsd !== null ? officialUsd : key.unpriced ? null : remainingUsd(key),
        balanceSource: officialUsd !== null ? 'official' : 'estimate',
        tokens: key.tokens ?? { input: 0, output: 0, cached: 0 },
        models: key.models ?? {},
        requests: key.requests ?? 0,
        status: key.status ?? 'active',
        lastError: key.lastError ?? '',
        lastUsedAt: key.lastUsedAt ?? 0,
        exhaustedAt: key.exhaustedAt ?? 0,
        current: key.id === currentId,
        unpriced: Boolean(key.unpriced),
        sessions: sessions[key.id] ?? 0,
        official: key.official ?? null,
      }
    }),
  }
}

/** Mark one key unusable and move the cursor to the next usable one. */
export function exhaust(store, keyRecord, reason) {
  if (!keyRecord) return null
  keyRecord.status = 'exhausted'
  keyRecord.exhaustedAt = Date.now()
  keyRecord.lastError = String(reason ?? '').slice(0, 400)
  if (store.affinity) {
    for (const [affinity, id] of Object.entries(store.affinity)) {
      if (id === keyRecord.id) delete store.affinity[affinity]
    }
  }
  const next = pickNext(store.keys, keyRecord.id)
  store.currentId = next?.id ?? null
  return next
}

/** Choose the key to serve a request, respecting mode tiering, priority, weight, and session affinity. */
export function selectKey(store, affinity, options) {
  const keys = store.keys ?? []
  const map = store.affinity ?? {}
  const mode = options?.mode
  const candidates = mode ? eligibleKeysForMode(keys, options) : keys.filter(isUsable)
  const pinKey = affinity ? (mode ? `${mode}:${affinity}` : affinity) : ''
  if (pinKey) {
    const pinned = candidates.find((k) => k.id === map[pinKey])
    if (pinned) return pinned
  }
  const chosen = leastLoaded(candidates, map, store.currentId)
  if (!chosen) return null
  store.currentId = chosen.id
  if (pinKey) rememberAffinity(store, pinKey, chosen.id)
  return chosen
}
