/**
 * Devin plan quota read from each account's `windsurf_api_key` through the
 * `SeatManagementService/GetUserStatus` Connect endpoint the official client
 * itself calls.
 *
 * The request and response are protobuf, hand-encoded below so the plugin
 * keeps no runtime dependency. Every failure becomes an explicit
 * `unavailable` state with a stable code, so a quota problem can never reach
 * the model loop as an exception. Windows the server omits are read with
 * proto3 semantics: on a quota-billed plan a missing daily/weekly window is
 * 0% remaining (proto3 leaves zero scalars out), while a window the plan hides
 * stays absent.
 * @module pi-devin-acp/quota
 */

/** Default API server when the credential file names none. */
export const DEFAULT_QUOTA_ENDPOINT = 'https://server.codeium.com'
/** Bounded deadline for the whole quota read. */
export const QUOTA_TIMEOUT_MS = 15_000
/** Service path under the API server. */
const QUOTA_PATH = '/exa.seat_management_pb.SeatManagementService/GetUserStatus'
/** Client identity the request reports, matching the official CLI. */
const CLIENT_IDE = 'chisel'
/** Client version reported when the CLI binary has not been probed yet. */
const FALLBACK_CLIENT_VERSION = '3000.14.30821'
/** Feature set the official client asks `GetUserStatus` to resolve. */
const TEAMS_FEATURES = 'devin_playbooks'

/** Stable quota failure classes. */
                                                                        

/** Quota availability. */
                                                          

/** Billing strategy `exa.codeium_common_pb.PlanInfo` declares. */
                                                                              

/**
 * Normalized Devin plan quota snapshot.
 *
 * Every quota window is optional: `devin` plans differ (daily, weekly, both,
 * credits, ACU), and the server omits a window it does not bill. A window the
 * plan bills but reported as 0 stays 0 — proto3 encodes a zero scalar by
 * leaving the field out, so "absent while the plan bills it" means exhausted,
 * not "unknown".
 */
                                     
                  
                                                                            
                     
                   
                                                                                   
                                
                                                                                     
                                 
                                                                          
                         
                          
                                            
                                       
                                                                                        
                              
                                                                           
                       
                        
                                                                   
                                 
                            
                                                
                      
                   
                                                   
                          
                       
 

/** One quota read result. Never thrown into the model loop. */
                                   
                   
                   
                                                                 
                    
                            
                  
                 
 

/** One signed-in account the reader may query. */
                              
                   
                
                                  
 

/** One minimal binary HTTP response. */
                                
                
                              
 

/** Injected HTTP seam; the default uses the host's global fetch. */
                          
              
                                                                                   
                           

/**
 * Default HTTP seam over `globalThis.fetch` (and therefore the host's proxy
 * environment). Non-2xx bodies are not read; a 401 must classify as AUTH
 * even when the body is HTML.
 * @param url - absolute URL.
 * @param init - headers, protobuf body, and deadline signal.
 * @returns status and raw protobuf body.
 */
export const defaultFetchProto             = async (url, init) => {
  const response = await fetch(url, { method: 'POST', headers: init.headers, body: init.body            , signal: init.signal })
  if (!response.ok) return { status: response.status, body: undefined }
  return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) }
}

/** Services the quota reader uses. */
                            
                                                      
                                    
                                              
                                   
                                         
                    
                                             
                     
                                                  
                      
                                                                           
                    
                                                        
                      
                             
 

// ── Protobuf wire ────────────────────────────────────────────────────────────

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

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

function lengthField(field        , data            )           {
  return [...tagBytes(field, 2), ...varintBytes(data.length), ...data]
}

function stringField(field        , value        )           {
  return lengthField(field, textEncoder.encode(value))
}

function varintField(field        , value                 )           {
  return [...tagBytes(field, 0), ...varintBytes(value)]
}

/** One decoded field: varint, length-delimited, or fixed 32/64-bit. */
                     
               
                            
                               
 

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
 * Iterate the fields of one protobuf message. Malformed wire data throws so
 * the caller can classify the response as unavailable.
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

function fieldMap(data            )                           {
  const map = new Map                     ()
  for (const field of wireFields(data)) {
    const list = map.get(field.field)
    if (list === undefined) map.set(field.field, [field])
    else list.push(field)
  }
  return map
}

function submessage(map                          , field        )                                       {
  const bytes = map.get(field)?.[0]?.bytes
  return bytes === undefined ? undefined : fieldMap(bytes)
}

function varintValue(map                          , field        )                     {
  return map.get(field)?.[0]?.varint
}

function stringValue(map                          , field        )                     {
  const bytes = map.get(field)?.[0]?.bytes
  if (bytes === undefined) return undefined
  try {
    return textDecoder.decode(bytes)
  } catch (_invalid) {
    // A non-UTF8 field is meaningless to the caller.
    return undefined
  }
}

function doubleValue(map                          , field        )                     {
  const bytes = map.get(field)?.[0]?.bytes
  return bytes !== undefined && bytes.length === 8 ? new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true) : undefined
}

