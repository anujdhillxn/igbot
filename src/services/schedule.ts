import { Schedule, Task, TASKS } from "../models/account";
import { IAgent } from "../types/logic";
import { allSchedules, isDue } from "./accountSettings";
import * as store from "./review/store";
import { busyReason, LIKES_PER_DAY, startRun } from "./review/tasks";
import { POST_MIN } from "./review/publish";

// Runs each account's tasks at the times its cron strings give (server-local),
// read fresh from MongoDB every pass. A run that's due while the account is busy
// waits, up to WAIT_MS, for the account to free up.

export const WAIT_MS = 30 * 60 * 1000;
// Skip a run while this much is still waiting for review.
export const LIMITS = { content: 20, comments: 10 };

const fired = new Set<string>();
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

// One pass: queue every run that is due now, then start whatever can start. Returns log lines.
export const tick = async (
    agents: Record<string, IAgent>,
    schedules: Record<string, Schedule>,
    now = new Date(),
    run: typeof startRun = startRun
) => {
    const log: string[] = [];
    const minute = `${now.toDateString()} ${now.getHours()}:${now.getMinutes()}`;
    for (const [username, schedule] of Object.entries(schedules)) {
        for (const task of TASKS) {
            if (!isDue(schedule[task], now) || fired.has(`${username}/${task}@${minute}`)) continue;
            fired.add(`${username}/${task}@${minute}`);
            if (!agents[username]?.browser) log.push(`${username}: skipped scheduled ${task} (account not running)`);
            else if (!waiting.some((w) => w.username === username && w.task === task))
                waiting.push({ username, task, until: now.getTime() + WAIT_MS });
        }
    }
    const still: typeof waiting = [];
    for (const w of waiting) {
        const skip = skipReason(w.username, w.task);
        const busy = busyReason(agents, w.username);
        if (skip) log.push(`${w.username}: skipped scheduled ${w.task} (${skip})`);
        else if (!agents[w.username]?.browser) log.push(`${w.username}: skipped scheduled ${w.task} (account stopped)`);
        else if (busy) {
            if (now.getTime() < w.until) still.push(w);
            else log.push(`${w.username}: skipped scheduled ${w.task} (busy for 30 minutes: ${busy})`);
        } else {
            try {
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

export const startSchedule = (agents: Record<string, IAgent>) => {
    // Every 30s so a slow event loop can't skip a minute; `fired` prevents doubles.
    setInterval(async () => {
        try {
            for (const line of await tick(agents, await allSchedules())) console.log(`[schedule] ${line}`);
        } catch (e: any) {
            console.error(`[schedule] couldn't check schedules: ${e.message}`);
        }
    }, 30_000);
};
