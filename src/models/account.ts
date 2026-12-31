import mongoose from "mongoose";
import { ModelSettings } from "../services/models";

// One document per Instagram account: its login, the persona its runs write for,
// hashtags appended to carousel posts, and a cron schedule per task. Drafts, comments and suggestions live in media/review/.

// post and postComments publish what the user approved (or, on auto, any draft); the rest find and draft things to review.
export const TASKS = ["content", "comments", "follows", "post", "postComments"] as const;
export type Task = (typeof TASKS)[number];
export type Schedule = Record<Task, string>; // 5-field cron, server-local time; "" = off

// Finding stops while this many are already waiting for the user's approval.
export const LIMITED = ["content", "comments", "follows"] as const;
export type Limits = Record<(typeof LIMITED)[number], number>;
export const DEFAULT_LIMITS: Limits = { content: 20, comments: 10, follows: 30 };

// Publishing without approval: "on" lets drafts nobody approved go out, up to perDay.
export const AUTO = ["post", "postComments"] as const;
// Likes have no switch or run of their own: the comments run likes what it looks at.
export type Auto = Record<(typeof AUTO)[number], { on: boolean; perDay: number }> & { likesPerDay: number };
export const DEFAULT_AUTO: Auto = {
    post: { on: false, perDay: 1 },
    postComments: { on: false, perDay: 20 },
    likesPerDay: 40,
};

export interface IAccount {
    username: string;
    password: string;
    persona: string;
    hashtags: string;
    schedule: Schedule;
    waitingLimits?: Partial<Limits>;
    autoPublish?: Partial<Auto>;
    models?: Partial<ModelSettings>;
}

const accountSchema = new mongoose.Schema<IAccount>({
    username: { type: String, required: true },
    password: { type: String, required: true },
    persona: { type: String, default: "" },
    hashtags: { type: String, default: "" },
    schedule: Object.fromEntries(TASKS.map((t) => [t, { type: String, default: "" }])),
    waitingLimits: Object.fromEntries(LIMITED.map((t) => [t, { type: Number, default: DEFAULT_LIMITS[t] }])),
    autoPublish: {
        ...Object.fromEntries(AUTO.map((t) => [t, {
            on: { type: Boolean, default: DEFAULT_AUTO[t].on },
            perDay: { type: Number, default: DEFAULT_AUTO[t].perDay },
        }])),
        likesPerDay: { type: Number, default: DEFAULT_AUTO.likesPerDay },
    },
    models: { type: mongoose.Schema.Types.Mixed, default: undefined },
});

export default mongoose.model<IAccount>("Account", accountSchema);
