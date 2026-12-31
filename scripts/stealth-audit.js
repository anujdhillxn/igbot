#!/usr/bin/env node
// Weekly stealth & Instagram BotDetection signal audit for igbot.
// Checks:
//   1. Source hygiene (no DOM markers, pressSequentially, stealth shims, or test flags).
//   2. Live browser self-audit using igbot's exact Xvfb + patchright + ANGLE/EGL persistent config.
//   3. Passive diff of Instagram's BD*SignalCollector / BotDetection JS modules vs saved baseline.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { chromium } = require("patchright");

const ROOT = path.resolve(__dirname, "..");
const BASELINE_PATH = path.join(ROOT, "media", "stealth-baseline.json");
const UPDATE_BASELINE = process.argv.includes("--update-baseline");

const FORBIDDEN_PATTERNS = [
    { name: "data-igbot-* DOM attribute", re: /data-igbot-/ },
    { name: "<igbot-cursor> injection", re: /igbot-cursor/ },
    { name: "pressSequentially", re: /pressSequentially/ },
    { name: "--deterministic-fetch flag", re: /--deterministic-fetch/ },
    { name: "puppeteer-extra-plugin-stealth", re: /puppeteer-extra-plugin-stealth/ },
    { name: "adblocker-playwright", re: /adblocker-playwright/ },
];

function walkTs(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkTs(full, out);
        else if (entry.name.endsWith(".ts")) out.push(full);
    }
    return out;
}

function auditSource() {
    const issues = [];
    for (const file of walkTs(path.join(ROOT, "src"))) {
        const text = fs.readFileSync(file, "utf8");
        for (const p of FORBIDDEN_PATTERNS) {
            if (p.re.test(text)) {
                issues.push(`${p.name} found in ${path.relative(ROOT, file)}`);
            }
        }
    }
    return issues;
}

function startXvfb() {
    return new Promise((resolve, reject) => {
        const proc = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1920x1080x24", "-nolisten", "tcp"], {
            stdio: ["ignore", "pipe", "pipe"],
        });
        let settled = false;
        let out = "";
        let err = "";
        const fail = (why) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { proc.kill(); } catch (_e) {}
            reject(new Error(`Xvfb failed: ${why}${err.trim() ? ` (${err.trim()})` : ""}`));
        };
        const timer = setTimeout(() => fail("timeout"), 4000);
        proc.stderr.on("data", (c) => { err += c.toString("utf8"); });
        proc.stdout.on("data", (c) => {
            out += c.toString("utf8");
            const m = out.match(/^(\d+)\s*$/m);
            if (m && !settled) {
                settled = true;
                clearTimeout(timer);
                resolve({ display: `:${m[1]}`, proc });
            }
        });
        proc.once("error", (e) => fail(e.message));
        proc.once("exit", (code, sig) => fail(`exit ${sig ?? code}`));
    });
}

