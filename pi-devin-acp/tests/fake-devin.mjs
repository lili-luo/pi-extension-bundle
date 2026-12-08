#!/usr/bin/env node
/**
 * Fake Devin ACP agent for tests. Speaks the same JSON-RPC surface as
 * `devin acp`: initialize, authenticate (`windsurf-api-key` with
 * `_meta.api_key`), session/new, session/set_config_option, session/prompt,
 * session/close, and session/delete. Like the real agent it refuses
 * `session/new` until the host authenticated, rejects the key `bad-key`, and
 * answers prompts with a quota error when authenticated with
 * `FAKE_DEVIN_QUOTA_KEY`. Each model offers its own `thought_level` values
 * (none for `kimi-k2-6`), a model change resets the level to the model's
 * default, and an unknown model or level is refused with `Invalid params`.
 * Prompts echo the session's model and level. Every received request is
 * logged to stderr as `[fake] request <method> <params>` so tests can assert
 * what the runtime asked the agent to do.
 */
import { createInterface } from 'node:readline'

const log = (...parts) => process.stderr.write(`[fake] ${parts.join(' ')}\n`)
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })
const notify = (sessionId, update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

let sessionCount = 0
let apiKey
const modelOptions = [
  { value: 'swe-2-high', name: 'SWE-2', _meta: { 'cognition.ai/supportsImages': true } },
  { value: 'swe-2-flash-medium', name: 'SWE-2 Flash', _meta: { 'cognition.ai/supportsImages': false } },
  { value: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5', _meta: { 'cognition.ai/supportsImages': true } },
  { value: 'glm-5-2-1m', name: 'GLM-5.2 High 1M', _meta: { 'cognition.ai/supportsImages': false } },
  { value: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-medium', name: 'Fusion (Claude Opus 5.5 Medium + SWE-2 Medium)' },
  { value: 'kimi-k2-6', name: 'Kimi K2.6', _meta: { 'cognition.ai/supportsImages': true } },
]
/** Thought levels per model: offered values and the default a model change selects. */
const thoughtLevels = {
  'swe-2-high': { options: ['medium', 'high', 'max'], default: 'high' },
  'swe-2-flash-medium': { options: ['medium', 'high', 'max'], default: 'medium' },
  'claude-opus-5-5-medium': { options: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' },
  'glm-5-2-1m': { options: ['none', 'high', 'max'], default: 'high' },
  'fusion-claude-opus-5-5-medium-sidekick-swe-2-medium': { options: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' },
}
const levelNames = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' }
const configOptionsFor = (model, level) => ([
  { id: 'mode', category: 'mode', type: 'select', currentValue: 'accept-edits', options: [{ value: 'accept-edits' }, { value: 'plan' }, { value: 'ask' }] },
  { id: 'model', category: 'model', type: 'select', currentValue: model, options: modelOptions },
  ...thoughtLevels[model] === undefined ? [] : [{
    id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: level,
    options: thoughtLevels[model].options.map(value => ({ value, name: levelNames[value] })),
  }],
])

/** Model and level of each session; a new session starts on the account default. */
const sessions = new Map()
let turnCount = 0

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  const trimmed = line.trim()
  if (trimmed.length === 0) return
  let message
  try { message = JSON.parse(trimmed) } catch { return }
  const { id, method, params } = message
  if (method === undefined) return
  log(`request ${method} ${JSON.stringify(params)}`)
  switch (method) {
    case 'initialize':
      reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'devin-browser' }], agentInfo: { name: 'fake-devin', title: 'Fake Devin', version: '0.0.1' } })
      break
    case 'authenticate': {
      const key = params?._meta?.api_key
      if (params?.methodId !== 'windsurf-api-key' || typeof key !== 'string') { fail(id, -32602, 'Invalid params'); break }
      if (key === 'bad-key') { fail(id, -32603, 'Authentication failed: that API key was rejected by the Windsurf API server: Invalid token'); break }
      apiKey = key
      reply(id, {})
      break
    }
    case 'session/new': {
      if (apiKey === undefined) { fail(id, -32000, 'ACP host has not authenticated. Call the `authenticate` ACP method first.'); break }
      sessionCount += 1
      const sessionId = `fake-session-${sessionCount}`
      const state = {
        model: 'swe-2-high',
        level: thoughtLevels['swe-2-high'].default,
      }
      sessions.set(sessionId, state)
      reply(id, { sessionId, configOptions: configOptionsFor(state.model, state.level) })
      notify(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' })
      break
    }
    case 'session/set_config_option': {
      const state = sessions.get(params?.sessionId)
      if (state === undefined) { fail(id, -32602, 'Invalid params'); break }
      if (params?.configId === 'model') {
        if (!modelOptions.some(option => option.value === params?.value)) { fail(id, -32602, `Invalid params: Invalid value '${params?.value}' for config option 'model'`); break }
        state.model = params.value
        state.level = thoughtLevels[state.model]?.default
      } else if (params?.configId === 'thought_level') {
        if (thoughtLevels[state.model]?.options.includes(params?.value) !== true) { fail(id, -32602, `Invalid params: Invalid value '${params?.value}' for config option 'thought_level'`); break }
        state.level = params.value
      }
      reply(id, { configOptions: configOptionsFor(state.model, state.level) })
      break
    }
    case 'session/prompt': {
      turnCount += 1
      const sessionId = params?.sessionId
      if (process.env.FAKE_DEVIN_QUOTA_KEY !== undefined && apiKey === process.env.FAKE_DEVIN_QUOTA_KEY) {
        fail(id, -32603, 'You have run out of credits for this billing period (quota exceeded)')
        break
      }
      if (process.env.FAKE_DEVIN_MIDSTREAM_QUOTA_KEY !== undefined && apiKey === process.env.FAKE_DEVIN_MIDSTREAM_QUOTA_KEY) {
        if (process.env.FAKE_DEVIN_MIDSTREAM_TOOL_BEFORE_QUOTA === '1') {
          notify(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: `tool-quota-${turnCount}`,
            title: 'Ran bash',
            rawInput: { command: 'touch side-effect.txt' },
          })
        }
        notify(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'partial progress before quota exhaustion' } })
        notify(sessionId, {
          sessionUpdate: 'usage_update',
          used: 120,
          size: 262000,
          _meta: { 'cognition.ai/inputTokens': 100, 'cognition.ai/outputTokens': 20 },
        })
        fail(id, -32603, 'session/prompt: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage to purchase on-demand usage or turn on auto-reload.')
        break
      }
      if (process.env.FAKE_DEVIN_MIDSTREAM_SERVER_ONCE === '1' && turnCount === 1) {
        if (process.env.FAKE_DEVIN_MIDSTREAM_TOOL_BEFORE_SERVER === '1') {
          notify(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: `tool-server-${turnCount}`,
            title: 'Edited file',
            rawInput: { path: 'foo.ts' },
          })
        }
        notify(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'partial thought before transient error' } })
        fail(id, -32603, 'upstream 502 bad gateway')
        break
      }
      notify(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking about it ' } })
      const state = sessions.get(sessionId)
      notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `hello turn ${turnCount} from ${apiKey} on ${state?.model}@${state?.level ?? '-'}` } })
      notify(sessionId, { sessionUpdate: 'usage_chunk', used: 3 })
      reply(id, { stopReason: 'end_turn', usage: { inputTokens: 11, outputTokens: 22, totalTokens: 33 } })
      break
    }
    case 'session/close':
    case 'session/delete':
      reply(id, {})
      break
    default:
      reply(id, {})
  }
})
process.stdin.on('end', () => process.exit(0))
