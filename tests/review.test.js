// Review queue end to end, without MongoDB or Instagram: an in-memory Account
// collection, a temporary REVIEW_DIR and a stub publisher.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const sharp = require('sharp');
const { chromium } = require('playwright');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igbot-review-test-'));
  process.env.REVIEW_DIR = root;
  const store = require('../dist/services/review/store');
  const Account = require('../dist/models/account').default;
  const docs = { testaccount: { username: 'testaccount', persona: '', schedule: {} } };
  Account.findOne = (q) => ({ lean: async () => docs[q.username] ? structuredClone(docs[q.username]) : null });
  Account.find = () => ({ lean: async () => Object.values(docs) });
  Account.updateOne = async (q, u) => { const d = docs[q.username]; if (!d) return { matchedCount: 0 }; Object.assign(d, u.$set); return { matchedCount: 1 }; };
  const goal = require('../dist/services/goalAgent');
  let lastGoal, finish;
  goal.runGoal = async (...args) => { lastGoal = args[2]; return new Promise(resolve => { finish = resolve; }); };
  const settle = () => new Promise(r => setImmediate(r));

  const app = express(); app.use(express.json()); app.locals.agents = { testaccount: { status: 'IDLE' } };
  app.use('/review', require('../dist/routes/review').default);
  app.get('/monitor', (_req, res) => res.sendFile(path.resolve('src/public/monitor.html')));
  app.get('/agents', (_req, res) => res.json([{ username: 'testaccount', status: 'STOPPED' }]));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = async (url, method = 'GET', body) => {
    const r = await fetch(base + '/review/testaccount' + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  const exists = (t, m) => fs.existsSync(path.join(store.threadDir('testaccount', t.id), m.file));
  let browser;
  try {
    // Settings: persona and per-task cron schedule.
    assert.equal((await api('/persona', 'PUT', { text: 'casual cat memes' })).status, 200);
    assert.equal(docs.testaccount.persona, 'casual cat memes');
    let r = await api('/schedule', 'PUT', { schedule: { content: '0 10,19 * * *', likes: '  30  21 * * 1-5 ' } });
    assert.equal(r.status, 200);
    assert.deepEqual(docs.testaccount.schedule, { content: '0 10,19 * * *', comments: '', follows: '', likes: '30 21 * * 1-5' });
    assert(r.data.nextRuns.content && r.data.nextRuns.comments === null);
    for (const bad of [{ content: '99 * * * *' }, { content: '0 0 * * * *' }, { likes: 5 }, 'nope'])
      assert.equal((await api('/schedule', 'PUT', { schedule: bad })).status, 400, JSON.stringify(bad));
    assert.equal((await fetch(base + '/review/nosuchaccount')).status, 404);
    assert.equal((await api('')).data.schedule.content, '0 10,19 * * *');

    // Threads: edit, remove slides, modified version, approve the chosen version.
    const jpg = await sharp({ create: { width: 500, height: 400, channels: 3, background: '#6688aa' } }).jpeg().toBuffer();
    const jpg2 = await sharp(jpg).modulate({ brightness: 0.5 }).toBuffer();
    let t = store.create('testaccount', 'old caption', 'https://www.instagram.com/p/test/', 'fixture');
    t = store.addMedia(t, jpg, 'image', 'jpg'); t = store.addMedia(t, jpg2, 'image', 'jpg');
    const dropped = t.media[1];
    r = await api(`/threads/${t.id}`, 'PATCH', { version: t.version, caption: 'huh', mediaIds: [t.media[0].id] });
    assert.equal(r.status, 200); assert.equal(r.data.media.length, 1); assert(!exists(t, dropped));
    assert.equal((await api(`/threads/${t.id}`, 'PATCH', { version: t.version, caption: 'stale', mediaIds: [t.media[0].id] })).status, 400);
    t = r.data;
    assert.equal((await api(`/threads/${t.id}`, 'PATCH', { version: t.version, caption: '', mediaIds: [] })).status, 400);
    assert.equal((await api(`/threads/${t.id}`, 'PATCH', { version: t.version, caption: '', mediaIds: [t.media[0].id], variant: 'modified' })).status, 400);

    r = await api(`/threads/${t.id}/remix`, 'POST', { mediaId: t.media[0].id, text: 'different joke' });
    assert.equal(r.status, 200); t = r.data;
    assert.equal(t.modified.media.length, 1); assert.notEqual(t.modified.media[0].hash, t.media[0].hash);
    assert((await sharp(path.join(store.threadDir('testaccount', t.id), t.modified.media[0].file)).metadata()).height > 400);
    const firstModified = t.modified.media[0];
    t = (await api(`/threads/${t.id}/remix`, 'POST', { mediaId: t.media[0].id, text: 'another joke' })).data;
    assert(!exists(t, firstModified), 'replacing the modified version deletes the old file'); assert(exists(t, t.media[0]));
    assert.equal((await fetch(`${base}/review/testaccount/threads/${t.id}/media/${t.modified.media[0].id}`)).status, 200);

    r = await api(`/threads/${t.id}/approve`, 'POST', { version: t.version, caption: '', mediaIds: [t.modified.media[0].id], variant: 'modified' });
    assert.equal(r.status, 202); assert.equal(store.get('testaccount', t.id).status, 'publishing');
    assert(lastGoal.includes(t.modified.media[0].file) && !lastGoal.includes(t.media[0].file), 'publishes only the modified file');
    assert(lastGoal.includes('caption, including empty text if empty: ""'));
    assert.equal((await api(`/threads/${t.id}/approve`, 'POST', { version: t.version + 1, caption: '', mediaIds: [t.media[0].id] })).status, 400);
    finish({ status: 'done', message: 'Confirmed', steps: ['x'] }); await settle();
    assert.equal(store.get('testaccount', t.id).status, 'published'); assert.equal(store.get('testaccount', t.id).published, 'modified');

    const other = store.addMedia(store.create('testaccount', '', 'https://www.instagram.com/p/other/', ''), jpg, 'image', 'jpg');
    const otherFile = other.media[0];
    assert.equal((await api(`/threads/${other.id}/reject`, 'POST', { version: other.version })).status, 200); assert(!exists(other, otherFile));
    assert.throws(() => store.accountDir('../escape'));

    // Comment drafts: dedupe, edit, approve, failed start, uncertain, resolve, restart recovery.
    const c = store.createComment('testaccount', { target: 'https://www.instagram.com/p/abc/', origin: 'feed', context: 'cat stuck in a box', text: 'he lives there now' });
    assert.throws(() => store.createComment('testaccount', { target: 'https://www.instagram.com/p/abc/', origin: 'feed', context: 'again', text: 'x' }));
    const reply = store.createComment('testaccount', { target: 'https://www.instagram.com/p/mine/', origin: 'reply', context: 'our post', replyTo: { author: 'fan1', text: 'lmao same' }, text: 'every day' });
    r = await api(`/comments/${c.id}`, 'PATCH', { version: c.version, text: 'he pays rent' }); assert.equal(r.data.text, 'he pays rent');
    assert.equal((await api(`/comments/${c.id}`, 'PATCH', { version: r.data.version, text: '  ' })).status, 400);
    r = await api(`/comments/${c.id}/approve`, 'POST', { version: r.data.version, text: 'he pays rent' });
    assert.equal(r.status, 202); assert(lastGoal.includes('https://www.instagram.com/p/abc/') && lastGoal.includes('"he pays rent"'));
    assert.equal((await api(`/comments/${reply.id}/approve`, 'POST', { version: reply.version, text: 'every day' })).status, 400, 'one publish at a time');
    finish({ status: 'failed', message: 'limit hit', steps: [] }); await settle();
    assert.equal(store.getComment('testaccount', c.id).status, 'pending', 'never started → back to pending');
    await api(`/comments/${reply.id}/approve`, 'POST', { version: reply.version, text: 'every day' });
    assert(lastGoal.includes('@fan1') && lastGoal.includes('Reply'));
    finish({ status: 'failed', message: 'unclear', steps: ['click'] }); await settle();
    let u = store.getComment('testaccount', reply.id); assert.equal(u.status, 'uncertain');
    assert.equal((await api(`/comments/${u.id}/resolve`, 'POST', { version: u.version - 1, posted: true })).status, 400);
    assert.equal((await api(`/comments/${u.id}/resolve`, 'POST', { version: u.version, posted: true })).data.status, 'published');
    u = store.getComment('testaccount', c.id); u.status = 'publishing'; store.saveComment(u); store.recoverPublishing();
    u = store.getComment('testaccount', c.id); assert.equal(u.status, 'uncertain');
    assert.equal((await api(`/comments/${u.id}/resolve`, 'POST', { version: u.version, posted: false })).data.status, 'pending');

    // Monitor UI.
    const pending = store.addMedia(store.create('testaccount', 'draft', 'https://www.instagram.com/p/another/', ''), jpg, 'image', 'jpg');
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(base + '/monitor');
    await page.waitForFunction(() => document.querySelector('#persona').value === 'casual cat memes');
    await page.getByLabel('Persona', { exact: true }).fill('cats being weird'); await page.getByRole('button', { name: 'Save persona', exact: true }).click();
    await page.locator('#persona-status', { hasText: 'Saved' }).waitFor(); assert.equal(docs.testaccount.persona, 'cats being weird');
    await page.locator('#schedule-box summary').click();
    assert.equal(await page.getByLabel('Find posts', { exact: true }).inputValue(), '0 10,19 * * *');
    await page.getByLabel('Draft comments', { exact: true }).fill('15 20 * * *'); await page.getByRole('button', { name: 'Save schedule' }).click();
    await page.locator('#schedule-status', { hasText: 'Saved' }).waitFor(); assert.equal(docs.testaccount.schedule.comments, '15 20 * * *');
    await page.getByLabel('Draft comments', { exact: true }).fill('nonsense'); await page.getByRole('button', { name: 'Save schedule' }).click();
    await page.locator('#schedule-status', { hasText: 'comments:' }).waitFor(); assert.equal(docs.testaccount.schedule.comments, '15 20 * * *');
    await page.getByRole('button', { name: 'Like posts (0/40 today)', exact: true }).waitFor();

    await page.getByText('Make a modified version').click(); await page.getByLabel('Modified version text').fill('new punchline'); await page.getByRole('button', { name: 'Create modified version' }).click();
    await page.getByRole('button', { name: 'Show original' }).waitFor();
    await page.getByRole('button', { name: 'Approve & publish modified' }).waitFor();
    await page.getByRole('button', { name: 'Show original' }).click(); await page.getByRole('button', { name: 'Approve & publish original' }).waitFor();
    assert(store.get('testaccount', pending.id).modified);

    await page.getByLabel('Comment', { exact: true }).fill('rent is due'); await page.getByRole('button', { name: 'Save edits' }).last().click();
    for (let i = 0; i < 20 && store.getComment('testaccount', c.id).text !== 'rent is due'; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(store.getComment('testaccount', c.id).text, 'rent is due');
    await page.getByRole('button', { name: 'Approve & post' }).waitFor();

    await page.setViewportSize({ width: 390, height: 844 }); assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: '/tmp/igbot-review-mobile.png', fullPage: true }); assert.deepEqual(errors, []);
    await page.getByRole('button', { name: 'Reject' }).first().click(); await page.getByText('No posts to review.', { exact: false }).waitFor();
    console.log('PASS: settings (persona, cron schedule), thread edits, modified versions, approving a chosen version, rejection, comment drafts (dedupe, edit, approve, failed start, uncertain, resolve, restart recovery), monitor UI desktop/mobile.');
  } finally { if (browser) await browser.close(); await new Promise(r => server.close(r)); fs.rmSync(root, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
