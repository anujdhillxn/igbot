import fs from 'fs';
import path from 'path';
import { randomUUID, createHash } from 'crypto';
import { Fingerprint, sameMeme } from './fingerprint';

// The local review queue, under media/review/<account>/ (or REVIEW_DIR):
//   <item id>/thread.json + media     found pictures/reels, one each, optionally with a modified version;
//                                     a post is made from one or more of them
//   comments/<id>.json                comment drafts waiting for approval
//   suggestions.json                  accounts to follow (followed only when the user clicks Follow)
//   likes.json                        posts already liked by igbot
//   notes.json                        what Claude learned from the user's decisions (the user can edit it)
// Posted and rejected items, approved and rejected comments, and handled suggestions stay,
// so history() can show runs what the user approved.
// Nothing here goes to MongoDB.

export const root = path.resolve(process.env.REVIEW_DIR || './media/review');

// pending → approved (by the user) → queued → publishing (by the posting schedule) → published, or uncertain.
export type Status = 'pending' | 'approved' | 'queued' | 'publishing' | 'published' | 'rejected' | 'uncertain';
export type Variant = 'original' | 'modified';
export interface Media { id: string; file: string; kind: 'image' | 'video'; hash: string; fp?: Fingerprint; thumbnail?: string; }
// One found picture or reel (an "item"). Items from anywhere can be posted together
// as one carousel; `post` ties the items published in the same post.
export interface Thread {
    id: string; username: string; caption: string; source: string; note: string;
    slide?: number;          // its position in the source post's carousel, from 1
    media: Media[];          // exactly one
    modified?: { media: Media[]; note: string }; // an edited version of it; posting uses whichever is chosen
    published?: Variant; post?: string; // the version to post (chosen at approval), and the post it went out in
    approvedAt?: string;
    auto?: boolean;          // approved by auto-publishing, not by the user: says nothing about their taste
    sentAt?: string;         // when posting it started
    rejectedAt?: string;
    hadModified?: boolean;
    draftCaption?: string;   // the suggested caption, kept when the user posted a different one
    seen?: Fingerprint[];    // kept after rejection (the files are deleted), so it isn't saved again
    edits?: EditAttempt[];   // every request for a modified version, oldest first
    status: Status; version: number; createdAt: string; updatedAt: string; result?: string;
}
// One request for a modified version: who asked (the user, or a run's own idea), for what, and what came of it.
export interface EditAttempt { by: 'user' | 'run'; instruction: string; at: string; made?: string; failed?: string }
export type CommentOrigin = 'similar' | 'feed' | 'reply';
export interface Comment {
    id: string; username: string;
    target: string;           // the post to comment on
    origin: CommentOrigin;
    context: string;          // what the post (or comment) is, so the reviewer can judge the reply
    replyTo?: { author: string; text: string };
    text: string;
    draft?: string;           // the drafted text, kept when the user changed it before approving
    approvedAt?: string;
    auto?: boolean;          // approved by auto-publishing, not by the user: says nothing about their taste
    sentAt?: string;
    rejectedAt?: string;
    status: Status; version: number; createdAt: string; updatedAt: string; result?: string;
}
export type SuggestionStatus = 'pending' | 'followed' | 'dismissed';
export interface Suggestion {
    username: string; reason: string; evidence: string[]; via?: string; checkedAt: string;
    status: SuggestionStatus;
    result?: string; handledAt?: string;
}
export interface Like { url: string; likedAt: string; }

const now = () => new Date().toISOString();

export function accountDir(username: string) {
    if (!/^[a-zA-Z0-9_.]{1,30}$/.test(username) || username === '.' || username === '..') throw new Error('Invalid account');
    const dir = path.join(root, username); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir;
}
const checkId = (id: string, what: string) => { if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error(`Invalid ${what}`); return id; };
export const threadDir = (username: string, id: string) => path.join(accountDir(username), checkId(id, 'thread'));
const commentFile = (username: string, id: string) => path.join(accountDir(username), 'comments', checkId(id, 'comment') + '.json');

