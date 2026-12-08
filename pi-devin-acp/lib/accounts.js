/**
 * The Devin account pool: on-disk layout of every account, credential files,
 * sign-in hand-off parsing, and the scheduler that picks the account serving
 * one conversation.
 *
 * `devin acp` deliberately ignores the CLI's stored login and expects the ACP
 * host to authenticate every connection with an API key (the same contract
 * the official Devin Desktop host follows). Each account therefore owns one
 * credential file: the machine account reads this machine's own
 * `credentials.toml`, and every other account keeps its file inside a private
 * `XDG_DATA_HOME`, written either by `devin auth login` or by a pasted key.
 * @module pi-devin-acp/accounts
 */

import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
                                                 

/** Id the machine account takes when it declares none. */
export const SYSTEM_ACCOUNT_ID = 'default'
/** Display label of an unnamed machine account. */
export const SYSTEM_ACCOUNT_LABEL = 'This Mac'
/** Directory under the plugin home holding one sandbox per account. */
export const POOL_DIR = 'accounts'
/** Longest remark the settings card accepts. */
export const MAX_ACCOUNT_REMARK = 64
/** Cooldown applied to an exhausted account when the CLI reports no reset time. */
export const DEFAULT_COOLDOWN_MS = 10 * 60_000
/** Cooldown applied to a rate-limited account. */
export const TRANSIENT_COOLDOWN_MS = 60_000
/** Cooldown applied to an account whose key the server rejected. */
export const AUTH_COOLDOWN_MS = 30 * 60_000
/** Prefix of ids the pool assigns. */
export const AUTO_ACCOUNT_PREFIX = 'acc'

const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const ACCOUNT_META_FILE = 'account.json'

/** How one account obtained its credential. */
                                                             

/** The key `devin acp` accepts through `authenticate`. */
                                  
                
                                                                               
                                  
 

/** Filesystem facts of one account. */
                                
            
                                                    
               
                 
                  
                                                                      
                          
                                                                                          
                             
                                                                                            
                               
                                                        
                         
                                                                    
                                  
                  
                
 

/** Metadata the plugin keeps next to a sandboxed credential. */
                              
                          
                                                                  
                   
                   
 

/** Options that decide which accounts exist. */
                                
                                                                      
              
                                     
                                                                            
                                   
                                                
                                    
 

/**
 * Default extension home: `$PI_DEVIN_ACP_HOME`, else `$PI_CODING_AGENT_DIR/devin-acp`,
 * else `~/.pi/agent/devin-acp`.
 * @param env - environment to read `PI_DEVIN_ACP_HOME` / `PI_CODING_AGENT_DIR` from.
 * @returns an absolute directory path.
 */
export function defaultHome(env                              = process.env)         {
  const override = env.PI_DEVIN_ACP_HOME?.trim()
  if (override !== undefined && override.length > 0) return override
  const agentDir = env.PI_CODING_AGENT_DIR?.trim()
  if (agentDir !== undefined && agentDir.length > 0) return join(agentDir, 'devin-acp')
  return join(homedir(), '.pi', 'agent', 'devin-acp')
}

/**
 * Absolute plugin home.
 * @param home - plugin `home` config.
 * @param env - environment for the default.
 * @returns the declared home, or {@link defaultHome}.
 */
export function pluginHome(home        , env                              )         {
  return home.trim().length > 0 ? home.trim() : defaultHome(env)
}

/**
 * Credential file of this machine's own Devin CLI login.
 * @param env - environment to read `XDG_DATA_HOME` / `APPDATA` from.
 * @param platform - host platform, injectable for tests.
 * @param home - fallback home directory, injectable for tests.
 * @returns `$XDG_DATA_HOME/devin/credentials.toml`, `%APPDATA%/devin/credentials.toml` on Windows, else `~/.local/share/devin/credentials.toml`.
 */
