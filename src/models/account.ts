import mongoose from "mongoose";
import { ModelSettings } from "../services/models";

// One document per Instagram account: its login, the persona its runs write for,
// hashtags appended to carousel posts, and a cron schedule per task. Drafts, comments and suggestions live in media/review/.
// Older documents may still carry 2024 fields (images, videos); they are ignored.

// post and postComments publish what the user approved; the rest find and draft things to review.
export const TASKS = ["content", "comments", "follows", "likes", "post", "postComments"] as const;
export type Task = (typeof TASKS)[number];
export type Schedule = Record<Task, string>; // 5-field cron, server-local time; "" = off

export interface IAccount {
    username: string;
    password: string;
    persona: string;
    hashtags: string;
    schedule: Schedule;
    models?: Partial<ModelSettings>;
}

const accountSchema = new mongoose.Schema<IAccount>({
    username: { type: String, required: true },
    password: { type: String, required: true },
    persona: { type: String, default: "" },
    hashtags: { type: String, default: "" },
    schedule: Object.fromEntries(TASKS.map((t) => [t, { type: String, default: "" }])),
    models: { type: mongoose.Schema.Types.Mixed, default: undefined },
});

export default mongoose.model<IAccount>("Account", accountSchema);
