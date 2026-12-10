/**
 * DuMate model roster, live `/v1/models` parser, and request-body thinking
 * normalization.
 *
 * Discovery priority:
 * 1. Live / cached gateway `/gateway/apis/v1/models` (official limits,
 *    modalities, and thinking metadata).
 * 2. Desktop `opencode.json` when installed locally.
 * 3. Built-in cheap-first roster calibrated against live gateway probes.
 * @module pi-dumate/catalog
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { desktopUserDataDir } from './auth.ts'
import { readCatalogCache } from './config.ts'

/** Supported thinking effort identifiers exposed to DSH. */
export type DumateEffortId = 'off' | 'low' | 'medium' | 'high' | 'max'

/** Gateway thinking capability specification for one model. */
export interface DumateReasoningSpec {
  mode: 'switchable' | 'always'
  efforts: readonly DumateEffortId[]
  defaultEffort: DumateEffortId
  /**
   * Wire mapping style:
   * - `v41`: DeepSeek V4/V4.1 channel (explicit off / high / max)
   * - `levels`: upstream models with native `low` / `medium` / `high` levels
   * - `toggle`: switchable models without discrete effort tiers (off / on)
   */
  wireStyle: 'v41' | 'levels' | 'toggle'
}

/** Display names for known DuMate models (12 distinct active models + gated custom-gateway models). */
const NAMES: Record<string, string> = {
  'qwen3.5-35b-a3b': 'Qwen3.5-35B-A3B',
  'qwen3.5-27b': 'Qwen3.5-27B',
  'deepseek-v4-pro': 'DeepSeek-V4 Pro',
  'qwen38-flash': 'Qwen3.8-Flash',
  'glm-53': 'GLM-5.3',
  'glm-53-flash': 'GLM-5.3 Flash',
  'glm-54': 'GLM-5.4',
  'doubao-seed-2-0-pro': '豆包 Seed 2.0 Pro',
  'doubao-seed-2-1-lite': '豆包 Seed 2.1 Lite',
  'qwen3.8-max': 'Qwen3.8-Max',
  'qwen4-max': 'Qwen4-Max',
  'minimax-m4': 'MiniMax M4',
  'ernie-v55-flash-preview': '文心 ERNIE-5.5 Flash',
  'deepseek-v41-flash': 'DeepSeek-V4.1 Flash',
  'kimi-k3': 'Kimi K3',
  'kimi-k31': 'Kimi K3.1 Pro',
}

/**
 * Output points per 1k tokens, live-calibrated against Baidu DuMate's official
 * usage ledger (`/api/dumate/points/records/usage`) on 2026-12-09.
 * Cheap models are listed first.
 */
export const OUTPUT_RATES: Record<string, number> = {
  'qwen3.5-35b-a3b': 0.037,
  'qwen3.5-27b': 0.062,
  'deepseek-v4-pro': 0.102, // daily-throttled on free tier during 2026-12-09 run
  'qwen38-flash': 0.104,
  'glm-53': 0.111, // daily-throttled on free tier during 2026-12-09 run
  'glm-53-flash': 0.111, // daily-throttled on free tier during 2026-12-09 run
  'doubao-seed-2-0-pro': 0.198,
  'qwen3.8-max': 1.91,
  'deepseek-v41-flash': 2,
  'kimi-k3': 6.23,
  'qwen4-max': 15,
  'kimi-k31': 31.26,
}

/**
 * Input points per 1k fresh (non-cached) tokens, solved via 2x2 linear
 * regression against official usage records on 2026-12-09.
 */
export const INPUT_RATES: Record<string, number> = {
  'qwen3.5-35b-a3b': 0.0045,
  'qwen3.5-27b': 0.0075,
  'qwen38-flash': 0.0275,
  'doubao-seed-2-0-pro': 0.039,
  'deepseek-v41-flash': 0.5,
  'qwen3.8-max': 0.63,
  'qwen4-max': 5,
  'kimi-k31': 5.98,
}

