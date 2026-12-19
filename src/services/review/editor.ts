import sharp from 'sharp';
import path from 'path';
import { execFileSync } from 'child_process';
import { z } from 'zod';
import * as store from './store';
import * as settings from '../accountSettings';

// Modified versions are made by Claude: it looks at the meme and edits it with
// these tools (erase text, draw text in a matching style, crop, add a caption
// band), checking each step, then saves. It can't generate new pictures.

export type Box = { left: number; top: number; width: number; height: number };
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

export class EditSession {
    private history: Buffer[] = [];
    private constructor(private original: Buffer, private current: Buffer) {}

    static async open(file: string) {
        const png = await sharp(file).rotate().png().toBuffer();
        return new EditSession(png, png);
    }
    static async fromBuffer(bytes: Buffer) {
        const png = await sharp(bytes).png().toBuffer();
        return new EditSession(png, png);
    }

    async size() { const m = await sharp(this.current).metadata(); return { width: m.width!, height: m.height! }; }
    private async commit(next: Buffer) { this.history.push(this.current); this.current = await sharp(next).png().toBuffer(); }
    undo() { if (!this.history.length) throw new Error('Nothing to undo'); this.current = this.history.pop()!; }
    reset() { this.history.push(this.current); this.current = this.original; }
    jpeg() { return sharp(this.current).flatten({ background: '#fff' }).jpeg({ quality: 95 }).toBuffer(); }

    private async clamp(box: Box): Promise<Box> {
        const { width: W, height: H } = await this.size();
        const left = Math.max(0, Math.min(W - 1, Math.round(box.left))), top = Math.max(0, Math.min(H - 1, Math.round(box.top)));
        const width = Math.max(1, Math.min(W - left, Math.round(box.width))), height = Math.max(1, Math.min(H - top, Math.round(box.height)));
        return { left, top, width, height };
    }

    // The image for Claude, optionally with a labelled pixel grid to read coordinates from.
    async view(grid = false, which: 'current' | 'original' = 'current') {
        const src = which === 'original' ? this.original : this.current;
        const { width: W, height: H } = await sharp(src).metadata() as { width: number; height: number };
        let img = sharp(src).flatten({ background: '#fff' });
        if (grid) {
            const step = Math.max(W, H) > 1600 ? 200 : 100, lines: string[] = [];
            for (let x = step; x < W; x += step) lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${H}"/><text x="${x + 3}" y="14">${x}</text>`);
            for (let y = step; y < H; y += step) lines.push(`<line x1="0" y1="${y}" x2="${W}" y2="${y}"/><text x="3" y="${y - 3}">${y}</text>`);
            const svg = `<svg width="${W}" height="${H}"><g stroke="#ff00ff" stroke-opacity=".55" stroke-width="1" fill="#ff00ff" font-size="13" font-family="DejaVu Sans">${lines.join('')}</g></svg>`;
            img = sharp(await img.composite([{ input: Buffer.from(svg) }]).png().toBuffer());
        }
        return { width: W, height: H, jpeg: await img.jpeg({ quality: 85 }).toBuffer() };
    }

