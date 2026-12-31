import { Cron } from "croner";
import Account, { Auto, AUTO, DEFAULT_AUTO, DEFAULT_LIMITS, LIMITED, Limits, Schedule, Task, TASKS } from "../models/account";
import { fullModels, validateModels } from "./models";

// Per-account persona and task schedule, stored on the account's MongoDB document.

const notFound = (username: string) =>
    Object.assign(new Error(`Account ${username} not found`), { code: "ENOENT" });

const fullSchedule = (s?: Partial<Schedule>): Schedule =>
    Object.fromEntries(TASKS.map((t) => [t, s?.[t] ?? ""])) as Schedule;

export const LIMIT_MAX = 200;
const checkNumber = (task: string, value: unknown, min = 1) => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > LIMIT_MAX)
        throw new Error(`${task}: must be a whole number from ${min} to ${LIMIT_MAX}`);
    return value;
};
const fullLimits = (l?: Partial<Limits>): Limits => ({ ...DEFAULT_LIMITS, ...l });
const fullAuto = (a?: Partial<Auto>): Auto => ({
    ...(Object.fromEntries(AUTO.map((t) => [t, { ...DEFAULT_AUTO[t], ...a?.[t] }])) as Pick<Auto, "post" | "postComments">),
    likesPerDay: a?.likesPerDay ?? DEFAULT_AUTO.likesPerDay,
});

// Standard 5-field cron (minute hour day month weekday) or a nickname like @daily.
export const cron = (pattern: string) => {
    const p = pattern.trim();
    if (!p.startsWith("@") && p.split(/\s+/).length !== 5)
        throw new Error(`"${pattern}" should have 5 fields: minute hour day month weekday`);
    return new Cron(p, { paused: true });
};

export const nextRun = (pattern: string, after = new Date()) =>
    pattern ? cron(pattern).nextRun(after) : null;

// Whether the pattern fires in the minute containing `now`.
export const isDue = (pattern: string, now: Date) => {
    if (!pattern) return false;
    const minute = new Date(now);
    minute.setSeconds(0, 0);
    return nextRun(pattern, new Date(minute.getTime() - 1000))?.getTime() === minute.getTime();
};

export const getSettings = async (username: string) => {
    const account = await Account.findOne({ username }, { persona: 1, hashtags: 1, schedule: 1, waitingLimits: 1, autoPublish: 1, models: 1 }).lean();
    if (!account) throw notFound(username);
    return { persona: account.persona ?? "", hashtags: account.hashtags ?? "", schedule: fullSchedule(account.schedule), limits: fullLimits(account.waitingLimits), auto: fullAuto(account.autoPublish), models: fullModels(account.models) };
};

export const saveModels = async (username: string, input: unknown) => {
    const models = validateModels(input);
    const { matchedCount } = await Account.updateOne({ username }, { $set: { models } });
    if (!matchedCount) throw notFound(username);
    return { models };
};

export const saveLimits = async (username: string, input: any) => {
    const limits = Object.fromEntries(LIMITED.map((t) => [t, checkNumber(t, input?.[t])])) as Limits;
    const { matchedCount } = await Account.updateOne({ username }, { $set: { waitingLimits: limits } });
    if (!matchedCount) throw notFound(username);
    return { limits };
};

export const saveAuto = async (username: string, input: any) => {
    const likesPerDay = checkNumber("likes", input?.likesPerDay, 0);
    const publish = Object.fromEntries(AUTO.map((t) => {
        if (typeof input?.[t]?.on !== "boolean") throw new Error(`${t}: on must be true or false`);
        return [t, { on: input[t].on, perDay: checkNumber(t, input[t].perDay) }];
    })) as Pick<Auto, "post" | "postComments">;
    const auto: Auto = { ...publish, likesPerDay };
    const { matchedCount } = await Account.updateOne({ username }, { $set: { autoPublish: auto } });
    if (!matchedCount) throw notFound(username);
    return { auto };
};

export const savePersona = async (username: string, text: unknown) => {
    if (typeof text !== "string" || text.length > 10000) throw new Error("Persona must be at most 10,000 characters");
    const { matchedCount } = await Account.updateOne({ username }, { $set: { persona: text } });
    if (!matchedCount) throw notFound(username);
    return { text };
};

export const saveHashtags = async (username: string, text: unknown) => {
    if (typeof text !== "string" || text.length > 2200) throw new Error("Hashtags must be at most 2,200 characters");
    const { matchedCount } = await Account.updateOne({ username }, { $set: { hashtags: text } });
    if (!matchedCount) throw notFound(username);
    return { text };
};

export const saveSchedule = async (username: string, input: unknown) => {
    if (!input || typeof input !== "object") throw new Error("Schedule must be an object of cron strings");
    const schedule = {} as Schedule;
    for (const task of TASKS) {
        const value = (input as Record<string, unknown>)[task] ?? "";
        if (typeof value !== "string") throw new Error(`${task}: cron must be a string`);
        try {
            if (value.trim()) cron(value);
        } catch (e: any) {
            throw new Error(`${task}: ${e.message}`);
        }
        schedule[task] = value.trim().replace(/\s+/g, " ");
    }
    const { matchedCount } = await Account.updateOne({ username }, { $set: { schedule } });
    if (!matchedCount) throw notFound(username);
    return { schedule };
};

// What the scheduler needs to know of an account besides its schedule.
export interface Rules { limits: Limits; auto: Auto }
export const DEFAULT_RULES: Rules = { limits: DEFAULT_LIMITS, auto: DEFAULT_AUTO };
export const allSchedules = async (): Promise<{ schedules: Record<string, Schedule>; rules: Record<string, Rules> }> => {
    const accounts = await Account.find({}, { username: 1, schedule: 1, waitingLimits: 1, autoPublish: 1 }).lean();
    return {
        schedules: Object.fromEntries(accounts.map((a) => [a.username, fullSchedule(a.schedule)])),
        rules: Object.fromEntries(accounts.map((a) => [a.username, { limits: fullLimits(a.waitingLimits), auto: fullAuto(a.autoPublish) }])),
    };
};

export const nextRuns = (schedule: Schedule) =>
    Object.fromEntries(TASKS.map((t: Task) => [t, nextRun(schedule[t])?.toISOString() ?? null]));
