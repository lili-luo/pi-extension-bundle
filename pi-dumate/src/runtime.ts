/**
 * Standalone Baidu DuMate runtime for Pi Coding Agent.
 *
 * Manages credentials, gateway token exchange, live 15-model catalog discovery,
 * per-model 429 cooldown tracking, smart `deepseek-v41-flash` ->
 * `dm-auto-model/text.L0` rate-limit failover, live `x-dumate-gw-realmodel`
 * observation, daily check-in, Growth Plan automation, and SSE chat streaming.
 * @module pi-dumate/runtime
 */

import {
  buildCookieHeader,
  cachedTokenInfo,
  claimDailyBonus,
  DEFAULT_GATEWAY_URL,
  DUMATE_UA,
  fetchAccountLabel,
  fetchDailyBonusInfo,
  fetchGatewayModels,
  fetchGatewayToken,
  fetchPointsOverview,
  inspectDesktopPresence,
  invalidateGatewayToken,
  loadDumateCredentials,
  parseCookieString,
  resolveGatewayUrl,
  type CheckinResult,
  type DailyBonusInfo,
  type DumateAuthOptions,
  type DumatePointsInfo,
  type GatewayToken,
} from './auth.ts'
import {
  abortBrowserLogin,
  loginWithBrowser,
  type BrowserLoginOptions,
  type BrowserLoginResult,
} from './browser-login.ts'
import {
  canonicalModelId,
  discoverDumateCatalog,
  fallbackWireModelId,
  normalizeDumateRequestBody,
  RATE_LIMIT_FALLBACK_MAP,
  reasoningSpecFor,
  resolveWireModelId,
  wireSupportsToolImage,
  type DumateEffortId,
  type DumateModel,
  type DumateReasoningSpec,
} from './catalog.ts'
import {
  clearSavedSession,
  getDumateCatalogCachePath,
  getDumateHomeDir,
  getDumateSessionPath,
  importFromDsh,
  readSavedSession,
  writeCatalogCache,
  writeSavedSession,
  type DshImportResult,
  type DumateConfig,
} from './config.ts'
import {
  drawGrowthLottery,
  fetchGrowthPlan,
  runAutomatableGrowthTasks,
  runGrowthAutoCycle,
  type GrowthAutoRunResult,
  type GrowthDrawRunResult,
  type GrowthPlanSnapshot,
  type GrowthQueryOptions,
  type GrowthTaskRunSummary,
} from './growth-plan.ts'
import { OpenAiSseParser, type RawChunk } from './sse.ts'

/** Failure category exposed to the Pi stream bridge and retry policy. */
export type DumateErrorCode =
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'QUOTA_EXCEEDED'
  | 'SERVER'
  | 'TIMEOUT'
  | 'TRANSPORT'
  | 'ABORTED'
  | 'EMPTY_RESPONSE'
  | 'PROVIDER_ERROR'

/** Structured error raised by {@link DumateRuntime}. */
export class DumateError extends Error {
  readonly code: DumateErrorCode
  readonly status?: number
  readonly providerRetryAfterMs?: number
  readonly modelId?: string

  constructor(
    message: string,
    code: DumateErrorCode,
    details: { status?: number; providerRetryAfterMs?: number; modelId?: string } = {},
  ) {
    super(message)
    this.name = 'DumateError'
    this.code = code
    if (details.status !== undefined) this.status = details.status
    if (details.providerRetryAfterMs !== undefined) this.providerRetryAfterMs = details.providerRetryAfterMs
    if (details.modelId !== undefined) this.modelId = details.modelId
  }
}

/** One content part projected into OpenAI chat-completions format. */
export type DumateContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

/** One normalized conversation message passed into {@link projectChatPayload}. */
export interface DumateMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: readonly DumateContentPart[]
  toolCallId?: string
}

/** Tool declaration projected into OpenAI function calling format. */
export interface DumateToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** Request input accepted by {@link DumateRuntime.stream}. */
export interface DumateChatInput {
  model: string
  system?: string
  messages: readonly DumateMessage[]
  tools?: readonly DumateToolSpec[]
  reasoningEffort?: DumateEffortId
  maxTokens?: number
  temperature?: number
  stop?: readonly string[]
  signal?: AbortSignal
  onPayload?: (payload: Record<string, unknown>, effectiveModelId: string) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void
  onResponse?: (response: Response, effectiveModelId: string) => Promise<void> | void
}

/** Active per-model 429 cooldown snapshot. */
export interface DumateCooldownEntry {
  modelId: string
  untilMs: number
  remainingMs: number
  fallbackModelId?: string
}

/** Live gateway backend reported via `x-dumate-gw-realmodel`. */
export interface DumateObservedBackend {
  modelId: string
  realModel: string
  displayName?: string
  observedAt: string
}

/** Notification emitted when smart 429 failover reroutes a turn. */
export interface DumateFallbackNotice {
  fromModel: string
  toModel: string
  reason: 'cooldown-active' | 'rate-limit-429'
  retryAfterMs?: number
}

/** Complete read-only status snapshot (never contains cookie or bearer bytes). */
export interface DumateRuntimeStatus {
  state: 'ready' | 'signed-out' | 'expired' | 'error'
  provider: string
  displayName: string
  signedIn: boolean
  accountName: string
  credentialSource: 'none' | 'browser' | 'desktop' | 'manual' | 'env'
  hasSavedSession: boolean
  hasManualCookie: boolean
  hasEnvCookie: boolean
  tokenValid: boolean
  tokenExpiresAt?: string
  points?: DumatePointsInfo
  checkin: {
    autoCheckin: boolean
    hasIssued?: boolean
    totalTimes?: number
    lastResult?: { ok: boolean; message: string; at: string }
  }
  growth: {
    autoGrowthPlan: boolean
    lastResult?: { ok: boolean; message: string; at: string }
  }
  gatewayUrl: string
  configuredGatewayUrl: string
  defaultGatewayUrl: string
  userDataDir: string
  resolvedUserDataDir: string
  desktopAuthPresent: boolean
  homeDir: string
  sessionPath: string
  catalogCachePath: string
  catalogSource: 'gateway-live' | 'desktop-opencode' | 'builtin'
  catalogSyncedAt?: string
  showRateInModelName: boolean
  autoFallbackOnRateLimit: boolean
  allowGated: boolean
  enabledModelIds: string[]
  availableModels: readonly (DumateModel & { enabled: boolean; observedBackend?: string })[]
  cooldowns: DumateCooldownEntry[]
  observedBackends: DumateObservedBackend[]
  checkedAt?: string
  error?: string
}

