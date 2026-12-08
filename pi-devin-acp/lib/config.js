/**
 * Pure TypeScript configuration schema, JSON persistence (`~/.pi/agent/devin-acp.json`
 * or `$PI_DEVIN_ACP_CONFIG`), and optional explicit DSH account import.
 * @module pi-devin-acp/config
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { LEGACY_FALLBACK_IDS } from './catalog.js'

/** Current shape version of the stored configuration (`configVersion`). */
export const CONFIG_VERSION = 1

/** Devin ACP session modes (probed from the `mode` configuration option). */
export const MODES = ['ask', 'plan', 'accept-edits', 'smart', 'bypass']         
/** One Devin ACP session mode. */
                                              

/** Mode selector behavior: `auto` maps the session mode per request. */
export const MODE_SELECTORS = ['auto', ...MODES]         
/** One mode selector. */
                                                          

/** How the extension answers the Devin agent's `session/request_permission` calls. */
export const PERMISSION_POLICIES = ['auto-allow', 'ask-dsh', 'auto-deny']         
/** One permission policy. */
                                                                   

/**
 * How a turn reaches a model:
 * - `native`: launch `devin acp` and let the Devin agent run its workspace tools.
 * - `proxy`: call `GetChatMessage` directly with the account key so Pi executes every tool.
 */
export const ENGINE_MODES = ['native', 'proxy']         
/** One engine mode. */
                                                      

/** Proxy prompt-cache keepalive retention options. */
export const CACHE_KEEPALIVE_MODES = ['off', '30m', '2h', 'always']         
/** One proxy prompt-cache keepalive mode. */
                                                                       
/** Default proxy prompt-cache keepalive window. */
export const DEFAULT_CACHE_KEEPALIVE                     = '30m'

/** One declared Devin account of the pool. */
                                 
                                                                                                   
            
                                                 
                     
                                                                        
                  
                                                                                                                          
                  
                                                                                                          
                         
                                                                         
                   
                                                               
                 
 

export const CUSTOM_FUSION_PREFIX = 'custom-fusion-'
export const DEFAULT_MAX_SIDEKICK_STEPS = 0
export const MAX_FUSION_PRESETS = 32
export const MAX_SIDEKICK_PROMPT_CHARS = 1000
export const DEFAULT_PROXY_MAX_IMAGES = 20
export const DEFAULT_PROXY_MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const DEFAULT_PROXY_IMAGE_OFFLOAD_COUNT_QUANTUM = 5
export const DEFAULT_PROXY_IMAGE_OFFLOAD_BYTE_QUANTUM = 4 * 1024 * 1024
const CUSTOM_FUSION_RE = /^custom-fusion-[a-z0-9][a-z0-9._-]{0,63}$/

/** One custom Lead + Sidekick Fusion pairing (active in proxy mode). */
                               
                                                                                        
            
                                                                   
              
                                                   
                   
                                                                               
                     
                                    
                       
                                                                               
                         
                                                                                                     
                           
                                                                           
                         
                                                                         
                  
 

/** Whether `id` is a valid custom proxy-Fusion identifier (`custom-fusion-...`). */
export function isCustomFusionId(id        )          {
  return CUSTOM_FUSION_RE.test(id)
}

/**
 * Derive a unique valid `custom-fusion-<slug>` id from a name or model pair.
 * @param raw - seed label.
 * @param existingIds - ids already taken in the configuration.
 * @returns a unique id matching {@link isCustomFusionId}.
 */
