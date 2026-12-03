/**
 * Loopback HTTP proxy, admin surface (`/__pool/*`), fallback web dashboard, and
 * unified pool runtime controller for `pi-mistral-pool`.
 *
 * Binds `127.0.0.1` on the configured port (default `28402`) and automatically
 * retries on port `0` (ephemeral loopback port) if `EADDRINUSE` occurs.
 * @module pi-mistral-pool/proxy
 */

import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { REQUEST_IMAGE_MAX_BYTES, VibeAcpRuntime } from './acp-runtime.js'
import { MistralAdapter, effectiveModels, resolveMaxRequestImages } from './adapter.js'
import { streamDirectResponses } from './direct-stream.js'
import {
  DEFAULT_DISPLAY_NAME,
  DEFAULT_PORT,
  DEFAULT_PROVIDER,
  DEFAULT_UPSTREAM,
  addKey,
  addModel,
  affinityOf,
  applyUsage,
  billingDueAt,
  createUsageTap,
  deleteKey,
  deriveBlendedRate,
  disableKey,
  discoverUpstreamModels,
  eligibleKeysForMode,
  emptyStore,
  enableKey,
  exhaust,
  importFromDshStore,
  isKeyExhausted,
  keyKindOf,
  keyPriorityOf,
  keyWeightOf,
  leastLoaded,
  loadStore,
  maskKey,
  migratePricing,
  probeAllBilling,
  probeKeysBilling,
  publicState,
  rebase,
  removeModel,
  resetModels,
  resolvePoolPaths,
  resolvePrice,
  saveStore,
  selectKey,
  updateKey,
  updateKeySchedule,
  updateModel,
} from './pool-store.js'

/** Filter request headers down to what may be forwarded upstream. */
export function forwardableHeaders(headers, apiKey) {
  const blocked = new Set([
    'host',
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'content-length',
    'accept-encoding',
  ])
  const out = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (blocked.has(name.toLowerCase())) continue
    if (name.toLowerCase() === 'authorization') continue
    if (value === undefined) continue
    out[name] = value
  }
  out.authorization = `Bearer ${apiKey}`
  out['accept-encoding'] = 'identity'
  return out
}

/** Whether an origin may talk to the loopback admin surface or `/v1` proxy. */
export function isAllowedOrigin(origin) {
  if (!origin) return true
  try {
    const url = new URL(origin)
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname === '::1'
  } catch {
    return false
  }
}

