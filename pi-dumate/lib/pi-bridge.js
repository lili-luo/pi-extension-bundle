/**
 * Pi Coding Agent extension adapter for Baidu DuMate (`pi-dumate`).
 *
 * Bridges Pi 1.8.0's `TranscriptContext` and `AssistantMessageEventStream`
 * protocol onto {@link DumateRuntime} with:
 * - Pruned 15-model catalog (12 direct models + 3 official auto tiers) and
 *   exact per-family `thinkingLevelMap`
 * - Per-index parallel tool-call tracking with cumulative `parseStreamingJson`
 * - Native `onPayload` / `onResponse` / `onProviderStreamEvent` hooks
 * - Automatic pre-visible-output retry on transient errors + smart 429 failover
 * - Full `/dumate` TUI menu, CLI subcommands, live footer status, and explicit
 *   `/dumate import-dsh` migration
 * @module pi-dumate/pi-bridge
 */
import { calculateCost, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, getSystemMessageText, parseStreamingJson, parseToolCallArguments, renderSystemMessageUpdate, } from '@earendil-works/pi-ai';
import { buildPiThinkingLevelMap, } from "./catalog.js";
import { saveConfigFile } from "./config.js";
import { DumateError, } from "./runtime.js";
/** Custom Pi API identifier declared on DuMate models. */
export const DUMATE_PI_API = 'dumate-gateway';
/** Placeholder baseUrl required by Pi's provider validator. */
export const DUMATE_PI_BASE_URL = 'https://dumate-svc.baidu.com/gateway/apis/v1';
/** Placeholder apiKey so Pi treats DuMate as configured without `/login`. */
export const DUMATE_PI_PLACEHOLDER_KEY = 'dumate-local-session';
/** Maximum pre-visible retries for transient network / 5xx / short 429 failures. */
export const MAX_STREAM_RETRIES = 3;
const RETRYABLE_CODES = new Set([
    'RATE_LIMIT',
    'SERVER',
    'TIMEOUT',
    'TRANSPORT',
]);
const BASE_BACKOFF_MS = 1_500;
const MAX_BACKOFF_MS = 15_000;
const JITTER_RATIO = 0.15;
const VALID_PI_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const VALID_DUMATE_EFFORTS = new Set(['off', 'low', 'medium', 'high', 'max']);
/**
 * Map a Pi thinking level onto the exact DuMate effort identifier for a model.
 */
export function mapPiReasoningToDumateEffort(reasoning, spec) {
    if (reasoning === undefined || spec === undefined)
        return undefined;
    const normalized = reasoning.trim().toLowerCase();
    if (!VALID_PI_LEVELS.has(normalized))
        return undefined;
    const mapped = buildPiThinkingLevelMap(spec)[normalized];
    if (mapped === null || !VALID_DUMATE_EFFORTS.has(mapped))
        return undefined;
    return mapped;
}
/** Build Pi `ProviderModelConfig[]` from the active {@link DumateRuntime} catalog. */
export function buildPiModels(runtime) {
    return runtime.models().map((entry) => {
        const spec = entry.reasoningSpec;
        const hasReasoning = entry.reasoning && spec !== undefined;
        return {
            type: 'chat',
            id: entry.id,
            name: entry.name,
            api: DUMATE_PI_API,
            baseUrl: DUMATE_PI_BASE_URL,
            reasoning: hasReasoning,
            ...(hasReasoning ? { thinkingLevelMap: buildPiThinkingLevelMap(spec) } : {}),
            input: entry.supportsImage ? ['text', 'image'] : ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: entry.contextWindow,
            maxTokens: entry.maxTokens,
        };
    });
}
function convertUserContent(content) {
    if (typeof content === 'string') {
        return content.length > 0 ? [{ type: 'text', text: content }] : [];
    }
    const parts = [];
    for (const item of content) {
        if (item.type === 'text') {
            if (item.text.length > 0)
                parts.push({ type: 'text', text: item.text });
        }
        else if (item.type === 'image') {
            parts.push({ type: 'image', data: item.data, mimeType: item.mimeType });
        }
    }
    return parts;
}
function convertAssistantContent(content) {
    const parts = [];
    for (const item of content) {
        if (item.type === 'text') {
            if (item.text.length > 0)
                parts.push({ type: 'text', text: item.text });
        }
        else if (item.type === 'thinking') {
            if (item.thinking.length > 0)
                parts.push({ type: 'reasoning', text: item.thinking });
        }
        else if (item.type === 'toolCall') {
            parts.push({
                type: 'tool-call',
                id: item.id,
                name: item.name,
                arguments: JSON.stringify(item.arguments ?? {}),
            });
        }
    }
    return parts;
}
function convertToolResultContent(content) {
    const parts = [];
    for (const item of content) {
        if (item.type === 'text') {
            if (item.text.length > 0)
                parts.push({ type: 'text', text: item.text });
        }
        else if (item.type === 'image') {
            parts.push({ type: 'image', data: item.data, mimeType: item.mimeType });
        }
    }
    return parts;
}
function convertTool(tool) {
    return {
        name: tool.name,
        description: tool.description,
        parameters: (tool.parameters ?? {}),
    };
}
/**
 * Convert a Pi `TranscriptContext` (or raw `Context`) into {@link DumateChatInput}.
 */
