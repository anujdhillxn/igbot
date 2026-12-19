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
  // Stub Claude: it adds a black caption band with the instruction as the joke.
  const editor = require('../dist/services/review/editor');
  const editCalls = [];
  editor.claude.run = async (session, ctx) => {
    editCalls.push(ctx); await new Promise(r => setTimeout(r, 100));
    if (ctx.instruction === 'fail') return { saved: false, message: 'cannot edit this one' };
    await session.addPanel('top', 80, '#000000');
    await session.drawText(ctx.instruction || 'new joke', { left: 10, top: 10, width: 480, height: 60 }, { stroke: 'none' });
    return { saved: true, note: ctx.instruction || 'new joke' };
  };

  const app = express(); app.use(express.json()); app.locals.agents = { testaccount: { status: 'IDLE' } };
  app.use('/review', require('../dist/routes/review').default);
  app.get('/monitor', (_req, res) => res.sendFile(path.resolve('src/public/monitor.html')));
  // Stub agent list and start/stop, so the monitor's controls can be exercised.
  const agentState = { status: 'STOPPED' }, agentCalls = [];
  app.get('/agents', (_req, res) => res.json([{ username: 'testaccount', status: agentState.status, headless: null, url: null }]));
  app.post('/agents/start', async (req, res) => {
    agentCalls.push(['start', req.body]); await new Promise(r => setTimeout(r, 300));
    if (agentState.failNext) { agentState.failNext = false; return res.status(400).json('Error while starting agent.'); }
    agentState.status = 'IDLE'; res.json('Agent started.');
  });
  app.post('/agents/stop', (req, res) => { agentCalls.push(['stop', req.body]); agentState.status = 'STOPPED'; res.json('Stopped agent testaccount'); });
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

    // Claude edits run in the background; the result becomes the modified version.
    const waitEdit = async (id) => { for (let i = 0; i < 100 && editor.editsFor('testaccount')[id]?.running; i++) await new Promise(r => setTimeout(r, 50)); return editor.editsFor('testaccount')[id]; };
    r = await api(`/threads/${t.id}/edit`, 'POST', { instruction: 'different joke' });
    assert.equal(r.status, 202); assert(r.data.running);
    assert.equal((await api(`/threads/${t.id}/edit`, 'POST', {})).status, 400, 'one edit at a time');
    assert.equal(await waitEdit(t.id), undefined, 'finished edits are cleared');
    assert.equal(editCalls.at(-1).instruction, 'different joke'); assert.equal(editCalls.at(-1).persona, 'casual cat memes');
    t = store.get('testaccount', t.id);
    assert.equal(t.modified.media.length, 1); assert.notEqual(t.modified.media[0].hash, t.media[0].hash);
    assert.equal(t.modified.note, 'Modified: different joke');
    assert.equal((await sharp(path.join(store.threadDir('testaccount', t.id), t.modified.media[0].file)).metadata()).height, 480, 'the panel Claude added is kept');
    const firstModified = t.modified.media[0];
    await api(`/threads/${t.id}/edit`, 'POST', { instruction: 'another joke' }); await waitEdit(t.id);
    t = store.get('testaccount', t.id);
    assert(!exists(t, firstModified), 'replacing the modified version deletes the old file'); assert(exists(t, t.media[0]));
    assert.equal((await fetch(`${base}/review/testaccount/threads/${t.id}/media/${t.modified.media[0].id}`)).status, 200);
    await api(`/threads/${t.id}/edit`, 'POST', { instruction: 'fail' });
    assert.equal((await waitEdit(t.id)).message, 'Edit failed: cannot edit this one');
    assert.equal(store.get('testaccount', t.id).modified.media[0].id, t.modified.media[0].id, 'a failed edit keeps the last modified version');
    assert.equal((await api(`/threads/${t.id}/edit`, 'POST', { instruction: 'x'.repeat(501) })).status, 400);
    assert.equal((await api(`/threads/${t.id}/edit`, 'POST', { mediaId: 'nope' })).status, 400);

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

    // Editing tools.
    {
      const pixel = async (sess, x, y) => { const { data, info } = await sharp(await sess.jpeg()).raw().toBuffer({ resolveWithObject: true }); const i = (y * info.width + x) * info.channels; return [data[i], data[i + 1], data[i + 2]]; };
      const near = (a, b, tol = 30) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
      const s = await editor.EditSession.fromBuffer(await sharp({ create: { width: 400, height: 300, channels: 3, background: '#335577' } }).png().toBuffer());
      const box = { left: 40, top: 100, width: 320, height: 100 };
      const drawn = await s.drawText('BIG WHITE TEXT', box);
      assert(drawn.fontSize > 30, 'text is sized to fill the box');
      const { data: d } = await sharp(await s.jpeg()).extract(box).raw().toBuffer({ resolveWithObject: true });
      let white = 0; for (let i = 0; i < d.length; i += 3) if (d[i] > 220 && d[i + 1] > 220 && d[i + 2] > 220) white++;
      assert(white > 1000, 'white text was drawn');
      await s.eraseText(box, 'light');
      const { data: e } = await sharp(await s.jpeg()).extract(box).raw().toBuffer({ resolveWithObject: true });
      let left = 0; for (let i = 0; i < e.length; i += 3) if (!near([e[i], e[i + 1], e[i + 2]], [0x33, 0x55, 0x77], 40)) left++;
      assert(left < e.length / 3 * 0.01, `erase rebuilds the background (${left} pixels off)`);
      await s.fill({ left: 0, top: 0, width: 50, height: 50 }, '#000000'); assert(near(await pixel(s, 25, 25), [0, 0, 0]));
      s.undo(); assert(near(await pixel(s, 25, 25), [0x33, 0x55, 0x77]));
      await s.addPanel('bottom', 50, '#ffffff'); assert.deepEqual(await s.size(), { width: 400, height: 350 }); assert(near(await pixel(s, 200, 340), [255, 255, 255]));
      await s.crop({ left: 100, top: 0, width: 1000, height: 100 }); assert.deepEqual(await s.size(), { width: 300, height: 100 }, 'crop is clamped to the image');
      s.reset(); assert.deepEqual(await s.size(), { width: 400, height: 300 }); assert(near(await pixel(s, 200, 150), [0x33, 0x55, 0x77]), 'reset restores the original');
      assert.throws(() => { for (;;) s.undo(); }, /Nothing to undo/, 'undo stops at the start of the history');
      await assert.rejects(s.drawText('  ', box), /No text/);
    }

    // Monitor UI.
    const pending = store.addMedia(store.create('testaccount', 'draft', 'https://www.instagram.com/p/another/', ''), jpg, 'image', 'jpg');
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); const errors = []; page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept());
    await page.goto(base + '/monitor');
    const btn = (name) => page.getByRole('button', { name, exact: true });
    const tab = (name) => page.getByRole('tab', { name: new RegExp('^' + name) });

    // Start/stop: runs are disabled until the account is running.
    await btn('Start').waitFor(); assert(await btn('Find posts').isDisabled());
    assert.equal(await page.getByRole('button', { name: /^Start/ }).count(), 1, 'one Start button');
    assert.equal(await page.locator('#review-message').textContent(), '', 'no start hint under the run buttons');
    agentState.failNext = true; await btn('Start').click();
    await page.locator('#agent-message.error', { hasText: 'Error while starting agent.' }).waitFor();
    assert.equal(await page.locator('#review-message').textContent(), '');
    await page.getByLabel('headless').check(); await btn('Start').click();
    await btn('Starting…').first().waitFor(); await btn('Stop').waitFor();
    assert.deepEqual(agentCalls[1], ['start', { username: 'testaccount', headless: true }]);
    await page.waitForFunction(() => !document.querySelector('[data-run="content"]').disabled);
    await page.locator('#info', { hasText: 'idle' }).waitFor();
    await page.locator('#agent-message:not(.error)', { hasText: 'Agent started.' }).waitFor();
    await btn('Stop').click(); await btn('Start').waitFor();
    assert.equal(agentCalls[2][0], 'stop'); assert(await btn('Find posts').isDisabled());

    // Settings tab: persona and schedule.
    assert(!(await page.getByLabel('Persona', { exact: true }).isVisible()), 'settings are tucked away');
    await tab('Settings').click();
    await page.waitForFunction(() => document.querySelector('#persona').value === 'casual cat memes');
    await page.getByLabel('Persona', { exact: true }).fill('cats being weird'); await btn('Save persona').click();
    await page.locator('#persona-status', { hasText: 'Saved' }).waitFor(); assert.equal(docs.testaccount.persona, 'cats being weird');
    assert.equal(await page.getByLabel('Find posts', { exact: true }).inputValue(), '0 10,19 * * *');
    await page.getByLabel('Draft comments', { exact: true }).fill('15 20 * * *'); await btn('Save schedule').click();
    await page.locator('#schedule-status', { hasText: 'Saved' }).waitFor(); assert.equal(docs.testaccount.schedule.comments, '15 20 * * *');
    await page.getByLabel('Draft comments', { exact: true }).fill('nonsense'); await btn('Save schedule').click();
    await page.locator('#schedule-status', { hasText: 'comments:' }).waitFor(); assert.equal(docs.testaccount.schedule.comments, '15 20 * * *');
    await btn('Like posts · 0/40').waitFor();

    // Posts tab: one list at a time, with pending counts.
    await tab('Posts').click();
    assert(!(await page.locator('#comments').isVisible()));
    assert.equal(await page.locator('#count-posts').textContent(), '1'); assert.equal(await page.locator('#count-comments').textContent(), '1');
    await page.getByText('Make a modified version').click(); await page.getByLabel('What to change').fill('new punchline'); await btn('Ask Claude to edit').click();
    await page.getByText('Claude is editing the image', { exact: false }).waitFor();
    await btn('Approve & publish modified').waitFor({ timeout: 15000 });
    assert.equal(editCalls.at(-1).instruction, 'new punchline');
    await btn('Show original').click(); await btn('Approve & publish original').waitFor();
    assert(store.get('testaccount', pending.id).modified);

    // Comments tab.
    await tab('Comments').click();
    await page.getByLabel('Comment', { exact: true }).fill('rent is due'); await btn('Save edits').click();
    for (let i = 0; i < 20 && store.getComment('testaccount', c.id).text !== 'rent is due'; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(store.getComment('testaccount', c.id).text, 'rent is due');
    await btn('Approve & post').waitFor();
    await page.locator('#panel-comments .show-done').check(); await page.locator('#panel-comments .pill.published').waitFor();

    await page.setViewportSize({ width: 390, height: 844 }); assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await tab('Posts').click(); await page.locator('#panel-posts .show-done').uncheck();
    await page.screenshot({ path: '/tmp/igbot-review-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 }); await page.screenshot({ path: '/tmp/igbot-review-desktop.png' });
    await btn('Reject').click(); await page.getByText('Nothing to review.', { exact: false }).waitFor();
    assert.deepEqual(errors, []);
    console.log('PASS: settings (persona, cron schedule), thread edits, Claude edits (stubbed) and editing tools, modified versions, approving a chosen version, rejection, comment drafts (dedupe, edit, approve, failed start, uncertain, resolve, restart recovery), monitor UI (start/stop, tabs, settings, cards) desktop/mobile.');
  } finally { if (browser) await browser.close(); await new Promise(r => server.close(r)); fs.rmSync(root, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
