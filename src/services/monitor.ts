import http from "http";
import { Page } from "patchright";
import { WebSocket, WebSocketServer } from "ws";
import { IAgent } from "../types/logic";
import { getCursor, humanType, setCursor } from "./browserTools";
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
    let lastCursor = "";
    let keyQueue: Promise<unknown> = Promise.resolve();

    const enqueueKey = (fn: () => Promise<unknown>) => {
        keyQueue = keyQueue.then(fn, fn).catch(() => {});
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
            case "click":
                setCursor(page, msg.x, msg.y, false);
                return ignore(page.mouse.click(msg.x, msg.y, { delay: 35 + Math.random() * 60 }));
            case "move":
                setCursor(page, msg.x, msg.y, false);
                return ignore(page.mouse.move(msg.x, msg.y));
            case "scroll": return ignore(page.mouse.wheel(msg.x, msg.y));
            case "key": return enqueueKey(() => page.keyboard.press(msg.key, { delay: 35 + Math.random() * 65 }));
            case "text": return enqueueKey(() => humanType(page, msg.text, { typos: false }));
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
                const size =
                    page.viewportSize() ||
                    (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => null));
                const cursor = getCursor(page) || null;
                const cursorKey = cursor ? `${Math.round(cursor.x)},${Math.round(cursor.y)},${cursor.down ? 1 : 0}` : "";
                let url = "";
                try { url = page.url(); } catch (_e) {}
                if (open && ws.readyState === WebSocket.OPEN && (data !== lastFrame || cursorKey !== lastCursor) && size) {
                    lastFrame = data;
                    lastCursor = cursorKey;
                    ws.send(JSON.stringify({ data, mime: "image/png", width: size.width, height: size.height, url, cursor }));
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
