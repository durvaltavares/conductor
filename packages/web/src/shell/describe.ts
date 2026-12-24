/**
 * Turning the event log into English.  TRACK B.
 *
 * The Fleet card rows and the Project lane tails both have to answer one
 * question — *what is this agent literally doing right now* — from nothing but
 * the event stream. That derivation lives here once so the two screens can
 * never drift apart, and so neither of them has to guess.
 *
 * Everything is defensive. `ToolStartPayload.input` is typed `unknown` on
 * purpose (its shape varies per tool, and a future tool will have a shape we
 * have never seen); a card must degrade to a plainer sentence, never throw.
 */

import { HANDOFF_HELD_NOTE, RETRY_CARD_FROM, isModelWaitNote, providerBudgetLabel } from '@conductor/shared';
import { providerLabel, tokenWords } from '../lib/providers.js';
import type {
  Agent,
  Alert,
  Event,
  FileEditPayload,
  Job,
  PendingRequest,
  TodoPayload,
} from '@conductor/shared';

// ── picking the record a screen should show ──────────────────────────────────

/**
 * How many things in this project need you: requests waiting on an answer, and alerts
 * nobody has dismissed. The projects list marks a row by this rather than by the agents'
 * status rollup, which reads status fields that may not have been moved yet — a row
 * must be amber whenever the queue holds something for its project. (It was the rail's
 * rule; the rail is gone, Amendment 43.)
 */
export function projectNeeds(
  projectId: string,
  pending: Pick<PendingRequest, 'projectId'>[],
  alerts: Pick<Alert, 'projectId'>[],
): number {
  return (
    pending.filter((q) => q.projectId === projectId).length +
    alerts.filter((a) => a.projectId === projectId).length
  );
}

/**
 * The job a project's card and header should describe.
 *
 * A project can hold several jobs; the one worth showing is the live one.
 * Unfinished beats finished, then newest wins.
 */
export function primaryJob(jobs: readonly Job[]): Job | null {
  if (jobs.length === 0) return null;
  const score = (j: Job) => (j.endedAt === null ? 1 : 0);
  return jobs.reduce((best, j) => {
    const d = score(j) - score(best);
    if (d !== 0) return d > 0 ? j : best;
    return Date.parse(j.createdAt) > Date.parse(best.createdAt) ? j : best;
  });
}

/** Resolve `dependsOn` agent ids to readable role names. */
export function dependencyNames(agent: Agent, all: readonly Agent[], labels?: ReadonlyMap<string, string>): string[] {
  return agent.dependsOn.map((id) => {
    const dep = all.find((a) => a.id === id);
    return labels?.get(id) ?? dep?.name ?? dep?.role ?? id;
  });
}

/**
 * The status to PAINT an agent with.
 *
 * Identical to `agent.status` except that a live request forces `blocked`, so a
 * dot, tag or stripe can never be teal while a human is waiting to answer it.
 * One colour, one job — and the colour follows the request, not the projection.
 */
export function shownStatus(
  agent: Agent,
  pending: readonly PendingRequest[],
): Agent['status'] {
  return pending.some((p) => p.agentId === agent.id) ? 'blocked' : agent.status;
}

// ── defensive readers for `unknown` tool input ──────────────────────────────

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
}

/** First string-valued key that is present, else null. */
export function pickString(input: unknown, ...keys: string[]): string | null {
  const rec = asRecord(input);
  if (!rec) return null;
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

/**
 * A one-line description, split so the interesting half can be emphasised.
 * `head` is the verb or tool ("Edit", "wants to run"); `subject` is the target.
 */
export interface Action {
  head: string;
  subject: string;
  /** Which status colour this line should read as, if any. */
  tone: 'live' | 'need' | 'fail' | 'done' | 'queue' | 'idle';
}

/** `Edit src/auth/token.ts` → head `Edit`, subject `src/auth/token.ts`. */
function splitLabel(label: string): { head: string; subject: string } {
  const i = label.indexOf(' ');
  if (i < 0) return { head: label, subject: '' };
  return { head: label.slice(0, i), subject: label.slice(i + 1) };
}

/** What a human is being asked for. */
export function describeRequest(p: PendingRequest): Action {
  if (p.kind === 'question') {
    const q = p.questions?.[0]?.question;
    return { head: 'asks', subject: q ?? 'a question', tone: 'need' };
  }
  const cmd = pickString(p.input, 'command');
  if (cmd) return { head: 'wants to run', subject: cmd, tone: 'need' };
  const path = pickString(p.input, 'file_path', 'path', 'url');
  return {
    head: 'wants to',
    subject: path ? `${p.toolName} ${path}` : p.toolName,
    tone: 'need',
  };
}

/** The last event of a given kind, or null. */
function lastOf<K extends Event['payload']['kind']>(
  events: readonly Event[],
  kind: K,
): Extract<Event['payload'], { kind: K }> | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const p = events[i]?.payload;
    if (p && p.kind === kind) return p as Extract<Event['payload'], { kind: K }>;
  }
  return null;
}

