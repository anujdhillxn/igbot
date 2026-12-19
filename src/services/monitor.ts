import http from "http";
import { CDPSession, Page } from "playwright";
import { WebSocket, WebSocketServer } from "ws";
import { IAgent } from "../types/logic";

// Live view of an account's browser at /monitor: streams screenshots of the page
// and replays the viewer's clicks, scrolls and keys, so a person can watch the
// agent or finish a security check from anywhere.

export const startMonitorServer = (
    server: http.Server,
    agents: Record<string, IAgent>
) => {
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws, req) => {
        const { pathname } = new URL(req.url || "", "http://localhost");
        const username = decodeURIComponent(pathname.split("/").pop() || "");
        const agent = agents[username];
        if (!agent || agent.page.isClosed()) return ws.close(1008, "Agent not running");
        watch(agent.page, ws);
    });
};

const watch = (page: Page, ws: WebSocket) => {
    // The viewer's screen sets the page size while they watch; the agent's own
    // size comes back when they leave.
    const original = page.viewportSize();
    let cdp: CDPSession | null = null;
    const activeCdp = (): CDPSession | null => cdp;
    let cssSize = original;
    let currentScale = 1;
    let open = true;
    let lastFrame = "";
    let resizing = Promise.resolve();
    const fit = (width: number, height: number, dpr = 1) => {
        if (!Number.isFinite(width) || !Number.isFinite(height)) return Promise.resolve();
        const w = Math.round(Math.min(2560, Math.max(320, width)));
        const h = Math.round(Math.min(1600, Math.max(400, height)));
        const scale = Number.isFinite(dpr) ? Math.min(2, Math.max(1, dpr)) : 1;
        resizing = resizing.then(async () => {
            if (!open) return;
            cssSize = { width: w, height: h };
            currentScale = scale;
            await page.setViewportSize({ width: w, height: h });
            if (scale > 1) {
                cdp = cdp || await page.context().newCDPSession(page);
                await cdp.send("Emulation.setDeviceMetricsOverride", {
                    width: w,
                    height: h,
                    deviceScaleFactor: scale,
                    mobile: false,
                });
            } else if (cdp) {
                await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
            }
            lastFrame = "";
        }).catch(() => {});
        return resizing;
    };

    ws.on("message", (data) => {
        let msg: any;
        try {
            msg = JSON.parse(String(data));
        } catch (_e) {
            return;
        }
        const ignore = (p: Promise<unknown>) => p.catch(() => {});
        switch (msg.type) {
            case "click": return ignore(page.mouse.click(msg.x, msg.y));
            case "move": return ignore(page.mouse.move(msg.x, msg.y));
            case "scroll": return ignore(page.mouse.wheel(msg.x, msg.y));
            case "key": return ignore(page.keyboard.press(msg.key));
            case "text": return ignore(page.keyboard.insertText(msg.text));
            case "resize": return ignore(fit(msg.width, msg.height, msg.dpr));
        }
    });

    // Screenshots of the page itself rather than Chrome's screencast, which
    // captures the window and stops lining up with clicks once it's resized.
    (async () => {
        while (open && ws.readyState === ws.OPEN) {
            const started = Date.now();
            try {
                // Drop capture work while a slow viewer still has a frame queued.
                // Otherwise old screenshots accumulate and interactions appear frozen.
                if (ws.bufferedAmount > 0) {
                    await new Promise((r) => setTimeout(r, 100));
                    continue;
                }
                await resizing;
                if (!open || ws.readyState !== WebSocket.OPEN) break;
                const session = activeCdp();
                let data: string;
                if (currentScale > 1 && session) {
                    const shot = await session.send("Page.captureScreenshot", { format: "png" });
                    data = shot.data;
                } else {
                    const shot = await page.screenshot({ type: "png", timeout: 5000, animations: "allow", caret: "initial" });
                    data = shot.toString("base64");
                }
                const size = cssSize || page.viewportSize();
                let url = "";
                try { url = page.url(); } catch (_e) {}
                if (open && ws.readyState === WebSocket.OPEN && data !== lastFrame && size) {
                    lastFrame = data;
                    ws.send(JSON.stringify({ data, mime: "image/png", width: size.width, height: size.height, url }));
                }
            } catch (_e) {
                // Page busy or navigating; try again on the next tick.
            }
            // Up to about 10 frames a second.
            await new Promise((r) => setTimeout(r, Math.max(0, 100 - (Date.now() - started))));
        }
    })();

    ws.on("close", () => {
        open = false;
        (async () => {
            await resizing.catch(() => {});
            const session = activeCdp();
            if (session) {
                await session.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
                await session.detach().catch(() => {});
                cdp = null;
            }
            if (original) await page.setViewportSize(original).catch(() => {});
        })();
    });
};

// Draws the mouse position into the page, so the live view shows where the
// agent (or the viewer) is pointing.
export const installCursor = (page: Page) =>
    page.addInitScript(() => {
        if (window !== window.parent) return;
        window.addEventListener("DOMContentLoaded", () => {
            const dot = document.createElement("igbot-cursor");
            const style = document.createElement("style");
            style.textContent = `igbot-cursor { pointer-events: none; position: fixed; top: 0; left: 0; z-index: 2147483647;
                width: 20px; height: 20px; margin: -10px 0 0 -10px; border: 1px solid white; border-radius: 10px;
                background: rgba(0,0,0,.4); transition: background .2s; }
              igbot-cursor.down { transition: none; background: rgba(0,0,0,.9); }`;
            document.head.appendChild(style);
            document.body.appendChild(dot);
            const track = (e: MouseEvent) => {
                dot.style.left = e.clientX + "px";
                dot.style.top = e.clientY + "px";
                dot.classList.toggle("down", e.buttons !== 0);
            };
            for (const type of ["mousemove", "mousedown", "mouseup"]) document.addEventListener(type, track as EventListener, true);
        });
    });