    // Removes text in a box by rebuilding those pixels from their surroundings
    // (normalized convolution). mode "light" finds light letters (white meme text)
    // and grows over their outline; "dark" does the same for dark letters; "area"
    // rebuilds the whole box. grow = outline width to cover, in pixels.
    async eraseText(rawBox: Box, mode: 'light' | 'dark' | 'area' = 'light', grow?: number) {
        const box = await this.clamp(rawBox);
        const margin = Math.max(16, Math.round(Math.min(box.width, box.height) / 2));
        const region = await this.clamp({ left: box.left - margin, top: box.top - margin, width: box.width + 2 * margin, height: box.height + 2 * margin });
        const { data, info } = await sharp(this.current).extract(region).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        const w = info.width, h = info.height, bx = box.left - region.left, by = box.top - region.top;
        let mask = new Uint8Array(w * h);
        for (let y = by; y < by + box.height; y++) for (let x = bx; x < bx + box.width; x++) {
            const i = y * w + x, lum = 0.299 * data[i * 3] + 0.587 * data[i * 3 + 1] + 0.114 * data[i * 3 + 2];
            if (mode === 'area' || (mode === 'light' ? lum > 200 : lum < 60)) mask[i] = 1;
        }
        if (mode !== 'area') { // grow over the outline and anti-aliased edges, reaching r px past the box
            const r = Math.round(grow ?? Math.max(4, Math.min(14, box.height * 0.07)));
            const reach = 3 * r, x0 = Math.max(1, bx - reach), x1 = Math.min(w - 2, bx + box.width + reach), y0 = Math.max(1, by - reach), y1 = Math.min(h - 2, by + box.height + reach);
            const outline = (i: number) => { const lum = 0.299 * data[i * 3] + 0.587 * data[i * 3 + 1] + 0.114 * data[i * 3 + 2]; return mode === 'light' ? lum < 90 : lum > 170; };
            // r passes over anything (edges), then up to 2r more through outline-coloured pixels, then 2 to smooth.
            for (let pass = 0; pass < 3 * r + 2; pass++) {
                const grown = mask.slice(), onlyOutline = pass >= r && pass < 3 * r;
                for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
                    const i = y * w + x;
                    if (!mask[i] && (mask[i - 1] || mask[i + 1] || mask[i - w] || mask[i + w]) && (!onlyOutline || outline(i))) grown[i] = 1;
                }
                mask = grown;
            }
        }
        const out = Buffer.from(data), todo = mask.slice();
        const premult = Buffer.alloc(w * h * 3), weight = Buffer.alloc(w * h);
        for (let i = 0; i < w * h; i++) if (!mask[i]) { premult[i * 3] = data[i * 3]; premult[i * 3 + 1] = data[i * 3 + 1]; premult[i * 3 + 2] = data[i * 3 + 2]; weight[i] = 255; }
        // Widening blurs; a pixel is filled once enough real neighbours back its estimate.
        let sigma = mode === 'area' ? Math.max(4, Math.min(box.width, box.height) / 6) : 3;
        for (let round = 0; round < 8 && todo.some(Boolean); round++, sigma *= 1.8) {
            const pb = await sharp(premult, { raw: { width: w, height: h, channels: 3 } }).blur(sigma).raw().toBuffer();
            // sharp may hand a one-channel image back with more channels; read channel 0.
            const { data: wb, info: wi } = await sharp(weight, { raw: { width: w, height: h, channels: 1 } }).blur(sigma).raw().toBuffer({ resolveWithObject: true });
            const need = round === 7 ? 1 : 50, stride = wi.channels;
            for (let i = 0; i < w * h; i++) {
                const wv = wb[i * stride];
                if (!todo[i] || wv < need) continue;
                const k = 255 / wv;
                out[i * 3] = Math.min(255, pb[i * 3] * k); out[i * 3 + 1] = Math.min(255, pb[i * 3 + 1] * k); out[i * 3 + 2] = Math.min(255, pb[i * 3 + 2] * k);
                todo[i] = 0;
            }
        }
        const patch = await sharp(out, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
        await this.commit(await sharp(this.current).composite([{ input: patch, left: region.left, top: region.top }]).png().toBuffer());
    }

