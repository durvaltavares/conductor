/**
 * An agent's name as the navigator and its tab show it (Amendment 232): the name you gave it, else its
 * role, numbered when its project has more than one. For the places that showed only its role.
 */

import type { Agent, Job, PendingRequest } from '@conductor/shared';
import { useAgents, useJobs } from '../lib/store.js';
import { agentLabelsOf } from './tabs.js';

// All open cards share the same store snapshots. Resolve their labels once per change.
let previous: { agents: Agent[]; jobs: Job[]; labels: ReadonlyMap<string, string> } | undefined;

export function labelsFor(agents: Agent[], jobs: Job[]): ReadonlyMap<string, string> {
  if (previous?.agents === agents && previous.jobs === jobs) return previous.labels;
  const labels = new Map<string, string>();
  for (const project of new Set(agents.map((a) => a.projectId))) {
    for (const [id, label] of agentLabelsOf(agents, project, jobs)) labels.set(id, label);
  }
  previous = { agents, jobs, labels };
  return labels;
}

export function useAgentLabels(): ReadonlyMap<string, string> {
  return labelsFor(useAgents(), useJobs());
}

export function requestAgent(r: Pick<PendingRequest, 'agentId' | 'agentRole'>, labels: ReadonlyMap<string, string>): string {
  return labels.get(r.agentId) ?? r.agentRole;
}

export function useAgentLabel(agent: (Pick<Agent, 'id' | 'projectId' | 'role'> & Partial<Pick<Agent, 'name'>>) | undefined): string {
  const labels = useAgentLabels();
  return agent ? labels.get(agent.id) ?? agent.name ?? agent.role : '';
}
