import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import { AgentStatus, IAgent } from "../types/logic";

// Saved logins, and handing Instagram's security checks (CAPTCHA, 2FA,
// "was this you?") to a person, then carrying on once they're through.

export const SESSIONS_DIR = path.resolve("./media/sessions");
const CHECK_URL = /recaptcha|challenge|checkpoint|two_factor|auth_platform/;
const HANDOFF_TIMEOUT_MS = 30 * 60 * 1000;

export const sessionPath = (username: string) =>
    path.join(SESSIONS_DIR, `${username}.json`);

export const loadSession = (username: string): string | undefined =>
    fs.existsSync(sessionPath(username)) ? sessionPath(username) : undefined;

export const saveSession = async (agent: IAgent, username: string) => {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true, mode: 0o700 });
    await agent.context.storageState({ path: sessionPath(username) });
    fs.chmodSync(sessionPath(username), 0o600);
};

export const isSecurityCheck = (url: string) => CHECK_URL.test(url);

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
            await agent.page
                .locator(`xpath=//*[text()="${text}"]`)
                .first()
                .click({ timeout: 5000 });
        } catch (_e) {}
    }
};

// Marks the agent as waiting for a person, tells them where to go, and
// watches the page until the check is passed (or times out).
export const handOff = (
    agents: Record<string, IAgent>,
    username: string,
    reason: string
) => {
    const agent = agents[username];
    agent.status = AgentStatus.NEEDS_HUMAN;
    const where = agent.headless
        ? `Open ${monitorUrl(username)} to solve it.`
        : `Solve it in the Chrome window, or at ${monitorUrl(username)}.`;
    notify(`igbot: ${username} needs you`, `${reason} ${where}`);

    const started = Date.now();
    const timer: NodeJS.Timeout = setInterval(async () => {
        const current = agents[username];
        if (current !== agent) return clearInterval(timer); // stopped or restarted
        let url = "";
        try {
            url = agent.page.url();
        } catch (_e) {
            return clearInterval(timer);
        }
        const onLogin = url.includes("/accounts/login");
        if (!isSecurityCheck(url) && !onLogin) {
            clearInterval(timer);
            await dismissPrompts(agent);
            await saveSession(agent, username).catch(() => {});
            agent.status = AgentStatus.IDLE;
            notify(`igbot: ${username} is back`, "Security check passed; carrying on.");
        } else if (Date.now() - started > HANDOFF_TIMEOUT_MS) {
            clearInterval(timer);
            agent.status = AgentStatus.ERROR;
            notify(`igbot: ${username} gave up`, "Nobody finished the security check within 30 minutes.");
        }
    }, 3000);
    return where;
};
