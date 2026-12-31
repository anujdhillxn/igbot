import { Schedule, Task, TASKS } from "../models/account";
import { IAgent } from "../types/logic";
import { allSchedules, DEFAULT_RULES, isDue, Rules } from "./accountSettings";
import * as store from "./review/store";
import { busyReason, startRun, stopReason } from "./review/tasks";
import { POST_MIN, readyComments, readyItems } from "./review/publish";

// Runs each account's tasks at the times its cron strings give (server-local),
// read fresh from MongoDB every pass. A run that's due while the account is busy
// waits, up to WAIT_MS, for the account to free up.

export const WAIT_MS = 30 * 60 * 1000;
export const JITTER_MS = 20 * 60 * 1000;
const fired = new Set<string>();
let waiting: { username: string; task: Task; readyAt: number; until: number }[] = [];

// Why a due run shouldn't happen at all ("" = go ahead). Busy accounts are handled by waiting.
function skipReason(username: string, task: Task, { limits, auto }: Rules) {
    const stop = stopReason(username, task, limits, auto);
    if (stop) return stop;
    if (task === "post" && readyItems(username, auto.post.on).length < POST_MIN) return `fewer than ${POST_MIN} ${auto.post.on ? "" : "approved "}pictures`;
    if (task === "postComments" && !readyComments(username, auto.postComments.on).length) return auto.postComments.on ? "no comments" : "no approved comments";
    return "";
}

// One pass: queue every run that is due now, then start whatever can start. Returns log lines.
export const tick = async (
    agents: Record<string, IAgent>,
    schedules: Record<string, Schedule>,
    now = new Date(),
    run: typeof startRun = startRun,
    rules: Record<string, Rules> = {},
    maxJitterMs = 0
) => {
    const log: string[] = [];
    const minute = `${now.toDateString()} ${now.getHours()}:${now.getMinutes()}`;
    for (const [username, schedule] of Object.entries(schedules)) {
        for (const task of TASKS) {
            if (!isDue(schedule[task], now) || fired.has(`${username}/${task}@${minute}`)) continue;
            fired.add(`${username}/${task}@${minute}`);
            if (!agents[username]?.context && !agents[username]?.browser) log.push(`${username}: skipped scheduled ${task} (account not running)`);
            else if (!waiting.some((w) => w.username === username && w.task === task)) {
                const jitter = maxJitterMs > 0 ? Math.floor(Math.random() * maxJitterMs) : 0;
                const readyAt = now.getTime() + jitter;
                waiting.push({ username, task, readyAt, until: readyAt + WAIT_MS });
            }
        }
    }
    const still: typeof waiting = [];
    for (const w of waiting) {
        const skip = skipReason(w.username, w.task, rules[w.username] ?? DEFAULT_RULES);
        const busy = busyReason(agents, w.username);
        if (!schedules[w.username]?.[w.task]) log.push(`${w.username}: skipped scheduled ${w.task} (no longer scheduled)`);
        else if (skip) log.push(`${w.username}: skipped scheduled ${w.task} (${skip})`);
        else if (!agents[w.username]?.context && !agents[w.username]?.browser) log.push(`${w.username}: skipped scheduled ${w.task} (account stopped)`);
        else if (now.getTime() < w.readyAt) still.push(w);
        else if (busy) {
            if (now.getTime() < w.until) still.push(w);
            else log.push(`${w.username}: skipped scheduled ${w.task} (busy for 30 minutes: ${busy})`);
        } else {
            try {
                run(agents, w.username, w.task, (rules[w.username] ?? DEFAULT_RULES).auto);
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
            const { schedules, rules } = await allSchedules();
            for (const line of await tick(agents, schedules, new Date(), startRun, rules, JITTER_MS)) console.log(`[schedule] ${line}`);
        } catch (e: any) {
            console.error(`[schedule] couldn't check schedules: ${e.message}`);
        }
    }, 30_000);
};
