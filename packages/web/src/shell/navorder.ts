/**
 * The projects in the navigator's order (Amendment 238): your order or the Fleet's Sort by, as the left menu
 * shows them, so a page that lists every project lists them as the left menu does.
 */

import { useMemo } from 'react';
import type { Project } from '@conductor/shared';
import { useSetting } from '../lib/settings.js';
import { useAgents, usePending, useProjectSpend, useProjects } from '../lib/store.js';
import { ORDER_KEY, SORT_KEY } from '../fleet/order.js';
import { navProjects } from './navtree.js';

export function useNavOrderedProjects(): Project[] {
  const projects = useProjects();
  const agents = useAgents();
  const pending = usePending();
  const spent = useProjectSpend();
  const rawSort = useSetting(SORT_KEY);
  const rawOrder = useSetting(ORDER_KEY);
  return useMemo(() => navProjects(projects, rawSort, rawOrder, agents, pending, spent), [projects, rawSort, rawOrder, agents, pending, spent]);
}

/**
 * A screen's own "All projects" switch (Amendment 238): on, it lists every project, separated per project
 * in the navigator's order, whatever the navigator has chosen; off, it shows the navigator's project again.
 * Kept as a setting, one per screen.
 */
export const ACTIONS_ALL_KEY = 'conductor.actionsAllProjects';
export const NEEDS_ALL_KEY = 'conductor.needsAllProjects';
/** The Project screen's (Amendment 242). */
export const PROJECTS_ALL_KEY = 'conductor.projectAllProjects';

export function allOn(raw: string | null): boolean {
  return raw === 'true';
}
