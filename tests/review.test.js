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
  const queue = require('../dist/services/review/queue');
  const drained = async () => { for (let i = 0; i < 200 && queue.jobs('testaccount').length; i++) await new Promise(r => setTimeout(r, 25)); assert.deepEqual(queue.jobs('testaccount'), []); };
  // Stub Instagram follows.
  const followCalls = [], followResult = { value: 'followed' };
  require('../dist/services/review/follow').instagram.follow = async (_page, target) => {
    followCalls.push(target); await new Promise(r => setTimeout(r, 100));
    if (followResult.value instanceof Error) throw followResult.value; return followResult.value;
  };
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

    // Items: one picture each; the same bytes are found again by hash.
    const jpg = await sharp({ create: { width: 500, height: 400, channels: 3, background: '#6688aa' } }).jpeg().toBuffer();
    const jpg2 = await sharp(jpg).modulate({ brightness: 0.5 }).toBuffer();
    const item = (bytes, source = 'https://www.instagram.com/p/test/', caption = '', slide) => store.addMedia(store.create('testaccount', caption, source, 'fixture', slide), bytes, 'image', 'jpg');
    let t = item(jpg, undefined, 'old caption');
    assert.throws(() => store.addMedia(t, jpg2, 'image', 'jpg'), /one picture or reel/);
    assert.equal(store.findByHash('testaccount', store.hashOf(jpg)).id, t.id); assert.equal(store.findByHash('testaccount', store.hashOf(jpg2)), undefined);

    // Claude edits run in the background; the result becomes the modified version.
    const waitEdit = async (id) => { for (let i = 0; i < 100 && editor.editsFor('testaccount')[id]?.running; i++) await new Promise(r => setTimeout(r, 50)); return editor.editsFor('testaccount')[id]; };
    r = await api(`/threads/${t.id}/edit`, 'POST', { instruction: 'different joke' });
    assert.equal(r.status, 202); assert(r.data.running);
    assert.equal((await api(`/threads/${t.id}/edit`, 'POST', {})).status, 400, 'one edit at a time');
    assert.equal(await waitEdit(t.id), undefined, 'finished edits are cleared');
    assert.equal(editCalls.at(-1).instruction, 'different joke'); assert.equal(editCalls.at(-1).persona, 'casual cat memes'); assert.equal(editCalls.at(-1).account, 'testaccount');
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

    // Posts: items from different posts go out together, in the chosen order and versions.
    const slide2 = item(jpg2, 'https://www.instagram.com/p/elsewhere/', 'from elsewhere', 2);
    const post = (items, caption = '') => api('/posts', 'POST', { items, caption });
    for (const bad of [[], 'x', Array(11).fill({ id: t.id, version: t.version }), [{ id: t.id, version: t.version }, { id: t.id, version: t.version }]])
      assert.equal((await post(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
    assert.equal((await post([{ id: t.id, version: t.version - 1 }])).status, 400, 'stale version');
    assert.equal((await post([{ id: slide2.id, version: slide2.version, variant: 'modified' }])).status, 400, 'no modified version');
    assert.equal((await post([{ id: '00000000-0000-0000-0000-000000000000', version: 1 }])).status, 404);
    assert.equal((await post([{ id: t.id, version: t.version }], 'x'.repeat(2201))).status, 400);
    r = await post([{ id: slide2.id, version: slide2.version }, { id: t.id, version: t.version, variant: 'modified' }], 'dump #1');
    assert.equal(r.status, 202); assert.equal(r.data.length, 2);
    assert.equal(store.get('testaccount', t.id).status, 'publishing'); assert.equal(store.get('testaccount', slide2.id).status, 'publishing');
    const files = JSON.parse(lastGoal.match(/exact order: (\[[^\]]*\])/)[1]).map(f => path.basename(f));
    assert.deepEqual(files, [slide2.media[0].file, t.modified.media[0].file], 'both files, in order, modified version of the second');
    assert(lastGoal.includes('carousel post of 2 items') && lastGoal.includes('ONE carousel') && lastGoal.includes('"dump #1"'));
    assert.equal((await post([{ id: t.id, version: store.get('testaccount', t.id).version }])).status, 400, 'already publishing');
    finish({ status: 'done', message: 'Confirmed', steps: ['x'] }); await settle();
    for (const [id, v] of [[t.id, 'modified'], [slide2.id, 'original']]) {
      const x = store.get('testaccount', id); assert.equal(x.status, 'published'); assert.equal(x.published, v); assert.equal(x.caption, 'dump #1');
    }
    assert.equal(store.get('testaccount', t.id).post, store.get('testaccount', slide2.id).post);

    // A single item; an uncertain post resolves all its items together.
    const solo = item(await sharp(jpg).modulate({ brightness: 0.8 }).toBuffer());
    await post([{ id: solo.id, version: solo.version }]); assert(lastGoal.includes('single-picture post') && !lastGoal.includes('ONE carousel'));
    finish({ status: 'failed', message: 'never started', steps: [] }); await settle();
    assert.equal(store.get('testaccount', solo.id).status, 'pending', 'never started → back to pending');
    const a = item(await sharp(jpg).modulate({ brightness: 0.7 }).toBuffer()), b = item(await sharp(jpg).modulate({ brightness: 0.6 }).toBuffer());
    await post([{ id: a.id, version: a.version }, { id: b.id, version: b.version }]);
    finish({ status: 'failed', message: 'unclear', steps: ['click'] }); await settle();
    let ua = store.get('testaccount', a.id); assert.equal(ua.status, 'uncertain'); assert.equal(store.get('testaccount', b.id).status, 'uncertain');
    assert.equal((await api(`/threads/${a.id}/resolve`, 'POST', { version: ua.version - 1, posted: true })).status, 400);
    assert.equal(store.get('testaccount', b.id).status, 'uncertain', 'a refused resolve changes nothing');
    assert.equal((await api(`/threads/${a.id}/resolve`, 'POST', { version: ua.version, posted: false })).data.status, 'pending');
    assert.equal(store.get('testaccount', b.id).status, 'pending', 'its sibling is resolved too');
    for (const x of [solo, a, b]) store.reject('testaccount', x.id, store.get('testaccount', x.id).version);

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
    r = await api(`/comments/${reply.id}/approve`, 'POST', { version: reply.version, text: 'every day' });
    assert.equal(r.status, 202, 'a second publish queues'); assert.equal(r.data.status, 'queued');
    assert.deepEqual(queue.jobs('testaccount').map(j => j.state), ['running', 'queued']);
    assert(!lastGoal.includes('@fan1'), 'waits for the first publish');
    finish({ status: 'failed', message: 'limit hit', steps: [] }); await settle();
    assert.equal(store.getComment('testaccount', c.id).status, 'pending', 'never started → back to pending');
    assert.equal(store.getComment('testaccount', reply.id).status, 'publishing', 'the next job starts');
    assert(lastGoal.includes('@fan1') && lastGoal.includes('Reply'));
    finish({ status: 'failed', message: 'unclear', steps: ['click'] }); await settle();
    let u = store.getComment('testaccount', reply.id); assert.equal(u.status, 'uncertain');
    assert.equal((await api(`/comments/${u.id}/resolve`, 'POST', { version: u.version - 1, posted: true })).status, 400);
    assert.equal((await api(`/comments/${u.id}/resolve`, 'POST', { version: u.version, posted: true })).data.status, 'published');
    u = store.getComment('testaccount', c.id); u.status = 'publishing'; store.saveComment(u); store.recoverPublishing();
    u = store.getComment('testaccount', c.id); assert.equal(u.status, 'uncertain');
    assert.equal((await api(`/comments/${u.id}/resolve`, 'POST', { version: u.version, posted: false })).data.status, 'pending');

    // Follow suggestions: follow, dismiss, failure, never re-suggested once handled.
    const sug = (u) => store.suggest('testaccount', { username: u, reason: 'similar memes', evidence: ['https://www.instagram.com/p/x/'], checkedAt: new Date().toISOString() });
    sug('catpage'); sug('dogpage'); sug('privatepage'); sug('uipage');
    assert.equal(store.suggestions('testaccount')[0].status, 'pending');
    followResult.value = new Error("Couldn't find a Follow button on @catpage's profile");
    r = await api('/suggestions/catpage/follow', 'POST'); assert.equal(r.status, 202); assert.equal(r.data.job.label, 'Follow @catpage');
    assert.equal((await api('/suggestions/catpage/follow', 'POST')).status, 400, 'not queued twice');
    await drained();
    assert.equal(store.getSuggestion('testaccount', 'catpage').status, 'pending'); assert.match(store.getSuggestion('testaccount', 'catpage').result, /Follow button/);
    assert.equal(app.locals.agents.testaccount.status, 'IDLE', 'the account is freed after a failed follow');
    followResult.value = 'followed';
    assert.equal((await api('/suggestions/catpage/follow', 'POST')).status, 202); await drained();
    assert.equal(store.getSuggestion('testaccount', 'catpage').status, 'followed'); assert.equal(store.getSuggestion('testaccount', 'catpage').result, undefined);
    assert.deepEqual(followCalls, ['catpage', 'catpage']);
    assert.equal((await api('/suggestions/catpage/follow', 'POST')).status, 400, 'already followed');
    followResult.value = 'requested';
    await api('/suggestions/privatepage/follow', 'POST'); await drained();
    assert.equal(store.getSuggestion('testaccount', 'privatepage').result, 'Follow requested (private account).');
    followResult.value = 'followed';
    assert.equal((await api('/suggestions/dogpage/dismiss', 'POST')).data.status, 'dismissed');
    assert.equal((await api('/suggestions/dogpage/follow', 'POST')).status, 400);
    assert.equal((await api('/suggestions/nobody/follow', 'POST')).status, 404);
    assert.throws(() => sug('dogpage'), /already dismissed/); assert.throws(() => sug('catpage'), /already followed/);
    app.locals.agents.testaccount.status = 'BUSY';
    assert.equal((await api('/suggestions/uipage/follow', 'POST')).status, 202, 'a busy account queues the follow');
    await new Promise(r => setTimeout(r, 150)); assert.equal(followCalls.length, 3, 'and does not follow yet');
    assert.equal((await api(`/queue/${queue.jobs('testaccount')[0].id}`, 'DELETE')).status, 200);
    assert.equal(store.getSuggestion('testaccount', 'uipage').status, 'pending'); assert.deepEqual(queue.jobs('testaccount'), []);
    app.locals.agents.testaccount.status = 'IDLE';

    // What the user approved: drafts are kept next to what was approved, and runs see it.
    assert.equal(store.get('testaccount', slide2.id).draftCaption, 'from elsewhere', 'the suggested caption is kept when the posted one differs');
    assert.equal(store.getComment('testaccount', c.id).draft, 'he lives there now', 'the drafted comment is kept once edited');
    assert.equal(store.getComment('testaccount', reply.id).draft, undefined, 'unchanged comments keep no draft');
    const h = store.history('testaccount');
    assert.equal(h.posted.length, 1, 'one post of two items'); assert.equal(h.posted[0].caption, 'dump #1'); assert.equal(h.posted[0].items, 2);
    assert(['old caption', 'from elsewhere'].includes(h.posted[0].suggested));
    assert.equal(h.rejectedItems.length, 4);
    assert.deepEqual(h.approvedComments.map(x => x.text), ['every day'], 'pending comments are not approved yet');
    assert.deepEqual(h.followed.map(x => x.username).sort(), ['catpage', 'privatepage']); assert.deepEqual(h.dismissed.map(x => x.username), ['dogpage']);
    const nope = store.createComment('testaccount', { target: 'https://www.instagram.com/p/nope/', origin: 'feed', context: 'dog in a hat', text: 'this is so me fr' });
    store.rejectComment('testaccount', nope.id, nope.version);
    assert.deepEqual(store.history('testaccount').rejectedComments, [{ text: 'this is so me fr', on: 'dog in a hat' }]);
    const goalFor = async (task) => { const before = lastGoal; assert.equal((await api(`/run/${task}`, 'POST')).status, 202); for (let i = 0; lastGoal === before && i < 200; i++) await new Promise(r => setTimeout(r, 25)); };
    await goalFor('comments');
    assert(lastGoal.includes('"approvedComments":[{"text":"every day"') && lastGoal.includes('"rejectedComments":[{"text":"this is so me fr"'), 'the comment run sees earlier decisions');
    finish({ status: 'done', message: 'ok' }); await settle();
    await goalFor('follows');
    assert(lastGoal.includes('"dismissed":[{"username":"dogpage"'), 'the follow run sees dismissed accounts');
    finish({ status: 'done', message: 'ok' }); await settle();
    delete require('../dist/services/review/tasks').runs.testaccount;

    // The queue: a busy account queues everything in order; waiting jobs can be taken out.
    {
      app.locals.agents.testaccount.status = 'BUSY';
      const q = item(await sharp(jpg).modulate({ brightness: 0.1 }).toBuffer());
      assert.equal((await api('/run/content', 'POST')).status, 202);
      assert.equal((await api('/run/content', 'POST')).status, 400, 'the same run is not queued twice');
      r = await post([{ id: q.id, version: q.version }], 'later');
      assert.equal(r.status, 202); assert.equal(store.get('testaccount', q.id).status, 'queued');
      assert.deepEqual((await api('')).data.queue.map(j => [j.label, j.state]), [['Find posts', 'queued'], ['Post: picture', 'queued']]);
      const [runJob, postJob] = queue.jobs('testaccount');
      assert.equal((await api(`/queue/${postJob.id}`, 'DELETE')).status, 200);
      const back = store.get('testaccount', q.id); assert.equal(back.status, 'pending'); assert.match(back.result, /Taken out of the queue/);
      assert.equal((await api(`/queue/${postJob.id}`, 'DELETE')).status, 404);
      app.locals.agents.testaccount.status = 'IDLE'; queue.pump(app.locals.agents, 'testaccount');
      assert.equal(queue.jobs('testaccount')[0].state, 'running', 'starts once the account is idle');
      assert.equal((await api(`/queue/${runJob.id}`, 'DELETE')).status, 400, 'a running job cannot be taken out');
      finish({ status: 'done', message: 'ok' }); await drained();
      delete require('../dist/services/review/tasks').runs.testaccount;
      store.save(store.markQueued(store.get('testaccount', q.id))); store.recoverPublishing();
      assert.equal(store.get('testaccount', q.id).status, 'pending', 'after a restart, what was queued is back in review');
      assert.match(store.get('testaccount', q.id).result, /Server restarted before/);
      store.reject('testaccount', q.id, store.get('testaccount', q.id).version);
    }

    // Same-meme detection: copies match, a different punchline on the same template doesn't.
    {
      const { fingerprint, sameMeme } = require('../dist/services/review/fingerprint');
      const { saveFound } = require('../dist/services/review/collect');
      const meme = (top, bottom) => sharp(Buffer.from(`<svg width="900" height="900"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3a6"/><stop offset="1" stop-color="#235"/></linearGradient></defs>` +
        `<rect width="900" height="900" fill="url(#g)"/><circle cx="300" cy="420" r="160" fill="#e9c"/><rect x="520" y="300" width="250" height="300" fill="#fd7"/><circle cx="640" cy="380" r="60" fill="#333"/>` +
        `<text x="450" y="110" font-size="70" font-family="DejaVu Sans" font-weight="bold" fill="white" stroke="black" stroke-width="4" text-anchor="middle">${top}</text>` +
        `<text x="450" y="840" font-size="70" font-family="DejaVu Sans" font-weight="bold" fill="white" stroke="black" stroke-width="4" text-anchor="middle">${bottom}</text></svg>`)).jpeg().toBuffer();
      const original = await meme('WHEN THE CODE', 'WORKS FIRST TRY');
      const f = await fingerprint(original);
      for (const [name, bytes, same] of [
        ['resized, re-compressed copy', await sharp(original).resize(400).jpeg({ quality: 40 }).toBuffer(), true],
        ['brighter copy', await sharp(original).modulate({ brightness: 1.15 }).toBuffer(), true],
        ['same template, different punchline', await meme('WHEN THE CODE', 'COMPILES SOMEHOW'), false],
        ['unrelated picture', jpg, false],
      ]) assert.equal(sameMeme(f, await fingerprint(bytes)), same, name);
      const found = (bytes, source = 'https://www.instagram.com/p/fp/') => saveFound('testaccount', { bytes, kind: 'image', ext: 'jpg', caption: '', source, note: '' });
      const saved = await found(original);
      assert(saved.media[0].fp, 'saved with a fingerprint');
      await assert.rejects(found(await sharp(original).resize(500).jpeg({ quality: 50 }).toBuffer(), 'https://www.instagram.com/p/repost/'), /Already in the review queue; not saved/);
      const other = await found(await meme('WHEN THE CODE', 'COMPILES SOMEHOW'), 'https://www.instagram.com/p/fp2/');
      store.reject('testaccount', saved.id, saved.version);
      assert(store.get('testaccount', saved.id).seen.length === 1, 'fingerprint kept after the files are deleted');
      await assert.rejects(found(await sharp(original).resize(600).toBuffer()), /Rejected before/);
      await assert.rejects(found(store.findMedia(store.get('testaccount', t.id), t.media[0].id) && fs.readFileSync(path.join(store.threadDir('testaccount', t.id), t.media[0].file))), /Already posted on @testaccount/,
        'an old item without a fingerprint gets one and matches');
      assert(store.get('testaccount', t.id).media[0].fp, 'backfilled');
      store.reject('testaccount', other.id, other.version);
    }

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
      assert.equal(typeof s.eraseText, 'undefined', 'no background rebuilding, only boxes');
      await s.fill({ left: box.left - 4, top: box.top - 4, width: box.width + 8, height: box.height + 8 }, 'auto');
      const { data: e } = await sharp(await s.jpeg()).extract(box).raw().toBuffer({ resolveWithObject: true });
      let left = 0; for (let i = 0; i < e.length; i += 3) if (!near([e[i], e[i + 1], e[i + 2]], [0x33, 0x55, 0x77], 12)) left++;
      assert.equal(left, 0, 'an "auto" box takes the surrounding colour and covers the text');
      s.undo();
      await s.fill({ left: 0, top: 0, width: 50, height: 50 }, '#000000'); assert(near(await pixel(s, 25, 25), [0, 0, 0]));
      s.undo(); assert(near(await pixel(s, 25, 25), [0x33, 0x55, 0x77]));
      await s.addPanel('bottom', 50, '#ffffff'); assert.deepEqual(await s.size(), { width: 400, height: 350 }); assert(near(await pixel(s, 200, 340), [255, 255, 255]));
      await s.crop({ left: 100, top: 0, width: 1000, height: 100 }); assert.deepEqual(await s.size(), { width: 300, height: 100 }, 'crop is clamped to the image');
      s.reset(); assert.deepEqual(await s.size(), { width: 400, height: 300 }); assert(near(await pixel(s, 200, 150), [0x33, 0x55, 0x77]), 'reset restores the original');
      assert.throws(() => { for (;;) s.undo(); }, /Nothing to undo/, 'undo stops at the start of the history');
      await assert.rejects(s.drawText('  ', box), /No text/);
    }

    // Monitor UI.
    const p1 = item(await sharp(jpg).modulate({ brightness: 0.4 }).toBuffer(), 'https://www.instagram.com/p/another/', 'draft', 1);
    const p2 = item(await sharp(jpg).modulate({ brightness: 0.3 }).toBuffer(), 'https://www.instagram.com/p/another/', 'slide two', 2);
    const p3 = item(await sharp(jpg).modulate({ brightness: 0.2 }).toBuffer(), 'https://www.instagram.com/p/third/', 'other one', 1);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); const errors = []; page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept());
    await page.goto(base + '/monitor');
    const btn = (name) => page.getByRole('button', { name, exact: true });
    const tab = (name) => page.getByRole('tab', { name: new RegExp('^' + name) });

    // Start/stop: only Start while stopped; the runs and Stop once running.
    await btn('Start').waitFor(); await page.locator('#runs').waitFor({ state: 'hidden' });
    assert(!(await btn('Stop').isVisible()) && !(await btn('Find posts').isVisible()));
    assert.equal(await page.getByRole('button', { name: /^Start/ }).count(), 1, 'one Start button');
    assert.equal(await page.locator('#review-message').textContent(), '', 'no start hint under the run buttons');
    agentState.failNext = true; await btn('Start').click();
    await page.locator('#agent-message.error', { hasText: 'Error while starting agent.' }).waitFor();
    assert.equal(await page.locator('#review-message').textContent(), '');
    await page.getByLabel('headless').check(); await btn('Start').click();
    await btn('Starting…').first().waitFor(); await btn('Stop').waitFor();
    assert.deepEqual(agentCalls[1], ['start', { username: 'testaccount', headless: true }]);
    await page.waitForFunction(() => !document.querySelector('[data-run="content"]').disabled);
    assert(await btn('Find posts').isVisible() && !(await btn('Start').isVisible()) && !(await page.getByLabel('headless').isVisible()));
    await page.locator('#info', { hasText: 'idle' }).waitFor();
    await page.locator('#agent-message:not(.error)', { hasText: 'Agent started.' }).waitFor();
    await btn('Stop').click(); await btn('Start').waitFor();
    assert.equal(agentCalls[2][0], 'stop'); await page.locator('#runs').waitFor({ state: 'hidden' });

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
    await page.waitForFunction(() => document.querySelector('[data-run="likes"]').textContent === 'Like posts · 0/40');

    // Posts tab: one list at a time, with pending counts.
    await tab('Posts').click();
    assert(!(await page.locator('#comments').isVisible()));
    assert.equal(await page.locator('#count-posts').textContent(), '3'); assert.equal(await page.locator('#count-comments').textContent(), '1');
    const cardOf = (caption) => page.locator('#threads .card', { hasText: 'Suggested caption: ' + caption });
    const c1 = cardOf('draft');
    await c1.getByText('Make a modified version').click(); await c1.getByLabel('What to change').fill('new punchline'); await c1.getByRole('button', { name: 'Ask Claude to edit' }).click();
    await c1.getByText('Claude is editing the image', { exact: false }).waitFor();
    await c1.getByRole('button', { name: 'Show original' }).waitFor({ timeout: 15000 });
    assert.equal(editCalls.at(-1).instruction, 'new punchline'); assert(store.get('testaccount', p1.id).modified);
    await c1.getByText('slide 1 (2 saved from this post)').waitFor();

    // Putting a post together: add both slides, add another post's picture, take one out, reorder, post.
    assert(!(await page.locator('#compose').isVisible()));
    await c1.getByRole('button', { name: 'Add all 2 from this post' }).click();
    await page.locator('#compose', { hasText: 'carousel · 2' }).waitFor();
    assert.equal(await page.getByLabel('Post caption').inputValue(), 'draft', 'caption starts from the first item');
    await cardOf('other one').getByRole('button', { name: 'Add to post' }).click();
    await page.locator('#compose', { hasText: 'carousel · 3' }).waitFor();
    await page.getByRole('button', { name: 'Take item 2 out' }).click();
    await page.getByRole('button', { name: 'Move item 2 left' }).click();
    assert.equal(await cardOf('slide two').getByRole('button', { name: 'Add to post' }).count(), 1, 'taken out');
    await page.getByLabel('Post caption').fill('ui dump');
    await btn('Post these 2 together').click();
    await page.locator('#compose').waitFor({ state: 'hidden' });
    await page.locator('#queue li.running', { hasText: 'Post: carousel of 2' }).waitFor();
    const uiFiles = JSON.parse(lastGoal.match(/exact order: (\[[^\]]*\])/)[1]).map(f => path.basename(f));
    assert.deepEqual(uiFiles, [p3.media[0].file, store.get('testaccount', p1.id).modified.media[0].file], 'order and modified version kept');
    assert(lastGoal.includes('"ui dump"'));
    finish({ status: 'done', message: 'Confirmed', steps: ['x'] }); await settle();
    await page.locator('#count-posts', { hasText: '1' }).waitFor();

    // Comments tab.
    await tab('Comments').click();
    await page.getByLabel('Comment', { exact: true }).fill('rent is due'); await btn('Save edits').click();
    for (let i = 0; i < 20 && store.getComment('testaccount', c.id).text !== 'rent is due'; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(store.getComment('testaccount', c.id).text, 'rent is due');
    await btn('Approve & post').waitFor();
    await page.locator('#panel-comments .show-done').check(); await page.locator('#panel-comments .pill.published').waitFor();

    // Follow tab: only open suggestions, with Follow and Dismiss.
    await tab('Follow').click(); await page.locator('#panel-follows .show-done').uncheck();
    assert.equal(await page.locator('#count-follows').textContent(), '1');
    await page.locator('.suggestion', { hasText: '@uipage' }).waitFor(); assert.equal(await page.locator('.suggestion').count(), 1);
    await btn('Follow').click(); await page.getByText('No suggestions yet.', { exact: false }).waitFor();
    assert.equal(followCalls.at(-1), 'uipage'); assert.equal(store.getSuggestion('testaccount', 'uipage').status, 'followed');
    await page.locator('#panel-follows .show-done').check(); await page.locator('#panel-follows .pill.dismissed').waitFor();
    assert.equal(await page.locator('.suggestion').count(), 4);
    await page.locator('#panel-follows .show-done').uncheck();

    await page.setViewportSize({ width: 390, height: 844 }); assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await tab('Posts').click(); await page.locator('#panel-posts .show-done').uncheck();
    await page.screenshot({ path: '/tmp/igbot-review-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 }); await page.screenshot({ path: '/tmp/igbot-review-desktop.png' });
    await btn('Reject').click(); await page.getByText('Nothing to review.', { exact: false }).waitFor();
    assert.deepEqual(errors, []);
    console.log('PASS: settings (persona, cron schedule), items, multi-item posts (order, versions, group resolve), Claude edits (stubbed) and editing tools (boxes, auto colour), modified versions, rejection, same-meme detection (copies, edits, rejected, backfill), follow suggestions (follow, dismiss, failure), comment drafts (dedupe, edit, approve, failed start, uncertain, resolve, restart recovery), approval history shown to runs, monitor UI (start/stop, tabs, settings, composing a post, follows) desktop/mobile.');
  } finally { if (browser) await browser.close(); await new Promise(r => server.close(r)); fs.rmSync(root, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
