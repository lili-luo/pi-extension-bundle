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
                                           
import { LlmError } from './llm-types.js'
             
                                                                                                                              
                       
import {
  AccountPool, AUTH_COOLDOWN_MS, DEFAULT_COOLDOWN_MS, SYSTEM_ACCOUNT_LABEL, TRANSIENT_COOLDOWN_MS,
  accountHelperEnv, accountProfileOf, buildLayouts, cleanModelList, ensureSandbox, identityFromAuthStatus,
  keyHint, loginArgv, loginCommand, parseLoginUrl, pluginHome, readAccountMeta, readCredential,
  writeAccountMeta, writeCredential,
                                                                                    
} from './accounts.js'
import { AcpProcess,                                                                                                                    } from './acp-process.js'
import { AcpTurn, classifyError } from './acp-turn.js'
import {
  DEFAULT_CONTEXT_WINDOW, DevinCatalog, asEffort, configOptionOf, nearestEffort,
                               
} from './catalog.js'
import {
  CACHE_KEEPALIVE_MODES, DEFAULT_CACHE_KEEPALIVE, ENGINE_MODES, MODE_SELECTORS, PERMISSION_POLICIES,
  asCacheKeepaliveMode, asEngineMode, cacheKeepaliveBudgetMs, current, devinModeFor, devinModeForDsh,
                                                                                             
                                                              
} from './config.js'
import { extractDshPolicy, inputBlocks, messageKey, openingPrompt,                    } from './history.js'
import { readModelMetadata } from './model-metadata.js'
import { labeled } from './labels.js'
import {
  CLI_MODEL_CONFIGS_PATH, DEFAULT_PROMPT_CACHE_TTL_MS, EXTENDED_1H_CACHE_TTL_MS, buildKeepalivePingBody,
  chatModelUid, createProxySession, encodeChatRequestDetailed, encodeModelConfigsRequest,
  parseCliModelCacheTtls,                                                  
} from './proxy/request.js'
import { ProxyResponseAssembler } from './proxy/response.js'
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
                        
                          
} from './proxy/fusion.js'
import { streamChat,                 } from './proxy/stream.js'
import { binarySignature, runDevinPreflight,                                                                     } from './preflight.js'
import { DEFAULT_QUOTA_ENDPOINT, DevinQuotaReader,                                                          } from './quota.js'
import {
  discoverHistoricalDevinSessions, mergeDevinTelemetry, readDevinSessionTelemetry, readMaxRowId, sessionDbPath,
                                               
} from './session-db.js'
import { KeyedMutex, delay, digest } from './util.js'

/** One interactive terminal running `devin auth login`. */
                                
                               
                  
                                          
                                    
                                                            
                                        
                                   
                            
 

/** Launches one interactive terminal process. */
                                                                                                                                

/** Runtime wiring the session engine needs but does not own. */
                              
                                                                        
                   
                                                     
               
                                             
                                    
                                  
                   
                                                                                            
                                 
                                                           
                             
                                                                                          
                         
                                                                             
                         
                       
                                                                   
                                                       
                         
                                                                   
                            
                                                                                                   
                                                                  
                                                                                     
                                              
                                                                            
                     
                   
                          
                             
                        
               
 

/** Live settings editable without restarting the provider. */
                                
                      
                                            
                        
                         
                                     
                            
                                     
                          
                             
                                
                         
 

/** Lead vs Sidekick token split for one Fusion session. */
                                       
                  
                    
                   
                       
                         
                          
                             
                   
                             
                              
                                 
                       
 

/** Accumulated token usage of one DSH session served by the Devin runtime. */
                               
                   
               
              
                                             
                   
                     
                      
                         
                         
                     
     
                                                                                   
                                                        
     
                        
                                                                                    
                       
                                                                 
                        
               
                   
                                                                    
                               
 

/** Prompt-cache expiry countdown derived from the latest turn timestamp and server keepalive TTL. */
                                   
                   
               
                   
                                                  
               
                                                                                    
                     
                                                                             
                
 

/** Model item surfaced to the Web Settings card and `ModelSelectionBlock`. */
                                   
            
              
                 
                
              
                 
                       
                         
                                                                        
                   
                  
 

/** One account row rendered by the settings card. */
                                
            
               
                 
                  
                                                           
                   
                                                                
                                   
                                       
                              
                                         
                             
                                                
                                                
                           
                                                                          
                                                         
                                                      
                  
                         
                  
                
                                                                          
                                                                                      
                                                    
                                      
                                                           
                       
                                                  
                                                                           
 

/** Login hand-off returned when a browser sign-in starts. */
                              
                   
                                    
             
                                                            
                 
 

/**
 * Result of finishing a sign-in or storing a key. The flag is `success`, not
 * `ok`: the Web client reads an object with `ok` as a remote result envelope.
 */
                              
                  
                              
                           
                                                   
                
 

/** Aggregate runtime status surfaced to settings, the composer pill, and the adapter. */
                              
                                                                               
                
                
                      
                           
                  
                     
                                           
                   
                
                      
                 
                      
                       
                        
                                    
                                    
                                                    
                           
                                    
                       
                                 
                         
                               
                            
                                     
                          
                                       
                           
                                                           
                        
                                                                                     
                         
                                                                 
                                       
                                 
                        
                    
 

/** One DSH conversation bound to at most one live ACP session. */
                        
                      
                                              
                               
                                       
                              
                               
                                                                            
                     
                                                                              
                                  
                           
                          
                                                                             
                                       
                                                                      
                                      
                                                                                  
                        
                                                             
                             
                               
                  
                  
                           
 

/** Per-account process and credential state. */
                       
                       
                              
                                           
                               
                           
                                         
                               
                               
                                                             
                 
                                                                           
 

/** One pending browser sign-in. */
                        
                         
 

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

                          
                   
                        
 

                             
                        
                
               
                   
 

export { classifyError } from './acp-turn.js'

/** Cooldown length for one switchable failure. */
function cooldownFor(code        )         {
  if (code === 'RATE_LIMIT') return TRANSIENT_COOLDOWN_MS
  if (code === 'AUTH') return AUTH_COOLDOWN_MS
  return DEFAULT_COOLDOWN_MS
}

/** Whether an upstream proxy failure indicates an image count or request-payload size rejection. */
function isImagePayloadLimitFailure(failure            )          {
  if (failure.status === 413) return true
  if (failure.code !== 'CLIENT' && failure.code !== 'SERVER' && failure.code !== 'RATE_LIMIT') return false
  return /too many images|payload[\s_-]*too[\s_-]*large|request[\s_-]*too[\s_-]*large|body[\s_-]*too[\s_-]*large|entity[\s_-]*too[\s_-]*large|image[\s_-]*limit|max[\s_-]*images|exceeds.*(?:size|limit|maximum).*image|message[\s_-]*too[\s_-]*large/i.test(failure.message)
}

/** Select the first allow-shaped option from a permission request. */
function allowOutcome(request                      )                       {
  const allow = request.options.find(option => /^(allow|allow_once|always_allow)$/i.test(option.optionId) || /allow/i.test(option.kind))
    ?? request.options[0]
  return allow !== undefined ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' }
}

/** Select the deny-shaped option from a permission request. */
function denyOutcome(request                      )                       {
  const deny = request.options.find(option => /deny|reject|cancel/i.test(`${option.optionId} ${option.kind}`))
  return deny !== undefined ? { outcome: 'selected', optionId: deny.optionId } : { outcome: 'cancelled' }
}

/** Tool kinds that only observe; safe under every DSH preset. */
const READ_ONLY_KIND = /read|search|list|fetch|think|glob|grep/
/** Tool kinds that change files; allowed by the edit-only preset. */
const WRITE_KIND = /edit|write|create|delete|move|rename|apply/

/** Apply one Devin mode's permission stance to a native tool request. */
function dshPermissionOutcome(request                      , mode           )                       {
  if (mode === 'bypass' || mode === 'smart') return allowOutcome(request)
  const kind = (request.toolCall?.kind ?? '').toLowerCase()
  if (READ_ONLY_KIND.test(kind)) return allowOutcome(request)
  if (mode === 'accept-edits' && WRITE_KIND.test(kind)) return allowOutcome(request)
  return denyOutcome(request)
}