export function convertPiContextToChatInput(model, context, spec, options) {
    const rawContext = context;
    const messages = context.messages;
    const firstIsSystem = messages[0]?.role === 'system';
    const currentSystem = getCurrentSystemPrompt(messages);
    const baseSystem = firstIsSystem
        ? getSystemMessageText(messages[0])
        : (rawContext.systemPrompt ?? '');
    const system = baseSystem.length > 0
        ? baseSystem
        : (!firstIsSystem && currentSystem.length > 0 ? currentSystem : '');
    const resolvedTools = getCurrentTools(messages);
    const effectiveTools = resolvedTools.length > 0 ? resolvedTools : (rawContext.tools ?? []);
    const startIdx = firstIsSystem ? 1 : 0;
    const converted = [];
    for (let i = startIdx; i < messages.length; i++) {
        const msg = messages[i];
        if (msg.role === 'system') {
            const updateText = renderSystemMessageUpdate(msg);
            if (updateText.trim().length > 0) {
                converted.push({ role: 'system', content: [{ type: 'text', text: updateText }] });
            }
            continue;
        }
        if (msg.role === 'user') {
            converted.push({ role: 'user', content: convertUserContent(msg.content) });
            continue;
        }
        if (msg.role === 'assistant') {
            converted.push({ role: 'assistant', content: convertAssistantContent(msg.content) });
            continue;
        }
        if (msg.role === 'toolResult') {
            converted.push({
                role: 'tool',
                toolCallId: msg.toolCallId,
                content: convertToolResultContent(msg.content),
            });
        }
    }
    // Pi omits `options.reasoning` when the user sets thinking to `off`.
    // Materialize `'off'` for switchable models so DuMate receives explicit
    // `reasoning_effort: "none"` and does not fall back to thinking ON.
    const effort = options?.reasoning !== undefined
        ? mapPiReasoningToDumateEffort(options.reasoning, spec)
        : (spec !== undefined ? (spec.mode === 'switchable' ? 'off' : spec.defaultEffort) : undefined);
    return {
        model: model.id,
        ...(system.length > 0 ? { system } : {}),
        messages: converted,
        ...(effectiveTools.length > 0 ? { tools: effectiveTools.map(convertTool) } : {}),
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        ...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    };
}
function isSignalAborted(signal) {
    return signal?.aborted === true;
}
function toProviderResponse(response) {
    const headers = {};
    response.headers.forEach((value, key) => {
        headers[key] = value;
    });
    return { status: response.status, headers };
}
/** Abort-aware sleep helper for pre-visible retry backoff. */
export async function sleepWithAbort(ms, signal) {
    if (isSignalAborted(signal))
        return false;
    if (ms <= 0)
        return true;
    return await new Promise((resolve) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve(true);
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            resolve(false);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
/**
 * Compute jittered backoff delay in ms for a transient failure, or `-1` when
 * the error is non-retryable or the upstream retry-after exceeds the retry window.
 */
export function computeRetryDelayMs(error, attempt, random = Math.random) {
    const code = error instanceof DumateError ? error.code : undefined;
    if (code === undefined || !RETRYABLE_CODES.has(code))
        return -1;
    const retryAfter = error instanceof DumateError ? error.providerRetryAfterMs : undefined;
    if (retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter > 0) {
        if (retryAfter > MAX_BACKOFF_MS)
            return -1;
        const jitter = retryAfter * JITTER_RATIO * (random() * 2 - 1);
        const floor = Math.min(BASE_BACKOFF_MS, retryAfter);
        return Math.max(floor, Math.min(MAX_BACKOFF_MS, Math.round(retryAfter + jitter)));
    }
    const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * (2 ** attempt));
    const jitter = base * JITTER_RATIO * (random() * 2 - 1);
    return Math.max(BASE_BACKOFF_MS, Math.min(MAX_BACKOFF_MS, Math.round(base + jitter)));
}
/**
 * Build a Pi 1.8.0 `streamSimple` handler driving {@link DumateRuntime.stream}.
 * Tracks blocks per SSE index so parallel tool calls accumulate and stream valid
 * partial JSON independently, while closing thinking/text blocks eagerly on transitions.
 */
export function createPiStreamSimple(bridgeOptions) {
    const { runtime } = bridgeOptions;
    const sleepFn = bridgeOptions.sleep ?? sleepWithAbort;
    const maxRetries = bridgeOptions.maxRetries ?? MAX_STREAM_RETRIES;
    const randomFn = bridgeOptions.random ?? Math.random;
    return (model, context, options) => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
            const output = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: 'pending',
                timestamp: Date.now(),
            };
            let started = false;
            let emittedVisible = false;
            const blocks = new Map();
            const ensureStarted = () => {
                if (started)
                    return;
                started = true;
                stream.push({ type: 'start', partial: output });
            };
            const closeTrackedBlock = (entry) => {
                if (entry.closed)
                    return;
                entry.closed = true;
                const target = output.content[entry.contentIndex];
                if (target === undefined)
                    return;
                if (entry.type === 'thinking' && target.type === 'thinking') {
                    stream.push({ type: 'thinking_end', contentIndex: entry.contentIndex, content: target.thinking, partial: output });
                }
                else if (entry.type === 'text' && target.type === 'text') {
                    stream.push({ type: 'text_end', contentIndex: entry.contentIndex, content: target.text, partial: output });
                }
                else if (entry.type === 'toolCall' && target.type === 'toolCall') {
                    stream.push({ type: 'toolcall_end', contentIndex: entry.contentIndex, toolCall: target, partial: output });
                }
            };
            const closeOpenNonToolBlocks = (exceptIndex) => {
                for (const [idx, entry] of blocks.entries()) {
                    if (idx === exceptIndex || entry.closed || entry.type === 'toolCall')
                        continue;
                    closeTrackedBlock(entry);
                }
            };
            const closeAllBlocks = () => {
                for (const entry of blocks.values()) {
                    closeTrackedBlock(entry);
                }
            };
            const openBlockFor = (rawIndex, kind) => {
                const existing = blocks.get(rawIndex);
                if (existing !== undefined && !existing.closed)
                    return existing;
                ensureStarted();
                if (kind !== 'thinking')
                    closeOpenNonToolBlocks(rawIndex);
                const contentIndex = output.content.length;
                if (kind === 'thinking') {
                    output.content.push({ type: 'thinking', thinking: '' });
                    stream.push({ type: 'thinking_start', contentIndex, partial: output });
                }
                else if (kind === 'text') {
                    emittedVisible = true;
                    output.content.push({ type: 'text', text: '' });
                    stream.push({ type: 'text_start', contentIndex, partial: output });
                }
                else {
                    emittedVisible = true;
                    output.content.push({ type: 'toolCall', id: '', name: '', arguments: {} });
                    stream.push({ type: 'toolcall_start', contentIndex, partial: output });
                }
                const entry = { contentIndex, type: kind, argsBuf: '', closed: false };
                blocks.set(rawIndex, entry);
                return entry;
            };
            const failStream = (reason, message) => {
                closeAllBlocks();
                output.stopReason = reason;
                output.errorMessage = message;
                stream.push({ type: 'error', reason, error: output });
                stream.end();
            };
            try {
                if (isSignalAborted(options?.signal)) {
                    failStream('aborted', 'Request aborted');
                    return;
                }
                const spec = runtime.find(model.id).reasoningSpec;
                const chatInput = convertPiContextToChatInput(model, context, spec, options);
                const modelForHook = (effectiveModelId) => (effectiveModelId === model.id ? model : { ...model, id: effectiveModelId });
                const reqWithHooks = {
                    ...chatInput,
                    ...(options?.onPayload !== undefined
                        ? {
                            onPayload: async (payload, effectiveModelId) => {
                                const replaced = await options.onPayload(payload, modelForHook(effectiveModelId));
                                return replaced !== undefined && replaced !== null && typeof replaced === 'object'
                                    ? replaced
                                    : undefined;
                            },
                        }
                        : {}),
                    ...(options?.onResponse !== undefined
                        ? {
                            onResponse: async (response, effectiveModelId) => {
                                await options.onResponse(toProviderResponse(response), modelForHook(effectiveModelId));
                            },
                        }
                        : {}),
                };
                let attempt = 0;
                for (;;) {
                    let terminalReason;
                    let streamError;
                    try {
                        for await (const chunk of runtime.stream(reqWithHooks)) {
                            if (options?.onProviderStreamEvent !== undefined) {
                                await options.onProviderStreamEvent(chunk, model);
                            }
                            switch (chunk.type) {
                                case 'block-start': {
                                    const kind = chunk.blockType === 'reasoning'
                                        ? 'thinking'
                                        : chunk.blockType === 'tool-call'
                                            ? 'toolCall'
                                            : 'text';
                                    openBlockFor(chunk.index, kind);
                                    break;
                                }
                                case 'reasoning-delta': {
                                    const entry = openBlockFor(chunk.index, 'thinking');
                                    const target = output.content[entry.contentIndex];
                                    target.thinking += chunk.text;
                                    stream.push({
                                        type: 'thinking_delta',
                                        contentIndex: entry.contentIndex,
                                        delta: chunk.text,
                                        partial: output,
                                    });
                                    break;
                                }
                                case 'text-delta': {
                                    emittedVisible = true;
                                    const entry = openBlockFor(chunk.index, 'text');
                                    const target = output.content[entry.contentIndex];
                                    target.text += chunk.text;
                                    stream.push({
                                        type: 'text_delta',
                                        contentIndex: entry.contentIndex,
                                        delta: chunk.text,
                                        partial: output,
                                    });
                                    break;
                                }
                                case 'tool-call-delta': {
                                    emittedVisible = true;
                                    const entry = openBlockFor(chunk.index, 'toolCall');
                                    const target = output.content[entry.contentIndex];
                                    if (chunk.id.length > 0)
                                        target.id = chunk.id;
                                    if (chunk.name !== undefined && chunk.name.length > 0) {
                                        target.name = chunk.name;
                                    }
                                    if (chunk.argumentsDelta.length > 0) {
                                        entry.argsBuf += chunk.argumentsDelta;
                                        target.arguments = parseStreamingJson(entry.argsBuf);
                                    }
                                    stream.push({
                                        type: 'toolcall_delta',
                                        contentIndex: entry.contentIndex,
                                        delta: chunk.argumentsDelta,
                                        partial: output,
                                    });
                                    break;
                                }
                                case 'block-end': {
                                    const entry = blocks.get(chunk.index);
                                    if (entry === undefined || entry.closed)
                                        break;
                                    const target = output.content[entry.contentIndex];
                                    if (entry.type === 'thinking' && target?.type === 'thinking' && chunk.block.type === 'reasoning') {
                                        target.thinking = chunk.block.text;
                                        closeTrackedBlock(entry);
                                    }
                                    else if (entry.type === 'text' && target?.type === 'text' && chunk.block.type === 'text') {
                                        emittedVisible = true;
                                        target.text = chunk.block.text;
                                        closeTrackedBlock(entry);
                                    }
                                    else if (entry.type === 'toolCall' && target?.type === 'toolCall' && chunk.block.type === 'tool-call') {
                                        emittedVisible = true;
                                        target.id = chunk.block.id;
                                        target.name = chunk.block.name;
                                        Object.assign(target, parseToolCallArguments(chunk.block.arguments));
                                        closeTrackedBlock(entry);
                                    }
                                    break;
                                }
                                case 'usage': {
                                    output.usage.input = chunk.usage.inputTokens;
                                    output.usage.output = chunk.usage.outputTokens;
                                    output.usage.cacheRead = chunk.usage.cacheReadTokens ?? 0;
                                    output.usage.cacheWrite = 0;
                                    if (chunk.usage.reasoningTokens !== undefined) {
                                        output.usage.reasoning = chunk.usage.reasoningTokens;
                                    }
                                    output.usage.totalTokens = chunk.usage.totalTokens
                                        ?? (chunk.usage.inputTokens + chunk.usage.outputTokens + (chunk.usage.cacheReadTokens ?? 0));
                                    calculateCost(model, output.usage);
                                    break;
                                }
                                case 'finish': {
                                    closeAllBlocks();
                                    if (chunk.reason === 'stop')
                                        terminalReason = 'stop';
                                    else if (chunk.reason === 'tool-calls')
                                        terminalReason = 'toolUse';
                                    else if (chunk.reason === 'max-tokens')
                                        terminalReason = 'length';
                                    else
                                        streamError = chunk.message ?? '百度搭子返回了错误';
                                    break;
                                }
                            }
                        }
                        if (streamError !== undefined) {
                            failStream('error', streamError);
                            return;
                        }
                        ensureStarted();
                        closeAllBlocks();
                        const finalReason = terminalReason ?? 'stop';
                        output.stopReason = finalReason;
                        stream.push({ type: 'done', reason: finalReason, message: output });
                        stream.end();
                        bridgeOptions.onTurnFinished?.();
                        return;
                    }
                    catch (error) {
                        if (isSignalAborted(options?.signal) || (error instanceof DumateError && error.code === 'ABORTED')) {
                            failStream('aborted', error instanceof Error ? error.message : 'Request aborted');
                            return;
                        }
                        const delayMs = !emittedVisible && output.content.length === 0 && attempt < maxRetries
                            ? computeRetryDelayMs(error, attempt, randomFn)
                            : -1;
                        if (delayMs >= 0) {
                            attempt += 1;
                            const ok = await sleepFn(delayMs, options?.signal);
                            if (!ok) {
                                failStream('aborted', 'Request aborted');
                                return;
                            }
                            continue;
                        }
                        failStream('error', error instanceof Error ? error.message : String(error));
                        return;
                    }
                }
            }
            catch (error) {
                if (isSignalAborted(options?.signal)) {
                    failStream('aborted', 'Request aborted');
                }
                else {
                    failStream('error', error instanceof Error ? error.message : String(error));
                }
            }
        })();
        return stream;
    };
}
function formatPointsNumber(value) {
    return Number.isInteger(value) ? value.toLocaleString('en-US') : value.toFixed(1);
}
/** Compact footer status text displayed only while a `dumate` model is selected. */
export function formatFooterStatus(runtime) {
    const st = runtime.status();
    if (!st.signedIn)
        return 'DuMate · 未登录 (/dumate login)';
    if (st.state === 'expired')
        return 'DuMate · 登录过期 (/dumate login)';
    const parts = ['DuMate'];
    if (st.points?.available !== undefined) {
        parts.push(`${formatPointsNumber(st.points.available)} pts`);
    }
    else if (st.accountName.length > 0) {
        parts.push(st.accountName);
    }
    if (st.points?.throttled === true) {
        parts.push('限流中');
    }
    else if (st.cooldowns.length > 0) {
        const first = st.cooldowns[0];
        const mins = Math.max(1, Math.ceil(first.remainingMs / 60_000));
        parts.push(first.fallbackModelId && st.autoFallbackOnRateLimit ? `429→L0 (${mins}m)` : `冷却 ${mins}m`);
    }
    if (st.checkin.hasIssued === true) {
        parts.push('✓签到');
    }
    else if (st.checkin.hasIssued === false) {
        parts.push('待签到');
    }
    return parts.join(' · ');
}
function formatStatusReport(runtime) {
    const st = runtime.status();
    const lines = [];
    const stateLabel = st.state === 'ready'
        ? '已连接'
        : st.state === 'expired'
            ? '登录已过期'
            : st.state === 'error'
                ? '异常'
                : '未登录';
    lines.push(`百度搭子 (${st.provider}) — ${stateLabel}`);
    if (st.signedIn) {
        lines.push(`- 账号：${st.accountName || '百度账号'}（来源：${st.credentialSource}）`);
        lines.push(`- 令牌：${st.tokenValid ? `有效${st.tokenExpiresAt ? `至 ${st.tokenExpiresAt}` : ''}` : '待刷新'}`);
    }
    else {
        lines.push('- 凭证：未登录（运行 /dumate login、/dumate cookie 或 /dumate import-dsh）');
    }
    if (st.points !== undefined) {
        const ptsParts = [];
        if (st.points.available !== undefined)
            ptsParts.push(`可用 ${formatPointsNumber(st.points.available)}`);
        if (st.points.used !== undefined)
            ptsParts.push(`已用 ${formatPointsNumber(st.points.used)}`);
        if (st.points.total !== undefined)
            ptsParts.push(`总计 ${formatPointsNumber(st.points.total)}`);
        if (st.points.soonestExpireAt !== undefined)
            ptsParts.push(`最近到期 ${st.points.soonestExpireAt.slice(0, 10)}`);
        if (st.points.throttled === true)
            ptsParts.push('账号限流中');
        lines.push(`- 积分：${ptsParts.join(' · ')}`);
    }
    if (st.checkin.hasIssued !== undefined) {
        lines.push(`- 每日签到：${st.checkin.hasIssued ? '今日已签' : '今日待签'}${st.checkin.totalTimes !== undefined ? `（累计 ${st.checkin.totalTimes} 天）` : ''} · 自动签到=${st.checkin.autoCheckin ? '开' : '关'}`);
    }
    const enabledCount = st.availableModels.filter(m => m.enabled).length;
    lines.push(`- 模型目录：${enabledCount}/${st.availableModels.length} 个已启用（来源：${st.catalogSource}${st.catalogSyncedAt ? ` · ${st.catalogSyncedAt.slice(11, 19)}Z` : ''}）`);
    lines.push(`- 429 智能回退：${st.autoFallbackOnRateLimit ? '开启（deepseek-v41-flash → dm-auto-model/text.L0）' : '关闭'}`);
    lines.push(`- 网关：${st.gatewayUrl}`);
    lines.push(`- 存储目录：${st.homeDir}`);
    if (st.cooldowns.length > 0) {
        lines.push('- 活跃冷却：');
        for (const c of st.cooldowns) {
            const mins = Math.max(1, Math.ceil(c.remainingMs / 60_000));
            lines.push(`  · ${c.modelId}：剩余约 ${mins} 分钟${c.fallbackModelId ? `（可回退 ${c.fallbackModelId}）` : ''}`);
        }
    }
    if (st.observedBackends.length > 0) {
        lines.push('- 实测路由后端：');
        for (const obs of st.observedBackends) {
            lines.push(`  · ${obs.modelId} → ${obs.realModel}${obs.displayName ? ` (${obs.displayName})` : ''}`);
        }
    }
    if (st.error !== undefined)
        lines.push(`- 最近错误：${st.error}`);
    return lines.join('\n');
}
function formatModelsList(runtime) {
    const st = runtime.status();
    const lines = [`百度搭子模型列表（${st.availableModels.filter(m => m.enabled).length}/${st.availableModels.length} 启用，来源：${st.catalogSource}）：`];
    for (const m of st.availableModels) {
        const tags = [];
        if (m.supportsImage)
            tags.push('视觉');
        if (m.supportsToolImage)
            tags.push('工具图');
        if (m.reasoningSpec !== undefined) {
            tags.push(m.reasoningSpec.mode === 'always' ? '深度思考' : `思考:${m.reasoningSpec.efforts.join('/')}`);
        }
        if (m.realBackend !== undefined)
            tags.push(`自动档→${m.observedBackend ?? m.realBackend}`);
        if (m.pointsPer1kOut !== undefined)
            tags.push(`${m.pointsPer1kOut}pt/k`);
        lines.push(`${m.enabled ? '[x]' : '[ ]'} ${m.id} — ${m.rawLabel ?? m.name}${tags.length > 0 ? ` (${tags.join(' · ')})` : ''}`);
    }
    return lines.join('\n');
}
/**
 * Register the DuMate provider, `/dumate` command, footer status, and lifecycle
 * hooks into Pi's {@link ExtensionAPI}.
 */
