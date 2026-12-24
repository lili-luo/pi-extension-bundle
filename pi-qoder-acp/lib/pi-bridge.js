/**
 * Pi Coding Agent extension adapter for Qoder Intl ACP.
 *
 * Bridges Pi's `TranscriptContext` and `AssistantMessageEventStream` protocol
 * onto {@link QoderRuntime}, keeping automatic stream retries strictly limited
 * to `TIMEOUT`/`TRANSPORT`/`SERVER` before any visible output and never retrying
 * `10605` queue risk-control, rate limits, or auth errors. Registers the
 * provider, `/qoder` command surface, footer status, and clean shutdown.
 * @module pi-qoder-acp/pi-bridge
 */
import { join } from 'node:path';
import { calculateCost, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, getSystemMessageText, parseStreamingJson, parseToolCallArguments, renderSystemMessageUpdate, } from '@earendil-works/pi-ai';
import { FALLBACK_MODELS, creditMultiplierBadgeFor, effortsFromValues, EFFORT_NAMES } from "./catalog.js";
import { QoderCheckinService, } from "./checkin.js";
import { EFFORTS, MCP_TRANSPORTS, asEffort, asMcpTransport, envWithProxy, importFromDshConfig, proxyUrlFromEnv, saveConfigFile, } from "./config.js";
import { buildLayouts } from "./acp-account-pool.js";
import { isQueueLimitError, } from "./runtime.js";
import { delay, digest } from "./util.js";
/** Custom API identifier declared on Qoder ACP models in Pi. */
export const QODER_PI_API = 'qoder-acp';
/** Placeholder baseUrl required by Pi's provider validator; ACP talks over local stdio. */
export const QODER_PI_BASE_URL = 'https://qoder.com';
/** Non-empty placeholder key so Pi treats Qoder Intl as configured without `/login`. */
export const QODER_PI_PLACEHOLDER_KEY = 'qoder-acp-local';
/** Maximum automatic retries inside `streamSimple` before surfacing a pre-visible error. */
export const MAX_STREAM_RETRIES = 2;
/**
 * Failure codes automatically retried inside `streamSimple` before visible output.
 * NEVER include `RATE_LIMIT`, `QUOTA`, or `AUTH`: Qoder's `10605` queue pressure is
 * device/IP-linked and must never be hammered by generic retry loops.
 */
export const RETRYABLE_STREAM_CODES = new Set([
    'TIMEOUT',
    'TRANSPORT',
    'SERVER',
]);
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 10_000;
const JITTER_RATIO = 0.15;
const FOOTER_STATUS_KEY = 'qoder-intl';
/** Map Pi thinking levels to Qoder efforts (`undefined` preserves runtime default). */
export function mapPiReasoningToEffort(reasoning) {
    if (reasoning === undefined)
        return undefined;
    switch (reasoning) {
        case 'off':
        case 'minimal':
        case 'low':
            return 'low';
        case 'medium':
            return 'medium';
        case 'high':
            return 'high';
        case 'xhigh':
        case 'max':
            return 'max';
        default:
            return asEffort(reasoning);
    }
}
function displayNameFor(entry, showMultiplier) {
    if (!showMultiplier)
        return entry.name;
    const badge = creditMultiplierBadgeFor(entry.credits);
    return badge !== undefined ? `${entry.name} · ${badge.label}` : entry.name;
}
/** Build Pi `ProviderChatModelConfig[]` from live catalog or `FALLBACK_MODELS`. */
export function buildPiModels(runtime, showMultiplier = true) {
    const live = runtime.catalog.list();
    const entries = live.length > 0 ? live : FALLBACK_MODELS;
    const isLive = live.length > 0;
    return entries.map((entry) => {
        const offered = runtime.catalog.observed
            ? runtime.catalog.effortsFor(entry.id)
            : (() => {
                const fromEntry = effortsFromValues(entry.effortValues);
                return fromEntry.length > 0 ? fromEntry : [...EFFORTS];
            })();
        const hasSelector = offered.length > 0;
        const contextWindow = runtime.configuredContextWindow() > 0
            ? runtime.contextWindowFor(entry.id)
            : (isLive ? runtime.contextWindowFor(entry.id) : entry.contextWindow);
        return {
            type: 'chat',
            id: entry.id,
            name: displayNameFor(entry, showMultiplier),
            api: QODER_PI_API,
            baseUrl: QODER_PI_BASE_URL,
            reasoning: hasSelector,
            ...(hasSelector ? {
                thinkingLevelMap: {
                    off: null,
                    minimal: null,
                    low: offered.includes('low') ? 'low' : null,
                    medium: offered.includes('medium') ? 'medium' : null,
                    high: offered.includes('high') ? 'high' : null,
                    xhigh: offered.includes('max') ? 'max' : null,
                    max: offered.includes('max') ? 'max' : null,
                },
            } : {}),
            input: entry.supportsImages ? ['text', 'image'] : ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow,
            maxTokens: 65_536,
        };
    });
}
function convertPiUserContent(content, msgIndex) {
    if (typeof content === 'string') {
        return content.length > 0 ? [{ type: 'text', text: content }] : [];
    }
    const blocks = [];
    let imgCount = 0;
    for (const item of content) {
        if (item.type === 'text') {
            if (item.text.length > 0)
                blocks.push({ type: 'text', text: item.text });
        }
        else if (item.type === 'image') {
            const idx = ++imgCount;
            blocks.push({
                type: 'image',
                attachment: { attachmentId: `pi_uimg_${msgIndex}_${idx}`, width: 0, height: 0, mimeType: item.mimeType },
                data: item.data,
                mimeType: item.mimeType,
            });
        }
    }
    return blocks;
}
function convertPiAssistantContent(content) {
    const blocks = [];
    for (const item of content) {
        if (item.type === 'text') {
            if (item.text.length > 0)
                blocks.push({ type: 'text', text: item.text });
        }
        else if (item.type === 'thinking') {
            if (item.thinking.length > 0 || item.thinkingSignature !== undefined) {
                blocks.push({
                    type: 'reasoning',
                    text: item.thinking,
                    ...(item.thinkingSignature !== undefined ? { signature: item.thinkingSignature } : {}),
                });
            }
        }
        else if (item.type === 'toolCall') {
            blocks.push({
                type: 'tool-call',
                id: item.id,
                name: item.name,
                arguments: JSON.stringify(item.arguments ?? {}),
                ...(item.thoughtSignature !== undefined ? { thoughtSignature: item.thoughtSignature } : {}),
            });
        }
    }
    return blocks;
}
function convertPiToolResultContent(content, msgIndex) {
    const blocks = [];
    let imgCount = 0;
    for (const item of content) {
        if (item.type === 'text') {
            if (item.text.length > 0)
                blocks.push({ type: 'text', text: item.text });
        }
        else if (item.type === 'image') {
            const idx = ++imgCount;
            blocks.push({
                type: 'image',
                attachment: { attachmentId: `pi_timg_${msgIndex}_${idx}`, width: 0, height: 0, mimeType: item.mimeType },
                data: item.data,
                mimeType: item.mimeType,
            });
        }
    }
    return blocks;
}
function convertPiTool(tool) {
    return {
        name: tool.name,
        description: tool.description,
        parameters: (tool.parameters ?? {}),
    };
}
/**
 * Convert a Pi `TranscriptContext` (or raw `Context`) into canonical {@link GenerateOptions}
 * with deterministic, prefix-stable message ids and full tool/image/system-update retention.
 */
