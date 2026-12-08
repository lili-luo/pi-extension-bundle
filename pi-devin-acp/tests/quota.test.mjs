/**
 * Tests for the Devin plan-quota reader (`src/quota.ts`): the hand-rolled
 * protobuf request encoding, the `GetUserStatus` response normalization, the
 * reader's cache/coalescing/failure classification, and config bounds.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DevinQuotaReader,
  DEFAULT_QUOTA_ENDPOINT,
  encodeStatusRequest,
  normalizeUserStatus,
  wireFields,
} from '../lib/quota.js'
import { validateConfig } from '../lib/config.js'

// ── Protobuf fixture encoder ─────────────────────────────────────────────────

const enc = new TextEncoder()
const varint = (v) => {
  const out = []
  v = BigInt.asUintN(64, BigInt(v))
  for (;;) {
    const b = Number(v & 0x7fn)
    v >>= 7n
    if (v === 0n) { out.push(b); return out }
    out.push(b | 0x80)
  }
}
const tag = (f, wt) => varint((f << 3) | wt)
const lenF = (f, data) => [...tag(f, 2), ...varint(data.length), ...data]
const strF = (f, s) => lenF(f, enc.encode(s))
const varF = (f, v) => [...tag(f, 0), ...varint(v)]
const f64F = (f, v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); return [...tag(f, 1), ...b] }

/** Minimal `GetUserStatusResponse` carrying the teams-features block. */
function statusResponse({
  planName = 'Max',
  cycleStart = 1795055476,
  cycleEnd = 1797647476,
  dailyRemaining = 100,
  weeklyRemaining = 8,
  overageMicros,
  dailyReset = 1795334400,
  weeklyReset = 1795334400,
  acuConsumed,
  acuLimit,
  dollarsConsumed,
  dollarsLimit,
  billingStrategy,
  hideDaily = false,
  hideWeekly = false,
  availablePromptCredits,
  usedPromptCredits,
  omitDaily = false,
  omitWeekly = false,
} = {}) {
  const planInfo = Uint8Array.from([
    ...strF(2, planName),
    ...(billingStrategy === undefined ? [] : varF(35, billingStrategy)),
    ...(hideDaily ? varF(36, 1) : []),
    ...(hideWeekly ? varF(37, 1) : []),
  ])
  const plan = [
    ...lenF(1, planInfo),
    ...lenF(2, Uint8Array.from(varF(1, cycleStart))),
    ...lenF(3, Uint8Array.from(varF(1, cycleEnd))),
    ...(omitDaily ? [] : varF(14, dailyRemaining)),
    ...(omitWeekly ? [] : varF(15, weeklyRemaining)),
    ...(overageMicros === undefined ? [] : varF(16, overageMicros)),
    ...varF(17, dailyReset),
    ...varF(18, weeklyReset),
    ...(availablePromptCredits === undefined ? [] : varF(8, availablePromptCredits)),
    ...(usedPromptCredits === undefined ? [] : varF(6, usedPromptCredits)),
    ...(acuConsumed === undefined ? [] : f64F(19, acuConsumed)),
    ...(acuLimit === undefined ? [] : f64F(20, acuLimit)),
    ...(dollarsConsumed === undefined ? [] : f64F(21, dollarsConsumed)),
    ...(dollarsLimit === undefined ? [] : f64F(22, dollarsLimit)),
  ]
  const userStatus = [...strF(3, 'tester'), ...lenF(13, Uint8Array.from(plan))]
  return Uint8Array.from(lenF(1, Uint8Array.from(userStatus)))
}

const target = (accountId = 'a', extra = {}) => ({ accountId, apiKey: `key-${accountId}`, apiServerUrl: undefined, ...extra })

function makeReader({ targets = [target()], fetchProto, refreshMs = 120_000, enabled = true } = {}) {
  const calls = []
  const reader = new DevinQuotaReader({
    fetchProto: fetchProto === undefined
      ? async (url, init) => { calls.push({ url, init }); return { status: 200, body: statusResponse() } }
      : async (url, init) => { calls.push({ url, init }); return fetchProto(url, init) },
    targets: () => targets,
    enabled: () => enabled,
    refreshMs: () => refreshMs,
    cliVersion: () => '3000.14.30821',
    platform: () => 'darwin',
    timeoutMs: () => 50,
  })
  return { reader, calls }
}

// ── Wire codec ───────────────────────────────────────────────────────────────