export function slugifyFusionPresetId(raw        , existingIds                     )         {
  const baseSlug = raw
    .toLowerCase()
    .replace(/^custom-fusion-/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, 40) || 'preset'
  const candidate = `${CUSTOM_FUSION_PREFIX}${baseSlug}`
  if (!existingIds.has(candidate) && isCustomFusionId(candidate)) return candidate
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${String(i)}`
    const numbered = `${CUSTOM_FUSION_PREFIX}${baseSlug.slice(0, Math.max(1, 50 - suffix.length))}${suffix}`
    if (!existingIds.has(numbered) && isCustomFusionId(numbered)) return numbered
  }
  return `${CUSTOM_FUSION_PREFIX}${Date.now().toString(36)}`
}

/** Validated extension configuration. */
                         
                                            
                  
                                                                  
                     
                                                             
                                           
                                                                                                       
                 
                                                                         
                             
                                                                                                                                    
              
                                                                                                
                            
                                                                                
                       
                                              
                        
                                                                                       
                                    
                                                                                        
                           
                                                                                                     
                                    
                                                                                   
                       
                                                                           
                         
                                                                  
                               
                                                                                       
                         
                                                                                                            
                             
                                                                            
                                        
                                                                           
                                       
                                                                            
                       
                                         
                        
                                                                                       
                         
                                                                 
                          
                                                                          
                              
                                                                                             
                          
                                                    
                            
                                                    
                               
                                                                         
                 
 

/**
 * Resolve Pi's agent configuration directory (`$PI_CODING_AGENT_DIR` or `~/.pi/agent`).
 * @returns absolute Pi agent directory path.
 */
export function getPiAgentDir()         {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim()
  if (envDir !== undefined && envDir.length > 0) return resolve(envDir)
  return join(homedir(), '.pi', 'agent')
}

/**
 * Resolve the persisted JSON config file path (`$PI_DEVIN_ACP_CONFIG` or
 * `~/.pi/agent/devin-acp.json`).
 * @returns absolute config file path.
 */
export function getConfigPath()         {
  const override = process.env.PI_DEVIN_ACP_CONFIG?.trim()
  if (override !== undefined && override.length > 0) return resolve(override)
  return join(getPiAgentDir(), 'devin-acp.json')
}

/**
 * Resolve the isolated Devin cache/home directory (`$PI_DEVIN_ACP_HOME` or
 * `~/.pi/agent/devin-acp`).
 * @returns absolute home directory path.
 */
export function getPluginHomeDir()         {
  const override = process.env.PI_DEVIN_ACP_HOME?.trim()
  if (override !== undefined && override.length > 0) return resolve(override)
  return join(getPiAgentDir(), 'devin-acp')
}

const UNSAFE_DICT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isRecord(value         )                                   {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringValue(value         , fallback        )         {
  return typeof value === 'string' ? value : fallback
}

function nonEmptyString(value         , fallback        )         {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

function booleanValue(value         , fallback         )          {
  return typeof value === 'boolean' ? value : fallback
}

function intInRange(value         , min        , max        , fallback        )         {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.trunc(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

function stringArray(value         )           {
  if (!Array.isArray(value)) return []
  return value.filter((item)                 => typeof item === 'string')
}

function stringDict(value         )                         {
  const out                         = {}
  if (!isRecord(value)) return out
  for (const [key, item] of Object.entries(value)) {
    if (!UNSAFE_DICT_KEYS.has(key) && typeof item === 'string') out[key] = item
  }
  return out
}

function normalizedDisplayNames(value         )                         {
  const out                         = {}
  if (!isRecord(value)) return out
  for (const [key, item] of Object.entries(value)) {
    if (UNSAFE_DICT_KEYS.has(key) || typeof item !== 'string') continue
    const cleanKey = key.trim()
    const cleanVal = item.trim()
    if (cleanKey.length > 0 && cleanVal.length > 0) out[cleanKey] = cleanVal
  }
  return out
}

function parseAccountEntry(raw         )                             {
  if (!isRecord(raw)) return undefined
  const profile                 = {
    id: stringValue(raw.id, ''),
    displayName: stringValue(raw.displayName, ''),
    enabled: booleanValue(raw.enabled, true),
    visibleModels: stringArray(raw.visibleModels),
    priority: intInRange(raw.priority, 1, 999, 1),
    weight: intInRange(raw.weight, 1, 100, 1),
  }
  if (raw.system === true) profile.system = true
  return profile
}

function parseFusionPresetEntry(raw         )                           {
  if (!isRecord(raw)) return undefined
  const leadModel = typeof raw.leadModel === 'string' ? raw.leadModel.trim() : ''
  const sidekickModel = typeof raw.sidekickModel === 'string' ? raw.sidekickModel.trim() : ''
  if (leadModel.length === 0 || sidekickModel.length === 0) return undefined
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : ''
  const leadEffort = typeof raw.leadEffort === 'string' && raw.leadEffort.trim().length > 0 ? raw.leadEffort.trim() : undefined
  const sidekickEffort = typeof raw.sidekickEffort === 'string' && raw.sidekickEffort.trim().length > 0 ? raw.sidekickEffort.trim() : undefined
  const rawPrompt = typeof raw.sidekickPrompt === 'string' ? raw.sidekickPrompt.trim() : ''
  const sidekickPrompt = rawPrompt.length > MAX_SIDEKICK_PROMPT_CHARS ? rawPrompt.slice(0, MAX_SIDEKICK_PROMPT_CHARS) : rawPrompt
  const maxSidekickSteps = intInRange(raw.maxSidekickSteps, 0, 100, DEFAULT_MAX_SIDEKICK_STEPS)
  return {
    id: isCustomFusionId(rawId) ? rawId : '',
    name: typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '',
    leadModel,
    ...leadEffort !== undefined ? { leadEffort } : {},
    sidekickModel,
    ...sidekickEffort !== undefined ? { sidekickEffort } : {},
    ...maxSidekickSteps > 0 ? { maxSidekickSteps } : {},
    ...sidekickPrompt.length > 0 ? { sidekickPrompt } : {},
    enabled: booleanValue(raw.enabled, true),
  }
}

/**
 * Default configuration baseline when no persisted file exists.
 * @returns validated baseline configuration.
 */
export function defaultConfig()         {
  return {
    provider: 'devin',
    displayName: 'Devin',
    modelDisplayNames: {},
    command: '',
    env: {},
    home: '',
    accounts: [],
    configVersion: 0,
    engineMode: 'native',
    cacheKeepalive: DEFAULT_CACHE_KEEPALIVE,
    defaultMode: 'auto',
    permissionPolicy: 'auto-allow',
    contextWindow: 0,
    visibleModels: [],
    fusionPresets: [],
    quotaEnabled: true,
    quotaRefreshMs: 120_000,
    maxLiveSessions: 8,
    idleSessionTtlMs: 480_000,
    subagentSessionTtlMs: 45_000,
    idleProcessTtlMs: 120_000,
    handshakeTimeoutMs: 20_000,
    sessionSetupTimeoutMs: 60_000,
    warmup: true,
  }
}

/**
 * Validate and normalize an arbitrary JSON object into a complete {@link Config}.
 * Retired `'bridge'` engine values coerce cleanly to `'proxy'`.
 * @param raw - parsed config object.
 * @returns validated config.
 */
export function validateConfig(raw         )         {
  const base = defaultConfig()
  const rec = isRecord(raw) ? raw : {}
  const rawAccounts = Array.isArray(rec.accounts)
    ? rec.accounts.map(parseAccountEntry).filter((entry)                          => entry !== undefined)
    : base.accounts
  const rawFusionPresets = Array.isArray(rec.fusionPresets)
    ? rec.fusionPresets.slice(0, MAX_FUSION_PRESETS).map(parseFusionPresetEntry).filter((entry)                        => entry !== undefined)
    : base.fusionPresets

  const rawEngine = rec.engineMode
  const engineMode             = rawEngine === 'bridge'
    ? 'proxy'
    : (asEngineMode(rawEngine) ?? base.engineMode)

  return {
    provider: nonEmptyString(rec.provider, base.provider),
    displayName: typeof rec.displayName === 'string' ? rec.displayName.trim() : base.displayName,
    modelDisplayNames: normalizedDisplayNames(rec.modelDisplayNames),
    command: stringValue(rec.command, base.command),
    env: stringDict(rec.env),
    home: stringValue(rec.home, base.home),
    accounts: rawAccounts,
    configVersion: intInRange(rec.configVersion, 0, Number.MAX_SAFE_INTEGER, base.configVersion),
    engineMode,
    cacheKeepalive: asCacheKeepaliveMode(rec.cacheKeepalive) ?? base.cacheKeepalive,
    defaultMode: asModeSelector(rec.defaultMode) ?? base.defaultMode,
    permissionPolicy: asPermissionPolicy(rec.permissionPolicy) ?? base.permissionPolicy,
    contextWindow: intInRange(rec.contextWindow, 0, 2_097_152, base.contextWindow),
    visibleModels: stringArray(rec.visibleModels),
    fusionPresets: rawFusionPresets,
    ...(typeof rec.proxyMaxImages === 'number' ? { proxyMaxImages: intInRange(rec.proxyMaxImages, 1, 1000, DEFAULT_PROXY_MAX_IMAGES) } : {}),
    ...(typeof rec.proxyMaxImageBytes === 'number' ? { proxyMaxImageBytes: intInRange(rec.proxyMaxImageBytes, 1024, 512 * 1024 * 1024, DEFAULT_PROXY_MAX_IMAGE_BYTES) } : {}),
    ...(typeof rec.proxyImageOffloadCountQuantum === 'number' ? { proxyImageOffloadCountQuantum: intInRange(rec.proxyImageOffloadCountQuantum, 1, 1000, DEFAULT_PROXY_IMAGE_OFFLOAD_COUNT_QUANTUM) } : {}),
    ...(typeof rec.proxyImageOffloadByteQuantum === 'number' ? { proxyImageOffloadByteQuantum: intInRange(rec.proxyImageOffloadByteQuantum, 1024, 512 * 1024 * 1024, DEFAULT_PROXY_IMAGE_OFFLOAD_BYTE_QUANTUM) } : {}),
    quotaEnabled: booleanValue(rec.quotaEnabled, base.quotaEnabled),
    quotaRefreshMs: intInRange(rec.quotaRefreshMs, 5_000, 86_400_000, base.quotaRefreshMs),
    maxLiveSessions: intInRange(rec.maxLiveSessions, 1, 64, base.maxLiveSessions),
    idleSessionTtlMs: intInRange(rec.idleSessionTtlMs, 10_000, Number.MAX_SAFE_INTEGER, base.idleSessionTtlMs),
    subagentSessionTtlMs: intInRange(rec.subagentSessionTtlMs, 5_000, Number.MAX_SAFE_INTEGER, base.subagentSessionTtlMs),
    idleProcessTtlMs: intInRange(rec.idleProcessTtlMs, 10_000, Number.MAX_SAFE_INTEGER, base.idleProcessTtlMs),
    handshakeTimeoutMs: intInRange(rec.handshakeTimeoutMs, 1_000, Number.MAX_SAFE_INTEGER, base.handshakeTimeoutMs),
    sessionSetupTimeoutMs: intInRange(rec.sessionSetupTimeoutMs, 5_000, Number.MAX_SAFE_INTEGER, base.sessionSetupTimeoutMs),
    warmup: booleanValue(rec.warmup, base.warmup),
  }
}

/** Values a boot migration changes. */
                            
                            
                         
                       
 

/**
 * Migrate a configuration that predates the account pool: the machine login
 * becomes the first account, and an allowlist made only of the old static
 * fallback ids is cleared so the live catalog shows in full.
 * @param stored - stored values.
 * @returns the migrated values, or undefined when the file is already current.
 */
export function migrateConfig(stored                                                                                )                        {
  if (stored.configVersion >= CONFIG_VERSION) return undefined
  const legacyAllowlist = stored.visibleModels.length > 0 && stored.visibleModels.every(id => LEGACY_FALLBACK_IDS.includes(id))
  return {
    accounts: stored.accounts.length > 0
      ? stored.accounts
      : [{ id: 'default', displayName: '', enabled: true, system: true, visibleModels: [], priority: 1, weight: 1 }],
    visibleModels: legacyAllowlist ? [] : stored.visibleModels,
    configVersion: CONFIG_VERSION,
  }
}

/**
 * Read and validate the persisted config JSON from disk (or return defaults when absent).
 * @param configPath - optional path override (defaults to {@link getConfigPath}).
 * @returns validated config, resolved path, whether the file existed, and any parse warning.
 */
export function loadConfigFile(configPath         = getConfigPath())   
                
              
                  
                  
  {
  if (!existsSync(configPath)) {
    return { config: defaultConfig(), path: configPath, existed: false }
  }
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'))           
    return { config: validateConfig(raw), path: configPath, existed: true }
  } catch (error) {
    return {
      config: defaultConfig(),
      path: configPath,
      existed: true,
      warning: `devin-acp: failed to read config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Atomically write a validated {@link Config} JSON file to disk (`0o600`).
 * @param config - configuration to persist.
 * @param configPath - destination path (defaults to {@link getConfigPath}).
 */
export function saveConfigFile(config        , configPath         = getConfigPath())       {
  const validated = validateConfig(config)
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmpPath, configPath)
}

