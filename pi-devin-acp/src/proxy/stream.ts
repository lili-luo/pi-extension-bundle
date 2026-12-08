/**
 * One streaming `GetChatMessage` call: Connect framing in, decoded deltas out.
 * The caller owns account choice and maps deltas onto Pi stream chunks.
 * @module pi-devin-acp/proxy/stream
 */

import type { LlmFailure } from '../llm-types.ts'
import { DEFAULT_QUOTA_ENDPOINT } from '../quota.ts'
import { labeled } from '../labels.ts'
import { encodeConnectFrame, failureForConnect, failureForHttp, takeConnectFrames } from './connect.ts'
import { decodeChatDelta, type ChatDelta } from './response.ts'

/** `ApiServerService/GetChatMessage`. */
export const CHAT_PATH = '/exa.api_server_pb.ApiServerService/GetChatMessage'

/** One step of a proxy stream. */
export type ProxyStreamEvent =
  | { type: 'delta'; delta: ChatDelta }
  | { type: 'failure'; failure: LlmFailure }

/** HTTP seam so tests can answer without the network. */
export type ProxyFetch = (url: string, init: {
  headers: Record<string, string>
  body: Uint8Array
  signal: AbortSignal
}) => Promise<{
  status: number
  /** Response body for a 200 stream. Absent when `bytes` carries a non-200 body. */
  stream?: AsyncIterable<Uint8Array>
  /** Non-200 body, already buffered. */
  bytes?: Uint8Array
}>

/**
 * Default HTTP seam over `globalThis.fetch`.
 * @param url - absolute URL.
 * @param init - headers, framed body, and the caller's abort signal.
 * @returns status plus a byte stream, or a buffered error body.
 */
export const defaultProxyFetch: ProxyFetch = async (url, init) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: init.headers,
    body: init.body as BodyInit,
    signal: init.signal,
  })
  if (!response.ok) {
    return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) }
  }
  const body = response.body
  if (body === null) return { status: response.status, stream: emptyStream() }
  return { status: response.status, stream: readWebStream(body) }
}

async function* emptyStream(): AsyncGenerator<Uint8Array> {
  // A 200 with no body is an empty stream; the assembler reports it.
}

async function* readWebStream(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) return
      yield next.value
    }
  } finally {
    reader.releaseLock()
  }
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length)
  out.set(left, 0)
  out.set(right, left.length)
  return out
}

function failureForThrown(error: unknown, signal: AbortSignal): LlmFailure {
  if (signal.aborted) return { message: labeled('CLIENT_ABORT', 'Devin proxy request was cancelled'), code: 'CLIENT_ABORT' }
  const message = error instanceof Error ? error.message : String(error)
  if (/timeout|timed out|abort/i.test(message)) return { message: labeled('TIMEOUT', message), code: 'TIMEOUT' }
  return { message: labeled('TRANSPORT', message), code: 'TRANSPORT' }
}

/**
 * POST one framed chat request and yield decoded frames.
 * A Connect or HTTP failure is yielded once as `failure` and then the generator returns.
 * @param input - endpoint, key, protobuf body, and abort signal.
 * @returns decoded deltas, or one failure.
 */
export async function* streamChat(input: {
  endpoint: string | undefined
  apiKey: string
  body: Uint8Array
  signal: AbortSignal
  fetchImpl?: ProxyFetch
}): AsyncGenerator<ProxyStreamEvent> {
  const base = (input.endpoint ?? '').trim().replace(/\/+$/, '') || DEFAULT_QUOTA_ENDPOINT
  const fetchImpl = input.fetchImpl ?? defaultProxyFetch
  let response: Awaited<ReturnType<ProxyFetch>>
  try {
    response = await fetchImpl(`${base}${CHAT_PATH}`, {
      headers: {
        authorization: `Basic ${input.apiKey}-${input.apiKey}`,
        'content-type': 'application/connect+proto',
        accept: 'application/connect+proto',
        'connect-protocol-version': '1',
      },
      body: encodeConnectFrame(input.body),
      signal: input.signal,
    })
  } catch (error) {
    yield { type: 'failure', failure: failureForThrown(error, input.signal) }
    return
  }
  if (response.status !== 200) {
    yield { type: 'failure', failure: failureForHttp(response.status, response.bytes) }
    return
  }
  const pending = { bytes: new Uint8Array() }
  try {
    for await (const chunk of response.stream ?? emptyStream()) {
      if (input.signal.aborted) {
        yield { type: 'failure', failure: failureForThrown(new Error('aborted'), input.signal) }
        return
      }
      pending.bytes = new Uint8Array(concat(pending.bytes, chunk))
      for (const frame of takeConnectFrames(pending)) {
        if (frame.kind === 'end') {
          if (frame.error !== undefined) {
            yield { type: 'failure', failure: failureForConnect(frame.error.code, frame.error.message) }
          }
          return
        }
        yield { type: 'delta', delta: decodeChatDelta(frame.body) }
      }
    }
  } catch (error) {
    yield { type: 'failure', failure: failureForThrown(error, input.signal) }
  }
}
