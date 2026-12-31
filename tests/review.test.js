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
  app.get('/agents', (_req, res) => res.json([{ username: 'testaccount', status: agentState.status, url: null }]));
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
    let r = await api('/schedule', 'PUT', { schedule: { content: '0 10,19 * * *', follows: '  30  21 * * 1-5 ' } });
    assert.equal(r.status, 200);
    assert.deepEqual(docs.testaccount.schedule, { content: '0 10,19 * * *', comments: '', follows: '30 21 * * 1-5', post: '', postComments: '' });
    assert(r.data.nextRuns.content && r.data.nextRuns.comments === null);
    for (const bad of [{ content: '99 * * * *' }, { content: '0 0 * * * *' }, { follows: 5 }, 'nope'])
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
    const modMeta = await sharp(path.join(store.threadDir('testaccount', t.id), t.modified.media[0].file)).metadata();
    assert.deepEqual({ width: modMeta.width, height: modMeta.height }, { width: 1080, height: 1080 }, 'modified image is square-fitted');
    const firstModified = t.modified.media[0];
    await api(`/threads/${t.id}/edit`, 'POST', { instruction: 'another joke' }); await waitEdit(t.id);
    assert.deepEqual(editCalls.at(-1).earlier, [{ asked: 'different joke', made: 'different joke' }], 'asking again shows Claude the version that missed');
    assert.deepEqual(editCalls.at(-1).recent, ['different joke'], 'and the newest punchlines, to make something else');
    assert.deepEqual(store.recentPunchlines('testaccount'), ['another joke'], 'the punchline replaced on the same picture is no longer recent');
    t = store.get('testaccount', t.id);
    assert(!exists(t, firstModified), 'replacing the modified version deletes the old file'); assert(exists(t, t.media[0]));
    assert.equal((await fetch(`${base}/review/testaccount/threads/${t.id}/media/${t.modified.media[0].id}`)).status, 200);
    await api(`/threads/${t.id}/edit`, 'POST', { instruction: 'fail' });
    assert.equal((await waitEdit(t.id)).message, 'Edit failed: cannot edit this one');
    assert.equal(store.get('testaccount', t.id).modified.media[0].id, t.modified.media[0].id, 'a failed edit keeps the last modified version');
    assert.deepEqual(store.get('testaccount', t.id).edits.map(e => [e.by, e.instruction, e.made || 'failed: ' + e.failed]),
      [['user', 'different joke', 'different joke'], ['user', 'another joke', 'another joke'], ['user', 'fail', 'failed: cannot edit this one']], 'every request is logged');
    assert.equal(store.get('testaccount', t.id).version, t.version, 'logging an edit leaves the draft version alone');
    assert.equal((await api(`/threads/${t.id}/edit`, 'POST', { instruction: 'x'.repeat(501) })).status, 400);
    assert.equal((await api(`/threads/${t.id}/edit`, 'POST', { mediaId: 'nope' })).status, 400);

    // Approving only marks an item; Post carousel posts 5-10 approved items, oldest approval first.
    const slide2 = item(jpg2, 'https://www.instagram.com/p/elsewhere/', 'from elsewhere', 2);
    const cur = (x) => store.get('testaccount', x.id);
    const approve = (x, body = {}) => api(`/threads/${x.id}/approve`, 'POST', { version: cur(x).version, caption: cur(x).caption, ...body });
    const goalBefore = lastGoal;
    assert.equal((await approve(t, { version: t.version - 1 })).status, 400, 'stale version');
    assert.equal((await approve(slide2, { variant: 'modified' })).status, 400, 'no modified version');
    assert.equal((await approve(t, { caption: 'x'.repeat(2201) })).status, 400);
    assert.equal((await api('/threads/00000000-0000-0000-0000-000000000000/approve', 'POST', { version: 1, caption: '' })).status, 404);
    r = await approve(t, { variant: 'modified', caption: 'dump #1' });
    assert.equal(r.status, 200); assert.equal(r.data.status, 'approved'); assert.equal(r.data.published, 'modified'); assert.equal(r.data.draftCaption, 'old caption');
    assert.equal(lastGoal, goalBefore, 'approving posts nothing'); assert.deepEqual(queue.jobs('testaccount'), []);
    assert.equal((await approve(t)).status, 400, 'already approved');
    r = await api(`/threads/${t.id}/unapprove`, 'POST', { version: r.data.version }); assert.equal(r.data.status, 'pending');
    assert.equal((await api(`/threads/${t.id}/unapprove`, 'POST', { version: r.data.version })).status, 400, 'only approved items');
    await approve(t, { variant: 'modified', caption: 'dump #1' }); await approve(slide2);
    r = await api('/run/post', 'POST'); assert.equal(r.status, 400); assert.match(r.data.message, /2 approved; a carousel needs at least 5/);
    const extra = [];
    for (const b of [0.95, 0.9, 0.85]) { const x = item(await sharp(jpg).modulate({ brightness: b }).toBuffer()); extra.push(x); await approve(x); }
    const realRandom = Math.random; Math.random = () => 0.99; // asks for 10; only 5 are approved
    r = await api('/run/post', 'POST'); Math.random = realRandom;
    assert.equal(r.status, 202); assert.match(r.data.message, /carousel of 5/);
    for (const x of [t, slide2, ...extra]) assert.equal(cur(x).status, 'publishing');
    const files = JSON.parse(lastGoal.match(/exact order: (\[[^\]]*\])/)[1]).map(f => path.basename(f));
    assert.deepEqual(files, [cur(t).modified.media[0].file, slide2.media[0].file, ...extra.map(x => x.media[0].file)], 'oldest approval first, in the approved version');
    assert(lastGoal.includes('ONE carousel') && lastGoal.includes('"dump #1"'), 'the first item\'s caption');
    finish({ status: 'done', message: 'Confirmed', steps: ['x'] }); await settle();
    for (const x of [t, slide2, ...extra]) { assert.equal(cur(x).status, 'published'); assert.equal(cur(x).post, cur(t).post); }
    assert.equal(cur(t).caption, 'dump #1'); assert.equal(cur(slide2).caption, 'from elsewhere', 'the other items keep their own captions');
    assert.equal(cur(t).published, 'modified'); assert.equal(cur(slide2).published, 'original');
    const { carouselSize, withHashtags } = require('../dist/services/review/publish');
    assert.deepEqual([4, 5, 12, 12].map((n, i) => carouselSize(n, () => [0, 0, 0, 0.99][i])), [0, 5, 5, 10], '5 to 10, never more than approved');
    assert.equal(withHashtags('dump #1', '#memes #funny'), 'dump #1\n\n\n\n\n#memes #funny');
    assert.equal(withHashtags('', '  #memes  '), '#memes');
    assert.equal(withHashtags('dump #1', '   '), 'dump #1');
    assert.equal((await api('/hashtags', 'PUT', { text: '#memes #relatable' })).status, 200);
    assert.equal((await api('')).data.hashtags, '#memes #relatable');
    assert.equal((await api('/hashtags', 'PUT', { text: '' })).status, 200);

    // Not started → still approved; unclear → uncertain, and the whole carousel resolves together.
    const batch = [];
    for (const b of [0.8, 0.75, 0.7, 0.65, 0.6]) { const x = item(await sharp(jpg).modulate({ brightness: b }).toBuffer()); batch.push(x); await approve(x); }
    await api('/run/post', 'POST');
    finish({ status: 'failed', message: 'never started', steps: [] }); await settle();
    for (const x of batch) { assert.equal(cur(x).status, 'approved', 'never started → still approved'); assert.equal(cur(x).post, undefined); }
    await api('/run/post', 'POST');
    finish({ status: 'failed', message: 'unclear', steps: ['click'] }); await settle();
    for (const x of batch) assert.equal(cur(x).status, 'uncertain');
    const ua = cur(batch[0]);
    assert.equal((await api(`/threads/${ua.id}/resolve`, 'POST', { version: ua.version - 1, posted: true })).status, 400);
    assert.equal(cur(batch[1]).status, 'uncertain', 'a refused resolve changes nothing');
    assert.equal((await api(`/threads/${ua.id}/resolve`, 'POST', { version: ua.version, posted: false })).data.status, 'approved');
    for (const x of batch) assert.equal(cur(x).status, 'approved', 'not posted → the whole carousel is approved again');
    for (const x of batch) { await api(`/threads/${x.id}/unapprove`, 'POST', { version: cur(x).version }); store.reject('testaccount', x.id, cur(x).version); }
    delete require('../dist/services/review/tasks').runs.testaccount;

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
    const goalBeforeComments = lastGoal;
    r = await api(`/comments/${c.id}/approve`, 'POST', { version: r.data.version, text: 'he pays rent' });
    assert.equal(r.status, 200); assert.equal(r.data.status, 'approved'); assert.equal(lastGoal, goalBeforeComments, 'approving posts nothing');
    r = await api(`/comments/${reply.id}/approve`, 'POST', { version: reply.version, text: 'every day' }); assert.equal(r.data.status, 'approved');
    r = await api('/run/postComments', 'POST'); assert.equal(r.status, 202); assert.match(r.data.message, /queued 2 comments/);
    assert.deepEqual(queue.jobs('testaccount').map(j => j.state), ['running', 'queued'], 'one comment at a time, oldest approval first');
    assert(lastGoal.includes('https://www.instagram.com/p/abc/') && lastGoal.includes('"he pays rent"'));
    finish({ status: 'failed', message: 'limit hit', steps: [] }); await settle();
    assert.equal(store.getComment('testaccount', c.id).status, 'approved', 'never started → still approved');
    assert.equal(store.getComment('testaccount', reply.id).status, 'publishing', 'the next job starts');
    assert(lastGoal.includes('@fan1') && lastGoal.includes('Reply'));
    finish({ status: 'failed', message: 'unclear', steps: ['click'] }); await settle();
    let u = store.getComment('testaccount', reply.id); assert.equal(u.status, 'uncertain');
    assert.equal((await api(`/comments/${u.id}/resolve`, 'POST', { version: u.version - 1, posted: true })).status, 400);
    assert.equal((await api(`/comments/${u.id}/resolve`, 'POST', { version: u.version, posted: true })).data.status, 'published');
    u = store.getComment('testaccount', c.id); u.status = 'publishing'; store.saveComment(u); store.recoverPublishing();
    u = store.getComment('testaccount', c.id); assert.equal(u.status, 'uncertain');
    assert.equal((await api(`/comments/${u.id}/resolve`, 'POST', { version: u.version, posted: false })).data.status, 'approved');
    u = store.getComment('testaccount', c.id);
    assert.equal((await api(`/comments/${u.id}/unapprove`, 'POST', { version: u.version })).data.status, 'pending');
    r = await api('/run/postComments', 'POST'); assert.equal(r.status, 400); assert.match(r.data.message, /No approved comments/);
    delete require('../dist/services/review/tasks').runs.testaccount;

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
    assert.equal(store.get('testaccount', slide2.id).draftCaption, undefined, 'posting in a carousel does not count as rewriting the other items\' captions');
    assert.equal(store.getComment('testaccount', c.id).draft, 'he lives there now', 'the drafted comment is kept once edited');
    assert.equal(store.getComment('testaccount', reply.id).draft, undefined, 'unchanged comments keep no draft');
    const h = store.history('testaccount');
    assert.equal(h.posted.length, 1, 'one carousel of five items'); assert.equal(h.posted[0].caption, 'dump #1'); assert.equal(h.posted[0].items, 5);
    assert('suggested' in h.posted[0], 'the suggested caption is kept when the posted one differs');
    assert.equal(h.rejectedItems.length, 6);
    assert.deepEqual(h.approvedComments.map(x => x.text), ['every day'], 'pending comments are not approved yet');
    assert.deepEqual(h.followed.map(x => x.username).sort(), ['catpage', 'privatepage']); assert.deepEqual(h.dismissed.map(x => x.username), ['dogpage']);
    const nope = store.createComment('testaccount', { target: 'https://www.instagram.com/p/nope/', origin: 'feed', context: 'dog in a hat', text: 'this is so me fr' });
    store.rejectComment('testaccount', nope.id, nope.version);
    assert.deepEqual(store.history('testaccount').rejectedComments, [{ text: 'this is so me fr', on: 'dog in a hat' }]);
    const tried = store.history('testaccount').edits.find(e => e.tries.length === 3);
    assert.equal(tried.outcome, 'posted the last modified version'); assert.equal(tried.tries[1].asked, 'another joke');

    // Notes: Claude rewrites them from the decisions once enough piled up; the owner can edit them.
    {
      const notes = require('../dist/services/review/notes');
      let notesPrompt; notes.writer.run = async (p) => { notesPrompt = p; await new Promise(r => setTimeout(r, 50)); return '  - Posts: cats only\n'; };
      const waitNotes = async () => { for (let i = 0; i < 100 && notes.notesState.testaccount?.running; i++) await new Promise(r => setTimeout(r, 25)); };
      let n = (await api('')).data.notes;
      assert.equal(n.text, ''); assert.equal(n.updatedAt, null); assert(n.since >= notes.NOTES_EVERY, `enough decisions so far (${n.since})`);
      assert.deepEqual(notes.checkNotes(['testaccount']), ['testaccount']);
      assert.equal((await api('/notes/refresh', 'POST')).status, 400, 'one rewrite at a time');
      await waitNotes();
      n = (await api('')).data.notes;
      assert.equal(n.text, '- Posts: cats only'); assert.equal(n.by, 'claude'); assert.equal(n.since, 0); assert.equal(n.state, null);
      assert(notesPrompt.includes('"edits":') && notesPrompt.includes('another joke') && notesPrompt.includes('casual cat memes'), 'Claude sees edits and the persona');
      assert.deepEqual(notes.checkNotes(['testaccount']), [], 'nothing new to learn from');
      assert.equal((await api('/notes', 'PUT', { text: 'x'.repeat(4001) })).status, 400);
      assert.equal((await api('/notes', 'PUT', { text: 'cats only, never dogs' })).data.by, 'user');
      assert.equal((await api('/notes/refresh', 'POST')).status, 202); await waitNotes();
      assert(notesPrompt.includes('(last edited by the owner by hand):\ncats only, never dogs'), 'a hand edit is marked');
      notes.writer.run = async () => { throw new Error('usage limit'); };
      await api('/notes/refresh', 'POST'); await waitNotes();
      assert.match((await api('')).data.notes.state.message, /Couldn't update the notes: usage limit/);
      assert.equal(store.notes('testaccount').text, '- Posts: cats only', 'a failed rewrite keeps the notes');
      delete notes.notesState.testaccount;
    }
    const goalFor = async (task) => { const before = lastGoal; assert.equal((await api(`/run/${task}`, 'POST')).status, 202); for (let i = 0; lastGoal === before && i < 200; i++) await new Promise(r => setTimeout(r, 25)); };
    await goalFor('comments');
    assert(lastGoal.includes('not which jokes to make') && lastGoal.includes('\n- Posts: cats only'), 'runs get the notes as taste, not material');
    assert(!lastGoal.includes('Punchlines of the newest modified versions'), 'only content runs get the recent punchlines');
    assert(lastGoal.includes('"approvedComments":[{"text":"every day"') && lastGoal.includes('"rejectedComments":[{"text":"this is so me fr"'), 'the comment run sees earlier decisions');
    finish({ status: 'done', message: 'ok' }); await settle();
    await goalFor('follows');
    assert(lastGoal.includes('"dismissed":[{"username":"dogpage"'), 'the follow run sees dismissed accounts');
    finish({ status: 'done', message: 'ok' }); await settle();
    delete require('../dist/services/review/tasks').runs.testaccount;

    // The queue: a busy account queues everything in order; waiting jobs can be taken out.
    {
      app.locals.agents.testaccount.status = 'BUSY';
      let q = store.createComment('testaccount', { target: 'https://www.instagram.com/p/queued/', origin: 'feed', context: 'a queued comment', text: 'later' });
      q = (await api(`/comments/${q.id}/approve`, 'POST', { version: q.version, text: 'later' })).data;
      assert.equal((await api('/run/content', 'POST')).status, 202);
      assert.equal((await api('/run/content', 'POST')).status, 400, 'the same run is not queued twice');
      assert.equal((await api('/run/postComments', 'POST')).status, 202); assert.equal(store.getComment('testaccount', q.id).status, 'queued');
      assert.deepEqual((await api('')).data.queue.map(j => [j.label, j.state]), [['Find posts', 'queued'], ['Comment: “later”', 'queued']]);
      const [runJob, postJob] = queue.jobs('testaccount');
      assert.equal((await api(`/queue/${postJob.id}`, 'DELETE')).status, 200);
      const back = store.getComment('testaccount', q.id); assert.equal(back.status, 'approved'); assert.match(back.result, /Taken out of the queue/);
      assert.equal((await api(`/queue/${postJob.id}`, 'DELETE')).status, 404);
      app.locals.agents.testaccount.status = 'IDLE'; queue.pump(app.locals.agents, 'testaccount');
      assert.equal(queue.jobs('testaccount')[0].state, 'running', 'starts once the account is idle');
      assert.equal((await api(`/queue/${runJob.id}`, 'DELETE')).status, 400, 'a running job cannot be taken out');
      finish({ status: 'done', message: 'ok' }); await drained();
      delete require('../dist/services/review/tasks').runs.testaccount;
      store.saveComment(store.markQueued(store.getComment('testaccount', q.id))); store.recoverPublishing();
      assert.equal(store.getComment('testaccount', q.id).status, 'approved', 'after a restart, what was queued is still approved');
      assert.match(store.getComment('testaccount', q.id).result, /Server restarted before/);
      q = store.unapproveComment('testaccount', q.id, store.getComment('testaccount', q.id).version); store.rejectComment('testaccount', q.id, q.version);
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
      const rect = await sharp(Buffer.from('<svg width="600" height="300"><rect width="600" height="300" fill="#224466"/><circle cx="150" cy="150" r="90" fill="#ffcc00"/><rect x="350" y="60" width="180" height="180" fill="#ee5577"/></svg>')).jpeg().toBuffer();
      const sq = await found(rect, 'https://www.instagram.com/p/sq/');
      const sqMeta = await sharp(path.join(store.threadDir('testaccount', sq.id), sq.media[0].file)).metadata();
      assert.deepEqual({ width: sqMeta.width, height: sqMeta.height }, { width: 1080, height: 1080 }, 'saved image is square-fitted');
      store.reject('testaccount', sq.id, sq.version);
      const saved = await found(original);
      assert(saved.media[0].fp, 'saved with a fingerprint');
      await assert.rejects(found(await sharp(original).resize(500).jpeg({ quality: 50 }).toBuffer(), 'https://www.instagram.com/p/repost/'), /Already in the review queue; not saved/);
      const other = await found(await meme('WHEN THE CODE', 'COMPILES SOMEHOW'), 'https://www.instagram.com/p/fp2/');
      store.reject('testaccount', saved.id, saved.version);
      assert(store.get('testaccount', saved.id).seen.length === 1, 'fingerprint kept after the files are deleted');
      await assert.rejects(found(await sharp(original).resize(600).toBuffer()), /Rejected before/);
      await assert.rejects(found(store.findMedia(store.get('testaccount', t.id), t.media[0].id) && fs.readFileSync(path.join(store.threadDir('testaccount', t.id), t.media[0].file))), /Already posted on @testaccount/,
        'the same file as a posted item matches');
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

    // Reels: Claude edits one frame; the same boxes, text, crop and bands go on every frame, audio kept.
    {
      const video = require('../dist/services/review/video');
      const near = (a, b, tol = 30) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
      const { execFileSync } = require('node:child_process');
      const ffmpeg = fs.existsSync(path.join(os.homedir(), '.local/bin/ffmpeg')) ? path.join(os.homedir(), '.local/bin/ffmpeg') : 'ffmpeg';
      // 2 s of a scene that changes colour, with a white caption bar fixed at the top, and a tone.
      const reel = path.join(root, 'reel.mp4');
      execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1,format=yuv420p', '-f', 'lavfi', '-i', 'color=c=green:s=320x240:d=1,format=yuv420p',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-filter_complex', '[0:v][1:v]concat=n=2:v=1[s];[s]drawbox=x=0:y=0:w=320:h=50:color=white:t=fill[v]',
        '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', reel]);
      assert(Math.abs(await video.duration(reel) - 2) < 0.2, 'reads the length');
      const s = await editor.EditSession.openVideo(reel);
      assert.deepEqual(await s.size(), { width: 320, height: 240 }, 'one frame to edit');
      await s.fill({ left: 0, top: 0, width: 320, height: 50 }, '#000000');
      await s.drawText('new caption', { left: 10, top: 5, width: 300, height: 40 }, { stroke: 'none' });
      await s.addPanel('bottom', 40, '#ffffff');
      await s.crop({ left: 0, top: 0, width: 300, height: 280 });
      const frames = await s.viewFrames();
      assert.equal(frames.seconds.length, 4); assert((await sharp(frames.jpeg).metadata()).width > 1000, 'frames side by side');
      const out = path.join(root, 'edited.mp4'); fs.writeFileSync(out, await s.renderVideo());
      const px = async (seconds, x, y) => { const { data, info } = await sharp(await video.frameAt(out, seconds)).raw().toBuffer({ resolveWithObject: true }); const i = (y * info.width + x) * info.channels; return { at: [data[i], data[i + 1], data[i + 2]], size: [info.width, info.height] }; };
      const early = await px(0.3, 5, 45), late = await px(1.7, 5, 45);
      assert.deepEqual(early.size, [300, 280], 'cropped and banded like the frame');
      assert(near(early.at, [0, 0, 0], 40) && near(late.at, [0, 0, 0], 40), 'the bar covers the old caption on every frame');
      assert(near((await px(1.7, 150, 270)).at, [255, 255, 255], 40), 'the band is there');
      assert(near((await px(0.3, 150, 150)).at, [0, 0, 255], 60) && near((await px(1.7, 150, 150)).at, [0, 128, 0], 60), 'the scene still plays underneath');
      let report = ''; try { execFileSync(ffmpeg, ['-hide_banner', '-i', out], { stdio: 'pipe' }); } catch (e) { report = String(e.stderr); }
      assert.match(report, /Audio: aac/, 'audio kept');
      await assert.rejects((await editor.EditSession.fromBuffer(await sharp(jpg).png().toBuffer())).viewFrames(), /not a reel/);

      // Time-ranged reel edits: an edit on [0, 0.9] only appears in the first half; a second edit on [1.1, 2.0] only appears in the second half.
      const st = await editor.EditSession.openVideo(reel);
      await st.fill({ left: 0, top: 0, width: 320, height: 50 }, '#ff0000', { from: 0, to: 0.9 });
      await st.fill({ left: 0, top: 190, width: 320, height: 50 }, '#ffff00', { from: 1.1, to: 2.0 });
      const customFrames = await st.viewFrames([0.3, 1.0, 1.6]);
      assert.equal(customFrames.seconds.length, 3, 'viewFrames accepts custom timestamps');
      const vAtEarly = await st.view(false, 'current', 0.3);
      assert(Math.abs(vAtEarly.at - 0.3) < 0.05, 'view accepts a reel timestamp');
      const timedOut = path.join(root, 'timed.mp4'); fs.writeFileSync(timedOut, await st.renderVideo());
      const tpx = async (seconds, x, y) => { const { data, info } = await sharp(await video.frameAt(timedOut, seconds)).raw().toBuffer({ resolveWithObject: true }); const i = (y * info.width + x) * info.channels; return [data[i], data[i + 1], data[i + 2]]; };
      assert(near(await tpx(0.3, 160, 25), [255, 0, 0], 45), 'red box covers top in first window');
      assert(near(await tpx(0.3, 160, 215), [0, 0, 255], 50), 'bottom is untouched in first window');
      assert(near(await tpx(1.6, 160, 25), [255, 255, 255], 45), 'top returns to original white bar after first window ends');
      assert(near(await tpx(1.6, 160, 215), [255, 255, 0], 45), 'yellow box appears at bottom in second window');
      await assert.rejects(st.fill({ left: 0, top: 0, width: 10, height: 10 }, '#000', { from: 1.5, to: 1.0 }), /End time/);
      await assert.rejects((await editor.EditSession.fromBuffer(await sharp(jpg).png().toBuffer())).fill({ left: 0, top: 0, width: 10, height: 10 }, '#000', { from: 0, to: 1 }), /only for reels/);

      // Through the queue: saving a reel stores a JPEG thumbnail in metadata; editing saves one too.
      const { saveFound } = require('../dist/services/review/collect');
      const t = await saveFound('testaccount', { bytes: fs.readFileSync(reel), kind: 'video', ext: 'mp4', caption: 'reel caption', source: 'https://www.instagram.com/reel/abc/', note: 'a reel' });
      assert(t.media[0].thumbnail, 'downloaded reel saves a thumbnail in metadata');
      assert.equal((await sharp(Buffer.from(t.media[0].thumbnail, 'base64')).metadata()).format, 'jpeg', 'saved thumbnail is a valid JPEG');
      editor.startEdit('testaccount', t.id, undefined, 'reel joke', 'run');
      for (let i = 0; i < 400 && editor.edits[`testaccount/${t.id}`]; i++) await new Promise(r => setTimeout(r, 50));
      assert.equal(editor.edits[`testaccount/${t.id}`], undefined, 'the edit finished');
      const m = store.get('testaccount', t.id).modified;
      assert.equal(m.media[0].kind, 'video'); assert.match(m.media[0].file, /\.mp4$/); assert.equal(m.note, 'Modified: reel joke');
      assert(m.media[0].thumbnail, 'modified reel saves a thumbnail in metadata');
      store.reject('testaccount', t.id, store.get('testaccount', t.id).version);
    }

    // Monitor UI.
    const p1 = item(await sharp(jpg).modulate({ brightness: 0.4 }).toBuffer(), 'https://www.instagram.com/p/another/', 'draft', 1);
    const p2 = item(await sharp(jpg).modulate({ brightness: 0.3 }).toBuffer(), 'https://www.instagram.com/p/another/', 'slide two', 2);
    const p3 = item(await sharp(jpg).modulate({ brightness: 0.2 }).toBuffer(), 'https://www.instagram.com/p/third/', 'other one', 1);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); const errors = []; page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept());
    await page.goto(base + '/monitor');
    const btn = (name) => {
      const run = { 'Find posts': 'content', 'Draft comments': 'comments', 'Find accounts': 'follows' }[name];
      return run ? page.locator(`[data-run="${run}"]`) : page.getByRole('button', { name, exact: true });
    };
    const tab = (name) => page.getByRole('tab', { name: new RegExp('^' + name) });

    // Start/stop: only Start while stopped; the runs and Stop once running.
    await btn('Start').waitFor(); await page.locator('#runs').waitFor({ state: 'hidden' });
    assert(!(await btn('Stop').isVisible()) && !(await btn('Find posts').isVisible()));
    assert.equal(await page.getByRole('button', { name: /^Start/ }).count(), 1, 'one Start button');
    assert.equal(await page.locator('#review-message').textContent(), '', 'no start hint under the run buttons');
    agentState.failNext = true; await btn('Start').click();
    await page.locator('#agent-message.error', { hasText: 'Error while starting agent.' }).waitFor();
    assert.equal(await page.locator('#review-message').textContent(), '');
    await btn('Start').click();
    await btn('Starting…').first().waitFor(); await btn('Stop').waitFor();
    assert.deepEqual(agentCalls[1], ['start', { username: 'testaccount' }]);
    await page.waitForFunction(() => !document.querySelector('[data-run="content"]').disabled);
    assert(await btn('Find posts').isVisible() && !(await btn('Start').isVisible()));
    assert.equal(await page.getByLabel('headless').count(), 0, 'no headless option');
    await page.locator('#info', { hasText: 'idle' }).waitFor();
    await page.locator('#agent-message:not(.error)', { hasText: 'Agent started.' }).waitFor();
    await btn('Stop').click(); await btn('Start').waitFor();
    assert.equal(agentCalls[2][0], 'stop'); await page.locator('#runs').waitFor({ state: 'hidden' });

    // Settings tab: persona and schedule.
    assert(!(await page.getByLabel('Persona', { exact: true }).isVisible()), 'settings are tucked away');
    await tab('Settings').click();
    await page.waitForFunction(() => document.querySelector('#persona').value === 'casual cat memes');
    assert.equal(await page.getByLabel('Notes', { exact: true }).inputValue(), '- Posts: cats only');
    await page.locator('#notes-status', { hasText: 'Claude updated them' }).waitFor();
    await page.getByLabel('Persona', { exact: true }).fill('cats being weird'); await btn('Save persona').click();
    await page.locator('#persona-status', { hasText: 'Saved' }).waitFor(); assert.equal(docs.testaccount.persona, 'cats being weird');
    assert.equal(await page.getByLabel('Find posts', { exact: true }).inputValue(), '0 10,19 * * *');
    await page.getByLabel('Draft comments', { exact: true }).fill('15 20 * * *'); await btn('Save schedule').click();
    await page.locator('#schedule-status', { hasText: 'Saved' }).waitFor(); assert.equal(docs.testaccount.schedule.comments, '15 20 * * *');
    await page.getByLabel('Draft comments', { exact: true }).fill('nonsense'); await btn('Save schedule').click();
    await page.locator('#schedule-status', { hasText: 'comments:' }).waitFor(); assert.equal(docs.testaccount.schedule.comments, '15 20 * * *');

    // Limits on what waits for approval, and auto-publishing with its daily numbers.
    assert.equal(await page.getByLabel('Posts waiting', { exact: true }).inputValue(), '20', 'defaults show');
    await page.getByLabel('Posts waiting', { exact: true }).fill('5'); await btn('Save limits').click();
    await page.locator('#limits-status', { hasText: 'Saved' }).waitFor();
    assert.deepEqual(docs.testaccount.waitingLimits, { content: 5, comments: 10, follows: 30 });
    for (const bad of [0, 201, 2.5, '7', null]) assert.equal((await api('/limits', 'PUT', { limits: { content: bad, comments: 5, follows: 3 } })).status, 400, String(bad));
    const auto = (name) => page.getByLabel(name, { exact: true });
    assert.deepEqual([await auto('Auto post').isChecked(), await auto('Auto comment').isChecked()], [false, false]);
    const saves = []; page.on('request', q => { if (q.url().endsWith('/auto')) saves.push(q); });
    await auto('Auto post').check(); await auto('Posts per day').fill('3'); await auto('Likes').fill('25'); await auto('Likes').blur();
    await page.waitForFunction(() => document.querySelector('#auto-status').textContent === 'Saved'); assert.equal(saves.length, 3, 'each change saves');
    const savedAuto = { post: { on: true, perDay: 3 }, postComments: { on: false, perDay: 20 }, likesPerDay: 25 };
    assert.deepEqual(docs.testaccount.autoPublish, savedAuto);
    assert.deepEqual((await require('../dist/services/accountSettings').allSchedules()).rules.testaccount.auto, savedAuto);
    await auto('Posts per day').fill('0'); await auto('Posts per day').blur();
    await page.locator('#auto-status', { hasText: 'Not saved' }).waitFor();
    await page.waitForFunction(() => document.querySelector('#perday-post').value === '3');
    await auto('Auto comment').click(); await auto('Auto comment').click();
    await page.waitForFunction(() => document.querySelector('#auto-status').textContent === 'Saved');
    assert.deepEqual(docs.testaccount.autoPublish, savedAuto, 'the last of quick changes wins');
    assert.equal((await api('/auto', 'PUT', { auto: { ...savedAuto, post: { on: 'yes', perDay: 1 } } })).status, 400);
    assert.equal((await api('/auto', 'PUT', { auto: { ...savedAuto, likesPerDay: -1 } })).status, 400);
    await page.locator('#panel-settings').evaluate(el => { el.scrollTop = 0; });
    await page.screenshot({ path: '/tmp/igbot-settings.png' });
    delete docs.testaccount.autoPublish;

    // Posts tab: one list at a time, with pending counts.
    await tab('Posts').click();
    assert(!(await page.locator('#comments').isVisible()));
    assert.equal(await page.locator('#count-posts').textContent(), '3'); assert.equal(await page.locator('#count-comments').textContent(), '1');
    const cardOf = (x) => page.locator(`#threads .card[data-id="${x.id}"]`);
    const c1 = cardOf(p1);
    // Polling and unrelated card changes must not discard DOM, focus, or editor drafts.
    await c1.getByText('Make a modified version').click();
    await c1.getByLabel('What to change').fill('keep this instruction');
    await c1.evaluate(card => {
      window.retainedCard = card;
      window.retainedMedia = window.retainedCard.querySelector('.item-media').firstChild;
      window.retainedTab = document.querySelector('#tabs button');
    });
    await page.evaluate(async () => { await refresh(); await loadReview(); });
    assert(await page.evaluate(() => window.retainedCard.isConnected && window.retainedMedia.isConnected && window.retainedTab.isConnected));
    await cardOf(p3).getByRole('button', { name: 'Approve', exact: true }).click();
    await cardOf(p3).locator('.pill.approved').waitFor();
    assert(await page.evaluate(() => window.retainedCard.isConnected && window.retainedMedia.isConnected));
    assert.equal(await c1.getByLabel('What to change').inputValue(), 'keep this instruction');
    assert(await c1.locator('details').evaluate(el => el.open));
    await cardOf(p3).getByRole('button', { name: 'Unapprove', exact: true }).click();
    await cardOf(p3).getByRole('button', { name: 'Approve', exact: true }).waitFor();
    await c1.getByText('Make a modified version').click();

    // Slow polling is coalesced instead of invalidating every earlier response.
    let reviewRequests = 0;
    await page.route('**/review/testaccount', async route => {
      reviewRequests++;
      await new Promise(resolve => setTimeout(resolve, 100));
      await route.continue();
    });
    await page.evaluate(() => Promise.all([loadReview(), loadReview(), loadReview()]));
    assert.equal(reviewRequests, 1);
    await page.unroute('**/review/testaccount');
    await c1.getByText('Make a modified version').click(); await c1.getByLabel('What to change').fill('new punchline'); await c1.getByRole('button', { name: 'Ask Claude to edit' }).click();
    await c1.getByText('Claude is editing', { exact: false }).waitFor();
    await c1.getByRole('button', { name: 'Show original' }).waitFor({ timeout: 15000 });
    assert.equal(editCalls.at(-1).instruction, 'new punchline'); assert(store.get('testaccount', p1.id).modified);
    await c1.getByText('slide 1 (2 saved from this post)').waitFor();

    // Approving: marks the item in the version showing, with the caption typed; nothing is posted.
    assert.equal(await c1.getByLabel('Caption').inputValue(), 'draft');
    await c1.getByLabel('Caption').fill('ui dump');
    const goalBeforeUi = lastGoal;
    await c1.getByRole('button', { name: 'Approve' }).click();
    await c1.locator('.pill.approved').waitFor();
    assert.equal(store.get('testaccount', p1.id).published, 'modified', 'the version showing'); assert.equal(store.get('testaccount', p1.id).caption, 'ui dump');
    await cardOf(p3).getByRole('button', { name: 'Approve' }).click(); await cardOf(p3).locator('.pill.approved').waitFor();
    assert.equal(lastGoal, goalBeforeUi, 'approving posts nothing');
    await page.locator('#count-posts', { hasText: '1' }).waitFor();
    await page.locator('#posts-note', { hasText: '2 approved' }).waitFor();
    assert.equal(await page.locator('#threads .card').first().getAttribute('data-id'), p2.id, 'what needs you comes first');
    await cardOf(p3).getByRole('button', { name: 'Unapprove' }).click(); await cardOf(p3).getByRole('button', { name: 'Approve' }).waitFor();
    await cardOf(p3).getByRole('button', { name: 'Approve' }).click(); await cardOf(p3).locator('.pill.approved').waitFor();

    // The queue shows what the account is doing.
    assert.equal((await api('/run/content', 'POST')).status, 202);
    await page.locator('#queue li.running', { hasText: 'Find posts' }).waitFor();
    { const waiting = store.list('testaccount').filter(t => t.status === 'pending').length;
      assert(waiting > 0 && lastGoal.includes(`Find up to ${5 - waiting} worthwhile memes`), 'only up to the limit of what waits'); }
    assert(lastGoal.includes('Punchlines of the newest modified versions: make yours about something else') && lastGoal.includes('"new punchline"'), 'content runs steer away from recent punchlines');
    finish({ status: 'done', message: 'ok' }); await drained(); delete require('../dist/services/review/tasks').runs.testaccount;
    await page.locator('#queue li').waitFor({ state: 'detached' });

    docs.testaccount.waitingLimits.content = 1; const goalAtLimit = lastGoal;
    assert.equal((await api('/run/content', 'POST')).status, 202); await drained();
    assert.equal(lastGoal, goalAtLimit, 'nothing runs at the limit'); assert.match(require('../dist/services/review/tasks').runs.testaccount.message, /already waiting for approval, the limit is 1/);
    delete require('../dist/services/review/tasks').runs.testaccount;

    // Looking for posts to comment on also likes them, up to what is left of the day.
    const liking = async () => { assert.equal((await api('/run/comments', 'POST')).status, 202); for (let i = 0; i < 40 && !/Draft up to/.test(lastGoal); i++) await new Promise(r => setTimeout(r, 25)); const g = lastGoal; finish({ status: 'done', message: 'ok' }); await drained(); lastGoal = ''; return g; };
    lastGoal = '';
    assert.match(await liking(), /like the posts you look at with like_post.*up to 10,/);
    for (let i = 0; i < 40; i++) store.addLike('testaccount', `https://www.instagram.com/p/like${i}/`);
    assert.doesNotMatch(await liking(), /like_post/);
    assert.equal((await api('/run/likes', 'POST')).status, 400, 'no run of its own');
    lastGoal = goalAtLimit; delete require('../dist/services/review/tasks').runs.testaccount;

    // Comments tab.
    await tab('Comments').click();
    await page.getByLabel('Comment', { exact: true }).fill('rent is due'); await btn('Save edits').click();
    for (let i = 0; i < 20 && store.getComment('testaccount', c.id).text !== 'rent is due'; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(store.getComment('testaccount', c.id).text, 'rent is due');
    await btn('Approve').waitFor();
    await page.locator('#panel-comments .show-done').check(); await page.locator('#panel-comments .pill.published').waitFor();

    // Follow tab: only open suggestions, with Follow and Dismiss.
    await tab('Follow').click(); await page.locator('#panel-follows .show-done').uncheck();
    assert.equal(await page.locator('#count-follows').textContent(), '1');
    await page.locator('#suggestion-list .card', { hasText: '@uipage' }).waitFor(); assert.equal(await page.locator('#suggestion-list .card').count(), 1);
    await btn('Follow').click(); await page.getByText('No suggestions yet.', { exact: false }).waitFor();
    assert.equal(followCalls.at(-1), 'uipage'); assert.equal(store.getSuggestion('testaccount', 'uipage').status, 'followed');
    await page.locator('#panel-follows .show-done').check(); await page.locator('#panel-follows .pill.dismissed').waitFor();
    assert.equal(await page.locator('#suggestion-list .card').count(), 4);
    await page.locator('#panel-follows .show-done').uncheck();

    // Stats tab: verifies per-account and all-accounts decision counts + time windows.
    {
      const nowMs = Date.parse('2026-12-20T12:00:00Z');
      const synthetic = store.computeStats([
        { id: '1', username: 'x', caption: '', source: '', note: '', media: [], status: 'approved', published: 'modified', version: 1, createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T02:00:00Z', approvedAt: '2026-12-20T02:00:00Z' },
        { id: '2', username: 'x', caption: '', source: '', note: '', media: [], status: 'published', published: 'original', hadModified: true, version: 1, createdAt: '2026-12-18T01:00:00Z', updatedAt: '2026-12-20T05:00:00Z', approvedAt: '2026-12-18T02:00:00Z' },
        { id: '3', username: 'x', caption: '', source: '', note: '', media: [], status: 'rejected', hadModified: true, version: 1, createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T03:00:00Z', rejectedAt: '2026-12-20T03:00:00Z' },
        { id: '4', username: 'x', caption: '', source: '', note: '', media: [], status: 'rejected', version: 1, createdAt: '2026-11-01T01:00:00Z', updatedAt: '2026-11-01T03:00:00Z', rejectedAt: '2026-11-01T03:00:00Z' },
      ], [
        { id: 'c1', username: 'x', target: '', origin: 'feed', context: '', text: 'ok', draft: 'orig', status: 'approved', version: 1, createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T02:00:00Z', approvedAt: '2026-12-20T02:00:00Z' },
        { id: 'c2', username: 'x', target: '', origin: 'feed', context: '', text: 'no', status: 'rejected', version: 1, createdAt: '2026-12-15T01:00:00Z', updatedAt: '2026-12-15T02:00:00Z', rejectedAt: '2026-12-15T02:00:00Z' },
      ], [], store.STATS_WINDOWS['24h'], nowMs);
      assert.deepEqual(synthetic.posts.modified, { approved: 1, rejected: 1 });
      assert.deepEqual(synthetic.posts.unmodified, { approved: 0, rejected: 0 }, 'older approved item uses approvedAt, not later publish updatedAt');
      assert.deepEqual(synthetic.comments, { approved: 1, rejected: 0, edited: 1 });
      const synthetic7d = store.computeStats([
        { id: '2', username: 'x', caption: '', source: '', note: '', media: [], status: 'published', published: 'original', hadModified: true, version: 1, createdAt: '2026-12-18T01:00:00Z', updatedAt: '2026-12-20T05:00:00Z', approvedAt: '2026-12-18T02:00:00Z' },
      ], [
        { id: 'c2', username: 'x', target: '', origin: 'feed', context: '', text: 'no', status: 'rejected', version: 1, createdAt: '2026-12-15T01:00:00Z', updatedAt: '2026-12-15T02:00:00Z', rejectedAt: '2026-12-15T02:00:00Z' },
      ], [], store.STATS_WINDOWS['7d'], nowMs);
      assert.equal(synthetic7d.posts.unmodified.approved, 1);
      assert.equal(synthetic7d.posts.choseOriginalOverModified, 1);
      assert.equal(synthetic7d.comments.rejected, 1);
      assert.equal(store.parseWindowMs('12h'), 12 * 3600e3);
      assert.equal(store.parseWindowMs('all'), null);
      assert.throws(() => store.parseWindowMs('bogus'));

      const accStats = await api('/stats');
      assert.equal(accStats.status, 200);
      assert(accStats.data.windows['7d'].posts.modified.approved >= 1);

      await tab('Stats').click();
      await page.locator('#stats-body .card', { hasText: 'Modified' }).waitFor();
      await page.locator('#stats-body .card', { hasText: 'Unmodified' }).waitFor();
      await page.locator('#stats-body .card', { hasText: 'Comments' }).waitFor();
      await page.locator('#stats-window button[data-window="all"]').click();
      await page.locator('#stats-note', { hasText: 'All time' }).waitFor();
    }

    await page.setViewportSize({ width: 390, height: 844 }); assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await tab('Posts').click(); await page.locator('#panel-posts .show-done').uncheck();
    await page.screenshot({ path: '/tmp/igbot-review-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 }); await page.screenshot({ path: '/tmp/igbot-review-desktop.png' });
    await cardOf(p2).getByRole('button', { name: 'Reject' }).click(); await cardOf(p2).waitFor({ state: 'detached' });
    assert.equal(await page.locator('#threads .card .pill.approved').count(), 2, 'approved items stay listed until posted');
    assert.deepEqual(errors, []);
    console.log('PASS: settings (persona, cron schedule), items, multi-item posts (order, versions, group resolve), Claude edits (stubbed) and editing tools (boxes, auto colour), modified versions, rejection, same-meme detection (copies, edits, rejected), follow suggestions (follow, dismiss, failure), comment drafts (dedupe, edit, approve, failed start, uncertain, resolve, restart recovery), approval history shown to runs, monitor UI (start/stop, tabs, settings, composing a post, follows) desktop/mobile.');
  } finally { if (browser) await browser.close(); await new Promise(r => server.close(r)); fs.rmSync(root, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
