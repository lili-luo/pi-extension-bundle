/**
 * Startup and settings preflight for the Devin ACP provider: locate the
 * official `devin` CLI binary and read its version. Sign-in state belongs to
 * the account pool (`./accounts.ts`), because `devin acp` ignores the CLI's
 * stored login and authenticates each connection with an account key.
 * `devin auth status` parsing stays here for reading a sandboxed account's
 * signed-in address.
 * @module pi-devin-acp/preflight
 */

import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

/** Output of one finished helper command. */
export interface CommandOutput {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs one helper command to completion. */
export type CommandRunner = (argv: readonly string[], timeoutMs: number, env?: Readonly<NodeJS.ProcessEnv>) => Promise<CommandOutput>

/** Result of locating the `devin` executable on disk. */
export interface DevinBinaryProbe {
  /** Whether the executable exists on disk. */
  found: boolean
  /** Absolute path when found, or the configured path / empty string when missing. */
  binary: string
  /** Where the binary was discovered. */
  source: 'configured' | 'path' | 'homebrew' | 'local-bin' | 'npm-global' | 'missing'
}

/** Platform and environment overrides for deterministic binary discovery tests. */
export interface ResolveBinaryOptions {
  platform?: NodeJS.Platform
  env?: Readonly<NodeJS.ProcessEnv>
  home?: string
  exists?: (path: string) => boolean
  npmGlobalRoot?: string
}

/** Parsed authentication status from `devin auth status` and configured environment. */
export interface DevinAuthStatus {
  /** Whether the CLI is ready to authenticate ACP sessions. */
  authenticated: boolean
  /** Active credential mechanism. */
  method: 'oauth' | 'api-key' | 'none'
  /** Concise status summary line reported by the CLI or environment check. */
  summary: string
  /** Credentials file path reported by `devin auth status`, when known. */
  credentialsPath: string
}

/** Combined preflight snapshot surfaced to the runtime and Web settings card. */
export interface DevinPreflightReport {
  /** Whether the `devin` CLI executable was found. */
  cliFound: boolean
  /** Resolved executable path (or empty when missing). */
  binary: string
  /** Discovery source of the executable. */
  binarySource: DevinBinaryProbe['source']
  /** Full version string (for example `3000.14.30821 (a09cd7f323ee)`), or `unknown`. */
  version: string
  /** Semver/build prefix without commit hash (for example `3000.14.30821`), or `unknown`. */
  shortVersion: string
  /** ISO-8601 timestamp when the probe completed. */
  checkedAt: string
}

function splitPathDirs(env: Readonly<NodeJS.ProcessEnv>, platform: NodeJS.Platform): string[] {
  const raw = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : delimiter
  const dirs: string[] = []
  for (const part of raw.split(sep)) {
    const cleaned = part.trim().replace(/^"(.*)"$/, '$1')
    if (cleaned.length > 0) dirs.push(cleaned)
  }
  return dirs
}

/**
 * Locate the `devin` executable across explicit config, PATH, standard user bin
 * directories, Homebrew, and an optional npm global root.
 * @param configured - configured executable path, or empty string for auto-discovery.
 * @param options - optional platform, environment, and filesystem overrides for testing.
 * @returns the probe outcome including whether the binary was found and its source.
 */
export function resolveDevinBinary(configured: string, options: ResolveBinaryOptions = {}): DevinBinaryProbe {
  const check = options.exists ?? existsSync
  const trimmed = configured.trim()
  if (trimmed.length > 0) {
    return {
      found: check(trimmed),
      binary: trimmed,
      source: 'configured',
    }
  }
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const exeName = platform === 'win32' ? 'devin.exe' : 'devin'
  const pathNames = platform === 'win32' ? ['devin.exe', 'devin.cmd'] : ['devin']

  for (const dir of splitPathDirs(env, platform)) {
    for (const name of pathNames) {
      const candidate = join(dir, name)
      if (check(candidate)) {
        const isBrew = /\/homebrew\/|\/Cellar\//i.test(candidate)
        return { found: true, binary: candidate, source: isBrew ? 'homebrew' : 'path' }
      }
    }
  }

  const localAppData = env.LOCALAPPDATA && env.LOCALAPPDATA.length > 0
    ? env.LOCALAPPDATA
    : join(home, 'AppData', 'Local')
  const localCandidates: { path: string; source: DevinBinaryProbe['source'] }[] = platform === 'win32'
    ? [
      { path: join(localAppData, 'devin', 'cli', 'bin', exeName), source: 'local-bin' },
      { path: join(localAppData, 'devin', 'bin', exeName), source: 'local-bin' },
      { path: join(home, '.local', 'bin', exeName), source: 'local-bin' },
    ]
    : [
      { path: '/opt/homebrew/bin/devin', source: 'homebrew' },
      { path: '/usr/local/bin/devin', source: 'homebrew' },
      { path: join(home, '.local', 'bin', 'devin'), source: 'local-bin' },
    ]

  for (const candidate of localCandidates) {
    if (check(candidate.path)) {
      return { found: true, binary: candidate.path, source: candidate.source }
    }
  }

  if (typeof options.npmGlobalRoot === 'string' && options.npmGlobalRoot.trim().length > 0) {
    const root = options.npmGlobalRoot.trim()
    for (const candidate of [join(root, 'bin', exeName), join(root, '..', 'bin', exeName)]) {
      if (check(candidate)) {
        return { found: true, binary: candidate, source: 'npm-global' }
      }
    }
  }

  return { found: false, binary: '', source: 'missing' }
}

/**
 * Normalize a raw `devin --version` line into a clean version string.
 * @param raw - raw stdout from `devin --version`.
 * @returns version string without leading `devin ` prefix, or `unknown`.
 */
export function cleanVersionString(raw: string): string {
  const firstLine = (raw.trim().split('\n')[0] ?? '').trim()
  if (firstLine.length === 0) return 'unknown'
  return firstLine.replace(/^devin\s+/i, '').trim() || 'unknown'
}

/**
 * Extract the short version token (without parenthesized commit hash) for compact UI badges.
 * @param version - normalized version string from {@link cleanVersionString}.
 * @returns the compact version token, or `unknown`.
 */
export function extractShortVersion(version: string): string {
  const cleaned = cleanVersionString(version)
  if (cleaned === 'unknown') return 'unknown'
  const token = cleaned.split(/\s+/)[0]?.trim() ?? ''
  return token.length > 0 ? token : 'unknown'
}

/**
 * Read the installed `devin` CLI version.
 * @param binary - resolved `devin` executable path.
 * @param run - helper command runner.
 * @param env - optional environment passed to the probe process.
 * @returns the normalized version string, or `unknown` on failure.
 */
export async function readDevinVersion(
  binary: string,
  run: CommandRunner,
  env?: Readonly<NodeJS.ProcessEnv>,
): Promise<string> {
  if (binary.length === 0) return 'unknown'
  try {
    const result = await run([binary, '--version'], 15_000, env)
    if (result.code !== 0) return 'unknown'
    return cleanVersionString(result.stdout || result.stderr)
  } catch {
    return 'unknown'
  }
}

/**
 * Parse the output of `devin auth status` and ambient `WINDSURF_API_KEY` into a
 * structured {@link DevinAuthStatus}.
 * @param stdout - standard output of `devin auth status`.
 * @param stderr - standard error of `devin auth status`.
 * @param code - exit code of `devin auth status`.
 * @param env - process/config environment (checked for `WINDSURF_API_KEY`).
 * @returns the parsed authentication status.
 */
export function parseAuthStatusOutput(
  stdout: string,
  stderr: string,
  code: number | null,
  env?: Readonly<NodeJS.ProcessEnv>,
): DevinAuthStatus {
  const combined = `${stdout}\n${stderr}`.trim()
  const lines = combined
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)

