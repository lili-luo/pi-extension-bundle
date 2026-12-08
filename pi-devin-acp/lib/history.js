/**
 * Request-to-prompt translation for the Devin native agent: how request
 * messages become ACP prompt blocks, how an opening prompt wraps replayed
 * history in a `<pi_history>` block, and how incremental continuation sends
 * only fresh input.
 * @module pi-devin-acp/history
 */

                                                                  
import { digest } from './util.js'

/** Resolves one image block into the base64 payload the ACP prompt carries. */
                                                                                                                                                         

const HISTORY_OPEN = '<pi_history>\n'
const HISTORY_CLOSE = '\n</pi_history>\n\n'
const HISTORY_INSTRUCTION =
  'The block above reproduces the earlier part of this conversation between the user and a previous agent session. ' +
  'Continue from the newest input after it; do not repeat actions the history reports as completed.'

/** One ACP prompt content block: text or image. */
                            
                                  
                                                     

/** Largest single message kept verbatim in the replayed history. */
const MESSAGE_BUDGET = 24_000
/** Total characters the replayed history may carry; older messages drop first. */
const HISTORY_BUDGET = 160_000
/** Marker for a history whose older messages were dropped to fit the budget. */
const HISTORY_TRIMMED = '[earlier history omitted to fit the harness replay budget]'

/**
 * Render one content block as readable text for the replayed history.
 * @param block - request content block.
 * @returns the block's text form, or an empty string when the block carries no text.
 */
function contentText(block              )         {
  switch (block?.type) {
    case 'text':
      return block.text
    case 'reasoning':
      return block.text !== undefined ? `[thinking] ${block.text}` : ''
    case 'image':
      return block.offloaded === true ? '[image: offloaded → unavailable]' : '[image attachment]'
    case 'file':
      return `[file attachment: ${String((block                      ).name ?? 'unnamed')}]`
    case 'tool-call':
      return `[tool call ${block.id}] ${block.name}(${block.arguments})`
    case 'tool-addition':
      return `[tool added] ${block.toolName}`
    case 'tool-removal':
      return `[tool removed] ${block.toolName}`
    default:
      return ''
  }
}

/**
 * Render one message's content blocks as text.
 * @param message - request message.
 * @returns joined non-empty block text.
 */
function messageText(message                )         {
  const parts           = []
  for (const block of message.content                           ) {
    const text = contentText(block)
    if (text.length > 0) parts.push(text)
  }
  return parts.join('\n')
}

/** Role label used in the replayed history. */
function roleLabel(role        )         {
  switch (role) {
    case 'user':
      return '[user]'
    case 'assistant':
      return '[assistant]'
    case 'tool':
      return '[tool-result]'
    case 'developer':
    case 'system':
      return '[operator]'
    default:
      return `[${role}]`
  }
}

/**
 * Render the replayable history as one `<pi_history>` text block.
 *
 * A rebuilt session is the only path that carries earlier context, so the
 * block keeps a real budget instead of one short caption per message: each
 * message may use {@link MESSAGE_BUDGET} characters, and the whole block keeps
 * the newest messages up to {@link HISTORY_BUDGET}. Older messages drop first,
 * with one marker saying so, because the agent needs the recent turns most.
 * @param messages - full request history.
 * @returns the wrapped text, or an empty string for an empty history.
 */
export function piHistoryBlock(messages                           )         {
  if (messages.length === 0) return ''
  const rendered           = []
  for (const message of messages) {
    const text = messageText(message)
    if (text.length === 0) continue
    const bounded = text.length > MESSAGE_BUDGET ? `${text.slice(0, MESSAGE_BUDGET)}…(truncated)` : text
    rendered.push(`${roleLabel(message.role)} ${bounded}`)
  }
  if (rendered.length === 0) return ''
  const kept           = []
  let total = 0
  for (let index = rendered.length - 1; index >= 0; index -= 1) {
    const line = rendered[index]          
    if (kept.length > 0 && total + line.length + 1 > HISTORY_BUDGET) break
    kept.push(line)
    total += line.length + 1
  }
  kept.reverse()
  if (kept.length < rendered.length) kept.unshift(HISTORY_TRIMMED)
  return `${HISTORY_OPEN}${kept.join('\n')}${HISTORY_CLOSE}`
}

