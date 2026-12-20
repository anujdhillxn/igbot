import { chromium } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { PlaywrightBlocker } from "@ghostery/adblocker-playwright";
import Account from "../models/account";
import { AgentStatus, IAgent, IMessage } from "../types/logic";
import { dismissPrompts, handOff, isSecurityCheck, loadSession, saveSession } from "./handoff";
import { installCursor } from "./monitor";
import { cancelAll } from "./review/queue";

chromium.use(StealthPlugin());

// Starting and stopping an account's browser. Everything it does once running
// goes through goalAgent (Claude) or the review queue.

let blockerPromise: Promise<PlaywrightBlocker | null> | null = null;
const getBlocker = () => {
    if (!blockerPromise) {
        blockerPromise = PlaywrightBlocker.fromPrebuiltAdsAndTracking(fetch).catch((e) => {
            console.log("Adblocker unavailable.", e);
            blockerPromise = null;
            return null;
        });
    }
    return blockerPromise;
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
        await agent.browser.close().catch(() => {});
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

    const browser = await chromium.launch({
        // Playwright's bundled Chromium has no H.264/AAC, so reels won't play.
        channel: process.env.BROWSER_CHANNEL || "chrome",
        headless: true, // always: the monitor shows the browser
        // No --disable-gpu: Instagram's post creator needs WebGL after the crop
        // step ("Something went wrong" otherwise). Headless falls back to SwiftShader.
        args: [
            "--disable-dev-shm-usage",
            "--disable-setuid-sandbox",
            "--no-first-run",
            "--no-sandbox",
            "--deterministic-fetch",
            "--disable-features=IsolateOrigins",
            "--disable-site-isolation-trials",
            `--window-size=${width},${height}`,
        ],
    });
    const context = await browser.newContext({
        viewport: { width, height },
        storageState: loadSession(username),
    });
    const page = await context.newPage();
    const blocker = await getBlocker();
    if (blocker) await blocker.enableBlockingInPage(page).catch((e) => console.log("Adblocker unavailable.", e));
    const agent: IAgent = { browser, context, page, status: AgentStatus.STARTING };
    agents[username] = agent;

    const onCrash = (why: string) => {
        if (agents[username] !== agent || agent.status === AgentStatus.ERROR) return;
        console.error(`[agent] @${username} ${why}; marking ERROR`);
        agent.status = AgentStatus.ERROR;
        cancelAll(username);
        browser.close().catch(() => {});
    };
    browser.on("disconnected", () => onCrash("browser disconnected"));
    page.on("crash", () => onCrash("page crashed"));
    page.on("close", () => onCrash("page closed"));

    try {
        await installCursor(page);
        await page.goto("https://instagram.com");
        // Instagram has used both name=username/password and name=email/pass.
        const userInput = page.locator("input[name=username], input[name=email]").first();
        const passInput = page.locator("input[name=password], input[name=pass]").first();
        const needsLogin = await userInput
            .waitFor({ timeout: 10000 })
            .then(() => true)
            .catch(() => false);
        if (needsLogin) {
            await userInput.pressSequentially(username, { delay: 80 });
            await passInput.pressSequentially(account.password, { delay: 80 });
            await passInput.press("Enter");
        }
        // Instagram may redirect to a security check a few seconds after the
        // login, so wait until it's clearly logged in or clearly being checked.
        const loggedIn = page
            .locator('svg[aria-label="Home"], svg[aria-label="New post"], a[href="/direct/inbox/"], a[href*="/accounts/onetap"]')
            .first();
        for (let i = 0; i < 45; i++) {
            if (isSecurityCheck(page.url()) || page.url().includes("/accounts/onetap")) break;
            if (await loggedIn.isVisible().catch(() => false)) {
                await page.waitForTimeout(2000); // give a late redirect a moment
                break;
            }
            await page.waitForTimeout(1000);
        }
        if (isSecurityCheck(page.url())) {
            // Leave the browser open; a person finishes the check, then it carries on.
            const where = handOff(agents, username, "Instagram is showing a security check.");
            return { code: 2, message: `Agent ${username} is waiting for you: Instagram is showing a security check. ${where}` };
        }
        if (page.url().includes("/accounts/login") || (await userInput.isVisible().catch(() => false)))
            throw new Error("Still on the login page; wrong password?");
        await dismissPrompts(agent);
        await saveSession(agent, username);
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