/**
 * Encode the `GetUserStatus` request exactly as the official client sends it:
 * client metadata (IDE, version, API key, locale, OS) inside field 1, then
 * the teams-features selector.
 * @param apiKey - the account's `windsurf_api_key`.
 * @param version - CLI version metadata.
 * @param platform - OS name metadata.
 * @returns the protobuf request body.
 */
export function encodeStatusRequest(apiKey        , version        , platform        )             {
  const metadata = Uint8Array.from([
    ...stringField(1, CLIENT_IDE),
    ...stringField(2, version),
    ...stringField(3, apiKey),
    ...stringField(4, 'en'),
    ...stringField(5, platform),
    ...stringField(7, version),
    ...stringField(12, CLIENT_IDE),
  ])
  return Uint8Array.from([
    ...lengthField(1, metadata),
    ...stringField(2, TEAMS_FEATURES),
    ...varintField(3, 1),
  ])
}

function isoFromUnix(seconds                    , label        )                     {
  if (seconds === undefined) return undefined
  const ms = Number(BigInt.asIntN(64, seconds)) * 1000
  if (!Number.isFinite(ms)) throw new Error(`Devin quota field ${label} is not a timestamp`)
  return new Date(ms).toISOString()
}

/** Read one int32 field with protobuf's two's-complement rules (`-1` arrives as uint64 max). */
function signedValue(map                          , field        , bits         )                     {
  const value = varintValue(map, field)
  return value === undefined ? undefined : Number(BigInt.asIntN(bits, value))
}

function percentValue(map                          , field        , label        )                     {
  const value = signedValue(map, field, 32)
  if (value === undefined) return undefined
  if (value < 0 || value > 100) throw new Error(`Devin quota field ${label} is not a percentage (${value})`)
  return value
}

function boolValue(map                          , field        )          {
  return (varintValue(map, field) ?? 0n) !== 0n
}

function billingStrategyOf(map                          )                       {
  switch (Number(varintValue(map, 35) ?? 0n)) {
    case 1: return 'credits'
    case 2: return 'quota'
    case 3: return 'acu'
    default: return 'unspecified'
  }
}

/**
 * Normalize the `GetUserStatus` protobuf body into the display structure.
 * The user status message carries a teams-features block whose fields match
 * `exa.codeium_common_pb.PlanStatus`: remaining percentages at 14/15, the
 * on-demand balance at 16, reset times at 17/18, and ACU metering at 19/20.
 * @param body - protobuf response body.
 * @returns the normalized snapshot.
 * @throws when a required field is missing or malformed.
 */
export function normalizeUserStatus(body            )                     {
  const userStatus = submessage(fieldMap(body), 1)
  if (userStatus === undefined) throw new Error('Devin quota response is missing the user status')
  const plan = submessage(userStatus, 13)
  if (plan === undefined) throw new Error('Devin quota response is missing the plan status')
  const planInfo = submessage(plan, 1)
  const planName = planInfo === undefined ? undefined : stringValue(planInfo, 2)
  if (planName === undefined || planName.length === 0) throw new Error('Devin quota response is missing the plan name')
  const billingStrategy = planInfo === undefined ? 'unspecified' : billingStrategyOf(planInfo)
  const hideDailyQuota = planInfo === undefined ? false : boolValue(planInfo, 36)
  const hideWeeklyQuota = planInfo === undefined ? false : boolValue(planInfo, 37)
  const cycleStart = isoFromUnix(varintValue(submessage(plan, 2) ?? new Map(), 1), 'the cycle start')
  const cycleEnd = isoFromUnix(varintValue(submessage(plan, 3) ?? new Map(), 1), 'the cycle end')
  const dailyResetAt = isoFromUnix(varintValue(plan, 17), 'the daily reset time')
  const weeklyResetAt = isoFromUnix(varintValue(plan, 18), 'the weekly reset time')
  // A delegated (Devin) plan bills a quota; proto3 leaves a zero scalar out,
  // so a missing window on a quota-billed plan means 0% remaining, not unknown.
  const quotaBilled = billingStrategy === 'quota'
  const dailyReported = percentValue(plan, 14, 'daily remaining')
  const weeklyReported = percentValue(plan, 15, 'weekly remaining')
  const dailyRemainingPercent = dailyReported ?? (quotaBilled && !hideDailyQuota ? 0 : undefined)
  const weeklyRemainingPercent = weeklyReported ?? (quotaBilled && !hideWeeklyQuota ? 0 : undefined)
  const consumed = doubleValue(plan, 19)
  const limit = doubleValue(plan, 20)
  const dollarsConsumed = doubleValue(plan, 21)
  const dollarsLimit = doubleValue(plan, 22)
  const availablePromptCredits = signedValue(plan, 8, 32)
  const usedPromptCredits = signedValue(plan, 6, 32)
  return {
    planName,
    hideDailyQuota,
    hideWeeklyQuota,
    billingStrategy,
    overageBalanceMicros: signedValue(plan, 16, 64) ?? 0,
    ...cycleStart !== undefined ? { cycleStart } : {},
    ...cycleEnd !== undefined ? { cycleEnd } : {},
    ...dailyRemainingPercent !== undefined ? { dailyRemainingPercent } : {},
    ...weeklyRemainingPercent !== undefined ? { weeklyRemainingPercent } : {},
    ...dailyResetAt !== undefined ? { dailyResetAt } : {},
    ...weeklyResetAt !== undefined ? { weeklyResetAt } : {},
    ...consumed !== undefined ? { acuConsumed: consumed } : {},
    ...limit !== undefined ? { acuLimit: limit } : {},
    ...dollarsConsumed !== undefined ? { dollarsConsumed } : {},
    ...dollarsLimit !== undefined ? { dollarsLimit } : {},
    ...availablePromptCredits !== undefined ? { availablePromptCredits } : {},
    ...usedPromptCredits !== undefined ? { usedPromptCredits } : {},
  }
}

