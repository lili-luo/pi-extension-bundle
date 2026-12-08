/**
 * Pi Coding Agent extension entry point for Devin ACP/Proxy (`pi-devin-acp`).
 * @module pi-devin-acp
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
                                                                   
import { pluginHome } from './accounts.js'
import {
  CONFIG_VERSION,
  getPluginHomeDir,
  loadConfigFile,
  migrateConfig,
  saveConfigFile,
              
} from './config.js'
import { registerDevinExtension, resolveInlineImage } from './pi-bridge.js'
import { reapOrphanDevinProcesses, resolveDevinBinary } from './preflight.js'
import { defaultFetchProto } from './quota.js'
import { DevinRuntime } from './runtime.js'
import { createNodeAcpSpawner, createNodeCommandRunner } from './subprocess.js'

                                         
export const name = 'pi-devin-acp'

function appendLog(logPath        , level                 , message        )       {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `${new Date().toISOString()} [${level}] ${message}\n`)
  } catch {
    // Logging must never disrupt TUI or print-mode output.
  }
}

/** Pi ExtensionFactory registering the Devin ACP/Proxy provider and `/devin` command. */
export default function (pi              )       {
  const loaded = loadConfigFile()
  const migrated = migrateConfig({
    accounts: loaded.config.accounts,
    visibleModels: loaded.config.visibleModels,
    configVersion: loaded.config.configVersion,
  })
  const effectiveConfig         = migrated === undefined
    ? loaded.config
    : {
        ...loaded.config,
        accounts: migrated.accounts,
        visibleModels: migrated.visibleModels,
        configVersion: Math.max(CONFIG_VERSION, migrated.configVersion),
      }

  const logBase = effectiveConfig.home.length > 0 ? pluginHome(effectiveConfig.home) : getPluginHomeDir()
  const logPath = join(logBase, 'extension.log')
  const info = (message        )       => appendLog(logPath, 'INFO', message)
  const warn = (message        )       => appendLog(logPath, 'WARN', message)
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

  let refreshProviderFn                          
  let isSubagentFn                                              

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


//# sourceURL=../src/index.ts