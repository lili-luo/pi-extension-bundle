/**
 * Pi DuMate storage, config, and the explicit DSH session import.
 *
 * Default files live under `~/.pi/agent/dumate` (`PI_DUMATE_HOME`, or
 * `$PI_CODING_AGENT_DIR/dumate`). This module does not read `~/.dsh` unless
 * `importFromDsh()` is called.
 * @module pi-dumate/config
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

/** On-disk config schema written by this package. */
export const CONFIG_VERSION = 1

/** Cookie names that are enough to recognize a Baidu console login. */
export const LOGIN_COOKIE_NAMES = ['bce-sessionid', 'bce-user-info', 'BDUSS', 'BDUSS_BFESS'] as const

/** One cookie observed in the login browser or a pasted header. */
export interface DumateObservedCookie {
  name: string
  value: string
  domain?: string
}

/** Plugin settings stored in `config.json`. */
export interface DumateConfig {
  configVersion: number
  provider: string
  displayName: string
  gatewayUrl: string
  userDataDir: string
  manualCookie: string
  autoCheckin: boolean
  autoGrowthPlan: boolean
  showRateInModelName: boolean
  autoFallbackOnRateLimit: boolean
  allowGated: boolean
  enabledModelIds: string[]
}

/** Browser or pasted login persisted with mode 0600. */
export interface SavedDumateSession {
  schema: 1
  cookie: string
  accountName: string
  savedAt: string
}

/** Sanitized gateway `/v1/models` payload. No credentials. */
export interface CachedGatewayCatalog {
  schema: 1
  syncedAt: string
  models: unknown[]
}

/** Summary of one explicit copy from a DSH home into the Pi home. */
export interface DshImportResult {
  ok: boolean
  sourceHome: string
  targetHome: string
  sessionImported: boolean
  catalogImported: boolean
  accountName?: string
  savedAt?: string
  modelCount?: number
  message: string
}

const SESSION_COOKIE_RE = /(?:^|;\s*)(?:bce-sessionid|bce-long-term-sessionid|BDUSS|BDUSS_BFESS)=/i

const ANALYTICS_DOMAINS = new Set([
  '.hm.baidu.com',
  'hm.baidu.com',
  'hao123.com',
  '.hao123.com',
  'yoojia.com',
  '.yoojia.com',
  'xlab.baidu.com',
])

/**
 * Resolve the Pi DuMate home directory.
 * Precedence: explicit override, `$PI_DUMATE_HOME`, `$PI_CODING_AGENT_DIR/dumate`, `~/.pi/agent/dumate`.
 * @param override - absolute or relative directory. Wins over the environment.
 * @returns absolute directory path. The directory is not created.
 */
export function getDumateHomeDir(override?: string): string {
  const manual = override?.trim() ?? ''
  if (manual.length > 0) return isAbsolute(manual) ? manual : resolve(manual)
  const fromEnv = process.env.PI_DUMATE_HOME?.trim() ?? ''
  if (fromEnv.length > 0) return isAbsolute(fromEnv) ? fromEnv : resolve(fromEnv)
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() ?? ''
  if (agentDir.length > 0) {
    const root = isAbsolute(agentDir) ? agentDir : resolve(agentDir)
    return join(root, 'dumate')
  }
  return join(homedir(), '.pi', 'agent', 'dumate')
}

/**
 * Path of `config.json`.
 * @param homeDir - Pi DuMate home. Defaults to {@link getDumateHomeDir}.
 * @returns absolute json path.
 */
export function getDumateConfigPath(homeDir?: string): string {
  return join(resolveHome(homeDir), 'config.json')
}

/**
 * Path of the saved browser/cookie session.
 * @param homeDir - Pi DuMate home. Defaults to {@link getDumateHomeDir}.
 * @returns absolute json path.
 */
export function getDumateSessionPath(homeDir?: string): string {
  return join(resolveHome(homeDir), 'session.json')
}

/**
 * Path of the cached gateway model catalog.
 * @param homeDir - Pi DuMate home. Defaults to {@link getDumateHomeDir}.
 * @returns absolute json path.
 */
