import * as store from './store';
import * as settings from '../accountSettings';
import { DEFAULT_MODELS, ModelPair } from '../models';
import { runWithSaambha } from '../saambha';

// Per-account notes: what the owner wants, written by Claude from their decisions in the
// review queue (posted, rejected, rewritten, followed, dismissed, and modified versions asked
// for again and again). Runs and image edits follow them; the owner can edit them in Settings.
// Rewritten once NOTES_EVERY new decisions have piled up, or when the owner asks.

export const NOTES_EVERY = 10;
const CHECK_MS = 10 * 60 * 1000, RETRY_MS = 60 * 60 * 1000;

export const notesState: Record<string, { running: boolean; message: string; at: number }> = {};

const SYSTEM = `You keep the notes that an Instagram meme page's helpers follow: what the page owner wants, learned only from the owner's decisions in the review queue.
You get the current notes and the decisions: what was posted (with the caption the helper suggested, if the owner rewrote it), items rejected, comments approved (with the draft, if rewritten) and rejected, accounts followed and dismissed, and every modified version the owner asked for.
Rewrite the notes. Rules:
- Short bullet points under these headings, leaving out empty ones: Posts, Captions, Modified versions, Comments, Follows.
- Each bullet is a concrete preference a helper can act on ("rejects memes that are mostly text", "posts with an empty caption"), never a list of single decisions.
- Only write what several decisions show, or what the owner said in an edit instruction. Mark thin evidence "(maybe)". Drop bullets the decisions now contradict.
- Several modified versions asked for on one picture mean the earlier ones missed: say what kept missing and what the owner asked for instead.
- If the owner edited the notes by hand, their lines take priority: keep them unless later decisions clearly contradict them.
- At most 2,000 characters. Reply with the notes only: no preamble, no closing remarks.`;

async function writeWithSaambha(prompt: string, models: ModelPair = DEFAULT_MODELS.notes): Promise<string> {
    return await runWithSaambha(models, {
        prompt,
        systemPrompt: SYSTEM,
        maxTurns: 1,
    });
}
// An object, so tests can stub it.
export const writer = { run: writeWithSaambha };

export async function refreshNotes(username: string) {
    notesState[username] = { running: true, message: 'Updating the notes…', at: Date.now() };
    try {
        const current = store.notes(username);
        const acct = await settings.getSettings(username).catch(() => ({ persona: '', models: DEFAULT_MODELS }));
        const persona = acct.persona;
        const prompt = `Account: @${username}\nPersona, written by the owner: ${persona.trim() || '(none)'}\n\n` +
            `Current notes${current.by === 'user' ? ' (last edited by the owner by hand)' : ''}:\n${current.text || '(none yet)'}\n\n` +
            `The owner's decisions, newest first:\n${JSON.stringify(store.history(username, 50))}`;
        const text = (await writer.run(prompt, acct.models.notes)).trim();
        if (!text) throw new Error('Claude wrote nothing');
        const saved = store.saveNotes(username, text.slice(0, store.NOTES_MAX), 'claude');
        delete notesState[username];
        return saved;
    } catch (e: any) {
        notesState[username] = { running: false, message: `Couldn't update the notes: ${e.message}`, at: Date.now() };
        throw e;
    }
}

// Starts a rewrite in the background.
export function startRefresh(username: string) {
    if (notesState[username]?.running) throw new Error('Claude is already updating the notes');
    refreshNotes(username).catch(() => {});
    return notesState[username];
}

// Rewrites the notes of accounts with NOTES_EVERY or more new decisions; after a failure, waits an hour.
export function checkNotes(usernames = store.accounts()) {
    const started: string[] = [];
    for (const username of usernames) {
        const state = notesState[username];
        if (state && (state.running || Date.now() - state.at < RETRY_MS)) continue;
        if (store.decisionsSince(username, store.notes(username).updatedAt) < NOTES_EVERY) continue;
        startRefresh(username); started.push(username);
    }
    return started;
}

export const startNotes = () => setInterval(() => {
    try { for (const u of checkNotes()) console.log(`[notes] ${u}: updating notes from new decisions`); }
    catch (e: any) { console.error(`[notes] couldn't check: ${e.message}`); }
}, CHECK_MS);
