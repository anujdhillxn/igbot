// Other websites in this computer's browser can reach igbot, but it does nothing for them.
const assert = require('node:assert/strict');
const http = require('node:http'), path = require('node:path');
const { WebSocket } = require('ws');
const { fromOwnPages } = require(path.join(__dirname, '../dist/services/ownPages'));
const { startMonitorServer } = require(path.join(__dirname, '../dist/services/monitor'));

const server = http.createServer((req, res) => res.writeHead(fromOwnPages(req) ? 200 : 403).end());
startMonitorServer(server, {});
const status = (headers, method = 'GET') => new Promise((done, fail) =>
  http.request({ port: server.address().port, host: '127.0.0.1', method, headers }, (res) => done(res.resume().statusCode)).on('error', fail).end());
const live = (headers) => new Promise((done) => {
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/monitor/nobody`, { headers });
  ws.on('close', (code) => done(code)).on('unexpected-response', (_req, res) => done(res.statusCode)).on('error', () => {});
});

server.listen(0, '127.0.0.1', async () => {
  const { port } = server.address();
  const here = `127.0.0.1:${port}`, evil = 'https://evil.example';
  const navigate = { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' };
  for (const headers of [
    {}, { host: `localhost:${port}` }, { origin: `http://${here}` }, { 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-site': 'none' }, { ...navigate, 'sec-fetch-dest': 'document' },
  ]) assert.equal(await status(headers), 200, JSON.stringify(headers));
  for (const headers of [
    { host: 'evil.example' }, { host: `evil.example:${port}` }, { origin: evil }, { origin: 'null' },
    { origin: `http://localhost:${port + 1}` }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
    { ...navigate, 'sec-fetch-dest': 'iframe' },
  ]) assert.equal(await status(headers), 403, JSON.stringify(headers));
  assert.equal(await status({ origin: evil }, 'POST'), 403);
  assert.equal(await live({}), 1008); // let in, but no such account is running
  assert.equal(await live({ origin: `http://${here}` }), 1008);
  assert.equal(await live({ origin: evil }), 401);
  assert.equal(await live({ host: 'evil.example' }), 401);
  server.close();
  console.log('ownPages: ok');
});