/** Cached quota reader with request coalescing, keyed by account. */
export class DevinQuotaReader {
                   cached = new Map                                                  ()
                   inflight = new Map                                   ()
                   host           

  /** @param host - credential/HTTP seams and live configuration. */
  constructor(host           ) {
    this.host = host
  }

  /**
   * Pick the account a read serves: the requested one, else the first
   * signed-in target.
   * @param accountId - requested account, when given.
   * @returns the target, or undefined.
   */
          pick(accountId                    )                          {
    const targets = this.host.targets()
    return accountId === undefined ? targets[0] : targets.find(target => target.accountId === accountId)
  }

  /**
   * Last known state of one account, without triggering a fetch.
   * @param accountId - account to report; undefined resolves the default target.
   * @returns the cached status, or an explicit not-fetched state.
   */
  current(accountId         )                   {
    const updatedAt = new Date().toISOString()
    if (!this.host.enabled() || this.host.fetchProto === undefined) return { state: 'disabled', updatedAt }
    const target = this.pick(accountId)
    if (target === undefined) return { state: 'unavailable', updatedAt, code: 'AUTH', reason: 'No signed-in Devin account' }
    return this.cached.get(target.accountId)?.status
      ?? { state: 'unavailable', updatedAt, accountId: target.accountId, code: 'UNAVAILABLE', reason: 'quota has not been fetched yet' }
  }

  /**
   * Read the quota of one account, honoring the cache TTL and coalescing
   * concurrent reads.
   * @param accountId - account to read; undefined resolves the default target.
   * @param force - bypass the cache.
   * @returns the quota status; never rejects.
   */
  async read(accountId         , force = false)                            {
    const updatedAt = new Date().toISOString()
    if (!this.host.enabled() || this.host.fetchProto === undefined) return { state: 'disabled', updatedAt }
    const target = this.pick(accountId)
    if (target === undefined) return { state: 'unavailable', updatedAt, code: 'AUTH', reason: 'No signed-in Devin account' }
    const hit = this.cached.get(target.accountId)
    if (!force && hit !== undefined && Date.now() - hit.at < this.host.refreshMs()) return hit.status
    let pending = this.inflight.get(target.accountId)
    if (pending === undefined) {
      pending = this.fetch(target).then((status) => {
        this.cached.set(target.accountId, { status, at: Date.now() })
        return status
      }).finally(() => { this.inflight.delete(target.accountId) })
      this.inflight.set(target.accountId, pending)
    }
    return pending
  }

          async fetch(target             )                            {
    const fetchProto = this.host.fetchProto
    const updatedAt = new Date().toISOString()
    const timeout = AbortSignal.timeout(this.host.timeoutMs?.() ?? QUOTA_TIMEOUT_MS)
    const base = { state: 'unavailable'         , updatedAt, accountId: target.accountId }
    if (fetchProto === undefined) return { ...base, code: 'UNAVAILABLE', reason: 'quota reads are unsupported in this host' }
    try {
      const endpoint = (target.apiServerUrl ?? '').trim().replace(/\/+$/, '') || DEFAULT_QUOTA_ENDPOINT
      const response = await fetchProto(`${endpoint}${QUOTA_PATH}`, {
        headers: {
          'content-type': 'application/proto',
          'connect-protocol-version': '1',
          authorization: `Basic ${target.apiKey}-${target.apiKey}`,
        },
        body: encodeStatusRequest(target.apiKey, this.host.cliVersion() || FALLBACK_CLIENT_VERSION, this.host.platform()),
        signal: timeout,
      })
      if (response.status === 401 || response.status === 403) {
        return { ...base, code: 'AUTH', reason: `Devin rejected the account key (HTTP ${response.status})` }
      }
      if (response.status !== 200 || response.body === undefined) {
        return { ...base, code: 'TRANSPORT', reason: `Devin quota endpoint answered HTTP ${response.status}` }
      }
      try {
        return { state: 'ok', updatedAt, accountId: target.accountId, quota: normalizeUserStatus(response.body) }
      } catch (error) {
        return { ...base, code: 'UNAVAILABLE', reason: error instanceof Error ? error.message : String(error) }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return timeout.aborted
        ? { ...base, code: 'TIMEOUT', reason: `Devin quota request timed out: ${reason}` }
        : { ...base, code: 'TRANSPORT', reason }
    }
  }
}


//# sourceURL=../src/quota.ts