/**
 * Local LLM request, stream, usage, and error types so the Qoder ACP runtime
 * stays completely self-contained with only Pi peer dependencies.
 * @module pi-qoder-acp/llm-types
 */
/**
 * Brand a raw string as a {@link ToolCallId}.
 * @param id - raw tool call id.
 * @returns the branded id.
 */
export function ToolCallId(id) {
    return id;
}
/** Structured provider or transport error carrying a stable failure code. */
export class LlmError extends Error {
    code;
    status;
    providerRetryAfterMs;
    cause;
    failureExtras;
    constructor(message, code, options) {
        super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'LlmError';
        this.code = code;
        this.failureExtras = options?.failureExtras !== undefined ? { ...options.failureExtras } : {};
        if (options?.cause !== undefined)
            this.cause = options.cause;
        if (options?.status !== undefined)
            this.status = options.status;
        if (options?.providerRetryAfterMs !== undefined) {
            this.providerRetryAfterMs = options.providerRetryAfterMs;
        }
    }
    /** Structured failure metadata mirroring the provider's failure surface. */
    get failure() {
        return {
            ...this.failureExtras,
            message: this.message,
            code: this.code,
            ...(this.status !== undefined ? { status: this.status } : {}),
            ...(this.providerRetryAfterMs !== undefined ? { providerRetryAfterMs: this.providerRetryAfterMs } : {}),
        };
    }
    /** Build an {@link LlmError} from a structured {@link LlmFailure}. */
    static fromFailure(failure, options) {
        const { message, code, status, providerRetryAfterMs, ...extras } = failure;
        const mergedStatus = options?.status ?? status;
        const mergedRetryAfter = options?.providerRetryAfterMs ?? providerRetryAfterMs;
        return new LlmError(message, code, {
            ...(options?.cause !== undefined ? { cause: options.cause } : {}),
            ...(mergedStatus !== undefined ? { status: mergedStatus } : {}),
            ...(mergedRetryAfter !== undefined ? { providerRetryAfterMs: mergedRetryAfter } : {}),
            failureExtras: extras,
        });
    }
}
