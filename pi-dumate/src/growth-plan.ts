/**
 * Baidu DuMate Growth Plan ("搭子充能计划") tasks and lottery draw API client.
 *
 * Uses `console.bce.baidu.com` with fallback to `dumate.baidu.com` (avoiding
 * `www.dumate.cn` which returns bare 403 on growth-plan routes).
 *
 * Automatable task types (verified against live API):
 * - `QUERY_INPUT`: sends a minimal low-cost gateway message matching `query`
 *   using `qwen3.5-35b-a3b` (~0.01 pt), then reports `task/complete`.
 * - `USE_SKILL`: reports `task/complete` directly.
 *
 * Manual / client-only types (`DUAL_LOGIN`, `PC_PUSH`, `MOBILE_PUSH`,
 * `INVITATION`, `INVITED`, etc.) are listed clearly but never faked.
 * Draws are strictly user-triggered (irreversible draw count consumption).
 * @module pi-dumate/growth-plan
 */

import { randomUUID } from 'node:crypto'
import {
  buildCookieHeader,
  DUMATE_UA,
  extractCsrfToken,
  fetchGatewayToken,
  fetchPointsOverview,
  loadDumateCredentials,
  resolveGatewayUrl,
  type DumateCookie,
} from './auth.ts'

const GROWTH_HOSTS = ['https://console.bce.baidu.com', 'https://dumate.baidu.com'] as const

/** Task types that can be safely completed via the web gateway + API. */
export const AUTOMATABLE_TASK_TYPES = new Set(['QUERY_INPUT', 'USE_SKILL'])

/** Cheapest verified chat models used to satisfy `QUERY_INPUT` tasks (~0.01 pt). */
const QUERY_TASK_MODELS = ['qwen3.5-35b-a3b', 'qwen38-flash'] as const

/** One growth-plan task entry normalized for the UI. */
export interface GrowthTaskItem {
  taskId: number | string
  taskType: string
  groupCode: string
  groupName: string
  title: string
  subTitle: string
  query: string
  rewardCount: number
  rewardPoints: number
  repeatCount: number
  completedCount: number
  done: boolean
  automatable: boolean
}

/** One growth-plan task group (e.g. `搭子初启`, `进阶挑战`). */
export interface GrowthTaskGroup {
  groupCode: string
  groupName: string
  bonusRewardCount: number
  bonusRewardPoints: number
  tasks: GrowthTaskItem[]
}

/** One prize record won by the account. */
export interface GrowthPrizeRecord {
  drawRecordId?: string
  prizeName: string
  prizeType: string
  prizeValue?: number | null
  needContact?: boolean
  drawTime?: string
}

/** Read-only snapshot of growth-plan tasks and draw status. */
export interface GrowthPlanSnapshot {
  ok: boolean
  enabled: boolean
  remainingDraws: number
  groups: GrowthTaskGroup[]
  tasks: GrowthTaskItem[]
  automatablePendingCount: number
  myPrizes: GrowthPrizeRecord[]
  checkedAt: string
  error?: string
}

/** Per-task outcome from a manual/batch task run. */
export interface GrowthTaskRunItem {
  taskId: number | string
  title: string
  taskType: string
  ok: boolean
  already?: boolean
  skipped?: boolean
  rewardCount?: number
  message: string
}

/** Aggregate result of running one or all automatable growth-plan tasks. */
export interface GrowthTaskRunSummary {
  ok: boolean
  doneCount: number
  alreadyCount: number
  failCount: number
  skippedCount: number
  pointsDelta?: number
  drawsDelta?: number
  results: GrowthTaskRunItem[]
  snapshot: GrowthPlanSnapshot
  message: string
}

/** Outcome of one user-triggered lottery draw. */
export interface GrowthDrawRunResult {
  ok: boolean
  prizeName?: string
  prizeType?: string
  drawRecordId?: string
  needContact?: boolean
  message: string
  snapshot: GrowthPlanSnapshot
}

/** Aggregate result of a full-auto growth-plan cycle (multi-wave tasks + all draws). */
export interface GrowthAutoRunResult {
  ok: boolean
  tasksDoneCount: number
  tasksFailedCount: number
  drawsCount: number
  prizesWon: { prizeName: string; prizeType?: string; needContact?: boolean }[]
  pointsDelta?: number
  snapshot: GrowthPlanSnapshot
  message: string
  at: string
}

