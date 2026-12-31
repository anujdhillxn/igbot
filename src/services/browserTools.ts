import * as fs from "fs";
import * as path from "path";
import { ElementHandle, Locator, Page } from "patchright";
import { AgentStatus, IAgent } from "../types/logic";

// The agent's browser as tools, for an outside model (Saambha) to drive:
// observe() shows the page, act() does one action on it.

export const SCREENSHOT_DIR = path.resolve("./media/screens");

const snapshotHandles = new WeakMap<Page, ElementHandle<Element>[]>();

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
    const prev = snapshotHandles.get(page);
    if (prev) {
        snapshotHandles.delete(page);
        await Promise.all(prev.map((h) => h.dispose().catch(() => {})));
    }
    const resultHandle = await page.evaluateHandle(() => {
        const sel =
            'a, button, input, textarea, select, [role=button], [role=link], [role=tab], [role=menuitem], [contenteditable=true], svg[aria-label]';
        const elements: Element[] = [];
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
                // Never a typed password: this text goes to the models.
                ((el as HTMLInputElement).type === "password" ? "password" : (el as HTMLInputElement).value) ||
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
            elements.push(el);
            out.push(`[${id}] ${role} "${label}"`);
            id++;
            if (id >= 150) break;
        }
        return { elements, out };
    });
    const outHandle = await resultHandle.getProperty("out");
    const items = (await outHandle.jsonValue()) as string[];
    await outHandle.dispose();
    const elsHandle = await resultHandle.getProperty("elements");
    const props = await elsHandle.getProperties();
    const handles: ElementHandle<Element>[] = [];
    for (let i = 0; i < items.length; i++) {
        const h = props.get(String(i))?.asElement();
        if (h) handles[i] = h as ElementHandle<Element>;
    }
    await elsHandle.dispose();
    await resultHandle.dispose();
    snapshotHandles.set(page, handles);
    return `URL: ${page.url()}\nTitle: ${await page.title()}\nElements:\n${items.join("\n")}`;
};

const el = (page: Page, id: number): ElementHandle<Element> => {
    const handle = snapshotHandles.get(page)?.[id];
    if (!handle) throw new Error(`Element ${id} not found in latest snapshot`);
    return handle;
};
export const randomWait = (minMs: number, maxMs: number) =>
    new Promise((r) => setTimeout(r, minMs + Math.random() * Math.max(0, maxMs - minMs)));

export const humanPause = () => randomWait(600, 2000);

const lastMouse = new WeakMap<Page, { x: number; y: number; down?: boolean }>();

