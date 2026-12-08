/**
 * Read authoritative per-call inference metrics (TTFT, decode duration, output
 * tokens, disjoint cache buckets) and native tool execution wall time from
 * Devin CLI's local SQLite store (`<dataDir>/devin/cli/sessions.db`).
 * @module pi-devin-acp/session-db
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

                        
                                                                
                                                      
 

                       
                                       
               
 

                             
               
                                                     
                   

let cachedDatabaseSync                                     

function loadDatabaseSync()                               {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync ?? undefined
  try {
    const req = createRequire(import.meta.url)
    const sqlite = req('node:sqlite')                                       
    cachedDatabaseSync = typeof sqlite.DatabaseSync === 'function' ? sqlite.DatabaseSync : null
  } catch {
    cachedDatabaseSync = null
  }
  return cachedDatabaseSync ?? undefined
}

/** Upper TPS bound above which a single call's `total_time_ms - ttft_ms` indicates a buffered burst rather than streaming decode. */
const MAX_PLAUSIBLE_SINGLE_CALL_TPS = 1_000

/** Aggregated inference and native tool telemetry read from Devin's `sessions.db`. */
                                     
                                                                         
               
                                                       
               
                                                                                     
                
                                                               
                
                                                
                   
                                                                     
                  
                                                      
                      
                                                                  
                             
                                                 
                      
                                                     
                         
                                                         
                          
     
                                                                            
                                                                       
     
                       
                                                                                   
                                
     
                                             
    
                                                                           
                                                                         
                              
     
                  
                       
                        
                           
                            
   
 

/** One DSH step window used to discover pre-existing Devin sessions on disk. */
                                 
                 
               
                  
 

/**
 * Resolve Devin CLI's `sessions.db` path next to an account's `credentials.toml`.
 * @param credentialsPath - path to `<dataDir>/devin/credentials.toml`.
 * @returns `<dataDir>/devin/cli/sessions.db`.
 */
export function sessionDbPath(credentialsPath        )         {
  return join(dirname(credentialsPath), 'cli', 'sessions.db')
}

function finiteNonNeg(value         )                     {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function parseTimestampMs(value         )                     {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? value * 1_000 : value
  }
  if (typeof value !== 'string' || value.length === 0) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function openReadOnly(dbPath        )                             {
  if (dbPath.length === 0 || !existsSync(dbPath)) return undefined
  const DatabaseSync = loadDatabaseSync()
  if (DatabaseSync === undefined) return undefined
  try {
    return new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 })
  } catch {
    return undefined
  }
}

/**
 * Read the current maximum `row_id` for one Devin session before starting a turn.
 * @param dbPath - path to `sessions.db`.
 * @param devinSessionId - Devin ACP session id.
 * @returns highest existing `row_id`, or `0` when absent.
 */
export function readMaxRowId(dbPath        , devinSessionId        )         {
  if (devinSessionId.length === 0) return 0
  const db = openReadOnly(dbPath)
  if (db === undefined) return 0
  try {
    const row = db.prepare('SELECT COALESCE(MAX(row_id), 0) AS maxRow FROM message_nodes WHERE session_id = ?').get(devinSessionId)
    return finiteNonNeg(row?.maxRow) ?? 0
  } catch {
    return 0
  } finally {
    try { db.close() } catch { /* ignore close failure */ }
  }
}

                      
                        
                         
                             
                                 
                                    
                   
                         
 

function mergeIntervalsMs(intervals                             )         {
  if (intervals.length === 0) return 0
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let total = 0
  let [curStart, curEnd] = sorted[0]                    
  for (let i = 1; i < sorted.length; i++) {
    const [nextStart, nextEnd] = sorted[i]                    
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd
    } else {
      total += curEnd - curStart
      curStart = nextStart
      curEnd = nextEnd
    }
  }
  return total + (curEnd - curStart)
}

/**
 * Read aggregated inference and native tool telemetry for one Devin session
 * (optionally scoped to rows written after `afterRowId`).
 * @param dbPath - path to `sessions.db`.
 * @param devinSessionId - Devin ACP session id.
 * @param afterRowId - exclusive lower bound on `message_nodes.row_id`.
 * @returns aggregated telemetry, or undefined when no billed calls/tools exist.
 */
