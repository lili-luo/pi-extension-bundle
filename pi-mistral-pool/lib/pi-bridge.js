/**
 * Pi v1.7.0 `AssistantMessageEventStream` bridge for `pi-mistral-pool`.
 *
 * Translates Pi `TranscriptContext` (and raw `Context` fallback) into canonical
 * `GenerateOptions` (inline base64 image resolver returning `{ data: Uint8Array, mediaType }`,
 * `thinkingSignature`, `toolCalls`, mid-transcript `system` updates, and `sessionId`),
 * maps `off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` reasoning efforts,
 * transparently handles 20-image budget / `400/3051` offloads, and emits strict
 * Pi v1.7.0 `AssistantMessageEventStream` events.
 * @module pi-mistral-pool/pi-bridge
 */

import { createHash } from 'node:crypto'
import {
  calculateCost,
  clampThinkingLevel,
  contentText,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  getSystemMessageText,
  renderSystemMessageUpdate,
  ToolCallArgumentsStream,
} from '@earendil-works/pi-ai'
import {
  IMAGE_OFFLOAD_REQUIRED_CODE,
  offloadOldestImages,
} from './image-budget.js'

const MAX_IMAGE_OFFLOAD_RETRIES = 6

function inlineImageId(base64Data) {
  return `sha256:${createHash('sha256').update(String(base64Data ?? ''), 'utf8').digest('hex')}`
}

function convertContentParts(content, inlineImages, msgIdx) {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }]
  }
  if (!Array.isArray(content)) return []
  const out = []
  let imgIdx = 0
  for (const part of content) {
    if (!part) continue
    if (part.type === 'text') {
      out.push({ type: 'text', text: String(part.text ?? '') })
    } else if (part.type === 'image') {
      const mediaType = String(part.mimeType || part.mediaType || 'image/png')
      const base64 = typeof part.data === 'string' ? part.data : ''
      const bytes = base64 ? new Uint8Array(Buffer.from(base64, 'base64')) : new Uint8Array(0)
      const attachmentId = inlineImageId(base64 || `${msgIdx}-${imgIdx}`)
      const ext = mediaType === 'image/jpeg' ? 'jpg' : mediaType === 'image/webp' ? 'webp' : mediaType === 'image/gif' ? 'gif' : 'png'
      const canonicalBlock = {
        type: 'image',
        attachment: {
          attachmentId,
          name: `inline-${msgIdx}-${imgIdx}.${ext}`,
          mediaType,
          bytes: bytes.byteLength,
        },
        ...(part.offloaded === true ? { offloaded: true } : {}),
      }
      imgIdx += 1
      if (part.offloaded !== true && bytes.byteLength > 0) {
        inlineImages.set(canonicalBlock, { data: bytes, mediaType })
      }
      out.push(canonicalBlock)
    }
  }
  return out
}

/**
 * Resolve requested reasoning level for a Pi model, honoring `thinkingLevelMap`
 * and `clampThinkingLevel()` across `off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`.
 */
export function resolvePiReasoningEffort(model, requested) {
  if (!model?.reasoning) {
    return { reasoningEffort: 'off', providerThinkingLevel: undefined }
  }
  const raw = requested ?? 'off'
  const mappedDirect = model.thinkingLevelMap?.[raw]
  let effective
  if (mappedDirect !== undefined && mappedDirect !== null) {
    effective = mappedDirect
  } else {
    const clamped = clampThinkingLevel(model, raw)
    const mappedClamped = model.thinkingLevelMap?.[clamped]
    effective = mappedClamped !== undefined && mappedClamped !== null ? mappedClamped : clamped
  }
  const normalized = String(effective || 'off')
  return {
    reasoningEffort: normalized,
    providerThinkingLevel: normalized === 'off' ? undefined : normalized,
  }
}

/**
 * Convert Pi `TranscriptContext` (or raw `Context`) into canonical `GenerateOptions`
 * plus an `ImageResolver` returning `{ data: Uint8Array, mediaType }`.
 */