export function getDumateCatalogCachePath(homeDir?: string): string {
  return join(resolveHome(homeDir), 'catalog-cache.json')
}

/**
 * Built-in defaults. Pi does not auto-run growth-plan chats.
 * @returns a fresh config object.
 */
export function defaultConfig(): DumateConfig {
  return {
    configVersion: CONFIG_VERSION,
    provider: 'dumate',
    displayName: '百度搭子',
    gatewayUrl: '',
    userDataDir: '',
    manualCookie: '',
    autoCheckin: true,
    autoGrowthPlan: false,
    showRateInModelName: true,
    autoFallbackOnRateLimit: true,
    allowGated: false,
    enabledModelIds: [],
  }
}

/**
 * Read plugin config, filling any missing or invalid field from {@link defaultConfig}.
 * A missing or unreadable file returns the defaults.
 * @param configPath - config file. Defaults to {@link getDumateConfigPath}.
 * @returns normalized config. Never includes values read from `~/.dsh`.
 */
export function loadConfigFile(configPath?: string): DumateConfig {
  const defaults = defaultConfig()
  const path = configPath ?? getDumateConfigPath()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return defaults
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults
  const record = parsed as Record<string, unknown>
  const provider = readString(record.provider, defaults.provider)
  const displayName = readString(record.displayName, defaults.displayName)
  return {
    configVersion: typeof record.configVersion === 'number' && Number.isFinite(record.configVersion)
      ? record.configVersion
      : defaults.configVersion,
    provider: provider.length > 0 ? provider : defaults.provider,
    displayName: displayName.length > 0 ? displayName : defaults.displayName,
    gatewayUrl: readString(record.gatewayUrl, defaults.gatewayUrl),
    userDataDir: readString(record.userDataDir, defaults.userDataDir),
    manualCookie: readString(record.manualCookie, defaults.manualCookie),
    autoCheckin: readBool(record.autoCheckin, defaults.autoCheckin),
    autoGrowthPlan: readBool(record.autoGrowthPlan, defaults.autoGrowthPlan),
    showRateInModelName: readBool(record.showRateInModelName, defaults.showRateInModelName),
    autoFallbackOnRateLimit: readBool(record.autoFallbackOnRateLimit, defaults.autoFallbackOnRateLimit),
    allowGated: readBool(record.allowGated, defaults.allowGated),
    enabledModelIds: readModelIds(record.enabledModelIds),
  }
}

/**
 * Atomically write plugin config.
 * Mode is `0600` when `manualCookie` is non-empty, otherwise `0644`.
 * @param config - settings to persist.
 * @param configPath - config file. Defaults to {@link getDumateConfigPath}.
 */
export function saveConfigFile(config: DumateConfig, configPath?: string): void {
  const path = configPath ?? getDumateConfigPath()
  const normalized: DumateConfig = {
    configVersion: CONFIG_VERSION,
    provider: config.provider,
    displayName: config.displayName,
    gatewayUrl: config.gatewayUrl,
    userDataDir: config.userDataDir,
    manualCookie: config.manualCookie,
    autoCheckin: config.autoCheckin,
    autoGrowthPlan: config.autoGrowthPlan,
    showRateInModelName: config.showRateInModelName,
    autoFallbackOnRateLimit: config.autoFallbackOnRateLimit,
    allowGated: config.allowGated,
    enabledModelIds: [...config.enabledModelIds],
  }
  const mode = normalized.manualCookie.trim().length > 0 ? 0o600 : 0o644
  atomicWrite(path, `${JSON.stringify(normalized, null, 2)}\n`, mode)
}

/**
 * Read a previously saved browser or cookie login.
 * @param sessionPath - session file. Defaults to {@link getDumateSessionPath}.
 * @returns cookie header and account label, or undefined when absent or invalid.
 */
export function readSavedSession(sessionPath?: string): { cookie: string; accountName: string } | undefined {
  const saved = readSessionFile(sessionPath ?? getDumateSessionPath())
  if (saved === undefined) return undefined
  return { cookie: saved.cookie, accountName: saved.accountName }
}

