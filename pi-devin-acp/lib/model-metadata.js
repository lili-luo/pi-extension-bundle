/**
 * Authoritative model facts read from `devin models list --format json`.
 *
 * The ACP `model` session option lists ids and names only, so the catalog has
 * to guess a context window (and guessed 200k for every model). The CLI's own
 * JSON carries the real `max_context_tokens`, `max_output_tokens`, cost tier,
 * and marketing description per model, with no model credit spent. Reading it
 * keeps DSH's compaction threshold and context meter aligned with the model
 * that actually serves the turn: Claude Opus 5.5 is 1M, SWE-2 is 262k, GPT-6.2
 * Astra is 1.05M.
 * @module pi-devin-acp/model-metadata
 */

                                                   

/** One model's facts as the CLI publishes them. */
                                
                                           
                        
                                                          
                          
                                                                 
                  
                                                                
                   
                                                             
                      
                                                
                 
                                                 
                  
                                                                               
                
 

/** Deadline of one `devin models list` read. */
export const MODELS_LIST_TIMEOUT_MS = 25_000
/** Upper bound accepted from the CLI so a malformed file cannot claim an absurd window. */
const MAX_CONTEXT_TOKENS = 2_097_152

function nonEmptyText(value         )                     {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function positiveInteger(value         , max = Number.MAX_SAFE_INTEGER)                     {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max ? value : undefined
}

/**
 * Parse `devin models list --format json` into metadata keyed by `model_uid`,
 * which is exactly the option value the ACP `model` option uses. Malformed
 * rows and files are skipped instead of raising: metadata is an enhancement,
 * never a startup gate.
 * @param stdout - command stdout.
 * @returns metadata by model uid; empty when nothing usable was parsed.
 */
export function parseModelsList(stdout        )                                {
  let parsed         
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return {}
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const families = (parsed                          ).families
  if (!Array.isArray(families)) return {}
  const out                                = {}
  for (const family of families) {
    if (family === null || typeof family !== 'object') continue
    const variants = (family                          ).variants
    if (!Array.isArray(variants)) continue
    for (const variant of variants) {
      if (variant === null || typeof variant !== 'object') continue
      const record = variant                           
      const uid = nonEmptyText(record.model_uid)
      if (uid === undefined) continue
      const contextWindow = positiveInteger(record.max_context_tokens, MAX_CONTEXT_TOKENS)
      const maxOutputTokens = positiveInteger(record.max_output_tokens, MAX_CONTEXT_TOKENS)
      const summary = nonEmptyText(record.description)
      const costTier = nonEmptyText(record.cost_tier)
      const costSummary = nonEmptyText(record.cost_summary)
      const label = nonEmptyText(record.label)
      const isNew = record.is_new === true ? true : undefined
      const isBeta = record.is_beta === true ? true : undefined
      const metadata                = {
        ...contextWindow !== undefined ? { contextWindow } : {},
        ...maxOutputTokens !== undefined ? { maxOutputTokens } : {},
        ...summary !== undefined ? { summary } : {},
        ...costTier !== undefined ? { costTier } : {},
        ...costSummary !== undefined ? { costSummary } : {},
        ...label !== undefined ? { label } : {},
        ...isNew !== undefined ? { isNew } : {},
        ...isBeta !== undefined ? { isBeta } : {},
      }
      if (Object.keys(metadata).length > 0) out[uid] = metadata
    }
  }
  return out
}

/**
 * Read the CLI's model metadata. A missing binary, a non-zero exit, or
 * unparsable output yields undefined so the catalog keeps its ACP-only facts.
 * @param binary - resolved `devin` executable.
 * @param run - command runner.
 * @param env - child environment.
 * @returns metadata by model uid, or undefined when the read failed.
 */
export async function readModelMetadata(
  binary        ,
  run               ,
  env                              ,
)                                                     {
  if (binary.length === 0) return undefined
  try {
    const result = await run([binary, 'models', 'list', '--format', 'json'], MODELS_LIST_TIMEOUT_MS, env)
    if (result.code !== 0) return undefined
    const metadata = parseModelsList(result.stdout)
    return Object.keys(metadata).length > 0 ? metadata : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether two metadata maps describe the same facts (key order independent).
 * @param left - previous map.
 * @param right - next map.
 * @returns true when every key and value matches.
 */
export function sameMetadata(
  left                                         ,
  right                                         ,
)          {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) return false
  }
  return true
}


//# sourceURL=../src/model-metadata.ts