export function convertPiContextToGenerateOptions(model, context, options = {}, extra = {}) {
  const rawMessages = Array.isArray(context?.messages) ? context.messages : []
  const systemFromTranscript = getCurrentSystemPrompt(rawMessages)
  const toolsFromTranscript = getCurrentTools(rawMessages)
  const hasMidTranscriptSystem = rawMessages.some((m, idx) => idx > 0 && m?.role === 'system')

  let system = ''
  if (!hasMidTranscriptSystem) {
    system = systemFromTranscript || (typeof context?.systemPrompt === 'string' ? context.systemPrompt : '')
  } else {
    system = rawMessages[0]?.role === 'system'
      ? getSystemMessageText(rawMessages[0])
      : (typeof context?.systemPrompt === 'string' ? context.systemPrompt : '')
  }

  const tools = toolsFromTranscript.length > 0
    ? toolsFromTranscript
    : (Array.isArray(context?.tools) ? context.tools : [])

  const inlineImages = new Map()
  const messages = []

  for (let i = 0; i < rawMessages.length; i += 1) {
    const msg = rawMessages[i]
    if (!msg) continue
    if (msg.role === 'system') {
      if (i === 0 && !hasMidTranscriptSystem) continue
      if (i === 0 && hasMidTranscriptSystem) continue
      const text = renderSystemMessageUpdate(msg) || contentText(msg.content)
      if (text) {
        messages.push({ role: 'system', content: [{ type: 'text', text }] })
      }
      continue
    }

    if (msg.role === 'user') {
      messages.push({
        id: `u_${i}`,
        role: 'user',
        source: { kind: 'user' },
        content: convertContentParts(msg.content, inlineImages, i),
      })
      continue
    }

    if (msg.role === 'assistant') {
      const content = []
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (!block) continue
        if (block.type === 'text') {
          content.push({
            type: 'text',
            text: String(block.text ?? ''),
            ...(block.textSignature ? { textSignature: block.textSignature } : {}),
          })
        } else if (block.type === 'thinking') {
          content.push({
            type: 'reasoning',
            text: String(block.thinking ?? ''),
            ...(block.thinkingSignature ? { thinkingSignature: block.thinkingSignature } : {}),
          })
        } else if (block.type === 'toolCall') {
          content.push({
            type: 'tool-call',
            id: String(block.id ?? ''),
            name: String(block.name ?? ''),
            arguments: typeof block.arguments === 'string'
              ? block.arguments
              : JSON.stringify(block.arguments ?? {}),
          })
        }
      }
      messages.push({
        id: `a_${i}`,
        role: 'assistant',
        provider: msg.provider,
        source: { kind: 'model', provider: msg.provider, model: msg.model },
        content,
      })
      continue
    }

    if (msg.role === 'toolResult') {
      const callId = String(msg.toolCallId ?? '')
      messages.push({
        id: `t_${i}`,
        role: 'tool',
        toolCallId: callId,
        toolName: msg.toolName,
        source: { kind: 'tool', callId },
        isError: msg.isError === true,
        content: convertContentParts(msg.content, inlineImages, i),
      })
    }
  }

  const { reasoningEffort, providerThinkingLevel } = resolvePiReasoningEffort(model, options?.reasoning)
  const rawSessionId = typeof options?.sessionId === 'string' && options.sessionId.trim() !== ''
    ? options.sessionId.trim()
    : (extra?.getFallbackSessionId?.() || undefined)

  const generateOptions = {
    provider: model.provider,
    model: model.id,
    system,
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      parameters: t.parameters ?? { type: 'object', properties: {} },
    })),
    messages,
    reasoningEffort,
    ...(Number.isFinite(options?.maxTokens) && options.maxTokens > 0 ? { maxTokens: options.maxTokens } : {}),
    ...(Number.isFinite(options?.temperature) ? { temperature: options.temperature } : {}),
    ...(rawSessionId ? { sessionId: rawSessionId } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  }

  return {
    generateOptions,
    resolveImage: async (block) => inlineImages.get(block),
    providerThinkingLevel,
  }
}

function mapStopReasonFromKind(kind, hasToolCalls) {
  switch (kind) {
    case 'tool-calls':
      return 'toolUse'
    case 'max-tokens':
      return 'length'
    case 'aborted':
      return 'aborted'
    case 'error':
      return 'error'
    case 'stop':
    default:
      return hasToolCalls ? 'toolUse' : 'stop'
  }
}

/**
 * Create a Pi `streamSimple` adapter backed by a `pi-mistral-pool` runtime.
 * @param {ReturnType<import('./proxy.js').createPoolRuntime>} runtime
 * @param {{ getFallbackSessionId?: () => string | undefined }} [hooks]
 */
