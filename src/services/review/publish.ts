import path from 'path';
import { randomUUID } from 'crypto';
import * as store from './store';
import { checkCanQueue, enqueue } from './queue';
import { editsFor } from './editor';
import { Auto, DEFAULT_AUTO } from '../../models/account';
import { runGoal } from '../goalAgent';
import * as settings from '../accountSettings';
import { IAgent } from '../../types/logic';

// Posting what the user approved, on its own schedule. On auto, drafts still waiting for
// review go out too, after the approved ones. Approving only marks a draft;
// these put approved drafts into the account's job queue:
//   postCarousel   one carousel of POST_MIN-POST_MAX approved pictures/reels, oldest approval first
//   postComments   up to COMMENTS_PER_RUN approved comments, oldest approval first

export const POST_MIN = 5, POST_MAX = 10, COMMENTS_PER_RUN = 5;
const CONFIRM = 'Call done only after Instagram visibly confirms it. If confirmation is unclear, do not retry; report the uncertainty.';
const clip = (s: string, n = 40) => s.length > n ? s.slice(0, n) + '…' : s;

// One publish job. The drafts are marked queued now and publishing once the job starts;
// all of them share the outcome. Taken out of the queue, they go back to approved.
function publish<T extends store.Thread | store.Comment>(agents: Record<string, IAgent>, username: string, drafts: T[],
    save: (x: T) => T, reload: (x: T) => T, label: string, goal: string | (() => Promise<string>)) {
    for (const d of drafts) save(store.markQueued(d));
    return enqueue(agents, username, {
        key: 'publish:' + drafts.map(d => d.id).join(','), label,
        run: async () => {
            const live = drafts.map(d => save(store.markPublishing(reload(d))));
            let outcome: Parameters<typeof store.finishPublishing>[1];
            try {
                const prompt = typeof goal === 'function' ? await goal() : goal;
                outcome = await runGoal(agents, username, prompt);
            } catch (e: any) { outcome = e instanceof Error ? e : new Error(String(e)); }
            for (const d of live) save(store.finishPublishing(reload(d), outcome));
        },
        cancel: () => { for (const d of drafts.map(reload)) if (d.status === 'queued') save(store.unqueue(d)); },
    });
}

// Appends the account's hashtags below the caption (separated by blank lines, as in 2024).
export function withHashtags(caption: string, hashtags = '') {
    const tags = hashtags.trim();
    if (!tags) return caption;
    return caption.trim() ? `${caption}\n\n\n\n\n${tags}` : tags;
}

// What can go out now: approved drafts first, then, on auto, the pending ones, oldest first.
// A picture whose modified version is still being made waits for it.
const oldestPending = <T extends { status: store.Status; createdAt: string }>(xs: T[]) =>
    xs.filter(x => x.status === 'pending').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
export function readyItems(username: string, auto = false) {
    const edits = editsFor(username);
    return [...store.approvedItems(username), ...(auto ? oldestPending(store.list(username)).filter(t => t.media.length && !edits[t.id]?.running) : [])];
}
export const readyComments = (username: string, auto = false) =>
    [...store.approvedComments(username), ...(auto ? oldestPending(store.listComments(username)) : [])];

// How many more may go out today: the daily number holds while auto-publishing is on.
const leftToday = (username: string, task: 'post' | 'postComments', auto: Auto) => !auto[task].on ? Infinity
    : Math.max(0, auto[task].perDay - (task === 'post' ? store.postsToday(username) : store.commentsToday(username)));
export const overDaily = (username: string, task: 'post' | 'postComments', auto: Auto) => leftToday(username, task, auto) ? ''
    : `today's ${auto[task].perDay} ${task === 'post' ? 'post' : 'comment'}${auto[task].perDay > 1 ? 's' : ''} already went out`;

// How many go into the next carousel: a random number from POST_MIN to POST_MAX, at most what's approved.
export const carouselSize = (approved: number, random = Math.random) =>
    approved < POST_MIN ? 0 : Math.min(approved, POST_MIN + Math.floor(random() * (POST_MAX - POST_MIN + 1)));

export function postCarousel(agents: Record<string, IAgent>, username: string, auto: Auto = DEFAULT_AUTO, hashtags?: string) {
    checkCanQueue(agents, username);
    const over = overDaily(username, 'post', auto);
    if (over) throw new Error(`Not posted: ${over}`);
    const ready = readyItems(username, auto.post.on), n = carouselSize(ready.length);
    if (!n) throw new Error(`${ready.length} ${auto.post.on ? 'ready' : 'approved'}; a carousel needs at least ${POST_MIN}`);
    const picked = ready.slice(0, n).map(t => t.status === 'pending' ? store.autoApprove(t) : t), caption = picked[0].caption, post = randomUUID();
    const files = picked.map(t => path.join(store.threadDir(username, t.id), store.variantMedia(t, t.published)[0].file));
    for (const t of picked) store.save(store.setPosted(t, t.published || 'original', post));
    publish(agents, username, picked.map(t => store.get(username, t.id)), store.save, t => store.get(username, t.id), `Post: carousel of ${n}`, async () => {
        const tags = hashtags !== undefined ? hashtags : (await settings.getSettings(username).catch(() => null))?.hashtags ?? '';
        const fullCaption = withHashtags(caption, tags);
        return `Post these ${n} items for @${username} as ONE carousel post. Upload only these local files in this exact order: ${JSON.stringify(files)}. ` +
            `Select all ${n} in the file picker at once (or add the rest with the carousel's add button), never separate posts. ` +
            `Use exactly this caption, including empty text if empty: ${JSON.stringify(fullCaption)}. ` +
            `No additional hashtags, edits, music or text. Keep the default crop. Confirm the selected account is @${username} before sharing. Share once only. ${CONFIRM}`;
    });
    return n;
}

export function postComments(agents: Record<string, IAgent>, username: string, auto: Auto = DEFAULT_AUTO) {
    checkCanQueue(agents, username);
    const over = overDaily(username, 'postComments', auto);
    if (over) throw new Error(`Not posted: ${over}`);
    const ready = readyComments(username, auto.postComments.on).slice(0, Math.min(COMMENTS_PER_RUN, leftToday(username, 'postComments', auto)));
    if (!ready.length) throw new Error(auto.postComments.on ? 'No comments to post' : 'No approved comments to post');
    for (const c of ready.map(c => c.status === 'pending' ? store.autoApproveComment(c) : c)) {
        const where = c.replyTo
            ? `Find the comment by @${c.replyTo.author} that reads ${JSON.stringify(c.replyTo.text)}, click its Reply, keep the @${c.replyTo.author} mention Instagram fills in, and after it type`
            : "Type into the post's comment box";
        publish(agents, username, [c], store.saveComment, x => store.getComment(username, x.id), `Comment: “${clip(c.text)}”`,
            `Post one comment from @${username}. Open ${c.target}. ${where} exactly: ${JSON.stringify(c.text)}. ` +
            `No other text, tags or emoji. Post it once. Confirm the account is @${username}. ${CONFIRM}`);
    }
    return ready.length;
}
