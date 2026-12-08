/**
 * Dual-context Proxy Fusion orchestrator.
 *
 * A Fusion run keeps two independent `GetChatMessage` contexts and sticky
 * `ProxySessionIdentity` anchors:
 * - **Lead**: frontier model with full conversation history and the virtual
 *   `fusion_sidekick` delegation tool.
 * - **Sidekick**: economical executor (such as free `swe-2-1`) spun up in an
 *   isolated sub-context for scoped codebase reads, edits, builds, and tests.
 *
 * Both official `fusion-<lead>-sidekick-<sk>` ids and user-defined
 * `custom-fusion-*` presets execute through this orchestrator in `proxy` mode.
 * @module pi-devin-acp/proxy/fusion
 */

import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
                    
                      
                   
                  
                     
                  
} from '../llm-types.js'
import { asEffort,             } from '../catalog.js'
import {
  CUSTOM_FUSION_PREFIX,
  DEFAULT_MAX_SIDEKICK_STEPS,
  MAX_FUSION_PRESETS,
  MAX_SIDEKICK_PROMPT_CHARS,
  isCustomFusionId,
  slugifyFusionPresetId,
                    
} from '../config.js'
import { digest } from '../util.js'
                                                        

/** Internal delegation tool exposed exclusively to Lead in proxy Fusion mode. */
export const FUSION_SIDEKICK_TOOL_NAME = 'fusion_sidekick'
/** Maximum Lead ↔ Sidekick internal switches within a single host step. */
export const MAX_INTERNAL_HANDOFFS_PER_STEP = 4

const EFFORT_SUFFIX_RE = /-(none|minimal|low|medium|high|xhigh|max)$/

/** Tool declaration injected only for Lead when host tools are available. */
export const FUSION_SIDEKICK_TOOL             = {
  name: FUSION_SIDEKICK_TOOL_NAME,
  description: 'Delegate focused codebase inspection, file edits, builds, or test verification to the fast/economical Sidekick executor in an isolated context. Sidekick has all workspace tools and returns a concise report once done.',
  parameters: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: 'Self-contained work brief for Sidekick: objective, target file paths, constraints, and acceptance checks.',
      },
      context: {
        type: 'string',
        description: 'Optional background facts or prior findings that Sidekick needs before starting.',
      },
    },
    required: ['task'],
  },
}

/** Normalized execution pairing resolved from either a custom preset or an official `fusion-*` id. */
                                     
            
              
                   
                     
                       
                         
                          
                         
                 
 

/** Per-delegation Sidekick loop state across host tool-call roundtrips. */
                                      
                    
              
                            
                              
               
                               
 

/** Persistent per-conversation state for Dual-Context Proxy Fusion. */
                                   
                
                            
                                
                             
                            
                       
                                  
                                                  
                   
                  
 

/**
 * Parse an official `fusion-<lead>-sidekick-<sidekick>` identifier into its parts.
 * @param modelId - canonical option value or route id.
 * @returns Lead and Sidekick components, or undefined.
 */
export function parseOfficialFusionPair(modelId        )                                                 {
  if (!modelId.startsWith('fusion-')) return undefined
  const marker = '-sidekick-'
  const idx = modelId.indexOf(marker, 'fusion-'.length)
  if (idx <= 'fusion-'.length) return undefined
  const lead = modelId.slice('fusion-'.length, idx).trim()
  const sidekick = modelId.slice(idx + marker.length).trim()
  if (lead.length === 0 || sidekick.length === 0) return undefined
  return { lead, sidekick }
}

function trailingEffortOf(modelId        )                     {
  const match = EFFORT_SUFFIX_RE.exec(modelId)
  return match !== null ? asEffort(match[1]) : undefined
}

/**
 * Normalize and deduplicate user-configured {@link FusionPreset} entries.
 * Invalid entries lacking distinct non-nested Lead/Sidekick models are skipped.
 * @param raw - raw preset list from config or overrides.
 * @returns sanitized preset list with unique `custom-fusion-*` ids.
 */