const LEGACY_CANONICAL_ID: Readonly<Record<string, string>> = {
  'dm-auto-model/text.l0': 'deepseek-v41-flash',
  'dm-auto-model/text.l1': 'kimi-k31',
  'dm-auto-model/text.l2': 'qwen4-max',
}

/** Preferred gateway wire model id when an official auto-tier bucket provides better quota/tool-image support for the exact same backend. */
export const PREFERRED_WIRE_MODEL: Readonly<Record<string, string>> = {
  'deepseek-v41-flash': 'dm-auto-model/text.L0',
}

/** Alternate gateway wire model id to try when the primary wire id is rate-limited. */
export const RATE_LIMIT_FALLBACK_MAP: Readonly<Record<string, string>> = {
  'dm-auto-model/text.l0': 'deepseek-v41-flash',
  'deepseek-v41-flash': 'dm-auto-model/text.L0',
  'qwen4-max': 'dm-auto-model/text.L2',
  'dm-auto-model/text.l2': 'qwen4-max',
  'kimi-k31': 'dm-auto-model/text.L1',
  'dm-auto-model/text.l1': 'kimi-k31',
}

/** Map legacy auto-tier ids onto their canonical real model id. */
export function canonicalModelId(id: string): string {
  const trimmed = id.trim()
  return LEGACY_CANONICAL_ID[trimmed.toLowerCase()] ?? trimmed
}

/** Resolve the preferred gateway wire model id sent in `body.model`. */
export function resolveWireModelId(modelId: string): string {
  const canonical = canonicalModelId(modelId)
  return PREFERRED_WIRE_MODEL[canonical.toLowerCase()] ?? canonical
}

/** Resolve the alternate gateway wire model id for 429 failover, if any. */
export function fallbackWireModelId(wireModelId: string): string | undefined {
  return RATE_LIMIT_FALLBACK_MAP[wireModelId.trim().toLowerCase()]
}

export const REAL_BACKENDS: Readonly<Record<string, string>> = {}

/**
 * Models backed by the DeepSeek V4/V4.1 reasoning channel on Baidu DuMate.
 * Supports explicit disable (`off`), standard thinking (`high`), and max (`max`).
 */
const V41_REASONING_MODELS = new Set([
  'deepseek-v41-flash',
  'deepseek-v4-pro',
  'dm-auto-model/text.l0',
])

/**
 * Models live-verified to accept and accurately understand `image_url` inputs
 * on the DuMate gateway even when `/v1/models` only declares `["text"]`.
 */
const VERIFIED_VISION_MODELS = new Set([
  'qwen3.5-35b-a3b',
  'qwen3.5-27b',
  'doubao-seed-2-0-pro',
])

/**
 * Models live-verified on 2026-12-10 to accept and accurately read `image_url`
 * blocks inside `role: "tool"` messages even when `/v1/models` only declares
 * `tool_result: ["text"]`. (`qwen3.5-35b-a3b` is intentionally excluded because
 * it times out on tool-result images; `deepseek-v41-flash` is enabled via its
 * primary `dm-auto-model/text.L0` wire route.)
 */
const VERIFIED_TOOL_IMAGE_MODELS = new Set([
  'qwen3.5-27b',
  'doubao-seed-2-0-pro',
  'qwen38-flash',
  'qwen3.8-max',
  'qwen4-max',
  'deepseek-v41-flash',
  'kimi-k31',
  'dm-auto-model/text.l0',
  'dm-auto-model/text.l1',
  'dm-auto-model/text.l2',
])

/** Whether one concrete gateway wire model id supports `tool_result` images. */
export function wireSupportsToolImage(wireModelId: string, fallback: boolean): boolean {
  const lower = wireModelId.trim().toLowerCase()
  if (lower === 'deepseek-v41-flash') return false
  return fallback || VERIFIED_TOOL_IMAGE_MODELS.has(lower)
}

/**
 * Models live-verified on 2026-12-10 to support switchable thinking
 * (`reasoning_effort: "high"` ON vs `"none"` OFF) even though `/v1/models`
 * reports `thinking: { mode: "never" }`.
 */
