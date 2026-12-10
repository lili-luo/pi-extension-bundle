/**
 * Sign in to Baidu AI Cloud in a temporary Chrome window and keep the session
 * cookies this plugin needs. DuMate has no CLI OAuth endpoint, and the session
 * cookie is HttpOnly, so a localhost redirect cannot see it.
 * @module pi-dumate/browser-login
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCookieHeader, fetchAccountLabel, fetchGatewayToken, invalidateGatewayToken } from "./auth.js";
import { baiduSessionCookies, getDumateSessionPath, hasSessionHint, writeSavedSession, } from "./config.js";
/** Page opened for the Baidu account login. A fresh profile is redirected to the login form. */
export const LOGIN_URL = 'https://console.bce.baidu.com/';
const BROWSER_CANDIDATES = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/microsoft-edge',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
];
function windowsBrowserCandidates() {
    const localAppData = process.env.LOCALAPPDATA?.trim() || 'C:\\Users\\Default\\AppData\\Local';
    const programFiles = process.env.PROGRAMFILES?.trim() || 'C:\\Program Files';
    const programFilesX86 = process.env['PROGRAMFILES(X86)']?.trim() || 'C:\\Program Files (x86)';
    return [
        join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
}
let current;
/** Stop a login that is still waiting for the user. */
export function abortBrowserLogin() {
    current?.abort();
}
/**
 * Resolve the browser binary used for login.
 * @returns absolute executable path.
 */
export function findBrowser() {
    const override = process.env.DUMATE_BROWSER_PATH?.trim() ?? '';
    const defaultCandidates = process.platform === 'win32' ? windowsBrowserCandidates() : BROWSER_CANDIDATES;
    const candidates = override.length > 0 ? [override] : defaultCandidates;
    for (const candidate of candidates) {
        try {
            if (statSync(candidate).isFile())
                return candidate;
        }
        catch { /* try the next candidate */ }
    }
    if (override.length > 0)
        throw new Error(`DUMATE_BROWSER_PATH 指向的浏览器不存在：${override}`);
    throw new Error('没有找到 Chrome 或 Edge。安装其中之一，或设置 DUMATE_BROWSER_PATH 指向浏览器可执行文件');
}
function delay(ms, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(done, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('百度账号登录已取消'));
        };
        function done() {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
function browserPort(dir, stderr) {
    try {
        const raw = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8');
        const nl = raw.indexOf('\n');
        const firstLine = (nl >= 0 ? raw.slice(0, nl) : raw).trim();
        if (/^\d{1,5}$/.test(firstLine)) {
            const port = Number(firstLine);
            if (port >= 1 && port <= 65535)
                return port;
        }
    }
    catch { /* DevToolsActivePort may not exist yet */ }
    const match = /ws:\/\/127\.0\.0\.1:(\d{1,5})(?:\/|\s)/.exec(stderr);
    if (match?.[1] !== undefined) {
        const port = Number(match[1]);
        if (port >= 1 && port <= 65535)
            return port;
    }
    return undefined;
}
function payloadText(data) {
    if (typeof data === 'string')
        return data;
    if (data instanceof Uint8Array)
        return Buffer.from(data).toString('utf8');
    return '';
}
class CdpClient {
    next = 1;
    pending = new Map();
    socket;
    constructor(url) {
        this.socket = new WebSocket(url);
        this.socket.addEventListener('message', (event) => {
            const text = payloadText(event.data);
            if (text.length === 0)
                return;
            let message;
            try {
                message = JSON.parse(text);
            }
            catch {
                return;
            }
            if (message.id === undefined)
                return;
            const waiter = this.pending.get(message.id);
            if (waiter === undefined)
                return;
            this.pending.delete(message.id);
            if (message.error !== undefined)
                waiter.reject(new Error(message.error.message ?? 'Chrome 调试调用失败'));
            else
                waiter.resolve(message.result);
        });
    }
    /** Wait until the socket is open. */
    open() {
        return new Promise((resolve, reject) => {
            this.socket.addEventListener('open', () => resolve(), { once: true });
            this.socket.addEventListener('error', () => reject(new Error('连接 Chrome 调试端口失败')), { once: true });
        });
    }
    /**
     * Call one CDP method.
     * @param method - CDP method name.
     * @param params - method params.
     * @returns the result payload.
     */
    call(method, params = {}) {
        const id = this.next;
        this.next += 1;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Chrome 调试调用超时：${method}`));
            }, 5_000);
            this.pending.set(id, {
                resolve: (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            this.socket.send(JSON.stringify({ id, method, params }));
        });
    }
    /** Close the socket. */
    close() {
        this.socket.close();
    }
}
async function waitForBrowserSocket(port, signal) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
        if (signal.aborted)
            throw new Error('百度账号登录已取消');
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json/version`);
            const version = await response.json();
            if (typeof version.webSocketDebuggerUrl === 'string' && version.webSocketDebuggerUrl.length > 0) {
                return version.webSocketDebuggerUrl;
            }
        }
        catch { /* Chrome is still starting */ }
        await delay(200, signal);
    }
    throw new Error('Chrome 没有打开登录页');
}
async function readCookies(browser) {
    for (const method of ['Network.getAllCookies', 'Storage.getCookies']) {
        try {
            const result = await browser.call(method);
            if (Array.isArray(result.cookies))
                return result.cookies;
        }
        catch { /* this Chrome build may expose only one of the two methods */ }
    }
    return [];
}
function cookieNames(cookies) {
    return [...new Set(cookies.map(cookie => cookie.name))].sort().join(', ');
}
function stopBrowser(child) {
    if (child.pid === undefined || child.killed)
        return;
    try {
        if (process.platform !== 'win32') {
            process.kill(-child.pid, 'SIGTERM');
        }
        else {
            child.kill('SIGTERM');
        }
    }
    catch {
        child.kill('SIGTERM');
    }
}
/**
 * Open a temporary Chrome window on the Baidu login page and wait until the
 * account can exchange a DuMate gateway token.
 * @param options - timeout, cancellation, and where to store the session.
 * @returns a display name. The cookie is written under the Pi DuMate home.
 */
