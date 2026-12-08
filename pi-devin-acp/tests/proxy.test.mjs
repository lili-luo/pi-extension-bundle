/**
 * Proxy-mode protocol tests: protobuf field numbers, Connect frames, history
 * image stripping, tool-schema scrubbing, and stop-reason mapping. No network.
 */
import { gzipSync } from 'node:zlib'
import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeConnectFrame, failureForConnect, failureForHttp, takeConnectFrames } from '../lib/proxy/connect.js'
import { fieldMap, finishMessage, messageField, stringField, stringValue, submessage, varintField, varintValue } from '../lib/proxy/proto.js'
import { createProxySession, encodeChatRequest, chatModelUid, modelUidFor, parseCliModelCacheTtls } from '../lib/proxy/request.js'
import { ProxyResponseAssembler, decodeChatDelta, finishForStop } from '../lib/proxy/response.js'

const text = (value) => ({ type: 'text', text: value })

test('model uid keeps the catalog value until an effort replaces the trailing level', () => {
  assert.equal(modelUidFor('claude-opus-5-5-medium', undefined), 'claude-opus-5-5-medium')
  assert.equal(modelUidFor('claude-opus-5-5-medium', 'high'), 'claude-opus-5-5-high')
  assert.equal(modelUidFor('swe-2-high', 'off'), 'swe-2-none')
  assert.equal(modelUidFor('adaptive', 'high'), 'adaptive')
  assert.equal(chatModelUid('fusion-claude-opus-5-5-medium-sidekick-swe-2-medium', undefined), 'claude-opus-5-5-medium')
  assert.equal(chatModelUid('fusion-claude-opus-5-5-medium-sidekick-swe-2-medium', 'high'), 'claude-opus-5-5-high')
})

test('GetChatMessage uses the documented field numbers and scrubs tool schema prose', async () => {
  const body = await encodeChatRequest({
    apiKey: 'key-a',
    version: '3000.16.16',
    platform: 'mac',
    modelUid: 'claude-opus-5-5-high',
    resolveImage: async () => { throw new Error('no image') },
    options: {
      provider: 'devin',
      model: 'claude-opus-5-5',
      system: 'Be brief.',
      tools: [{
        name: 'read',
        description: 'Read a file.',
        parameters: {
          type: 'object',
          description: 'do not send',
          properties: { path: { type: 'string', description: 'file path', title: 'Path' } },
        },
      }],
      messages: [
        { role: 'system', content: [text('System from history.')] },
        { role: 'user', content: [text('hello')] },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'think' },
            { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a"}' },
          ],
        },
        { role: 'tool', toolCallId: 'call-1', isError: true, content: [text('missing')] },
      ],
    },
  })
  const root = fieldMap(body)
  const meta = submessage(root, 1)
  assert.equal(stringValue(meta, 1), 'chisel')
  assert.equal(stringValue(meta, 2), '3000.16.16')
  assert.equal(stringValue(meta, 3), 'key-a')
  assert.equal(stringValue(meta, 4), 'en')
  assert.equal(stringValue(meta, 5), 'mac')
  assert.equal(stringValue(meta, 7), '3000.16.16')
  assert.equal(stringValue(meta, 12), 'chisel')
  assert.equal(stringValue(meta, 31)?.length, 732)
  const prompt = stringValue(root, 2)
  assert.match(prompt, /Be brief\./)
  assert.match(prompt, /System from history\./)
  assert.match(prompt, /`read`/)
  assert.match(prompt, /Read a file\./)
  assert.equal(Number(varintValue(root, 7)), 5)
  assert.equal(Number(varintValue(root, 20)), 1)
  assert.equal(stringValue(root, 21), 'claude-opus-5-5-high')
  assert.match(stringValue(root, 16), /^[0-9a-f-]{36}$/)
  assert.match(stringValue(root, 22), /^[0-9a-f-]{36}$/)
  const config = submessage(root, 8)
  assert.equal(Number(varintValue(config, 1)), 1)
  assert.equal(Number(varintValue(config, 2)), 128000)
  assert.equal(Number(varintValue(config, 3)), 400)
  assert.equal(Number(varintValue(config, 7)), 40)
  const tool = submessage(root, 10)
  assert.equal(stringValue(tool, 1), 'read')
  assert.equal(stringValue(tool, 2), 'read')
  const schema = JSON.parse(stringValue(tool, 3))
  assert.equal(schema.description, undefined)
  assert.equal(schema.properties.path.description, undefined)
  assert.equal(schema.properties.path.title, undefined)
  assert.equal(schema.properties.path.type, 'string')
  const prompts = (root.get(3) ?? []).map(field => fieldMap(field.bytes))
  assert.equal(prompts.length, 3)
  assert.equal(Number(varintValue(prompts[0], 2)), 1)
  assert.equal(stringValue(prompts[0], 3), 'hello')
  assert.equal(Number(varintValue(prompts[1], 2)), 2)
  assert.equal(stringValue(prompts[1], 11), 'think')
  const call = submessage(prompts[1], 6)
  assert.equal(stringValue(call, 1), 'call-1')
  assert.equal(stringValue(call, 2), 'read')
  assert.equal(stringValue(call, 3), '{"path":"a"}')
  assert.equal(Number(varintValue(prompts[2], 2)), 4)
  assert.equal(stringValue(prompts[2], 7), 'call-1')
  assert.equal(Number(varintValue(prompts[2], 9)), 1)
  assert.equal(stringValue(prompts[2], 3), 'missing')
  const trajectory = submessage(root, 15)
  assert.equal(Number(varintValue(trajectory, 3)), 4)
  assert.equal(Number(varintValue(trajectory, 4)), 14)
})

