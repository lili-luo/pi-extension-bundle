/**
 * The Devin runtime. `native` keeps one `devin acp` process per account and lets
 * that agent run its own tools. `proxy` calls `GetChatMessage` directly and lets
 * Pi execute every tool.
 * @module pi-devin-acp/runtime
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { freemem } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { LlmError } from './llm-types.ts'
import type {
  ContentBlock, FinishReason, GenerateOptions, RequestMessage, StreamChunk, TokenUsage, ToolCallBlock, ToolSchema,
} from './llm-types.ts'
import {
  AccountPool, AUTH_COOLDOWN_MS, DEFAULT_COOLDOWN_MS, SYSTEM_ACCOUNT_LABEL, TRANSIENT_COOLDOWN_MS,
  accountHelperEnv, accountProfileOf, buildLayouts, cleanModelList, ensureSandbox, identityFromAuthStatus,
  keyHint, loginArgv, loginCommand, parseLoginUrl, pluginHome, readAccountMeta, readCredential,
  writeAccountMeta, writeCredential,
  type AccountLayout, type AccountMeta, type CredentialSource, type DevinCredential,
} from './accounts.ts'
import { AcpProcess, type AcpConfigOption, type AcpPermissionOutcome, type AcpPermissionRequest, type AcpSpawner, type AcpSessionUpdate } from './acp-process.ts'
import { AcpTurn, classifyError } from './acp-turn.ts'
import {
  DEFAULT_CONTEXT_WINDOW, DevinCatalog, asEffort, configOptionOf, nearestEffort,
  type DevinModel, type Effort,
} from './catalog.ts'
import {
  ENGINE_MODES, MODE_SELECTORS, PERMISSION_POLICIES, asEngineMode, current, devinModeFor, devinModeForDsh,
  type AccountProfile, type Config, type DevinMode, type EngineMode, type FusionPreset, type ModeSelector, type PermissionPolicy,
} from './config.ts'
import { extractDshPolicy, inputBlocks, messageKey, openingPrompt, type ImageResolver } from './history.ts'
import { readModelMetadata } from './model-metadata.ts'
import { labeled } from './labels.ts'
import {
  CLI_MODEL_CONFIGS_PATH, DEFAULT_PROMPT_CACHE_TTL_MS, EXTENDED_1H_CACHE_TTL_MS, chatModelUid, createProxySession,
  encodeChatRequest, encodeModelConfigsRequest, parseCliModelCacheTtls, type ProxySessionIdentity,
} from './proxy/request.ts'
import { ProxyResponseAssembler } from './proxy/response.ts'
import {
  BlockIndexMapper,
  FUSION_SIDEKICK_TOOL,
  FUSION_SIDEKICK_TOOL_NAME,
  MAX_INTERNAL_HANDOFFS_PER_STEP,
  buildLeadSystemPrompt,
  buildSidekickSystemPrompt,
  createProxyFusionState,
  extractMatchingToolResults,
  formatSidekickBrief,
  fusionAssistantMessage,
  fusionToolResultMessage,
  fusionUserMessage,
  mergeTokenUsage,
  normalizeFusionPresets,
  parseSidekickArgs,
  resolveFusionSpec,
  syncLeadMessages,
  type ProxyFusionState,
  type ResolvedFusionSpec,
} from './proxy/fusion.ts'
import { streamChat, type ProxyFetch } from './proxy/stream.ts'
import { binarySignature, runDevinPreflight, type CommandRunner, type DevinAuthStatus, type DevinPreflightReport } from './preflight.ts'
import { DEFAULT_QUOTA_ENDPOINT, DevinQuotaReader, type DevinQuotaStatus, type FetchProto, type QuotaTarget } from './quota.ts'
import {
  discoverHistoricalDevinSessions, mergeDevinTelemetry, readDevinSessionTelemetry, readMaxRowId, sessionDbPath,
  type DevinTurnTelemetry, type StepWindowHint,
} from './session-db.ts'
import { KeyedMutex, delay, digest } from './util.ts'

/** One interactive terminal running `devin auth login`. */
export interface LoginTerminal {
  /** UTF-8 terminal output. */
  output: Readable
  /** Write text to the terminal input. */
  write(data: string): Promise<void>
  /** Resolves with the exit code when the process exits. */
  done: Promise<{ code: number | null }>
  /** Stop the terminal session. */
  terminate(): Promise<void>
}

/** Launches one interactive terminal process. */
export type TerminalSpawner = (argv: readonly string[], cwd: string, env: Readonly<NodeJS.ProcessEnv>) => Promise<LoginTerminal>

/** Runtime wiring the session engine needs but does not own. */
export interface RuntimeHost {
  /** Resolves the `devin` executable; empty prefers `devin` on PATH. */
  command(): string
  /** Working directory ACP sessions are bound to. */
  cwd(): string
  /** Environment of the ACP subprocesses. */
  env(): Readonly<NodeJS.ProcessEnv>
  /** Launches one ACP process. */
  spawn: AcpSpawner
  /** Launches the interactive sign-in terminal; absent hosts offer API-key sign-in only. */
  spawnTerminal?: TerminalSpawner
  /** Reads one image attachment from the harness store. */
  resolveImage: ImageResolver
  /** HTTP seam for the Devin quota endpoint; absent hosts report quota as unavailable. */
  fetchProto?: FetchProto
  /** HTTP seam for proxy-mode `GetChatMessage`; absent hosts use `fetch`. */
  fetchProxy?: ProxyFetch
  /** Logging ports. */
  log: { info(message: string): void; warn(message: string): void }
  /** The model catalog changed; the picker reloads. */
  onModelsChanged(): void
  /** Helper runner for CLI version and account identity probes. */
  runCommand?: CommandRunner
  /** Return whether the given DSH session id belongs to a subagent session (uses shorter idle TTL). */
  isSubagentSession?: ((sessionId: string) => boolean) | undefined
}

/** Live settings editable from the Web Settings card and model menu without restarting. */
export interface LiveOverrides {
  displayName?: string
  modelDisplayNames?: Record<string, string>
  contextWindow?: number
  engineMode?: EngineMode
  defaultMode?: ModeSelector
  permissionPolicy?: PermissionPolicy
  visibleModels?: string[]
  accounts?: AccountProfile[]
  fusionPresets?: FusionPreset[]
  quotaRefreshMs?: number
}

/** Lead vs Sidekick token split for one Fusion session. */
export interface FusionUsageBreakdown {
  presetId: string
  presetName: string
  leadModel: string
  sidekickModel: string
  leadInputTokens: number
  leadOutputTokens: number
  leadCacheReadTokens: number
  leadTurns: number
  sidekickInputTokens: number
  sidekickOutputTokens: number
  sidekickCacheReadTokens: number
  sidekickTurns: number
}

/** Accumulated token usage of one DSH session served by the Devin runtime. */
export interface SessionUsage {
  sessionId: string
  model: string
  mode: string
  /** Account that served the latest turn. */
  accountId: string
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  totalTokens: number
  /**
   * Latest request's prompt occupancy (uncached input + cache read + cache write).
   * This is the context size. It is not `billedTokens`.
   */
  contextTokens?: number
  /** Summed billing across Devin's internal inference calls. Not a context size. */
  billedTokens?: number
  /** Distinct internal inference calls. Not a DSH step count. */
  internalCalls?: number
  turns: number
  updatedAt: string
  /** Lead vs Sidekick token split when running a Fusion pairing. */
  fusion?: FusionUsageBreakdown
}

/** Prompt-cache expiry countdown derived from the latest turn timestamp and server keepalive TTL. */
export interface DevinCacheStatus {
  expiresAt: string
  ttlMs: number
  updatedAt: string
  source: 'server-config' | '1h-write' | 'default'
  model: string
}

/** Model item surfaced to the Web Settings card and `ModelSelectionBlock`. */
export interface DevinStatusModel {
  id: string
  name: string
  rawName: string
  family: string
  tier: string
  summary: string
  contextWindow: number
  supportsImages: boolean
  /** Efforts the composer offers for the model, in escalation order. */
  efforts: Effort[]
  enabled: boolean
}

/** One account row rendered by the settings card. */
export interface AccountStatus {
  id: string
  label: string
  system: boolean
  enabled: boolean
  /** Whether the account's credential file holds a key. */
  signedIn: boolean
  /** How the credential was obtained; `none` before sign-in. */
  source: CredentialSource | 'none'
  /** Signed-in address, when known. */
  identity: string | undefined
  /** Non-secret hint of a pasted key. */
  keyHint: string | undefined
  /** Live ACP process state of this account. */
  state: 'idle' | 'starting' | 'ready' | 'error'
  error: string | undefined
  /** Open cooldown after a quota, rate-limit, or rejected-key failure. */
  cooldown: { until: string; reason: string } | undefined
  /** ACP sessions currently bound to this account. */
  sessions: number
  visibleModels: string[]
  priority: number
  weight: number
  /** Models this account reported, for the account-level model subset. */
  availableModels: { id: string; name: string; efforts: Effort[]; enabled: boolean }[]
  /** When the account last reported its catalog. */
  catalogUpdatedAt: string | undefined
  /** Whether a browser sign-in is waiting for its code. */
  loginPending: boolean
  /** Tokens served since the provider started. */
  usage: { inputTokens: number; outputTokens: number; totalTokens: number }
}

/** Login hand-off returned when a browser sign-in starts. */
export interface LoginTicket {
  accountId: string
  /** Sign-in URL the user opens. */
  url: string
  /** Terminal command equivalent, for a manual fallback. */
  command: string
}

/**
 * Result of finishing a sign-in or storing a key. The flag is `success`, not
 * `ok`: the Web client reads an object with `ok` as a remote result envelope.
 */
export interface LoginResult {
  success: boolean
  identity: string | undefined
  error: string | undefined
  /** Models the account reported after sign-in. */
  models: number
}

/** Aggregate runtime status surfaced to settings, the composer pill, and the adapter. */
export interface DevinStatus {
  state: 'idle' | 'starting' | 'ready' | 'error' | 'signed-out' | 'missing-cli'
  detail: string
  error?: string
  liveSessions: number
  discoveredModels: boolean
  provider: string
  displayName: string
  modelDisplayNames: Record<string, string>
  cliFound: boolean
  binary: string
  binarySource: string
  version: string
  shortVersion: string
  auth: DevinAuthStatus
  engineMode: EngineMode
  engineModes: readonly EngineMode[]
  defaultMode: ModeSelector
  permissionPolicy: PermissionPolicy
  contextWindow: number
  configuredContextWindow: number
  visibleModels: string[]
  fusionPresets: FusionPreset[]
  models: DevinStatusModel[]
  availableModels: DevinStatusModel[]
  modes: readonly string[]
  permissionPolicies: readonly string[]
  accounts: AccountStatus[]
  /** Whether browser sign-in is available in this host. */
  terminalLogin: boolean
  /** Latest plan-quota state of the default account (snapshot plus availability). */
  quota: DevinQuotaStatus
  /** Convenience alias of `quota.state` for status consumers. */
  quotaState: DevinQuotaStatus['state']
  /** Current quota cache TTL. */
  quotaRefreshMs: number
  checkedAt?: string
}

/** One DSH conversation bound to at most one live ACP session. */
interface Conversation {
  readonly key: string
  /** Account the conversation is bound to. */
  accountId: string | undefined
  /** Process that owns `sessionId`. */
  proc: AcpProcess | undefined
  sessionId: string | undefined
  /** Keys of the request messages this ACP session has already consumed. */
  knownKeys: string[]
  /** Digest of the request system content the session was last built with. */
  systemDigest: string | undefined
  model: string | undefined
  mode: string | undefined
  /** Devin session mode derived from the DSH permission preset this turn. */
  permissionMode: DevinMode | undefined
  /** Session modes the agent advertised, when it published a list. */
  availableModes: string[] | undefined
  /** Whether the current request carried DSH runtime-context permission knobs. */
  dshControlled: boolean
  /** `thought_level` value the session currently runs at. */
  thought: string | undefined
  readonly isSubagent?: boolean
  opening: boolean
  lastUsed: number
  turn: AcpTurn | undefined
}

/** Per-account process and credential state. */
interface AccountSlot {
  layout: AccountLayout
  proc: AcpProcess | undefined
  starting: Promise<AcpProcess> | undefined
  state: AccountStatus['state']
  error: string | undefined
  credential: DevinCredential | undefined
  meta: AccountMeta | undefined
  idleSince: number | undefined
  /** Background thought-level probes holding the process. */
  probing: number
  usage: { inputTokens: number; outputTokens: number; totalTokens: number }
}

/** One pending browser sign-in. */
interface LoginSession {
  terminal: LoginTerminal
}

/** Failure codes that move a conversation to another account before any output. */
const SWITCHABLE = new Set(['AUTH', 'QUOTA', 'RATE_LIMIT'])
/** Longest sign-in output kept in memory. */
const LOGIN_OUTPUT_LIMIT = 64 * 1024
/** Time `devin auth login` has to print its URL. */
const LOGIN_URL_TIMEOUT_MS = 30_000
/** Time the code exchange has to finish. */
const LOGIN_CODE_TIMEOUT_MS = 90_000
/** Deadline of the `authenticate` request. */
const AUTHENTICATE_TIMEOUT_MS = 30_000
const CATALOG_FILE = 'catalog.json'
const SESSION_LINKS_FILE = 'session-links.json'
const MAX_PERSISTED_SESSION_LINKS = 500

interface SessionLinkRef {
  accountId: string
  devinSessionId: string
}

interface SessionLinkRecord {
  refs: SessionLinkRef[]
  model?: string
  mode?: string
  updatedAt: string
}

export { classifyError } from './acp-turn.ts'

/** Cooldown length for one switchable failure. */
function cooldownFor(code: string): number {
  if (code === 'RATE_LIMIT') return TRANSIENT_COOLDOWN_MS
  if (code === 'AUTH') return AUTH_COOLDOWN_MS
  return DEFAULT_COOLDOWN_MS
}

/** Select the first allow-shaped option from a permission request. */
function allowOutcome(request: AcpPermissionRequest): AcpPermissionOutcome {
  const allow = request.options.find(option => /^(allow|allow_once|always_allow)$/i.test(option.optionId) || /allow/i.test(option.kind))
    ?? request.options[0]
  return allow !== undefined ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' }
}

/** Select the deny-shaped option from a permission request. */
function denyOutcome(request: AcpPermissionRequest): AcpPermissionOutcome {
  const deny = request.options.find(option => /deny|reject|cancel/i.test(`${option.optionId} ${option.kind}`))
  return deny !== undefined ? { outcome: 'selected', optionId: deny.optionId } : { outcome: 'cancelled' }
}