export interface GrowthQueryOptions {
  userDataDir?: string
  manualCookie?: string
  sessionPath?: string
  gatewayUrl?: string
  fetchImpl?: typeof fetch
  pauseMs?: number
}

interface ApiCallResult {
  ok: boolean
  status: number
  code?: number
  expired?: boolean
  message?: string
  result?: unknown
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

async function growthRequest(
  path: string,
  method: 'GET' | 'POST',
  cookies: readonly DumateCookie[],
  options: { body?: unknown; extraHeaders?: Record<string, string>; fetchImpl?: typeof fetch } = {},
): Promise<ApiCallResult> {
  const doFetch = options.fetchImpl ?? fetch
  let last: ApiCallResult = { ok: false, status: 0, message: '百度搭子活动接口不可达' }

  for (const base of GROWTH_HOSTS) {
    const hostname = new URL(base).hostname
    const headers: Record<string, string> = {
      cookie: buildCookieHeader(cookies, hostname) || buildCookieHeader(cookies),
      accept: 'application/json, text/plain, */*',
      'x-dumate-client-type': 'web',
      'user-agent': DUMATE_UA,
      referer: `${base}/app`,
      origin: base,
      ...(options.extraHeaders ?? {}),
    }
    const csrf = extractCsrfToken(cookies, hostname) || extractCsrfToken(cookies)
    if (csrf.length > 0) headers.csrftoken = csrf
    if (method !== 'GET') {
      headers['content-type'] = 'application/json'
      headers['x-requested-with'] = 'XMLHttpRequest'
    }

    try {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers,
        ...(method === 'GET' ? {} : { body: JSON.stringify(options.body ?? {}) }),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      })
      if (response.status >= 300 && response.status < 400) {
        return { ok: false, status: 401, expired: true, message: '百度搭子登录态已过期，请重新登录' }
      }
      const text = await response.text()
      let payload: Record<string, unknown> | undefined
      try { payload = asRecord(JSON.parse(text)) } catch { payload = undefined }

      // Bare gateway 403 (`{"error":"forbidden"}`) -> try next host.
      if (response.status === 403 && payload?.error === 'forbidden' && payload.code === undefined) {
        last = { ok: false, status: 403, message: '当前域名返回 403，已尝试切换域名' }
        continue
      }
      if (response.status === 401 || (text.trim().startsWith('<') && /login|\u767b\u5f55/i.test(text.slice(0, 400)))) {
        return { ok: false, status: 401, expired: true, message: '百度搭子登录态已过期，请重新登录' }
      }
      if (response.status >= 500 || payload === undefined) {
        last = { ok: false, status: response.status, message: `活动接口 ${hostname} HTTP ${response.status}` }
        continue
      }
      const rawCode = payload.code
      const numericCode = typeof rawCode === 'number'
        ? rawCode
        : (typeof rawCode === 'string' && /^\d+$/.test(rawCode) ? Number(rawCode) : undefined)
      const expired = numericCode === 10001 || numericCode === 10006
      const msgField = payload.message
      const msg = typeof msgField === 'string'
        ? msgField
        : (asRecord(msgField)?.global !== undefined ? String(asRecord(msgField)?.global) : '')
      if (expired) {
        return { ok: false, status: 401, ...(numericCode !== undefined ? { code: numericCode } : {}), expired: true, message: msg || '百度搭子登录态已过期，请重新登录' }
      }
      if (!response.ok || payload.success === false || (numericCode !== undefined && numericCode !== 0)) {
        return {
          ok: false,
          status: response.status,
          ...(numericCode !== undefined ? { code: numericCode } : {}),
          message: msg || `活动接口错误（code=${String(rawCode ?? response.status)}）`,
          result: payload.result ?? payload.data,
        }
      }
      return {
        ok: true,
        status: response.status,
        code: 0,
        result: payload.result ?? payload.data ?? payload,
      }
    } catch (error) {
      last = { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) }
    }
  }
  return last
}