  let credentialsPath = ''
  for (const line of lines) {
    const match = /^credentials\s+path\s*:\s*(.+)$/i.exec(line)
    if (match?.[1] !== undefined) {
      credentialsPath = match[1].trim()
      break
    }
  }

  const hasApiKey = typeof env?.WINDSURF_API_KEY === 'string' && env.WINDSURF_API_KEY.trim().length > 0
  const notLoggedIn = /not logged in|not authenticated|run\s+`?devin auth login`?/i.test(combined)

  if (!notLoggedIn && code === 0 && lines.length > 0) {
    const summaryLine = lines.find(line => !/^credentials\s+path\s*:/i.test(line) && !/^run\s+`?devin/i.test(line)) ?? 'Logged in'
    return {
      authenticated: true,
      method: 'oauth',
      summary: summaryLine.replace(/\.$/, ''),
      credentialsPath,
    }
  }

  if (hasApiKey) {
    return {
      authenticated: true,
      method: 'api-key',
      summary: 'WINDSURF_API_KEY configured',
      credentialsPath,
    }
  }

  return {
    authenticated: false,
    method: 'none',
    summary: notLoggedIn ? 'Not logged in' : (lines[0] ?? 'Not logged in'),
    credentialsPath,
  }
}

/**
 * Probe the CLI's current authentication state via `devin auth status`.
 * @param binary - resolved `devin` executable path.
 * @param run - helper command runner.
 * @param env - environment to pass and check for `WINDSURF_API_KEY`.
 * @returns the authentication status snapshot.
 */
export async function readDevinAuthStatus(
  binary: string,
  run: CommandRunner,
  env?: Readonly<NodeJS.ProcessEnv>,
): Promise<DevinAuthStatus> {
  const hasApiKey = typeof env?.WINDSURF_API_KEY === 'string' && env.WINDSURF_API_KEY.trim().length > 0
  if (binary.length === 0) {
    return hasApiKey
      ? { authenticated: true, method: 'api-key', summary: 'WINDSURF_API_KEY configured', credentialsPath: '' }
      : { authenticated: false, method: 'none', summary: 'Devin CLI not found', credentialsPath: '' }
  }
  try {
    const result = await run([binary, 'auth', 'status'], 15_000, env)
    return parseAuthStatusOutput(result.stdout, result.stderr, result.code, env)
  } catch (error) {
    if (hasApiKey) {
      return { authenticated: true, method: 'api-key', summary: 'WINDSURF_API_KEY configured', credentialsPath: '' }
    }
    return {
      authenticated: false,
      method: 'none',
      summary: error instanceof Error ? error.message : 'Unable to check auth status',
      credentialsPath: '',
    }
  }
}

/**
 * Run the non-intrusive preflight check: locate the `devin` binary and read its version.
 * @param configuredCommand - configured executable path (possibly empty).
 * @param run - optional command runner for `--version`.
 * @param env - merged environment for the ACP process.
 * @param binaryOptions - optional overrides for binary discovery.
 * @returns the preflight report.
 */
export async function runDevinPreflight(
  configuredCommand: string,
  run: CommandRunner | undefined,
  env?: Readonly<NodeJS.ProcessEnv>,
  binaryOptions: ResolveBinaryOptions = {},
): Promise<DevinPreflightReport> {
  const probe = resolveDevinBinary(configuredCommand, { ...binaryOptions, ...(env !== undefined ? { env } : {}) })
  const version = probe.found && run !== undefined ? await readDevinVersion(probe.binary, run, env) : 'unknown'
  return {
    cliFound: probe.found,
    binary: probe.binary,
    binarySource: probe.source,
    version,
    shortVersion: extractShortVersion(version),
    checkedAt: new Date().toISOString(),
  }
}

/**
 * Stable signature of the resolved CLI executable (`realpath:size:mtimeMs`)
 * so persistent catalog caches detect CLI upgrades without spawning ACP.
 * @param binaryPath - resolved `devin` executable path.
 * @returns deterministic signature string.
 */
export function binarySignature(binaryPath: string): string {
  try {
    const real = realpathSync(binaryPath)
    const st = statSync(real)
    return `${real}:${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return binaryPath
  }
}

/**
 * Reap orphan DSH-spawned `devin acp --process-model` processes left with
 * `PPID == 1` after an abrupt host exit.
 * @param options - optional platform and process-table overrides for unit tests.
 * @returns count of signalled orphan processes.
 */
export function reapOrphanDevinProcesses(options?: {
  platform?: NodeJS.Platform
  listProcesses?: () => string
  killPid?: (pid: number) => void
}): number {
  const platform = options?.platform ?? process.platform
  if (platform === 'win32') return 0
  let output = ''
  try {
    output = options?.listProcesses
      ? options.listProcesses()
      : execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 2_000 })
  } catch {
    return 0
  }
  const killPid = options?.killPid ?? ((pid: number) => { process.kill(pid, 'SIGTERM') })
  let reaped = 0
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const cmd = match[3] ?? ''
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || ppid !== 1) continue
    if (!cmd.includes('devin') || !cmd.includes('acp') || !cmd.includes('--process-model')) continue
    try {
      killPid(pid)
      reaped += 1
    } catch {
      // Process exited between ps and kill.
    }
  }
  return reaped
}
