/**
 * Local LLM request, stream, usage, and error types so the Qoder ACP runtime
 * stays completely self-contained with only Pi peer dependencies.
 * @module pi-qoder-acp/llm-types
 */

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

/** Structured provider failure details carried by {@link LlmError}. */
export interface LlmFailure {
  message: string
  code: string
  status?: number | undefined
  providerRetryAfterMs?: number | undefined
  [key: string]: unknown
}

/** Structured provider or transport error carrying a stable failure code. */
export class LlmError extends Error {
  readonly code: string
  readonly status?: number
  readonly providerRetryAfterMs?: number
  override readonly cause?: unknown
  private readonly failureExtras: Record<string, unknown>

  constructor(
    message: string,
    code: string,
    options?: { cause?: unknown; status?: number; providerRetryAfterMs?: number; failureExtras?: Record<string, unknown> },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'LlmError'
    this.code = code
    this.failureExtras = options?.failureExtras !== undefined ? { ...options.failureExtras } : {}
    if (options?.cause !== undefined) this.cause = options.cause
    if (options?.status !== undefined) this.status = options.status
    if (options?.providerRetryAfterMs !== undefined) {
      this.providerRetryAfterMs = options.providerRetryAfterMs
    }
  }

  /** Structured failure metadata mirroring the provider's failure surface. */
  get failure(): LlmFailure {
    return {
      ...this.failureExtras,
      message: this.message,
      code: this.code,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.providerRetryAfterMs !== undefined ? { providerRetryAfterMs: this.providerRetryAfterMs } : {}),
    }
  }

  /** Build an {@link LlmError} from a structured {@link LlmFailure}. */
  static fromFailure(
    failure: LlmFailure,
    options?: { cause?: unknown; status?: number; providerRetryAfterMs?: number },
  ): LlmError {
    const { message, code, status, providerRetryAfterMs, ...extras } = failure
    const mergedStatus = options?.status ?? status
    const mergedRetryAfter = options?.providerRetryAfterMs ?? providerRetryAfterMs
    return new LlmError(message, code, {
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      ...(mergedStatus !== undefined ? { status: mergedStatus } : {}),
      ...(mergedRetryAfter !== undefined ? { providerRetryAfterMs: mergedRetryAfter } : {}),
      failureExtras: extras,
    })
  }
}

/** Model badge metadata with a compact label and optional color tone. */
export interface LlmModelBadge {
  label: string
  color?: 'neutral' | 'info' | 'warning' | 'danger' | 'success'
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

/** Canonical request message handed to `QoderRuntime.stream`. */
export type RequestMessage =
  | { id?: string; role: 'system'; content: ContentBlock[]; source?: MessageSource }
  | { id?: string; role: 'user'; content: ContentBlock[]; source?: MessageSource }
  | { id?: string; role: 'assistant'; content: ContentBlock[]; source: { kind: string; provider: string; model?: string; [key: string]: unknown } }
  | { id?: string; role: 'tool'; toolCallId: string; content: ContentBlock[]; isError?: boolean; source?: MessageSource }
  | { id?: string; role: 'developer'; content: ContentBlock[]; source?: MessageSource }

/** Tool schema passed to the ACP bridge. */
export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
  deferLoading?: boolean
}

/** Request options handed to `QoderRuntime.stream`. */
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
export type StreamFinishReason =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'aborted'; failure: LlmFailure }
  | { kind: 'error'; failure: LlmFailure }

/** Streaming chunk yielded by `QoderRuntime.stream`. */
export type StreamChunk =
  | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' | 'tool-call' }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: StreamFinishReason }
