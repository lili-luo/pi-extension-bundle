/**
 * Decode `GetChatMessage` response frames into stream chunks.
 *
 * Deltas arrive as field 3 (text), field 9 (thinking), and field 6 (tool-call
 * argument fragments). A tool call stays open until the stop reason, then its
 * arguments are closed as one block so the harness can run the tool itself.
 * Stop reasons 1, 3, and 9 finish as `max-tokens`; 10 finishes as `tool-calls`;
 * 13 finishes as an error; every other reason finishes as `stop`.
 * @module pi-devin-acp/proxy/response
 */

                                                                                                      
import { labeled } from '../labels.js'
import { fieldMap, stringValue, submessage, varintValue,                } from './proto.js'

/** StopReason.INCOMPLETE */
const STOP_INCOMPLETE = 1
/** StopReason.MAX_TOKENS */
const STOP_MAX_TOKENS = 3
/** StopReason.PARTIAL */
const STOP_PARTIAL = 9
/** StopReason.FUNCTION_CALL */
const STOP_FUNCTION_CALL = 10
/** StopReason.ERROR */
const STOP_ERROR = 13

/** One decoded response frame. */
                            
                               
                          
                              
                    
                                                                  
                               
                               
 

function numberOf(value                    )                     {
  if (value === undefined) return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function usageOf(map                          )                         {
  const nested = submessage(map, 7)
  if (nested === undefined) return undefined
  const input = numberOf(varintValue(nested, 2)) ?? 0
  const output = numberOf(varintValue(nested, 3)) ?? 0
  const cacheWrite = numberOf(varintValue(nested, 4))
  const cacheRead = numberOf(varintValue(nested, 5))
  if (input === 0 && output === 0 && cacheWrite === undefined && cacheRead === undefined) return undefined
  return {
    inputTokens: input,
    outputTokens: output,
    ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
    ...cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {},
    totalTokens: input + output + (cacheRead ?? 0) + (cacheWrite ?? 0),
  }
}

function toolCallOf(bytes            )                                                      {
  const map = fieldMap(bytes)
  return {
    id: stringValue(map, 1) ?? '',
    name: stringValue(map, 2) ?? '',
    argumentsJson: stringValue(map, 3) ?? '',
  }
}

/**
 * Decode one `GetChatMessageResponse` message.
 * @param data - protobuf payload of one Connect frame.
 * @returns the delta fields this adapter reads.
 */
export function decodeChatDelta(data            )            {
  const map = fieldMap(data)
  const toolCalls = (map.get(6) ?? [])
    .map(field => field.bytes)
    .filter((bytes)                      => bytes !== undefined)
    .map(toolCallOf)
  return {
    messageId: stringValue(map, 1),
    text: stringValue(map, 3),
    thinking: stringValue(map, 9),
    stopReason: numberOf(varintValue(map, 5)) ?? 0,
    toolCalls,
    usage: usageOf(map),
    requestId: stringValue(map, 17),
  }
}

/** Map a Devin stop reason onto the harness finish vocabulary. */
export function finishForStop(reason        )               {
  switch (reason) {
    case STOP_INCOMPLETE:
    case STOP_MAX_TOKENS:
    case STOP_PARTIAL:
      return { kind: 'max-tokens' }
    case STOP_FUNCTION_CALL:
      return { kind: 'tool-calls' }
    case STOP_ERROR:
      return { kind: 'error', failure: { message: labeled('SERVER', 'Devin stopped the proxy response with an error'), code: 'SERVER' } }
    default:
      return { kind: 'stop' }
  }
}

                     
               
                            
              
 

                    
               
            
              
                   
 

/**
 * Fold response deltas into stream chunks. Text and reasoning each occupy one
 * block until the other kind arrives; tool calls each occupy their own block
 * and close when the response finishes.
 */
export class ProxyResponseAssembler {
          nextIndex = 0
          open                       
                   tools             = []
          stopReason = 0
          sawContent = false

  /**
   * Translate one decoded frame.
   * @param delta - one response frame.
   * @returns the chunks it produces. The terminal finish is emitted by {@link finish}.
   */
  push(delta           )                {
    const chunks                = []
    if (delta.thinking !== undefined && delta.thinking.length > 0) {
      this.sawContent = true
      chunks.push(...this.append('reasoning', delta.thinking))
    }
    if (delta.text !== undefined && delta.text.length > 0) {
      this.sawContent = true
      chunks.push(...this.append('text', delta.text))
    }
    for (const call of delta.toolCalls) {
      if (call.id.length === 0 && call.name.length === 0 && call.argumentsJson.length === 0) continue
      this.sawContent = true
      chunks.push(...this.tool(call))
    }
    if (delta.usage !== undefined) chunks.push({ type: 'usage', usage: delta.usage })
    if (delta.stopReason !== 0) this.stopReason = delta.stopReason
    return chunks
  }

  /**
   * Close every open block and emit the terminal finish.
   * @param upstreamError - set when the stream ended on a Connect error.
   * @returns the closing chunks, ending in `finish`.
   */
  finish(upstreamError               )                {
    const chunks                = []
    chunks.push(...this.closeText())
    for (const tool of this.tools) {
      const block               = {
        type: 'tool-call',
        id: tool.id              ,
        name: tool.name,
        arguments: tool.arguments.length > 0 ? tool.arguments : '{}',
      }
      chunks.push({ type: 'block-end', index: tool.index, block })
    }
    this.tools.length = 0
    if (upstreamError !== undefined) {
      chunks.push({ type: 'finish', reason: upstreamError })
      return chunks
    }
    if (!this.sawContent && this.stopReason === 0) {
      chunks.push({
        type: 'finish',
        reason: { kind: 'error', failure: { message: labeled('EMPTY_RESPONSE', 'Devin proxy returned no content'), code: 'EMPTY_RESPONSE' } },
      })
      return chunks
    }
    chunks.push({ type: 'finish', reason: finishForStop(this.stopReason) })
    return chunks
  }

          append(kind                      , text        )                {
    const chunks                = []
    if (this.open?.kind !== kind) {
      chunks.push(...this.closeText())
      const index = this.nextIndex
      this.nextIndex += 1
      this.open = { index, kind, text: '' }
      chunks.push({ type: 'block-start', index, blockType: kind })
    }
    const open = this.open
    if (open === undefined) return chunks
    open.text += text
    chunks.push(kind === 'text'
      ? { type: 'text-delta', index: open.index, text }
      : { type: 'reasoning-delta', index: open.index, text })
    return chunks
  }

          closeText()                {
    const open = this.open
    if (open === undefined) return []
    this.open = undefined
    const block               = open.kind === 'text'
      ? { type: 'text', text: open.text }
      : { type: 'reasoning', text: open.text }
    return [{ type: 'block-end', index: open.index, block }]
  }

          tool(call                                                     )                {
    const chunks                = [...this.closeText()]
    let tool = call.id.length > 0 ? this.tools.find(entry => entry.id === call.id) : this.tools.at(-1)
    if (tool === undefined || (call.id.length > 0 && tool.id !== call.id)) {
      const index = this.nextIndex
      this.nextIndex += 1
      tool = { index, id: call.id, name: call.name, arguments: '' }
      this.tools.push(tool)
      chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
      chunks.push({
        type: 'tool-call-delta',
        index,
        id: call.id              ,
        ...call.name.length > 0 ? { name: call.name } : {},
        argumentsDelta: call.argumentsJson,
      })
      tool.arguments += call.argumentsJson
      if (call.name.length > 0) tool.name = call.name
      return chunks
    }
    if (call.name.length > 0 && tool.name.length === 0) tool.name = call.name
    tool.arguments += call.argumentsJson
    chunks.push({
      type: 'tool-call-delta',
      index: tool.index,
      id: (tool.id.length > 0 ? tool.id : call.id)              ,
      ...call.name.length > 0 ? { name: call.name } : {},
      argumentsDelta: call.argumentsJson,
    })
    return chunks
  }
}


//# sourceURL=../src/proxy/response.ts