export function readDevinSessionTelemetry(
  dbPath        ,
  devinSessionId        ,
  afterRowId = 0,
)                                 {
  if (devinSessionId.length === 0) return undefined
  const db = openReadOnly(dbPath)
  if (db === undefined) return undefined
  try {
    const rows = db.prepare(
      'SELECT row_id, created_at, chat_message FROM message_nodes WHERE session_id = ? AND row_id > ? ORDER BY row_id ASC',
    ).all(devinSessionId, afterRowId)
    if (rows.length === 0) return undefined

    const calls = new Map                    ()
    const callTimestamps = new Map                ()
    const toolStarts = new Map                ()
    const toolEnds = new Map                ()

    for (const row of rows) {
      if (typeof row.chat_message !== 'string' || row.chat_message.length === 0) continue
      let cm                         
      try {
        const parsed = JSON.parse(row.chat_message)           
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        cm = parsed                           
      } catch {
        continue
      }
      const meta = cm.metadata !== null && typeof cm.metadata === 'object' && !Array.isArray(cm.metadata)
        ? cm.metadata                           
        : undefined
      const requestId = typeof meta?.request_id === 'string' && meta.request_id.length > 0 ? meta.request_id : undefined
      const metrics = meta?.metrics !== null && typeof meta?.metrics === 'object' && !Array.isArray(meta?.metrics)
        ? meta.metrics              
        : undefined
      const ts = parseTimestampMs(meta?.created_at) ?? parseTimestampMs(row.created_at)
      if (requestId !== undefined && metrics !== undefined) {
        calls.set(requestId, metrics)
        if (ts !== undefined) callTimestamps.set(requestId, ts)
      }
      if (ts !== undefined && Array.isArray(cm.tool_calls)) {
        for (const tc of cm.tool_calls) {
          if (tc === null || typeof tc !== 'object') continue
          const id = (tc                    ).id
          if (typeof id === 'string' && id.length > 0 && !toolStarts.has(id)) {
            toolStarts.set(id, ts)
          }
        }
      }
      if (ts !== undefined && cm.role === 'tool' && typeof cm.tool_call_id === 'string' && cm.tool_call_id.length > 0) {
        toolEnds.set(cm.tool_call_id, ts)
      }
    }

    const intervals                     = []
    for (const [id, start] of toolStarts.entries()) {
      const end = toolEnds.get(id)
      if (end !== undefined && end >= start) intervals.push([start, end])
    }
    const toolMs = Math.round(mergeIntervalsMs(intervals))
    if (calls.size === 0 && toolMs === 0) return undefined

    let llmMs = 0
    let ttftMs = 0
    let ttftSteps = 0
    let decodeMs = 0
    let decodeTokens = 0
    let uncachedInputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let latestPrompt                                    
    let cacheCreation1hTokens                    

    for (const m of calls.values()) {
      const inTok = finiteNonNeg(m.input_tokens) ?? 0
      const crTok = finiteNonNeg(m.cache_read_tokens) ?? 0
      const cwTok = finiteNonNeg(m.cache_creation_tokens) ?? 0
      const c1hTok = finiteNonNeg(m.cache_creation_1h_tokens)
      const outTok = finiteNonNeg(m.output_tokens) ?? 0
      const totMs = finiteNonNeg(m.total_time_ms) ?? 0
      const ttft = finiteNonNeg(m.ttft_ms)

      uncachedInputTokens += inTok
      cacheReadTokens += crTok
      cacheWriteTokens += cwTok
      outputTokens += outTok
      llmMs += totMs
      if (ttft !== undefined && ttft > 0) {
        ttftMs += ttft
        ttftSteps += 1
      }
      if (outTok > 0 && totMs > 0) {
        const rawDecode = ttft !== undefined && ttft > 0 && totMs > ttft ? totMs - ttft : totMs
        const decode = rawDecode <= 0 || outTok / (rawDecode / 1_000) > MAX_PLAUSIBLE_SINGLE_CALL_TPS ? totMs : rawDecode
        decodeMs += decode
        decodeTokens += outTok
      }
      latestPrompt = { inputTokens: inTok, outputTokens: outTok, cacheReadTokens: crTok, cacheWriteTokens: cwTok }
      cacheCreation1hTokens = c1hTok !== undefined && c1hTok > 0 ? c1hTok : undefined
    }

    let lastCallAtMs = 0
    for (const ts of callTimestamps.values()) {
      if (ts > lastCallAtMs) lastCallAtMs = ts
    }

    return {
      steps: calls.size,
      llmMs: Math.round(llmMs),
      toolMs,
      ttftMs: Math.round(ttftMs),
      ttftSteps,
      decodeMs: Math.round(decodeMs),
      decodeTokens,
      uncachedInputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ...(lastCallAtMs > 0 ? { lastCallAtMs } : {}),
      ...(cacheCreation1hTokens !== undefined ? { cacheCreation1hTokens } : {}),
      ...(latestPrompt !== undefined ? { latestPrompt } : {}),
    }
  } catch {
    return undefined
  } finally {
    try { db.close() } catch { /* ignore close failure */ }
  }
}