export const getCursor = (page: Page) => lastMouse.get(page);
export const setCursor = (page: Page, x: number, y: number, down?: boolean) => {
    const prev = lastMouse.get(page);
    lastMouse.set(page, { x, y, down: down ?? prev?.down ?? false });
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Build an asymmetric velocity-integrated progress curve [0..1] (fast ramp-up, long smooth tail).
const asymmetricCurve = (steps: number, aMin = 1.3, bMin = 2.6): number[] => {
    const a = aMin + Math.random() * 0.5;
    const b = bMin + Math.random() * 1.2;
    const weights: number[] = [];
    let total = 0;
    for (let i = 1; i <= steps; i++) {
        const u = (i - 0.5) / steps;
        const w = Math.pow(u, a) * Math.pow(1 - u, b);
        weights.push(w);
        total += w;
    }
    const progress: number[] = [];
    let acc = 0;
    for (let i = 0; i < steps; i++) {
        acc += weights[i];
        progress.push(i === steps - 1 ? 1 : acc / total);
    }
    return progress;
};

// Move the mouse along a curved path with asymmetric velocity and low-frequency hand drift.
const moveMouseCurve = async (
    page: Page,
    start: { x: number; y: number },
    end: { x: number; y: number },
    opts?: { steps?: number; curveScale?: number; driftScale?: number }
): Promise<void> => {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dist = Math.hypot(dx, dy);
    if (dist <= 2) {
        await page.mouse.move(end.x, end.y);
        return;
    }

    const curveScale = opts?.curveScale ?? 1;
    const driftScale = opts?.driftScale ?? 1;
    const nx = -dy / dist;
    const ny = dx / dist;
    const curve1 = (Math.random() - 0.5) * Math.min(180, dist * 0.45) * curveScale;
    const curve2 = (Math.random() - 0.5) * Math.min(140, dist * 0.35) * curveScale;

    const c1x = start.x + dx * (0.25 + Math.random() * 0.15) + nx * curve1;
    const c1y = start.y + dy * (0.25 + Math.random() * 0.15) + ny * curve1;
    const c2x = start.x + dx * (0.65 + Math.random() * 0.15) + nx * curve2;
    const c2y = start.y + dy * (0.65 + Math.random() * 0.15) + ny * curve2;

    const steps =
        opts?.steps ??
        Math.max(10, Math.min(36, Math.round(dist / 22) + Math.floor(Math.random() * 6)));
    const progress = asymmetricCurve(steps);
    const driftAmp = Math.min(4, dist * 0.015) * driftScale;
    let driftX = 0;
    let driftY = 0;

    for (let i = 0; i < steps; i++) {
        const rawT = (i + 1) / steps;
        const t = progress[i];
        const u = 1 - t;
        // Low-pass filtered random walk (smooth hand drift, no high-frequency jerk spikes)
        driftX = driftX * 0.82 + (Math.random() - 0.5) * 0.6;
        driftY = driftY * 0.82 + (Math.random() - 0.5) * 0.6;
        const envelope = Math.sin(rawT * Math.PI);
        const x =
            u * u * u * start.x +
            3 * u * u * t * c1x +
            3 * u * t * t * c2x +
            t * t * t * end.x +
            driftX * driftAmp * envelope;
        const y =
            u * u * u * start.y +
            3 * u * u * t * c1y +
            3 * u * t * t * c2y +
            t * t * t * end.y +
            driftY * driftAmp * envelope;
        await page.mouse.move(x, y);
        setCursor(page, x, y, false);
        const tailSlow = rawT > 0.7 ? (rawT - 0.7) * 18 : 0;
        await sleep(6 + Math.random() * 10 + tailSlow);
    }
};

// Gentle curved idle cursor nudge so the mouse doesn't sit frozen between actions.
export const idleMouseDrift = async (page: Page): Promise<void> => {
    const bounds =
        page.viewportSize() ||
        (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => null)) ||
        { width: 1200, height: 750 };
    const start = lastMouse.get(page) ?? {
        x: bounds.width * (0.25 + Math.random() * 0.5),
        y: bounds.height * (0.25 + Math.random() * 0.5),
    };
    const angle = Math.random() * Math.PI * 2;
    const dist = 25 + Math.random() * 70;
    const end = {
        x: Math.max(30, Math.min(bounds.width - 30, start.x + Math.cos(angle) * dist)),
        y: Math.max(30, Math.min(bounds.height - 30, start.y + Math.sin(angle) * dist)),
    };
    await moveMouseCurve(page, start, end, {
        steps: 6 + Math.floor(Math.random() * 5),
        curveScale: 0.7,
        driftScale: 0.5,
    });
    setCursor(page, end.x, end.y, false);
};

// Scroll in multiple wheel ticks with an asymmetric inertia curve (fast flick, gentle coast).
export const humanScroll = async (page: Page, dy: number): Promise<void> => {
    const absDy = Math.abs(dy);
    if (absDy < 1) return;
    const steps = Math.max(4, Math.min(18, Math.round(absDy / 70) + Math.floor(Math.random() * 4)));
    const progress = asymmetricCurve(steps, 1.1, 2.4);
    let sent = 0;
    for (let i = 0; i < steps; i++) {
        const target = i === steps - 1 ? dy : Math.round(dy * progress[i]);
        const delta = target - sent;
        if (delta !== 0) {
            await page.mouse.wheel(0, delta);
            sent += delta;
        }
        if (i < steps - 1) {
            const decay = (i / steps) * 28;
            await sleep(14 + Math.random() * 18 + decay);
        }
    }
};

// Move the cursor along an asymmetric curved path to a random point inside the target and click.
export const humanClick = async (
    page: Page,
    target: Locator | ElementHandle<Element>,
    timeout = 10000
): Promise<void> => {
    await target.scrollIntoViewIfNeeded({ timeout });
    const box = "dispose" in target
        ? await target.boundingBox()
        : await target.boundingBox({ timeout });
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

    if (dist > 150 && Math.random() < 0.25) {
        // Carry momentum slightly past the target, pause, then micro-curve back.
        const nx = -dy / dist;
        const ny = dx / dist;
        const over = {
            x: endX + (dx / dist) * (6 + Math.random() * 10) + nx * ((Math.random() - 0.5) * 8),
            y: endY + (dy / dist) * (6 + Math.random() * 10) + ny * ((Math.random() - 0.5) * 8),
        };
        await moveMouseCurve(page, start, over);
        await sleep(35 + Math.random() * 45);
        await moveMouseCurve(page, over, { x: endX, y: endY }, {
            steps: 5 + Math.floor(Math.random() * 4),
            curveScale: 0.6,
            driftScale: 0.3,
        });
    } else {
        await moveMouseCurve(page, start, { x: endX, y: endY });
    }

    setCursor(page, endX, endY, false);
    await sleep(40 + Math.random() * 80);
    setCursor(page, endX, endY, true);
    await page.mouse.down();
    await sleep(35 + Math.random() * 60);
    await page.mouse.up();
    setCursor(page, endX, endY, false);
};

