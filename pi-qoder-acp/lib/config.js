/**
 * Pure TypeScript configuration and JSON persistence for `pi-qoder-acp`.
 * No Cordis or Schemastery dependencies. `importFromDshConfig` is only invoked
 * when the user explicitly runs `/qoder accounts import-dsh`.
 * @module pi-qoder-acp/config
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { normalizeCheckinConfig } from "./checkin.js";
import { SITES } from "./site.js";
/** Reasoning effort ids Pi exposes for Qoder; raw Qoder values map onto them. */
export const EFFORTS = ['low', 'medium', 'high', 'max'];
/** MCP attachment mode for the loopback tool bridge. */
export const MCP_TRANSPORTS = ['auto', 'http', 'stdio'];
/** Proxy environment variable names managed by `envWithProxy`. */
export const PROXY_ENV_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1';
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Directory of Pi Coding Agent state (`$PI_CODING_AGENT_DIR` or `~/.pi/agent`). */
export function getPiAgentDir() {
    const override = process.env.PI_CODING_AGENT_DIR?.trim();
    return override && override.length > 0 ? override : join(homedir(), '.pi', 'agent');
}
/** Path to the persisted JSON config file. */
export function getConfigPath() {
    const override = process.env.PI_QODER_ACP_CONFIG?.trim();
    return override && override.length > 0 ? override : join(getPiAgentDir(), 'qoder-acp.json');
}
/** Plugin-owned home directory for workspaces, pool accounts, and caches. */
export function getPluginHomeDir() {
    const override = process.env.PI_QODER_ACP_HOME?.trim();
    return override && override.length > 0 ? override : join(getPiAgentDir(), 'qoder-acp');
}
/** Fresh default configuration (Qoder International). */
export function defaultConfig() {
    return {
        site: 'intl',
        provider: 'qoder-intl',
        displayName: 'Qoder Intl',
        command: '',
        configDir: '',
        extraEnv: {},
        contextWindow: 0,
        defaultEffort: 'high',
        mcpTransport: 'auto',
        maxLiveSessions: 8,
        maxConcurrentRequests: 8,
        maxConcurrentPerAccount: 2,
        maxIdleMs: 15 * 60_000,
        queueNoticeMs: 45_000,
        idleSessionTtlMs: 8 * 60_000,
        subagentSessionTtlMs: 45_000,
        parkSettleMs: 250,
        warmup: true,
        hiddenModels: [],
        visibleModels: [],
        accounts: [],
        useSystemAccount: true,
        systemProfile: { env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        rotateOnRateLimit: false,
        showCreditMultiplier: true,
        checkin: { enabled: false, time: '10:05' },
    };
}
/**
 * Read the current value of one plain value or legacy `{ get(): T }` wrapper.
 * @param value - plain value or getter-backed wrapper.
 * @returns the current value.
 */
export function current(value) {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        return value.get();
    }
    return value;
}
/** Narrow an arbitrary string to a supported effort id. */
export function asEffort(value) {
    return EFFORTS.includes(value ?? '') ? value : undefined;
}
/** Narrow an arbitrary string to a supported MCP transport mode. */
export function asMcpTransport(value) {
    return MCP_TRANSPORTS.includes(value ?? '') ? value : undefined;
}
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function intInRange(value, min, max, fallback) {
    const num = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
    if (!Number.isFinite(num))
        return fallback;
    const rounded = Math.round(num);
    return rounded >= min && rounded <= max ? rounded : fallback;
}
function booleanValue(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}
function stringValue(value, fallback) {
    return typeof value === 'string' ? value : fallback;
}
function nonEmptyString(value, fallback) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}
function stringArray(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim().length > 0).map(s => s.trim()) : [];
}
function stringRecord(value) {
    if (!isRecord(value))
        return {};
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
        if (typeof entry === 'string')
            out[key] = entry;
    }
    return out;
}
function parseAccountEntry(raw) {
    if (!isRecord(raw))
        return undefined;
    return {
        id: stringValue(raw.id, ''),
        displayName: stringValue(raw.displayName, ''),
        home: stringValue(raw.home, ''),
        enabled: booleanValue(raw.enabled, true),
        env: stringRecord(raw.env),
        contextWindow: intInRange(raw.contextWindow, 0, 1_048_576, 0),
        visibleModels: stringArray(raw.visibleModels),
        priority: intInRange(raw.priority, 1, 999, 1),
        weight: intInRange(raw.weight, 1, 100, 1),
    };
}
/**
 * Validate and normalize an arbitrary parsed JSON value into {@link Config}.
 * Out-of-range numbers fall back to defaults rather than throwing on startup.
 */