/**
 * Sum multiple telemetry records (e.g. rotated Devin sessions belonging to one DSH session).
 * @param items - telemetry records in chronological order.
 * @returns merged totals, or null when empty.
 */
export function mergeDevinTelemetry(items                               )                            {
  if (items.length === 0) return null
  const out                     = {
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }
  for (const item of items) {
    out.steps += item.steps
    out.llmMs += item.llmMs
    out.toolMs += item.toolMs
    out.ttftMs += item.ttftMs
    out.ttftSteps += item.ttftSteps
    out.decodeMs += item.decodeMs
    out.decodeTokens += item.decodeTokens
    out.uncachedInputTokens += item.uncachedInputTokens
    out.outputTokens += item.outputTokens
    out.cacheReadTokens += item.cacheReadTokens
    out.cacheWriteTokens += item.cacheWriteTokens
    if (item.lastCallAtMs !== undefined && item.lastCallAtMs > (out.lastCallAtMs ?? 0)) {
      out.lastCallAtMs = item.lastCallAtMs
    }
    if (item.cacheCreation1hTokens !== undefined) out.cacheCreation1hTokens = item.cacheCreation1hTokens
    if (item.latestPrompt !== undefined) out.latestPrompt = item.latestPrompt
  }
  return out
}

/**
 * Discover historical Devin sessions matching DSH step windows and exact text snippets.
 * Requiring a non-empty reply/reasoning snippet inside the overlapping time window prevents
 * concurrent subagent sessions spawned inside tool shells from being misattributed.
 * @param dbPath - path to `sessions.db`.
 * @param hints - DSH step time windows and text snippets.
 * @returns deduplicated Devin session ids in chronological discovery order.
 */
export function discoverHistoricalDevinSessions(
  dbPath        ,
  hints                           ,
)           {
  if (hints.length === 0) return []
  const db = openReadOnly(dbPath)
  if (db === undefined) return []
  try {
    const findCandidates = db.prepare(
      'SELECT id FROM sessions WHERE created_at <= ? AND last_activity_at >= ? ORDER BY created_at ASC',
    )
    const matchSnippet = db.prepare(
      'SELECT 1 AS hit FROM message_nodes WHERE session_id = ? AND instr(chat_message, ?) > 0 LIMIT 1',
    )
    const found           = []
    const seen = new Set        ()
    for (const hint of hints) {
      if (!Number.isFinite(hint.startMs) || !Number.isFinite(hint.endMs) || hint.startMs <= 0 || hint.endMs < hint.startMs) continue
      const snippet = typeof hint.snippet === 'string' ? hint.snippet.trim() : ''
      if (snippet.length < 12) continue
      const s0 = Math.floor(hint.startMs / 1_000) - 10
      const s1 = Math.ceil(hint.endMs / 1_000) + 10
      const candidates = findCandidates.all(s1, s0)
      for (const candidate of candidates) {
        const id = candidate.id
        if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
        const hit = matchSnippet.get(id, snippet)
        if (hit !== undefined) {
          seen.add(id)
          found.push(id)
        }
      }
    }
    return found
  } catch {
    return []
  } finally {
    try { db.close() } catch { /* ignore close failure */ }
  }
}


//# sourceURL=../src/session-db.ts