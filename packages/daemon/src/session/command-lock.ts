// Shared by manual commands and the supervisor. Locks and confirmations expire on restart.
//
// Amendment 251: who waits for a project's command is kept by agent, with why, and never what a
// message says. Waiting is interest, not a conflict: the command goes on, and the waiters start
// when it settles. Cleanup keeps the worktrees they need.
export type CommandWait = 'message' | 'launch' | 'resume' | 'slot' | 'manual';

const active = new Map<string, { done: Promise<void>; deploys: boolean }>();
const waiting = new Map<string, Map<string, CommandWait>>();

export const commandHasWaitingAgent = (projectId: string) => (waiting.get(projectId)?.size ?? 0) > 0;
/** The agents waiting for `projectId`'s command to settle, in the order they began to wait. */
export const commandWaiters = (projectId: string): string[] => [...(waiting.get(projectId)?.keys() ?? [])];
export function commandAgentWaiting(projectId: string, agentId: string, why: CommandWait): void {
  const agents = waiting.get(projectId) ?? new Map<string, CommandWait>();
  if (!agents.has(agentId)) agents.set(agentId, why);
  waiting.set(projectId, agents);
}
export const projectCommand = (projectId: string) => active.get(projectId)?.done;
/** Whether the command `projectId` is running deploys, so a message can say it waits for a deployment. */
export const projectCommandDeploys = (projectId: string) => active.get(projectId)?.deploys === true;

export function reserveProjectCommand(projectId: string, deploys = false): (() => void) | null {
  if (active.has(projectId)) return null;
  let done!: () => void;
  active.set(projectId, { done: new Promise((resolve) => { done = resolve; }), deploys });
  return () => { active.delete(projectId); waiting.delete(projectId); done(); };
}
