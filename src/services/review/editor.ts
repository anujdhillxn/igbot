import sharp from 'sharp';
import path from 'path';
import { execFileSync } from 'child_process';
import { z } from 'zod';
import * as store from './store';
import { fingerprint } from './fingerprint';
import * as settings from '../accountSettings';
import { modelOptions } from '../models';
import { Geo, TimedLayer, frameAt, frames as videoFrames, render as renderVideo } from './video';

// Modified versions are made by Claude: it looks at the meme and edits it with
// these tools (cover text with plain boxes, draw text in a matching style, crop,
// add a caption band), checking each step, then saves. It can't generate pictures.

export type Box = { left: number; top: number; width: number; height: number };
export interface TimeRange { from?: number; to?: number }
export interface TextStyle {
    font?: string; weight?: number; size?: number; fill?: string; stroke?: string; strokeWidth?: number;
    align?: 'left' | 'center' | 'right'; valign?: 'top' | 'middle' | 'bottom'; uppercase?: boolean; italic?: boolean; lineHeight?: number;
}

// Fonts offered to Claude, limited to the ones this machine has.
const WANTED = ['Fira Sans Compressed', 'Fira Sans Condensed', 'Ubuntu Sans', 'Liberation Sans Narrow', 'Liberation Sans', 'DejaVu Sans', 'Noto Sans', 'Noto Sans Devanagari', 'Noto Serif', 'Liberation Serif'];
export const FONTS = (() => {
    try {
        const have = execFileSync('fc-list', [':', 'family'], { encoding: 'utf8' });
        const found = WANTED.filter(f => have.split('\n').some(l => l.split(',').includes(f)));
        return found.length ? found : WANTED;
    } catch { return WANTED; }
})();