/** Find the model option among session configuration options. */
function modelOptionOf(options                                        )                              {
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
const MAX_IDLE_PROXY_SESSIONS = 256
const MAX_IDLE_FUSION_STATES = 64
const KEEPALIVE_SAFETY_LEAD_MS = 25_000
const MIN_KEEPALIVE_INTERVAL_MS = 30_000
const DEFAULT_KEEPALIVE_MIN_CONTEXT_TOKENS = 16_000
const MAX_KEEPALIVE_SESSIONS = 2
const KEEPALIVE_PING_TIMEOUT_MS = 20_000

function availableMemoryBytes(probe               )         {
  if (probe !== undefined) return probe()
  // On macOS and Linux, `os.freemem()` excludes reclaimable page cache; prefer
  // `process.availableMemory()` so healthy hosts do not drop into 60s eviction.
  const available = typeof process.availableMemory === 'function' ? process.availableMemory() : 0
  return available > 0 ? available : freemem()
}

                             
                   
                               
               
                       
                  
                  
 

                           
                   
                 
                     
                   
               
                  
                  
                     
                       
               
                                                  
                                            
 

/** The Devin runtime engine. */
export class DevinRuntime {
                   conversations = new Map                      ()
                   proxySessions = new Map                           ()
                   fusionStates = new Map                          ()
                   keepaliveTargets = new Map                         ()
                   keepaliveTasks = new Set               ()
                   inFlightSeeds = new Set        ()
                   fullMaxTokensKeepaliveModels = new Set        ()
                   sessionUsage = new Map                      ()
                   sessionLinks = new Map                           ()
          sessionLinksLoaded = false
          linksWrite                = Promise.resolve()
                   slots = new Map                     ()
                   logins = new Map                      ()
                   pool = new AccountPool()
                   catalog = new DevinCatalog()
           quota                  
                   conversationLocks = new KeyedMutex()
          layoutKey = ''
          layoutError                    
  /** Set by {@link dispose}; a start that lands afterwards stops its own process. */
          disposed = false
          disposing                           
          sweeper                                            
          overrides                = {}
          preflight                                  
          preflightTask                                           
          accountsRefreshed = false
          warming = false
          warmingTask                           
          catalogWrite                = Promise.resolve()
  /** Running background thought-level probe. */
          levelProbe                           
  /** Whether another probe pass was requested while one was running. */
          levelProbeQueued = false
  /** When `devin models list` last returned usable metadata. */
          metadataLoadedAt = 0
  /** In-flight `devin models list` read. */
          metadataTask                           
  /** Per-model cache keepalive TTLs parsed from `GetCliModelConfigs`. */
                   modelCacheTtls = new Map                ()
  /** When `GetCliModelConfigs` last succeeded. */
          modelConfigsLoadedAt = 0
  /** In-flight `GetCliModelConfigs` read. */
          modelConfigsTask                           
                   host             
                   config        

  /**
   * @param host - runtime wiring.
   * @param config - validated configuration.
   */
  constructor(host             , config        ) {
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
          home()         {
    return pluginHome(this.config.home ?? '', this.host.env())
  }

          currentBinarySignature()         {
    const bin = this.preflight?.binary || this.host.command()
    return bin.length > 0 ? binarySignature(bin) : ''
  }

          loadCatalog()       {
    try {
      this.catalog.restore(JSON.parse(readFileSync(join(this.home(), CATALOG_FILE), 'utf8')))
    } catch (_missing) {
      // No catalog yet: the first account warmup writes it.
    }
  }

          saveCatalog()       {
    const sig = this.currentBinarySignature()
    if (sig.length > 0) this.catalog.setBinarySignature(sig)
    this.catalog.markSignatureSaved()
    const snapshot = `${JSON.stringify(this.catalog.snapshot(), null, 2)}\n`
    const path = join(this.home(), CATALOG_FILE)
    this.catalogWrite = this.catalogWrite.then(async () => {
      mkdirSync(this.home(), { recursive: true })
      await writeFile(path, snapshot)
    }).catch((error         ) => {
      this.host.log.warn(`devin-acp: could not store the model catalog: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

          ensureSessionLinksLoaded()       {
    if (this.sessionLinksLoaded) return
    this.sessionLinksLoaded = true
    try {
      const parsed = JSON.parse(readFileSync(join(this.home(), SESSION_LINKS_FILE), 'utf8'))           
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [dshSessionId, raw] of Object.entries(parsed                           )) {
        if (dshSessionId.length === 0 || raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
        const rec = raw                                                                            
        if (!Array.isArray(rec.refs)) continue
        const refs                   = []
        for (const item of rec.refs) {
          if (item === null || typeof item !== 'object') continue
          const accountId = (item                           ).accountId
          const devinSessionId = (item                                ).devinSessionId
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

          saveSessionLinks()       {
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
    }).catch((error         ) => {
      this.host.log.warn(`devin-acp: could not store session links: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

          recordSessionLink(
    dshSessionId                    ,
    accountId        ,
    devinSessionId                    ,
    model         ,
    mode         ,
  )          {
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
  seed(patch               )       {
    this.overrides = { ...this.overrides, ...patch }
    this.syncAccounts()
  }

  // ── Live settings ──────────────────────────────────────────────────────────

  /** @returns the configured alias or `'Devin'`. */
  displayName()         {
    const alias = this.overrides.displayName !== undefined ? this.overrides.displayName : current(this.config.displayName)
    return (alias && alias.trim().length > 0) ? alias.trim() : 'Devin'
  }

  /** @returns the active model alias dictionary. */
  modelDisplayNamesMap()                         {
    return this.overrides.modelDisplayNames ?? current(this.config.modelDisplayNames) ?? {}
  }

  /**
   * @param id - canonical model id.
   * @param fallback - default display name.
   * @returns the display name shown in the picker.
   */
  modelDisplayName(id        , fallback        )         {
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
          routedDisplayNames()                         {
    const out                         = {}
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
          routedList(list                   )           {
    return [...new Set(list.map(id => this.catalog.routeIdOf(id)))]
  }

  /** @returns configured token count or `0` (automatic). */
  configuredContextWindow()         {
    return this.overrides.contextWindow ?? current(this.config.contextWindow) ?? 0
  }

  /** @returns normalized custom proxy-Fusion presets. */
  fusionPresetsList()                 {
    return normalizeFusionPresets(this.overrides.fusionPresets ?? current(this.config.fusionPresets) ?? [])
  }

  /** @returns normalized custom presets ready for settings persistence. */
  storedFusionPresets()                 {
    return this.fusionPresetsList()
  }

          findFusionPreset(id        )                           {
    return this.fusionPresetsList().find(preset => preset.id === id)
  }

          customFusionModelOf(preset              )             {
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

          customFusionModels()               {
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
  contextWindowFor(model         )         {
    const declared = this.configuredContextWindow()
    if (declared > 0) return declared
    return (model !== undefined ? this.findModel(model)?.contextWindow : undefined) ?? DEFAULT_CONTEXT_WINDOW
  }

  /** @returns the active mode selector. */
  defaultMode()               {
    return this.overrides.defaultMode ?? current(this.config.defaultMode) ?? 'auto'
  }

  /** @returns the inference path. `native` until a settings change selects `proxy`. */
  engineMode()             {
    const raw          = this.overrides.engineMode ?? current(this.config.engineMode)
    if (raw === 'bridge') return 'proxy'
    return asEngineMode(raw) ?? 'native'
  }

  /** @returns proxy prompt-cache keepalive mode (`off`, `30m`, `2h`, `always`). */
  cacheKeepalive()                     {
    const raw          = this.overrides.cacheKeepalive
      ?? (this.config.cacheKeepalive === undefined ? undefined : current(this.config.cacheKeepalive))
    return asCacheKeepaliveMode(raw) ?? DEFAULT_CACHE_KEEPALIVE
  }

  /** @returns the active permission policy. */
  permissionPolicy()                   {
    return this.overrides.permissionPolicy ?? current(this.config.permissionPolicy) ?? 'ask-dsh'
  }

  /** @returns the provider allowlist (`[]` offers every model). */
  visibleModelsList()           {
    return this.overrides.visibleModels ?? current(this.config.visibleModels) ?? []
  }

  /** @returns the declared account profiles. */
  accountProfiles()                   {
    return this.overrides.accounts ?? current(this.config.accounts) ?? []
  }

  /** @returns the stored form of every account, with pool-assigned ids. */
  storedAccounts()                   {
    return this.pool.list().map(accountProfileOf)
  }

  /** Quota cache TTL in milliseconds. */
  quotaRefreshMs()         {
    return this.overrides.quotaRefreshMs ?? current(this.config.quotaRefreshMs)
  }

  /**
   * Latest quota state of one account without triggering a fetch.
   * @param accountId - account to report; undefined resolves the default target.
   * @returns the cached quota status.
   */
  quotaStatus(accountId         )                   {
    return this.quota.current(accountId)
  }

  /** Signed-in accounts the quota reader may query, in configured order. */
          quotaTargets()                {
    return this.pool.list()
      .filter(layout => layout.enabled)
      .map((layout) => {
        const credential = this.slots.get(layout.id)?.credential
        return credential === undefined ? undefined : { accountId: layout.id, apiKey: credential.apiKey, apiServerUrl: credential.apiServerUrl }
      })
      .filter((target)                        => target !== undefined)
  }

  /**
   * Whether a stored model list names one model, under its route id or under
   * its option value (lists stored before route ids dropped the default level).
   * @param list - stored entries.
   * @param value - option value.
   * @returns whether an entry matches.
   */
          listed(list                   , value        )          {
    const keys = [value, this.catalog.routeIdOf(value)].map(key => key.toLowerCase())
    return list.some(entry => keys.includes(entry.toLowerCase()))
  }

  /**
   * @param value - option value.
   * @returns whether the model passes the provider allowlist.
   */
          providerAllows(value        )          {
    if (this.findFusionPreset(value) !== undefined) return true
    const allow = this.visibleModelsList()
    return allow.length === 0 || this.listed(allow, value)
  }

  /** @returns whether any account has reported its live model catalog. */
  get discoveredModels()          {
    return this.catalog.discovered
  }

  /** @returns the catalog of every configured account. */
          allModels()               {
    return this.catalog.list(this.pool.list().map(layout => layout.id))
  }

  /** @returns models offered in the picker: catalog entries plus enabled custom proxy-Fusion presets. */
  listModels()               {
    const catalogModels = this.allModels().filter(model => this.providerAllows(model.value)
      && this.pool.list().some(layout => layout.enabled && this.eligible(layout, model.value) && this.catalog.valuesOf(layout.id)?.includes(model.value) === true))
    return [...catalogModels, ...this.customFusionModels()]
  }

  /**
   * @param model - picker model id.
   * @returns the value `session/set_config_option` accepts, or the custom preset id unchanged.
   */
  resolveModel(model        )         {
    if (this.findFusionPreset(model) !== undefined) return model
    return this.catalog.resolve(model)
  }

  /**
   * @param id - route id, option value, or custom Fusion preset id.
   * @returns the catalog or custom Fusion model, or undefined.
   */
  findModel(id        )                         {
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
  configure(patch               )              {
    const next                = { ...patch }
    if (next.displayName !== undefined) next.displayName = next.displayName.trim()
    if (next.modelDisplayNames !== undefined) {
      next.modelDisplayNames = Object.fromEntries(Object.entries(next.modelDisplayNames)
        .filter(([, value]) => typeof value === 'string' && value.trim().length > 0)
        .map(([key, value]) => [key, value.trim()]))
    }
    if (next.visibleModels !== undefined) next.visibleModels = cleanModelList(next.visibleModels)
    if (next.fusionPresets !== undefined) next.fusionPresets = normalizeFusionPresets(next.fusionPresets)
    if (next.cacheKeepalive !== undefined) {
      next.cacheKeepalive = asCacheKeepaliveMode(next.cacheKeepalive) ?? DEFAULT_CACHE_KEEPALIVE
    }
    if (next.accounts !== undefined) {
      // Resolve through the layouts first so a malformed list fails before it is adopted.
      next.accounts = buildLayouts({ home: this.config.home ?? '', accounts: next.accounts, env: this.host.env() }).map(accountProfileOf)
    }
    this.overrides = { ...this.overrides, ...next }
    if (next.accounts !== undefined) {
      this.syncAccounts()
      void this.refreshAccounts()
    }
    if ('cacheKeepalive' in next || 'engineMode' in next || 'accounts' in next) {
      this.reconcileKeepalives()
    }
    const modelsAffected = ['displayName', 'modelDisplayNames', 'contextWindow', 'visibleModels', 'accounts', 'engineMode', 'fusionPresets'].some(key => key in next)
    if (modelsAffected && !this.disposed) this.host.onModelsChanged()
    return this.status()
  }

  // ── Accounts ───────────────────────────────────────────────────────────────

  /** Rebuild layouts and slots from the declared profiles. */
          syncAccounts()       {
    const profiles = this.accountProfiles()
    const key = JSON.stringify([this.config.home ?? '', profiles])
    if (key === this.layoutKey) return
    let layouts                 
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
  async refreshAccounts()                {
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
          slotOf(id        )              {
    const slot = this.slots.get(id)
    if (slot === undefined) throw new Error(`devin-acp: account "${id}" is not configured`)
    return slot
  }

          liveSessionsOf(accountId        )         {
    let count = 0
    for (const conv of this.conversations.values()) {
      if (conv.accountId === accountId && conv.sessionId !== undefined) count++
    }
    return count
  }

          liveProxySessionsOf(accountId        )         {
    let count = 0
    for (const entry of this.proxySessions.values()) {
      if (entry.accountId === accountId) count++
    }
    return count
  }

  /**
   * Whether one account may serve a model right now (credential present,
   * model inside its allowlist and its reported catalog).
   */
          eligible(layout               , value        )          {
    if (!existsSync(layout.credentialsPath)) return false
    if (layout.visibleModels.length > 0 && !this.listed(layout.visibleModels, value)) return false
    const offered = this.catalog.valuesOf(layout.id)
    return offered === undefined || offered.includes(value)
  }

          stopSlot(slot             , reason        )       {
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

          resetConversation(conv              )       {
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
          async processFor(slot             )                      {
    if (slot.proc?.alive) return slot.proc
    if (slot.starting !== undefined) return slot.starting
    const start = async ()                      => {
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
    slot.starting = start().catch((error         ) => {
      const failure = classifyError(error)
      slot.state = 'error'
      slot.error = failure.message
      throw new LlmError(failure.message, failure.code, failure)
    }).finally(() => { slot.starting = undefined })
    return slot.starting
  }

  /** Spawn, initialize, and authenticate one ACP process inside the account's sandbox. */
          async startProcess(layout               , credential                 )                      {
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
      await proc.start(current(this.config.handshakeTimeoutMs)          )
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

          labelOf(slot             )         {
    if (slot.layout.label.length > 0) return slot.layout.label
    if (slot.layout.system) return '本机'
    return slot.meta?.identity ?? slot.layout.id
  }

          observeAccountCatalog(
    accountId        ,
    options                                        ,
    includeLevels         ,
    notify         ,
  )          {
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
          async probeCatalog(accountId        , proc            )                  {
    const cwd = join(this.home(), 'probe')
    mkdirSync(cwd, { recursive: true })
    const result = await proc.newSession({ cwd, mcpServers: [] }, { onUpdate: () => undefined }, current(this.config.sessionSetupTimeoutMs)          )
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
  async discover(accountId        )                  {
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
          scheduleLevelProbe()       {
    if (this.disposed) return
    if (this.levelProbe !== undefined) {
      this.levelProbeQueued = true
      return
    }
    this.levelProbe = this.probeLevels()
      .catch((error         ) => {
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
  async thoughtLevelsSettled()                {
    while (this.levelProbe !== undefined) await this.levelProbe
  }

  /**
   * Select every model without recorded thought levels once, on a deleted
   * probe session of an account that offers it, and record the levels the
   * agent reports. Visible models go first so the composer's effort selector
   * fills in before the rest of the catalog; progress is saved in batches, so
   * an interrupted pass resumes where it stopped.
   */
          async probeLevels()                {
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
          async probeLevelsOn(slot             , values                   )                {
    const proc = await this.processFor(slot)
    slot.probing += 1
    let unsaved = 0
    const flush = ()       => {
      if (unsaved === 0) return
      unsaved = 0
      this.saveCatalog()
      if (!this.disposed) this.host.onModelsChanged()
    }
    try {
      const cwd = join(this.home(), 'probe')
      mkdirSync(cwd, { recursive: true })
      const session = await proc.newSession({ cwd, mcpServers: [] }, { onUpdate: () => undefined }, current(this.config.sessionSetupTimeoutMs)          )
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
  async refreshPreflight()                       {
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
  async refreshModelMetadata(force = false)                {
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
  async refreshModelCacheTtls(force = false)                {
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
  async warmup(accountId         )                {
    await this.runWarmup(accountId, false)
  }

  /**
   * Startup warmup: reuse the persisted `catalog.json` for accounts already
   * covered under an unchanged CLI binary signature instead of spawning
   * discovery ACP processes on boot.
   */
  async warmupOnBoot()                {
    await this.runWarmup(undefined, true)
  }

          runWarmup(accountId                    , skipCached         )                {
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

          binary()         {
    const binary = this.preflight?.binary || this.host.command()
    if (binary.length === 0) throw new LlmError(labeled('CLI_NOT_FOUND', '未找到 devin CLI'), 'CLI_NOT_FOUND')
    return binary
  }

          sandboxSlot(accountId        )              {
    const slot = this.slotOf(accountId)
    if (slot.layout.system) throw new Error('本机账号使用这台机器的 Devin 登录：请在终端运行 `devin auth login`')
    return slot
  }

  /**
   * Start a browser sign-in for a sandboxed account.
   * @param accountId - account id.
   * @returns the sign-in URL and a terminal fallback.
   */
  async beginLogin(accountId        )                       {
    const slot = this.sandboxSlot(accountId)
    if (this.host.spawnTerminal === undefined) throw new Error('当前环境不支持浏览器登录，请改用 API Key')
    if (this.preflight === undefined) await this.refreshPreflight()
    const binary = this.binary()
    await ensureSandbox(slot.layout)
    this.cancelLogin(accountId)
    const terminal = await this.host.spawnTerminal(loginArgv(binary), slot.layout.root          , accountHelperEnv(slot.layout, this.host.env()))
    let text = ''
    terminal.output.on('data', (chunk                 ) => {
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
    const session               = { terminal }
    this.logins.set(accountId, session)
    const forget = ()       => { if (this.logins.get(accountId) === session) this.logins.delete(accountId) }
    void terminal.done.then(forget, forget)
    return { accountId, url, command: loginCommand(slot.layout, binary) }
  }

  /**
   * Finish a browser sign-in with the code the page displayed.
   * @param accountId - account id.
   * @param code - authorization code.
   * @returns whether the account now holds a credential.
   */
  async completeLogin(accountId        , code        )                       {
    const slot = this.sandboxSlot(accountId)
    const session = this.logins.get(accountId)
    if (session === undefined) return { success: false, identity: undefined, error: '没有进行中的登录，请重新点击「浏览器登录」', models: 0 }
    await session.terminal.write(`${code.trim()}\r`)
    const exited = session.terminal.done.catch(()                          => ({ code: null }))
    let timer                                           
    const timeout = new Promise           ((resolve) => {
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
  cancelLogin(accountId        )       {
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
  async setApiKey(accountId        , apiKey        )                       {
    const slot = this.sandboxSlot(accountId)
    const credential                  = { apiKey: apiKey.trim(), apiServerUrl: undefined }
    if (this.preflight === undefined) await this.refreshPreflight()
    let proc                        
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
          async adoptCredential(slot             , identity                    )                       {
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
          async readIdentity(layout               )                              {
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
  usage(sessionId        )                           {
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
  sessionTelemetry(sessionId        , hints                            )                            {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    this.syncAccounts()
    this.ensureSessionLinksLoaded()

    const liveConv = this.conversations.get(`main:${sessionId}`)
    if (liveConv?.accountId !== undefined && liveConv.sessionId !== undefined) {
      this.recordSessionLink(sessionId, liveConv.accountId, liveConv.sessionId, liveConv.model, liveConv.mode)
    }

    if (hints !== undefined && hints.length > 0) {
      const seenDbPaths = new Set        ()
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
    const items                       = []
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
  cacheTtlFor(model        , telemetry                            )                                                        {
    if ((telemetry?.cacheCreation1hTokens ?? 0) > 0) {
      return { ttlMs: EXTENDED_1H_CACHE_TTL_MS, source: '1h-write' }
    }
    const candidates = [model, this.catalog.find(model)?.value, this.catalog.find(model)?.id]
      .filter((entry)                  => typeof entry === 'string' && entry.length > 0)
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
    sessionId        ,
    telemetry                            ,
    session                      ,
  )                          {
    const liveUsage = this.sessionUsage.get(sessionId)
    const resolvedSession = session === undefined ? (liveUsage ?? null) : session
    const ka = (resolvedSession !== null && resolvedSession === liveUsage) ? this.keepaliveTargets.get(sessionId) : undefined
    const sessionMs = resolvedSession?.updatedAt ? Date.parse(resolvedSession.updatedAt) : NaN
    const dbMs = telemetry?.lastCallAtMs ?? 0
    const lastMs = resolvedSession?.mode === 'proxy'
      ? (ka !== undefined && ka.lastTouchAtMs > 0
        ? ka.lastTouchAtMs
        : (Number.isFinite(sessionMs) && sessionMs > 0 ? sessionMs : dbMs))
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
      ...ka !== undefined && (ka.timer !== undefined || ka.inFlightAbort !== undefined) ? { keepalive: true } : {},
      ...ka !== undefined && ka.pings > 0 ? { pings: ka.pings } : {},
    }
  }

  /** @returns one row per configured account. */
  accounts()                  {
    const now = Date.now()
    return this.pool.list().map((layout) => {
      const slot = this.slots.get(layout.id)
      const credential = slot?.credential
      const cooldown = this.pool.cooldown(layout.id, now)
      const source                          = credential === undefined ? 'none' : (layout.system ? 'system' : slot?.meta?.source ?? 'login')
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
          healMissingCli()       {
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
  status()              {
    this.healMissingCli()
    const allow = this.visibleModelsList()
    const availableModels                     = this.allModels().map(model => ({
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
    let state                      
    let detail        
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
    const auth                  = {
      authenticated: signedIn.length > 0,
      method: signedIn.length === 0 ? 'none' : (signedIn.every(row => row.source === 'api-key') ? 'api-key' : 'oauth'),
      summary: signedIn.length === 0 ? 'Not logged in' : `${String(signedIn.length)} account(s)`,
      credentialsPath: '',
    }
    const customModels                     = this.customFusionModels().map(model => ({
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
      cacheKeepalive: this.cacheKeepalive(),
      cacheKeepaliveModes: CACHE_KEEPALIVE_MODES,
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
          observeWindow(conv              , update                  )       {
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
          onPermission(request                      , conv              )                       {
    if (conv.dshControlled) return dshPermissionOutcome(request, conv.permissionMode ?? 'accept-edits')
    const policy = this.permissionPolicy()
    if (policy === 'auto-allow') return allowOutcome(request)
    // ask-dsh has no interactive channel on the model route yet, so it denies
    // like auto-deny: nothing runs unapproved behind the user's back.
    return denyOutcome(request)
  }

          conversationKey(options                 )         {
    const purpose = options.purpose ?? 'main'
    return `${purpose}:${typeof options.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : digest(options.messages)}`
  }

          recordSessionUsage(
    sessionId                    ,
    accountId        ,
    model        ,
    mode        ,
    usage            ,
    touchedAtMs = Date.now(),
  )       {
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
      updatedAt: new Date(touchedAtMs).toISOString(),
    })
  }

          recordFusionUsage(
    sessionId                    ,
    accountId        ,
    spec                    ,
    role                     ,
    usage                        ,
    incrementTurn         ,
    touchedAtMs = Date.now(),
  )       {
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
    const nextFusion                       = role === 'lead'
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
      updatedAt: new Date(touchedAtMs).toISOString(),
      fusion: nextFusion,
    })
  }

  /** Whether the live session already consumed a prefix of the request history. */
          prefixIntact(conv              , system        , messages                           )          {
    if (conv.sessionId === undefined || conv.proc === undefined || !conv.proc.alive) return false
    if (conv.systemDigest !== digest(system)) return false
    const known = conv.knownKeys
    if (known.length === 0 || known.length >= messages.length) return false
    return known.every((key, index) => messageKey(messages[index]                  ) === key)
  }

          static trailingInstructionIndex(messages                           )         {
    let cut = messages.length
    while (cut > 0) {
      const role = messages[cut - 1]?.role
      if (role !== 'user' && role !== 'developer' && role !== 'system') break
      cut--
    }
    return cut
  }

  /** Error raised when no account may serve a request. */
          noAccountError(model        , failures                   )           {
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
    const cooldowns = rows.map(row => row.cooldown).filter((entry)                                     => entry !== undefined)
    const soonest = cooldowns.length === 0 ? undefined : Math.min(...cooldowns.map(entry => Date.parse(entry.until)))
    const cooldownCodes = rows
      .map(row => this.pool.cooldown(row.id)?.code)
      .filter((entry)                  => entry !== undefined)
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
          proxyEntryFor(
    key        ,
    accountId        ,
    model        ,
    fixedSession                       ,
  )                    {
    const existing = this.proxySessions.get(key)
    if (
      existing !== undefined
      && existing.accountId === accountId
      && (fixedSession === undefined || existing.session === fixedSession)
    ) {
      existing.model = model
      existing.lastUsed = Date.now()
      return existing
    }
    const entry                    = {
      accountId,
      session: fixedSession ?? createProxySession(),
      model,
      evictedImages: existing?.evictedImages ?? 0,
      inFlight: 0,
      lastUsed: Date.now(),
    }
    this.proxySessions.set(key, entry)
    return entry
  }

          dropIdleProxySession(key        )       {
    const entry = this.proxySessions.get(key)
    if (
      entry !== undefined
      && entry.inFlight === 0
      && !this.conversationLocks.isLocked(key)
      && !this.isKeepaliveSeedActive(key)
    ) {
      this.proxySessions.delete(key)
    }
  }

          proxyImageBudget()                   {
    const budget                   = {}
    if (this.config.proxyMaxImages !== undefined) budget.maxImages = this.config.proxyMaxImages
    if (this.config.proxyMaxImageBytes !== undefined) budget.maxBytes = this.config.proxyMaxImageBytes
    if (this.config.proxyImageOffloadCountQuantum !== undefined) budget.countQuantum = this.config.proxyImageOffloadCountQuantum
    if (this.config.proxyImageOffloadByteQuantum !== undefined) budget.byteQuantum = this.config.proxyImageOffloadByteQuantum
    return budget
  }

  ;       async *streamProxyCall(params   
                                
                 
                              
                            
                                       
                              
                                            
                       
                                       
                               
                       
                            
                            
                          
                             
   )                               
                     
                     
                
                              
                                 
                              
                           
                    
                             
     {
    this.pauseKeepalivesForSeed(params.sessionSeed)
    this.inFlightSeeds.add(params.sessionSeed)
    const tried = new Set        ()
    const failures           = []
    const eligibility = this.catalog.resolve(params.eligibilityModel)
    const hasSessionId = typeof params.baseOptions.sessionId === 'string' && params.baseOptions.sessionId.length > 0
    const isEphemeral = (params.baseOptions.purpose ?? 'main') !== 'main' || !hasSessionId
    const stickyAccountId = params.preferredAccountId ?? this.proxySessions.get(params.sessionSeed)?.accountId
    const modelUid = this.proxyModelUid(params.model, params.effort)
    try {
      for (;;) {
        const layout = this.pool.choose(
          stickyAccountId,
          candidate => !tried.has(candidate.id) && this.eligible(candidate, eligibility),
          id => this.liveProxySessionsOf(id),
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
        const proxyEntry = this.proxyEntryFor(params.sessionSeed, layout.id, params.model, params.fixedSession)
        const proxySession = proxyEntry.session
        proxyEntry.inFlight += 1
        proxyEntry.lastUsed = Date.now()
        let switchAccount = false
        try {
          const reqOptions                  = {
            ...params.baseOptions,
            model: params.model,
            messages: [...params.messages],
            ...params.system !== undefined ? { system: params.system } : {},
            ...params.tools !== undefined ? { tools: [...params.tools] } : {},
          }
          for (let imageEvictAttempt = 0; ; imageEvictAttempt += 1) {
            const { body, retainedImages, evictedImages } = await encodeChatRequestDetailed({
              apiKey: credential.apiKey,
              version: version !== undefined && version !== 'unknown' ? version : '',
              platform: process.platform === 'win32' ? 'windows' : process.platform,
              modelUid,
              session: proxySession,
              imageBudget: { ...this.proxyImageBudget(), minEvictedImages: proxyEntry.evictedImages },
              options: reqOptions,
              resolveImage: this.safeResolveImage(),
            })
            proxyEntry.evictedImages = Math.max(proxyEntry.evictedImages, evictedImages)

            const assembler = new ProxyResponseAssembler()
            const reasoningParts           = []
            const textParts           = []
            const toolCalls                  = []
            let turnUsage                        
            let finishReason               = { kind: 'stop' }
            let yielded = false
            let retryImageEvict = false
            const signal = params.baseOptions.signal ?? new AbortController().signal
            const fetchImpl = this.host.fetchProxy
            const requestStartedAtMs = Date.now()
            let firstResponseAtMs                    

            const emitChunk = function* (chunk             )                         {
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
                  if (!yielded && retainedImages > 0 && imageEvictAttempt < 4 && isImagePayloadLimitFailure(event.failure)) {
                    const stepEvict = Math.min(retainedImages, Math.max(1, Math.ceil(retainedImages / 2)))
                    proxyEntry.evictedImages += stepEvict
                    retryImageEvict = true
                    break
                  }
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
                    requestBody: body,
                    modelUid,
                    firstResponseAtMs: firstResponseAtMs ?? requestStartedAtMs,
                  }
                }
                firstResponseAtMs ??= Date.now()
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
                switchAccount = true
              } else {
                throw new LlmError(failure.message, failure.code, failure)
              }
            }
            if (retryImageEvict) continue
            if (switchAccount) break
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
              requestBody: body,
              modelUid,
              firstResponseAtMs: firstResponseAtMs ?? requestStartedAtMs,
            }
          }
          // `switchAccount` is the only break path out of the inner loop.
          continue
        } finally {
          proxyEntry.inFlight = Math.max(0, proxyEntry.inFlight - 1)
          proxyEntry.lastUsed = Date.now()
          if (isEphemeral && proxyEntry.inFlight === 0 && this.proxySessions.get(params.sessionSeed) === proxyEntry) {
            this.proxySessions.delete(params.sessionSeed)
          }
        }
      }
    } finally {
      this.inFlightSeeds.delete(params.sessionSeed)
    }
  }

  ;       async *streamProxyFusion(options                 , spec                    )                              {
    const convKey = this.conversationKey(options)
    let state = this.fusionStates.get(convKey)
    if (state === undefined || state.specId !== spec.id) {
      this.dropIdleProxySession(`${convKey}:sidekick`)
      state = createProxyFusionState(spec.id)
      this.fusionStates.set(convKey, state)
    }
    state.inFlight = (state.inFlight ?? 0) + 1
    state.lastUsed = Date.now()

    const mapper = new BlockIndexMapper()
    const hostTools = options.tools ?? []
    let mergedUsage                        
    let countedHostTurn = false
    let lastAccountId                    
    let handoffs = 0
    let latestLeadKeepalive   
                       
                     
                         
                       
                   
                      
                      
                               
                           
                 
    const armCapturedLead = ()       => {
      if (latestLeadKeepalive !== undefined && this.host.isSubagentSession?.(latestLeadKeepalive.sessionId) !== true) {
        this.armKeepalive(latestLeadKeepalive)
      }
    }

    try {
      while (handoffs <= MAX_INTERNAL_HANDOFFS_PER_STEP) {
        if (state.phase === 'sidekick' && state.activeSidekick !== undefined) {
          const active = state.activeSidekick
          if (handoffs === 0) {
            const matchedTools = extractMatchingToolResults(options.messages, active.pendingToolCallIds)
            if (matchedTools === undefined) {
              state.activeSidekick = undefined
              this.dropIdleProxySession(`${convKey}:sidekick`)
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

          let callResult   
                             
                             
                        
                                      
                                         
                                      
                                   
                            
                                     
                       
          let sidekickFailed                    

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
            this.dropIdleProxySession(`${convKey}:sidekick`)
            state.phase = 'lead'
            handoffs += 1
            continue
          }

          if (callResult.toolCalls.length > 0 && !atStepLimit) {
            const assistantContent                 = []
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
            armCapturedLead()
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
          this.dropIdleProxySession(`${convKey}:sidekick`)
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
        this.recordFusionUsage(options.sessionId, callResult.accountId, spec, 'lead', callResult.usage, !countedHostTurn, callResult.firstResponseAtMs)
        countedHostTurn = true
        mergedUsage = mergeTokenUsage(mergedUsage, callResult.usage)

        if (callResult.finishReason.kind === 'error' || callResult.finishReason.kind === 'aborted') {
          if (typeof options.sessionId === 'string' && options.sessionId.length > 0) {
            this.stopKeepalive(options.sessionId)
          }
          if (mergedUsage !== undefined) yield { type: 'usage', usage: mergedUsage }
          yield { type: 'finish', reason: callResult.finishReason }
          return
        }

        if (typeof options.sessionId === 'string' && options.sessionId.length > 0) {
          const leadPromptTokens = ((callResult.usage?.inputTokens ?? 0) + (callResult.usage?.cacheReadTokens ?? 0) + (callResult.usage?.cacheWriteTokens ?? 0))
            || (this.sessionUsage.get(options.sessionId)?.contextTokens ?? 0)
          latestLeadKeepalive = {
            sessionId: options.sessionId,
            convKey,
            sessionSeed: `${convKey}:lead`,
            accountId: callResult.accountId,
            model: spec.leadModel,
            modelUid: callResult.modelUid,
            body: callResult.requestBody,
            firstResponseAtMs: callResult.firstResponseAtMs,
            contextTokens: leadPromptTokens,
          }
        }

        const sidekickCall = canDelegate
          ? callResult.toolCalls.find(call => call.name === FUSION_SIDEKICK_TOOL_NAME)
          : undefined
        if (sidekickCall !== undefined) {
          const assistantContent                 = []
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
          const assistantContent                 = []
          if (callResult.reasoning.length > 0) assistantContent.push({ type: 'reasoning', text: callResult.reasoning })
          if (callResult.text.length > 0) assistantContent.push({ type: 'text', text: callResult.text })
          assistantContent.push(...regularCalls)
          state.leadMessages.push(fusionAssistantMessage(options.provider, spec.leadModel, assistantContent))
        }
        state.pendingLeadToolCallIds = regularCalls.map(call => String(call.id))
        state.lastUsed = Date.now()
        armCapturedLead()
        if (mergedUsage !== undefined) yield { type: 'usage', usage: mergedUsage }
        const terminalReason = regularCalls.length > 0
          ? { kind: 'tool-calls'          }
          : (callResult.finishReason.kind === 'tool-calls' ? { kind: 'stop'          } : callResult.finishReason)
        yield { type: 'finish', reason: terminalReason }
        return
      }

      armCapturedLead()
      if (mergedUsage !== undefined) yield { type: 'usage', usage: mergedUsage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      state.inFlight = Math.max(0, (state.inFlight ?? 1) - 1)
      state.lastUsed = Date.now()
      const leadEntry = this.proxySessions.get(`${convKey}:lead`)
      if (leadEntry !== undefined) leadEntry.lastUsed = state.lastUsed
    }
  }

  ;       async *streamProxy(options                 , model        )                              {
    if (this.modelConfigsLoadedAt === 0 && this.host.fetchProto !== undefined) {
      void this.refreshModelCacheTtls(false)
    }
    const fusionSpec = resolveFusionSpec(model, this.fusionPresetsList())
    if (fusionSpec !== undefined) {
      if ((options.purpose ?? 'main') === 'main' && (options.tools?.length ?? 0) > 0) {
        yield* this.streamProxyFusion(options, fusionSpec)
        return
      }
      const sessionSeed = this.conversationKey(options)
      const single = yield* this.streamProxyCall({
        baseOptions: options,
        model: fusionSpec.leadModel,
        effort: fusionSpec.leadEffort ?? options.reasoningEffort,
        eligibilityModel: fusionSpec.custom ? fusionSpec.leadModel : model,
        messages: options.messages,
        system: options.system,
        tools: options.tools,
        sessionSeed,
        streamText: true,
        streamReasoning: true,
        streamToolCalls: true,
        deferTerminal: false,
      })
      if (single.usage !== undefined) {
        this.recordSessionUsage(options.sessionId, single.accountId, fusionSpec.id, 'proxy', single.usage, single.firstResponseAtMs)
      }
      this.finalizeProxyKeepalive(options, sessionSeed, fusionSpec.leadModel, single)
      return
    }

    const sessionSeed = this.conversationKey(options)
    const single = yield* this.streamProxyCall({
      baseOptions: options,
      model,
      effort: options.reasoningEffort,
      eligibilityModel: model,
      messages: options.messages,
      system: options.system,
      tools: options.tools,
      sessionSeed,
      streamText: true,
      streamReasoning: true,
      streamToolCalls: true,
      deferTerminal: false,
    })
    if (single.usage !== undefined) {
      this.recordSessionUsage(options.sessionId, single.accountId, model, 'proxy', single.usage, single.firstResponseAtMs)
    }
    this.finalizeProxyKeepalive(options, sessionSeed, model, single)
  }

          finalizeProxyKeepalive(
    options                 ,
    sessionSeed        ,
    model        ,
    single   
                       
                                   
                                
                             
                      
                               
     ,
  )       {
    const sessionId = options.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    if (single.finishReason.kind === 'error' || single.finishReason.kind === 'aborted') {
      this.stopKeepalive(sessionId)
      return
    }
    if ((options.purpose ?? 'main') !== 'main' || this.host.isSubagentSession?.(sessionId) === true) return
    const promptTokens = ((single.usage?.inputTokens ?? 0) + (single.usage?.cacheReadTokens ?? 0) + (single.usage?.cacheWriteTokens ?? 0))
      || (this.sessionUsage.get(sessionId)?.contextTokens ?? 0)
    this.armKeepalive({
      sessionId,
      convKey: sessionSeed,
      sessionSeed,
      accountId: single.accountId,
      model,
      modelUid: single.modelUid,
      body: single.requestBody,
      firstResponseAtMs: single.firstResponseAtMs,
      contextTokens: promptTokens,
    })
  }

          pauseKeepalivesForSeed(sessionSeed        )       {
    for (const target of this.keepaliveTargets.values()) {
      if (target.sessionSeed !== sessionSeed) continue
      if (target.timer !== undefined) {
        clearTimeout(target.timer)
        target.timer = undefined
      }
      if (target.inFlightAbort !== undefined) {
        target.inFlightAbort.abort()
        target.inFlightAbort = undefined
      }
    }
  }

          stopKeepalive(sessionId        )       {
    const target = this.keepaliveTargets.get(sessionId)
    if (target === undefined) return
    this.keepaliveTargets.delete(sessionId)
    if (target.timer !== undefined) {
      clearTimeout(target.timer)
      target.timer = undefined
    }
    if (target.inFlightAbort !== undefined) {
      target.inFlightAbort.abort()
      target.inFlightAbort = undefined
    }
  }

          clearAllKeepalives()       {
    for (const sessionId of [...this.keepaliveTargets.keys()]) {
      this.stopKeepalive(sessionId)
    }
  }

          isKeepaliveSeedActive(sessionSeed        )          {
    for (const target of this.keepaliveTargets.values()) {
      if (target.sessionSeed === sessionSeed && (target.timer !== undefined || target.inFlightAbort !== undefined)) {
        return true
      }
    }
    return false
  }

          isKeepaliveConvKeyActive(convKey        )          {
    for (const target of this.keepaliveTargets.values()) {
      if (target.convKey === convKey && (target.timer !== undefined || target.inFlightAbort !== undefined)) {
        return true
      }
    }
    return false
  }

          armKeepalive(input   
                     
                   
                       
                     
                 
                    
                    
                             
                         
   )       {
    this.stopKeepalive(input.sessionId)
    if (this.disposed || this.engineMode() !== 'proxy' || this.cacheKeepalive() === 'off') return
    const minContext = this.host.keepaliveTiming?.minContextTokens ?? DEFAULT_KEEPALIVE_MIN_CONTEXT_TOKENS
    if (input.contextTokens < minContext) return

    const target                  = {
      sessionId: input.sessionId,
      convKey: input.convKey,
      sessionSeed: input.sessionSeed,
      accountId: input.accountId,
      model: input.model,
      modelUid: input.modelUid,
      body: input.body,
      idleSinceMs: Date.now(),
      lastTouchAtMs: input.firstResponseAtMs,
      pings: 0,
      timer: undefined,
      inFlightAbort: undefined,
    }
    this.keepaliveTargets.set(input.sessionId, target)

    const maxSessions = Math.max(1, this.host.keepaliveTiming?.maxSessions ?? MAX_KEEPALIVE_SESSIONS)
    while (this.keepaliveTargets.size > maxSessions) {
      let oldest                             
      for (const candidate of this.keepaliveTargets.values()) {
        if (candidate === target) continue
        if (oldest === undefined || candidate.idleSinceMs < oldest.idleSinceMs) oldest = candidate
      }
      if (oldest === undefined) break
      this.stopKeepalive(oldest.sessionId)
    }

    this.scheduleNextKeepalive(target)
  }

          scheduleNextKeepalive(target                 )       {
    if (target.timer !== undefined) {
      clearTimeout(target.timer)
      target.timer = undefined
    }
    if (this.disposed || this.keepaliveTargets.get(target.sessionId) !== target) return
    const mode = this.cacheKeepalive()
    if (this.engineMode() !== 'proxy' || mode === 'off') {
      this.stopKeepalive(target.sessionId)
      return
    }
    const budgetMs = cacheKeepaliveBudgetMs(mode)
    const { ttlMs } = this.cacheTtlFor(target.model)
    if (target.lastTouchAtMs + ttlMs >= target.idleSinceMs + budgetMs || Date.now() - target.idleSinceMs >= budgetMs) {
      // Cache already outlives the configured idle budget; release the request snapshot cleanly.
      target.body = new Uint8Array(0)
      return
    }
    const leadMs = this.host.keepaliveTiming?.leadMs ?? KEEPALIVE_SAFETY_LEAD_MS
    const minIntervalMs = this.host.keepaliveTiming?.minIntervalMs ?? MIN_KEEPALIVE_INTERVAL_MS
    const intervalMs = Math.max(minIntervalMs, ttlMs - leadMs)
    const delayMs = Math.max(1, target.lastTouchAtMs + intervalMs - Date.now())
    target.timer = setTimeout(() => {
      target.timer = undefined
      this.launchKeepalivePing(target)
    }, delayMs)
    target.timer.unref?.()
  }

          launchKeepalivePing(target                 )       {
    let task               
    task = this.runKeepalivePing(target).catch(() => undefined).finally(() => {
      this.keepaliveTasks.delete(task)
    })
    this.keepaliveTasks.add(task)
  }

          async runKeepalivePing(target                 )                {
    if (
      this.disposed
      || this.keepaliveTargets.get(target.sessionId) !== target
      || this.inFlightSeeds.has(target.sessionSeed)
    ) return
    if (this.engineMode() !== 'proxy' || this.cacheKeepalive() === 'off' || target.body.length === 0) {
      this.stopKeepalive(target.sessionId)
      return
    }
    const slot = this.slots.get(target.accountId)
    const credential = slot?.credential
    if (slot === undefined || !slot.layout.enabled || credential === undefined || this.pool.cooldown(target.accountId) !== undefined) {
      this.stopKeepalive(target.sessionId)
      return
    }

    const attemptPing = async (maxTokens                          
                                                                      
                                   
    ) => {
      const controller = new AbortController()
      target.inFlightAbort = controller
      const timeout = setTimeout(() => controller.abort(), KEEPALIVE_PING_TIMEOUT_MS)
      timeout.unref?.()
      let firstDeltaAtMs                    
      let pingUsage                        
      try {
        const pingBody = buildKeepalivePingBody(target.body, maxTokens)
        for await (const event of streamChat({
          endpoint: credential.apiServerUrl,
          apiKey: credential.apiKey,
          body: pingBody,
          signal: controller.signal,
          ...(this.host.fetchProxy !== undefined ? { fetchImpl: this.host.fetchProxy } : {}),
        })) {
          if (event.type === 'failure') {
            return { ok: false, code: event.failure.code }
          }
          firstDeltaAtMs ??= Date.now()
          if (event.delta.usage !== undefined) pingUsage = event.delta.usage
          if (maxTokens === null) {
            controller.abort()
            return { ok: true, touchAtMs: firstDeltaAtMs, usage: pingUsage }
          }
        }
        if (firstDeltaAtMs === undefined) return { ok: false, code: 'EMPTY_RESPONSE' }
        return { ok: true, touchAtMs: firstDeltaAtMs, usage: pingUsage }
      } catch {
        return { ok: false, code: 'TRANSPORT' }
      } finally {
        clearTimeout(timeout)
        if (target.inFlightAbort === controller) target.inFlightAbort = undefined
      }
    }

    const useFullMaxTokens = this.fullMaxTokensKeepaliveModels.has(target.modelUid)
    let outcome = await attemptPing(useFullMaxTokens ? null : 1)
    if (
      !outcome.ok
      && outcome.code === 'CLIENT'
      && !useFullMaxTokens
      && !this.disposed
      && this.keepaliveTargets.get(target.sessionId) === target
      && !this.inFlightSeeds.has(target.sessionSeed)
    ) {
      this.fullMaxTokensKeepaliveModels.add(target.modelUid)
      outcome = await attemptPing(null)
    }

    if (
      this.disposed
      || this.keepaliveTargets.get(target.sessionId) !== target
      || this.inFlightSeeds.has(target.sessionSeed)
    ) return

    if (!outcome.ok) {
      this.stopKeepalive(target.sessionId)
      return
    }
    if (outcome.usage !== undefined && (outcome.usage.cacheReadTokens ?? 0) === 0 && (outcome.usage.inputTokens ?? 0) > 0) {
      this.stopKeepalive(target.sessionId)
      return
    }

    target.pings += 1
    target.lastTouchAtMs = outcome.touchAtMs
    if (outcome.usage !== undefined) {
      const pingTotal = outcome.usage.totalTokens
        ?? ((outcome.usage.inputTokens ?? 0) + (outcome.usage.outputTokens ?? 0) + (outcome.usage.cacheReadTokens ?? 0) + (outcome.usage.cacheWriteTokens ?? 0))
      slot.usage.inputTokens += outcome.usage.inputTokens ?? 0
      slot.usage.outputTokens += outcome.usage.outputTokens ?? 0
      slot.usage.totalTokens += pingTotal
    }
    const prevUsage = this.sessionUsage.get(target.sessionId)
    if (prevUsage !== undefined) {
      this.sessionUsage.set(target.sessionId, {
        ...prevUsage,
        updatedAt: new Date(outcome.touchAtMs).toISOString(),
      })
    }
    const ps = this.proxySessions.get(target.sessionSeed)
    if (ps !== undefined) ps.lastUsed = Date.now()
    const fs = this.fusionStates.get(target.convKey)
    if (fs !== undefined) fs.lastUsed = Date.now()
    this.scheduleNextKeepalive(target)
  }

          reconcileKeepalives()       {
    if (this.engineMode() !== 'proxy' || this.cacheKeepalive() === 'off') {
      this.clearAllKeepalives()
      return
    }
    for (const target of [...this.keepaliveTargets.values()]) {
      if (target.inFlightAbort === undefined && target.body.length > 0) {
        this.scheduleNextKeepalive(target)
      }
    }
  }

  /**
   * Upstream model uid for a proxy call. Fusion pairings keep the catalog value;
   * other models replace the trailing thought level with the requested effort.
   */
          proxyModelUid(value        , requested                    )         {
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
  async *stream(options                 )                              {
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
  ;       async *streamLocked(options                 , key        )                              {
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
    const isSubagent = !isOneShot && this.host.isSubagentSession?.(options.sessionId          ) === true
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
    const tried = new Set        ()
    const failures           = []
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
        let lastFinishKind                                  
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
  ;       async *streamOn(slot             , conv              , options                 , model        )                              {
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

    let turn         
    let promptBlocks                    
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
      const result = await proc.newSession({ cwd: effectiveCwd, mcpServers: [] }, { onUpdate: () => undefined, onPermission: request => this.onPermission(request, conv) }, current(this.config.sessionSetupTimeoutMs)          )
      conv.proc = proc
      conv.sessionId = result.sessionId
      conv.knownKeys = []
      conv.model = modelOptionOf(result.configOptions)?.currentValue
      conv.mode = undefined
      conv.availableModes = result.modes?.availableModes
        ?.map(mode => mode.id)
        .filter((id)               => typeof id === 'string' && id.length > 0)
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
    const sessionMode            = unavailable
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
    }).then(result => result, (error         ) => error)
    conv.turn = turn
    const onAbort = ()       => turn.abort({ message: '已取消', code: 'CLIENT_ABORT' })
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const usedModel = conv.model ?? model
    const usedMode = conv.mode ?? wantedMode
    let turnUsage                        
    let produced = false
    let terminalKind                                  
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
          thoughtFor(value        , requested                    )                     {
    const model = this.catalog.find(value)
    if (model === undefined || model.efforts.length === 0) return undefined
    const wanted = asEffort(requested) ?? model.defaultEffort
    return wanted === undefined ? undefined : this.catalog.thoughtValue(model, nearestEffort(wanted, model.efforts))
  }

          safeResolveImage()                {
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
          async evictIfNeeded(keep              )                {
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

          proxyStickyTtlMs(model        )         {
    const mainTtl = this.config.idleSessionTtlMs
    if (mainTtl < DEFAULT_PROMPT_CACHE_TTL_MS) return mainTtl
    return Math.max(mainTtl, this.cacheTtlFor(model).ttlMs)
  }

          isProxyEntryBusy(key        , entry                   )          {
    if (entry.inFlight > 0 || this.conversationLocks.isLocked(key) || this.isKeepaliveSeedActive(key)) return true
    const match = /^(.*):(lead|sidekick)$/.exec(key)
    if (match === null) return false
    const baseKey = match[1]          
    const role = match[2]                       
    if (this.conversationLocks.isLocked(baseKey)) return true
    const fusion = this.fusionStates.get(baseKey)
    if (fusion === undefined) return false
    return (fusion.inFlight ?? 0) > 0 || role === 'lead' || fusion.activeSidekick !== undefined
  }

          evictExcessIdleEntries                                (
    map                ,
    maxIdle        ,
    isIdle                                    ,
    onDelete                        ,
  )       {
    const idle                = []
    for (const [key, value] of map.entries()) {
      if (isIdle(key, value)) idle.push([key, value])
    }
    if (idle.length <= maxIdle) return
    idle.sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    for (const [key] of idle.slice(0, idle.length - maxIdle)) {
      map.delete(key)
      onDelete?.(key)
    }
  }

  /** Periodic sweep: retire idle conversations and idle account processes. */
          sweep()       {
    const mainTtl = this.config.idleSessionTtlMs
    const lowMem = availableMemoryBytes(this.host.availableMemory) < LOW_MEMORY_BYTES
    const effectiveMainTtl = lowMem ? Math.min(mainTtl, LOW_MEMORY_IDLE_TTL_MS) : mainTtl
    const subTtl = this.config.subagentSessionTtlMs ?? DEFAULT_SUBAGENT_SESSION_TTL_MS
    const effectiveProcTtl = lowMem ? Math.min(this.config.idleProcessTtlMs, LOW_MEMORY_IDLE_TTL_MS) : this.config.idleProcessTtlMs
    const now = Date.now()
    for (const conv of [...this.conversations.values()]) {
      if (conv.opening || (conv.turn !== undefined && !conv.turn.isFinished) || this.conversationLocks.isLocked(conv.key)) continue
      const ttl = conv.isSubagent === true ? Math.min(effectiveMainTtl, subTtl) : effectiveMainTtl
      if (now - conv.lastUsed > ttl) {
        this.resetConversation(conv)
        this.conversations.delete(conv.key)
      }
    }
    for (const [key, state] of [...this.fusionStates.entries()]) {
      if ((state.inFlight ?? 0) > 0 || this.conversationLocks.isLocked(key) || this.isKeepaliveConvKeyActive(key)) continue
      const spec = resolveFusionSpec(state.specId, this.fusionPresetsList())
      const ttl = this.proxyStickyTtlMs(spec?.leadModel ?? state.specId)
      if (now - state.lastUsed > ttl) {
        this.fusionStates.delete(key)
        this.dropIdleProxySession(`${key}:lead`)
        this.dropIdleProxySession(`${key}:sidekick`)
      }
    }
    this.evictExcessIdleEntries(
      this.fusionStates,
      MAX_IDLE_FUSION_STATES,
      (key, state) => (state.inFlight ?? 0) === 0 && !this.conversationLocks.isLocked(key) && !this.isKeepaliveConvKeyActive(key),
      (key) => {
        this.dropIdleProxySession(`${key}:lead`)
        this.dropIdleProxySession(`${key}:sidekick`)
      },
    )
    for (const [key, entry] of [...this.proxySessions.entries()]) {
      if (this.isProxyEntryBusy(key, entry)) continue
      if (now - entry.lastUsed > this.proxyStickyTtlMs(entry.model)) {
        this.proxySessions.delete(key)
      }
    }
    this.evictExcessIdleEntries(
      this.proxySessions,
      MAX_IDLE_PROXY_SESSIONS,
      (key, entry) => !this.isProxyEntryBusy(key, entry),
    )
    for (const [sessionId, target] of [...this.keepaliveTargets.entries()]) {
      if (target.timer === undefined && target.inFlightAbort === undefined && now - target.lastTouchAtMs > effectiveMainTtl) {
        this.keepaliveTargets.delete(sessionId)
      }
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
  dispose()                {
    this.disposing ??= this.disposeOnce()
    return this.disposing
  }

          async disposeOnce()                {
    this.disposed = true
    this.clearAllKeepalives()
    if (this.sweeper !== undefined) {
      clearInterval(this.sweeper)
      this.sweeper = undefined
    }
    for (const id of [...this.logins.keys()]) this.cancelLogin(id)
    if (this.warmingTask !== undefined) await this.warmingTask.catch(() => undefined)
    if (this.preflightTask !== undefined) await this.preflightTask.catch(() => undefined)
    if (this.metadataTask !== undefined) await this.metadataTask.catch(() => undefined)
    if (this.modelConfigsTask !== undefined) await this.modelConfigsTask.catch(() => undefined)
    await Promise.allSettled([...this.keepaliveTasks])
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


//# sourceURL=../src/runtime.ts