export function normalizeFusionPresets(raw                         )                 {
  const out                 = []
  const seenIds = new Set        ()
  for (const item of raw) {
    if (out.length >= MAX_FUSION_PRESETS) break
    if (item === null || typeof item !== 'object') continue
    const leadModel = typeof item.leadModel === 'string' ? item.leadModel.trim() : ''
    const sidekickModel = typeof item.sidekickModel === 'string' ? item.sidekickModel.trim() : ''
    if (leadModel.length === 0 || sidekickModel.length === 0) continue
    if (
      leadModel.startsWith(CUSTOM_FUSION_PREFIX) || leadModel.startsWith('fusion-')
      || sidekickModel.startsWith(CUSTOM_FUSION_PREFIX) || sidekickModel.startsWith('fusion-')
    ) continue

    const rawName = typeof item.name === 'string' ? item.name.trim().replace(/\s+/g, ' ') : ''
    const name = rawName.length > 0 ? rawName.slice(0, 80) : `${leadModel} + ${sidekickModel}`
    const rawId = typeof item.id === 'string' ? item.id.trim() : ''
    const id = rawId.length > 0 && isCustomFusionId(rawId) && !seenIds.has(rawId)
      ? rawId
      : slugifyFusionPresetId(rawName || `${leadModel}-${sidekickModel}`, seenIds)
    seenIds.add(id)

    const leadEffort = asEffort(typeof item.leadEffort === 'string' ? item.leadEffort : undefined)
    const sidekickEffort = asEffort(typeof item.sidekickEffort === 'string' ? item.sidekickEffort : undefined)
    const rawSteps = typeof item.maxSidekickSteps === 'number' && Number.isFinite(item.maxSidekickSteps)
      ? Math.trunc(item.maxSidekickSteps)
      : DEFAULT_MAX_SIDEKICK_STEPS
    const maxSidekickSteps = Math.max(0, Math.min(100, rawSteps))
    const rawPrompt = typeof item.sidekickPrompt === 'string' ? item.sidekickPrompt.trim() : ''
    const sidekickPrompt = rawPrompt.length > MAX_SIDEKICK_PROMPT_CHARS
      ? rawPrompt.slice(0, MAX_SIDEKICK_PROMPT_CHARS)
      : rawPrompt

    out.push({
      id,
      name,
      leadModel,
      ...leadEffort !== undefined ? { leadEffort } : {},
      sidekickModel,
      ...sidekickEffort !== undefined ? { sidekickEffort } : {},
      ...maxSidekickSteps > 0 ? { maxSidekickSteps } : {},
      ...sidekickPrompt.length > 0 ? { sidekickPrompt } : {},
      enabled: item.enabled !== false,
    })
  }
  return out
}

/**
 * Resolve one requested model identifier into a {@link ResolvedFusionSpec} when it
 * names either a custom `custom-fusion-*` preset or an official `fusion-*` pairing.
 * @param modelId - requested model id or catalog value.
 * @param presets - normalized custom presets.
 * @returns resolved Fusion specification, or undefined for ordinary single models.
 */
export function resolveFusionSpec(
  modelId        ,
  presets                         ,
)                                 {
  const custom = presets.find(preset => preset.id === modelId)
  if (custom !== undefined) {
    const leadEffort = asEffort(custom.leadEffort)
    const sidekickEffort = asEffort(custom.sidekickEffort)
    return {
      id: custom.id,
      name: custom.name,
      leadModel: custom.leadModel,
      ...leadEffort !== undefined ? { leadEffort } : {},
      sidekickModel: custom.sidekickModel,
      ...sidekickEffort !== undefined ? { sidekickEffort } : {},
      maxSidekickSteps: custom.maxSidekickSteps ?? DEFAULT_MAX_SIDEKICK_STEPS,
      ...custom.sidekickPrompt ? { sidekickPrompt: custom.sidekickPrompt } : {},
      custom: true,
    }
  }
  const pair = parseOfficialFusionPair(modelId)
  if (pair === undefined) return undefined
  const leadEffort = trailingEffortOf(pair.lead)
  const sidekickEffort = trailingEffortOf(pair.sidekick)
  return {
    id: modelId,
    name: modelId,
    leadModel: pair.lead,
    ...leadEffort !== undefined ? { leadEffort } : {},
    sidekickModel: pair.sidekick,
    ...sidekickEffort !== undefined ? { sidekickEffort } : {},
    maxSidekickSteps: DEFAULT_MAX_SIDEKICK_STEPS,
    custom: false,
  }
}

/**
 * Build Lead's system prompt instructing it to orchestrate heavy/mechanical work
 * through {@link FUSION_SIDEKICK_TOOL_NAME}.
 */
export function buildLeadSystemPrompt(baseSystem                    , spec                    )         {
  const instruction = [
    '<fusion_orchestration>',
    `You are the Lead model in Dual-Context Fusion (Sidekick executor: ${spec.sidekickModel}${spec.maxSidekickSteps > 0 ? `, max ${String(spec.maxSidekickSteps)} steps per delegation` : ''}).`,
    `Delegate multi-step file reading, codebase searching, boilerplate edits, builds, and tests to \`${FUSION_SIDEKICK_TOOL_NAME}\`.`,
    'Provide a self-contained brief (goal, exact file paths, constraints, verification command). Review Sidekick results before reporting to the user.',
    'For direct conversational replies that need no multi-step workspace work, answer directly.',
    '</fusion_orchestration>',
  ].join('\n')
  const trimmed = (baseSystem ?? '').trim()
  return trimmed.length > 0 ? `${trimmed}\n\n${instruction}` : instruction
}