/** Tool ids that have reported an end. Anything else is still in flight. */
function finishedToolIds(events: readonly Event[]): Set<string> {
  const done = new Set<string>();
  for (const e of events) {
    if (e.payload.kind === 'tool_end') done.add(e.payload.toolUseId);
  }
  return done;
}

/**
 * What this agent is doing, right now, in one line.
 *
 * Priority: a human is blocking it > it is waiting on something > the tool it
 * is mid-way through > the last thing it said.
 *
 * The pending request is checked BEFORE `agent.status`, deliberately. A request
 * in the queue is the ground truth that a human is needed; the agent's status
 * field is a projection that may not have been transitioned yet (the
 * permission-requests fixture has exactly that shape — a live request against an
 * agent still marked `working`). Trusting the request means the amber never lags
 * behind the thing it is reporting.
 */
export function currentAction(
  agent: Agent,
  events: readonly Event[],
  pending: readonly PendingRequest[],
  dependencyNames: readonly string[] = [],
  now = Date.now(),
): Action {
  const mine = pending.find((p) => p.agentId === agent.id);
  if (mine) return describeRequest(mine);

  if (agent.status === 'blocked') {
    const req = lastOf(events, 'request');
    const { head, subject } = splitLabel(req?.label ?? 'needs a decision');
    return { head, subject, tone: 'need' };
  }

  if (agent.status === 'queued') {
    // Waiting to be tried again because the model couldn't be reached (Amendment 123).
    const again = reconnectingNow(events);
    if (again) {
      return {
        head: 'reconnecting',
        subject: reconnectTail(again, now),
        // Amber from the first retry, when Needs You has the card too (Amendment 140; it was the second).
        tone: again.attempt >= RETRY_CARD_FROM ? 'need' : 'queue',
      };
    }
    if (dependencyNames.length > 0) {
      return {
        head: 'waiting on',
        subject: dependencyNames.join(' · '),
        tone: 'queue',
      };
    }
    return { head: 'waiting', subject: 'for a slot', tone: 'queue' };
  }

  if (agent.status === 'failed') {
    // Why, as Needs You says it. No head: every row that shows this line already starts
    // with the role, and the sentence is written to follow it.
    const st = lastOf(events, 'status');
    return { head: '', subject: failureSentence(st?.error, agent), tone: 'fail' };
  }

  // Done, and held for not handing off (Amendment 104): the line says so, in amber, as Needs You does.
  if (agent.status === 'done') {
    const last = lastOf(events, 'status');
    if (last?.status === 'done' && last.error === HANDOFF_HELD_NOTE) {
      return { head: 'stopped', subject: 'without handing off', tone: 'need' };
    }
  }

  if (agent.status === 'paused') {
    // Waiting for the model to come back (Amendment 192): it carries on by itself.
    const wait = waitingForModel(events);
    if (wait) return { head: 'waiting for the model', subject: `${providerLabel(wait.provider)} — it carries on by itself`, tone: 'need' };
    const tokens = agent.inputTokens + agent.outputTokens;
    return {
      head: 'paused',
      subject: tokens > 0 ? `context preserved — resumable` : 'resumable',
      tone: 'idle',
    };
  }

  // Still trying to reach the model: say so, instead of a bare "working" (F10).
  const retry = agent.status === 'working' ? retryingNow(events) : null;
  if (retry) return { head: retryHead(retry.payload), subject: retryTail(retry, now), tone: retryTone(retry.payload) };

  // working / done — prefer a tool still in flight, then the newest tool, then prose.
  const finished = finishedToolIds(events);
  let newestStart: { label: string; open: boolean } | null = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const p = events[i]?.payload;
    if (p?.kind === 'tool_start') {
      newestStart = { label: p.label, open: !finished.has(p.toolUseId) };
      break;
    }
    // Prose after the last tool call means it has moved on to talking.
    if (p?.kind === 'text') break;
  }

  if (newestStart) {
    const { head, subject } = splitLabel(newestStart.label);
    return { head, subject, tone: agent.status === 'done' ? 'done' : 'live' };
  }

  const text = lastOf(events, 'text');
  if (text) {
    return {
      head: '',
      subject: firstLine(text.text),
      tone: agent.status === 'done' ? 'done' : 'live',
    };
  }

  return agent.status === 'done'
    ? { head: 'finished', subject: '', tone: 'done' }
    : { head: 'starting', subject: '', tone: 'live' };
}

