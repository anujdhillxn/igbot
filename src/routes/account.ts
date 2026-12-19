import express, { Request, Response } from "express";
import Account from "../models/account";

// Instagram logins. Passwords are write-only: no route returns them.
const router = express.Router();
const PUBLIC = { _id: 0, username: 1 };

const handle =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
        try {
            await fn(req, res);
        } catch (err: any) {
            res.status(500).json({ message: err.message });
        }
    };

router.get("/", handle(async (_req, res) => {
    res.json(await Account.find({}, PUBLIC).lean());
}));

router.get("/:username", handle(async (req, res) => {
    const account = await Account.findOne({ username: req.params.username }, PUBLIC).lean();
    if (!account) return res.status(404).json({ message: "Account not found." });
    res.json(account);
}));

// Body: { username, password }
router.post("/", handle(async (req, res) => {
    const { username, password } = req.body;
    if (typeof username !== "string" || typeof password !== "string" || !username || !password)
        return res.status(400).json({ message: "username and password are required." });
    if (await Account.exists({ username }))
        return res.status(409).json({ message: "Account already exists." });
    await Account.create({ username, password });
    res.status(201).json({ username });
}));

// Body: { password }
router.patch("/:username", handle(async (req, res) => {
    if (typeof req.body.password !== "string" || !req.body.password)
        return res.status(400).json({ message: "password is required." });
    const result = await Account.updateOne({ username: req.params.username }, { $set: { password: req.body.password } });
    if (!result.matchedCount) return res.status(404).json({ message: "Account not found." });
    res.json({ username: req.params.username });
}));

router.delete("/:username", handle(async (req, res) => {
    await Account.deleteOne({ username: req.params.username });
    res.json({ message: "Deleted account." });
}));

export default router;
