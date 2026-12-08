/**
 * Tests for one Devin prompt turn: text/reasoning block interleaving,
 * native tool-call activity traced into the reasoning stream, and usage.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { AcpTurn } from '../lib/acp-turn.js'

const fakeProc = () => ({
  prompt: async () => ({ stopReason: 'end_turn', usage: { totalTokens: 30, inputTokens: 24, outputTokens: 6, cachedReadTokens: 20 } }),
  cancel() {},
})

async function drain(turn, prompt = []) {
  const running = turn.run(prompt)
  const chunks = []
  for await (const chunk of turn) {
    chunks.push(chunk)
    if (chunk.type === 'finish') break
  }
  await running
  return chunks
}

/** Rebuild block contents from the chunk stream. */
function blocksOf(chunks) {
  const blocks = new Map()
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') blocks.set(chunk.index, { type: chunk.blockType, text: '' })
    else if (chunk.type === 'text-delta') blocks.get(chunk.index).text += chunk.text
    else if (chunk.type === 'reasoning-delta') blocks.get(chunk.index).text += chunk.text
    else if (chunk.type === 'block-end') blocks.get(chunk.index).final = chunk.block
  }
  return [...blocks.entries()].sort((left, right) => left[0] - right[0]).map(([, block]) => block)
}

test('text and reasoning never share a block index', async () => {
  const turn = new AcpTurn(fakeProc(), 's1')
  turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } })
  const chunks = await drain(turn)
  const blocks = blocksOf(chunks)
  assert.deepEqual(blocks.map(block => block.type), ['reasoning', 'text'])
  assert.deepEqual(blocks.map(block => block.final.text), ['thinking', 'answer'])
  assert.equal(blocks[0].final.type, 'reasoning')
  assert.equal(blocks[1].final.type, 'text')
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.find(chunk => chunk.type === 'usage').usage.cacheReadTokens, 20)
})

test('a native tool call is traced once into the reasoning stream', async () => {
  const turn = new AcpTurn(fakeProc(), 's1')
  turn.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-1',
    title: 'Read file',
    kind: 'read',
    locations: [{ path: '/workspace/src/app.ts' }],
  })
  turn.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress' })
  turn.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' })
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
  const blocks = blocksOf(await drain(turn))
  const text = blocks.map(block => block.text).join('\n')
  assert.match(text, /\[devin\] Read file · \/workspace\/src\/app\.ts/)
  assert.equal(text.match(/\[devin\]/g).length, 1, 'the repeated updates do not repeat the line')
  assert.equal(blocks.at(-1).type, 'text', 'the final answer still opens a text block after the activity')
})

test('MCP tool calls are labelled with their server and tool', async () => {
  const turn = new AcpTurn(fakeProc(), 's1')
  turn.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-2',
    name: 'search',
    mcpServerName: 'exa',
    mcpToolName: 'search',
    rawInput: { query: 'acp protocol' },
  })
  const blocks = blocksOf(await drain(turn))
  assert.match(blocks[0].text, /\[devin\] mcp:exa\/search · acp protocol/)
})

test('an update without any label is ignored instead of emitting an empty line', async () => {
  const turn = new AcpTurn(fakeProc(), 's1')
  turn.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-3' })
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })
  const blocks = blocksOf(await drain(turn))
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, 'hi')
})

test('usage_update streams a mid-turn sample and the prompt result stays last', async () => {
  const turn = new AcpTurn(fakeProc(), 's1')
  turn.onUpdate({
    sessionUpdate: 'usage_update',
    used: 22679,
    size: 262000,
    _meta: { 'cognition.ai/inputTokens': 22591, 'cognition.ai/outputTokens': 88 },
  })
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
  const chunks = await drain(turn)
  const usage = chunks.filter(chunk => chunk.type === 'usage').map(chunk => chunk.usage)
  assert.equal(usage.length, 2, 'one mid-turn sample plus the terminal prompt result')
  assert.equal(usage[0].inputTokens, 22591)
  assert.equal(usage[0].outputTokens, 88)
  assert.equal(usage[1].inputTokens, 4, 'cachedReadTokens are subtracted from aggregate prompt inputTokens')
  assert.equal(usage[1].cacheReadTokens, 20)
  assert.equal(usage[1].outputTokens, 88, 'accumulated mid-turn output tokens are preserved when prompt result reports only the last call')
  assert.equal(usage[1].totalTokens, 4 + 20 + 88)
})

