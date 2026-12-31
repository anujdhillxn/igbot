import express, { Request, Response } from "express";
import Account from "../models/account";
import { agentStatusOf, isManual, setManual, startAgent, stopAgent } from "../services/agent";
import { act, observe } from "../services/browserTools";
import { resolve } from "../services/handoff";
import { runGoal } from "../services/goalAgent";
import { pump } from "../services/review/queue";

const router = express.Router();

const handle =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
        try {
            await fn(req, res);
        } catch (err: any) {
            res.status(500).json({ message: err.message });
        }
    };

const currentUrl = (agent?: { page: { url(): string } }) => {
    try {
        return agent ? agent.page.url() : null;
    } catch (_e) {
        return null;
    }
};

// Every account with its agent's state (no passwords), for the monitor's tabs.
router.get("/", handle(async (req, res) => {
    const accounts = await Account.find({}, { username: 1 }).lean();
    const agents = req.app.locals.agents;
    res.json(accounts.map(({ username }) => ({
        username,
        status: agentStatusOf(agents, username),
        needs: agents[username]?.needs ?? null,
        manual: isManual(username),
        url: currentUrl(agents[username]),
    })));
}));

router.post("/manual", handle(async (req, res) => {
    const username = req.body.username;
    if (typeof username !== "string" || !username)
        return res.status(400).json({ message: "username is required." });
    const manual = setManual(username, !!req.body.manual);
    if (!manual) pump(req.app.locals.agents, username);
    res.json({ username, manual });
}));

// Body: { username }. You've dealt with what the account was waiting for; it carries on.
router.post("/resolve", handle(async (req, res) => {
    await resolve(req.app.locals.agents, req.body.username);
    pump(req.app.locals.agents, req.body.username);
    res.json({ username: req.body.username, status: agentStatusOf(req.app.locals.agents, req.body.username) });
}));

router.get("/status/:username", handle(async (req, res) => {
    const agent = req.app.locals.agents[req.params.username];
    if (!agent) return res.status(404).json({ message: "Agent not running.", manual: isManual(req.params.username) });
    res.json({ status: agent.status, manual: isManual(req.params.username), url: currentUrl(agent) });
}));

// Body: { username, width?, height? }. Chrome runs headed on a private Xvfb display; watch it in the monitor.
router.post("/start", handle(async (req, res) => {
    const { code, message } = await startAgent(
        req.app.locals.agents,
        req.body.username,
        req.body.width || 1280,
        req.body.height || 900
    );
    // 2 = waiting on a security check, which is a start, not a failure.
    res.status(code === 1 ? 400 : 200).json(message);
}));

router.post("/stop", handle(async (req, res) => {
    const { message } = await stopAgent(req.app.locals.agents, req.body.username);
    res.json(message);
}));

// Body: { username, goal, maxTurns? }. Claude drives the agent's browser toward the goal.
// An operator interface: don't use it to publish drafts that haven't been approved.
router.post("/goal", handle(async (req, res) => {
    res.json(await runGoal(req.app.locals.agents, req.body.username, req.body.goal, req.body.maxTurns));
}));

// The browser as tools for an outside model (Saambha): look at the page, then act on it.
router.get("/observe/:username", handle(async (req, res) => {
    res.json(await observe(req.app.locals.agents, req.params.username));
}));

// Body: { username, action, input }, e.g. { action: "click", input: { id: 4 } }.
router.post("/act", handle(async (req, res) => {
    res.json(await act(req.app.locals.agents, req.body.username, req.body.action, req.body.input));
}));

export default router;