/** Parse an HTTP request target against a loopback base; returns null on malformed targets. */
export function parseRequestUrl(rawUrl) {
  try {
    return new URL(rawUrl ?? '/', 'http://127.0.0.1')
  } catch {
    return null
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

async function readBody(req, maxBytes = 32 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw new Error('payload too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const DASHBOARD = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>Mistral Key 池</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark;--bg:#f7f7f8;--card:#fff;--line:#e6e6ea;--ink:#1c1c1e;--dim:#6b6b70;--ok:#12855b;--warn:#b25a00;--bad:#c22}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--card:#1e1e21;--line:#2c2c30;--ink:#ececf1;--dim:#9a9aa2}}
body{margin:0;padding:28px;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
h1{font-size:18px;margin:0 0 4px}p.sub{margin:0 0 18px;color:var(--dim);font-size:12px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{padding:9px 12px;text-align:left;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
th{font-weight:600;color:var(--dim);font-size:12px;background:color-mix(in srgb,var(--card) 92%,var(--ink))}
tr:last-child td{border-bottom:0}
td.num{text-align:right}
.tag{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;border:1px solid currentColor}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.muted{color:var(--dim)}
button{font:inherit;padding:3px 9px;border-radius:7px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer}
button:hover{border-color:var(--dim)}
.bar{height:6px;border-radius:3px;background:var(--line);overflow:hidden;min-width:90px}
.bar>i{display:block;height:100%;background:var(--ok)}
.add-card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:14px;display:none}
.add-card.open{display:block}
.add-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.add-row input,.add-row select{font:inherit;padding:4px 8px;border-radius:6px;border:1px solid var(--line);background:transparent;color:inherit}
.add-err{color:var(--bad);font-size:12px;margin-top:6px;min-height:16px}
</style></head><body>
<h1>Mistral Key 池</h1>
<p class="sub">
  <span style="display:inline-flex;gap:4px;margin-right:6px;vertical-align:middle">
    <button id="mode-acp" data-act="set-mode" data-mode="acp">ACP (vibe-acp)</button>
    <button id="mode-direct" data-act="set-mode" data-mode="direct">直连 (HTTP API)</button>
  </span>
  <span id="acp-status" class="muted"></span>
  <button id="toggle-add">+ 新增 Key</button></p>
<form id="add-card" class="add-card">
  <div class="add-row">
    <input id="f-key" type="password" placeholder="粘贴 Mistral API Key" style="flex:2 1 220px" autocomplete="off">
    <input id="f-face" type="number" min="0" step="any" value="300" placeholder="面值 USD" style="width:92px">
    <select id="f-kind">
      <option value="vibe">Vibe (ACP)</option>
      <option value="studio">Studio (直连)</option>
    </select>
    <input id="f-account" type="text" placeholder="账号 (选填)" style="flex:1 1 140px">
    <input id="f-memo" type="text" placeholder="备注 (选填)" style="width:100px">
    <input id="f-priority" type="number" step="1" value="0" placeholder="优先级" title="优先级（越大越优先）" style="width:76px">
    <input id="f-weight" type="number" min="0.1" step="any" value="1" placeholder="权重" title="权重（同优先级分流比例）" style="width:72px">
    <button type="submit">提交</button>
    <button type="button" id="cancel-add">取消</button>
  </div>
  <div id="add-err" class="add-err"></div>
</form>
<form id="edit-card" class="add-card">
  <input id="e-id" type="hidden">
  <div class="add-row">
    <input id="e-account" type="text" placeholder="账号 (选填)" style="flex:1 1 140px">
    <input id="e-memo" type="text" placeholder="备注 (选填)" style="width:96px">
    <input id="e-face" type="number" min="0" step="any" placeholder="面值 USD" style="width:86px">
    <select id="e-kind">
      <option value="vibe">Vibe (ACP)</option>
      <option value="studio">Studio (直连)</option>
    </select>
    <input id="e-priority" type="number" step="1" placeholder="优先级" title="优先级（越大越优先）" style="width:74px">
    <input id="e-weight" type="number" min="0.1" step="any" placeholder="权重" title="权重（同优先级分流比例）" style="width:72px">
    <input id="e-key" type="password" placeholder="替换 API Key（留空不改）" style="flex:1 1 180px" autocomplete="off">
    <button type="submit">保存</button>
    <button type="button" id="cancel-edit">取消</button>
  </div>
  <div id="edit-err" class="add-err"></div>
</form>
<div id="app">加载中…</div>
<script>
const esc=(s)=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')
const fmt=(n)=>n==null?'—':'$'+Number(n).toFixed(2)
const pct=(k)=>k.faceUsd>0?Math.max(0,Math.min(1,(k.remainingUsd??0)/k.faceUsd)):0
const label=(k)=>k.status==='active'?'已启用':k.status==='disabled'?'已停用':'额度耗尽'
const tone=(k)=>k.status==='active'?'ok':k.status==='disabled'?'muted':'bad'
let lastState=null
async function call(path,body){const r=await fetch(path,{method:body?'POST':'GET',headers:{'x-pi-pool':'1','content-type':'application/json'},body:body?JSON.stringify(body):undefined});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j}
async function render(){
  const s=await call('/__pool/state')
  lastState=s
  const mode=s.mode==='direct'?'direct':'acp'
  const bAcp=document.getElementById('mode-acp');const bDir=document.getElementById('mode-direct')
  if(bAcp&&bDir){bAcp.style.borderColor=mode==='acp'?'var(--ok)':'';bAcp.style.color=mode==='acp'?'var(--ok)':'';bDir.style.borderColor=mode==='direct'?'var(--ok)':'';bDir.style.color=mode==='direct'?'var(--ok)':''}
  const acpEl=document.getElementById('acp-status')
  if(acpEl){acpEl.textContent=mode==='acp'?(s.acp?.available?'vibe-acp 就绪 · '+(s.acp.liveSessions||0)+' 会话':'未检测到 vibe-acp'):'HTTP 代理直连'}
  const rows=s.keys.map(k=>\`<tr>
    <td>\${esc(k.account||'—')} <span class="tag muted">\${k.kind==='vibe'?'Vibe':'Studio'}</span> <span class="tag muted">P\${k.priority??0} · W\${k.weight??1}</span>\${k.balanceSource==='official'?' <span class="tag ok" title="余额来自官方 billing 接口">官方</span>':''}<div class="muted" style="font-size:11px">\${esc(k.masked)}\${k.memo?' · '+esc(k.memo):''}</div></td>
    <td class="num">\${fmt(k.faceUsd)}</td>
    <td class="num">\${fmt(k.usedUsd)}</td>
    <td class="num">\${k.unpriced&&k.usedUsd===0?'<span class="muted">未定价</span>':fmt(k.remainingUsd)}</td>
    <td style="width:120px"><div class="bar"><i style="width:\${(pct(k)*100).toFixed(0)}%"></i></div></td>
    <td><span class="tag \${tone(k)}">\${label(k)}</span></td>
    <td class="num muted">\${k.requests} 次</td>
    <td><button data-id="\${esc(k.id)}" data-act="edit-key">编辑</button>
        \${k.status==='active'?\`<button data-id="\${esc(k.id)}" data-act="disable">停用</button>\`:\`<button data-id="\${esc(k.id)}" data-act="enable">启用</button>\`}
        <button data-id="\${esc(k.id)}" data-act="delete-key" class="bad">删除</button></td>
  </tr>\`).join('')
  document.getElementById('app').innerHTML='<table><thead><tr><th>账号</th><th class="num">面值</th><th class="num">已用(估)</th><th class="num">剩余(估)</th><th>进度</th><th>状态</th><th class="num">请求</th><th>操作</th></tr></thead><tbody>'+rows+'</tbody></table>'
}
const addCard=document.getElementById('add-card')
const addErr=document.getElementById('add-err')
const editCard=document.getElementById('edit-card')
const editErr=document.getElementById('edit-err')
document.getElementById('toggle-add').onclick=()=>{addCard.classList.toggle('open');editCard.classList.remove('open');addErr.textContent=''}
document.getElementById('cancel-add').onclick=()=>{addCard.classList.remove('open');addErr.textContent=''}
document.getElementById('cancel-edit').onclick=()=>{editCard.classList.remove('open');editErr.textContent=''}
document.getElementById('f-face').oninput=(e)=>{const v=Number(e.target.value);if(Number.isFinite(v))document.getElementById('f-kind').value=v>=100?'vibe':'studio'}
addCard.onsubmit=async(e)=>{
  e.preventDefault();addErr.textContent=''
  try{
    await call('/__pool/action',{
      action:'add-key',
      key:document.getElementById('f-key').value,
      faceUsd:document.getElementById('f-face').value,
      kind:document.getElementById('f-kind').value,
      account:document.getElementById('f-account').value,
      memo:document.getElementById('f-memo').value,
      priority:document.getElementById('f-priority').value,
      weight:document.getElementById('f-weight').value,
    })
    document.getElementById('f-key').value=''
    document.getElementById('f-account').value=''
    document.getElementById('f-memo').value=''
    document.getElementById('f-priority').value='0'
    document.getElementById('f-weight').value='1'
    addCard.classList.remove('open')
    await render()
  }catch(err){addErr.textContent=err.message||String(err)}
}
editCard.onsubmit=async(e)=>{
  e.preventDefault();editErr.textContent=''
  try{
    await call('/__pool/action',{
      action:'update-key',
      id:document.getElementById('e-id').value,
      account:document.getElementById('e-account').value,
      memo:document.getElementById('e-memo').value,
      faceUsd:document.getElementById('e-face').value,
      kind:document.getElementById('e-kind').value,
      priority:document.getElementById('e-priority').value,
      weight:document.getElementById('e-weight').value,
      key:document.getElementById('e-key').value,
    })
    document.getElementById('e-key').value=''
    editCard.classList.remove('open')
    await render()
  }catch(err){editErr.textContent=err.message||String(err)}
}
document.addEventListener('click',async(e)=>{const b=e.target.closest('button[data-act]');if(!b)return;
  if(b.dataset.act==='edit-key'){
    const item=(lastState?.keys||[]).find(x=>x.id===b.dataset.id);if(!item)return;
    document.getElementById('e-id').value=item.id
    document.getElementById('e-account').value=item.account||''
    document.getElementById('e-memo').value=item.memo||''
    document.getElementById('e-face').value=String(item.faceUsd??0)
    document.getElementById('e-kind').value=item.kind==='studio'?'studio':'vibe'
    document.getElementById('e-priority').value=String(item.priority??0)
    document.getElementById('e-weight').value=String(item.weight??1)
    document.getElementById('e-key').value=''
    editErr.textContent=''
    addCard.classList.remove('open')
    editCard.classList.add('open')
    return;
  }
  if(b.dataset.act==='delete-key'&&b.dataset.confirm!=='1'){
    b.dataset.confirm='1';b.textContent='确认删除';
    setTimeout(()=>{if(b.isConnected&&b.dataset.confirm==='1'){delete b.dataset.confirm;b.textContent='删除'}},3000);
    return;
  }
  await call('/__pool/action',{action:b.dataset.act,id:b.dataset.id,mode:b.dataset.mode});render()})
render();setInterval(render,15000)
</script></body></html>`

async function listenOnce(server, port) {
  await new Promise((resolveListen, rejectListen) => {
    const onError = (err) => {
      server.off('error', onError)
      rejectListen(err)
    }
    server.once('error', onError)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError)
      resolveListen()
    })
  })
  const addr = server.address()
  return typeof addr === 'object' && addr ? addr.port : port
}

/** Bind a loopback HTTP server on `preferredPort`, falling back to ephemeral port `0` on `EADDRINUSE`. */
export async function listenLoopbackWithFallback(server, preferredPort, logger) {
  const port = Number.isInteger(preferredPort) && preferredPort >= 0 ? preferredPort : DEFAULT_PORT
  try {
    return await listenOnce(server, port)
  } catch (error) {
    if (error?.code === 'EADDRINUSE' && port !== 0) {
      logger?.warn?.(`mistral-pool: port ${port} in use, retrying on ephemeral loopback port`)
      return await listenOnce(server, 0)
    }
    throw error
  }
}

/**
 * Create a self-contained Mistral Pool runtime managing store persistence,
 * loopback HTTP proxy (with `EADDRINUSE` -> port `0` fallback), billing probes,
 * `VibeAcpRuntime`, and direct streaming.
 */
export function createPoolRuntime(config = {}) {
  const paths = resolvePoolPaths(config)
  const logger = config.logger ?? null
  const providerId = (typeof config.provider === 'string' && config.provider.trim()) || DEFAULT_PROVIDER
  const getDisplayName = () => {
    const raw = typeof config.displayName?.get === 'function' ? config.displayName.get() : config.displayName
    return (typeof raw === 'string' && raw.trim()) || DEFAULT_DISPLAY_NAME
  }

  let store = emptyStore()
  let ready = null
  let storeLoaded = false
  let saveTimer = null
  let startupTimer = null
  let rateTimer = null
  let startPromise = null
  let disposed = false
  let activePort = DEFAULT_PORT
  const lifecycleAbort = new AbortController()
  const modelListeners = new Set()
  if (typeof config.onModelsUpdated === 'function') modelListeners.add(config.onModelsUpdated)

  const notifyModelsUpdated = () => {
    for (const fn of modelListeners) {
      try { fn() } catch { /* ignore listener errors */ }
    }
  }

  const stateExtra = () => ({ providerId, displayName: getDisplayName(), activePort })

  const alignCurrentCursor = () => {
    const eligible = eligibleKeysForMode(store.keys, {
      mode: store.mode,
      directKeyScope: store.directKeyScope,
    })
    if (eligible.length === 0) return
    const maxPriority = Math.max(...eligible.map(keyPriorityOf))
    const topTier = eligible.filter((k) => keyPriorityOf(k) === maxPriority)
    if (!topTier.some((k) => k.id === store.currentId)) {
      const next = leastLoaded(topTier, store.affinity, store.currentId)
      if (next) store.currentId = next.id
    }
  }

  let billingInFlight = null
  const probeBillingNow = (reason) => {
    if (disposed || store.billingProbe === false) return Promise.resolve(null)
    if (billingInFlight) return billingInFlight
    billingInFlight = (async () => {
      try {
        const result = await probeAllBilling(store, { upstream: store.upstream, signal: lifecycleAbort.signal })
        if (disposed) return null
        logger?.info?.(
          `mistral-pool: billing probe (${reason}) ${result.credits}/${result.probed} keys exposed a balance` +
            (result.plans.length > 0 ? `, plans: ${result.plans.join(', ')}` : ''),
        )
        await saveStore(paths, store).catch(() => {})
        return result
      } catch (error) {
        if (!disposed) logger?.warn?.(`mistral-pool: billing probe failed: ${error?.message ?? error}`)
        return null
      } finally {
        billingInFlight = null
      }
    })()
    return billingInFlight
  }

  const dirty = () => {
    if (disposed || saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      if (disposed) return
      saveStore(paths, store).catch((error) => logger?.warn?.(`mistral-pool: save failed: ${error.message}`))
    }, 800)
    saveTimer.unref?.()
  }

  const refreshRate = async () => {
    const rate = await deriveBlendedRate(paths.home, {
      port: activePort || store.port,
      upstream: store.upstream,
      cnyPerUsd: store.cnyPerUsd,
    }).catch(() => null)
    if (!rate) return
    store.rates = { ...rate, updatedAt: Date.now() }
    store.blended = { usdPerToken: rate.usdPerToken, samples: rate.samples, updatedAt: Date.now() }
    for (const key of store.keys ?? []) {
      if (key.unpriced && (key.tokens?.input ?? 0) + (key.tokens?.output ?? 0) === 0) key.unpriced = false
    }
    dirty()
  }

  const ensure = () => {
    ready ??= loadStore(paths).then(async (loaded) => {
      store = loaded
      storeLoaded = true
      activePort = Number.isInteger(store.port) && store.port >= 0 ? store.port : DEFAULT_PORT
      alignCurrentCursor()
      await refreshRate()
      if (!disposed && migratePricing(store)) await saveStore(paths, store).catch(() => {})
      if (!disposed && store.billingProbe !== false && Date.now() >= billingDueAt(store)) {
        startupTimer = setTimeout(() => {
          startupTimer = null
          if (!disposed) void probeBillingNow('startup')
        }, 1_500)
        startupTimer.unref?.()
      }
      return loaded
    })
    return ready
  }

  const acpRuntime = new VibeAcpRuntime({
    piHome: paths.home,
    cacheDir: paths.cacheDir,
    getUpstream: () => store.upstream ?? DEFAULT_UPSTREAM,
    getVibeCommand: () => config.vibeCommand || store.vibeCommand || store.vibeAcpCommand || process.env.PI_MISTRAL_POOL_VIBE_COMMAND || '',
    getModelEntry: (modelId) => effectiveModels(store).find((m) => m.id === modelId),
    selectVibeKey: async (affinity) => {
      await ensure()
      const chosen = selectKey(store, affinity, { mode: 'acp' })
      if (chosen) dirty()
      return chosen
    },
    exhaustKey: async (keyRecord, reason) => {
      const target = store.keys.find((k) => k.id === keyRecord?.id) ?? keyRecord
      exhaust(store, target, reason)
      alignCurrentCursor()
      await saveStore(paths, store).catch(() => {})
    },
    recordUsage: (keyRecord, model, usage) => {
      const target = store.keys.find((k) => k.id === keyRecord?.id) ?? keyRecord
      if (!target) return
      applyUsage(target, usage, resolvePrice(store, model), model)
      dirty()
    },
    resolveImage: config.resolveImage,
    resolveFilePath: config.resolveFilePath,
    resolveImagePath: config.resolveImagePath,
    isSubagentSession: config.isSubagentSession,
    log: logger ?? undefined,
    sourceVibeHome: config.sourceVibeHome,
    maxLiveSessions: config.maxLiveSessions,
    maxConcurrentRequests: config.maxConcurrentRequests,
    idleSessionTtlMs: config.idleSessionTtlMs,
    subagentSessionTtlMs: config.subagentSessionTtlMs,
    maxIdleMs: config.maxIdleMs,
    parkSettleMs: config.parkSettleMs,
    relayAfterMs: config.relayAfterMs,
    mcpWarmupWaitMs: config.mcpWarmupWaitMs,
    admissionTimeoutMs: config.admissionTimeoutMs,
    cancelSettleMs: config.cancelSettleMs,
    retireGraceMs: config.retireGraceMs,
    retireFinalWaitMs: config.retireFinalWaitMs,
    globalSoftLimit: config.globalSoftLimit,
  })

  const serve = async (req, res, body, parsedUrl) => {
    await ensure()
    const clientAbort = new AbortController()
    let activeNode = null
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientAbort.abort()
        activeNode?.destroy()
      }
    }
    const cleanupClose = () => {
      res.off('close', onClientClose)
    }
    res.on('close', onClientClose)
    if (res.destroyed && !res.writableEnded) {
      clientAbort.abort()
    }
    const affinity = affinityOf(req.headers, body)
    const maxAttempts = Math.max(1, Math.min(store.keys.length || 1, 8))
    const upstreamBase = (store.upstream ?? DEFAULT_UPSTREAM).replace(/\/+$/, '')
    const pathAndQuery = parsedUrl ? `${parsedUrl.pathname}${parsedUrl.search}` : (req.url ?? '/')
    let attempts = 0
    let lastStatus = 502
    let lastBody = ''
    while (attempts < maxAttempts && !clientAbort.signal.aborted) {
      attempts += 1
      const key = selectKey(store, affinity, {
        mode: 'direct',
        directKeyScope: store.directKeyScope ?? 'auto',
      })
      if (!key) {
        cleanupClose()
        sendJson(res, 402, {
          error: {
            message: 'pi-mistral-pool: no usable key left in the pool',
            type: 'insufficient_quota',
            code: 'pool_exhausted',
          },
        })
        return
      }
      const url = `${upstreamBase}${pathAndQuery}`
      const headers = forwardableHeaders(req.headers, key.key)
      let upstream
      try {
        upstream = await fetch(url, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
          signal: AbortSignal.any([AbortSignal.timeout(600_000), clientAbort.signal]),
        })
      } catch (error) {
        if (clientAbort.signal.aborted) {
          cleanupClose()
          return
        }
        key.lastError = `network: ${error?.message ?? error}`.slice(0, 400)
        dirty()
        lastStatus = 502
        lastBody = key.lastError
        continue
      }

      if (clientAbort.signal.aborted) {
        cleanupClose()
        await upstream.body?.cancel().catch(() => {})
        return
      }

      if (upstream.status >= 200 && upstream.status < 300) {
        const contentType = upstream.headers.get('content-type') ?? ''
        const tap = createUsageTap(({ usage, model }) => {
          applyUsage(key, usage, resolvePrice(store, model), model)
          dirty()
        })
        if (contentType.includes('application/json')) tap.expectJson()
        const outHeaders = {}
        upstream.headers.forEach((value, name) => {
          if (name === 'content-encoding' || name === 'content-length' || name === 'transfer-encoding') return
          outHeaders[name] = value
        })
        res.writeHead(upstream.status, outHeaders)
        if (!upstream.body) {
          cleanupClose()
          res.end()
          return
        }
        const node = Readable.fromWeb(upstream.body)
        activeNode = node
        node.on('data', (chunk) => {
          tap.push(chunk)
          res.write(chunk)
        })
        node.on('end', () => {
          cleanupClose()
          tap.end()
          res.end()
          dirty()
        })
        node.on('error', (error) => {
          cleanupClose()
          tap.end()
          dirty()
          logger?.warn?.(`mistral-pool: stream error: ${error?.message ?? error}`)
          res.destroy()
        })
        return
      }

      const text = await upstream.text().catch(() => '')
      if (clientAbort.signal.aborted) {
        cleanupClose()
        return
      }
      lastStatus = upstream.status
      lastBody = text
      if (isKeyExhausted(upstream.status, text)) {
        const next = exhaust(store, key, `${upstream.status}: ${text.slice(0, 200)}`)
        alignCurrentCursor()
        logger?.warn?.(`mistral-pool: key ${key.id} (${key.account}) unusable (${upstream.status}); next=${next?.id ?? 'none'}`)
        await saveStore(paths, store).catch(() => {})
        continue
      }
      cleanupClose()
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
          'cache-control': 'no-store',
        })
        res.end(text)
      }
      return
    }
    cleanupClose()
    if (clientAbort.signal.aborted) return
    sendJson(res, lastStatus, {
      error: {
        message: `pi-mistral-pool: every candidate key failed; last upstream said: ${lastBody.slice(0, 300)}`,
        type: 'pool_exhausted',
        code: 'pool_exhausted',
      },
    })
  }

  const handleAdmin = async (req, res, url) => {
    const origin = req.headers.origin
    const cors = {
      'access-control-allow-origin': isAllowedOrigin(origin) && origin ? origin : 'null',
      'access-control-allow-headers': 'x-pi-pool, x-dsh-pool, content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      vary: 'origin',
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors)
      res.end()
      return
    }
    if (req.headers['x-pi-pool'] !== '1' && req.headers['x-dsh-pool'] !== '1') {
      sendJson(res, 403, { error: 'missing x-pi-pool header' }, cors)
      return
    }
    await ensure()
    if (url.pathname === '/__pool/state') {
      sendJson(res, 200, publicState(store, acpRuntime.status(), stateExtra()), cors)
      return
    }
    if (url.pathname === '/__pool/action' && req.method === 'POST') {
      let payload = {}
      try {
        payload = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}')
      } catch {
        sendJson(res, 400, { error: 'invalid json' }, cors)
        return
      }
      const keyRecord = store.keys.find((k) => k.id === payload.id)
      let discovered = null
      switch (payload.action) {
        case 'set-mode': {
          if (payload.mode !== 'acp' && payload.mode !== 'direct') {
            sendJson(res, 400, { error: 'mode must be acp or direct' }, cors)
            return
          }
          const prevMode = store.mode
          store.mode = payload.mode
          if (prevMode === 'acp' && store.mode === 'direct') {
            acpRuntime.evictIdleSessions()
          }
          alignCurrentCursor()
          break
        }
        case 'set-direct-scope': {
          if (payload.scope !== 'auto' && payload.scope !== 'studio' && payload.scope !== 'all') {
            sendJson(res, 400, { error: 'scope must be auto, studio, or all' }, cors)
            return
          }
          store.directKeyScope = payload.scope
          alignCurrentCursor()
          break
        }
        case 'set-current':
          if (!keyRecord) { sendJson(res, 404, { error: 'unknown key' }, cors); return }
          keyRecord.status = 'active'
          store.currentId = keyRecord.id
          break
        case 'mark-exhausted':
          if (!keyRecord) { sendJson(res, 404, { error: 'unknown key' }, cors); return }
          exhaust(store, keyRecord, 'manual')
          break
        case 'reactivate':
          if (!keyRecord) { sendJson(res, 404, { error: 'unknown key' }, cors); return }
          keyRecord.status = 'active'
          keyRecord.exhaustedAt = 0
          keyRecord.lastError = ''
          if (!store.currentId) store.currentId = keyRecord.id
          break
        case 'reset-stats':
          if (!keyRecord) { sendJson(res, 404, { error: 'unknown key' }, cors); return }
          keyRecord.usedUsd = 0
          keyRecord.tokens = { input: 0, output: 0, cached: 0 }
          keyRecord.models = {}
          keyRecord.requests = 0
          keyRecord.unpriced = false
          break
        case 'rebase': {
          await refreshRate()
          const total = rebase(store)
          logger?.info?.(`mistral-pool: rebased ${store.keys?.length ?? 0} keys to $${total.toFixed(2)}`)
          break
        }
        case 'probe-billing':
          await probeBillingNow('manual')
          break
        case 'sync-quota': {
          await refreshRate()
          rebase(store)
          const hasFace = payload.faceUsd !== undefined && payload.faceUsd !== null && String(payload.faceUsd).trim() !== ''
          const targetFace = hasFace ? Number(payload.faceUsd) : null
          const targetKeys = hasFace && Number.isFinite(targetFace)
            ? (store.keys ?? []).filter((k) => (Number(k?.faceUsd) || 0) === targetFace)
            : (store.keys ?? [])
          if (store.billingProbe !== false && targetKeys.length > 0) {
            await probeKeysBilling(store, targetKeys, { upstream: store.upstream, signal: lifecycleAbort.signal }).catch(() => null)
          }
          break
        }
        case 'set-used': {
          if (!keyRecord) { sendJson(res, 404, { error: 'unknown key' }, cors); return }
          const value = Number(payload.value)
          if (!Number.isFinite(value) || value < 0) {
            sendJson(res, 400, { error: 'value must be a non-negative number' }, cors)
            return
          }
          keyRecord.usedUsd = Math.round(value * 1e8) / 1e8
          keyRecord.unpriced = false
          break
        }
        case 'add-key': {
          let added
          try {
            added = addKey(store, payload)
          } catch (error) {
            sendJson(res, error?.status ?? 400, { error: error?.message ?? String(error) }, cors)
            return
          }
          if (payload.setCurrent !== true) alignCurrentCursor()
          logger?.info?.(`mistral-pool: added key ${added.id} (${maskKey(added.key)}, $${added.faceUsd}, ${added.kind})`)
          break
        }
        case 'delete-key': {
          let removed
          try {
            removed = deleteKey(store, payload.id)
          } catch (error) {
            sendJson(res, error?.status ?? 404, { error: error?.message ?? String(error) }, cors)
            return
          }
          alignCurrentCursor()
          acpRuntime.evictIdleSessions()
          logger?.info?.(`mistral-pool: deleted key ${removed.id} (${maskKey(removed.key)})`)
          break
        }
        case 'enable': {
          let record
          try {
            record = enableKey(store, payload.id)
          } catch (error) {
            sendJson(res, error?.status ?? 404, { error: error?.message ?? String(error) }, cors)
            return
          }
          alignCurrentCursor()
          logger?.info?.(`mistral-pool: enabled key ${record.id} (${maskKey(record.key)})`)
          break
        }
        case 'disable': {
          let record
          try {
            record = disableKey(store, payload.id)
          } catch (error) {
            sendJson(res, error?.status ?? 404, { error: error?.message ?? String(error) }, cors)
            return
          }
          alignCurrentCursor()
          acpRuntime.evictIdleSessions()
          logger?.info?.(`mistral-pool: disabled key ${record.id} (${maskKey(record.key)})`)
          break
        }
        case 'set-schedule': {
          let record
          try {
            record = updateKeySchedule(store, payload.id, payload)
          } catch (error) {
            sendJson(res, error?.status ?? 400, { error: error?.message ?? String(error) }, cors)
            return
          }
          alignCurrentCursor()
          logger?.info?.(`mistral-pool: updated schedule for ${record.id} (priority=${record.priority}, weight=${record.weight})`)
          break
        }
        case 'update-key': {
          const prevKey = keyRecord?.key
          const prevKind = keyRecord ? keyKindOf(keyRecord) : ''
          let record
          try {
            record = updateKey(store, payload.id, payload)
          } catch (error) {
            sendJson(res, error?.status ?? 400, { error: error?.message ?? String(error) }, cors)
            return
          }
          alignCurrentCursor()
          if (record.key !== prevKey || keyKindOf(record) !== prevKind) {
            acpRuntime.evictIdleSessions()
          }
          logger?.info?.(
            `mistral-pool: updated key ${record.id} (${maskKey(record.key)}, $${record.faceUsd}, ${keyKindOf(record)}, P${keyPriorityOf(record)}, W${keyWeightOf(record)})`,
          )
          break
        }
        case 'reload': {
          ready = null
          storeLoaded = false
          await ensure()
          break
        }
        case 'add-model': {
          try {
            addModel(store, payload)
          } catch (error) {
            sendJson(res, error?.status ?? 400, { error: error?.message ?? String(error) }, cors)
            return
          }
          notifyModelsUpdated()
          break
        }
        case 'remove-model': {
          try {
            removeModel(store, payload.modelId ?? payload.id)
          } catch (error) {
            sendJson(res, error?.status ?? 404, { error: error?.message ?? String(error) }, cors)
            return
          }
          notifyModelsUpdated()
          break
        }
        case 'update-model': {
          try {
            updateModel(store, payload.modelId ?? payload.id, payload)
          } catch (error) {
            sendJson(res, error?.status ?? 400, { error: error?.message ?? String(error) }, cors)
            return
          }
          notifyModelsUpdated()
          break
        }
        case 'reset-models': {
          resetModels(store)
          notifyModelsUpdated()
          break
        }
        case 'fetch-models': {
          try {
            discovered = await discoverUpstreamModels(store, {
              upstream: store.upstream,
              signal: lifecycleAbort.signal,
            })
          } catch (error) {
            sendJson(res, error?.status ?? 502, { error: error?.message ?? String(error) }, cors)
            return
          }
          sendJson(
            res,
            200,
            { ...publicState(store, acpRuntime.status(), stateExtra()), discovered },
            cors,
          )
          return
        }
        default:
          sendJson(res, 400, { error: `unknown action ${payload.action}` }, cors)
          return
      }
      await saveStore(paths, store)
      sendJson(res, 200, publicState(store, acpRuntime.status(), stateExtra()), cors)
      return
    }
    sendJson(res, 404, { error: 'not found' }, cors)
  }

  const server = createServer((req, res) => {
    try {
      const url = parseRequestUrl(req.url)
      if (!url) {
        sendJson(res, 400, { error: 'bad request target' })
        return
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(DASHBOARD)
        return
      }
      if (url.pathname.startsWith('/__pool/')) {
        handleAdmin(req, res, url).catch((error) => {
          sendJson(res, 500, { error: String(error?.message ?? error) })
        })
        return
      }
      if (url.pathname.startsWith('/v1')) {
        const origin = req.headers.origin
        if ((origin && !isAllowedOrigin(origin)) || req.headers['sec-fetch-site'] === 'cross-site') {
          sendJson(res, 403, { error: 'forbidden origin' })
          return
        }
        readBody(req)
          .then(
            (body) => serve(req, res, body, url).catch((error) => {
              logger?.warn?.(`mistral-pool: serve failed: ${error?.message ?? error}`)
              sendJson(res, 500, { error: String(error?.message ?? error) })
            }),
            (error) => sendJson(res, 400, { error: String(error?.message ?? error) }),
          )
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      logger?.warn?.(`mistral-pool: request failed: ${error?.message ?? error}`)
      sendJson(res, 500, { error: String(error?.message ?? error) })
    }
  })

  server.on('error', (error) => logger?.warn?.(`mistral-pool: server error: ${error?.message ?? error}`))

  const start = async () => {
    if (disposed) throw new Error('mistral-pool runtime disposed')
    if (startPromise) return startPromise
    startPromise = (async () => {
      await ensure()
      if (disposed) return { port: activePort, baseUrl: `http://127.0.0.1:${activePort}/v1`, store }
      if (!server.listening) {
        const preferredPort = Number.isInteger(store.port) && store.port >= 0 ? store.port : DEFAULT_PORT
        activePort = await listenLoopbackWithFallback(server, preferredPort, logger)
        logger?.info?.(`mistral-pool: proxy listening on http://127.0.0.1:${activePort}/v1 (mode=${store.mode}, provider=${providerId})`)
      }
      if (!rateTimer && !disposed) {
        rateTimer = setInterval(() => {
          refreshRate().catch(() => {})
          if (store.billingProbe !== false && Date.now() >= billingDueAt(store)) void probeBillingNow('interval')
        }, 300_000)
        rateTimer.unref?.()
      }
      return { port: activePort, baseUrl: `http://127.0.0.1:${activePort}/v1`, store }
    })().catch((err) => {
      startPromise = null
      throw err
    })
    return startPromise
  }

  const dispose = async () => {
    disposed = true
    lifecycleAbort.abort()
    if (rateTimer) {
      clearInterval(rateTimer)
      rateTimer = null
    }
    if (startupTimer) {
      clearTimeout(startupTimer)
      startupTimer = null
    }
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    await acpRuntime.dispose().catch((error) => {
      logger?.warn?.(`mistral-pool: acp runtime dispose failed: ${error?.message ?? error}`)
    })
    if (storeLoaded) {
      await saveStore(paths, store).catch((error) => {
        logger?.warn?.(`mistral-pool: final save failed: ${error?.message ?? error}`)
      })
    }
    if (server.listening) {
      server.closeAllConnections?.()
      await new Promise((resolveClose) => server.close(() => resolveClose()))
    }
  }

  const streamDirect = async function* (options, streamDeps = {}) {
    await start()
    const modelEntry = effectiveModels(store).find((m) => m.id === options?.model)
    yield* streamDirectResponses(options, {
      baseUrl: `http://127.0.0.1:${activePort}/v1`,
      resolveImage: streamDeps.resolveImage ?? config.resolveImage,
      resolveImagePath: streamDeps.resolveImagePath ?? config.resolveImagePath,
      sendToolImages: streamDeps.sendToolImages,
      maxRequestImages: resolveMaxRequestImages(options?.model, modelEntry),
      onPayload: streamDeps.onPayload,
      onResponse: streamDeps.onResponse,
      onProviderStreamEvent: streamDeps.onProviderStreamEvent,
      fetch: streamDeps.fetch,
      headers: streamDeps.headers,
    })
  }

  const streamAcp = async function* (options) {
    await ensure()
    yield* acpRuntime.stream(options)
  }

  const adapter = new MistralAdapter({
    getProviderId: () => providerId,
    getDisplayName,
    getModels: () => effectiveModels(store),
    getMode: () => (store.mode === 'direct' ? 'direct' : 'acp'),
    canReadImages: () => config.canReadImages?.() ?? true,
    streamAcp,
    streamDirect,
  })

  return {
    providerId,
    paths,
    acpRuntime,
    adapter,
    server,
    ensure,
    start,
    dispose,
    dirty,
    alignCurrentCursor,
    refreshRate,
    probeBillingNow,
    notifyModelsUpdated,
    onModelsUpdated: (fn) => {
      modelListeners.add(fn)
      return () => modelListeners.delete(fn)
    },
    getStore: () => store,
    reloadStore: async () => {
      ready = null
      storeLoaded = false
      return ensure()
    },
    saveNow: async () => {
      await saveStore(paths, store)
    },
    get port() {
      return activePort
    },
    get baseUrl() {
      return `http://127.0.0.1:${activePort}/v1`
    },
    getMode: () => (store.mode === 'direct' ? 'direct' : 'acp'),
    setMode: async (mode) => {
      await ensure()
      if (mode !== 'acp' && mode !== 'direct') throw new Error('mode must be acp or direct')
      const prevMode = store.mode
      store.mode = mode
      if (prevMode === 'acp' && store.mode === 'direct') {
        acpRuntime.evictIdleSessions()
      }
      alignCurrentCursor()
      await saveStore(paths, store)
      return store.mode
    },
    getModels: () => effectiveModels(store),
    getPublicState: () => publicState(store, acpRuntime.status(), stateExtra()),
    streamDirect,
    streamAcp,
    importFromDsh: async (opts = {}) => {
      await ensure()
      const res = await importFromDshStore(store, opts)
      alignCurrentCursor()
      await saveStore(paths, store)
      if (res.importedModels > 0) notifyModelsUpdated()
      return res
    },
    discoverModels: async (opts = {}) => {
      await ensure()
      return discoverUpstreamModels(store, {
        upstream: store.upstream,
        signal: opts.signal ?? lifecycleAbort.signal,
        timeoutMs: opts.timeoutMs,
      })
    },
  }
}
