import { Schedule, Task, TASKS } from "../models/account";
import { AgentStatus, IAgent, IMessage } from "../types/logic";
import { allSchedules, isDue } from "./accountSettings";
import { isManual, startAgent, stopAgent } from "./agent";
import { saveSession } from "./handoff";
import * as store from "./review/store";
import { busyReason, LIKES_PER_DAY, startRun } from "./review/tasks";
import { POST_MIN } from "./review/publish";

// Runs each account's tasks at the times its cron strings give (server-local),
// read fresh from MongoDB every pass. A run that's due while the account is busy
// waits, up to WAIT_MS, for the account to free up. Stopped accounts are started
// on demand when a task is due and closed again after IDLE_CLOSE_MS of inactivity.

export const WAIT_MS = 30 * 60 * 1000;
export const IDLE_CLOSE_MS = Number(process.env.AGENT_IDLE_MS || 5 * 60 * 1000);
// Skip a run while this much is still waiting for review.
export const LIMITS = { content: 20, comments: 10 };

const fired = new Set<string>();
const idleSince = new Map<string, number>();
let waiting: { username: string; task: Task; until: number }[] = [];

// Why a due run shouldn't happen at all ("" = go ahead). Busy accounts are handled by waiting.
function skipReason(username: string, task: Task) {
    if (task === "content" && store.list(username).filter((t) => t.status === "pending").length >= LIMITS.content)
        return `${LIMITS.content}+ pictures already waiting for review`;
    if (task === "comments" && store.listComments(username).filter((c) => c.status === "pending").length >= LIMITS.comments)
        return `${LIMITS.comments}+ comments already waiting for review`;
    if (task === "likes" && store.likesSince(username, 86400000) >= LIKES_PER_DAY) return "daily like limit reached";
    if (task === "post" && store.approvedItems(username).length < POST_MIN) return `fewer than ${POST_MIN} approved pictures`;
    if (task === "postComments" && !store.approvedComments(username).length) return "no approved comments";
    return "";
}

type EnsureAgent = (agents: Record<string, IAgent>, username: string) => Promise<IMessage>;
const defaultEnsure: EnsureAgent = (agents, username) => startAgent(agents, username, 1280, 900);

// One pass: queue every run that is due now, then start whatever can start. Returns log lines.
export const tick = async (
    agents: Record<string, IAgent>,
    schedules: Record<string, Schedule>,
    now = new Date(),
    run: typeof startRun = startRun,
    ensure: EnsureAgent = defaultEnsure
) => {
    const log: string[] = [];
    const minute = `${now.toDateString()} ${now.getHours()}:${now.getMinutes()}`;
    for (const [username, schedule] of Object.entries(schedules)) {
        for (const task of TASKS) {
            if (!isDue(schedule[task], now) || fired.has(`${username}/${task}@${minute}`)) continue;
            fired.add(`${username}/${task}@${minute}`);
            if (!waiting.some((w) => w.username === username && w.task === task))
                waiting.push({ username, task, until: now.getTime() + WAIT_MS });
        }
    }
    const still: typeof waiting = [];
    for (const w of waiting) {
        const skip = skipReason(w.username, w.task);
        if (skip) {
            log.push(`${w.username}: skipped scheduled ${w.task} (${skip})`);
            continue;
        }
        if (isManual(w.username)) {
            if (now.getTime() < w.until) still.push(w);
            else log.push(`${w.username}: skipped scheduled ${w.task} (busy for 30 minutes: Manual control is on)`);
            continue;
        }
        const agent = agents[w.username];
        if (!agent?.browser || agent.status === AgentStatus.ERROR) {
            try {
                const res = await ensure(agents, w.username);
                if (res.code !== 0 || !agents[w.username]?.browser) {
                    log.push(`${w.username}: skipped scheduled ${w.task} (auto-start failed: ${res.message})`);
                    continue;
                }
                log.push(`${w.username}: auto-started browser for ${w.task}`);
            } catch (e: any) {
                log.push(`${w.username}: skipped scheduled ${w.task} (auto-start error: ${e?.message || e})`);
                continue;
            }
        }
        const busy = busyReason(agents, w.username);
        if (busy) {
            if (now.getTime() < w.until) still.push(w);
            else log.push(`${w.username}: skipped scheduled ${w.task} (busy for 30 minutes: ${busy})`);
        } else {
            try {
                idleSince.delete(w.username);
                run(agents, w.username, w.task);
                log.push(`${w.username}: started scheduled ${w.task}`);
            } catch (e: any) {
                log.push(`${w.username}: scheduled ${w.task} failed to start (${e.message})`);
            }
        }
    }
    waiting = still;
    if (fired.size > 2000) fired.clear();
    return log;
};

// Closes browsers that have been idle (no active run, no queued jobs, not waiting for a human)
// for at least IDLE_CLOSE_MS, saving their session first.
export const closeIdleAgents = async (
    agents: Record<string, IAgent>,
    now = new Date(),
    stop: (agents: Record<string, IAgent>, username: string) => Promise<unknown> = async (a, u) => {
        if (a[u]) await saveSession(a[u], u).catch(() => {});
        await stopAgent(a, u);
    }
) => {
    const log: string[] = [];
    const ts = now.getTime();
    for (const u of Array.from(idleSince.keys())) {
        if (!agents[u]) idleSince.delete(u);
    }
    for (const [username, agent] of Object.entries(agents)) {
        const isIdle = agent.status === AgentStatus.IDLE && !busyReason(agents, username);
        if (!isIdle) {
            idleSince.delete(username);
            continue;
        }
        const since = idleSince.get(username);
        if (since === undefined) {
            idleSince.set(username, ts);
        } else if (ts - since >= IDLE_CLOSE_MS) {
            idleSince.delete(username);
            await stop(agents, username);
            log.push(`${username}: closed idle browser`);
        }
    }
    return log;
};

export const startSchedule = (agents: Record<string, IAgent>) => {
    // Every 30s so a slow event loop can't skip a minute; `fired` prevents doubles.
    setInterval(async () => {
        try {
            for (const line of await tick(agents, await allSchedules())) console.log(`[schedule] ${line}`);
            for (const line of await closeIdleAgents(agents)) console.log(`[schedule] ${line}`);
        } catch (e: any) {
            console.error(`[schedule] couldn't check schedules: ${e.message}`);
        }
    }, 30_000);
};
