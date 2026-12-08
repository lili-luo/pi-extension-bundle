/**
 * One long-lived `devin acp` front process. The module owns the stdio link,
 * routes per-session notifications, and refuses every agent-to-client
 * capability DSH does not provide. Login state stays in the CLI's own
 * credential store; this layer never touches credentials.
 * @module pi-devin-acp/acp-process
 */

import type { Readable, Writable } from 'node:stream'
import { JsonRpcPeer, JsonRpcRemoteError } from './jsonrpc.ts'

/** Minimal handle of a spawned ACP process. */
export interface AcpChild {
  stdin: Writable
  stdout: Readable
  /** Resolves when the process exits. */
  exited: Promise<{ code: number | null; signal: string | null }>
  /** Request termination. */
  terminate(): void
  /** Recent stderr text for diagnostics. */
  stderrTail(): string
}

/** Launches one ACP process. */
export type AcpSpawner = (argv: readonly string[], cwd: string, env?: Readonly<NodeJS.ProcessEnv>) => AcpChild

/** Per-session observer of agent notifications and requests. */
export interface AcpSessionListener {
  onUpdate(update: AcpSessionUpdate): void
  onPermission?(request: AcpPermissionRequest): AcpPermissionOutcome | undefined
}

/** File or resource location reported on an ACP tool call. */
export interface AcpToolLocation {
  path?: string
  [key: string]: unknown
}

/** One `session/update` payload. */
export interface AcpSessionUpdate {
  sessionUpdate: string
  content?: { type: string; text?: string }
  toolCallId?: string
  name?: string
  title?: string
  status?: string
  kind?: string
  locations?: AcpToolLocation[]
  rawInput?: unknown
  mcpServerName?: string
  mcpToolName?: string
  _meta?: AcpToolCallMeta
  configOptions?: AcpConfigOption[]
  options?: { value: string; name?: string; description?: string }[]
  currentModeId?: string
  availableCommands?: unknown[]
  availableModes?: { id: string; name?: string }[]
  used?: number
  size?: number
  [key: string]: unknown
}

/** Structured MCP metadata the agent reports for one tool call. */
export interface AcpToolCallMeta {
  mcpServerName?: string
  serverName?: string
  server?: string
  mcpToolName?: string
  toolName?: string
  tool?: string
  name?: string
  [key: string]: unknown
}

/** One select-type session configuration option. */
export interface AcpConfigOption {
  id: string
  name?: string
  category?: string
  type?: string
  currentValue?: string
  options?: { value: string; name?: string; description?: string; _meta?: Record<string, unknown> }[]
}

/** `session/request_permission` parameters. */
export interface AcpPermissionRequest {
  sessionId: string
  toolCall?: {
    toolCallId?: string
    name?: string
    title?: string
    kind?: string
    locations?: AcpToolLocation[]
    rawInput?: unknown
    mcpServerName?: string
    mcpToolName?: string
    _meta?: AcpToolCallMeta
  }
  options: { optionId: string; name?: string; kind: string }[]
}

/** `session/request_permission` outcome. */
export type AcpPermissionOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }

/** `session/new` result. */
export interface AcpNewSessionResult {
  sessionId: string
  configOptions?: AcpConfigOption[]
  modes?: { currentModeId?: string; availableModes?: { id: string; name?: string }[] }
  /** Full model inventory, when the agent publishes one. */
  models?: {
    availableModels?: { modelId: string; name?: string }[]
    currentModelId?: string
  }
  _meta?: Record<string, unknown>
}

/** `session/prompt` result. */
export interface AcpPromptResult {
  stopReason: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
    cachedReadTokens?: number
    cachedWriteTokens?: number
    thoughtTokens?: number
    totalTokens?: number
  }
}

/** Launch parameters of the front process. */
export interface AcpProcessOptions {
  argv: readonly string[]
  cwd: string
  env?: Readonly<NodeJS.ProcessEnv>
  spawn: AcpSpawner
  clientName: string
  clientVersion: string
  /** Scrubs secrets (such as the account API key) out of diagnostic text before it reaches an error or log. */
  redactSecrets?: (message: string) => string
  log?: (message: string) => void
}

