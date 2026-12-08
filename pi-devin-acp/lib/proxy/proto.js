/**
 * Hand-rolled protobuf wire codec shared by the Devin proxy client.
 *
 * The field numbers come from the Connect messages the official client sends
 * (`GetChatMessage`, `GetCascadeModelConfigs`). Unknown fields are skipped so a
 * newer server frame still decodes. Zero and empty values are omitted on the
 * wire, matching proto3.
 * @module pi-devin-acp/proxy/proto
 */

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/** One decoded field: a varint, length-delimited bytes, or a fixed 32/64-bit value. */
                            
               
                            
                               
 

function varintBytes(value                 )           {
  const out           = []
  let rest = BigInt(value)
  for (;;) {
    const byte = Number(rest & 0x7fn)
    rest >>= 7n
    if (rest === 0n) {
      out.push(byte)
      return out
    }
    out.push(byte | 0x80)
  }
}

function tagBytes(field        , wire        )           {
  return varintBytes((field << 3) | wire)
}

/** Append a length-delimited field. */
export function lengthField(field        , data            )           {
  return [...tagBytes(field, 2), ...varintBytes(data.length), ...data]
}

/** Append a string field. An empty string is omitted. */
export function stringField(field        , value        )           {
  if (value.length === 0) return []
  return lengthField(field, textEncoder.encode(value))
}

/** Append a varint field. Zero is omitted. */
export function varintField(field        , value                 )           {
  if (value === 0 || value === 0n) return []
  return [...tagBytes(field, 0), ...varintBytes(value)]
}

/** Append a bool field. False is omitted. */
export function boolField(field        , value         )           {
  return value ? varintField(field, 1) : []
}

/** Append a little-endian float64 field. Zero is omitted. */
export function doubleField(field        , value        )           {
  if (value === 0) return []
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setFloat64(0, value, true)
  return [...tagBytes(field, 1), ...bytes]
}

/** Append a nested message. An empty message is omitted. */
export function messageField(field        , encode                          )           {
  const nested           = []
  encode(nested)
  if (nested.length === 0) return []
  return lengthField(field, Uint8Array.from(nested))
}

/** Pack encoded bytes into one message. */
export function finishMessage(bytes          )             {
  return Uint8Array.from(bytes)
}

function readVarint(data            , offset        )                   {
  let shift = 0n
  let result = 0n
  let index = offset
  for (;;) {
    if (index >= data.length || shift > 70n) throw new Error('truncated protobuf varint')
    const byte = data[index++]          
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return [result, index]
    shift += 7n
  }
}

/**
 * Iterate the fields of one protobuf message.
 * @param data - message bytes.
 * @returns decoded fields in wire order.
 */
export function wireFields(data            )              {
  const out              = []
  let index = 0
  while (index < data.length) {
    const [tag, afterTag] = readVarint(data, index)
    index = afterTag
    const field = Number(tag >> 3n)
    if (field === 0) throw new Error('invalid protobuf field 0')
    switch (Number(tag & 7n)) {
      case 0: {
        const [value, after] = readVarint(data, index)
        index = after
        out.push({ field, varint: value, bytes: undefined })
        break
      }
      case 1: {
        if (index + 8 > data.length) throw new Error('truncated protobuf fixed64')
        out.push({ field, varint: undefined, bytes: data.subarray(index, index + 8) })
        index += 8
        break
      }
      case 2: {
        const [length, after] = readVarint(data, index)
        index = after
        const end = index + Number(length)
        if (end > data.length) throw new Error('truncated protobuf field')
        out.push({ field, varint: undefined, bytes: data.subarray(index, end) })
        index = end
        break
      }
      case 5: {
        if (index + 4 > data.length) throw new Error('truncated protobuf fixed32')
        out.push({ field, varint: undefined, bytes: data.subarray(index, index + 4) })
        index += 4
        break
      }
      default:
        throw new Error('unsupported protobuf wire type')
    }
  }
  return out
}

/** Group fields by number, preserving wire order inside each group. */
export function fieldMap(data            )                           {
  const map = new Map                     ()
  for (const field of wireFields(data)) {
    const list = map.get(field.field)
    if (list === undefined) map.set(field.field, [field])
    else list.push(field)
  }
  return map
}

/** Decode a UTF-8 string field, or undefined when the field is absent. */
export function stringValue(map                          , field        )                     {
  const bytes = map.get(field)?.[0]?.bytes
  if (bytes === undefined) return undefined
  try {
    return textDecoder.decode(bytes)
  } catch {
    return undefined
  }
}

/** Read one varint field. */
export function varintValue(map                          , field        )                     {
  return map.get(field)?.[0]?.varint
}

/** Read one nested message, or undefined when the field is absent. */
export function submessage(map                          , field        )                                       {
  const bytes = map.get(field)?.[0]?.bytes
  return bytes === undefined ? undefined : fieldMap(bytes)
}


//# sourceURL=../src/proxy/proto.ts