export function systemCredentialsPath(
  env                              = process.env,
  platform                  = process.platform,
  home         = homedir(),
)         {
  if (env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME.trim().length > 0) {
    return join(env.XDG_DATA_HOME.trim(), 'devin', 'credentials.toml')
  }
  if (platform === 'win32') {
    const appData = env.APPDATA !== undefined && env.APPDATA.trim().length > 0
      ? env.APPDATA.trim()
      : join(home, 'AppData', 'Roaming')
    return join(appData, 'devin', 'credentials.toml')
  }
  return join(home, '.local', 'share', 'devin', 'credentials.toml')
}

/**
 * Collapse a remark and enforce the settings-card length.
 * @param value - raw remark.
 * @returns the stored remark.
 * @throws when the remark is longer than {@link MAX_ACCOUNT_REMARK}.
 */
export function accountRemark(value        )         {
  const remark = value.trim().replace(/\s+/g, ' ')
  if ([...remark].length > MAX_ACCOUNT_REMARK) {
    throw new Error(`devin-acp: an account remark must be at most ${String(MAX_ACCOUNT_REMARK)} characters`)
  }
  return remark
}

/**
 * Clamp one scheduling number.
 * @param value - declared value.
 * @param max - upper bound.
 * @returns an integer in `1..max`, `1` when absent.
 */
function clampSched(value                    , max        )         {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  return Math.min(max, Math.max(1, Math.round(value)))
}

/**
 * Deduplicate and trim a model allowlist.
 * @param value - declared ids.
 * @returns unique non-empty ids in order.
 */
export function cleanModelList(value                               )           {
  const out           = []
  for (const entry of value ?? []) {
    const id = typeof entry === 'string' ? entry.trim() : ''
    if (id.length > 0 && !out.includes(id)) out.push(id)
  }
  return out
}

/**
 * Whether a string is a usable account id. Beyond the character set, the id
 * must start alphanumeric, not end in a dot, and not collide with a reserved
 * device name on case-insensitive filesystems.
 * @param id - candidate account id.
 * @returns whether the id may name an account directory.
 */
export function isAccountId(id        )          {
  return ACCOUNT_ID.test(id) && !id.endsWith('.') && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(id)
}

/**
 * Build the layout of every configured account. An entry may leave its id
 * empty; the pool then assigns `acc-1`, `acc-2`, … skipping declared ids and
 * existing sandbox directories, so a removed account's directory is never
 * reused for someone else.
 * @param options - plugin home and every account profile.
 * @returns one layout per profile, in configured order.
 * @throws when an id is malformed, two ids collide, a remark is too long, or two machine accounts are declared.
 */
export function buildLayouts(options               )                  {
  const base = pluginHome(options.home, options.env)
  const poolRoot = join(base, POOL_DIR)
  const exists = options.exists ?? existsSync
  const declared = new Set(options.accounts.map(profile => profile.id.trim().toLowerCase()).filter(id => id.length > 0))
  const seen = new Set        ()
  let systemSeen = false
  let next = 1
  const assign = ()         => {
    for (;;) {
      const id = `${AUTO_ACCOUNT_PREFIX}-${String(next++)}`
      if (!declared.has(id) && !seen.has(id) && !exists(join(poolRoot, id))) return id
    }
  }
  return options.accounts.map((profile) => {
    const system = profile.system === true
    if (system && systemSeen) throw new Error('devin-acp: only one account may reuse this machine\'s login (system: true)')
    systemSeen ||= system
    const declaredId = profile.id.trim()
    const id = declaredId.length > 0 ? declaredId : (system ? SYSTEM_ACCOUNT_ID : assign())
    if (!isAccountId(id)) throw new Error(`devin-acp: account id "${id}" may only use A-Z a-z 0-9 . _ - with an alphanumeric first character, no trailing dot, and no reserved name (at most 64 characters)`)
    const folded = id.toLowerCase()
    if (seen.has(folded)) throw new Error(`devin-acp: account id "${id}" is declared twice`)
    seen.add(folded)
    const root = system ? undefined : join(poolRoot, id)
    const dataDir = root === undefined ? undefined : join(root, 'data')
    return {
      id,
      label: accountRemark(profile.displayName ?? ''),
      system,
      enabled: system ? true : profile.enabled !== false,
      root,
      dataDir,
      configDir: root === undefined ? undefined : join(root, 'config'),
      credentialsPath: dataDir === undefined ? systemCredentialsPath(options.env) : join(dataDir, 'devin', 'credentials.toml'),
      visibleModels: cleanModelList(profile.visibleModels),
      priority: clampSched(profile.priority, 999),
      weight: clampSched(profile.weight, 100),
    }
  })
}

