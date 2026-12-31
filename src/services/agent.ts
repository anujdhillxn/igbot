import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ChildProcess, spawn } from "child_process";
import { chromium, Page } from "patchright";
import Account from "../models/account";
import { AgentStatus, IAgent, IMessage } from "../types/logic";
import { blockedReason, dismissPrompts, handOff, isSecurityCheck } from "./handoff";
import { humanClick, humanScroll, humanType, idleMouseDrift, randomWait } from "./browserTools";
import { cancelAll } from "./review/queue";

// Starting and stopping an account's browser. Everything it does once running
// goes through goalAgent (Claude) or the review queue.

export const PROFILES_DIR = path.resolve("./media/profiles");

const WARMUP_SITES = [
    "https://en.wikipedia.org/wiki/Main_Page",
    "https://news.ycombinator.com/",
    "https://duckduckgo.com/",
    "https://github.com/explore",
    "https://stackoverflow.com/questions",
    "https://www.python.org/",
    "https://developer.mozilla.org/en-US/",
];

// Remove Chromium SingletonLock only if its owning PID on this host is dead (e.g. after SIGKILL/power loss).
const clearStaleProfileLock = (profileDir: string) => {
    const lockPath = path.join(profileDir, "SingletonLock");
    let target: string;
    try {
        target = fs.readlinkSync(lockPath);
    } catch (_e) {
        return;
    }
    const idx = target.lastIndexOf("-");
    if (idx === -1) return;
    const host = target.slice(0, idx);
    const pid = Number(target.slice(idx + 1));
    if (host !== os.hostname() || !Number.isInteger(pid) || pid <= 0) return;
    try {
        process.kill(pid, 0);
        return; // process still alive
    } catch (e: any) {
        if (e?.code !== "ESRCH") return;
    }
    for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
        try { fs.unlinkSync(path.join(profileDir, name)); } catch (_e) {}
    }
    console.warn(`[agent] Removed stale Chromium lock (${target}) in ${profileDir}`);
};

// Verify hardware ANGLE/EGL WebGL initialized (not null, not software SwiftShader/llvmpipe).
// Retries briefly for cold GPU process startup, then fails loudly.
const verifyHardwareWebGL = async (page: Page) => {
    let lastRenderer: string | null = null;
    for (let attempt = 0; attempt < 6; attempt++) {
        lastRenderer = await page.evaluate(() => {
            const c = document.createElement("canvas");
            const gl = c.getContext("webgl2") || c.getContext("webgl");
            const dbg = gl && gl.getExtension("WEBGL_debug_renderer_info");
            return dbg ? (gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) as string | null) : null;
        }).catch(() => null);
        if (lastRenderer && !/swiftshader|llvmpipe/i.test(lastRenderer)) return lastRenderer;
        await randomWait(350, 500);
    }
    throw new Error(
        `Hardware WebGL unavailable (renderer=${JSON.stringify(lastRenderer)}). Check /dev/dri permissions (render/video groups) and ANGLE/EGL.`
    );
};

// Visit 2-3 random ordinary sites on a fresh tab so window.history.length > 1 and
// the persistent profile builds natural browsing history before opening Instagram.
const warmHistory = async (page: Page) => {
    const len = await page.evaluate(() => history.length).catch(() => 1);
    if (len > 2) return;
    const pool = [...WARMUP_SITES].sort(() => Math.random() - 0.5);
    const count = 2 + Math.floor(Math.random() * 2); // 2 or 3 sites
    for (const url of pool.slice(0, count)) {
        try {
            await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12000 });
            await randomWait(1100, 2600);
            if (Math.random() < 0.7) {
                await humanScroll(page, 140 + Math.floor(Math.random() * 280));
                await randomWait(600, 1400);
            } else {
                await idleMouseDrift(page);
            }
        } catch (_e) {
            // Skip a slow/unreachable warmup site without blocking login.
        }
    }
};

