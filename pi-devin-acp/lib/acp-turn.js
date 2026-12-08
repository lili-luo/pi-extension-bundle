/**
 * One ACP prompt turn for the Devin native agent, mapped onto DSH stream
 * chunks. The agent runs its own tools inside the session; this layer streams
 * the assistant text and thinking as they arrive, accumulates usage, and
 * translates the agent's stop reason into the harness finish vocabulary.
 * @module pi-devin-acp/acp-turn
 */

import { LlmError } from './llm-types.js'
                                                                                                     
                                                                                     
import { labeled } from './labels.js'
import { AsyncQueue } from './util.js'

/**
 * Classify one transport or agent failure onto the harness taxonomy.
 * @param error - failure raised while starting or driving a turn.
 * @returns the provider-neutral failure.
 */
export function classifyError(error         )             {
  if (error instanceof LlmError) return error.failure
  const message = error instanceof Error ? error.message : String(error)
  if (/api key was rejected|authentication failed|has not authenticated|not authenticated|not logged in|please log in|invalid token|devin auth login/i.test(message)) {
    return { message: labeled('AUTH', `Devin 账号认证失败：请运行 /devin accounts 重新登录或更换 API Key（${message}）`), code: 'AUTH' }
  }
  if (/429|rate limit|too many requests/i.test(message)) {
    return { message: labeled('RATE_LIMIT', message), code: 'RATE_LIMIT' }
  }
  if (/quota|usage limit|acu limit|out of credits|insufficient credits|credit balance|billing/i.test(message)) {
    return { message: labeled('QUOTA', message), code: 'QUOTA' }
  }
  if (/timeout|timed out|deadline/i.test(message)) {
    return { message: labeled('TIMEOUT', message), code: 'TIMEOUT' }
  }
  if (/exited|econnreset|disconnected|closed|link unavailable/i.test(message)) {
    return { message: labeled('TRANSPORT', message), code: 'TRANSPORT' }
  }
  return { message: labeled('SERVER', message), code: 'SERVER' }
}

/** Map an ACP stop reason onto the harness finish vocabulary. */
function finishFor(stopReason        )               {
  switch (stopReason) {
    case 'end_turn':
      return { kind: 'stop' }
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'refusal':
      return { kind: 'error', failure: { message: labeled('REFUSAL', 'Devin refused the request'), code: 'REFUSAL' } }
    default:
      return { kind: 'stop' }
  }
}

/** Agent-reported usage shape, shared by the prompt result and `usage_chunk`. */
                                                     

/**
 * Fold agent-reported usage into DSH's disjoint {@link TokenUsage} vocabulary.
 * Devin ACP reports aggregate prompt tokens (`uncached + cacheRead + cacheWrite`)
 * in `inputTokens`, whereas DSH expects `inputTokens` to hold uncached input only.
 * @param usage - raw ACP usage payload.
 * @returns disjoint DSH token usage, or undefined when empty.
 */
export function usageOf(usage                      )                         {
  if (usage === undefined) return undefined
  const meaningful = (typeof usage.inputTokens === 'number' && usage.inputTokens > 0)
    || (typeof usage.outputTokens === 'number' && usage.outputTokens > 0)
    || (typeof usage.totalTokens === 'number' && usage.totalTokens > 0)
    || (typeof usage.cachedReadTokens === 'number' && usage.cachedReadTokens > 0)
    || (typeof usage.cachedWriteTokens === 'number' && usage.cachedWriteTokens > 0)
  if (!meaningful) return undefined
  const rawInput = usage.inputTokens ?? 0
  const cacheRead = typeof usage.cachedReadTokens === 'number' ? usage.cachedReadTokens : 0
  const cacheWrite = typeof usage.cachedWriteTokens === 'number' ? usage.cachedWriteTokens : 0
  const inputTokens = Math.max(0, rawInput - cacheRead - cacheWrite)
  const outputTokens = usage.outputTokens ?? 0
  const totalTokens = inputTokens + cacheRead + cacheWrite + outputTokens
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(typeof usage.cachedReadTokens === 'number' ? { cacheReadTokens: cacheRead } : {}),
    ...(typeof usage.cachedWriteTokens === 'number' ? { cacheWriteTokens: cacheWrite } : {}),
    ...(typeof usage.thoughtTokens === 'number' ? { reasoningTokens: usage.thoughtTokens } : {}),
  }
}

