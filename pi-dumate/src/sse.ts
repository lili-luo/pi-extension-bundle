/**
 * Incremental OpenAI chat-completions SSE parser.
 * Deltas are emitted as they arrive. Usage and finish wait until `[DONE]`
 * or the stream end, so usage stays ahead of the terminal chunk.
 * @module pi-dumate/sse
 */

/** Token accounting carried out of one completion. */
export interface RawUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  reasoningTokens?: number
}

/** Finish codes the runtime maps onto DSH finish reasons. */
export type RawFinish = 'stop' | 'tool-calls' | 'max-tokens' | 'error'

/** One parser event, still using plain tool-call ids. */
export type RawChunk =
  | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' | 'tool-call' }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block:
      | { type: 'text'; text: string }
      | { type: 'reasoning'; text: string }
      | { type: 'tool-call'; id: string; name: string; arguments: string } }
  | { type: 'usage'; usage: RawUsage }
  | { type: 'finish'; reason: RawFinish; message?: string }

interface OpenText {
  kind: 'text' | 'reasoning'
  index: number
  text: string
}

interface OpenTool {
  kind: 'tool'
  index: number
  id: string
  name: string
  args: string
  synthetic: boolean
}

type OpenBlock = OpenText | OpenTool

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function parseUsage(value: unknown): RawUsage | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const prompt = finite(record.prompt_tokens)
  const completion = finite(record.completion_tokens)
  if (prompt === undefined || completion === undefined) return undefined
  const details = record.prompt_tokens_details
  const cachedRaw = details !== null && typeof details === 'object'
    ? finite((details as Record<string, unknown>).cached_tokens)
    : undefined
  const cached = cachedRaw === undefined ? 0 : Math.min(cachedRaw, prompt)
  const usage: RawUsage = {
    inputTokens: prompt - cached,
    outputTokens: completion,
    totalTokens: prompt + completion,
  }
  if (cached > 0) usage.cacheReadTokens = cached
  const completionDetails = record.completion_tokens_details
  const reasoning = completionDetails !== null && typeof completionDetails === 'object'
    ? finite((completionDetails as Record<string, unknown>).reasoning_tokens)
    : undefined
  if (reasoning !== undefined && reasoning > 0) usage.reasoningTokens = reasoning
  return usage
}