const startingPromises = new Map<string, Promise<IMessage>>();
const manualAccounts = new Set<string>();
export const isManual = (username: string): boolean => manualAccounts.has(username);
export const setManual = (username: string, on: boolean): boolean => {
    if (on) manualAccounts.add(username);
    else manualAccounts.delete(username);
    return on;
};
export const agentStatusOf = (agents: Record<string, IAgent>, username: string): string =>
    agents[username]?.status || (startingPromises.has(username) ? AgentStatus.STARTING : "STOPPED");

export const stopAgent = async (
    agents: Record<string, IAgent>,
    username: string
): Promise<IMessage> => {
    const agent = agents[username];
    manualAccounts.delete(username);
    cancelAll(username); // queued work never runs on a stopped account
    if (agent) {
        delete agents[username];
        await agent.context.close().catch(() => {});
    }
    return { code: 0, message: `Stopped agent ${username}` };
};

export const startAgent = (
    agents: Record<string, IAgent>,
    username: string,
    width: number,
    height: number
): Promise<IMessage> => {
    const pending = startingPromises.get(username);
    if (pending) return pending;
    const job = startAgentInner(agents, username, width, height).finally(() => {
        if (startingPromises.get(username) === job) startingPromises.delete(username);
    });
    startingPromises.set(username, job);
    return job;
};

let xvfbPromise: Promise<string> | null = null;
let xvfbProc: ChildProcess | null = null;

// Start a single private Xvfb display so Chrome runs headed (no HeadlessChrome UA/quirks)
// without opening windows on the user's desktop. Fails loudly if Xvfb cannot start.
const ensureXvfb = (): Promise<string> => {
    if (xvfbPromise) return xvfbPromise;
    xvfbPromise = new Promise<string>((resolve, reject) => {
        const proc = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1920x1080x24", "-nolisten", "tcp"], {
            stdio: ["ignore", "pipe", "pipe"],
        });
        let settled = false;
        let out = "";
        let err = "";
        const fail = (reason: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            xvfbPromise = null;
            try { proc.kill(); } catch (_e) {}
            const detail = err.trim();
            reject(new Error(`Failed to start Xvfb: ${reason}${detail ? ` (${detail})` : ""}`));
        };
        const timer = setTimeout(() => fail("timed out waiting for display"), 4000);
        proc.stderr?.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
        proc.stdout?.on("data", (chunk: Buffer) => {
            out += chunk.toString("utf8");
            const m = out.match(/^(\d+)\s*$/m);
            if (m && !settled) {
                settled = true;
                clearTimeout(timer);
                xvfbProc = proc;
                proc.once("exit", () => { if (xvfbProc === proc) { xvfbProc = null; xvfbPromise = null; } });
                resolve(`:${m[1]}`);
            }
        });
        proc.once("error", (e) => fail(e.message));
        proc.once("exit", (code, sig) => fail(`exited prematurely (${sig ?? code})`));
    });
    return xvfbPromise;
};
process.once("exit", () => { try { xvfbProc?.kill(); } catch (_e) {} });

