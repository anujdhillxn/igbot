import express, { Request, Response } from 'express';
import path from 'path';
import { randomUUID } from 'crypto';
import * as store from '../services/review/store';
import * as settings from '../services/accountSettings';
import { capture } from '../services/review/collect';
import { editsFor, startEdit } from '../services/review/editor';
import { instagram } from '../services/review/follow';
import { busyReason, LABELS, LIKES_PER_DAY, publishing, runs, startRun } from '../services/review/tasks';
import { runGoal } from '../services/goalAgent';
import { Task } from '../models/account';
import { AgentStatus, IAgent } from '../types/logic';

const router = express.Router();
store.recoverPublishing();

const route = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    try { await fn(req, res); }
    catch (e: any) { res.status(e.code === 'ENOENT' ? 404 : 400).json({ message: e.message }); }
};
const agents = (req: Request): Record<string, IAgent> => req.app.locals.agents;

router.get('/:username', route(async (req, res) => {
    const username = req.params.username;
    const { persona, schedule } = await settings.getSettings(username);
    res.json({
        persona, schedule, nextRuns: settings.nextRuns(schedule), tasks: LABELS,
        threads: store.list(username), comments: store.listComments(username), suggestions: store.suggestions(username),
        likesToday: store.likesSince(username, 86400000), likesPerDay: LIKES_PER_DAY,
        run: runs[username] || null, edits: editsFor(username),
    });
}));
router.put('/:username/persona', route(async (req, res) => res.json(await settings.savePersona(req.params.username, req.body.text))));
// Body: { schedule: { content, comments, follows, likes } }, each a 5-field cron string or "" for off.
router.put('/:username/schedule', route(async (req, res) => {
    const saved = await settings.saveSchedule(req.params.username, req.body.schedule);
    res.json({ ...saved, nextRuns: settings.nextRuns(saved.schedule) });
}));
router.post('/:username/run/:task', route((req, res) => res.status(202).json(startRun(agents(req), req.params.username, req.params.task as Task))));
router.post('/:username/capture', route(async (req, res) => {
    const busy = busyReason(agents(req), req.params.username);
    if (busy) throw new Error(busy);
    const agent = agents(req)[req.params.username];
    agent.status = AgentStatus.BUSY;
    try { res.json(await capture(agent.page, req.params.username, req.body.caption || '', req.body.note || '')); }
    finally { agent.status = AgentStatus.IDLE; }
}));

// Publishing (a post or a comment) runs in the background; the drafts are marked
// publishing first, so a second click is refused. All drafts share the outcome.
function publish<T extends store.Thread | store.Comment>(req: Request, drafts: T[], save: (x: T) => T, goal: string) {
    const username = req.params.username;
    for (const d of drafts) save(store.markPublishing(d));
    publishing.add(username);
    void (async () => {
        let outcome: Parameters<typeof store.finishPublishing>[1];
        try { outcome = await runGoal(agents(req), username, goal); } catch (e: any) { outcome = e instanceof Error ? e : new Error(String(e)); }
        for (const d of drafts) save(store.finishPublishing(d, outcome));
        publishing.delete(username);
    })();
    return drafts;
}
const checkCanPublish = (req: Request) => { const busy = busyReason(agents(req), req.params.username); if (busy) throw new Error(busy); };
const CONFIRM = 'Call done only after Instagram visibly confirms it. If confirmation is unclear, do not retry; report the uncertainty.';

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
    store.resolve(t, req.body.version, req.body.posted); // validates before touching siblings
    const siblings = t.post ? store.list(t.username).filter(x => x.post === t.post && x.id !== t.id && x.status === 'uncertain') : [];
    for (const x of siblings) store.save(store.resolve(x, x.version, req.body.posted));
    res.json(store.save(t));
}));
// Body: { instruction?, mediaId? }. Claude edits the image in the background; the
// result becomes (or replaces) the thread's modified version.
router.post('/:username/threads/:id/edit', route((req, res) =>
    res.status(202).json(startEdit(req.params.username, req.params.id, req.body.mediaId, req.body.instruction ?? ''))));