const VERIFIED_SWITCHABLE_THINKING_MODELS = new Set([
  'qwen3.5-35b-a3b',
  'qwen3.5-27b',
  'doubao-seed-2-0-pro',
  'qwen3.8-max',
  'kimi-k3',
])

/**
 * Redundant routing aliases (`dm-auto-model/*`) and deprecated legacy model ids
 * that Baidu's gateway silently redirects to existing active models. Filtered
 * out so the picker shows only the 12 clean real model ids while auto-tier
 * routing & 429 failover happen transparently underneath.
 */
const REDUNDANT_ALIAS_RE = /^(?:dm-auto-model\/|glm-5$|deepseek-v4-flash-0731$|qwen2\.5-vl-32b-instruct$|ernie-4\.5-turbo-vl-32k$|qwen3\.5-397b-a17b$)/i

/**
 * Models on `/v1/models` that currently return HTTP 400
 * `required headers invalid` on the cloud web gateway. Filtered from the
 * default web catalog unless a custom gateway URL is configured.
 */
const WEB_GATEWAY_BLOCKED_RE = /^(?:BG-|glm-54$|minimax-m4$|ernie-v55-flash-preview$|doubao-seed-2-1-lite$)/i

/** Non-chat, internal task, OCR, embedding, reranker, mock, or temp slots. */
const EXCLUDE_RE = /(?:embedding|reranker|ocr|^llm-mock$|^dumate-image|^tmp\d*-)/i
const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/
const MAX_CONFIG_BYTES = 2 * 1024 * 1024

interface RawThinking {
  mode?: string
  levels?: readonly string[]
  default_effort?: string
}

interface ModelSeed {
  id: string
  contextWindow: number
  maxTokens: number
  supportsImage: boolean
  supportsToolImage: boolean
  supportsVideo?: boolean
  thinking?: RawThinking
  rawName?: string
}

const DEFAULT_MODEL_DEFS: ModelSeed[] = [
  {
    id: 'qwen3.5-35b-a3b',
    contextWindow: 200_000,
    maxTokens: 32_000,
    supportsImage: true,
    supportsToolImage: false,
    thinking: { mode: 'switchable' },
  },
  {
    id: 'qwen3.5-27b',
    contextWindow: 200_000,
    maxTokens: 32_000,
    supportsImage: true,
    supportsToolImage: true,
    thinking: { mode: 'switchable' },
  },
  {
    id: 'deepseek-v4-pro',
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    supportsImage: false,
    supportsToolImage: false,
    thinking: { mode: 'switchable' },
  },
  {
    id: 'qwen38-flash',
    contextWindow: 983_000,
    maxTokens: 128_000,
    supportsImage: true,
    supportsToolImage: true,
    supportsVideo: true,
    thinking: { mode: 'switchable' },
  },
  {
    id: 'glm-53',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImage: false,
    supportsToolImage: false,
    thinking: { mode: 'always', levels: ['low', 'medium', 'high'], default_effort: 'medium' },
  },
  {
    id: 'glm-53-flash',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImage: true,
    supportsToolImage: false,
    supportsVideo: true,
    thinking: { mode: 'always', levels: ['low', 'medium', 'high'], default_effort: 'medium' },
  },
  {
    id: 'doubao-seed-2-0-pro',
    contextWindow: 200_000,
    maxTokens: 32_000,
    supportsImage: true,
    supportsToolImage: true,
    thinking: { mode: 'switchable' },
  },
  {
    id: 'qwen3.8-max',
    contextWindow: 983_000,
    maxTokens: 128_000,
    supportsImage: true,
    supportsToolImage: true,
    supportsVideo: true,
    thinking: { mode: 'switchable' },
  },
  {
    id: 'qwen4-max',
    contextWindow: 983_000,
    maxTokens: 128_000,
    supportsImage: true,
    supportsToolImage: true,
    supportsVideo: true,
    thinking: { mode: 'switchable' },
  },
  {
    id: 'deepseek-v41-flash',
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    supportsImage: true,
    supportsToolImage: true,
    thinking: { mode: 'switchable' },
  },
  {
    id: 'kimi-k3',
    contextWindow: 1_048_576,
    maxTokens: 1_048_576,
    supportsImage: true,
    supportsToolImage: false,
    supportsVideo: true,
    thinking: { mode: 'switchable' },
  },
  {
    id: 'kimi-k31',
    contextWindow: 1_048_576,
    maxTokens: 128_000,
    supportsImage: true,
    supportsToolImage: true,
    supportsVideo: true,
    thinking: { mode: 'switchable', levels: ['low', 'medium', 'high'], default_effort: 'low' },
  },
]

