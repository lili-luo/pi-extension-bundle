/**
 * Pi Coding Agent extension entrypoint for `pi-mistral-pool`.
 *
 * Registers the `mistral-vibe` provider (9-model editable catalog + `streamSimple`
 * dual-mode ACP/Direct bridge), the `/mistral` interactive & CLI management command,
 * footer status indicator, and clean `session_shutdown` teardown.
 * @module pi-mistral-pool
 */

import { effectiveModels, toPiModelConfig } from './adapter.js'
import { createPiStreamBridge } from './pi-bridge.js'
import {
  DEFAULT_DISPLAY_NAME,
  DEFAULT_PORT,
  DEFAULT_PROVIDER,
  addKey,
  addModel,
  deleteKey,
  disableKey,
  eligibleKeysForMode,
  enableKey,
  maskKey,
  probeAllBilling,
  probeKeysBilling,
  readStoreSync,
  removeModel,
  resetModels,
  resolvePoolPaths,
  updateKeySchedule,
} from './pool-store.js'
import { createPoolRuntime } from './proxy.js'

export * from './adapter.js'
export * from './direct-stream.js'
export * from './image-budget.js'
export * from './pool-store.js'
export * from './proxy.js'
export * from './pi-bridge.js'
export { VibeAcpRuntime, AcpError, buildVibeChildEnv, prepareRunnerVibeHome, reapOrphanVibeProcesses, resolveModelSpec, resolveVibeBinary, resolveVibeEffort, vibeGroupName, vibeProgrammaticNames } from './acp-runtime.js'
export { McpBridge } from './mcp-bridge.js'
export { JsonRpcClosedError, JsonRpcPeer, JsonRpcRemoteError } from './jsonrpc.js'

const STATUS_KEY = 'mistral-pool'
const SUBCOMMANDS = ['status', 'mode', 'keys', 'models', 'import-dsh']

function formatMoney(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  return `$${Number(value).toFixed(2)}`
}

function formatKeyLine(k) {
  const rem = k.remainingUsd === null ? 'unpriced' : formatMoney(k.remainingUsd)
  const meta = [k.kind, k.status, `${rem}/${formatMoney(k.faceUsd)}`, `P${k.priority}·W${k.weight}`]
  if (k.account) meta.push(k.account)
  if (k.memo) meta.push(k.memo)
  return `${k.id} (${k.masked}) [${meta.join(' | ')}]`
}

function formatStatusText(runtime, providerId) {
  const state = runtime.getPublicState()
  const store = runtime.getStore()
  const mode = state.mode === 'direct' ? 'Direct' : 'ACP'
  const keys = state.keys || []
  const eligible = eligibleKeysForMode(store.keys, { mode: state.mode, directKeyScope: state.directKeyScope })
  const lines = [
    `Provider: ${providerId} | Mode: ${mode} | Proxy: http://127.0.0.1:${state.port}/v1`,
    `Keys: ${eligible.length} eligible / ${keys.length} total (Vibe ACP: ${keys.filter((k) => k.kind === 'vibe' && k.status === 'active').length}, Studio: ${keys.filter((k) => k.kind === 'studio' && k.status === 'active').length})`,
    `ACP: ${state.acp?.available ? `vibe-acp ready (${state.acp.liveSessions} live)` : 'vibe-acp not found'} | Models: ${state.models.length}`,
  ]
  if (keys.length > 0) {
    lines.push('--- Keys ---')
    for (const k of keys) lines.push(`  ${formatKeyLine(k)}`)
  }
  return lines.join('\n')
}

function formatFooterStatus(runtime) {
  const store = runtime.getStore()
  const mode = store.mode === 'direct' ? 'direct' : 'acp'
  const eligible = eligibleKeysForMode(store.keys, {
    mode,
    directKeyScope: store.directKeyScope ?? 'auto',
  })
  if (mode === 'direct') {
    return `Mistral: Direct :${runtime.port} (${eligible.length} key${eligible.length === 1 ? '' : 's'})`
  }
  return `Mistral: ACP (${eligible.length} Vibe key${eligible.length === 1 ? '' : 's'})`
}

