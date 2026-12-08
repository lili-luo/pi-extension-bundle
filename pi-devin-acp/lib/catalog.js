/**
 * The Devin model catalog: the live inventory each account's `devin acp`
 * reports through the `model` session configuration option, merged across
 * accounts and persisted so the picker shows the full list after a restart.
 *
 * `devin acp` lists every model once, under an option value that ends with the
 * model's default thought level (`claude-opus-5-5-medium`), and offers the
 * other levels through a separate `thought_level` option whose values depend
 * on the selected model. The catalog records each model's levels as observed
 * right after selecting it, publishes the model under its value without that
 * trailing level (`claude-opus-5-5`), and maps the levels onto DSH reasoning
 * efforts.
 * @module pi-devin-acp/catalog
 */

                                                       
import { sameMetadata,                    } from './model-metadata.js'

/** DSH reasoning efforts, in escalation order. */
export const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']         
/** One DSH reasoning effort. */
                                             

/** Effort names shown in the composer's effort selector. */
export const EFFORT_NAMES                         = {
  off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max',
}

/** `thought_level` value `devin acp` uses for disabled thinking. */
const THOUGHT_OFF = 'none'

/** Thought level an option value ends with (`claude-opus-5-5-medium`). */
const THOUGHT_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max)$/

/**
 * DSH effort of one `thought_level` value.
 * @param value - `thought_level` option value.
 * @returns the effort, or undefined for a value outside the effort vocabulary.
 */
export function effortOfThought(value        )                     {
  const lower = value.trim().toLowerCase()
  if (lower === THOUGHT_OFF) return 'off'
  return (EFFORTS                     ).includes(lower) ? lower           : undefined
}

/**
 * Parse an effort id carried by a request.
 * @param value - `GenerateOptions.reasoningEffort`.
 * @returns the effort, or undefined when absent or unknown.
 */
export function asEffort(value                    )                     {
  return value === undefined ? undefined : effortOfThought(value)
}

/**
 * Offered effort closest to the wanted one, preferring the lower on a tie.
 * @param wanted - requested effort.
 * @param offered - efforts the model offers, in escalation order.
 * @returns the effort to apply.
 */
export function nearestEffort(wanted        , offered                   )         {
  if (offered.includes(wanted)) return wanted
  const distance = (effort        )         => Math.abs(EFFORTS.indexOf(effort) - EFFORTS.indexOf(wanted))
  let best = offered[0]          
  for (const effort of offered) {
    if (distance(effort) < distance(best)) best = effort
  }
  return best
}

/** One model's `thought_level` option, observed right after selecting the model. */
                                
                                                                                        
                   
                                                         
                  
 

/** Vendor family of one Devin model option. */
                              
                                                                                     
                                                    

/** Capability/speed tier of one Devin model option. */
                                                                          

/** One Devin model offered in the picker. */
                             
                                                                             
            
                                                          
               
                                        
              
                          
                      
                                     
                 
                                                    
                       
                                                                                   
                          
                                                                             
                   
                                                                          
                      
                                                
                 
                                                 
                  
                                                                      
                         
                                                                                                    
                   
                                                          
                                   
 

/** Default context window when the model id names none. */
export const DEFAULT_CONTEXT_WINDOW = 200_000
/** Context window of a model whose id or name carries a `1M` marker. */
export const MILLION_CONTEXT_WINDOW = 1_000_000

/**
 * Model ids of the static list earlier versions offered before discovery.
 * A stored allowlist made only of these predates the live catalog.
 */
export const LEGACY_FALLBACK_IDS                    = ['swe-1-6-fast', 'swe-1-6', 'adaptive', 'claude-sonnet-4-6', 'claude-opus-4-6']

