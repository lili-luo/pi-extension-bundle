/**
 * Pi Coding Agent extension entry point for Baidu DuMate (`pi-dumate`).
 * @module pi-dumate
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  getDumateCatalogCachePath,
  getDumateConfigPath,
  getDumateHomeDir,
  getDumateSessionPath,
  loadConfigFile,
} from './config.ts'
import { registerDumateExtension } from './pi-bridge.ts'
import { DumateRuntime, type DumateFallbackNotice } from './runtime.ts'

export type { DumateConfig } from './config.ts'
export type { DumateModel, DumateReasoningSpec } from './catalog.ts'
export type { DumateRuntimeStatus, DumateFallbackNotice } from './runtime.ts'
export const name = 'pi-dumate'

function appendLog(logPath: string, level: 'INFO' | 'WARN', message: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `${new Date().toISOString()} [${level}] ${message}\n`)
  } catch {
    // Logging must never disrupt TUI or print-mode output.
  }
}

/** Pi ExtensionFactory registering the `dumate` provider and `/dumate` command. */
export default function (pi: ExtensionAPI): void {
  const homeDir = getDumateHomeDir()
  const configPath = getDumateConfigPath(homeDir)
  const config = loadConfigFile(configPath)
  const logPath = join(homeDir, 'extension.log')

  let refreshProviderFn: (() => void) | undefined
  let fallbackNoticeFn: ((notice: DumateFallbackNotice) => void) | undefined

  const runtime = new DumateRuntime(config, {
    homeDir,
    sessionPath: getDumateSessionPath(homeDir),
    catalogCachePath: getDumateCatalogCachePath(homeDir),
    log: {
      info: message => appendLog(logPath, 'INFO', message),
      warn: message => appendLog(logPath, 'WARN', message),
    },
    onModelsChanged: () => {
      refreshProviderFn?.()
    },
    onFallbackNotice: (notice) => {
      fallbackNoticeFn?.(notice)
    },
  })

  const bridge = registerDumateExtension(
    pi,
    runtime,
    { config, configPath },
    {
      setFallbackHandler: (handler) => {
        fallbackNoticeFn = handler
      },
    },
  )
  refreshProviderFn = bridge.refreshProvider
}
