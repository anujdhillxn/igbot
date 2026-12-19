const assert = require('node:assert/strict');
const express = require('express');
const { summarizeAccount } = require('../dist/services/mobile');
const states = ['pending', 'uncertain', 'approved', 'queued', 'publishing', 'published', 'rejected'].map(status => ({ status }));
assert.deepEqual(summarizeAccount('a', 'NEEDS_HUMAN', states, states, [
  { username: 'one', status: 'pending' }, { username: 'two', status: 'pending' },
  { username: 'old' }, { username: 'done', status: 'followed' }, { username: 'no', status: 'dismissed' },
], ['follow:two']), { username: 'a', status: 'NEEDS_HUMAN', posts: 2, comments: 2, follows: 2, needsHuman: true, total: 7 });
assert.equal(summarizeAccount('a', 'STOPPED', [], [], [], []).total, 0);

// HTTP contract and failure behavior, without a database or writes to the real media directory.
const Account = require('../dist/models/account').default;
const store = require('../dist/services/review/store');
Account.find = () => ({ lean: async () => [{ username: 'first', password: 'must-not-leak' }, { username: 'second' }] });
store.list = name => name === 'first' ? [{ status: 'pending' }, { status: 'approved' }] : [];
store.listComments = () => [];
store.suggestions = () => [];
(async () => {
  const app = express();
  app.locals.agents = { second: { status: 'NEEDS_HUMAN' } };
  app.use('/mobile', require('../dist/routes/mobile').default);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/mobile`;
  try {
    const discovery = await (await fetch(base + '/discover')).json();
    assert.equal(discovery.service, 'igbot'); assert.equal(discovery.apiVersion, 1);
    const response = await fetch(base + '/inbox');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const inbox = await response.json();
    assert.equal(inbox.total, 2); assert.equal(inbox.accounts[1].needsHuman, true);
    assert.equal(JSON.stringify(inbox).includes('must-not-leak'), false);
    Account.find = () => ({ lean: async () => { throw Error('database offline'); } });
    const offline = await fetch(base + '/inbox');
    assert.equal(offline.status, 503, 'failure must not masquerade as an empty inbox and reset backoff');
    assert.equal((await offline.json()).total, undefined);
    console.log('PASS: mobile inbox counts, queued follows, discovery, credentials omitted, offline errors.');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
})().catch(e => { console.error(e); process.exitCode = 1; });