export function firstLine(text: string, max = 130): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// ── failures and outages, in sentences (F10, F13) ───────────────────────────
//
// The Agent header and the Needs You card say the same thing about the same failure,
// because both come from here.

/** Each follows the agent's role: "Builder filled its context window". */
const FAILURES: Record<string, string> = {
  blocking_limit: 'filled its context window',
  prompt_too_long: 'sent a prompt too long for the model',
  rapid_refill_breaker: 'kept refilling its context, so the SDK stopped it',
  image_error: "sent an image the model couldn't read",
  model_error: 'got an error from the model',
  api_error: "couldn't get an answer from the model API",
  malformed_tool_use_exhausted: "kept making tool calls the SDK couldn't read",
  structured_output_retry_exhausted: "couldn't produce the output it was asked for",
  max_turns: 'ran out of turns',
  stop_hook_prevented: 'was stopped by a hook',
  hook_stopped: 'was stopped by a hook',
  tool_deferred_unavailable: 'was waiting on a tool that is no longer there',
  turn_setup_failed: "couldn't start its turn",
  aborted_streaming: 'was cut off mid-reply',
  iteration_error: 'lost the SDK mid-run',
  launch_failed: "couldn't be launched",
  resume_failed: 'had no session to resume',
  folder_gone: 'lost its folder: it was deleted',
};

/**
 * Why an agent stopped, as the rest of a sentence that starts with its role. A reason
 * with no sentence yet is shown as itself, so it is never hidden behind a guess.
 */
export function failureSentence(reason: string | undefined, agent?: Pick<Agent, 'autonomy' | 'spentToday'>): string {
  // Paused by the ceiling before Amendment 180. A budget only warns now, so nothing refuses a
  // continue and none needs a raise first. The budget is per day (Amendment 129): "daily" says
  // the figure is what it may spend in a day.
  if (reason === 'budget_exhausted') {
    const cap = agent?.autonomy.budgetUsd;
    const capTokens = agent?.autonomy.budgetTokens ?? null;
    const which = cap ? `its ${usd(cap)} daily budget` : capTokens ? `its ${tokenWords(capTokens)}-token daily budget` : 'its budget';
    return `was paused by ${which}, which only warns now — continue carries on`;
  }
  if (reason === 'job_budget_reached') return "was held for its job's daily budget, which only warns now — continue carries on";
  if (!reason || reason === 'error') return 'ended with an error — see the transcript';
  return FAILURES[reason] ?? `${reason} — see the transcript`;
}

function usd(n: number): string {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

/**
 * What an over-budget alert says after its subject (Amendment 124): past the budget, and
 * that it is only a warning: nothing stops, however far past it is (Amendment 180).
 */
export function overBudgetSentence(alert: Pick<Alert, 'budget' | 'unit'>): string {
  const budget = alert.budget ?? 0;
  const said = alert.unit === 'tokens' ? `${tokenWords(budget)}-token` : usd(budget);
  return `is over its ${said} daily budget — a warning only`;
}

type Retry = Extract<Event['payload'], { kind: 'api_retry' }>;

/**
 * The retry the agent is still inside: an `api_retry` with nothing from the model after
 * it. Any reply, tool call or change of status ends it.
 */
export function retryingNow(events: readonly Event[]): { payload: Retry; ts: string } | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (!e) continue;
    const p = e.payload;
    if (p.kind === 'api_retry') return { payload: p, ts: e.ts };
    if (p.kind === 'text' || p.kind === 'tool_start' || p.kind === 'tool_end' || p.kind === 'status') {
      return null;
    }
  }
  return null;
}

