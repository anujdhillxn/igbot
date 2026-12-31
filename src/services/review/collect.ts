import { Page } from 'patchright';
import sharp from 'sharp';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
const execFileAsync = promisify(execFile);
import * as store from './store';
import { fingerprint } from './fingerprint';
import * as video from './video';

export function postUrl(raw: string) {
    const url = new URL(raw);
    if (!/(^|\.)instagram\.com$/.test(url.hostname) || !/^\/(?:[^/]+\/)?(?:p|reel|reels)\/[\w-]+\/?$/.test(url.pathname)) throw new Error('Open an individual Instagram post or reel first');
    return url.origin + url.pathname;
}
export const SQUARE_SIZE = 1080;

// Fits an image into a 1080x1080 square JPEG with black letterbox/pillarbox bars
// so every image in an Instagram carousel has identical dimensions.
export function squareFit(bytes: Buffer) {
    return sharp(bytes)
        .rotate()
        .resize(SQUARE_SIZE, SQUARE_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 1 } })
        .flatten({ background: '#000000' })
        .jpeg({ quality: 95 })
        .toBuffer();
}

// Saves one found picture or reel as a new item, unless this account already has
// the same meme (posted, queued or rejected): then it says so instead.
export async function saveFound(username: string, x: { bytes: Buffer; kind: store.Media['kind']; ext: string; caption: string; source: string; note: string }) {
    const fp = x.kind === 'image' ? await fingerprint(x.bytes) : undefined;
    const bytes = x.kind === 'image'
        ? await squareFit(x.bytes)
        : x.kind === 'video'
            ? await video.squareFit(x.bytes, SQUARE_SIZE)
            : x.bytes;
    const ext = x.kind === 'image' ? 'jpg' : x.kind === 'video' ? 'mp4' : x.ext;
    const same = store.findByHash(username, store.hashOf(x.bytes)) || store.findByHash(username, store.hashOf(bytes)) || (fp && store.findSameMeme(username, fp));
    if (same) throw new Error(`${store.alreadyHave(same)}; not saved. Find a different one.`);
    const slide = store.list(username).filter(t => t.source === x.source).length + 1;
    const saved = store.addMedia(store.create(username, x.caption, x.source, x.note, slide), bytes, x.kind, ext, fp);
    if (x.kind === 'video') {
        const m = saved.media[0];
        const thumb = await video.thumbnail(path.join(store.threadDir(username, saved.id), m.file)).catch(() => null);
        if (thumb) { m.thumbnail = thumb.toString('base64'); store.save(saved); }
    }
    return saved;
}

// Saves the picture or reel showing in the open post as a new review item. For a
// carousel, each slide is its own item (save, next slide, save again).
export async function capture(page: Page, username: string, caption: string, note: string) {
    if (caption.length > 2200) throw new Error('Caption is too long');
    const source = postUrl(page.url());
    const keep = (bytes: Buffer, kind: store.Media['kind'], ext: string) => saveFound(username, { bytes, kind, ext, caption, source, note });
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
            return keep(bytes,'video','mp4');
        } catch { throw new Error('Could not download this streamed reel. Try another post or check yt-dlp installation.'); }
        finally {fs.rmSync(dir,{recursive:true,force:true});}
    }
    const url = new URL(candidate.url);
    if (url.protocol !== 'https:' || !/(^|\.)(cdninstagram\.com|fbcdn\.net|instagram\.com)$/.test(url.hostname)) throw new Error('Unsupported media host');
    // Fetch inside the browser so the request uses Chrome's TLS/HTTP2 stack and cache.
    const fetched = await page.evaluate(async (mediaUrl: string) => {
        const res = await fetch(mediaUrl, { credentials: 'omit', redirect: 'error' });
        if (!res.ok) return { ok: false as const, status: res.status };
        const type = res.headers.get('content-type') || '';
        const buf = await res.arrayBuffer();
        if (buf.byteLength > 80 * 1024 * 1024) return { ok: false as const, status: 413 };
        const u8 = new Uint8Array(buf);
        const chunks: string[] = [];
        for (let i = 0; i < u8.length; i += 0x8000) {
            chunks.push(String.fromCharCode(...u8.subarray(i, i + 0x8000)));
        }
        return { ok: true as const, type, b64: btoa(chunks.join('')) };
    }, url.toString());
    if (!fetched.ok) {
        if (fetched.status === 413) throw new Error('Media exceeds 80 MB limit');
        throw new Error(`Media download failed (${fetched.status})`);
    }
    const type = fetched.type;
    const bytes = Buffer.from(fetched.b64, 'base64');
    if (candidate.video) {
        if (!type.startsWith('video/mp4')) throw new Error('Only MP4 reels are supported');
        return keep(bytes, 'video', 'mp4');
    }
    if (!type.startsWith('image/')) throw new Error('Expected image media');
    return keep(bytes, 'image', 'jpg');
}