/**
 * The profile a layout stores back, with its assigned id.
 * @param layout - resolved layout.
 * @returns the account profile.
 */
export function accountProfileOf(layout               )                 {
  return {
    id: layout.id,
    displayName: layout.label,
    enabled: layout.enabled,
    ...layout.system ? { system: true } : {},
    visibleModels: [...layout.visibleModels],
    priority: layout.priority,
    weight: layout.weight,
  }
}

/**
 * Environment of this account's CLI helpers (`devin auth …`): a sandboxed
 * account points both XDG roots at its private directory.
 * @param layout - account layout.
 * @param base - environment to extend.
 * @returns the helper environment.
 */
export function accountHelperEnv(layout               , base                             )                    {
  if (layout.dataDir === undefined || layout.configDir === undefined) return { ...base }
  return { ...base, XDG_DATA_HOME: layout.dataDir, XDG_CONFIG_HOME: layout.configDir }
}

/**
 * Argv of the manual-code sign-in. `--process-model in-process` keeps the
 * shared background daemon, which runs with the machine's own data directory,
 * out of a sandboxed sign-in.
 * @param binary - resolved `devin` executable.
 * @returns the argv.
 */
export function loginArgv(binary        )           {
  return [binary, 'auth', 'login', '--force-manual-token-flow', '--process-model', 'in-process']
}

/**
 * Terminal command equivalent to the in-panel sign-in, for a manual fallback.
 * @param layout - account layout.
 * @param binary - resolved `devin` executable.
 * @returns a POSIX shell command line.
 */
export function loginCommand(layout               , binary        )         {
  const prefix = layout.dataDir !== undefined && layout.configDir !== undefined
    ? `XDG_DATA_HOME=${shellQuote(layout.dataDir)} XDG_CONFIG_HOME=${shellQuote(layout.configDir)} `
    : ''
  return `${prefix}${loginArgv(binary).map(shellQuote).join(' ')}`
}

function shellQuote(value        )         {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Remove terminal control sequences (CSI, OSC including OSC 8 hyperlinks, and
 * lone escapes) from PTY output.
 * @param text - raw terminal output.
 * @returns plain text.
 */
export function stripTerminal(text        )         {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '')
    .replace(/\r/g, '')
}

/**
 * Find the sign-in URL `devin auth login --force-manual-token-flow` prints.
 * @param output - terminal output so far.
 * @returns the URL, or undefined while it has not been printed.
 */
export function parseLoginUrl(output        )                     {
  const match = /https:\/\/[^\s]+?\/auth\/cli\/continue\?[^\s]+(?=\s)/.exec(stripTerminal(output))
  return match?.[0].replace(/[).,;]+$/, '')
}

/**
 * Last meaningful line of a failed sign-in, for the settings card.
 * @param output - terminal output.
 * @returns the error line, or undefined.
 */
export function loginFailureOf(output        )                     {
  const lines = stripTerminal(output).split('\n').map(line => line.trim()).filter(line => line.length > 0)
  return lines.reverse().find(line => /error|fail|invalid|denied|expired/i.test(line)) ?? lines[0]
}

/**
 * Extract the signed-in address from `devin auth status` output.
 * @param text - command output.
 * @returns the email, or undefined.
 */
export function identityFromAuthStatus(text        )                     {
  if (/not logged in/i.test(text)) return undefined
  return /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(text)?.[0]
}