/** Parse raw `/growth-plan/tasks` `result` into normalized groups and flat task list. */
export function parseGrowthGroups(raw: unknown): { groups: GrowthTaskGroup[]; tasks: GrowthTaskItem[] } {
  const rec = asRecord(raw)
  const rawGroups = Array.isArray(rec?.groups)
    ? rec.groups
    : (Array.isArray(rec?.tasks) ? [{ group_code: 'default', group_name: '成长任务', tasks: rec.tasks }] : [])
  const groups: GrowthTaskGroup[] = []
  const flat: GrowthTaskItem[] = []

  for (const gItem of rawGroups) {
    const g = asRecord(gItem)
    if (g === undefined) continue
    const groupCode = typeof g.group_code === 'string' ? g.group_code : 'default'
    const groupName = typeof g.group_name === 'string' && g.group_name.trim().length > 0 ? g.group_name.trim() : groupCode
    const bonusRewardCount = Math.max(0, Math.floor(asNumber(g.bonus_reward_count, 0)))
    const bonusRewardPoints = Math.max(0, asNumber(g.bonus_reward_points, 0))
    const rawTasks = Array.isArray(g.tasks) ? g.tasks : []
    const tasks: GrowthTaskItem[] = []

    for (const tItem of rawTasks) {
      const t = asRecord(tItem)
      if (t === undefined) continue
      const rawId = t.task_id ?? t.taskId
      if (typeof rawId !== 'number' && (typeof rawId !== 'string' || rawId.trim().length === 0)) continue
      const taskId = typeof rawId === 'number' ? rawId : rawId.trim()
      const taskType = String(t.task_type ?? t.taskType ?? '').trim()
      const title = String(t.title ?? t.task_name ?? t.taskName ?? `任务 ${taskId}`).trim()
      const subTitle = String(t.sub_title ?? t.subTitle ?? '').trim()
      const query = String(t.query ?? '').trim()
      const rewardCount = Math.max(0, Math.floor(asNumber(t.reward_count ?? t.rewardCount, 0)))
      const rewardPoints = Math.max(0, asNumber(t.reward_points ?? t.rewardPoints, 0))
      const repeatCount = Math.max(1, Math.floor(asNumber(t.repeat_count ?? t.repeatCount, 1)))
      const completedCount = Math.max(0, Math.floor(asNumber(t.completed_count ?? t.completedCount, 0)))
      const done = t.finished === true || completedCount >= repeatCount
      const automatable = AUTOMATABLE_TASK_TYPES.has(taskType)
      const entry: GrowthTaskItem = {
        taskId,
        taskType,
        groupCode,
        groupName,
        title,
        subTitle,
        query,
        rewardCount,
        rewardPoints,
        repeatCount,
        completedCount,
        done,
        automatable,
      }
      tasks.push(entry)
      flat.push(entry)
    }

    if (tasks.length > 0) {
      groups.push({ groupCode, groupName, bonusRewardCount, bonusRewardPoints, tasks })
    }
  }
  return { groups, tasks: flat }
}

function parsePrizeItem(raw: unknown): GrowthPrizeRecord | undefined {
  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  const prizeName = String(rec.prize_name ?? rec.prizeName ?? rec.name ?? '').trim()
  if (prizeName.length === 0) return undefined
  const prizeType = String(rec.prize_type ?? rec.prizeType ?? '').trim()
  const recordId = rec.draw_record_id ?? rec.drawRecordId
  const drawRecordId = typeof recordId === 'string' || typeof recordId === 'number' ? String(recordId) : undefined
  const drawTime = typeof rec.draw_time === 'string' ? rec.draw_time : (typeof rec.drawTime === 'string' ? rec.drawTime : undefined)
  const rawVal = rec.prize_value ?? rec.prizeValue
  const prizeValue = typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : null
  const needContact = rec.need_contact === true || rec.needContact === true || prizeType.toUpperCase() === 'PHYSICAL'
  return {
    ...(drawRecordId !== undefined ? { drawRecordId } : {}),
    prizeName,
    prizeType,
    prizeValue,
    needContact,
    ...(drawTime !== undefined ? { drawTime } : {}),
  }
}

/**
 * Fetch the read-only Growth Plan snapshot (tasks, groups, remaining draws, and won prizes).
 * @param options - credential inputs and optional fetch override.
 * @returns growth-plan snapshot without mutating any state.
 */
