import express from 'express';
import os from 'os';
import Account from '../models/account';
import * as store from '../services/review/store';
import { jobs } from '../services/review/queue';
import { summarizeAccount } from '../services/mobile';
import { agentStatusOf } from '../services/agent';

const router = express.Router();
router.get('/discover', (_req, res) => res.json({ service: 'igbot', apiVersion: 1, name: os.hostname() }));
router.get('/inbox', async (req, res) => {
    try {
        const accounts = await Account.find({}, { username: 1 }).lean();
        const inbox = accounts.map(({ username }) => summarizeAccount(username, agentStatusOf(req.app.locals.agents, username),
            store.list(username), store.listComments(username), store.suggestions(username), jobs(username).map(j => j.key)));
        res.set('Cache-Control', 'no-store').json({ service: 'igbot', apiVersion: 1, accounts: inbox, total: inbox.reduce((n, a) => n + a.total, 0) });
    } catch (_e) { res.status(503).json({ message: 'Could not load the review inbox. Try again shortly.' }); }
});
export default router;