const BUILTIN_THINKING = new Map<string, RawThinking>()
for (const seed of DEFAULT_MODEL_DEFS) {
  if (seed.thinking !== undefined) BUILTIN_THINKING.set(seed.id.toLowerCase(), seed.thinking)
}

/** One model the picker can advertise. */
export interface DumateModel {
  id: string
  name: string
  rawLabel?: string
  contextWindow: number
  maxTokens: number
  supportsImage: boolean
  supportsToolImage: boolean
  supportsVideo?: boolean
  reasoning: boolean
  reasoningSpec?: DumateReasoningSpec
  pointsPer1kIn?: number
  pointsPer1kOut?: number
  realBackend?: string
}

/** Discovered model catalog plus where the entries came from. */
export interface DumateCatalogDiscovery {
  models: DumateModel[]
  source: 'gateway-live' | 'desktop-opencode' | 'builtin'
  syncedAt?: string
  opencodePath?: string
}

const VALID_LEVELS = new Set<DumateEffortId>(['low', 'medium', 'high'])

function parseThinkingSpec(id: string, raw?: RawThinking): DumateReasoningSpec | undefined {
  const lower = canonicalModelId(id).toLowerCase()
  const thinking = raw ?? BUILTIN_THINKING.get(lower)

  if (thinking !== undefined && (thinking.mode === 'always' || thinking.mode === 'switchable')) {
    const levels = Array.isArray(thinking.levels)
      ? thinking.levels
        .map(v => String(v).trim().toLowerCase())
        .filter((v): v is 'low' | 'medium' | 'high' => VALID_LEVELS.has(v as DumateEffortId))
      : []
    const uniqueLevels = [...new Set(levels)]
    if (uniqueLevels.length > 0) {
      const efforts: DumateEffortId[] = thinking.mode === 'switchable' ? ['off', ...uniqueLevels] : uniqueLevels
      const candidateDefault = typeof thinking.default_effort === 'string'
        ? thinking.default_effort.trim().toLowerCase() as DumateEffortId
        : undefined
      const defaultEffort: DumateEffortId = candidateDefault !== undefined && efforts.includes(candidateDefault)
        ? candidateDefault
        : (thinking.mode === 'always' ? uniqueLevels[0]! : 'off')
      return {
        mode: thinking.mode,
        efforts,
        defaultEffort,
        wireStyle: 'levels',
      }
    }
    if (V41_REASONING_MODELS.has(lower)) {
      return {
        mode: 'switchable',
        efforts: ['off', 'high', 'max'],
        defaultEffort: 'off',
        wireStyle: 'v41',
      }
    }
    return {
      mode: thinking.mode,
      efforts: thinking.mode === 'switchable' ? ['off', 'high'] : ['high'],
      defaultEffort: thinking.mode === 'switchable' ? 'off' : 'high',
      wireStyle: 'toggle',
    }
  }

  // DeepSeek V4.1-backed auto tier (`dm-auto-model/text.L0`) reports
  // `mode: "never"` on `/v1/models` but live-tested accepts the V4.1
  // thinking switch (`off` / `high` / `max`).
  if (V41_REASONING_MODELS.has(lower)) {
    return {
      mode: 'switchable',
      efforts: ['off', 'high', 'max'],
      defaultEffort: 'off',
      wireStyle: 'v41',
    }
  }
  if (VERIFIED_SWITCHABLE_THINKING_MODELS.has(lower)) {
    return {
      mode: 'switchable',
      efforts: ['off', 'high'],
      defaultEffort: 'off',
      wireStyle: 'toggle',
    }
  }
  return undefined
}