/**
 * Store a verified browser or pasted login with mode `0600`.
 * @param cookie - Cookie header.
 * @param accountName - display name safe to show in the UI.
 * @param sessionPath - session file. Defaults to {@link getDumateSessionPath}.
 */
export function writeSavedSession(cookie: string, accountName: string, sessionPath?: string): void {
  writeSessionFile({
    schema: 1,
    cookie,
    accountName,
    savedAt: new Date().toISOString(),
  }, sessionPath ?? getDumateSessionPath())
}

/**
 * Remove a saved login file when it exists.
 * @param sessionPath - session file. Defaults to {@link getDumateSessionPath}.
 * @returns true when an existing file was removed.
 */
export function clearSavedSession(sessionPath?: string): boolean {
  const path = sessionPath ?? getDumateSessionPath()
  if (!existsSync(path)) return false
  rmSync(path, { force: true })
  return true
}

/**
 * Read a previously cached gateway `/v1/models` payload.
 * @param cachePath - cache file. Defaults to {@link getDumateCatalogCachePath}.
 * @returns cached entries, or undefined when absent or invalid.
 */
export function readCatalogCache(cachePath?: string): CachedGatewayCatalog | undefined {
  return readCatalogFile(cachePath ?? getDumateCatalogCachePath())
}

/**
 * Persist sanitized gateway model metadata.
 * @param models - raw gateway `/v1/models` entries. No credentials.
 * @param cachePath - cache file. Defaults to {@link getDumateCatalogCachePath}.
 */
export function writeCatalogCache(models: readonly unknown[], cachePath?: string): void {
  if (models.length === 0) return
  const body: CachedGatewayCatalog = {
    schema: 1,
    syncedAt: new Date().toISOString(),
    models: [...models],
  }
  atomicWrite(cachePath ?? getDumateCatalogCachePath(), `${JSON.stringify(body, null, 2)}\n`, 0o600)
}

/**
 * Keep every Baidu cookie except analytics domains.
 * The gateway token exchange needs the live set, not only the four known names.
 * @param cookies - cookies read from the login browser.
 * @returns cookies whose domain is under `baidu.com`.
 */
export function baiduSessionCookies(cookies: readonly DumateObservedCookie[]): DumateObservedCookie[] {
  const picked: DumateObservedCookie[] = []
  for (const cookie of cookies) {
    const domain = cookie.domain ?? ''
    if (cookie.name.length === 0 || cookie.value.trim().length === 0) continue
    if (domain.length > 0 && !domain.includes('baidu.com')) continue
    if (ANALYTICS_DOMAINS.has(domain.toLowerCase())) continue
    picked.push({
      name: cookie.name,
      value: cookie.value,
      ...(domain.length > 0 ? { domain } : {}),
    })
  }
  return picked
}

/**
 * Keep the Baidu session cookies and drop everything else from the login browser.
 * @param cookies - cookies read from the temporary Chrome profile.
 * @returns allowlisted cookies, session cookie first.
 */
export function pickLoginCookies(cookies: readonly DumateObservedCookie[]): DumateObservedCookie[] {
  const wanted = new Set<string>(LOGIN_COOKIE_NAMES)
  const picked: DumateObservedCookie[] = []
  for (const cookie of cookies) {
    if (!wanted.has(cookie.name) || cookie.value.trim().length === 0) continue
    const domain = cookie.domain ?? ''
    if (domain.length > 0 && !domain.includes('baidu.com')) continue
    picked.push({
      name: cookie.name,
      value: cookie.value,
      ...(domain.length > 0 ? { domain } : {}),
    })
  }
  picked.sort((left, right) => {
    if (left.name === right.name) return 0
    if (left.name === 'bce-sessionid') return -1
    if (right.name === 'bce-sessionid') return 1
    return left.name < right.name ? -1 : 1
  })
  return picked
}