export function createPiStreamBridge(runtime, hooks = {}) {
  const streamSimple = (model, context, options = {}) => {
    const stream = createAssistantMessageEventStream()

    const { generateOptions: baseOptions, resolveImage, providerThinkingLevel } =
      convertPiContextToGenerateOptions(model, context, options, {
        getFallbackSessionId: hooks.getFallbackSessionId,
      })

    const output = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      ...(providerThinkingLevel !== undefined ? { providerThinkingLevel } : {}),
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

    ;(async () => {
      let started = false
      let activeBlock = null

      const ensureStart = () => {
        if (started) return
        started = true
        stream.push({ type: 'start', partial: output })
      }

      const closeActiveBlock = (extra = {}) => {
        if (!activeBlock) return
        const { contentIndex, kind, argsStream } = activeBlock
        const block = output.content[contentIndex]
        activeBlock = null
        if (!block) return
        if (kind === 'thinking') {
          if (extra.thinkingSignature) block.thinkingSignature = extra.thinkingSignature
          stream.push({ type: 'thinking_end', contentIndex, content: block.thinking, partial: output })
        } else if (kind === 'text') {
          if (extra.textSignature) block.textSignature = extra.textSignature
          stream.push({ type: 'text_end', contentIndex, content: block.text, partial: output })
        } else if (kind === 'toolCall') {
          if (typeof extra.argumentsText === 'string' && extra.argumentsText !== argsStream.text) {
            argsStream.replace(extra.argumentsText)
          }
          Object.assign(block, argsStream.finish())
          stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: output })
        }
      }

      const openThinking = () => {
        if (activeBlock?.kind === 'thinking') return activeBlock
        closeActiveBlock()
        ensureStart()
        const block = { type: 'thinking', thinking: '' }
        output.content.push(block)
        const contentIndex = output.content.length - 1
        activeBlock = { contentIndex, kind: 'thinking' }
        stream.push({ type: 'thinking_start', contentIndex, partial: output })
        return activeBlock
      }

      const openText = () => {
        if (activeBlock?.kind === 'text') return activeBlock
        closeActiveBlock()
        ensureStart()
        const block = { type: 'text', text: '' }
        output.content.push(block)
        const contentIndex = output.content.length - 1
        activeBlock = { contentIndex, kind: 'text' }
        stream.push({ type: 'text_start', contentIndex, partial: output })
        return activeBlock
      }

      const openToolCall = (id = '', name = '') => {
        if (activeBlock?.kind === 'toolCall') return activeBlock
        closeActiveBlock()
        ensureStart()
        const block = { type: 'toolCall', id, name, arguments: {} }
        output.content.push(block)
        const contentIndex = output.content.length - 1
        const argsStream = new ToolCallArgumentsStream()
        activeBlock = { contentIndex, kind: 'toolCall', argsStream }
        stream.push({ type: 'toolcall_start', contentIndex, partial: output })
        return activeBlock
      }

      let currentMessages = baseOptions.messages
      let offloadRetries = 0

      try {
        await runtime.ensure()

        while (true) {
          let attemptOptions = { ...baseOptions, messages: currentMessages }
          let needsRetry = false
          let retryOffloadCount = 0

          const mode = runtime.getMode()
          const sourceIter = mode === 'direct'
            ? runtime.streamDirect(attemptOptions, {
                resolveImage,
                sendToolImages: true,
                fetch: options?.fetch,
                headers: options?.headers,
                onPayload: options?.onPayload ? (payload) => options.onPayload(payload, model) : undefined,
                onResponse: options?.onResponse ? (resp) => options.onResponse(resp, model) : undefined,
                onProviderStreamEvent: options?.onProviderStreamEvent
                  ? (ev) => options.onProviderStreamEvent(ev, model)
                  : undefined,
              })
            : (async function* () {
                if (typeof options?.onPayload === 'function') {
                  const replaced = await options.onPayload(attemptOptions, model)
                  if (replaced && typeof replaced === 'object') attemptOptions = replaced
                }
                for await (const chunk of runtime.acpRuntime.stream(attemptOptions, { resolveImage })) {
                  if (options?.onProviderStreamEvent) {
                    await options.onProviderStreamEvent(chunk, model)
                  }
                  yield chunk
                }
              })()

          try {
            for await (const chunk of sourceIter) {
              if (!chunk) continue

              if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
                const failure = chunk.reason.failure
                if (!started && failure?.code === IMAGE_OFFLOAD_REQUIRED_CODE && offloadRetries < MAX_IMAGE_OFFLOAD_RETRIES) {
                  needsRetry = true
                  retryOffloadCount = Number(failure.offloadImages) || 4
                  break
                }
              }

              switch (chunk.type) {
                case 'block-start': {
                  if (chunk.blockType === 'reasoning') openThinking()
                  else if (chunk.blockType === 'text') openText()
                  else if (chunk.blockType === 'tool-call') openToolCall(chunk.id || '', chunk.name || '')
                  break
                }
                case 'reasoning-delta': {
                  const slot = openThinking()
                  const delta = String(chunk.text ?? '')
                  if (delta) {
                    output.content[slot.contentIndex].thinking += delta
                    stream.push({ type: 'thinking_delta', contentIndex: slot.contentIndex, delta, partial: output })
                  }
                  break
                }
                case 'text-delta': {
                  const slot = openText()
                  const delta = String(chunk.text ?? '')
                  if (delta) {
                    output.content[slot.contentIndex].text += delta
                    stream.push({ type: 'text_delta', contentIndex: slot.contentIndex, delta, partial: output })
                  }
                  break
                }
                case 'tool-call-delta': {
                  const slot = openToolCall(chunk.id || '', chunk.name || '')
                  const block = output.content[slot.contentIndex]
                  if (chunk.id) block.id = String(chunk.id)
                  if (chunk.name) block.name = String(chunk.name)
                  const delta = String(chunk.argumentsDelta ?? '')
                  if (delta) {
                    block.arguments = slot.argsStream.append(delta)
                    stream.push({ type: 'toolcall_delta', contentIndex: slot.contentIndex, delta, partial: output })
                  }
                  break
                }
                case 'block-end': {
                  if (!activeBlock) break
                  const block = output.content[activeBlock.contentIndex]
                  if (activeBlock.kind === 'toolCall' && chunk.block) {
                    if (chunk.block.id) block.id = String(chunk.block.id)
                    if (chunk.block.name) block.name = String(chunk.block.name)
                    closeActiveBlock({
                      argumentsText: typeof chunk.block.arguments === 'string' ? chunk.block.arguments : undefined,
                    })
                  } else if (activeBlock.kind === 'thinking') {
                    if (typeof chunk.block?.text === 'string' && chunk.block.text.length > block.thinking.length) {
                      block.thinking = chunk.block.text
                    }
                    closeActiveBlock({ thinkingSignature: chunk.block?.thinkingSignature })
                  } else if (activeBlock.kind === 'text') {
                    if (typeof chunk.block?.text === 'string' && chunk.block.text.length > block.text.length) {
                      block.text = chunk.block.text
                    }
                    closeActiveBlock({ textSignature: chunk.block?.textSignature })
                  } else {
                    closeActiveBlock()
                  }
                  break
                }
                case 'response-meta': {
                  if (chunk.responseId) output.responseId = chunk.responseId
                  if (chunk.rawStopReason) output.rawStopReason = chunk.rawStopReason
                  break
                }
                case 'usage': {
                  const u = chunk.usage ?? {}
                  output.usage.input = Number(u.inputTokens ?? 0) || 0
                  output.usage.output = Number(u.outputTokens ?? 0) || 0
                  output.usage.cacheRead = Number(u.cacheReadTokens ?? 0) || 0
                  output.usage.cacheWrite = 0
                  output.usage.totalTokens = Number(
                    u.totalTokens ?? (output.usage.input + output.usage.output + output.usage.cacheRead),
                  ) || 0
                  calculateCost(model, output.usage)
                  break
                }
                case 'finish': {
                  closeActiveBlock()
                  const hasToolCalls = output.content.some((b) => b.type === 'toolCall')
                  const stopReason = mapStopReasonFromKind(chunk.reason?.kind, hasToolCalls)
                  output.stopReason = stopReason
                  if (stopReason === 'error' || stopReason === 'aborted') {
                    output.errorMessage = chunk.reason?.failure?.message || (stopReason === 'aborted' ? 'Request aborted' : 'Mistral request failed')
                    stream.push({ type: 'error', reason: stopReason, error: output })
                    stream.end()
                    return
                  }
                  ensureStart()
                  stream.push({ type: 'done', reason: stopReason, message: output })
                  stream.end()
                  return
                }
              }
            }
          } catch (error) {
            const errCode = error?.code ?? error?.failure?.code
            if (!started && errCode === IMAGE_OFFLOAD_REQUIRED_CODE && offloadRetries < MAX_IMAGE_OFFLOAD_RETRIES) {
              needsRetry = true
              retryOffloadCount = Number(error?.failure?.offloadImages) || 4
            } else {
              throw error
            }
          }

          if (needsRetry) {
            offloadRetries += 1
            const { messages: nextMsgs, offloaded } = offloadOldestImages(currentMessages, retryOffloadCount)
            if (offloaded <= 0) {
              throw new Error('Request images exceed provider limit and could not be offloaded further.')
            }
            currentMessages = nextMsgs
            continue
          }

          // Stream ended without explicit finish chunk
          closeActiveBlock()
          if (options?.signal?.aborted) {
            output.stopReason = 'aborted'
            output.errorMessage = 'Request aborted'
            stream.push({ type: 'error', reason: 'aborted', error: output })
            stream.end()
            return
          }
          const hasToolCalls = output.content.some((b) => b.type === 'toolCall')
          output.stopReason = hasToolCalls ? 'toolUse' : 'stop'
          ensureStart()
          stream.push({ type: 'done', reason: output.stopReason, message: output })
          stream.end()
          return
        }
      } catch (error) {
        closeActiveBlock()
        output.stopReason = options?.signal?.aborted ? 'aborted' : 'error'
        output.errorMessage = error instanceof Error ? error.message : String(error)
        stream.push({ type: 'error', reason: output.stopReason, error: output })
        stream.end()
      }
    })()

    return stream
  }

  return { streamSimple }
}