const startAgentInner = async (
    agents: Record<string, IAgent>,
    username: string,
    width: number,
    height: number
): Promise<IMessage> => {
    const account = await Account.findOne({ username }).lean();
    if (!account) return { code: 1, message: "Account not found." };
    if (agents[username]) {
        if (agents[username].status !== AgentStatus.ERROR)
            return { code: 0, message: "Agent running already." };
        await stopAgent(agents, username); // restart a failed one cleanly
    }

    const xvfbDisplay = await ensureXvfb();
    const profileDir = path.join(PROFILES_DIR, username);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    clearStaleProfileLock(profileDir);

    const context = await chromium.launchPersistentContext(profileDir, {
        // Playwright's bundled Chromium has no H.264/AAC, so reels won't play.
        channel: process.env.BROWSER_CHANNEL || "chrome",
        headless: false,
        // Let the real X11 window control viewport so screen > outer > inner stays consistent.
        viewport: null,
        env: { ...process.env, DISPLAY: xvfbDisplay },
        // Hardware ANGLE/EGL WebGL over DRI so WebGL works under Xvfb without SwiftShader.
        args: [
            "--no-first-run",
            `--window-size=${width},${height}`,
            "--use-gl=angle",
            "--use-angle=gl-egl",
            "--ignore-gpu-blocklist",
        ],
    });
    const browser = context.browser();

    const page = context.pages()[0] || (await context.newPage());
    const agent: IAgent = { browser, context, page, status: AgentStatus.STARTING };
    agents[username] = agent;

    const onCrash = (why: string) => {
        if (agents[username] !== agent || agent.status === AgentStatus.ERROR) return;
        console.error(`[agent] @${username} ${why}; marking ERROR`);
        agent.status = AgentStatus.ERROR;
        cancelAll(username);
        context.close().catch(() => {});
    };
    browser?.on("disconnected", () => onCrash("browser disconnected"));
    context.on("close", () => onCrash("context closed"));
    page.on("crash", () => onCrash("page crashed"));
    page.on("close", () => onCrash("page closed"));

    try {
        await warmHistory(page);
        await verifyHardwareWebGL(page);
        await page.goto("https://www.instagram.com/", { waitUntil: "domcontentloaded" });
        // Instagram has used both name=username/password and name=email/pass.
        // Avoid locator.first().waitFor() in patchright (throws "Can't query n-th element" before mount).
        const userSel = "input[name=username], input[name=email]";
        const passSel = "input[name=password], input[name=pass]";
        const userHandle = await page
            .waitForSelector(userSel, { state: "visible", timeout: 10000 })
            .catch(() => null);
        const needsLogin = Boolean(userHandle);
        if (userHandle) {
            try {
                await humanClick(page, userHandle);
                await humanType(page, username, { typos: false });
            } finally {
                await userHandle.dispose().catch(() => {});
            }
            const passHandle = await page.waitForSelector(passSel, { state: "visible", timeout: 5000 });
            try {
                await humanClick(page, passHandle);
                await humanType(page, account.password, { typos: false });
                await passHandle.press("Enter", { delay: 35 + Math.random() * 65 });
            } finally {
                await passHandle.dispose().catch(() => {});
            }
        }
        // Instagram may redirect to a security check a few seconds after the
        // login, so wait until it's clearly logged in or clearly being checked.
        const loggedInSel =
            'svg[aria-label="Home"], svg[aria-label="New post"], a[href="/direct/inbox/"], a[href*="/accounts/onetap"]';
        for (let i = 0; i < 45; i++) {
            if (isSecurityCheck(page.url()) || page.url().includes("/accounts/onetap")) break;
            const found = await page.$(loggedInSel).catch(() => null);
            if (found) {
                const visible = await found.isVisible().catch(() => false);
                await found.dispose().catch(() => {});
                if (visible) {
                    await page.waitForTimeout(2000); // give a late redirect a moment
                    break;
                }
            }
            await page.waitForTimeout(1000);
        }
        const blocked = await blockedReason(agent);
        if (blocked) {
            // Leave the browser open; a person logs in or finishes the check, then it carries on.
            const where = handOff(agents, username, blocked);
            return { code: 2, message: `Agent ${username} is waiting for you: ${blocked} ${where}` };
        }
        await dismissPrompts(agent);
        agent.status = AgentStatus.IDLE;
        return { code: 0, message: needsLogin ? "Agent started." : "Agent started with its saved session." };
    } catch (e) {
        console.log(e);
        if (agents[username] === agent) await stopAgent(agents, username);
        return { code: 1, message: "Error while starting agent." };
    }
};

export const startAllAgents = async (
    agents: Record<string, IAgent>,
    width = 1280,
    height = 900
): Promise<void> => {
    const accounts = await Account.find({}, { username: 1 }).lean();
    if (!accounts.length) return;
    console.log(`[agent] Auto-starting ${accounts.length} account(s): ${accounts.map((a) => a.username).join(", ")}`);
    for (const { username } of accounts) {
        if (agents[username] && agents[username].status !== AgentStatus.ERROR) continue;
        try {
            const res = await startAgent(agents, username, width, height);
            console.log(`[agent] @${username}: ${res.message}`);
        } catch (e: any) {
            console.error(`[agent] @${username} failed to start:`, e?.message || e);
        }
    }
};
