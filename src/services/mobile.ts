import { Thread, Comment, Suggestion } from './review/store';

// Count decisions, not work already approved or waiting for the agent to execute.
export function summarizeAccount(username: string, status: string, threads: Thread[], comments: Comment[], suggestions: Suggestion[], queuedKeys: string[]) {
    const waiting = (x: { status?: string }) => x.status === 'pending' || x.status === 'uncertain';
    const posts = threads.filter(waiting).length;
    const replies = comments.filter(waiting).length;
    const follows = suggestions.filter(s => (!s.status || s.status === 'pending') && !queuedKeys.includes('follow:' + s.username)).length;
    const needsHuman = status === 'NEEDS_HUMAN';
    return { username, status, posts, comments: replies, follows, needsHuman, total: posts + replies + follows + Number(needsHuman) };
}
