/**
 * Pure Node child-process spawner and helper command runner for `qoder --acp`
 * (and `qoder login` / `status` / `--version` preflight commands).
 * @module pi-qoder-acp/subprocess
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import type { AcpChild, AcpSpawner } from './acp-process.ts'
import type { CommandRunner } from './preflight.ts'
import { childEnvironment, resolveWindowsQoderArgv } from './preflight.ts'
import { withSiteEnvironment, type QoderSite } from './site.ts'

const ACP_STDERR_MAX_BYTES = 64 * 1024
const CMD_STDOUT_MAX_BYTES = 8 * 1024 * 1024
const CMD_STDERR_MAX_BYTES = 256 * 1024
const ACP_KILL_GRACE_MS = 5_000
const CMD_KILL_GRACE_MS = 3_000

function appendBounded(current: string, chunk: string, maxBytes: number): string {
  const combined = current + chunk
  if (Buffer.byteLength(combined, 'utf8') <= maxBytes) return combined
  const buf = Buffer.from(combined, 'utf8')
  let start = buf.length - maxBytes
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8')
}

function cleanStringEnv(input: NodeJS.ProcessEnv | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(input ?? {})) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

/**
 * Apply site-scoped isolation environment over `process.env`:
 * `childEnvironment` tombstones non-allowlisted ambient entries, and
 * `withSiteEnvironment` forces plain-file credential storage and disables lazy MCP.
 */
function buildChildEnv(site: QoderSite, extraEnv: Record<string, string>, overlay?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const overrides = withSiteEnvironment(childEnvironment(site, cleanStringEnv({ ...extraEnv, ...cleanStringEnv(overlay) })), site)
  const merged: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete merged[key]
    else merged[key] = value
  }
  delete merged.QODER_MCP_LAZY
  delete merged.QODERCN_MCP_LAZY
  merged.QODER_FORCE_FILE_STORAGE = 'true'
  return merged
}

/** Live children tracked by one shared process-exit hook (avoids listener-per-child warnings). */
const liveChildren = new Set<ChildProcess>()
let processExitHookInstalled = false

function trackChildUntilExit(child: ChildProcess): void {
  liveChildren.add(child)
  if (!processExitHookInstalled) {
    processExitHookInstalled = true
    process.once('exit', () => {
      for (const child of liveChildren) {
        try {
          child.kill('SIGTERM')
        } catch {
          // Already exited.
        }
      }
    })
  }
}

function terminateChildWithGrace(child: ChildProcess, graceMs: number): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Child exited concurrently.
      }
    }
  }, graceMs)
  timer.unref?.()
  child.once('exit', () => clearTimeout(timer))
}

/**
 * Create a Node `child_process.spawn`-backed {@link AcpSpawner} for `qoder --acp`
 * and headless `qoder login` children, with per-account env overlays, Windows
 * `.cmd` shim unwrapping, and SIGTERM -> SIGKILL graceful teardown.
 */
export function createNodeAcpSpawner(site: QoderSite = 'intl', extraEnv: Record<string, string> = {}): AcpSpawner {
  return (argv, cwd, env): AcpChild => {
    const resolvedArgv = resolveWindowsQoderArgv(argv)
    const command = resolvedArgv[0]
    if (command === undefined || command.length === 0) {
      throw new Error('qoder-acp: missing ACP command executable')
    }
    const mergedEnv = buildChildEnv(site, extraEnv, env)
    const child = spawn(command, resolvedArgv.slice(1), {
      cwd,
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    if (child.stdin === null || child.stdout === null) {
      terminateChildWithGrace(child, ACP_KILL_GRACE_MS)
      throw new Error('qoder-acp: ACP process has no stdio pipes')
    }
    let stderrTail = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = appendBounded(stderrTail, chunk, ACP_STDERR_MAX_BYTES)
    })

    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      let settled = false
      const finish = (outcome: { code: number | null; signal: string | null }): void => {
        if (settled) return
        settled = true
        resolve(outcome)
      }
      child.once('exit', (code, signal) => finish({ code, signal }))
      child.once('error', (error: Error) => {
        stderrTail = appendBounded(stderrTail, `\n${error.message}`, ACP_STDERR_MAX_BYTES)
        finish({ code: null, signal: error.message })
      })
    })

    trackChildUntilExit(child)
    child.once('exit', () => { liveChildren.delete(child) })
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      exited,
      terminate: () => terminateChildWithGrace(child, ACP_KILL_GRACE_MS),
      kill: () => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        } catch {
          // Already exited.
        }
      },
      stderrTail: () => stderrTail,
    }
  }
}

/**
 * Alias of {@link createNodeAcpSpawner}; headless `qoder login` processes use the
 * same stdio/argv environment pipeline.
 */
export function createNodeLoginSpawner(site: QoderSite = 'intl', extraEnv: Record<string, string> = {}): AcpSpawner {
  return createNodeAcpSpawner(site, extraEnv)
}

/**
 * Create a Node `child_process.spawn`-backed {@link CommandRunner} for helper
 * commands (`qoder --version`, `qoder status`).
 */
export function createNodeCommandRunner(site: QoderSite = 'intl', extraEnv: Record<string, string> = {}): CommandRunner {
  return (argv, timeoutMs, env) => {
    const resolvedArgv = resolveWindowsQoderArgv(argv)
    const command = resolvedArgv[0]
    if (command === undefined || command.length === 0) {
      return Promise.reject(new Error('qoder-acp: missing command executable'))
    }
    return new Promise((resolve, reject) => {
      const child = spawn(command, resolvedArgv.slice(1), {
        cwd: homedir(),
        env: buildChildEnv(site, extraEnv, env),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
      }

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        stdout = appendBounded(stdout, chunk, CMD_STDOUT_MAX_BYTES)
      })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        stderr = appendBounded(stderr, chunk, CMD_STDERR_MAX_BYTES)
      })

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return
          settled = true
          terminateChildWithGrace(child, CMD_KILL_GRACE_MS)
          reject(new Error(`command timed out after ${timeoutMs}ms: ${command}`))
        }, timeoutMs)
        timer.unref?.()
      }

      child.once('error', (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      })

      child.once('close', (code) => {
        if (settled) return
        settled = true
        cleanup()
        resolve({ code, stdout, stderr })
      })
    })
  }
}