test('images ride only on the current turn and history images become a placeholder', async () => {
  const seen = []
  const body = await encodeChatRequest({
    apiKey: 'key-a',
    version: '',
    platform: 'mac',
    modelUid: 'adaptive',
    resolveImage: async (block) => {
      seen.push(block.attachment.id)
      return { data: 'data:image/png;base64,QQQ', mimeType: 'image/png' }
    },
    options: {
      provider: 'devin',
      model: 'adaptive',
      messages: [
        { role: 'user', content: [{ type: 'image', attachment: { id: 'old' } }, text('see')] },
        { role: 'assistant', content: [text('ok')] },
        { role: 'user', content: [{ type: 'image', attachment: { id: 'new' } }, text('again')] },
      ],
    },
  })
  const prompts = (fieldMap(body).get(3) ?? []).map(field => fieldMap(field.bytes))
  assert.match(stringValue(prompts[0], 3), /\[Image omitted from history\]/)
  assert.equal(prompts[0].get(10), undefined)
  assert.equal(prompts[1].get(10), undefined)
  assert.equal(stringValue(prompts[2], 3), 'again')
  assert.doesNotMatch(stringValue(prompts[2], 3), /omitted/)
  const image = submessage(prompts[2], 10)
  assert.equal(stringValue(image, 1), 'QQQ')
  assert.equal(stringValue(image, 2), 'image/png')
  assert.deepEqual(seen, ['new'])
  assert.equal(stringValue(submessage(fieldMap(body), 1), 2), '3000.16.16')
})

test('stop reasons and assembled tool-call deltas match the harness stream', () => {
  assert.equal(finishForStop(1).kind, 'max-tokens')
  assert.equal(finishForStop(3).kind, 'max-tokens')
  assert.equal(finishForStop(9).kind, 'max-tokens')
  assert.equal(finishForStop(10).kind, 'tool-calls')
  assert.equal(finishForStop(13).kind, 'error')
  assert.equal(finishForStop(0).kind, 'stop')
  const assembler = new ProxyResponseAssembler()
  const chunks = [
    ...assembler.push(decodeChatDelta(finishMessage([
      ...stringField(9, 'think'),
      ...stringField(3, 'hi'),
      ...messageField(6, (into) => { into.push(...stringField(1, 'call-1'), ...stringField(2, 'read'), ...stringField(3, '{"path":')) }),
    ]))),
    ...assembler.push(decodeChatDelta(finishMessage([
      ...messageField(6, (into) => { into.push(...stringField(1, 'call-1'), ...stringField(3, '"a"}')) }),
      ...varintField(5, 10),
      ...messageField(7, (into) => { into.push(...varintField(2, 3), ...varintField(3, 4), ...varintField(5, 1)) }),
      ...stringField(99, 'ignored'),
    ]))),
    ...assembler.finish(),
  ]
  assert.equal(chunks.find(chunk => chunk.type === 'reasoning-delta').text, 'think')
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'hi')
  const deltas = chunks.filter(chunk => chunk.type === 'tool-call-delta')
  assert.equal(deltas.map(chunk => chunk.argumentsDelta).join(''), '{"path":"a"}')
  assert.equal(deltas[0].name, 'read')
  assert.equal(deltas[0].id, 'call-1')
  const block = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').block
  assert.equal(block.arguments, '{"path":"a"}')
  assert.equal(chunks.find(chunk => chunk.type === 'usage').usage.cacheReadTokens, 1)
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
})

