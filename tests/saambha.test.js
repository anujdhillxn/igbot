const assert = require('assert');
const http = require('http');
const { z } = require('zod');

const { DEFAULT_MODELS, fullModels, validateModels } = require('../dist/services/models');
const { tool, startMcpServer, runWithSaambha } = require('../dist/services/saambha');

async function main() {
    // 1. Default model settings and validation
    assert.deepStrictEqual(DEFAULT_MODELS.edit.primary, { harness: 'agy', model: 'gemini-4-neon' });
    assert.deepStrictEqual(DEFAULT_MODELS.edit.secondary, { harness: 'claude', model: 'opus' });
    assert.deepStrictEqual(DEFAULT_MODELS.edit.tertiary, { harness: 'builtin', model: 'kimi-k3.1-pro:cloud' });
    assert.deepStrictEqual(DEFAULT_MODELS.goal.primary, { harness: 'claude', model: 'sonnet' });
    assert.deepStrictEqual(DEFAULT_MODELS.goal.secondary, { harness: 'agy', model: 'gemini-4-neon' });
    assert.deepStrictEqual(DEFAULT_MODELS.goal.tertiary, { harness: 'builtin', model: 'kimi-k3.1-pro:cloud' });
    assert.deepStrictEqual(DEFAULT_MODELS.notes.primary, { harness: 'claude', model: 'sonnet' });
    assert.deepStrictEqual(DEFAULT_MODELS.notes.secondary, { harness: 'agy', model: 'gemini-4-neon' });
    assert.deepStrictEqual(DEFAULT_MODELS.notes.tertiary, { harness: 'builtin', model: 'kimi-k3.1-pro:cloud' });
    assert.deepStrictEqual(fullModels(undefined), DEFAULT_MODELS);
    assert.throws(() => validateModels({ edit: { primary: { harness: 'bogus', model: 'x' }, secondary: { harness: 'claude', model: 'opus' } } }), /harness/);
    assert.throws(() => validateModels({ edit: { primary: { harness: 'agy', model: '' }, secondary: { harness: 'claude', model: 'opus' } } }), /model/);
    assert.throws(() => validateModels({ edit: { primary: { harness: 'agy', model: 'x' }, secondary: { harness: 'claude', model: 'opus' }, tertiary: { harness: 'bogus', model: 'k' } } }), /harness/);

    // 2. Local Streamable HTTP MCP server
    const mcp = await startMcpServer('test', [
        tool('echo', 'Echo text with image', { msg: z.string() }, async ({ msg }) => ({
            content: [{ type: 'text', text: `got:${msg}` }, { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }],
        })),
    ]);
    try {
        const rpc = async (body) => {
            const res = await fetch(mcp.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return res.status === 202 ? null : res.json();
        };
        const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        assert.strictEqual(init.result.serverInfo.name, 'test');
        assert.strictEqual(await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
        const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        assert.strictEqual(list.result.tools.length, 1);
        assert.strictEqual(list.result.tools[0].name, 'echo');
        const call = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { msg: 'hi' } } });
        assert.strictEqual(call.result.content[0].text, 'got:hi');
        assert.strictEqual(call.result.content[1].type, 'image');
    } finally {
        await mcp.close();
    }

    // 3. runWithSaambha: primary -> secondary -> tertiary fallback and request payload
    const seen = [];
    const fakeSaambha = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/commands') {
            res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ detail: 'Not Found' }));
            return;
        }
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            seen.push(body);
            if (seen.length === 1) {
                res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ detail: 'primary down' }));
                return;
            }
            if (seen.length === 2) {
                res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ detail: 'claude exited with code 1' }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ input: body.text, text: 'ok from tertiary' }));
        });
    });
    await new Promise((r) => fakeSaambha.listen(0, '127.0.0.1', r));
    const prevUrl = process.env.SAAMBHA_URL;
    process.env.SAAMBHA_URL = `http://127.0.0.1:${fakeSaambha.address().port}`;
    try {
        const fallbacks = [];
        const reply = await runWithSaambha(DEFAULT_MODELS.edit, {
            prompt: 'Edit meme',
            systemPrompt: 'sys',
            maxTurns: 10,
            mcpName: 'editor',
            tools: [tool('ping', 'ping', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }))],
            onFallback: (from, to) => {
                fallbacks.push([`${from.harness}:${from.model}`, `${to.harness}:${to.model}`]);
            },
        });
        assert.strictEqual(reply, 'ok from tertiary');
        assert.deepStrictEqual(fallbacks, [
            ['agy:gemini-4-neon', 'claude:opus'],
            ['claude:opus', 'builtin:kimi-k3.1-pro:cloud'],
        ]);
        assert.strictEqual(seen.length, 3);
        assert.strictEqual(seen[0].harness, 'agy');
        assert.strictEqual(seen[0].model, 'gemini-4-neon');
        assert.strictEqual(seen[0].raw, true);
        assert.strictEqual(seen[0].history, false);
        assert.strictEqual(seen[0].ui, false);
        assert.strictEqual(seen[0].interrupt_speech, false);
        assert.deepStrictEqual(seen[0].tools, []);
        assert.ok(seen[0].mcp_servers.editor.url.startsWith('http://127.0.0.1:'));
        assert.strictEqual(seen[1].harness, 'claude');
        assert.strictEqual(seen[1].model, 'opus');
        assert.strictEqual(seen[2].harness, 'builtin');
        assert.strictEqual(seen[2].model, 'kimi-k3.1-pro:cloud');
    } finally {
        if (prevUrl === undefined) delete process.env.SAAMBHA_URL;
        else process.env.SAAMBHA_URL = prevUrl;
        await new Promise((r) => fakeSaambha.close(r));
    }

    console.log('PASS: Saambha client, local MCP server, default models, validation, primary->secondary->tertiary fallback.');
}

main().catch((e) => { console.error(e); process.exit(1); });
