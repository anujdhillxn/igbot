import { Page } from 'playwright';
import sharp from 'sharp';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
const execFileAsync = promisify(execFile);
import * as store from './store';

export function postUrl(raw: string) {
    const url = new URL(raw);
    if (!/(^|\.)instagram\.com$/.test(url.hostname) || !/^\/(?:[^/]+\/)?(?:p|reel|reels)\/[\w-]+\/?$/.test(url.pathname)) throw new Error('Open an individual Instagram post or reel first');
    return url.origin + url.pathname;
}
export async function capture(page: Page, username: string, caption: string, note: string, threadId?: string) {
    if (caption.length > 2200) throw new Error('Caption is too long');
    const source = postUrl(page.url());
    const t = threadId ? store.get(username, threadId) : store.create(username, caption, source, note);
    if (t.status !== 'pending' || t.source !== source) throw new Error('Append only slides from the same source to a pending thread');
    const candidate = await page.evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll('[role=dialog]'));
        const scope = dialogs[dialogs.length - 1] || document.querySelector('article') || document.querySelector('main');
        if (!scope) return null;
        const media = Array.from(scope.querySelectorAll('video, img')).map(el => {
            const r = el.getBoundingClientRect();
            const visibleWidth = Math.max(0, Math.min(r.right,innerWidth)-Math.max(r.left,0));
            const visibleHeight = Math.max(0, Math.min(r.bottom,innerHeight)-Math.max(r.top,0));
            const element = el as HTMLVideoElement & HTMLImageElement;
            return { url: element.currentSrc || element.src, video: el.tagName === 'VIDEO', area: visibleWidth * visibleHeight, width: r.width, height: r.height };
        }).filter(x => x.width > 200 && x.height > 150 && x.area > 30000);
        media.sort((a,b) => Number(b.video)-Number(a.video) || b.area-a.area);
        return media[0] || null;
    });
    if (!candidate) throw new Error('No visible post media. Scroll the post into view first.');
    if (candidate.url.startsWith('blob:') && candidate.video) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'igbot-reel-'));
        try {
            const cookies = await page.context().cookies('https://www.instagram.com');
            const cookieFile = path.join(dir, 'cookies.txt');
            fs.writeFileSync(cookieFile, '# Netscape HTTP Cookie File\n' + cookies.map(c => [c.domain,c.domain.startsWith('.')?'TRUE':'FALSE',c.path,c.secure?'TRUE':'FALSE',Math.max(0,Math.floor(c.expires)),c.name,c.value].join('\t')).join('\n'), {mode:0o600});
            await execFileAsync(process.env.YT_DLP || path.join(os.homedir(),'.local/bin/yt-dlp'), ['--cookies',cookieFile,'--no-playlist','--max-filesize','80M','--format','best[ext=mp4]/best','--output',path.join(dir,'reel.%(ext)s'),'--no-warnings',source], {timeout:120000,maxBuffer:1024*1024});
            const file = fs.readdirSync(dir).find(x=>x==='reel.mp4');
            if (!file) throw new Error('No MP4 video was downloaded');
            const bytes=fs.readFileSync(path.join(dir,file));
            if(bytes.length>80*1024*1024)throw new Error('Reel exceeds 80 MB');
            return store.addMedia(t,bytes,'video','mp4');
        } catch { throw new Error('Could not download this streamed reel. Try another post or check yt-dlp installation.'); }
        finally {fs.rmSync(dir,{recursive:true,force:true});}
    }
    const url = new URL(candidate.url);
    if (url.protocol !== 'https:' || !/(^|\.)(cdninstagram\.com|fbcdn\.net|instagram\.com)$/.test(url.hostname)) throw new Error('Unsupported media host');
    const response = await page.context().request.get(url.toString(), { timeout: 30000, maxRedirects: 0 });
    if (!response.ok()) throw new Error(`Media download failed (${response.status()})`);
    const type = response.headers()['content-type'] || '';
    const bytes = await response.body();
    if (bytes.length > 80 * 1024 * 1024) throw new Error('Media exceeds 80 MB limit');
    if (candidate.video) {
        if (!type.startsWith('video/mp4')) throw new Error('Only MP4 reels are supported');
        return store.addMedia(t, bytes, 'video', 'mp4');
    }
    if (!type.startsWith('image/')) throw new Error('Expected image media');
    const image = await sharp(bytes).rotate().jpeg({ quality: 95 }).toBuffer();
    return store.addMedia(t, image, 'image', 'jpg');
}

// Makes the thread's modified version: one still image with new text on top (optionally
// cropped first to remove the old text). The other slides stay as they are.
export async function remix(username: string, id: string, mediaId: string, text: string, crop?: { left: number; top: number; width: number; height: number }) {
    const t = store.get(username, id), media = t.media.find(x => x.id === mediaId);
    if (!media || media.kind !== 'image') throw new Error('Choose a still image from the original post');
    if (typeof text !== 'string' || !text.trim() || text.length > 240) throw new Error('Use 1–240 characters for the new meme text');
    store.checkPending(t, t.version, 'modified');
    let image = sharp(path.join(store.threadDir(username, id), media.file));
    if (crop) image = image.extract(crop);
    const content = await image.resize({ width: 1080 }).png().toBuffer();
    const meta = await sharp(content).metadata();
    const lines: string[] = []; let line = '';
    for (const word of text.split(/\s+/)) { if ((line + ' ' + word).trim().length > 38 && line) { lines.push(line); line = ''; } line = (line + ' ' + word).trim(); }
    if (line) lines.push(line);
    const height = lines.length * 55 + 48;
    const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!));
    const svg = Buffer.from(`<svg width="1080" height="${height}"><rect width="100%" height="100%" fill="white"/>${lines.map((l, i) => `<text x="35" y="${60 + i * 55}" fill="black" font-family="DejaVu Sans, sans-serif" font-size="43">${escape(l)}</text>`).join('')}</svg>`);
    const bytes = await sharp({ create: { width: 1080, height: height + meta.height!, channels: 3, background: 'white' } })
        .composite([{ input: svg, top: 0, left: 0 }, { input: content, top: height, left: 0 }]).jpeg({ quality: 95 }).toBuffer();
    return store.setModified(t, media.id, store.writeMedia(t, bytes, 'image', 'jpg'), `Modified: ${text}`);
}