/** One running `devin acp` front with its initialized link. */
export class AcpProcess {
  private readonly listeners = new Map<string, AcpSessionListener>()
  private child: AcpChild | undefined
  private childExit: Promise<void> = Promise.resolve()
  private peer: JsonRpcPeer | undefined
  private exitError: Error | undefined
  /** Agent `initialize` result. */
  initializeResult: Record<string, unknown> | undefined
  private readonly exitListeners = new Set<(error: Error) => void>()
  private readonly options: AcpProcessOptions

  /** @param options - launch parameters. */
  constructor(options: AcpProcessOptions) {
    this.options = options
  }

  /** Whether the process is running with an initialized link. */
  get alive(): boolean {
    return this.peer !== undefined && !this.peer.isClosed && this.exitError === undefined
  }

  /** Resolves when the underlying OS child process exits. */
  get exited(): Promise<void> {
    return this.childExit
  }

  /**
   * The agent's advertised authentication methods, from the `initialize`
   * result (`authMethods[].id`).
   */
  get authMethods(): string[] {
    const raw = (this.initializeResult?.['authMethods'] ?? []) as { id?: string }[]
    return Array.isArray(raw) ? raw.map(entry => entry?.id).filter((id): id is string => typeof id === 'string') : []
  }

  /**
   * Observe process exit or link closure.
   * @param listener - receives the cause.
   * @returns a disposer.
   */
  onExit(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  /**
   * Spawn the process and complete the ACP `initialize` handshake.
   * @param timeoutMs - handshake deadline.
   */
  async start(timeoutMs: number): Promise<void> {
    const child = this.options.spawn(this.options.argv, this.options.cwd, this.options.env)
    this.child = child
    this.childExit = child.exited.then(() => undefined, () => undefined)
    const peer = new JsonRpcPeer(child.stdout, child.stdin, {
      onRequest: (method, params) => this.onRequest(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
      onClose: (error) => this.fail(error),
      onProtocolError: (detail) => this.options.log?.(`acp: dropped frame: ${detail}`),
    })
    this.peer = peer
    void child.exited.then(({ code, signal }) => {
      const rawTail = child.stderrTail().trim().split('\n').slice(-5).join(' | ')
      const tail = this.options.redactSecrets?.(rawTail) ?? rawTail
      const error = new Error(`devin acp exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`)
      peer.close(error)
      this.fail(error)
    })
    this.initializeResult = await peer.request<Record<string, unknown>>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: this.options.clientName, version: this.options.clientVersion },
    }, { timeoutMs })
  }

  /**
   * Authenticate this connection with an account key, the way the official
   * Devin Desktop host does (`windsurf-api-key` with `_meta.api_key`). The CLI
   * validates the key on the spot and keeps it for this process only.
   * @param apiKey - account API key.
   * @param apiServerUrl - API server the key belongs to, when known.
   * @param timeoutMs - deadline.
   */
  async authenticate(apiKey: string, apiServerUrl: string | undefined, timeoutMs: number): Promise<void> {
    await this.link().request('authenticate', {
      methodId: 'windsurf-api-key',
      _meta: { api_key: apiKey, ...apiServerUrl !== undefined ? { api_server_url: apiServerUrl } : {} },
    }, { timeoutMs })
  }

  /**
   * Terminate the process and resolve once the child exits (bounded by `graceMs`).
   * @param graceMs - maximum wait for child exit confirmation.
   * @returns resolves once child exit is observed or `graceMs` elapses.
   */
  stop(graceMs = 6_000): Promise<void> {
    const reason = new Error('ACP process stopped')
    this.peer?.close(reason)
    this.fail(reason)
    this.child?.terminate()
    if (this.child === undefined) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, graceMs)
      timer.unref?.()
      void this.childExit.finally(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  /**
   * Create one ACP session.
   * @param params - `session/new` parameters.
   * @param listener - observer bound to the new session id.
   * @param timeoutMs - setup deadline.
   * @returns the session result.
   */
  async newSession(params: Record<string, unknown>, listener: AcpSessionListener, timeoutMs: number): Promise<AcpNewSessionResult> {
    const result = await this.link().request<AcpNewSessionResult>('session/new', params, { timeoutMs })
    this.listeners.set(result.sessionId, listener)
    return result
  }

  /**
   * Resume an existing durable ACP session with fresh parameters.
   * @param params - `session/load` parameters (`sessionId`, `cwd`, `mcpServers`, `_meta`).
   * @param listener - observer bound to the loaded session id.
   * @param timeoutMs - load deadline.
   * @returns the loaded session result.
   */
  async loadSession(params: Record<string, unknown>, listener: AcpSessionListener, timeoutMs: number): Promise<AcpNewSessionResult> {
    const result = await this.link().request<AcpNewSessionResult>('session/load', params, { timeoutMs })
    const sessionId = typeof result?.sessionId === 'string' && result.sessionId.length > 0
      ? result.sessionId
      : String(params['sessionId'] ?? '')
    this.listeners.set(sessionId, listener)
    return { ...result, sessionId }
  }

  /**
   * Select one configuration option value.
   * @param sessionId - ACP session.
   * @param configId - option id (`model`, `mode`).
   * @param value - option value.
   * @returns the complete resulting option list.
   */
  async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpConfigOption[]> {
    const result = await this.link().request<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', { sessionId, configId, value }, { timeoutMs: 60_000 })
    return result?.configOptions ?? []
  }

  /**
   * Send one prompt; resolves when the agent ends the turn.
   * @param sessionId - ACP session.
   * @param prompt - prompt content blocks.
   * @returns the prompt result.
   */
  prompt(sessionId: string, prompt: readonly unknown[]): Promise<AcpPromptResult> {
    return this.link().request<AcpPromptResult>('session/prompt', { sessionId, prompt })
  }

  /**
   * Request cancellation of the running turn.
   * @param sessionId - ACP session.
   */
  cancel(sessionId: string): void {
    this.peer?.notify('session/cancel', { sessionId })
  }

  /**
   * Close one session and detach its listener.
   * @param sessionId - ACP session.
   */
  async closeSession(sessionId: string): Promise<void> {
    this.listeners.delete(sessionId)
    if (!this.alive) return
    try {
      await this.link().request('session/close', { sessionId }, { timeoutMs: 15_000 })
    } catch (_closeFailure) {
      // A session that cannot close cleanly is released with its worker on process exit.
    }
  }

  /**
   * Delete a closed session from the agent's session store, so catalog probes
   * never appear in the user's Devin session history.
   * @param sessionId - ACP session.
   */
  async deleteSession(sessionId: string): Promise<void> {
    this.listeners.delete(sessionId)
    if (!this.alive) return
    try {
      await this.link().request('session/delete', { sessionId }, { timeoutMs: 15_000 })
    } catch (_deleteFailure) {
      // An undeletable probe only leaves one empty entry in the session list.
    }
  }

  /**
   * (Re-)bind the observer of one session, replacing the listener a previous
   * turn installed. Incremental prompts reuse a live session; the runtime
   * attaches a fresh listener each turn.
   * @param sessionId - ACP session.
   * @param listener - the new observer.
   */
  attachListener(sessionId: string, listener: AcpSessionListener): void {
    this.listeners.set(sessionId, listener)
  }

  /**
   * Arbitrary request on the link (diagnostics and discovery).
   * @param method - JSON-RPC method.
   * @param params - parameters.
   * @param timeoutMs - deadline.
   * @returns the result.
   */
  request<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    return this.link().request<T>(method, params, { timeoutMs })
  }

  /** Live sessions attached to this process. */
  get sessionIds(): string[] {
    return [...this.listeners.keys()]
  }

  private link(): JsonRpcPeer {
    if (this.peer === undefined || this.peer.isClosed || this.exitError !== undefined) {
      throw new Error(`ACP link unavailable${this.exitError ? `: ${this.exitError.message}` : ''}`)
    }
    return this.peer
  }

  private fail(error: Error): void {
    if (this.exitError !== undefined) return
    this.exitError = error
    for (const listener of this.exitListeners) listener(error)
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return
    const record = params as { sessionId?: string; update?: AcpSessionUpdate }
    if (record.sessionId === undefined || record.update === undefined) return
    this.listeners.get(record.sessionId)?.onUpdate(record.update)
  }

  private onRequest(method: string, params: unknown): unknown {
    if (method === 'session/request_permission') {
      const request = params as AcpPermissionRequest
      const outcome = this.listeners.get(request.sessionId)?.onPermission?.(request)
      return { outcome: outcome ?? { outcome: 'cancelled' } }
    }
    // File-system and elicitation capabilities are not advertised.
    this.options.log?.(`acp: refused agent request ${method}`)
    throw new JsonRpcRemoteError(method, { code: -32601, message: `${method} is not supported by DeepSeek Harness` })
  }
}