function read<T>(file: string, fallback?: T): T {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e: any) { if (e.code === 'ENOENT' && fallback !== undefined) return fallback; throw e; }
}
export function write(file: string, value: any) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 }); fs.renameSync(tmp, file);
}
const touch = <T extends { version: number; updatedAt: string }>(x: T) => { x.version++; x.updatedAt = now(); return x; };

// Both kinds of draft share these rules: edits need the current version and a pending draft.
export function checkPending(x: { status: Status; version: number }, version: unknown, verb = 'edited') {
    if (x.status !== 'pending') throw new Error(`Only pending drafts can be ${verb}`);
    if (x.version !== version) throw new Error('Draft changed. Reload and try again.');
}

// ---- items (found pictures and reels) ----

export function list(username: string): Thread[] {
    return fs.readdirSync(accountDir(username), { withFileTypes: true })
        .filter(x => x.isDirectory() && /^[a-f0-9-]{36}$/.test(x.name))
        .map(x => get(username, x.name))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export const get = (username: string, id: string): Thread => read(path.join(threadDir(username, id), 'thread.json'));
export function save(t: Thread) { write(path.join(threadDir(t.username, t.id), 'thread.json'), t); return t; }
export function create(username: string, caption: string, source: string, note: string, slide?: number): Thread {
    return { id: randomUUID(), username, caption, source, note, ...(slide ? { slide } : {}), media: [], status: 'pending', version: 1, createdAt: now(), updatedAt: now() };
}
export const hashOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
// An item already holding these exact bytes (original or modified), so the same picture isn't saved twice.
export const findByHash = (username: string, hash: string) => list(username).find(t => allMedia(t).some(m => m.hash === hash));
// An item of this account (posted, waiting, being posted, or rejected) showing the
// same meme, by fingerprint.
export function findSameMeme(username: string, fp: Fingerprint) {
    for (const t of list(username)) {
        if ([...allMedia(t).map(m => m.fp), ...(t.seen || [])].some(x => x && sameMeme(x, fp))) return t;
    }
    return undefined;
}
// Why a picture matching item t won't be saved again.
export function alreadyHave(t: Thread) {
    const day = t.updatedAt.slice(0, 10);
    return t.status === 'published' ? `Already posted on @${t.username} (${day})`
        : t.status === 'rejected' ? `Rejected before (${day})`
        : t.status === 'pending' ? 'Already in the review queue'
        : 'Already being posted (or waiting to be checked)';
}
export const variantMedia = (t: Thread, variant: Variant = 'original') => {
    if (variant === 'modified' && !t.modified) throw new Error('This post has no modified version');
    return variant === 'modified' ? t.modified!.media : t.media;
};
export const findMedia = (t: Thread, mediaId: string) => [...t.media, ...(t.modified?.media || [])].find(m => m.id === mediaId);

// Deletes files the thread no longer references (the two versions can share slides).
function prune(t: Thread, before: Media[]) {
    const kept = new Set([...t.media, ...(t.modified?.media || [])].map(m => m.file));
    for (const file of new Set(before.map(m => m.file))) if (!kept.has(file)) fs.rmSync(path.join(threadDir(t.username, t.id), file), { force: true });
}
const allMedia = (t: Thread) => [...t.media, ...(t.modified?.media || [])];

export function writeMedia(t: Thread, bytes: Buffer, kind: Media['kind'], ext: string, fp?: Fingerprint, thumbnail?: string): Media {
    const id = randomUUID(), file = `${id}.${ext}`;
    fs.mkdirSync(threadDir(t.username, t.id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(threadDir(t.username, t.id), file), bytes, { mode: 0o600 });
    return { id, file, kind, hash: hashOf(bytes), ...(fp ? { fp } : {}), ...(thumbnail ? { thumbnail } : {}) };
}
export function addMedia(t: Thread, bytes: Buffer, kind: Media['kind'], ext: string, fp?: Fingerprint, thumbnail?: string) {
    if (t.media.length) throw new Error('An item holds one picture or reel');
    t.media.push(writeMedia(t, bytes, kind, ext, fp, thumbnail));
    return save(touch(t));
}
// The modified version is the original with one slide replaced; making another replaces it.
export function setModified(t: Thread, replaceId: string, replacement: Media, note: string) {
    checkPending(t, t.version, 'modified');
    const before = allMedia(t);
    t.modified = { media: t.media.map(m => m.id === replaceId ? replacement : m), note };
    prune(t, before);
    return save(touch(t));
}
// Records an edit request's outcome. Not a change to the draft itself, so its version stays.
export function logEdit(username: string, id: string, attempt: Omit<EditAttempt, 'at'>) {
    const t = get(username, id);
    t.edits = [...(t.edits || []), { ...attempt, at: now() }].slice(-20);
    return save(t);
}
// Approving only marks an item, in the chosen version and with this caption; the posting
// schedule puts approved items into carousels later.
export function approve(username: string, id: string, version: unknown, variant: unknown, caption: unknown) {
    const t = get(username, id);
    checkPending(t, version, 'approved');
    if (typeof caption !== 'string' || caption.length > 2200) throw new Error('Caption must be at most 2,200 characters');
    const v: Variant = variant === 'modified' ? 'modified' : 'original';
    variantMedia(t, v); // throws if there is no modified version
    if (t.draftCaption === undefined && t.caption !== caption) t.draftCaption = t.caption;
    Object.assign(t, { caption, published: v, status: 'approved', approvedAt: now() });
    return save(touch(t));
}
// Auto-publishing's own approval: the modified version if there is one, with the suggested caption.
export function autoApprove(t: Thread) {
    checkPending(t, t.version, 'approved');
    Object.assign(t, { published: t.modified ? 'modified' : 'original', status: 'approved', approvedAt: now(), auto: true });
    return save(touch(t));
}
export function autoApproveComment(c: Comment) {
    checkPending(c, c.version, 'approved');
    Object.assign(c, { status: 'approved', approvedAt: now(), auto: true });
    return saveComment(touch(c));
}
export function unapprove(username: string, id: string, version: unknown) {
    const t = get(username, id);
    checkApproved(t, version);
    t.status = 'pending'; delete t.published; delete t.approvedAt; delete t.auto;
    return save(touch(t));
}
export function checkApproved(x: { status: Status; version: number }, version: unknown) {
    if (x.status !== 'approved') throw new Error('Only approved drafts can be unapproved');
    if (x.version !== version) throw new Error('Draft changed. Reload and try again.');
}
// Approved items, next to go out first: oldest approval first.
const byApproval = (a: { approvedAt?: string; createdAt: string }, b: { approvedAt?: string; createdAt: string }) =>
    (a.approvedAt || '').localeCompare(b.approvedAt || '') || a.createdAt.localeCompare(b.createdAt);
export const approvedItems = (username: string) => list(username).filter(t => t.status === 'approved').sort(byApproval);
export const approvedComments = (username: string) => listComments(username).filter(c => c.status === 'approved')
    .sort((a, b) => (a.approvedAt || '').localeCompare(b.approvedAt || '') || a.createdAt.localeCompare(b.createdAt));
// Marks an item as going out in a post. Each item keeps its own caption; the post uses
// its first item's (see postCarousel), and history() reads it back from that item.
export function setPosted(t: Thread, variant: Variant, post: string) {
    return Object.assign(t, { published: variant, post });
}
export function reject(username: string, id: string, version: unknown) {
    const t = get(username, id);
    checkPending(t, version, 'rejected');
    const before = allMedia(t);
    const seen = allMedia(t).map(m => m.fp).filter((x): x is Fingerprint => !!x);
    if (seen.length) t.seen = seen;
    if (t.modified) t.hadModified = true;
    t.status = 'rejected'; t.rejectedAt = now(); t.media = []; delete t.modified;
    prune(t, before);
    return save(touch(t));
}

// ---- comment drafts ----

export function listComments(username: string): Comment[] {
    const dir = path.join(accountDir(username), 'comments');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => /^[a-f0-9-]{36}\.json$/.test(f))
        .map(f => read<Comment>(path.join(dir, f)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export const getComment = (username: string, id: string): Comment => read(commentFile(username, id));
export function saveComment(c: Comment) { write(commentFile(c.username, c.id), c); return c; }
const checkCommentText = (text: unknown) => {
    if (typeof text !== 'string' || !text.trim() || text.length > 2200) throw new Error('Comment must be 1–2,200 characters');
    return text;
};
export function createComment(username: string, d: Pick<Comment, 'target' | 'origin' | 'context' | 'replyTo' | 'text'>) {
    checkCommentText(d.text);
    const same = listComments(username).find(c => c.status !== 'rejected' && c.target === d.target && c.replyTo?.author === d.replyTo?.author && c.replyTo?.text === d.replyTo?.text);
    if (same) throw new Error('There is already a draft for this post' + (d.replyTo ? ' and comment' : ''));
    return saveComment({ id: randomUUID(), username, ...d, status: 'pending', version: 1, createdAt: now(), updatedAt: now() });
}
export function editComment(username: string, id: string, version: unknown, text: unknown) {
    const c = getComment(username, id);
    checkPending(c, version);
    if (c.draft === undefined && text !== c.text) c.draft = c.text;
    c.text = checkCommentText(text);
    return saveComment(touch(c));
}
// Saves the edit and marks the comment approved; the comment schedule posts it later.
export function approveComment(username: string, id: string, version: unknown, text: unknown) {
    const c = editComment(username, id, version, text);
    Object.assign(c, { status: 'approved', approvedAt: now() });
    return saveComment(touch(c));
}
export function unapproveComment(username: string, id: string, version: unknown) {
    const c = getComment(username, id);
    checkApproved(c, version);
    c.status = 'pending'; delete c.approvedAt; delete c.auto;
    return saveComment(touch(c));
}
export function rejectComment(username: string, id: string, version: unknown) {
    const c = getComment(username, id);
    checkPending(c, version, 'rejected');
    c.status = 'rejected'; c.rejectedAt = now();
    return saveComment(touch(c));
}

// ---- shared publish bookkeeping ----

// Back to approved: it goes out with a later post (a carousel picks its items afresh).
function backToApproved<T extends Thread | Comment>(x: T) { x.status = 'approved'; delete x.sentAt; if ('post' in x) delete x.post; return x; }
// In the account's job queue; back to approved if taken out before it starts.
export function markQueued<T extends Thread | Comment>(x: T) { x.status = 'queued'; delete x.result; return touch(x); }
export function unqueue<T extends Thread | Comment>(x: T, why = 'Taken out of the queue before it was posted; still approved.') { backToApproved(x).result = why; return touch(x); }
export function markPublishing<T extends Thread | Comment>(x: T) { x.status = 'publishing'; x.sentAt = now(); return touch(x); }
// After a publish attempt: done → published; never started → back to approved; anything else → uncertain.
export function finishPublishing<T extends Thread | Comment>(x: T, outcome: { status: string; steps?: string[]; message: string } | Error) {
    if (outcome instanceof Error) x.status = 'uncertain';
    else if (outcome.status === 'done') x.status = 'published';
    else if (outcome.steps?.length === 0) backToApproved(x);
    else x.status = 'uncertain';
    x.result = outcome.message;
    return touch(x);
}
// After checking Instagram by hand, the user settles an uncertain publish either way.
export function resolve<T extends Thread | Comment>(x: T, version: unknown, posted: unknown) {
    if (x.status !== 'uncertain') throw new Error('Only uncertain drafts can be resolved');
    if (x.version !== version) throw new Error('Draft changed. Reload and try again.');
    if (posted !== true && posted !== false) throw new Error('Say whether it was posted');
    if (posted) x.status = 'published'; else backToApproved(x);
    x.result = posted ? 'Marked as posted after checking Instagram.' : 'Not posted; still approved, so it goes out with a later post.';
    return touch(x);
}
export function recoverPublishing() {
    if (!fs.existsSync(root)) return;
    const note = 'Server restarted during publishing. Check Instagram before retrying.';
    const queuedNote = 'Server restarted before this was posted; still approved, so it goes out with a later post.';
    for (const dir of fs.readdirSync(root, { withFileTypes: true }).filter(x => x.isDirectory())) {
        for (const t of list(dir.name)) if (t.status === 'publishing') { t.status = 'uncertain'; t.result = note; save(t); }
        for (const c of listComments(dir.name)) if (c.status === 'publishing') { c.status = 'uncertain'; c.result = note; saveComment(c); }
        // The queue is in memory: what was waiting never started.
        for (const t of list(dir.name)) if (t.status === 'queued') save(unqueue(t, queuedNote));
        for (const c of listComments(dir.name)) if (c.status === 'queued') saveComment(unqueue(c, queuedNote));
    }
}

// ---- suggestions and likes ----

const suggestionsFile = (username: string) => path.join(accountDir(username), 'suggestions.json');
export const suggestions = (username: string): Suggestion[] => read<Suggestion[]>(suggestionsFile(username), []);
// Newest first. Keeps up to 200 open suggestions; handled ones are kept so they aren't suggested again.
function saveSuggestions(username: string, all: Suggestion[]) {
    const open = all.filter(x => x.status === 'pending').slice(0, 200), done = all.filter(x => x.status !== 'pending').slice(0, 200);
    write(suggestionsFile(username), all.filter(x => open.includes(x) || done.includes(x)));
}
export function suggest(username: string, item: Omit<Suggestion, 'status'>) {
    const all = suggestions(username), old = all.find(x => x.username === item.username);
    if (old && old.status !== 'pending') throw new Error(`@${item.username} was already ${old.status}`);
    const saved = { ...item, status: 'pending' as const };
    saveSuggestions(username, [saved, ...all.filter(x => x !== old)]); return saved;
}
export function getSuggestion(username: string, target: string) {
    const s = suggestions(username).find(x => x.username === target);
    if (!s) throw Object.assign(new Error('Suggestion not found'), { code: 'ENOENT' });
    return s;
}
export function updateSuggestion(username: string, target: string, change: Partial<Pick<Suggestion, 'status' | 'result'>>) {
    const all = suggestions(username), s = all.find(x => x.username === target);
    if (!s) throw Object.assign(new Error('Suggestion not found'), { code: 'ENOENT' });
    Object.assign(s, change);
    if (change.status && change.status !== 'pending') s.handledAt = now();
    saveSuggestions(username, all); return s;
}
export const likes = (username: string): Like[] => read(path.join(accountDir(username), 'likes.json'), []);
export function addLike(username: string, url: string) {
    const all = [{ url, likedAt: now() }, ...likes(username).filter(l => l.url !== url)].slice(0, 1000);
    write(path.join(accountDir(username), 'likes.json'), all);
}
// "Today" is the calendar day here, so a once-a-day schedule isn't held back by yesterday's run ending minutes later.
const today = (iso: string) => new Date(iso).toDateString() === new Date().toDateString();
export const likesToday = (username: string) => likes(username).filter(l => today(l.likedAt)).length;
// Posts and comments that went out today, are on their way, or may have gone out.
const outToday = (x: Thread | Comment) => x.status === 'queued' || x.status === 'publishing' ||
    ((x.status === 'published' || x.status === 'uncertain') && today(x.sentAt || x.updatedAt));
export const postsToday = (username: string) => new Set(list(username).filter(outToday).map(t => t.post || t.id)).size;
export const commentsToday = (username: string) => listComments(username).filter(outToday).length;

// ---- what the user approved ----

// The user's earlier decisions for one account, newest first, so runs can follow its taste.
// Built from the queue itself: approved means approved (waiting for the posting schedule), queued, being posted, posted or waiting to be checked.
const approved = (s: Status) => s === 'approved' || s === 'published' || s === 'queued' || s === 'publishing' || s === 'uncertain';
const clip = (x: string | undefined, n = 200) => x && x.length > n ? x.slice(0, n) + '…' : x;
const newest = <T extends { updatedAt: string }>(a: T, b: T) => b.updatedAt.localeCompare(a.updatedAt);
export function history(username: string, n = 15) {
    const items = list(username).filter(t => !t.auto).sort(newest), groups = new Map<string, Thread[]>();
    for (const t of items.filter(t => approved(t.status) && t.published)) groups.set(t.post || t.id, [...(groups.get(t.post || t.id) || []), t]);
    // A carousel went out with its first item's caption; the other items' captions weren't used.
    const posts = [...groups.values()].map(g => {
        const first = [...g].sort(byApproval)[0];
        return {
            caption: first.caption, ...(first.draftCaption !== undefined ? { suggested: first.draftCaption } : {}),
            about: clip(first.note), ...(first.published === 'modified' ? { modified: clip(first.modified?.note) } : {}), items: g.length,
        };
    });
    const comments = listComments(username).filter(c => !c.auto).sort(newest), handled = suggestions(username).filter(x => x.status !== 'pending')
        .sort((a, b) => (b.handledAt || '').localeCompare(a.handledAt || ''));
    const follow = (status: SuggestionStatus) => handled.filter(x => x.status === status).slice(0, n).map(x => ({ username: x.username, reason: clip(x.reason) }));
    return {
        posted: posts.slice(0, n),
        rejectedItems: items.filter(t => t.status === 'rejected').slice(0, n).map(t => ({ about: clip(t.note), caption: t.caption })),
        approvedComments: comments.filter(c => approved(c.status)).slice(0, n)
            .map(c => ({ text: c.text, ...(c.draft !== undefined ? { suggested: c.draft } : {}), on: clip(c.context) })),
        rejectedComments: comments.filter(c => c.status === 'rejected').slice(0, n).map(c => ({ text: c.text, on: clip(c.context) })),
        followed: follow('followed'), dismissed: follow('dismissed'),
        // Modified versions asked for, in order: several on one picture mean the earlier ones missed.
        edits: items.filter(t => t.edits?.length).slice(0, n).map(t => ({
            about: clip(t.note),
            tries: t.edits!.map(e => ({ by: e.by, asked: clip(e.instruction, 150) || '(nothing specific)', ...(e.made ? { made: clip(e.made, 150) } : { failed: clip(e.failed, 150) }) })),
            outcome: t.status === 'rejected' ? 'rejected' : approved(t.status) && t.published ? (t.published === 'modified' ? 'posted the last modified version' : 'posted the original') : 'not decided yet',
        })),
    };
}

// The texts of the newest modified versions, whatever became of them, so new jokes can be about something else.
export function recentPunchlines(username: string, n = 15) {
    const made = list(username).sort(newest).map(t => t.modified?.note.replace(/^Modified: /, '').trim()).filter((x): x is string => !!x);
    return [...new Set(made)].slice(0, n).map(x => clip(x, 150)!);
}

// ---- notes: what Claude learned from the decisions above ----

export const NOTES_MAX = 4000;
export interface Notes { text: string; updatedAt: string | null; by: 'claude' | 'user' | null }
const notesFile = (username: string) => path.join(accountDir(username), 'notes.json');
export const notes = (username: string): Notes => read(notesFile(username), { text: '', updatedAt: null, by: null });
export function saveNotes(username: string, text: unknown, by: 'claude' | 'user') {
    if (typeof text !== 'string' || text.length > NOTES_MAX) throw new Error(`Notes must be at most ${NOTES_MAX.toLocaleString()} characters`);
    const saved: Notes = { text: text.trim(), updatedAt: now(), by };
    write(notesFile(username), saved); return saved;
}
// How many decisions the user made after `since`: items approved or rejected, comments approved or
// rejected, suggestions handled, and modified versions asked for.
export function decisionsSince(username: string, since: string | null) {
    const after = (x?: string) => !!x && (!since || x > since), done = (s: Status) => approved(s) || s === 'rejected';
    const items = list(username);
    return items.filter(t => !t.auto && done(t.status) && after(t.updatedAt)).length
        + items.flatMap(t => t.edits || []).filter(e => e.by === 'user' && after(e.at)).length
        + listComments(username).filter(c => !c.auto && done(c.status) && after(c.updatedAt)).length
        + suggestions(username).filter(s => s.status !== 'pending' && after(s.handledAt)).length;
}
export const accounts = () => fs.existsSync(root)
    ? fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) : [];

// ---- decision stats ----

export type StatsWindow = '24h' | '7d' | '30d' | 'all';
export const STATS_WINDOWS: Record<StatsWindow, number | null> = {
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
    all: null,
};
export interface DecisionBucket { approved: number; rejected: number }
export interface AccountStats {
    posts: {
        modified: DecisionBucket;
        unmodified: DecisionBucket;
        total: DecisionBucket;
        choseOriginalOverModified: number;
    };
    comments: DecisionBucket & { edited: number };
    follows: { followed: number; dismissed: number };
}

const inWindow = (iso: string | undefined, cutoff: number | null) => {
    if (cutoff === null) return true;
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(t) && t >= cutoff;
};

export function computeStats(threads: Thread[], comments: Comment[], suggs: Suggestion[], windowMs: number | null, nowMs = Date.now()): AccountStats {
    const cutoff = windowMs === null ? null : nowMs - windowMs;
    const modified: DecisionBucket = { approved: 0, rejected: 0 };
    const unmodified: DecisionBucket = { approved: 0, rejected: 0 };
    let choseOriginalOverModified = 0;
    for (const t of threads) {
        if (t.auto) continue;
        if (approved(t.status)) {
            if (!inWindow(t.approvedAt || t.updatedAt, cutoff)) continue;
            if (t.published === 'modified') {
                modified.approved++;
            } else {
                unmodified.approved++;
                if (t.modified || t.hadModified || t.edits?.some(e => e.made)) choseOriginalOverModified++;
            }
        } else if (t.status === 'rejected') {
            if (!inWindow(t.rejectedAt || t.updatedAt, cutoff)) continue;
            const hadMod = t.hadModified ?? Boolean(t.modified || t.edits?.some(e => e.made));
            if (hadMod) modified.rejected++;
            else unmodified.rejected++;
        }
    }
    const commentStats: DecisionBucket & { edited: number } = { approved: 0, rejected: 0, edited: 0 };
    for (const c of comments) {
        if (c.auto) continue;
        if (approved(c.status)) {
            if (!inWindow(c.approvedAt || c.updatedAt, cutoff)) continue;
            commentStats.approved++;
            if (c.draft !== undefined) commentStats.edited++;
        } else if (c.status === 'rejected') {
            if (!inWindow(c.rejectedAt || c.updatedAt, cutoff)) continue;
            commentStats.rejected++;
        }
    }
    const follows = { followed: 0, dismissed: 0 };
    for (const s of suggs) {
        if (s.status !== 'followed' && s.status !== 'dismissed') continue;
        if (!inWindow(s.handledAt || s.checkedAt, cutoff)) continue;
        follows[s.status]++;
    }
    return {
        posts: {
            modified,
            unmodified,
            total: { approved: modified.approved + unmodified.approved, rejected: modified.rejected + unmodified.rejected },
            choseOriginalOverModified,
        },
        comments: commentStats,
        follows,
    };
}

export function statsByWindows(threads: Thread[], comments: Comment[], suggs: Suggestion[], nowMs = Date.now()): Record<StatsWindow, AccountStats> {
    return {
        '24h': computeStats(threads, comments, suggs, STATS_WINDOWS['24h'], nowMs),
        '7d': computeStats(threads, comments, suggs, STATS_WINDOWS['7d'], nowMs),
        '30d': computeStats(threads, comments, suggs, STATS_WINDOWS['30d'], nowMs),
        all: computeStats(threads, comments, suggs, null, nowMs),
    };
}

export function parseWindowMs(raw: unknown): number | null {
    if (raw === undefined || raw === null || raw === '' || raw === 'all') return null;
    const s = String(raw).trim().toLowerCase();
    if (s in STATS_WINDOWS) return STATS_WINDOWS[s as StatsWindow];
    const m = /^(\d+(?:\.\d+)?)(h|d)$/.exec(s);
    if (!m) throw new Error('Window must be 24h, 7d, 30d, all, or e.g. 12h / 14d');
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) throw new Error('Window must be positive');
    return n * (m[2] === 'd' ? 86400e3 : 3600e3);
}