/**
 * Resolve the built-in reasoning specification for a model id.
 * @param id - gateway model id.
 * @returns reasoning spec when the model supports configurable thinking.
 */
export function reasoningSpecFor(id: string): DumateReasoningSpec | undefined {
  return parseThinkingSpec(id)
}

/** Pi thinking levels accepted by the coding-agent UI. */
export type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * Map one DuMate reasoning spec onto Pi's seven thinking levels.
 * `null` means that Pi level has no wire value for this spec.
 * @param spec - gateway thinking capability for the selected model.
 * @returns a total map from Pi level to a DuMate effort, or null.
 */
export function buildPiThinkingLevelMap(spec: DumateReasoningSpec): Record<PiThinkingLevel, string | null> {
  if (spec.wireStyle === 'v41') {
    return {
      off: 'off',
      minimal: null,
      low: 'high',
      medium: 'high',
      high: 'high',
      xhigh: 'max',
      max: 'max',
    }
  }
  if (spec.wireStyle === 'levels') {
    return {
      off: spec.mode === 'switchable' ? 'off' : null,
      minimal: null,
      low: spec.efforts.includes('low') ? 'low' : null,
      medium: spec.efforts.includes('medium') ? 'medium' : null,
      high: spec.efforts.includes('high') ? 'high' : null,
      xhigh: null,
      max: null,
    }
  }
  return {
    off: spec.mode === 'switchable' ? 'off' : null,
    minimal: null,
    low: 'high',
    medium: 'high',
    high: 'high',
    xhigh: null,
    max: null,
  }
}

/**
 * Whether this model id exposes configurable thinking/reasoning controls.
 * @param id - gateway model id.
 * @returns true when thinking fields should be forwarded.
 */
export function isReasoningModel(id: string): boolean {
  return parseThinkingSpec(id) !== undefined
}

function isPosInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function formatEntry(seed: ModelSeed, showRate: boolean): DumateModel {
  const readable = NAMES[seed.id] ?? seed.rawName ?? seed.id
  const rate = OUTPUT_RATES[seed.id]
  const inRate = INPUT_RATES[seed.id]
  const realBackend = REAL_BACKENDS[seed.id]
  const name = showRate && rate !== undefined ? `${readable} · ${rate}pt/k` : readable
  const spec = parseThinkingSpec(seed.id, seed.thinking)
  const model: DumateModel = {
    id: seed.id,
    name,
    rawLabel: readable,
    contextWindow: seed.contextWindow,
    maxTokens: seed.maxTokens,
    supportsImage: seed.supportsImage || VERIFIED_VISION_MODELS.has(seed.id.toLowerCase()),
    supportsToolImage: seed.supportsToolImage || VERIFIED_TOOL_IMAGE_MODELS.has(seed.id.toLowerCase()),
    ...(seed.supportsVideo === true ? { supportsVideo: true } : {}),
    reasoning: spec !== undefined,
    ...(spec !== undefined ? { reasoningSpec: spec } : {}),
  }
  if (inRate !== undefined) model.pointsPer1kIn = inRate
  if (rate !== undefined) model.pointsPer1kOut = rate
  if (realBackend !== undefined) model.realBackend = realBackend
  return model
}