/** Starter catalog shown in `pi --list-models` before any account catalog has been discovered. */
export const FALLBACK_MODELS                        = [
  {
    id: 'swe-2-1',
    value: 'swe-2-1',
    name: 'SWE-2.1',
    family: 'cognition',
    tier: 'standard',
    summary: 'Cognition SWE-2.1',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    supportsImages: true,
    efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
  },
  {
    id: 'claude-opus-5-5',
    value: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    family: 'anthropic',
    tier: 'flagship',
    summary: 'Anthropic Claude Opus 5.5 via Devin',
    contextWindow: MILLION_CONTEXT_WINDOW,
    supportsImages: true,
    efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
  },
  {
    id: 'claude-fable-5-2',
    value: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    family: 'anthropic',
    tier: 'flagship',
    summary: 'Anthropic Claude Fable 5.2 via Devin',
    contextWindow: MILLION_CONTEXT_WINDOW,
    supportsImages: true,
    efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
  },
  {
    id: 'gpt-6-2-astra',
    value: 'gpt-6-2-astra',
    name: 'GPT-6.2 Astra',
    family: 'openai',
    tier: 'flagship',
    summary: 'OpenAI GPT-6.2 Astra via Devin',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    supportsImages: true,
    efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
  },
]

/**
 * Classify a model id into its vendor family.
 * @param id - option value.
 * @returns the vendor family.
 */
export function modelFamilyOf(id        )                   {
  const lower = id.trim().toLowerCase()
  if (lower.startsWith('fusion-')) return 'fusion'
  if (/^(swe|devin|adaptive|cognition)\b/.test(lower)) return 'cognition'
  if (/claude|sonnet|opus|haiku|fable/.test(lower)) return 'anthropic'
  if (/^(gpt|o1|o3|o4|codex)\b/.test(lower)) return 'openai'
  if (/gemini/.test(lower)) return 'google'
  if (/^kimi/.test(lower)) return 'moonshot'
  if (/^glm/.test(lower)) return 'zhipu'
  if (/^grok/.test(lower)) return 'xai'
  if (/^deepseek/.test(lower)) return 'deepseek'
  if (/^nemotron/.test(lower)) return 'nvidia'
  if (/^muse/.test(lower)) return 'meta'
  return 'other'
}

/**
 * Classify a model id into its speed or capability tier.
 * @param id - option value.
 * @returns the capability tier.
 */
export function modelTierOf(id        )                 {
  const lower = id.trim().toLowerCase()
  if (/adaptive|auto/.test(lower)) return 'adaptive'
  if (/fast|flash|haiku|mini|nano|lightning/.test(lower)) return 'fast'
  if (/opus|max|pro|ultra|o1|o3-pro|fusion/.test(lower)) return 'flagship'
  return 'standard'
}

/**
 * Human-readable model name when the agent reports only a slug or omits `name`.
 * @param id - option value.
 * @param rawName - name reported by the agent.
 * @returns the display name.
 */
