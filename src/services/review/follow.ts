import { Page } from 'playwright';
import { humanClick } from '../browserTools';

// Follows one account from its profile page. Following is safe to retry: if the
// profile already shows Following or Requested, nothing is clicked.
async function follow(page: Page, target: string): Promise<'followed' | 'requested' | 'already'> {
    if (!/^[a-zA-Z0-9_.]{1,30}$/.test(target)) throw new Error('Invalid account name');
    await page.goto(`https://www.instagram.com/${target}/`, { waitUntil: 'domcontentloaded' });
    const header = page.locator('header').first();
    const done = header.getByRole('button', { name: /^(Following|Requested)/ });
    const button = header.getByRole('button', { name: /^Follow( Back)?$/ });
    try { await done.or(button).first().waitFor({ timeout: 20000 }); }
    catch { throw new Error(`Couldn't find a Follow button on @${target}'s profile`); }
    if (await done.count()) return 'already';
    await humanClick(page, button.first());
    try { await done.first().waitFor({ timeout: 10000 }); }
    catch { throw new Error(`Clicked Follow on @${target}, but Instagram didn't show Following. Check the profile.`); }
    return /^Requested/.test(await done.first().innerText()) ? 'requested' : 'followed';
}

// An object, so tests can stub it.
export const instagram = { follow };