export function validateConfig(raw) {
    const base = defaultConfig();
    const rec = isRecord(raw) ? raw : {};
    const accounts = Array.isArray(rec.accounts)
        ? rec.accounts.map(parseAccountEntry).filter((entry) => entry !== undefined)
        : base.accounts;
    const siteRaw = typeof rec.site === 'string' && SITES.includes(rec.site) ? rec.site : base.site;
    const profileRaw = isRecord(rec.systemProfile) ? rec.systemProfile : {};
    return {
        site: siteRaw,
        provider: nonEmptyString(rec.provider, siteRaw === 'cn' ? 'qoder' : base.provider),
        displayName: nonEmptyString(rec.displayName, siteRaw === 'cn' ? 'Qoder' : base.displayName),
        command: stringValue(rec.command, base.command),
        configDir: stringValue(rec.configDir, base.configDir),
        extraEnv: stringRecord(rec.extraEnv),
        contextWindow: intInRange(rec.contextWindow, 0, 1_048_576, base.contextWindow),
        defaultEffort: asEffort(typeof rec.defaultEffort === 'string' ? rec.defaultEffort : undefined) ?? base.defaultEffort,
        mcpTransport: asMcpTransport(typeof rec.mcpTransport === 'string' ? rec.mcpTransport : undefined) ?? base.mcpTransport,
        maxLiveSessions: intInRange(rec.maxLiveSessions, 1, 64, base.maxLiveSessions),
        maxConcurrentRequests: intInRange(rec.maxConcurrentRequests, 1, 256, base.maxConcurrentRequests),
        maxConcurrentPerAccount: intInRange(rec.maxConcurrentPerAccount, 0, 16, base.maxConcurrentPerAccount),
        maxIdleMs: intInRange(rec.maxIdleMs, 1_000, Number.MAX_SAFE_INTEGER, base.maxIdleMs),
        queueNoticeMs: intInRange(rec.queueNoticeMs, 1_000, Number.MAX_SAFE_INTEGER, base.queueNoticeMs),
        idleSessionTtlMs: intInRange(rec.idleSessionTtlMs, 10_000, Number.MAX_SAFE_INTEGER, base.idleSessionTtlMs),
        subagentSessionTtlMs: intInRange(rec.subagentSessionTtlMs, 5_000, Number.MAX_SAFE_INTEGER, base.subagentSessionTtlMs),
        parkSettleMs: intInRange(rec.parkSettleMs, 0, 5_000, base.parkSettleMs),
        warmup: booleanValue(rec.warmup, base.warmup),
        hiddenModels: stringArray(rec.hiddenModels),
        visibleModels: stringArray(rec.visibleModels),
        accounts,
        useSystemAccount: booleanValue(rec.useSystemAccount, base.useSystemAccount),
        systemProfile: {
            env: stringRecord(profileRaw.env),
            contextWindow: intInRange(profileRaw.contextWindow, 0, 1_048_576, 0),
            visibleModels: stringArray(profileRaw.visibleModels),
            priority: intInRange(profileRaw.priority, 1, 999, 1),
            weight: intInRange(profileRaw.weight, 1, 100, 1),
        },
        rotateOnRateLimit: booleanValue(rec.rotateOnRateLimit, base.rotateOnRateLimit),
        showCreditMultiplier: booleanValue(rec.showCreditMultiplier, base.showCreditMultiplier),
        checkin: normalizeCheckinConfig(rec.checkin),
    };
}
/** Load config JSON from disk, falling back to defaults on absence or parse error. */
export function loadConfigFile(configPath = getConfigPath()) {
    if (!existsSync(configPath)) {
        return { config: defaultConfig(), path: configPath, existed: false };
    }
    try {
        const raw = JSON.parse(readFileSync(configPath, 'utf8'));
        return { config: validateConfig(raw), path: configPath, existed: true };
    }
    catch (error) {
        return {
            config: defaultConfig(),
            path: configPath,
            existed: true,
            warning: `qoder-acp: failed to read config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}
/** Atomically persist validated config JSON with `0600` permissions. */
export function saveConfigFile(config, configPath = getConfigPath()) {
    const validated = validateConfig(config);
    mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
    try {
        chmodSync(tmpPath, 0o600);
        renameSync(tmpPath, configPath);
    }
    catch (error) {
        try {
            writeFileSync(configPath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
        }
        catch {
            throw error;
        }
    }
}
/** Proxy URL stored in an environment record, or `''`. */
export function proxyUrlFromEnv(env) {
    return env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy || '';
}
/**
 * Validate and normalize one proxy URL. `socks5h://` is explicitly rejected
 * because Qoder CLI throws `Invalid URL protocol` on it. Scheme-less URLs get
 * `http://`.
 */
export function normalizeProxyUrl(raw) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed === 'clear' || trimmed === 'none')
        return '';
    const withScheme = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
    if (/^socks5h:\/\//i.test(withScheme)) {
        throw new Error('Qoder CLI does not support socks5h:// proxies (Invalid URL protocol); please use http:// or https:// proxy URLs instead');
    }
    let parsed;
    try {
        parsed = new URL(withScheme);
    }
    catch {
        throw new Error(`Invalid proxy URL "${raw}": expected http:// or https://`);
    }
    const scheme = parsed.protocol.slice(0, -1).toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
        throw new Error(`Unsupported proxy scheme "${scheme}": use http:// or https://`);
    }
    if (parsed.hostname.length === 0)
        throw new Error('Proxy URL is missing a host');
    return withScheme;
}
/** Return a copy of `env` with proxy keys replaced by `proxyUrl` (`''` clears). */
export function envWithProxy(env, proxyUrl) {
    const next = {};
    for (const [key, value] of Object.entries(env)) {
        if (!PROXY_ENV_NAMES.includes(key))
            next[key] = value;
    }
    const url = normalizeProxyUrl(proxyUrl);
    if (url.length === 0)
        return next;
    return {
        ...next,
        HTTP_PROXY: url,
        HTTPS_PROXY: url,
        ALL_PROXY: url,
        http_proxy: url,
        https_proxy: url,
        all_proxy: url,
        NO_PROXY: LOOPBACK_NO_PROXY,
        no_proxy: LOOPBACK_NO_PROXY,
    };
}
/**
 * Explicitly import non-system sandbox accounts from
 * `~/.dsh/storages/qoder-intl-acp/accounts`. Never called automatically.
 */
