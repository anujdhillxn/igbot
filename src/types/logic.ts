import { Browser, BrowserContext, Page } from "patchright";

declare global {
    namespace Express {
        interface Locals {
            agents: Record<string, IAgent>;
        }
    }
}

// One running Chrome per Instagram account.
export interface IAgent {
    browser?: Browser | null;
    context: BrowserContext;
    page: Page;
    status: AgentStatus;
    needs?: string; // why it waits for a person, while NEEDS_HUMAN
}

export enum AgentStatus {
    STARTING = "STARTING",
    IDLE = "IDLE",
    BUSY = "BUSY", // a goal, Find ideas, a capture or a publish is using the browser
    NEEDS_HUMAN = "NEEDS_HUMAN",
    ERROR = "ERROR",
}

export interface IMessage {
    code: number;
    message?: string;
}