/**
 * One in-flight Devin prompt turn.
 *
 * Chunks are queued in protocol order — block boundaries, text and reasoning
 * deltas, usage, then the terminal finish — and the iterator drains until the
 * finish chunk arrives.
 */
export class AcpTurn {
                   queue = new AsyncQueue             ()
          nextIndexValue = 0
          blockKind                                  
          blockIndex = -1
          blockBuffer = ''
  /** Tool calls already traced into the reasoning stream, oldest first. */
                   tracedToolCalls = new Set        ()
  /** Summed output tokens observed across mid-turn `usage_update` notifications. */
          summedUpdateOutputTokens = 0
          sawToolActivity = false
          finished = false
                   proc            
                   sessionId        

  /**
   * @param proc - ACP front the prompt runs on.
   * @param sessionId - ACP session receiving the prompt.
   */
  constructor(proc            , sessionId        ) {
    this.proc = proc
    this.sessionId = sessionId
  }

  /** Whether the turn already emitted its terminal chunk. */
  get isFinished()          {
    return this.finished
  }

  /** Whether the agent reported any native tool activity during this turn. */
  get hasToolActivity()          {
    return this.sawToolActivity
  }

  /**
   * Route one `session/update` notification into the chunk stream.
   * @param update - agent notification.
   */
  onUpdate(update                  )       {
    if (this.finished) return
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const text = update.content?.text ?? ''
        if (text.length === 0) return
        this.append(update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning', text)
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        this.sawToolActivity = true
        // The agent executes every tool itself; DSH has no tool card to attach
        // the call to. Trace each call once inside the reasoning stream so the
        // user sees progress while a long step runs, the way `[agy]` exposes
        // Antigravity's built-in tools.
        const id = update.toolCallId
        if (typeof id !== 'string' || id.length === 0 || this.tracedToolCalls.has(id)) return
        const line = toolActivityLine(update)
        if (line === undefined) return
        this.tracedToolCalls.add(id)
        if (this.tracedToolCalls.size > MAX_TRACED_TOOL_CALLS) {
          const oldest = this.tracedToolCalls.values().next().value
          if (oldest !== undefined) this.tracedToolCalls.delete(oldest)
        }
        this.appendToolTrace(line)
        return
      }
      case 'usage_update': {
        // The agent reports one sample per internal model call. DSH keeps the
        // last sample of a step, so streaming every sample lets the context
        // meter and cache panel move while a long tool step is running; the
        // terminal prompt result (or sessions.db delta) lands the final value.
        const meta = update._meta     
                                              
                                               
                                                   
                                                    
                                                
                     
        const inputTokens = numeric(meta?.['cognition.ai/inputTokens'])
        const outputTokens = numeric(meta?.['cognition.ai/outputTokens'])
        const cachedReadTokens = numeric(meta?.['cognition.ai/cachedReadTokens'])
        const cachedWriteTokens = numeric(meta?.['cognition.ai/cachedWriteTokens'])
        const thoughtTokens = numeric(meta?.['cognition.ai/thoughtTokens'])
        if (
          inputTokens === undefined
          && outputTokens === undefined
          && cachedReadTokens === undefined
          && cachedWriteTokens === undefined
        ) return
        if (outputTokens !== undefined && outputTokens > 0) {
          this.summedUpdateOutputTokens += outputTokens
        }
        const usage = usageOf({
          inputTokens: inputTokens ?? 0,
          outputTokens: outputTokens ?? 0,
          ...cachedReadTokens !== undefined ? { cachedReadTokens } : {},
          ...cachedWriteTokens !== undefined ? { cachedWriteTokens } : {},
          ...thoughtTokens !== undefined ? { thoughtTokens } : {},
        })
        if (usage !== undefined) this.queue.push({ type: 'usage', usage })
        return
      }
      case 'usage_chunk': {
        const reported = update                                   
        const usage = usageOf(reported.usage ?? (update                       ))
        if (usage !== undefined) this.queue.push({ type: 'usage', usage })
        return
      }
      default:
        // Plan, command-list, and mode updates stay native to the agent.
        return
    }
  }

  /** Open the block of one kind, closing whichever block is currently open. */
          openBlock(kind                      )       {
    if (this.blockKind === kind) return
    this.closeBlock()
    this.blockKind = kind
    this.blockIndex = this.nextIndexValue++
    this.blockBuffer = ''
    this.queue.push({ type: 'block-start', index: this.blockIndex, blockType: kind })
  }

  /**
   * Append one delta to the block of the given kind, switching block when the
   * incoming kind differs so text and reasoning never share an index.
   * @param kind - block kind.
   * @param text - delta text.
   */
          append(kind                      , text        )       {
    this.openBlock(kind)
    this.blockBuffer += text
    this.queue.push(kind === 'text'
      ? { type: 'text-delta', index: this.blockIndex, text }
      : { type: 'reasoning-delta', index: this.blockIndex, text })
  }

          appendToolTrace(line        )       {
    this.openBlock('reasoning')
    const prefix = this.blockBuffer.length === 0 || /\r?\n[\t ]*\r?\n$/u.test(this.blockBuffer)
      ? ''
      : /\r?\n$/u.test(this.blockBuffer) ? '\n' : '\n\n'
    this.append('reasoning', `${prefix}[devin] ${line}\n\n`)
  }

          closeBlock()       {
    if (this.blockKind === undefined) return
    const block               = this.blockKind === 'text'
      ? { type: 'text', text: this.blockBuffer }
      : { type: 'reasoning', text: this.blockBuffer }
    this.queue.push({ type: 'block-end', index: this.blockIndex, block })
    this.blockKind = undefined
    this.blockIndex = -1
    this.blockBuffer = ''
  }

          finish(chunk             )       {
    if (this.finished) return
    this.closeBlock()
    this.finished = true
    this.queue.push(chunk)
  }

  /**
   * Drive the underlying `session/prompt` to completion, translating its
   * settlement into the terminal chunk. Streaming begins as notifications
   * arrive; this promise resolves the moment the agent reports its stop
   * reason.
   * @param prompt - ACP prompt blocks.
   * @param resolveFinalUsage - optional hook to replace the wire terminal usage with an authoritative sessions.db delta.
   * @returns the raw prompt result, for the runtime's bookkeeping.
   */
  async run(
    prompt                    ,
    resolveFinalUsage                                                                ,
  )                           {
    let result                 
    try {
      result = await this.proc.prompt(this.sessionId, prompt)
    } catch (error) {
      this.fail(error)
      throw error instanceof Error ? error : new Error(String(error))
    }
    // Protocol order: block boundaries close before usage and the finish.
    this.closeBlock()
    let wireUsage = usageOf(result.usage)
    if (wireUsage !== undefined && this.summedUpdateOutputTokens > wireUsage.outputTokens) {
      const outputTokens = this.summedUpdateOutputTokens
      wireUsage = {
        ...wireUsage,
        outputTokens,
        totalTokens: wireUsage.inputTokens + (wireUsage.cacheReadTokens ?? 0) + (wireUsage.cacheWriteTokens ?? 0) + outputTokens,
      }
    }
    const finalUsage = resolveFinalUsage !== undefined ? resolveFinalUsage(wireUsage) : wireUsage
    if (finalUsage !== undefined) this.queue.push({ type: 'usage', usage: finalUsage })
    this.finish({ type: 'finish', reason: finishFor(result.stopReason) })
    return result
  }

  /**
   * Mark the turn aborted by the harness and stop streaming.
   * @param failure - abort cause.
   */
  abort(failure            )       {
    this.proc.cancel(this.sessionId)
    this.finish({ type: 'finish', reason: { kind: 'aborted', failure } })
  }

  /**
   * Mark the turn failed and stop streaming.
   * @param error - transport or agent failure.
   */
  fail(error         )       {
    if (this.finished) return
    this.finish({ type: 'finish', reason: { kind: 'error', failure: classifyError(error) } })
  }

  /**
   * Iterate the stream chunks of this turn.
   * @returns async iterable of chunks, ending with the terminal finish.
   */
  [Symbol.asyncIterator]()                                     {
    const queue = this.queue
    const iterator                                     = {
      [Symbol.asyncIterator]: () => iterator,
      async next()                                       {
        const available = await queue.wait()
        const chunk = available ? queue.shift() : undefined
        if (chunk === undefined) {
          return { done: true, value: undefined }
        }
        return { done: false, value: chunk }
      },
    }
    return iterator
  }
}

