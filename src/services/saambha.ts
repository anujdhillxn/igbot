import fs from "fs";
import http from "http";
import https from "https";
import os from "os";
import path from "path";
import { z } from "zod";
import { ModelPair, ModelPick } from "./models";

export interface McpTool {
    name: string;
    description: string;
    shape: Record<string, z.ZodTypeAny>;
    handler: (input: any) => Promise<{ content: Array<{ type: string; [key: string]: any }>; isError?: boolean }>;
}

export function tool(
    name: string,
    description: string,
    shape: Record<string, z.ZodTypeAny>,
    handler: (input: any) => Promise<{ content: Array<{ type: string; [key: string]: any }>; isError?: boolean }>
): McpTool {
    return { name, description, shape, handler };
}

function inputSchemaOf(shape: Record<string, z.ZodTypeAny>) {
    const schema = z.toJSONSchema(z.object(shape)) as Record<string, any>;
    delete schema.$schema;
    return schema;
}

export interface RunningMcpServer {
    url: string;
    close: () => Promise<void>;
}

// Ephemeral local Streamable HTTP MCP server (JSON-RPC 2.0 on POST /mcp) for a single run.
export async function startMcpServer(name: string, tools: McpTool[]): Promise<RunningMcpServer> {
    const byName = new Map(tools.map((t) => [t.name, t]));
    const listed = tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: inputSchemaOf(t.shape),
    }));

    const handleRpc = async (msg: any): Promise<any | null> => {
        if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
            return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
        }
        const id = msg.id;
        // Notifications have no id and expect no JSON-RPC response body.
        if (id === undefined) return null;
        try {
            if (msg.method === "initialize") {
                return {
                    jsonrpc: "2.0",
                    id,
                    result: {
                        protocolVersion: "2025-03-26",
                        capabilities: { tools: {} },
                        serverInfo: { name, version: "1.0.0" },
                    },
                };
            }
            if (msg.method === "ping") {
                return { jsonrpc: "2.0", id, result: {} };
            }
            if (msg.method === "tools/list") {
                return { jsonrpc: "2.0", id, result: { tools: listed } };
            }
            if (msg.method === "tools/call") {
                const toolName = msg.params?.name;
                const entry = byName.get(toolName);
                if (!entry) {
                    return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
                }
                const parsed = z.object(entry.shape).parse(msg.params?.arguments ?? {});
                const result = await entry.handler(parsed);
                return { jsonrpc: "2.0", id, result };
            }
            return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
        } catch (e: any) {
            return {
                jsonrpc: "2.0",
                id,
                result: { content: [{ type: "text", text: `error: ${e?.message || e}` }], isError: true },
            };
        }
    };

    const server = http.createServer((req, res) => {
        if (req.method === "GET" || req.method === "DELETE") {
            res.writeHead(req.method === "DELETE" ? 200 : 405).end();
            return;
        }
        if (req.method !== "POST" || (req.url !== "/mcp" && req.url !== "/")) {
            res.writeHead(404).end();
            return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
            try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                if (Array.isArray(parsed)) {
                    const out = (await Promise.all(parsed.map(handleRpc))).filter((x) => x !== null);
                    if (!out.length) { res.writeHead(202).end(); return; }
                    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
                } else {
                    const out = await handleRpc(parsed);
                    if (out === null) { res.writeHead(202).end(); return; }
                    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
                }
            } catch (e: any) {
                res.writeHead(400, { "Content-Type": "application/json" }).end(
                    JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: e?.message || "Parse error" } })
                );
            }
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    return {
        url: `http://127.0.0.1:${port}/mcp`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

export interface SaambhaRunOptions {
    prompt: string;
    systemPrompt: string;
    maxTurns: number;
    mcpName?: string;
    tools?: McpTool[];
    signal?: AbortSignal;
    hasFinished?: () => boolean;
    onFallback?: (from: ModelPick, to: ModelPick, err: Error) => void;
}

const DEFAULT_URL = "https://127.0.0.1:8765";
const DEFAULT_CAS = [
    path.join(os.homedir(), "projects/saambha/src/desktop/ca.pem"),
    path.join(os.homedir(), ".local/share/saambha/desktop/ca.pem"),
];

function loadCa(): Buffer[] | undefined {
    const paths = process.env.SAAMBHA_CA ? [process.env.SAAMBHA_CA] : DEFAULT_CAS;
    const certs = paths.filter((p) => fs.existsSync(p)).map((p) => fs.readFileSync(p));
    return certs.length ? certs : undefined;
}

function postCommand(body: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string }> {
    const base = new URL(process.env.SAAMBHA_URL || DEFAULT_URL);
    const isHttps = base.protocol === "https:";
    const ca = isHttps ? loadCa() : undefined;
    const payload = Buffer.from(JSON.stringify(body), "utf8");

    return new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(new Error("Aborted")); return; }
        const reqFn = isHttps ? https.request : http.request;
        const req = reqFn(
            {
                hostname: base.hostname,
                port: base.port || (isHttps ? 443 : 80),
                path: "/commands",
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Content-Length": payload.length,
                    ...(process.env.SAAMBHA_TOKEN ? { Authorization: `Bearer ${process.env.SAAMBHA_TOKEN}` } : {}),
                },
                ...(ca ? { ca } : {}),
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => {
                    const raw = Buffer.concat(chunks).toString("utf8");
                    if ((res.statusCode || 500) >= 400) {
                        let msg = raw;
                        try {
                            const j = JSON.parse(raw);
                            msg = j.detail || j.error || j.message || raw;
                        } catch {}
                        reject(new Error(`Saambha ${res.statusCode}: ${msg}`));
                        return;
                    }
                    try {
                        const parsed = JSON.parse(raw);
                        resolve({ text: String(parsed.text ?? "") });
                    } catch {
                        reject(new Error(`Invalid Saambha JSON response: ${raw.slice(0, 200)}`));
                    }
                });
            }
        );
        const onAbort = () => {
            req.destroy();
            reject(new Error("Aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        req.on("error", (err) => {
            signal?.removeEventListener("abort", onAbort);
            reject(err);
        });
        req.on("close", () => signal?.removeEventListener("abort", onAbort));
        req.write(payload);
        req.end();
    });
}

