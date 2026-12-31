// Scheduler: cron matching per task, skip rules, and waiting for a busy account.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.REVIEW_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'igbot-schedule-'));
const { tick, WAIT_MS } = require('../dist/services/schedule');
const { isDue } = require('../dist/services/accountSettings');
const { DEFAULT_AUTO, DEFAULT_LIMITS: LIMITS } = require('../dist/models/account');
const store = require('../dist/services/review/store');
const tasks = require('../dist/services/review/tasks');

(async () => {
  // Cron matching (2026-01-03 is a Saturday, 2026-01-05 a Monday).
  assert(isDue('15 10,19 * * *', new Date(2026, 0, 1, 10, 15, 40)));
  assert(!isDue('15 10,19 * * *', new Date(2026, 0, 1, 10, 16)));
  assert(!isDue('0 9 * * 1-5', new Date(2026, 0, 3, 9, 0)) && isDue('0 9 * * 1-5', new Date(2026, 0, 5, 9, 0)));
  assert(!isDue('', new Date()));

  const u = 'acct', off = { content: '', comments: '', follows: '' };
  const schedules = { [u]: { ...off, content: '0 10 * * *', comments: '0 10 * * *', follows: '30 12 * * *' } };
  const at = (hh, mm, day = 1, s = 10) => new Date(2026, 0, day, hh, mm, s);
  const started = [];
  const run = (_a, name, task) => { started.push(task); tasks.runs[name] = { task, running: true, message: '' }; };
  const agents = { [u]: { browser: {}, status: 'IDLE' } };

  assert.deepEqual(await tick(agents, schedules, at(10, 1), run), []);                          // nothing due
  let log = await tick({}, schedules, at(10, 0, 1), run);                                      // not running
  assert.equal(log.length, 2); assert(log.every(l => /not running/.test(l)));

  // Two tasks due together: the first starts, the second waits until the account is free.
  log = await tick(agents, schedules, at(10, 0, 2), run);
  assert.deepEqual(started, ['content']); assert.match(log[0], /started scheduled content/);
  assert.deepEqual(await tick(agents, schedules, at(10, 0, 2, 40), run), [], 'same minute: no double, comments still waiting');
  tasks.runs[u].running = false;
  log = await tick(agents, schedules, at(10, 1, 2), run);
  assert.deepEqual(started, ['content', 'comments']);

  // A waiting run gives up after WAIT_MS.
  log = await tick(agents, schedules, at(12, 30, 2), run);                                       // follows due, account busy
  assert.deepEqual(log, []);
  log = await tick(agents, schedules, new Date(at(12, 30, 2).getTime() + WAIT_MS + 60000), run);
  assert.match(log[0], /follows \(busy for 30 minutes/);
  tasks.runs[u].running = false;

  // Backed-up queue and enough comments skip the run.
  for (let i = 0; i < LIMITS.content; i++) store.save(store.create(u, '', 'https://www.instagram.com/p/x/', ''));
  for (let i = 0; i < LIMITS.comments; i++) store.createComment(u, { target: `https://www.instagram.com/p/c${i}/`, origin: 'feed', context: 'a post', text: 'x' });
  log = await tick(agents, schedules, at(10, 0, 3), run);
  assert(log.some(l => /content \(20 already waiting for approval, the limit is 20/.test(l)) && log.some(l => /comments \(10 already waiting/.test(l)));
  assert.deepEqual(started, ['content', 'comments']);
  const rules = { [u]: { limits: { ...LIMITS, content: 21 }, auto: DEFAULT_AUTO } };
  log = await tick(agents, schedules, at(10, 0, 7), run, rules);
  assert(log.some(l => /started scheduled content/.test(l)), 'a higher limit lets it run');
  tasks.runs[u].running = false; started.pop();
  // Posting runs skip when there is too little approved.
  const posting = { [u]: { ...off, post: '0 9 * * *', postComments: '0 9 * * *' } };
  log = await tick(agents, posting, at(9, 0, 4), run);
  assert(log.some(l => /post \(fewer than 5 approved pictures/.test(l)) && log.some(l => /postComments \(no approved comments/.test(l)));
  assert.deepEqual(started, ['content', 'comments']);
  // A posting run that is waiting for the account doesn't go out once its schedule is switched off.
  for (let i = 0; i < 5; i++) store.save(Object.assign(store.create(u, '', 'https://www.instagram.com/p/y/', ''), { status: 'approved', published: 'original' }));
  tasks.runs[u].running = true;
  assert.deepEqual((await tick(agents, posting, at(9, 0, 5), run)).filter(l => / post /.test(l)), []);
  tasks.runs[u].running = false;
  log = await tick(agents, { [u]: off }, at(9, 1, 5), run);
  assert(log.some(l => /post \(no longer scheduled/.test(l))); assert.deepEqual(started, ['content', 'comments']);

  // Auto-publishing: without approval, approved first, the modified version when there is one.
  const publish = require('../dist/services/review/publish'), editor = require('../dist/services/review/editor');
  const v = 'autoacct', auto = { post: { on: true, perDay: 1 }, postComments: { on: true, perDay: 2 }, likesPerDay: 40 }, autoRules = { [v]: { limits: LIMITS, auto } }, agents2 = { [v]: { browser: {}, status: 'BUSY' } }, posting2 = { [v]: posting[u] };
  const add = (minute, modified) => {
    const t = store.addMedia(store.create(v, 'cap' + minute, 'https://www.instagram.com/p/z/', ''), Buffer.from('m' + minute), 'image', 'jpg');
    t.createdAt = `2026-01-01T00:0${minute}:00.000Z`; store.save(t);
    return modified ? store.setModified(t, t.media[0].id, store.writeMedia(t, Buffer.from('x' + minute), 'image', 'jpg'), 'Modified') : t;
  };
  const items = [add(1, true), add(2), add(3), add(4), add(5)];
  store.approve(v, items[4].id, items[4].version, 'original', 'mine');
  assert.throws(() => publish.postCarousel(agents2, v), /1 approved/, 'off: approval is needed');
  editor.edits[`${v}/${items[1].id}`] = { running: true };
  assert.equal(publish.readyItems(v, true).length, 4, 'waits for a modified version being made');
  delete editor.edits[`${v}/${items[1].id}`];
  agents2[v].status = 'IDLE';
  const autoRuns = [];
  log = await tick(agents2, posting2, at(9, 0, 6), (_a, n, t, a) => autoRuns.push([n, t, a]), autoRules);
  assert.deepEqual(autoRuns, [[v, 'post', auto]]); assert(log.some(l => /postComments \(no comments/.test(l)));
  agents2[v].status = 'BUSY'; // so the job stays queued
  assert.equal(publish.postCarousel(agents2, v, auto), 5);
  const after = items.map(t => store.get(v, t.id));
  assert(after.every(t => t.status === 'queued' && t.post === after[0].post));
  assert.deepEqual(after.map(t => t.published), ['modified', 'original', 'original', 'original', 'original']);
  assert.deepEqual(after.map(t => !!t.auto), [true, true, true, true, false]); assert.equal(after[4].caption, 'mine');
  assert(after[4].approvedAt < after[0].approvedAt || after[4].approvedAt === after[0].approvedAt);
  store.createComment(v, { target: 'https://www.instagram.com/p/c/', origin: 'feed', context: 'a post', text: 'same' });
  assert.throws(() => publish.postComments(agents2, v), /No approved/); assert.equal(publish.postComments(agents2, v, auto), 1);
  // The daily numbers: one post is out, one of two comments is.
  for (let i = 6; i < 10; i++) add(i); add(0);
  assert.throws(() => publish.postCarousel(agents2, v, auto), /today's 1 post already went out/);
  agents2[v].status = 'IDLE'; tasks.runs[v] = undefined; require('../dist/services/review/queue').cancelAll(v);
  assert.equal(store.postsToday(v), 0, 'taken out of the queue, it does not count');
  const sent = store.get(v, items[0].id); sent.post = 'p'; store.save(store.finishPublishing(store.markPublishing(sent), { status: 'done', message: '' }));
  log = await tick(agents2, posting2, at(9, 0, 8), (_a, n, t) => autoRuns.push(t), autoRules);
  assert(log.some(l => /post \(today's 1 post already/.test(l)));
  sent.sentAt = '2026-01-01T00:00:00Z'; store.save(sent); assert.equal(store.postsToday(v), 0, "yesterday's doesn't count");
  agents2[v].status = 'BUSY';
  for (const x of ['d', 'e', 'f']) store.createComment(v, { target: `https://www.instagram.com/p/${x}/`, origin: 'feed', context: 'a post', text: x });
  assert.equal(publish.postComments(agents2, v, auto), 2, 'only what is left of the day');
  assert.throws(() => publish.postComments(agents2, v, auto), /today's 2 comments/);
  // None of that counts as the owner's taste.
  assert.equal(store.history(v).posted.reduce((n, p) => n + p.items, 0), 1); assert.equal(store.history(v).approvedComments.length, 0);
  assert.equal(store.decisionsSince(v, null), 1);

  // A run's limit holds for calls made together, and a failed one gives its slot back.
  const capped = tasks.capper(2), ok = async () => 'ok';
  await assert.rejects(capped(async () => { throw new Error('duplicate'); }), /duplicate/);
  const results = await Promise.allSettled([capped(ok), capped(ok), capped(ok)]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled', 'rejected']); assert.match(results[2].reason.message, /limit of 2/);

  // Jitter delays a due run until readyAt, then starts it once elapsed.
  const jSched = { j: { ...off, follows: '0 14 * * *' } };
  const jAgents = { j: { browser: {}, status: 'IDLE' } };
  const jStarted = [];
  const origRand = Math.random;
  Math.random = () => 0.5; // 50% of 10m = 5m delay
  try {
    assert.deepEqual(await tick(jAgents, jSched, at(14, 0, 9), (_a, n, t) => jStarted.push([n, t]), {}, 10 * 60 * 1000), []);
    assert.deepEqual(jStarted, [], 'held back during jitter window');
    assert.deepEqual(await tick(jAgents, jSched, at(14, 4, 9), (_a, n, t) => jStarted.push([n, t]), {}, 10 * 60 * 1000), []);
    assert.deepEqual(jStarted, [], 'still waiting before readyAt');
    log = await tick(jAgents, jSched, at(14, 5, 9), (_a, n, t) => jStarted.push([n, t]), {}, 10 * 60 * 1000);
    assert.deepEqual(jStarted, [['j', 'follows']]);
    assert.match(log[0], /started scheduled follows/);
  } finally {
    Math.random = origRand;
  }

  console.log('PASS: cron matching, per-task schedules, waiting for a busy account, give-up, queue, like and posting limits, jitter.');
  fs.rmSync(process.env.REVIEW_DIR, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
