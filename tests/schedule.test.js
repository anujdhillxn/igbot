// Scheduler: cron matching per task, skip rules, and waiting for a busy account.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.REVIEW_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'igbot-schedule-'));
const { tick, closeIdleAgents, LIMITS, WAIT_MS, IDLE_CLOSE_MS } = require('../dist/services/schedule');
const { isDue } = require('../dist/services/accountSettings');
const store = require('../dist/services/review/store');
const tasks = require('../dist/services/review/tasks');

(async () => {
  // Cron matching (2026-01-03 is a Saturday, 2026-01-05 a Monday).
  assert(isDue('15 10,19 * * *', new Date(2026, 0, 1, 10, 15, 40)));
  assert(!isDue('15 10,19 * * *', new Date(2026, 0, 1, 10, 16)));
  assert(!isDue('0 9 * * 1-5', new Date(2026, 0, 3, 9, 0)) && isDue('0 9 * * 1-5', new Date(2026, 0, 5, 9, 0)));
  assert(!isDue('', new Date()));

  const u = 'acct', off = { content: '', comments: '', follows: '', likes: '' };
  const schedules = { [u]: { ...off, content: '0 10 * * *', likes: '0 10 * * *', follows: '30 12 * * *' } };
  const at = (hh, mm, day = 1, s = 10) => new Date(2026, 0, day, hh, mm, s);
  const started = [];
  const run = (_a, name, task) => { started.push(task); tasks.runs[name] = { task, running: true, message: '' }; };
  const agents = { [u]: { browser: {}, status: 'IDLE' } };

  assert.deepEqual(await tick(agents, schedules, at(10, 1), run), []);                          // nothing due
  // Stopped account: auto-starts when a task is due; failed auto-start skips cleanly.
  const failedEnsure = async () => ({ code: 1, message: 'login failed' });
  let log = await tick({}, schedules, at(10, 0, 1), run, failedEnsure);
  assert.equal(log.length, 2); assert(log.every(l => /auto-start failed/.test(l)));

  const coldAgents = {};
  const okEnsure = async (a, name) => { a[name] = { browser: {}, status: 'IDLE' }; return { code: 0, message: 'started' }; };
  log = await tick(coldAgents, { [u]: { ...off, follows: '30 12 * * *' } }, at(12, 30, 1), run, okEnsure);
  assert(log.some(l => /auto-started browser for follows/.test(l)) && log.some(l => /started scheduled follows/.test(l)));
  assert.deepEqual(started.splice(0), ['follows']);
  tasks.runs[u].running = false;

  // Idle browser close: closes after IDLE_CLOSE_MS, skips busy or waiting-for-human agents.
  const stopped = [];
  const stubStop = async (a, name) => { stopped.push(name); delete a[name]; };
  assert.deepEqual(await closeIdleAgents(coldAgents, at(12, 31, 1), stubStop), []);             // starts idle timer
  assert.deepEqual(await closeIdleAgents(coldAgents, new Date(at(12, 31, 1).getTime() + IDLE_CLOSE_MS - 1000), stubStop), []);
  log = await closeIdleAgents(coldAgents, new Date(at(12, 31, 1).getTime() + IDLE_CLOSE_MS), stubStop);
  assert.deepEqual(stopped, [u]); assert.match(log[0], /closed idle browser/);
  assert.equal(coldAgents[u], undefined);

  // Two tasks due together: the first starts, the second waits until the account is free.
  log = await tick(agents, schedules, at(10, 0, 2), run);
  assert.deepEqual(started, ['content']); assert.match(log[0], /started scheduled content/);
  assert.deepEqual(await tick(agents, schedules, at(10, 0, 2, 40), run), [], 'same minute: no double, likes still waiting');
  tasks.runs[u].running = false;
  log = await tick(agents, schedules, at(10, 1, 2), run);
  assert.deepEqual(started, ['content', 'likes']);

  // A waiting run gives up after WAIT_MS.
  log = await tick(agents, schedules, at(12, 30, 2), run);                                       // follows due, account busy
  assert.deepEqual(log, []);
  log = await tick(agents, schedules, new Date(at(12, 30, 2).getTime() + WAIT_MS + 60000), run);
  assert.match(log[0], /follows \(busy for 30 minutes/);
  tasks.runs[u].running = false;

  // Backed-up queue and the daily like cap skip the run.
  for (let i = 0; i < LIMITS.content; i++) store.save(store.create(u, '', 'https://www.instagram.com/p/x/', ''));
  for (let i = 0; i < tasks.LIKES_PER_DAY; i++) store.addLike(u, `https://www.instagram.com/p/like${i}/`);
  log = await tick(agents, schedules, at(10, 0, 3), run);
  assert(log.some(l => /content \(20\+ pictures already waiting/.test(l)) && log.some(l => /likes \(daily like limit/.test(l)));
  assert.deepEqual(started, ['content', 'likes']);
  // Posting runs skip when there is too little approved.
  const posting = { [u]: { ...off, post: '0 9 * * *', postComments: '0 9 * * *' } };
  log = await tick(agents, posting, at(9, 0, 4), run);
  assert(log.some(l => /post \(fewer than 5 approved pictures/.test(l)) && log.some(l => /postComments \(no approved comments/.test(l)));
  assert.deepEqual(started, ['content', 'likes']);
  console.log('PASS: cron matching, per-task schedules, waiting for a busy account, give-up, queue, like and posting limits.');
  fs.rmSync(process.env.REVIEW_DIR, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
