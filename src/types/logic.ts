import { Browser, BrowserContext, Page } from "playwright";

declare global {
    namespace Express {
        interface Locals {
            agents: Record<string, IAgent>;
        }
    }
}

// One running Chrome per Instagram account.
export interface IAgent {
    browser: Browser;
    context: BrowserContext;
    page: Page;
    status: AgentStatus;
    headless: boolean;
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