export function convertPiContextToGenerateOptions(model, context, options) {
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
                converted.push({
                    id: digest({ role: 'system', index: i, timestamp: msg.timestamp, text: updateText }),
                    role: 'system',
                    content: [{ type: 'text', text: updateText }],
                    source: { kind: 'system-update' },
                });
            }
            continue;
        }
        if (msg.role === 'user') {
            const content = convertPiUserContent(msg.content, i);
            converted.push({
                id: digest({ role: 'user', index: i, timestamp: msg.timestamp, content }),
                role: 'user',
                content,
                source: { kind: 'user' },
            });
            continue;
        }
        if (msg.role === 'assistant') {
            const content = convertPiAssistantContent(msg.content);
            converted.push({
                id: digest({ role: 'assistant', index: i, timestamp: msg.timestamp, content }),
                role: 'assistant',
                content,
                source: { kind: 'model', provider: msg.provider || model.provider, model: msg.model },
            });
            continue;
        }
        if (msg.role === 'toolResult') {
            const content = convertPiToolResultContent(msg.content, i);
            converted.push({
                id: digest({ role: 'tool', index: i, timestamp: msg.timestamp, toolCallId: msg.toolCallId, isError: msg.isError, content }),
                role: 'tool',
                toolCallId: msg.toolCallId,
                content,
                isError: msg.isError,
                source: { kind: 'tool', callId: msg.toolCallId },
            });
        }
    }
    const effort = mapPiReasoningToEffort(options?.reasoning);
    const sessionId = options?.sessionId ?? options?.fallbackSessionId;
    return {
        provider: model.provider,
        model: model.id,
        ...(system.length > 0 ? { system } : {}),
        messages: converted,
        ...(effectiveTools.length > 0 ? { tools: effectiveTools.map(convertPiTool) } : {}),
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        ...(sessionId !== undefined && sessionId.length > 0 ? { sessionId } : {}),
        ...(options?.cwd !== undefined && options.cwd.length > 0 ? { cwd: options.cwd } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    };
}
/** Abort-aware sleep helper used between automatic in-stream retries. */
export async function sleepWithAbort(ms, signal) {
    if (signal?.aborted === true)
        return false;
    if (ms <= 0)
        return true;
    return new Promise((resolve) => {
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
/** Compute jittered backoff delay in milliseconds for a retryable transient error. */
export function computeRetryDelayMs(error, attempt, random = Math.random) {
    const errObj = error;
    const retryAfter = errObj?.providerRetryAfterMs ?? errObj?.failure?.providerRetryAfterMs;
    if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
        if (retryAfter > MAX_BACKOFF_MS)
            return -1;
        const jitter = retryAfter * JITTER_RATIO * (random() * 2 - 1);
        return Math.max(200, Math.min(MAX_BACKOFF_MS, Math.round(retryAfter + jitter)));
    }
    const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * (2 ** attempt));
    const jitter = base * JITTER_RATIO * (random() * 2 - 1);
    return Math.max(250, Math.min(MAX_BACKOFF_MS, Math.round(base + jitter)));
}
function errorCodeOf(error) {
    const code = error?.code;
    return typeof code === 'string' && code.length > 0 ? code : undefined;
}
/** True when an error or finish-failure must never trigger an automatic retry. */
function isNonRetryableFailure(errorOrFailure) {
    if (isQueueLimitError(errorOrFailure))
        return true;
    if (typeof errorOrFailure === 'object' && errorOrFailure !== null) {
        const rec = errorOrFailure;
        if (rec.isQueueLimit === true || rec.failure?.isQueueLimit === true)
            return true;
    }
    return false;
}
/**
 * Build a `streamSimple` handler driving {@link QoderRuntime.stream} with Pi
 * `AssistantMessageEventStream` semantics and bounded pre-visible retry strictly
 * restricted to `RETRYABLE_STREAM_CODES` (`TIMEOUT` / `TRANSPORT` / `SERVER`).
 */
export function createPiStreamSimple(bridgeOptions) {
    const { runtime } = bridgeOptions;
    const sleepFn = bridgeOptions.sleep ?? sleepWithAbort;
    const maxRetries = bridgeOptions.maxRetries ?? MAX_STREAM_RETRIES;
    const randomFn = bridgeOptions.random ?? Math.random;
    const signalAborted = (signal) => signal?.aborted === true;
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
            let openBlock;
            const ensureStarted = () => {
                if (started)
                    return;
                started = true;
                stream.push({ type: 'start', partial: output });
            };
            const closeOpenBlock = () => {
                if (openBlock === undefined)
                    return;
                const { contentIndex, type } = openBlock;
                openBlock = undefined;
                const block = output.content[contentIndex];
                if (block === undefined)
                    return;
                if (type === 'thinking' && block.type === 'thinking') {
                    stream.push({ type: 'thinking_end', contentIndex, content: block.thinking, partial: output });
                }
                else if (type === 'text' && block.type === 'text') {
                    stream.push({ type: 'text_end', contentIndex, content: block.text, partial: output });
                }
                else if (type === 'toolCall' && block.type === 'toolCall') {
                    stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: output });
                }
            };
            const resetUncommittedBlocks = () => {
                openBlock = undefined;
                output.content.length = 0;
            };
            const failStream = (reason, message) => {
                closeOpenBlock();
                output.stopReason = reason;
                output.errorMessage = message;
                stream.push({ type: 'error', reason, error: output });
                stream.end();
            };
            try {
                if (signalAborted(options?.signal)) {
                    failStream('aborted', 'Request aborted');
                    return;
                }
                let reqOptions = convertPiContextToGenerateOptions(model, context, {
                    ...options,
                    ...(bridgeOptions.getSessionId?.() !== undefined ? { fallbackSessionId: bridgeOptions.getSessionId() } : {}),
                    ...(bridgeOptions.getCwd?.() !== undefined ? { cwd: bridgeOptions.getCwd() } : {}),
                });
                if (options?.onPayload !== undefined) {
                    const replaced = await options.onPayload(reqOptions, model);
                    if (replaced !== undefined && replaced !== null && typeof replaced === 'object') {
                        reqOptions = replaced;
                    }
                }
                let attempt = 0;
                for (;;) {
                    let pendingTerminal;
                    try {
                        for await (const chunk of runtime.stream(reqOptions)) {
                            if (options?.onProviderStreamEvent !== undefined) {
                                await options.onProviderStreamEvent(chunk, model);
                            }
                            switch (chunk.type) {
                                case 'block-start': {
                                    ensureStarted();
                                    closeOpenBlock();
                                    const contentIndex = output.content.length;
                                    if (chunk.blockType === 'reasoning') {
                                        output.content.push({ type: 'thinking', thinking: '' });
                                        openBlock = { contentIndex, type: 'thinking' };
                                        stream.push({ type: 'thinking_start', contentIndex, partial: output });
                                    }
                                    else if (chunk.blockType === 'text') {
                                        emittedVisible = true;
                                        output.content.push({ type: 'text', text: '' });
                                        openBlock = { contentIndex, type: 'text' };
                                        stream.push({ type: 'text_start', contentIndex, partial: output });
                                    }
                                    else if (chunk.blockType === 'tool-call') {
                                        emittedVisible = true;
                                        output.content.push({ type: 'toolCall', id: '', name: '', arguments: {} });
                                        openBlock = { contentIndex, type: 'toolCall' };
                                        stream.push({ type: 'toolcall_start', contentIndex, partial: output });
                                    }
                                    break;
                                }
                                case 'reasoning-delta': {
                                    if (openBlock?.type !== 'thinking') {
                                        ensureStarted();
                                        closeOpenBlock();
                                        const contentIndex = output.content.length;
                                        output.content.push({ type: 'thinking', thinking: '' });
                                        openBlock = { contentIndex, type: 'thinking' };
                                        stream.push({ type: 'thinking_start', contentIndex, partial: output });
                                    }
                                    const block = output.content[openBlock.contentIndex];
                                    block.thinking += chunk.text;
                                    stream.push({ type: 'thinking_delta', contentIndex: openBlock.contentIndex, delta: chunk.text, partial: output });
                                    break;
                                }
                                case 'text-delta': {
                                    emittedVisible = true;
                                    if (openBlock?.type !== 'text') {
                                        ensureStarted();
                                        closeOpenBlock();
                                        const contentIndex = output.content.length;
                                        output.content.push({ type: 'text', text: '' });
                                        openBlock = { contentIndex, type: 'text' };
                                        stream.push({ type: 'text_start', contentIndex, partial: output });
                                    }
                                    const block = output.content[openBlock.contentIndex];
                                    block.text += chunk.text;
                                    stream.push({ type: 'text_delta', contentIndex: openBlock.contentIndex, delta: chunk.text, partial: output });
                                    break;
                                }
                                case 'tool-call-delta': {
                                    emittedVisible = true;
                                    if (openBlock?.type !== 'toolCall') {
                                        ensureStarted();
                                        closeOpenBlock();
                                        const contentIndex = output.content.length;
                                        output.content.push({ type: 'toolCall', id: '', name: '', arguments: {} });
                                        openBlock = { contentIndex, type: 'toolCall' };
                                        stream.push({ type: 'toolcall_start', contentIndex, partial: output });
                                    }
                                    const block = output.content[openBlock.contentIndex];
                                    block.id = chunk.id;
                                    block.name = chunk.name;
                                    block.arguments = parseStreamingJson(chunk.argumentsDelta);
                                    stream.push({ type: 'toolcall_delta', contentIndex: openBlock.contentIndex, delta: chunk.argumentsDelta, partial: output });
                                    break;
                                }
                                case 'block-end': {
                                    if (openBlock === undefined)
                                        break;
                                    const { contentIndex, type } = openBlock;
                                    openBlock = undefined;
                                    const target = output.content[contentIndex];
                                    if (type === 'thinking' && target?.type === 'thinking' && chunk.block.type === 'reasoning') {
                                        target.thinking = chunk.block.text;
                                        if (chunk.block.signature !== undefined)
                                            target.thinkingSignature = chunk.block.signature;
                                        stream.push({ type: 'thinking_end', contentIndex, content: target.thinking, partial: output });
                                    }
                                    else if (type === 'text' && target?.type === 'text' && chunk.block.type === 'text') {
                                        emittedVisible = true;
                                        target.text = chunk.block.text;
                                        stream.push({ type: 'text_end', contentIndex, content: target.text, partial: output });
                                    }
                                    else if (type === 'toolCall' && target?.type === 'toolCall' && chunk.block.type === 'tool-call') {
                                        emittedVisible = true;
                                        target.id = chunk.block.id;
                                        target.name = chunk.block.name;
                                        if (chunk.block.thoughtSignature !== undefined)
                                            target.thoughtSignature = chunk.block.thoughtSignature;
                                        Object.assign(target, parseToolCallArguments(chunk.block.arguments));
                                        stream.push({ type: 'toolcall_end', contentIndex, toolCall: target, partial: output });
                                    }
                                    break;
                                }
                                case 'usage': {
                                    output.usage.input = chunk.usage.inputTokens;
                                    output.usage.output = chunk.usage.outputTokens;
                                    output.usage.cacheRead = chunk.usage.cacheReadTokens ?? 0;
                                    output.usage.cacheWrite = chunk.usage.cacheWriteTokens ?? 0;
                                    if (chunk.usage.reasoningTokens !== undefined)
                                        output.usage.reasoning = chunk.usage.reasoningTokens;
                                    output.usage.totalTokens = chunk.usage.totalTokens;
                                    calculateCost(model, output.usage);
                                    break;
                                }
                                case 'finish': {
                                    closeOpenBlock();
                                    switch (chunk.reason.kind) {
                                        case 'stop':
                                            pendingTerminal = { kind: 'done', reason: 'stop' };
                                            break;
                                        case 'tool-calls':
                                            pendingTerminal = { kind: 'done', reason: 'toolUse' };
                                            break;
                                        case 'max-tokens':
                                            pendingTerminal = { kind: 'done', reason: 'length' };
                                            break;
                                        case 'aborted':
                                            pendingTerminal = { kind: 'fail', reason: 'aborted', message: chunk.reason.failure.message || 'Request aborted' };
                                            break;
                                        case 'error': {
                                            const errCode = chunk.reason.failure.code;
                                            if (!emittedVisible
                                                && attempt < maxRetries
                                                && RETRYABLE_STREAM_CODES.has(errCode)
                                                && !isNonRetryableFailure(chunk.reason.failure)
                                                && !signalAborted(options?.signal)) {
                                                pendingTerminal = {
                                                    kind: 'retry',
                                                    errCode,
                                                    ...(chunk.reason.failure.providerRetryAfterMs !== undefined ? { retryAfterMs: chunk.reason.failure.providerRetryAfterMs } : {}),
                                                };
                                            }
                                            else {
                                                pendingTerminal = { kind: 'fail', reason: 'error', message: chunk.reason.failure.message || 'Provider stream error' };
                                            }
                                            break;
                                        }
                                    }
                                    break;
                                }
                            }
                        }
                        if (pendingTerminal?.kind === 'retry') {
                            resetUncommittedBlocks();
                            const delayMs = computeRetryDelayMs(pendingTerminal.retryAfterMs !== undefined ? { code: pendingTerminal.errCode, providerRetryAfterMs: pendingTerminal.retryAfterMs } : { code: pendingTerminal.errCode }, attempt, randomFn);
                            if (delayMs >= 0) {
                                attempt += 1;
                                const ok = await sleepFn(delayMs, options?.signal);
                                if (!ok) {
                                    failStream('aborted', 'Request aborted');
                                    return;
                                }
                                continue;
                            }
                            failStream('error', `Provider stream error (${pendingTerminal.errCode})`);
                            return;
                        }
                        if (pendingTerminal?.kind === 'done') {
                            ensureStarted();
                            output.stopReason = pendingTerminal.reason;
                            stream.push({ type: 'done', reason: pendingTerminal.reason, message: output });
                            stream.end();
                            return;
                        }
                        if (pendingTerminal?.kind === 'fail') {
                            failStream(pendingTerminal.reason, pendingTerminal.message);
                            return;
                        }
                        if (signalAborted(options?.signal)) {
                            failStream('aborted', 'Request aborted');
                            return;
                        }
                        throw new Error('Qoder ACP stream ended without a finish event');
                    }
                    catch (error) {
                        if (options?.signal?.aborted === true || errorCodeOf(error) === 'ABORTED') {
                            failStream('aborted', error instanceof Error ? error.message : 'Request aborted');
                            return;
                        }
                        const code = errorCodeOf(error);
                        const canRetry = !emittedVisible
                            && attempt < maxRetries
                            && code !== undefined
                            && RETRYABLE_STREAM_CODES.has(code)
                            && !isNonRetryableFailure(error);
                        if (canRetry) {
                            const delayMs = computeRetryDelayMs(error, attempt, randomFn);
                            if (delayMs >= 0) {
                                resetUncommittedBlocks();
                                attempt += 1;
                                const ok = await sleepFn(delayMs, options?.signal);
                                if (!ok) {
                                    failStream('aborted', 'Request aborted');
                                    return;
                                }
                                continue;
                            }
                        }
                        const message = error instanceof Error ? error.message : String(error);
                        failStream('error', message);
                        return;
                    }
                }
            }
            catch (outerError) {
                if (signalAborted(options?.signal)) {
                    failStream('aborted', 'Request aborted');
                }
                else {
                    failStream('error', outerError instanceof Error ? outerError.message : String(outerError));
                }
            }
        })();
        return stream;
    };
}
/** Inline image resolver supporting base64 Pi `ImageContent` blocks. */
export async function resolveInlineImage(block) {
    if (typeof block.data === 'string' && block.data.length > 0 && typeof block.mimeType === 'string' && block.mimeType.length > 0) {
        return { data: block.data, mimeType: block.mimeType };
    }
    return undefined;
}
/** Parse context-window shorthand (`auto`, `0`, `128k`, `200k`, `256k`, `1m`, or integer tokens). */
export function parseContextTokens(raw) {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'auto')
        return 0;
    const kMatch = /^(\d+)k$/.exec(trimmed);
    if (kMatch !== null) {
        const val = Number(kMatch[1]) * 1024;
        return val <= 1_048_576 ? val : undefined;
    }
    const mMatch = /^(\d+)m$/.exec(trimmed);
    if (mMatch !== null) {
        const val = Number(mMatch[1]) * 1_048_576;
        return val <= 1_048_576 ? val : undefined;
    }
    if (!/^\d+$/.test(trimmed))
        return undefined;
    const num = Number(trimmed);
    return Number.isInteger(num) && num >= 0 && num <= 1_048_576 ? num : undefined;
}
/** Parse `on|off` / boolean toggles. */
export function parseOnOff(raw) {
    if (raw === undefined)
        return undefined;
    const lower = raw.trim().toLowerCase();
    if (['on', 'true', '1', 'yes'].includes(lower))
        return true;
    if (['off', 'false', '0', 'no'].includes(lower))
        return false;
    return undefined;
}
/** Strict `HH:MM` (00:00–23:59, UTC+8) automatic check-in time pattern. */
const CHECKIN_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
function formatCreditValue(value) {
    const rounded = Math.abs(value - Math.round(value)) < 1e-9 ? Math.round(value) : Math.round(value * 100) / 100;
    return rounded.toLocaleString('en-US', { maximumFractionDigits: 2 });
}
function cachedCreditsView(runtime, accountId) {
    const snap = runtime.peekCredits(accountId);
    if (snap === undefined || typeof snap.remaining !== 'number' || !Number.isFinite(snap.remaining)) {
        return { remainingText: '', percentText: '' };
    }
    const remainingText = `${Math.round(snap.remaining).toLocaleString('en-US')} cr${snap.status === 'error' ? ' (stale)' : ''}`;
    if (typeof snap.total !== 'number' || !Number.isFinite(snap.total) || snap.total <= 0) {
        return { remainingText, percentText: '' };
    }
    const pct = Math.max(0, Math.min(100, Math.round((snap.remaining / snap.total) * 100)));
    return { remainingText, percentText: `${pct}% left` };
}
function cachedRemainingText(runtime, accountId) {
    return cachedCreditsView(runtime, accountId).remainingText;
}
/**
 * Build the check-in service bound to the live runtime account pool and config.
 * Account PATs come from the account environment overlay, then `extraEnv`.
 */
