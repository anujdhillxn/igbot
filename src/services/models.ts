// Harness + model configuration for every AI job in igbot, with primary, secondary and tertiary fallback.

export const HARNESSES = ["agy", "claude", "codex", "builtin"] as const;
export type HarnessName = (typeof HARNESSES)[number];

export interface ModelPick {
    harness: string;
    model: string;
}

export const MODEL_SLOTS = ["primary", "secondary", "tertiary"] as const;
export type ModelSlot = (typeof MODEL_SLOTS)[number];

export interface ModelPair {
    primary: ModelPick;
    secondary: ModelPick;
    tertiary: ModelPick;
}

export const MODEL_ROLES = ["edit", "goal", "notes"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
export type ModelSettings = Record<ModelRole, ModelPair>;

export const DEFAULT_MODELS: ModelSettings = {
    edit: {
        primary: {
            harness: process.env.EDIT_PRIMARY_HARNESS || "agy",
            model: process.env.EDIT_PRIMARY_MODEL || "gemini-4-neon",
        },
        secondary: {
            harness: process.env.EDIT_SECONDARY_HARNESS || "claude",
            model: process.env.EDIT_SECONDARY_MODEL || process.env.EDIT_MODEL || "opus",
        },
        tertiary: {
            harness: process.env.EDIT_TERTIARY_HARNESS || "builtin",
            model: process.env.EDIT_TERTIARY_MODEL || "kimi-k3.1-pro:cloud",
        },
    },
    goal: {
        primary: {
            harness: process.env.GOAL_PRIMARY_HARNESS || "claude",
            model: process.env.GOAL_PRIMARY_MODEL || process.env.GOAL_MODEL || "sonnet",
        },
        secondary: {
            harness: process.env.GOAL_SECONDARY_HARNESS || "agy",
            model: process.env.GOAL_SECONDARY_MODEL || "gemini-4-neon",
        },
        tertiary: {
            harness: process.env.GOAL_TERTIARY_HARNESS || "builtin",
            model: process.env.GOAL_TERTIARY_MODEL || "kimi-k3.1-pro:cloud",
        },
    },
    notes: {
        primary: {
            harness: process.env.NOTES_PRIMARY_HARNESS || "claude",
            model: process.env.NOTES_PRIMARY_MODEL || process.env.NOTES_MODEL || "sonnet",
        },
        secondary: {
            harness: process.env.NOTES_SECONDARY_HARNESS || "agy",
            model: process.env.NOTES_SECONDARY_MODEL || "gemini-4-neon",
        },
        tertiary: {
            harness: process.env.NOTES_TERTIARY_HARNESS || "builtin",
            model: process.env.NOTES_TERTIARY_MODEL || "kimi-k3.1-pro:cloud",
        },
    },
};

function cleanPick(input: any, fallback: ModelPick): ModelPick {
    const harness = typeof input?.harness === "string" && input.harness.trim() ? input.harness.trim() : fallback.harness;
    const model = typeof input?.model === "string" && input.model.trim() ? input.model.trim() : fallback.model;
    return { harness, model };
}

export function fullModels(input?: Partial<Record<ModelRole, Partial<ModelPair>>>): ModelSettings {
    return Object.fromEntries(
        MODEL_ROLES.map((role) => [
            role,
            {
                primary: cleanPick(input?.[role]?.primary, DEFAULT_MODELS[role].primary),
                secondary: cleanPick(input?.[role]?.secondary, DEFAULT_MODELS[role].secondary),
                tertiary: cleanPick(input?.[role]?.tertiary, DEFAULT_MODELS[role].tertiary),
            },
        ])
    ) as ModelSettings;
}

export function validateModels(input: unknown): ModelSettings {
    if (!input || typeof input !== "object") throw new Error("Models must be an object");
    const out = {} as ModelSettings;
    for (const role of MODEL_ROLES) {
        const pair = (input as Record<string, any>)[role];
        if (!pair || typeof pair !== "object") {
            out[role] = {
                primary: { ...DEFAULT_MODELS[role].primary },
                secondary: { ...DEFAULT_MODELS[role].secondary },
                tertiary: { ...DEFAULT_MODELS[role].tertiary },
            };
            continue;
        }
        const check = (slot: ModelSlot): ModelPick => {
            const pick = pair[slot];
            if (!pick || typeof pick !== "object") throw new Error(`${role}.${slot} must be an object`);
            const harness = typeof pick.harness === "string" ? pick.harness.trim() : "";
            const model = typeof pick.model === "string" ? pick.model.trim() : "";
            if (!HARNESSES.includes(harness as HarnessName)) {
                throw new Error(`${role}.${slot}.harness must be one of ${HARNESSES.join(", ")}`);
            }
            if (!model) throw new Error(`${role}.${slot}.model is required`);
            return { harness, model };
        };
        out[role] = {
            primary: check("primary"),
            secondary: check("secondary"),
            tertiary: pair.tertiary === undefined ? { ...DEFAULT_MODELS[role].tertiary } : check("tertiary"),
        };
    }
    return out;
}