export async function loginWithBrowser(options = {}) {
    if (current !== undefined && !current.signal.aborted) {
        throw new Error('百度账号登录窗口已经打开，请先在那个窗口里完成登录');
    }
    const timeoutMs = options.timeoutMs ?? 600_000;
    const controller = new AbortController();
    const onOuter = () => controller.abort();
    options.signal?.addEventListener('abort', onOuter, { once: true });
    current = controller;
    const profile = mkdtempSync(join(tmpdir(), 'pi-dumate-login-'));
    let stderr = '';
    let child;
    let browser;
    try {
        const binary = findBrowser();
        child = spawn(binary, [
            `--user-data-dir=${profile}`,
            '--remote-debugging-port=0',
            '--remote-debugging-address=127.0.0.1',
            '--remote-allow-origins=*',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-sync',
            '--disable-extensions',
            '--new-window',
            LOGIN_URL,
        ], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk) => { stderr += chunk; });
        child.unref();
        const started = Date.now();
        let port;
        while (port === undefined) {
            if (controller.signal.aborted)
                throw new Error('百度账号登录已取消');
            if (Date.now() - started > 20_000)
                throw new Error('Chrome 调试端口没有起来');
            port = browserPort(profile, stderr);
            if (port === undefined)
                await delay(100, controller.signal);
        }
        browser = new CdpClient(await waitForBrowserSocket(port, controller.signal));
        await browser.open();
        options.onProgress?.('Chrome 已打开百度智能云登录页。请在这个窗口里完成登录；也可以改用 /dumate cookie 粘贴 Cookie');
        const deadline = Date.now() + timeoutMs;
        let seenNames = '';
        let lastAttempt = 0;
        while (Date.now() < deadline) {
            if (controller.signal.aborted)
                throw new Error('百度账号登录已取消');
            const picked = baiduSessionCookies(await readCookies(browser));
            const names = cookieNames(picked);
            if (names !== seenNames) {
                seenNames = names;
                options.onProgress?.(names.length > 0
                    ? `已看到百度 Cookie：${names}`
                    : '登录窗口里还没有百度 Cookie');
            }
            const ready = hasSessionHint(picked) && Date.now() - lastAttempt >= 15_000;
            if (ready) {
                lastAttempt = Date.now();
                const header = buildCookieHeader(picked, 'console.bce.baidu.com')
                    || buildCookieHeader(picked);
                try {
                    await fetchGatewayToken({ manualCookie: header, force: true });
                    if (controller.signal.aborted)
                        throw new Error('百度账号登录已取消');
                    const accountName = await fetchAccountLabel({ manualCookie: header });
                    if (controller.signal.aborted)
                        throw new Error('百度账号登录已取消');
                    writeSavedSession(header, accountName, options.sessionPath ?? getDumateSessionPath());
                    invalidateGatewayToken();
                    return {
                        ok: true,
                        accountName,
                        message: `已登录百度账号「${accountName}」。会话已保存，可用 /dumate status 查看；需要更换登录态时使用 /dumate cookie`,
                    };
                }
                catch (err) {
                    if (controller.signal.aborted)
                        throw err instanceof Error ? err : new Error('百度账号登录已取消');
                    options.onProgress?.('会话 Cookie 已经出现，网关还没接受。请在窗口里完成登录，或改用 /dumate cookie');
                }
            }
            await delay(2_000, controller.signal);
        }
        const detail = seenNames.length > 0 ? `已看到：${seenNames}` : '还没有看到百度 Cookie';
        throw new Error(`等待百度账号登录超时（${detail}）。请在弹出的 Chrome 窗口里完成登录后重试，或使用 /dumate cookie 粘贴 Cookie`);
    }
    finally {
        options.signal?.removeEventListener('abort', onOuter);
        browser?.close();
        if (child !== undefined)
            stopBrowser(child);
        await new Promise(resolve => { setTimeout(resolve, 300); });
        rmSync(profile, { recursive: true, force: true });
        if (current === controller)
            current = undefined;
    }
}
