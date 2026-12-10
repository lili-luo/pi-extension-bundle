/**
 * Read-only DuMate desktop login, gateway token exchange, and daily check-in.
 *
 * The desktop client stores cookies as AES-256-GCM `[12B iv][16B tag][ciphertext]`
 * under `qianfan-desktop-app`. This module never writes those files.
 * @module pi-dumate/auth
 */

import { createDecipheriv, createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readSavedSession } from './config.ts'

/** User agent the DuMate gateway expects from the desktop client. */
export const DUMATE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/1.0.92 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36'

/** Default chat-completions endpoint used by the desktop client. */
export const DEFAULT_GATEWAY_URL = 'https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions'

const CONSOLE_HOSTS = ['https://console.bce.baidu.com', 'https://www.dumate.cn']
const SKIP_DOMAINS = new Set([
  '.hm.baidu.com',
  'hao123.com',
  '.hao123.com',
  'yoojia.com',
  '.yoojia.com',
  'xlab.baidu.com',
])
const MAX_AUTH_BYTES = 2 * 1024 * 1024
const TOKEN_TTL_FALLBACK_MS = 50 * 60 * 1000
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000

/** One cookie from the desktop store or a pasted header. */
export interface DumateCookie {
  name: string
  value: string
  domain?: string
}

/** Credentials that can be exchanged for a gateway bearer token. */
export interface DumateCredentials {
  ok: true
  source: 'desktop' | 'manual' | 'browser'
  fromEnv?: boolean
  cookies: DumateCookie[]
  accountId: string
  accountName: string
}

/** Why credentials could not be loaded. The message never includes cookie bytes. */
export interface DumateCredentialFailure {
  ok: false
  error: string
}

interface TokenCacheEntry {
  token: string
  expiresAt: number
}

interface DesktopCacheEntry {
  key: string
  mtimeMs: number
  result: DumateCredentials | DumateCredentialFailure
}

let desktopCache: DesktopCacheEntry | undefined
const tokenCache = new Map<string, TokenCacheEntry>()
const tokenPending = new Map<string, Promise<GatewayToken>>()

/** Credential inputs. Saved sessions are read from Pi storage via `sessionPath`. */
export interface DumateAuthOptions {
  userDataDir?: string
  manualCookie?: string
  sessionPath?: string
}

/** A short-lived bearer token for the chat gateway. */
export interface GatewayToken {
  token: string
  expiresAt: number
  accountName: string
  source: 'desktop' | 'manual' | 'browser'
}

/**
 * Resolve the desktop user-data directory.
 * @param overrideDir - explicit directory from plugin config.
 * @returns absolute directory path.
 */
export function desktopUserDataDir(overrideDir?: string): string {
  const manual = overrideDir?.trim() ?? ''
  if (manual.length > 0) return manual
  const fromEnv = process.env.DUMATE_USER_DATA_DIR?.trim() ?? ''
  if (fromEnv.length > 0) return fromEnv
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'qianfan-desktop-app')
  }
  if (process.platform === 'linux') {
    const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
    return join(base, 'qianfan-desktop-app')
  }
  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  return join(appData, 'qianfan-desktop-app')
}

/**
 * Parse a `Cookie` header into name/value pairs.
 * @param raw - header value.
 * @returns cookies scoped to `.baidu.com`.
 */
export function parseCookieString(raw: string): DumateCookie[] {
  const out: DumateCookie[] = []
  const cleaned = String(raw).trim().replace(/^cookie\s*:\s*/i, '')
  for (const part of cleaned.split(/;\s*/)) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    let value = part.slice(idx + 1).trim()
    if (name.length === 0) continue
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1)
    out.push({ name, value, domain: '.baidu.com' })
  }
  return out
}

function domainMatches(cookieDomain: string | undefined, hostname: string | undefined): boolean {
  if (!hostname || !cookieDomain) return true
  const normalized = cookieDomain.startsWith('.') ? cookieDomain.slice(1) : cookieDomain
  return hostname === normalized || hostname.endsWith(`.${normalized}`)
}

