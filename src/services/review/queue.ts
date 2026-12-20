import { randomUUID } from 'crypto';
import { AgentStatus, IAgent } from '../../types/logic';
import { isManual } from '../agent';

// One job queue per account. Everything that drives the account's browser (runs, posts,
// comments, follows) waits its turn here and starts once the account is idle, one at a time.
// The queue lives in memory: stopping the account, or the server, drops what hasn't started.

export interface Job { id: string; key: string; label: string; state: 'queued' | 'running'; queuedAt: string }
interface Entry extends Job { run: () => Promise<unknown>; cancel: () => void }

const queues: Record<string, Entry[]> = {};
const view = ({ run, cancel, ...job }: Entry): Job => job;

export const jobs = (username: string): Job[] => (queues[username] || []).map(view);

// Throws when nothing queued for this account could ever start.
export function checkCanQueue(agents: Record<string, IAgent>, username: string) {
    const agent = agents[username];
    if (!agent) throw new Error('Start this account first');
    if (agent.status === AgentStatus.ERROR) throw new Error('Restart this account first');
}

// key identifies the work (e.g. run:content, follow:someone), so the same thing isn't queued twice.
// cancel undoes whatever was marked when the job was queued, if it is taken out before it starts.
export function enqueue(agents: Record<string, IAgent>, username: string,
    job: { key: string; label: string; run: () => Promise<unknown>; cancel?: () => void }) {
    checkCanQueue(agents, username);
    const queue = queues[username] ||= [];
    if (queue.some(j => j.key === job.key)) throw new Error(`${job.label} is already in the queue`);
    const entry: Entry = { id: randomUUID(), state: 'queued', queuedAt: new Date().toISOString(), cancel: () => {}, ...job };
    queue.push(entry);
    pump(agents, username);
    return view(entry);
}

// Starts the next job if the account is idle, not in manual mode, and nothing is running.
export function pump(agents: Record<string, IAgent>, username: string) {
    const queue = queues[username], job = queue?.[0];
    if (!job || job.state === 'running' || isManual(username) || agents[username]?.status !== AgentStatus.IDLE) return;
    job.state = 'running';
    void (async () => {
        try { await job.run(); }
        catch (e: any) { console.error(`[queue] ${username}: ${job.label} failed: ${e?.message || e}`); }
        finally {
            queues[username] = (queues[username] || []).filter(j => j !== job);
            pump(agents, username);
        }
    })();
}

// Takes a job that hasn't started out of the queue.
export function cancel(username: string, id: string) {
    const job = (queues[username] || []).find(j => j.id === id);
    if (!job) throw Object.assign(new Error('That job is no longer in the queue'), { code: 'ENOENT' });
    if (job.state === 'running') throw new Error(`${job.label} has already started; Stop the account to end it`);
    queues[username] = queues[username].filter(j => j !== job);
    job.cancel();
    return view(job);
}
export function cancelKey(username: string, key: string) {
    const job = (queues[username] || []).find(j => j.key === key && j.state === 'queued');
    if (job) cancel(username, job.id);
}
// Drops every job that hasn't started (the account is stopping). A running job ends on its own.
export function cancelAll(username: string) {
    for (const job of (queues[username] || []).filter(j => j.state === 'queued')) cancel(username, job.id);
}

// Accounts become idle on their own (after starting, or after a security check), so look again regularly.
export const startQueue = (agents: Record<string, IAgent>) =>
    setInterval(() => { for (const username of Object.keys(queues)) pump(agents, username); }, 2000);
