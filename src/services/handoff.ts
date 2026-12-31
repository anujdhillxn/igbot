import { execFile } from "child_process";
import { AgentStatus, IAgent } from "../types/logic";
import { humanClick } from "./browserTools";

// Hands Instagram's security checks (CAPTCHA, 2FA, "was this you?") and logged-out
// accounts to a person, then carries on once they're through.

const CHECK_URL = /recaptcha|challenge|checkpoint|two_factor|auth_platform/;

export const isSecurityCheck = (url: string) => CHECK_URL.test(url);

// Instagram drops the sessionid cookie when it logs an account out. The URL doesn't tell:
// a logged-out home page ("Continue as …") has the same address as the feed.
export const hasSession = async (agent: IAgent) =>
    (await agent.context.cookies("https://www.instagram.com")).some((c) => c.name === "sessionid" && !!c.value);

// Why the page can't be used without a person, or "" if it can.
export const blockedReason = async (agent: IAgent) => {
    const url = agent.page.url();
    if (isSecurityCheck(url)) return "Instagram is showing a security check.";
    if (url.includes("/accounts/login") || !(await hasSession(agent))) return "The account is logged out of Instagram.";
    return "";
};

export const monitorUrl = (username: string) =>
    `${process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`}/monitor/${username}`;

const notify = (title: string, body: string) => {
    console.log(`[igbot] ${title}: ${body}`);
    // Desktop notification when there's a desktop; harmless where there isn't.
    execFile("notify-send", ["-u", "critical", "-a", "igbot", title, body], () => {});
    const hook = process.env.NOTIFY_WEBHOOK;
    if (hook) {
        fetch(hook, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title, text: body }),
        }).catch(() => {});
    }
};

export const dismissPrompts = async (agent: IAgent) => {
    for (const text of ["Not now", "Not Now", "Not Now"]) {
        try {
            const handle = await agent.page.waitForSelector(`xpath=//*[text()="${text}"]`, { state: "visible", timeout: 5000 });
            try {
                await humanClick(agent.page, handle, 5000);
            } finally {
                await handle.dispose().catch(() => {});
            }
            await new Promise((r) => setTimeout(r, 300 + Math.random() * 450));
        } catch (_e) {}
    }
};

const carryOn = async (agent: IAgent, username: string) => {
    await dismissPrompts(agent);
    if (agent.status !== AgentStatus.NEEDS_HUMAN) return; // crashed or stopped meanwhile
    agent.needs = undefined;
    agent.status = AgentStatus.IDLE;
};

// Marks the agent as waiting for a person and tells them where to go. It waits as long as
// that takes. A login or security check that gets passed is noticed here; for anything
// else (e.g. "action blocked"), which can't be seen from outside, they say so: resolve().
export const handOff = (
    agents: Record<string, IAgent>,
    username: string,
    reason: string,
    everyMs = 3000
) => {
    const agent = agents[username];
    const where = `Open ${monitorUrl(username)} to solve it.`;
    if (!agent || agent.status === AgentStatus.NEEDS_HUMAN) return where;
    agent.status = AgentStatus.NEEDS_HUMAN;
    agent.needs = reason;
    notify(`igbot: ${username} needs you`, `${reason} ${where}`);

    void (async () => {
        const waiting = () => agents[username] === agent && agent.status === AgentStatus.NEEDS_HUMAN;
        let wasBlocked = false;
        for (;;) {
            await new Promise((r) => setTimeout(r, everyMs));
            if (!waiting()) return; // resolved, stopped or restarted
            const blocked = await blockedReason(agent).catch(() => "unknown");
            if (blocked) {
                wasBlocked ||= blocked !== "unknown";
                continue;
            }
            if (!wasBlocked || !waiting()) continue;
            await carryOn(agent, username);
            return notify(`igbot: ${username} is back`, "Logged in again; carrying on.");
        }
    })();
    return where;
};

// The person says they've dealt with it.
export const resolve = async (agents: Record<string, IAgent>, username: string) => {
    const agent = agents[username];
    if (agent?.status !== AgentStatus.NEEDS_HUMAN) throw new Error(`${username} isn't waiting for you`);
    const blocked = await blockedReason(agent);
    if (blocked) throw new Error(`Not sorted yet: ${blocked}`);
    await carryOn(agent, username);
};

// Notices accounts Instagram logged out (or started checking) between runs.
export const checkLogins = async (agents: Record<string, IAgent>, skip: (username: string) => boolean) => {
    for (const [username, agent] of Object.entries(agents)) {
        if (agent.status !== AgentStatus.IDLE || skip(username)) continue;
        const blocked = await blockedReason(agent).catch(() => "");
        if (blocked && agent.status === AgentStatus.IDLE) handOff(agents, username, blocked);
    }
};

export const startLoginWatch = (agents: Record<string, IAgent>, skip: (username: string) => boolean) =>
    setInterval(() => void checkLogins(agents, skip), 15_000);