/** What is wrong with the model API, by cause. */
export function retryHead(p: Pick<Retry, 'cause' | 'httpStatus'>): string {
  switch (p.cause) {
    case 'unreachable':
      return "can't reach the model API";
    case 'auth':
      return 'the model API refused the login';
    case 'throttled':
      return 'the model API is busy';
    case 'server':
      return p.httpStatus ? `the model API answered ${p.httpStatus}` : 'the model API is failing';
  }
}

/** "retry 3/10 in 12s", counted down from when the retry was announced. */
export function retryTail(r: { payload: Pick<Retry, 'attempt' | 'maxRetries' | 'delayMs'>; ts: string }, now: number): string {
  const { attempt, maxRetries, delayMs } = r.payload;
  const of = maxRetries > 0 ? `${attempt}/${maxRetries}` : String(attempt);
  const left = Math.ceil((Date.parse(r.ts) + delayMs - now) / 1000);
  return Number.isFinite(left) && left > 0 ? `retry ${of} in ${left}s` : `retry ${of} now`;
}

/**
 * Amber only for what a person has to fix, and not for one blip (§5.1). The daemon's
 * alert adds a 20 s rule this line doesn't need: it is redrawn by the next retry.
 */
function retryTone(p: Pick<Retry, 'cause' | 'attempt'>): Action['tone'] {
  return (p.cause === 'unreachable' || p.cause === 'auth') && p.attempt >= 2 ? 'need' : 'live';
}

/** What to check, for an outage's card. */
export function retryHint(cause: string, gaveUp: boolean): string {
  switch (cause) {
    case 'unreachable':
      return 'no answer at all — is the VPN up, or the network?';
    case 'auth':
      return 'check the login, the API key or the account';
    case 'throttled':
      return gaveUp ? 'it stayed busy — try again in a few minutes' : 'it is busy; the SDK is waiting it out';
    default:
      return gaveUp ? 'it kept failing — try again in a few minutes' : 'the SDK is retrying';
  }
}

// ── waiting to be tried again (Amendment 123) ───────────────────────────────

/** An agent waiting for its next try: which, of how many, and when (epoch ms). */
export interface Reconnect {
  cause: Retry['cause'];
  attempt: number;
  of: number;
  at: number;
}

/**
 * The wait an agent is in: its last status event is `queued` and carries the retry the daemon
 * scheduled. Any later status (working, paused, failed…) ends it, as the daemon's own wait
 * ends. The daemon's wait is in memory, so a restart is the one way this can read stale, and
 * the agent is resumed at once then.
 */
export function reconnectingNow(events: readonly Event[]): Reconnect | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (!e) continue;
    const p = e.payload;
    if (p.kind !== 'status') continue;
    if (p.status !== 'queued' || !p.retry) return null;
    return { cause: p.retry.cause, attempt: p.retry.attempt, of: p.retry.of, at: Date.parse(e.ts) + p.retry.delayMs };
  }
  return null;
}

/** "30 s", "4 min 12 s": the time left, counted down; '' when it has come. */
export function leftIn(ms: number): string {
  const s = Math.ceil(ms / 1000);
  if (!Number.isFinite(s) || s <= 0) return '';
  if (s <= 60) return `${s} s`;
  const min = Math.floor(s / 60);
  return s % 60 === 0 ? `${min} min` : `${min} min ${s % 60} s`;
}

/** "in 30 s (3 of 5)", or "now (3 of 5)" once its time has come and it waits for a slot. */
export function reconnectTail(r: Reconnect, now: number): string {
  const left = leftIn(r.at - now);
  return `${left === '' ? 'now' : `in ${left}`} (${r.attempt} of ${r.of})`;
}

/** The whole line, for the Agent screen and the Needs You card: "Reconnecting in 30 s (3 of 5)". */
export function reconnectLine(r: Reconnect, now: number): string {
  return `Reconnecting ${reconnectTail(r, now)}`;
}

// ── waiting for the model to come back (Amendment 192) ──────────────────────

/** What an agent waits for, when its last status event is the pause of a model outage. */
export function waitingForModel(events: readonly Event[]): { provider: string; cause: Retry['cause'] } | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const p = events[i]?.payload;
    if (p?.kind !== 'status') continue;
    return p.status === 'paused' && p.outage && isModelWaitNote(p.error) ? { provider: p.outage.provider, cause: p.outage.cause } : null;
  }
  return null;
}

/** A provider's outage card, as opposed to the SDK's own retries: it counts who waits. */
export function isOutage(alert: Pick<Alert, 'kind' | 'waiting'>): boolean {
  return alert.kind === 'connection' && alert.waiting !== undefined;
}

