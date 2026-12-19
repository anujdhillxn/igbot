import http from "http";
import { Page } from "playwright";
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
        if (!agent) return ws.close(1008, "Agent not running");
        watch(agent.page, ws);
    });
};

const watch = (page: Page, ws: WebSocket) => {
    // The viewer's screen sets the page size while they watch; the agent's own
    // size comes back when they leave.
    const original = page.viewportSize();
    const fit = (width: number, height: number) => {
        if (!Number.isFinite(width) || !Number.isFinite(height)) return Promise.resolve();
        return page.setViewportSize({
            width: Math.round(Math.min(2560, Math.max(320, width))),
            height: Math.round(Math.min(1600, Math.max(400, height))),
        });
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
            case "resize": return ignore(fit(msg.width, msg.height));
        }
    });

    // Screenshots of the page itself rather than Chrome's screencast, which
    // captures the window and stops lining up with clicks once it's resized.
    let open = true;
    let lastFrame = "";
    (async () => {
        while (open && ws.readyState === ws.OPEN) {
            const started = Date.now();
            try {
                const shot = await page.screenshot({ type: "jpeg", quality: 75, timeout: 5000, animations: "allow", caret: "initial" });
                const data = shot.toString("base64");
                const size = page.viewportSize();
                if (data !== lastFrame && size) {
                    lastFrame = data;
                    ws.send(JSON.stringify({ data, width: size.width, height: size.height }));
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
        if (original) page.setViewportSize(original).catch(() => {});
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
