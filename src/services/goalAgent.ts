import { z } from "zod";
import { AgentStatus, IAgent } from "../types/logic";
import { humanPause, runTool, snapshot } from "./browserTools";
import { handOff } from "./handoff";
import { getLogger } from "./logger";
import { modelOptions } from "./models";

// Goal-driven browsing: Claude (through the Claude Agent SDK, on the machine's
// Claude Code login, no API key) gets the agent's browser as tools and works
// toward a goal in plain words.

export type GoalStatus = "done" | "failed" | "needs_human" | "out_of_turns";

export interface GoalResult {
    code: number;
    status: GoalStatus;
    message: string;
    steps: string[];
}

const MODEL = process.env.GOAL_MODEL || "sonnet";

const SYSTEM = `You operate a Chrome browser that is logged in to Instagram, for the account owner, to reach the goal you are given.
Use only the browser tools. Start with observe. Element ids come from the latest observation only (every tool returns a fresh one).
Act like a calm person: one action at a time, no bursts.
Hard rules:
- If you see a CAPTCHA, "I'm not a robot", an identity or security check, a two-factor prompt, or a notice that actions are blocked or the login looks suspicious, call need_human at once. Never try to solve or bypass these.
- Stay on instagram.com.
- If the same action fails twice, try another way, or call fail.
Finish by calling exactly one of done, fail or need_human.`;

// The SDK is ESM-only; this keeps tsc (CommonJS) from turning import() into require().
const importEsm = new Function("m", "return import(m)") as (m: string) => Promise<any>;

export const runGoal = async (
    agents: Record<string, IAgent>,
    username: string,
    goal: string,
    maxTurns = 40,
    review?: { tools: any[]; instructions: string; model?: string }
): Promise<GoalResult> => {
    const logger = getLogger(username, "goal");
    const agent = agents[username];
    const steps: string[] = [];
    if (!agent) return { code: 1, status: "failed", message: `Agent ${username} is not active.`, steps };
    if (agent.status !== AgentStatus.IDLE)
        return { code: 1, status: "failed", message: `Agent ${username} is not idle (${agent.status}).`, steps };

    const { query, tool, createSdkMcpServer } = await importEsm("@anthropic-ai/claude-agent-sdk");
    const page = agent.page;
    let outcome: GoalResult | undefined;

    const view = async (note: string) => {
        const shot = await page.screenshot({ type: "jpeg", quality: 60 });
        return {
            content: [
                { type: "text", text: `${note}\n\n${await snapshot(page)}` },
                { type: "image", data: shot.toString("base64"), mimeType: "image/jpeg" },
            ],
        };
    };
    const action = (name: string, description: string, shape: any) =>
        tool(name, description, shape, async (input: any) => {
            steps.push(`${name} ${JSON.stringify(input)}`);
            let result: string;
            try {
                result = await runTool(page, name, input);
            } catch (e: any) {
                result = `error: ${String(e.message || e).split("\n")[0]}`;
            }
            steps[steps.length - 1] += ` -> ${result}`;
            await humanPause();
            return view(result);
        });
    const finish = (name: GoalStatus, description: string, field: string) =>
        tool(name, description, { [field]: z.string() }, async (input: any) => {
            const message = input[field];
            steps.push(`${name}: ${message}`);
            outcome = {
                code: name === "done" ? 0 : name === "needs_human" ? 2 : 1,
                status: name,
                message,
                steps,
            };
            return { content: [{ type: "text", text: "Recorded. Stop now." }] };
        });

    let tools = [
        tool("observe", "Screenshot plus the numbered interactive elements of the current page.", {}, async () => { steps.push("observe"); return view("observed"); }),
        action("click", "Click the element with this id.", { id: z.number().int() }),
        action("type", "Click the element with this id and type text into it; enter presses Enter afterwards.", {
            id: z.number().int(), text: z.string(), enter: z.boolean().optional(),
        }),
        action("press", "Press a key, e.g. Enter, Escape, ArrowDown.", { key: z.string() }),
        action("scroll", "Scroll the page; positive dy scrolls down.", { dy: z.number().int() }),
        action("goto", "Open a URL on instagram.com.", { url: z.string() }),
        action("upload", "Click the element with this id (it opens a file chooser) and pick these absolute file paths.", {
            id: z.number().int(), paths: z.array(z.string()),
        }),
        action("wait", "Wait a few seconds (at most 15).", { seconds: z.number() }),
        action("check_video", "Whether the visible video is loaded and actually playing.", {}),
        finish("done", "The goal is achieved.", "summary"),
        finish("failed", "The goal can't be achieved.", "reason"),
        finish("needs_human", "A person must act (CAPTCHA, security check, 2FA, action blocked).", "reason"),
    ];
    if (review) {
        // Research can navigate and inspect, but cannot type, upload, follow or interact socially.
        tools = tools.filter(t => !["click", "type", "press", "upload"].includes(t.name));
        tools.push(...review.tools);
    }
    const server = createSdkMcpServer({ name: "browser", version: "1.0.0", tools });

    agent.status = AgentStatus.BUSY;
    try {
        const run = query({
            prompt: `Goal: ${goal}`,
            options: {
                ...modelOptions(review?.model || MODEL),
                systemPrompt: SYSTEM + (review ? "\n" + review.instructions : ""),
                mcpServers: { browser: server },
                tools: [], // no built-in tools: no shell, no files
                allowedTools: tools.map((t: any) => `mcp__browser__${t.name}`),
                settingSources: [],
                maxTurns,
            },
        });
        for await (const msg of run) {
            if (outcome) break;
            if (msg.type === "result" && msg.subtype !== "success") {
                logger.info("Goal run ended:", msg.subtype);
            }
        }
    } catch (e: any) {
        if (!outcome) outcome = { code: 1, status: "failed", message: String(e.message || e), steps };
    } finally {
        if (agents[username] === agent) agent.status = AgentStatus.IDLE;
    }
    if (!outcome) outcome = { code: 1, status: "out_of_turns", message: `Stopped after ${maxTurns} turns without finishing.`, steps };
    if (outcome.status === "needs_human") handOff(agents, username, outcome.message);
    logger.info(`Goal "${goal}" -> ${outcome.status}: ${outcome.message}`);
    return outcome;
};
