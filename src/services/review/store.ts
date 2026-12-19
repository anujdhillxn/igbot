import fs from 'fs';
import path from 'path';
import { randomUUID, createHash } from 'crypto';

// The local review queue, under media/review/<account>/ (or REVIEW_DIR):
//   <thread id>/thread.json + media   found posts, each optionally with a modified version
//   comments/<id>.json                comment drafts waiting for approval
//   suggestions.json                  accounts to follow (never followed automatically)
//   likes.json                        posts the likes run already liked
// Nothing here goes to MongoDB.

export const root = path.resolve(process.env.REVIEW_DIR || './media/review');

export type Status = 'pending' | 'publishing' | 'published' | 'rejected' | 'uncertain';
export type Variant = 'original' | 'modified';
export interface Media { id: string; file: string; kind: 'image' | 'video'; hash: string; }
export interface Thread {
    id: string; username: string; caption: string; source: string; note: string;
    media: Media[];
    modified?: { media: Media[]; note: string }; // an edited version; Approve posts whichever is chosen
    published?: Variant;
    status: Status; version: number; createdAt: string; updatedAt: string; result?: string;
}
export type CommentOrigin = 'similar' | 'feed' | 'reply';
export interface Comment {
    id: string; username: string;
    target: string;           // the post to comment on
    origin: CommentOrigin;
    context: string;          // what the post (or comment) is, so the reviewer can judge the reply
    replyTo?: { author: string; text: string };
    text: string;
    status: Status; version: number; createdAt: string; updatedAt: string; result?: string;
}
export interface Suggestion { username: string; reason: string; evidence: string[]; via?: string; checkedAt: string; }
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

// ---- threads (found posts) ----

export function list(username: string): Thread[] {
    return fs.readdirSync(accountDir(username), { withFileTypes: true })
        .filter(x => x.isDirectory() && /^[a-f0-9-]{36}$/.test(x.name))
        .map(x => get(username, x.name))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export const get = (username: string, id: string): Thread => read(path.join(threadDir(username, id), 'thread.json'));
export function save(t: Thread) { write(path.join(threadDir(t.username, t.id), 'thread.json'), t); return t; }
export function create(username: string, caption: string, source: string, note: string): Thread {
    return { id: randomUUID(), username, caption, source, note, media: [], status: 'pending', version: 1, createdAt: now(), updatedAt: now() };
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

export function writeMedia(t: Thread, bytes: Buffer, kind: Media['kind'], ext: string): Media {
    const id = randomUUID(), file = `${id}.${ext}`;
    fs.mkdirSync(threadDir(t.username, t.id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(threadDir(t.username, t.id), file), bytes, { mode: 0o600 });
    return { id, file, kind, hash: createHash('sha256').update(bytes).digest('hex') };
}
export function addMedia(t: Thread, bytes: Buffer, kind: Media['kind'], ext: string) {
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (t.media.some(m => m.hash === hash)) return t;
    if (t.media.length >= 10) throw new Error('A thread can contain at most 10 items');
    if (t.media.length && (kind === 'video' || t.media.some(m => m.kind === 'video'))) throw new Error('Keep each reel in its own thread');
    t.media.push(writeMedia(t, bytes, kind, ext));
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
export function edit(username: string, id: string, version: number, caption: unknown, mediaIds: unknown, variant: Variant = 'original') {
    const t = get(username, id);
    checkPending(t, version);
    if (typeof caption !== 'string' || caption.length > 2200) throw new Error('Caption must be at most 2,200 characters');
    const pool = variantMedia(t, variant);
    if (!Array.isArray(mediaIds) || !mediaIds.length || new Set(mediaIds).size !== mediaIds.length || mediaIds.some(m => !pool.some(x => x.id === m)))
        throw new Error('Select at least one valid media item');
    const before = allMedia(t), chosen = mediaIds.map(m => pool.find(x => x.id === m)!);
    if (variant === 'modified') t.modified!.media = chosen; else t.media = chosen;
    t.caption = caption;
    prune(t, before);
    return save(touch(t));
}
export function reject(username: string, id: string, version: unknown) {
    const t = get(username, id);
    checkPending(t, version, 'rejected');
    const before = allMedia(t);
    t.status = 'rejected'; t.media = []; delete t.modified;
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
    c.text = checkCommentText(text);
    return saveComment(touch(c));
}
export function rejectComment(username: string, id: string, version: unknown) {
    const c = getComment(username, id);
    checkPending(c, version, 'rejected');
    c.status = 'rejected';
    return saveComment(touch(c));
}

// ---- shared publish bookkeeping ----

export function markPublishing<T extends Thread | Comment>(x: T) { x.status = 'publishing'; return touch(x); }
// After a publish attempt: done → published; never started → back to pending; anything else → uncertain.
export function finishPublishing<T extends Thread | Comment>(x: T, outcome: { status: string; steps?: string[]; message: string } | Error) {
    if (outcome instanceof Error) { x.status = 'uncertain'; x.result = outcome.message; }
    else { x.status = outcome.status === 'done' ? 'published' : outcome.steps?.length === 0 ? 'pending' : 'uncertain'; x.result = outcome.message; }
    return touch(x);
}
// After checking Instagram by hand, the user settles an uncertain publish either way.
export function resolve<T extends Thread | Comment>(x: T, version: unknown, posted: unknown) {
    if (x.status !== 'uncertain') throw new Error('Only uncertain drafts can be resolved');
    if (x.version !== version) throw new Error('Draft changed. Reload and try again.');
    if (posted !== true && posted !== false) throw new Error('Say whether it was posted');
    x.status = posted ? 'published' : 'pending';
    x.result = posted ? 'Marked as posted after checking Instagram.' : undefined;
    return touch(x);
}
export function recoverPublishing() {
    if (!fs.existsSync(root)) return;
    const note = 'Server restarted during publishing. Check Instagram before retrying.';
    for (const dir of fs.readdirSync(root, { withFileTypes: true }).filter(x => x.isDirectory())) {
        for (const t of list(dir.name)) if (t.status === 'publishing') { t.status = 'uncertain'; t.result = note; save(t); }
        for (const c of listComments(dir.name)) if (c.status === 'publishing') { c.status = 'uncertain'; c.result = note; saveComment(c); }
    }
}

// ---- suggestions and likes ----

export const suggestions = (username: string): Suggestion[] => read(path.join(accountDir(username), 'suggestions.json'), []);
export function suggest(username: string, item: Suggestion) {
    const all = suggestions(username).filter(x => x.username !== item.username); all.unshift(item);
    write(path.join(accountDir(username), 'suggestions.json'), all.slice(0, 30)); return item;
}
export const likes = (username: string): Like[] => read(path.join(accountDir(username), 'likes.json'), []);
export function addLike(username: string, url: string) {
    const all = [{ url, likedAt: now() }, ...likes(username).filter(l => l.url !== url)].slice(0, 1000);
    write(path.join(accountDir(username), 'likes.json'), all);
}
export const likesSince = (username: string, ms: number) => likes(username).filter(l => Date.now() - Date.parse(l.likedAt) < ms).length;