/**
 * Whether the allowlisted set can be exchanged for a gateway token.
 * @param cookies - cookies from {@link pickLoginCookies}.
 * @returns true when both the HttpOnly session and the CSRF cookie are present.
 */
export function hasLoginSession(cookies: readonly DumateObservedCookie[]): boolean {
  const names = new Set(cookies.map(cookie => cookie.name))
  return names.has('bce-sessionid') && names.has('bce-user-info')
}

/**
 * Whether the browser has started a Baidu session worth exchanging for a token.
 * @param cookies - cookies from {@link baiduSessionCookies}.
 * @returns true when a console session cookie or `BDUSS` is present.
 */
export function hasSessionHint(cookies: readonly DumateObservedCookie[]): boolean {
  const names = new Set(cookies.map(cookie => cookie.name))
  return names.has('bce-sessionid') || names.has('bce-long-term-sessionid') || names.has('BDUSS')
}

/**
 * Copy a DuMate login (and optional model cache) out of a DSH home into the Pi home.
 * Reads `$DSH_HOME` or `~/.dsh` only when called. Does not modify the source directory.
 * Refuses to write when the target resolves inside the DSH home.
 * @param options - source DSH home and destination Pi DuMate home.
 * @returns a summary safe to print. Cookie bytes are never included.
 */
