/**
 * Build `GetChatMessage` and `GetCliModelConfigs` requests for the Devin client.
 *
 * Proxy chat calls preserve per-session trajectory/cascade/fingerprint identity
 * and deterministic per-message UUIDs so consecutive steps keep warm KV-cache
 * affinity on the upstream replica. Tool descriptions go into the system prompt:
 * the upstream treats the tool-definition description field as a classification
 * hint, so that field is the tool name and natural-language schema annotations
 * are stripped. Images are attached only on the current turn; earlier images
 * become a text placeholder, which is what the server accepts.
 * @module pi-devin-acp/proxy/request
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
                                                                                                
                                           
import {
  boolField, doubleField, fieldMap, finishMessage, messageField, stringField, stringValue, submessage, varintField, varintValue,
} from './proto.js'
                                                  

/** Connect path for CLI model configs (includes per-model cache keepalive TTLs). */
export const CLI_MODEL_CONFIGS_PATH = '/exa.api_server_pb.ApiServerService/GetCliModelConfigs'
/** Default prompt cache TTL (5 minutes) when the server configures no keepalive interval. */
export const DEFAULT_PROMPT_CACHE_TTL_MS = 300_000
/** Extended prompt cache TTL (1 hour) when upstream reports 1h cache creation tokens. */
export const EXTENDED_1H_CACHE_TTL_MS = 3_600_000

/** Sticky session identity reused across steps of one proxy conversation. */
                                       
                              
                               
                            
 

/**
 * Create a fresh sticky proxy session identity.
 * @returns random fingerprint, trajectory id, and cascade id.
 */
export function createProxySession()                       {
  return {
    fingerprint: randomBytes(FINGERPRINT_BYTES).toString('hex'),
    trajectoryId: randomUUID(),
    cascadeId: randomUUID(),
  }
}