/** "14:02", for a line that doesn't tick. */
function timeOfDay(iso: string | undefined): string {
  const d = iso === undefined ? new Date(NaN) : new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * The outage card's line: "can't reach the model since 14:02 — 6 agents waiting, next check
 * 14:47". "checking now" while a check runs; the usage limit's reset when the API said one.
 */
export function outageLine(alert: Pick<Alert, 'cause' | 'since' | 'waiting' | 'nextCheckAt' | 'limitResetsAt'>): string {
  const n = alert.waiting ?? 0;
  const who = `${n} agent${n === 1 ? '' : 's'} waiting`;
  const next = alert.nextCheckAt !== undefined ? `next check ${timeOfDay(alert.nextCheckAt)}` : 'checking now';
  const limit = alert.limitResetsAt !== undefined ? `, the limit resets at ${timeOfDay(alert.limitResetsAt)}` : '';
  return `${outageWhy(alert.cause)} since ${timeOfDay(alert.since)} — ${who}, ${next}${limit}`;
}

function outageWhy(cause: string): string {
  switch (cause) {
    case 'throttled':
      return 'the model is busy';
    case 'server':
      return 'the model is failing';
    default:
      return "can't reach the model";
  }
}

/** One line for an alert card: what happened, with the role filled in. */
export function alertTitle(alert: Alert, agents: readonly Agent[], labels?: ReadonlyMap<string, string>): { head: string; subject: string } {
  const label = (a: Agent) => labels?.get(a.id) ?? a.name ?? a.role;
  const who = alert.agentIds.map((id) => {
    const agent = agents.find((a) => a.id === id);
    return agent ? label(agent) : id;
  });
  switch (alert.kind) {
    case 'release_approval':
      return { head: who[0] || 'Agent', subject: 'requests a scoped release command' };
    case 'deploy_unaccounted':
      return { head: who[0] || 'Agent', subject: 'has a deployment whose outcome is unknown' };
    case 'turn_manual':
    case 'turn_unresolved':
    case 'turn_complete':
      return { head: who[0] || 'Agent', subject: '' };
    case 'connection': {
      // A provider's outage (Amendment 192): its line, then who waits.
      if (isOutage(alert)) return { head: outageLine(alert), subject: who.join(' · ') };
      const head = retryHead({ cause: alert.cause as Retry['cause'], httpStatus: null });
      const count = alert.gaveUp
        ? `gave up after ${alert.attempt ?? '?'} attempts`
        : `retry ${alert.attempt ?? '?'}${alert.maxRetries ? `/${alert.maxRetries}` : ''}`;
      return { head, subject: `${count} · ${who.join(' · ')}` };
    }
    case 'reconnecting':
      // The card counts down from `retryAt`; this is the line without a clock, for a notification.
      return {
        head: retryHead({ cause: alert.cause as Retry['cause'], httpStatus: null }),
        subject: `retry ${alert.attempt ?? '?'} of ${alert.maxRetries ?? '?'} · ${who.join(' · ')}`,
      };
    case 'server_down':
      return { head: `dev server :${alert.port ?? '?'}`, subject: 'stopped answering' };
    case 'daily_budget':
      return { head: "today's spend", subject: 'reached the daily budget' };
    case 'monthly_budget':
      // A project's carries its name on the card's tag (Amendment 182); an engine's or a route's
      // says which (Amendment 188).
      if (alert.provider !== undefined) return { head: providerBudgetLabel(alert.provider), subject: 'reached its monthly budget' };
      return alert.projectId === null
        ? { head: "this month's spend", subject: 'reached the monthly budget' }
        : { head: "this project's month", subject: 'reached its monthly budget' };
    case 'note_due':
      return { head: 'a note', subject: alert.late ? `is late (due ${alert.due ?? '?'})` : 'is due today' };
    case 'blocked_dep': {
      const blocker = agents.find((a) => a.id === alert.blockedBy);
      const by = blocker ? label(blocker) : 'an agent';
      return {
        head: who[0] ?? 'an agent',
        subject: `is waiting on ${by}, which ${alert.cause === 'stopped' ? 'was stopped' : 'failed'}`,
      };
    }
    case 'handoff_held':
      // Done, and the agents after it are waiting for it to say it is ready (Amendment 104).
      return { head: who[0] ?? 'an agent', subject: 'stopped without handing off, so the agents after it have not started' };
    case 'action_ready':
      return { head: who[0] || 'an agent', subject: `is idle and #${alert.actionNumber ?? '?'} ${alert.actionName ?? 'an Action'} is ready. Start it?` };
    case 'action_stalled':
      // Done with one of its Actions still Active (Amendment 230): its group waits behind it.
      return {
        head: who[0] ?? 'an agent',
        subject: `has a stalled Action: its session ended with #${alert.actionNumber ?? '?'} ${alert.actionName ?? 'an Action'} still active`,
      };
    case 'action_blocked':
      // It said it cannot finish this one without you, put it on hold and went on (Amendment 231).
      return { head: who[0] ?? 'an agent', subject: `is blocked on #${alert.actionNumber ?? '?'} ${alert.actionName ?? 'an Action'} and needs you` };
    case 'budget_over': {
      if (alert.cause !== 'job_budget_over') return { head: who[0] ?? 'an agent', subject: overBudgetSentence(alert) };
      // A job's: named by the agents in it, since it has no name of its own on the wire.
      const roles = agents.filter((a) => a.jobId === alert.jobId).map(label);
      return { head: roles.length > 0 ? `the ${roles.join(' · ')} job` : 'a job', subject: overBudgetSentence(alert) };
    }
    case 'budget':
    case 'failed':
      return { head: who[0] ?? 'an agent', subject: failureSentence(alert.cause, agents.find((a) => a.id === alert.agentIds[0])) };
    case 'finished':
      // A worktree job finished ahead of the target (Amendment 144): the card asks. A when-done
      // step that stopped before the merge says which (Amendment 219).
      if (alert.cause.startsWith('stopped at ')) {
        return { head: alert.branch ?? 'a branch', subject: `${alert.cause} when done: merge into ${alert.into ?? 'main'}?` };
      }
      return { head: 'Finished: merge into', subject: `${alert.into ?? 'main'}?` };
    case 'merged':
      // A stop after the merge (push or clean up), and an all-success run (Amendment 219).
      if (alert.cause.startsWith('stopped at ')) {
        return { head: alert.branch ?? 'a branch', subject: `was merged into ${alert.into ?? 'main'}, then ${alert.cause} when done` };
      }
      if (alert.cause === 'when done') {
        return { head: alert.branch ?? 'a branch', subject: `did its when-done steps: ${(alert.steps ?? []).join(' · ')}` };
      }
      return {
        head: alert.branch ?? 'a branch',
        subject: alert.cleaned
          ? `was merged into ${alert.into ?? 'main'} and cleaned up`
          : `was merged into ${alert.into ?? 'main'}, and not cleaned up`,
      };
    case 'folder_gone':
      // A done agent's message was refused (Amendment 199); the composer kept it.
      return { head: who[0] ?? 'an agent', subject: "lost its folder: your message wasn't sent, and is still in its box" };
  }
}

/** A word or two for where there is no room for the sentence: the top bar. */
export function alertWord(alert: Pick<Alert, 'kind' | 'cause' | 'gaveUp' | 'late' | 'waiting' | 'provider'>): string {
  switch (alert.kind) {
    case 'release_approval':
      return 'review release plan';
    case 'deploy_unaccounted':
      return 'deployment not accounted for';
    case 'turn_manual':
      return 'waiting for a user action';
    case 'turn_unresolved':
      return 'outcome unresolved';
    case 'turn_complete':
      return 'complete';
    case 'failed':
      return 'failed';
    case 'budget':
      return 'paused by its budget';
    case 'budget_over':
      return alert.cause === 'job_budget_over' ? 'job over its daily budget' : 'over its daily budget';
    case 'server_down':
      return 'server down';
    case 'daily_budget':
      return 'over daily budget';
    case 'monthly_budget':
      return 'over monthly budget';
    case 'note_due':
      return alert.late ? 'note late' : 'note due';
    case 'blocked_dep':
      return alert.cause === 'stopped' ? 'waiting on a stopped agent' : 'waiting on a failed agent';
    case 'handoff_held':
      return 'stopped without handing off';
    case 'action_ready':
      return 'Action ready';
    case 'action_stalled':
      return 'stalled: session ended';
    case 'action_blocked':
      return 'Action blocked';
    case 'connection':
      if (isOutage(alert)) return `${providerLabel(alert.provider)} down`;
      if (alert.gaveUp) return 'model API gave up';
      return alert.cause === 'auth' ? 'model API login' : 'no model API';
    case 'reconnecting':
      return 'reconnecting';
    case 'finished':
      return alert.cause.startsWith('stopped at ') ? `${alert.cause}: merge?` : 'finished: merge?';
    case 'merged':
      if (alert.cause.startsWith('stopped at ')) return `merged, ${alert.cause}`;
      return alert.cause === 'when done' ? 'when-done steps done' : 'merged';
    case 'folder_gone':
      return 'folder gone';
  }
}

// ── lane tail ───────────────────────────────────────────────────────────────

export interface TailLine {
  key: string;
  text: string;
  /** `tool` = a call, `result` = its outcome, `text` = prose. */
  kind: 'tool' | 'result' | 'text';
  ok?: boolean;
}

/**
 * The last few lines of an agent's stream — enough to know it is on track
 * without reading everything.
 */
export function tailLines(events: readonly Event[], limit = 4): TailLine[] {
  const out: TailLine[] = [];
  for (const e of events) {
    const p = e.payload;
    if (p.kind === 'tool_start') {
      out.push({ key: `s${e.seq}`, kind: 'tool', text: p.label });
    } else if (p.kind === 'tool_end') {
      if (p.summary) {
        out.push({ key: `s${e.seq}`, kind: 'result', text: p.summary, ok: p.ok });
      }
    } else if (p.kind === 'text') {
      out.push({ key: `s${e.seq}`, kind: 'text', text: firstLine(p.text, 90) });
    }
  }
  return out.slice(-limit);
}

// ── aggregates for the inspector ────────────────────────────────────────────

export interface TouchedFile {
  path: string;
  added: number;
  removed: number;
  created: boolean;
}

/**
 * Which `file_edit` source to believe, per path.  Amendment 8.
 *
 * Two channels report every write and they know different things: Track A's
 * PostToolUse knows the author but estimates the line counts, Track C's watcher
 * has `git diff --numstat` counts but no author. `diffstat()` resolves that per
 * path inside @conductor/shared; anything of ours that walks `file_edit` payloads
 * itself has to resolve it the same way or it double-counts every change — a
 * wrong number nobody questions, because it looks plausible.
 *
 * Authoritative wins where it exists. Absent `source` counts as authoritative,
 * so the fixtures and every pre-amendment event keep their meaning. The `'tool'`
 * estimate is the fallback for paths a watcher will never see: `in_place` jobs,
 * and worktrees past the watcher cap.
 */
export function countingSource(events: readonly Event[]): Map<string, 'watcher' | 'tool'> {
  const winner = new Map<string, 'watcher' | 'tool'>();
  for (const e of events) {
    const p = e.payload;
    if (p.kind !== 'file_edit') continue;
    if (p.source === 'tool') {
      if (!winner.has(p.path)) winner.set(p.path, 'tool');
    } else {
      winner.set(p.path, 'watcher');
    }
  }
  return winner;
}

/** True when this payload is the one that counts for its path. */
export function counts(
  p: FileEditPayload,
  winner: Map<string, 'watcher' | 'tool'>,
): boolean {
  return (p.source === 'tool' ? 'tool' : 'watcher') === winner.get(p.path);
}

export function filesTouched(events: readonly Event[]): TouchedFile[] {
  const winner = countingSource(events);
  const byPath = new Map<string, TouchedFile>();
  for (const e of events) {
    const p = e.payload;
    if (p.kind !== 'file_edit') continue;
    const prev = byPath.get(p.path);
    // A path always appears, even if only the losing source reported a count —
    // "touched" is about the file existing in the diff, not about the number.
    const keep = counts(p, winner);
    byPath.set(p.path, {
      path: p.path,
      added: (prev?.added ?? 0) + (keep ? p.added : 0),
      removed: (prev?.removed ?? 0) + (keep ? p.removed : 0),
      created: (prev?.created ?? false) || p.created === true,
    });
  }
  return [...byPath.values()];
}

export function latestTodo(events: readonly Event[]): TodoPayload | null {
  return lastOf(events, 'todo');
}

/** When the agent actually began, preferring the entity's own timestamp. */
export function startedMs(agent: Agent, events: readonly Event[]): number | null {
  if (agent.startedAt) {
    const t = Date.parse(agent.startedAt);
    if (Number.isFinite(t)) return t;
  }
  const first = events[0];
  if (!first) return null;
  const t = Date.parse(first.ts);
  return Number.isFinite(t) ? t : null;
}

export { lastOf };
