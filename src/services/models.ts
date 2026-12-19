// Which model a Claude Agent SDK run uses. A plain name ("opus", "sonnet", "haiku") runs on
// Claude through the machine's Claude Code login. "ollama:<model>" (e.g. "ollama:glm-5.4:cloud")
// runs on the local Ollama server instead, through its Anthropic-compatible API; for a
// pictures job, pick a model whose `ollama show` lists vision.

export const isOllama = (name: string) => name.startsWith('ollama:');

export function modelOptions(name: string): { model: string; env?: Record<string, string | undefined> } {
    if (!isOllama(name)) return { model: name };
    const model = name.slice('ollama:'.length);
    const env: Record<string, string | undefined> = {
        ...process.env,
        ANTHROPIC_BASE_URL: process.env.OLLAMA_URL || 'http://localhost:11434',
        ANTHROPIC_AUTH_TOKEN: 'ollama',
        // Claude Code's own background calls go to the same model, not to a Claude one.
        ANTHROPIC_SMALL_FAST_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    delete env.ANTHROPIC_API_KEY;
    return { model, env };
}