async function runOne(pick: ModelPick, opts: SaambhaRunOptions, mcpUrl?: string): Promise<string> {
    const body: Record<string, unknown> = {
        text: opts.prompt,
        speak: "none",
        typed: true,
        interrupt_speech: false,
        ui: false,
        history: false,
        raw: true,
        system_prompt: opts.systemPrompt,
        harness: pick.harness,
        model: pick.model,
        max_turns: opts.maxTurns,
        tools: [],
    };
    if (mcpUrl && opts.mcpName) {
        body.mcp_servers = { [opts.mcpName]: { url: mcpUrl } };
    }
    const res = await postCommand(body, opts.signal);
    return res.text;
}

// Runs with primary harness/model, falling back to secondary and tertiary if earlier picks fail before a terminal tool finishes.
export async function runWithSaambha(pair: ModelPair, opts: SaambhaRunOptions): Promise<string> {
    const mcp = opts.tools?.length ? await startMcpServer(opts.mcpName || "tools", opts.tools) : null;
    const chain: ModelPick[] = [];
    for (const pick of [pair.primary, pair.secondary, pair.tertiary]) {
        if (!pick?.harness || !pick?.model) continue;
        if (chain.some((p) => p.harness === pick.harness && p.model === pick.model)) continue;
        chain.push(pick);
    }
    try {
        for (let i = 0; i < chain.length; i++) {
            try {
                return await runOne(chain[i], opts, mcp?.url);
            } catch (err: any) {
                if (opts.hasFinished?.() || opts.signal?.aborted) return "";
                const next = chain[i + 1];
                if (!next) throw err;
                opts.onFallback?.(chain[i], next, err);
            }
        }
        throw new Error("No model configured");
    } finally {
        await mcp?.close();
    }
}
