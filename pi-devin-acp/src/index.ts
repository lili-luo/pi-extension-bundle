/**
 * Pi Coding Agent extension entry point for Devin ACP/Proxy (`pi-devin-acp`).
 * @module pi-devin-acp
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { pluginHome } from './accounts.ts'
import {
  CONFIG_VERSION,
  getPluginHomeDir,
  loadConfigFile,
  migrateConfig,
  saveConfigFile,
  type Config,
} from './config.ts'
import { registerDevinExtension, resolveInlineImage } from './pi-bridge.ts'
import { reapOrphanDevinProcesses, resolveDevinBinary } from './preflight.ts'
import { defaultFetchProto } from './quota.ts'
import { DevinRuntime } from './runtime.ts'
import { createNodeAcpSpawner, createNodeCommandRunner } from './subprocess.ts'

export type { Config } from './config.ts'
export const name = 'pi-devin-acp'

function appendLog(logPath: string, level: 'INFO' | 'WARN', message: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `${new Date().toISOString()} [${level}] ${message}\n`)
  } catch {
    // Logging must never disrupt TUI or print-mode output.
  }
}

/** Pi ExtensionFactory registering the Devin ACP/Proxy provider and `/devin` command. */
export default function (pi: ExtensionAPI): void {
  const loaded = loadConfigFile()
  const migrated = migrateConfig({
    accounts: loaded.config.accounts,
    visibleModels: loaded.config.visibleModels,
    configVersion: loaded.config.configVersion,
  })
  const effectiveConfig: Config = migrated === undefined
    ? loaded.config
    : {
        ...loaded.config,
        accounts: migrated.accounts,
        visibleModels: migrated.visibleModels,
        configVersion: Math.max(CONFIG_VERSION, migrated.configVersion),
      }

  const logBase = effectiveConfig.home.length > 0 ? pluginHome(effectiveConfig.home) : getPluginHomeDir()
  const logPath = join(logBase, 'extension.log')
  const info = (message: string): void => appendLog(logPath, 'INFO', message)
  const warn = (message: string): void => appendLog(logPath, 'WARN', message)
  if (loaded.warning !== undefined) warn(loaded.warning)

  const reaped = reapOrphanDevinProcesses()
  if (reaped > 0) info(`devin-acp: reaped ${reaped} orphan Devin ACP process(es)`)

  if (loaded.existed && migrated !== undefined) {
    try {
      saveConfigFile(effectiveConfig, loaded.path)
    } catch (error) {
      warn(`devin-acp: could not persist migrated config: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const configState = {
    config: effectiveConfig,
    configPath: loaded.path,
  }

  let refreshProviderFn: (() => void) | undefined
  let isSubagentFn: ((sessionId: string) => boolean) | undefined

  const runtime = new DevinRuntime({
    command: () => resolveDevinBinary(configState.config.command).binary,
    cwd: () => process.cwd(),
    env: () => ({ ...process.env, ...configState.config.env }),
    spawn: createNodeAcpSpawner(),
    runCommand: createNodeCommandRunner(),
    fetchProto: defaultFetchProto,
    resolveImage: resolveInlineImage,
    log: {
      info,
      warn,
    },
    onModelsChanged: () => {
      refreshProviderFn?.()
    },
    isSubagentSession: sessionId => isSubagentFn?.(sessionId) ?? false,
  }, effectiveConfig)

  const bridge = registerDevinExtension(pi, runtime, configState)
  refreshProviderFn = bridge.refreshProvider
  isSubagentFn = bridge.isSubagentSession
}
