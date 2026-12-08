/**
 * Pure Node child-process spawner and helper command runner for `devin acp`,
 * preflight checks, and `devin models list` metadata probes.
 * @module pi-devin-acp/subprocess
 */

import { spawn,                   } from 'node:child_process'
import { homedir } from 'node:os'
                                                            
                                                   

const ACP_STDERR_MAX_BYTES = 64 * 1024
const CMD_STDOUT_MAX_BYTES = 8 * 1024 * 1024
const CMD_STDERR_MAX_BYTES = 256 * 1024
const ACP_KILL_GRACE_MS = 5_000
const CMD_KILL_GRACE_MS = 3_000

function appendBounded(current        , chunk        , maxBytes        )         {
  const combined = current + chunk
  if (Buffer.byteLength(combined, 'utf8') <= maxBytes) return combined
  const buf = Buffer.from(combined, 'utf8')
  let start = buf.length - maxBytes
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8')
}

function terminateChildWithGrace(child              , graceMs        )       {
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
 * Create a Node `child_process.spawn`-backed {@link AcpSpawner} with SIGTERM -> SIGKILL graceful teardown.
 * @returns spawner for `devin acp`.
 */
export function createNodeAcpSpawner()             {
  return (argv, cwd, env)           => {
    const command = argv[0]
    if (command === undefined || command.length === 0) {
      throw new Error('devin-acp: missing ACP command executable')
    }
    const mergedEnv                    = {
      ...process.env,
      ...env,
    }
    const child = spawn(command, argv.slice(1), {
      cwd,
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    if (child.stdin === null || child.stdout === null) {
      terminateChildWithGrace(child, ACP_KILL_GRACE_MS)
      throw new Error('devin-acp: ACP process has no stdio pipes')
    }
    let stderrTail = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk        ) => {
      stderrTail = appendBounded(stderrTail, chunk, ACP_STDERR_MAX_BYTES)
    })

    const exited = new Promise                                                ((resolve) => {
      let settled = false
      const finish = (outcome                                                )       => {
        if (settled) return
        settled = true
        resolve(outcome)
      }
      child.once('exit', (code, signal) => finish({ code, signal }))
      child.once('error', (error       ) => {
        stderrTail = appendBounded(stderrTail, `\n${error.message}`, ACP_STDERR_MAX_BYTES)
        finish({ code: null, signal: error.message })
      })
    })

    const onProcessExit = ()       => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore already-dead child.
        }
      }
    }
    process.once('exit', onProcessExit)
    void exited.finally(() => {
      process.off('exit', onProcessExit)
    })

    return {
      stdin: child.stdin,
      stdout: child.stdout,
      exited,
      terminate: () => terminateChildWithGrace(child, ACP_KILL_GRACE_MS),
      stderrTail: () => stderrTail,
    }
  }
}

/**
 * Create a Node `child_process.spawn`-backed {@link CommandRunner} for helper
 * commands (`--version`, `devin models list`, `devin auth status`).
 * @returns bounded, timeout-enforced command runner.
 */
export function createNodeCommandRunner()                {
  return (argv, timeoutMs, env) => {
    const command = argv[0]
    if (command === undefined || command.length === 0) {
      return Promise.reject(new Error('devin-acp: missing command executable'))
    }
    return new Promise((resolve, reject) => {
      const child = spawn(command, argv.slice(1), {
        cwd: homedir(),
        env: {
          ...process.env,
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      let timer                                           

      const cleanup = ()       => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
      }

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk        ) => {
        stdout = appendBounded(stdout, chunk, CMD_STDOUT_MAX_BYTES)
      })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk        ) => {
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

      child.once('error', (error       ) => {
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


//# sourceURL=../src/subprocess.ts