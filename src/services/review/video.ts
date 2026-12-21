import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { Box } from './editor';

// ffmpeg helpers for editing reels: Claude edits one frame, and the same boxes,
// text, crops and bands are then applied to every frame. The audio is kept as is.

const run = promisify(execFile);
const local = path.join(os.homedir(), '.local/bin/ffmpeg');
const FFMPEG = process.env.FFMPEG || (fs.existsSync(local) ? local : 'ffmpeg');

// The geometry changes an edit made, in order: replayed on the video before painted layers go on top.
export type Geo = { op: 'crop'; box: Box } | { op: 'pad'; where: 'top' | 'bottom'; height: number };
// A painted overlay layer, either for the whole reel or for a time window [from, to] in seconds.
export interface TimedLayer { image: Buffer; from?: number; to?: number }

// Length in seconds, read from ffmpeg's own report (no ffprobe needed); 0 if unknown.
export async function duration(file: string) {
    let report = '';
    try { await run(FFMPEG, ['-hide_banner', '-i', file]); } catch (e: any) { report = String(e.stderr || ''); }
    const m = report.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
    return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
}

export async function frameAt(file: string, seconds: number): Promise<Buffer> {
    const { stdout } = await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', seconds.toFixed(2), '-i', file, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'],
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
    if (!stdout.length) throw new Error('Could not read a frame from this reel');
    return stdout;
}

export async function thumbnail(file: string): Promise<Buffer> {
    const extract = async (seconds: number) => {
        const { stdout } = await run(FFMPEG, [
            '-hide_banner', '-loglevel', 'error',
            '-ss', seconds.toFixed(2), '-i', file,
            '-frames:v', '1',
            '-vf', "scale='trunc(min(480,iw)/2)*2':-2",
            '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '6', '-',
        ], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
        return stdout;
    };
    const at = await extract(0.2).catch(() => Buffer.alloc(0));
    if (at.length) return at;
    const first = await extract(0);
    if (!first.length) throw new Error('Could not read a thumbnail from this reel');
    return first;
}

// The frame Claude edits (a fifth of the way in, past any fade-in) and frames from across the reel to check against.
export const SAMPLES = [0.05, 0.35, 0.65, 0.95];
export async function frames(file: string) {
    const d = await duration(file);
    const baseSeconds = d * 0.2;
    const [base, ...samples] = await Promise.all([0.2, ...SAMPLES].map(f => frameAt(file, d * f)));
    return { base, baseSeconds, duration: d, samples, seconds: SAMPLES.map(f => d * f) };
}

function enableExpr(from?: number, to?: number): string {
    if (from !== undefined && to !== undefined) return `:enable='between(t,${from.toFixed(3)},${to.toFixed(3)})'`;
    if (from !== undefined) return `:enable='gte(t,${from.toFixed(3)})'`;
    if (to !== undefined) return `:enable='lte(t,${to.toFixed(3)})'`;
    return '';
}

// Fits a video into a square MP4 with black letterbox/pillarbox bars
// so reels in an Instagram carousel match the 1080x1080 images without cropping.
export async function squareFit(bytes: Buffer, size = 1080): Promise<Buffer> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'igbot-sq-'));
    try {
        const input = path.join(dir, 'in.mp4');
        const out = path.join(dir, 'out.mp4');
        fs.writeFileSync(input, bytes);
        const vf = `scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p`;
        await run(FFMPEG, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-i', input,
            '-vf', vf,
            '-map', '0:v:0', '-map', '0:a?',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
            '-c:a', 'copy', '-movflags', '+faststart', out,
        ], { timeout: 10 * 60000, maxBuffer: 16 * 1024 * 1024 });
        return fs.readFileSync(out);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Replays the geometry on the whole reel, puts the painted layer(s) on top (whole-reel or timed),
// and re-encodes; the audio is copied unchanged.
export async function render(file: string, geo: Geo[], input: Buffer | TimedLayer[]): Promise<Buffer> {
    const layers: TimedLayer[] = Buffer.isBuffer(input) ? [{ image: input }] : input;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'igbot-edit-'));
    try {
        const out = path.join(dir, 'out.mp4');
        const inputs = ['-i', file];
        const steps = geo.map(g => g.op === 'crop'
            ? `crop=${g.box.width}:${g.box.height}:${g.box.left}:${g.box.top}`
            : `pad=iw:ih+${g.height}:0:${g.where === 'top' ? g.height : 0}:color=black`);
        const chains = [`[0:v]${[...steps, 'null'].join(',')}[v0]`];
        layers.forEach((layer, idx) => {
            const layerFile = path.join(dir, `layer-${idx}.png`);
            fs.writeFileSync(layerFile, layer.image);
            inputs.push('-i', layerFile);
            chains.push(`[v${idx}][${idx + 1}:v]overlay=0:0${enableExpr(layer.from, layer.to)}[v${idx + 1}]`);
        });
        chains.push(`[v${layers.length}]scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[out]`);
        await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...inputs, '-filter_complex', chains.join(';'),
            '-map', '[out]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'copy', '-movflags', '+faststart', out],
            { timeout: 10 * 60000, maxBuffer: 16 * 1024 * 1024 });
        return fs.readFileSync(out);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
