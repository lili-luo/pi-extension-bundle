/**
 * Pi Coding Agent extension entry point for Qoder Intl ACP (`pi-qoder-acp`).
 * @module pi-qoder-acp
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfigFile, getPluginHomeDir } from "./config.js";
import { registerQoderExtension, resolveInlineImage } from "./pi-bridge.js";
import { reapOrphanQoderProcesses } from "./preflight.js";
import { QoderRuntime } from "./runtime.js";
import { createNodeAcpSpawner, createNodeCommandRunner } from "./subprocess.js";
export { QoderRuntime } from "./runtime.js";
export { FALLBACK_MODELS } from "./catalog.js";
export const name = 'pi-qoder-acp';
function appendLog(logPath, level, message) {
    try {
        mkdirSync(dirname(logPath), { recursive: true });
        appendFileSync(logPath, `${new Date().toISOString()} [${level}] ${message}\n`);
    }
    catch {
        // Logging must never disrupt Pi's TUI or print mode.
    }
}
/** Pi `ExtensionFactory` registering Qoder Intl provider and `/qoder` command. */
export default function (pi) {
    const loaded = loadConfigFile();
    const effectiveConfig = loaded.config;
    const logPath = join(getPluginHomeDir(), 'extension.log');
    const info = (message) => appendLog(logPath, 'INFO', message);
    const warn = (message) => appendLog(logPath, 'WARN', message);
    if (loaded.warning !== undefined)
        warn(loaded.warning);
    try {
        const reaped = reapOrphanQoderProcesses();
        if (reaped > 0)
            info(`pi-qoder-acp: reaped ${reaped} orphan Qoder ACP process(es)`);
    }
    catch {
        // Process reaping is best-effort only.
    }
    const configState = {
        config: effectiveConfig,
        configPath: loaded.path,
    };
    let refreshProviderFn;
    let isSubagentFn;
    const runtime = new QoderRuntime({
        config: effectiveConfig,
        spawnAcp: createNodeAcpSpawner(effectiveConfig.site, effectiveConfig.extraEnv),
        runCommand: createNodeCommandRunner(effectiveConfig.site, effectiveConfig.extraEnv),
        readImage: resolveInlineImage,
        canReadImages: () => true,
        log: { info, warn },
        onModelsChanged: () => {
            refreshProviderFn?.();
        },
        isSubagentSession: sessionId => isSubagentFn?.(sessionId) ?? false,
    });
    const bridge = registerQoderExtension(pi, runtime, configState);
    refreshProviderFn = bridge.refreshProvider;
    isSubagentFn = bridge.isSubagentSession;
    if (effectiveConfig.warmup) {
        void runtime.warmupOnBoot().catch((error) => {
            warn(`pi-qoder-acp: startup warmup failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
}