async function runLiveAudit() {
    const { snapshot } = require(path.join(ROOT, "dist", "services", "browserTools"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "igbot-stealth-audit-"));
    const xvfb = await startXvfb();
    const collectors = new Set();
    try {
        const ctx = await chromium.launchPersistentContext(dir, {
            channel: process.env.BROWSER_CHANNEL || "chrome",
            headless: false,
            viewport: null,
            env: { ...process.env, DISPLAY: xvfb.display },
            args: [
                "--no-first-run",
                "--window-size=1280,900",
                "--use-gl=angle",
                "--use-angle=gl-egl",
                "--ignore-gpu-blocklist",
            ],
        });
        try {
            const page = ctx.pages()[0] || (await ctx.newPage());
            // Warm up history + run CDP leak and DOM mutation checks on a neutral page first.
            await page.goto("https://example.com", { waitUntil: "domcontentloaded", timeout: 15000 });
            const cdpLeaked = await page.evaluate(() => {
                let leaked = false;
                const e = new Error();
                Object.defineProperty(e, "stack", { get() { leaked = true; return ""; } });
                console.debug(e);
                return leaked;
            });

            // Verify WebGL with cold-GPU retry.
            let webgl = null;
            for (let i = 0; i < 6; i++) {
                webgl = await page.evaluate(() => {
                    const read = (kind) => {
                        const c = document.createElement("canvas");
                        const gl = c.getContext(kind);
                        const dbg = gl && gl.getExtension("WEBGL_debug_renderer_info");
                        return dbg ? { vendor: gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL), renderer: gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) } : null;
                    };
                    return { gl1: read("webgl"), gl2: read("webgl2") };
                });
                if (webgl.gl1?.renderer && webgl.gl2?.renderer) break;
                await new Promise((r) => setTimeout(r, 400));
            }

            // Capture Instagram's BD*SignalCollector / BotDetection module names passively.
            page.on("response", async (res) => {
                try {
                    const ct = res.headers()["content-type"] || "";
                    if (!ct.includes("javascript")) return;
                    const text = await res.text();
                    if (!text.includes("BDClientSignal") && !text.includes("BotDetection")) return;
                    for (const m of text.matchAll(/__d\("([^"]+)"/g)) {
                        if (/^(BD|BotDetection|SignalCollection|SignalCollector|KeyDownUp|LoginCIPCanvas|CIPCanvas)/.test(m[1])) {
                            collectors.add(m[1]);
                        }
                    }
                } catch (_e) {}
            });

            await page.goto("https://www.instagram.com/", { waitUntil: "networkidle", timeout: 30000 }).catch(() => {});
            await page.waitForTimeout(2000);

            // Verify snapshot causes zero DOM mutations on the live page.
            await page.evaluate(() => {
                window.__auditMuts = 0;
                window.__auditObs = new MutationObserver((list) => {
                    for (const m of list) {
                        if (m.attributeName && m.attributeName.startsWith("data-igbot")) window.__auditMuts++;
                    }
                });
                window.__auditObs.observe(document.documentElement, { attributes: true, subtree: true });
            });
            await snapshot(page);
            const igbotMuts = await page.evaluate(() => {
                window.__auditObs?.disconnect();
                return window.__auditMuts || 0;
            });

            const signals = await page.evaluate(async () => {
                const v = document.createElement("video");
                return {
                    webdriver: navigator.webdriver,
                    ua: navigator.userAgent,
                    hasChrome: !!window.chrome,
                    outer: [window.outerWidth, window.outerHeight],
                    inner: [window.innerWidth, window.innerHeight],
                    screen: [screen.width, screen.height],
                    historyLen: history.length,
                    plugins: navigator.plugins.length,
                    mimeTypes: navigator.mimeTypes.length,
                    notifPerm: Notification.permission,
                    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
                    h264: v.canPlayType('video/mp4; codecs="avc1.42E01E"'),
                    aac: v.canPlayType('audio/mp4; codecs="mp4a.40.2"'),
                };
            });

            return { cdpLeaked, webgl, igbotMuts, signals, collectors: Array.from(collectors).sort() };
        } finally {
            await ctx.close();
        }
    } finally {
        xvfb.proc.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

(async () => {
    const failures = [];
    const srcIssues = auditSource();
    failures.push(...srcIssues);

    const live = await runLiveAudit();
    const s = live.signals;
    if (s.webdriver !== false) failures.push(`navigator.webdriver is ${s.webdriver}`);
    if (live.cdpLeaked) failures.push("CDP Runtime.enable stack-getter leak detected");
    if (/HeadlessChrome/i.test(s.ua)) failures.push(`HeadlessChrome in UA: ${s.ua}`);
    if (!s.hasChrome) failures.push("window.chrome missing");
    if (s.screen[0] < s.outer[0] || s.screen[1] < s.outer[1]) failures.push(`outer ${s.outer} exceeds screen ${s.screen}`);
    if (s.outer[0] < s.inner[0] || s.outer[1] < s.inner[1]) failures.push(`inner ${s.inner} exceeds outer ${s.outer}`);
    if (s.historyLen < 2) failures.push(`history.length too low (${s.historyLen})`);
    if (!live.webgl?.gl1?.renderer || /swiftshader|llvmpipe/i.test(live.webgl.gl1.renderer))
        failures.push(`WebGL1 not hardware: ${JSON.stringify(live.webgl?.gl1)}`);
    if (!live.webgl?.gl2?.renderer || /swiftshader|llvmpipe/i.test(live.webgl.gl2.renderer))
        failures.push(`WebGL2 not hardware: ${JSON.stringify(live.webgl?.gl2)}`);
    if (!s.h264 || !s.aac) failures.push(`Media codecs missing: h264=${s.h264}, aac=${s.aac}`);
    if (live.igbotMuts > 0) failures.push(`snapshot() caused ${live.igbotMuts} data-igbot* DOM mutations`);
    if (live.collectors.length === 0) failures.push("Captured 0 Instagram BD* collectors (page may have failed to load JS)");

    let added = [];
    let removed = [];
    let baselineExisted = fs.existsSync(BASELINE_PATH);
    if (baselineExisted) {
        const prev = new Set(JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")).collectors || []);
        const cur = new Set(live.collectors);
        added = live.collectors.filter((x) => !prev.has(x));
        removed = Array.from(prev).filter((x) => !cur.has(x));
    }
    if (!baselineExisted || (UPDATE_BASELINE && live.collectors.length > 0)) {
        fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
        fs.writeFileSync(
            BASELINE_PATH,
            JSON.stringify({ updatedAt: new Date().toISOString(), collectors: live.collectors }, null, 2) + "\n"
        );
    }

    const report = {
        ok: failures.length === 0,
        failures,
        signals: {
            webdriver: s.webdriver,
            cdpLeaked: live.cdpLeaked,
            ua: s.ua,
            geometry: { screen: s.screen, outer: s.outer, inner: s.inner },
            webgl: live.webgl.gl1?.renderer,
            historyLen: s.historyLen,
            codecs: { h264: s.h264, aac: s.aac },
            tz: s.tz,
        },
        instagramCollectors: {
            count: live.collectors.length,
            baselineInitialized: !baselineExisted,
            added,
            removed,
        },
    };
    console.log(JSON.stringify(report, null, 2));
    process.exit(failures.length === 0 ? 0 : 1);
})().catch((e) => {
    console.error("AUDIT ERROR:", e);
    process.exit(1);
});
