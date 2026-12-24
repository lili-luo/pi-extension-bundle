/**
 * Pi Coding Agent extension entry point for Qoder Intl ACP (`pi-qoder-acp`).
 * @module pi-qoder-acp
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { loadConfigFile, getPluginHomeDir } from './config.ts'
import { createQoderCheckinService, registerQoderExtension, resolveInlineImage } from './pi-bridge.ts'
import { reapOrphanQoderProcesses } from './preflight.ts'
import { QoderRuntime } from './runtime.ts'
import { createNodeAcpSpawner, createNodeCommandRunner } from './subprocess.ts'

export type { Config } from './config.ts'
export { QoderCheckinService } from './checkin.ts'
export { QoderRuntime } from './runtime.ts'
export { FALLBACK_MODELS } from './catalog.ts'
export const name = 'pi-qoder-acp'

/** Check-in timer cadence; the service schedule decides whether a tick runs. */
const CHECKIN_TICK_MS = 60_000
/** First tick after load, so a missed slot (sleep, restart) catches up promptly. */
const CHECKIN_BOOT_DELAY_MS = 15_000

function appendLog(logPath: string, level: 'INFO' | 'WARN', message: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `${new Date().toISOString()} [${level}] ${message}\n`)
  } catch {
    // Logging must never disrupt Pi's TUI or print mode.
  }
}

/** Pi `ExtensionFactory` registering Qoder Intl provider and `/qoder` command. */
export default function (pi: ExtensionAPI): void {
  const loaded = loadConfigFile()
  const effectiveConfig = loaded.config
  const logPath = join(getPluginHomeDir(), 'extension.log')
  const info = (message: string): void => appendLog(logPath, 'INFO', message)
  const warn = (message: string): void => appendLog(logPath, 'WARN', message)
  if (loaded.warning !== undefined) warn(loaded.warning)

  try {
    const reaped = reapOrphanQoderProcesses()
    if (reaped > 0) info(`pi-qoder-acp: reaped ${reaped} orphan Qoder ACP process(es)`)
  } catch {
    // Process reaping is best-effort only.
  }

  const configState = {
    config: effectiveConfig,
    configPath: loaded.path,
  }

  let refreshProviderFn: (() => void) | undefined
  let isSubagentFn: ((sessionId: string) => boolean) | undefined

  const runtime = new QoderRuntime({
    config: effectiveConfig,
    spawnAcp: createNodeAcpSpawner(effectiveConfig.site, effectiveConfig.extraEnv),
    runCommand: createNodeCommandRunner(effectiveConfig.site, effectiveConfig.extraEnv),
    readImage: resolveInlineImage,
    canReadImages: () => true,
    log: { info, warn },
    onModelsChanged: () => {
      refreshProviderFn?.()
    },
    isSubagentSession: sessionId => isSubagentFn?.(sessionId) ?? false,
  })

  const checkin = createQoderCheckinService(runtime, configState)
  let checkinDisposed = false
  const tickCheckin = (): void => {
    if (checkinDisposed) return
    void checkin.tick().catch(() => {
      if (!checkinDisposed) warn('pi-qoder-acp: daily check-in tick failed')
    })
  }
  const bootCheckinTimer = setTimeout(tickCheckin, CHECKIN_BOOT_DELAY_MS)
  const checkinTimer = setInterval(tickCheckin, CHECKIN_TICK_MS)
  bootCheckinTimer.unref?.()
  checkinTimer.unref?.()
  let checkinDisposePromise: Promise<void> | undefined
  const disposeCheckin = (): Promise<void> => {
    checkinDisposed = true
    clearTimeout(bootCheckinTimer)
    clearInterval(checkinTimer)
    checkinDisposePromise ??= checkin.dispose()
    return checkinDisposePromise
  }

  const bridge = registerQoderExtension(pi, runtime, configState, {
    checkin: { service: checkin, stateDir: runtime.status().configDir, dispose: disposeCheckin },
  })
  refreshProviderFn = bridge.refreshProvider
  isSubagentFn = bridge.isSubagentSession

  if (effectiveConfig.warmup) {
    void runtime.warmupOnBoot().catch((error: unknown) => {
      warn(`pi-qoder-acp: startup warmup failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
}