function parseTokens(args) {
  const trimmed = String(args ?? '').trim()
  return trimmed ? trimmed.split(/\s+/) : []
}

/**
 * Register `pi-mistral-pool` into a Pi `ExtensionAPI` instance.
 * @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi
 * @param {Record<string, any>} [config]
 */
export function registerMistralPool(pi, config = {}) {
  const paths = resolvePoolPaths(config)
  const providerId = String(config.provider || process.env.PI_MISTRAL_POOL_PROVIDER || DEFAULT_PROVIDER).trim() || DEFAULT_PROVIDER
  const displayName = String(config.displayName || DEFAULT_DISPLAY_NAME).trim() || DEFAULT_DISPLAY_NAME

  const initialStore = readStoreSync(paths)
  const initialPort = Number.isInteger(initialStore.port) && initialStore.port >= 0 ? initialStore.port : DEFAULT_PORT

  const runtime = createPoolRuntime({
    ...config,
    home: paths.home,
    configFile: paths.storeFile,
    cacheDir: paths.cacheDir,
    provider: providerId,
    displayName,
  })

  let activeSessionId
  let lastNotifiedPort = initialPort

  const bridge = createPiStreamBridge(runtime, {
    getFallbackSessionId: () => activeSessionId,
  })

  const buildPiModels = (storeObj) =>
    effectiveModels(storeObj)
      .filter((m) => m.enabled !== false)
      .map((m) => toPiModelConfig(m))

  const buildProviderConfig = (storeObj, port) => ({
    name: displayName,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'mistral-pool-managed',
    api: 'mistral-pool',
    models: buildPiModels(storeObj),
    refreshModels: async (refreshCtx) => {
      const store = refreshCtx?.allowNetwork === false
        ? readStoreSync(paths)
        : await runtime.reloadStore()
      if (refreshCtx?.allowNetwork && refreshCtx?.force) {
        const usable = (store.keys ?? []).filter((k) => k?.status === 'active')
        if (usable.length > 0) {
          await runtime.discoverModels({ signal: refreshCtx.signal, timeoutMs: 6_000 }).catch(() => null)
        }
      }
      return buildPiModels(store)
    },
    streamSimple: (model, context, options) => bridge.streamSimple(model, context, options),
  })

  const syncProvider = () => {
    const store = runtime.getStore()
    lastNotifiedPort = runtime.port
    pi.registerProvider(providerId, buildProviderConfig(store, runtime.port))
  }

  runtime.onModelsUpdated(() => {
    syncProvider()
  })

  pi.registerProvider(providerId, buildProviderConfig(initialStore, initialPort))

  const updateFooterStatus = (ctx) => {
    if (!ctx?.ui?.setStatus) return
    if (ctx.model?.provider === providerId) {
      ctx.ui.setStatus(STATUS_KEY, formatFooterStatus(runtime))
    } else {
      ctx.ui.setStatus(STATUS_KEY, undefined)
    }
  }

  pi.on('session_start', async (_event, ctx) => {
    activeSessionId = ctx?.sessionManager?.getSessionId?.() || activeSessionId
    try {
      await runtime.start()
      if (runtime.port !== lastNotifiedPort) {
        syncProvider()
      }
    } catch {
      /* errors surface when streaming or checking status */
    }
    updateFooterStatus(ctx)
  })

  pi.on('model_select', (_event, ctx) => {
    updateFooterStatus(ctx)
  })

  pi.on('session_shutdown', async (_event, ctx) => {
    ctx?.ui?.setStatus?.(STATUS_KEY, undefined)
    await runtime.dispose()
  })

  const confirmIfUI = async (ctx, title, message) => {
    if (!ctx?.hasUI || typeof ctx?.ui?.confirm !== 'function') return true
    return ctx.ui.confirm(title, message)
  }

  const pickKeyId = async (ctx, title, filterFn = () => true) => {
    const keys = (runtime.getPublicState().keys || []).filter(filterFn)
    if (keys.length === 0) {
      ctx.ui.notify('没有符合条件的 Key', 'warning')
      return undefined
    }
    const labels = keys.map((k) => formatKeyLine(k))
    const picked = await ctx.ui.select(title, labels)
    if (!picked) return undefined
    return keys[labels.indexOf(picked)]?.id
  }

  const runKeysSubcommand = async (rest, ctx) => {
    await runtime.ensure()
    const store = runtime.getStore()
    const sub = (rest[0] || 'list').toLowerCase()

    if (sub === 'list') {
      const keys = runtime.getPublicState().keys || []
      if (keys.length === 0) {
        ctx.ui.notify('Mistral Key 池为空。运行 /mistral keys add 添加 Key，或 /mistral import-dsh 从 DSH 导入。', 'info')
        return
      }
      ctx.ui.notify(keys.map((k) => formatKeyLine(k)).join('\n'), 'info')
      return
    }

    if (sub === 'add') {
      let rawKey = rest[1]
      let faceUsd = rest[2]
      let kind = rest[3]
      let account = rest[4] ?? ''
      let memo = rest[5] ?? ''
      let priority = rest[6] ?? 0
      let weight = rest[7] ?? 1
      if (!rawKey) {
        if (!ctx.hasUI) {
          ctx.ui.notify('用法: /mistral keys add <apiKey> [faceUsd] [vibe|studio] [account] [memo] [priority] [weight]', 'warning')
          return
        }
        rawKey = await ctx.ui.input('Mistral API Key', '粘贴 API Key')
        if (!rawKey) return
        const tierChoice = await ctx.ui.select('选择额度档位', ['$300 · Vibe (ACP)', '$30 · Studio (Direct)', 'Custom'])
        if (!tierChoice) return
        if (tierChoice.startsWith('$300')) {
          faceUsd = 300
          kind = 'vibe'
        } else if (tierChoice.startsWith('$30')) {
          faceUsd = 30
          kind = 'studio'
        } else {
          faceUsd = await ctx.ui.input('面值 (USD)', '300')
          kind = await ctx.ui.select('池类型', ['vibe', 'studio'])
        }
        account = (await ctx.ui.input('账号 (选填)', 'someone@example.com')) ?? ''
        memo = (await ctx.ui.input('备注 (选填)', 'Pro')) ?? ''
      }
      const added = addKey(store, { key: rawKey, faceUsd, kind, account, memo, priority, weight })
      runtime.alignCurrentCursor()
      await runtime.saveNow()
      updateFooterStatus(ctx)
      ctx.ui.notify(`已添加 ${added.id} (${maskKey(added.key)}, $${added.faceUsd}, ${added.kind})`, 'info')
      return
    }

    if (sub === 'remove' || sub === 'delete' || sub === 'rm') {
      const id = rest[1] || (ctx.hasUI ? await pickKeyId(ctx, '选择要删除的 Key') : undefined)
      if (!id) {
        ctx.ui.notify('用法: /mistral keys remove <keyId>', 'warning')
        return
      }
      const ok = await confirmIfUI(ctx, '删除 Key', `确认删除 ${id}？`)
      if (!ok) return
      const removed = deleteKey(store, id)
      runtime.alignCurrentCursor()
      runtime.acpRuntime.evictIdleSessions()
      await runtime.saveNow()
      updateFooterStatus(ctx)
      ctx.ui.notify(`已删除 ${removed.id} (${maskKey(removed.key)})`, 'info')
      return
    }

    if (sub === 'enable') {
      const id = rest[1] || (ctx.hasUI ? await pickKeyId(ctx, '选择要启用的 Key', (k) => k.status !== 'active') : undefined)
      if (!id) {
        ctx.ui.notify('用法: /mistral keys enable <keyId>', 'warning')
        return
      }
      const rec = enableKey(store, id)
      runtime.alignCurrentCursor()
      await runtime.saveNow()
      updateFooterStatus(ctx)
      ctx.ui.notify(`已启用 ${rec.id} (${maskKey(rec.key)})`, 'info')
      return
    }

    if (sub === 'disable') {
      const id = rest[1] || (ctx.hasUI ? await pickKeyId(ctx, '选择要停用的 Key', (k) => k.status === 'active') : undefined)
      if (!id) {
        ctx.ui.notify('用法: /mistral keys disable <keyId>', 'warning')
        return
      }
      const rec = disableKey(store, id)
      runtime.alignCurrentCursor()
      runtime.acpRuntime.evictIdleSessions()
      await runtime.saveNow()
      updateFooterStatus(ctx)
      ctx.ui.notify(`已停用 ${rec.id} (${maskKey(rec.key)})`, 'info')
      return
    }

    if (sub === 'schedule') {
      const id = rest[1] || (ctx.hasUI ? await pickKeyId(ctx, '选择要调整调度的 Key') : undefined)
      if (!id) {
        ctx.ui.notify('用法: /mistral keys schedule <keyId> <priority> [weight]', 'warning')
        return
      }
      let priority = rest[2]
      let weight = rest[3]
      if (priority === undefined && ctx.hasUI) {
        priority = await ctx.ui.input('优先级 (整数，越大越优先)', '0')
        weight = await ctx.ui.input('权重 (大于 0 的数字)', '1')
      }
      const rec = updateKeySchedule(store, id, { priority, weight })
      runtime.alignCurrentCursor()
      await runtime.saveNow()
      ctx.ui.notify(`已更新 ${rec.id} 调度：priority=${rec.priority}, weight=${rec.weight}`, 'info')
      return
    }

    if (sub === 'probe') {
      const faceArg = rest[1]
      let result
      if (faceArg !== undefined) {
        const face = Number(faceArg)
        const targets = (store.keys ?? []).filter((k) => Number(k?.faceUsd || 0) === face)
        result = await probeKeysBilling(store, targets, { upstream: store.upstream })
      } else {
        result = await probeAllBilling(store, { upstream: store.upstream })
      }
      await runtime.saveNow()
      ctx.ui.notify(`探测完成：${result.credits}/${result.probed} 个 Key 返回官方余额${result.plans.length ? ` (plans: ${result.plans.join(', ')})` : ''}`, 'info')
      return
    }

    ctx.ui.notify('未知子命令。可用: list, add, remove, enable, disable, schedule, probe', 'warning')
  }

  const runModelsSubcommand = async (rest, ctx) => {
    await runtime.ensure()
    const store = runtime.getStore()
    const sub = (rest[0] || 'list').toLowerCase()

    if (sub === 'list') {
      const list = effectiveModels(store)
      const lines = list.map((m) =>
        `${m.id} — ${m.name} [ctx=${m.contextWindow}, maxOut=${m.maxTokens}, input=${m.input.join('/')}, efforts=${m.efforts?.join(',') || 'none'}]`,
      )
      ctx.ui.notify(lines.join('\n'), 'info')
      return
    }

    if (sub === 'add') {
      let id = rest[1]
      let name = rest[2]
      let contextWindow = rest[3]
      let maxTokens = rest[4]
      if (!id) {
        if (!ctx.hasUI) {
          ctx.ui.notify('用法: /mistral models add <id> [name] [contextWindow] [maxTokens]', 'warning')
          return
        }
        id = await ctx.ui.input('模型 ID', 'mistral-large-latest')
        if (!id) return
        name = (await ctx.ui.input('显示名称 (留空使用预设)', '')) || undefined
      }
      const added = addModel(store, { id, name, contextWindow, maxTokens })
      await runtime.saveNow()
      syncProvider()
      ctx.ui.notify(`已添加模型 ${added.id} (${added.name})`, 'info')
      return
    }

    if (sub === 'remove' || sub === 'delete' || sub === 'rm') {
      const current = effectiveModels(store)
      let id = rest[1]
      if (!id && ctx.hasUI) {
        id = await ctx.ui.select('选择要删除的模型', current.map((m) => m.id))
      }
      if (!id) {
        ctx.ui.notify('用法: /mistral models remove <modelId>', 'warning')
        return
      }
      const removed = removeModel(store, id)
      await runtime.saveNow()
      syncProvider()
      ctx.ui.notify(`已移除模型 ${removed.id}`, 'info')
      return
    }

    if (sub === 'reset') {
      const ok = await confirmIfUI(ctx, '重置模型目录', '确认恢复为内置 9 款默认模型？')
      if (!ok) return
      const defaults = resetModels(store)
      await runtime.saveNow()
      syncProvider()
      ctx.ui.notify(`已重置为 ${defaults.length} 款默认模型`, 'info')
      return
    }

    if (sub === 'discover') {
      const discovered = await runtime.discoverModels()
      const existingIds = new Set(effectiveModels(store).map((m) => m.id))
      const missing = discovered.filter((d) => !existingIds.has(d.id))
      const summary = `上游共发现 ${discovered.length} 个模型（目录外新增 ${missing.length} 个）`
      if (rest.includes('--add') || (ctx.hasUI && missing.length > 0 && await ctx.ui.confirm('导入发现的模型', `${summary}，是否全部加入目录？`))) {
        let added = 0
        for (const entry of missing) {
          addModel(store, entry)
          added += 1
        }
        await runtime.saveNow()
        syncProvider()
        ctx.ui.notify(`${summary}，已加入 ${added} 个模型。`, 'info')
      } else {
        ctx.ui.notify(`${summary}\n${discovered.map((m) => m.id).join(', ')}`, 'info')
      }
      return
    }

    ctx.ui.notify('未知子命令。可用: list, add, remove, reset, discover', 'warning')
  }

  const runCommand = async (args, ctx) => {
    await runtime.start().catch(() => runtime.ensure())
    const tokens = parseTokens(args)
    const cmd = (tokens[0] || '').toLowerCase()

    if (!cmd) {
      if (!ctx.hasUI) {
        ctx.ui.notify(formatStatusText(runtime, providerId), 'info')
        return
      }
      const choice = await ctx.ui.select(`Mistral Pool (${runtime.getMode().toUpperCase()})`, [
        'Status',
        `Switch mode (current: ${runtime.getMode()})`,
        'Keys: list',
        'Keys: add',
        'Keys: enable',
        'Keys: disable',
        'Keys: schedule',
        'Keys: remove',
        'Keys: probe billing',
        'Models: list',
        'Models: add',
        'Models: remove',
        'Models: discover (/v1/models)',
        'Models: reset defaults',
        'Import from DSH (~/.dsh/mistral-pool.json)',
      ])
      if (!choice) return
      if (choice === 'Status') return runCommand('status', ctx)
      if (choice.startsWith('Switch mode')) {
        const nextMode = await ctx.ui.select('选择调用路由', ['acp', 'direct'])
        if (nextMode) return runCommand(`mode ${nextMode}`, ctx)
        return
      }
      if (choice === 'Keys: list') return runCommand('keys list', ctx)
      if (choice === 'Keys: add') return runCommand('keys add', ctx)
      if (choice === 'Keys: enable') return runCommand('keys enable', ctx)
      if (choice === 'Keys: disable') return runCommand('keys disable', ctx)
      if (choice === 'Keys: schedule') return runCommand('keys schedule', ctx)
      if (choice === 'Keys: remove') return runCommand('keys remove', ctx)
      if (choice === 'Keys: probe billing') return runCommand('keys probe', ctx)
      if (choice === 'Models: list') return runCommand('models list', ctx)
      if (choice === 'Models: add') return runCommand('models add', ctx)
      if (choice === 'Models: remove') return runCommand('models remove', ctx)
      if (choice.startsWith('Models: discover')) return runCommand('models discover', ctx)
      if (choice === 'Models: reset defaults') return runCommand('models reset', ctx)
      if (choice.startsWith('Import from DSH')) return runCommand('import-dsh', ctx)
      return
    }

    if (cmd === 'status') {
      ctx.ui.notify(formatStatusText(runtime, providerId), 'info')
      return
    }

    if (cmd === 'mode') {
      let target = tokens[1]?.toLowerCase()
      if (!target && ctx.hasUI) {
        target = await ctx.ui.select(`当前模式：${runtime.getMode()}`, ['acp', 'direct'])
        if (!target) return
      }
      if (!target) {
        ctx.ui.notify(`当前路由模式：${runtime.getMode()}`, 'info')
        return
      }
      if (target !== 'acp' && target !== 'direct') {
        ctx.ui.notify('模式仅支持 acp 或 direct', 'error')
        return
      }
      const next = await runtime.setMode(target)
      updateFooterStatus(ctx)
      ctx.ui.notify(`Mistral 路由已切换为：${next}`, 'info')
      return
    }

    if (cmd === 'keys') {
      await runKeysSubcommand(tokens.slice(1), ctx)
      return
    }

    if (cmd === 'models') {
      await runModelsSubcommand(tokens.slice(1), ctx)
      return
    }

    if (cmd === 'import-dsh') {
      const sourceFile = tokens[1]
      const ok = await confirmIfUI(
        ctx,
        '从 DSH 导入密钥池',
        `将从 ${sourceFile || '~/.dsh/mistral-pool.json'} 合并 Key 到当前 Pi 池（不覆盖已有 Key 与端口），确认继续？`,
      )
      if (!ok) return
      const res = await runtime.importFromDsh(sourceFile ? { sourceFile } : {})
      syncProvider()
      updateFooterStatus(ctx)
      ctx.ui.notify(
        `导入完成：新增 ${res.importedKeys} 个 Key，跳过重复 ${res.skippedDuplicates} 个（共 ${res.totalKeys} 个）`,
        'info',
      )
      return
    }

    ctx.ui.notify(`未知命令 "${cmd}"。可用: ${SUBCOMMANDS.join(', ')}`, 'warning')
  }

  pi.registerCommand('mistral', {
    description: 'Manage Mistral Vibe multi-key pool, ACP/Direct mode, and models',
    getArgumentCompletions: (prefix) => {
      const trimmed = String(prefix ?? '').trimStart()
      const parts = trimmed.split(/\s+/)
      if (parts.length <= 1) {
        const matches = SUBCOMMANDS.filter((s) => s.startsWith(parts[0] || ''))
        return matches.length > 0 ? matches.map((s) => ({ value: s, label: s })) : null
      }
      const head = parts[0]
      const subPrefix = parts[1] || ''
      const subMap = {
        mode: ['acp', 'direct'],
        keys: ['list', 'add', 'remove', 'enable', 'disable', 'schedule', 'probe'],
        models: ['list', 'add', 'remove', 'reset', 'discover'],
      }
      const choices = subMap[head]
      if (!choices) return null
      const filtered = choices.filter((c) => c.startsWith(subPrefix))
      return filtered.length > 0 ? filtered.map((c) => ({ value: `${head} ${c}`, label: c })) : null
    },
    handler: async (args, ctx) => {
      try {
        await runCommand(args, ctx)
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error')
      }
    },
  })

  return { runtime, bridge, providerId, syncProvider }
}

/** Pi Coding Agent extension default factory. */
export default function (pi) {
  return registerMistralPool(pi)
}
