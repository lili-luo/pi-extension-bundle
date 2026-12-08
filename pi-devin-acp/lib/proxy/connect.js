/**
 * Connect protocol framing for the Devin proxy: a 5-byte header (flags + big-endian
 * length) around each protobuf message, gzip when the compressed flag is set, and
 * a JSON end-stream envelope.
 * @module pi-devin-acp/proxy/connect
 */

import { gunzipSync } from 'node:zlib'
                                                 
import { labeled } from '../labels.js'

/** Flag: the payload is gzip-compressed. */
const FLAG_COMPRESSED = 0x01
/** Flag: the payload is the JSON end-stream envelope, not a protobuf message. */
const FLAG_END_STREAM = 0x02
/** Largest single frame accepted (64 MiB). */
const MAX_FRAME_BYTES = 64 << 20

/** One decoded Connect frame. */
                          
                                         
                                                                         

/**
 * Wrap one protobuf message in a Connect server-stream frame (flags = 0).
 * @param payload - raw protobuf bytes.
 * @returns the framed request body.
 */
export function encodeConnectFrame(payload            )             {
  const framed = new Uint8Array(5 + payload.length)
  const view = new DataView(framed.buffer)
  view.setUint32(1, payload.length, false)
  framed.set(payload, 5)
  return framed
}

function readUint32BE(data            , offset        )         {
  return new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, false)
}

/**
 * Pull complete frames out of a byte buffer. Incomplete trailing bytes stay in `buffer`.
 * @param buffer - accumulated response bytes; mutated to the unconsumed tail.
 * @returns every complete frame currently available.
 */
export function takeConnectFrames(buffer                       )                 {
  const frames                 = []
  let data = buffer.bytes
  for (;;) {
    if (data.length < 5) break
    const flags = data[0]          
    const length = readUint32BE(data, 1)
    if (length > MAX_FRAME_BYTES) throw new Error(`connect frame too large: ${String(length)} bytes`)
    if (data.length < 5 + length) break
    let payload = data.subarray(5, 5 + length)
    data = data.subarray(5 + length)
    if ((flags & FLAG_COMPRESSED) !== 0) payload = gunzipSync(payload)
    if ((flags & FLAG_END_STREAM) !== 0) {
      frames.push({ kind: 'end', error: endStreamError(payload) })
    } else {
      frames.push({ kind: 'message', body: payload })
    }
  }
  buffer.bytes = data
  return frames
}

function endStreamError(payload            )                                                {
  if (payload.length === 0) return undefined
  let parsed         
  try {
    parsed = JSON.parse(new TextDecoder().decode(payload))           
  } catch {
    return { code: 'unknown', message: 'malformed connect end-stream frame' }
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const error = (parsed                       ).error
  if (error === null || error === undefined || typeof error !== 'object') return undefined
  const record = error                                         
  const code = typeof record.code === 'string' ? record.code : 'unknown'
  const message = typeof record.message === 'string' ? record.message : code
  return { code, message }
}

/**
 * Map a Connect error code (or an HTTP status when the body was not JSON) onto a
 * harness failure. The mapping follows the public reverse-proxy clients:
 * invalid_argument → 400, unauthenticated → 401, permission_denied → 403,
 * not_found → 404, resource_exhausted → 429, everything else → 502.
 * @param code - Connect code, or `http_<status>` for a non-JSON error body.
 * @param message - upstream message.
 * @returns the provider-neutral failure.
 */
export function failureForConnect(code        , message        )             {
  const text = message.length > 0 ? message : code
  switch (code) {
    case 'unauthenticated':
      return { message: labeled('AUTH', text), code: 'AUTH', status: 401 }
    case 'permission_denied':
      if (/no API providers are available/i.test(text)) {
        return { message: labeled('UNKNOWN_MODEL', '反代不能直接调用 Adaptive 或 Fusion，请改选具体模型'), code: 'UNKNOWN_MODEL', status: 403 }
      }
      return { message: labeled('AUTH', text), code: 'AUTH', status: 403 }
    case 'resource_exhausted':
      return { message: labeled('RATE_LIMIT', text), code: 'RATE_LIMIT', status: 429 }
    case 'invalid_argument':
      return { message: labeled('CLIENT', text), code: 'CLIENT', status: 400 }
    case 'not_found':
      return { message: labeled('UNKNOWN_MODEL', text), code: 'UNKNOWN_MODEL', status: 404 }
    default: {
      const http = /^http_(\d+)$/.exec(code)
      const status = http !== null ? Number(http[1]) : 502
      if (status === 401 || status === 403) return { message: labeled('AUTH', text), code: 'AUTH', status }
      if (status === 429) return { message: labeled('RATE_LIMIT', text), code: 'RATE_LIMIT', status }
      if (status === 404) return { message: labeled('UNKNOWN_MODEL', text), code: 'UNKNOWN_MODEL', status }
      return { message: labeled('SERVER', text), code: 'SERVER', status }
    }
  }
}

/**
 * Parse a non-200 unary/stream HTTP body. Connect returns JSON `{code,message}`
 * for those responses.
 * @param status - HTTP status.
 * @param body - response bytes, when the caller read them.
 * @returns the harness failure.
 */
export function failureForHttp(status        , body                        )             {
  if (body !== undefined && body.length > 0) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body))                                         
      const code = typeof parsed.code === 'string' ? parsed.code : `http_${String(status)}`
      const message = typeof parsed.message === 'string' ? parsed.message : ''
      return failureForConnect(code, message.length > 0 ? message : `HTTP ${String(status)}`)
    } catch {
      // A non-JSON body falls through to the status mapping.
    }
  }
  return failureForConnect(`http_${String(status)}`, `HTTP ${String(status)}`)
}


//# sourceURL=../src/proxy/connect.ts