import { AgentStatus, IAgent, IMessage } from "../types/logic";
import {
    MAX_FOLDER_SIZE,
    VIDEOS_DIR,
    downloadVideo,
    getVideoName,
    installMouseHelper,
    matchesOldVideo,
    randomIntegerBetween,
    sleep,
} from "./utils";
import { chromium } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { PlaywrightBlocker } from "@ghostery/adblocker-playwright";
chromium.use(StealthPlugin());
import * as fs from "fs";
import * as path from "path";
import { editAccount, findAccount } from "./account";
import { randomUUID } from "crypto";
import { generateCaption } from "./text";
import {
    downloadImage,
    getImage,
    IMAGES_DIR,
    insertImage,
    matchesAnyImage,
} from "./image";
import { getLogger } from "./logger";
import { runGoal } from "./goalAgent";
import {
    dismissPrompts,
    handOff,
    isSecurityCheck,
    loadSession,
    saveSession,
} from "./handoff";
import { Server, WebSocket } from "ws";

export const setAgentProperties = (
    agents: Record<string, IAgent>,
    username: string,
    newValue: Partial<IAgent>
) => {
    agents[username] = {
        ...agents[username],
        ...newValue,
    };
};

export const createNewMonitor = async (
    agents: Record<string, IAgent>,
    ws: WebSocket,
    username: string
) => {
    try {
        if (!(username in agents)) {
            console.log(`Agent ${username} is not active.`);
            return;
        }
    } catch (e) {
        console.log(`Agent ${username} is not active.`);
        return;
    }
    const { page } = agents[username];
    const pathName = `/monitor/${username}`;
    console.log(`A client connected to ${pathName}`);
    ws.on("message", (data: string) => {
        let msg: any;
        try {
            msg = JSON.parse(data);
        } catch (_e) {
            return;
        }
        const { x, y, type, key, text } = msg;
        const done = (p: Promise<unknown>) => p.catch(() => {});
        switch (type) {
            case "click":
                done(page.mouse.click(x, y));
                break;
            case "move":
                done(page.mouse.move(x, y));
                break;
            case "scroll":
                done(page.mouse.wheel(x, y));
                break;
            case "key":
                done(page.keyboard.press(key));
                break;
            case "text":
                done(page.keyboard.insertText(text));
                break;
            case "resize":
                done(fitViewport(msg.width, msg.height));
                break;
        }
    });
    // Stream screenshots of the page itself. Chrome's screencast captures the
    // browser window instead, which crops or pads the page once it's resized,
    // so the picture stopped lining up with where clicks land.
    let open = true;
    let lastFrame = "";
    const stream = async () => {
        while (open && ws.readyState === ws.OPEN) {
            const started = Date.now();
            try {
                const shot = await page.screenshot({
                    type: "jpeg",
                    quality: 75,
                    timeout: 5000,
                    animations: "allow",
                    caret: "initial",
                });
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
            await sleep(Math.max(0, 100 - (Date.now() - started)) / 1000);
        }
    };

    // The viewer's screen sets the page size while they watch; the agent's own
    // size comes back when they leave.
    const original = page.viewportSize();
    const fitViewport = async (width: number, height: number) => {
        if (!Number.isFinite(width) || !Number.isFinite(height)) return;
        await page.setViewportSize({
            width: Math.round(Math.min(2560, Math.max(320, width))),
            height: Math.round(Math.min(1600, Math.max(400, height))),
        });
    };

    stream();
    ws.on("close", async () => {
        open = false;
        console.log(`A client disconnected from ${pathName}`);
        if (original) await page.setViewportSize(original).catch(() => {});
    });
    return {
        code: 0,
        message: `Agent ${username}'s monitor started.`,
    };
};

export const stopAgent = async (
    agents: Record<string, IAgent>,
    username: string
): Promise<IMessage> => {
    if (username in agents) {
        await agents[username].browser.close();
        delete agents[username];
    }
    return { code: 0, message: `Stopped agent ${username}` };
};

export const changePageSize = async (
    agents: Record<string, IAgent>,
    username: string,
    width: number,
    height: number
): Promise<IMessage> => {
    const account = await findAccount({ username });
    if (account === null) {
        return { code: 1, message: "Account not found." };
    }
    if (username in agents) {
        if (agents[username].status !== AgentStatus.ERROR)
            return { code: 0, message: "Agent running already." };
    }
    const { page } = agents[username];
    await page.setViewportSize({ width, height });
    return { code: 0, message: "Viewport set successfully." };
};

export const startAgent = async (
    agents: Record<string, IAgent>,
    username: string,
    headless: boolean,
    width: number,
    height: number
): Promise<IMessage> => {
    const account = await findAccount({ username });
    if (account === null) {
        return { code: 1, message: "Account not found." };
    }
    if (username in agents) {
        if (agents[username].status !== AgentStatus.ERROR)
            return { code: 0, message: "Agent running already." };
    }
    const browser = await chromium.launch({
        // Playwright's bundled Chromium has no H.264/AAC, so reels won't play.
        channel: process.env.BROWSER_CHANNEL || "chrome",
        headless,
        args: [
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--disable-setuid-sandbox",
            "--no-first-run",
            "--no-sandbox",
            "--no-zygote",
            "--deterministic-fetch",
            "--disable-features=IsolateOrigins",
            "--disable-site-isolation-trials",
            `--window-size=${width},${height}`,
        ],
    });
    const context = await browser.newContext({
        viewport: { width, height },
        storageState: loadSession(username),
    });
    const page = await context.newPage();
    try {
        const blocker = await PlaywrightBlocker.fromPrebuiltAdsAndTracking(
            fetch
        );
        await blocker.enableBlockingInPage(page);
    } catch (e) {
        console.log("Adblocker unavailable.", e);
    }
    setAgentProperties(agents, username, {
        browser,
        context,
        page,
        status: AgentStatus.STARTING,
        headless,
        jobs: [],
    });
    let keepStatus = false;
    try {
        await installMouseHelper(page);
        //await page.goto("https://codeforces.com");
        await page.goto("https://instagram.com");
        // Instagram has used both name=username/password and name=email/pass.
        const userInput = page
            .locator("input[name=username], input[name=email]")
            .first();
        const passInput = page
            .locator("input[name=password], input[name=pass]")
            .first();
        const needsLogin = await userInput
            .waitFor({ timeout: 10000 })
            .then(() => true)
            .catch(() => false);
        if (needsLogin) {
            await userInput.pressSequentially(username, { delay: 80 });
            await passInput.pressSequentially(account.password, { delay: 80 });
            await passInput.press("Enter");
        }
        // Instagram may redirect to a security check a few seconds after the
        // login, so wait until it's clearly logged in or clearly being checked.
        const loggedIn = page
            .locator(
                'svg[aria-label="Home"], svg[aria-label="New post"], a[href="/direct/inbox/"], a[href*="/accounts/onetap"]'
            )
            .first();
        for (let i = 0; i < 45; i++) {
            if (isSecurityCheck(page.url())) break;
            if (page.url().includes("/accounts/onetap")) break;
            if (await loggedIn.isVisible().catch(() => false)) {
                // Give a late redirect a moment to show up.
                await page.waitForTimeout(2000);
                break;
            }
            await page.waitForTimeout(1000);
        }
        if (isSecurityCheck(page.url())) {
            // Leave the browser open; a person finishes the check, then it carries on.
            keepStatus = true;
            const where = handOff(
                agents,
                username,
                "Instagram is showing a security check."
            );
            return {
                code: 2,
                message: `Agent ${username} is waiting for you: Instagram is showing a security check. ${where}`,
            };
        }
        if (
            page.url().includes("/accounts/login") ||
            (await userInput.isVisible().catch(() => false))
        ) {
            throw new Error("Still on the login page; wrong password?");
        }
        await dismissPrompts(agents[username]);
        await saveSession(agents[username], username);
        return {
            code: 0,
            message: needsLogin
                ? "Agent started."
                : "Agent started with its saved session.",
        };
    } catch (e) {
        console.log(e);
        browser.close();
        delete agents[username];
        return { code: 1, message: "Error while starting agent." };
    } finally {
        if (username in agents && !keepStatus) {
            setAgentProperties(agents, username, {
                status: AgentStatus.IDLE,
            });
        }
    }
};

const notActive = (username: string): IMessage => ({
    code: 1,
    message: `Agent ${username} is not active.`,
});

export const startFollowing = async (
    agents: Record<string, IAgent>,
    username: string,
    required: number
): Promise<IMessage> => {
    if (!(username in agents)) return notActive(username);
    const result = await runGoal(
        agents,
        username,
        `Follow ${required} accounts, one at a time, from the "liked by" lists of posts in the home feed. ` +
            `Skip accounts already followed. Wait 10 to 15 seconds between follows. ` +
            `In done, say how many you followed.`,
        Math.max(40, required * 8)
    );
    return { code: result.code, message: result.message };
};

export const postImages = async (
    agents: Record<string, IAgent>,
    username: string,
    imagesPerPostLow: number,
    imagesPerPostHigh: number,
    caption?: string
): Promise<IMessage> => {
    if (!(username in agents)) return notActive(username);
    const account = await findAccount({ username });
    if (account === null) return { code: 1, message: "Account not found." };
    fs.mkdirSync(IMAGES_DIR, { recursive: true });
    const count = randomIntegerBetween(imagesPerPostLow, imagesPerPostHigh);
    const imageNames = account.images
        .filter((image) => !image.posted)
        .map((image) => image.name)
        .slice(0, Math.min(10, count));
    if (imageNames.length <= 0) return { code: 0, message: "No images found." };
    const imagePaths: string[] = [];
    for (const imageName of imageNames) {
        const storePath = path.join(IMAGES_DIR, imageName + ".jpg");
        const imageBuffer = await getImage(imageName);
        if (imageBuffer) {
            fs.writeFileSync(storePath, imageBuffer);
            imagePaths.push(storePath);
        }
    }
    const text =
        (caption ? caption : await generateCaption(imagePaths.length > 1)) +
        (account.hashtags ? `\n\n\n\n\n${account.hashtags}` : "");
    const result = await runGoal(
        agents,
        username,
        `Create a new Instagram post (a regular post, not a reel or story) with these ${imagePaths.length} image(s), in this order: ${JSON.stringify(imagePaths)}. ` +
            `Keep the default crop and no filters. Use exactly this caption: ${JSON.stringify(text)}. ` +
            `Share it, and call done only once Instagram confirms it was shared.`
    );
    if (result.status === "done") {
        await editAccount(username, {
            images: account.images.map((image) =>
                imageNames.includes(image.name) ? { ...image, posted: true } : image
            ),
        });
    }
    return { code: result.code, message: result.message };
};

export const postVideo = async (
    agents: Record<string, IAgent>,
    username: string,
    caption?: string
): Promise<IMessage> => {
    if (!(username in agents)) return notActive(username);
    const account = await findAccount({ username });
    if (account === null) return { code: 1, message: "Account not found." };
    const userVideosDir = path.join(VIDEOS_DIR, username);
    fs.mkdirSync(userVideosDir, { recursive: true });
    const videos = fs
        .readdirSync(userVideosDir)
        .filter((name) => !account.videos.includes(name))
        .map((name) => path.join(userVideosDir, name))
        .slice(0, 1);
    if (videos.length <= 0) return { code: 0, message: "No videos found." };
    const text =
        (caption ? caption : `Follow @${account.username}`) +
        (account.hashtags ? `\n\n\n\n\n${account.hashtags}` : "");
    const result = await runGoal(
        agents,
        username,
        `Post this video as a reel: ${videos[0]}. Keep the default crop and cover. ` +
            `Use exactly this caption: ${JSON.stringify(text)}. ` +
            `Share it, and call done only once Instagram confirms it was shared.`
    );
    if (result.status === "done") {
        await editAccount(username, {
            videos: [...account.videos, ...videos.map((v) => path.basename(v))],
        });
    }
    return { code: result.code, message: result.message };
};

export const scrapePosts = async (
    agents: Record<string, IAgent>,
    username: string
): Promise<IMessage> => {
    const logger = getLogger(username, "scrapePosts");
    try {
        if (!(username in agents)) {
            return {
                code: 1,
                message: `Agent ${username} is not active.`,
            };
        }
    } catch (e) {
        return {
            code: 1,
            message: `Agent ${username} is not active. ${e}`,
        };
    }
    const { browser, status, headless } = agents[username];
    let scrapeCount = 0;
    if (status === AgentStatus.IDLE) {
        try {
            const account = await findAccount({
                username,
            });
            if (account === null) {
                return {
                    code: 1,
                    message: `Account not found.`,
                };
            }
            if (account.images.length > MAX_FOLDER_SIZE) {
                await editAccount(username, {
                    images: account.images.slice(
                        account.images.length - MAX_FOLDER_SIZE
                    ),
                });
            }
            setAgentProperties(agents, username, {
                status: AgentStatus.SCRAPING,
            });
            const { page } = agents[username];
            await page.goto("https://instagram.com");
            await sleep(5);
            const posts = await page.$$("article");
            logger.info("Posts found - ", posts.length);
            for (const post of posts) {
                const followButton = await post.$(
                    'xpath=.//div[contains(text(), "Follow")]'
                );
                const sponsoredSpan = await post.$(
                    'xpath=.//span[contains(text(), "Sponsored")]'
                );
                if (followButton === null && sponsoredSpan === null) {
                    logger.info("Looking for video...");
                    try {
                        const videoUrl = await post.$eval("video", (el) =>
                            el.getAttribute("src")
                        );
                        if (videoUrl) {
                            const videoPath = path.join(
                                VIDEOS_DIR,
                                username,
                                getVideoName(videoUrl)
                            );
                            if (
                                !matchesOldVideo(
                                    path.join(VIDEOS_DIR, username),
                                    getVideoName(videoUrl)
                                )
                            ) {
                                await downloadVideo(videoUrl, videoPath);
                            }
                        }
                    } catch (e) {
                        logger.info("Video not found. Looking for image...");
                        try {
                            const [, image] = await post.$$("img");
                            if (!image) throw new Error("No image found.");
                            const imageUrl = await image.evaluate((tag) =>
                                tag.getAttribute("src")
                            );
                            if (imageUrl) {
                                logger.info("Downloading from", imageUrl);
                                const imageBlob = await downloadImage(imageUrl);
                                const imageName = randomUUID();
                                if (
                                    !(await matchesAnyImage(
                                        imageBlob,
                                        account.images.map(
                                            (image) => image.name
                                        )
                                    ))
                                ) {
                                    await insertImage(imageName, imageBlob);
                                    await editAccount(username, {
                                        images: [
                                            ...account.images,
                                            { name: imageName, posted: false },
                                        ],
                                    });
                                    logger.info("Image inserted");
                                    scrapeCount++;
                                } else {
                                    logger.info("Image already exists.");
                                }
                            }
                        } catch (e) {
                            logger.info(
                                "Image not found. Skipping to next article."
                            );
                        }
                    }
                }
            }
            return {
                code: 0,
                message: `Successfully scraped ${scrapeCount} posts for ${username}.`,
            };
        } catch (e) {
            console.log(`Unable to scrape from ${username}. ${e}`);
            return {
                code: 1,
                message: `Unable to scrape. ${e}`,
            };
        } finally {
            setAgentProperties(agents, username, {
                status: AgentStatus.IDLE,
            });
        }
    } else {
        return {
            code: 1,
            message: `Agent ${username} is not idle.`,
        };
    }
};