export function registerDumateExtension(pi, runtime, configState, options = {}) {
    const providerId = runtime.providerId();
    let disposed = false;
    let lastCtx;
    const syncFooterStatus = (ctx) => {
        if (ctx !== undefined)
            lastCtx = ctx;
        const target = ctx ?? lastCtx;
        if (target === undefined)
            return;
        if (disposed || target.model?.provider !== providerId) {
            if (!disposed)
                target.ui.setStatus('dumate', undefined);
            return;
        }
        target.ui.setStatus('dumate', formatFooterStatus(runtime));
    };
    options.setFallbackHandler?.((notice) => {
        if (disposed || lastCtx === undefined)
            return;
        const mins = notice.retryAfterMs !== undefined ? `（冷却约 ${Math.max(1, Math.ceil(notice.retryAfterMs / 60_000))} 分钟）` : '';
        lastCtx.ui.notify(`DuMate: ${notice.fromModel} 触发限流${mins}，已自动切换到 ${notice.toModel}（同款 DeepSeek-V4.1 Flash 后端）`, 'warning');
        syncFooterStatus(lastCtx);
    });
    const streamSimple = createPiStreamSimple({
        runtime,
        onTurnFinished: () => syncFooterStatus(undefined),
    });
    const buildProviderConfig = () => ({
        name: runtime.displayName(),
        baseUrl: DUMATE_PI_BASE_URL,
        apiKey: DUMATE_PI_PLACEHOLDER_KEY,
        authHeader: false,
        api: DUMATE_PI_API,
        models: buildPiModels(runtime),
        refreshModels: async (refreshCtx) => {
            if (refreshCtx.allowNetwork && !refreshCtx.signal.aborted && runtime.status().signedIn) {
                await Promise.race([
                    runtime.warmup({ forceCatalog: refreshCtx.force === true }),
                    new Promise((_, reject) => {
                        refreshCtx.signal.addEventListener('abort', () => reject(new Error('Model refresh aborted')), { once: true });
                    }),
                ]).catch(() => undefined);
            }
            return buildPiModels(runtime);
        },
        streamSimple,
    });
    const refreshProvider = () => {
        if (disposed)
            return;
        pi.registerProvider(providerId, buildProviderConfig());
        options.onRefreshProvider?.();
    };
    refreshProvider();
    const persistPatch = (patch, ctx) => {
        runtime.configure(patch);
        configState.config = runtime.getConfig();
        saveConfigFile(configState.config, configState.configPath);
        refreshProvider();
        syncFooterStatus(ctx);
    };
    const handleModelsSubcommand = async (tokens, ctx) => {
        const sub = (tokens[0] ?? 'list').toLowerCase();
        if (sub === 'list') {
            ctx.ui.notify(formatModelsList(runtime), 'info');
            return;
        }
        if (sub === 'sync') {
            const st = await runtime.warmup({ forceCatalog: true });
            refreshProvider();
            syncFooterStatus(ctx);
            ctx.ui.notify(`已同步目录：共 ${st.availableModels.length} 个有效模型（来源：${st.catalogSource}）。`, 'info');
            return;
        }
        if (sub === 'reset') {
            persistPatch({ enabledModelIds: [] }, ctx);
            ctx.ui.notify(`已恢复全部 ${runtime.allModels().length} 个模型可见。`, 'info');
            return;
        }
        if (sub === 'rate') {
            const arg = (tokens[1] ?? '').toLowerCase();
            const next = arg === 'on' || arg === 'true'
                ? true
                : arg === 'off' || arg === 'false'
                    ? false
                    : !runtime.getConfig().showRateInModelName;
            persistPatch({ showRateInModelName: next }, ctx);
            ctx.ui.notify(`模型名显示积分费率 (pt/k)：${next ? '已开启' : '已关闭'}。`, 'info');
            return;
        }
        if (sub === 'gated') {
            const arg = (tokens[1] ?? '').toLowerCase();
            const next = arg === 'on' || arg === 'true'
                ? true
                : arg === 'off' || arg === 'false'
                    ? false
                    : !runtime.getConfig().allowGated;
            persistPatch({ allowGated: next }, ctx);
            ctx.ui.notify(`自定义网关受限模型可见性：${next ? '已开启' : '已关闭'}（当前 ${runtime.allModels().length} 个模型）。`, 'info');
            return;
        }
        if (sub === 'only') {
            const ids = tokens.slice(1).map(s => s.trim()).filter(Boolean);
            if (ids.length === 0) {
                ctx.ui.notify('用法：/dumate models only <modelId1> [modelId2 ...]', 'warning');
                return;
            }
            const validIds = new Set(runtime.allModels().map(m => m.id));
            const matched = ids.filter(id => validIds.has(id));
            if (matched.length === 0) {
                ctx.ui.notify(`未匹配到有效模型 ID。运行 /dumate models list 查看可用 ID。`, 'warning');
                return;
            }
            persistPatch({ enabledModelIds: matched }, ctx);
            ctx.ui.notify(`已仅启用 ${matched.length} 个模型：${matched.join(', ')}`, 'info');
            return;
        }
        if (sub === 'enable' || sub === 'disable') {
            const targetId = tokens[1]?.trim() ?? '';
            if (targetId.length === 0) {
                ctx.ui.notify(`用法：/dumate models ${sub} <modelId>`, 'warning');
                return;
            }
            const allIds = runtime.allModels().map(m => m.id);
            if (!allIds.includes(targetId)) {
                ctx.ui.notify(`未知模型 ID：${targetId}。运行 /dumate models list 查看可用 ID。`, 'warning');
                return;
            }
            const allSet = new Set(allIds);
            const activeIds = runtime.getConfig().enabledModelIds.filter(id => allSet.has(id));
            const currentSet = new Set(activeIds.length > 0 ? activeIds : allIds);
            if (sub === 'enable')
                currentSet.add(targetId);
            else
                currentSet.delete(targetId);
            if (currentSet.size === 0) {
                ctx.ui.notify('至少需要保留 1 个启用模型。', 'warning');
                return;
            }
            const next = currentSet.size === allIds.length ? [] : allIds.filter(id => currentSet.has(id));
            persistPatch({ enabledModelIds: next }, ctx);
            ctx.ui.notify(`已${sub === 'enable' ? '启用' : '隐藏'}模型 ${targetId}（当前启用 ${runtime.models().length}/${allIds.length}）。`, 'info');
            return;
        }
        ctx.ui.notify('未知 models 子命令。可用：list, enable, disable, only, reset, sync, rate, gated', 'warning');
    };
    const handleGrowthSubcommand = async (tokens, ctx) => {
        const sub = (tokens[0] ?? 'status').toLowerCase();
        if (sub === 'status') {
            const snap = await runtime.growthPlan();
            if (!snap.ok) {
                ctx.ui.notify(`获取成长计划失败：${snap.error ?? '未知错误'}`, 'error');
                return;
            }
            const lines = [
                `搭子充能计划 — 剩余抽奖 ${snap.remainingDraws} 次 · 可自动完成任务 ${snap.automatablePendingCount} 项`,
            ];
            for (const task of snap.tasks) {
                const mark = task.done ? '[✓]' : (task.automatable ? '[自动]' : '[手动]');
                lines.push(`- ${mark} ${task.title} (${task.taskType}) ${task.completedCount}/${task.repeatCount}`);
            }
            if (snap.myPrizes.length > 0) {
                lines.push(`最近奖品：${snap.myPrizes.slice(0, 5).map(p => p.prizeName).join('、')}`);
            }
            ctx.ui.notify(lines.join('\n'), 'info');
            return;
        }
        if (sub === 'tasks') {
            const res = await runtime.runGrowthTasks();
            syncFooterStatus(ctx);
            ctx.ui.notify(res.message, res.ok ? 'info' : 'warning');
            return;
        }
        if (sub === 'draw') {
            const res = await runtime.drawGrowthPrize();
            syncFooterStatus(ctx);
            ctx.ui.notify(res.message, res.ok ? 'info' : 'warning');
            return;
        }
        if (sub === 'auto') {
            if (ctx.hasUI) {
                const ok = await ctx.ui.confirm('执行搭子充能计划', '将自动完成网页可做的任务（用 qwen3.5-35b-a3b 消耗约 0.01 积分）并抽完剩余次数。继续？');
                if (!ok)
                    return;
            }
            const res = await runtime.runGrowthAuto();
            syncFooterStatus(ctx);
            ctx.ui.notify(res.message, res.ok ? 'info' : 'warning');
            return;
        }
        ctx.ui.notify('未知 growth 子命令。可用：status, tasks, draw, auto', 'warning');
    };
    const handleCommand = async (rawArgs, ctx) => {
        const trimmed = rawArgs.trim();
        if (trimmed.length === 0) {
            if (!ctx.hasUI) {
                ctx.ui.notify(formatStatusReport(runtime), 'info');
                return;
            }
            const choice = await ctx.ui.select('百度搭子 (DuMate)', [
                'status — 查看账号、积分、限流与目录状态',
                'login — 打开浏览器一键登录百度账号',
                'cookie — 粘贴并校验百度 Cookie',
                'checkin — 领取今日签到积分',
                'models — 查看或管理 15 款精简模型',
                'growth — 搭子充能计划任务与抽奖',
                'fallback — 开关 429 自动切换 (Flash → L0)',
                'import-dsh — 从 ~/.dsh 显式导入搭子会话',
                'logout — 清除本地已保存会话',
            ]);
            if (choice === undefined)
                return;
            const picked = choice.split(/\s+/)[0] ?? 'status';
            await handleCommand(picked, ctx);
            return;
        }
        const tokens = trimmed.split(/\s+/);
        const cmd = (tokens[0] ?? '').toLowerCase();
        if (cmd === 'status') {
            if (runtime.status().signedIn && runtime.status().points === undefined) {
                await runtime.warmup().catch(() => undefined);
                refreshProvider();
                syncFooterStatus(ctx);
            }
            ctx.ui.notify(formatStatusReport(runtime), 'info');
            return;
        }
        if (cmd === 'login') {
            if ((tokens[1] ?? '').toLowerCase() === 'cancel') {
                const cancelled = runtime.cancelBrowserLogin();
                ctx.ui.notify(cancelled ? '已取消正在进行的浏览器登录。' : '当前没有进行中的浏览器登录。', 'info');
                return;
            }
            try {
                ctx.ui.notify('正在打开临时 Chrome 窗口登录百度智能云…', 'info');
                const { result } = await runtime.loginBrowser({
                    onProgress: (msg) => ctx.ui.notify(msg, 'info'),
                });
                refreshProvider();
                syncFooterStatus(ctx);
                ctx.ui.notify(result.message, 'info');
            }
            catch (error) {
                ctx.ui.notify(`登录失败：${error instanceof Error ? error.message : String(error)}`, 'error');
            }
            return;
        }
        if (cmd === 'cookie') {
            let cookieText = trimmed.slice(cmd.length).trim();
            if (cookieText.length === 0 && ctx.hasUI) {
                cookieText = ((await ctx.ui.input('粘贴百度 Cookie（仅保存在本地 0600 文件）', 'bce-sessionid=...; bce-user-info=...')) ?? '').trim();
            }
            if (cookieText.length === 0) {
                ctx.ui.notify('用法：/dumate cookie <Cookie 字符串>', 'warning');
                return;
            }
            try {
                const st = await runtime.importCookie(cookieText);
                refreshProvider();
                syncFooterStatus(ctx);
                ctx.ui.notify(`已验证并保存百度账号「${st.accountName}」会话（0600），当前可用 ${st.availableModels.length} 个模型。`, 'info');
            }
            catch (error) {
                ctx.ui.notify(`Cookie 校验失败：${error instanceof Error ? error.message : String(error)}`, 'error');
            }
            return;
        }
        if (cmd === 'logout') {
            if (ctx.hasUI) {
                const ok = await ctx.ui.confirm('退出百度搭子', '将删除 ~/.pi/agent/dumate/session.json 并清除网关令牌缓存。继续？');
                if (!ok)
                    return;
            }
            runtime.logout();
            syncFooterStatus(ctx);
            ctx.ui.notify('已退出百度搭子并清理本地会话文件。', 'info');
            return;
        }
        if (cmd === 'checkin') {
            const { result } = await runtime.checkin();
            syncFooterStatus(ctx);
            ctx.ui.notify(result.message, result.ok ? 'info' : 'error');
            return;
        }
        if (cmd === 'growth') {
            await handleGrowthSubcommand(tokens.slice(1), ctx);
            return;
        }
        if (cmd === 'models') {
            await handleModelsSubcommand(tokens.slice(1), ctx);
            return;
        }
        if (cmd === 'fallback') {
            const arg = (tokens[1] ?? '').toLowerCase();
            const next = arg === 'on' || arg === 'true'
                ? true
                : arg === 'off' || arg === 'false'
                    ? false
                    : !runtime.getConfig().autoFallbackOnRateLimit;
            persistPatch({ autoFallbackOnRateLimit: next }, ctx);
            ctx.ui.notify(`429 自动故障切换（deepseek-v41-flash → dm-auto-model/text.L0）：${next ? '已开启' : '已关闭'}。`, 'info');
            return;
        }
        if (cmd === 'gateway') {
            const arg = tokens[1]?.trim() ?? '';
            if (arg.length === 0) {
                ctx.ui.notify(`当前网关：${runtime.status().gatewayUrl}\n用法：/dumate gateway <url> 或 /dumate gateway reset`, 'info');
                return;
            }
            if (arg.toLowerCase() === 'reset') {
                persistPatch({ gatewayUrl: '' }, ctx);
                ctx.ui.notify(`已恢复官方默认网关：${runtime.status().defaultGatewayUrl}`, 'info');
                return;
            }
            persistPatch({ gatewayUrl: arg }, ctx);
            ctx.ui.notify(`已更新网关地址为：${arg}`, 'info');
            return;
        }
        if (cmd === 'import-dsh') {
            const dshHome = tokens[1]?.trim();
            if (ctx.hasUI) {
                const ok = await ctx.ui.confirm('从 DSH 导入百度搭子会话', `将把 ${dshHome || '~/.dsh'}/storages/dsh-llm-dumate 的会话复制到 ${runtime.status().homeDir}（只读源目录）。继续？`);
                if (!ok)
                    return;
            }
            const res = runtime.importDsh(dshHome);
            if (res.ok) {
                await runtime.warmup().catch(() => undefined);
                refreshProvider();
                syncFooterStatus(ctx);
            }
            ctx.ui.notify(res.message, res.ok ? 'info' : 'warning');
            return;
        }
        ctx.ui.notify('未知 /dumate 子命令。可用：status, login, cookie, logout, checkin, growth, models, fallback, gateway, import-dsh', 'warning');
    };
    pi.registerCommand('dumate', {
        description: 'Manage Baidu DuMate provider (status, login, cookie, logout, checkin, growth, models, fallback, gateway, import-dsh)',
        getArgumentCompletions: (prefix) => {
            const trimmed = prefix.trimStart();
            const parts = trimmed.split(/\s+/);
            const top = [
                { value: 'status', label: 'status — Account, points, cooldowns, and catalog' },
                { value: 'login', label: 'login — Sign in via temporary Chrome window' },
                { value: 'cookie', label: 'cookie — Validate and save Baidu Cookie (0600)' },
                { value: 'logout', label: 'logout — Remove saved local session' },
                { value: 'checkin', label: 'checkin — Claim daily login bonus points' },
                { value: 'growth', label: 'growth — Growth Plan tasks and lottery draws' },
                { value: 'models', label: 'models — List, filter, sync, or toggle rates' },
                { value: 'fallback', label: 'fallback — Toggle 429 Flash -> text.L0 failover' },
                { value: 'gateway', label: 'gateway — Inspect or override gateway URL' },
                { value: 'import-dsh', label: 'import-dsh — Explicitly copy session from ~/.dsh' },
            ];
            if (parts.length <= 1) {
                return top.filter(item => item.value.startsWith(parts[0] ?? ''));
            }
            const sub = parts[0].toLowerCase();
            const arg = parts[1] ?? '';
            if (sub === 'login') {
                return ['cancel'].filter(v => v.startsWith(arg)).map(v => ({ value: `login ${v}`, label: v }));
            }
            if (sub === 'growth') {
                return ['status', 'tasks', 'draw', 'auto']
                    .filter(v => v.startsWith(arg))
                    .map(v => ({ value: `growth ${v}`, label: v }));
            }
            if (sub === 'models') {
                if (parts.length === 2) {
                    return ['list', 'enable', 'disable', 'only', 'reset', 'sync', 'rate', 'gated']
                        .filter(v => v.startsWith(arg))
                        .map(v => ({ value: `models ${v}`, label: v }));
                }
                if (parts.length === 3 && (arg === 'enable' || arg === 'disable' || arg === 'only')) {
                    const idPrefix = parts[2] ?? '';
                    return runtime.allModels()
                        .filter(m => m.id.startsWith(idPrefix))
                        .map(m => ({ value: `models ${arg} ${m.id}`, label: m.name }));
                }
            }
            if (sub === 'fallback') {
                return ['on', 'off'].filter(v => v.startsWith(arg)).map(v => ({ value: `fallback ${v}`, label: v }));
            }
            if (sub === 'gateway') {
                return ['reset'].filter(v => v.startsWith(arg)).map(v => ({ value: `gateway ${v}`, label: v }));
            }
            return null;
        },
        handler: handleCommand,
    });
    pi.on('session_start', (_event, ctx) => {
        syncFooterStatus(ctx);
        if (runtime.status().signedIn) {
            void runtime.warmup({
                runAutoCheckin: configState.config.autoCheckin,
                runAutoGrowth: configState.config.autoGrowthPlan,
            }).then(() => {
                refreshProvider();
                syncFooterStatus(undefined);
            }).catch(() => undefined);
        }
    });
    pi.on('session_tree', (_event, ctx) => {
        syncFooterStatus(ctx);
    });
    pi.on('model_select', (_event, ctx) => {
        syncFooterStatus(ctx);
    });
    pi.on('session_shutdown', () => {
        disposed = true;
        lastCtx?.ui.setStatus('dumate', undefined);
        runtime.dispose();
    });
    return {
        refreshProvider,
        handleCommand,
    };
}