export async function fetchGrowthPlan(options: GrowthQueryOptions = {}): Promise<GrowthPlanSnapshot> {
  const checkedAt = new Date().toISOString()
  const creds = loadDumateCredentials({
    ...(options.userDataDir !== undefined ? { userDataDir: options.userDataDir } : {}),
    ...(options.manualCookie !== undefined ? { manualCookie: options.manualCookie } : {}),
    ...(options.sessionPath !== undefined ? { sessionPath: options.sessionPath } : {}),
  })
  if (!creds.ok) {
    return {
      ok: false,
      enabled: false,
      remainingDraws: 0,
      groups: [],
      tasks: [],
      automatablePendingCount: 0,
      myPrizes: [],
      checkedAt,
      error: creds.error,
    }
  }

  const reqOpts = options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}
  const [tasksRes, drawRes] = await Promise.all([
    growthRequest('/api/dumate/activity/growth-plan/tasks', 'GET', creds.cookies, reqOpts),
    growthRequest('/api/dumate/activity/growth-plan/draw/status', 'GET', creds.cookies, reqOpts),
  ])

  if (!tasksRes.ok && !drawRes.ok) {
    return {
      ok: false,
      enabled: false,
      remainingDraws: 0,
      groups: [],
      tasks: [],
      automatablePendingCount: 0,
      myPrizes: [],
      checkedAt,
      error: tasksRes.message || drawRes.message || '读取成长计划失败',
    }
  }

  const { groups, tasks } = tasksRes.ok ? parseGrowthGroups(tasksRes.result) : { groups: [], tasks: [] }
  const drawRec = drawRes.ok ? asRecord(drawRes.result) : undefined
  const remainingDraws = Math.max(0, Math.floor(asNumber(drawRec?.remaining_draws ?? drawRec?.remainingDraws, 0)))
  const rawMyPrizes = Array.isArray(drawRec?.my_prizes ?? drawRec?.myPrizes) ? (drawRec?.my_prizes ?? drawRec?.myPrizes) as unknown[] : []
  const myPrizes = rawMyPrizes.map(parsePrizeItem).filter((p): p is GrowthPrizeRecord => p !== undefined)
  const automatablePendingCount = tasks.filter(t => !t.done && t.automatable).length

  return {
    ok: true,
    enabled: tasks.length > 0 || remainingDraws > 0,
    remainingDraws,
    groups,
    tasks,
    automatablePendingCount,
    myPrizes,
    checkedAt,
    ...(!tasksRes.ok && tasksRes.message ? { error: tasksRes.message } : {}),
  }
}

async function sendLowCostTaskQuery(query: string, options: GrowthQueryOptions): Promise<{ ok: boolean; error?: string }> {
  const doFetch = options.fetchImpl ?? fetch
  const gw = await fetchGatewayToken({
    ...(options.userDataDir !== undefined ? { userDataDir: options.userDataDir } : {}),
    ...(options.manualCookie !== undefined ? { manualCookie: options.manualCookie } : {}),
    ...(options.sessionPath !== undefined ? { sessionPath: options.sessionPath } : {}),
  })
  const url = resolveGatewayUrl(options.gatewayUrl ?? '')
  let lastErr = '发送任务对话失败'
  for (const model of QUERY_TASK_MODELS) {
    try {
      const response = await doFetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${gw.token}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'x-dumate-client-type': 'web',
          'x-dumate-account-id': 'global',
          'user-agent': DUMATE_UA,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: query }],
          stream: false,
          max_tokens: 16,
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      })
      if (response.ok) return { ok: true }
      const text = (await response.text().catch(() => '')).slice(0, 160)
      lastErr = `HTTP ${response.status}${text ? `: ${text}` : ''}`
      if (response.status === 401) break
    } catch (error) {
      lastErr = error instanceof Error ? error.message : String(error)
    }
  }
  return { ok: false, error: lastErr }
}

/**
 * Run one specific task (when `targetTaskId` is given) or all pending
 * automatable growth-plan tasks (`QUERY_INPUT` & `USE_SKILL`), then re-read
 * the server snapshot and points balance.
 */
