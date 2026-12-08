/**
 * Pi v1.7.0 Coding Agent Extension Adapter for Cognition Devin.
 *
 * Bridges Pi's `TranscriptContext` and `AssistantMessageEventStream` protocol
 * onto {@link DevinRuntime}, supporting both `ACP` (`native`, driving `devin acp`)
 * and `Proxy` (`proxy`, direct `GetChatMessage` where Pi runs every tool),
 * automatic pre-visible-output retry on transient errors, `/devin` commands,
 * footer status updates, and clean `session_shutdown` teardown.
 * @module pi-devin-acp/pi-bridge
 */

import {
  calculateCost,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  getSystemMessageText,
  parseStreamingJson,
  parseToolCallArguments,
  renderSystemMessageUpdate,
           
                        
                                   
               
               
             
                            
                           
                     
                   
                       
            
                
                         
                         
                   
} from '@earendil-works/pi-ai'
             
               
                          
                   
                          
                 
                                        
import { buildLayouts, loginCommand, pluginHome } from './accounts.js'
import { asEffort, EFFORTS, FALLBACK_MODELS,                              } from './catalog.js'
import {
  asCacheKeepaliveMode,
  asEngineMode,
  CACHE_KEEPALIVE_MODES,
  CUSTOM_FUSION_PREFIX,
  DEFAULT_MAX_SIDEKICK_STEPS,
  ENGINE_MODES,
  importFromDshConfig,
  MAX_FUSION_PRESETS,
  MAX_SIDEKICK_PROMPT_CHARS,
  saveConfigFile,
                      
              
                  
                    
} from './config.js'
                                                                                               
import { normalizeFusionPresets } from './proxy/fusion.js'
import { resolveDevinBinary } from './preflight.js'
                                                  
import {                        DevinRuntime,                                     } from './runtime.js'
import { digest } from './util.js'

/** Custom API identifier declared on Devin models in Pi. */
export const DEVIN_PI_API = 'devin-acp'
/** Placeholder baseUrl required by Pi's provider validator. */
export const DEVIN_PI_BASE_URL = 'https://app.devin.ai'
/** Non-empty placeholder key so Pi treats Devin as configured without `/login`. */
export const DEVIN_PI_PLACEHOLDER_KEY = 'devin-acp-local'
/** Maximum automatic retries inside `streamSimple` before surfacing a pre-visible error. */
export const MAX_STREAM_RETRIES = 4
/** Failure codes automatically retried inside `streamSimple` before any visible block is emitted. */
export const RETRYABLE_STREAM_CODES                      = new Set([
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
])

const BASE_BACKOFF_MS = 2_000
const MAX_BACKOFF_MS = 15_000
const JITTER_RATIO = 0.15

/**
 * Map Pi thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)
 * to Devin `Effort` values (`undefined` preserves each model's default effort).
 */
export function mapPiReasoningToEffort(reasoning                    )                     {
  if (reasoning === undefined) return undefined
  return asEffort(reasoning)
}

function starterModelsFor(runtime              )                        {
  if (runtime.discoveredModels || runtime.visibleModelsList().length > 0) {
    return runtime.listModels()
  }
  const live = runtime.listModels()
  if (live.some(m => m.family !== 'fusion')) return live
  return live.length > 0 ? [...FALLBACK_MODELS, ...live] : FALLBACK_MODELS
}

/** Build Pi `ProviderChatModelConfig[]` from the {@link DevinRuntime} catalog. */
export function buildPiModels(runtime              )                            {
  return starterModelsFor(runtime).map((entry) => {
    const efforts = entry.efforts
    const hasSelector = efforts.length > 0
    return {
      type: 'chat',
      id: entry.id,
      name: runtime.modelDisplayName(entry.id, entry.name),
      api: DEVIN_PI_API,
      baseUrl: DEVIN_PI_BASE_URL,
      reasoning: hasSelector,
      ...(hasSelector ? {
        thinkingLevelMap: {
          off: efforts.includes('off') ? 'off' : null,
          minimal: efforts.includes('minimal') ? 'minimal' : null,
          low: efforts.includes('low') ? 'low' : null,
          medium: efforts.includes('medium') ? 'medium' : null,
          high: efforts.includes('high') ? 'high' : null,
          ...(efforts.includes('xhigh') ? { xhigh: 'xhigh' } : {}),
          ...(efforts.includes('max') ? { max: 'max' } : {}),
        },
      } : {}),
      input: entry.supportsImages ? ['text', 'image'] : ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: runtime.configuredContextWindow() > 0
        ? runtime.configuredContextWindow()
        : (runtime.findModel(entry.id)?.contextWindow ?? entry.contextWindow),
      maxTokens: entry.maxOutputTokens ?? 65_536,
    }
  })
}

function convertPiUserContent(
  content                        ,
  msgIndex        ,
)                 {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content }] : []
  }
  const blocks                 = []
  let imgCount = 0
  for (const item of content) {
    if (item.type === 'text') {
      if (item.text.length > 0) blocks.push({ type: 'text', text: item.text })
    } else if (item.type === 'image') {
      const idx = ++imgCount
      blocks.push({
        type: 'image',
        attachment: { attachmentId: `pi_uimg_${msgIndex}_${idx}`, width: 0, height: 0, mimeType: item.mimeType },
        data: item.data,
        mimeType: item.mimeType,
      })
    }
  }
  return blocks
}

function convertPiAssistantContent(content                             )                 {
  const blocks                 = []
  for (const item of content) {
    if (item.type === 'text') {
      if (item.text.length > 0) blocks.push({ type: 'text', text: item.text })
    } else if (item.type === 'thinking') {
      if (item.thinking.length > 0 || item.thinkingSignature !== undefined) {
        blocks.push({
          type: 'reasoning',
          text: item.thinking,
          ...(item.thinkingSignature !== undefined ? { signature: item.thinkingSignature } : {}),
        })
      }
    } else if (item.type === 'toolCall') {
      blocks.push({
        type: 'tool-call',
        id: item.id,
        name: item.name,
        arguments: JSON.stringify(item.arguments ?? {}),
        ...(item.thoughtSignature !== undefined ? { thoughtSignature: item.thoughtSignature } : {}),
      })
    }
  }
  return blocks
}

function convertPiToolResultContent(
  content                              ,
  msgIndex        ,
)                 {
  const blocks                 = []
  let imgCount = 0
  for (const item of content) {
    if (item.type === 'text') {
      if (item.text.length > 0) blocks.push({ type: 'text', text: item.text })
    } else if (item.type === 'image') {
      const idx = ++imgCount
      blocks.push({
        type: 'image',
        attachment: { attachmentId: `pi_timg_${msgIndex}_${idx}`, width: 0, height: 0, mimeType: item.mimeType },
        data: item.data,
        mimeType: item.mimeType,
      })
    }
  }
  return blocks
}

function convertPiTool(tool      )             {
  return {
    name: tool.name,
    description: tool.description,
    parameters: (tool.parameters ?? {})                           ,
  }
}

/**
 * Convert a Pi `TranscriptContext` (or raw `Context`) into canonical {@link GenerateOptions}.
 * Synthesizes deterministic prefix-stable message ids so ACP session reuse works
 * across Pi turns.
 */