const escapeXml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!));
const color = (c: string | undefined, fallback: string) => c && /^(#[0-9a-fA-F]{3,8}|[a-z]+|rgba?\([\d\s.,%]+\))$/.test(c) ? c : fallback;

// An edit's state: painted layers (whole-reel or time-ranged, transparent elsewhere,
// same size as the current canvas) and the crops and bands, in order.
interface State { width: number; height: number; layers: TimedLayer[]; geo: Geo[] }
const clear = (width: number, height: number) => sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
const activeAt = (layer: TimedLayer, seconds?: number) => {
    if (layer.from === undefined && layer.to === undefined) return true;
    if (seconds === undefined) return false;
    return (layer.from === undefined || seconds >= layer.from - 1e-4) && (layer.to === undefined || seconds <= layer.to + 1e-4);
};

export class EditSession {
    private history: State[] = [];
    private state: State;
    // For a reel: the file, duration, base frame timestamp, and sample frames to check edits against.
    private constructor(
        private startImage: Buffer,
        private start: State,
        readonly video?: { file: string; baseSeconds: number; duration: number; frames: Buffer[]; seconds: number[]; cache: Map<string, Buffer> },
    ) { this.state = start; }

    private static async begin(png: Buffer, video?: EditSession['video']) {
        const m = await sharp(png).metadata();
        const width = m.width!, height = m.height!;
        return new EditSession(png, { width, height, layers: [{ image: await clear(width, height) }], geo: [] }, video);
    }
    static async open(file: string) { return EditSession.begin(await sharp(file).rotate().png().toBuffer()); }
    static async fromBuffer(bytes: Buffer) { return EditSession.begin(await sharp(bytes).png().toBuffer()); }
    // A reel: edits can target the whole reel or specific [from, to] second windows.
    static async openVideo(file: string) {
        const f = await videoFrames(file);
        const base = await sharp(f.base).png().toBuffer();
        const cache = new Map<string, Buffer>();
        cache.set(f.baseSeconds.toFixed(2), base);
        f.seconds.forEach((sec, i) => cache.set(sec.toFixed(2), f.samples[i]));
        return EditSession.begin(base, { file, baseSeconds: f.baseSeconds, duration: f.duration, frames: f.samples, seconds: f.seconds, cache });
    }

    async size() { return { width: this.state.width, height: this.state.height }; }
    private clampTime(seconds: number) {
        if (!this.video) throw new Error('Timestamps are only for reels');
        if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Timestamp must be a non-negative number of seconds');
        return Math.min(seconds, Math.max(0, this.video.duration - 0.05));
    }
    private normalizeRange(range?: TimeRange): TimeRange | undefined {
        if (!range || (range.from === undefined && range.to === undefined)) return undefined;
        if (!this.video) throw new Error('Time ranges (from/to) are only for reels');
        const from = range.from !== undefined ? Math.max(0, range.from) : undefined;
        const to = range.to !== undefined ? Math.max(0, range.to) : undefined;
        if (from !== undefined && !Number.isFinite(from)) throw new Error('Invalid start time (from)');
        if (to !== undefined && !Number.isFinite(to)) throw new Error('Invalid end time (to)');
        if (from !== undefined && to !== undefined && to <= from) throw new Error('End time (to) must be greater than start time (from)');
        return { from, to };
    }
    sampleTimeFor(range?: TimeRange): number | undefined {
        if (!this.video) return undefined;
        if (!range || (range.from === undefined && range.to === undefined)) return this.video.baseSeconds;
        const lo = range.from ?? 0;
        const hi = range.to ?? this.video.duration;
        return this.clampTime((lo + hi) / 2);
    }
    private async frameAtCached(seconds: number): Promise<Buffer> {
        if (!this.video) throw new Error('This is a picture, not a reel');
        const clamped = this.clampTime(seconds);
        const k = clamped.toFixed(2);
        const hit = this.video.cache.get(k);
        if (hit) return hit;
        const raw = await frameAt(this.video.file, clamped);
        this.video.cache.set(k, raw);
        return raw;
    }
    private commit(next: State) {
        this.history.push(this.state);
        this.state = next;
    }
    // Paints onto the matching layer (coalescing consecutive calls with the same [from, to]).
    private async paint(input: Buffer, left: number, top: number, range?: TimeRange) {
        const norm = this.normalizeRange(range);
        const from = norm?.from, to = norm?.to;
        const over = [{ input, left, top }];
        const layers = [...this.state.layers];
        const last = layers[layers.length - 1];
        if (last && last.from === from && last.to === to) {
            layers[layers.length - 1] = { ...last, image: await sharp(last.image).composite(over).png().toBuffer() };
        } else {
            const base = await clear(this.state.width, this.state.height);
            layers.push({ from, to, image: await sharp(base).composite(over).png().toBuffer() });
        }
        this.commit({ ...this.state, layers });
    }
    undo() { if (!this.history.length) throw new Error('Nothing to undo'); this.state = this.history.pop()!; }
    reset() { this.history.push(this.state); this.state = this.start; }
    async jpeg() {
        if (!this.video) return sharp(await this.onFrame(this.startImage)).flatten({ background: '#fff' }).jpeg({ quality: 95 }).toBuffer();
        const timed = this.state.layers.find(l => l.from !== undefined || l.to !== undefined);
        const at = timed && !activeAt(timed, this.video.baseSeconds)
            ? this.sampleTimeFor({ from: timed.from, to: timed.to })!
            : this.video.baseSeconds;
        const raw = await this.frameAtCached(at);
        return sharp(await this.onFrame(raw, at)).flatten({ background: '#fff' }).jpeg({ quality: 95 }).toBuffer();
    }

    // The current edit applied to one frame of the reel (or the image).
    private async onFrame(frame: Buffer, seconds?: number) {
        let img = await sharp(frame).png().toBuffer();
        for (const g of this.state.geo) img = await (g.op === 'crop' ? sharp(img).extract(g.box)
            : sharp(img).extend({ top: g.where === 'top' ? g.height : 0, bottom: g.where === 'bottom' ? g.height : 0, left: 0, right: 0, background: '#000000' })).png().toBuffer();
        const active = this.state.layers.filter(l => activeAt(l, seconds)).map(l => ({ input: l.image }));
        return active.length ? sharp(img).composite(active).png().toBuffer() : img;
    }
    // The edit on frames from across the reel (or custom timestamps), side by side.
    async viewFrames(times?: number[]) {
        if (!this.video) throw new Error('This is a picture, not a reel');
        let seconds: number[];
        let rawFrames: Buffer[];
        if (times && times.length) {
            if (times.length > 8) throw new Error('Request at most 8 timestamps at a time');
            seconds = times.map(t => this.clampTime(t));
            rawFrames = await Promise.all(seconds.map(t => this.frameAtCached(t)));
        } else {
            seconds = this.video.seconds;
            rawFrames = this.video.frames;
        }
        const tiles = await Promise.all(rawFrames.map(async (f, i) => sharp(await this.onFrame(f, seconds[i])).resize({ height: 640 }).png().toBuffer({ resolveWithObject: true })));
        const gap = 12, width = tiles.reduce((w, t) => w + t.info.width + gap, -gap);
        let left = 0;
        const composite = tiles.map(t => { const c = { input: t.data, left, top: 0 }; left += t.info.width + gap; return c; });
        const jpeg = await sharp({ create: { width, height: 640, channels: 3, background: '#808080' } }).composite(composite).jpeg({ quality: 80 }).toBuffer();
        return { jpeg, seconds };
    }
    // The finished reel: crops, bands, and whole-reel or time-ranged layers, audio unchanged.
    async renderVideo() {
        if (!this.video) throw new Error('This is a picture, not a reel');
        return renderVideo(this.video.file, this.state.geo, this.state.layers);
    }

    private async clamp(box: Box): Promise<Box> {
        const { width: W, height: H } = await this.size();
        const left = Math.max(0, Math.min(W - 1, Math.round(box.left))), top = Math.max(0, Math.min(H - 1, Math.round(box.top)));
        const width = Math.max(1, Math.min(W - left, Math.round(box.width))), height = Math.max(1, Math.min(H - top, Math.round(box.height)));
        return { left, top, width, height };
    }

    // The image for Claude, optionally with a labelled pixel grid to read coordinates from.
    // For reels, `at` picks any timestamp in seconds (defaults to baseSeconds).
    async view(grid = false, which: 'current' | 'original' = 'current', at?: number) {
        let rendered: Buffer;
        let shownAt: number | undefined;
        if (this.video) {
            shownAt = at !== undefined ? this.clampTime(at) : this.video.baseSeconds;
            const raw = await this.frameAtCached(shownAt);
            rendered = which === 'original' ? raw : await this.onFrame(raw, shownAt);
        } else {
            if (at !== undefined) throw new Error('Timestamps (at) are only for reels');
            rendered = which === 'original' ? this.startImage : await this.onFrame(this.startImage);
        }
        const { width: W, height: H } = await sharp(rendered).metadata() as { width: number; height: number };
        let img = sharp(rendered).flatten({ background: '#fff' });
        if (grid) {
            const step = Math.max(W, H) > 1600 ? 200 : 100, lines: string[] = [];
            for (let x = step; x < W; x += step) lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${H}"/><text x="${x + 3}" y="14">${x}</text>`);
            for (let y = step; y < H; y += step) lines.push(`<line x1="0" y1="${y}" x2="${W}" y2="${y}"/><text x="3" y="${y - 3}">${y}</text>`);
            const svg = `<svg width="${W}" height="${H}"><g stroke="#ff00ff" stroke-opacity=".55" stroke-width="1" fill="#ff00ff" font-size="13" font-family="DejaVu Sans">${lines.join('')}</g></svg>`;
            img = sharp(await img.composite([{ input: Buffer.from(svg) }]).png().toBuffer());
        }
        return { width: W, height: H, jpeg: await img.jpeg({ quality: 85 }).toBuffer(), at: shownAt };
    }

    // A plain box over old text. "auto" takes the most common colour just outside
    // the box, so it blends into a plain background.
    async fill(rawBox: Box, fillColor: string, range?: TimeRange) {
        const box = await this.clamp(rawBox);
        const norm = this.normalizeRange(range);
        const paint = fillColor === 'auto' ? await this.surroundingColour(box, this.sampleTimeFor(norm)) : color(fillColor, '#ffffff');
        const svg = `<svg width="${box.width}" height="${box.height}"><rect width="100%" height="100%" fill="${paint}"/></svg>`;
        await this.paint(await sharp(Buffer.from(svg)).png().toBuffer(), box.left, box.top, norm);
    }

    private async surroundingColour(box: Box, at?: number) {
        const ring = await this.clamp({ left: box.left - 6, top: box.top - 6, width: box.width + 12, height: box.height + 12 });
        const raw = this.video ? await this.frameAtCached(at ?? this.video.baseSeconds) : this.startImage;
        const base = await this.onFrame(raw, at);
        const { data, info } = await sharp(base).extract(ring).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        const counts = new Map<number, number>(); let best = 0, bestKey = 0xffffff;
        for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
            const gx = ring.left + x, gy = ring.top + y;
            if (gx >= box.left && gx < box.left + box.width && gy >= box.top && gy < box.top + box.height) continue;
            const i = (y * info.width + x) * info.channels, k = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
            const n = (counts.get(k) || 0) + 1; counts.set(k, n); if (n > best) { best = n; bestKey = k; }
        }
        const c = (shift: number) => (((bestKey >> shift) & 31) << 3 | 4).toString(16).padStart(2, '0');
        return '#' + c(10) + c(5) + c(0);
    }

    // Renders lines of text as a tight transparent image.
    private async renderText(lines: string[], size: number, s: TextStyle) {
        const font = FONTS.includes(s.font || '') ? s.font! : FONTS[0];
        const stroke = s.stroke === 'none' ? 0 : (s.strokeWidth ?? Math.max(2, size * 0.09));
        const lh = size * (s.lineHeight || 1.12), pad = Math.ceil(stroke + size * 0.4);
        const longest = Math.max(...lines.map(l => l.length), 1);
        const W = Math.ceil(longest * size * 1.05 + 2 * pad), H = Math.ceil(lines.length * lh + 2 * pad);
        const anchor = s.align === 'left' ? 'start' : s.align === 'right' ? 'end' : 'middle', x = anchor === 'start' ? pad : anchor === 'end' ? W - pad : W / 2;
        const spans = lines.map((l, i) => `<tspan x="${x}" y="${pad + size + i * lh}">${escapeXml(l)}</tspan>`).join('');
        const svg = `<svg width="${W}" height="${H}"><text text-anchor="${anchor}" font-family="${escapeXml(font)}" font-size="${size}" font-weight="${s.weight || 800}" font-style="${s.italic ? 'italic' : 'normal'}"` +
            ` fill="${color(s.fill, '#ffffff')}" ${stroke ? `stroke="${color(s.stroke, '#000000')}" stroke-width="${stroke}" stroke-linejoin="round" paint-order="stroke"` : ''}>${spans}</text></svg>`;
        // Crop to the drawn pixels (alpha > 0).
        const { data, info } = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        let x0 = info.width, y0 = info.height, x1 = -1, y1 = -1;
        for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) if (data[(y * info.width + x) * 4 + 3] > 8) {
            if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        if (x1 < 0) throw new Error('Nothing was drawn; is the font available?');
        const crop = { left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
        const png = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).extract(crop).png().toBuffer();
        return { png, width: crop.width, height: crop.height };
    }

    // Draws text inside a box. Without a size, the largest size that fits is used;
    // lines come from "\n" in the text, otherwise words are wrapped to fit best.
    async drawText(text: string, rawBox: Box, style: TextStyle = {}, range?: TimeRange) {
        if (!text.trim()) throw new Error('No text to draw');
        const norm = this.normalizeRange(range);
        const box = await this.clamp(rawBox), t = style.uppercase ? text.toUpperCase() : text;
        const words = t.split(/\s+/).filter(Boolean);
        const layouts: string[][] = t.includes('\n') ? [t.split('\n')] : [1, 2, 3, 4].filter(n => n <= words.length).map(n => wrap(words, n));
        let best: { lines: string[]; size: number } | null = null;
        for (const lines of layouts) {
            const probe = await this.renderText(lines, 100, style);
            const size = style.size || Math.floor(100 * Math.min(box.width / probe.width, box.height / probe.height) * 0.96);
            if (!best || size > best.size) best = { lines, size };
            if (style.size) break;
        }
        const r = await this.renderText(best!.lines, Math.max(8, best!.size), style);
        const left = box.left + (style.align === 'left' ? 0 : style.align === 'right' ? box.width - r.width : Math.round((box.width - r.width) / 2));
        const top = box.top + (style.valign === 'top' ? 0 : style.valign === 'bottom' ? box.height - r.height : Math.round((box.height - r.height) / 2));
        const { width: W, height: H } = await this.size();
        const png = await sharp(r.png).extract({ left: Math.max(0, -left), top: Math.max(0, -top), width: Math.min(r.width, W - Math.max(0, left)) - Math.max(0, -left), height: Math.min(r.height, H - Math.max(0, top)) - Math.max(0, -top) }).toBuffer();
        await this.paint(png, Math.max(0, left), Math.max(0, top), norm);
        return { fontSize: best!.size, lines: best!.lines };
    }

    async crop(rawBox: Box) {
        const box = await this.clamp(rawBox);
        const layers = await Promise.all(this.state.layers.map(async l => ({ ...l, image: await sharp(l.image).extract(box).png().toBuffer() })));
        this.commit({ width: box.width, height: box.height, layers, geo: [...this.state.geo, { op: 'crop', box }] });
    }

    // A plain band above or below the picture, for caption-style memes.
    async addPanel(where: 'top' | 'bottom', height: number, background = '#ffffff') {
        const h = Math.max(1, Math.min(2000, Math.round(height))), bg = color(background, '#ffffff');
        const solid = { top: where === 'top' ? h : 0, bottom: where === 'bottom' ? h : 0, left: 0, right: 0, background: bg };
        const transparent = { top: where === 'top' ? h : 0, bottom: where === 'bottom' ? h : 0, left: 0, right: 0, background: { r: 0, g: 0, b: 0, alpha: 0 } };
        const layers = await Promise.all(this.state.layers.map(async (l, idx) => ({
            ...l,
            image: await sharp(l.image).extend(idx === 0 ? solid : transparent).png().toBuffer(),
        })));
        this.commit({ width: this.state.width, height: this.state.height + h, layers, geo: [...this.state.geo, { op: 'pad', where, height: h }] });
    }
}