export async function runAutomatableGrowthTasks(
  options: GrowthQueryOptions = {},
  targetTaskId?: number | string,
): Promise<GrowthTaskRunSummary> {
  const creds = loadDumateCredentials({
    ...(options.userDataDir !== undefined ? { userDataDir: options.userDataDir } : {}),
    ...(options.manualCookie !== undefined ? { manualCookie: options.manualCookie } : {}),
    ...(options.sessionPath !== undefined ? { sessionPath: options.sessionPath } : {}),
  })
  const beforeSnap = await fetchGrowthPlan(options)
  if (!creds.ok || !beforeSnap.ok) {
    return {
      ok: false,
      doneCount: 0,
      alreadyCount: 0,
      failCount: 1,
      skippedCount: 0,
      results: [],
      snapshot: beforeSnap,
      message: beforeSnap.error || (!creds.ok ? creds.error : '读取成长计划失败'),
    }
  }

  const beforePoints = options.fetchImpl === undefined ? await fetchPointsOverview(options).catch(() => undefined) : undefined
  const candidates = targetTaskId !== undefined
    ? beforeSnap.tasks.filter(t => String(t.taskId) === String(targetTaskId))
    : beforeSnap.tasks.filter(t => !t.done && t.automatable)

  const skippedCount = targetTaskId !== undefined
    ? 0
    : beforeSnap.tasks.filter(t => !t.done && !t.automatable).length

  if (candidates.length === 0) {
    return {
      ok: true,
      doneCount: 0,
      alreadyCount: 0,
      failCount: 0,
      skippedCount,
      results: [],
      snapshot: beforeSnap,
      message: targetTaskId !== undefined
        ? '未找到指定任务'
        : (skippedCount > 0 ? `暂无可自动执行的任务（另有 ${skippedCount} 项需客户端或手动完成）` : '所有可自动执行的任务均已完成'),
    }
  }

  const results: GrowthTaskRunItem[] = []
  const pauseMs = options.pauseMs ?? 600
  const reqOpts = options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}

  for (let i = 0; i < candidates.length; i += 1) {
    const task = candidates[i]!
    if (task.done) {
      results.push({ taskId: task.taskId, title: task.title, taskType: task.taskType, ok: true, already: true, message: '已完成' })
      continue
    }
    if (!task.automatable) {
      results.push({
        taskId: task.taskId,
        title: task.title,
        taskType: task.taskType,
        ok: false,
        skipped: true,
        message: `${task.taskType} 需客户端或手动完成`,
      })
      continue
    }

    if (task.taskType === 'QUERY_INPUT') {
      const prompt = task.query.length > 0 ? task.query : task.title
      const sent = await sendLowCostTaskQuery(prompt, options)
      if (!sent.ok) {
        results.push({
          taskId: task.taskId,
          title: task.title,
          taskType: task.taskType,
          ok: false,
          message: `发送匹配消息失败：${sent.error ?? '未知错误'}`,
        })
        continue
      }
    }

    const complete = await growthRequest('/api/dumate/activity/growth-plan/task/complete', 'POST', creds.cookies, {
      ...reqOpts,
      body: { task_id: task.taskId },
    })

    if (complete.ok) {
      const rec = asRecord(complete.result)
      const rewardCount = Math.max(0, Math.floor(asNumber(rec?.reward_count ?? rec?.rewardCount, 0)))
      results.push({
        taskId: task.taskId,
        title: task.title,
        taskType: task.taskType,
        ok: true,
        ...(rewardCount > 0 ? { rewardCount } : {}),
        message: rewardCount > 0 ? `完成（+${rewardCount} 次抽奖）` : '已完成',
      })
    } else {
      const already = complete.code === 410121 || /已发放|已完成/.test(complete.message ?? '')
      results.push({
        taskId: task.taskId,
        title: task.title,
        taskType: task.taskType,
        ok: already,
        ...(already ? { already: true } : {}),
        message: already ? '已领取过该任务奖励' : (complete.message ?? '上报完成失败'),
      })
    }

    if (i + 1 < candidates.length && pauseMs > 0) {
      await new Promise(resolve => { setTimeout(resolve, pauseMs) })
    }
  }

  const afterSnap = await fetchGrowthPlan(options)
  const afterPoints = options.fetchImpl === undefined ? await fetchPointsOverview(options).catch(() => undefined) : undefined
  const doneCount = results.filter(r => r.ok && !r.already).length
  const alreadyCount = results.filter(r => r.already === true).length
  const failCount = results.filter(r => !r.ok && !r.skipped).length
  const drawsDelta = Math.max(0, afterSnap.remainingDraws - beforeSnap.remainingDraws)
  const pointsDelta = beforePoints?.available !== undefined && afterPoints?.available !== undefined
    ? Math.round((afterPoints.available - beforePoints.available) * 100) / 100
    : undefined

  const parts: string[] = []
  if (doneCount > 0) parts.push(`完成 ${doneCount} 项任务`)
  if (alreadyCount > 0) parts.push(`${alreadyCount} 项已领取`)
  if (failCount > 0) parts.push(`${failCount} 项失败`)
  if (drawsDelta > 0) parts.push(`抽奖次数 +${drawsDelta}`)
  if (pointsDelta !== undefined && pointsDelta > 0) parts.push(`积分 +${pointsDelta}`)
  const summaryMsg = parts.length > 0 ? parts.join('，') : '执行结束'

  return {
    ok: failCount === 0,
    doneCount,
    alreadyCount,
    failCount,
    skippedCount,
    ...(pointsDelta !== undefined ? { pointsDelta } : {}),
    drawsDelta,
    results,
    snapshot: afterSnap,
    message: summaryMsg,
  }
}