test('usageOf normalizes cachedRead + cachedWrite into disjoint uncached input and resolveFinalUsage can override terminal usage', async () => {
  const proc = {
    prompt: async () => ({
      stopReason: 'end_turn',
      usage: { inputTokens: 547_634, outputTokens: 9_252, cachedReadTokens: 530_115, cachedWriteTokens: 17_432 },
    }),
    cancel() {},
  }
  const turn = new AcpTurn(proc, 's1')
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
  const running = turn.run([], (wireUsage) => {
    assert.equal(wireUsage.inputTokens, 87)
    assert.equal(wireUsage.cacheReadTokens, 530_115)
    assert.equal(wireUsage.cacheWriteTokens, 17_432)
    assert.equal(wireUsage.totalTokens, 556_886)
    return { ...wireUsage, outputTokens: 160_477, totalTokens: 547_634 + 160_477 }
  })
  const chunks = []
  for await (const chunk of turn) {
    chunks.push(chunk)
    if (chunk.type === 'finish') break
  }
  await running
  const usage = chunks.find(c => c.type === 'usage').usage
  assert.equal(usage.inputTokens, 87)
  assert.equal(usage.outputTokens, 160_477)
  assert.equal(usage.totalTokens, 547_634 + 160_477)
})

test('a usage_update without token metadata is noise, not a zero sample', async () => {
  const turn = new AcpTurn(fakeProc(), 's1')
  turn.onUpdate({ sessionUpdate: 'usage_update', used: 100, size: 262000, _meta: {} })
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
  const chunks = await drain(turn)
  assert.equal(chunks.filter(chunk => chunk.type === 'usage').length, 1, 'only the prompt result reports usage')
})

test('tool traces form standalone paragraphs without leading blank lines and surface todo/shell details', async () => {
  const turn = new AcpTurn(fakeProc(), 's1')
  turn.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-todo',
    title: 'Updated todo list (4 items)',
    rawInput: {
      todos: [
        { content: '定位入口', status: 'completed' },
        { content: '执行双端定向验证', status: 'in_progress' },
      ],
    },
  })
  turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting background shell.' } })
  turn.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-shell',
    title: 'Read shell',
    rawInput: { shell_id: 'b6b925', timeout: 10000 },
  })
  turn.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-skill',
    title: 'Invoked skill',
    rawInput: { skill: 'win-dsh-sync' },
  })
  const blocks = blocksOf(await drain(turn))
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'reasoning')
  assert.ok(blocks[0].text.startsWith('[devin] Updated todo list (4 items) · 执行双端定向验证\n\n'))
  assert.ok(blocks[0].text.includes('Inspecting background shell.\n\n[devin] Read shell · b6b925\n\n[devin] Invoked skill · win-dsh-sync\n\n'))
})

test('AcpTurn.fail classifies mid-stream quota errors as QUOTA instead of SERVER', async () => {
  let rejectPrompt
  const proc = {
    prompt: () => new Promise((_, reject) => { rejectPrompt = reject }),
    cancel() {},
  }
  const turn = new AcpTurn(proc, 's1')
  turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'working...' } })
  const running = turn.run([]).catch(error => error)
  rejectPrompt(new Error('session/prompt: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage'))

  const chunks = []
  for await (const chunk of turn) {
    chunks.push(chunk)
    if (chunk.type === 'finish') break
  }
  await running

  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'QUOTA')
  assert.match(finish.reason.failure.message, /\[额度用尽\]/)
})

test('AcpTurn.hasToolActivity tracks tool_call and tool_call_update notifications', () => {
  const turn = new AcpTurn(fakeProc(), 's1')
  assert.equal(turn.hasToolActivity, false)
  turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
  assert.equal(turn.hasToolActivity, false)
  turn.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', title: 'Read file' })
  assert.equal(turn.hasToolActivity, true)
})