/** Tool kinds that only observe; safe under every DSH preset. */
const READ_ONLY_KIND = /read|search|list|fetch|think|glob|grep/
/** Tool kinds that change files; allowed by the edit-only preset. */
const WRITE_KIND = /edit|write|create|delete|move|rename|apply/

/** Apply one Devin mode's permission stance to a native tool request. */
function dshPermissionOutcome(request: AcpPermissionRequest, mode: DevinMode): AcpPermissionOutcome {
  if (mode === 'bypass' || mode === 'smart') return allowOutcome(request)
  const kind = (request.toolCall?.kind ?? '').toLowerCase()
  if (READ_ONLY_KIND.test(kind)) return allowOutcome(request)
  if (mode === 'accept-edits' && WRITE_KIND.test(kind)) return allowOutcome(request)
  return denyOutcome(request)
}

/** Find the model option among session configuration options. */
function modelOptionOf(options: readonly AcpConfigOption[] | undefined): AcpConfigOption | undefined {
  return configOptionOf(options, 'model')
}

/** Thought-level probes between two catalog saves and picker refreshes. */
const LEVEL_PROBE_BATCH = 20

/** How long CLI model metadata stays fresh before another `devin models list` read. */
const MODEL_METADATA_TTL_MS = 6 * 60 * 60 * 1000
const DEFAULT_SUBAGENT_SESSION_TTL_MS = 45_000
const SWEEP_INTERVAL_MS = 15_000
const LOW_MEMORY_BYTES = 1.5 * 1024 * 1024 * 1024
const LOW_MEMORY_IDLE_TTL_MS = 60_000

/** The Devin runtime engine. */
export class DevinRuntime {
  private readonly conversations = new Map<string, Conversation>()
  private readonly proxySessions = new Map<string, { accountId: string; session: ProxySessionIdentity; lastUsed: number }>()
  private readonly fusionStates = new Map<string, ProxyFusionState>()
  private readonly sessionUsage = new Map<string, SessionUsage>()
  private readonly sessionLinks = new Map<string, SessionLinkRecord>()
  private sessionLinksLoaded = false
  private linksWrite: Promise<void> = Promise.resolve()
  private readonly slots = new Map<string, AccountSlot>()
  private readonly logins = new Map<string, LoginSession>()
  private readonly pool = new AccountPool()
  private readonly catalog = new DevinCatalog()
  readonly quota: DevinQuotaReader
  private readonly conversationLocks = new KeyedMutex()
  private layoutKey = ''
  private layoutError: string | undefined
  /** Set by {@link dispose}; a start that lands afterwards stops its own process. */
  private disposed = false
  private disposing: Promise<void> | undefined
  private sweeper: ReturnType<typeof setInterval> | undefined
  private overrides: LiveOverrides = {}
  private preflight: DevinPreflightReport | undefined
  private preflightTask: Promise<DevinPreflightReport> | undefined
  private accountsRefreshed = false
  private warming = false
  private warmingTask: Promise<void> | undefined
  private catalogWrite: Promise<void> = Promise.resolve()
  /** Running background thought-level probe. */
  private levelProbe: Promise<void> | undefined
  /** Whether another probe pass was requested while one was running. */
  private levelProbeQueued = false
  /** When `devin models list` last returned usable metadata. */
  private metadataLoadedAt = 0
  /** In-flight `devin models list` read. */
  private metadataTask: Promise<void> | undefined
  /** Per-model cache keepalive TTLs parsed from `GetCliModelConfigs`. */
  private readonly modelCacheTtls = new Map<string, number>()
  /** When `GetCliModelConfigs` last succeeded. */
  private modelConfigsLoadedAt = 0
  /** In-flight `GetCliModelConfigs` read. */
  private modelConfigsTask: Promise<void> | undefined
  private readonly host: RuntimeHost
  private readonly config: Config