/**
 * Convert the live input messages' content blocks into ACP prompt blocks.
 * @param messages - fresh input messages.
 * @param resolveImage - reads one image attachment; returning undefined leaves a placeholder.
 * @returns the ACP prompt blocks.
 */
export async function inputBlocks(messages                           , resolveImage               )                            {
  const blocks                   = []
  for (const message of messages) {
    for (const block of message.content                           ) {
      if (block?.type === 'text') {
        blocks.push({ type: 'text', text: block.text })
      } else if (block?.type === 'image') {
        const resolved = await resolveImage(block                                      ).catch(() => undefined)
        if (resolved !== undefined) blocks.push({ type: 'image', data: resolved.data, mimeType: resolved.mimeType })
        else blocks.push({ type: 'text', text: '[image attachment could not be read]' })
      } else {
        const text = contentText(block)
        if (text.length > 0) blocks.push({ type: 'text', text })
      }
    }
  }
  return blocks
}

/**
 * Build the opening prompt for a fresh ACP session: the replayed history
 * block, its instruction, and the live input.
 * @param history - harness messages predating the live input.
 * @param input - live input messages.
 * @param resolveImage - image attachment reader.
 * @returns the ACP prompt blocks.
 */
export async function openingPrompt(
  history                           ,
  input                           ,
  resolveImage               ,
)                            {
  const wrapped = piHistoryBlock(history)
  const blocks                   = []
  if (wrapped.length > 0) {
    blocks.push({ type: 'text', text: `${wrapped}${HISTORY_INSTRUCTION}\n\n` })
  }
  blocks.push(...await inputBlocks(input, resolveImage))
  return blocks
}

/**
 * Stable key for one request message: its durable id when present, otherwise a
 * content digest, so an id-less one-shot input still counts as seen.
 * @param message - request message.
 * @returns the tracking key.
 */
export function messageKey(message                )         {
  const id = (message                   ).id
  if (typeof id === 'string' && id.length > 0) return id
  return digest({ role: message.role, content: message.content })
}

/** DSH file-sandbox mode the runtime-context snapshot reports. */
                                                                                   
/** DSH approval policy the runtime-context snapshot reports. */
                                               

/** Effective DSH permission knobs read from the request's runtime context. */
                                   
                              
                              
 

/** The `sandbox:policy` sentence DSH puts in runtime-context snapshots. */
const DSH_SANDBOX = /Current DSH file policy:\s*(read-only|workspace-write|danger-full-access)\b/
/** The `approval:policy` sentence DSH puts in runtime-context snapshots. */
const DSH_APPROVAL = /Approval prompts are (disabled|enabled) in this session/

/**
 * Read the DSH sandbox and approval knobs from the request's runtime context.
 *
 * Devin's own session mode duplicates the composer's native permission preset,
 * so the plugin follows that preset instead of offering a second selector.
 * The runtime-context snapshot is plain text on a system message; the newest
 * match of each sentence wins, and a request without one (a hand-built
 * one-shot) leaves the knobs undefined for the configured fallback.
 * @param messages - request messages.
 * @returns the last reported knobs, each omitted when the request never said.
 */
export function extractDshPolicy(messages                           )                   {
  let sandboxMode                            
  let approval                               
  for (const message of messages) {
    let text = ''
    for (const block of message.content                           ) {
      if (block?.type === 'text') text += `${block.text}\n`
    }
    if (text.length === 0) continue
    const sandbox = DSH_SANDBOX.exec(text)
    if (sandbox?.[1] !== undefined) sandboxMode = sandbox[1]                  
    const approvalMatch = DSH_APPROVAL.exec(text)
    if (approvalMatch?.[1] !== undefined) approval = approvalMatch[1] === 'disabled' ? 'never' : 'ask'
  }
  return {
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
    ...(approval !== undefined ? { approval } : {}),
  }
}


//# sourceURL=../src/history.ts