export const AGENT_COMMANDS = ['finalize', 'finalize-deploy', 'finalize-all', 'finalize-all-deploy', 'deploy', 'cleanup', 'preview-cleanup'] as const;
export type AgentCommand = (typeof AGENT_COMMANDS)[number];

export const COMMAND_LABELS: Record<AgentCommand, string> = {
  finalize: 'Finalize my branches',
  'finalize-deploy': 'Finalize my branches and deploy',
  'finalize-all': 'Finalize all project branches',
  'finalize-all-deploy': 'Finalize all and deploy',
  deploy: 'Deploy',
  cleanup: 'Safe cleanup',
  'preview-cleanup': 'Preview cleanup',
};

export interface CommandBranch { name: string; path: string; head: string; jobId: string; stagedPaths?: string[] }
export interface CommandPlan {
  command: AgentCommand;
  target: string;
  targetHead: string;
  destination: string | null;
  eligible: CommandBranch[];
  skipped: { branch: string; why: string }[];
  reason: string | null;
}
export interface CommandRun {
  id: string;
  plan: CommandPlan;
  state: 'running' | 'done' | 'failed' | 'interrupted';
  current: string | null;
  report: string[];
}

export const COMMAND_GUIDANCE_KEY = 'conductor.agentCommandGuidance';
export const COMMAND_SAFETY = 'For finalize, deploy or cleanup requests, use Conductor’s scoped Commands. Ask the user to use the relevant command if it is unavailable to you. Preserve shared, ambiguous, dirty and unmerged work. Never use shell or Git tools to bypass these safeguards or to delete branches or worktrees.';
export const DEFAULT_COMMAND_GUIDANCE = 'Check Preview cleanup and review the target, skipped branches and final report before taking any further action.';
export const deploymentKey = (projectId: string) => `conductor.deployment.${projectId}`;

export function commandDeployment(raw: string | null | undefined): { destination: string; command: string; verify: string } | null {
  try {
    const p = JSON.parse(raw ?? 'null');
    return p && ['destination', 'command', 'verify'].every((k) => typeof p[k] === 'string' && p[k].trim() && p[k].length <= 2000)
      ? { destination: p.destination.trim(), command: p.command.trim(), verify: p.verify.trim() } : null;
  } catch {
    return null;
  }
}
