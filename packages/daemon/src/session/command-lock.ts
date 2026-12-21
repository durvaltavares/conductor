// Shared by manual commands and the supervisor. Locks and confirmations expire on restart.
const active = new Map<string, Promise<void>>();
const waiting = new Set<string>();
export const commandHasWaitingAgent = (projectId: string) => waiting.has(projectId);
export const commandAgentWaiting = (projectId: string) => waiting.add(projectId);
export const projectCommand = (projectId: string) => active.get(projectId);

export function reserveProjectCommand(projectId: string): (() => void) | null {
  if (active.has(projectId)) return null;
  let done!: () => void;
  active.set(projectId, new Promise((resolve) => { done = resolve; }));
  return () => { active.delete(projectId); waiting.delete(projectId); done(); };
}