/**
 * Parse the subset of TOML `credentials.toml` uses: `key = "value"` lines.
 * @param text - file contents.
 * @returns the credential, or undefined when no API key is present.
 */
export function parseCredentials(text        )                              {
  const values                         = {}
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^#\s]+))/.exec(line)
    if (match?.[1] === undefined) continue
    values[match[1]] = match[2] !== undefined ? match[2].replace(/\\(["\\])/g, '$1') : (match[3] ?? match[4] ?? '')
  }
  const apiKey = (values.windsurf_api_key ?? '').trim()
  if (apiKey.length === 0) return undefined
  const apiServerUrl = (values.api_server_url ?? '').trim()
  return { apiKey, apiServerUrl: apiServerUrl.length > 0 ? apiServerUrl : undefined }
}

/**
 * Read one account's credential file.
 * @param path - credential file.
 * @returns the credential, or undefined when the file is missing or holds no key.
 */
export async function readCredential(path        )                                       {
  let text        
  try {
    text = await readFile(path, 'utf8')
  } catch (_missing) {
    // A missing file is the ordinary "not signed in" state.
    return undefined
  }
  return parseCredentials(text)
}

function tomlString(value        )         {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Store a pasted API key in a sandboxed account's credential file (mode 0600),
 * in the same format `devin auth login` writes.
 * @param layout - sandboxed account layout.
 * @param credential - validated credential.
 * @throws for the machine account, whose file belongs to the CLI.
 */
export async function writeCredential(layout               , credential                 )                {
  if (layout.system) throw new Error('devin-acp: this machine\'s login is managed by `devin auth login`')
  await mkdir(dirname(layout.credentialsPath), { recursive: true, mode: 0o700 })
  const lines = [`windsurf_api_key = ${tomlString(credential.apiKey)}`]
  if (credential.apiServerUrl !== undefined) lines.push(`api_server_url = ${tomlString(credential.apiServerUrl)}`)
  await writeFile(layout.credentialsPath, `${lines.join('\n')}\n`, { mode: 0o600 })
  await chmod(layout.credentialsPath, 0o600)
}

/**
 * Create a sandboxed account's private directories.
 * @param layout - account layout.
 */
export async function ensureSandbox(layout               )                {
  if (layout.root === undefined || layout.dataDir === undefined || layout.configDir === undefined) return
  await mkdir(layout.dataDir, { recursive: true, mode: 0o700 })
  await mkdir(layout.configDir, { recursive: true, mode: 0o700 })
}

/**
 * Read the metadata kept next to a sandboxed credential.
 * @param layout - account layout.
 * @returns the metadata, or undefined.
 */
export async function readAccountMeta(layout               )                                   {
  if (layout.root === undefined) return undefined
  try {
    const parsed = JSON.parse(await readFile(join(layout.root, ACCOUNT_META_FILE), 'utf8'))                        
    if (parsed.source !== 'login' && parsed.source !== 'api-key') return undefined
    return {
      source: parsed.source,
      ...typeof parsed.identity === 'string' && parsed.identity.length > 0 ? { identity: parsed.identity } : {},
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    }
  } catch (_missing) {
    // Accounts created by hand or before the metadata existed have none.
    return undefined
  }
}

/**
 * Store the metadata of a sandboxed credential.
 * @param layout - account layout.
 * @param meta - metadata.
 */
export async function writeAccountMeta(layout               , meta             )                {
  if (layout.root === undefined) return
  await mkdir(layout.root, { recursive: true, mode: 0o700 })
  await writeFile(join(layout.root, ACCOUNT_META_FILE), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 })
}

/**
 * Short, non-secret hint of a key for telling accounts apart.
 * @param apiKey - full key.
 * @returns `…` plus its last four characters.
 */
export function keyHint(apiKey        )         {
  return apiKey.length > 8 ? `…${apiKey.slice(-4)}` : '…'
}

/** One open cooldown of an account. */
                                  
               
                
               
 

                     
                       
                                       
                  
               
 

/** Scheduler state of every account: cooldowns, recency, and pick counts. */
export class AccountPool {
          entries = new Map                   ()

  /**
   * Replace the layouts, preserving the state of surviving ids.
   * @param layouts - the new layout list.
   */
  sync(layouts                          )       {
    const next = new Map                   ()
    for (const layout of layouts) {
      const existing = this.entries.get(layout.id)
      next.set(layout.id, existing !== undefined ? { ...existing, layout } : { layout, cooldown: undefined, lastUsed: 0, picks: 0 })
    }
    this.entries = next
  }

  /** @returns every layout in configured order. */
  list()                  {
    return [...this.entries.values()].map(entry => entry.layout)
  }

  /**
   * @param id - account id.
   * @returns the layout, or undefined.
   */
  get(id        )                            {
    return this.entries.get(id)?.layout
  }

  /**
   * @param id - account id.
   * @param now - clock injection for tests.
   * @returns the open cooldown, or undefined when the account may serve.
   */
  cooldown(id        , now = Date.now())                              {
    const entry = this.entries.get(id)
    if (entry?.cooldown === undefined) return undefined
    if (entry.cooldown.until <= now) {
      entry.cooldown = undefined
      return undefined
    }
    return entry.cooldown
  }

  /**
   * Park one account until a deadline.
   * @param id - account id.
   * @param until - epoch milliseconds.
   * @param reason - upstream error, kept for diagnostics.
   * @param code - optional failure code that triggered the cooldown.
   */
  exhaust(id        , until        , reason        , code         )       {
    const entry = this.entries.get(id)
    if (entry !== undefined) {
      entry.cooldown = {
        until: Math.max(until, Date.now() + 1_000),
        reason,
        ...(code !== undefined ? { code } : {}),
      }
    }
  }

  /**
   * Clear an account's cooldown.
   * @param id - account id.
   */
  clear(id        )       {
    const entry = this.entries.get(id)
    if (entry !== undefined) entry.cooldown = undefined
  }

  /**
   * Record that an account served a step.
   * @param id - account id.
   * @param now - clock injection for tests.
   */
  touch(id        , now = Date.now())       {
    const entry = this.entries.get(id)
    if (entry !== undefined) {
      entry.lastUsed = now
      entry.picks += 1
    }
  }

  /**
   * Pick the account serving one conversation: the sticky account while it
   * stays usable, else the lowest priority tier, balanced by live sessions per
   * weight, then picks per weight, then least recent use.
   * @param stickyId - account the conversation already owns.
   * @param accept - eligibility gate (credential present, model entitled, not excluded).
   * @param activeLoad - live sessions per account id.
   * @param now - clock injection for tests.
   * @returns the chosen layout, or undefined when no account may serve.
   */
  choose(
    stickyId                    ,
    accept                                    ,
    activeLoad                         = () => 0,
    now = Date.now(),
  )                            {
    const usable = this.list().filter(layout => layout.enabled && this.cooldown(layout.id, now) === undefined && accept(layout))
    if (usable.length === 0) return undefined
    const sticky = usable.find(layout => layout.id === stickyId)
    if (sticky !== undefined) return sticky
    const top = Math.min(...usable.map(layout => layout.priority))
    const tier = usable.filter(layout => layout.priority === top)
    const score = (layout               )                           => [
      activeLoad(layout.id) / layout.weight,
      (this.entries.get(layout.id)?.picks ?? 0) / layout.weight,
      this.entries.get(layout.id)?.lastUsed ?? 0,
    ]
    return tier.reduce((best, candidate) => {
      const a = score(candidate)
      const b = score(best)
      for (let index = 0; index < a.length; index++) {
        if (Math.abs((a[index]          ) - (b[index]          )) > 1e-9) return (a[index]          ) < (b[index]          ) ? candidate : best
      }
      return best
    })
  }
}


//# sourceURL=../src/accounts.ts