/** Longest detail kept on one traced tool-call line. */
const ACTIVITY_DETAIL_LIMIT = 180
/** Upper bound on traced tool-call ids remembered per turn. */
const MAX_TRACED_TOOL_CALLS = 512

function normalizedText(value         )                     {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().replace(/\s+/gu, ' ')
  return trimmed.length > 0 ? trimmed : undefined
}

function todoDetail(value         )                     {
  if (!Array.isArray(value)) return undefined
  let lastCompleted                    
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const record = item                           
    const content = normalizedText(record.content)
    if (content === undefined) continue
    if (record.status === 'in_progress') return content
    if (record.status === 'completed') lastCompleted = content
  }
  return lastCompleted
}

/**
 * One-line activity summary for a native tool call. The agent reports the
 * title, kind, locations, and raw input on `tool_call`; this picks the most
 * specific human-readable detail so a long step shows what is happening.
 * @param update - `tool_call` or `tool_call_update` notification.
 * @returns the summary line, or undefined when the update carries no label.
 */
function toolActivityLine(update                  )                     {
  const meta = update._meta
  const server = normalizedText(update.mcpServerName)
    ?? normalizedText(meta?.mcpServerName)
    ?? normalizedText(meta?.serverName)
    ?? normalizedText(meta?.server)
  const tool = normalizedText(update.mcpToolName)
    ?? normalizedText(meta?.mcpToolName)
    ?? normalizedText(meta?.toolName)
    ?? normalizedText(update.name)
    ?? normalizedText(meta?.name)
  const title = normalizedText(update.title)
  const label = title
    ?? (server !== undefined && tool !== undefined ? `mcp:${server}/${tool}` : undefined)
    ?? tool
    ?? normalizedText(update.kind)
  if (label === undefined) return undefined
  let detail = normalizedText(update.locations?.[0]?.path)
  const raw = update.rawInput
  if (detail === undefined && raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw                           
    const skill = normalizedText(record.skill)
    detail = normalizedText(record.path)
      ?? normalizedText(record.file_path)
      ?? normalizedText(record.filePath)
      ?? normalizedText(record.command)
      ?? normalizedText(record.cmd)
      ?? normalizedText(record.query)
      ?? normalizedText(record.pattern)
      ?? normalizedText(record.url)
      ?? normalizedText(record.description)
      ?? todoDetail(record.todos)
      ?? normalizedText(record.shell_id)
      ?? (skill !== undefined && !label.includes(skill) ? skill : undefined)
  }
  if (detail === undefined) return label
  return `${label} · ${detail.length > ACTIVITY_DETAIL_LIMIT ? `${detail.slice(0, ACTIVITY_DETAIL_LIMIT)}…` : detail}`
}

function numeric(value         )                     {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}


//# sourceURL=../src/acp-turn.ts