function stableMessageUuid(seed        )         {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** Client identity reported in request metadata, matching the official CLI. */
export const CLIENT_IDE = 'chisel'
/** Fallback client version when the local CLI has not been probed. */
export const FALLBACK_CLIENT_VERSION = '3000.16.16'
/** Bytes of random device fingerprint (encoded as twice as many hex characters). */
const FINGERPRINT_BYTES = 366

/** ChatMessagePrompt.source: user. */
const SOURCE_USER = 1
/** ChatMessagePrompt.source: assistant history (the upstream names this SYSTEM). */
const SOURCE_ASSISTANT = 2
/** ChatMessagePrompt.source: tool result. */
const SOURCE_TOOL = 4
/** GetChatMessageRequest.request_type: CASCADE. */
const REQUEST_TYPE_CASCADE = 5
/** Planner mode DEFAULT. */
const PLANNER_MODE_DEFAULT = 1
/** CortexTrajectoryType CASCADE. */
const TRAJECTORY_TYPE_CASCADE = 4
/** CortexStepType USER_INPUT. */
const STEP_TYPE_USER_INPUT = 14

/** Completion settings the public clients pin. */
const MAX_TOKENS = 128_000
const MAX_NEWLINES = 400
const TEMPERATURE = 1
const TOP_K = 40
const TOP_P = 0.95

const HISTORY_IMAGE = '[Image omitted from history]'
const UNREADABLE_IMAGE = '[image attachment could not be read]'

/** One image the current turn may attach. */
                       
                
                  
 

/** One tool call on an assistant turn. */
                          
            
              
                       
 

/** One ChatMessagePrompt. */
                      
            
                
              
                             
                    
                  
                       
                  
 

/** Services the request builder needs from the runtime. */
                                    
                                                          
                
                                                                       
                 
                                      
                  
                                                                                       
                  
                                                                 
                                
                     
                          
                                    
                             
 

/**
 * Upstream model uid for one catalog entry and the effort this turn runs at.
 * Fusion pairings and models without a known level keep their option value.
 * @param value - catalog option value (already includes the default level).
 * @param effort - selected effort, when the model offers levels.
 * @returns the uid `chat_model_uid` carries.
 */
export function modelUidFor(value        , effort                    )         {
  if (effort === undefined) return value
  const stripped = value.replace(/-(none|minimal|low|medium|high|xhigh|max)$/, '')
  if (stripped === value) return value
  return `${stripped}-${effort === 'off' ? 'none' : effort}`
}

/**
 * Chat uid for a proxy call. Fusion pairings are not themselves chat models;
 * the request uses the lead uid (the portion before `-sidekick-`).
 * @param value - catalog option value or route id.
 * @param effort - selected effort, when the model offers levels.
 * @returns the uid `chat_model_uid` carries.
 */
export function chatModelUid(value        , effort                    )         {
  if (value.startsWith('fusion-')) {
    const lead = value.slice('fusion-'.length).split('-sidekick-')[0] ?? ''
    if (lead.length > 0) return modelUidFor(lead, effort)
  }
  return modelUidFor(value, effort)
}

function stripSchema(value         , propertyNames         )          {
  if (Array.isArray(value)) return value.map(item => stripSchema(item, false))
  if (value === null || typeof value !== 'object') return value
  const out                          = {}
  for (const [key, child] of Object.entries(value                           )) {
    if (!propertyNames && (key === 'description' || key === 'title' || key === '$comment' || key.toLowerCase().startsWith('x-'))) continue
    if (!propertyNames && (key === 'const' || key === 'default' || key === 'enum' || key === 'example' || key === 'examples')) {
      out[key] = child
      continue
    }
    out[key] = stripSchema(child, key === 'properties')
  }
  return out
}

function toolSection(tools                       )         {
  const lines           = []
  for (const tool of tools) {
    const description = tool.description.trim()
    if (description.length === 0) continue
    lines.push(`\`${tool.name}\``)
    lines.push(description)
    lines.push('')
  }
  return lines.join('\n').trim()
}

function systemPromptOf(options                 , tools                       , systemMessages                   )         {
  const base = [options.system ?? '', ...systemMessages].map(part => part.trim()).filter(part => part.length > 0).join('\n\n')
  const section = toolSection(tools)
  if (section.length === 0) return base
  const headed = `# tools\n\n${section}`
  return base.length === 0 ? headed : `${base}\n\n${headed}`
}

function textOf(blocks                         , attachImages         )         {
  const parts           = []
  for (const block of blocks) {
    switch (block?.type) {
      case 'text':
        if (block.text.length > 0) parts.push(block.text)
        break
      case 'reasoning':
        break
      case 'image':
        if (!attachImages || block.offloaded === true) parts.push(HISTORY_IMAGE)
        break
      case 'file':
        parts.push(`[file attachment: ${String((block                      ).name ?? 'unnamed')}]`)
        break
      case 'tool-call':
        break
      default: {
        const label = block?.type
        if (typeof label === 'string' && label.length > 0 && label !== 'tool-addition' && label !== 'tool-removal') {
          parts.push(`[${label}]`)
        }
      }
    }
  }
  return parts.join('\n')
}

function thinkingOf(blocks                         )         {
  const parts           = []
  for (const block of blocks) {
    if (block?.type === 'reasoning' && block.text.length > 0) parts.push(block.text)
  }
  return parts.join('\n')
}

function toolCallsOf(blocks                         )                   {
  const calls                   = []
  for (const block of blocks) {
    if (block?.type !== 'tool-call') continue
    calls.push({ id: String(block.id), name: block.name, argumentsJson: block.arguments })
  }
  return calls
}

async function imagesOf(blocks                         , resolveImage               , attach         )                                                      {
  if (!attach) return { images: [], failed: false }
  const images                = []
  let failed = false
  for (const block of blocks) {
    if (block?.type !== 'image' || block.offloaded === true) continue
    const resolved = await resolveImage(block                                      ).catch(() => undefined)
    if (resolved === undefined || resolved.data.length === 0) {
      failed = true
      continue
    }
    const data = resolved.data.startsWith('data:') ? (resolved.data.split(',')[1] ?? '') : resolved.data
    if (data.length === 0) {
      failed = true
      continue
    }
    images.push({ base64: data, mimeType: resolved.mimeType.length > 0 ? resolved.mimeType : 'image/png' })
  }
  return { images, failed }
}

/**
 * Index of the first message of the current turn: everything after the last
 * assistant message. Images before that index become placeholders.
 */
function currentTurnStart(messages                           )         {
  let lastAssistant = -1
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.role === 'assistant') lastAssistant = index
  }
  return lastAssistant + 1
}

