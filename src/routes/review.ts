import express, { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import * as store from '../services/review/store';
import * as settings from '../services/accountSettings';
import { HARNESSES } from '../services/models';
import * as video from '../services/review/video';
import { editsFor, startEdit } from '../services/review/editor';
import { instagram } from '../services/review/follow';
import { LABELS, LIKES_PER_DAY, runs, startRun } from '../services/review/tasks';
import { cancel, cancelKey, enqueue, jobs } from '../services/review/queue';
import { notesState, startRefresh } from '../services/review/notes';
import { Task } from '../models/account';
import { AgentStatus, IAgent } from '../types/logic';
import { agentStatusOf } from '../services/agent';

const router = express.Router();
store.recoverPublishing();

const route = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    try { await fn(req, res); }
    catch (e: any) { res.status(e.code === 'ENOENT' ? 404 : 400).json({ message: e.message }); }
};
const agents = (req: Request): Record<string, IAgent> => req.app.locals.agents;

async function threadsWithThumbnails(username: string) {
    const threads = store.list(username);
    for (const t of threads) {
        if (t.status === 'rejected') continue;
        let changed = false;
        for (const m of [...t.media, ...(t.modified?.media || [])]) {
            if (m.kind !== 'video' || m.thumbnail) continue;
            const file = path.join(store.threadDir(username, t.id), m.file);
            if (!fs.existsSync(file)) continue;
            const thumb = await video.thumbnail(file).catch(() => null);
            if (thumb) { m.thumbnail = thumb.toString('base64'); changed = true; }
        }
        if (changed) store.save(t);
    }
    return threads;
}

router.get('/:username/stats', route((req, res) => {
    const username = req.params.username;
    const threads = store.list(username), comments = store.listComments(username), suggs = store.suggestions(username);
    if (req.query.window !== undefined) {
        const ms = store.parseWindowMs(req.query.window);
        res.json({ username, window: String(req.query.window || 'all'), stats: store.computeStats(threads, comments, suggs, ms) });
        return;
    }
    res.json({ username, windows: store.statsByWindows(threads, comments, suggs) });
}));

router.get('/:username', route(async (req, res) => {
    const username = req.params.username;
    const { persona, hashtags, schedule, models } = await settings.getSettings(username);
    const threads = await threadsWithThumbnails(username), comments = store.listComments(username), suggestions = store.suggestions(username);
    res.json({
        agentStatus: agentStatusOf(agents(req), username),
        persona, hashtags, schedule, models, harnesses: HARNESSES, nextRuns: settings.nextRuns(schedule), tasks: LABELS,
        threads, comments, suggestions,
        stats: store.statsByWindows(threads, comments, suggestions),
        likesToday: store.likesSince(username, 86400000), likesPerDay: LIKES_PER_DAY,
        run: runs[username] || null, edits: editsFor(username), queue: jobs(username),
        notes: { ...store.notes(username), state: notesState[username] || null, since: store.decisionsSince(username, store.notes(username).updatedAt) },
    });
}));
// Body: { text }. The owner's own edit of the learned notes.
router.put('/:username/notes', route((req, res) => res.json(store.saveNotes(req.params.username, req.body.text, 'user'))));
// Has Claude rewrite the notes from the decisions now.
router.post('/:username/notes/refresh', route((req, res) => res.status(202).json(startRefresh(req.params.username))));
router.put('/:username/persona', route(async (req, res) => res.json(await settings.savePersona(req.params.username, req.body.text))));
router.put('/:username/hashtags', route(async (req, res) => res.json(await settings.saveHashtags(req.params.username, req.body.text))));
// Body: { schedule: { content, comments, follows, likes, post, postComments } }, each a 5-field cron string or "" for off.
router.put('/:username/schedule', route(async (req, res) => {
    const saved = await settings.saveSchedule(req.params.username, req.body.schedule);
    res.json({ ...saved, nextRuns: settings.nextRuns(saved.schedule) });
}));
router.put('/:username/models', route(async (req, res) => res.json(await settings.saveModels(req.params.username, req.body.models))));
router.post('/:username/run/:task', route((req, res) => res.status(202).json(startRun(agents(req), req.params.username, req.params.task as Task))));
// Takes a job that hasn't started out of the account's queue.
router.delete('/:username/queue/:id', route((req, res) => res.json(cancel(req.params.username, req.params.id))));