    async fill(rawBox: Box, fillColor: string) {
        const box = await this.clamp(rawBox);
        const svg = `<svg width="${box.width}" height="${box.height}"><rect width="100%" height="100%" fill="${color(fillColor, '#ffffff')}"/></svg>`;
        await this.commit(await sharp(this.current).composite([{ input: Buffer.from(svg), left: box.left, top: box.top }]).png().toBuffer());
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
    async drawText(text: string, rawBox: Box, style: TextStyle = {}) {
        if (!text.trim()) throw new Error('No text to draw');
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
        await this.commit(await sharp(this.current).composite([{ input: png, left: Math.max(0, left), top: Math.max(0, top) }]).png().toBuffer());
        return { fontSize: best!.size, lines: best!.lines };
    }

    async crop(rawBox: Box) { const box = await this.clamp(rawBox); await this.commit(await sharp(this.current).extract(box).png().toBuffer()); }

    // A plain band above or below the picture, for caption-style memes.
    async addPanel(where: 'top' | 'bottom', height: number, background = '#ffffff') {
        const h = Math.max(1, Math.min(2000, Math.round(height)));
        await this.commit(await sharp(this.current).extend({ top: where === 'top' ? h : 0, bottom: where === 'bottom' ? h : 0, left: 0, right: 0, background: color(background, '#ffffff') }).png().toBuffer());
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

export interface EditContext { account: string; instruction: string; persona: string; note: string; caption: string }
export type EditResult = { saved: true; note: string } | { saved: false; message: string };

// Starts Claude on the thread's image in the background. The result becomes the
// thread's modified version (replacing any earlier one).
export function startEdit(username: string, threadId: string, mediaId: string | undefined, instruction = '') {
    const t = store.get(username, threadId);
    store.checkPending(t, t.version, 'modified');
    const media = mediaId ? t.media.find(m => m.id === mediaId) : t.media.find(m => m.kind === 'image');
    if (!media || media.kind !== 'image') throw new Error('Choose a still image from the original post');
    if (typeof instruction !== 'string' || instruction.length > 500) throw new Error('Keep the instruction under 500 characters');
    const k = key(username, threadId);
    if (edits[k]?.running) throw new Error('Claude is already editing this post');
    edits[k] = { running: true, message: 'Claude is editing…', instruction };
    void (async () => {
        try {
            const session = await EditSession.open(path.join(store.threadDir(username, threadId), media.file));
            const persona = (await settings.getSettings(username)).persona;
            const result = await claude.run(session, { account: username, instruction, persona, note: t.note, caption: t.caption });
            if (!result.saved) throw new Error(result.message);
            const fresh = store.get(username, threadId);
            if (!fresh.media.some(m => m.id === media.id)) throw new Error('That image was removed while Claude was editing');
            store.setModified(fresh, media.id, store.writeMedia(fresh, await session.jpeg(), 'image', 'jpg'), `Modified: ${result.note}`);
            delete edits[k];
        } catch (e: any) {
            edits[k] = { running: false, message: `Edit failed: ${e.message}`, instruction };
        }
    })();
    return edits[k];
}

const importEsm = new Function('m', 'return import(m)') as (m: string) => Promise<any>;
const MODEL = process.env.EDIT_MODEL || process.env.GOAL_MODEL || 'sonnet';
const SYSTEM = `You edit meme images for an Instagram meme page, using only the tools given. You can't generate pictures: you erase text, draw text, crop and add caption bands.
Make a modified version of the meme: same template and premise, a different punchline, or what the user's instruction asks for. Match the original text style (font look, weight, size, colour, outline, position) so it looks like the meme always said this.
How to work:
1. view with grid=true and find each text block's pixel box (origin top-left, x right, y down). Note the style.
2. Remove only the text you replace, with a box a little larger than the letters. Either rebuild the background with erase_text (mode "light" for white meme text with a dark outline, "dark" for dark text, "area" for a whole region), or cover it with a solid bar using fill (black, or white on a light image). Covering text with a bar is an accepted meme style; use it when erasing leaves smudges.
3. draw_text the new text into the same box in a matching style. Put line breaks where the original had them.
4. Watermark: if the original has a creator's watermark or handle (e.g. "@somepage", a page name or logo text in a corner or along an edge), replace it with our handle, given in the prompt: erase it, then draw our handle in the same spot at the same size, colour and opacity look. If there is no watermark, don't add one.
5. view again and fix leftovers: smudges, ghost letters, misaligned or wrongly sized text. undo or reset if a step made it worse.
6. When it looks clean and the joke lands, call save with the new text as the note (mention a replaced watermark). If the image can't be edited cleanly, call give_up with the reason.
The joke: deadpan and specific, in the page's voice, never explaining itself or trying hard. No wordplay for its own sake, no setup-punchline spelled out. Keep text short like real memes.`;

async function runWithClaude(session: EditSession, ctx: EditContext): Promise<EditResult> {
    const { query, tool, createSdkMcpServer } = await importEsm('@anthropic-ai/claude-agent-sdk');
    let result: EditResult | null = null;
    const show = async (note: string, grid = false, which: 'current' | 'original' = 'current') => {
        const v = await session.view(grid, which);
        return { content: [{ type: 'text', text: `${note}\nImage: ${v.width}x${v.height}px.` }, { type: 'image', data: v.jpeg.toString('base64'), mimeType: 'image/jpeg' }] };
    };
    const step = (name: string, description: string, shape: any, fn: (i: any) => Promise<any>) =>
        tool(name, description, shape, async (i: any) => {
            try { const extra = await fn(i); return show(`${name} done${extra ? ': ' + JSON.stringify(extra) : ''}`); }
            catch (e: any) { return { content: [{ type: 'text', text: `error: ${e.message}` }] }; }
        });
    const box = z.object({ left: z.number(), top: z.number(), width: z.number().positive(), height: z.number().positive() });
    const tools = [
        tool('view', 'Look at the current image; grid=true overlays labelled pixel gridlines.', { grid: z.boolean().optional() }, async (i: any) => show('current image', !!i.grid)),
        tool('view_original', 'Look at the unedited original.', { grid: z.boolean().optional() }, async (i: any) => show('original', !!i.grid, 'original')),
        step('erase_text', 'Remove text inside box by rebuilding it from the surroundings. mode "light" (default): light letters plus their outline (classic white meme text); "dark": dark letters plus outline; "area": rebuild the whole box. grow: outline width in px to cover (default ~7% of box height).',
            { box, mode: z.enum(['light', 'dark', 'area']).optional(), grow: z.number().min(0).max(40).optional() }, i => session.eraseText(i.box, i.mode, i.grow)),
        step('fill', 'Paint box with a solid colour: a plain background, or a black/white bar over old text (an accepted meme style).', { box, color: z.string() }, i => session.fill(i.box, i.color)),
        step('draw_text', `Draw text fitted into box. Use "\\n" for line breaks. Fonts: ${FONTS.join(', ')}. Omit size to fit the box.`,
            {
                text: z.string().min(1).max(300), box, font: z.enum(FONTS as [string, ...string[]]).optional(), weight: z.number().int().min(100).max(900).optional(),
                size: z.number().positive().optional(), fill: z.string().optional(), stroke: z.string().optional().describe('outline colour, or "none"'),
                strokeWidth: z.number().nonnegative().optional(), align: z.enum(['left', 'center', 'right']).optional(), valign: z.enum(['top', 'middle', 'bottom']).optional(),
                uppercase: z.boolean().optional(), italic: z.boolean().optional(), lineHeight: z.number().positive().optional(),
            }, i => session.drawText(i.text, i.box, i)),
        step('crop', 'Crop the image to box.', { box }, i => session.crop(i.box)),
        step('add_panel', 'Add a plain band above or below the picture (caption-style memes).', { where: z.enum(['top', 'bottom']), height: z.number().positive(), color: z.string().optional() },
            i => session.addPanel(i.where, i.height, i.color)),
        step('undo', 'Undo the last change.', {}, async () => session.undo()),
        step('reset', 'Go back to the original image.', {}, async () => session.reset()),
        tool('save', 'Save the current image as the modified version. note: the new text, briefly.', { note: z.string().min(1).max(200) },
            async (i: any) => { result = { saved: true, note: i.note }; return { content: [{ type: 'text', text: 'Saved. Stop now.' }] }; }),
        tool('give_up', "Stop without saving, saying why it can't be edited well.", { reason: z.string().min(1).max(300) },
            async (i: any) => { result = { saved: false, message: i.reason }; return { content: [{ type: 'text', text: 'Recorded. Stop now.' }] }; }),
    ];
    const prompt = `Make a modified version of this meme.\nOur handle (for the watermark): @${ctx.account}\nInstruction: ${ctx.instruction.trim() || 'none; pick a different punchline yourself.'}\n` +
        `Page persona: ${ctx.persona || '(none)'}\nAbout the post: ${ctx.note || '-'}\nIts draft caption: ${ctx.caption || '-'}\nStart with view (grid=true).`;
    const run = query({
        prompt,
        options: { model: MODEL, systemPrompt: SYSTEM, mcpServers: { editor: createSdkMcpServer({ name: 'editor', version: '1.0.0', tools }) },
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