/**
 * Build Sidekick's isolated system prompt with optional user-configured guidance.
 */
export function buildSidekickSystemPrompt(baseSystem                    , spec                    )         {
  const lines = [
    '<fusion_sidekick>',
    `You are the Sidekick executor (${spec.sidekickModel}) assisting the Lead model (${spec.leadModel}).`,
    'Execute the delegated task directly using the provided tools, keep edits tight and verified, and finish with a concise factual report of files changed, checks run, and remaining issues.',
  ]
  if (spec.sidekickPrompt && spec.sidekickPrompt.trim().length > 0) {
    lines.push(`User execution rules: ${spec.sidekickPrompt.trim()}`)
  }
  lines.push('</fusion_sidekick>')
  const instruction = lines.join('\n')
  const trimmed = (baseSystem ?? '').trim()
  return trimmed.length > 0 ? `${trimmed}\n\n${instruction}` : instruction
}

/** Format a self-contained user message opening one Sidekick delegation turn. */
export function formatSidekickBrief(task        , context         )         {
  const cleanTask = task.trim()
  const cleanContext = context?.trim() ?? ''
  if (cleanContext.length === 0) return cleanTask
  return `${cleanTask}\n\n<context>\n${cleanContext}\n</context>`
}

/** Parse raw JSON arguments of `fusion_sidekick`, tolerating partial/malformed JSON. */
export function parseSidekickArgs(argumentsJson        )                                     {
  try {
    const parsed = JSON.parse(argumentsJson)                                                
    if (parsed !== null && typeof parsed === 'object') {
      const task = typeof parsed.task === 'string' && parsed.task.trim().length > 0
        ? parsed.task.trim()
        : argumentsJson.trim() || 'Inspect and execute the requested workspace task.'
      const context = typeof parsed.context === 'string' && parsed.context.trim().length > 0
        ? parsed.context.trim()
        : undefined
      return context !== undefined ? { task, context } : { task }
    }
  } catch { /* fallback below when upstream returns non-JSON arguments */ }
  return { task: argumentsJson.trim() || 'Inspect and execute the requested workspace task.' }
}

/** Create a fresh {@link ProxyFusionState} for one conversation and Fusion spec. */
export function createProxyFusionState(specId        , now = Date.now())                   {
  return {
    specId,
    phase: 'lead',
    leadMessages: [],
    hostFirstUserDigest: '',
    hostLastUserDigest: '',
    hostUserCount: 0,
    pendingLeadToolCallIds: [],
    inFlight: 0,
    lastUsed: now,
  }
}

function summarizeHostUsers(messages                           )                                                             {
  let firstDigest = ''
  let lastDigest = ''
  let count = 0
  for (const msg of messages) {
    if (msg.role !== 'user') continue
    count += 1
    const raw = digest(msg.content)
    if (count === 1) firstDigest = raw
    lastDigest = raw
  }
  return { firstDigest, lastDigest, count }
}

/**
 * Extract the contiguous trailing `role === 'tool'` messages from `hostMessages`
 * when at least one answers `expectedIds`. Returns undefined if the user interrupted
 * or redirected the turn instead of returning matching tool outputs.
 */
export function extractMatchingToolResults(
  hostMessages                           ,
  expectedIds                   ,
)                               {
  if (expectedIds.length === 0) return undefined
  const trailing                   = []
  for (let i = hostMessages.length - 1; i >= 0; i -= 1) {
    const msg = hostMessages[i]
    if (msg === undefined || msg.role !== 'tool') break
    trailing.unshift(msg)
  }
  if (trailing.length === 0) return undefined
  const expected = new Set(expectedIds)
  return trailing.some(msg => msg.role === 'tool' && expected.has(String(msg.toolCallId))) ? trailing : undefined
}

/**
 * Synchronize Lead's preserved conversation prefix against the latest host request
 * so consecutive steps and follow-up turns append incrementally without invalidating
 * Lead's KV prefix cache, while cleanly rebuilding after history edits or compaction.
 */
