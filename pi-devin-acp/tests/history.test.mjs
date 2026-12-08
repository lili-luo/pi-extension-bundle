/**
 * Tests for the rebuilt-session history block: a rebuilt ACP session is the
 * only path that carries earlier context, so it must use a real budget instead
 * of one short caption per message.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { piHistoryBlock, extractDshPolicy } from '../lib/history.js'

const message = (role, text, extra = {}) => ({ role, content: [{ type: 'text', text }], ...extra })

test('a normal history is replayed verbatim in order', () => {
  const block = piHistoryBlock([message('user', 'first'), message('assistant', 'second')])
  assert.match(block, /^<pi_history>\n\[user\] first\n\[assistant\] second\n<\/pi_history>/)
})

test('a long message keeps a real excerpt instead of a two-thousand-character caption', () => {
  const body = 'x'.repeat(30_000)
  const block = piHistoryBlock([message('tool', body)])
  assert.ok(block.length > 20_000, 'most of a long tool result survives')
  assert.ok(block.length < 26_000, 'the message is still bounded')
  assert.match(block, /…\(truncated\)/)
})

test('older messages drop first when the whole history exceeds the budget', () => {
  const messages = []
  for (let index = 0; index < 40; index += 1) messages.push(message('user', `turn ${index} ${'y'.repeat(5_000)}`))
  const block = piHistoryBlock(messages)
  assert.ok(block.length <= 161_000, 'the block stays inside the replay budget')
  assert.match(block, /earlier history omitted/, 'a marker explains the gap')
  assert.match(block, /turn 39/, 'the newest message survives')
  assert.doesNotMatch(block, /turn 0 /, 'the oldest message is the one dropped')
})

test('every message is bounded before the total budget is applied', () => {
  const block = piHistoryBlock([message('user', 'a'.repeat(1_000_000))])
  assert.ok(block.length < 26_000)
  assert.match(block, /…\(truncated\)/)
})

test('an empty history renders nothing', () => {
  assert.equal(piHistoryBlock([]), '')
  assert.equal(piHistoryBlock([message('user', '')]), '')
})

const systemMessage = (text) => ({ role: 'system', content: [{ type: 'text', text }] })

test('extractDshPolicy reads the sandbox and approval knobs from runtime context', () => {
  assert.deepEqual(
    extractDshPolicy([systemMessage('Current DSH file policy: workspace-write. Any available operation ...')]),
    { sandboxMode: 'workspace-write' },
  )
  assert.deepEqual(
    extractDshPolicy([systemMessage('Current DSH file policy: danger-full-access. ... Approval prompts are disabled in this session: actions that require approval are rejected automatically.')]),
    { sandboxMode: 'danger-full-access', approval: 'never' },
  )
})

test('extractDshPolicy lets the newest snapshot win and ignores plain requests', () => {
  const policy = extractDshPolicy([
    systemMessage('Current DSH file policy: read-only. ... Approval prompts are enabled in this session.'),
    { role: 'user', content: [{ type: 'text', text: 'now switch' }] },
    systemMessage('Current DSH file policy: danger-full-access. ... Approval prompts are disabled in this session.'),
  ])
  assert.deepEqual(policy, { sandboxMode: 'danger-full-access', approval: 'never' })
  assert.deepEqual(extractDshPolicy([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]), {})
})