test('an empty proxy response finishes as an error', () => {
  const chunks = new ProxyResponseAssembler().finish()
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('Connect frames round-trip, including gzip and the end-stream error', () => {
  const payload = finishMessage(stringField(3, 'hello'))
  const buffer = { bytes: encodeConnectFrame(payload) }
  const frames = takeConnectFrames(buffer)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].kind, 'message')
  assert.equal(stringValue(fieldMap(frames[0].body), 3), 'hello')
  assert.equal(buffer.bytes.length, 0)
  const zipped = gzipSync(payload)
  const gzipFrame = Buffer.alloc(5 + zipped.length)
  gzipFrame[0] = 0x01
  gzipFrame.writeUInt32BE(zipped.length, 1)
  zipped.copy(gzipFrame, 5)
  const gzipped = takeConnectFrames({ bytes: gzipFrame })
  assert.equal(stringValue(fieldMap(gzipped[0].body), 3), 'hello')
  const errorBody = Buffer.from(JSON.stringify({ error: { code: 'resource_exhausted', message: 'slow down' } }))
  const end = Buffer.alloc(5 + errorBody.length)
  end[0] = 0x02
  end.writeUInt32BE(errorBody.length, 1)
  errorBody.copy(end, 5)
  const ended = takeConnectFrames({ bytes: end })
  assert.equal(ended[0].error.code, 'resource_exhausted')
  assert.equal(failureForConnect('unauthenticated', 'nope').code, 'AUTH')
  assert.equal(failureForConnect('permission_denied', 'nope').status, 403)
  assert.equal(failureForConnect('permission_denied', 'no API providers are available').code, 'UNKNOWN_MODEL')
  assert.equal(failureForConnect('resource_exhausted', 'slow').code, 'RATE_LIMIT')
  assert.equal(failureForConnect('invalid_argument', 'bad').status, 400)
  assert.equal(failureForConnect('not_found', 'missing').code, 'UNKNOWN_MODEL')
  assert.equal(failureForConnect('internal', 'boom').status, 502)
  assert.equal(failureForHttp(401, Buffer.from('{"code":"unauthenticated","message":"expired"}')).code, 'AUTH')
})

test('sticky proxy session preserves fingerprint, trajectoryId, cascadeId, and message ids across turns', async () => {
  const session = createProxySession()
  const baseInput = {
    apiKey: 'key-a',
    version: '3000.16.16',
    platform: 'darwin',
    modelUid: 'swe-2-1-max',
    session,
    resolveImage: async () => undefined,
  }
  const msg1 = { id: 'm-1', role: 'user', content: [text('first prompt')] }
  const msg2 = { id: 'm-2', role: 'assistant', content: [text('first reply')] }
  const msg3 = { id: 'm-3', role: 'user', content: [text('second prompt')] }
  const body1 = await encodeChatRequest({ ...baseInput, options: { provider: 'devin', model: 'swe-2-1', messages: [msg1] } })
  const body2 = await encodeChatRequest({ ...baseInput, options: { provider: 'devin', model: 'swe-2-1', messages: [msg1, msg2, msg3] } })
  const r1 = fieldMap(body1)
  const r2 = fieldMap(body2)
  assert.equal(stringValue(submessage(r1, 1), 31), session.fingerprint)
  assert.equal(stringValue(submessage(r2, 1), 31), session.fingerprint)
  assert.equal(stringValue(submessage(r1, 15), 1), session.trajectoryId)
  assert.equal(stringValue(submessage(r2, 15), 1), session.trajectoryId)
  assert.equal(stringValue(r1, 16), session.cascadeId)
  assert.equal(stringValue(r2, 16), session.cascadeId)
  assert.notEqual(stringValue(r1, 22), stringValue(r2, 22), 'executionId still rotates per call')
  const p1 = (r1.get(3) ?? []).map(f => stringValue(fieldMap(f.bytes), 1))
  const p2 = (r2.get(3) ?? []).map(f => stringValue(fieldMap(f.bytes), 1))
  assert.equal(p1[0], p2[0], 'historical message uuid stays identical across steps')
  assert.equal(p2.length, 3)
  assert.notEqual(p2[0], p2[2])
})

test('parseCliModelCacheTtls extracts ping_interval_seconds by model_uid and base slug', () => {
  const payload = finishMessage([
    ...messageField(1, (cfg) => {
      cfg.push(
        ...stringField(22, 'gpt-6-2-astra-medium'),
        ...messageField(23, (info) => { info.push(...stringField(23, 'gpt-6-2-astra')) }),
        ...messageField(35, (traits) => {
          traits.push(...messageField(1, (ka) => { ka.push(...varintField(2, 1680), ...varintField(3, 2)) }))
        }),
      )
    }),
    ...messageField(1, (cfg) => {
      cfg.push(
        ...stringField(22, 'swe-2-high'),
        ...messageField(35, (traits) => {
          traits.push(...messageField(1, (ka) => { ka.push(...varintField(3, 0)) }))
        }),
      )
    }),
  ])
  const ttls = parseCliModelCacheTtls(payload)
  assert.deepEqual(ttls, {
    'gpt-6-2-astra-medium': 1_680_000,
    'gpt-6-2-astra': 1_680_000,
  })
})