export function formatModelTitle(id        , rawName         )         {
  const trimmedName = typeof rawName === 'string' ? rawName.trim() : ''
  if (trimmedName.length > 0 && trimmedName.toLowerCase() !== id.trim().toLowerCase()) return trimmedName
  const key = id.trim().toLowerCase()
  const sweMatch = /^swe-(\d+)-(\d+)(?:-(.+))?$/i.exec(key)
  if (sweMatch !== null) {
    const suffix = sweMatch[3]
      ? ` ${sweMatch[3].split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ')}`
      : ''
    return `SWE-${sweMatch[1]}.${sweMatch[2]}${suffix}`
  }
  const claudeMatch = /^claude-(sonnet|opus|haiku)-(\d+)-(\d+)(?:-(.+))?$/i.exec(key)
  if (claudeMatch !== null) {
    const variant = (claudeMatch[1] ?? '').charAt(0).toUpperCase() + (claudeMatch[1] ?? '').slice(1)
    return `Claude ${variant} ${claudeMatch[2]}.${claudeMatch[3]}`
  }
  if (key === 'adaptive') return 'Adaptive'
  return id
    .split(/[-_]+/)
    .filter(part => part.length > 0)
    .map(part => (/^(swe|gpt|glm|llm|acp)$/i.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ')
}

/**
 * One-line description of a Devin model.
 * @param id - option value.
 * @param description - upstream description.
 * @returns the summary.
 */
export function modelSummaryOf(id        , description         )         {
  if (typeof description === 'string' && description.trim().length > 0) return description.trim()
  switch (modelFamilyOf(id)) {
    case 'fusion':
      return 'Devin Fusion · a lead model paired with a sidekick inside the native agent'
    case 'cognition':
      return id.toLowerCase() === 'adaptive'
        ? 'Cognition Adaptive · routes turn depth automatically by task complexity'
        : 'Cognition SWE · Devin\'s own software engineering model'
    default:
      return 'Devin native agent via the official ACP server (`devin acp`)'
  }
}

/**
 * Context window a model id or name declares.
 * @param id - option value.
 * @param name - display name.
 * @returns tokens.
 */
export function contextWindowOf(id        , name = '')         {
  return /(?:^|-)1m(?:-|$)/i.test(id) || /\b1M\b/.test(name) ? MILLION_CONTEXT_WINDOW : DEFAULT_CONTEXT_WINDOW
}

/** Persisted shape of the catalog file. */
                              
            
                                                                                
                          
                                                                     
                                                                                    
                                               
                                                               
                                          
 

/** One model option as the agent reported it. */
                    
               
              
                      
                          
 

                        
                 
                   
 

/** Every model by route id and by option value, rebuilt after each catalog change. */
                       
                                  
                               
 

/**
 * Route id of one option value: the value without the thought level it ends
 * with, because that level is the model's default and the others stay
 * selectable on the effort selector. Fusion pairings keep their value, since
 * the levels in their names describe the lead and the sidekick; so does a
 * model observed without that level.
 * @param value - option value.
 * @param levels - the model's observed thought levels, when known.
 * @returns the route id candidate.
 */
function baseIdOf(value        , levels                           )         {
  if (modelFamilyOf(value) === 'fusion') return value
  const match = THOUGHT_SUFFIX.exec(value)
  if (match === null || match.index === 0) return value
  if (levels !== undefined && !levels.options.includes(match[1]          )) return value
  return value.slice(0, match.index)
}

/**
 * Efforts of one model's thought levels, in escalation order.
 * @param levels - observed thought levels, when known.
 * @returns the offered efforts and the default one.
 */
function effortsOf(levels                           )                                                           {
  const offered = new Set((levels?.options ?? []).map(effortOfThought).filter((effort)                   => effort !== undefined))
  const efforts = EFFORTS.filter(effort => offered.has(effort))
  const selected = levels?.default === undefined ? undefined : effortOfThought(levels.default)
  return { efforts, defaultEffort: selected !== undefined && offered.has(selected) ? selected : undefined }
}

function modelOf(
  entry          ,
  id        ,
  levels                           ,
  metadata                           ,
)             {
  const name = formatModelTitle(entry.value, entry.name)
  return {
    id,
    value: entry.value,
    name,
    family: modelFamilyOf(entry.value),
    tier: modelTierOf(entry.value),
    summary: metadata?.summary ?? modelSummaryOf(entry.value, entry.description),
    contextWindow: metadata?.contextWindow ?? contextWindowOf(entry.value, name),
    ...metadata?.maxOutputTokens !== undefined ? { maxOutputTokens: metadata.maxOutputTokens } : {},
    ...metadata?.costTier !== undefined ? { costTier: metadata.costTier } : {},
    ...metadata?.costSummary !== undefined ? { costSummary: metadata.costSummary } : {},
    ...metadata?.isNew === true ? { isNew: true } : {},
    ...metadata?.isBeta === true ? { isBeta: true } : {},
    supportsImages: entry.supportsImages !== false,
    ...effortsOf(levels),
  }
}

function pickerRank(model            )         {
  if (model.family === 'fusion') return 2
  if (model.value === 'adaptive' || model.value === 'swe-2-high') return 1
  return 0
}

/**
 * Find a select option by id or category.
 * @param options - session configuration options.
 * @param key - option id, also accepted as its category.
 * @returns the option, or undefined.
 */
export function configOptionOf(options                                        , key        )                              {
  return (options ?? []).find(option => option.id === key || option.category === key)
}

/** Catalog of every account's live model inventory. */
export class DevinCatalog {
                   byAccount = new Map                      ()
                   thoughts = new Map                       ()
                   metadata = new Map                       ()
          cache                         
          cachedBinarySignature                    
          binarySignature                    

  /** Record the CLI binary signature persisted alongside catalog snapshots. */
  setBinarySignature(sig        )       {
    this.binarySignature = sig
  }

  /** Mark the active binary signature as persisted in the on-disk catalog. */
  markSignatureSaved()       {
    if (this.binarySignature !== undefined) this.cachedBinarySignature = this.binarySignature
  }

  /** Whether the restored or last-saved catalog matches the given binary signature. */
  hasFreshSignature(sig        )          {
    return sig.length > 0 && this.cachedBinarySignature === sig
  }

  /**
   * Merge the model option one account just reported.
   * @param accountId - reporting account.
   * @param option - the `model` configuration option, when present.
   * @param now - clock injection for tests.
   * @returns whether the account's inventory changed.
   */
  observe(accountId        , option                             , now = new Date())          {
    if (option === undefined || !Array.isArray(option.options)) return false
    const raw             = []
    for (const entry of option.options) {
      if (typeof entry?.value !== 'string' || entry.value.length === 0) continue
      const meta = (entry                                       )._meta
      const images = meta?.['cognition.ai/supportsImages']
      raw.push({
        value: entry.value,
        name: typeof entry.name === 'string' ? entry.name : entry.value,
        ...typeof entry.description === 'string' && entry.description.length > 0 ? { description: entry.description } : {},
        ...typeof images === 'boolean' ? { supportsImages: images } : {},
      })
    }
    if (raw.length === 0) return false
    const previous = this.byAccount.get(accountId)
    const changed = previous === undefined || JSON.stringify(previous.raw) !== JSON.stringify(raw)
    this.byAccount.set(accountId, { raw, updatedAt: now.toISOString() })
    this.cache = undefined
    return changed
  }

  /**
   * Merge model facts the CLI publishes. The CLI is authoritative for the
   * context window, output budget, cost, and description, so the catalog
   * prefers it over its own id heuristics. An unchanged report is a no-op.
   * @param entries - metadata by model option value.
   * @returns whether any fact changed.
   */
  observeMetadata(entries                                         )          {
    if (sameMetadata(Object.fromEntries(this.metadata), entries)) return false
    this.metadata.clear()
    for (const [value, entry] of Object.entries(entries)) {
      if (entry !== null && typeof entry === 'object') this.metadata.set(value, entry)
    }
    this.cache = undefined
    return true
  }

  /**
   * @param value - option value.
   * @returns the CLI-published facts for one model, when known.
   */
  metadataOf(value        )                            {
    return this.metadata.get(value)
  }

  /**
   * Learn a context window the agent reported in `usage_update.size` when the
   * CLI metadata does not describe the model yet. CLI metadata stays
   * authoritative: a known window is never overwritten by an observed one.
   * @param value - option value the session runs.
   * @param size - context window reported by the agent.
   * @returns whether the catalog changed.
   */
  observeWindow(value        , size        )          {
    if (!Number.isInteger(size) || size <= 0) return false
    const current = this.metadata.get(value)
    if (current?.contextWindow !== undefined) return false
    this.metadata.set(value, { ...current, contextWindow: size })
    this.cache = undefined
    return true
  }

  /**
   * Record the thought levels of the model a response just selected. The
   * options must come from `session/new` or a model change: the agent resets
   * the level to the model's default on every model change, so the current
   * level of such a response is that default.
   * @param options - configuration options of the response.
   * @returns whether the recorded levels changed.
   */
  observeLevels(options                                        )          {
    const model = configOptionOf(options, 'model')?.currentValue
    if (typeof model !== 'string' || model.length === 0) return false
    const option = configOptionOf(options, 'thought_level')
    const values = (option?.options ?? []).map(entry => entry?.value).filter((value)                  => typeof value === 'string' && value.length > 0)
    const current = option?.currentValue
    const next                = {
      options: values,
      ...typeof current === 'string' && values.includes(current) ? { default: current } : {},
    }
    if (JSON.stringify(this.thoughts.get(model)) === JSON.stringify(next)) return false
    this.thoughts.set(model, next)
    this.cache = undefined
    return true
  }

  /**
   * @param value - option value.
   * @returns whether the model's thought levels were observed.
   */
  hasLevels(value        )          {
    return this.thoughts.has(value)
  }

  /**
   * `thought_level` value that selects one effort on one model.
   * @param model - catalog model.
   * @param effort - effort to select.
   * @returns the option value, or undefined when the model does not offer it.
   */
  thoughtValue(model            , effort        )                     {
    return this.thoughts.get(model.value)?.options.find(value => effortOfThought(value) === effort)
  }

  /**
   * Drop the inventory of accounts no longer configured.
   * @param ids - configured account ids.
   * @returns whether anything was dropped.
   */
  retain(ids                   )          {
    let changed = false
    for (const id of [...this.byAccount.keys()]) {
      if (!ids.includes(id)) {
        this.byAccount.delete(id)
        changed = true
      }
    }
    if (changed) this.cache = undefined
    return changed
  }

  /**
   * Every model across accounts, keyed both ways. A route id two values
   * would share, or one equal to another option value, falls back to the
   * value so each id names exactly one model.
   */
          view()              {
    if (this.cache !== undefined) return this.cache
    const raws = new Map                  ()
    for (const entry of this.byAccount.values()) {
      for (const raw of entry.raw) {
        if (!raws.has(raw.value)) raws.set(raw.value, raw)
      }
    }
    const owners = new Map                  ()
    for (const value of raws.keys()) {
      const base = baseIdOf(value, this.thoughts.get(value))
      owners.set(base, [...owners.get(base) ?? [], value])
    }
    const byValue = new Map                    ()
    const byId = new Map                    ()
    for (const [base, values] of owners) {
      const unique = values.length === 1 && (base === values[0] || !raws.has(base))
      for (const value of values) {
        const model = modelOf(raws.get(value)            , unique ? base : value, this.thoughts.get(value), this.metadata.get(value))
        byValue.set(value, model)
        byId.set(model.id, model)
      }
    }
    this.cache = { byValue, byId }
    return this.cache
  }

  /**
   * Union of the given accounts' inventories in picker order, preserving
   * first-seen order within each tier.
   * @param accountIds - accounts to merge; every known account when omitted.
   * @returns the merged models.
   */
  list(accountIds                    )               {
    const { byValue } = this.view()
    const seen = new Map                    ()
    for (const id of accountIds ?? [...this.byAccount.keys()]) {
      for (const raw of this.byAccount.get(id)?.raw ?? []) {
        const model = byValue.get(raw.value)
        if (model !== undefined && !seen.has(raw.value)) seen.set(raw.value, model)
      }
    }
    return [...seen.values()].sort((left, right) => pickerRank(left) - pickerRank(right))
  }

  /**
   * @param accountId - account id.
   * @returns the option values the account reported, or undefined before its first report.
   */
  valuesOf(accountId        )                       {
    return this.byAccount.get(accountId)?.raw.map(model => model.value)
  }

  /**
   * @param accountId - account id.
   * @returns when the account last reported its inventory.
   */
  updatedAt(accountId        )                     {
    return this.byAccount.get(accountId)?.updatedAt
  }

  /**
   * Look up one model by route id or option value, exactly and then
   * case-insensitively. An option value keeps resolving after its route id
   * dropped the default level, so stored selections and lists keep working.
   * @param id - route id or option value.
   * @returns the entry, or undefined.
   */
  find(id        )                         {
    const { byValue, byId } = this.view()
    const exact = byId.get(id) ?? byValue.get(id)
    if (exact !== undefined) return exact
    const lower = id.toLowerCase()
    for (const model of byValue.values()) {
      if (model.id.toLowerCase() === lower || model.value.toLowerCase() === lower) return model
    }
    return undefined
  }

  /**
   * Route id of one stored entry (route id or option value).
   * @param id - stored model id.
   * @returns the current route id, or the entry itself when no model matches.
   */
  routeIdOf(id        )         {
    return this.find(id)?.id ?? id
  }

  /**
   * Resolve a requested id against the known models: a route id or option
   * value, then a unique substring match (`opus-5-5` → `claude-opus-5-5-medium`);
   * the id itself otherwise.
   * @param id - model id from the picker.
   * @returns the option value the agent accepts.
   */
  resolve(id        )         {
    const found = this.find(id)
    if (found !== undefined) return found.value
    const lower = id.toLowerCase()
    const partial = [...this.view().byValue.values()].filter(model => model.value.toLowerCase().includes(lower))
    return partial.length === 1 ? (partial[0]              ).value : id
  }

  /** Whether any account has reported its inventory. */
  get discovered()          {
    return this.byAccount.size > 0
  }

  /** @returns the persisted form, keeping thought levels of models some account still offers. */
  snapshot()              {
    const accounts                          = {}
    for (const [id, entry] of this.byAccount) accounts[id] = { models: entry.raw, updatedAt: entry.updatedAt }
    const offered = this.view().byValue
    const thoughtLevels = Object.fromEntries([...this.thoughts].filter(([value]) => offered.has(value)))
    const metadata = Object.fromEntries([...this.metadata].filter(([value]) => offered.has(value)))
    return {
      version: 1,
      ...this.binarySignature !== undefined ? { binarySignature: this.binarySignature } : {},
      accounts,
      ...Object.keys(thoughtLevels).length > 0 ? { thoughtLevels } : {},
      ...Object.keys(metadata).length > 0 ? { metadata } : {},
    }
  }

  /**
   * Restore a persisted catalog; malformed entries are skipped.
   * @param value - parsed file contents.
   */
  restore(value         )       {
    const file = value                               
    const accounts = file?.accounts
    if (file?.version !== 1 || accounts === null || typeof accounts !== 'object') return
    this.cachedBinarySignature = typeof file.binarySignature === 'string' ? file.binarySignature : undefined
    for (const [id, entry] of Object.entries(accounts)) {
      if (!Array.isArray(entry?.models)) continue
      const raw = entry.models.filter(model => typeof model?.value === 'string' && model.value.length > 0)
      if (raw.length === 0) continue
      this.byAccount.set(id, { raw, updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '' })
    }
    const levels = file.thoughtLevels
    if (levels !== null && typeof levels === 'object') {
      for (const [model, entry] of Object.entries(levels)) {
        if (!Array.isArray(entry?.options) || !entry.options.every(option => typeof option === 'string')) continue
        this.thoughts.set(model, {
          options: [...entry.options],
          ...typeof entry.default === 'string' && entry.options.includes(entry.default) ? { default: entry.default } : {},
        })
      }
    }
    const metadata = file.metadata
    if (metadata !== null && typeof metadata === 'object') {
      for (const [model, entry] of Object.entries(metadata)) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
        this.metadata.set(model, entry                 )
      }
    }
    this.cache = undefined
  }
}


//# sourceURL=../src/catalog.ts