/**
 * Build a Cookie header for one host, dropping analytics domains.
 * @param cookies - stored cookies.
 * @param hostname - request host used for domain filtering.
 * @returns header value, or an empty string when nothing matches.
 */
export function buildCookieHeader(cookies: readonly DumateCookie[], hostname?: string): string {
  const parts: string[] = []
  for (const cookie of cookies) {
    if (cookie.name.length === 0) continue
    const domain = cookie.domain ?? ''
    if (domain.length > 0 && SKIP_DOMAINS.has(domain.toLowerCase())) continue
    if (hostname !== undefined && !domainMatches(domain, hostname)) continue
    let value = cookie.value.replace(/^["']+|["']+$/g, '')
    if (/[:|;=\s]/.test(value)) value = `"${value}"`
    parts.push(`${cookie.name}=${value}`)
  }
  return parts.join('; ')
}

/**
 * Read the console CSRF value stored in `bce-user-info`.
 * @param cookies - stored cookies.
 * @param hostname - host the request is about to call.
 * @returns token, or an empty string.
 */
export function extractCsrfToken(cookies: readonly DumateCookie[], hostname = 'console.bce.baidu.com'): string {
  const hit = cookies.find(cookie => cookie.name === 'bce-user-info' && domainMatches(cookie.domain, hostname))
  return hit ? hit.value.replace(/^["']+|["']+$/g, '') : ''
}

/**
 * Decrypt the desktop `auth.json` cookie blob.
 * @param key - 32-byte `.cookie-key`.
 * @param encoded - base64 payload: iv, tag, ciphertext.
 * @returns parsed cookie JSON.
 */
export function decryptCookiePayload(key: Buffer, encoded: string): unknown {
  if (key.length !== 32) throw new Error('.cookie-key 不是 32 字节')
  const raw = Buffer.from(encoded, 'base64')
  if (raw.length < 29) throw new Error('百度搭子 cookies 密文长度不足')
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
  decipher.setAuthTag(raw.subarray(12, 28))
  const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
  return JSON.parse(plain) as unknown
}

function asCookies(value: unknown): DumateCookie[] | undefined {
  if (!Array.isArray(value)) return undefined
  const cookies: DumateCookie[] = []
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (typeof record.name !== 'string' || typeof record.value !== 'string') continue
    const cookie: DumateCookie = { name: record.name, value: record.value }
    if (typeof record.domain === 'string' && record.domain.length > 0) cookie.domain = record.domain
    cookies.push(cookie)
  }
  return cookies.length > 0 ? cookies : undefined
}

function hasSessionCookie(cookies: readonly DumateCookie[]): boolean {
  return cookies.some(cookie => /session|bduss/i.test(cookie.name))
}

function cookieHash(cookies: readonly DumateCookie[]): string {
  const canonical = buildCookieHeader(cookies, 'console.bce.baidu.com') || buildCookieHeader(cookies)
  return createHash('sha256').update(canonical).digest('hex').slice(0, 24)
}

/**
 * Load cookies from the desktop login file or a pasted header.
 * @param options - directory override and optional manual cookie.
 * @returns credentials, or a failure that does not echo the cookie.
 */
export function loadDumateCredentials(options: DumateAuthOptions = {}): DumateCredentials | DumateCredentialFailure {
  const fromConfig = options.manualCookie?.trim() ?? ''
  const fromEnv = process.env.DUMATE_COOKIE?.trim() ?? ''
  const manual = fromConfig || fromEnv
  if (manual.length > 0) {
    const cookies = parseCookieString(manual)
    if (cookies.length < 2 || !hasSessionCookie(cookies)) {
      return { ok: false, error: '手动 Cookie 无效：至少需要两个键值，并包含登录会话（例如 bce-sessionid）' }
    }
    const isEnv = fromConfig.length === 0 && fromEnv.length > 0
    return {
      ok: true,
      source: 'manual',
      ...(isEnv ? { fromEnv: true } : {}),
      cookies,
      accountId: 'manual',
      accountName: isEnv ? '环境变量 Cookie' : '手动 Cookie',
    }
  }

  const saved = readSavedSession(options.sessionPath)
  if (saved !== undefined) {
    const cookies = parseCookieString(saved.cookie)
    if (cookies.length >= 2 && hasSessionCookie(cookies)) {
      return {
        ok: true,
        source: 'browser',
        cookies,
        accountId: 'browser',
        accountName: saved.accountName,
      }
    }
  }

  const dir = desktopUserDataDir(options.userDataDir)
  const authPath = join(dir, 'auth.json')
  let mtimeMs = 0
  try {
    const st = statSync(authPath)
    if (!st.isFile() || st.size <= 0 || st.size > MAX_AUTH_BYTES) {
      return { ok: false, error: `百度搭子 auth.json 大小异常（${st.size} 字节）` }
    }
    mtimeMs = st.mtimeMs
  } catch {
    return {
      ok: false,
      error: '还没有百度账号登录态。使用 /dumate login 打开浏览器登录，或用 /dumate cookie 粘贴 Cookie。也可以设置环境变量 DUMATE_COOKIE',
    }
  }

  if (desktopCache !== undefined && desktopCache.key === dir && desktopCache.mtimeMs === mtimeMs) {
    return desktopCache.result
  }

  let result: DumateCredentials | DumateCredentialFailure
  try {
    const auth = JSON.parse(readFileSync(authPath, 'utf8')) as {
      cookies?: unknown
      activeProfileId?: string
      accountProfiles?: { profileId?: string; bceAccountId?: string; displayName?: string }[]
    }
    const key = readFileSync(join(dir, '.cookie-key'))
    if (typeof auth.cookies !== 'string' || auth.cookies.length === 0) {
      result = { ok: false, error: 'auth.json 缺少加密 cookies，请先在百度搭子桌面端登录' }
    } else {
      let parsed: unknown
      try {
        parsed = decryptCookiePayload(key, auth.cookies)
      } catch {
        parsed = auth.cookies.trim().startsWith('[') ? JSON.parse(auth.cookies) as unknown : undefined
      }
      const cookies = asCookies(parsed)
      if (cookies === undefined) {
        result = { ok: false, error: '解密百度搭子 cookies 失败，请重新登录桌面端' }
      } else {
        const profiles = Array.isArray(auth.accountProfiles) ? auth.accountProfiles : []
        const active = profiles.find(profile => profile.profileId !== undefined && profile.profileId === auth.activeProfileId) ?? profiles[0]
        result = {
          ok: true,
          source: 'desktop',
          cookies,
          accountId: String(active?.bceAccountId ?? ''),
          accountName: String(active?.displayName || 'DuMate Desktop'),
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    result = { ok: false, error: `读取百度搭子登录态失败：${message}` }
  }

  desktopCache = { key: dir, mtimeMs, result }
  return result
}

interface ConsoleFailure extends Error {
  status?: number
}

function statusError(message: string, status: number): ConsoleFailure {
  const error = new Error(message) as ConsoleFailure
  error.status = status
  return error
}

async function consoleRequest(path: string, method: 'GET' | 'POST', cookies: readonly DumateCookie[], body?: unknown): Promise<unknown> {
  let lastError: Error | undefined
  for (const base of CONSOLE_HOSTS) {
    const hostname = new URL(base).hostname
    const cookieHeader = buildCookieHeader(cookies, hostname)
    if (cookieHeader.length === 0) {
      lastError = new Error(`百度搭子控制台 ${hostname} 缺少匹配域名的 Cookie`)
      continue
    }
    const headers: Record<string, string> = {
      cookie: cookieHeader,
      'user-agent': DUMATE_UA,
      accept: 'application/json',
      referer: `${base}/`,
    }
    if (method !== 'GET') {
      headers['content-type'] = 'application/json'
      headers['x-requested-with'] = 'XMLHttpRequest'
      headers.origin = base
      const csrf = extractCsrfToken(cookies, hostname)
      if (csrf.length > 0) headers.csrftoken = csrf
    }
    try {
      const response = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      })
      if (response.status >= 300 && response.status < 400) {
        throw statusError('百度搭子登录态已过期，请重新执行 /dumate login，或用 /dumate cookie 更新', 401)
      }
      const text = await response.text()
      if (response.status === 401 || /login|\u767b\u5f55/i.test(text.slice(0, 400)) && text.trim().startsWith('<')) {
        throw statusError('百度搭子登录态已过期，请重新执行 /dumate login，或用 /dumate cookie 更新', 401)
      }
      let payload: unknown = null
      try { payload = JSON.parse(text) as unknown } catch { payload = null }
      if (response.status >= 500 || payload === null) {
        lastError = new Error(`百度搭子控制台 ${hostname} HTTP ${response.status}`)
        continue
      }
      if (!response.ok) {
        const record = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : {}
        const message = typeof record.message === 'string' ? record.message : `百度搭子控制台 HTTP ${response.status}`
        throw statusError(message, response.status)
      }
      return payload
    } catch (error) {
      const failure = error as ConsoleFailure
      if (failure.status === 401) throw failure
      lastError = failure instanceof Error ? failure : new Error(String(error))
    }
  }
  throw lastError ?? new Error('百度搭子控制台不可达')
}

function pickToken(payload: unknown): { token: string; expiredAt?: string } {
  const records = [payload]
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    records.push(record.result, record.data)
  }
  for (const candidate of records) {
    if (candidate === null || typeof candidate !== 'object') continue
    const record = candidate as Record<string, unknown>
    if (typeof record.token === 'string' && record.token.trim().length > 0) {
      const expiredAt = typeof record.expired_at === 'string' ? record.expired_at : undefined
      return expiredAt === undefined ? { token: record.token.trim() } : { token: record.token.trim(), expiredAt }
    }
  }
  return { token: '' }
}

/** Drop cached gateway tokens after a 401 or a credential change. */
export function invalidateGatewayToken(): void {
  tokenCache.clear()
  desktopCache = undefined
}

function pickNickname(payload: unknown): string {
  const records = [payload]
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    records.push(record.result, record.data, record.user)
  }
  for (const candidate of records) {
    if (candidate === null || typeof candidate !== 'object') continue
    const record = candidate as Record<string, unknown>
    for (const key of ['nickname', 'displayName', 'userName', 'name']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    }
  }
  return ''
}

/**
 * Read a display name for the loaded account.
 * @param options - the same credential source used for chat.
 * @returns a nickname safe to show. Falls back to a generic label.
 */
export async function fetchAccountLabel(options: DumateAuthOptions = {}): Promise<string> {
  const creds = loadDumateCredentials(options)
  if (!creds.ok) return '百度账号'
  try {
    const name = pickNickname(await consoleRequest('/api/dumate/user/info', 'GET', creds.cookies))
    if (name.length > 0) return name
  } catch { /* the session is already verified; the label is optional */ }
  return creds.accountName
}

/**
 * Exchange the local login for a gateway bearer token.
 * @param options - credential source, plus `force` to ignore the cache.
 * @returns token metadata. The token itself is not logged by callers.
 */
export async function fetchGatewayToken(options: DumateAuthOptions & {
  force?: boolean
} = {}): Promise<GatewayToken> {
  const creds = loadDumateCredentials(options)
  if (!creds.ok) throw statusError(creds.error, 401)
  const key = cookieHash(creds.cookies)
  const cached = tokenCache.get(key)
  if (options.force !== true && cached !== undefined && cached.expiresAt - TOKEN_REFRESH_SKEW_MS > Date.now()) {
    return { token: cached.token, expiresAt: cached.expiresAt, accountName: creds.accountName, source: creds.source }
  }
  if (options.force !== true) {
    const pending = tokenPending.get(key)
    if (pending !== undefined) return pending
  }

  const job = (async () => {
    const payload = await consoleRequest('/api/dumate/app/token/get', 'GET', creds.cookies)
    const picked = pickToken(payload)
    if (picked.token.length === 0) throw new Error('百度搭子未返回网关 token')
    const parsedExp = picked.expiredAt === undefined ? Number.NaN : Date.parse(picked.expiredAt)
    if (Number.isFinite(parsedExp) && parsedExp <= Date.now()) {
      throw statusError('百度搭子返回的网关 token 已过期，请重新登录', 401)
    }
    const expiresAt = Number.isFinite(parsedExp)
      ? parsedExp
      : Date.now() + TOKEN_TTL_FALLBACK_MS
    tokenCache.set(key, { token: picked.token, expiresAt })
    return { token: picked.token, expiresAt, accountName: creds.accountName, source: creds.source }
  })().finally(() => { tokenPending.delete(key) })

  tokenPending.set(key, job)
  return job
}

/** Outcome of one daily check-in attempt. */
export interface CheckinResult {
  ok: boolean
  message: string
  hasIssued?: boolean
  totalTimes?: number
}

/** Read-only daily login bonus info returned by DuMate console. */
export interface DailyBonusInfo {
  hasIssued: boolean
  totalTimes?: number
}

/** Account points balance snapshot returned by DuMate console (optional). */
export interface DumatePointsInfo {
  available?: number
  total?: number
  used?: number
  throttled?: boolean
  soonestExpireAt?: string
}

/** Cached gateway token validity metadata (never contains token bytes). */
export interface CachedTokenInfo {
  valid: boolean
  expiresAt?: number
}

function candidateRecords(payload: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const queue: unknown[] = [payload]
  const seen = new Set<unknown>()
  while (queue.length > 0) {
    const item = queue.shift()
    if (item === null || item === undefined || typeof item !== 'object' || Array.isArray(item) || seen.has(item)) continue
    seen.add(item)
    const rec = item as Record<string, unknown>
    out.push(rec)
    for (const key of ['result', 'data', 'overview', 'quota', 'points', 'account']) {
      if (rec[key] !== undefined && rec[key] !== null && typeof rec[key] === 'object') {
        queue.push(rec[key])
      }
    }
  }
  return out
}

function pickFiniteNumber(records: readonly Record<string, unknown>[], keys: readonly string[]): number | undefined {
  for (const rec of records) {
    for (const key of keys) {
      const raw = rec[key]
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
      if (typeof raw === 'string' && raw.trim().length > 0) {
        const parsed = Number(raw.trim())
        if (Number.isFinite(parsed)) return parsed
      }
    }
  }
  return undefined
}

function parseBonusInfo(payload: unknown): DailyBonusInfo | undefined {
  const records = candidateRecords(payload)
  for (const rec of records) {
    if (typeof rec.hasIssued === 'boolean') {
      const times = pickFiniteNumber([rec], ['totalTimes', 'total_times', 'continuousDays', 'days'])
      return times !== undefined
        ? { hasIssued: rec.hasIssued, totalTimes: Math.max(0, Math.floor(times)) }
        : { hasIssued: rec.hasIssued }
    }
  }
  return undefined
}

/**
 * Inspect whether a valid gateway token is currently cached for the active credentials.
 * @param options - credential options.
 * @returns validity and expiry timestamp, never the token itself.
 */
export function cachedTokenInfo(options: DumateAuthOptions = {}): CachedTokenInfo {
  const creds = loadDumateCredentials(options)
  if (!creds.ok) return { valid: false }
  const cached = tokenCache.get(cookieHash(creds.cookies))
  if (cached !== undefined && cached.expiresAt - TOKEN_REFRESH_SKEW_MS > Date.now()) {
    return { valid: true, expiresAt: cached.expiresAt }
  }
  return { valid: false }
}

/**
 * Inspect whether the DuMate desktop user-data directory has an `auth.json` file.
 * @param overrideDir - explicit directory from plugin config.
 * @returns resolved path and whether `auth.json` exists.
 */
export function inspectDesktopPresence(overrideDir?: string): { dir: string; hasAuthFile: boolean } {
  const dir = desktopUserDataDir(overrideDir)
  try {
    const st = statSync(join(dir, 'auth.json'))
    return { dir, hasAuthFile: st.isFile() && st.size > 0 }
  } catch {
    return { dir, hasAuthFile: false }
  }
}

/**
 * Query today's login bonus status without claiming it.
 * @param options - credential source.
 * @returns parsed bonus status, or undefined when unavailable.
 */
export async function fetchDailyBonusInfo(options: DumateAuthOptions = {}): Promise<DailyBonusInfo | undefined> {
  const creds = loadDumateCredentials(options)
  if (!creds.ok) return undefined
  try {
    const payload = await consoleRequest('/api/dumate/points/loginBonusInfo', 'GET', creds.cookies)
    return parseBonusInfo(payload)
  } catch {
    return undefined
  }
}

/**
 * Query the account's points quota overview when exposed by DuMate console.
 * @param options - credential source.
 * @returns parsed points summary, or undefined when unavailable.
 */
export async function fetchPointsOverview(options: DumateAuthOptions = {}): Promise<DumatePointsInfo | undefined> {
  const creds = loadDumateCredentials(options)
  if (!creds.ok) return undefined
  try {
    const payload = await consoleRequest('/api/dumate/points/quota_overview?clientType=desktop&timezone=Asia%2FShanghai', 'GET', creds.cookies)
    const records = candidateRecords(payload)
    const available = pickFiniteNumber(records, [
      'availablePoints', 'available_points', 'remainPoints', 'remain_points',
      'remainingPoints', 'remaining_points', 'usablePoints', 'usable_points',
      'availableQuota', 'remainQuota', 'remainingQuota', 'balance', 'available', 'remain', 'remaining', 'usable',
    ])
    const total = pickFiniteNumber(records, [
      'totalPoints', 'total_points', 'totalQuota', 'total_quota', 'quotaLimit', 'limit', 'total',
    ])
    const used = pickFiniteNumber(records, [
      'usedPoints', 'used_points', 'usedQuota', 'used_quota', 'consumedPoints', 'used',
    ])
    if (available === undefined && total === undefined && used === undefined) return undefined
    const out: DumatePointsInfo = {}
    if (available !== undefined) out.available = available
    if (total !== undefined) out.total = total
    if (used !== undefined) out.used = used
    if (out.available === undefined && out.total !== undefined && out.used !== undefined) {
      out.available = Math.max(0, out.total - out.used)
    }
    for (const rec of records) {
      const throttle = rec.modelThrottleInfo
      if (throttle !== null && typeof throttle === 'object' && typeof (throttle as Record<string, unknown>).throttled === 'boolean') {
        out.throttled = (throttle as Record<string, unknown>).throttled as boolean
      }
      const pkgs = [
        ...(Array.isArray(rec.subscription) ? rec.subscription : []),
        ...(Array.isArray(rec.incremental) ? rec.incremental : []),
      ]
      let soonest = Number.POSITIVE_INFINITY
      for (const item of pkgs) {
        if (item === null || typeof item !== 'object') continue
        const p = item as Record<string, unknown>
        if (p.status !== undefined && p.status !== 'active') continue
        const pTotal = Number(p.totalPoints)
        const pUsed = Number(p.usedPoints)
        if (Number.isFinite(pTotal) && Number.isFinite(pUsed) && pTotal - pUsed <= 0) continue
        const exp = Number(p.expireDate)
        if (Number.isFinite(exp) && exp > 0) {
          const ms = exp < 1e12 ? exp * 1000 : exp
          if (ms > Date.now() && ms < soonest) soonest = ms
        }
      }
      if (Number.isFinite(soonest)) {
        out.soonestExpireAt = new Date(soonest).toISOString()
      }
    }
    return out
  } catch {
    return undefined
  }
}

/**
 * Claim today's official login bonus for the loaded account.
 * @param options - the same credential source used for chat.
 * @returns a short status line with no cookie contents.
 */
export async function claimDailyBonus(options: DumateAuthOptions = {}): Promise<CheckinResult> {
  const creds = loadDumateCredentials(options)
  if (!creds.ok) return { ok: false, message: creds.error }
  try {
    const before = parseBonusInfo(await consoleRequest('/api/dumate/points/loginBonusInfo', 'GET', creds.cookies))
    if (before?.hasIssued === true) {
      return {
        ok: true,
        hasIssued: true,
        ...(before.totalTimes !== undefined ? { totalTimes: before.totalTimes } : {}),
        message: `今日已签到（累计 ${before.totalTimes ?? '?'} 天）`,
      }
    }
    await consoleRequest('/api/dumate/points/loginBonus', 'POST', creds.cookies, {})
    const after = parseBonusInfo(await consoleRequest('/api/dumate/points/loginBonusInfo', 'GET', creds.cookies))
    if (after?.hasIssued === true) {
      return {
        ok: true,
        hasIssued: true,
        ...(after.totalTimes !== undefined ? { totalTimes: after.totalTimes } : {}),
        message: `签到成功（累计 ${after.totalTimes ?? '?'} 天）`,
      }
    }
    return { ok: true, hasIssued: true, message: '签到请求已提交，等待积分入账' }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '签到失败' }
  }
}

/**
 * Resolve the chat URL from config, then the environment, then the default.
 * @param configured - plugin `gatewayUrl`.
 * @returns absolute URL.
 */
export function resolveGatewayUrl(configured: string): string {
  const fromConfig = configured.trim()
  if (fromConfig.length > 0) return fromConfig
  const fromEnv = process.env.DUMATE_GATEWAY_URL?.trim() ?? ''
  return fromEnv.length > 0 ? fromEnv : DEFAULT_GATEWAY_URL
}

/**
 * Derive the OpenAI-compatible `/models` URL from the active chat gateway URL.
 * @param configured - plugin `gatewayUrl`.
 * @returns absolute models endpoint URL.
 */
export function resolveModelsUrl(configured: string): string {
  const chatUrl = resolveGatewayUrl(configured)
  if (/\/chat\/completions\/?$/i.test(chatUrl)) {
    return chatUrl.replace(/\/chat\/completions\/?$/i, '/models')
  }
  return 'https://dumate-svc.baidu.com/gateway/apis/v1/models'
}

/**
 * Fetch the live model catalog from DuMate's gateway `/v1/models` endpoint.
 * @param options - credential options plus optional gateway URL override.
 * @returns raw model entries array, or undefined when unavailable.
 */
export async function fetchGatewayModels(options: DumateAuthOptions & {
  gatewayUrl?: string
} = {}): Promise<unknown[] | undefined> {
  try {
    const gateway = await fetchGatewayToken({
      ...(options.userDataDir !== undefined ? { userDataDir: options.userDataDir } : {}),
      ...(options.manualCookie !== undefined ? { manualCookie: options.manualCookie } : {}),
      ...(options.sessionPath !== undefined ? { sessionPath: options.sessionPath } : {}),
    })
    const url = resolveModelsUrl(options.gatewayUrl ?? '')
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${gateway.token}`,
        accept: 'application/json',
        'x-dumate-client-type': 'web',
        'x-dumate-account-id': 'global',
        'user-agent': DUMATE_UA,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) return undefined
    const payload = await response.json() as { data?: unknown }
    return Array.isArray(payload?.data) && payload.data.length > 0 ? payload.data : undefined
  } catch {
    return undefined
  }
}