function looksLikeSse(buffer: string): boolean {
  return /(?:^|\n)\s*(?:data:|event:|id:|:)/.test(buffer)
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function mapFinish(value: unknown): RawFinish | undefined {
  if (value === 'stop') return 'stop'
  if (value === 'tool_calls') return 'tool-calls'
  if (value === 'length') return 'max-tokens'
  if (typeof value === 'string' && value.length > 0) return 'error'
  return undefined
}

/** Parse a DuMate/OpenAI SSE body into ordered raw chunks. */
export class OpenAiSseParser {
  private buffer = ''
  private nextIndex = 0
  private readonly opens: OpenBlock[] = []
  private readonly tools = new Map<number, OpenTool>()
  private usage: RawUsage | undefined
  private pendingFinish: RawFinish | undefined
  private errorMessage: string | undefined
  private closed = false

  /**
   * Feed the next decoded text.
   * @param text - a piece of the response body.
   * @returns chunks that are ready to forward.
   */
  push(text: string): RawChunk[] {
    if (this.closed) return []
    this.buffer += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    if (!looksLikeSse(this.buffer)) {
      const trimmed = this.buffer.trim()
      if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && tryParseJson(trimmed) !== undefined) {
        this.buffer = ''
        const parsed = this.consumeEvent(trimmed)
        if (!this.closed) parsed.push(...this.close())
        return parsed
      }
      return []
    }
    const parts = this.buffer.split('\n\n')
    this.buffer = parts.pop() ?? ''
    const out: RawChunk[] = []
    for (const part of parts) out.push(...this.consumeEvent(part))
    return out
  }

  /**
   * Flush a truncated tail and close the completion.
   * @returns the terminal chunks, if the stream did not already end.
   */
  end(): RawChunk[] {
    if (this.closed) return []
    const tail = this.buffer.trim()
    this.buffer = ''
    const out = tail.length > 0 ? this.consumeEvent(tail) : []
    if (this.closed) return out
    out.push(...this.close())
    return out
  }

  private consumeEvent(part: string): RawChunk[] {
    const dataLines = part.split('\n').filter(line => line.startsWith('data:'))
    let data = ''
    if (dataLines.length > 0) {
      data = dataLines.map(line => line.slice(5).trim()).join('\n')
    } else {
      const trimmed = part.trim()
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) data = trimmed
    }
    if (data.length === 0) return []
    if (data === '[DONE]') return this.close()
    let json: Record<string, unknown>
    try {
      const parsed = JSON.parse(data) as unknown
      if (parsed === null || typeof parsed !== 'object') return []
      json = parsed as Record<string, unknown>
    } catch {
      return []
    }
    if (json.error !== undefined) {
      const error = json.error
      const objectMessage = error !== null && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message.trim()
        : ''
      const stringMessage = typeof error === 'string' ? error.trim() : ''
      const message = objectMessage.length > 0
        ? objectMessage
        : (stringMessage.length > 0 ? stringMessage : '百度搭子返回了错误')
      this.errorMessage = message
      this.pendingFinish = 'error'
      return this.close()
    }
    const usage = parseUsage(json.usage)
    if (usage !== undefined) this.usage = usage
    const choices = Array.isArray(json.choices) ? json.choices : []
    const choice = choices[0]
    if (choice === null || typeof choice !== 'object') return []
    const record = choice as Record<string, unknown>
    const finish = mapFinish(record.finish_reason)
    if (finish !== undefined) {
      this.pendingFinish = finish
      if (finish === 'error' && this.errorMessage === undefined && typeof record.finish_reason === 'string') {
        this.errorMessage = record.finish_reason
      }
    }
    const payload = record.delta !== null && typeof record.delta === 'object'
      ? record.delta as Record<string, unknown>
      : record.message !== null && typeof record.message === 'object'
        ? record.message as Record<string, unknown>
        : {}
    return this.applyDelta(payload)
  }

  private applyDelta(delta: Record<string, unknown>): RawChunk[] {
    const out: RawChunk[] = []
    const reasoning = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : typeof delta.reasoning === 'string' ? delta.reasoning : ''
    if (reasoning.length > 0) out.push(...this.appendText('reasoning', reasoning))
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      out.push(...this.appendText('text', delta.content))
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        if (call !== null && typeof call === 'object') out.push(...this.appendTool(call as Record<string, unknown>))
      }
    }
    return out
  }

  private appendText(kind: 'text' | 'reasoning', text: string): RawChunk[] {
    let open = this.opens.find((block): block is OpenText => block.kind === kind)
    const created = open === undefined
    if (open === undefined) {
      open = { kind, index: this.nextIndex, text: '' }
      this.nextIndex += 1
      this.opens.push(open)
    }
    open.text += text
    const delta = kind === 'text'
      ? { type: 'text-delta' as const, index: open.index, text }
      : { type: 'reasoning-delta' as const, index: open.index, text }
    if (!created) return [delta]
    return [{ type: 'block-start', index: open.index, blockType: kind }, delta]
  }

  private appendTool(call: Record<string, unknown>): RawChunk[] {
    const openaiIndex = typeof call.index === 'number' && call.index >= 0 ? call.index : this.tools.size
    const fn = call.function !== null && typeof call.function === 'object'
      ? call.function as Record<string, unknown>
      : {}
    const namePart = typeof fn.name === 'string' ? fn.name : ''
    const argPart = typeof fn.arguments === 'string'
      ? fn.arguments
      : (fn.arguments !== null && typeof fn.arguments === 'object' ? JSON.stringify(fn.arguments) : '')
    let open = this.tools.get(openaiIndex)
    const created = open === undefined
    if (open === undefined) {
      const provided = typeof call.id === 'string' && call.id.length > 0 ? call.id : undefined
      open = {
        kind: 'tool',
        index: this.nextIndex,
        id: provided ?? `call_${openaiIndex}`,
        name: '',
        args: '',
        synthetic: provided === undefined,
      }
      this.nextIndex += 1
      this.tools.set(openaiIndex, open)
      this.opens.push(open)
    } else if (open.synthetic && typeof call.id === 'string' && call.id.length > 0) {
      open.id = call.id
      open.synthetic = false
    }
    if (namePart.length > 0) open.name = open.name.length > 0 ? open.name : namePart
    if (argPart.length > 0) open.args += argPart
    const delta: RawChunk = {
      type: 'tool-call-delta',
      index: open.index,
      id: open.id,
      argumentsDelta: argPart,
      ...(namePart.length > 0 ? { name: namePart } : {}),
    }
    if (!created) return argPart.length > 0 || namePart.length > 0 ? [delta] : []
    return [{ type: 'block-start', index: open.index, blockType: 'tool-call' }, delta]
  }

  private close(): RawChunk[] {
    if (this.closed) return []
    this.closed = true
    const out: RawChunk[] = []
    for (const block of this.opens) {
      if (block.kind === 'tool') {
        out.push({
          type: 'block-end',
          index: block.index,
          block: {
            type: 'tool-call',
            id: block.id,
            name: block.name.length > 0 ? block.name : 'tool',
            arguments: block.args.length > 0 ? block.args : '{}',
          },
        })
      } else {
        out.push({
          type: 'block-end',
          index: block.index,
          block: block.kind === 'text'
            ? { type: 'text', text: block.text }
            : { type: 'reasoning', text: block.text },
        })
      }
    }
    if (this.usage !== undefined) out.push({ type: 'usage', usage: this.usage })
    const reason = this.pendingFinish ?? (this.tools.size > 0 ? 'tool-calls' : 'stop')
    const finish: RawChunk = reason === 'error' && this.errorMessage !== undefined
      ? { type: 'finish', reason, message: this.errorMessage }
      : { type: 'finish', reason }
    out.push(finish)
    return out
  }
}
