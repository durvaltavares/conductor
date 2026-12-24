/**
 * The Agent screen's tabs: one per agent in the project (Amendment 49). Pure, so
 * agent/verify.ts checks them.
 *
 * Grouped by job, newest job first — the one you just launched is the one you came to —
 * and in each job in the order its agents were made, which is the plan's order. A tab
 * that needs you says so, so a blocked agent isn't hidden behind the one in front. An
 * over-budget warning counts for its tab but does not stop it reading as it is: the agent
 * is working, and only the budget needs you (Amendment 124).
 */

import type { Agent, AgentStatus } from '@conductor/shared';
import { marksOrchestrator } from '@conductor/shared';
import { budgetOf, type Budget } from '../shell/autonomy.js';
import { pausedChip } from './sleep.js';

export interface AgentTab {
  id: string;
  label: string;
  /** What the dot shows: blocked when something waits on you, whatever the row says. */
  status: AgentStatus;
  /** Requests and alerts waiting on you, for this agent. */
  needs: number;
  /** The first tab of a job that isn't the first job: where a divider goes. */
  newJob: boolean;
  /**
   * How full its budget is, in the colours of the status bar's daily meter (Amendment 125).
   * Null for an agent with no budget, or when the caller didn't give its spend.
   */
  budget: Pick<Budget, 'tone' | 'fraction' | 'pct' | 'state'> | null;
  /**
   * The orchestrator of an orchestrated stack of two or more agents (Amendment 128): the tab
   * wears the orchestrator's mark. False for every other agent, a helper included, and for
   * a stack of one.
   */
  orchestrator: boolean;
  /**
   * The filled chip of an agent you paused (Amendment 205): `⏸ paused`, or `⏸ until 14:05`
   * with a time to wake at (`pausedChip`, agent/sleep.ts). Null for every other agent, and for
   * one paused waiting for the model, which an outage alert names.
   */
  paused: string | null;
}

export function agentTabs(
  agents: (Pick<Agent, 'id' | 'projectId' | 'jobId' | 'role' | 'status'> &
    Partial<Pick<Agent, 'spentToday' | 'autonomy' | 'pipelineRoles' | 'parentId' | 'name' | 'resumeAt'>>)[],
  projectId: string,
  jobOrder: string[],
  pending: { agentId: string }[],
  alerts: { agentIds: string[]; kind?: string; waiting?: number }[],
  /** What the paused chip's time is shown against; this browser's clock unless a check says. */
  now: Date = new Date(),
): AgentTab[] {
  const mine = agents.filter((a) => a.projectId === projectId);
  const rank = (jobId: string): number => {
    const i = jobOrder.indexOf(jobId);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  // Stable: agents keep the order they were given in within a job.
  const ordered = mine.map((a, i) => ({ a, i })).sort((x, y) => rank(x.a.jobId) - rank(y.a.jobId) || x.i - y.i).map((x) => x.a);

  // A role that appears more than once is numbered, in order, so two builders read apart.
  // One you named reads as its name, and is not counted (Amendment 184).
  const total = new Map<string, number>();
  for (const a of ordered) if (!a.name) total.set(a.role, (total.get(a.role) ?? 0) + 1);
  const seen = new Map<string, number>();
  const reserved = new Set(ordered.flatMap((a) => a.name ? [a.name] : []));
  const used = new Set<string>();

  return ordered.map((a, i) => {
    const n = (seen.get(a.role) ?? 0) + 1;
    if (!a.name) seen.set(a.role, n);
    const base = a.name || ((total.get(a.role) ?? 1) > 1 ? `${a.role} ${n}` : a.role);
    let label = base;
    for (let i = 2; used.has(label) || (reserved.has(label) && label !== a.name); i++) label = `${base} ${i}`;
    used.add(label);
    const mine = alerts.filter((x) => x.agentIds.includes(a.id));
    const needs = pending.filter((p) => p.agentId === a.id).length + mine.length;
    // What stops it, as opposed to a warning that it is over its budget.
    const stops = needs - mine.filter((x) => x.kind === 'budget_over').length;
    // Today's spend against the daily budget (Amendment 129); a tab left open past midnight reads it as zero.
    const b = a.autonomy ? budgetOf({ spentToday: a.spentToday, autonomy: a.autonomy }) : null;
    return {
      id: a.id,
      label,
      status: stops > 0 ? 'blocked' : a.status,
      needs,
      newJob: i > 0 && a.jobId !== ordered[i - 1]!.jobId,
      budget: b === null ? null : { tone: b.tone, fraction: b.fraction, pct: b.pct, state: b.state },
      // Its stack is the agents of its own job (Amendment 128).
      orchestrator: marksOrchestrator(a, ordered.filter((x) => x.jobId === a.jobId)),
      // An outage alert counting `waiting` names the agents paused for the model (Amendment 192).
      paused: pausedChip(a, mine.some((x) => x.kind === 'connection' && x.waiting !== undefined), now),
    };
  });
}

/**
 * Every agent of a project as the navigator and these tabs name it, by id (Amendment 232): the name you
 * gave it, else its role, numbered when the project has more than one (`developer 2`). With the navigator's
 * job order, newest first, so a number here is the number there. The Fleet card's rows, the Project screen's
 * lanes, the Agent screen's header and the Actions screen all read their names from this.
 */
export function agentLabelsOf(
  agents: readonly (Pick<Agent, 'id' | 'projectId' | 'jobId' | 'role' | 'status'> & Partial<Pick<Agent, 'name'>>)[],
  projectId: string,
  jobs: readonly { id: string; createdAt: string }[],
): Map<string, string> {
  const jobOrder = [...jobs].sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt)).map((j) => j.id);
  return new Map(agentTabs([...agents], projectId, jobOrder, [], []).map((t) => [t.id, t.label]));
}