// Splits words into n lines of similar length.
function wrap(words: string[], n: number) {
    const total = words.join(' ').length, target = total / n, lines: string[] = [];
    let line = '';
    for (const w of words) {
        if (line && (line + ' ' + w).length > target * 1.15 && lines.length < n - 1) { lines.push(line); line = w; }
        else line = line ? line + ' ' + w : w;
    }
    lines.push(line);
    return lines;
}

// ---- running an edit ----

export const edits: Record<string, { running: boolean; message: string; instruction: string }> = {};
const key = (username: string, threadId: string) => `${username}/${threadId}`;
export const editsFor = (username: string) => Object.fromEntries(Object.entries(edits).filter(([k]) => k.startsWith(username + '/')).map(([k, v]) => [k.split('/')[1], v]));

export interface EditContext {
    account: string; instruction: string; persona: string; note: string; caption: string;
    notes: string;                               // what the owner wants, learned from their decisions
    earlier: { asked: string; made: string }[];  // modified versions of this picture already made and asked to replace
}
export type EditResult = { saved: true; note: string } | { saved: false; message: string };

// Starts Claude on the thread's image in the background. The result becomes the
// thread's modified version (replacing any earlier one). by: the user, or a run's own idea.
export function startEdit(username: string, threadId: string, mediaId: string | undefined, instruction = '', by: 'user' | 'run' = 'user') {
    const t = store.get(username, threadId);
    store.checkPending(t, t.version, 'modified');
    const media = mediaId ? t.media.find(m => m.id === mediaId) : t.media[0];
    if (!media) throw new Error('Choose a picture or reel from the original post');
    if (typeof instruction !== 'string' || instruction.length > 500) throw new Error('Keep the instruction under 500 characters');
    const k = key(username, threadId);
    if (edits[k]?.running) throw new Error('Claude is already editing this post');
    edits[k] = { running: true, message: 'Waiting for another edit to finish…', instruction };
    void queued(async () => {
        edits[k] = { running: true, message: 'Claude is editing…', instruction };
        try {
            const file = path.join(store.threadDir(username, threadId), media.file);
            const session = media.kind === 'video' ? await EditSession.openVideo(file) : await EditSession.open(file);
            const persona = (await settings.getSettings(username)).persona;
            const earlier = (store.get(username, threadId).edits || []).filter(e => e.made).map(e => ({ asked: e.instruction, made: e.made! }));
            const result = await claude.run(session, { account: username, instruction, persona, note: t.note, caption: t.caption, notes: store.notes(username).text, earlier });
            if (!result.saved) { store.logEdit(username, threadId, { by, instruction, failed: result.message }); throw new Error(result.message); }
            const fresh = store.get(username, threadId);
            if (!fresh.media.some(m => m.id === media.id)) throw new Error('That picture or reel was removed while Claude was editing');
            let made: store.Media;
            if (session.video) {
                edits[k] = { running: true, message: 'Applying the edit to the whole reel…', instruction };
                const thumb = (await sharp(await session.jpeg()).resize({ width: 480, withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer()).toString('base64');
                made = store.writeMedia(fresh, await session.renderVideo(), 'video', 'mp4', undefined, thumb);
            } else {
                const jpeg = await session.jpeg();
                made = store.writeMedia(fresh, jpeg, 'image', 'jpg', await fingerprint(jpeg));
            }
            store.setModified(store.get(username, threadId), media.id, made, `Modified: ${result.note}`);
            store.logEdit(username, threadId, { by, instruction, made: result.note });
            delete edits[k];
        } catch (e: any) {
            edits[k] = { running: false, message: `Edit failed: ${e.message}`, instruction };
        }
    });
    return edits[k];
}

// Every saved item gets an edit, so a content run can start several: run at most
// two at a time and queue the rest.
const MAX_EDITS = 2;
let active = 0;
const waiting: (() => void)[] = [];
async function queued(job: () => Promise<void>) {
    if (active >= MAX_EDITS) await new Promise<void>(go => waiting.push(go));
    active++;
    try { await job(); } finally { active--; waiting.shift()?.(); }
}

const importEsm = new Function('m', 'return import(m)') as (m: string) => Promise<any>;
// Edits are what gets posted, so they get the strongest model.
const MODEL = process.env.EDIT_MODEL || 'opus';
const SYSTEM = `You edit meme images for an Instagram meme page, using only the tools given. You can't generate pictures: you cover text with plain boxes, draw text, crop and add caption bands.
Make a modified version of the meme: same template and premise, a different punchline, or what the user's instruction asks for. Match the original text style (font look, weight, size, colour, outline, position) so it looks like the meme always said this.
How to work:
1. view with grid=true and find each text block's pixel box (origin top-left, x right, y down). Note the style.
2. Cover only the text you replace with one plain box (fill), a little larger than the letters: a black or white bar (an accepted meme style), or color "auto" to match the plain background around it. Never try to rebuild or smudge the picture behind text.
3. draw_text the new text into the same box in a matching style. Put line breaks where the original had them.
4. Watermark: if the original has a creator's watermark or handle (e.g. "@somepage", a page name or logo text in a corner or along an edge), replace it with our handle, given in the prompt: cover it with a small fill box (color "auto" usually blends in), then draw our handle in the same spot at the same size and colour. If there is no watermark, don't add one.
5. view again and fix leftovers: old letters peeking out of a box, misaligned or wrongly sized text. undo or reset if a step made it worse.
6. When it looks clean and the joke lands, call save with the new text as the note (mention a replaced watermark). If the image can't be edited cleanly, call give_up with the reason.
The joke: deadpan and specific, in the page's voice, never explaining itself or trying hard. No wordplay for its own sake, no setup-punchline spelled out. Keep text short like real memes.`;
const REEL = `This is a reel. Crops and bands apply to the whole reel, and audio stays as it is. Boxes and text (fill / draw_text) can apply to the whole reel OR only to a specific time window using optional \`from\` and \`to\` (in seconds).
- Start by calling view_frames early to see the full timeline. If text only appears for part of the reel (e.g. an opening DM bubble) or changes between cuts, call view_frames with custom \`times\` around the transition (e.g. [4.5, 5.0, 5.4, 5.7, 6.0]) to pinpoint the exact start/end seconds, and call view(grid=true, at=<seconds>) to read the pixel box for each segment.
- Pass \`from\` and \`to\` (in seconds) to fill and draw_text so the cover box and replacement text appear ONLY while that original text is on screen. Omit \`from\`/\`to\` for text that stays on the whole reel (like a persistent caption bar or watermark).
- Prefer black or white bars: "auto" matches one frame and can look wrong when the scene behind the box changes.
- Before saving, call view_frames — including timestamps just inside AND just outside each edit's \`from\`/\`to\` boundary — to verify old text is fully covered and no stray box lingers after a cut.
- Only give_up if text continuously moves/tracks across frames or the joke depends purely on spoken audio.`;

async function runWithClaude(session: EditSession, ctx: EditContext): Promise<EditResult> {
    const { query, tool, createSdkMcpServer } = await importEsm('@anthropic-ai/claude-agent-sdk');
    let result: EditResult | null = null;
    const show = async (note: string, grid = false, which: 'current' | 'original' = 'current', at?: number) => {
        const v = await session.view(grid, which, at);
        const stamp = v.at !== undefined ? ` at ${v.at.toFixed(2)}s` : '';
        return { content: [{ type: 'text', text: `${note}${stamp}\nImage: ${v.width}x${v.height}px.` }, { type: 'image', data: v.jpeg.toString('base64'), mimeType: 'image/jpeg' }] };
    };
    const step = (name: string, description: string, shape: any, fn: (i: any) => Promise<any>, atOf?: (i: any) => number | undefined) =>
        tool(name, description, shape, async (i: any) => {
            try { const extra = await fn(i); return show(`${name} done${extra ? ': ' + JSON.stringify(extra) : ''}`, false, 'current', atOf?.(i)); }
            catch (e: any) { return { content: [{ type: 'text', text: `error: ${e.message}` }] }; }
        });
    const box = z.object({ left: z.number(), top: z.number(), width: z.number().positive(), height: z.number().positive() });
    const timeFields = session.video ? {
        from: z.number().nonnegative().optional().describe('Reels only: start time in seconds (omit for whole reel)'),
        to: z.number().nonnegative().optional().describe('Reels only: end time in seconds (omit for whole reel)'),
    } : {};
    const rangeOf = (i: any): TimeRange | undefined => (i.from !== undefined || i.to !== undefined) ? { from: i.from, to: i.to } : undefined;
    const tools = [
        tool('view', 'Look at the current image; grid=true overlays labelled pixel gridlines.' + (session.video ? ' Pass `at` (seconds) to inspect any timestamp of the reel.' : ''),
            { grid: z.boolean().optional(), ...(session.video ? { at: z.number().nonnegative().optional() } : {}) },
            async (i: any) => show('current image', !!i.grid, 'current', i.at)),
        tool('view_original', 'Look at the unedited original.' + (session.video ? ' Pass `at` (seconds) to inspect any timestamp.' : ''),
            { grid: z.boolean().optional(), ...(session.video ? { at: z.number().nonnegative().optional() } : {}) },
            async (i: any) => show('original', !!i.grid, 'original', i.at)),
        step('fill', 'Cover box with one plain colour: a black/white bar over old text (an accepted meme style), any colour, or "auto" for the colour around the box.' + (session.video ? ' Optional from/to (seconds) limits the box to part of the reel.' : ''),
            { box, color: z.string(), ...timeFields },
            i => session.fill(i.box, i.color, rangeOf(i)),
            i => session.sampleTimeFor(rangeOf(i))),
        step('draw_text', `Draw text fitted into box. Use "\\n" for line breaks. Fonts: ${FONTS.join(', ')}. Omit size to fit the box.` + (session.video ? ' Optional from/to (seconds) limits the text to part of the reel.' : ''),
            {
                text: z.string().min(1).max(300), box, font: z.enum(FONTS as [string, ...string[]]).optional(), weight: z.number().int().min(100).max(900).optional(),
                size: z.number().positive().optional(), fill: z.string().optional(), stroke: z.string().optional().describe('outline colour, or "none"'),
                strokeWidth: z.number().nonnegative().optional(), align: z.enum(['left', 'center', 'right']).optional(), valign: z.enum(['top', 'middle', 'bottom']).optional(),
                uppercase: z.boolean().optional(), italic: z.boolean().optional(), lineHeight: z.number().positive().optional(),
                ...timeFields,
            },
            i => session.drawText(i.text, i.box, i, rangeOf(i)),
            i => session.sampleTimeFor(rangeOf(i))),
        step('crop', 'Crop the image to box.', { box }, i => session.crop(i.box)),
        step('add_panel', 'Add a plain band above or below the picture (caption-style memes).', { where: z.enum(['top', 'bottom']), height: z.number().positive(), color: z.string().optional() },
            i => session.addPanel(i.where, i.height, i.color)),
        ...(session.video ? [tool('view_frames', 'Reels only: see your current edit applied to frames side by side. Omit `times` for 4 evenly spaced frames, or pass up to 8 timestamps in seconds (e.g. [4.5, 5.2, 5.8, 6.2]) to pinpoint when text appears or disappears.',
            { times: z.array(z.number().nonnegative()).min(1).max(8).optional() },
            async (i: any) => {
                const v = await session.viewFrames(i.times);
                return { content: [{ type: 'text', text: `Reel duration: ${session.video!.duration.toFixed(2)}s. Frames at ${v.seconds.map(s => s.toFixed(2) + 's').join(', ')}, left to right, with your edit applied.` }, { type: 'image', data: v.jpeg.toString('base64'), mimeType: 'image/jpeg' }] };
            })] : []),
        step('undo', 'Undo the last change.', {}, async () => session.undo()),
        step('reset', 'Go back to the original image.', {}, async () => session.reset()),
        tool('save', 'Save the current image as the modified version. note: the new text, briefly.', { note: z.string().min(1).max(200) },
            async (i: any) => { result = { saved: true, note: i.note }; return { content: [{ type: 'text', text: 'Saved. Stop now.' }] }; }),
        tool('give_up', "Stop without saving, saying why it can't be edited well.", { reason: z.string().min(1).max(300) },
            async (i: any) => { result = { saved: false, message: i.reason }; return { content: [{ type: 'text', text: 'Recorded. Stop now.' }] }; }),
    ];
    const prompt = `Make a modified version of this meme.\nOur handle (for the watermark): @${ctx.account}\nInstruction: ${ctx.instruction.trim() || 'none; pick a different punchline yourself.'}\n` +
        `Page persona: ${ctx.persona || '(none)'}\nAbout the post: ${ctx.note || '-'}\nIts draft caption: ${ctx.caption || '-'}\n` +
        (ctx.notes ? `What the owner wants, learned from their decisions (follow it):\n${ctx.notes}\n` : '') +
        (ctx.earlier.length ? `Modified versions of this picture already made, each of which the owner asked to replace: ${JSON.stringify(ctx.earlier)}. ` +
            `They missed: make something clearly different, and follow the new instruction above all.\n` : '') +
        (session.video ? `This is a ${session.video.duration.toFixed(1)}s reel: call view_frames early to see the full timeline. You can pass from/to (in seconds) on fill and draw_text to edit text that only appears for part of the reel or changes mid-reel.\n` : '') +
        `Start with view (grid=true).`;
    const run = query({
        prompt,
        options: { ...modelOptions(MODEL), systemPrompt: session.video ? `${SYSTEM}\n${REEL}` : SYSTEM, mcpServers: { editor: createSdkMcpServer({ name: 'editor', version: '1.0.0', tools }) },
            tools: [], allowedTools: tools.map((t: any) => `mcp__editor__${t.name}`), settingSources: [], maxTurns: 40 },
    });
    for await (const msg of run) {
        if (result) break;
        if (msg.type === 'result' && msg.subtype !== 'success' && !result) result = { saved: false, message: `Claude stopped (${msg.subtype})` };
        if (msg.type === 'result' && msg.is_error && !result) result = { saved: false, message: String(msg.result || 'Claude returned an error') };
    }
    return result || { saved: false, message: 'Claude finished without saving an edit' };
}

// Indirection so tests can stand in for Claude.
export const claude = { run: runWithClaude };
