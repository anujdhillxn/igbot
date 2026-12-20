import * as fs from "fs";
import * as path from "path";
import { Locator, Page } from "playwright";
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

const lastMouse = new WeakMap<Page, { x: number; y: number }>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Move the cursor along a curved, noisy path to a random point inside the target and click.
export const humanClick = async (
    page: Page,
    target: Locator,
    timeout = 10000
): Promise<void> => {
    await target.scrollIntoViewIfNeeded({ timeout });
    const box = await target.boundingBox({ timeout });
    if (!box || box.width < 1 || box.height < 1) {
        await target.click({ timeout });
        return;
    }

    const endX = box.x + box.width * (0.25 + Math.random() * 0.5);
    const endY = box.y + box.height * (0.25 + Math.random() * 0.5);
    const start = lastMouse.get(page) ?? {
        x: 120 + Math.random() * 320,
        y: 120 + Math.random() * 320,
    };

    const dx = endX - start.x;
    const dy = endY - start.y;
    const dist = Math.hypot(dx, dy);

    if (dist > 4) {
        // Perpendicular vector for curving away from a straight line
        const nx = -dy / dist;
        const ny = dx / dist;
        const curve1 = (Math.random() - 0.5) * Math.min(180, dist * 0.45);
        const curve2 = (Math.random() - 0.5) * Math.min(140, dist * 0.35);

        const c1x = start.x + dx * (0.25 + Math.random() * 0.15) + nx * curve1;
        const c1y = start.y + dy * (0.25 + Math.random() * 0.15) + ny * curve1;
        const c2x = start.x + dx * (0.65 + Math.random() * 0.15) + nx * curve2;
        const c2y = start.y + dy * (0.65 + Math.random() * 0.15) + ny * curve2;

        const steps = Math.max(8, Math.min(35, Math.round(dist / 22) + Math.floor(Math.random() * 6)));
        for (let i = 1; i <= steps; i++) {
            const rawT = i / steps;
            // Ease-in-out so speed isn't robotic/constant
            const t = rawT < 0.5
                ? 2 * rawT * rawT
                : 1 - Math.pow(-2 * rawT + 2, 2) / 2;
            const u = 1 - t;
            // Cubic Bezier + small jitter that fades out at the endpoints
            const jitterAmp = Math.sin(rawT * Math.PI) * Math.min(6, dist * 0.025);
            const x =
                u * u * u * start.x +
                3 * u * u * t * c1x +
                3 * u * t * t * c2x +
                t * t * t * endX +
                (Math.random() - 0.5) * 2 * jitterAmp;
            const y =
                u * u * u * start.y +
                3 * u * u * t * c1y +
                3 * u * t * t * c2y +
                t * t * t * endY +
                (Math.random() - 0.5) * 2 * jitterAmp;
            await page.mouse.move(x, y);
            await sleep(6 + Math.random() * 16);
        }

        // Occasional slight overshoot + correction on longer moves
        if (dist > 150 && Math.random() < 0.25) {
            const overX = endX + (dx / dist) * (3 + Math.random() * 6) + (Math.random() - 0.5) * 4;
            const overY = endY + (dy / dist) * (3 + Math.random() * 6) + (Math.random() - 0.5) * 4;
            await page.mouse.move(overX, overY);
            await sleep(25 + Math.random() * 45);
            await page.mouse.move(endX, endY);
        }
    } else {
        await page.mouse.move(endX, endY);
    }

    lastMouse.set(page, { x: endX, y: endY });
    await sleep(40 + Math.random() * 80);
    await page.mouse.down();
    await sleep(35 + Math.random() * 60);
    await page.mouse.up();
};

export const runTool = async (
    page: Page,
    name: string,
    input: any
): Promise<string> => {
    switch (name) {
        case "click":
            await humanClick(page, el(page, input.id));
            return "clicked";
        case "type": {
            const target = el(page, input.id);
            await humanClick(page, target);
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
                humanClick(page, el(page, input.id)),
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