function compareModels(left: DumateModel, right: DumateModel): number {
  const leftRate = left.pointsPer1kOut ?? Number.POSITIVE_INFINITY
  const rightRate = right.pointsPer1kOut ?? Number.POSITIVE_INFINITY
  if (leftRate !== rightRate) return leftRate - rightRate
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

function defaultModels(showRate: boolean): DumateModel[] {
  return DEFAULT_MODEL_DEFS.map(seed => formatEntry(seed, showRate)).sort(compareModels)
}

function resolveOpencodeJsonPath(userDataDir: string | undefined): string {
  const override = process.env.DUMATE_OPENCODE_CONFIG?.trim() ?? ''
  if (override.length > 0) return override
  const dir = desktopUserDataDir(userDataDir)
  let accountId = ''
  try {
    const auth = JSON.parse(readFileSync(join(dir, 'auth.json'), 'utf8')) as {
      activeProfileId?: string
      accountProfiles?: { profileId?: string; bceAccountId?: string }[]
    }
    const profiles = Array.isArray(auth.accountProfiles) ? auth.accountProfiles : []
    const active = profiles.find(profile => profile.profileId !== undefined && profile.profileId === auth.activeProfileId)
      ?? (profiles.length === 1 ? profiles[0] : undefined)
    if (active?.bceAccountId) accountId = String(active.bceAccountId)
  } catch { /* desktop config is optional */ }

  const root = join(dir, 'qianfan_desk_xdg')
  const tail = join('config', 'opencode', 'opencode.json')
  if (accountId.length > 0) return join(root, accountId, tail)
  try {
    const dirs = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
    const only = dirs.length === 1 ? dirs[0] : undefined
    if (only !== undefined) return join(root, only.name, tail)
  } catch { /* no desktop config directory */ }
  return ''
}

function parseRawThinking(record: Record<string, unknown>): RawThinking | undefined {
  const raw = record.thinking
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>
    const mode = typeof rec.mode === 'string' ? rec.mode.trim().toLowerCase() : undefined
    const levels = Array.isArray(rec.levels)
      ? rec.levels.filter((x): x is string => typeof x === 'string')
      : undefined
    const defaultEffort = typeof rec.default_effort === 'string' ? rec.default_effort.trim().toLowerCase() : undefined
    if (mode !== undefined) {
      return {
        mode,
        ...(levels !== undefined ? { levels } : {}),
        ...(defaultEffort !== undefined ? { default_effort: defaultEffort } : {}),
      }
    }
  }
  const variants = record.variants
  if (variants !== null && typeof variants === 'object' && !Array.isArray(variants)) {
    const keys = Object.keys(variants as Record<string, unknown>)
    const levels = keys.filter(k => VALID_LEVELS.has(k as DumateEffortId))
    if (levels.length > 0) {
      let defaultEffort: string | undefined
      for (const k of levels) {
        const entry = (variants as Record<string, unknown>)[k]
        if (entry !== null && typeof entry === 'object' && (entry as Record<string, unknown>).default === true) {
          defaultEffort = k
        }
      }
      return {
        mode: 'switchable',
        levels,
        ...(defaultEffort !== undefined ? { default_effort: defaultEffort } : {}),
      }
    }
  }
  return undefined
}

function isAllowedChatModelId(id: string, key: string, allowGated: boolean): boolean {
  if (!VALID_ID_RE.test(key) || !VALID_ID_RE.test(id)) return false
  if (key.startsWith('model-') || id.startsWith('model-')) return false
  if (EXCLUDE_RE.test(key) || EXCLUDE_RE.test(id)) return false
  if (REDUNDANT_ALIAS_RE.test(key) || REDUNDANT_ALIAS_RE.test(id)) return false
  if (!allowGated && (WEB_GATEWAY_BLOCKED_RE.test(key) || WEB_GATEWAY_BLOCKED_RE.test(id))) return false
  return true
}