/**
 * Execute one user-triggered lottery draw (`POST /growth-plan/draw`),
 * returning the won prize and refreshed snapshot.
 */
export async function drawGrowthLottery(options: GrowthQueryOptions = {}): Promise<GrowthDrawRunResult> {
  const creds = loadDumateCredentials({
    ...(options.userDataDir !== undefined ? { userDataDir: options.userDataDir } : {}),
    ...(options.manualCookie !== undefined ? { manualCookie: options.manualCookie } : {}),
    ...(options.sessionPath !== undefined ? { sessionPath: options.sessionPath } : {}),
  })
  const beforeSnap = await fetchGrowthPlan(options)
  if (!creds.ok || !beforeSnap.ok) {
    return {
      ok: false,
      message: beforeSnap.error || (!creds.ok ? creds.error : '读取抽奖状态失败'),
      snapshot: beforeSnap,
    }
  }
  if (beforeSnap.remainingDraws <= 0) {
    return {
      ok: false,
      message: '当前没有剩余抽奖次数，先完成成长任务可获得抽奖次数',
      snapshot: beforeSnap,
    }
  }

  const reqOpts = options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}
  const res = await growthRequest('/api/dumate/activity/growth-plan/draw', 'POST', creds.cookies, {
    ...reqOpts,
    body: {},
    extraHeaders: { 'x-bce-request-id': randomUUID() },
  })
  const afterSnap = await fetchGrowthPlan(options)

  if (!res.ok) {
    return {
      ok: false,
      message: res.message || '抽奖失败',
      snapshot: afterSnap,
    }
  }

  const prize = parsePrizeItem(res.result)
  const prizeName = prize?.prizeName ?? '未知奖品'
  const needContact = prize?.needContact === true
  const message = needContact
    ? `恭喜抽中实物奖品「${prizeName}」！请前往百度搭子官网活动页填写收货联系方式`
    : `恭喜抽中「${prizeName}」！奖励已发放到账号`

  return {
    ok: true,
    prizeName,
    ...(prize?.prizeType ? { prizeType: prize.prizeType } : {}),
    ...(prize?.drawRecordId !== undefined ? { drawRecordId: prize.drawRecordId } : {}),
    needContact,
    message,
    snapshot: afterSnap,
  }
}

const MAX_AUTO_TASK_WAVES = 5
const MAX_AUTO_DRAWS_PER_RUN = 20

/**
 * Full-auto Growth Plan cycle:
 * 1. Repeatedly completes all pending web-automatable tasks (`QUERY_INPUT` &
 *    `USE_SKILL`) across unlocked waves (manual/client tasks are ignored).
 * 2. Automatically claims all remaining lottery draws (bounded safely).
 * 3. Re-reads final snapshot and points balance delta.
 */
