/**
 * Alerts — what needs a person that isn't a tool call waiting for an answer.
 *
 * TRACK A. Amendment 28 (F10, F13).
 *
 * Needs You used to count only pending requests. An agent that failed while you were on
 * another screen stayed silent until you went and looked, and a lost connection to the
 * model read as "working" for minutes. Four things raise an alert now:
 *
 *   failed       an agent ended `failed`
 *   budget       an agent the old ceiling paused (its own or its job's) before Amendment 180,
 *                still paused: continue carries on, since no budget stops anything now
 *   connection   the model API can't be reached or refuses the login, or the retries ran out
 *   server_down  a dev server stopped answering and nobody asked it to stop
 *   blocked_dep  an agent waits on one that failed or was stopped (Amendments 85, 88)
 *   handoff_held an agent others wait for ended its turn without calling `hand_off` (Amendment 104)
 *   reconnecting an agent whose run ended because the model couldn't be reached is waiting to
 *                be tried again (Amendment 123)
 *   budget_over  an agent, or its job, is past its budget and still working: a warning (Amendment 124)
 *   finished     a worktree job finished with its branch ahead of the target: merge it? (Amendment 144)
 *   merged       its agent's setting merged it and cleaned up: information (Amendment 144)
 *   folder_gone  a message to an agent was refused because its job's worktree is gone, and the
 *                agent did not fail, so `failed` doesn't say so (Amendment 199)
 *   action_stalled an agent's session ended with one of its Actions still Active
 *   action_ready an idle agent has a ready Action the user can start
 *   action_blocked an agent said it is blocked on one of its Actions, which it put on hold (Amendment 231)
 *
 * Failures, old budget pauses and dead servers are DERIVED from what is stored: the agent's
 * status, the status event that set it, and the dev server's row. A reload or a restart
 * can't lose one, and each clears itself when what it describes changes. Only dismissals
 * are stored. Connection alerts are held in memory, because they describe the present.
 *
 * Driven off the event log, so nothing else has to remember to call in. The one
 * exception is `modelAnswered`, because an assistant message that is really an API error
 * reaches the log as ordinary `text` and can't be told apart there.
 */

import { existsSync } from 'node:fs';
import {
  HANDOFF_HELD_NOTE,
  capState,
  spentOn,
  waitersOf,
  type Agent,
  type AgentStatus,
  type Alert,
  type Event,
  type RetryCause,
  type StatusPayload,
  actionAgentIdle,
  PROVIDER_BUDGETS_KEY,
  MONTH_CORRECTION_KEY,
} from '@conductor/shared';
import { row, type Db } from '../db/index.js';
import { eventLog } from '../eventlog.js';
import { hub, registerSnapshotContributor } from '../hub.js';
import { preview } from '../preview/index.js';
import { onServersChanged } from '../preview/registry.js';
import { nextAction } from './actions.js';
import { agentBudget, budgetStop, jobCap } from './budget.js';
import { RETRY_ALERT_FROM, classifyRetry, onRetryChanged, retryBook } from './retry.js';
import { onOutageChanged, outages } from './outage.js';
import { costMonth, costToday, dueNotes, getAgent, getJob, heldHandoffs, listAgents, listProjects, localDay, localMonth, projectSpend, providerSpend } from './store.js';
import { DAILY_KEY, MONTHLY_KEY, dailyBudget, monthlyBudget, onCostChanged, providerBudgets, startDayWatch } from '../daily.js';
import { onSettingsChanged } from '../settings.js';
import { clearTurnOutcome, turnOutcomeAlerts } from './turn-outcome.js';
import { openRelease, releaseAlerts } from './release-requests.js';
import { deploymentAlerts } from './deploy-reservation.js';
import { finishAlerts, onFinishesChanged } from './finish.js';

/** Causes a person has to fix: the network or the login is broken, not busy. */
const NEEDS_A_PERSON: ReadonlySet<RetryCause> = new Set(['unreachable', 'auth']);

/**
 * Where an agent past its budget is warned about it (Amendment 124). Not `paused` (a pause
 * of yours, or one the old ceiling made: nothing is spending), not `stopped` (for good), not `failed` (that
 * has its own alert). `done` is in: a Claude agent's spend is known when its turn ends, so
 * going over is seen as it finishes, and a message to it spends on.
 */
const WARN_OVER: ReadonlySet<AgentStatus> = new Set(['working', 'queued', 'blocked', 'done']);
/** Where a job past its budget still has something that could spend. */
const STILL_SPENDING: ReadonlySet<AgentStatus> = new Set(['working', 'queued', 'blocked']);

/** One blip must not page anyone (§5.1: `--need` means a human is required). */
export const ALERT_FROM_ATTEMPT = 2;
/** …unless the first attempt has been failing this long. */
export const ALERT_AFTER_MS = 20_000;

/** Why the SDK is retrying, from its `api_retry` message. Moved to ./retry.js (Amendment 123). */
export { classifyRetry };