export function syncLeadMessages(state                  , hostMessages                           )       {
  const users = summarizeHostUsers(hostMessages)
  const recordHostUsers = () => {
    state.hostFirstUserDigest = users.firstDigest
    state.hostLastUserDigest = users.lastDigest
    state.hostUserCount = users.count
  }

  if (state.leadMessages.length === 0) {
    state.leadMessages = [...hostMessages]
    state.pendingLeadToolCallIds = []
    recordHostUsers()
    return
  }

  const sameConversation = users.firstDigest === state.hostFirstUserDigest && users.count >= state.hostUserCount
  if (sameConversation && state.pendingLeadToolCallIds.length > 0 && users.count === state.hostUserCount && users.lastDigest === state.hostLastUserDigest) {
    const matched = extractMatchingToolResults(hostMessages, state.pendingLeadToolCallIds)
    if (matched !== undefined) {
      state.leadMessages.push(...matched)
      state.pendingLeadToolCallIds = []
      return
    }
  }

  if (
    sameConversation
    && state.pendingLeadToolCallIds.length === 0
    && users.count > state.hostUserCount
    && state.leadMessages.at(-1)?.role === 'assistant'
  ) {
    let lastAssistantIdx = -1
    for (let i = hostMessages.length - 1; i >= 0; i -= 1) {
      if (hostMessages[i]?.role === 'assistant') {
        lastAssistantIdx = i
        break
      }
    }
    if (lastAssistantIdx >= 0 && lastAssistantIdx + 1 < hostMessages.length) {
      state.leadMessages.push(...hostMessages.slice(lastAssistantIdx + 1))
      recordHostUsers()
      return
    }
  }

  state.leadMessages = [...hostMessages]
  state.pendingLeadToolCallIds = []
  recordHostUsers()
}

/** Construct a durable user message carrying stable UUID identity. */
export function fusionUserMessage(text        )                 {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

/** Construct a durable assistant message carrying stable UUID identity. */
export function fusionAssistantMessage(provider        , model        , content                         )                 {
  return createAssistantMessage({
    content: [...content],
    source: { provider, model },
  })
}

/** Construct a durable tool result message answering `callId`. */
export function fusionToolResultMessage(callId        , text        , isError         )                 {
  return createToolResultMessage({
    callId,
    content: [{ type: 'text', text }],
    isError,
  })
}

/**
 * Merge two {@link TokenUsage} summaries across multiple sub-calls in one Fusion step.
 */
export function mergeTokenUsage(a                        , b                        )                         {
  if (a === undefined) return b
  if (b === undefined) return a
  const inputTokens = a.inputTokens + b.inputTokens
  const outputTokens = a.outputTokens + b.outputTokens
  const cacheReadTokens = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0)
  const cacheWriteTokens = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0)
  const reasoningTokens = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0)
  const totalTokens = (a.totalTokens ?? (a.inputTokens + a.outputTokens)) + (b.totalTokens ?? (b.inputTokens + b.outputTokens))
  return {
    inputTokens,
    outputTokens,
    ...cacheReadTokens > 0 ? { cacheReadTokens } : {},
    ...cacheWriteTokens > 0 ? { cacheWriteTokens } : {},
    ...reasoningTokens > 0 ? { reasoningTokens } : {},
    totalTokens,
  }
}

/**
 * Remaps local `0..k` block indices from consecutive internal sub-calls into one
 * strictly monotonic block stream for the outer host step.
 */
export class BlockIndexMapper {
          nextIndex = 0
                   currentMap = new Map                ()

  /** Begin a fresh internal sub-call index namespace. */
  beginCall()       {
    this.currentMap.clear()
  }

  /** Allocate a fresh global block index. */
  allocate()         {
    const idx = this.nextIndex
    this.nextIndex += 1
    return idx
  }

  /** Remap a block chunk from the current internal sub-call onto a unique global index. */
  remap(chunk             )              {
    if (chunk.type === 'usage' || chunk.type === 'finish') return chunk
    let mapped = this.currentMap.get(chunk.index)
    if (mapped === undefined) {
      mapped = this.allocate()
      this.currentMap.set(chunk.index, mapped)
    }
    return { ...chunk, index: mapped }
  }

  /** Emit a self-contained reasoning note block (start -> delta -> end). */
  emitReasoningNote(text        )                {
    if (text.length === 0) return []
    const index = this.allocate()
    return [
      { type: 'block-start', index, blockType: 'reasoning' },
      { type: 'reasoning-delta', index, text },
      { type: 'block-end', index, block: { type: 'reasoning', text } },
    ]
  }

  /** Emit a complete buffered tool-call block sequence (start -> delta -> end). */
  emitToolCall(call               )                {
    const index = this.allocate()
    return [
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments },
      { type: 'block-end', index, block: call },
    ]
  }
}


//# sourceURL=../src/proxy/fusion.ts