export async function runGrowthAutoCycle(options: GrowthQueryOptions = {}): Promise<GrowthAutoRunResult> {
  const at = new Date().toISOString()
  const beforePoints = options.fetchImpl === undefined ? await fetchPointsOverview(options).catch(() => undefined) : undefined
  let snap = await fetchGrowthPlan(options)
  if (!snap.ok) {
    return {
      ok: false,
      tasksDoneCount: 0,
      tasksFailedCount: 0,
      drawsCount: 0,
      prizesWon: [],
      snapshot: snap,
      message: snap.error || '读取成长计划失败',
      at,
    }
  }

  const pauseMs = options.pauseMs ?? 700
  let tasksDoneCount = 0
  let tasksFailedCount = 0
  const attemptedTaskIds = new Set<string>()
  let lastError = ''

  for (let wave = 0; wave < MAX_AUTO_TASK_WAVES; wave += 1) {
    const pending = snap.tasks.filter(t => !t.done && t.automatable && !attemptedTaskIds.has(String(t.taskId)))
    if (pending.length === 0) break
    let waveDone = 0
    for (let i = 0; i < pending.length; i += 1) {
      const task = pending[i]!
      attemptedTaskIds.add(String(task.taskId))
      const res = await runAutomatableGrowthTasks(options, task.taskId)
      snap = res.snapshot
      if (res.doneCount > 0) {
        tasksDoneCount += res.doneCount
        waveDone += res.doneCount
      } else if (res.failCount > 0) {
        tasksFailedCount += res.failCount
        lastError = res.results[0]?.message || res.message
      }
      if (i + 1 < pending.length && pauseMs > 0) {
        await new Promise(resolve => { setTimeout(resolve, pauseMs) })
      }
    }
    if (waveDone === 0) break
    // Re-fetch to detect newly unlocked tasks from the next stage/wave.
    const nextSnap = await fetchGrowthPlan(options)
    if (nextSnap.ok) snap = nextSnap
    else break
  }

  let drawsCount = 0
  const prizesWon: { prizeName: string; prizeType?: string; needContact?: boolean }[] = []
  while (drawsCount < MAX_AUTO_DRAWS_PER_RUN && snap.remainingDraws > 0) {
    const drawRes = await drawGrowthLottery(options)
    snap = drawRes.snapshot
    if (!drawRes.ok) {
      lastError = drawRes.message || '抽奖失败'
      break
    }
    drawsCount += 1
    prizesWon.push({
      prizeName: drawRes.prizeName ?? '未知奖品',
      ...(drawRes.prizeType ? { prizeType: drawRes.prizeType } : {}),
      ...(drawRes.needContact === true ? { needContact: true } : {}),
    })
    if (snap.remainingDraws > 0 && drawsCount < MAX_AUTO_DRAWS_PER_RUN && pauseMs > 0) {
      await new Promise(resolve => { setTimeout(resolve, pauseMs) })
    }
  }

  const afterPoints = options.fetchImpl === undefined ? await fetchPointsOverview(options).catch(() => undefined) : undefined
  const pointsDelta = beforePoints?.available !== undefined && afterPoints?.available !== undefined
    ? Math.round((afterPoints.available - beforePoints.available) * 100) / 100
    : undefined

  const parts: string[] = []
  if (tasksDoneCount > 0) parts.push(`完成 ${tasksDoneCount} 项任务`)
  if (drawsCount > 0) {
    const prizeNames = prizesWon.map(p => p.prizeName).join('、')
    parts.push(`自动抽奖 ${drawsCount} 次（${prizeNames}）`)
  }
  if (pointsDelta !== undefined && pointsDelta > 0) parts.push(`净增 +${pointsDelta} 积分`)
  if (tasksFailedCount > 0) parts.push(`${tasksFailedCount} 项任务失败`)
  if (lastError.length > 0 && parts.length > 0) parts.push(`部分失败：${lastError}`)
  const hasPhysical = prizesWon.some(p => p.needContact === true)
  if (hasPhysical) parts.push('含实物奖品请前往官网填收货信息')

  const ok = tasksFailedCount === 0 && lastError.length === 0
  const message = parts.length > 0
    ? parts.join(' · ')
    : (lastError || '当前暂无可自动执行的任务或剩余抽奖次数')

  return {
    ok,
    tasksDoneCount,
    tasksFailedCount,
    drawsCount,
    prizesWon,
    ...(pointsDelta !== undefined ? { pointsDelta } : {}),
    snapshot: snap,
    message,
    at: new Date().toISOString(),
  }
}