// ---- threads ----

router.get('/:username/threads/:id/media/:mediaId', route((req, res) => {
    const t = store.get(req.params.username, req.params.id), m = store.findMedia(t, req.params.mediaId);
    if (!m) return res.status(404).json({ message: 'Media not found' });
    res.set('Cache-Control', 'private, no-store');
    res.sendFile(path.join(store.threadDir(t.username, t.id), m.file));
}));
router.post('/:username/threads/:id/reject', route((req, res) => res.json(store.reject(req.params.username, req.params.id, req.body.version))));
// Settles an uncertain post: every item that went out in it together.
router.post('/:username/threads/:id/resolve', route((req, res) => {
    const t = store.get(req.params.username, req.params.id);
    const siblings = t.post ? store.list(t.username).filter(x => x.post === t.post && x.id !== t.id && x.status === 'uncertain') : [];
    store.resolve(t, req.body.version, req.body.posted); // validates before touching siblings
    for (const x of siblings) store.save(store.resolve(x, x.version, req.body.posted));
    res.json(store.save(t));
}));
// Body: { version, variant, caption }. Only marks the item approved; the Post carousel schedule posts it.
router.post('/:username/threads/:id/approve', route((req, res) =>
    res.json(store.approve(req.params.username, req.params.id, req.body.version, req.body.variant, req.body.caption))));
router.post('/:username/threads/:id/unapprove', route((req, res) => res.json(store.unapprove(req.params.username, req.params.id, req.body.version))));
// Body: { instruction?, mediaId? }. Claude edits the image in the background; the
// result becomes (or replaces) the thread's modified version.
router.post('/:username/threads/:id/edit', route((req, res) =>
    res.status(202).json(startEdit(req.params.username, req.params.id, req.body.mediaId, req.body.instruction ?? ''))));
// ---- comments ----

router.patch('/:username/comments/:id', route((req, res) => res.json(store.editComment(req.params.username, req.params.id, req.body.version, req.body.text))));
router.post('/:username/comments/:id/reject', route((req, res) => res.json(store.rejectComment(req.params.username, req.params.id, req.body.version))));
router.post('/:username/comments/:id/resolve', route((req, res) =>
    res.json(store.saveComment(store.resolve(store.getComment(req.params.username, req.params.id), req.body.version, req.body.posted)))));
// Body: { version, text }. Saves the edit and marks the comment approved; the Post comments schedule posts it.
router.post('/:username/comments/:id/approve', route((req, res) =>
    res.json(store.approveComment(req.params.username, req.params.id, req.body.version, req.body.text))));
router.post('/:username/comments/:id/unapprove', route((req, res) => res.json(store.unapproveComment(req.params.username, req.params.id, req.body.version))));

// ---- follow suggestions ----

// Queues a follow, done in the account's browser when its turn comes; the result lands on the suggestion.
router.post('/:username/suggestions/:target/follow', route((req, res) => {
    const { username, target } = req.params, s = store.getSuggestion(username, target);
    if (s.status !== 'pending') throw new Error(`@${target} was already ${s.status}`);
    const job = enqueue(agents(req), username, { key: 'follow:' + target, label: `Follow @${target}`, run: async () => {
        if (store.getSuggestion(username, target).status !== 'pending') return; // dismissed meanwhile
        const agent = agents(req)[username];
        agent.status = AgentStatus.BUSY;
        try {
            const how = await instagram.follow(agent.page, target);
            store.updateSuggestion(username, target, { status: 'followed',
                result: how === 'requested' ? 'Follow requested (private account).' : how === 'already' ? 'Was already following.' : undefined });
        } catch (e: any) {
            store.updateSuggestion(username, target, { result: e.message });
        } finally { if (agent.status === AgentStatus.BUSY) agent.status = AgentStatus.IDLE; }
    } });
    res.status(202).json({ ...s, job });
}));
router.post('/:username/suggestions/:target/dismiss', route((req, res) => {
    const { username, target } = req.params, s = store.getSuggestion(username, target);
    if (s.status !== 'pending') throw new Error(`@${target} was already ${s.status}`);
    cancelKey(username, 'follow:' + target);
    res.json(store.updateSuggestion(username, target, { status: 'dismissed' }));
}));

export default router;
