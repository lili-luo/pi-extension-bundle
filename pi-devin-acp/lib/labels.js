/**
 * Short Chinese label per stable failure code, prefixed onto messages that
 * reach the transcript so a bare English code is readable at a glance, plus
 * bilingual display labels for Devin session modes, permission policies, and
 * model families.
 * @module pi-devin-acp/labels
 */

/** Code → short Chinese label. Unknown codes stay unlabelled. */
export const FAILURE_LABELS                                   = {
  RATE_LIMIT: '频率限制',
  QUOTA: '额度用尽',
  AUTH: '未登录',
  CLI_NOT_FOUND: '未安装 CLI',
  CONTEXT_WINDOW_EXCEEDED: '上下文超限',
  TIMEOUT: '超时',
  TRANSPORT: '连接中断',
  SERVER: '服务端错误',
  REFUSAL: '请求被拒绝',
  MAX_SESSIONS: '并发已满',
  UNKNOWN_MODEL: '模型不可用',
  INVALID_MODEL_CONFIG: '模型参数未生效',
  IMAGE_TOO_LARGE: '图片过大',
  EMPTY_RESPONSE: '空响应',
  CLIENT: '请求无效',
  PROCESS_CLEANUP_FAILED: '进程未退出',
  PLAN_REQUIRED: '套餐不含该模型',
  PROVIDER_ERROR: '模型请求失败',
}

/**
 * Prefix a message with its code's short label.
 * @param code - stable failure code.
 * @param message - provider or plugin message.
 * @returns `[频率限制] …`, or the message unchanged for unlabelled codes.
 */
export function labeled(code        , message        )         {
  const label = FAILURE_LABELS[code]
  return label === undefined || message.startsWith(`[${label}]`) ? message : `[${label}] ${message}`
}

/**
 * Human-readable label for a Devin session mode selector.
 * @param mode - Devin mode or `auto`.
 * @param locale - `'zh'` or `'en'`.
 * @returns localized mode label.
 */
export function modeLabel(mode        , locale              = 'en')         {
  const zh = locale === 'zh'
  switch (mode) {
    case 'auto':
      return zh ? '自动（跟随 DSH）' : 'Auto (follow DSH)'
    case 'accept-edits':
      return zh ? '自动接受编辑' : 'Accept edits'
    case 'smart':
      return zh ? '智能审批' : 'Smart approval'
    case 'plan':
      return zh ? '规划只读' : 'Plan (read-only)'
    case 'ask':
      return zh ? '每次询问' : 'Ask every action'
    case 'bypass':
      return zh ? '全放行（危险）' : 'Bypass all (dangerous)'
    default:
      return mode
  }
}

/**
 * Human-readable label for a Devin tool permission policy.
 * @param policy - permission policy id.
 * @param locale - `'zh'` or `'en'`.
 * @returns localized policy label.
 */
export function permissionPolicyLabel(policy        , locale              = 'en')         {
  const zh = locale === 'zh'
  switch (policy) {
    case 'auto-allow':
      return zh ? '自动允许原生工具' : 'Auto-allow native tools'
    case 'ask-dsh':
      return zh ? '拒绝未桥接审批（安全）' : 'Deny unbridged prompts (safe)'
    case 'auto-deny':
      return zh ? '全部拒绝' : 'Auto-deny all'
    default:
      return policy
  }
}


//# sourceURL=../src/labels.ts