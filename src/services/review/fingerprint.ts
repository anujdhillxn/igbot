import sharp from 'sharp';

// Telling whether two pictures are the same meme, even after a repost resized,
// re-compressed, brightened or re-watermarked it, while a different punchline on
// the same template still counts as a different meme.
//
// Two checks, both on small greyscale versions:
//   d: a 16x16 difference hash (256 bits): the overall picture must be close.
//   g: a 64x64 picture, compared in 4x4 regions with each region's brightness
//      removed: changed text makes a few regions very different, while a
//      re-encoded copy changes every region a little.
// Measured on real memes: copies score 5-6 on the region check, edited
// punchlines 23-80; whole-picture hashes alone can't tell those apart.

export interface Fingerprint { d: string; g: string }

const HASH = 16, SIZE = 64, BLOCK = 4;
const MAX_HASH_BITS = Math.round(HASH * HASH * 0.15);
const MAX_REGION = 14;

export async function fingerprint(bytes: Buffer): Promise<Fingerprint> {
    const grey = () => sharp(bytes).rotate().flatten({ background: '#ffffff' }).toColourspace('b-w');
    const h = await grey().resize(HASH + 1, HASH, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
    const bits: number[] = [];
    for (let y = 0; y < HASH; y++) for (let x = 0; x < HASH; x++) {
        const at = (xx: number) => h.data[(y * (HASH + 1) + xx) * h.info.channels];
        bits.push(at(x) > at(x + 1) ? 1 : 0);
    }
    let d = '';
    for (let i = 0; i < bits.length; i += 4) d += ((bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3]).toString(16);
    const g = await grey().resize(SIZE, SIZE, { fit: 'fill' }).blur(1).normalise().raw().toBuffer({ resolveWithObject: true });
    const one = Buffer.alloc(SIZE * SIZE);
    for (let i = 0; i < one.length; i++) one[i] = g.data[i * g.info.channels];
    return { d, g: one.toString('base64') };
}

function hashBits(a: string, b: string) {
    let n = 0;
    for (let i = 0; i < a.length; i++) { let x = parseInt(a[i], 16) ^ parseInt(b[i], 16); while (x) { n += x & 1; x >>= 1; } }
    return n;
}

// Mean of the three most different regions (0 = identical, 255 = opposite).
export function regionScore(a: Fingerprint, b: Fingerprint) {
    const x = Buffer.from(a.g, 'base64'), y = Buffer.from(b.g, 'base64'), n = SIZE / BLOCK, scores: number[] = [];
    for (let by = 0; by < n; by++) for (let bx = 0; bx < n; bx++) {
        const cells: number[] = [];
        for (let j = 0; j < BLOCK; j++) for (let i = 0; i < BLOCK; i++) cells.push((by * BLOCK + j) * SIZE + bx * BLOCK + i);
        const mx = cells.reduce((s, k) => s + x[k], 0) / cells.length, my = cells.reduce((s, k) => s + y[k], 0) / cells.length;
        scores.push(cells.reduce((s, k) => s + Math.abs((x[k] - mx) - (y[k] - my)), 0) / cells.length);
    }
    scores.sort((p, q) => q - p);
    return (scores[0] + scores[1] + scores[2]) / 3;
}

export const sameMeme = (a: Fingerprint, b: Fingerprint) =>
    a.d.length === b.d.length && hashBits(a.d, b.d) <= MAX_HASH_BITS && regionScore(a, b) <= MAX_REGION;