/** Result of importing non-system accounts from an existing DSH installation. */
                                          
                            
                   
                   
 

function unquoteYamlScalar(raw        )         {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        return JSON.parse(trimmed)          
      } catch {
        return trimmed.slice(1, -1)
      }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'")
    }
  }
  return trimmed
}

function parseInlineStringArray(raw        )           {
  const inner = raw.trim().slice(1, -1).trim()
  if (inner.length === 0) return []
  return inner.split(',').map(part => unquoteYamlScalar(part)).filter(Boolean)
}

function assignYamlAccountProp(target                         , expr        )       {
  const match = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(expr)
  if (match === null) return
  const key = match[1] 
  const raw = match[2] .trim()
  if (key === 'enabled' || key === 'system') {
    target[key] = raw === 'true'
  } else if (key === 'priority' || key === 'weight') {
    const n = Number(raw)
    if (Number.isFinite(n)) target[key] = n
  } else if (key === 'visibleModels' && raw.startsWith('[')) {
    target[key] = parseInlineStringArray(raw)
  } else if (key === 'id' || key === 'displayName') {
    target[key] = unquoteYamlScalar(raw)
  }
}

function findDevinYamlAccounts(text        )                   {
  const lines = text.split(/\r?\n/)
  const out                   = []
  let inDevinSection = false
  let sectionIndent = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const stripped = line.trim()
    if (stripped.length === 0 || stripped.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (/^-\s*id:\s*llm-devin-acp\b/.test(stripped) || /^name:\s*['"]?dsh-llm-devin-acp['"]?\s*$/.test(stripped)) {
      inDevinSection = true
      sectionIndent = Math.max(0, indent - (stripped.startsWith('-') ? 0 : 2))
      continue
    }
    if (inDevinSection && indent <= sectionIndent && stripped.startsWith('- ')) {
      inDevinSection = false
    }
    if (!inDevinSection) continue
    const headerMatch = /^(\s*)accounts:\s*(?:\[(.*)\])?\s*$/.exec(line)
    if (headerMatch === null) continue
    if (headerMatch[2] !== undefined && headerMatch[2].trim().length === 0) continue
    const baseIndent = headerMatch[1] .length
    let currentItem                                     
    let currentIndent = -1
    let nestedArrayKey                             

    const flush = ()       => {
      if (currentItem !== undefined) {
        const parsed = parseAccountEntry(currentItem)
        if (parsed !== undefined) out.push(parsed)
      }
      currentItem = undefined
      nestedArrayKey = undefined
    }

    for (let j = i + 1; j < lines.length; j++) {
      const sub = lines[j] ?? ''
      const subStripped = sub.trim()
      if (subStripped.length === 0 || subStripped.startsWith('#')) continue
      const subIndent = sub.length - sub.trimStart().length
      if (subIndent <= baseIndent && !subStripped.startsWith('-')) break

      const itemStart = /^(\s*)-\s*(.*)$/.exec(sub)
      if (itemStart !== null && (currentIndent < 0 || itemStart[1] .length <= currentIndent)) {
        flush()
        currentIndent = itemStart[1] .length
        currentItem = { visibleModels: [] }
        const inlineProp = itemStart[2] .trim()
        if (inlineProp.length > 0) assignYamlAccountProp(currentItem, inlineProp)
        continue
      }
      if (currentItem === undefined) continue
      if (nestedArrayKey === 'visibleModels' && subStripped.startsWith('- ')) {
        const val = unquoteYamlScalar(subStripped.slice(2))
        if (val.length > 0) (currentItem.visibleModels            ).push(val)
        continue
      }
      nestedArrayKey = undefined
      const fieldMatch = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(subStripped)
      if (fieldMatch === null) continue
      const key = fieldMatch[1] 
      const val = fieldMatch[2] .trim()
      if (key === 'visibleModels' && (val.length === 0 || val.startsWith('['))) {
        if (val.startsWith('[')) currentItem.visibleModels = parseInlineStringArray(val)
        else nestedArrayKey = 'visibleModels'
        continue
      }
      assignYamlAccountProp(currentItem, `${key}: ${val}`)
    }
    flush()
  }
  return out
}

/**
 * Import non-system accounts from an existing DeepSeek Harness installation
 * (`~/.dsh/cache/devin-acp/accounts` and DSH profile patches) on explicit user
 * request (`/devin accounts import-dsh`). Copies credentials into the Pi
 * plugin home without modifying `~/.dsh/`.
 * @param options.dshHome - optional DSH home override (defaults to `$DSH_HOME` or `~/.dsh`).
 * @param options.targetHome - Pi plugin home receiving copied credentials.
 * @param options.existing - already-configured accounts in Pi so duplicates are skipped.
 * @returns imported accounts, skipped duplicate ids, and scanned sources.
 */
export function importFromDshConfig(options   
                  
                     
                                      
  = {})                          {
  const dshHome = options.dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const targetHome = options.targetHome?.trim() || getPluginHomeDir()
  const existingIds = new Set((options.existing ?? []).map(a => a.id))
  const imported                   = []
  const skipped           = []
  const sources           = []
  const seen = new Set        ()
  const cacheAccountsDir = join(dshHome, 'cache', 'devin-acp', 'accounts')

  const consider = (candidate                , sourceLabel        )       => {
    if (candidate.system === true) return
    const id = candidate.id.trim()
    if (id.length === 0 || id === 'default') return
    if (seen.has(id)) return
    if (existingIds.has(id)) {
      if (!skipped.includes(id)) skipped.push(id)
      return
    }
    const srcCred = join(cacheAccountsDir, id, 'data', 'devin', 'credentials.toml')
    if (!existsSync(srcCred)) return
    const dstDataDir = join(targetHome, 'accounts', id, 'data', 'devin')
    mkdirSync(dstDataDir, { recursive: true, mode: 0o700 })
    copyFileSync(srcCred, join(dstDataDir, 'credentials.toml'))
    try {
      const srcMeta = join(cacheAccountsDir, id, 'meta.json')
      if (existsSync(srcMeta)) copyFileSync(srcMeta, join(targetHome, 'accounts', id, 'meta.json'))
    } catch {
      // Optional account metadata copy.
    }
    seen.add(id)
    if (!sources.includes(sourceLabel)) sources.push(sourceLabel)
    imported.push({
      ...candidate,
      id,
      system: false,
    })
  }

  const profilesDir = join(dshHome, 'profiles')
  if (existsSync(profilesDir)) {
    try {
      for (const name of readdirSync(profilesDir)) {
        for (const filename of ['cordis.patch.yml', 'cordis.yml']) {
          const cfgFile = join(profilesDir, name, filename)
          if (!existsSync(cfgFile)) continue
          try {
            const parsed = findDevinYamlAccounts(readFileSync(cfgFile, 'utf8'))
            for (const entry of parsed) consider(entry, cfgFile)
          } catch {
            // Skip unreadable profile config.
          }
        }
      }
    } catch {
      // Ignore unreadable profiles directory.
    }
  }

  if (existsSync(cacheAccountsDir)) {
    try {
      for (const entry of readdirSync(cacheAccountsDir)) {
        const dir = join(cacheAccountsDir, entry)
        try {
          if (!statSync(dir).isDirectory()) continue
        } catch {
          continue
        }
        consider({
          id: entry,
          displayName: '',
          enabled: true,
          visibleModels: [],
          priority: 1,
          weight: 1,
        }, cacheAccountsDir)
      }
    } catch {
      // Ignore unreadable cache directory.
    }
  }

  return { imported, skipped, sources }
}

/**
 * Read the current value of one possibly-wrapped config field.
 * @param value - plain value or `{ get() }` wrapper.
 * @returns the current value.
 */
export function current   (value                  )    {
  if (value !== null && typeof value === 'object' && typeof (value                     ).get === 'function') {
    return (value                ).get()
  }
  return value     
}

/**
 * Narrow an arbitrary id to a Devin session mode.
 * @param value - requested mode id.
 * @returns the mode, or undefined when invalid.
 */
export function asDevinMode(value         )                        {
  return typeof value === 'string' && (MODES                     ).includes(value) ? (value             ) : undefined
}

/**
 * Narrow an arbitrary id to a Devin mode selector (`auto` or one of {@link MODES}).
 * @param value - requested mode selector id.
 * @returns the mode selector, or undefined when invalid.
 */
export function asModeSelector(value         )                           {
  return typeof value === 'string' && (MODE_SELECTORS                     ).includes(value) ? (value                ) : undefined
}

/**
 * Narrow an arbitrary id to a Devin permission policy.
 * @param value - requested permission policy id.
 * @returns the permission policy, or undefined when invalid.
 */
export function asPermissionPolicy(value         )                               {
  return typeof value === 'string' && (PERMISSION_POLICIES                     ).includes(value)
    ? (value                    )
    : undefined
}

/**
 * Narrow an arbitrary id to an engine mode.
 * @param value - requested engine mode.
 * @returns the mode, or undefined when it is not one of {@link ENGINE_MODES}.
 */
export function asEngineMode(value         )                         {
  return typeof value === 'string' && (ENGINE_MODES                     ).includes(value) ? (value              ) : undefined
}

/**
 * Narrow an arbitrary id to a cache keepalive mode.
 * @param value - requested keepalive mode.
 * @returns the mode, or undefined when invalid.
 */
export function asCacheKeepaliveMode(value         )                                 {
  return typeof value === 'string' && (CACHE_KEEPALIVE_MODES                     ).includes(value)
    ? (value                      )
    : undefined
}

/**
 * Convert a {@link CacheKeepaliveMode} into a maximum idle keepalive duration in milliseconds.
 * @param mode - keepalive mode.
 * @returns idle budget in ms (`0` when off, `Infinity` when always).
 */
export function cacheKeepaliveBudgetMs(mode                    )         {
  switch (mode) {
    case 'off': return 0
    case '30m': return 30 * 60_000
    case '2h': return 2 * 60 * 60_000
    case 'always': return Number.POSITIVE_INFINITY
  }
}

/**
 * Map a host sandbox and approval preset onto Devin's session mode.
 * @param sandboxMode - sandbox mode, when the request carried one.
 * @param approval - approval policy, when the request carried one.
 * @param fallback - configured selector used when the request had no snapshot.
 * @returns the Devin session mode to select.
 */
export function devinModeForDsh(
  sandboxMode                                                                    ,
  approval                             ,
  fallback                                        ,
)            {
  switch (sandboxMode) {
    case 'read-only':
      return 'plan'
    case 'workspace-write':
      return 'accept-edits'
    case 'danger-full-access':
      return approval === 'never' ? 'bypass' : 'smart'
    default:
      return devinModeFor(undefined, fallback)
  }
}

/**
 * Map a permission mode onto Devin's session mode.
 * @param permissionMode - requested permission mode.
 * @param fallback - configured fallback selector.
 * @returns the Devin session mode.
 */
export function devinModeFor(permissionMode                    , fallback                                        )            {
  const selector = current(fallback) ?? 'auto'
  if (selector !== 'auto') return selector
  switch (permissionMode) {
    case 'read-only':
    case 'plan':
      return 'plan'
    case 'accept-edits':
      return 'accept-edits'
    case 'smart':
      return 'smart'
    case 'dangerous':
    case 'yolo':
    case 'bypass':
      return 'bypass'
    default:
      return 'accept-edits'
  }
}


//# sourceURL=../src/config.ts