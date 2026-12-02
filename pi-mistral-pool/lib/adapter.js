/**
 * Self-contained model catalog, capability presets, and adapter for `pi-mistral-pool`.
 *
 * Serves the editable 9-model Mistral/Vibe catalog, resolves capability presets
 * by longest prefix match, and bridges DSH-compatible `MistralAdapter` callers
 * as well as Pi `ProviderChatModelConfig` projections.
 * @module pi-mistral-pool/adapter
 */

import { DEFAULT_MAX_REQUEST_IMAGES } from './image-budget.js'

export const DEFAULT_CONTEXT_WINDOW = 1_048_576
export const DEFAULT_MAX_TOKENS = 131_072

export const EFFORT_LABELS = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

const ALL_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export const DEFAULT_MODELS = [
  {
    id: 'zai-glm-5-3',
    name: 'GLM 5.3 (Mistral Hosted)',
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ['text'],
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    enabled: true,
  },
  {
    id: 'zai-glm-5-3-flash',
    name: 'GLM 5.3 Flash (Z.ai)',
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ['text', 'image'],
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    enabled: true,
  },
  {
    id: 'deepseek-v4-1-flash-1017',
    name: 'DeepSeek V4.1 Flash 1017',
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ['text', 'image'],
    efforts: ['off', 'low', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    enabled: true,
  },
  {
    id: 'mistral-large-4',
    name: 'Mistral Large 4',
    contextWindow: 1_048_576,
    maxTokens: 262_144,
    input: ['text', 'image'],
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    enabled: true,
  },
  {
    id: 'mistral-medium-latest',
    name: 'Mistral Medium 3.5',
    contextWindow: 262_144,
    maxTokens: 262_144,
    input: ['text', 'image'],
    efforts: ['off', 'high'],
    defaultEffort: 'high',
    enabled: true,
  },
  {
    id: 'mistral-small-latest',
    name: 'Mistral Small 4',
    contextWindow: 262_144,
    maxTokens: 256_000,
    input: ['text', 'image'],
    efforts: ['off', 'high'],
    defaultEffort: 'high',
    enabled: true,
  },
  {
    id: 'devstral-latest',
    name: 'Devstral 2',
    contextWindow: 262_144,
    maxTokens: 262_144,
    input: ['text'],
    efforts: [],
    enabled: true,
  },
  {
    id: 'codestral-latest',
    name: 'Codestral',
    contextWindow: 256_000,
    maxTokens: 8_192,
    input: ['text'],
    efforts: [],
    enabled: true,
  },
  {
    id: 'magistral-medium-latest',
    name: 'Magistral Medium',
    contextWindow: 262_144,
    maxTokens: 16_384,
    input: ['text', 'image'],
    efforts: ['off', 'high'],
    defaultEffort: 'high',
    enabled: true,
  },
]

/**
 * Built-in capability presets (longest prefix first) so any Mistral/Vibe model
 * added manually or discovered from `/v1/models` automatically receives
 * accurate context window, max output tokens, modalities, and reasoning levels.
 */
export const MODEL_PRESETS = [
  ['zai-glm-5-3-flash-vibe-free', { name: 'GLM 5.3 Flash (Vibe Free)', contextWindow: 262_144, maxTokens: 131_072, input: ['text', 'image'], efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
  ['zai-glm-5-3-flash', { name: 'GLM 5.3 Flash (Z.ai)', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text', 'image'], efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
  ['zai-glm-5-3', { name: 'GLM 5.3 (Mistral Hosted)', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text'], efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
  ['glm-5-3', { name: 'GLM 5.3 (Mistral Hosted)', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text'], efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
  ['zai-glm-5-2', { name: 'GLM-5.2', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text'], efforts: ['off', 'high', 'max'], defaultEffort: 'high' }],
  ['glm-5-2', { name: 'GLM-5.2', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text'], efforts: ['off', 'high', 'max'], defaultEffort: 'high' }],
  ['deepseek-v4-1-flash', { name: 'DeepSeek V4.1 Flash 1017', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text', 'image'], efforts: ['off', 'low', 'high', 'xhigh', 'max'], defaultEffort: 'high' }],
  ['mistral-large-4', { name: 'Mistral Large 4', contextWindow: 1_048_576, maxTokens: 262_144, input: ['text', 'image'], efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
  ['mistral-large-2512', { name: 'Mistral Large 3', contextWindow: 262_144, maxTokens: 262_144, input: ['text', 'image'], efforts: [] }],
  ['mistral-large-2411', { name: 'Mistral Large 2.1', contextWindow: 131_072, maxTokens: 16_384, input: ['text'], efforts: [] }],
  ['mistral-large-latest', { name: 'Mistral Large (latest)', contextWindow: 262_144, maxTokens: 262_144, input: ['text', 'image'], efforts: [] }],
  ['mistral-vibe-cli-latest', { name: 'Mistral Medium 3.5', contextWindow: 262_144, maxTokens: 131_072, input: ['text', 'image'], efforts: ['off', 'high'], defaultEffort: 'high' }],
  ['mistral-medium-2505', { name: 'Mistral Medium 3', contextWindow: 131_072, maxTokens: 131_072, input: ['text', 'image'], efforts: [] }],
  ['mistral-medium-2508', { name: 'Mistral Medium 3.1', contextWindow: 262_144, maxTokens: 262_144, input: ['text', 'image'], efforts: [] }],
  ['mistral-medium-latest', { name: 'Mistral Medium 3.5', contextWindow: 262_144, maxTokens: 262_144, input: ['text', 'image'], efforts: ['off', 'high'], defaultEffort: 'high' }],
  ['mistral-medium', { name: 'Mistral Medium 3.5', contextWindow: 262_144, maxTokens: 262_144, input: ['text', 'image'], efforts: ['off', 'high'], defaultEffort: 'high' }],
  ['mistral-small-2506', { name: 'Mistral Small 3.2', contextWindow: 128_000, maxTokens: 16_384, input: ['text', 'image'], efforts: [] }],
  ['mistral-small-latest', { name: 'Mistral Small 4', contextWindow: 262_144, maxTokens: 256_000, input: ['text', 'image'], efforts: ['off', 'high'], defaultEffort: 'high' }],
  ['mistral-small', { name: 'Mistral Small 4', contextWindow: 262_144, maxTokens: 256_000, input: ['text', 'image'], efforts: ['off', 'high'], defaultEffort: 'high' }],
  ['labs-devstral-small', { name: 'Devstral Small 2', contextWindow: 256_000, maxTokens: 256_000, input: ['text', 'image'], efforts: [] }],
  ['labs-leanstral', { name: 'Leanstral 1.5', contextWindow: 262_144, maxTokens: 128_000, input: ['text', 'image'], efforts: ['off', 'high'], defaultEffort: 'high' }],
  ['devstral-medium-2507', { name: 'Devstral Medium', contextWindow: 128_000, maxTokens: 128_000, input: ['text'], efforts: [] }],
  ['devstral-small', { name: 'Devstral Small', contextWindow: 128_000, maxTokens: 128_000, input: ['text'], efforts: [] }],
  ['devstral', { name: 'Devstral 2', contextWindow: 262_144, maxTokens: 262_144, input: ['text'], efforts: [] }],
  ['codestral', { name: 'Codestral', contextWindow: 256_000, maxTokens: 8_192, input: ['text'], efforts: [] }],
  ['magistral-medium', { name: 'Magistral Medium', contextWindow: 262_144, maxTokens: 16_384, input: ['text', 'image'], efforts: ['off', 'high'], defaultEffort: 'high' }],
  ['magistral', { name: 'Magistral', contextWindow: 262_144, maxTokens: 16_384, input: ['text', 'image'], efforts: ['off', 'high'], defaultEffort: 'high' }],
  ['pixtral-large', { name: 'Pixtral Large', contextWindow: 128_000, maxTokens: 128_000, input: ['text', 'image'], efforts: [], maxRequestImages: 8 }],
  ['pixtral', { name: 'Pixtral 12B', contextWindow: 128_000, maxTokens: 128_000, input: ['text', 'image'], efforts: [], maxRequestImages: 8 }],
  ['ministral-3b', { name: 'Ministral 3 3B', contextWindow: 131_072, maxTokens: 128_000, input: ['text', 'image'], efforts: [] }],
  ['ministral-8b-2512', { name: 'Ministral 3 8B', contextWindow: 262_144, maxTokens: 262_144, input: ['text', 'image'], efforts: [] }],
  ['ministral-14b-2512', { name: 'Ministral 3 14B', contextWindow: 262_144, maxTokens: 262_144, input: ['text', 'image'], efforts: [] }],
  ['ministral', { name: 'Ministral 3', contextWindow: 262_144, maxTokens: 128_000, input: ['text', 'image'], efforts: [] }],
  ['voxtral-small', { name: 'Voxtral Small', contextWindow: 32_768, maxTokens: 32_000, input: ['text'], efforts: [] }],
  ['open-mistral-nemo', { name: 'Open Mistral Nemo', contextWindow: 128_000, maxTokens: 128_000, input: ['text'], efforts: [] }],
  ['mistral-nemo', { name: 'Mistral Nemo', contextWindow: 128_000, maxTokens: 128_000, input: ['text'], efforts: [] }],
  ['open-mixtral-8x22b', { name: 'Mixtral 8x22B', contextWindow: 64_000, maxTokens: 64_000, input: ['text'], efforts: [] }],
  ['open-mixtral-8x7b', { name: 'Mixtral 8x7B', contextWindow: 32_000, maxTokens: 32_000, input: ['text'], efforts: [] }],
  ['open-mistral-7b', { name: 'Mistral 7B', contextWindow: 8_000, maxTokens: 8_000, input: ['text'], efforts: [] }],
]

const MODEL_COST_PRESETS = [
  ['zai-glm-5-3-flash', { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 }],
  ['zai-glm-5-3', { input: 1.4, output: 4.4, cacheRead: 0.14, cacheWrite: 0 }],
  ['glm-5-3', { input: 1.4, output: 4.4, cacheRead: 0.14, cacheWrite: 0 }],
  ['zai-glm-5-2', { input: 1.4, output: 4.4, cacheRead: 0.14, cacheWrite: 0 }],
  ['glm-5-2', { input: 1.4, output: 4.4, cacheRead: 0.14, cacheWrite: 0 }],
  ['deepseek-v4-1-flash', { input: 0.3, output: 1.2, cacheRead: 0.007, cacheWrite: 0 }],
  ['mistral-large-4', { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 }],
  ['mistral-large-2512', { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0 }],
  ['mistral-large', { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 0 }],
  ['mistral-medium', { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 }],
  ['mistral-vibe-cli', { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 }],
  ['mistral-small', { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 }],
  ['devstral-small', { input: 0.1, output: 0.3, cacheRead: 0.01, cacheWrite: 0 }],
  ['devstral', { input: 0.4, output: 2, cacheRead: 0.04, cacheWrite: 0 }],
  ['codestral', { input: 0.3, output: 0.9, cacheRead: 0.03, cacheWrite: 0 }],
  ['magistral-medium', { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 }],
  ['magistral-small', { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0 }],
  ['pixtral', { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 0 }],
  ['ministral-3b', { input: 0.1, output: 0.1, cacheRead: 0.01, cacheWrite: 0 }],
  ['ministral-8b', { input: 0.15, output: 0.15, cacheRead: 0.015, cacheWrite: 0 }],
  ['ministral-14b', { input: 0.2, output: 0.2, cacheRead: 0.02, cacheWrite: 0 }],
  ['voxtral-small', { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0 }],
  ['open-mistral-nemo', { input: 0.15, output: 0.15, cacheRead: 0.015, cacheWrite: 0 }],
]

/** Resolve USD per-million-token rates for Pi's `calculateCost()`. */
export function costForModel(id) {
  const raw = String(id ?? '').trim().toLowerCase()
  if (!raw) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  for (const [prefix, cost] of MODEL_COST_PRESETS) {
    if (tail === prefix || tail.startsWith(prefix)) return { ...cost }
  }
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
}

/** Resolve built-in capability preset for a model id (exact match or prefix). */
export function presetForModel(id) {
  const raw = String(id ?? '').trim().toLowerCase()
  if (!raw) return null
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  for (const [prefix, preset] of MODEL_PRESETS) {
    if (tail === prefix || tail.startsWith(prefix)) return preset
  }
  return null
}

/** Resolve per-request image count limit for a model from catalog override, preset, or default (20). */
export function resolveMaxRequestImages(modelId, modelEntry) {
  const rawOverride = Number(modelEntry?.maxRequestImages)
  if (Number.isInteger(rawOverride) && rawOverride > 0) return rawOverride
  const presetCap = Number(presetForModel(modelId)?.maxRequestImages)
  if (Number.isInteger(presetCap) && presetCap > 0) return presetCap
  return DEFAULT_MAX_REQUEST_IMAGES
}

const DIRECT_RETRY_POLICY = {
  mode: 'normal',
  maxRetries: 2,
  retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
  backoff: {
    initialDelayMs: 1_500,
    maxDelayMs: 12_000,
    jitterRatio: 0.15,
  },
}

/** Normalize one model entry from stored config or user input, applying built-in presets for omitted fields. */
export function normalizeModelEntry(raw) {
  const id = String(raw?.id ?? '').trim()
  if (!id) return null
  const preset = presetForModel(id)
  const name = String(raw?.name ?? '').trim() || preset?.name || id
  const contextWindow = Number.isFinite(Number(raw?.contextWindow)) && Number(raw.contextWindow) > 0
    ? Math.trunc(Number(raw.contextWindow))
    : (preset?.contextWindow ?? DEFAULT_CONTEXT_WINDOW)
  const maxTokens = Number.isFinite(Number(raw?.maxTokens)) && Number(raw.maxTokens) > 0
    ? Math.trunc(Number(raw.maxTokens))
    : (preset?.maxTokens ?? DEFAULT_MAX_TOKENS)
  const input = Array.isArray(raw?.input) && raw.input.length > 0
    ? raw.input.filter((item) => item === 'text' || item === 'image')
    : (preset?.input ? [...preset.input] : ['text', 'image'])
  const efforts = Array.isArray(raw?.efforts)
    ? raw.efforts.filter((item) => Object.prototype.hasOwnProperty.call(EFFORT_LABELS, item))
    : (preset?.efforts ? [...preset.efforts] : ['low', 'medium', 'high'])
  const defaultEffort = raw?.defaultEffort && efforts.includes(raw.defaultEffort)
    ? raw.defaultEffort
    : preset?.defaultEffort && efforts.includes(preset.defaultEffort)
      ? preset.defaultEffort
      : efforts.includes('high')
        ? 'high'
        : efforts[efforts.length - 1]
  const rawMaxImages = Number(raw?.maxRequestImages)
  const maxRequestImages = Number.isInteger(rawMaxImages) && rawMaxImages > 0
    ? rawMaxImages
    : (Number.isInteger(preset?.maxRequestImages) && preset.maxRequestImages > 0 ? preset.maxRequestImages : undefined)
  return {
    id,
    name,
    contextWindow,
    maxTokens,
    input: input.length > 0 ? input : ['text'],
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(maxRequestImages !== undefined ? { maxRequestImages } : {}),
    enabled: raw?.enabled !== false,
  }
}

/** Effective model catalog for a store (custom `store.models` or cloned `DEFAULT_MODELS`). */
export function effectiveModels(store) {
  if (Array.isArray(store?.models)) {
    return store.models.map(normalizeModelEntry).filter(Boolean)
  }
  return DEFAULT_MODELS.map((item) => ({
    ...item,
    input: [...item.input],
    efforts: [...item.efforts],
  }))
}

/**
 * Convert a pool catalog entry into a Pi v1.7.0 `ProviderChatModelConfig`.
 * @param {Record<string, any>} entry
 * @param {{ api?: string, baseUrl?: string }} [overrides]
 */
export function toPiModelConfig(entry, overrides = {}) {
  const normalized = normalizeModelEntry(entry)
  const efforts = Array.isArray(normalized?.efforts) ? normalized.efforts : []
  const reasoning = efforts.length > 0
  let thinkingLevelMap
  if (reasoning) {
    thinkingLevelMap = {}
    for (const level of ALL_THINKING_LEVELS) {
      thinkingLevelMap[level] = efforts.includes(level) ? level : null
    }
  }
  const maxImages = resolveMaxRequestImages(normalized.id, normalized)
  const supportsImages = normalized.input.includes('image')
  return {
    type: 'chat',
    id: normalized.id,
    name: normalized.name || normalized.id,
    ...(overrides.api ? { api: overrides.api } : {}),
    ...(overrides.baseUrl ? { baseUrl: overrides.baseUrl } : {}),
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: [...normalized.input],
    ...(supportsImages ? { inputLimits: { images: { maxPerRequest: maxImages } } } : {}),
    cost: costForModel(normalized.id),
    contextWindow: normalized.contextWindow,
    maxTokens: normalized.maxTokens,
  }
}

/**
 * Canonical `MistralAdapter` interface retained for programmatic callers and tests.
 */
export class MistralAdapter {
  constructor(host) {
    this.host = host
  }

  providerInfo(provider) {
    return {
      id: provider,
      name: this.host.getDisplayName?.() || 'Mistral Vibe',
    }
  }

  providerRetryPolicy(_provider) {
    return DIRECT_RETRY_POLICY
  }

  imageRequestPricing(_provider, _model) {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
    }
  }

  async listModels(provider) {
    const canImages = this.host.canReadImages?.() ?? true
    return this.host
      .getModels()
      .filter((m) => m.enabled !== false)
      .map((m) => ({
        provider,
        id: m.id,
        name: m.name || m.id,
        inputModalities: canImages ? [...m.input] : ['text'],
      }))
  }

  async resolveModel(provider, model) {
    const canImages = this.host.canReadImages?.() ?? true
    const list = this.host.getModels()
    const entry = list.find((m) => m.id === model)
      ?? DEFAULT_MODELS.find((m) => m.id === model)
      ?? normalizeModelEntry({ id: model })
    const efforts = Array.isArray(entry?.efforts) ? entry.efforts : []
    return {
      provider,
      id: model,
      name: entry?.name || model,
      inputModalities: canImages ? [...(entry?.input ?? ['text', 'image'])] : ['text'],
      context: { contextWindow: entry?.contextWindow ?? DEFAULT_CONTEXT_WINDOW },
      defaultMaxTokens: entry?.maxTokens ?? DEFAULT_MAX_TOKENS,
      ...(efforts.length > 0
        ? {
            reasoning: {
              efforts: efforts.map((id) => ({ id, name: EFFORT_LABELS[id] || id })),
              ...(entry?.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
            },
          }
        : {}),
    }
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  stream(options) {
    if (this.host.getMode?.() === 'direct') {
      return this.host.streamDirect(options)
    }
    return this.host.streamAcp(options)
  }
}
