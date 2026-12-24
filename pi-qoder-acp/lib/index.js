/**
 * Pi Coding Agent extension entry point for Qoder Intl ACP (`pi-qoder-acp`).
 * @module pi-qoder-acp
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfigFile, getPluginHomeDir } from "./config.js";
import { createQoderCheckinService, registerQoderExtension, resolveInlineImage } from "./pi-bridge.js";
import { reapOrphanQoderProcesses } from "./preflight.js";
import { QoderRuntime } from "./runtime.js";
import { createNodeAcpSpawner, createNodeCommandRunner } from "./subprocess.js";
export { QoderCheckinService } from "./checkin.js";
export { QoderRuntime } from "./runtime.js";
export { FALLBACK_MODELS } from "./catalog.js";
export const name = 'pi-qoder-acp';
/** Check-in timer cadence; the service schedule decides whether a tick runs. */
const CHECKIN_TICK_MS = 60_000;
/** First tick after load, so a missed slot (sleep, restart) catches up promptly. */
const CHECKIN_BOOT_DELAY_MS = 15_000;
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
    const checkin = createQoderCheckinService(runtime, configState);
    let checkinDisposed = false;
    const tickCheckin = () => {
        if (checkinDisposed)
            return;
        void checkin.tick().catch(() => {
            if (!checkinDisposed)
                warn('pi-qoder-acp: daily check-in tick failed');
        });
    };
    const bootCheckinTimer = setTimeout(tickCheckin, CHECKIN_BOOT_DELAY_MS);
    const checkinTimer = setInterval(tickCheckin, CHECKIN_TICK_MS);
    bootCheckinTimer.unref?.();
    checkinTimer.unref?.();
    let checkinDisposePromise;
    const disposeCheckin = () => {
        checkinDisposed = true;
        clearTimeout(bootCheckinTimer);
        clearInterval(checkinTimer);
        checkinDisposePromise ??= checkin.dispose();
        return checkinDisposePromise;
    };
    const bridge = registerQoderExtension(pi, runtime, configState, {
        checkin: { service: checkin, stateDir: runtime.status().configDir, dispose: disposeCheckin },
    });
    refreshProviderFn = bridge.refreshProvider;
    isSubagentFn = bridge.isSubagentSession;
    if (effectiveConfig.warmup) {
        void runtime.warmupOnBoot().catch((error) => {
            warn(`pi-qoder-acp: startup warmup failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
}
