import * as fs from "fs";
import * as path from "path";
import { Page } from "playwright";
import { AgentStatus, IAgent } from "../types/logic";

// The agent's browser as tools, for an outside model (Saambha) to drive:
// observe() shows the page, act() does one action on it.

const MARK = "data-igbot-id";
export const SCREENSHOT_DIR = path.resolve("./media/screens");

export const ACTIONS = [
    "click {id}",
    "type {id, text, enter?}",
    "press {key}",
    "scroll {dy}",
    "goto {url}  (instagram.com only)",
    "upload {id, paths}",
    "wait {seconds}",
    "check_video {}",
];

export const snapshot = async (page: Page): Promise<string> => {
    const items = await page.evaluate((mark) => {
        document
            .querySelectorAll(`[${mark}]`)
            .forEach((e) => e.removeAttribute(mark));
        const sel =
            'a, button, input, textarea, select, [role=button], [role=link], [role=tab], [role=menuitem], [contenteditable=true], svg[aria-label]';
        const out: string[] = [];
        let id = 0;
        for (const el of Array.from(document.querySelectorAll(sel))) {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el as Element);
            if (
                r.width < 2 ||
                r.height < 2 ||
                r.bottom < 0 ||
                r.top > innerHeight ||
                st.visibility === "hidden" ||
                st.display === "none"
            )
                continue;
            const label = (
                el.getAttribute("aria-label") ||
                (el as HTMLInputElement).placeholder ||
                (el as HTMLElement).innerText ||
                (el as HTMLInputElement).value ||
                el.getAttribute("title") ||
                el.getAttribute("href") ||
                ""
            )
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 80);
            const role =
                el.getAttribute("role") ||
                (el.tagName === "INPUT"
                    ? `input:${(el as HTMLInputElement).type}`
                    : el.tagName.toLowerCase());
            el.setAttribute(mark, String(id));
            out.push(`[${id}] ${role} "${label}"`);
            id++;
            if (id >= 150) break;
        }
        return out;
    }, MARK);
    return `URL: ${page.url()}\nTitle: ${await page.title()}\nElements:\n${items.join("\n")}`;
};

const el = (page: Page, id: number) =>
    page.locator(`[${MARK}="${id}"]`).first();
export const humanPause = () =>
    new Promise((r) => setTimeout(r, 600 + Math.random() * 1400));

export const runTool = async (
    page: Page,
    name: string,
    input: any
): Promise<string> => {
    switch (name) {
        case "click":
            await el(page, input.id).click({ timeout: 10000 });
            return "clicked";
        case "type": {
            const target = el(page, input.id);
            await target.click({ timeout: 10000 });
            await target.pressSequentially(input.text, {
                delay: 60 + Math.random() * 80,
            });
            if (input.enter) await page.keyboard.press("Enter");
            return "typed";
        }
        case "press":
            await page.keyboard.press(input.key);
            return "pressed";
        case "scroll":
            await page.mouse.wheel(0, input.dy);
            return "scrolled";
        case "goto": {
            const url = new URL(input.url, "https://www.instagram.com");
            if (!/(^|\.)instagram\.com$/.test(url.hostname))
                return "refused: only instagram.com is allowed";
            await page.goto(url.toString());
            return "opened";
        }
        case "upload": {
            const [chooser] = await Promise.all([
                page.waitForEvent("filechooser", { timeout: 15000 }),
                el(page, input.id).click(),
            ]);
            await chooser.setFiles(input.paths);
            return "files chosen";
        }
        case "wait":
            await page.waitForTimeout(Math.min(15, input.seconds) * 1000);
            return "waited";
        case "check_video":
            return JSON.stringify(
                await page.evaluate(async () => {
                    const v = Array.from(document.querySelectorAll("video")).find(
                        (x) => x.getBoundingClientRect().height > 50
                    );
                    if (!v) return { video: false };
                    const t0 = v.currentTime;
                    await new Promise((r) => setTimeout(r, 3000));
                    return {
                        video: true,
                        readyState: v.readyState,
                        paused: v.paused,
                        error: v.error && v.error.code,
                        advancedSeconds: +(v.currentTime - t0).toFixed(2),
                    };
                })
            );
    }
    return `unknown tool ${name}`;
};


const getPage = (agents: Record<string, IAgent>, username: string) => {
    const agent = agents[username];
    if (!agent) throw new Error(`Agent ${username} is not active.`);
    return agent;
};

export const observe = async (
    agents: Record<string, IAgent>,
    username: string
) => {
    const { page, status } = getPage(agents, username);
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const screenshot = path.join(SCREENSHOT_DIR, `${username}.jpg`);
    await page.screenshot({ path: screenshot, type: "jpeg", quality: 70 });
    return { status, screenshot, page: await snapshot(page), actions: ACTIONS };
};

export const act = async (
    agents: Record<string, IAgent>,
    username: string,
    name: string,
    input: any
) => {
    const agent = getPage(agents, username);
    if (agent.status !== AgentStatus.IDLE)
        throw new Error(`Agent ${username} is busy (${agent.status}).`);
    let result: string;
    try {
        result = await runTool(agent.page, name, input || {});
    } catch (e: any) {
        result = `error: ${String(e.message || e).split("\n")[0]}`;
    }
    await humanPause();
    return { result, ...(await observe(agents, username)) };
};