export function convertPiContextToGenerateOptions(
  model                                     ,
  context                             ,
  options                                                                     ,
)                  {
  const rawContext = context                                                      
  const messages = context.messages
  const firstIsSystem = messages[0]?.role === 'system'
  const currentSystem = getCurrentSystemPrompt(messages)
  const baseSystem = firstIsSystem
    ? getSystemMessageText(messages[0]                 )
    : (rawContext.systemPrompt ?? '')
  const system = baseSystem.length > 0
    ? baseSystem
    : (!firstIsSystem && currentSystem.length > 0 ? currentSystem : '')

  const resolvedTools = getCurrentTools(messages)
  const effectiveTools = resolvedTools.length > 0 ? resolvedTools : (rawContext.tools ?? [])

  const startIdx = firstIsSystem ? 1 : 0
  const converted                   = []
  for (let i = startIdx; i < messages.length; i++) {
    const msg = messages[i]           
    if (msg.role === 'system') {
      const updateText = renderSystemMessageUpdate(msg)
      if (updateText.trim().length > 0) {
        converted.push({
          id: digest({ role: 'system', index: i, timestamp: msg.timestamp, text: updateText }),
          role: 'system',
          content: [{ type: 'text', text: updateText }],
          source: { kind: 'system-update' },
        })
      }
      continue
    }
    if (msg.role === 'user') {
      const content = convertPiUserContent(msg.content, i)
      converted.push({
        id: digest({ role: 'user', index: i, timestamp: msg.timestamp, content }),
        role: 'user',
        content,
        source: { kind: 'user' },
      })
      continue
    }
    if (msg.role === 'assistant') {
      const content = convertPiAssistantContent(msg.content)
      converted.push({
        id: digest({ role: 'assistant', index: i, timestamp: msg.timestamp, content }),
        role: 'assistant',
        content,
        source: { kind: 'model', provider: msg.provider || model.provider, model: msg.model },
      })
      continue
    }
    if (msg.role === 'toolResult') {
      const content = convertPiToolResultContent(msg.content, i)
      converted.push({
        id: digest({ role: 'tool', index: i, timestamp: msg.timestamp, toolCallId: msg.toolCallId, isError: msg.isError, content }),
        role: 'tool',
        toolCallId: msg.toolCallId,
        content,
        isError: msg.isError,
        source: { kind: 'tool', callId: msg.toolCallId },
      })
    }
  }

  const effort = mapPiReasoningToEffort(options?.reasoning)
  const sessionId = options?.sessionId ?? options?.fallbackSessionId

  return {
    provider: model.provider,
    model: model.id,
    ...(system.length > 0 ? { system } : {}),
    messages: converted,
    ...(effectiveTools.length > 0 ? { tools: effectiveTools.map(convertPiTool) } : {}),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    ...(sessionId !== undefined && sessionId.length > 0 ? { sessionId } : {}),
    ...(options?.cwd !== undefined && options.cwd.length > 0 ? { cwd: options.cwd } : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  }
}

/** Abort-aware sleep helper used between automatic in-stream retries. */
export async function sleepWithAbort(ms        , signal              )                   {
  if (signal?.aborted === true) return false
  if (ms <= 0) return true
  return new Promise         ((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = ()       => {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Compute jittered backoff delay in milliseconds for a retryable stream error,
 * or `-1` when the upstream retry-after exceeds the retry window.
 */
export function computeRetryDelayMs(error         , attempt        , random               = Math.random)         {
  const retryAfter = (error                                             )?.providerRetryAfterMs
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
    if (retryAfter > MAX_BACKOFF_MS) return -1
    const jitter = retryAfter * JITTER_RATIO * (random() * 2 - 1)
    const minFloor = Math.min(BASE_BACKOFF_MS, retryAfter)
    return Math.max(minFloor, Math.min(MAX_BACKOFF_MS, Math.round(retryAfter + jitter)))
  }
  const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * (2 ** attempt))
  const jitter = base * JITTER_RATIO * (random() * 2 - 1)
  return Math.max(BASE_BACKOFF_MS, Math.min(MAX_BACKOFF_MS, Math.round(base + jitter)))
}

function errorCodeOf(error         )                     {
  const code = (error                             )?.code
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

/** Options for {@link createPiStreamSimple}. */
                                        
                       
                                         
                                   
                                                                
                     
                       
                             
 

/**
 * Build a `streamSimple` handler driving {@link DevinRuntime.stream} and
 * enforcing strict Pi `AssistantMessageEventStream` semantics plus automatic
 * pre-visible-output retry on transient failures.
 */
export function createPiStreamSimple(
  bridgeOptions                       ,
)                                                                                                                {
  const { runtime } = bridgeOptions
  const sleepFn = bridgeOptions.sleep ?? sleepWithAbort
  const maxRetries = bridgeOptions.maxRetries ?? MAX_STREAM_RETRIES
  const randomFn = bridgeOptions.random ?? Math.random

  return (model, context, options) => {
    const stream = createAssistantMessageEventStream()

    void (async () => {
      const output                   = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'pending',
        timestamp: Date.now(),
      }

      let started = false
      let emittedVisible = false
      let openBlock                                                                              

      const ensureStarted = ()       => {
        if (started) return
        started = true
        stream.push({ type: 'start', partial: output })
      }

      const closeOpenBlock = ()       => {
        if (openBlock === undefined) return
        const { contentIndex, type } = openBlock
        openBlock = undefined
        const block = output.content[contentIndex]
        if (block === undefined) return
        if (type === 'thinking' && block.type === 'thinking') {
          stream.push({ type: 'thinking_end', contentIndex, content: block.thinking, partial: output })
        } else if (type === 'text' && block.type === 'text') {
          stream.push({ type: 'text_end', contentIndex, content: block.text, partial: output })
        } else if (type === 'toolCall' && block.type === 'toolCall') {
          stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: output })
        }
      }

      const failStream = (reason                     , message        )       => {
        closeOpenBlock()
        output.stopReason = reason
        output.errorMessage = message
        stream.push({ type: 'error', reason, error: output })
        stream.end()
      }

      try {
        if (options?.signal?.aborted === true) {
          failStream('aborted', 'Request aborted')
          return
        }

        let reqOptions = convertPiContextToGenerateOptions(model, context, {
          ...options,
          ...(bridgeOptions.getSessionId?.() !== undefined ? { fallbackSessionId: bridgeOptions.getSessionId() } : {}),
          ...(bridgeOptions.getCwd?.() !== undefined ? { cwd: bridgeOptions.getCwd() } : {}),
        })

        if (options?.onPayload !== undefined) {
          const replaced = await options.onPayload(reqOptions, model)
          if (replaced !== undefined && replaced !== null && typeof replaced === 'object') {
            reqOptions = replaced                   
          }
        }

        let attempt = 0
        for (;;) {
          let pendingTerminal 
                                                                     
                                                                            
                                                
                       
          try {
            for await (const chunk of runtime.stream(reqOptions)) {
              if (options?.onProviderStreamEvent !== undefined) {
                await options.onProviderStreamEvent(chunk, model)
              }
              switch (chunk.type) {
                case 'block-start': {
                  ensureStarted()
                  closeOpenBlock()
                  const contentIndex = output.content.length
                  if (chunk.blockType === 'reasoning') {
                    output.content.push({ type: 'thinking', thinking: '' })
                    openBlock = { contentIndex, type: 'thinking' }
                    stream.push({ type: 'thinking_start', contentIndex, partial: output })
                  } else if (chunk.blockType === 'text') {
                    emittedVisible = true
                    output.content.push({ type: 'text', text: '' })
                    openBlock = { contentIndex, type: 'text' }
                    stream.push({ type: 'text_start', contentIndex, partial: output })
                  } else if (chunk.blockType === 'tool-call') {
                    emittedVisible = true
                    output.content.push({ type: 'toolCall', id: '', name: '', arguments: {} })
                    openBlock = { contentIndex, type: 'toolCall' }
                    stream.push({ type: 'toolcall_start', contentIndex, partial: output })
                  }
                  break
                }
                case 'reasoning-delta': {
                  if (openBlock?.type !== 'thinking') {
                    ensureStarted()
                    closeOpenBlock()
                    const contentIndex = output.content.length
                    output.content.push({ type: 'thinking', thinking: '' })
                    openBlock = { contentIndex, type: 'thinking' }
                    stream.push({ type: 'thinking_start', contentIndex, partial: output })
                  }
                  const block = output.content[openBlock.contentIndex]                   
                  block.thinking += chunk.text
                  stream.push({
                    type: 'thinking_delta',
                    contentIndex: openBlock.contentIndex,
                    delta: chunk.text,
                    partial: output,
                  })
                  break
                }
                case 'text-delta': {
                  emittedVisible = true
                  if (openBlock?.type !== 'text') {
                    ensureStarted()
                    closeOpenBlock()
                    const contentIndex = output.content.length
                    output.content.push({ type: 'text', text: '' })
                    openBlock = { contentIndex, type: 'text' }
                    stream.push({ type: 'text_start', contentIndex, partial: output })
                  }
                  const block = output.content[openBlock.contentIndex]               
                  block.text += chunk.text
                  stream.push({
                    type: 'text_delta',
                    contentIndex: openBlock.contentIndex,
                    delta: chunk.text,
                    partial: output,
                  })
                  break
                }
                case 'tool-call-delta': {
                  emittedVisible = true
                  if (openBlock?.type !== 'toolCall') {
                    ensureStarted()
                    closeOpenBlock()
                    const contentIndex = output.content.length
                    output.content.push({ type: 'toolCall', id: '', name: '', arguments: {} })
                    openBlock = { contentIndex, type: 'toolCall' }
                    stream.push({ type: 'toolcall_start', contentIndex, partial: output })
                  }
                  const block = output.content[openBlock.contentIndex]            
                  block.id = chunk.id
                  block.name = chunk.name
                  block.arguments = parseStreamingJson(chunk.argumentsDelta)
                  stream.push({
                    type: 'toolcall_delta',
                    contentIndex: openBlock.contentIndex,
                    delta: chunk.argumentsDelta,
                    partial: output,
                  })
                  break
                }
                case 'block-end': {
                  if (openBlock === undefined) break
                  const { contentIndex, type } = openBlock
                  openBlock = undefined
                  const target = output.content[contentIndex]
                  if (type === 'thinking' && target?.type === 'thinking' && chunk.block.type === 'reasoning') {
                    target.thinking = chunk.block.text
                    if (chunk.block.signature !== undefined) target.thinkingSignature = chunk.block.signature
                    stream.push({ type: 'thinking_end', contentIndex, content: target.thinking, partial: output })
                  } else if (type === 'text' && target?.type === 'text' && chunk.block.type === 'text') {
                    emittedVisible = true
                    target.text = chunk.block.text
                    stream.push({ type: 'text_end', contentIndex, content: target.text, partial: output })
                  } else if (type === 'toolCall' && target?.type === 'toolCall' && chunk.block.type === 'tool-call') {
                    emittedVisible = true
                    target.id = chunk.block.id
                    target.name = chunk.block.name
                    if (chunk.block.thoughtSignature !== undefined) target.thoughtSignature = chunk.block.thoughtSignature
                    Object.assign(target, parseToolCallArguments(chunk.block.arguments))
                    stream.push({ type: 'toolcall_end', contentIndex, toolCall: target, partial: output })
                  }
                  break
                }
                case 'usage': {
                  output.usage.input = chunk.usage.inputTokens
                  output.usage.output = chunk.usage.outputTokens
                  output.usage.cacheRead = chunk.usage.cacheReadTokens ?? 0
                  output.usage.cacheWrite = chunk.usage.cacheWriteTokens ?? 0
                  if (chunk.usage.reasoningTokens !== undefined) {
                    output.usage.reasoning = chunk.usage.reasoningTokens
                  }
                  output.usage.totalTokens = chunk.usage.totalTokens
                  calculateCost(model, output.usage)
                  break
                }
                case 'finish': {
                  closeOpenBlock()
                  switch (chunk.reason.kind) {
                    case 'stop':
                      pendingTerminal = { kind: 'done', reason: 'stop' }
                      break
                    case 'tool-calls':
                      pendingTerminal = { kind: 'done', reason: 'toolUse' }
                      break
                    case 'max-tokens':
                      pendingTerminal = { kind: 'done', reason: 'length' }
                      break
                    case 'aborted':
                      pendingTerminal = { kind: 'fail', reason: 'aborted', message: chunk.reason.failure.message || 'Request aborted' }
                      break
                    case 'error': {
                      const errCode = chunk.reason.failure.code
                      if (
                        !emittedVisible
                        && attempt < maxRetries
                        && RETRYABLE_STREAM_CODES.has(errCode)
                        && options?.signal?.aborted !== true
                      ) {
                        pendingTerminal = { kind: 'retry', errCode }
                      } else {
                        pendingTerminal = { kind: 'fail', reason: 'error', message: chunk.reason.failure.message || 'Provider stream error' }
                      }
                      break
                    }
                  }
                  break
                }
              }
            }

            if (pendingTerminal?.kind === 'retry') {
              const delayMs = computeRetryDelayMs({ code: pendingTerminal.errCode }, attempt, randomFn)
              if (delayMs >= 0) {
                attempt += 1
                const ok = await sleepFn(delayMs, options?.signal)
                if (!ok) {
                  failStream('aborted', 'Request aborted')
                  return
                }
                continue
              }
              failStream('error', `Provider stream error (${pendingTerminal.errCode})`)
              return
            }
            if (pendingTerminal?.kind === 'done') {
              ensureStarted()
              output.stopReason = pendingTerminal.reason
              bridgeOptions.onTurnFinished?.()
              stream.push({ type: 'done', reason: pendingTerminal.reason, message: output })
              stream.end()
              return
            }
            if (pendingTerminal?.kind === 'fail') {
              failStream(pendingTerminal.reason, pendingTerminal.message)
              return
            }
            if (options?.signal?.aborted === true) {
              failStream('aborted', 'Request aborted')
              return
            }
            throw new Error('Devin stream ended without a finish event')
          } catch (error) {
            if (options?.signal?.aborted === true || errorCodeOf(error) === 'ABORTED' || errorCodeOf(error) === 'CLIENT_ABORT') {
              failStream('aborted', error instanceof Error ? error.message : 'Request aborted')
              return
            }
            const code = errorCodeOf(error)
            const canRetry = !emittedVisible
              && attempt < maxRetries
              && code !== undefined
              && RETRYABLE_STREAM_CODES.has(code)
            if (canRetry) {
              const delayMs = computeRetryDelayMs(error, attempt, randomFn)
              if (delayMs >= 0) {
                closeOpenBlock()
                attempt += 1
                const ok = await sleepFn(delayMs, options?.signal)
                if (!ok) {
                  failStream('aborted', 'Request aborted')
                  return
                }
                continue
              }
            }
            const message = error instanceof Error ? error.message : String(error)
            failStream('error', message)
            return
          }
        }
      } catch (outerError) {
        if (options?.signal?.aborted === true) {
          failStream('aborted', 'Request aborted')
        } else {
          failStream('error', outerError instanceof Error ? outerError.message : String(outerError))
        }
      }
    })()

    return stream
  }
}

/** Inline image resolver supporting base64 Pi `ImageContent` blocks. */
export async function resolveInlineImage(block                                                           )                                                          {
  if (typeof block.data === 'string' && block.data.length > 0 && typeof block.mimeType === 'string' && block.mimeType.length > 0) {
    return { data: block.data, mimeType: block.mimeType }
  }
  return undefined
}

/** Mutable config container shared between `/devin` commands and runtime registration. */
                              
                
                    
 

/** Parse engine mode user input (`acp` aliases `native`). */
export function parseDevinEngineMode(raw        )                         {
  const lower = raw.trim().toLowerCase()
  if (lower === 'acp') return 'native'
  return asEngineMode(lower)
}

/** Format remaining prompt-cache TTL into a concise badge string. */
export function formatCacheCompact(remainingMs        )         {
  const totalSec = Math.max(1, Math.ceil(remainingMs / 1_000))
  if (totalSec >= 3_600) {
    const hours = Math.floor(totalSec / 3_600)
    const mins = Math.floor((totalSec % 3_600) / 60)
    return `${hours}h${String(mins).padStart(2, '0')}m`
  }
  if (totalSec >= 600) return `${Math.floor(totalSec / 60)}m`
  if (totalSec >= 60) {
    const mins = Math.floor(totalSec / 60)
    const secs = totalSec % 60
    return `${mins}:${String(secs).padStart(2, '0')}`
  }
  return `${totalSec}s`
}

function formatFooterStatus(runtime              , sessionId         , nowMs = Date.now())         {
  const mode = runtime.engineMode() === 'native' ? 'acp' : 'proxy'
  const enabledAccounts = runtime.accounts().filter(a => a.enabled && a.signedIn).length
  const acctText = enabledAccounts > 1 ? ` · ${enabledAccounts} accts` : ''
  const cache = sessionId ? runtime.cacheStatus(sessionId) : null
  const remainingMs = cache ? Date.parse(cache.expiresAt) - nowMs : 0
  const kaTag = cache?.pings ? ` ↻${cache.pings}` : (cache?.keepalive ? ' ↻' : '')
  const cacheText = remainingMs > 0 ? ` · cache ${formatCacheCompact(remainingMs)}${kaTag}` : ''
  return `devin: ${mode}${acctText}${cacheText}`
}

/** Format a human-readable status summary for `/devin status`. */
export function formatStatusReport(
  status             ,
  cache                          = null,
  nowMs = Date.now(),
  sessionUsage                      = null,
)         {
  const engineLabel = status.engineMode === 'native' ? 'ACP (native)' : 'Proxy (GetChatMessage)'
  const keepaliveSuffix = status.engineMode === 'proxy' ? ` | Keepalive: ${status.cacheKeepalive}` : ''
  const lines = [
    `Provider: ${status.displayName} (state: ${status.state} — ${status.detail})`,
    `Engine: ${engineLabel}${keepaliveSuffix} | CLI: ${status.binary || 'not found'}${status.shortVersion && status.shortVersion !== 'unknown' ? ` (v${status.shortVersion})` : ''}`,
    `Models: ${status.models.length} enabled / ${status.availableModels.length} available | Live ACP sessions: ${status.liveSessions}`,
  ]
  if (status.fusionPresets.length > 0) {
    const enabledCount = status.fusionPresets.filter(preset => preset.enabled).length
    lines.push(`Fusion presets: ${enabledCount} enabled / ${status.fusionPresets.length} configured`)
  }
  if (sessionUsage?.fusion) {
    const f = sessionUsage.fusion
    const leadTok = f.leadInputTokens + f.leadOutputTokens + f.leadCacheReadTokens
    const sidekickTok = f.sidekickInputTokens + f.sidekickOutputTokens + f.sidekickCacheReadTokens
    lines.push(
      `Fusion usage (${f.presetName}): Lead ${f.leadModel}=${leadTok} tok (${f.leadTurns}x) | Sidekick ${f.sidekickModel}=${sidekickTok} tok (${f.sidekickTurns}x)`,
    )
  }
  if (cache) {
    const remainingMs = Date.parse(cache.expiresAt) - nowMs
    const kaNote = `${cache.keepalive ? ' · keepalive active' : ''}${cache.pings ? ` (renewed ${cache.pings}x)` : ''}`
    lines.push(
      remainingMs > 0
        ? `Prompt cache: ${formatCacheCompact(remainingMs)} remaining (${cache.source})${kaNote}`
        : `Prompt cache: expired (${cache.source})`,
    )
  }
  lines.push(`Accounts (${status.accounts.length}):`)
  for (const acct of status.accounts) {
    const flags = [
      acct.system ? 'system' : 'sandbox',
      acct.enabled ? 'enabled' : 'disabled',
      acct.signedIn ? acct.source : 'signed-out',
      `p${acct.priority}/w${acct.weight}`,
      acct.state,
    ]
    if (acct.keyHint) flags.push(acct.keyHint)
    if (acct.cooldown) flags.push(`cooldown=${acct.cooldown.reason}`)
    lines.push(`  - ${acct.id}${acct.identity ? ` <${acct.identity}>` : ''}${acct.label && acct.label !== acct.id ? ` (${acct.label})` : ''}: ${flags.join(' | ')}`)
  }
  if (status.error) lines.push(`Last error: ${status.error}`)
  return lines.join('\n')
}

function formatUsdMicros(micros        )         {
  const sign = micros < 0 ? '-' : ''
  return `${sign}$${(Math.abs(micros) / 1_000_000).toFixed(2)}`
}

/** Format a human-readable plan quota report for `/devin quota`. */
export function formatQuotaReport(status                  )         {
  if (status.state !== 'ok' || status.quota === undefined) {
    return `Devin Quota (${status.state}): ${status.reason ?? 'unavailable'}`
  }
  const q = status.quota
  const lines = [
    `Quota${status.accountId ? ` [${status.accountId}]` : ''}: ${q.planName || 'Devin'}${q.cycleStart && q.cycleEnd ? ` (${q.cycleStart.slice(0, 10)} – ${q.cycleEnd.slice(0, 10)})` : ''}`,
  ]
  if (!q.hideDailyQuota && q.dailyRemainingPercent !== undefined) {
    lines.push(`  • Daily remaining: ${q.dailyRemainingPercent}%${q.dailyResetAt ? ` (resets ${q.dailyResetAt})` : ''}`)
  }
  if (!q.hideWeeklyQuota && q.weeklyRemainingPercent !== undefined) {
    lines.push(`  • Weekly remaining: ${q.weeklyRemainingPercent}%${q.weeklyResetAt ? ` (resets ${q.weeklyResetAt})` : ''}`)
  }
  if (q.acuConsumed !== undefined) {
    lines.push(`  • ACU: ${q.acuConsumed}${q.acuLimit !== undefined ? ` / ${q.acuLimit}` : ''}`)
  }
  if (q.dollarsConsumed !== undefined) {
    lines.push(`  • Usage: $${q.dollarsConsumed.toFixed(2)}${q.dollarsLimit !== undefined ? ` / $${q.dollarsLimit.toFixed(2)}` : ''}`)
  }
  if (q.availablePromptCredits !== undefined) {
    lines.push(`  • Prompt credits: ${q.availablePromptCredits < 0 ? 'Unlimited' : q.availablePromptCredits}`)
  }
  if (q.overageBalanceMicros !== 0) {
    lines.push(`  • On-demand balance: ${formatUsdMicros(q.overageBalanceMicros)}`)
  }
  return lines.join('\n')
}

function splitQuotedTokens(raw        )           {
  const tokens           = []
  let current = ''
  let quote                        
  let hasToken = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] 
    if (quote !== undefined) {
      if (ch === '\\' && i + 1 < raw.length) {
        current += raw[i + 1] 
        i += 1
        continue
      }
      if (ch === quote) {
        quote = undefined
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return tokens
}

function parseFusionAddTokens(tokens                   )                                                                    {
  const positional           = []
  let leadEffort                    
  let sidekickEffort                    
  let maxSteps = DEFAULT_MAX_SIDEKICK_STEPS
  let sidekickPrompt = ''

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] 
    const nextValue = (prefix        )                     => {
      if (tok.startsWith(`${prefix}=`)) return tok.slice(prefix.length + 1)
      if (tok === prefix && i + 1 < tokens.length) {
        i += 1
        return tokens[i] 
      }
      return undefined
    }
    if (tok === '--lead-effort' || tok.startsWith('--lead-effort=')) {
      const val = nextValue('--lead-effort')
      if (val === undefined) return { ok: false, error: 'Missing value for --lead-effort.' }
      const effort = asEffort(val)
      if (effort === undefined) return { ok: false, error: `Invalid --lead-effort "${val}". Expected: ${EFFORTS.join(', ')}.` }
      leadEffort = effort
      continue
    }
    if (tok === '--sidekick-effort' || tok.startsWith('--sidekick-effort=')) {
      const val = nextValue('--sidekick-effort')
      if (val === undefined) return { ok: false, error: 'Missing value for --sidekick-effort.' }
      const effort = asEffort(val)
      if (effort === undefined) return { ok: false, error: `Invalid --sidekick-effort "${val}". Expected: ${EFFORTS.join(', ')}.` }
      sidekickEffort = effort
      continue
    }
    if (tok === '--max-steps' || tok.startsWith('--max-steps=')) {
      const val = nextValue('--max-steps')
      if (val === undefined) return { ok: false, error: 'Missing value for --max-steps.' }
      const parsed = Number(val)
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
        return { ok: false, error: `Invalid --max-steps "${val}". Expected integer 0..100 (0 = unlimited).` }
      }
      maxSteps = parsed
      continue
    }
    if (tok === '--prompt' || tok.startsWith('--prompt=')) {
      const val = nextValue('--prompt')
      if (val === undefined) return { ok: false, error: 'Missing value for --prompt.' }
      if ([...val.trim()].length > MAX_SIDEKICK_PROMPT_CHARS) {
        return { ok: false, error: `--prompt exceeds ${MAX_SIDEKICK_PROMPT_CHARS} characters.` }
      }
      sidekickPrompt = val.trim()
      continue
    }
    if (tok.startsWith('--')) return { ok: false, error: `Unknown option "${tok}".` }
    positional.push(tok)
  }

  const leadModel = (positional[0] ?? '').trim()
  const sidekickModel = (positional[1] ?? '').trim()
  if (leadModel.length === 0 || sidekickModel.length === 0) {
    return {
      ok: false,
      error: 'Usage: /devin fusion add <leadModel> <sidekickModel> [name] [--lead-effort=...] [--sidekick-effort=...] [--max-steps=0..100] [--prompt=...]',
    }
  }
  if (
    leadModel.startsWith(CUSTOM_FUSION_PREFIX) || leadModel.startsWith('fusion-')
    || sidekickModel.startsWith(CUSTOM_FUSION_PREFIX) || sidekickModel.startsWith('fusion-')
  ) {
    return { ok: false, error: 'Lead and Sidekick models cannot reference another Fusion preset.' }
  }
  const name = positional.slice(2).join(' ').trim().slice(0, 80)
  return {
    ok: true,
    preset: {
      id: '',
      name,
      leadModel,
      ...(leadEffort !== undefined ? { leadEffort } : {}),
      sidekickModel,
      ...(sidekickEffort !== undefined ? { sidekickEffort } : {}),
      ...(maxSteps > 0 ? { maxSidekickSteps: maxSteps } : {}),
      ...(sidekickPrompt.length > 0 ? { sidekickPrompt } : {}),
      enabled: true,
    },
  }
}

