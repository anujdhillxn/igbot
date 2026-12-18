import express, { Request, Response } from "express";
import { IAccount } from "../types/model";
import Account from "../models/account";
import {
    changePageSize,
    postImages,
    postVideo,
    scrapePosts,
    startAgent,
    startFollowing,
    stopAgent,
} from "../services/agent";
import { findAccount } from "../services/account";
import { act, observe } from "../services/browserTools";
import { runGoal } from "../services/goalAgent";

const router = express.Router();

router.get("/status/:username", async (req: Request, res: Response) => {
    try {
        if (!req.app.locals.agents[req.params.username]) {
            return res.status(404).json({ message: "Agent not running." });
        }
        const { browser, context, page, ...agent } =
            req.app.locals.agents[req.params.username];
        return res.status(200).json({
            ...agent,
            url: page.url(),
            jobs: req.app.locals.agents[req.params.username].jobs.map((job) => {
                return {
                    id: job.id,
                    type: job.type,
                    expectedExecution: job.expectedExecution,
                };
            }),
        });
    } catch (err: any) {
        res.status(500).json({ message: err.message });
    }
});

router.post("/stop", async (req: Request, res: Response) => {
    try {
        const { message } = await stopAgent(
            req.app.locals.agents,
            req.body.username
        );
        res.status(200).json(message);
    } catch (err: any) {
        res.status(500).json({ message: err.message });
    }
});

router.post("/start", async (req: Request, res: Response) => {
    try {
        const { message } = await startAgent(
            req.app.locals.agents,
            req.body.username,
            req.body.headless === true,
            req.body.width || 1280,
            req.body.height || 900
        );
        res.status(200).json(message);
    } catch (err: any) {
        res.status(500).json({ message: err.message });
    }
});

// Body: { username, goal, maxTurns? }. Claude drives the agent's browser toward the goal.
router.post("/goal", async (req: Request, res: Response) => {
    try {
        res.status(200).json(
            await runGoal(
                req.app.locals.agents,
                req.body.username,
                req.body.goal,
                req.body.maxTurns
            )
        );
    } catch (err: any) {
        res.status(500).json({ message: err.message });
    }
});

// The browser as tools for an outside model: look at the page, then act on it.
router.get("/observe/:username", async (req: Request, res: Response) => {
    try {
        res.status(200).json(
            await observe(req.app.locals.agents, req.params.username)
        );
    } catch (err: any) {
        res.status(500).json({ message: err.message });
    }
});

// Body: { username, action, input }, e.g. { action: "click", input: { id: 4 } }.
router.post("/act", async (req: Request, res: Response) => {
    try {
        res.status(200).json(
            await act(
                req.app.locals.agents,
                req.body.username,
                req.body.action,
                req.body.input
            )
        );
    } catch (err: any) {
        res.status(500).json({ message: err.message });
    }
});

router.post("/changePageSize", async (req: Request, res: Response) => {
    try {
        const { message } = await changePageSize(
            req.app.locals.agents,
            req.body.username,
            req.body.width,
            req.body.height
        );
        res.status(200).json(message);
    } catch (err: any) {
        res.status(500).json({ message: err.message });
    }
});

router.post("/startFollow", async (req: Request, res: Response) => {
    res.status(200).json(
        await startFollowing(req.app.locals.agents, req.body.username, 10)
    );
});

router.post("/postImages", async (req: Request, res: Response) => {
    res.status(200).json(
        await postImages(
            req.app.locals.agents,
            req.body.username,
            req.body.imagesPerPostLow,
            req.body.imagesPerPostHigh
        )
    );
});

router.post("/postVideo", async (req: Request, res: Response) => {
    res.status(200).json(
        await postVideo(req.app.locals.agents, req.body.username)
    );
});

router.post("/scrapePosts", async (req: Request, res: Response) => {
    res.status(200).json(
        await scrapePosts(req.app.locals.agents, req.body.username)
    );
});

export default router;
