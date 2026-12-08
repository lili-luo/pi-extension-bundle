/**
 * Unit tests for reading Devin CLI's local `sessions.db` telemetry, merging
 * parallel native tool intervals, clamping buffered single-call bursts, and
 * discovering historical Devin sessions by window + exact text snippet.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import {
  discoverHistoricalDevinSessions,
  mergeDevinTelemetry,
  readDevinSessionTelemetry,
  readMaxRowId,
  sessionDbPath,
} from '../lib/session-db.js'

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'devin-session-db-'))
  const dbPath = join(dir, 'sessions.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      working_directory TEXT,
      model TEXT,
      created_at INTEGER,
      last_activity_at INTEGER,
      title TEXT
    );
    CREATE TABLE message_nodes (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      node_id INTEGER,
      parent_node_id INTEGER,
      chat_message TEXT NOT NULL,
      created_at INTEGER,
      metadata TEXT
    );
  `)
  try {
    fn(db, dbPath)
  } finally {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

test('sessionDbPath resolves cli/sessions.db beside credentials.toml', () => {
  assert.equal(
    sessionDbPath('/Users/test/.local/share/devin/credentials.toml'),
    join('/Users/test/.local/share/devin', 'cli', 'sessions.db'),
  )
})

test('readDevinSessionTelemetry deduplicates request_id, clamps buffered bursts, merges overlapping tools, and supports afterRowId cursor', () => {
  withTempDb((db, dbPath) => {
    const insSession = db.prepare('INSERT INTO sessions (id, working_directory, model, created_at, last_activity_at, title) VALUES (?, ?, ?, ?, ?, ?)')
    insSession.run('sess-1', '/repo', 'claude-fable-5-2-max', 1795924292, 1795924500, 'test')

    const insNode = db.prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (?, ?, ?, ?, ?)')

    // Call 1 saved twice under same request_id (deduped) + two overlapping parallel tool calls ([1000..4000] and [2500..6000] => merged 5000ms)
    const call1Msg = JSON.stringify({
      role: 'assistant',
      content: 'checking...',
      tool_calls: [{ id: 'tc-1', name: 'exec' }, { id: 'tc-2', name: 'exec' }],
      metadata: {
        request_id: 'req-1',
        created_at: '2026-11-29T03:51:35.000Z',
        metrics: {
          input_tokens: 100,
          output_tokens: 1_000,
          cache_read_tokens: 9_900,
          cache_creation_tokens: 0,
          ttft_ms: 2_000,
          total_time_ms: 12_000, // streaming decode = 10_000ms (100 tok/s)
        },
      },
    })
    insNode.run('sess-1', 1, null, call1Msg, 1795924295)
    insNode.run('sess-1', 2, 1, call1Msg, 1795924295) // duplicate request_id
    insNode.run('sess-1', 3, 2, JSON.stringify({
      role: 'tool',
      tool_call_id: 'tc-1',
      content: 'ok1',
      metadata: { created_at: '2026-11-29T03:51:38.000Z' }, // +3000ms
    }), 1795924298)
    insNode.run('sess-1', 4, 3, JSON.stringify({
      role: 'tool',
      tool_call_id: 'tc-2',
      content: 'ok2',
      metadata: { created_at: '2026-11-29T03:51:40.000Z' }, // +5000ms overlapping
    }), 1795924300)

    const cursorAfterTurn1 = readMaxRowId(dbPath, 'sess-1')
    assert.equal(cursorAfterTurn1, 4)

    // Call 2: buffered burst (ttft=6138, total=6160 => diff=22ms for 289 tok => 13136 tok/s > 1000 => falls back to total_time_ms=6160)
    insNode.run('sess-1', 5, 4, JSON.stringify({
      role: 'assistant',
      content: 'done with unique marker phrase alpha',
      metadata: {
        request_id: 'req-2',
        created_at: '2026-11-29T03:51:48.000Z',
        metrics: {
          input_tokens: 50,
          output_tokens: 289,
          cache_read_tokens: 10_950,
          cache_creation_tokens: 200,
          cache_creation_1h_tokens: 12_000,
          ttft_ms: 6_138,
          total_time_ms: 6_160,
        },
      },
    }), 1795924308)

    const full = readDevinSessionTelemetry(dbPath, 'sess-1', 0)
    assert.ok(full)
    assert.equal(full.steps, 2)
    assert.equal(full.llmMs, 18_160)
    assert.equal(full.toolMs, 5_000)
    assert.equal(full.ttftMs, 8_138)
    assert.equal(full.ttftSteps, 2)
    assert.equal(full.decodeMs, 16_160) // 10_000 + 6_160
    assert.equal(full.decodeTokens, 1_289)
    assert.equal(full.uncachedInputTokens, 150)
    assert.equal(full.cacheReadTokens, 20_850)
    assert.equal(full.cacheWriteTokens, 200)
    assert.equal(full.outputTokens, 1_289)
    assert.equal(full.lastCallAtMs, Date.parse('2026-11-29T03:51:48.000Z'))
    assert.equal(full.cacheCreation1hTokens, 12_000)
    assert.deepEqual(full.latestPrompt, { inputTokens: 50, outputTokens: 289, cacheReadTokens: 10_950, cacheWriteTokens: 200 })

    // Incremental delta after row 4 sees only Call 2
    const delta = readDevinSessionTelemetry(dbPath, 'sess-1', cursorAfterTurn1)
    assert.ok(delta)
    assert.equal(delta.steps, 1)
    assert.equal(delta.outputTokens, 289)
    assert.equal(delta.toolMs, 0)
    assert.equal(delta.lastCallAtMs, Date.parse('2026-11-29T03:51:48.000Z'))

    const merged = mergeDevinTelemetry([full, delta])
    assert.ok(merged)
    assert.equal(merged.steps, 3)
    assert.equal(merged.outputTokens, 1_578)
    assert.equal(merged.lastCallAtMs, Date.parse('2026-11-29T03:51:48.000Z'))
    assert.equal(merged.cacheCreation1hTokens, 12_000)
  })
})

test('discoverHistoricalDevinSessions matches exact reply snippets and ignores concurrent subagent sessions', () => {
  withTempDb((db, dbPath) => {
    const insSession = db.prepare('INSERT INTO sessions (id, working_directory, model, created_at, last_activity_at, title) VALUES (?, ?, ?, ?, ?, ?)')
    insSession.run('main-devin', '/repo', 'claude-fable-5-2-max', 1795924292, 1795926270, 'main')
    insSession.run('subagent-probe', '/repo/plugins', 'gemini-4-carbon-high', 1795925000, 1795925500, 'subagent')

    const insNode = db.prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (?, ?, ?, ?, ?)')
    insNode.run('main-devin', 1, null, JSON.stringify({ role: 'assistant', content: '两个功能都在插件 dsh-ace 里，设计本身扎实。' }), 1795926269)
    insNode.run('subagent-probe', 1, null, JSON.stringify({ role: 'assistant', content: 'Independent subagent probe answer.' }), 1795925400)

    const found = discoverHistoricalDevinSessions(dbPath, [
      { startMs: 1795924292124, endMs: 1795926269290, snippet: '两个功能都在插件 dsh-ace 里' },
    ])
    assert.deepEqual(found, ['main-devin'])
  })
})