const QWERTY_NEIGHBORS: Record<string, string> = {
    a: "qwsz", b: "vghn", c: "xdfv", d: "erfcxs", e: "wsdr",
    f: "rtgvcd", g: "tyhbvf", h: "yujnbg", i: "ujko", j: "uikmnh",
    k: "iolmj", l: "opk", m: "njk", n: "bhjm", o: "iklp",
    p: "ol", q: "wa", r: "edft", s: "awedxz", t: "rfgy",
    u: "yhji", v: "cfgb", w: "qase", x: "zsdc", y: "tghu", z: "asx",
};

const isLowerLetter = (ch: string) =>
    ch.length === 1 && ch >= "a" && ch <= "z";

const isAsciiKey = (ch: string) =>
    ch.length === 1 && ch >= " " && ch <= "~";

const pressKeyWithHold = async (page: Page, key: string): Promise<void> => {
    await page.keyboard.down(key);
    try {
        await sleep(35 + Math.random() * 65);
    } finally {
        await page.keyboard.up(key);
    }
};

// Type text with realistic per-key hold times, occasional key rollover,
// word/sentence pauses, and rare QWERTY typos corrected with Backspace.
export const humanType = async (
    page: Page,
    text: string,
    options?: { typos?: boolean }
): Promise<void> => {
    const chars = Array.from(String(text ?? ""));
    const allowTypos = options?.typos ?? true;
    let justTypoed = false;

    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];

        // Occasional single-character QWERTY typo + reaction pause + Backspace
        if (
            allowTypos &&
            !justTypoed &&
            i > 0 &&
            i < chars.length - 1 &&
            isLowerLetter(ch) &&
            Math.random() < 0.035
        ) {
            const neighbors = QWERTY_NEIGHBORS[ch];
            const wrong = neighbors[Math.floor(Math.random() * neighbors.length)];
            await pressKeyWithHold(page, wrong);
            await sleep(110 + Math.random() * 150);
            await pressKeyWithHold(page, "Backspace");
            await sleep(55 + Math.random() * 90);
            justTypoed = true;
        } else {
            justTypoed = false;
        }

        // Occasional key rollover: press next distinct lowercase letter before releasing current
        const next = i + 1 < chars.length ? chars[i + 1] : "";
        let lastChar = ch;
        if (
            next &&
            isLowerLetter(ch) &&
            isLowerLetter(next) &&
            ch !== next &&
            Math.random() < 0.22
        ) {
            let firstDown = false;
            let secondDown = false;
            try {
                await page.keyboard.down(ch);
                firstDown = true;
                await sleep(30 + Math.random() * 40);
                await page.keyboard.down(next);
                secondDown = true;
                await sleep(15 + Math.random() * 30);
                await page.keyboard.up(ch);
                firstDown = false;
                await sleep(25 + Math.random() * 45);
                await page.keyboard.up(next);
                secondDown = false;
            } finally {
                if (firstDown) await page.keyboard.up(ch).catch(() => {});
                if (secondDown) await page.keyboard.up(next).catch(() => {});
            }
            i++;
            lastChar = next;
        } else if (ch === "\n") {
            await pressKeyWithHold(page, "Enter");
        } else if (isAsciiKey(ch)) {
            await pressKeyWithHold(page, ch);
        } else {
            await page.keyboard.insertText(ch);
        }

        // Inter-key, word, and sentence pauses
        if (i < chars.length - 1) {
            let delay = 35 + Math.random() * 75;
            if (lastChar === " ") delay += 40 + Math.random() * 110;
            else if (/[,;:]/.test(lastChar)) delay += 80 + Math.random() * 140;
            else if (/[.!?\n]/.test(lastChar)) delay += 160 + Math.random() * 260;
            else if (Math.random() < 0.04) delay += 160 + Math.random() * 220;
            await sleep(delay);
        }
    }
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
            await humanType(page, input.text);
            if (input.enter) {
                await sleep(80 + Math.random() * 140);
                await pressKeyWithHold(page, "Enter");
            }
            return "typed";
        }
        case "press":
            await pressKeyWithHold(page, input.key);
            return "pressed";
        case "scroll":
            await humanScroll(page, input.dy);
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
    if (Math.random() < 0.35) {
        await idleMouseDrift(agent.page).catch(() => {});
    }
    await humanPause();
    return { result, ...(await observe(agents, username)) };
};