function parseModelRecord(key: string, record: Record<string, unknown>, allowGated: boolean): ModelSeed | undefined {
  const id = typeof record.id === 'string' && record.id.trim().length > 0 ? record.id.trim() : key
  if (!isAllowedChatModelId(id, key, allowGated)) return undefined
  const limit = record.limit !== null && typeof record.limit === 'object' ? record.limit as Record<string, unknown> : {}
  const contextWindow = limit.context ?? limit.input ?? record.contextWindow
  const maxTokens = limit.output ?? record.maxTokens
  if (!isPosInt(contextWindow) || !isPosInt(maxTokens)) return undefined
  const modalities = record.modalities !== null && typeof record.modalities === 'object'
    ? record.modalities as Record<string, unknown>
    : {}
  const output = Array.isArray(modalities.output) ? modalities.output : undefined
  if (output !== undefined && output.length > 0 && !output.includes('text')) return undefined
  const input = Array.isArray(modalities.input) ? modalities.input : []
  const toolResult = Array.isArray(modalities.tool_result) ? modalities.tool_result : []
  const supportsImage = input.includes('image') || record.supportsImage === true || VERIFIED_VISION_MODELS.has(id.toLowerCase())
  const supportsToolImage = toolResult.includes('image') || VERIFIED_TOOL_IMAGE_MODELS.has(id.toLowerCase())
  const supportsVideo = input.includes('video')
  const rawName = typeof record.name === 'string' && record.name.trim().length > 0 ? record.name.trim() : undefined
  const thinking = parseRawThinking(record)
  const seed: ModelSeed = {
    id,
    contextWindow,
    maxTokens,
    supportsImage,
    supportsToolImage,
    ...(supportsVideo ? { supportsVideo: true } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(rawName !== undefined ? { rawName } : {}),
  }
  return seed
}

/**
 * Parse entries from live `GET /gateway/apis/v1/models` into sanitized seeds.
 * @param rawList - `data` array returned by the gateway.
 * @param options - whether desktop-gated ids should be retained.
 * @returns sanitized model seeds.
 */
export function importGatewayModels(rawList: readonly unknown[], options: { allowGated?: boolean } = {}): ModelSeed[] {
  const allowGated = options.allowGated === true
  const seen = new Set<string>()
  const entries: ModelSeed[] = []
  for (const item of rawList) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const key = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (key.length === 0 || seen.has(key)) continue
    const parsed = parseModelRecord(key, rec, allowGated)
    if (parsed !== undefined) {
      seen.add(parsed.id)
      entries.push(parsed)
    }
  }
  return entries
}