  /**
   * @param host - runtime wiring.
   * @param config - validated configuration.
   */
  constructor(host: RuntimeHost, config: Config) {
    this.host = host
    this.config = config
    this.loadCatalog()
    this.syncAccounts()
    this.quota = new DevinQuotaReader({
      fetchProto: host.fetchProto,
      targets: () => this.quotaTargets(),
      enabled: () => this.config.quotaEnabled,
      refreshMs: () => this.quotaRefreshMs(),
      cliVersion: () => this.preflight?.shortVersion ?? '',
      platform: () => process.platform === 'win32' ? 'windows' : process.platform,
      log: message => this.host.log.info(message),
    })
    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS)
    this.sweeper.unref?.()
  }

  /** Absolute plugin home. */
  private home(): string {
    return pluginHome(this.config.home ?? '', this.host.env())
  }

  private currentBinarySignature(): string {
    const bin = this.preflight?.binary || this.host.command()
    return bin.length > 0 ? binarySignature(bin) : ''
  }

  private loadCatalog(): void {
    try {
      this.catalog.restore(JSON.parse(readFileSync(join(this.home(), CATALOG_FILE), 'utf8')))
    } catch (_missing) {
      // No catalog yet: the first account warmup writes it.
    }
  }

  private saveCatalog(): void {
    const sig = this.currentBinarySignature()
    if (sig.length > 0) this.catalog.setBinarySignature(sig)
    this.catalog.markSignatureSaved()
    const snapshot = `${JSON.stringify(this.catalog.snapshot(), null, 2)}\n`
    const path = join(this.home(), CATALOG_FILE)
    this.catalogWrite = this.catalogWrite.then(async () => {
      mkdirSync(this.home(), { recursive: true })
      await writeFile(path, snapshot)
    }).catch((error: unknown) => {
      this.host.log.warn(`devin-acp: could not store the model catalog: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  private ensureSessionLinksLoaded(): void {
    if (this.sessionLinksLoaded) return
    this.sessionLinksLoaded = true
    try {
      const parsed = JSON.parse(readFileSync(join(this.home(), SESSION_LINKS_FILE), 'utf8')) as unknown
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [dshSessionId, raw] of Object.entries(parsed as Record<string, unknown>)) {
        if (dshSessionId.length === 0 || raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
        const rec = raw as { refs?: unknown; model?: unknown; mode?: unknown; updatedAt?: unknown }
        if (!Array.isArray(rec.refs)) continue
        const refs: SessionLinkRef[] = []
        for (const item of rec.refs) {
          if (item === null || typeof item !== 'object') continue
          const accountId = (item as { accountId?: unknown }).accountId
          const devinSessionId = (item as { devinSessionId?: unknown }).devinSessionId
          if (typeof accountId === 'string' && accountId.length > 0 && typeof devinSessionId === 'string' && devinSessionId.length > 0) {
            if (!refs.some(r => r.accountId === accountId && r.devinSessionId === devinSessionId)) {
              refs.push({ accountId, devinSessionId })
            }
          }
        }
        if (refs.length === 0) continue
        this.sessionLinks.set(dshSessionId, {
          refs,
          ...(typeof rec.model === 'string' && rec.model.length > 0 ? { model: rec.model } : {}),
          ...(typeof rec.mode === 'string' && rec.mode.length > 0 ? { mode: rec.mode } : {}),
          updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
        })
      }
    } catch (_missing) {
      // No session links file yet: the first turn or discovery pass creates it.
    }
  }

  private saveSessionLinks(): void {
    while (this.sessionLinks.size > MAX_PERSISTED_SESSION_LINKS) {
      const oldest = this.sessionLinks.keys().next().value
      if (oldest === undefined) break
      this.sessionLinks.delete(oldest)
    }
    const payload = `${JSON.stringify(Object.fromEntries(this.sessionLinks.entries()), null, 2)}\n`
    const path = join(this.home(), SESSION_LINKS_FILE)
    this.linksWrite = this.linksWrite.then(async () => {
      mkdirSync(this.home(), { recursive: true })
      await writeFile(path, payload)
    }).catch((error: unknown) => {
      this.host.log.warn(`devin-acp: could not store session links: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  private recordSessionLink(
    dshSessionId: string | undefined,
    accountId: string,
    devinSessionId: string | undefined,
    model?: string,
    mode?: string,
  ): boolean {
    if (typeof dshSessionId !== 'string' || dshSessionId.length === 0) return false
    if (typeof devinSessionId !== 'string' || devinSessionId.length === 0) return false
    this.ensureSessionLinksLoaded()
    const existing = this.sessionLinks.get(dshSessionId)
    const already = existing?.refs.some(ref => ref.accountId === accountId && ref.devinSessionId === devinSessionId) === true
    if (already && (model === undefined || existing?.model === model) && (mode === undefined || existing?.mode === mode)) {
      return false
    }
    const refs = existing !== undefined
      ? (already ? existing.refs : [...existing.refs, { accountId, devinSessionId }])
      : [{ accountId, devinSessionId }]
    this.sessionLinks.delete(dshSessionId)
    this.sessionLinks.set(dshSessionId, {
      refs,
      ...(model !== undefined ? { model } : existing?.model !== undefined ? { model: existing.model } : {}),
      ...(mode !== undefined ? { mode } : existing?.mode !== undefined ? { mode: existing.mode } : {}),
      updatedAt: new Date().toISOString(),
    })
    this.saveSessionLinks()
    return true
  }

  /**
   * Seed live values (for example a boot migration) without notifying observers.
   * @param patch - initial overrides.
   */
  seed(patch: LiveOverrides): void {
    this.overrides = { ...this.overrides, ...patch }
    this.syncAccounts()
  }

  // ── Live settings ──────────────────────────────────────────────────────────

  /** @returns the configured alias or `'Devin'`. */
  displayName(): string {
    const alias = this.overrides.displayName !== undefined ? this.overrides.displayName : current(this.config.displayName)
    return (alias && alias.trim().length > 0) ? alias.trim() : 'Devin'
  }

  /** @returns the active model alias dictionary. */
  modelDisplayNamesMap(): Record<string, string> {
    return this.overrides.modelDisplayNames ?? current(this.config.modelDisplayNames) ?? {}
  }

  /**
   * @param id - canonical model id.
   * @param fallback - default display name.
   * @returns the display name shown in the picker.
   */
  modelDisplayName(id: string, fallback: string): string {
    const names = this.modelDisplayNamesMap()
    const model = this.catalog.find(id)
    for (const key of model === undefined ? [id] : [model.id, model.value]) {
      const alias = names[key]
      if (typeof alias === 'string' && alias.trim().length > 0) return alias.trim()
    }
    return fallback
  }

  /**
   * The alias dictionary keyed by route id; an alias stored under an option
   * value moves to its route id unless the route id carries its own.
   * @returns aliases keyed the way the picker lists models.
   */
  private routedDisplayNames(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(this.modelDisplayNamesMap())) {
      const id = this.catalog.routeIdOf(key)
      if (key === id || !Object.prototype.hasOwnProperty.call(out, id)) out[id] = value
    }
    return out
  }

  /**
   * A stored model list keyed by route id, deduplicated in order.
   * @param list - stored entries (route ids or option values).
   * @returns the entries the picker can match against its rows.
   */
  private routedList(list: readonly string[]): string[] {
    return [...new Set(list.map(id => this.catalog.routeIdOf(id)))]
  }

  /** @returns configured token count or `0` (automatic). */
  configuredContextWindow(): number {
    return this.overrides.contextWindow ?? current(this.config.contextWindow) ?? 0
  }

  /** @returns normalized custom proxy-Fusion presets. */
  fusionPresetsList(): FusionPreset[] {
    return normalizeFusionPresets(this.overrides.fusionPresets ?? current(this.config.fusionPresets) ?? [])
  }

  /** @returns normalized custom presets ready for settings persistence. */
  storedFusionPresets(): FusionPreset[] {
    return this.fusionPresetsList()
  }

  private findFusionPreset(id: string): FusionPreset | undefined {
    return this.fusionPresetsList().find(preset => preset.id === id)
  }

  private customFusionModelOf(preset: FusionPreset): DevinModel {
    const lead = this.catalog.find(preset.leadModel)
    const leadEffort = asEffort(preset.leadEffort)
    const efforts = lead !== undefined ? [...lead.efforts] : []
    const defaultEffort = leadEffort ?? lead?.defaultEffort
    const sidekick = this.catalog.find(preset.sidekickModel)
    return {
      id: preset.id,
      value: preset.id,
      name: preset.name,
      family: 'fusion',
      tier: 'flagship',
      summary: `Proxy Fusion · ${lead?.name ?? preset.leadModel} + ${sidekick?.name ?? preset.sidekickModel}`,
      contextWindow: lead?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      ...lead?.maxOutputTokens !== undefined ? { maxOutputTokens: lead.maxOutputTokens } : {},
      supportsImages: lead?.supportsImages ?? true,
      efforts,
      defaultEffort,
    }
  }

  private customFusionModels(): DevinModel[] {
    if (this.engineMode() !== 'proxy') return []
    const hasSignedInEnabled = this.pool.list().some(layout => layout.enabled && existsSync(layout.credentialsPath))
    if (!hasSignedInEnabled) return []
    return this.fusionPresetsList()
      .filter(preset => preset.enabled)
      .map(preset => this.customFusionModelOf(preset))
  }

  /**
   * @param model - canonical model id.
   * @returns context window in tokens.
   */
  contextWindowFor(model?: string): number {
    const declared = this.configuredContextWindow()
    if (declared > 0) return declared
    return (model !== undefined ? this.findModel(model)?.contextWindow : undefined) ?? DEFAULT_CONTEXT_WINDOW
  }

  /** @returns the active mode selector. */
  defaultMode(): ModeSelector {
    return this.overrides.defaultMode ?? current(this.config.defaultMode) ?? 'auto'
  }

  /** @returns the inference path. `native` until a settings change selects `proxy`. */
  engineMode(): EngineMode {
    const raw: unknown = this.overrides.engineMode ?? current(this.config.engineMode)
    if (raw === 'bridge') return 'proxy'
    return asEngineMode(raw) ?? 'native'
  }

  /** @returns the active permission policy. */
  permissionPolicy(): PermissionPolicy {
    return this.overrides.permissionPolicy ?? current(this.config.permissionPolicy) ?? 'ask-dsh'
  }

  /** @returns the provider allowlist (`[]` offers every model). */
  visibleModelsList(): string[] {
    return this.overrides.visibleModels ?? current(this.config.visibleModels) ?? []
  }

  /** @returns the declared account profiles. */
  accountProfiles(): AccountProfile[] {
    return this.overrides.accounts ?? current(this.config.accounts) ?? []
  }

  /** @returns the stored form of every account, with pool-assigned ids. */
  storedAccounts(): AccountProfile[] {
    return this.pool.list().map(accountProfileOf)
  }

  /** Quota cache TTL in milliseconds. */
  quotaRefreshMs(): number {
    return this.overrides.quotaRefreshMs ?? current(this.config.quotaRefreshMs)
  }

  /**
   * Latest quota state of one account without triggering a fetch.
   * @param accountId - account to report; undefined resolves the default target.
   * @returns the cached quota status.
   */
  quotaStatus(accountId?: string): DevinQuotaStatus {
    return this.quota.current(accountId)
  }

  /** Signed-in accounts the quota reader may query, in configured order. */
  private quotaTargets(): QuotaTarget[] {
    return this.pool.list()
      .filter(layout => layout.enabled)
      .map((layout) => {
        const credential = this.slots.get(layout.id)?.credential
        return credential === undefined ? undefined : { accountId: layout.id, apiKey: credential.apiKey, apiServerUrl: credential.apiServerUrl }
      })
      .filter((target): target is QuotaTarget => target !== undefined)
  }

  /**
   * Whether a stored model list names one model, under its route id or under
   * its option value (lists stored before route ids dropped the default level).
   * @param list - stored entries.
   * @param value - option value.
   * @returns whether an entry matches.
   */
  private listed(list: readonly string[], value: string): boolean {
    const keys = [value, this.catalog.routeIdOf(value)].map(key => key.toLowerCase())
    return list.some(entry => keys.includes(entry.toLowerCase()))
  }

  /**
   * @param value - option value.
   * @returns whether the model passes the provider allowlist.
   */
  private providerAllows(value: string): boolean {
    if (this.findFusionPreset(value) !== undefined) return true
    const allow = this.visibleModelsList()
    return allow.length === 0 || this.listed(allow, value)
  }

  /** @returns whether any account has reported its live model catalog. */
  get discoveredModels(): boolean {
    return this.catalog.discovered
  }

  /** @returns the catalog of every configured account. */
  private allModels(): DevinModel[] {
    return this.catalog.list(this.pool.list().map(layout => layout.id))
  }

  /** @returns models offered in the picker: catalog entries plus enabled custom proxy-Fusion presets. */
  listModels(): DevinModel[] {
    const catalogModels = this.allModels().filter(model => this.providerAllows(model.value)
      && this.pool.list().some(layout => layout.enabled && this.eligible(layout, model.value) && this.catalog.valuesOf(layout.id)?.includes(model.value) === true))
    return [...catalogModels, ...this.customFusionModels()]
  }

  /**
   * @param model - picker model id.
   * @returns the value `session/set_config_option` accepts, or the custom preset id unchanged.
   */
  resolveModel(model: string): string {
    if (this.findFusionPreset(model) !== undefined) return model
    return this.catalog.resolve(model)
  }

  /**
   * @param id - route id, option value, or custom Fusion preset id.
   * @returns the catalog or custom Fusion model, or undefined.
   */
  findModel(id: string): DevinModel | undefined {
    const catalogEntry = this.catalog.find(id)
    if (catalogEntry !== undefined) return catalogEntry
    const preset = this.findFusionPreset(id)
    return preset === undefined ? undefined : this.customFusionModelOf(preset)
  }

  /**
   * Apply live configuration overrides from the Web Settings card or model menu.
   * @param patch - updated fields.
   * @returns the updated status snapshot.
   */
  configure(patch: LiveOverrides): DevinStatus {
    const next: LiveOverrides = { ...patch }
    if (next.displayName !== undefined) next.displayName = next.displayName.trim()
    if (next.modelDisplayNames !== undefined) {
      next.modelDisplayNames = Object.fromEntries(Object.entries(next.modelDisplayNames)
        .filter(([, value]) => typeof value === 'string' && value.trim().length > 0)
        .map(([key, value]) => [key, value.trim()]))
    }
    if (next.visibleModels !== undefined) next.visibleModels = cleanModelList(next.visibleModels)
    if (next.fusionPresets !== undefined) next.fusionPresets = normalizeFusionPresets(next.fusionPresets)
    if (next.accounts !== undefined) {
      // Resolve through the layouts first so a malformed list fails before it is adopted.
      next.accounts = buildLayouts({ home: this.config.home ?? '', accounts: next.accounts, env: this.host.env() }).map(accountProfileOf)
    }
    this.overrides = { ...this.overrides, ...next }
    if (next.accounts !== undefined) {
      this.syncAccounts()
      void this.refreshAccounts()
    }
    const modelsAffected = ['displayName', 'modelDisplayNames', 'contextWindow', 'visibleModels', 'accounts', 'engineMode', 'fusionPresets'].some(key => key in next)
    if (modelsAffected && !this.disposed) this.host.onModelsChanged()
    return this.status()
  }

  // ── Accounts ───────────────────────────────────────────────────────────────

  /** Rebuild layouts and slots from the declared profiles. */
  private syncAccounts(): void {
    const profiles = this.accountProfiles()
    const key = JSON.stringify([this.config.home ?? '', profiles])
    if (key === this.layoutKey) return
    let layouts: AccountLayout[]
    try {
      layouts = buildLayouts({ home: this.config.home ?? '', accounts: profiles, env: this.host.env() })
      this.layoutError = undefined
    } catch (error) {
      this.layoutError = error instanceof Error ? error.message : String(error)
      this.host.log.warn(this.layoutError)
      return
    }
    this.layoutKey = key
    this.pool.sync(layouts)
    const ids = layouts.map(layout => layout.id)
    for (const [id, slot] of [...this.slots]) {
      if (!ids.includes(id)) {
        this.stopSlot(slot, 'account removed')
        this.slots.delete(id)
        this.cancelLogin(id)
      }
    }
    for (const layout of layouts) {
      const slot = this.slots.get(layout.id)
      if (slot === undefined) {
        this.slots.set(layout.id, {
          layout, proc: undefined, starting: undefined, state: 'idle', error: undefined,
          credential: undefined, meta: undefined, idleSince: undefined, probing: 0,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        })
      } else {
        if (slot.layout.credentialsPath !== layout.credentialsPath) this.stopSlot(slot, 'credential path changed')
        slot.layout = layout
      }
    }
    if (this.catalog.retain(ids)) this.saveCatalog()
  }

  /**
   * Re-read every account's credential file and metadata.
   * @returns resolves when every account was read.
   */
  async refreshAccounts(): Promise<void> {
    await Promise.all([...this.slots.values()].map(async (slot) => {
      const [credential, meta] = await Promise.all([readCredential(slot.layout.credentialsPath), readAccountMeta(slot.layout)])
      if (credential?.apiKey !== slot.credential?.apiKey && slot.proc !== undefined) this.stopSlot(slot, 'credential changed')
      slot.credential = credential
      slot.meta = meta
    }))
    this.accountsRefreshed = true
  }

  /**
   * @param id - account id.
   * @returns the slot.
   * @throws when the account is not configured.
   */
  private slotOf(id: string): AccountSlot {
    const slot = this.slots.get(id)
    if (slot === undefined) throw new Error(`devin-acp: account "${id}" is not configured`)
    return slot
  }

  private liveSessionsOf(accountId: string): number {
    let count = 0
    for (const conv of this.conversations.values()) {
      if (conv.accountId === accountId && conv.sessionId !== undefined) count++
    }
    return count
  }

  /**
   * Whether one account may serve a model right now (credential present,
   * model inside its allowlist and its reported catalog).
   */
  private eligible(layout: AccountLayout, value: string): boolean {
    if (!existsSync(layout.credentialsPath)) return false
    if (layout.visibleModels.length > 0 && !this.listed(layout.visibleModels, value)) return false
    const offered = this.catalog.valuesOf(layout.id)
    return offered === undefined || offered.includes(value)
  }

  private stopSlot(slot: AccountSlot, reason: string): void {
    const proc = slot.proc
    slot.proc = undefined
    slot.state = 'idle'
    slot.idleSince = undefined
    for (const conv of this.conversations.values()) {
      if (conv.accountId === slot.layout.id) this.resetConversation(conv)
    }
    if (proc !== undefined) {
      this.host.log.info(`devin-acp: stopping account ${slot.layout.id} process (${reason})`)
      void proc.stop().catch(() => undefined)
    }
  }

  private resetConversation(conv: Conversation): void {
    const restarted = new LlmError(labeled('TRANSPORT', 'devin acp 账号进程已重启'), 'TRANSPORT')
    if (conv.turn !== undefined && !conv.turn.isFinished) conv.turn.fail(restarted)
    const { proc, sessionId } = conv
    conv.proc = undefined
    conv.sessionId = undefined
    conv.knownKeys = []
    conv.systemDigest = undefined
    conv.model = undefined
    conv.mode = undefined
    conv.availableModes = undefined
    conv.thought = undefined
    if (proc?.alive && sessionId !== undefined) void proc.closeSession(sessionId)
  }

  /**
   * The authenticated `devin acp` process of one account, started on demand.
   * Concurrency-safe: parallel callers await the same startup.
   */
  private async processFor(slot: AccountSlot): Promise<AcpProcess> {
    if (slot.proc?.alive) return slot.proc
    if (slot.starting !== undefined) return slot.starting
    const start = async (): Promise<AcpProcess> => {
      const credential = await readCredential(slot.layout.credentialsPath)
      slot.credential = credential
      if (credential === undefined) {
        throw new LlmError(labeled('AUTH', `Devin 账号「${this.labelOf(slot)}」尚未登录`), 'AUTH')
      }
      const proc = await this.startProcess(slot.layout, credential)
      if (this.disposed || this.slots.get(slot.layout.id) !== slot) {
        await proc.stop().catch(() => undefined)
        throw new LlmError('Devin provider was disposed during startup', 'TRANSPORT')
      }
      proc.onExit(() => {
        if (slot.proc !== proc) return
        slot.proc = undefined
        slot.state = 'idle'
        for (const conv of this.conversations.values()) {
          if (conv.proc === proc) this.resetConversation(conv)
        }
      })
      slot.proc = proc
      slot.state = 'ready'
      slot.error = undefined
      return proc
    }
    slot.state = 'starting'
    slot.starting = start().catch((error: unknown) => {
      const failure = classifyError(error)
      slot.state = 'error'
      slot.error = failure.message
      throw new LlmError(failure.message, failure.code, failure)
    }).finally(() => { slot.starting = undefined })
    return slot.starting
  }

  /** Spawn, initialize, and authenticate one ACP process inside the account's sandbox. */
  private async startProcess(layout: AccountLayout, credential: DevinCredential): Promise<AcpProcess> {
    const command = this.preflight?.binary || this.host.command()
    await ensureSandbox(layout)
    const proc = new AcpProcess({
      argv: [command || 'devin', 'acp', '--process-model', 'in-process'],
      cwd: this.host.cwd(),
      env: accountHelperEnv(layout, this.host.env()),
      spawn: this.host.spawn,
      clientName: 'pi-coding-agent',
      clientVersion: '0.3.0',
      redactSecrets: (message) => message.replaceAll(credential.apiKey, '[redacted]'),
      log: message => this.host.log.info(message),
    })
    try {
      await proc.start(current(this.config.handshakeTimeoutMs) as number)
      try {
        await proc.authenticate(credential.apiKey, credential.apiServerUrl, AUTHENTICATE_TIMEOUT_MS)
      } catch (error) {
        const { code } = classifyError(error)
        throw new LlmError(labeled(code, code === 'AUTH' ? 'Devin 账号认证失败：请重新登录或更换 API Key' : 'Devin ACP 认证未完成，请检查连接后重试'), code)
      }
    } catch (error) {
      await proc.stop().catch(() => undefined)
      throw error
    }
    return proc
  }

  private labelOf(slot: AccountSlot): string {
    if (slot.layout.label.length > 0) return slot.layout.label
    if (slot.layout.system) return '本机'
    return slot.meta?.identity ?? slot.layout.id
  }

  private observeAccountCatalog(
    accountId: string,
    options: readonly AcpConfigOption[] | undefined,
    includeLevels: boolean,
    notify: boolean,
  ): boolean {
    const sig = this.currentBinarySignature()
    if (sig.length > 0) this.catalog.setBinarySignature(sig)
    const needsSigSave = sig.length > 0 && !this.catalog.hasFreshSignature(sig)
    const inventoryChanged = this.catalog.observe(accountId, modelOptionOf(options))
    const levelsChanged = includeLevels && this.catalog.observeLevels(options)
    if (inventoryChanged || levelsChanged) {
      this.saveCatalog()
      if (notify && !this.disposed) this.host.onModelsChanged()
    } else if (needsSigSave && (this.catalog.valuesOf(accountId)?.length ?? 0) > 0) {
      this.saveCatalog()
    }
    return inventoryChanged || levelsChanged
  }

  /**
   * Open a throwaway session to read an account's model inventory, then close
   * and delete it so it never appears in the Devin session history.
   */
  private async probeCatalog(accountId: string, proc: AcpProcess): Promise<number> {
    const cwd = join(this.home(), 'probe')
    mkdirSync(cwd, { recursive: true })
    const result = await proc.newSession({ cwd, mcpServers: [] }, { onUpdate: () => undefined }, current(this.config.sessionSetupTimeoutMs) as number)
    try {
      const option = modelOptionOf(result.configOptions)
      this.observeAccountCatalog(accountId, result.configOptions, true, true)
      return option?.options?.length ?? 0
    } finally {
      await proc.closeSession(result.sessionId)
      await proc.deleteSession(result.sessionId)
    }
  }

  /**
   * Authenticate one account and refresh its model inventory.
   * @param accountId - account id.
   * @returns the number of models it reported.
   */
  async discover(accountId: string): Promise<number> {
    const slot = this.slotOf(accountId)
    try {
      const proc = await this.processFor(slot)
      const count = await this.probeCatalog(accountId, proc)
      this.pool.clear(accountId)
      this.scheduleLevelProbe()
      return count
    } catch (error) {
      const failure = classifyError(error)
      slot.state = 'error'
      slot.error = failure.message
      if (failure.code === 'AUTH') this.pool.exhaust(accountId, Date.now() + AUTH_COOLDOWN_MS, failure.message)
      throw new LlmError(failure.message, failure.code)
    }
  }

  /**
   * Start a background pass over the models whose thought levels no response
   * has described yet; a request made while a pass runs queues one more pass.
   */
  private scheduleLevelProbe(): void {
    if (this.disposed) return
    if (this.levelProbe !== undefined) {
      this.levelProbeQueued = true
      return
    }
    this.levelProbe = this.probeLevels()
      .catch((error: unknown) => {
        if (!this.disposed) this.host.log.warn(`devin-acp: thought-level probe stopped: ${classifyError(error).message}`)
      })
      .finally(() => {
        this.levelProbe = undefined
        if (this.levelProbeQueued && !this.disposed) {
          this.levelProbeQueued = false
          this.scheduleLevelProbe()
        }
      })
  }

  /**
   * Wait for the background thought-level probe, including a queued pass.
   * @returns resolves once no pass is running.
   */
  async thoughtLevelsSettled(): Promise<void> {
    while (this.levelProbe !== undefined) await this.levelProbe
  }

  /**
   * Select every model without recorded thought levels once, on a deleted
   * probe session of an account that offers it, and record the levels the
   * agent reports. Visible models go first so the composer's effort selector
   * fills in before the rest of the catalog; progress is saved in batches, so
   * an interrupted pass resumes where it stopped.
   */
  private async probeLevels(): Promise<void> {
    const pending = this.allModels().filter(model => !this.catalog.hasLevels(model.value))
    pending.sort((left, right) => Number(this.providerAllows(right.value)) - Number(this.providerAllows(left.value)))
    for (const slot of [...this.slots.values()]) {
      const offered = this.catalog.valuesOf(slot.layout.id) ?? []
      const values = pending.map(model => model.value).filter(value => offered.includes(value) && !this.catalog.hasLevels(value))
      if (this.disposed) return
      if (values.length === 0 || !slot.layout.enabled || slot.credential === undefined) continue
      try {
        await this.probeLevelsOn(slot, values)
      } catch (error) {
        // One account failing leaves its models to the next account that offers them.
        if (!this.disposed) this.host.log.warn(`devin-acp: account ${slot.layout.id} thought-level probe failed: ${classifyError(error).message}`)
      }
    }
  }

  /** Probe the given models on one account's process. */
  private async probeLevelsOn(slot: AccountSlot, values: readonly string[]): Promise<void> {
    const proc = await this.processFor(slot)
    slot.probing += 1
    let unsaved = 0
    const flush = (): void => {
      if (unsaved === 0) return
      unsaved = 0
      this.saveCatalog()
      if (!this.disposed) this.host.onModelsChanged()
    }
    try {
      const cwd = join(this.home(), 'probe')
      mkdirSync(cwd, { recursive: true })
      const session = await proc.newSession({ cwd, mcpServers: [] }, { onUpdate: () => undefined }, current(this.config.sessionSetupTimeoutMs) as number)
      try {
        if (this.catalog.observeLevels(session.configOptions)) unsaved += 1
        for (const value of values) {
          if (this.disposed || !proc.alive) break
          if (this.catalog.hasLevels(value)) continue
          try {
            if (this.catalog.observeLevels(await proc.setConfigOption(session.sessionId, 'model', value))) unsaved += 1
          } catch (error) {
            if (!proc.alive) throw error
            this.host.log.warn(`devin-acp: thought levels of ${value} unavailable: ${classifyError(error).message}`)
          }
          if (unsaved >= LEVEL_PROBE_BATCH) flush()
        }
      } finally {
        await proc.closeSession(session.sessionId)
        await proc.deleteSession(session.sessionId)
      }
    } finally {
      slot.probing -= 1
      flush()
    }
  }

  /**
   * Probe the local `devin` CLI binary and version.
   * @returns the updated status.
   */
  async refreshPreflight(): Promise<DevinStatus> {
    if (this.preflightTask === undefined) {
      this.preflightTask = runDevinPreflight(this.host.command(), this.host.runCommand, this.host.env())
        .finally(() => { this.preflightTask = undefined })
    }
    this.preflight = await this.preflightTask
    if (!this.accountsRefreshed) await this.refreshAccounts()
    return this.status()
  }

  /**
   * Refresh context windows, output budgets, and cost labels from
   * `devin models list --format json`. The ACP option list carries ids only,
   * so without this read every model keeps the 200k fallback and DSH compacts
   * a 1M model at 160k. A failed read keeps the persisted catalog.
   * @param force - ignore the freshness window.
   */
  async refreshModelMetadata(force = false): Promise<void> {
    if (!force && this.metadataLoadedAt > 0 && Date.now() - this.metadataLoadedAt < MODEL_METADATA_TTL_MS) return
    if (this.metadataTask !== undefined) return this.metadataTask
    this.metadataTask = (async () => {
      const binary = this.preflight?.binary || this.host.command()
      if (binary.length === 0 || this.host.runCommand === undefined) return
      const metadata = await readModelMetadata(binary, this.host.runCommand, this.host.env())
      if (metadata === undefined || this.disposed) return
      this.metadataLoadedAt = Date.now()
      if (this.catalog.observeMetadata(metadata)) {
        this.saveCatalog()
        this.host.onModelsChanged()
      }
    })().finally(() => { this.metadataTask = undefined })
    await this.metadataTask
  }

  /**
   * Fetch per-model prompt-cache keepalive intervals from `GetCliModelConfigs`.
   * Non-fatal: falls back cleanly to default 5m / 1h cache windows on failure.
   * @param force - ignore the 6h freshness window.
   */
  async refreshModelCacheTtls(force = false): Promise<void> {
    if (this.host.fetchProto === undefined) return
    if (!force && this.modelConfigsLoadedAt > 0 && Date.now() - this.modelConfigsLoadedAt < MODEL_METADATA_TTL_MS) return
    if (this.modelConfigsTask !== undefined) return this.modelConfigsTask
    const fetchProto = this.host.fetchProto
    this.modelConfigsTask = (async () => {
      const target = this.quotaTargets()[0]
      if (target === undefined) return
      const endpoint = (target.apiServerUrl ?? '').trim().replace(/\/+$/, '') || DEFAULT_QUOTA_ENDPOINT
      const ver = this.preflight?.shortVersion
      const version = ver !== undefined && ver !== 'unknown' ? ver : ''
      const platform = process.platform === 'win32' ? 'windows' : process.platform
      try {
        const response = await fetchProto(`${endpoint}${CLI_MODEL_CONFIGS_PATH}`, {
          headers: {
            'content-type': 'application/proto',
            'connect-protocol-version': '1',
            authorization: `Basic ${target.apiKey}-${target.apiKey}`,
          },
          body: encodeModelConfigsRequest(target.apiKey, version, platform),
          signal: AbortSignal.timeout(15_000),
        })
        if (response.status !== 200 || response.body === undefined || response.body.length === 0 || this.disposed) return
        const parsed = parseCliModelCacheTtls(response.body)
        this.modelConfigsLoadedAt = Date.now()
        this.modelCacheTtls.clear()
        for (const [key, ttlMs] of Object.entries(parsed)) {
          this.modelCacheTtls.set(key, ttlMs)
        }
      } catch (error) {
        if (!this.disposed) {
          this.host.log.warn(`devin-acp: GetCliModelConfigs failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })().finally(() => { this.modelConfigsTask = undefined })
    await this.modelConfigsTask
  }

  /**
   * Refresh CLI preflight, every account's credential, and the model catalog
   * of every signed-in account (or one account). Failures stay non-fatal and
   * surface on the account rows.
   * @param accountId - optional single account.
   */
  async warmup(accountId?: string): Promise<void> {
    await this.runWarmup(accountId, false)
  }

  /**
   * Startup warmup: reuse the persisted `catalog.json` for accounts already
   * covered under an unchanged CLI binary signature instead of spawning
   * discovery ACP processes on boot.
   */
  async warmupOnBoot(): Promise<void> {
    await this.runWarmup(undefined, true)
  }

  private runWarmup(accountId: string | undefined, skipCached: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const task = (async () => {
      this.warming = true
      try {
        await this.refreshPreflight()
        if (this.disposed) return
        await this.refreshModelMetadata()
        if (this.disposed) return
        await this.refreshAccounts()
        if (this.disposed) return
        await this.refreshModelCacheTtls()
        if (this.disposed || (this.preflight !== undefined && !this.preflight.cliFound)) return
        const targets = [...this.slots.values()].filter(slot =>
          (accountId === undefined ? slot.layout.enabled : slot.layout.id === accountId) && slot.credential !== undefined)
        const sig = this.currentBinarySignature()
        const canUseCache = skipCached && this.catalog.hasFreshSignature(sig)
        const toDiscover = canUseCache
          ? targets.filter(slot => (this.catalog.valuesOf(slot.layout.id)?.length ?? 0) === 0)
          : targets
        if (toDiscover.length === 0 && targets.length > 0) {
          this.catalog.setBinarySignature(sig)
          if (!this.disposed) this.host.onModelsChanged()
          this.host.log.info(`devin-acp: loaded cached catalog for ${targets.length} account(s) (skipped warmup probe)`)
        } else {
          const results = await Promise.allSettled(toDiscover.map(slot => this.discover(slot.layout.id)))
          for (const [index, result] of results.entries()) {
            if (result.status === 'rejected') {
              this.host.log.warn(`devin-acp: account ${toDiscover[index]?.layout.id ?? '?'} warmup failed: ${classifyError(result.reason).message}`)
            }
          }
        }
        if (this.config.quotaEnabled && !this.disposed) {
          await Promise.allSettled((accountId === undefined ? this.quotaTargets() : this.quotaTargets().filter(target => target.accountId === accountId))
            .map(target => this.quota.read(target.accountId, true)))
        }
      } finally {
        this.warming = false
      }
    })().finally(() => {
      if (this.warmingTask === task) this.warmingTask = undefined
    })
    this.warmingTask = task
    return task
  }

  // ── Sign-in ────────────────────────────────────────────────────────────────

  private binary(): string {
    const binary = this.preflight?.binary || this.host.command()
    if (binary.length === 0) throw new LlmError(labeled('CLI_NOT_FOUND', '未找到 devin CLI'), 'CLI_NOT_FOUND')
    return binary
  }

  private sandboxSlot(accountId: string): AccountSlot {
    const slot = this.slotOf(accountId)
    if (slot.layout.system) throw new Error('本机账号使用这台机器的 Devin 登录：请在终端运行 `devin auth login`')
    return slot
  }

  /**
   * Start a browser sign-in for a sandboxed account.
   * @param accountId - account id.
   * @returns the sign-in URL and a terminal fallback.
   */
  async beginLogin(accountId: string): Promise<LoginTicket> {
    const slot = this.sandboxSlot(accountId)
    if (this.host.spawnTerminal === undefined) throw new Error('当前环境不支持浏览器登录，请改用 API Key')
    if (this.preflight === undefined) await this.refreshPreflight()
    const binary = this.binary()
    await ensureSandbox(slot.layout)
    this.cancelLogin(accountId)
    const terminal = await this.host.spawnTerminal(loginArgv(binary), slot.layout.root as string, accountHelperEnv(slot.layout, this.host.env()))
    let text = ''
    terminal.output.on('data', (chunk: Buffer | string) => {
      text = `${text}${chunk.toString()}`.slice(-LOGIN_OUTPUT_LIMIT)
    })
    let exited = false
    void terminal.done.then(() => { exited = true }, () => { exited = true })
    const deadline = Date.now() + LOGIN_URL_TIMEOUT_MS
    let url = parseLoginUrl(text)
    while (url === undefined && !exited && Date.now() < deadline) {
      await delay(100)
      url = parseLoginUrl(text)
    }
    if (url === undefined) {
      await terminal.terminate().catch(() => undefined)
      throw new Error('devin auth login 未返回登录链接：请确认网络后重试，或改用 API Key 登录')
    }
    const session: LoginSession = { terminal }
    this.logins.set(accountId, session)
    const forget = (): void => { if (this.logins.get(accountId) === session) this.logins.delete(accountId) }
    void terminal.done.then(forget, forget)
    return { accountId, url, command: loginCommand(slot.layout, binary) }
  }

  /**
   * Finish a browser sign-in with the code the page displayed.
   * @param accountId - account id.
   * @param code - authorization code.
   * @returns whether the account now holds a credential.
   */
  async completeLogin(accountId: string, code: string): Promise<LoginResult> {
    const slot = this.sandboxSlot(accountId)
    const session = this.logins.get(accountId)
    if (session === undefined) return { success: false, identity: undefined, error: '没有进行中的登录，请重新点击「浏览器登录」', models: 0 }
    await session.terminal.write(`${code.trim()}\r`)
    const exited = session.terminal.done.catch((): { code: number | null } => ({ code: null }))
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), LOGIN_CODE_TIMEOUT_MS)
      timer.unref?.()
    })
    const outcome = await Promise.race([exited, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
    if (this.logins.get(accountId) === session) this.logins.delete(accountId)
    if (outcome === 'timeout') {
      await session.terminal.terminate().catch(() => undefined)
      return { success: false, identity: undefined, error: `授权码兑换超时（${String(LOGIN_CODE_TIMEOUT_MS / 1000)} 秒）`, models: 0 }
    }
    const credential = await readCredential(slot.layout.credentialsPath)
    if (outcome.code !== 0 || credential === undefined) {
      return { success: false, identity: undefined, error: '授权码兑换失败：链接可能已过期，请重新点击「浏览器登录」获取新链接', models: 0 }
    }
    const identity = await this.readIdentity(slot.layout)
    await writeAccountMeta(slot.layout, { source: 'login', ...identity !== undefined ? { identity } : {}, updatedAt: new Date().toISOString() })
    return this.adoptCredential(slot, identity)
  }

  /**
   * Abandon a pending browser sign-in.
   * @param accountId - account id.
   */
  cancelLogin(accountId: string): void {
    const session = this.logins.get(accountId)
    if (session === undefined) return
    this.logins.delete(accountId)
    void session.terminal.terminate().catch(() => undefined)
  }

  /**
   * Validate a pasted API key against `devin acp`, then store it as a sandboxed account's credential.
   * @param accountId - account id.
   * @param apiKey - pasted key.
   * @returns whether the key was accepted.
   */
  async setApiKey(accountId: string, apiKey: string): Promise<LoginResult> {
    const slot = this.sandboxSlot(accountId)
    const credential: DevinCredential = { apiKey: apiKey.trim(), apiServerUrl: undefined }
    if (this.preflight === undefined) await this.refreshPreflight()
    let proc: AcpProcess | undefined
    let models = 0
    try {
      proc = await this.startProcess(slot.layout, credential)
      models = await this.probeCatalog(accountId, proc)
    } catch (error) {
      return { success: false, identity: undefined, error: classifyError(error).message, models: 0 }
    } finally {
      await proc?.stop().catch(() => undefined)
    }
    await writeCredential(slot.layout, credential)
    await writeAccountMeta(slot.layout, { source: 'api-key', updatedAt: new Date().toISOString() })
    const result = await this.adoptCredential(slot, undefined)
    return { ...result, models: Math.max(result.models, models) }
  }

  /** Restart an account on its fresh credential and read its catalog. */
  private async adoptCredential(slot: AccountSlot, identity: string | undefined): Promise<LoginResult> {
    this.stopSlot(slot, 'new credential')
    this.pool.clear(slot.layout.id)
    await this.refreshAccounts()
    try {
      const models = await this.discover(slot.layout.id)
      return { success: true, identity, error: undefined, models }
    } catch (error) {
      return { success: false, identity, error: classifyError(error).message, models: 0 }
    }
  }

  /** Signed-in address of a sandboxed account through `devin auth status`. */
  private async readIdentity(layout: AccountLayout): Promise<string | undefined> {
    if (this.host.runCommand === undefined) return undefined
    try {
      const result = await this.host.runCommand([this.binary(), 'auth', 'status', '--process-model', 'in-process'], 15_000, accountHelperEnv(layout, this.host.env()))
      return identityFromAuthStatus(`${result.stdout}\n${result.stderr}`)
    } catch (_identityUnavailable) {
      // The address is cosmetic; the credential is what signs requests.
      return undefined
    }
  }

  // ── Status ─────────────────────────────────────────────────────────────────

  /**
   * Read the accumulated token usage of one DSH session.
   * @param sessionId - DSH session id.
   * @returns the usage snapshot, or undefined.
   */
  usage(sessionId: string): SessionUsage | undefined {
    return this.sessionUsage.get(sessionId)
  }

  /**
   * Read authoritative per-call inference and native tool telemetry for one DSH
   * session from Devin CLI's `sessions.db`, discovering pre-existing Devin
   * sessions from optional DSH step-window hints on first cold lookup.
   * @param sessionId - DSH session id.
   * @param hints - optional DSH step windows & reply snippets for historical matching.
   * @returns merged telemetry across every Devin session bound to `sessionId`, or null.
   */
  sessionTelemetry(sessionId: string, hints?: readonly StepWindowHint[]): DevinTurnTelemetry | null {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    this.syncAccounts()
    this.ensureSessionLinksLoaded()

    const liveConv = this.conversations.get(`main:${sessionId}`)
    if (liveConv?.accountId !== undefined && liveConv.sessionId !== undefined) {
      this.recordSessionLink(sessionId, liveConv.accountId, liveConv.sessionId, liveConv.model, liveConv.mode)
    }

    if (hints !== undefined && hints.length > 0) {
      const seenDbPaths = new Set<string>()
      for (const slot of this.slots.values()) {
        const dbPath = sessionDbPath(slot.layout.credentialsPath)
        if (seenDbPaths.has(dbPath)) continue
        seenDbPaths.add(dbPath)
        for (const devinSessionId of discoverHistoricalDevinSessions(dbPath, hints)) {
          this.recordSessionLink(sessionId, slot.layout.id, devinSessionId)
        }
      }
    }

    const link = this.sessionLinks.get(sessionId)
    if (link === undefined || link.refs.length === 0) return null

    const fallbackSlot = this.slots.values().next().value
    const items: DevinTurnTelemetry[] = []
    for (const ref of link.refs) {
      const slot = this.slots.get(ref.accountId) ?? fallbackSlot
      if (slot === undefined) continue
      const dbPath = sessionDbPath(slot.layout.credentialsPath)
      const telemetry = readDevinSessionTelemetry(dbPath, ref.devinSessionId, 0)
      if (telemetry !== undefined) items.push(telemetry)
    }
    const merged = mergeDevinTelemetry(items)
    if (merged !== null) {
      const prev = this.sessionUsage.get(sessionId)
      const lastRef = link.refs[link.refs.length - 1]
      const latest = merged.latestPrompt
      const contextTokens = latest === undefined
        ? prev?.contextTokens
        : latest.inputTokens + latest.cacheReadTokens + latest.cacheWriteTokens
      const billedTokens = merged.uncachedInputTokens + merged.cacheReadTokens + merged.cacheWriteTokens + merged.outputTokens
      this.sessionUsage.set(sessionId, {
        sessionId,
        model: prev?.model ?? link.model ?? '',
        mode: prev?.mode ?? link.mode ?? '',
        accountId: prev?.accountId ?? lastRef?.accountId ?? '',
        inputTokens: latest?.inputTokens ?? prev?.inputTokens ?? 0,
        outputTokens: latest?.outputTokens ?? prev?.outputTokens ?? 0,
        reasoningTokens: prev?.reasoningTokens ?? 0,
        cacheReadTokens: latest?.cacheReadTokens ?? prev?.cacheReadTokens ?? 0,
        totalTokens: contextTokens ?? prev?.totalTokens ?? 0,
        ...contextTokens === undefined ? {} : { contextTokens },
        billedTokens,
        internalCalls: merged.steps,
        turns: prev?.turns ?? Math.max(1, link.refs.length),
        updatedAt: prev?.updatedAt ?? (merged.lastCallAtMs !== undefined ? new Date(merged.lastCallAtMs).toISOString() : link.updatedAt),
      })
    }
    return merged
  }

  /**
   * Resolve the prompt-cache TTL window for one model.
   * @param model - model id or option value.
   * @param telemetry - optional session telemetry carrying `cacheCreation1hTokens`.
   * @returns cache TTL in ms and the source that selected it.
   */
  cacheTtlFor(model: string, telemetry?: DevinTurnTelemetry | null): { ttlMs: number; source: DevinCacheStatus['source'] } {
    if ((telemetry?.cacheCreation1hTokens ?? 0) > 0) {
      return { ttlMs: EXTENDED_1H_CACHE_TTL_MS, source: '1h-write' }
    }
    const candidates = [model, this.catalog.find(model)?.value, this.catalog.find(model)?.id]
      .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    for (const key of candidates) {
      const ttlMs = this.modelCacheTtls.get(key)
      if (ttlMs !== undefined && ttlMs > 0) return { ttlMs, source: 'server-config' }
    }
    return { ttlMs: DEFAULT_PROMPT_CACHE_TTL_MS, source: 'default' }
  }

  /**
   * Compute the prompt-cache expiry countdown snapshot for one session.
   * @param sessionId - DSH session id.
   * @param telemetry - optional resolved session telemetry.
   * @param session - optional resolved session usage snapshot.
   * @returns cache expiry status, or null when no turn has completed yet.
   */
  cacheStatus(
    sessionId: string,
    telemetry?: DevinTurnTelemetry | null,
    session?: SessionUsage | null,
  ): DevinCacheStatus | null {
    const resolvedSession = session === undefined ? (this.usage(sessionId) ?? null) : session
    const sessionMs = resolvedSession?.updatedAt ? Date.parse(resolvedSession.updatedAt) : NaN
    const dbMs = telemetry?.lastCallAtMs ?? 0
    const lastMs = resolvedSession?.mode === 'proxy'
      ? (Number.isFinite(sessionMs) && sessionMs > 0 ? sessionMs : dbMs)
      : Math.max(dbMs, Number.isFinite(sessionMs) && sessionMs > 0 ? sessionMs : 0)
    if (lastMs <= 0) return null
    const model = resolvedSession?.fusion?.leadModel ?? resolvedSession?.model ?? ''
    const { ttlMs, source } = this.cacheTtlFor(model, telemetry)
    return {
      expiresAt: new Date(lastMs + ttlMs).toISOString(),
      ttlMs,
      updatedAt: new Date(lastMs).toISOString(),
      source,
      model,
    }
  }

  /** @returns one row per configured account. */
  accounts(): AccountStatus[] {
    const now = Date.now()
    return this.pool.list().map((layout) => {
      const slot = this.slots.get(layout.id)
      const credential = slot?.credential
      const cooldown = this.pool.cooldown(layout.id, now)
      const source: AccountStatus['source'] = credential === undefined ? 'none' : (layout.system ? 'system' : slot?.meta?.source ?? 'login')
      return {
        id: layout.id,
        label: layout.label.length > 0 ? layout.label : (layout.system ? SYSTEM_ACCOUNT_LABEL : ''),
        system: layout.system,
        enabled: layout.enabled,
        signedIn: credential !== undefined,
        source,
        identity: slot?.meta?.identity,
        keyHint: credential !== undefined && source === 'api-key' ? keyHint(credential.apiKey) : undefined,
        state: slot?.proc?.alive ? 'ready' : slot?.state ?? 'idle',
        error: slot?.error,
        cooldown: cooldown === undefined ? undefined : { until: new Date(cooldown.until).toISOString(), reason: cooldown.reason },
        sessions: this.liveSessionsOf(layout.id),
        visibleModels: this.routedList(layout.visibleModels),
        priority: layout.priority,
        weight: layout.weight,
        availableModels: this.catalog.list([layout.id]).map(model => ({ id: model.id, name: this.modelDisplayName(model.id, model.name), efforts: [...model.efforts], enabled: true })),
        catalogUpdatedAt: this.catalog.updatedAt(layout.id),
        loginPending: this.logins.has(layout.id),
        usage: { ...slot?.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
      }
    })
  }

  /**
   * Heal a preflight that ran before the CLI existed. The first probe result is
   * kept for the process lifetime, so a host booted before `devin` was
   * installed would otherwise report `missing-cli` until a restart. Once the
   * executable it failed on appears, or the configured command starts naming a
   * different one, the next status poll re-probes and then re-runs warmup so
   * the account credentials and the model catalog follow.
   *
   * Nothing else re-probes, and the guard makes a still-missing CLI cost one
   * memoized resolver call per poll instead of a probe per poll.
   */
  private healMissingCli(): void {
    if (this.disposed || this.preflight === undefined) return
    if (this.preflight.cliFound || this.preflightTask !== undefined) return
    const resolved = this.host.command()
    if (resolved.length === 0) return
    if (resolved === this.preflight.binary && !existsSync(resolved)) return
    void this.refreshPreflight().then(() => {
      if (!this.disposed && this.preflight?.cliFound === true) return this.warmup()
      return undefined
    }, () => undefined)
  }

  /**
   * Aggregate status for settings, the composer pill, and diagnostics.
   * @returns the synchronous status snapshot.
   */
  status(): DevinStatus {
    this.healMissingCli()
    const allow = this.visibleModelsList()
    const availableModels: DevinStatusModel[] = this.allModels().map(model => ({
      id: model.id,
      name: this.modelDisplayName(model.id, model.name),
      rawName: model.name,
      family: model.family,
      tier: model.tier,
      summary: model.summary,
      contextWindow: this.contextWindowFor(model.id),
      supportsImages: model.supportsImages,
      efforts: [...model.efforts],
      enabled: this.providerAllows(model.value),
    }))
    const routable = new Set(this.listModels().map(model => model.id))
    const accounts = this.accounts()
    const signedIn = accounts.filter(row => row.signedIn && row.enabled)
    const cliFound = this.preflight?.cliFound ?? true
    const liveSessions = [...this.conversations.values()].filter(conv => conv.sessionId !== undefined).length
    let state: DevinStatus['state']
    let detail: string
    const engineMode = this.engineMode()
    if (!cliFound && engineMode !== 'proxy') {
      state = 'missing-cli'
      detail = labeled('CLI_NOT_FOUND', '未找到 devin CLI：请先安装官方 CLI')
    } else if (this.layoutError !== undefined) {
      state = 'error'
      detail = this.layoutError
    } else if (signedIn.length === 0) {
      state = 'signed-out'
      detail = accounts.length === 0 ? '尚未添加 Devin 账号' : '没有已登录的 Devin 账号'
    } else if (signedIn.some(row => row.state === 'ready')) {
      state = 'ready'
      detail = `${String(signedIn.filter(row => row.state === 'ready').length)} 个账号已连接`
    } else if (this.warming || signedIn.some(row => row.state === 'starting')) {
      state = 'starting'
      detail = '正在连接 Devin 账号'
    } else if (signedIn.every(row => row.state === 'error')) {
      state = 'error'
      detail = signedIn[0]?.error ?? '所有账号连接失败'
    } else {
      state = 'idle'
      detail = engineMode === 'proxy'
        ? `${String(signedIn.length)} 个账号可走反代`
        : `${String(signedIn.length)} 个账号待命`
    }
    const auth: DevinAuthStatus = {
      authenticated: signedIn.length > 0,
      method: signedIn.length === 0 ? 'none' : (signedIn.every(row => row.source === 'api-key') ? 'api-key' : 'oauth'),
      summary: signedIn.length === 0 ? 'Not logged in' : `${String(signedIn.length)} account(s)`,
      credentialsPath: '',
    }
    const customModels: DevinStatusModel[] = this.customFusionModels().map(model => ({
      id: model.id,
      name: this.modelDisplayName(model.id, model.name),
      rawName: model.name,
      family: model.family,
      tier: model.tier,
      summary: model.summary,
      contextWindow: this.contextWindowFor(model.id),
      supportsImages: model.supportsImages,
      efforts: [...model.efforts],
      enabled: true,
    }))
    const quota = this.quotaStatus()
    return {
      state,
      detail,
      ...(state === 'error' || state === 'missing-cli') ? { error: detail } : {},
      liveSessions,
      discoveredModels: this.catalog.discovered,
      provider: this.config.provider,
      displayName: this.displayName(),
      modelDisplayNames: this.routedDisplayNames(),
      cliFound,
      binary: this.preflight?.binary || this.host.command(),
      binarySource: this.preflight?.binarySource ?? 'configured',
      version: this.preflight?.version ?? 'unknown',
      shortVersion: this.preflight?.shortVersion ?? 'unknown',
      auth,
      engineMode,
      engineModes: ENGINE_MODES,
      defaultMode: this.defaultMode(),
      permissionPolicy: this.permissionPolicy(),
      contextWindow: this.contextWindowFor(),
      configuredContextWindow: this.configuredContextWindow(),
      visibleModels: this.routedList(allow),
      fusionPresets: this.fusionPresetsList(),
      models: [...availableModels.filter(model => routable.has(model.id)), ...customModels],
      availableModels,
      modes: MODE_SELECTORS,
      permissionPolicies: PERMISSION_POLICIES,
      accounts,
      terminalLogin: this.host.spawnTerminal !== undefined,
      quota,
      quotaState: quota.state,
      quotaRefreshMs: this.quotaRefreshMs(),
      ...(this.preflight?.checkedAt !== undefined ? { checkedAt: this.preflight.checkedAt } : {}),
    }
  }

  // ── Streaming ──────────────────────────────────────────────────────────────

  /**
   * Learn the context window the agent reports while a turn runs. CLI
   * metadata wins when it already described the model; this only repairs a
   * catalog that predates the metadata read (or an older persisted catalog).
   * @param conv - conversation whose session reported the window.
   * @param update - one ACP session update.
   */
  private observeWindow(conv: Conversation, update: AcpSessionUpdate): void {
    if (update.sessionUpdate !== 'usage_update') return
    const size = update.size
    const value = conv.model
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0 || value === undefined) return
    if (!this.catalog.observeWindow(value, size)) return
    this.saveCatalog()
    this.host.onModelsChanged()
  }

  /**
   * Answer one native `session/request_permission` callback. When the request
   * carried DSH runtime-context knobs, the Devin mode derived from the
   * composer's permission preset decides: plan allows reads only, accept-edits
   * allows reads and edits, smart and bypass allow everything (smart's own
   * fast-model judge runs inside the agent). A hand-built request without the
   * snapshot keeps the configured `permissionPolicy`.
   */
  private onPermission(request: AcpPermissionRequest, conv: Conversation): AcpPermissionOutcome {
    if (conv.dshControlled) return dshPermissionOutcome(request, conv.permissionMode ?? 'accept-edits')
    const policy = this.permissionPolicy()
    if (policy === 'auto-allow') return allowOutcome(request)
    // ask-dsh has no interactive channel on the model route yet, so it denies
    // like auto-deny: nothing runs unapproved behind the user's back.
    return denyOutcome(request)
  }

  private conversationKey(options: GenerateOptions): string {
    const purpose = options.purpose ?? 'main'
    return `${purpose}:${typeof options.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : digest(options.messages)}`
  }

  private recordSessionUsage(sessionId: string | undefined, accountId: string, model: string, mode: string, usage: TokenUsage): void {
    const slot = this.slots.get(accountId)
    const turnTotal = usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0))
    if (slot !== undefined) {
      slot.usage.inputTokens += usage.inputTokens ?? 0
      slot.usage.outputTokens += usage.outputTokens ?? 0
      slot.usage.totalTokens += turnTotal
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    const prev = this.sessionUsage.get(sessionId)
    const promptTokens = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    this.sessionUsage.set(sessionId, {
      sessionId,
      model,
      mode,
      accountId,
      inputTokens: (prev?.inputTokens ?? 0) + (usage.inputTokens ?? 0),
      outputTokens: (prev?.outputTokens ?? 0) + (usage.outputTokens ?? 0),
      reasoningTokens: (prev?.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0),
      cacheReadTokens: (prev?.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0),
      totalTokens: (prev?.totalTokens ?? 0) + turnTotal,
      ...promptTokens > 0 ? { contextTokens: promptTokens } : (prev?.contextTokens === undefined ? {} : { contextTokens: prev.contextTokens }),
      ...prev?.billedTokens === undefined ? {} : { billedTokens: prev.billedTokens },
      ...prev?.internalCalls === undefined ? {} : { internalCalls: prev.internalCalls },
      turns: (prev?.turns ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    })
  }

  private recordFusionUsage(
    sessionId: string | undefined,
    accountId: string,
    spec: ResolvedFusionSpec,
    role: 'lead' | 'sidekick',
    usage: TokenUsage | undefined,
    incrementTurn: boolean,
  ): void {
    const u = usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    const slot = this.slots.get(accountId)
    const turnTotal = u.totalTokens ?? (u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0))
    if (slot !== undefined) {
      slot.usage.inputTokens += u.inputTokens
      slot.usage.outputTokens += u.outputTokens
      slot.usage.totalTokens += turnTotal
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    const prev = this.sessionUsage.get(sessionId)
    const prevFusion = prev?.fusion?.presetId === spec.id
      ? prev.fusion
      : {
          presetId: spec.id,
          presetName: spec.name,
          leadModel: spec.leadModel,
          sidekickModel: spec.sidekickModel,
          leadInputTokens: 0,
          leadOutputTokens: 0,
          leadCacheReadTokens: 0,
          leadTurns: 0,
          sidekickInputTokens: 0,
          sidekickOutputTokens: 0,
          sidekickCacheReadTokens: 0,
          sidekickTurns: 0,
        }
    const cacheRead = u.cacheReadTokens ?? 0
    const nextFusion: FusionUsageBreakdown = role === 'lead'
      ? {
          ...prevFusion,
          leadInputTokens: prevFusion.leadInputTokens + u.inputTokens,
          leadOutputTokens: prevFusion.leadOutputTokens + u.outputTokens,
          leadCacheReadTokens: prevFusion.leadCacheReadTokens + cacheRead,
          leadTurns: prevFusion.leadTurns + 1,
        }
      : {
          ...prevFusion,
          sidekickInputTokens: prevFusion.sidekickInputTokens + u.inputTokens,
          sidekickOutputTokens: prevFusion.sidekickOutputTokens + u.outputTokens,
          sidekickCacheReadTokens: prevFusion.sidekickCacheReadTokens + cacheRead,
          sidekickTurns: prevFusion.sidekickTurns + 1,
        }
    const promptTokens = u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
    const nextContext = role === 'lead' && promptTokens > 0 ? promptTokens : prev?.contextTokens
    const nextBilled = (prev?.billedTokens ?? prev?.totalTokens ?? 0) + turnTotal
    const nextCalls = (prev?.internalCalls ?? prev?.turns ?? 0) + 1
    this.sessionUsage.set(sessionId, {
      sessionId,
      model: spec.id,
      mode: 'proxy',
      accountId,
      inputTokens: (prev?.inputTokens ?? 0) + u.inputTokens,
      outputTokens: (prev?.outputTokens ?? 0) + u.outputTokens,
      reasoningTokens: (prev?.reasoningTokens ?? 0) + (u.reasoningTokens ?? 0),
      cacheReadTokens: (prev?.cacheReadTokens ?? 0) + cacheRead,
      totalTokens: (prev?.totalTokens ?? 0) + turnTotal,
      ...nextContext !== undefined ? { contextTokens: nextContext } : {},
      billedTokens: nextBilled,
      internalCalls: nextCalls,
      turns: (prev?.turns ?? 0) + (incrementTurn ? 1 : 0),
      updatedAt: new Date().toISOString(),
      fusion: nextFusion,
    })
  }

  /** Whether the live session already consumed a prefix of the request history. */
  private prefixIntact(conv: Conversation, system: string, messages: readonly RequestMessage[]): boolean {
    if (conv.sessionId === undefined || conv.proc === undefined || !conv.proc.alive) return false
    if (conv.systemDigest !== digest(system)) return false
    const known = conv.knownKeys
    if (known.length === 0 || known.length >= messages.length) return false
    return known.every((key, index) => messageKey(messages[index] as RequestMessage) === key)
  }

  private static trailingInstructionIndex(messages: readonly RequestMessage[]): number {
    let cut = messages.length
    while (cut > 0) {
      const role = messages[cut - 1]?.role
      if (role !== 'user' && role !== 'developer' && role !== 'system') break
      cut--
    }
    return cut
  }

  /** Error raised when no account may serve a request. */
  private noAccountError(model: string, failures: readonly string[]): LlmError {
    const rows = this.accounts()
    if (rows.length === 0) return new LlmError(labeled('AUTH', '尚未添加 Devin 账号：请运行 /devin accounts 添加账号'), 'AUTH')
    if (!rows.some(row => row.signedIn && row.enabled)) return new LlmError(labeled('AUTH', '没有已登录的 Devin 账号：请运行 /devin accounts 登录'), 'AUTH')
    const reasons = rows.map((row) => {
      const name = row.label || row.identity || row.id
      if (!row.enabled) return `${name}：已停用`
      if (!row.signedIn) return `${name}：未登录`
      if (row.cooldown !== undefined) return `${name}：冷却至 ${new Date(row.cooldown.until).toLocaleTimeString()}（${row.cooldown.reason}）`
      return `${name}：不提供模型 ${model}`
    })
    const cooldowns = rows.map(row => row.cooldown).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    const soonest = cooldowns.length === 0 ? undefined : Math.min(...cooldowns.map(entry => Date.parse(entry.until)))
    const cooldownCodes = rows
      .map(row => this.pool.cooldown(row.id)?.code)
      .filter((entry): entry is string => entry !== undefined)
    const code = cooldowns.length === 0
      ? 'UNKNOWN_MODEL'
      : cooldownCodes.length > 0 && cooldownCodes.every(entry => entry === 'AUTH')
        ? 'AUTH'
        : (failures.length > 0 || (cooldownCodes.length > 0 && !cooldownCodes.includes('RATE_LIMIT') && cooldownCodes.includes('QUOTA')))
          ? 'QUOTA'
          : 'RATE_LIMIT'
    return new LlmError(
      labeled(code, `没有可用的 Devin 账号：${[...failures, ...reasons].join('；')}`),
      code,
      soonest !== undefined && soonest > Date.now() ? { providerRetryAfterMs: soonest - Date.now() } : undefined,
    )
  }

  /**
   * Send one stateless `GetChatMessage` request. Text, thinking, and tool-call
   * deltas become DSH stream chunks; the harness runs every tool. An auth,
   * quota, or rate-limit failure before any output tries the next account.
   * @param options - the generation request.
   * @param model - resolved option value.
   */
  private proxySessionFor(key: string, accountId: string): ProxySessionIdentity {
    const existing = this.proxySessions.get(key)
    if (existing !== undefined && existing.accountId === accountId) {
      existing.lastUsed = Date.now()
      return existing.session
    }
    const session = createProxySession()
    this.proxySessions.set(key, { accountId, session, lastUsed: Date.now() })
    return session
  }

  private async *streamProxyCall(params: {
    baseOptions: GenerateOptions
    model: string
    effort: string | undefined
    eligibilityModel: string
    messages: readonly RequestMessage[]
    system: string | undefined
    tools: readonly ToolSchema[] | undefined
    sessionSeed: string
    fixedSession?: ProxySessionIdentity
    preferredAccountId?: string
    streamText: boolean
    streamReasoning: boolean
    streamToolCalls: boolean
    deferTerminal: boolean
    mapper?: BlockIndexMapper
  }): AsyncGenerator<StreamChunk, {
    accountId: string
    reasoning: string
    text: string
    toolCalls: ToolCallBlock[]
    usage: TokenUsage | undefined
    finishReason: FinishReason
  }> {
    const tried = new Set<string>()
    const failures: string[] = []
    const eligibility = this.catalog.resolve(params.eligibilityModel)
    for (;;) {
      const layout = this.pool.choose(
        params.preferredAccountId,
        candidate => !tried.has(candidate.id) && this.eligible(candidate, eligibility),
        () => 0,
      )
      if (layout === undefined) throw this.noAccountError(eligibility, failures)
      tried.add(layout.id)
      const slot = this.slotOf(layout.id)
      const credential = slot.credential
      if (credential === undefined) {
        failures.push(`${this.labelOf(slot)}：未登录`)
        continue
      }
      const version = this.preflight?.shortVersion
      const proxySession = params.fixedSession ?? this.proxySessionFor(params.sessionSeed, layout.id)
      const reqOptions: GenerateOptions = {
        ...params.baseOptions,
        model: params.model,
        messages: [...params.messages],
        ...params.system !== undefined ? { system: params.system } : {},
        ...params.tools !== undefined ? { tools: [...params.tools] } : {},
      }
      const body = await encodeChatRequest({
        apiKey: credential.apiKey,
        version: version !== undefined && version !== 'unknown' ? version : '',
        platform: process.platform === 'win32' ? 'windows' : process.platform,
        modelUid: this.proxyModelUid(params.model, params.effort),
        session: proxySession,
        options: reqOptions,
        resolveImage: this.safeResolveImage(),
      })
      const assembler = new ProxyResponseAssembler()
      const reasoningParts: string[] = []
      const textParts: string[] = []
      const toolCalls: ToolCallBlock[] = []
      let turnUsage: TokenUsage | undefined
      let finishReason: FinishReason = { kind: 'stop' }
      let yielded = false
      let switchAccount = false
      const signal = params.baseOptions.signal ?? new AbortController().signal
      const fetchImpl = this.host.fetchProxy

      const emitChunk = function* (chunk: StreamChunk): Generator<StreamChunk> {
        switch (chunk.type) {
          case 'block-start': {
            const allow = (chunk.blockType === 'text' && params.streamText)
              || (chunk.blockType === 'reasoning' && params.streamReasoning)
              || (chunk.blockType === 'tool-call' && params.streamToolCalls)
            if (allow) yield params.mapper ? params.mapper.remap(chunk) : chunk
            return
          }
          case 'text-delta':
            textParts.push(chunk.text)
            if (params.streamText) yield params.mapper ? params.mapper.remap(chunk) : chunk
            return
          case 'reasoning-delta':
            reasoningParts.push(chunk.text)
            if (params.streamReasoning) yield params.mapper ? params.mapper.remap(chunk) : chunk
            return
          case 'tool-call-delta':
            if (params.streamToolCalls) yield params.mapper ? params.mapper.remap(chunk) : chunk
            return
          case 'block-end': {
            if (chunk.block.type === 'tool-call') {
              toolCalls.push(chunk.block)
              if (params.streamToolCalls) yield params.mapper ? params.mapper.remap(chunk) : chunk
            } else if (chunk.block.type === 'text') {
              if (params.streamText) yield params.mapper ? params.mapper.remap(chunk) : chunk
            } else if (chunk.block.type === 'reasoning') {
              if (params.streamReasoning) yield params.mapper ? params.mapper.remap(chunk) : chunk
            }
            return
          }
          case 'usage':
            turnUsage = chunk.usage
            if (!params.deferTerminal) yield chunk
            return
          case 'finish':
            finishReason = chunk.reason
            if (!params.deferTerminal) yield chunk
            return
        }
      }

      try {
        for await (const event of streamChat({
          endpoint: credential.apiServerUrl,
          apiKey: credential.apiKey,
          body,
          signal,
          ...fetchImpl !== undefined ? { fetchImpl } : {},
        })) {
          if (event.type === 'failure') {
            if (!yielded && SWITCHABLE.has(event.failure.code)) {
              this.pool.exhaust(layout.id, Date.now() + cooldownFor(event.failure.code), event.failure.message, event.failure.code)
              slot.error = event.failure.message
              failures.push(`${this.labelOf(slot)}：${event.failure.message}`)
              this.host.log.warn(`devin-acp: proxy account ${layout.id} failed before output (${event.failure.code}); trying another account`)
              switchAccount = true
              break
            }
            for (const chunk of assembler.finish({ kind: 'error', failure: event.failure })) {
              yield* emitChunk(chunk)
            }
            return {
              accountId: layout.id,
              reasoning: reasoningParts.join(''),
              text: textParts.join(''),
              toolCalls,
              usage: turnUsage,
              finishReason,
            }
          }
          for (const chunk of assembler.push(event.delta)) {
            if (
              chunk.type === 'text-delta' || chunk.type === 'reasoning-delta'
              || (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
            ) yielded = true
            yield* emitChunk(chunk)
          }
        }
      } catch (error) {
        const failure = classifyError(error)
        if (!yielded && SWITCHABLE.has(failure.code)) {
          this.pool.exhaust(layout.id, Date.now() + cooldownFor(failure.code), failure.message, failure.code)
          failures.push(`${this.labelOf(slot)}：${failure.message}`)
          continue
        }
        throw new LlmError(failure.message, failure.code, failure)
      }
      if (switchAccount) continue
      for (const chunk of assembler.finish()) {
        yield* emitChunk(chunk)
      }
      this.pool.touch(layout.id)
      return {
        accountId: layout.id,
        reasoning: reasoningParts.join(''),
        text: textParts.join(''),
        toolCalls,
        usage: turnUsage,
        finishReason,
      }
    }
  }

  private async *streamProxyFusion(options: GenerateOptions, spec: ResolvedFusionSpec): AsyncGenerator<StreamChunk> {
    const convKey = this.conversationKey(options)
    let state = this.fusionStates.get(convKey)
    if (state === undefined || state.specId !== spec.id) {
      state = createProxyFusionState(spec.id)
      this.fusionStates.set(convKey, state)
    }
    state.lastUsed = Date.now()

    const mapper = new BlockIndexMapper()
    const hostTools = options.tools ?? []
    let mergedUsage: TokenUsage | undefined
    let countedHostTurn = false
    let lastAccountId: string | undefined
    let handoffs = 0

    while (handoffs <= MAX_INTERNAL_HANDOFFS_PER_STEP) {
      if (state.phase === 'sidekick' && state.activeSidekick !== undefined) {
        const active = state.activeSidekick
        if (handoffs === 0) {
          const matchedTools = extractMatchingToolResults(options.messages, active.pendingToolCallIds)
          if (matchedTools === undefined) {
            state.activeSidekick = undefined
            state.phase = 'lead'
            state.leadMessages = []
            state.pendingLeadToolCallIds = []
            continue
          }
          active.messages.push(...matchedTools)
          active.pendingToolCallIds = []
        }

        const atStepLimit = spec.maxSidekickSteps > 0 && active.steps >= spec.maxSidekickSteps
        if (atStepLimit) {
          active.messages.push(fusionUserMessage('Sidekick step limit reached. Do not invoke any tools; return a concise summary of findings, edits, and remaining checks for the Lead model now.'))
        }

        let callResult: {
          accountId: string
          reasoning: string
          text: string
          toolCalls: ToolCallBlock[]
          usage: TokenUsage | undefined
          finishReason: FinishReason
        } | undefined
        let sidekickFailed: string | undefined

        try {
          mapper.beginCall()
          callResult = yield* this.streamProxyCall({
            baseOptions: options,
            model: spec.sidekickModel,
            effort: spec.sidekickEffort,
            eligibilityModel: spec.custom ? spec.sidekickModel : spec.id,
            messages: active.messages,
            system: buildSidekickSystemPrompt(options.system, spec),
            tools: atStepLimit ? [] : hostTools,
            sessionSeed: `${convKey}:sidekick`,
            fixedSession: active.session,
            ...lastAccountId !== undefined ? { preferredAccountId: lastAccountId } : {},
            streamText: false,
            streamReasoning: true,
            streamToolCalls: false,
            deferTerminal: true,
            mapper,
          })
          lastAccountId = callResult.accountId
          this.recordFusionUsage(options.sessionId, callResult.accountId, spec, 'sidekick', callResult.usage, !countedHostTurn)
          countedHostTurn = true
          mergedUsage = mergeTokenUsage(mergedUsage, callResult.usage)
          if (callResult.finishReason.kind === 'aborted' || options.signal?.aborted) {
            if (mergedUsage !== undefined) yield { type: 'usage', usage: mergedUsage }
            yield { type: 'finish', reason: callResult.finishReason }
            return
          }
          if (callResult.finishReason.kind === 'error') {
            sidekickFailed = callResult.finishReason.failure.message
          }
        } catch (error) {
          const failure = classifyError(error)
          if (options.signal?.aborted || failure.code === 'CLIENT_ABORT' || failure.code === 'ABORTED') throw error
          sidekickFailed = failure.message
        }

        if (sidekickFailed !== undefined || callResult === undefined) {
          for (const chunk of mapper.emitReasoningNote(`[Fusion ← ${spec.sidekickModel} 异常，转交主模型处理: ${sidekickFailed ?? 'unknown'}]\n`)) yield chunk
          state.leadMessages.push(fusionToolResultMessage(
            active.leadCallId,
            `Sidekick execution failed (${sidekickFailed ?? 'unknown error'}). Continue or handle directly in the Lead context.`,
            true,
          ))
          state.activeSidekick = undefined
          state.phase = 'lead'
          handoffs += 1
          continue
        }

        if (callResult.toolCalls.length > 0 && !atStepLimit) {
          const assistantContent: ContentBlock[] = []
          if (callResult.reasoning.length > 0) assistantContent.push({ type: 'reasoning', text: callResult.reasoning })
          if (callResult.text.length > 0) {
            assistantContent.push({ type: 'text', text: callResult.text })
            const textIdx = mapper.allocate()
            yield { type: 'block-start', index: textIdx, blockType: 'text' }
            yield { type: 'text-delta', index: textIdx, text: callResult.text }
            yield { type: 'block-end', index: textIdx, block: { type: 'text', text: callResult.text } }
          }
          assistantContent.push(...callResult.toolCalls)
          active.messages.push(fusionAssistantMessage(options.provider, spec.sidekickModel, assistantContent))
          for (const call of callResult.toolCalls) {
            for (const chunk of mapper.emitToolCall(call)) yield chunk
          }
          active.pendingToolCallIds = callResult.toolCalls.map(c => String(c.id))
          active.steps += 1
          state.lastUsed = Date.now()
          if (mergedUsage !== undefined) yield { type: 'usage', usage: mergedUsage }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }

        const totalSteps = active.steps + 1
        for (const chunk of mapper.emitReasoningNote(`[Fusion ← ${spec.sidekickModel} 已完成 (${String(totalSteps)} 步)，返回主模型验收]\n`)) yield chunk
        const summary = callResult.text.trim()
          || (atStepLimit ? '(Sidekick reached the step limit without producing a final summary.)' : '(Sidekick completed without summary.)')
        state.leadMessages.push(fusionToolResultMessage(active.leadCallId, summary, false))
        state.activeSidekick = undefined
        state.phase = 'lead'
        state.lastUsed = Date.now()
        handoffs += 1
        continue
      }

      if (handoffs === 0) syncLeadMessages(state, options.messages)
      const canDelegate = handoffs < MAX_INTERNAL_HANDOFFS_PER_STEP && hostTools.length > 0
      const leadTools = canDelegate ? [...hostTools, FUSION_SIDEKICK_TOOL] : hostTools

      mapper.beginCall()
      const callResult = yield* this.streamProxyCall({
        baseOptions: options,
        model: spec.leadModel,
        effort: spec.leadEffort ?? options.reasoningEffort,
        eligibilityModel: spec.custom ? spec.leadModel : spec.id,
        messages: state.leadMessages,
        system: canDelegate ? buildLeadSystemPrompt(options.system, spec) : options.system,
        tools: leadTools,
        sessionSeed: `${convKey}:lead`,
        ...lastAccountId !== undefined ? { preferredAccountId: lastAccountId } : {},
        streamText: true,
        streamReasoning: true,
        streamToolCalls: false,
        deferTerminal: true,
        mapper,
      })
      lastAccountId = callResult.accountId
      this.recordFusionUsage(options.sessionId, callResult.accountId, spec, 'lead', callResult.usage, !countedHostTurn)
      countedHostTurn = true
      mergedUsage = mergeTokenUsage(mergedUsage, callResult.usage)

      if (callResult.finishReason.kind === 'error' || callResult.finishReason.kind === 'aborted') {
        if (mergedUsage !== undefined) yield { type: 'usage', usage: mergedUsage }
        yield { type: 'finish', reason: callResult.finishReason }
        return
      }

      const sidekickCall = canDelegate
        ? callResult.toolCalls.find(call => call.name === FUSION_SIDEKICK_TOOL_NAME)
        : undefined
      if (sidekickCall !== undefined) {
        const assistantContent: ContentBlock[] = []
        if (callResult.reasoning.length > 0) assistantContent.push({ type: 'reasoning', text: callResult.reasoning })
        if (callResult.text.length > 0) assistantContent.push({ type: 'text', text: callResult.text })
        assistantContent.push(...callResult.toolCalls)
        state.leadMessages.push(fusionAssistantMessage(options.provider, spec.leadModel, assistantContent))
        for (const extraCall of callResult.toolCalls) {
          if (extraCall.id === sidekickCall.id) continue
          state.leadMessages.push(fusionToolResultMessage(
            extraCall.id,
            `Deferred while ${FUSION_SIDEKICK_TOOL_NAME} executes; re-issue after Sidekick finishes if still needed.`,
            false,
          ))
        }
        const parsed = parseSidekickArgs(sidekickCall.arguments)
        const note = `[Fusion → ${spec.sidekickModel}] ${parsed.task.replace(/\s+/g, ' ').slice(0, 160)}\n`
        for (const chunk of mapper.emitReasoningNote(note)) yield chunk
        const systemMessages = options.messages.filter(m => m.role === 'system')
        state.activeSidekick = {
          leadCallId: sidekickCall.id,
          task: parsed.task,
          messages: [...systemMessages, fusionUserMessage(formatSidekickBrief(parsed.task, parsed.context))],
          pendingToolCallIds: [],
          steps: 0,
          session: createProxySession(),
        }
        state.phase = 'sidekick'
        state.lastUsed = Date.now()
        handoffs += 1
        continue
      }

      const regularCalls = callResult.toolCalls.filter(call => call.name !== FUSION_SIDEKICK_TOOL_NAME)
      for (const call of regularCalls) {
        for (const chunk of mapper.emitToolCall(call)) yield chunk
      }
      if (callResult.reasoning.length > 0 || callResult.text.length > 0 || regularCalls.length > 0) {
        const assistantContent: ContentBlock[] = []
        if (callResult.reasoning.length > 0) assistantContent.push({ type: 'reasoning', text: callResult.reasoning })
        if (callResult.text.length > 0) assistantContent.push({ type: 'text', text: callResult.text })
        assistantContent.push(...regularCalls)
        state.leadMessages.push(fusionAssistantMessage(options.provider, spec.leadModel, assistantContent))
      }
      state.pendingLeadToolCallIds = regularCalls.map(call => String(call.id))
      state.lastUsed = Date.now()
      if (mergedUsage !== undefined) yield { type: 'usage', usage: mergedUsage }
      const terminalReason = regularCalls.length > 0
        ? { kind: 'tool-calls' as const }
        : (callResult.finishReason.kind === 'tool-calls' ? { kind: 'stop' as const } : callResult.finishReason)
      yield { type: 'finish', reason: terminalReason }
      return
    }

    if (mergedUsage !== undefined) yield { type: 'usage', usage: mergedUsage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  private async *streamProxy(options: GenerateOptions, model: string): AsyncGenerator<StreamChunk> {
    if (this.modelConfigsLoadedAt === 0 && this.host.fetchProto !== undefined) {
      void this.refreshModelCacheTtls(false)
    }
    const fusionSpec = resolveFusionSpec(model, this.fusionPresetsList())
    if (fusionSpec !== undefined) {
      if ((options.purpose ?? 'main') === 'main' && (options.tools?.length ?? 0) > 0) {
        yield* this.streamProxyFusion(options, fusionSpec)
        return
      }
      const single = yield* this.streamProxyCall({
        baseOptions: options,
        model: fusionSpec.leadModel,
        effort: fusionSpec.leadEffort ?? options.reasoningEffort,
        eligibilityModel: fusionSpec.custom ? fusionSpec.leadModel : model,
        messages: options.messages,
        system: options.system,
        tools: options.tools,
        sessionSeed: this.conversationKey(options),
        streamText: true,
        streamReasoning: true,
        streamToolCalls: true,
        deferTerminal: false,
      })
      if (single.usage !== undefined) {
        this.recordSessionUsage(options.sessionId, single.accountId, fusionSpec.id, 'proxy', single.usage)
      }
      return
    }

    const single = yield* this.streamProxyCall({
      baseOptions: options,
      model,
      effort: options.reasoningEffort,
      eligibilityModel: model,
      messages: options.messages,
      system: options.system,
      tools: options.tools,
      sessionSeed: this.conversationKey(options),
      streamText: true,
      streamReasoning: true,
      streamToolCalls: true,
      deferTerminal: false,
    })
    if (single.usage !== undefined) {
      this.recordSessionUsage(options.sessionId, single.accountId, model, 'proxy', single.usage)
    }
  }

  /**
   * Upstream model uid for a proxy call. Fusion pairings keep the catalog value;
   * other models replace the trailing thought level with the requested effort.
   */
  private proxyModelUid(value: string, requested: string | undefined): string {
    const model = this.catalog.find(value)
    if (model === undefined || model.family === 'fusion') return chatModelUid(model?.value ?? value, asEffort(requested))
    return chatModelUid(model.value, asEffort(this.thoughtFor(model.value, requested)))
  }

  /**
   * Turn one generation request into a Devin agent stream, choosing the
   * account and moving to another one when the chosen account fails with an
   * auth, quota, or rate-limit error before producing any output.
   * @param options - normalized request.
   * @returns the streamed chunks.
   */
  async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const key = this.conversationKey(options)
    const release = await this.conversationLocks.acquire(key)
    try {
      if (this.disposed) throw new LlmError('Devin provider is disposed', 'TRANSPORT')
      if (options.signal?.aborted) throw new LlmError('Devin request was cancelled', 'CLIENT_ABORT')
      yield* this.streamLocked(options, key)
    } finally {
      release()
    }
  }

  /** The serialized body of {@link stream} for one conversation key. */
  private async *streamLocked(options: GenerateOptions, key: string): AsyncGenerator<StreamChunk> {
    if (this.preflight === undefined) await this.refreshPreflight()
    else if (!this.accountsRefreshed) await this.refreshAccounts()
    this.syncAccounts()
    const model = this.resolveModel(options.model)
    if (!this.providerAllows(model)) throw new LlmError(labeled('UNKNOWN_MODEL', 'Devin model is hidden in Settings'), 'UNKNOWN_MODEL')
    if (this.engineMode() === 'proxy' || this.findFusionPreset(options.model) !== undefined) {
      yield* this.streamProxy(options, model)
      return
    }
    const purpose = options.purpose ?? 'main'
    const hasSessionId = typeof options.sessionId === 'string' && options.sessionId.length > 0
    const isOneShot = purpose !== 'main' || !hasSessionId
    const isSubagent = !isOneShot && this.host.isSubagentSession?.(options.sessionId as string) === true
    let conv = this.conversations.get(key)
    if (conv === undefined) {
      conv = {
        key, accountId: undefined, proc: undefined, sessionId: undefined, knownKeys: [],
        systemDigest: undefined, model: undefined, mode: undefined, permissionMode: undefined,
        availableModes: undefined, dshControlled: false, thought: undefined,
        isSubagent, opening: false, lastUsed: Date.now(), turn: undefined,
      }
      this.conversations.set(key, conv)
    }
    conv.opening = true
    conv.lastUsed = Date.now()
    const tried = new Set<string>()
    const failures: string[] = []
    try {
      for (;;) {
        const layout = this.pool.choose(conv.accountId, candidate => !tried.has(candidate.id) && this.eligible(candidate, model), id => this.liveSessionsOf(id))
        if (layout === undefined) throw this.noAccountError(model, failures)
        tried.add(layout.id)
        const slot = this.slotOf(layout.id)
        if (conv.accountId !== layout.id) {
          this.resetConversation(conv)
          conv.accountId = layout.id
        }
        let emitted = false
        let lastFinishKind: FinishReason['kind'] | undefined
        try {
          const turn = this.streamOn(slot, conv, options, model)
          for await (const chunk of turn) {
            emitted = true
            if (chunk.type === 'finish') lastFinishKind = chunk.reason.kind
            yield chunk
          }
          if (lastFinishKind !== 'error' && lastFinishKind !== 'aborted') {
            this.pool.touch(layout.id)
          }
          return
        } catch (error) {
          const failure = classifyError(error)
          if (emitted || !SWITCHABLE.has(failure.code)) throw new LlmError(failure.message, failure.code, failure)
          this.pool.exhaust(layout.id, Date.now() + cooldownFor(failure.code), failure.message, failure.code)
          slot.error = failure.message
          failures.push(`${this.labelOf(slot)}：${failure.message}`)
          this.host.log.warn(`devin-acp: account ${layout.id} failed before output (${failure.code}); trying another account`)
          this.resetConversation(conv)
          conv.accountId = undefined
        }
      }
    } finally {
      conv.opening = false
      if (isOneShot) {
        this.resetConversation(conv)
        this.conversations.delete(conv.key)
      }
    }
  }

  /** Run one turn on one account. Throws, instead of yielding, a failure that happens before any output. */
  private async *streamOn(slot: AccountSlot, conv: Conversation, options: GenerateOptions, model: string): AsyncGenerator<StreamChunk> {
    const proc = await this.processFor(slot)
    slot.idleSince = undefined
    if (conv.proc !== proc) this.resetConversation(conv)
    const system = options.system ?? ''
    const messages = options.messages
    // The composer's native permission preset is the single source of truth for
    // autonomy; the request's runtime-context snapshot carries its sandbox and
    // approval knobs. A hand-built request without one keeps the configured mode.
    const policy = extractDshPolicy(messages)
    conv.permissionMode = devinModeForDsh(policy.sandboxMode, policy.approval, this.defaultMode())
    conv.dshControlled = policy.sandboxMode !== undefined
    const reusable = this.prefixIntact(conv, system, messages)
    await this.evictIfNeeded(conv)

    const freshBlocks = reusable && conv.sessionId !== undefined
      ? await inputBlocks(messages.slice(conv.knownKeys.length), this.safeResolveImage())
      : []

    let turn: AcpTurn
    let promptBlocks: readonly unknown[]
    if (reusable && conv.sessionId !== undefined && freshBlocks.length > 0) {
      promptBlocks = freshBlocks
      turn = new AcpTurn(proc, conv.sessionId)
      proc.attachListener(conv.sessionId, {
        onUpdate: (update) => {
          this.observeWindow(conv, update)
          turn.onUpdate(update)
        },
        onPermission: request => this.onPermission(request, conv),
      })
    } else {
      const cut = DevinRuntime.trailingInstructionIndex(messages)
      const opened = await openingPrompt(messages.slice(0, cut), messages.slice(cut), this.safeResolveImage())
      promptBlocks = opened.length > 0 ? opened : [{ type: 'text', text: '' }]
      this.resetConversation(conv)
      const effectiveCwd = options.cwd ?? this.host.cwd()
      const result = await proc.newSession({ cwd: effectiveCwd, mcpServers: [] }, { onUpdate: () => undefined, onPermission: request => this.onPermission(request, conv) }, current(this.config.sessionSetupTimeoutMs) as number)
      conv.proc = proc
      conv.sessionId = result.sessionId
      conv.knownKeys = []
      conv.model = modelOptionOf(result.configOptions)?.currentValue
      conv.mode = undefined
      conv.availableModes = result.modes?.availableModes
        ?.map(mode => mode.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      conv.thought = configOptionOf(result.configOptions, 'thought_level')?.currentValue
      this.observeAccountCatalog(slot.layout.id, result.configOptions, true, true)
      turn = new AcpTurn(proc, result.sessionId)
      const owner = conv
      proc.attachListener(result.sessionId, {
        onUpdate: (update) => {
          this.observeWindow(owner, update)
          if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
            this.observeAccountCatalog(slot.layout.id, update.configOptions, false, true)
            if (typeof update.currentModeId === 'string') owner.mode = update.currentModeId
            owner.thought = configOptionOf(update.configOptions, 'thought_level')?.currentValue ?? owner.thought
          }
          turn.onUpdate(update)
        },
        onPermission: request => this.onPermission(request, owner),
      })
    }

    const wantedMode = conv.permissionMode ?? devinModeFor(undefined, this.defaultMode())
    // An organization can disable Smart, Bypass, or Plan. Fall back to the
    // least surprising lower mode instead of failing the turn on
    // set_config_option: read-only falls to Ask, every other mode to Code.
    const unavailable = conv.availableModes !== undefined && !conv.availableModes.includes(wantedMode)
    const sessionMode: DevinMode = unavailable
      ? (wantedMode === 'plan' && conv.availableModes?.includes('ask') === true ? 'ask' : 'accept-edits')
      : wantedMode
    conv.permissionMode = sessionMode
    // A request that arrived before any catalog report resolves against the models this session listed.
    const target = this.catalog.find(model)?.value ?? this.resolveModel(options.model)
    if (conv.model !== target && conv.sessionId !== undefined) {
      const optionsAfter = await proc.setConfigOption(conv.sessionId, 'model', target)
      this.observeAccountCatalog(slot.layout.id, optionsAfter, true, true)
      conv.model = target
      conv.thought = configOptionOf(optionsAfter, 'thought_level')?.currentValue
    }
    const thought = this.thoughtFor(target, options.reasoningEffort)
    if (thought !== undefined && conv.thought !== thought && conv.sessionId !== undefined) {
      const optionsAfter = await proc.setConfigOption(conv.sessionId, 'thought_level', thought)
      conv.thought = configOptionOf(optionsAfter, 'thought_level')?.currentValue ?? thought
    }
    if (conv.mode !== sessionMode && conv.sessionId !== undefined) {
      const optionsAfter = await proc.setConfigOption(conv.sessionId, 'mode', sessionMode)
      conv.mode = optionsAfter.find(option => option.id === 'mode' || option.category === 'mode')?.currentValue ?? sessionMode
    }

    conv.systemDigest = digest(system)
    const isMainSession = (options.purpose ?? 'main') === 'main' && typeof options.sessionId === 'string' && options.sessionId.length > 0
    if (isMainSession && conv.sessionId !== undefined) {
      this.recordSessionLink(options.sessionId, slot.layout.id, conv.sessionId, conv.model ?? model, conv.mode ?? sessionMode)
    }
    const dbPath = sessionDbPath(slot.layout.credentialsPath)
    const activeDevinSessionId = conv.sessionId
    const beforeRowId = activeDevinSessionId !== undefined ? readMaxRowId(dbPath, activeDevinSessionId) : 0
    const iterator = turn[Symbol.asyncIterator]()
    const running = turn.run(promptBlocks, (wireUsage) => {
      if (activeDevinSessionId === undefined) return wireUsage
      const delta = readDevinSessionTelemetry(dbPath, activeDevinSessionId, beforeRowId)
      if (delta === undefined || delta.steps === 0 || delta.latestPrompt === undefined) return wireUsage
      // One DSH step is one request. The summed telemetry is billing across
      // the internal loop; the sample DSH stores is the latest call, which is
      // what context pressure and the usage pill read as occupancy.
      const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = delta.latestPrompt
      return {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
        ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      }
    }).then(result => result, (error: unknown) => error)
    conv.turn = turn
    const onAbort = (): void => turn.abort({ message: '已取消', code: 'CLIENT_ABORT' })
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const usedModel = conv.model ?? model
    const usedMode = conv.mode ?? wantedMode
    let turnUsage: TokenUsage | undefined
    let produced = false
    let terminalKind: FinishReason['kind'] | undefined
    try {
      for (;;) {
        const next = await iterator.next()
        if (next.done) break
        const chunk = next.value
        if (chunk.type === 'finish') {
          terminalKind = chunk.reason.kind
          if (chunk.reason.kind === 'error') {
            const failure = chunk.reason.failure
            if (!produced && !turn.hasToolActivity) {
              // Nothing reached the user yet: let the scheduler try another account.
              throw new LlmError(failure.message, failure.code, failure)
            }
            if (SWITCHABLE.has(failure.code)) {
              const cooldownMs = cooldownFor(failure.code)
              this.pool.exhaust(slot.layout.id, Date.now() + cooldownMs, failure.message, failure.code)
              slot.error = failure.message
              this.resetConversation(conv)
              conv.accountId = undefined
              const hasBackup = this.pool.choose(
                undefined,
                candidate => this.eligible(candidate, model),
                id => this.liveSessionsOf(id),
              ) !== undefined
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: !hasBackup || turn.hasToolActivity
                    ? { ...failure, providerRetryAfterMs: Math.max(failure.providerRetryAfterMs ?? 0, cooldownMs) }
                    : failure,
                },
              }
            } else {
              this.resetConversation(conv)
              yield turn.hasToolActivity
                ? {
                  type: 'finish',
                  reason: {
                    kind: 'error',
                    failure: {
                      ...failure,
                      providerRetryAfterMs: Math.max(failure.providerRetryAfterMs ?? 0, DEFAULT_COOLDOWN_MS),
                    },
                  },
                }
                : chunk
            }
            break
          }
          if (chunk.reason.kind === 'aborted') {
            this.resetConversation(conv)
          }
          yield chunk
          break
        }
        if (chunk.type === 'usage') turnUsage = chunk.usage
        else produced = true
        yield chunk
      }
      if (turnUsage !== undefined) this.recordSessionUsage(options.sessionId, slot.layout.id, usedModel, usedMode, turnUsage)
      if (terminalKind !== undefined && terminalKind !== 'error' && terminalKind !== 'aborted') {
        conv.knownKeys = messages.map(message => messageKey(message))
      }
    } catch (error) {
      this.resetConversation(conv)
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      conv.turn = undefined
      conv.lastUsed = Date.now()
      await running
    }
  }

  /**
   * `thought_level` value one request runs at: its effort, or the model's
   * default when it carries none, moved to the nearest level the model offers.
   * @param value - option value.
   * @param requested - `GenerateOptions.reasoningEffort`.
   * @returns the value to select, or undefined when the model has no known levels.
   */
  private thoughtFor(value: string, requested: string | undefined): string | undefined {
    const model = this.catalog.find(value)
    if (model === undefined || model.efforts.length === 0) return undefined
    const wanted = asEffort(requested) ?? model.defaultEffort
    return wanted === undefined ? undefined : this.catalog.thoughtValue(model, nearestEffort(wanted, model.efforts))
  }

  private safeResolveImage(): ImageResolver {
    return async (block) => {
      try {
        return await this.host.resolveImage(block)
      } catch (_unreadable) {
        // An unreadable attachment becomes a text placeholder in the prompt.
        return undefined
      }
    }
  }

  /** Close the oldest idle conversations when the pool is full. */
  private async evictIfNeeded(keep: Conversation): Promise<void> {
    const max = this.config.maxLiveSessions
    const live = [...this.conversations.values()].filter(conv => conv.sessionId !== undefined && conv !== keep && !conv.opening && conv.turn === undefined)
    const total = live.length + (keep.sessionId !== undefined ? 1 : 0)
    if (total < max) return
    live.sort((a, b) => a.lastUsed - b.lastUsed)
    for (const victim of live.slice(0, total - max + 1)) {
      this.host.log.info(`devin-acp: closing session ${victim.sessionId ?? '?'} (pool pressure)`)
      this.resetConversation(victim)
      this.conversations.delete(victim.key)
    }
  }

  /** Periodic sweep: retire idle conversations and idle account processes. */
  private sweep(): void {
    const mainTtl = this.config.idleSessionTtlMs
    const lowMem = freemem() < LOW_MEMORY_BYTES
    const effectiveMainTtl = lowMem ? Math.min(mainTtl, LOW_MEMORY_IDLE_TTL_MS) : mainTtl
    const subTtl = this.config.subagentSessionTtlMs ?? DEFAULT_SUBAGENT_SESSION_TTL_MS
    const effectiveProcTtl = lowMem ? Math.min(this.config.idleProcessTtlMs, LOW_MEMORY_IDLE_TTL_MS) : this.config.idleProcessTtlMs
    const now = Date.now()
    for (const conv of [...this.conversations.values()]) {
      if (conv.opening || (conv.turn !== undefined && !conv.turn.isFinished)) continue
      const ttl = conv.isSubagent === true ? Math.min(effectiveMainTtl, subTtl) : effectiveMainTtl
      if (now - conv.lastUsed > ttl) {
        this.resetConversation(conv)
        this.conversations.delete(conv.key)
      }
    }
    for (const [key, entry] of [...this.proxySessions.entries()]) {
      if (now - entry.lastUsed > effectiveMainTtl) this.proxySessions.delete(key)
    }
    for (const [key, state] of [...this.fusionStates.entries()]) {
      if (now - state.lastUsed > effectiveMainTtl) this.fusionStates.delete(key)
    }
    for (const slot of this.slots.values()) {
      if (!slot.proc?.alive || this.liveSessionsOf(slot.layout.id) > 0 || slot.probing > 0) {
        slot.idleSince = undefined
        continue
      }
      slot.idleSince ??= now
      if (now - slot.idleSince > effectiveProcTtl) this.stopSlot(slot, 'idle')
    }
  }

  /** Stop the engine: close sessions, stop every process, clear the sweeper. Idempotent. */
  dispose(): Promise<void> {
    this.disposing ??= this.disposeOnce()
    return this.disposing
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true
    if (this.sweeper !== undefined) {
      clearInterval(this.sweeper)
      this.sweeper = undefined
    }
    for (const id of [...this.logins.keys()]) this.cancelLogin(id)
    if (this.warmingTask !== undefined) await this.warmingTask.catch(() => undefined)
    if (this.preflightTask !== undefined) await this.preflightTask.catch(() => undefined)
    if (this.metadataTask !== undefined) await this.metadataTask.catch(() => undefined)
    if (this.modelConfigsTask !== undefined) await this.modelConfigsTask.catch(() => undefined)
    await Promise.all([...this.slots.values()].map(slot => slot.starting?.catch(() => undefined)))
    for (const conv of this.conversations.values()) this.resetConversation(conv)
    this.conversations.clear()
    this.proxySessions.clear()
    this.fusionStates.clear()
    await Promise.all([...this.slots.values()].map(async (slot) => {
      const proc = slot.proc
      slot.proc = undefined
      await proc?.stop().catch(() => undefined)
    }))
    await this.levelProbe
    await this.catalogWrite
    await this.linksWrite
  }
}