function encodeMetadata(into          , input                   , fingerprint        )       {
  const version = input.version.length > 0 ? input.version : FALLBACK_CLIENT_VERSION
  into.push(
    ...stringField(1, CLIENT_IDE),
    ...stringField(2, version),
    ...stringField(3, input.apiKey),
    ...stringField(4, 'en'),
    ...stringField(5, input.platform),
    ...stringField(7, version),
    ...stringField(12, CLIENT_IDE),
    ...stringField(31, fingerprint),
  )
}

function encodePrompt(into          , prompt            )       {
  into.push(
    ...stringField(1, prompt.id),
    ...varintField(2, prompt.source),
    ...stringField(3, prompt.text),
  )
  for (const call of prompt.toolCalls) {
    into.push(...messageField(6, nested => {
      nested.push(...stringField(1, call.id), ...stringField(2, call.name), ...stringField(3, call.argumentsJson))
    }))
  }
  into.push(...stringField(7, prompt.toolCallId), ...boolField(9, prompt.isError))
  for (const image of prompt.images) {
    into.push(...messageField(10, nested => {
      nested.push(...stringField(1, image.base64), ...stringField(2, image.mimeType))
    }))
  }
  into.push(...stringField(11, prompt.thinking))
}

function encodeTool(into          , tool            )       {
  const schema = JSON.stringify(stripSchema(tool.parameters, false))
  into.push(...stringField(1, tool.name), ...stringField(2, tool.name), ...stringField(3, schema))
}

function encodeConfiguration(into          )       {
  into.push(
    ...varintField(1, 1),
    ...varintField(2, MAX_TOKENS),
    ...varintField(3, MAX_NEWLINES),
    ...doubleField(5, TEMPERATURE),
    ...varintField(7, TOP_K),
    ...doubleField(8, TOP_P),
  )
}

function encodeTrajectory(into          , trajectoryId        )       {
  into.push(
    ...stringField(1, trajectoryId),
    ...varintField(3, TRAJECTORY_TYPE_CASCADE),
    ...varintField(4, STEP_TYPE_USER_INPUT),
  )
}

/**
 * Encode one `GetChatMessageRequest`.
 * @param input - account, model, and the DSH request.
 * @returns the protobuf body (not yet Connect-framed).
 */