test('encodeStatusRequest embeds the key inside metadata and requests teams features', () => {
  const body = encodeStatusRequest('secret-key', '3000.14.30821', 'darwin')
  const top = wireFields(body)
  const meta = wireFields(top.filter((f) => f.field === 1)[0].bytes)
  const at = (fields, n) => fields.filter((f) => f.field === n)[0]
  const str = (f) => new TextDecoder().decode(f.bytes)
  assert.equal(str(at(meta, 1)), 'chisel')
  assert.equal(str(at(meta, 2)), '3000.14.30821')
  assert.equal(str(at(meta, 3)), 'secret-key')
  assert.equal(str(at(meta, 4)), 'en')
  assert.equal(str(at(meta, 5)), 'darwin')
  assert.equal(str(at(meta, 7)), '3000.14.30821')
  assert.equal(str(at(meta, 12)), 'chisel')
  assert.equal(str(at(top, 2)), 'devin_playbooks')
  assert.equal(at(top, 3).varint, 1n)
})

test('normalizeUserStatus decodes the plan status fields', () => {
  const snapshot = normalizeUserStatus(statusResponse({ weeklyRemaining: 8, overageMicros: 2_500_000, acuConsumed: 12.5, acuLimit: 600 }))
  assert.equal(snapshot.planName, 'Max')
  assert.equal(snapshot.cycleStart, new Date(1795055476_000).toISOString())
  assert.equal(snapshot.cycleEnd, new Date(1797647476_000).toISOString())
  assert.equal(snapshot.dailyRemainingPercent, 100)
  assert.equal(snapshot.weeklyRemainingPercent, 8)
  assert.equal(snapshot.overageBalanceMicros, 2_500_000)
  assert.equal(snapshot.dailyResetAt, new Date(1795334400_000).toISOString())
  assert.equal(snapshot.weeklyResetAt, new Date(1795334400_000).toISOString())
  assert.equal(snapshot.acuConsumed, 12.5)
  assert.equal(snapshot.acuLimit, 600)
  assert.equal(snapshot.billingStrategy, 'unspecified')
})

test('normalizeUserStatus treats a missing window on a quota plan as zero remaining', () => {
  // The live Max plan: quota billing, daily hidden, weekly billed but encoded as
  // the proto3 zero default (field 15 absent), a negative on-demand balance, and
  // a weekly reset that shares the daily boundary.
  const snapshot = normalizeUserStatus(statusResponse({ billingStrategy: 2, hideDaily: true, omitWeekly: true, overageMicros: -450798 }))
  assert.equal(snapshot.billingStrategy, 'quota')
  assert.equal(snapshot.hideDailyQuota, true)
  assert.equal(snapshot.hideWeeklyQuota, false)
  assert.equal(snapshot.dailyRemainingPercent, 100, 'the reported daily window still decodes')
  assert.equal(snapshot.weeklyRemainingPercent, 0, 'absent on a billed window is exhausted, not unknown')
  assert.equal(snapshot.overageBalanceMicros, -450798, 'a negative int64 keeps its sign')
  assert.equal(snapshot.weeklyResetAt, new Date(1795334400_000).toISOString())
})

test('normalizeUserStatus omits a hidden window instead of inventing a percentage', () => {
  const snapshot = normalizeUserStatus(statusResponse({ billingStrategy: 2, hideDaily: true, hideWeekly: true, omitDaily: true, omitWeekly: true }))
  assert.equal(snapshot.dailyRemainingPercent, undefined)
  assert.equal(snapshot.weeklyRemainingPercent, undefined)
})

test('normalizeUserStatus reads credits, dollars, and unlimited prompt credits', () => {
  const snapshot = normalizeUserStatus(statusResponse({
    billingStrategy: 1,
    omitDaily: true,
    omitWeekly: true,
    availablePromptCredits: -1,
    usedPromptCredits: 12,
    dollarsConsumed: 3.5,
    dollarsLimit: 10,
  }))
  assert.equal(snapshot.billingStrategy, 'credits')
  assert.equal(snapshot.availablePromptCredits, -1)
  assert.equal(snapshot.usedPromptCredits, 12)
  assert.equal(snapshot.dollarsConsumed, 3.5)
  assert.equal(snapshot.dollarsLimit, 10)
  assert.equal(snapshot.dailyRemainingPercent, undefined)
  assert.equal(snapshot.weeklyRemainingPercent, undefined)
})

test('normalizeUserStatus defaults the on-demand balance and omits ACU when absent', () => {
  const snapshot = normalizeUserStatus(statusResponse())
  assert.equal(snapshot.overageBalanceMicros, 0)
  assert.equal(snapshot.acuConsumed, undefined)
  assert.equal(snapshot.acuLimit, undefined)
})