/** Injectable dependencies for deterministic testing and host integration. */
export interface DumateRuntimeDeps {
  homeDir?: string
  sessionPath?: string
  catalogCachePath?: string
  fetchImpl?: typeof fetch
  fetchGatewayToken?: typeof fetchGatewayToken
  fetchGatewayModels?: typeof fetchGatewayModels
  fetchAccountLabel?: typeof fetchAccountLabel
  fetchPointsOverview?: typeof fetchPointsOverview
  fetchDailyBonusInfo?: typeof fetchDailyBonusInfo
  claimDailyBonus?: typeof claimDailyBonus
  loginWithBrowser?: typeof loginWithBrowser
  fetchGrowthPlan?: typeof fetchGrowthPlan
  runAutomatableGrowthTasks?: typeof runAutomatableGrowthTasks
  drawGrowthLottery?: typeof drawGrowthLottery
  runGrowthAutoCycle?: typeof runGrowthAutoCycle
  importFromDsh?: typeof importFromDsh
  onModelsChanged?: () => void
  onFallbackNotice?: (notice: DumateFallbackNotice) => void
  log?: { info?: (msg: string) => void; warn?: (msg: string) => void }
  now?: () => number
}

const IMAGE_PLACEHOLDER = '[Image omitted: current model does not support tool-result images]'
const LONG_COOLDOWN_MS = 60_000
const DEFAULT_MAX_OUTPUT_CAP = 65_536