export function importFromDshConfig(options = {}) {
    const dshHome = options.dshHome?.trim()
        || (process.env.DSH_HOME?.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh'));
    const accountsDir = join(dshHome, 'storages', 'qoder-intl-acp', 'accounts');
    const existingIds = new Set((options.existing ?? []).map(a => a.id.trim()).filter(Boolean));
    const imported = [];
    const skipped = [];
    const sources = [];
    const seen = new Set();
    if (existsSync(accountsDir)) {
        try {
            for (const entry of readdirSync(accountsDir).sort()) {
                if (entry.startsWith('.') || entry === 'default')
                    continue;
                if (!ACCOUNT_ID_PATTERN.test(entry))
                    continue;
                const dir = join(accountsDir, entry);
                try {
                    if (!statSync(dir).isDirectory())
                        continue;
                }
                catch {
                    continue;
                }
                if (seen.has(entry))
                    continue;
                if (existingIds.has(entry)) {
                    if (!skipped.includes(entry))
                        skipped.push(entry);
                    continue;
                }
                seen.add(entry);
                sources.push(dir);
                imported.push({
                    id: entry,
                    displayName: '',
                    home: dir,
                    enabled: true,
                    env: {},
                    contextWindow: 0,
                    visibleModels: [],
                    priority: 1,
                    weight: 1,
                });
            }
        }
        catch {
            // Unreadable source directory -> empty import result.
        }
    }
    return { imported, skipped, sources };
}
/** Ensure an account home override (when set) is absolute before saving. */
export function isAbsoluteOrEmptyHome(home) {
    return home.trim().length === 0 || isAbsolute(home.trim());
}
