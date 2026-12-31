import { ElementHandle, Page } from 'patchright';
import { humanClick, humanScroll, idleMouseDrift, randomWait } from '../browserTools';

type Control = { kind: 'follow' | 'following' | 'requested'; handle: ElementHandle<Element> };

// Finds the profile's Follow / Following / Requested button inside <main> without
// relying on patchright's .first()/.or() waitFor (which throws "Can't query n-th element"
// before React mounts the element).
async function findFollowControl(page: Page): Promise<Control | null> {
    const res = await page.evaluateHandle(() => {
        const scope = document.querySelector('main') || document.body;
        if (!scope) return null;
        for (const b of Array.from(scope.querySelectorAll('button, [role=button]'))) {
            const r = b.getBoundingClientRect();
            const st = getComputedStyle(b);
            if (r.width < 2 || r.height < 2 || st.visibility === 'hidden' || st.display === 'none') continue;
            const text = ((b as HTMLElement).innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
            if (/^Follow( Back)?$/.test(text)) return { kind: 'follow', button: b };
            if (/^Following$/.test(text)) return { kind: 'following', button: b };
            if (/^Requested$/.test(text)) return { kind: 'requested', button: b };
        }
        return null;
    });
    try {
        const kindProp = await res.getProperty('kind');
        const kind = (await kindProp.jsonValue()) as Control['kind'] | undefined;
        await kindProp.dispose();
        if (!kind) return null;
        const btnProp = await res.getProperty('button');
        const handle = btnProp.asElement() as ElementHandle<Element> | null;
        if (!handle) { await btnProp.dispose(); return null; }
        return { kind, handle };
    } finally {
        await res.dispose().catch(() => {});
    }
}

async function waitForControl(page: Page, match: (k: Control['kind']) => boolean, timeoutMs: number): Promise<Control | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const c = await findFollowControl(page).catch(() => null);
        if (c) {
            if (match(c.kind)) return c;
            await c.handle.dispose().catch(() => {});
        }
        await randomWait(250, 450);
    }
    return null;
}

// Follows one account from its profile page. Following is safe to retry: if the
// profile already shows Following or Requested, nothing is clicked.
async function follow(page: Page, target: string): Promise<'followed' | 'requested' | 'already'> {
    if (!/^[a-zA-Z0-9_.]{1,30}$/.test(target)) throw new Error('Invalid account name');
    await page.goto(`https://www.instagram.com/${target}/`, { waitUntil: 'domcontentloaded' });

    const initial = await waitForControl(page, () => true, 20000);
    if (!initial) throw new Error(`Couldn't find a Follow button on @${target}'s profile`);
    try {
        if (initial.kind !== 'follow') return 'already';
    } finally {
        await initial.handle.dispose().catch(() => {});
    }

    // Dwell on the profile briefly like a person glancing at the bio/grid before following.
    await randomWait(1600, 3400);
    if (Math.random() < 0.65) {
        const dy = 140 + Math.floor(Math.random() * 220);
        await humanScroll(page, dy);
        await randomWait(900, 2100);
        await humanScroll(page, -dy);
        await randomWait(500, 1200);
    } else {
        await idleMouseDrift(page);
        await randomWait(700, 1600);
    }

    // Re-locate right before clicking in case React re-rendered during the dwell.
    const toClick = await waitForControl(page, (k) => k === 'follow', 5000);
    if (!toClick) throw new Error(`Couldn't find a Follow button on @${target}'s profile`);
    try {
        await humanClick(page, toClick.handle);
    } finally {
        await toClick.handle.dispose().catch(() => {});
    }

    const done = await waitForControl(page, (k) => k === 'following' || k === 'requested', 10000);
    if (!done) throw new Error(`Clicked Follow on @${target}, but Instagram didn't show Following. Check the profile.`);
    const result = done.kind === 'requested' ? 'requested' : 'followed';
    await done.handle.dispose().catch(() => {});
    await randomWait(1000, 2400);
    return result;
}

// An object, so tests can stub it.
export const instagram = { follow };
