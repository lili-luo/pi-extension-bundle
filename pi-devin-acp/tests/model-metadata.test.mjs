/**
 * Tests for the CLI model metadata: parsing `devin models list --format json`
 * and the catalog merge that replaces the guessed 200k window with the real
 * context budget.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { DevinCatalog } from '../lib/catalog.js'
import { parseModelsList, readModelMetadata, sameMetadata } from '../lib/model-metadata.js'

const FIXTURE = JSON.stringify({
  families: [
    {
      family_label: 'SWE-2',
      slug: 'swe-2',
      variants: [
        { model_uid: 'swe-2-high', label: 'SWE-2 High', max_context_tokens: 262000, max_output_tokens: 128000, cost_tier: 'Free', is_new: false },
        { model_uid: 'swe-2-medium-lightning', label: 'SWE-2 Medium Lightning', max_context_tokens: 262144, max_output_tokens: 131072, cost_tier: 'High cost', cost_summary: '$1 / 1M Input' },
      ],
    },
    {
      family_label: 'Claude Opus',
      slug: 'claude-opus',
      variants: [
        { model_uid: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5', max_context_tokens: 1000000, max_output_tokens: 128000, cost_tier: 'High cost', description: 'Frontier reasoning model' },
      ],
    },
  ],
})

const modelOption = (values) => ({
  id: 'model',
  category: 'model',
  type: 'select',
  currentValue: values[0],
  options: values.map(value => ({ value, name: value })),
})

test('parseModelsList keys metadata by model_uid and keeps only usable facts', () => {
  const metadata = parseModelsList(FIXTURE)
  assert.equal(metadata['swe-2-high'].contextWindow, 262000)
  assert.equal(metadata['swe-2-high'].costTier, 'Free')
  assert.equal(metadata['swe-2-medium-lightning'].maxOutputTokens, 131072)
  assert.equal(metadata['claude-opus-5-5-medium'].contextWindow, 1000000)
  assert.equal(metadata['claude-opus-5-5-medium'].summary, 'Frontier reasoning model')
  assert.equal(metadata['claude-opus-5-5-medium'].isNew, undefined)
})

test('parseModelsList tolerates malformed output instead of throwing', () => {
  assert.deepEqual(parseModelsList('not json'), {})
  assert.deepEqual(parseModelsList('{"families":null}'), {})
  assert.deepEqual(parseModelsList('{"families":[{"variants":[{},null,{"model_uid":""}]}]}'), {})
  const impossible = parseModelsList('{"families":[{"variants":[{"model_uid":"x","max_context_tokens":999999999999}]}]}')
  assert.equal(impossible.x ?? undefined, undefined, 'an absurd window is dropped rather than trusted')
})

test('readModelMetadata returns undefined when the CLI fails', async () => {
  const calls = []
  const failed = await readModelMetadata('/bin/devin', async (argv) => {
    calls.push(argv)
    return { code: 1, stdout: '', stderr: 'boom' }
  })
  assert.equal(failed, undefined)
  assert.deepEqual(calls[0], ['/bin/devin', 'models', 'list', '--format', 'json'])
  assert.equal(await readModelMetadata('', async () => ({ code: 0, stdout: FIXTURE, stderr: '' })), undefined)
})

test('readModelMetadata parses a successful read', async () => {
  const metadata = await readModelMetadata('/bin/devin', async () => ({ code: 0, stdout: FIXTURE, stderr: '' }))
  assert.equal(metadata['swe-2-high'].contextWindow, 262000)
})

test('sameMetadata ignores key order but notices value changes', () => {
  assert.equal(sameMetadata({ a: { contextWindow: 1 }, b: { contextWindow: 2 } }, { b: { contextWindow: 2 }, a: { contextWindow: 1 } }), true)
  assert.equal(sameMetadata({ a: { contextWindow: 1 } }, { a: { contextWindow: 2 } }), false)
  assert.equal(sameMetadata({}, { a: {} }), false)
})

test('the catalog prefers CLI metadata over its id heuristic and persists it', () => {
  const catalog = new DevinCatalog()
  catalog.observe('a', modelOption(['swe-2-high', 'claude-opus-5-5-medium']))
  const before = catalog.list()
  assert.equal(before.find(model => model.value === 'claude-opus-5-5-medium').contextWindow, 200_000, 'the ACP-only catalog guesses')

  assert.equal(catalog.observeMetadata(parseModelsList(FIXTURE)), true)
  const after = catalog.list()
  assert.equal(after.find(model => model.value === 'claude-opus-5-5-medium').contextWindow, 1_000_000)
  assert.equal(after.find(model => model.value === 'swe-2-high').contextWindow, 262_000)
  assert.equal(after.find(model => model.value === 'claude-opus-5-5-medium').summary, 'Frontier reasoning model')
  assert.equal(catalog.observeMetadata(parseModelsList(FIXTURE)), false, 'an identical report is a no-op')

  const restored = new DevinCatalog()
  restored.restore(catalog.snapshot())
  assert.equal(restored.find('claude-opus-5-5')?.contextWindow, 1_000_000)
  assert.equal(restored.find('claude-opus-5-5')?.summary, 'Frontier reasoning model')
})

test('observeWindow learns a window only when the CLI metadata has none', () => {
  const catalog = new DevinCatalog()
  catalog.observe('a', modelOption(['swe-2-high']))
  assert.equal(catalog.find('swe-2')?.contextWindow, 200_000)
  assert.equal(catalog.observeWindow('swe-2-high', 262_000), true)
  assert.equal(catalog.find('swe-2')?.contextWindow, 262_000)
  assert.equal(catalog.observeWindow('swe-2-high', 999_999), false, 'a learned window is not overwritten by later samples')

  const authoritative = new DevinCatalog()
  authoritative.observe('a', modelOption(['claude-opus-5-5-medium']))
  authoritative.observeMetadata(parseModelsList(FIXTURE))
  assert.equal(authoritative.observeWindow('claude-opus-5-5-medium', 200_000), false, 'CLI metadata wins')
  assert.equal(authoritative.find('claude-opus-5-5')?.contextWindow, 1_000_000)
})