function importRawCatalog(modelsMap: unknown, allowGated: boolean): ModelSeed[] {
  if (modelsMap === null || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) return []
  const entries: ModelSeed[] = []
  for (const [key, value] of Object.entries(modelsMap as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue
    const parsed = parseModelRecord(key, value as Record<string, unknown>, allowGated)
    if (parsed !== undefined) entries.push(parsed)
  }
  return entries
}

/**
 * Discover chat models in priority order: live gateway `/v1/models` (or cached
 * snapshot), desktop `opencode.json`, or the built-in cheap-first roster.
 * @param options - data directory, rate display flag, and optional live entries.
 * @returns models sorted by measured output price, plus source metadata.
 */
export function discoverDumateCatalog(options: {
  userDataDir?: string
  showRate?: boolean
  liveGatewayModels?: readonly unknown[]
  catalogCacheFile?: string
  allowGated?: boolean
  syncedAt?: string
} = {}): DumateCatalogDiscovery {
  const showRate = options.showRate !== false
  const allowGated = options.allowGated === true

  if (Array.isArray(options.liveGatewayModels) && options.liveGatewayModels.length > 0) {
    const raw = importGatewayModels(options.liveGatewayModels, { allowGated })
    if (raw.length > 0) {
      return {
        models: raw.map(seed => formatEntry(seed, showRate)).sort(compareModels),
        source: 'gateway-live',
        ...(options.syncedAt !== undefined ? { syncedAt: options.syncedAt } : {}),
      }
    }
  }

  if (options.catalogCacheFile !== undefined) {
    const cached = readCatalogCache(options.catalogCacheFile)
    if (cached !== undefined) {
      const raw = importGatewayModels(cached.models, { allowGated })
      if (raw.length > 0) {
        return {
          models: raw.map(seed => formatEntry(seed, showRate)).sort(compareModels),
          source: 'gateway-live',
          ...(cached.syncedAt ? { syncedAt: cached.syncedAt } : {}),
        }
      }
    }
  }

  const ocPath = resolveOpencodeJsonPath(options.userDataDir)
  if (ocPath.length > 0) {
    try {
      const st = statSync(ocPath)
      if (st.isFile() && st.size > 0 && st.size <= MAX_CONFIG_BYTES) {
        const parsed = JSON.parse(readFileSync(ocPath, 'utf8')) as {
          provider?: { QianfanPersonalQuota?: { models?: unknown } }
        }
        const raw = importRawCatalog(parsed.provider?.QianfanPersonalQuota?.models, allowGated)
        if (raw.length > 0) {
          return {
            models: raw.map(seed => formatEntry(seed, showRate)).sort(compareModels),
            source: 'desktop-opencode',
            opencodePath: ocPath,
          }
        }
      }
    } catch { /* fall through to the built-in roster */ }
  }
  return {
    models: defaultModels(showRate),
    source: 'builtin',
  }
}

/**
 * Discover chat models from the desktop config, or the built-in cheap-first roster.
 * @param options - data directory and whether names include the points label.
 * @returns models sorted by measured output price.
 */
export function discoverDumateModels(options: { userDataDir?: string; showRate?: boolean } = {}): DumateModel[] {
  return discoverDumateCatalog(options).models
}

/**
 * Copy an OpenAI chat body and map DuMate's per-model thinking parameters.
 * Messages and tools are left unchanged.
 * @param body - outbound JSON object.
 * @param specOverride - optional resolved reasoning spec from live catalog.
 * @returns a shallow copy safe to send.
 */
export function normalizeDumateRequestBody(
  body: Record<string, unknown>,
  specOverride?: DumateReasoningSpec,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body }
  const model = typeof out.model === 'string' ? out.model.trim().toLowerCase() : ''
  const raw = typeof out.reasoning_effort === 'string' ? out.reasoning_effort.trim().toLowerCase() : ''
  const spec = specOverride ?? parseThinkingSpec(model)

  if (spec !== undefined) {
    if (raw === 'none' || raw === 'off') {
      if (spec.mode === 'switchable') {
        // Baidu DuMate gateway requires explicit `reasoning_effort: "none"`
        // alongside `thinking: { type: "disabled" }` / `enable_thinking: false`
        // to suppress reasoning across DeepSeek, Qwen, Kimi, and Doubao routes.
        out.reasoning_effort = 'none'
        out.thinking = { type: 'disabled' }
        out.enable_thinking = false
      } else {
        delete out.reasoning_effort
      }
    } else if (raw.length > 0) {
      if (spec.wireStyle === 'v41') {
        if (raw === 'max') {
          out.reasoning_effort = 'max'
          out.thinking = { type: 'enabled' }
          out.enable_thinking = true
        } else if (raw === 'low' || raw === 'medium' || raw === 'high') {
          out.reasoning_effort = 'high'
          out.thinking = { type: 'enabled' }
          out.enable_thinking = true
        } else {
          delete out.reasoning_effort
        }
      } else if (spec.wireStyle === 'levels') {
        const mapped = (raw === 'max' ? 'high' : raw) as DumateEffortId
        const allowed = spec.efforts.includes(mapped)
          ? mapped
          : (spec.efforts.find(e => e !== 'off') ?? undefined)
        if (allowed === 'low' || allowed === 'medium' || allowed === 'high') {
          out.reasoning_effort = allowed
          out.thinking = { type: 'enabled' }
          out.enable_thinking = true
        } else {
          delete out.reasoning_effort
        }
      } else {
        // `toggle`: switchable models without discrete effort tiers
        if (raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'max' || raw === 'on') {
          out.reasoning_effort = 'high'
          out.thinking = { type: 'enabled' }
          out.enable_thinking = true
        } else {
          delete out.reasoning_effort
        }
      }
    } else {
      delete out.reasoning_effort
    }
  } else {
    delete out.reasoning_effort
  }

  if (out.stream === true && out.stream_options === undefined) {
    out.stream_options = { include_usage: true }
  }
  return out
}