export function createQoderCheckinService(runtime, configState) {
    const patEnv = runtime.site.patEnv;
    const accounts = () => runtime.status().accounts.map((account) => {
        let personalToken;
        try {
            const raw = runtime.accountEnvironment(account.id)?.[patEnv] ?? configState.config.extraEnv[patEnv];
            if (typeof raw === 'string' && raw.trim().length > 0)
                personalToken = raw.trim();
        }
        catch {
            // Account disappeared between status and lookup.
        }
        return {
            accountId: account.id,
            label: account.label || account.email || account.id,
            enabled: account.enabled,
            ...(personalToken !== undefined ? { personalToken } : {}),
        };
    });
    return new QoderCheckinService({
        site: configState.config.site,
        stateDir: runtime.status().configDir,
        accounts,
        config: () => configState.config.checkin,
        onClaim: accountId => runtime.invalidateCredits(accountId),
    });
}
function formatCheckinResultLine(result) {
    const credits = result.credits !== undefined ? ` +${result.credits} cr` : '';
    return `  - ${result.accountId}: ${result.state}${credits} — ${result.message} (window ${result.window}, ${result.at})`;
}
/** Format one manual or timer check-in batch for notification. */
export function formatCheckinRunReport(run, displayName) {
    const trigger = run.trigger === 'timer' ? 'automatic' : 'manual';
    const lines = [`${displayName} daily 100 Credits check-in (${trigger}) at ${run.at}:`];
    if (run.results.length === 0) {
        lines.push('  (no accounts checked: no enabled account, cancelled, or outside the automatic window)');
    }
    else {
        for (const result of run.results)
            lines.push(formatCheckinResultLine(result));
    }
    return lines.join('\n');
}
/** Format local check-in state; performs no network or file writes. */
export function formatCheckinStatusReport(status, displayName, stateDir) {
    const cfg = status.config;
    const lines = [
        `${displayName} daily 100 Credits check-in (${status.site}) — local state`,
        `Auto: ${cfg.enabled ? 'on' : 'off'} | Time: ${cfg.time} (UTC+8) | Window: ${status.window} (opens 10:00 UTC+8) | Running: ${status.running ? 'yes' : 'no'}`,
        status.nextRun !== undefined ? `Next scheduled run: ${status.nextRun}` : 'Next scheduled run: none',
    ];
    if (status.lastRun !== undefined) {
        const trigger = status.lastRun.trigger === 'timer' ? 'automatic' : 'manual';
        lines.push(`Last run: ${trigger} at ${status.lastRun.at}`);
        if (status.lastRun.results.length === 0)
            lines.push('  (no results)');
        for (const result of status.lastRun.results)
            lines.push(formatCheckinResultLine(result));
    }
    else {
        lines.push('Last run: none');
    }
    lines.push(`Accounts (${status.accounts.length}):`);
    if (status.accounts.length === 0)
        lines.push('  (none configured)');
    for (const acct of status.accounts) {
        const last = acct.lastResult !== undefined
            ? `last=${acct.lastResult.state}${acct.lastResult.credits !== undefined ? `(+${acct.lastResult.credits} cr)` : ''} — ${acct.lastResult.message} (window ${acct.lastResult.window}, ${acct.lastResult.at})`
            : 'last=none';
        const label = acct.label.length > 0 && acct.label !== acct.accountId ? ` (${acct.label})` : '';
        lines.push(`  - ${acct.accountId}${label} [${acct.enabled ? 'enabled' : 'disabled'}]: credential=${acct.hasCredential ? 'yes' : 'no'} | device=${acct.hasDevice ? 'yes' : 'no'} | ${last}`);
    }
    if (stateDir !== undefined) {
        lines.push(`State dir: ${stateDir} (checkin-credentials.json and checkin-state.json, mode 0600)`);
    }
    return lines.join('\n');
}
function describeCheckinSchedule(status, displayName) {
    const cfg = status.config;
    return [
        `${displayName} automatic check-in: ${cfg.enabled ? 'on' : 'off'} | time ${cfg.time} UTC+8 | window ${status.window} (opens 10:00 UTC+8)`,
        status.nextRun !== undefined
            ? `Next scheduled run: ${status.nextRun}`
            : 'Next scheduled run: none (automatic check-in is off)',
        'Automatic runs never fire before the 10:00 UTC+8 window opens.',
    ].join('\n');
}
/** Parse `checkin-auto` arguments (`on|off` and/or `HH:MM`, in either order). */
export function parseCheckinAutoArgs(tokens) {
    if (tokens.length === 0 || tokens.length > 2)
        return { ok: false };
    let enabled;
    let time;
    for (const token of tokens) {
        const onOff = parseOnOff(token);
        if (onOff !== undefined) {
            if (enabled !== undefined)
                return { ok: false };
            enabled = onOff;
            continue;
        }
        if (CHECKIN_TIME_RE.test(token)) {
            if (time !== undefined)
                return { ok: false };
            time = token;
            continue;
        }
        return { ok: false };
    }
    if (enabled === undefined && time === undefined)
        return { ok: false };
    return {
        ok: true,
        ...(enabled !== undefined ? { enabled } : {}),
        ...(time !== undefined ? { time } : {}),
    };
}
function safeAccountIdForDisplay(accountId) {
    return accountId.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64);
}
function safeCredentialError(error) {
    const message = error instanceof Error ? error.message : '';
    if (/^(?:accountId 无效|未找到指定账号|凭据|设备请求头)/.test(message))
        return message;
    return 'Credential update failed; nothing was saved.';
}
function normalizedTokenInput(raw) {
    const trimmed = raw.trim();
    const value = trimmed.replace(/^Bearer\s+/i, '').trim();
    if (value.length === 0)
        return { ok: true };
    if (value.length > 8192 || /[\x00-\x20\x7f]/.test(value))
        return { ok: false };
    return { ok: true, value };
}
function parseDeviceHeadersInput(raw) {
    const trimmed = raw.trim();
    if (trimmed.length === 0)
        return { ok: true, headers: {} };
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    }
    catch {
        return { ok: false };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
        return { ok: false };
    const headers = {};
    for (const [key, value] of Object.entries(parsed)) {
        if (typeof value !== 'string')
            return { ok: false };
        headers[key] = value;
    }
    return { ok: true, headers };
}
/** Format `/qoder status` text report. */
export function formatStatusReport(runtime, config) {
    const status = runtime.status();
    const accounts = status.accounts;
    const lines = [
        `Provider: ${status.displayName} (${status.provider}, state: ${status.state})`,
        `Site: ${status.site} | CLI: ${status.binary ?? 'not resolved yet'}${status.version ? ` (${status.version})` : ''}`,
        `MCP transport: ${status.mcpTransport} | Default effort: ${status.defaultEffort} | Context: ${status.contextWindow.toLocaleString('en-US')} (${status.configuredContextWindow === 0 ? 'auto' : 'fixed'})`,
        `Concurrency per account: ${status.maxConcurrentPerAccount} | Max concurrent requests: ${config.maxConcurrentRequests} | Rotate on rate limit: ${status.rotateOnRateLimit ? 'on' : 'off'}`,
        `Live ACP sessions: ${status.liveSessions} | Active turns: ${status.activeTurns}`,
        `Models (${status.models.length} live${status.models.length === 0 ? `, ${FALLBACK_MODELS.length} fallback shown in picker` : ''})`,
        `Accounts (${accounts.length}):`,
    ];
    for (const acct of accounts) {
        const flags = [
            acct.system ? 'system' : 'sandbox',
            acct.enabled ? 'enabled' : 'disabled',
            `p${acct.priority}/w${acct.weight}`,
            `sessions=${acct.sessions}`,
            acct.authMode !== 'none' ? acct.authMode : 'signed-out',
        ];
        if (acct.proxyUrl)
            flags.push(`proxy=${acct.proxyUrl}`);
        const cr = cachedRemainingText(runtime, acct.id);
        lines.push(`  - ${acct.id}${acct.email ? ` <${acct.email}>` : ''}: ${flags.join(' | ')}${cr ? ` | remaining ${cr}` : ''}`);
    }
    if (status.error)
        lines.push(`Last error: ${status.error}`);
    return lines.join('\n');
}
/** Format `/qoder quota` snapshot report. */
export function formatQuotaReport(snapshot) {
    const header = [
        `Qoder quota [${snapshot.accountId || snapshot.accountLabel || 'default'}]`,
        snapshot.planName ? `plan=${snapshot.planName}` : '',
    ].filter(Boolean).join(' | ');
    const lines = [header];
    if (snapshot.status === 'error') {
        lines.push(`Error: ${snapshot.error}`);
        if (typeof snapshot.remaining === 'number') {
            lines.push(`Last known remaining: ${snapshot.remaining} credits`);
        }
        return lines.join('\n');
    }
    const pct = snapshot.total > 0 ? Math.round((snapshot.remaining / snapshot.total) * 100) : 0;
    lines.push(`Remaining: ${snapshot.remaining} / ${snapshot.total} credits (used ${snapshot.used}, ${pct}% remaining)`);
    if (snapshot.expiresAt)
        lines.push(`Plan reset / expires at: ${snapshot.expiresAt}`);
    for (const group of snapshot.groups) {
        const gPct = group.total > 0 ? Math.round((group.remaining / group.total) * 100) : 0;
        lines.push(`  - ${group.kind} (${group.name}): remaining ${group.remaining} / ${group.total} ${group.unit} (used ${group.used}, ${gPct}%)`);
    }
    if (snapshot.cached)
        lines.push('(cached snapshot)');
    lines.push(`Updated: ${snapshot.updatedAt}`);
    return lines.join('\n');
}
function formatModelsReport(runtime, showMultiplier) {
    const live = runtime.catalog.list();
    const entries = live.length > 0 ? live : FALLBACK_MODELS;
    const header = live.length > 0
        ? `Qoder catalog (${entries.length} selectable models):`
        : `Qoder startup catalog (${entries.length} fallback models until warmup completes):`;
    const lines = [header];
    for (const entry of entries) {
        const efforts = runtime.catalog.observed ? runtime.catalog.effortsFor(entry.id) : effortsFromValues(entry.effortValues);
        const effortText = efforts.length > 0 ? efforts.map(e => EFFORT_NAMES[e]).join('/') : 'none';
        const mult = showMultiplier ? (creditMultiplierBadgeFor(entry.credits)?.label ?? (entry.credits || 'default')) : 'hidden';
        lines.push(`  - ${entry.id} (${displayNameFor(entry, showMultiplier)}): ctx=${entry.contextWindow.toLocaleString('en-US')} | efforts=${effortText} | multiplier=${mult}${entry.supportsImages ? ' | vision' : ''}`);
    }
    if (runtime.providerVisible().length > 0) {
        lines.push(`Visible allowlist: ${runtime.providerVisible().join(', ')}`);
    }
    return lines.join('\n');
}
function splitTokens(raw) {
    return raw.trim().split(/\s+/).filter(Boolean);
}
/**
 * Wire the Qoder Intl provider, `/qoder` command, footer status, and
 * `session_shutdown` cleanup into Pi's {@link ExtensionAPI}.
 */