/** One agent's retries since the model last answered it. */
export interface Retrying {
  agentId: string;
  projectId: string;
  jobId: string;
  cause: RetryCause;
  attempt: number;
  maxRetries: number;
  firstAt: number;
  lastAt: number;
  /** Its run ended without the model answering again. */
  gaveUp: boolean;
}

/** Whether these retries need a person yet. */
export function retryNeedsYou(r: Pick<Retrying, 'cause' | 'attempt' | 'firstAt' | 'gaveUp'>, now: number): boolean {
  if (r.gaveUp) return true;
  if (!NEEDS_A_PERSON.has(r.cause)) return false;
  return r.attempt >= ALERT_FROM_ATTEMPT || now - r.firstAt >= ALERT_AFTER_MS;
}

/** The host the SDK is calling, when the daemon can read one. */
export function endpointHost(raw = process.env.ANTHROPIC_BASE_URL): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw).host || undefined;
  } catch {
    return undefined;
  }
}

/** The single value in `xs`, or null when they differ or there are none. */
function onlyOne(xs: string[]): string | null {
  const set = new Set(xs);
  return set.size === 1 ? [...set][0]! : null;
}

export class Alerts {
  #db: Db;
  #retrying = new Map<string, Retrying>();
  #timer: NodeJS.Timeout | null = null;
  /** What every tab was last sent, so an event that changes nothing sends nothing. */
  #sent = '';
  #off: Array<() => void> = [];

  constructor(db: Db) {
    this.#db = db;
  }