export function importFromDsh(options?: {
  dshHome?: string
  targetHome?: string
  targetSessionPath?: string
  targetCatalogCachePath?: string
}): DshImportResult {
  const sourceHome = resolveHomeInput(options?.dshHome, process.env.DSH_HOME, join(homedir(), '.dsh'))
  const targetHome = options?.targetHome !== undefined && options.targetHome.trim().length > 0
    ? resolveHomeInput(options.targetHome, undefined, getDumateHomeDir())
    : getDumateHomeDir()
  const base: DshImportResult = {
    ok: false,
    sourceHome,
    targetHome,
    sessionImported: false,
    catalogImported: false,
    message: '',
  }
  const sourceSession = join(sourceHome, 'storages', 'dsh-llm-dumate', 'session.json')
  const sourceCatalog = join(sourceHome, 'storages', 'dsh-llm-dumate', 'catalog-cache.json')
  const targetSession = options?.targetSessionPath !== undefined && options.targetSessionPath.trim().length > 0
    ? resolve(options.targetSessionPath.trim())
    : getDumateSessionPath(targetHome)
  const targetCatalog = options?.targetCatalogCachePath !== undefined && options.targetCatalogCachePath.trim().length > 0
    ? resolve(options.targetCatalogCachePath.trim())
    : getDumateCatalogCachePath(targetHome)
  if (isInside(sourceHome, targetHome) || isInside(sourceHome, targetSession) || isInside(sourceHome, targetCatalog)) {
    return {
      ...base,
      message: `已拒绝写入：目标目录位于 DSH 主目录内（${sourceHome}），未修改源文件`,
    }
  }
  if (resolve(targetSession) === resolve(sourceSession) || resolve(targetCatalog) === resolve(sourceCatalog)) {
    return {
      ...base,
      message: '已拒绝写入：目标文件与 DSH 源文件是同一路径，未修改源文件',
    }
  }

  const notes: string[] = []
  let sessionImported = false
  let catalogImported = false
  let accountName: string | undefined
  let savedAt: string | undefined
  let modelCount: number | undefined

  if (!existsSync(sourceSession)) {
    notes.push(`未找到会话文件 ${sourceSession}`)
  } else {
    const saved = readSessionFile(sourceSession)
    if (saved === undefined) {
      notes.push('会话文件无法识别（需要 schema 1 且包含登录 Cookie）')
    } else {
      try {
        writeSessionFile(saved, targetSession)
        sessionImported = true
        accountName = saved.accountName
        savedAt = saved.savedAt
      } catch (error) {
        notes.push(`写入会话失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  if (!existsSync(sourceCatalog)) {
    notes.push('源目录没有模型目录缓存')
  } else {
    const cached = readCatalogFile(sourceCatalog)
    if (cached === undefined) {
      notes.push('模型目录缓存无法识别')
    } else {
      try {
        atomicWrite(targetCatalog, `${JSON.stringify(cached, null, 2)}\n`, 0o600)
        catalogImported = true
        modelCount = cached.models.length
      } catch (error) {
        notes.push(`写入模型目录失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const imported: string[] = []
  if (sessionImported) imported.push(`登录会话（${accountName ?? '百度账号'}）`)
  if (catalogImported) imported.push(`模型目录（${modelCount ?? 0} 个）`)
  const message = imported.length > 0
    ? `已从 DSH 导入${imported.join('和')}，未修改源目录。${notes.length > 0 ? notes.join('；') : ''}`
    : (notes.join('；') || '没有可导入的百度搭子数据')

  const result: DshImportResult = {
    ok: sessionImported || catalogImported,
    sourceHome,
    targetHome,
    sessionImported,
    catalogImported,
    message,
  }
  if (accountName !== undefined) result.accountName = accountName
  if (savedAt !== undefined) result.savedAt = savedAt
  if (modelCount !== undefined) result.modelCount = modelCount
  return result
}

function resolveHome(homeDir: string | undefined): string {
  if (homeDir === undefined || homeDir.trim().length === 0) return getDumateHomeDir()
  return isAbsolute(homeDir) ? homeDir : resolve(homeDir)
}

function resolveHomeInput(primary: string | undefined, fallbackEnv: string | undefined, fallback: string): string {
  const manual = primary?.trim() ?? ''
  if (manual.length > 0) return isAbsolute(manual) ? manual : resolve(manual)
  const fromEnv = fallbackEnv?.trim() ?? ''
  if (fromEnv.length > 0) return isAbsolute(fromEnv) ? fromEnv : resolve(fromEnv)
  return fallback
}

function isInside(parent: string, child: string): boolean {
  const base = parent.endsWith(sep) ? parent : parent + sep
  return child === parent || child.startsWith(base)
}

function readString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function readModelIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function readSessionFile(path: string): SavedDumateSession | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      schema?: unknown
      cookie?: unknown
      accountName?: unknown
      savedAt?: unknown
    }
    if (parsed.schema !== 1 || typeof parsed.cookie !== 'string') return undefined
    const cookie = parsed.cookie.trim()
    if (!SESSION_COOKIE_RE.test(cookie)) return undefined
    const accountName = typeof parsed.accountName === 'string' && parsed.accountName.trim().length > 0
      ? parsed.accountName.trim()
      : '浏览器登录'
    const savedAt = typeof parsed.savedAt === 'string' && parsed.savedAt.trim().length > 0
      ? parsed.savedAt.trim()
      : new Date().toISOString()
    return { schema: 1, cookie, accountName, savedAt }
  } catch {
    return undefined
  }
}

function writeSessionFile(saved: SavedDumateSession, path: string): void {
  atomicWrite(path, `${JSON.stringify({
    schema: 1,
    accountName: saved.accountName,
    cookie: saved.cookie,
    savedAt: saved.savedAt,
  }, null, 2)}\n`, 0o600)
}

function readCatalogFile(path: string): CachedGatewayCatalog | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      schema?: unknown
      syncedAt?: unknown
      models?: unknown
    }
    if (parsed.schema !== 1 || !Array.isArray(parsed.models) || parsed.models.length === 0) return undefined
    const syncedAt = typeof parsed.syncedAt === 'string' && parsed.syncedAt.trim().length > 0
      ? parsed.syncedAt
      : new Date().toISOString()
    return { schema: 1, syncedAt, models: parsed.models }
  } catch {
    return undefined
  }
}

function atomicWrite(filePath: string, body: string, mode: number): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch { /* mode bits are advisory on some filesystems */ }
  const tmp = join(dir, `.${basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    writeFileSync(tmp, body, { encoding: 'utf8', mode })
    try { chmodSync(tmp, mode) } catch { /* advisory */ }
    renameSync(tmp, filePath)
    try { chmodSync(filePath, mode) } catch { /* advisory */ }
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* the temp file may not exist */ }
    throw error
  }
}
