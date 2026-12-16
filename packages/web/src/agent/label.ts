/**
 * An agent's name as the navigator and its tab show it (Amendment 232): the name you gave it, else its
 * role, numbered when its project has more than one. For the places that showed only its role.
 */

import { useMemo } from 'react';
import type { Agent } from '@conductor/shared';
import { useAgents, useJobs } from '../lib/store.js';
import { agentLabelsOf } from './tabs.js';

export function useAgentLabel(agent: (Pick<Agent, 'id' | 'projectId' | 'role'> & Partial<Pick<Agent, 'name'>>) | undefined): string {
  const agents = useAgents();
  const jobs = useJobs();
  return useMemo(
    () => (agent ? (agentLabelsOf(agents, agent.projectId, jobs).get(agent.id) ?? agent.name ?? agent.role) : ''),
    [agents, jobs, agent],
  );
}