  start(): void {
    this.#off.push(eventLog().subscribe((e) => this.#onEvent(e)));
    // Not the `dev_server` event: forgetting a server that is already down has none.
    this.#off.push(onServersChanged(() => this.refresh()));
    // The daily budget (Amendment 59), and the monthly ones (Amendment 182): checked when the
    // spend grows or a budget moves. A project's is set by its PATCH, which refreshes.
    this.#off.push(onCostChanged(() => this.refresh()));
    // An engine's or a route's (Amendment 188) too, and the fleet's month set to the gateway's (Amendment 206).
    this.#off.push(
      onSettingsChanged(
        (changed) =>
          (changed.includes(DAILY_KEY) || changed.includes(MONTHLY_KEY) || changed.includes(PROVIDER_BUDGETS_KEY) || changed.includes(MONTH_CORRECTION_KEY)) && this.refresh(),
      ),
    );
    // An agent starts or stops waiting to be tried again (Amendment 123).
    this.#off.push(onRetryChanged(() => this.refresh()));
    // An outage starts, is checked, lets an agent go or ends (Amendment 192).
    this.#off.push(onOutageChanged(() => this.refresh()));
    // A job finished and was offered, or merged by itself (Amendment 144).
    this.#off.push(onFinishesChanged(() => this.refresh()));
    // A note due tomorrow is due today after midnight, with nothing else changing.
    this.#atMidnight();
    // And every open page is told the new day's spend, so it reads 0 (Amendment 103).
    this.#off.push(startDayWatch(this.#db));
    this.#off.push(registerSnapshotContributor(() => ({ alerts: this.list() })));
    this.#sent = JSON.stringify(this.list());
  }

  stop(): void {
    for (const off of this.#off.splice(0)) off();
    if (this.#midnight) clearTimeout(this.#midnight);
    this.#midnight = null;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** Every open alert, connection alerts first, the rest oldest first. */
  list(now = Date.now()): Alert[] {
    const derived = [
      ...this.#agentAlerts(),
      ...this.#budgetOver(),
      ...this.#blockedDeps(),
      ...this.#heldHandoffs(),
      ...this.#stalledActions(),
      ...this.#readyActions(),
      ...this.#blockedActions(),
      ...this.#serversDown(),
      ...this.#folderGone(),
      ...finishAlerts(this.#db),
      ...turnOutcomeAlerts(this.#db),
      ...releaseAlerts(this.#db),
      ...deploymentAlerts(this.#db),
    ].sort((a, b) => a.since.localeCompare(b.since));
    return [...this.#daily(), ...this.#monthly(), ...this.#notesDue(), ...this.#outages(), ...this.#connection(now), ...this.#reconnecting(), ...derived].filter(
      (a) => !this.#dismissed(a.id),
    );
  }

  #midnight: NodeJS.Timeout | null = null;

  /** Refresh just after each local midnight, so due notes and the budget's day turn over. */
  #atMidnight(): void {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
    this.#midnight = setTimeout(() => {
      this.refresh();
      this.#atMidnight();
    }, next.getTime() - now.getTime());
    this.#midnight.unref();
  }

  /**
   * Notes due today or late, not done (Amendment 63). One alert per note, and its id
   * carries today's date, so dismissing it lasts the day and it asks again tomorrow if
   * it's still open. Ticking it done, or moving its date, clears it.
   */
  #notesDue(): Alert[] {
    const today = localDay();
    return dueNotes(this.#db, today).map((n) => ({
      id: `note:${n.id}:${today}`,
      kind: 'note_due' as const,
      cause: n.due! < today ? 'note late' : 'note due today',
      projectId: n.projectId,
      jobId: null,
      agentIds: [],
      since: n.createdAt,
      noteId: n.id,
      noteText: n.text,
      due: n.due!,
      late: n.due! < today,
    }));
  }

  /** When today's spend first reached the budget, per day, so `since` holds still. */
  #dailySince = new Map<string, string>();

  /**
   * Today's spend has reached the daily budget (Amendment 59). A warning only: nothing
   * is paused. One per day — its id carries the date — so dismissing it lasts the day,
   * and tomorrow starts clean.
   */
  #daily(): Alert[] {
    const day = localDay();
    // Only today's alert can still be open: an earlier day's `since` is let go, as #monthly does.
    for (const d of this.#dailySince.keys()) if (d !== day) this.#dailySince.delete(d);
    const budget = dailyBudget();
    if (budget === null) return [];
    const spent = costToday(this.#db);
    if (spent < budget) return [];
    if (!this.#dailySince.has(day)) this.#dailySince.set(day, new Date().toISOString());
    return [
      {
        id: `daily:${day}`,
        kind: 'daily_budget',
        cause: 'daily budget reached',
        projectId: null,
        jobId: null,
        agentIds: [],
        since: this.#dailySince.get(day)!,
        spent,
        budget,
      },
    ];
  }

  /** When a month's spend first reached its budget, by alert id, so `since` holds still. */
  #monthlySince = new Map<string, string>();

  /**
   * This local month's spend has reached a monthly budget (Amendment 182): the fleet's, from
   * Settings, and each project's that has one, and each engine's and Claude route's (Amendment
   * 188), in its own unit. A warning only, as the daily one is: nothing is paused, held or refused.
   * One per month for each — its id carries the month, and a project's its id too, an engine's its
   * key — so dismissing it lasts the month, and the next one starts clean.
   */
  #monthly(): Alert[] {
    const month = localMonth();
    // Only this month's alerts can still be open: an earlier month's `since` is let go.
    for (const id of this.#monthlySince.keys()) if (!id.startsWith(`monthly:${month}`)) this.#monthlySince.delete(id);
    const since = (id: string): string => {
      if (!this.#monthlySince.has(id)) this.#monthlySince.set(id, new Date().toISOString());
      return this.#monthlySince.get(id)!;
    };
    const out: Alert[] = [];
    const fleet = monthlyBudget();
    const spent = fleet === null ? 0 : costMonth(this.#db);
    if (fleet !== null && spent >= fleet) {
      const id = `monthly:${month}`;
      out.push({ id, kind: 'monthly_budget', cause: 'monthly budget reached', projectId: null, jobId: null, agentIds: [], since: since(id), spent, budget: fleet });
    }
    const budgeted = listProjects(this.#db).filter((p) => p.monthlyBudgetUsd != null);
    const months = new Map(budgeted.length === 0 ? [] : projectSpend(this.#db).map((s) => [s.projectId, s.month]));
    for (const p of budgeted) {
      const budget = p.monthlyBudgetUsd!;
      const spentP = months.get(p.id) ?? 0;
      if (spentP < budget) continue;
      const id = `monthly:${month}:${p.id}`;
      out.push({ id, kind: 'monthly_budget', cause: 'project monthly budget reached', projectId: p.id, jobId: null, agentIds: [], since: since(id), spent: spentP, budget });
    }
    return out.concat(this.#providerMonthly(month, since));
  }

  /** An engine's or a Claude route's month has reached its budget (Amendment 188): tokens against tokens, dollars against dollars. */
  #providerMonthly(month: string, since: (id: string) => string): Alert[] {
    const budgets = providerBudgets();
    const keys = Object.keys(budgets);
    if (keys.length === 0) return [];
    const out: Alert[] = [];
    for (const s of providerSpend(this.#db, keys)) {
      const budget = budgets[s.key];
      if (budget === undefined || s.month < budget) continue;
      const id = `monthly:${month}:provider:${s.key}`;
      out.push({
        id,
        kind: 'monthly_budget',
        cause: 'provider monthly budget reached',
        projectId: null,
        jobId: null,
        agentIds: [],
        since: since(id),
        spent: s.month,
        budget,
        provider: s.key,
        unit: s.unit,
      });
    }
    return out;
  }

  /** False when there is no such open alert. */
  dismiss(id: string): boolean {
    const alert = this.list().find((a) => a.id === id);
    if (!alert) return false;
    if (alert.kind === 'turn_manual') {
      if (!alert.confirmationError || alert.confirmationPending) return false;
      clearTurnOutcome(this.#db, id);
      this.refresh();
      return true;
    }
    const ids = [id];
    // An outage that gave up is standing in for its agents' failures, which come back
    // once the daemon restarts and forgets the outage. Put away together.
    if (alert.kind === 'connection' && alert.gaveUp) {
      for (const a of this.#agentAlerts(true)) {
        if (a.kind === 'failed' && alert.agentIds.includes(a.agentIds[0]!)) ids.push(a.id);
      }
    }
    const insert = this.#db.prepare(
      'INSERT OR IGNORE INTO alert_dismissals (alert_id, dismissed_at) VALUES (?, ?)',
    );
    const at = new Date().toISOString();
    for (const x of ids) insert.run(x, at);
    this.refresh();
    return true;
  }

  /**
   * The model replied to this agent, so whatever it was retrying through is over — for
   * every agent it hit, since one outage is one alert (F10). Agents whose runs already
   * gave up stay: they still need someone to continue them.
   */
  modelAnswered(agentId: string): void {
    const r = this.#retrying.get(agentId);
    if (!r) return;
    for (const [id, other] of this.#retrying) {
      if (other.cause === r.cause && !other.gaveUp) this.#retrying.delete(id);
    }
    this.refresh();
  }

  /** Send every tab the list, if it changed since they were last sent it. */
  refresh(): void {
    const alerts = this.list();
    const key = JSON.stringify(alerts);
    this.#schedule();
    if (key === this.#sent) return;
    this.#sent = key;
    try {
      hub().broadcast({ type: 'alerts', alerts });
    } catch {
      // No hub outside the daemon. Not fatal.
    }
  }

  // ── internals ────────────────────────────────────────────────────────────

  #onEvent(e: Event): void {
    const p = e.payload;
    if (p.kind === 'api_retry' && e.agentId) {
      const prev = this.#retrying.get(e.agentId);
      const at = Date.parse(e.ts);
      // The same trouble carries on; a different one starts its own clock.
      const continues = prev !== undefined && !prev.gaveUp && prev.cause === p.cause;
      this.#retrying.set(e.agentId, {
        agentId: e.agentId,
        projectId: e.projectId,
        jobId: e.jobId,
        cause: p.cause,
        attempt: p.attempt,
        maxRetries: p.maxRetries,
        firstAt: continues ? prev.firstAt : at,
        lastAt: at,
        gaveUp: false,
      });
      this.refresh();
    } else if (p.kind === 'usage') {
      // An agent crossing its budget, or one past it that spends on (Amendment 124). The
      // cost frame fires before the agent's row is written, so this is the one that sees it.
      // Copilot's and OpenRouter's tokens raise no cost change, so an engine's token budget
      // (Amendment 188) is checked here too, while one is set.
      const was = this.#overActive;
      if (this.#budgetOver().length > 0 || was || Object.keys(providerBudgets()).length > 0) this.refresh();
    } else if (p.kind === 'status') {
      const r = e.agentId ? this.#retrying.get(e.agentId) : undefined;
      // Ending `failed` while still retrying is giving up. Anything else — a new run, a
      // pause, a stop — ends this agent's part in the outage.
      if (r && p.status === 'failed') r.gaveUp = true;
      else if (r) this.#retrying.delete(r.agentId);
      this.refresh();
    } else if (p.kind === 'folder_refused') {
      // A done agent's folder is gone and you were refused (Amendment 199).
      this.refresh();
    }
  }

  /** Re-check when an attempt-1 retry reaches ALERT_AFTER_MS without another retry. */
  #schedule(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const now = Date.now();
    let next = Infinity;
    for (const r of this.#retrying.values()) {
      if (NEEDS_A_PERSON.has(r.cause) && !retryNeedsYou(r, now)) {
        next = Math.min(next, r.firstAt + ALERT_AFTER_MS);
      }
    }
    if (next === Infinity) return;
    this.#timer = setTimeout(() => this.refresh(), Math.max(0, next - now) + 50);
    this.#timer.unref();
  }

  #dismissed(id: string): boolean {
    return (
      row(this.#db.prepare('SELECT 1 AS x FROM alert_dismissals WHERE alert_id = ?').get(id)) !==
      undefined
    );
  }

  /** One alert per cause, across every agent it has hit. */
  #connection(now: number): Alert[] {
    const byCause = new Map<RetryCause, Retrying[]>();
    for (const r of this.#retrying.values()) {
      // Removed from Conductor while it was retrying: no one left to alert about.
      if (!getAgent(this.#db, r.agentId)) {
        this.#retrying.delete(r.agentId);
        continue;
      }
      if (!retryNeedsYou(r, now)) continue;
      byCause.set(r.cause, [...(byCause.get(r.cause) ?? []), r]);
    }

    const endpoint = endpointHost();
    return [...byCause].map(([cause, group]) => {
      const latest = group.reduce((a, b) => (b.lastAt > a.lastAt ? b : a));
      const since = new Date(Math.min(...group.map((r) => r.firstAt))).toISOString();
      const gaveUp = group.every((r) => r.gaveUp);
      return {
        // Giving up is news, so it gets its own id: dismissing the retries doesn't hide it.
        id: `connection:${cause}:${since}${gaveUp ? ':gave-up' : ''}`,
        kind: 'connection',
        cause,
        projectId: onlyOne(group.map((r) => r.projectId)),
        jobId: onlyOne(group.map((r) => r.jobId)),
        agentIds: group.map((r) => r.agentId),
        since,
        ...(endpoint ? { endpoint } : {}),
        attempt: latest.attempt,
        maxRetries: latest.maxRetries,
        gaveUp,
      };
    });
  }

  /**
   * Agents waiting for the model to come back (Amendment 192): one alert per provider, kind
   * `connection`, for as long as anyone waits. Its id carries when the outage began, so a new
   * outage is news again after one is dismissed. The card reads "can't reach the model since
   * 14:02 — 6 agents waiting, next check 14:47", with retry now and stop waiting.
   */
  #outages(): Alert[] {
    const endpoint = endpointHost();
    const out: Alert[] = [];
    for (const o of outages().list()) {
      const group = o.agents.filter((a) => getAgent(this.#db, a.agentId));
      if (group.length === 0) continue;
      const since = new Date(o.since).toISOString();
      out.push({
        id: `connection:outage:${o.provider}:${since}`,
        kind: 'connection',
        cause: o.cause,
        projectId: onlyOne(group.map((a) => a.projectId)),
        jobId: onlyOne(group.map((a) => a.jobId)),
        agentIds: group.map((a) => a.agentId),
        since,
        ...(endpoint && o.provider === 'claude' ? { endpoint } : {}),
        provider: o.provider,
        waiting: group.length,
        ...(o.nextCheckAt !== null ? { nextCheckAt: new Date(o.nextCheckAt).toISOString() } : {}),
        ...(o.notBefore !== null ? { limitResetsAt: new Date(o.notBefore).toISOString() } : {}),
      });
    }
    return out;
  }

  /**
   * Agents waiting to be tried again because the model couldn't be reached (Amendment 123).
   * One alert per agent, with its own id for the whole bout: the card reads "Reconnecting in
   * 30 s (3 of 5)" and counts down on the page, so a new retry updates it instead of raising
   * another. From the first retry (Amendment 140; it was from the second, Amendment 123).
   * It clears when the try starts, and nothing derived is left behind: if the last fails,
   * the agent is `failed` and the failed (or gave-up) alert takes over.
   */
  #reconnecting(): Alert[] {
    const endpoint = endpointHost();
    const out: Alert[] = [];
    for (const w of retryBook().list()) {
      if (w.attempt < RETRY_ALERT_FROM) continue;
      // Removed from Conductor while it waited: no one left to alert about.
      if (!getAgent(this.#db, w.agentId)) continue;
      out.push({
        id: `reconnecting:${w.agentId}:${w.since}`,
        kind: 'reconnecting',
        cause: w.cause,
        projectId: w.projectId,
        jobId: w.jobId,
        agentIds: [w.agentId],
        since: new Date(w.since).toISOString(),
        ...(endpoint ? { endpoint } : {}),
        attempt: w.attempt,
        maxRetries: w.of,
        retryAt: new Date(w.at).toISOString(),
      });
    }
    return out;
  }

  /**
   * Failed agents, and paused ones whose note says they stopped on a cap. An agent whose
   * retries gave up is left out unless `withOutage`: its failure is already on the
   * outage's alert, so it isn't told twice.
   */
  #agentAlerts(withOutage = false): Alert[] {
    const onOutage = new Set(
      withOutage ? [] : [...this.#retrying.values()].filter((r) => r.gaveUp).map((r) => r.agentId),
    );
    const out: Alert[] = [];
    for (const agent of listAgents(this.#db)) {
      if (agent.status !== 'failed' && agent.status !== 'paused') continue;
      if (onOutage.has(agent.id)) continue;

      const last = row<{ seq: number; ts: string; payload: string }>(
        this.#db
          .prepare(
            `SELECT seq, ts, payload FROM events WHERE agent_id = ? AND kind = 'status' ORDER BY seq DESC LIMIT 1`,
          )
          .get(agent.id),
      );
      const status = last ? (JSON.parse(last.payload) as StatusPayload) : null;
      const matches = status?.status === agent.status;
      const note = matches ? status?.error : undefined;

      let kind: Alert['kind'];
      let cause: string;
      if (agent.status === 'failed') {
        cause = note ?? 'error';
        // Before L9 a budget stop ended `failed`. It is said as one, not as a diagnosis.
        kind = cause === 'budget_exhausted' ? 'budget' : 'failed';
      } else {
        const stop = budgetStop(note);
        if (!stop) continue;
        kind = 'budget';
        cause = stop;
      }

      out.push({
        id: `${kind}:${agent.id}:${last?.seq ?? 0}`,
        kind,
        cause,
        projectId: agent.projectId,
        jobId: agent.jobId,
        agentIds: [agent.id],
        since: (matches ? last?.ts : undefined) ?? agent.endedAt ?? agent.startedAt ?? '',
        ...(kind === 'failed' && matches && status?.detail ? { detail: status.detail } : {}),
      });
    }
    return out;
  }

  /** Whether the last look found anything over its budget, so a usage event knows to refresh. */
  #overActive = false;
  /** When each warning was first seen, so `since` holds still while the spend grows. */
  #overSince = new Map<string, string>();

  /**
   * Agents, and jobs, past their budget (Amendment 124). A warning, and only that: nothing is
   * paused and the work goes on, however far past it is (Amendment 180).
   * Derived from what is stored, like the rest, so a reload or a restart keeps it. The budget
   * is per day (Amendment 129), so `spent` is today's, and the id carries the budget AND the
   * day: a dismissal lasts until the budget is raised and passed again, or until midnight.
   * It clears itself when the budget is raised past the spend, when the day changes and today's
   * spend is under it, or when the agent stops.
   *
   * A job's is the sum of its agents' budgets, and only for a job with more than one
   * agent (one agent's is the job's, said once) that still has something that could spend.
   */
  #budgetOver(): Alert[] {
    const all = listAgents(this.#db);
    const day = localDay();
    const out: Alert[] = [];
    const standing = (id: string): string => {
      if (!this.#overSince.has(id)) this.#overSince.set(id, new Date().toISOString());
      return this.#overSince.get(id)!;
    };

    for (const agent of all) {
      if (!WARN_OVER.has(agent.status)) continue;
      const b = agentBudget(agent);
      if (!b || capState(b.spent, b.budget) !== 'over') continue;
      const id = `budget_over:${agent.id}:${b.budget}:${b.unit}:${day}`;
      out.push({
        id,
        kind: 'budget_over',
        cause: 'budget_over',
        projectId: agent.projectId,
        jobId: agent.jobId,
        agentIds: [agent.id],
        since: standing(id),
        spent: b.spent,
        budget: b.budget,
        unit: b.unit,
      });
    }

    const byJob = new Map<string, Agent[]>();
    for (const a of all) byJob.set(a.jobId, [...(byJob.get(a.jobId) ?? []), a]);
    for (const [jobId, agents] of byJob) {
      const cap = agents.length > 1 ? jobCap(agents) : null;
      if (cap === null || !agents.some((a) => STILL_SPENDING.has(a.status))) continue;
      const spent = agents.reduce((n, a) => n + spentOn(a, day).usd, 0);
      if (capState(spent, cap) !== 'over') continue;
      const id = `budget_over:job:${jobId}:${cap}:${day}`;
      out.push({
        id,
        kind: 'budget_over',
        cause: 'job_budget_over',
        projectId: agents[0]!.projectId,
        jobId,
        agentIds: [],
        since: standing(id),
        spent,
        budget: cap,
        unit: 'usd',
      });
    }

    for (const id of this.#overSince.keys()) if (!out.some((a) => a.id === id)) this.#overSince.delete(id);
    this.#overActive = out.length > 0;
    return out;
  }

  /**
   * Queued agents waiting on one that failed or was stopped (Amendment 85). Before this
   * the reviewer after a failed developer sat `queued` with nothing saying why. Since
   * Amendment 88 the ones waiting on a stopped agent are paused instead, and still alerted:
   * resuming runs them without it.
   *
   * It stays queued rather than failing too: continue the failed one and, once it is
   * done, the waiting one starts. One alert per waiting agent and dependency, on the
   * waiting agent; the id carries the dependency's last status event, so a dismissal
   * lasts until that one ends badly again. Clears itself when the dependency runs again
   * or the waiting agent leaves `queued`.
   */
  #blockedDeps(): Alert[] {
    const all = listAgents(this.#db);
    const byId = new Map(all.map((a) => [a.id, a]));
    const out: Alert[] = [];
    for (const agent of all) {
      if (agent.status !== 'queued' && agent.status !== 'paused') continue;
      for (const depId of agent.dependsOn) {
        const dep = byId.get(depId);
        // A helper's orchestrator already goes on without it (Amendment 51).
        if (!dep || dep.parentId === agent.id) continue;
        if (dep.status !== 'failed' && dep.status !== 'stopped') continue;
        // Paused, it is about a stopped one only: that pause is the one stopping it made
        // (Amendment 88). One you paused yourself behind a failed one is yours to wake.
        if (agent.status === 'paused' && dep.status !== 'stopped') continue;
        const last = row<{ seq: number; ts: string }>(
          this.#db
            .prepare(`SELECT seq, ts FROM events WHERE agent_id = ? AND kind = 'status' ORDER BY seq DESC LIMIT 1`)
            .get(dep.id),
        );
        out.push({
          id: `blocked_dep:${agent.id}:${dep.id}:${last?.seq ?? 0}`,
          kind: 'blocked_dep',
          cause: dep.status,
          projectId: agent.projectId,
          jobId: agent.jobId,
          agentIds: [agent.id],
          since: last?.ts ?? dep.endedAt ?? agent.startedAt ?? '',
          blockedBy: dep.id,
        });
      }
    }
    return out;
  }

  /**
   * Agents that ended their turn without handing off, with agents waiting for them
   * (Amendment 104). They are `done`, so the other alerts say nothing; the agents after them
   * are queued and would wait for good. One alert per held agent. It is derived from the
   * `handoff_held` column, so a daemon restart keeps it, and its id carries the agent's last
   * status event: a dismissal lasts until the agent is held again. It clears itself when the
   * agent hands off, is handed off for, or works again, and while no agent is left waiting
   * for it (the job was stopped, or they were removed) there is nothing to hand off to.
   */
  #heldHandoffs(): Alert[] {
    const out: Alert[] = [];
    const held = heldHandoffs(this.#db);
    if (held.length === 0) return out;
    const all = listAgents(this.#db);
    for (const id of held) {
      const agent = all.find((a) => a.id === id);
      if (agent?.status !== 'done') continue;
      if (!waitersOf(id, all).some((w) => w.status === 'queued' || w.status === 'paused')) continue;
      const last = row<{ seq: number; ts: string }>(
        this.#db.prepare(`SELECT seq, ts FROM events WHERE agent_id = ? AND kind = 'status' ORDER BY seq DESC LIMIT 1`).get(id),
      );
      out.push({
        id: `handoff_held:${id}:${last?.seq ?? 0}`,
        kind: 'handoff_held',
        cause: HANDOFF_HELD_NOTE,
        projectId: agent.projectId,
        jobId: agent.jobId,
        agentIds: [id],
        since: last?.ts ?? agent.endedAt ?? agent.startedAt ?? '',
      });
    }
    return out;
  }

  /**
   * An ended session left an Action active. The alert clears when it leaves Active or
   * its agent runs again, and a dismissal lasts until there is a new status event.
   */
  #stalledActions(): Alert[] {
    let stalled: { id: string; number: number; name: string; project_id: string; agent_id: string; job_id: string }[];
    try {
      stalled = this.#db
        .prepare(
          `SELECT i.id, i.number, i.name, i.project_id, a.id AS agent_id, a.job_id FROM action_items i
             JOIN agents a ON a.id = i.agent_id JOIN action_groups g ON g.id = i.group_id
             WHERE i.status = 'active' AND g.held = 0 AND a.status IN ('done', 'failed', 'stopped', 'paused') ORDER BY i.number`,
        )
        .all() as typeof stalled;
    } catch {
      return []; // A database from before Actions (400_actions.sql).
    }
    return stalled.filter((s) => !openRelease(this.#db, s.agent_id, true)).map((s) => {
      const last = row<{ seq: number; ts: string }>(
        this.#db.prepare(`SELECT seq, ts FROM events WHERE agent_id = ? AND kind = 'status' ORDER BY seq DESC LIMIT 1`).get(s.agent_id),
      );
      const said = eventLog().lastText(s.agent_id)?.trim();
      return {
        id: `action_stalled:${s.id}:${last?.seq ?? 0}`,
        kind: 'action_stalled' as const,
        cause: 'session ended with an Action active',
        projectId: s.project_id,
        jobId: s.job_id,
        agentIds: [s.agent_id],
        since: last?.ts ?? '',
        actionNumber: s.number,
        actionName: s.name,
        actionItemId: s.id,
        ...(said ? { detail: said.length > 1200 ? `${said.slice(0, 1200)}…` : said } : {}),
      };
    });
  }

  /** One start offer per idle owner, for the first ready item in its queue. */
  #readyActions(): Alert[] {
    if (!row(this.#db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'action_items'").get())) return [];
    return listAgents(this.#db).flatMap((agent): Alert[] => {
      if (!actionAgentIdle(agent.status)) return [];
      const next = nextAction(this.#db, agent.id, undefined, false);
      if (next.kind !== 'item' || next.again) return [];
      const { item } = next;
      return [{
        id: `action_ready:${item.id}:${agent.id}`,
        kind: 'action_ready',
        cause: 'ready to start',
        projectId: agent.projectId,
        jobId: agent.jobId,
        agentIds: [agent.id],
        since: item.updatedAt,
        actionNumber: item.number,
        actionName: item.name,
        actionItemId: item.id,
      }];
    });
  }

  /**
   * Actions an agent said it is blocked on (Amendment 231, `action_blocked`): on hold with its reason, which
   * is the alert's detail. Derived from the item, so it clears when the item comes off hold (which clears
   * the reason), is reopened, closed or deleted.
   */
  #blockedActions(): Alert[] {
    let blocked: { id: string; number: number; name: string; project_id: string; agent_id: string | null; blocked_reason: string; blocked_turn_id: string | null; updated_at: string; job_id: string | null }[];
    try {
      blocked = this.#db
        .prepare(
          `SELECT i.id, i.number, i.name, i.project_id, i.agent_id, i.blocked_reason, i.blocked_turn_id, i.updated_at, a.job_id FROM action_items i
             LEFT JOIN agents a ON a.id = i.agent_id WHERE i.status = 'hold' AND i.blocked_reason IS NOT NULL ORDER BY i.number`,
        )
        .all() as typeof blocked;
    } catch {
      return []; // A database from before 420_action_blocked.sql.
    }
    return blocked.map((b) => ({
      id: `action_blocked:${b.id}:${b.updated_at}`,
      kind: 'action_blocked' as const,
      cause: 'blocked',
      projectId: b.project_id,
      jobId: b.job_id,
      agentIds: b.agent_id ? [b.agent_id] : [],
      since: b.updated_at,
      actionNumber: b.number,
      actionName: b.name,
      actionItemId: b.id,
      detail: b.blocked_reason,
      turnId: b.blocked_turn_id ?? undefined,
    }));
  }

  /** Dev servers whose last word was an unexpected `down`, and that are still registered. */
  #serversDown(): Alert[] {
    let servers;
    try {
      servers = preview().registry.all();
    } catch {
      return []; // Track D isn't mounted.
    }
    const out: Alert[] = [];
    for (const s of servers) {
      if (s.alive) continue;
      const last = row<{ seq: number; ts: string; payload: string }>(
        this.#db
          .prepare(
            `SELECT seq, ts, payload FROM events
              WHERE job_id = ? AND kind = 'dev_server' AND json_extract(payload, '$.port') = ?
              ORDER BY seq DESC LIMIT 1`,
          )
          .get(s.jobId, s.port),
      );
      if (!last) continue;
      const p = JSON.parse(last.payload) as { event?: string; unexpected?: boolean };
      if (p.event !== 'down' || p.unexpected !== true) continue;
      out.push({
        id: `server_down:${s.jobId}:${s.port}:${last.seq}`,
        kind: 'server_down',
        cause: 'down',
        projectId: s.projectId || null,
        jobId: s.jobId,
        agentIds: s.startedByAgentId ? [s.startedByAgentId] : [],
        since: last.ts,
        port: s.port,
      });
    }
    return out;
  }

  /**
   * Agents a message was refused for because their job's folder is gone, and that did not fail
   * (Amendment 199): a `done` agent's refusal changes no status, so `failed` says nothing. One
   * card per agent, from its latest `folder_refused` event; its id carries that event's seq, so
   * a dismissal lasts until the next refusal. It clears once the folder is back (recreated, or
   * put back by hand), and while the agent is failed, whose own card offers the same.
   */
  #folderGone(): Alert[] {
    const rows = this.#db
      .prepare(
        `SELECT e.seq, e.ts, e.agent_id, e.payload FROM events e
          WHERE e.kind = 'folder_refused' AND e.agent_id IS NOT NULL
            AND e.seq = (SELECT MAX(seq) FROM events x WHERE x.agent_id = e.agent_id AND x.kind = 'folder_refused')`,
      )
      .all() as { seq: number; ts: string; agent_id: string; payload: string }[];
    const out: Alert[] = [];
    for (const r of rows) {
      const agent = getAgent(this.#db, r.agent_id);
      if (!agent || agent.status === 'failed') continue;
      const job = getJob(this.#db, agent.jobId);
      if (!job || job.isolation !== 'worktree' || existsSync(job.worktreePath)) continue;
      const p = JSON.parse(r.payload) as { restorable?: boolean };
      if (p.restorable !== true) continue;
      out.push({
        id: `folder_gone:${agent.id}:${r.seq}`,
        kind: 'folder_gone',
        cause: 'folder_gone',
        projectId: agent.projectId,
        jobId: job.id,
        agentIds: [agent.id],
        since: r.ts,
        detail: job.worktreePath,
      });
    }
    return out;
  }
}

let instance: Alerts | null = null;

export function initAlerts(db: Db): Alerts {
  instance?.stop();
  instance = new Alerts(db);
  instance.start();
  return instance;
}

export function alerts(): Alerts {
  if (!instance) throw new Error('Alerts not initialised — call initAlerts(db) first');
  return instance;
}

/** For the runner, which also runs where alerts were never started. */
export function modelAnswered(agentId: string): void {
  // A real reply also starts the count of tries again from the first (Amendment 123).
  retryBook().answered(agentId);
  // And, if it was the first an outage let go, the rest of it follow (Amendment 192).
  outages().answered(agentId);
  instance?.modelAnswered(agentId);
}

/** A budget was changed (Amendment 124): the warning may be over, with no status change to say so. */
export function budgetChanged(): void {
  instance?.refresh();
}

/** Something a derived alert reads changed with no event to say so, such as a folder recreated (Amendment 199). */
export function alertsChanged(): void {
  instance?.refresh();
}
