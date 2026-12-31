import http from "http";
import { Page } from "playwright";
import { WebSocket, WebSocketServer } from "ws";
import { IAgent } from "../types/logic";
import { fromOwnPages } from "./ownPages";

// Live view of an account's browser at /monitor: streams screenshots of the page
// and replays the viewer's clicks, scrolls and keys, so a person can watch the
// agent or finish a security check from anywhere.

export const startMonitorServer = (
    server: http.Server,
    agents: Record<string, IAgent>
) => {
    const wss = new WebSocketServer({ server, verifyClient: ({ req }: { req: http.IncomingMessage }) => fromOwnPages(req) });
    wss.on("connection", (ws, req) => {
        const { pathname } = new URL(req.url || "", "http://localhost");
        const username = decodeURIComponent(pathname.split("/").pop() || "");
        const agent = agents[username];
        if (!agent || agent.page.isClosed()) return ws.close(1008, "Agent not running");
        watch(agent.page, ws);
    });
};

const watch = (page: Page, ws: WebSocket) => {
    // Keep the agent's desktop viewport untouched; viewers scale the stream to fit
    // their own screen so narrow devices don't break Instagram's desktop layout.
    let open = true;
    let lastFrame = "";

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
        }
    });

    // Screenshots of the page itself rather than Chrome's screencast.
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
                if (!open || ws.readyState !== WebSocket.OPEN) break;
                const shot = await page.screenshot({ type: "png", timeout: 5000, animations: "allow", caret: "initial" });
                const data = shot.toString("base64");
                const size = page.viewportSize();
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