// Body: { items: [{ id, version, variant }], caption }. Posts the items together,
// in this order: one picture, one reel, or a carousel of up to 10.
router.post('/:username/posts', route((req, res) => {
    checkCanPublish(req);
    const username = req.params.username, caption: string = req.body.caption;
    const picked = store.preparePost(username, req.body.items, caption), post = randomUUID();
    for (const p of picked) Object.assign(p.item, { published: p.variant, post, caption });
    const files = picked.map(p => p.file), n = files.length;
    const kind = n > 1 ? `carousel post of ${n} items` : picked[0].media.kind === 'video' ? 'reel' : 'single-picture post';
    const together = n > 1 ? `They go into ONE carousel post: select all ${n} in the file picker at once (or add the rest with the carousel's add button), never separate posts. ` : '';
    res.status(202).json(publish(req, picked.map(p => p.item), store.save,
        `The user approved exactly this ${kind} for @${username}. Upload only these local files in this exact order: ${JSON.stringify(files)}. ${together}` +
        `Use exactly this caption, including empty text if empty: ${JSON.stringify(caption)}. ` +
        `No additional hashtags, edits, music or text. Keep the default crop. Confirm the selected account is @${username} before sharing. Share once only. ${CONFIRM}`));
}));

// ---- comments ----

router.patch('/:username/comments/:id', route((req, res) => res.json(store.editComment(req.params.username, req.params.id, req.body.version, req.body.text))));
router.post('/:username/comments/:id/reject', route((req, res) => res.json(store.rejectComment(req.params.username, req.params.id, req.body.version))));
router.post('/:username/comments/:id/resolve', route((req, res) =>
    res.json(store.saveComment(store.resolve(store.getComment(req.params.username, req.params.id), req.body.version, req.body.posted)))));
// Body: { version, text }. Saves the edit, then posts exactly that comment.
router.post('/:username/comments/:id/approve', route((req, res) => {
    checkCanPublish(req);
    const username = req.params.username, c = store.editComment(username, req.params.id, req.body.version, req.body.text);
    const where = c.replyTo
        ? `Find the comment by @${c.replyTo.author} that reads ${JSON.stringify(c.replyTo.text)}, click its Reply, keep the @${c.replyTo.author} mention Instagram fills in, and after it type`
        : "Type into the post's comment box";
    res.status(202).json(publish(req, [c], store.saveComment,
        `The user approved one comment from @${username}. Open ${c.target}. ${where} exactly: ${JSON.stringify(c.text)}. ` +
        `No other text, tags or emoji. Post it once. Confirm the account is @${username}. ${CONFIRM}`)[0]);
}));

// ---- follow suggestions ----

// Follows the account right away, in the account's browser.
router.post('/:username/suggestions/:target/follow', route(async (req, res) => {
    const { username, target } = req.params, s = store.getSuggestion(username, target);
    if (s.status !== 'pending') throw new Error(`@${target} was already ${s.status}`);
    checkCanPublish(req);
    const agent = agents(req)[username];
    agent.status = AgentStatus.BUSY;
    try {
        const how = await instagram.follow(agent.page, target);
        res.json(store.updateSuggestion(username, target, { status: 'followed',
            result: how === 'requested' ? 'Follow requested (private account).' : how === 'already' ? 'Was already following.' : undefined }));
    } catch (e: any) {
        store.updateSuggestion(username, target, { result: e.message });
        throw e;
    } finally { agent.status = AgentStatus.IDLE; }
}));
router.post('/:username/suggestions/:target/dismiss', route((req, res) => {
    const { username, target } = req.params, s = store.getSuggestion(username, target);
    if (s.status !== 'pending') throw new Error(`@${target} was already ${s.status}`);
    res.json(store.updateSuggestion(username, target, { status: 'dismissed' }));
}));

export default router;