function splitTokens(raw        )           {
  return raw.trim().split(/\s+/).filter(Boolean)
}

/**
 * Wire the Devin ACP/Proxy provider, `/devin` command, footer status, and
 * `session_shutdown` cleanup into Pi's {@link ExtensionAPI}.
 */
export function registerDevinExtension(
  pi              ,
  runtime              ,
  configState             ,
  options                                     = {},
)   
                             
                                                                              
                                                   
  {
  const providerId = configState.config.provider
  let activeSessionId                    
  let activeCwd                    
  let disposed = false
  let lastFooterCtx                                                    
  let footerTimer                                            
  const subagentSessionIds = new Set        ()

  const stopFooterTimer = ()       => {
    if (!footerTimer) return
    clearInterval(footerTimer)
    footerTimer = undefined
  }

  const streamSimple = createPiStreamSimple({
    runtime,
    getSessionId: () => activeSessionId,
    getCwd: () => activeCwd,
    onTurnFinished: () => {
      if (lastFooterCtx) syncFooterStatus(lastFooterCtx)
    },
  })

  const buildProviderConfig = ()                 => ({
    name: runtime.displayName(),
    baseUrl: DEVIN_PI_BASE_URL,
    apiKey: DEVIN_PI_PLACEHOLDER_KEY,
    authHeader: false,
    api: DEVIN_PI_API,
    models: buildPiModels(runtime),
    refreshModels: async (refreshCtx                      ) => {
      if (refreshCtx.allowNetwork && !refreshCtx.signal.aborted) {
        await Promise.race([
          runtime.warmup(),
          new Promise      ((_, reject) => {
            refreshCtx.signal.addEventListener('abort', () => reject(new Error('Model refresh aborted')), { once: true })
          }),
        ]).catch(() => undefined)
      }
      return buildPiModels(runtime)
    },
    streamSimple,
  })

  const refreshProvider = ()       => {
    if (disposed) return
    pi.registerProvider(providerId, buildProviderConfig())
    options.onRefreshProvider?.()
  }

  refreshProvider()

  const syncFooterStatus = (ctx                                        )       => {
    lastFooterCtx = ctx
    if (disposed || ctx.model?.provider !== providerId) {
      stopFooterTimer()
      if (!disposed) ctx.ui.setStatus('devin', undefined)
      return
    }
    const nowMs = Date.now()
    ctx.ui.setStatus('devin', formatFooterStatus(runtime, activeSessionId, nowMs))
    const cache = activeSessionId ? runtime.cacheStatus(activeSessionId) : null
    const cacheActive = cache !== null && Date.parse(cache.expiresAt) > nowMs
    if (cacheActive && !footerTimer) {
      footerTimer = setInterval(() => {
        if (disposed || !lastFooterCtx) {
          stopFooterTimer()
          return
        }
        syncFooterStatus(lastFooterCtx)
      }, 5_000)
      footerTimer.unref?.()
    } else if (!cacheActive) {
      stopFooterTimer()
    }
  }

  const persistAccounts = (nextAccounts                  )                   => {
    const saved = runtime.configure({ accounts: nextAccounts }).accounts.map(row => ({
      id: row.id,
      displayName: row.system && row.label === 'This Mac' ? '' : row.label,
      enabled: row.enabled,
      ...(row.system ? { system: true } : {}),
      visibleModels: [...row.visibleModels],
      priority: row.priority,
      weight: row.weight,
    }))
    configState.config = {
      ...configState.config,
      accounts: saved,
      configVersion: Math.max(1, configState.config.configVersion),
    }
    saveConfigFile(configState.config, configState.configPath)
    refreshProvider()
    return saved
  }

  const applySettingPatch = (
    patch                                                                                            ,
    ctx                  ,
  )       => {
    configState.config = {
      ...configState.config,
      ...patch,
      configVersion: Math.max(1, configState.config.configVersion),
    }
    saveConfigFile(configState.config, configState.configPath)
    runtime.configure(patch)
    if (patch.visibleModels !== undefined || patch.fusionPresets !== undefined) refreshProvider()
    syncFooterStatus(ctx)
  }

  const currentEditableAccounts = ()                   => {
    return runtime.accounts().map(row => ({
      id: row.id,
      displayName: row.system && row.label === 'This Mac' ? '' : row.label,
      enabled: row.enabled,
      ...(row.system ? { system: true } : {}),
      visibleModels: [...row.visibleModels],
      priority: row.priority,
      weight: row.weight,
    }))
  }

  const runAccountsSubcommand = async (tokens          , ctx                         )                => {
    const sub = (tokens[0] ?? 'list').toLowerCase()
    if (sub === 'list') {
      const rows = runtime.accounts()
      if (rows.length === 0) {
        ctx.ui.notify('No accounts configured. Use `/devin accounts add`, `/devin accounts system`, or `/devin accounts import-dsh`.', 'info')
        return
      }
      const text = rows.map((r) => {
        const parts = [
          r.id,
          r.identity ? `<${r.identity}>` : (r.signedIn ? r.source : '(signed-out)'),
          r.system ? 'system' : 'sandbox',
          r.enabled ? 'enabled' : 'disabled',
          `p${r.priority}/w${r.weight}`,
          r.keyHint ? r.keyHint : '',
          r.cooldown ? `cooldown=${r.cooldown.reason}` : '',
        ].filter(Boolean)
        return `- ${parts.join(' | ')}`
      }).join('\n')
      ctx.ui.notify(text, 'info')
      return
    }

    if (sub === 'import-dsh') {
      const dshHome = tokens[1]
      const current = currentEditableAccounts()
      const res = importFromDshConfig({
        ...(dshHome ? { dshHome } : {}),
        targetHome: pluginHome(configState.config.home),
        existing: current,
      })
      if (res.imported.length === 0) {
        ctx.ui.notify(
          res.skipped.length > 0
            ? `No new non-system DSH accounts found (already configured: ${res.skipped.join(', ')}).`
            : 'No non-system DSH accounts found in ~/.dsh/cache/devin-acp/accounts.',
          'info',
        )
        return
      }
      persistAccounts([...current, ...res.imported])
      ctx.ui.notify(
        `Imported ${res.imported.length} DSH account(s): ${res.imported.map(a => a.id).join(', ')}${res.skipped.length > 0 ? ` (skipped existing: ${res.skipped.join(', ')})` : ''}`,
        'info',
      )
      syncFooterStatus(ctx)
      return
    }

    if (sub === 'system') {
      const current = currentEditableAccounts()
      if (current.some(a => a.system === true)) {
        ctx.ui.notify('Machine login account (`default`) is already configured.', 'info')
        return
      }
      persistAccounts([
        ...current,
        { id: 'default', displayName: '', enabled: true, system: true, visibleModels: [], priority: 1, weight: 1 },
      ])
      ctx.ui.notify('Added machine login account (`default`).', 'info')
      syncFooterStatus(ctx)
      return
    }

    if (sub === 'add') {
      let id = tokens[1] ?? ''
      let displayName = tokens.slice(2).join(' ')
      if (ctx.hasUI && id.length === 0) {
        id = (await ctx.ui.input('New account id (leave empty for auto)', 'work')) ?? ''
      }
      if (ctx.hasUI && displayName.length === 0) {
        displayName = (await ctx.ui.input('Optional display label', '')) ?? ''
      }
      const saved = persistAccounts([
        ...currentEditableAccounts(),
        {
          id: id.trim(),
          displayName: displayName.trim(),
          enabled: true,
          visibleModels: [],
          priority: 1,
          weight: 1,
        },
      ])
      const added = saved[saved.length - 1] 
      ctx.ui.notify(`Added account "${added.id}".`, 'info')
      if (ctx.hasUI) {
        const method = await ctx.ui.select(`Sign in "${added.id}"`, [
          'apikey — Paste a Windsurf/Devin API key',
          'login — Browser OAuth login via devin auth login',
          'skip — Sign in later',
        ])
        if (method?.startsWith('apikey')) {
          const key = await ctx.ui.input(`Paste API key for "${added.id}"`, '')
          if (key && key.trim().length > 0) {
            await runAccountsSubcommand(['apikey', added.id, key.trim()], ctx)
          }
        } else if (method?.startsWith('login')) {
          await runAccountsSubcommand(['login', added.id], ctx)
        }
      } else {
        const binary = resolveDevinBinary(configState.config.command).binary || 'devin'
        const layout = buildLayouts({ home: configState.config.home, accounts: saved }).find(l => l.id === added.id)
        if (layout !== undefined) {
          ctx.ui.notify(`Sign in via API key (/devin accounts apikey ${added.id} <key>) or terminal: ${loginCommand(layout, binary)}`, 'info')
        }
      }
      syncFooterStatus(ctx)
      return
    }

    if (sub === 'apikey') {
      const targetId = tokens[1]
      let key = tokens[2]
      if (!targetId) {
        ctx.ui.notify('Usage: /devin accounts apikey <id> <apiKey>', 'warning')
        return
      }
      if (!key && ctx.hasUI) {
        key = (await ctx.ui.input(`Paste API key for "${targetId}"`, '')) ?? undefined
      }
      if (!key || key.trim().length === 0) {
        ctx.ui.notify(`Cancelled API key update for "${targetId}".`, 'info')
        return
      }
      try {
        const res = await runtime.setApiKey(targetId, key.trim())
        if (!res.success) {
          ctx.ui.notify(`API key rejected for "${targetId}": ${res.error ?? 'API key rejected'}`, 'error')
          return
        }
        const row = runtime.accounts().find(a => a.id === targetId)
        refreshProvider()
        syncFooterStatus(ctx)
        ctx.ui.notify(`Account "${targetId}" API key saved (${row?.keyHint ?? 'verified'}).`, 'info')
      } catch (error) {
        ctx.ui.notify(`API key rejected for "${targetId}": ${error instanceof Error ? error.message : String(error)}`, 'error')
      }
      return
    }

    if (sub === 'login') {
      const targetId = tokens[1]
      if (!targetId) {
        ctx.ui.notify('Usage: /devin accounts login <id> [code]', 'warning')
        return
      }
      const codeArg = tokens[2]
      if (codeArg) {
        const res = await runtime.completeLogin(targetId, codeArg)
        if (res.success) refreshProvider()
        ctx.ui.notify(
          res.success
            ? `Account "${targetId}" signed in${res.identity ? ` as ${res.identity}` : ''}.`
            : `Login failed for "${targetId}": ${res.error ?? 'unknown error'}`,
          res.success ? 'info' : 'error',
        )
        return
      }
      let ticket                                  
      try {
        ticket = await runtime.beginLogin(targetId)
      } catch (error) {
        const binary = resolveDevinBinary(configState.config.command).binary || 'devin'
        const layout = buildLayouts({ home: configState.config.home, accounts: currentEditableAccounts() }).find(l => l.id === targetId)
        if (layout !== undefined && !layout.system) {
          ctx.ui.notify(`Interactive login terminal unavailable (${error instanceof Error ? error.message : String(error)}).\nRun in terminal: ${loginCommand(layout, binary)}\nThen run /devin refresh.`, 'info')
          return
        }
        ctx.ui.notify(`Login failed for "${targetId}": ${error instanceof Error ? error.message : String(error)}`, 'error')
        return
      }
      ctx.ui.notify(`Open this URL to sign in "${targetId}":\n${ticket.url}\nOr run in terminal: ${ticket.command}`, 'info')
      if (ctx.hasUI) {
        const code = await ctx.ui.input(`Paste authorization code for "${targetId}"`, '')
        if (code && code.trim().length > 0) {
          const res = await runtime.completeLogin(targetId, code)
          if (res.success) refreshProvider()
          ctx.ui.notify(
            res.success
              ? `Account "${targetId}" signed in${res.identity ? ` as ${res.identity}` : ''}.`
              : `Login failed for "${targetId}": ${res.error ?? 'unknown error'}`,
            res.success ? 'info' : 'error',
          )
        } else {
          runtime.cancelLogin(targetId)
          ctx.ui.notify(`Cancelled login for "${targetId}".`, 'info')
        }
      }
      return
    }

    if (sub === 'enable' || sub === 'disable') {
      const targetId = tokens[1]
      if (!targetId) {
        ctx.ui.notify(`Usage: /devin accounts ${sub} <id>`, 'warning')
        return
      }
      const list = currentEditableAccounts()
      const idx = list.findIndex(a => a.id === targetId)
      if (idx < 0) {
        ctx.ui.notify(`Account "${targetId}" not found.`, 'error')
        return
      }
      if (list[idx] .system === true && sub === 'disable') {
        ctx.ui.notify(`Machine account "${targetId}" stays enabled while configured; remove it with \`/devin accounts remove ${targetId}\`.`, 'warning')
        return
      }
      list[idx] = { ...list[idx] , enabled: sub === 'enable' }
      persistAccounts(list)
      ctx.ui.notify(`Account "${targetId}" ${sub}d.`, 'info')
      syncFooterStatus(ctx)
      return
    }

    if (sub === 'remove') {
      const targetId = tokens[1]
      if (!targetId) {
        ctx.ui.notify('Usage: /devin accounts remove <id>', 'warning')
        return
      }
      const list = currentEditableAccounts()
      if (!list.some(a => a.id === targetId)) {
        ctx.ui.notify(`Account "${targetId}" not found.`, 'error')
        return
      }
      if (ctx.hasUI && !tokens.includes('--yes')) {
        const confirmed = await ctx.ui.confirm('Remove account?', `Remove "${targetId}" from Devin account pool?`)
        if (!confirmed) return
      }
      persistAccounts(list.filter(a => a.id !== targetId))
      ctx.ui.notify(`Removed account "${targetId}".`, 'info')
      syncFooterStatus(ctx)
      return
    }

    if (sub === 'priority') {
      const targetId = tokens[1]
      const prioRaw = tokens[2]
      const weightRaw = tokens[3]
      if (!targetId || !prioRaw) {
        ctx.ui.notify('Usage: /devin accounts priority <id> <1..999> [weight 1..100]', 'warning')
        return
      }
      const priority = Number(prioRaw)
      if (!Number.isInteger(priority) || priority < 1 || priority > 999) {
        ctx.ui.notify('Priority must be an integer between 1 and 999.', 'error')
        return
      }
      let weight                    
      if (weightRaw !== undefined) {
        weight = Number(weightRaw)
        if (!Number.isInteger(weight) || weight < 1 || weight > 100) {
          ctx.ui.notify('Weight must be an integer between 1 and 100.', 'error')
          return
        }
      }
      const list = currentEditableAccounts()
      const idx = list.findIndex(a => a.id === targetId)
      if (idx < 0) {
        ctx.ui.notify(`Account "${targetId}" not found.`, 'error')
        return
      }
      list[idx] = {
        ...list[idx] ,
        priority,
        ...(weight !== undefined ? { weight } : {}),
      }
      persistAccounts(list)
      ctx.ui.notify(`Updated "${targetId}" to priority=${priority}${weight !== undefined ? `, weight=${weight}` : ''}.`, 'info')
      return
    }

    ctx.ui.notify('Unknown accounts subcommand. Use: list, add, system, apikey, login, enable, disable, remove, priority, import-dsh', 'warning')
  }

  const formatFusionPresetList = (presets                         )         => {
    if (presets.length === 0) {
      return 'No custom Proxy Fusion presets configured. Add one with: /devin fusion add <leadModel> <sidekickModel> [name]'
    }
    const lines = [`Custom Proxy Fusion presets (${presets.length}):`]
    for (const preset of presets) {
      const lead = `${preset.leadModel}${preset.leadEffort ? ` (${preset.leadEffort})` : ''}`
      const sidekick = `${preset.sidekickModel}${preset.sidekickEffort ? ` (${preset.sidekickEffort})` : ''}`
      const stateLabel = preset.enabled ? 'enabled' : 'disabled'
      const promptHint = preset.sidekickPrompt ? ` | prompt="${preset.sidekickPrompt.slice(0, 40)}"` : ''
      const stepsHint = preset.maxSidekickSteps && preset.maxSidekickSteps > 0 ? ` | <=${preset.maxSidekickSteps} steps` : ''
      lines.push(`  - ${preset.id} [${stateLabel}]: ${preset.name} | ${lead} + ${sidekick}${stepsHint}${promptHint}`)
    }
    return lines.join('\n')
  }

  const runFusionSubcommand = async (rawArgs        , ctx                         )                => {
    const tokens = splitQuotedTokens(rawArgs)
    if (tokens.length === 0 && ctx.hasUI) {
      const presets = runtime.fusionPresetsList()
      const choices = [
        'list — Show configured Proxy Fusion presets',
        'add — Add a custom Lead + Sidekick preset',
        ...(presets.length > 0 ? [
          'enable — Enable a Fusion preset',
          'disable — Disable a Fusion preset',
          'remove — Remove a Fusion preset',
        ] : []),
      ]
      const action = await ctx.ui.select('Proxy Fusion presets (/devin fusion)', choices)
      if (!action) return
      const sub = action.split(' ')[0] 
      if (sub === 'list') {
        ctx.ui.notify(formatFusionPresetList(runtime.fusionPresetsList()), 'info')
        return
      }
      if (sub === 'add') {
        const leadModel = await ctx.ui.input('Lead planner model id (e.g. claude-opus-5-5)', 'claude-opus-5-5')
        if (!leadModel) return
        const sidekickModel = await ctx.ui.input('Sidekick executor model id (e.g. swe-2-1)', 'swe-2-1')
        if (!sidekickModel) return
        const name = await ctx.ui.input('Optional display name', `${leadModel.trim()} + ${sidekickModel.trim()}`)
        await runFusionSubcommand(`add "${leadModel.trim()}" "${sidekickModel.trim()}" ${name ? `"${name.trim()}"` : ''}`, ctx)
        return
      }
      const pickedId = await ctx.ui.select(`Select Fusion preset to ${sub}`, presets.map(p => p.id))
      if (!pickedId) return
      await runFusionSubcommand(`${sub} ${pickedId}`, ctx)
      return
    }

    const sub = (tokens[0] ?? 'list').toLowerCase()
    const current = runtime.fusionPresetsList()

    if (sub === 'list') {
      ctx.ui.notify(formatFusionPresetList(current), 'info')
      return
    }

    if (sub === 'add') {
      if (current.length >= MAX_FUSION_PRESETS) {
        ctx.ui.notify(`Cannot add more than ${MAX_FUSION_PRESETS} Fusion presets.`, 'error')
        return
      }
      const parsed = parseFusionAddTokens(tokens.slice(1))
      if (!parsed.ok) {
        ctx.ui.notify(parsed.error, 'warning')
        return
      }
      const next = normalizeFusionPresets([...current, parsed.preset])
      const created = next[next.length - 1]
      applySettingPatch({ fusionPresets: next }, ctx)
      const modeHint = runtime.engineMode() !== 'proxy' ? ' (runs via Dual-Context Proxy Fusion automatically)' : ''
      ctx.ui.notify(`Added Proxy Fusion preset "${created?.id ?? ''}" (${created?.leadModel ?? ''} + ${created?.sidekickModel ?? ''})${modeHint}.`, 'info')
      return
    }

    if (sub === 'enable' || sub === 'disable' || sub === 'remove') {
      const target = (tokens[1] ?? '').trim()
      if (target.length === 0) {
        ctx.ui.notify(`Usage: /devin fusion ${sub} <presetId>`, 'warning')
        return
      }
      const matched = current.find(p => p.id === target || p.id === `${CUSTOM_FUSION_PREFIX}${target}`)
      if (matched === undefined) {
        ctx.ui.notify(`Fusion preset "${target}" not found.`, 'error')
        return
      }
      if (sub === 'remove') {
        applySettingPatch({ fusionPresets: current.filter(p => p.id !== matched.id) }, ctx)
        ctx.ui.notify(`Removed Fusion preset "${matched.id}".`, 'info')
        return
      }
      const nextEnabled = sub === 'enable'
      applySettingPatch({
        fusionPresets: current.map(p => (p.id === matched.id ? { ...p, enabled: nextEnabled } : p)),
      }, ctx)
      ctx.ui.notify(`${nextEnabled ? 'Enabled' : 'Disabled'} Fusion preset "${matched.id}".`, 'info')
      return
    }

    ctx.ui.notify('Unknown fusion subcommand. Use: list, add, enable, disable, remove', 'warning')
  }

  const handleCommand = async (rawArgs        , ctx                         )                => {
    const tokens = splitTokens(rawArgs)
    if (tokens.length === 0) {
      if (!ctx.hasUI) {
        ctx.ui.notify(formatStatusReport(runtime.status()), 'info')
        return
      }
      const choice = await ctx.ui.select('Devin Provider (/devin)', [
        'status — Show engine, CLI, models, and accounts',
        'quota — Inspect live plan quota & balance',
        'mode — Switch engine mode (ACP / proxy)',
        'keepalive — Configure proxy prompt-cache keepalive (off / 30m / 2h / always)',
        'fusion — Manage custom Proxy Fusion presets',
        'models — List or filter exposed Devin models',
        'accounts — Manage multi-account pool & import from DSH',
        'refresh — Refresh account catalogs and quotas',
      ])
      if (!choice) return
      const picked = choice.split(' ')[0] 
      return handleCommand(picked, ctx)
    }

    const cmd = tokens[0] .toLowerCase()
    const rest = tokens.slice(1)

    if (cmd === 'status') {
      const sid = activeSessionId ?? ctx.sessionManager?.getSessionId?.()
      ctx.ui.notify(
        formatStatusReport(runtime.status(), sid ? runtime.cacheStatus(sid) : null, Date.now(), sid ? (runtime.usage(sid) ?? null) : null),
        'info',
      )
      return
    }

    if (cmd === 'quota') {
      const force = rest.includes('--force')
      const accountArg = rest.find(t => !t.startsWith('--'))
      if (!runtime.accounts().some(a => a.signedIn)) await runtime.refreshAccounts()
      const snap = await runtime.quota.read(accountArg, force)
      ctx.ui.notify(formatQuotaReport(snap), snap.state === 'ok' ? 'info' : 'warning')
      return
    }

    if (cmd === 'mode') {
      let target = rest[0] ? parseDevinEngineMode(rest[0]) : undefined
      if (rest[0] && target === undefined) {
        ctx.ui.notify(`Invalid mode "${rest[0]}". Expected: acp (${ENGINE_MODES.join(', ')})`, 'error')
        return
      }
      if (target === undefined && ctx.hasUI) {
        const currentLabel = runtime.engineMode() === 'native' ? 'acp' : 'proxy'
        const picked = await ctx.ui.select(`Engine mode (current: ${currentLabel})`, [
          'acp — Official `devin acp` runs its own workspace tools',
          'proxy — Direct `GetChatMessage` where Pi runs every tool',
        ])
        if (!picked) return
        target = parseDevinEngineMode(picked.split(' ')[0] )
      }
      if (target === undefined) {
        ctx.ui.notify(`Current engineMode: ${runtime.engineMode() === 'native' ? 'acp' : 'proxy'}`, 'info')
        return
      }
      applySettingPatch({ engineMode: target }, ctx)
      ctx.ui.notify(`Devin engine mode set to "${target === 'native' ? 'ACP' : 'proxy'}".`, 'info')
      return
    }

    if (cmd === 'keepalive') {
      let target = rest[0] ? asCacheKeepaliveMode(rest[0].trim().toLowerCase()) : undefined
      if (rest[0] && target === undefined) {
        ctx.ui.notify(`Invalid keepalive mode "${rest[0]}". Expected: ${CACHE_KEEPALIVE_MODES.join(', ')}`, 'error')
        return
      }
      if (target === undefined && ctx.hasUI) {
        const currentKa = runtime.cacheKeepalive()
        const picked = await ctx.ui.select(`Proxy cache keepalive (current: ${currentKa})`, [
          '30m — Renew up to 30 minutes while idle (default)',
          '2h — Renew up to 2 hours while idle',
          'always — Renew indefinitely while session stays idle',
          'off — Disable automatic cache keepalive pings',
        ])
        if (!picked) return
        target = asCacheKeepaliveMode(picked.split(' ')[0] )
      }
      if (target === undefined) {
        ctx.ui.notify(`Current cacheKeepalive: ${runtime.cacheKeepalive()}`, 'info')
        return
      }
      applySettingPatch({ cacheKeepalive: target }, ctx)
      const engineHint = runtime.engineMode() !== 'proxy' ? ' (active when engineMode is proxy)' : ''
      ctx.ui.notify(`Devin proxy cache keepalive set to "${target}"${engineHint}.`, 'info')
      return
    }

    if (cmd === 'models') {
      const sub = (rest[0] ?? 'list').toLowerCase()
      if (sub === 'reset') {
        applySettingPatch({ visibleModels: [] }, ctx)
        ctx.ui.notify('Reset Devin model allowlist (all discovered models enabled).', 'info')
        return
      }
      if (sub === 'allow') {
        const ids = rest.slice(1)
        if (ids.length === 0) {
          ctx.ui.notify('Usage: /devin models allow <modelId...>', 'warning')
          return
        }
        applySettingPatch({ visibleModels: ids }, ctx)
        ctx.ui.notify(`Devin allowlist set to: ${ids.join(', ')}`, 'info')
        return
      }
      const models = starterModelsFor(runtime)
      const lines = [
        `Devin models (${models.length}):`,
        ...models.map(m => `  - ${m.id} (${m.name}, ${Math.round(runtime.contextWindowFor(m.id) / 1000)}K${m.efforts.length > 0 ? `, efforts: ${m.efforts.join('/')}` : ''})`),
      ]
      ctx.ui.notify(lines.join('\n'), 'info')
      return
    }

    if (cmd === 'accounts') {
      if (rest.length === 0 && ctx.hasUI) {
        const action = await ctx.ui.select('Devin Accounts', [
          'list — List configured accounts',
          'add — Add a new sandboxed account',
          'system — Add this machine\'s Devin CLI login',
          'import-dsh — Import non-system accounts from ~/.dsh',
          'apikey — Set API key for an account',
          'login — Browser OAuth login for an account',
          'enable — Enable an account',
          'disable — Disable an account',
          'remove — Remove an account',
          'priority — Change priority / weight',
        ])
        if (!action) return
        const sub = action.split(' ')[0] 
        if (sub === 'list' || sub === 'add' || sub === 'system' || sub === 'import-dsh') {
          await runAccountsSubcommand([sub], ctx)
          return
        }
        const ids = runtime.accounts().map(a => a.id)
        if (ids.length === 0) {
          ctx.ui.notify('No accounts configured.', 'warning')
          return
        }
        const pickedId = await ctx.ui.select(`Select account for ${sub}`, ids)
        if (!pickedId) return
        if (sub === 'priority') {
          const prio = await ctx.ui.input('Priority (1..999, lower = higher priority)', '1')
          if (!prio) return
          const weight = await ctx.ui.input('Weight (1..100)', '1')
          await runAccountsSubcommand(['priority', pickedId, prio, ...(weight ? [weight] : [])], ctx)
          return
        }
        await runAccountsSubcommand([sub, pickedId], ctx)
        return
      }
      await runAccountsSubcommand(rest, ctx)
      return
    }

    if (cmd === 'fusion') {
      const rawFusionArgs = rawArgs.trim().replace(/^fusion\b\s*/i, '')
      await runFusionSubcommand(rawFusionArgs, ctx)
      return
    }

    if (cmd === 'refresh') {
      await runtime.warmup()
      await runtime.quota.read(undefined, true)
      refreshProvider()
      syncFooterStatus(ctx)
      ctx.ui.notify(`Refreshed Devin catalog (${runtime.listModels().length} models).`, 'info')
      return
    }

    ctx.ui.notify('Unknown /devin subcommand. Available: status, quota, mode, keepalive, fusion, models, accounts, refresh', 'warning')
  }

  pi.registerCommand('devin', {
    description: 'Manage Devin ACP/Proxy provider (status, quota, mode, keepalive, fusion, models, accounts, refresh)',
    getArgumentCompletions: (prefix) => {
      const trimmed = prefix.trimStart()
      const parts = trimmed.split(/\s+/)
      const top = [
        { value: 'status', label: 'status — Provider, engine, models, and accounts status' },
        { value: 'quota', label: 'quota — Live plan quota & balance' },
        { value: 'mode', label: 'mode — Switch acp | proxy' },
        { value: 'keepalive', label: 'keepalive — Set off | 30m | 2h | always' },
        { value: 'fusion', label: 'fusion — Manage Proxy Fusion presets (add/list/enable/disable/remove)' },
        { value: 'models', label: 'models — List, allow, or reset models' },
        { value: 'accounts', label: 'accounts — Manage account pool' },
        { value: 'refresh', label: 'refresh — Refresh catalogs & quotas' },
      ]
      if (parts.length <= 1) {
        return top.filter(item => item.value.startsWith(parts[0] ?? ''))
      }
      const sub = parts[0] .toLowerCase()
      const arg = parts[1] ?? ''
      if (sub === 'mode') {
        return ['acp', 'proxy'].filter(v => v.startsWith(arg)).map(v => ({ value: `mode ${v}`, label: v }))
      }
      if (sub === 'keepalive') {
        return CACHE_KEEPALIVE_MODES.filter(v => v.startsWith(arg.toLowerCase())).map(v => ({ value: `keepalive ${v}`, label: v }))
      }
      if (sub === 'fusion') {
        const fusionCmds = ['list', 'add', 'enable', 'disable', 'remove']
        if (parts.length === 2) {
          return fusionCmds.filter(v => v.startsWith(arg)).map(v => ({ value: `fusion ${v}`, label: v }))
        }
        if (parts.length === 3 && (arg === 'enable' || arg === 'disable' || arg === 'remove')) {
          const presetArg = parts[2] ?? ''
          return runtime.fusionPresetsList()
            .filter(p => p.id.startsWith(presetArg))
            .map(p => ({ value: `fusion ${arg} ${p.id}`, label: p.name }))
        }
      }
      if (sub === 'models') {
        return ['list', 'allow', 'reset'].filter(v => v.startsWith(arg)).map(v => ({ value: `models ${v}`, label: v }))
      }
      if (sub === 'accounts') {
        const acctCmds = ['list', 'add', 'system', 'apikey', 'login', 'enable', 'disable', 'remove', 'priority', 'import-dsh']
        if (parts.length === 2) {
          return acctCmds.filter(v => v.startsWith(arg)).map(v => ({ value: `accounts ${v}`, label: v }))
        }
      }
      return null
    },
    handler: handleCommand,
  })

  const noteSubagent = (ctx                                          )       => {
    const id = ctx.sessionManager.getSessionId()
    const header = (ctx.sessionManager                                                           ).getHeader?.()
    if (header?.parentSession !== undefined && id.length > 0) {
      subagentSessionIds.add(id)
    }
  }

  pi.on('session_start', (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId()
    activeCwd = ctx.cwd
    noteSubagent(ctx)
    syncFooterStatus(ctx)
    if (ctx.model?.provider === providerId && configState.config.warmup) {
      void runtime.warmupOnBoot().catch(() => undefined)
    }
  })

  pi.on('session_tree', (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId()
    activeCwd = ctx.cwd
    noteSubagent(ctx)
    syncFooterStatus(ctx)
  })

  pi.on('model_select', (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId()
    activeCwd = ctx.cwd
    syncFooterStatus(ctx)
  })

  pi.on('session_shutdown', async () => {
    disposed = true
    stopFooterTimer()
    await runtime.dispose()
  })

  return {
    refreshProvider,
    handleCommand,
    isSubagentSession: (sessionId        ) => subagentSessionIds.has(sessionId),
  }
}

export { EFFORTS }


//# sourceURL=../src/pi-bridge.ts