test('normalizeUserStatus rejects bodies without the plan status', () => {
  assert.throws(() => normalizeUserStatus(Uint8Array.from(strF(2, 'x'))), /user status/)
  const withoutPlan = Uint8Array.from(lenF(1, Uint8Array.from(strF(3, 'tester'))))
  assert.throws(() => normalizeUserStatus(withoutPlan), /plan status/)
  assert.throws(() => normalizeUserStatus(new Uint8Array([0x0b])), /unsupported protobuf wire type|truncated/)
})

// ── Reader behavior ──────────────────────────────────────────────────────────

test('reader reports disabled without a fetch seam or when configured off', async () => {
  const off = makeReader({ enabled: false })
  assert.equal(off.reader.current().state, 'disabled')
  assert.equal((await off.reader.read()).state, 'disabled')
  const reader = new DevinQuotaReader({
    fetchProto: undefined, targets: () => [target()], enabled: () => true,
    refreshMs: () => 60_000, cliVersion: () => 'x', platform: () => 'darwin',
  })
  assert.equal(reader.current().state, 'disabled')
  assert.equal((await reader.read()).state, 'disabled')
})

test('reader without a signed-in account reports AUTH', async () => {
  const { reader } = makeReader({ targets: [] })
  const status = await reader.read()
  assert.equal(status.state, 'unavailable')
  assert.equal(status.code, 'AUTH')
})

test('reader posts the duplicated-key Basic auth and normalizes the response', async () => {
  const { reader, calls } = makeReader()
  const status = await reader.read()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${DEFAULT_QUOTA_ENDPOINT}/exa.seat_management_pb.SeatManagementService/GetUserStatus`)
  assert.equal(calls[0].init.headers.authorization, 'Basic key-a-key-a')
  assert.equal(calls[0].init.headers['connect-protocol-version'], '1')
  assert.equal(status.state, 'ok')
  assert.equal(status.accountId, 'a')
  assert.equal(status.quota.planName, 'Max')
  assert.equal(status.quota.weeklyRemainingPercent, 8)
})

test('reader honors the cache TTL and refetches when forced', async () => {
  const { reader, calls } = makeReader()
  await reader.read()
  await reader.read()
  assert.equal(calls.length, 1)
  await reader.read('a', true)
  assert.equal(calls.length, 2)
})

test('reader reads the requested account with its own credential', async () => {
  const { reader, calls } = makeReader({ targets: [target('a'), target('b', { apiServerUrl: 'https://example.test/' })] })
  const status = await reader.read('b')
  assert.equal(status.state, 'ok')
  assert.equal(status.accountId, 'b')
  assert.equal(calls[0].url, `https://example.test/exa.seat_management_pb.SeatManagementService/GetUserStatus`)
  assert.equal(calls[0].init.headers.authorization, 'Basic key-b-key-b')
  assert.equal(reader.current('b').state, 'ok')
  assert.equal(reader.current('a').code, 'UNAVAILABLE')
})

test('reader classifies auth, transport, and malformed failures', async () => {
  const auth = makeReader({ fetchProto: async () => ({ status: 401, body: undefined }) })
  assert.equal((await auth.reader.read()).code, 'AUTH')
  const busy = makeReader({ fetchProto: async () => ({ status: 503, body: undefined }) })
  const transport = await busy.reader.read()
  assert.equal(transport.code, 'TRANSPORT')
  assert.match(transport.reason, /503/)
  const broken = makeReader({ fetchProto: async () => ({ status: 200, body: Uint8Array.from(strF(9, 'junk')) }) })
  assert.equal((await broken.reader.read()).code, 'UNAVAILABLE')
  const slow = makeReader({ fetchProto: async (_url, init) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))) })
  assert.equal((await slow.reader.read()).code, 'TIMEOUT')
})

test('reader coalesces concurrent reads of one account', async () => {
  let resolveFetch
  const gate = new Promise((resolve) => { resolveFetch = resolve })
  const { reader, calls } = makeReader({ fetchProto: async () => { await gate; return { status: 200, body: statusResponse() } } })
  const pending = Promise.all([reader.read(), reader.read()])
  resolveFetch()
  const [first, second] = await pending
  assert.equal(calls.length, 1)
  assert.equal(first.state, 'ok')
  assert.equal(second.state, 'ok')
})

// ── Config validation ────────────────────────────────────────────────────────

test('validateConfig clamps quotaRefreshMs within [5_000, 86_400_000]', () => {
  assert.equal(validateConfig({ quotaRefreshMs: 30_000 }).quotaRefreshMs, 30_000)
  assert.equal(validateConfig({ quotaRefreshMs: 1_000 }).quotaRefreshMs, 5_000)
  assert.equal(validateConfig({ quotaRefreshMs: 86_400_001 }).quotaRefreshMs, 86_400_000)
})
