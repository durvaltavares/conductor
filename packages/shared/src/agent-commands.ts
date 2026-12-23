export const AGENT_COMMANDS = ['finalize', 'finalize-deploy', 'finalize-all', 'finalize-all-deploy', 'deploy', 'cleanup', 'preview-cleanup'] as const;
export type AgentCommand = (typeof AGENT_COMMANDS)[number];

export const RELEASE_PERMISSIONS = {
  finalize: 'Allow Finalize',
  deploy: 'Allow Deploy',
  cleanup: 'Allow Safe Cleanup',
} as const;
export type ReleasePermission = keyof typeof RELEASE_PERMISSIONS;
export const RELEASE_TOOLS = ['command_finalize', 'command_deploy', 'command_preview_cleanup', 'command_safe_cleanup', 'command_status'] as const;
export type ReleaseTool = (typeof RELEASE_TOOLS)[number];
export const supportsAgentRelease = (provider?: string): boolean => !provider || provider === 'claude' || provider === 'codex';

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
  source?: CommandBranch;
  eligible: CommandBranch[];
  skipped: { branch: string; why: string }[];
  reason: string | null;
  cleanupAfter?: true;
}
export interface CommandRun {
  id: string;
  plan: CommandPlan;
  state: 'awaiting_approval' | 'queued' | 'running' | 'done' | 'failed' | 'interrupted';
  current: string | null;
  report: string[];
}

export const COMMAND_GUIDANCE_KEY = 'conductor.agentCommandGuidance';
export const COMMAND_SAFETY = 'For an explicit finalize, deploy or cleanup request, use Conductor’s command_finalize, command_deploy or command_safe_cleanup tool. Preview with command_preview_cleanup; preview grants no permission to clean. Request only the steps the user asked for. When a tool returns a receipt, yield so the job can settle and use command_status for the outcome. Use the Commands bar if agent tools are unavailable. Never use shell or Git tools to bypass scoped commands or delete branches or worktrees.';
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