function formatClock(msFromNow: number, nowMs: number): string {
  const resume = new Date(nowMs + msFromNow)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(resume.getHours())}:${pad(resume.getMinutes())}`
}

function formatDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60_000))
  return totalMinutes >= 60
    ? `${(totalMinutes / 60).toFixed(totalMinutes % 60 === 0 ? 0 : 1)} 小时`
    : `${totalMinutes} 分钟`
}

function parseRetryAfterMs(response: Response, nowMs: number): number | undefined {
  const guardMs = Number(response.headers.get('guard-retry-after-ms'))
  if (Number.isFinite(guardMs) && guardMs > 0) return Math.round(guardMs)
  const retryAfter = response.headers.get('retry-after')?.trim() ?? ''
  if (retryAfter.length === 0) return undefined
  const seconds = Number(retryAfter)
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1_000)
  const dateMs = Date.parse(retryAfter)
  if (Number.isFinite(dateMs) && dateMs > nowMs) return Math.round(dateMs - nowMs)
  return undefined
}

function quotaMessage(text: string): boolean {
  return /quota|insufficient|balance|\u79ef\u5206\u4e0d\u8db3|\u4f59\u989d\u4e0d\u8db3/i.test(text)
}

function classifyFailureCode(status: number, text: string): DumateErrorCode {
  if (status === 401) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 402 || quotaMessage(text)) return 'QUOTA_EXCEEDED'
  if (status === 408 || status === 504) return 'TIMEOUT'
  if (status >= 500) return 'SERVER'
  return 'PROVIDER_ERROR'
}

function formatCooldownHint(ms: number, nowMs: number): string {
  const duration = formatDuration(ms)
  const clock = formatClock(ms, nowMs)
  return `预计冷却约 ${duration}（约 ${clock} 恢复），可先切换 Qwen3.8-Flash / Qwen3.8-Max / Qwen3.5 等可用模型`
}

async function errorFromResponse(response: Response, nowMs: number, modelId?: string): Promise<DumateError> {
  const text = (await response.text().catch(() => '')).slice(0, 400)
  const status = response.status
  const detail = text.replace(/\s+/g, ' ').trim()
  const retryAfterMs = status === 429 ? parseRetryAfterMs(response, nowMs) : undefined
  let message = detail.length > 0
    ? `百度搭子 HTTP ${status}：${detail}`
    : `百度搭子 HTTP ${status}`
  if (status === 429 && retryAfterMs !== undefined && retryAfterMs >= LONG_COOLDOWN_MS) {
    message = `百度搭子触发用户级限流（HTTP 429），${formatCooldownHint(retryAfterMs, nowMs)}`
  }
  return new DumateError(message, classifyFailureCode(status, text), {
    ...(status >= 100 && status <= 599 ? { status } : {}),
    ...(retryAfterMs !== undefined ? { providerRetryAfterMs: retryAfterMs } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
  })
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (isSignalAborted(signal)) return true
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof Error && error.name === 'AbortError') return true
  return false
}

function isExpiredError(error: unknown): boolean {
  const status = typeof (error as { status?: unknown })?.status === 'number'
    ? (error as { status: number }).status
    : undefined
  if (status === 401) return true
  const msg = error instanceof Error ? error.message : String(error)
  return /401|过期|expired|重新登录|登录凭证/i.test(msg)
}

function textOfParts(parts: readonly DumateContentPart[]): string {
  return parts
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map(p => p.text)
    .join('')
}

function imageUrlPart(data: string, mimeType: string): Record<string, unknown> {
  const cleanMime = mimeType.trim().length > 0 ? mimeType.trim() : 'image/png'
  const url = data.startsWith('data:') || data.startsWith('http://') || data.startsWith('https://')
    ? data
    : `data:${cleanMime};base64,${data}`
  return {
    type: 'image_url',
    image_url: { url },
  }
}

function projectUserOrToolContent(
  parts: readonly DumateContentPart[],
  allowImages: boolean,
): string | Record<string, unknown>[] {
  const hasImage = parts.some(part => part.type === 'image')
  if (!hasImage) {
    return textOfParts(parts)
  }
  if (!allowImages) {
    const pieces: string[] = []
    for (const part of parts) {
      if (part.type === 'text' && part.text.length > 0) pieces.push(part.text)
      else if (part.type === 'image') pieces.push(IMAGE_PLACEHOLDER)
    }
    return pieces.join('\n')
  }
  const out: Record<string, unknown>[] = []
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text.length > 0) out.push({ type: 'text', text: part.text })
    } else if (part.type === 'image') {
      out.push(imageUrlPart(part.data, part.mimeType))
    }
  }
  return out.length > 0 ? out : ''
}

function projectAssistantMessage(msg: DumateMessage): Record<string, unknown> {
  const textParts: string[] = []
  const reasoningParts: string[] = []
  const toolCalls: Record<string, unknown>[] = []

  for (const part of msg.content) {
    if (part.type === 'text') {
      if (part.text.length > 0) textParts.push(part.text)
    } else if (part.type === 'reasoning') {
      if (part.text.length > 0) reasoningParts.push(part.text)
    } else if (part.type === 'tool-call') {
      toolCalls.push({
        id: part.id.length > 0 ? part.id : `call_${toolCalls.length}`,
        type: 'function',
        function: {
          name: part.name.length > 0 ? part.name : 'tool',
          arguments: part.arguments.length > 0 ? part.arguments : '{}',
        },
      })
    }
  }

  const out: Record<string, unknown> = {
    role: 'assistant',
    content: textParts.join(''),
  }
  if (reasoningParts.length > 0) {
    out.reasoning_content = reasoningParts.join('')
  }
  if (toolCalls.length > 0) {
    out.tool_calls = toolCalls
    if (textParts.length === 0) out.content = null
  }
  return out
}

/**
 * Project normalized messages, tools, and thinking options into a DuMate
 * OpenAI-compatible chat-completions request payload.
 */
export function projectChatPayload(options: {
  model: string
  modelCap: number
  supportsImage: boolean
  supportsToolImage: boolean
  reasoningSpec?: DumateReasoningSpec
  system?: string
  messages: readonly DumateMessage[]
  tools?: readonly DumateToolSpec[]
  reasoningEffort?: DumateEffortId
  maxTokens?: number
  temperature?: number
  stop?: readonly string[]
}): Record<string, unknown> {
  const outMessages: Record<string, unknown>[] = []
  if (options.system !== undefined && options.system.trim().length > 0) {
    outMessages.push({ role: 'system', content: options.system })
  }

  for (const msg of options.messages) {
    if (msg.role === 'system') {
      const text = textOfParts(msg.content).trim()
      if (text.length > 0) outMessages.push({ role: 'system', content: text })
      continue
    }
    if (msg.role === 'user') {
      outMessages.push({
        role: 'user',
        content: projectUserOrToolContent(msg.content, options.supportsImage),
      })
      continue
    }
    if (msg.role === 'assistant') {
      outMessages.push(projectAssistantMessage(msg))
      continue
    }
    if (msg.role === 'tool') {
      const callId = msg.toolCallId?.trim() ?? ''
      if (callId.length === 0) {
        throw new DumateError('工具结果消息缺少有效的 toolCallId', 'PROVIDER_ERROR')
      }
      outMessages.push({
        role: 'tool',
        tool_call_id: callId,
        content: projectUserOrToolContent(msg.content, options.supportsToolImage),
      })
    }
  }

  const requestedMax = options.maxTokens !== undefined && Number.isFinite(options.maxTokens) && options.maxTokens > 0
    ? Math.floor(options.maxTokens)
    : Math.min(options.modelCap, options.reasoningSpec !== undefined ? DEFAULT_MAX_OUTPUT_CAP : 32_768)
  const cappedMax = Math.max(1, Math.min(requestedMax, options.modelCap))

  const body: Record<string, unknown> = {
    model: options.model,
    messages: outMessages,
    max_tokens: cappedMax,
    stream: true,
    stream_options: { include_usage: true },
  }

  if (options.tools !== undefined && options.tools.length > 0) {
    body.tools = options.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }))
  }

  if (options.temperature !== undefined && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature
  }
  if (options.stop !== undefined && options.stop.length > 0) {
    body.stop = [...options.stop]
  }
  if (options.reasoningEffort !== undefined) {
    body.reasoning_effort = options.reasoningEffort
  }

  return normalizeDumateRequestBody(body, options.reasoningSpec)
}

/**
 * Live Baidu DuMate provider runtime for Pi Coding Agent.
 */
export class DumateRuntime {
  private config: DumateConfig
  private readonly deps: DumateRuntimeDeps
  private readonly homeDir: string
  private readonly sessionPath: string
  private readonly catalogCachePath: string

  private verifiedAccountName: string | undefined
  private tokenExpiresAt: number | undefined
  private points: DumatePointsInfo | undefined
  private bonusInfo: DailyBonusInfo | undefined
  private lastCheckin: { ok: boolean; message: string; at: string } | undefined
  private lastGrowthAuto: { ok: boolean; message: string; at: string } | undefined
  private checkedAt: string | undefined
  private lastError: string | undefined
  private expired = false
  private liveGatewayModels: unknown[] | undefined
  private liveCatalogSyncedAt: string | undefined
  private warmupTask: Promise<DumateRuntimeStatus> | undefined
  private loginController: AbortController | undefined
  private accountGeneration = 0
  private disposed = false

  private readonly cooldowns = new Map<string, number>()
  private readonly observedBackends = new Map<string, DumateObservedBackend>()

  constructor(config: DumateConfig, deps: DumateRuntimeDeps = {}) {
    this.config = { ...config, enabledModelIds: [...config.enabledModelIds] }
    this.deps = deps
    this.homeDir = deps.homeDir ?? getDumateHomeDir()
    this.sessionPath = deps.sessionPath ?? getDumateSessionPath(this.homeDir)
    this.catalogCachePath = deps.catalogCachePath ?? getDumateCatalogCachePath(this.homeDir)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private authOptions(): DumateAuthOptions {
    return {
      userDataDir: this.config.userDataDir.trim(),
      manualCookie: this.config.manualCookie.trim(),
      sessionPath: this.sessionPath,
    }
  }

  private gatewayOptions(): DumateAuthOptions & { gatewayUrl: string } {
    return {
      ...this.authOptions(),
      gatewayUrl: this.config.gatewayUrl.trim(),
    }
  }

  private effectiveAllowGated(): boolean {
    if (this.config.allowGated) return true
    const configured = this.config.gatewayUrl.trim()
    const envGateway = process.env.DUMATE_GATEWAY_URL?.trim() ?? ''
    const resolved = configured || envGateway
    return resolved.length > 0 && resolved !== DEFAULT_GATEWAY_URL
  }

  private discoverCatalog() {
    return discoverDumateCatalog({
      userDataDir: this.config.userDataDir.trim(),
      showRate: this.config.showRateInModelName,
      catalogCacheFile: this.catalogCachePath,
      allowGated: this.effectiveAllowGated(),
      ...(this.liveGatewayModels !== undefined ? { liveGatewayModels: this.liveGatewayModels } : {}),
      ...(this.liveCatalogSyncedAt !== undefined ? { syncedAt: this.liveCatalogSyncedAt } : {}),
    })
  }

  /** Current mutable configuration snapshot. */
  getConfig(): DumateConfig {
    return { ...this.config, enabledModelIds: [...this.config.enabledModelIds] }
  }

  /** Provider identifier (`dumate` by default). */
  providerId(): string {
    return this.config.provider
  }

  /** Human-readable provider display name. */
  displayName(): string {
    return this.config.displayName
  }

  /** Full discovered catalog before `enabledModelIds` filtering. */
  allModels(): DumateModel[] {
    return this.discoverCatalog().models
  }

  /** Visible models honoring `enabledModelIds` (normalizing legacy auto-tier aliases; falls back to all when none match). */
  models(): DumateModel[] {
    const all = this.allModels()
    const enabled = this.config.enabledModelIds.map(canonicalModelId)
    if (enabled.length === 0) return all
    const allow = new Set(enabled)
    const filtered = all.filter(model => allow.has(model.id))
    return filtered.length > 0 ? filtered : all
  }

  /** Resolve one model by id (normalizing legacy auto-tier aliases), synthesizing a safe fallback when absent. */
  find(id: string): DumateModel {
    const canonical = canonicalModelId(id)
    const matched = this.allModels().find(model => model.id === canonical)
    if (matched !== undefined) return matched
    const spec = reasoningSpecFor(canonical)
    return {
      id: canonical,
      name: canonical,
      rawLabel: canonical,
      contextWindow: 200_000,
      maxTokens: 32_000,
      supportsImage: false,
      supportsToolImage: false,
      reasoning: spec !== undefined,
      ...(spec !== undefined ? { reasoningSpec: spec } : {}),
    }
  }

  /** Record a per-model cooldown expiry timestamp. */
  recordCooldown(modelId: string, retryAfterMs: number): void {
    if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return
    this.cooldowns.set(modelId.toLowerCase(), this.now() + Math.round(retryAfterMs))
  }

  /** Inspect remaining cooldown for a model id, purging expired entries. */
  getCooldown(modelId: string): DumateCooldownEntry | undefined {
    const key = modelId.toLowerCase()
    const until = this.cooldowns.get(key)
    if (until === undefined) return undefined
    const remainingMs = until - this.now()
    if (remainingMs <= 0) {
      this.cooldowns.delete(key)
      return undefined
    }
    const fallbackModelId = RATE_LIMIT_FALLBACK_MAP[key]
    return {
      modelId,
      untilMs: until,
      remainingMs,
      ...(fallbackModelId !== undefined ? { fallbackModelId } : {}),
    }
  }

  /** Active cooldowns across all models. */
  activeCooldowns(): DumateCooldownEntry[] {
    const nowMs = this.now()
    const entries: DumateCooldownEntry[] = []
    for (const [key, until] of this.cooldowns.entries()) {
      const remainingMs = until - nowMs
      if (remainingMs <= 0) {
        this.cooldowns.delete(key)
        continue
      }
      const fallbackModelId = RATE_LIMIT_FALLBACK_MAP[key]
      entries.push({
        modelId: key,
        untilMs: until,
        remainingMs,
        ...(fallbackModelId !== undefined ? { fallbackModelId } : {}),
      })
    }
    return entries.sort((a, b) => a.remainingMs - b.remainingMs)
  }

  /** Update live configuration and notify model listeners when catalog/filter changed. */
  configure(patch: Partial<DumateConfig>): DumateRuntimeStatus {
    const prevShowRate = this.config.showRateInModelName
    const prevAllowGated = this.config.allowGated
    const prevGateway = this.config.gatewayUrl
    const prevEnabled = this.config.enabledModelIds.join(',')
    const prevManualCookie = this.config.manualCookie

    this.config = {
      ...this.config,
      ...patch,
      enabledModelIds: patch.enabledModelIds !== undefined
        ? [...new Set(patch.enabledModelIds.map(id => canonicalModelId(id)).filter(Boolean))]
        : [...this.config.enabledModelIds],
    }

    if (patch.manualCookie !== undefined && patch.manualCookie !== prevManualCookie) {
      invalidateGatewayToken()
      this.tokenExpiresAt = undefined
      this.expired = false
    }

    const catalogChanged = prevShowRate !== this.config.showRateInModelName
      || prevAllowGated !== this.config.allowGated
      || prevGateway !== this.config.gatewayUrl
      || prevEnabled !== this.config.enabledModelIds.join(',')

    if (catalogChanged) {
      this.deps.onModelsChanged?.()
    }
    return this.status()
  }

  /** Zero-network status snapshot safe for TUI and logs (no secrets). */
  status(): DumateRuntimeStatus {
    const authOpts = this.authOptions()
    const creds = loadDumateCredentials(authOpts)
    const saved = readSavedSession(this.sessionPath)
    const hasManualCookie = this.config.manualCookie.trim().length > 0
    const hasEnvCookie = (process.env.DUMATE_COOKIE?.trim() ?? '').length > 0
    const desktop = inspectDesktopPresence(this.config.userDataDir.trim())
    const tokenMeta = cachedTokenInfo(authOpts)
    const nowMs = this.now()
    const expiresAt = tokenMeta.valid
      ? tokenMeta.expiresAt
      : (this.tokenExpiresAt !== undefined && this.tokenExpiresAt > nowMs ? this.tokenExpiresAt : undefined)
    const tokenValid = tokenMeta.valid || (expiresAt !== undefined && expiresAt > nowMs)

    const catalog = this.discoverCatalog()
    const allow = this.config.enabledModelIds.length > 0 ? new Set(this.config.enabledModelIds) : undefined
    const effectiveAllow = allow !== undefined && catalog.models.some(m => allow.has(m.id)) ? allow : undefined
    const availableModels = catalog.models.map(model => {
      const obs = this.observedBackends.get(model.id.toLowerCase())
      return {
        ...model,
        enabled: effectiveAllow === undefined ? true : effectiveAllow.has(model.id),
        ...(obs !== undefined ? { observedBackend: obs.realModel } : {}),
      }
    })

    let credentialSource: DumateRuntimeStatus['credentialSource'] = 'none'
    let signedIn = false
    let accountName = ''
    let state: DumateRuntimeStatus['state'] = 'signed-out'

    if (creds.ok) {
      signedIn = true
      credentialSource = creds.source === 'manual' && creds.fromEnv === true ? 'env' : creds.source
      accountName = this.verifiedAccountName || creds.accountName
      state = this.expired ? 'expired' : (this.lastError !== undefined ? 'error' : 'ready')
    }

    return {
      state,
      provider: this.config.provider,
      displayName: this.config.displayName,
      signedIn,
      accountName,
      credentialSource,
      hasSavedSession: saved !== undefined,
      hasManualCookie,
      hasEnvCookie,
      tokenValid,
      ...(expiresAt !== undefined ? { tokenExpiresAt: new Date(expiresAt).toISOString() } : {}),
      ...(this.points !== undefined ? { points: { ...this.points } } : {}),
      checkin: {
        autoCheckin: this.config.autoCheckin,
        ...(this.bonusInfo?.hasIssued !== undefined ? { hasIssued: this.bonusInfo.hasIssued } : {}),
        ...(this.bonusInfo?.totalTimes !== undefined ? { totalTimes: this.bonusInfo.totalTimes } : {}),
        ...(this.lastCheckin !== undefined ? { lastResult: { ...this.lastCheckin } } : {}),
      },
      growth: {
        autoGrowthPlan: this.config.autoGrowthPlan,
        ...(this.lastGrowthAuto !== undefined ? { lastResult: { ...this.lastGrowthAuto } } : {}),
      },
      gatewayUrl: resolveGatewayUrl(this.config.gatewayUrl),
      configuredGatewayUrl: this.config.gatewayUrl.trim(),
      defaultGatewayUrl: DEFAULT_GATEWAY_URL,
      userDataDir: this.config.userDataDir.trim(),
      resolvedUserDataDir: desktop.dir,
      desktopAuthPresent: desktop.hasAuthFile,
      homeDir: this.homeDir,
      sessionPath: this.sessionPath,
      catalogCachePath: this.catalogCachePath,
      catalogSource: catalog.source,
      ...(catalog.syncedAt !== undefined ? { catalogSyncedAt: catalog.syncedAt } : {}),
      showRateInModelName: this.config.showRateInModelName,
      autoFallbackOnRateLimit: this.config.autoFallbackOnRateLimit,
      allowGated: this.effectiveAllowGated(),
      enabledModelIds: [...this.config.enabledModelIds],
      availableModels,
      cooldowns: this.activeCooldowns(),
      observedBackends: [...this.observedBackends.values()],
      ...(this.checkedAt !== undefined ? { checkedAt: this.checkedAt } : {}),
      ...(this.lastError !== undefined ? { error: this.lastError } : {}),
    }
  }

  /** Refresh gateway token, live `/v1/models`, account info, points, and optional auto check-in. */
  async warmup(options: {
    forceCatalog?: boolean
    runAutoCheckin?: boolean
    runAutoGrowth?: boolean
  } = {}): Promise<DumateRuntimeStatus> {
    if (this.warmupTask !== undefined && options.forceCatalog !== true) {
      return await this.warmupTask
    }
    const task = this.runWarmup(options).finally(() => {
      if (this.warmupTask === task) this.warmupTask = undefined
    })
    this.warmupTask = task
    return await task
  }

  private async runWarmup(options: {
    forceCatalog?: boolean
    runAutoCheckin?: boolean
    runAutoGrowth?: boolean
  }): Promise<DumateRuntimeStatus> {
    const gen = this.accountGeneration
    const isStale = (): boolean => this.disposed || gen !== this.accountGeneration
    if (isStale()) return this.status()

    const authOpts = this.authOptions()
    const creds = loadDumateCredentials(authOpts)
    this.checkedAt = new Date(this.now()).toISOString()
    if (!creds.ok) {
      this.expired = false
      this.lastError = undefined
      return this.status()
    }

    const getToken = this.deps.fetchGatewayToken ?? fetchGatewayToken
    const getModels = this.deps.fetchGatewayModels ?? fetchGatewayModels
    const getLabel = this.deps.fetchAccountLabel ?? fetchAccountLabel
    const getPoints = this.deps.fetchPointsOverview ?? fetchPointsOverview
    const getBonus = this.deps.fetchDailyBonusInfo ?? fetchDailyBonusInfo

    try {
      const token = await getToken(authOpts)
      if (isStale()) return this.status()
      this.tokenExpiresAt = token.expiresAt
      this.expired = false
      this.lastError = undefined
    } catch (error) {
      if (isStale()) return this.status()
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = message
      if (isExpiredError(error)) this.expired = true
      this.deps.log?.warn?.(`dumate warmup auth failed: ${message}`)
      return this.status()
    }

    const [label, points, bonus, liveModels] = await Promise.all([
      getLabel(authOpts).catch(() => undefined),
      getPoints(authOpts).catch(() => undefined),
      getBonus(authOpts).catch(() => undefined),
      getModels(this.gatewayOptions()).catch(() => undefined),
    ])

    if (isStale()) return this.status()

    if (label !== undefined && label.trim().length > 0) this.verifiedAccountName = label.trim()
    if (points !== undefined) this.points = points
    if (bonus !== undefined) this.bonusInfo = bonus
    if (Array.isArray(liveModels) && liveModels.length > 0) {
      this.liveGatewayModels = liveModels
      this.liveCatalogSyncedAt = new Date(this.now()).toISOString()
      try {
        writeCatalogCache(liveModels, this.catalogCachePath)
      } catch (error) {
        this.deps.log?.warn?.(`dumate catalog cache write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.deps.onModelsChanged?.()
    }

    if (isStale()) return this.status()
    if (options.runAutoCheckin === true && this.bonusInfo?.hasIssued !== true) {
      await this.checkin().catch(() => undefined)
    }
    if (isStale()) return this.status()
    if (options.runAutoGrowth === true) {
      await this.runGrowthAuto().catch(() => undefined)
    }

    return this.status()
  }

  /** Validate a pasted Cookie header, persist with 0600, and refresh status & catalog. */
  async importCookie(rawCookie: string): Promise<DumateRuntimeStatus> {
    const cleaned = rawCookie.trim().replace(/^cookie\s*:\s*/i, '').trim()
    const parsed = parseCookieString(cleaned)
    if (parsed.length < 2) {
      throw new DumateError('Cookie 无效：至少需要两个键值对（需包含 bce-sessionid 或 BDUSS）', 'AUTH', { status: 400 })
    }
    const header = buildCookieHeader(parsed, 'console.bce.baidu.com') || buildCookieHeader(parsed)
    const getToken = this.deps.fetchGatewayToken ?? fetchGatewayToken
    const getLabel = this.deps.fetchAccountLabel ?? fetchAccountLabel

    const token = await getToken({ manualCookie: header, force: true })
    const accountName = await getLabel({ manualCookie: header }).catch(() => '百度账号')
    if (this.disposed) throw new DumateError('百度搭子运行时已关闭', 'ABORTED')
    this.accountGeneration += 1
    writeSavedSession(header, accountName, this.sessionPath)
    invalidateGatewayToken()
    this.verifiedAccountName = accountName
    this.tokenExpiresAt = token.expiresAt
    this.expired = false
    this.lastError = undefined
    return await this.warmup({ forceCatalog: true, runAutoCheckin: this.config.autoCheckin })
  }

  /** Launch temporary Chrome window to sign into Baidu Console and save 0600 session. */
  async loginBrowser(options: { onProgress?: (msg: string) => void; signal?: AbortSignal } = {}): Promise<{
    result: BrowserLoginResult
    status: DumateRuntimeStatus
  }> {
    if (this.loginController !== undefined) {
      throw new DumateError('百度账号登录窗口已经打开，请先在那个窗口里完成登录或运行 /dumate login cancel', 'PROVIDER_ERROR')
    }
    const genAtStart = this.accountGeneration
    const controller = new AbortController()
    const onOuter = (): void => controller.abort()
    options.signal?.addEventListener('abort', onOuter, { once: true })
    this.loginController = controller
    const loginFn = this.deps.loginWithBrowser ?? loginWithBrowser
    try {
      const loginOpts: BrowserLoginOptions = {
        sessionPath: this.sessionPath,
        signal: controller.signal,
        ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      }
      const result = await loginFn(loginOpts)
      if (this.disposed || controller.signal.aborted || genAtStart !== this.accountGeneration) {
        clearSavedSession(this.sessionPath)
        throw new DumateError('百度账号登录已取消', 'ABORTED')
      }
      this.accountGeneration += 1
      this.verifiedAccountName = result.accountName
      this.expired = false
      this.lastError = undefined
      const status = await this.warmup({ forceCatalog: true, runAutoCheckin: this.config.autoCheckin })
      return { result, status }
    } finally {
      options.signal?.removeEventListener('abort', onOuter)
      if (this.loginController === controller) this.loginController = undefined
    }
  }

  /** Cancel an in-progress interactive browser login. */
  cancelBrowserLogin(): boolean {
    if (this.loginController === undefined) return false
    this.loginController.abort()
    abortBrowserLogin()
    return true
  }

  /** Remove saved session and clear cached tokens/state. */
  logout(): DumateRuntimeStatus {
    this.accountGeneration += 1
    this.cancelBrowserLogin()
    clearSavedSession(this.sessionPath)
    invalidateGatewayToken()
    this.verifiedAccountName = undefined
    this.tokenExpiresAt = undefined
    this.points = undefined
    this.bonusInfo = undefined
    this.lastError = undefined
    this.expired = false
    return this.status()
  }

  /** Claim today's official daily login bonus and refresh points. */
  async checkin(): Promise<{ result: CheckinResult; status: DumateRuntimeStatus }> {
    const authOpts = this.authOptions()
    const claimFn = this.deps.claimDailyBonus ?? claimDailyBonus
    const result = await claimFn(authOpts)
    this.lastCheckin = {
      ok: result.ok,
      message: result.message,
      at: new Date(this.now()).toISOString(),
    }
    if (result.hasIssued !== undefined) {
      this.bonusInfo = {
        hasIssued: result.hasIssued,
        ...(result.totalTimes !== undefined
          ? { totalTimes: result.totalTimes }
          : (this.bonusInfo?.totalTimes !== undefined ? { totalTimes: this.bonusInfo.totalTimes } : {})),
      }
    }
    if (result.ok) {
      const getPoints = this.deps.fetchPointsOverview ?? fetchPointsOverview
      const nextPoints = await getPoints(authOpts).catch(() => undefined)
      if (nextPoints !== undefined) this.points = nextPoints
    }
    return { result, status: this.status() }
  }

  private growthOptions(): GrowthQueryOptions {
    return {
      userDataDir: this.config.userDataDir.trim(),
      manualCookie: this.config.manualCookie.trim(),
      sessionPath: this.sessionPath,
      gatewayUrl: this.config.gatewayUrl.trim(),
      ...(this.deps.fetchImpl !== undefined ? { fetchImpl: this.deps.fetchImpl } : {}),
    }
  }

  /** Inspect Growth Plan tasks & draws. */
  async growthPlan(): Promise<GrowthPlanSnapshot> {
    const fn = this.deps.fetchGrowthPlan ?? fetchGrowthPlan
    return await fn(this.growthOptions())
  }

  /** Complete one or all web-automatable Growth Plan tasks (~0.01 pt via qwen3.5-35b-a3b). */
  async runGrowthTasks(taskId?: number | string): Promise<GrowthTaskRunSummary & { status: DumateRuntimeStatus }> {
    const fn = this.deps.runAutomatableGrowthTasks ?? runAutomatableGrowthTasks
    const summary = await fn(this.growthOptions(), taskId)
    const getPoints = this.deps.fetchPointsOverview ?? fetchPointsOverview
    const nextPoints = await getPoints(this.authOptions()).catch(() => undefined)
    if (nextPoints !== undefined) this.points = nextPoints
    return { ...summary, status: this.status() }
  }

  /** Execute one Growth Plan lottery draw. */
  async drawGrowthPrize(): Promise<GrowthDrawRunResult & { status: DumateRuntimeStatus }> {
    const fn = this.deps.drawGrowthLottery ?? drawGrowthLottery
    const result = await fn(this.growthOptions())
    const getPoints = this.deps.fetchPointsOverview ?? fetchPointsOverview
    const nextPoints = await getPoints(this.authOptions()).catch(() => undefined)
    if (nextPoints !== undefined) this.points = nextPoints
    return { ...result, status: this.status() }
  }

  /** Execute full Growth Plan auto cycle (all web-automatable waves + all draws). */
  async runGrowthAuto(): Promise<GrowthAutoRunResult & { status: DumateRuntimeStatus }> {
    const fn = this.deps.runGrowthAutoCycle ?? runGrowthAutoCycle
    const result = await fn(this.growthOptions())
    this.lastGrowthAuto = {
      ok: result.ok,
      message: result.message,
      at: result.at || new Date(this.now()).toISOString(),
    }
    const getPoints = this.deps.fetchPointsOverview ?? fetchPointsOverview
    const nextPoints = await getPoints(this.authOptions()).catch(() => undefined)
    if (nextPoints !== undefined) this.points = nextPoints
    return { ...result, status: this.status() }
  }

  /** Explicitly import saved DuMate session/catalog from `~/.dsh` into `~/.pi/agent/dumate`. */
  importDsh(dshHome?: string): DshImportResult {
    const fn = this.deps.importFromDsh ?? importFromDsh
    const res = fn({
      ...(dshHome !== undefined && dshHome.trim().length > 0 ? { dshHome: dshHome.trim() } : {}),
      targetHome: this.homeDir,
      targetSessionPath: this.sessionPath,
      targetCatalogCachePath: this.catalogCachePath,
    })
    if (res.sessionImported) {
      this.accountGeneration += 1
      invalidateGatewayToken()
      this.tokenExpiresAt = undefined
      this.expired = false
      this.lastError = undefined
      if (res.accountName !== undefined) this.verifiedAccountName = res.accountName
    }
    if (res.catalogImported) {
      this.liveGatewayModels = undefined
      this.deps.onModelsChanged?.()
    }
    return res
  }

  /**
   * Stream one chat completion from the DuMate gateway.
   * Handles 401 forced token refresh, live backend observation, per-model 429
   * cooldown recording, and optional seamless failover (`deepseek-v41-flash` ->
   * `dm-auto-model/text.L0`).
   */
  async *stream(input: DumateChatInput): AsyncIterable<RawChunk> {
    if (isSignalAborted(input.signal)) {
      throw new DumateError('百度搭子请求已取消', 'ABORTED')
    }

    const requestedId = canonicalModelId(input.model)
    const primaryWire = resolveWireModelId(requestedId)
    const fallbackCandidate = this.config.autoFallbackOnRateLimit
      ? fallbackWireModelId(primaryWire)
      : undefined

    let effectiveModelId = primaryWire
    let usedFallback = false

    // Proactive failover when primary wire route is already known to be in 429 cooldown
    if (fallbackCandidate !== undefined) {
      const activeCooldown = this.getCooldown(primaryWire)
      const fallbackCooldown = this.getCooldown(fallbackCandidate)
      if (activeCooldown !== undefined && fallbackCooldown === undefined) {
        effectiveModelId = fallbackCandidate
        usedFallback = true
        this.deps.onFallbackNotice?.({
          fromModel: primaryWire,
          toModel: fallbackCandidate,
          reason: 'cooldown-active',
          retryAfterMs: activeCooldown.remainingMs,
        })
        this.deps.log?.info?.(`dumate failover (cooldown active): ${primaryWire} -> ${fallbackCandidate}`)
      }
    }

    const executeRequest = async (targetModelId: string): Promise<Response> => {
      const model = this.find(requestedId)
      let payload = projectChatPayload({
        model: targetModelId,
        modelCap: model.maxTokens,
        supportsImage: model.supportsImage,
        supportsToolImage: wireSupportsToolImage(targetModelId, model.supportsToolImage),
        ...(model.reasoningSpec !== undefined ? { reasoningSpec: model.reasoningSpec } : {}),
        ...(input.system !== undefined ? { system: input.system } : {}),
        messages: input.messages,
        ...(input.tools !== undefined ? { tools: input.tools } : {}),
        ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.stop !== undefined ? { stop: input.stop } : {}),
      })

      if (input.onPayload !== undefined) {
        const replaced = await input.onPayload(payload, targetModelId)
        if (replaced !== undefined && replaced !== null && typeof replaced === 'object') {
          payload = replaced
        }
      }

      return await this.postWithRefresh(payload, targetModelId, input.signal, true)
    }

    const recordLongCooldown = (targetModelId: string, err: unknown): void => {
      if (err instanceof DumateError && err.code === 'RATE_LIMIT' && (err.providerRetryAfterMs ?? 0) >= LONG_COOLDOWN_MS) {
        this.recordCooldown(targetModelId, err.providerRetryAfterMs!)
      }
    }

    let response: Response
    try {
      response = await executeRequest(effectiveModelId)
    } catch (error) {
      recordLongCooldown(effectiveModelId, error)
      // Reactive seamless failover on long HTTP 429 for models with a dedicated fallback bucket
      if (
        !usedFallback
        && fallbackCandidate !== undefined
        && error instanceof DumateError
        && error.code === 'RATE_LIMIT'
        && (error.providerRetryAfterMs ?? 0) >= LONG_COOLDOWN_MS
        && !isSignalAborted(input.signal)
      ) {
        this.deps.onFallbackNotice?.({
          fromModel: effectiveModelId,
          toModel: fallbackCandidate,
          reason: 'rate-limit-429',
          ...(error.providerRetryAfterMs !== undefined ? { retryAfterMs: error.providerRetryAfterMs } : {}),
        })
        this.deps.log?.info?.(`dumate failover (429): ${effectiveModelId} -> ${fallbackCandidate}`)
        effectiveModelId = fallbackCandidate
        usedFallback = true
        try {
          response = await executeRequest(effectiveModelId)
        } catch (fallbackError) {
          recordLongCooldown(effectiveModelId, fallbackError)
          throw fallbackError
        }
      } else {
        throw error
      }
    }

    this.observeRealBackend(effectiveModelId, response)
    if (input.onResponse !== undefined) {
      await input.onResponse(response, effectiveModelId)
    }
    yield* this.readStream(response, input.signal)
  }

  private observeRealBackend(modelId: string, response: Response): void {
    const real = response.headers.get('x-dumate-gw-realmodel')?.trim() ?? ''
    if (real.length === 0) return
    const displayName = response.headers.get('x-dumate-gw-realmodel-displayname')?.trim() || undefined
    this.observedBackends.set(modelId.toLowerCase(), {
      modelId,
      realModel: real,
      ...(displayName !== undefined ? { displayName } : {}),
      observedAt: new Date(this.now()).toISOString(),
    })
  }

  private async postWithRefresh(
    body: Record<string, unknown>,
    modelId: string,
    signal: AbortSignal | undefined,
    allowRefresh: boolean,
  ): Promise<Response> {
    const authOpts = this.authOptions()
    const getToken = this.deps.fetchGatewayToken ?? fetchGatewayToken
    let gateway: GatewayToken
    try {
      gateway = await getToken(authOpts)
      this.tokenExpiresAt = gateway.expiresAt
      this.expired = false
    } catch (error) {
      const message = error instanceof Error ? error.message : '百度搭子登录态不可用'
      const status = typeof (error as { status?: unknown })?.status === 'number'
        ? (error as { status: number }).status
        : 401
      if (status === 401) {
        this.expired = true
        this.lastError = message
      }
      throw new DumateError(message, 'AUTH', { status })
    }

    const fetchFn = this.deps.fetchImpl ?? fetch
    let response: Response
    try {
      response = await fetchFn(resolveGatewayUrl(this.config.gatewayUrl), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${gateway.token}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'x-dumate-client-type': 'web',
          'x-dumate-account-id': 'global',
          'user-agent': DUMATE_UA,
          'x-pi-extension': 'pi-dumate/0.2.0',
        },
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
        redirect: 'error',
      })
    } catch (error) {
      if (isAbortLike(error, signal)) {
        throw new DumateError('百度搭子请求已取消', 'ABORTED', { modelId })
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new DumateError(`百度搭子网络请求失败：${message}`, 'TRANSPORT', { modelId })
    }

    if (response.status === 401 && allowRefresh) {
      await response.body?.cancel().catch(() => undefined)
      invalidateGatewayToken()
      try {
        await getToken({ ...authOpts, force: true })
      } catch (error) {
        const message = error instanceof Error ? error.message : '百度搭子 token 刷新失败'
        this.expired = true
        this.lastError = message
        throw new DumateError(message, 'AUTH', { status: 401, modelId })
      }
      return await this.postWithRefresh(body, modelId, signal, false)
    }

    if (!response.ok) {
      throw await errorFromResponse(response, this.now(), modelId)
    }
    return response
  }

  private async *readStream(response: Response, signal: AbortSignal | undefined): AsyncIterable<RawChunk> {
    let sawBlock = false
    const type = response.headers.get('content-type') ?? ''
    const parser = new OpenAiSseParser()

    if (!type.includes('text/event-stream')) {
      const text = await response.text()
      const trimmed = text.trim()
      const piece = trimmed.startsWith('{') || trimmed.startsWith('[') ? `data: ${trimmed}\n\n` : text
      const chunks = [...parser.push(piece), ...parser.end()]
      for (const chunk of chunks) {
        if (isSignalAborted(signal)) throw new DumateError('百度搭子请求已取消', 'ABORTED')
        if (chunk.type === 'block-start') sawBlock = true
        if (chunk.type === 'finish' && chunk.reason === 'stop' && !sawBlock) {
          throw new DumateError('百度搭子返回了空回复', 'EMPTY_RESPONSE')
        }
        yield chunk
      }
      return
    }

    const reader = response.body?.getReader()
    if (reader === undefined) {
      throw new DumateError('百度搭子没有返回响应体', 'PROVIDER_ERROR')
    }

    const decoder = new TextDecoder()
    let finished = false
    try {
      while (true) {
        if (isSignalAborted(signal)) throw new DumateError('百度搭子请求已取消', 'ABORTED')
        const step = await reader.read()
        const piece = decoder.decode(step.value ?? new Uint8Array(), { stream: !step.done })
        const raw = parser.push(piece)
        if (step.done) raw.push(...parser.end())
        for (const chunk of raw) {
          if (isSignalAborted(signal)) throw new DumateError('百度搭子请求已取消', 'ABORTED')
          if (chunk.type === 'block-start') sawBlock = true
          if (chunk.type === 'finish') finished = true
          if (chunk.type === 'finish' && chunk.reason === 'stop' && !sawBlock) {
            throw new DumateError('百度搭子返回了空回复', 'EMPTY_RESPONSE')
          }
          yield chunk
        }
        if (finished) {
          if (!step.done) await reader.cancel().catch(() => undefined)
          break
        }
        if (step.done) break
      }
    } catch (error) {
      if (error instanceof DumateError) throw error
      if (isAbortLike(error, signal)) throw new DumateError('百度搭子请求已取消', 'ABORTED')
      const message = error instanceof Error ? error.message : String(error)
      throw new DumateError(`百度搭子读取流中断：${message}`, 'TRANSPORT')
    } finally {
      reader.releaseLock()
    }
  }

  /** Clean up in-flight browser login, invalidate pending warmups, and release resources. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.accountGeneration += 1
    this.cancelBrowserLogin()
  }
}
