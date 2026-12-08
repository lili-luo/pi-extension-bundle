/**
 * Local LLM request, stream, usage, and error types so the Devin ACP runtime
 * stays self-contained with only Pi peer dependencies.
 * @module pi-devin-acp/llm-types
 */

import { randomUUID } from 'node:crypto'

/** Branded identifier of one tool call issued by the model. */
export type ToolCallId = string & { readonly __brand: 'ToolCallId' }

/**
 * Brand a raw string as a {@link ToolCallId}.
 * @param id - raw tool call id.
 * @returns the branded id.
 */
export function ToolCallId(id: string): ToolCallId {
  return id as ToolCallId
}

/** Structured failure payload carried on error finish chunks and {@link LlmError}. */
export interface LlmFailure {
  message: string
  code: string
  status?: number
  providerRetryAfterMs?: number
}

/** Structured provider or transport error carrying a stable failure code. */
export class LlmError extends Error {
  readonly code: string
  readonly status?: number
  readonly providerRetryAfterMs?: number
  override readonly cause?: unknown

  constructor(
    message: string,
    code: string,
    options?: { cause?: unknown; providerRetryAfterMs?: number; status?: number } | LlmFailure,
  ) {
    const cause = options && 'cause' in options ? options.cause : undefined
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'LlmError'
    this.code = code
    if (cause !== undefined) this.cause = cause
    if (options?.status !== undefined) {
      this.status = options.status
    }
    if (options?.providerRetryAfterMs !== undefined) {
      this.providerRetryAfterMs = options.providerRetryAfterMs
    }
  }

  /** Structured failure metadata for callers, stream retries, and tests. */
  get failure(): LlmFailure {
    return {
      message: this.message,
      code: this.code,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.providerRetryAfterMs !== undefined ? { providerRetryAfterMs: this.providerRetryAfterMs } : {}),
    }
  }
}

/** Image reference metadata carried by an image content block. */
export interface ImageAttachmentRef {
  attachmentId: string
  width: number
  height: number
  mimeType?: string
}

/** Canonical content block inside a request or streamed response. */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; signature?: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string; thoughtSignature?: string }
  | { type: 'image'; attachment: ImageAttachmentRef; data?: string; mimeType?: string; offloaded?: boolean }
  | { type: 'file'; attachment: { attachmentId: string } }
  | { type: 'tool-addition'; toolName: string }
  | { type: 'tool-removal'; toolName: string }

/** Tool-call block produced inside an assistant turn. */
export type ToolCallBlock = Extract<ContentBlock, { type: 'tool-call' }>

/** Message provenance metadata used to identify the provider's own turns. */
export interface MessageSource {
  kind?: string
  provider?: string
  model?: string
  callId?: string
  form?: unknown
  sections?: unknown
  [key: string]: unknown
}

/** Canonical request message handed to {@link DevinRuntime.stream}. */
export type RequestMessage =
  | { id?: string; role: 'system'; content: ContentBlock[]; source?: MessageSource }
  | { id?: string; role: 'user'; content: ContentBlock[]; source?: MessageSource }
  | { id?: string; role: 'assistant'; content: ContentBlock[]; source?: MessageSource }
  | { id?: string; role: 'tool'; toolCallId: string; content: ContentBlock[]; isError?: boolean; source?: MessageSource }
  | { id?: string; role: 'developer'; content: ContentBlock[]; source?: MessageSource }

/** Create one identified user-role message. */
export function createUserMessage(input: { content: readonly ContentBlock[]; source?: MessageSource }): RequestMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [...input.content],
    ...(input.source !== undefined ? { source: input.source } : {}),
  }
}

/** Create one identified assistant-role message. */
export function createAssistantMessage(input: { content: readonly ContentBlock[]; source?: MessageSource }): RequestMessage {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: [...input.content],
    ...(input.source !== undefined ? { source: input.source } : {}),
  }
}

/** Create one identified tool-result message answering `callId`. */
export function createToolResultMessage(input: { callId: string; content: readonly ContentBlock[]; isError: boolean }): RequestMessage {
  return {
    id: randomUUID(),
    role: 'tool',
    toolCallId: input.callId,
    content: [...input.content],
    isError: input.isError,
    source: { kind: 'tool', callId: input.callId },
  }
}

/** Tool schema passed to the proxy chat encoder. */
export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
  deferLoading?: boolean
}

/** Request options handed to {@link DevinRuntime.stream}. */
export interface GenerateOptions {
  provider: string
  model: string
  system?: string
  messages: readonly RequestMessage[]
  tools?: readonly ToolSchema[]
  reasoningEffort?: string
  sessionId?: string
  purpose?: string
  cwd?: string
  signal?: AbortSignal
}

/** Disjoint per-step token usage counters. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  totalTokens: number
}

/** Terminal reason reported on a `finish` stream chunk. */
export type FinishReason =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'aborted'; failure: LlmFailure }
  | { kind: 'error'; failure: LlmFailure }

/** Alias for {@link FinishReason}. */
export type StreamFinishReason = FinishReason

/** Streaming chunk yielded by {@link DevinRuntime.stream}. */
export type StreamChunk =
  | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' | 'tool-call' }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: FinishReason }