export function registerQoderExtension(pi, runtime, configState, options = {}) {
    const providerId = configState.config.provider || 'qoder-intl';
    let activeSessionId;
    let activeCwd;
    let disposed = false;
    const subagentSessionIds = new Set();
    const sleepFn = options.sleep ?? ((ms) => delay(ms));
    const loginPollMs = options.loginPollIntervalMs ?? 1_500;
    const displayName = () => configState.config.displayName || runtime.site.displayName;
    const checkinService = options.checkin?.service ?? createQoderCheckinService(runtime, configState);
    const checkinStateDir = options.checkin?.stateDir ?? runtime.status().configDir;
    let checkinDisposed = false;
    const disposeCheckin = async () => {
        if (checkinDisposed)
            return;
        checkinDisposed = true;
        if (options.checkin?.dispose !== undefined) {
            await options.checkin.dispose();
            return;
        }
        await checkinService.dispose();
    };
    const streamSimple = createPiStreamSimple({
        runtime,
        getSessionId: () => activeSessionId,
        getCwd: () => activeCwd,
    });
    const buildProviderConfig = () => ({
        name: configState.config.displayName || runtime.site.displayName,
        baseUrl: QODER_PI_BASE_URL,
        apiKey: QODER_PI_PLACEHOLDER_KEY,
        authHeader: false,
        api: QODER_PI_API,
        models: buildPiModels(runtime, configState.config.showCreditMultiplier),
        refreshModels: async (refreshCtx) => {
            if (refreshCtx.allowNetwork && !refreshCtx.signal.aborted) {
                await Promise.race([
                    runtime.warmup(),
                    new Promise((_resolve, reject) => {
                        refreshCtx.signal.addEventListener('abort', () => reject(new Error('Model refresh aborted')), { once: true });
                    }),
                ]).catch(() => undefined);
            }
            return buildPiModels(runtime, configState.config.showCreditMultiplier);
        },
        streamSimple,
    });
    const refreshProvider = () => {
        if (disposed)
            return;
        pi.registerProvider(configState.config.provider || providerId, buildProviderConfig());
        options.onRefreshProvider?.();
    };
    refreshProvider();
    const syncFooterStatus = (ctx) => {
        if (ctx.model?.provider !== providerId) {
            ctx.ui.setStatus(FOOTER_STATUS_KEY, undefined);
            return;
        }
        const usage = activeSessionId !== undefined ? runtime.usage(activeSessionId) : undefined;
        const enabledAccounts = runtime.accounts().filter(a => a.enabled);
        const targetAccountId = usage?.accountId ?? enabledAccounts[0]?.id;
        const credits = targetAccountId !== undefined ? cachedCreditsView(runtime, targetAccountId) : { remainingText: '', percentText: '' };
        const totalCredits = usage?.totalCredits;
        const sessionCreditsText = typeof totalCredits === 'number' && Number.isFinite(totalCredits)
            ? `session ${formatCreditValue(totalCredits)} cr`
            : '';
        const queueFlag = usage?.queueSuspected === true || (usage === undefined && runtime.status().lastTurn?.queueSuspected === true);
        const effort = runtime.defaultEffort();
        const parts = [
            'qoder-intl',
            effort,
            ...(queueFlag ? ['queued'] : []),
            ...(sessionCreditsText.length > 0 ? [sessionCreditsText] : []),
            ...(credits.remainingText.length > 0 ? [credits.remainingText] : []),
            ...(credits.percentText.length > 0 ? [credits.percentText] : []),
            ...(enabledAccounts.length > 1 ? [`${enabledAccounts.length} accts`] : []),
        ];
        ctx.ui.setStatus(FOOTER_STATUS_KEY, parts.join(' · '));
    };
    const refreshFooterCreditsInBackground = (ctx) => {
        if (ctx.model?.provider !== providerId)
            return;
        void runtime.credits({ ...(activeSessionId !== undefined ? { sessionId: activeSessionId } : {}) })
            .then(() => { if (!disposed)
            syncFooterStatus(ctx); })
            .catch(() => undefined);
    };
    const applySettingPatch = (patch, ctx) => {
        configState.config = { ...configState.config, ...patch };
        saveConfigFile(configState.config, configState.configPath);
        runtime.configure({
            ...patch,
            // Config booleans/numbers/arrays align with LiveOverrides shape.
        });
        refreshProvider();
        if (ctx !== undefined)
            syncFooterStatus(ctx);
    };
    const currentEditableAccounts = () => {
        return configState.config.accounts.map(profile => ({
            id: profile.id,
            displayName: profile.displayName,
            home: profile.home,
            enabled: profile.enabled,
            env: { ...profile.env },
            contextWindow: profile.contextWindow,
            visibleModels: [...profile.visibleModels],
            priority: profile.priority ?? 1,
            weight: profile.weight ?? 1,
        }));
    };
    const persistAccounts = (accounts, ctx) => {
        applySettingPatch({ accounts }, ctx);
    };
    const runLoginFlow = async (accountId, ctx) => {
        let ticket;
        try {
            ticket = await runtime.beginLogin(accountId);
        }
        catch (error) {
            ctx.ui.notify(`Failed to start Qoder login for "${accountId}": ${error instanceof Error ? error.message : String(error)}`, 'error');
            return;
        }
        ctx.ui.notify(`Sign in to Qoder account "${accountId}" by opening this URL in a browser:\n${ticket.url}\nLink expires at ${ticket.expiresAt}.`, 'info');
        const deadline = Math.min(Date.parse(ticket.expiresAt) || (Date.now() + 600_000), Date.now() + 10 * 60_000);
        while (!disposed && Date.now() < deadline) {
            const poll = await runtime.pollLogin(accountId);
            if (poll.state === 'ok') {
                ctx.ui.notify(`Signed in to Qoder account "${accountId}"${poll.email ? ` as ${poll.email}` : ''}.`, 'info');
                refreshProvider();
                syncFooterStatus(ctx);
                return;
            }
            if (poll.state === 'expired' || poll.state === 'error') {
                ctx.ui.notify(`Qoder login for "${accountId}" ended (${poll.state}): ${poll.error ?? 'please try again'}`, 'warning');
                return;
            }
            await sleepFn(loginPollMs);
        }
        runtime.cancelLogin(accountId);
        ctx.ui.notify(`Qoder login polling stopped for "${accountId}" (timed out or session ended).`, 'warning');
    };
    const runAccountsSubcommand = async (tokens, ctx) => {
        const sub = (tokens[0] ?? 'list').toLowerCase();
        if (sub === 'list') {
            const rows = runtime.accounts();
            const lines = rows.map((r) => {
                const cr = cachedRemainingText(runtime, r.id);
                return [
                    `- ${r.id}`,
                    r.email ? `<${r.email}>` : '(not signed in)',
                    r.system ? 'system' : 'sandbox',
                    r.enabled ? 'enabled' : 'disabled',
                    `p${r.priority}/w${r.weight}`,
                    r.proxyUrl ? `proxy=${r.proxyUrl}` : '',
                    cr ? `credits=${cr}` : '',
                ].filter(Boolean).join(' | ');
            });
            ctx.ui.notify(lines.length > 0 ? lines.join('\n') : 'No accounts configured.', 'info');
            return;
        }
        if (sub === 'import-dsh') {
            const dshHome = tokens[1];
            const current = currentEditableAccounts();
            const res = importFromDshConfig({ ...(dshHome !== undefined ? { dshHome } : {}), existing: current });
            if (res.imported.length === 0) {
                ctx.ui.notify(res.skipped.length > 0
                    ? `No new DSH Qoder sandbox accounts found (already configured: ${res.skipped.join(', ')}).`
                    : 'No non-system Qoder sandbox accounts found in ~/.dsh/storages/qoder-intl-acp/accounts.', 'info');
                return;
            }
            persistAccounts([...current, ...res.imported], ctx);
            ctx.ui.notify(`Imported ${res.imported.length} account(s): ${res.imported.map(a => a.id).join(', ')}${res.skipped.length > 0 ? ` (skipped: ${res.skipped.join(', ')})` : ''}`, 'info');
            return;
        }
        if (sub === 'add') {
            let id = tokens[1] ?? '';
            let displayName = tokens.slice(2).join(' ');
            if (ctx.hasUI && id.length === 0) {
                id = (await ctx.ui.input('New account id (leave empty for auto acc-N)', 'acc-work')) ?? '';
            }
            if (ctx.hasUI && displayName.length === 0) {
                displayName = (await ctx.ui.input('Optional display label', '')) ?? '';
            }
            const next = [...currentEditableAccounts(), {
                    id: id.trim(),
                    displayName: displayName.trim(),
                    home: '',
                    enabled: true,
                    env: {},
                    contextWindow: 0,
                    visibleModels: [],
                    priority: 1,
                    weight: 1,
                }];
            try {
                buildLayouts({ home: configState.config.configDir || runtime.status().configDir, accounts: next, useSystemAccount: configState.config.useSystemAccount, configSubdir: 'qoder' });
            }
            catch (error) {
                ctx.ui.notify(`Cannot add account: ${error instanceof Error ? error.message : String(error)}`, 'error');
                return;
            }
            persistAccounts(next, ctx);
            ctx.ui.notify(`Added account "${id.trim() || 'auto (assigned on layout)'}". Run \`/qoder login ${id.trim() || 'default'}\` to sign in.`, 'info');
            return;
        }
        if (sub === 'login') {
            const targetId = tokens[1] ?? 'default';
            await runLoginFlow(targetId, ctx);
            return;
        }
        if (sub === 'enable' || sub === 'disable') {
            const targetId = tokens[1];
            if (!targetId) {
                ctx.ui.notify(`Usage: /qoder accounts ${sub} <id>`, 'warning');
                return;
            }
            const list = currentEditableAccounts();
            const idx = list.findIndex(a => a.id === targetId);
            if (idx < 0) {
                ctx.ui.notify(`Account "${targetId}" not found among sandbox accounts.`, 'error');
                return;
            }
            list[idx] = { ...list[idx], enabled: sub === 'enable' };
            persistAccounts(list, ctx);
            ctx.ui.notify(`Account "${targetId}" ${sub}d.`, 'info');
            return;
        }
        if (sub === 'remove') {
            const targetId = tokens[1];
            if (!targetId) {
                ctx.ui.notify('Usage: /qoder accounts remove <id> [--yes]', 'warning');
                return;
            }
            const list = currentEditableAccounts();
            if (!list.some(a => a.id === targetId)) {
                ctx.ui.notify(`Account "${targetId}" not found among sandbox accounts.`, 'error');
                return;
            }
            if (ctx.hasUI && !tokens.includes('--yes')) {
                const confirmed = await ctx.ui.confirm('Remove account?', `Remove "${targetId}" from Qoder account pool?`);
                if (!confirmed)
                    return;
            }
            persistAccounts(list.filter(a => a.id !== targetId), ctx);
            ctx.ui.notify(`Removed account "${targetId}".`, 'info');
            return;
        }
        if (sub === 'priority') {
            const targetId = tokens[1];
            const prioRaw = tokens[2];
            const weightRaw = tokens[3];
            if (!targetId || !prioRaw) {
                ctx.ui.notify('Usage: /qoder accounts priority <id> <1..999> [weight 1..100]', 'warning');
                return;
            }
            const priority = Number(prioRaw);
            const weight = weightRaw !== undefined ? Number(weightRaw) : undefined;
            if (!Number.isInteger(priority) || priority < 1 || priority > 999 || (weight !== undefined && (!Number.isInteger(weight) || weight < 1 || weight > 100))) {
                ctx.ui.notify('Priority must be 1..999 and weight must be 1..100.', 'error');
                return;
            }
            const list = currentEditableAccounts();
            const idx = list.findIndex(a => a.id === targetId);
            if (idx < 0) {
                ctx.ui.notify(`Account "${targetId}" not found among sandbox accounts.`, 'error');
                return;
            }
            list[idx] = { ...list[idx], priority, ...(weight !== undefined ? { weight } : {}) };
            persistAccounts(list, ctx);
            ctx.ui.notify(`Updated "${targetId}" to priority=${priority}${weight !== undefined ? `, weight=${weight}` : ''}.`, 'info');
            return;
        }
        if (sub === 'proxy') {
            const targetId = tokens[1];
            let proxyRaw = tokens[2];
            if (!targetId) {
                ctx.ui.notify('Usage: /qoder accounts proxy <id> <url|clear>', 'warning');
                return;
            }
            const isSystem = targetId === 'default' || runtime.accounts().find(a => a.id === targetId)?.system === true;
            const list = currentEditableAccounts();
            const idx = list.findIndex(a => a.id === targetId);
            if (!isSystem && idx < 0) {
                ctx.ui.notify(`Account "${targetId}" not found.`, 'error');
                return;
            }
            if (proxyRaw === undefined && ctx.hasUI) {
                const currentProxy = isSystem ? proxyUrlFromEnv(configState.config.systemProfile.env) : proxyUrlFromEnv(list[idx].env);
                proxyRaw = (await ctx.ui.input(`Proxy URL for "${targetId}" (empty to clear; http:// or https:// only)`, currentProxy)) ?? undefined;
            }
            const currentEnv = isSystem ? configState.config.systemProfile.env : list[idx].env;
            if (proxyRaw === undefined) {
                ctx.ui.notify(`Current proxy for "${targetId}": ${proxyUrlFromEnv(currentEnv) || '(none)'}`, 'info');
                return;
            }
            let nextEnv;
            try {
                nextEnv = envWithProxy(currentEnv, proxyRaw);
            }
            catch (error) {
                ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
                return;
            }
            if (isSystem) {
                applySettingPatch({ systemProfile: { ...configState.config.systemProfile, env: nextEnv } }, ctx);
            }
            else {
                list[idx] = { ...list[idx], env: nextEnv };
                persistAccounts(list, ctx);
            }
            ctx.ui.notify(nextEnv.HTTPS_PROXY !== undefined ? `Set proxy for "${targetId}" to ${nextEnv.HTTPS_PROXY}.` : `Cleared proxy for "${targetId}".`, 'info');
            return;
        }
        ctx.ui.notify('Unknown accounts subcommand. Use: list, add, login, enable, disable, remove, priority, proxy, import-dsh', 'warning');
    };
    const runCheckinCredentialCommand = async (tokens, ctx) => {
        let accountId = tokens[0];
        let clear = false;
        if (accountId?.toLowerCase() === 'clear') {
            if (tokens.length !== 2) {
                ctx.ui.notify('Usage: /qoder checkin-credential <accountId> [clear] (or /qoder checkin-credential clear <accountId>)', 'warning');
                return;
            }
            clear = true;
            accountId = tokens[1];
        }
        else if (tokens[1]?.toLowerCase() === 'clear') {
            if (tokens.length !== 2) {
                ctx.ui.notify('Usage: /qoder checkin-credential <accountId> [clear] (or /qoder checkin-credential clear <accountId>)', 'warning');
                return;
            }
            clear = true;
        }
        else if (tokens.length > 1) {
            ctx.ui.notify('Raw token arguments are not accepted. Use `/qoder checkin-credential <accountId>` in a dialog-capable UI, or set the account environment variable / credential file. Use `<accountId> clear` to remove a stored credential.', 'warning');
            return;
        }
        const credentialFile = join(checkinStateDir, 'checkin-credentials.json');
        if (accountId === undefined || accountId.length === 0) {
            ctx.ui.notify([
                'Usage: /qoder checkin-credential <accountId> [clear]',
                'Interactive import requires Pi\'s dialog UI (TUI/RPC); raw token arguments are never accepted on the command line.',
                `Headless alternatives: set ${runtime.site.patEnv} in the account env or extraEnv, or edit ${credentialFile} (mode 0600) manually.`,
            ].join('\n'), 'warning');
            return;
        }
        if (accountId.length > 256 || /[\x00-\x1f\x7f]/.test(accountId)) {
            ctx.ui.notify('Invalid account id.', 'error');
            return;
        }
        const displayId = safeAccountIdForDisplay(accountId);
        const status = checkinService.status();
        if (!status.accounts.some(a => a.accountId === accountId)) {
            ctx.ui.notify(`Account "${displayId}" was not found in the Qoder account pool.`, 'error');
            return;
        }
        if (clear) {
            try {
                const next = checkinService.setCredential(accountId, null);
                const after = next.accounts.find(a => a.accountId === accountId);
                const envNote = after?.hasCredential === true ? ` The account environment (${runtime.site.patEnv}) still provides a PAT.` : '';
                ctx.ui.notify(`Stored credential cleared for "${displayId}".${envNote}`, 'info');
            }
            catch (error) {
                ctx.ui.notify(safeCredentialError(error), 'error');
            }
            return;
        }
        if (!ctx.hasUI) {
            ctx.ui.notify([
                `Interactive credential import for "${displayId}" requires Pi\'s dialog UI; raw token arguments are never accepted.`,
                `Headless alternatives: set ${runtime.site.patEnv} in the account env or extraEnv, or edit ${credentialFile} (mode 0600) manually.`,
                `To remove a stored credential without any secret: /qoder checkin-credential ${displayId} clear`,
            ].join('\n'), 'warning');
            return;
        }
        ctx.ui.notify('Warning: Pi text input displays what you type (no password masking). Clear your screen afterward if needed. Tokens and header values are never echoed, logged, or accepted as command arguments.', 'warning');
        const bearerRaw = await ctx.ui.input(`Bearer accessToken for "${displayId}" (optional; leave empty to skip; input is visible on screen)`, '');
        if (bearerRaw === undefined) {
            ctx.ui.notify('Credential update cancelled; nothing was saved.', 'info');
            return;
        }
        const bearer = normalizedTokenInput(bearerRaw);
        if (!bearer.ok) {
            ctx.ui.notify('Bearer accessToken is invalid (contains whitespace/control characters or is too long). Nothing saved.', 'error');
            return;
        }
        const patRaw = await ctx.ui.input(`Personal Access Token (PAT) for "${displayId}" (optional; leave empty to skip; input is visible on screen)`, '');
        if (patRaw === undefined) {
            ctx.ui.notify('Credential update cancelled; nothing was saved.', 'info');
            return;
        }
        const pat = normalizedTokenInput(patRaw);
        if (!pat.ok) {
            ctx.ui.notify('PAT is invalid (contains whitespace/control characters or is too long). Nothing saved.', 'error');
            return;
        }
        const headersRaw = await ctx.ui.input(`Real Cosy-* device headers JSON for "${displayId}" (optional; paste your own captured JSON object; leave empty to skip; input is visible on screen)`, '');
        if (headersRaw === undefined) {
            ctx.ui.notify('Credential update cancelled; nothing was saved.', 'info');
            return;
        }
        const parsedHeaders = parseDeviceHeadersInput(headersRaw);
        if (!parsedHeaders.ok) {
            ctx.ui.notify('Device headers must be a JSON object whose values are strings. Nothing saved.', 'error');
            return;
        }
        if (bearer.value === undefined && pat.value === undefined && Object.keys(parsedHeaders.headers).length === 0) {
            ctx.ui.notify('Nothing to save: enter a Bearer token, PAT, or real device headers (use `clear` to remove a stored credential).', 'warning');
            return;
        }
        const credential = {
            ...(bearer.value !== undefined ? { accessToken: bearer.value } : {}),
            ...(pat.value !== undefined ? { personalToken: pat.value } : {}),
            headers: parsedHeaders.headers,
        };
        try {
            const next = checkinService.setCredential(accountId, credential);
            const after = next.accounts.find(a => a.accountId === accountId);
            ctx.ui.notify(`Credential saved for "${displayId}" (0600): Bearer=${bearer.value !== undefined ? 'yes' : 'no'} | PAT=${pat.value !== undefined ? 'yes' : 'no'} | device=${after?.hasDevice === true ? 'complete' : 'incomplete'}.`, 'info');
        }
        catch (error) {
            ctx.ui.notify(safeCredentialError(error), 'error');
        }
    };
    const handleCommand = async (rawArgs, ctx) => {
        const tokens = splitTokens(rawArgs);
        if (tokens.length === 0) {
            if (!ctx.hasUI) {
                ctx.ui.notify(formatStatusReport(runtime, configState.config), 'info');
                return;
            }
            const choice = await ctx.ui.select(`${displayName()} ACP (/qoder)`, [
                'status — Show runtime, CLI, concurrency, and accounts status',
                'quota — Query remaining credits and plan quota',
                'login — Generate browser login authorization URL',
                'models — List models or manage visible allowlist',
                'effort — Set default reasoning effort (low / medium / high / max)',
                'context — Set context window override (auto / 200k / 256k / 1m)',
                'mcp — Set MCP transport (auto / http / stdio)',
                'concurrency — Set per-account concurrency ceiling (1..16, or off/0)',
                'rotate — Toggle cross-account rotation on non-10605 rate limits (on / off)',
                'accounts — Manage multi-account pool & import from DSH',
                'checkin — Run daily 100 Credits check-in now (all or <accountId>)',
                'checkin-status — Show check-in schedule and local account state',
                'checkin-auto — Set automatic check-in on/off and HH:MM (UTC+8)',
                'checkin-credential — Import (UI) or clear <accountId> check-in credential',
                'refresh — Warmup model catalog and refresh credits',
            ]);
            if (!choice)
                return;
            return handleCommand(choice.split(' ')[0] ?? 'status', ctx);
        }
        const cmd = tokens[0].toLowerCase();
        const rest = tokens.slice(1);
        if (cmd === 'status') {
            ctx.ui.notify(formatStatusReport(runtime, configState.config), 'info');
            return;
        }
        if (cmd === 'checkin') {
            if (rest.length > 1) {
                ctx.ui.notify('Usage: /qoder checkin [accountId]', 'warning');
                return;
            }
            const accountArg = rest[0];
            let run;
            try {
                run = await checkinService.run({
                    ...(accountArg !== undefined ? { accountId: accountArg } : {}),
                    trigger: 'manual',
                });
            }
            catch {
                ctx.ui.notify('Check-in failed unexpectedly; inspect `/qoder checkin-status` and try again.', 'error');
                return;
            }
            const needsAttention = run.results.some(result => result.state === 'error' || result.state === 'auth_required' || result.state === 'device_required' || result.state === 'rate_limited');
            ctx.ui.notify(formatCheckinRunReport(run, displayName()), needsAttention ? 'warning' : 'info');
            syncFooterStatus(ctx);
            return;
        }
        if (cmd === 'checkin-status') {
            ctx.ui.notify(formatCheckinStatusReport(checkinService.status(), displayName(), checkinStateDir), 'info');
            return;
        }
        if (cmd === 'checkin-auto') {
            if (rest.length === 0) {
                ctx.ui.notify(describeCheckinSchedule(checkinService.status(), displayName()), 'info');
                return;
            }
            const current = checkinService.status().config;
            const parsed = parseCheckinAutoArgs(rest);
            if (!parsed.ok) {
                ctx.ui.notify(`Usage: /qoder checkin-auto [on|off] [HH:MM] (current: ${current.enabled ? 'on' : 'off'} at ${current.time} UTC+8)`, 'warning');
                return;
            }
            const next = {
                enabled: parsed.enabled ?? current.enabled,
                time: parsed.time ?? current.time,
            };
            const nextConfig = { ...configState.config, checkin: next };
            try {
                saveConfigFile(nextConfig, configState.configPath);
            }
            catch {
                ctx.ui.notify('Failed to save check-in configuration; no changes applied.', 'error');
                return;
            }
            configState.config = nextConfig;
            ctx.ui.notify(`Saved. ${describeCheckinSchedule(checkinService.status(), displayName())}`, 'info');
            return;
        }
        if (cmd === 'checkin-credential') {
            await runCheckinCredentialCommand(rest, ctx);
            return;
        }
        if (cmd === 'quota') {
            const force = rest.includes('--force');
            const accountArg = rest.find(t => !t.startsWith('--'));
            const snap = await runtime.creditsFor({
                ...(accountArg !== undefined ? { accountId: accountArg } : {}),
                ...(activeSessionId !== undefined && accountArg === undefined ? { sessionId: activeSessionId } : {}),
                force,
            });
            ctx.ui.notify(formatQuotaReport(snap), snap.status === 'error' ? 'warning' : 'info');
            syncFooterStatus(ctx);
            return;
        }
        if (cmd === 'login') {
            await runLoginFlow(rest[0] ?? 'default', ctx);
            return;
        }
        if (cmd === 'models') {
            const sub = (rest[0] ?? 'list').toLowerCase();
            if (sub === 'list') {
                ctx.ui.notify(formatModelsReport(runtime, configState.config.showCreditMultiplier), 'info');
                return;
            }
            if (sub === 'allow') {
                const ids = rest.slice(1).filter(t => !t.startsWith('--'));
                if (ids.length === 0) {
                    ctx.ui.notify('Usage: /qoder models allow <id> [id...] (use `/qoder models reset` to clear)', 'warning');
                    return;
                }
                applySettingPatch({ visibleModels: [...new Set(ids)] }, ctx);
                ctx.ui.notify(`Model allowlist set to: ${runtime.providerVisible().join(', ')}`, 'info');
                return;
            }
            if (sub === 'reset') {
                applySettingPatch({ visibleModels: [], hiddenModels: [] }, ctx);
                ctx.ui.notify('Cleared model allowlist and hidden model filters.', 'info');
                return;
            }
            ctx.ui.notify('Unknown models subcommand. Use: list, allow <ids...>, reset', 'warning');
            return;
        }
        if (cmd === 'effort') {
            let target = rest[0] ? asEffort(rest[0].toLowerCase()) : undefined;
            if (rest[0] && target === undefined) {
                ctx.ui.notify(`Invalid effort "${rest[0]}". Expected: ${EFFORTS.join(', ')}`, 'error');
                return;
            }
            if (target === undefined && ctx.hasUI) {
                const picked = await ctx.ui.select(`Default effort (current: ${runtime.defaultEffort()})`, [...EFFORTS]);
                if (!picked)
                    return;
                target = asEffort(picked);
            }
            if (target === undefined) {
                ctx.ui.notify(`Current defaultEffort: ${runtime.defaultEffort()}`, 'info');
                return;
            }
            applySettingPatch({ defaultEffort: target }, ctx);
            ctx.ui.notify(`Qoder default effort set to "${target}".`, 'info');
            return;
        }
        if (cmd === 'context') {
            let rawVal = rest[0];
            if (rawVal === undefined && ctx.hasUI) {
                const configured = runtime.configuredContextWindow();
                const currentLabel = configured === 0
                    ? 'Auto (1M)'
                    : (configured >= 1_000_000
                        ? '1M'
                        : (configured % 1024 === 0 ? `${configured / 1024}K` : `${Math.round(configured / 1000)}K`));
                const picked = await ctx.ui.select(`Context window (current: ${currentLabel})`, [
                    'auto — Auto (1M; Efficient 200K)',
                    '900k — 900K',
                    '512k — 512K',
                    '256k — 256K',
                    '200k — 200K',
                ]);
                if (!picked)
                    return;
                rawVal = picked.split(' ')[0];
            }
            if (rawVal === undefined) {
                ctx.ui.notify(`Current contextWindow: ${runtime.contextWindow()} (configured: ${runtime.configuredContextWindow()})`, 'info');
                return;
            }
            const parsed = parseContextTokens(rawVal);
            if (parsed === undefined) {
                ctx.ui.notify('Invalid context window. Use auto, 0, 200k, 256k, 512k, 900k, 1m, or integer 0..1048576.', 'error');
                return;
            }
            applySettingPatch({ contextWindow: parsed }, ctx);
            ctx.ui.notify(`Qoder contextWindow set to ${parsed === 0 ? 'auto (1M)' : parsed.toLocaleString('en-US')}.`, 'info');
            return;
        }
        if (cmd === 'mcp') {
            let target = rest[0] ? asMcpTransport(rest[0].toLowerCase()) : undefined;
            if (rest[0] && target === undefined) {
                ctx.ui.notify(`Invalid MCP transport "${rest[0]}". Expected: ${MCP_TRANSPORTS.join(', ')}`, 'error');
                return;
            }
            if (target === undefined && ctx.hasUI) {
                const picked = await ctx.ui.select(`MCP transport (current: ${runtime.mcpTransport()})`, [...MCP_TRANSPORTS]);
                if (!picked)
                    return;
                target = asMcpTransport(picked);
            }
            if (target === undefined) {
                ctx.ui.notify(`Current mcpTransport: ${runtime.mcpTransport()}`, 'info');
                return;
            }
            applySettingPatch({ mcpTransport: target }, ctx);
            ctx.ui.notify(`Qoder MCP transport set to "${target}".`, 'info');
            return;
        }
        if (cmd === 'concurrency') {
            const raw = rest[0]?.trim().toLowerCase();
            const value = raw === 'off'
                ? 0
                : (raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN);
            if (raw === undefined || !Number.isInteger(value) || value < 0 || value > 16) {
                ctx.ui.notify(`Usage: /qoder concurrency <1..16|off|0> (current: ${runtime.maxConcurrentPerAccount()}; 0/off disables the per-account limit, the global maxConcurrentRequests limit still applies)`, raw === undefined ? 'info' : 'error');
                return;
            }
            applySettingPatch({ maxConcurrentPerAccount: value }, ctx);
            if (value === 0) {
                ctx.ui.notify(`Per-account concurrency limit disabled (0). The global maxConcurrentRequests limit (${configState.config.maxConcurrentRequests}) still applies.`, 'info');
            }
            else {
                ctx.ui.notify(`Per-account concurrency limit set to ${value}. The global maxConcurrentRequests limit (${configState.config.maxConcurrentRequests}) still applies.`, 'info');
            }
            return;
        }
        if (cmd === 'rotate') {
            const target = parseOnOff(rest[0]);
            if (rest[0] !== undefined && target === undefined) {
                ctx.ui.notify('Usage: /qoder rotate [on|off] (10605 queue limits never rotate accounts)', 'error');
                return;
            }
            if (target === undefined) {
                ctx.ui.notify(`Current rotateOnRateLimit: ${runtime.rotateOnRateLimit() ? 'on' : 'off'} (10605 queue risk control never rotates)`, 'info');
                return;
            }
            applySettingPatch({ rotateOnRateLimit: target }, ctx);
            ctx.ui.notify(`Cross-account rotation on non-10605 rate limits: ${target ? 'on' : 'off'}.`, 'info');
            return;
        }
        if (cmd === 'accounts') {
            await runAccountsSubcommand(rest, ctx);
            return;
        }
        if (cmd === 'refresh') {
            try {
                await runtime.warmup();
            }
            catch (error) {
                ctx.ui.notify(`Model warmup warning: ${error instanceof Error ? error.message : String(error)}`, 'warning');
            }
            refreshProvider();
            const accounts = runtime.accounts().filter(a => a.enabled);
            await Promise.allSettled(accounts.map(a => runtime.credits({ accountId: a.id, force: true })));
            syncFooterStatus(ctx);
            ctx.ui.notify(`Refreshed Qoder catalog (${runtime.catalog.list().length} live models) and account credits.`, 'info');
            return;
        }
        ctx.ui.notify('Unknown /qoder subcommand. Available: status, quota, login, models, effort, context, mcp, concurrency, rotate, accounts, checkin, checkin-status, checkin-auto, checkin-credential, refresh', 'warning');
    };
    pi.registerCommand('qoder', {
        description: `Manage ${displayName()} ACP provider (status, quota, login, models, effort, context, mcp, concurrency, rotate, accounts, checkin, checkin-status, checkin-auto, checkin-credential, refresh)`,
        getArgumentCompletions: (prefix) => {
            const trimmed = prefix.trimStart();
            const parts = trimmed.split(/\s+/);
            const top = [
                { value: 'status', label: 'status — Provider and accounts status' },
                { value: 'quota', label: 'quota — Plan and remaining credits' },
                { value: 'login', label: 'login — Browser authorization link login' },
                { value: 'models', label: 'models — List models or set allowlist' },
                { value: 'effort', label: 'effort — low | medium | high | max' },
                { value: 'context', label: 'context — auto (1M) | 900k | 512k | 256k | 200k' },
                { value: 'mcp', label: 'mcp — auto | http | stdio' },
                { value: 'concurrency', label: 'concurrency — per-account limit 1..16, or off/0 (global limit still applies)' },
                { value: 'rotate', label: 'rotate — on | off (non-10605 rate limit only)' },
                { value: 'accounts', label: 'accounts — Manage account pool' },
                { value: 'checkin', label: 'checkin — Run daily 100 Credits check-in now (all or <accountId>)' },
                { value: 'checkin-status', label: 'checkin-status — Show check-in schedule and local account state' },
                { value: 'checkin-auto', label: 'checkin-auto — on | off | HH:MM (UTC+8)' },
                { value: 'checkin-credential', label: 'checkin-credential — Import credential (UI) or <accountId> clear' },
                { value: 'refresh', label: 'refresh — Warmup catalog and refresh credits' },
            ];
            if (parts.length <= 1) {
                return top.filter(item => item.value.startsWith(parts[0] ?? ''));
            }
            const sub = parts[0].toLowerCase();
            const arg = parts[1] ?? '';
            if (sub === 'effort') {
                return [...EFFORTS].filter(v => v.startsWith(arg)).map(v => ({ value: `effort ${v}`, label: v }));
            }
            if (sub === 'mcp') {
                return [...MCP_TRANSPORTS].filter(v => v.startsWith(arg)).map(v => ({ value: `mcp ${v}`, label: v }));
            }
            if (sub === 'rotate') {
                return ['on', 'off'].filter(v => v.startsWith(arg)).map(v => ({ value: `rotate ${v}`, label: v }));
            }
            if (sub === 'context') {
                return ['auto', '200k', '256k', '512k', '900k', '1m'].filter(v => v.startsWith(arg.toLowerCase())).map(v => ({ value: `context ${v}`, label: v }));
            }
            if (sub === 'models' && parts.length === 2) {
                return ['list', 'allow', 'reset'].filter(v => v.startsWith(arg)).map(v => ({ value: `models ${v}`, label: v }));
            }
            if (sub === 'accounts') {
                const acctCmds = ['list', 'add', 'login', 'enable', 'disable', 'remove', 'priority', 'proxy', 'import-dsh'];
                if (parts.length === 2) {
                    return acctCmds.filter(v => v.startsWith(arg)).map(v => ({ value: `accounts ${v}`, label: v }));
                }
            }
            if (sub === 'checkin' && parts.length === 2) {
                return runtime.accounts().map(a => a.id).filter(id => id.startsWith(arg)).map(id => ({ value: `checkin ${id}`, label: id }));
            }
            if (sub === 'checkin-auto') {
                const lower = arg.toLowerCase();
                if (parts.length === 2) {
                    const items = [];
                    for (const opt of ['on', 'off']) {
                        if (opt.startsWith(lower))
                            items.push({ value: `checkin-auto ${opt}`, label: `${opt} — Automatic check-in` });
                    }
                    if ('10:05'.startsWith(lower))
                        items.push({ value: 'checkin-auto 10:05', label: '10:05 — Default daily time (UTC+8)' });
                    return items;
                }
                if (parts.length === 3) {
                    const second = parts[1] ?? '';
                    const third = parts[2] ?? '';
                    if (parseOnOff(second) !== undefined) {
                        return '10:05'.startsWith(third)
                            ? [{ value: `checkin-auto ${second} 10:05`, label: '10:05 — Daily time (UTC+8)' }]
                            : null;
                    }
                    if (CHECKIN_TIME_RE.test(second)) {
                        return ['on', 'off'].filter(opt => opt.startsWith(third.toLowerCase()))
                            .map(opt => ({ value: `checkin-auto ${second} ${opt}`, label: opt }));
                    }
                }
                return null;
            }
            if (sub === 'checkin-credential') {
                if (parts.length === 2) {
                    const items = runtime.accounts().map(a => a.id).filter(id => id.startsWith(arg)).map(id => ({ value: `checkin-credential ${id}`, label: id }));
                    if ('clear'.startsWith(arg.toLowerCase()))
                        items.push({ value: 'checkin-credential clear', label: 'clear — Clear a stored credential (no secret needed)' });
                    return items;
                }
                if (parts.length === 3) {
                    const second = parts[1] ?? '';
                    const third = parts[2] ?? '';
                    if (second.toLowerCase() === 'clear') {
                        return runtime.accounts().map(a => a.id).filter(id => id.startsWith(third)).map(id => ({ value: `checkin-credential clear ${id}`, label: id }));
                    }
                    if ('clear'.startsWith(third.toLowerCase())) {
                        return [{ value: `checkin-credential ${second} clear`, label: 'clear — Clear stored credential (no secret needed)' }];
                    }
                }
                return null;
            }
            if (sub === 'concurrency' && parts.length === 2) {
                return 'off'.startsWith(arg.toLowerCase())
                    ? [{ value: 'concurrency off', label: 'off — Disable per-account limit (global limit still applies)' }]
                    : null;
            }
            return null;
        },
        handler: handleCommand,
    });
    const noteSubagent = (ctx) => {
        const id = ctx.sessionManager.getSessionId();
        const header = ctx.sessionManager.getHeader?.();
        if (header?.parentSession !== undefined && id.length > 0) {
            subagentSessionIds.add(id);
        }
    };
    pi.on('session_start', (_event, ctx) => {
        activeSessionId = ctx.sessionManager.getSessionId();
        activeCwd = ctx.cwd;
        noteSubagent(ctx);
        syncFooterStatus(ctx);
        refreshFooterCreditsInBackground(ctx);
    });
    pi.on('session_tree', (_event, ctx) => {
        activeSessionId = ctx.sessionManager.getSessionId();
        activeCwd = ctx.cwd;
        noteSubagent(ctx);
        syncFooterStatus(ctx);
    });
    pi.on('model_select', (_event, ctx) => {
        activeSessionId = ctx.sessionManager.getSessionId();
        activeCwd = ctx.cwd;
        syncFooterStatus(ctx);
        refreshFooterCreditsInBackground(ctx);
    });
    pi.on('session_shutdown', async () => {
        disposed = true;
        try {
            await disposeCheckin();
        }
        catch {
            // Check-in shutdown must not block runtime cleanup.
        }
        await runtime.dispose();
    });
    return {
        refreshProvider,
        handleCommand,
        isSubagentSession: (sessionId) => subagentSessionIds.has(sessionId),
        checkin: checkinService,
        disposeCheckin,
    };
}