export async function encodeChatRequest(input                   )                      {
  const tools = input.options.tools ?? []
  const messages = input.options.messages.filter(message => message.role !== 'developer')
  const systemTexts           = []
  for (const message of messages) {
    if (message.role !== 'system') continue
    const text = (message.content                           )
      .filter((block)                                                         => block?.type === 'text' && block.text.trim().length > 0)
      .map(block => block.text.trim())
      .join('\n')
    if (text.length > 0) systemTexts.push(text)
  }
  const turnStart = currentTurnStart(messages)
  const prompts               = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message === undefined || message.role === 'system') continue
    const promptIndex = prompts.length
    const blocks = message.content                           
    const attach = index >= turnStart && message.role !== 'assistant'
    const { images, failed } = await imagesOf(blocks, input.resolveImage, attach)
    const text = textOf(blocks, attach)
    const withFailure = failed ? (text.length > 0 ? `${text}\n${UNREADABLE_IMAGE}` : UNREADABLE_IMAGE) : text
    const rawId = (message                    ).id
    const assistantCalls = message.role === 'assistant' ? toolCallsOf(blocks) : []
    const toolCallId = message.role === 'tool' ? String(message.toolCallId) : ''
    const promptId = stableMessageUuid(
      typeof rawId === 'string' && rawId.length > 0
        ? `msg:${rawId}`
        : JSON.stringify([promptIndex, message.role, withFailure, assistantCalls, toolCallId]),
    )
    if (message.role === 'assistant') {
      prompts.push({
        id: promptId,
        source: SOURCE_ASSISTANT,
        text: withFailure,
        toolCalls: assistantCalls,
        toolCallId: '',
        isError: false,
        images: [],
        thinking: thinkingOf(blocks),
      })
    } else if (message.role === 'tool') {
      prompts.push({
        id: promptId,
        source: SOURCE_TOOL,
        text: withFailure,
        toolCalls: [],
        toolCallId,
        isError: message.isError === true,
        images,
        thinking: '',
      })
    } else {
      prompts.push({
        id: promptId,
        source: SOURCE_USER,
        text: withFailure,
        toolCalls: [],
        toolCallId: '',
        isError: false,
        images,
        thinking: '',
      })
    }
  }
  const fingerprint = input.session?.fingerprint ?? randomBytes(FINGERPRINT_BYTES).toString('hex')
  const trajectoryId = input.session?.trajectoryId ?? randomUUID()
  const cascadeId = input.session?.cascadeId ?? randomUUID()
  const bytes           = []
  bytes.push(
    ...messageField(1, nested => { encodeMetadata(nested, input, fingerprint) }),
    ...stringField(2, systemPromptOf(input.options, tools, systemTexts)),
  )
  for (const prompt of prompts) bytes.push(...messageField(3, nested => { encodePrompt(nested, prompt) }))
  bytes.push(...varintField(7, REQUEST_TYPE_CASCADE))
  bytes.push(...messageField(8, encodeConfiguration))
  for (const tool of tools) bytes.push(...messageField(10, nested => { encodeTool(nested, tool) }))
  bytes.push(
    ...messageField(15, nested => { encodeTrajectory(nested, trajectoryId) }),
    ...stringField(16, cascadeId),
    ...varintField(20, PLANNER_MODE_DEFAULT),
    ...stringField(21, input.modelUid),
    ...stringField(22, randomUUID()),
  )
  return finishMessage(bytes)
}

/**
 * Decode per-model prompt-cache keepalive intervals (`client_traits.cache_keepalive.ping_interval_seconds`)
 * from a `GetCliModelConfigs` protobuf response.
 * @param data - raw protobuf payload from `GetCliModelConfigs`.
 * @returns map of model uid / base slug to cache TTL in milliseconds.
 */
export function parseCliModelCacheTtls(data            )                         {
  const out                         = {}
  if (data.length === 0) return out
  let root                             
  try {
    root = fieldMap(data)
  } catch {
    return out
  }
  for (const entry of root.get(1) ?? []) {
    if (entry.bytes === undefined) continue
    try {
      const cfg = fieldMap(entry.bytes)
      const traits = submessage(cfg, 35)
      const keepalive = traits === undefined ? undefined : submessage(traits, 1)
      const rawSeconds = keepalive === undefined ? undefined : varintValue(keepalive, 2)
      if (rawSeconds === undefined) continue
      const seconds = Number(rawSeconds)
      if (!Number.isFinite(seconds) || seconds <= 0) continue
      const ttlMs = seconds * 1_000
      const uid = stringValue(cfg, 22)?.trim() ?? ''
      if (uid.length > 0) out[uid] = ttlMs
      const info = submessage(cfg, 23)
      const slug = (info === undefined ? undefined : stringValue(info, 23))?.trim() ?? ''
      if (slug.length > 0 && out[slug] === undefined) out[slug] = ttlMs
    } catch {
      // Skip malformed entry and continue decoding the remaining catalog.
    }
  }
  return out
}

/**
 * Encode the unary `GetCascadeModelConfigs` request (metadata only).
 * @param apiKey - account key.
 * @param version - client version.
 * @param platform - OS name.
 * @returns the protobuf body.
 */
export function encodeModelConfigsRequest(apiKey        , version        , platform        )             {
  const fingerprint = randomBytes(FINGERPRINT_BYTES).toString('hex')
  return finishMessage(messageField(1, nested => {
    encodeMetadata(nested, {
      apiKey,
      version,
      platform,
      modelUid: '',
      options: { provider: '', model: '', messages: [] },
      resolveImage: () => Promise.resolve(undefined),
    }, fingerprint)
  }))
}


//# sourceURL=../src/proxy/request.ts