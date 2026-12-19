import fs from 'fs';
import path from 'path';
import { randomUUID, createHash } from 'crypto';

// The local review queue, under media/review/<account>/ (or REVIEW_DIR):
//   <item id>/thread.json + media     found pictures/reels, one each, optionally with a modified version;
//                                     a post is made from one or more of them
//   comments/<id>.json                comment drafts waiting for approval
//   suggestions.json                  accounts to follow (followed only when the user clicks Follow)
//   likes.json                        posts the likes run already liked
// Nothing here goes to MongoDB.

export const root = path.resolve(process.env.REVIEW_DIR || './media/review');

export type Status = 'pending' | 'publishing' | 'published' | 'rejected' | 'uncertain';
export type Variant = 'original' | 'modified';
export interface Media { id: string; file: string; kind: 'image' | 'video'; hash: string; }
// One found picture or reel (an "item"). Items from anywhere can be posted together
// as one carousel; `post` ties the items published in the same post.
export interface Thread {
    id: string; username: string; caption: string; source: string; note: string;
    slide?: number;          // its position in the source post's carousel, from 1
    media: Media[];          // exactly one
    modified?: { media: Media[]; note: string }; // an edited version of it; posting uses whichever is chosen
    published?: Variant; post?: string;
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
export type SuggestionStatus = 'pending' | 'followed' | 'dismissed';
export interface Suggestion {
    username: string; reason: string; evidence: string[]; via?: string; checkedAt: string;
    status?: SuggestionStatus; // missing means pending (older files)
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
    return { id, file, kind, hash: hashOf(bytes) };
}
export function addMedia(t: Thread, bytes: Buffer, kind: Media['kind'], ext: string) {
    if (t.media.length) throw new Error('An item holds one picture or reel');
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
// Checks a post made of several items: 1-10 distinct pending items at their current
// versions, each in the chosen variant. Returns them with the file to upload, in order.
export function preparePost(username: string, picks: unknown, caption: unknown) {
    if (!Array.isArray(picks) || picks.length < 1 || picks.length > 10) throw new Error('Pick 1 to 10 items for the post');
    if (typeof caption !== 'string' || caption.length > 2200) throw new Error('Caption must be at most 2,200 characters');
    const ids = picks.map((p: any) => p?.id);
    if (new Set(ids).size !== ids.length) throw new Error('Each item can be in the post only once');
    return picks.map((p: any) => {
        const t = get(username, String(p.id));
        checkPending(t, p.version, 'posted');
        const variant: Variant = p.variant === 'modified' ? 'modified' : 'original';
        const media = variantMedia(t, variant)[0];
        return { item: t, variant, media, file: path.join(threadDir(username, t.id), media.file) };
    });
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

const suggestionsFile = (username: string) => path.join(accountDir(username), 'suggestions.json');
export const suggestions = (username: string): Suggestion[] => read<Suggestion[]>(suggestionsFile(username), []).map(x => ({ ...x, status: x.status || 'pending' }));
// Newest first. Keeps up to 30 open suggestions; handled ones are kept so they aren't suggested again.
function saveSuggestions(username: string, all: Suggestion[]) {
    const open = all.filter(x => x.status === 'pending').slice(0, 30), done = all.filter(x => x.status !== 'pending').slice(0, 200);
    write(suggestionsFile(username), all.filter(x => open.includes(x) || done.includes(x)));
}
export function suggest(username: string, item: Suggestion) {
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
export const likesSince = (username: string, ms: number) => likes(username).filter(l => Date.now() - Date.parse(l.likedAt) < ms).length;
