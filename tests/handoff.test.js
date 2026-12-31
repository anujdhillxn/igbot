// Handing an account to a person: it stays theirs until it's really sorted.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'igbot-handoff-'));
process.env.PATH = dir; // no notify-send
const { handOff, resolve, checkLogins, blockedReason } = require(path.join(__dirname, '../dist/services/handoff'));

const HOME = 'https://www.instagram.com/';
const fake = (url, session) => {
  const s = { url, session };
  const agent = {
    s, status: 'IDLE',
    page: { url: () => s.url, locator: () => ({ first: () => ({ click: async () => { throw new Error('none'); } }) }) },
    context: { cookies: async () => (s.session ? [{ name: 'sessionid', value: 'x' }] : []) },
  };
  return agent;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // Logged out on the home page: the address alone looks fine, but it keeps waiting.
  const agents = { out: fake(HOME, false) };
  await checkLogins(agents, () => false);
  assert.equal(agents.out.status, 'NEEDS_HUMAN'); assert.match(agents.out.needs, /logged out/);

  agents.a = fake(HOME, false);
  handOff(agents, 'a', 'logged out', 10); await sleep(60);
  assert.equal(agents.a.status, 'NEEDS_HUMAN', 'not "back" while logged out');
  await assert.rejects(resolve(agents, 'a'), /logged out/);
  agents.a.s.url = HOME + 'challenge/'; agents.a.s.session = true; await sleep(40);
  assert.equal(agents.a.status, 'NEEDS_HUMAN', 'a security check still blocks');
  agents.a.s.url = HOME; await sleep(60);
  assert.equal(agents.a.status, 'IDLE', 'carries on once logged in'); assert.equal(agents.a.needs, undefined);

  // Anything else (e.g. action blocked) waits for the person to say so.
  agents.b = fake(HOME, true);
  handOff(agents, 'b', 'Action blocked', 10); await sleep(60);
  assert.equal(agents.b.status, 'NEEDS_HUMAN'); assert.equal(agents.b.needs, 'Action blocked');
  await resolve(agents, 'b'); assert.equal(agents.b.status, 'IDLE');
  await assert.rejects(resolve(agents, 'b'), /isn't waiting/);

  // The watch leaves working, paused and logged-in accounts alone.
  agents.busy = Object.assign(fake(HOME, false), { status: 'BUSY' }); agents.paused = fake(HOME, false);
  await checkLogins(agents, (u) => u === 'paused');
  assert.deepEqual([agents.busy.status, agents.paused.status, agents.b.status], ['BUSY', 'IDLE', 'IDLE']);
  assert.equal(await blockedReason(agents.b), '');
  console.log('PASS: logged-out detection, handoff until logged in, security checks, resolving by hand, login watch.');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
