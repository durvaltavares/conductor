export const AGENT_COMMANDS = ['finalize', 'finalize-deploy', 'finalize-all', 'finalize-all-deploy', 'deploy', 'cleanup', 'preview-cleanup'] as const;
export type AgentCommand = (typeof AGENT_COMMANDS)[number];

/**
 * Amendment 251: the standing grants an agent runs these operations under when you ask, with no
 * approval. The keys are the stored `Autonomy.release` keys (`finalize` is the merge); push is the
 * agent's GitHub switch (Codex) or its git push guardrail (Claude), named `PUSH_PERMISSION`.
 */
export const RELEASE_PERMISSIONS = {
  commit: 'Allow Commit',
  project: 'Allow Project-Wide Releases',
  finalize: 'Allow Branch Merges by Agents',
  deploy: 'Allow Production Deployments by Agents',
  cleanup: 'Allow Safe Cleanup by Agents',
} as const;
export const RELEASE_STEPS = ['commit', 'merge', 'push', 'deploy', 'cleanup'] as const;
export type ReleaseStep = typeof RELEASE_STEPS[number];
export type ReleasePermission = keyof typeof RELEASE_PERMISSIONS;
export const PUSH_PERMISSION = 'Allow GitHub Push by Agents';
/** What each grant permits, said on its control: on, it runs when you ask, with no further approval. */
export const GRANT_HINTS: Record<ReleasePermission | 'push', string> = {
  commit: 'Commit reviewed changes locally when you ask, with no further approval. Does not push.',
  project: 'Coordinate eligible jobs in this project when you ask, with no further approval. Each step requires its own grant.',
  push: 'On, the agent may push to the project’s origin when you ask, with no further approval.',
  finalize: 'On, the agent may merge its branches into the integration target when you ask, with no further approval. It does not push, deploy or delete.',
  deploy: 'On, the agent may run the project’s configured deployment and verification when you ask, with no further approval.',
  cleanup: 'On, the agent may remove its verified merged, clean and idle branches and worktrees when you ask, with no further approval.',
};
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

export interface CommandBranch { name: string; path: string; head: string; jobId: string; ownerId?: string; stagedPaths?: string[] }
export type ReleaseScope = 'job' | 'project';
export interface ScopedRelease {
  scope: ReleaseScope;
  steps: ReleaseStep[];
  exclude?: ReleaseStep[];
  /** Set only by the daemon for a named project request. */
  coordinator?: { agentId: string; sequence: number; project: string; ownerSequence: number };
}
export interface CommandPlan {
  workflow?: boolean;
  request?: ScopedRelease;
  requester?: { agentId: string; jobId: string; projectId: string; name: string };
  originBefore?: string;
  waiting?: string[];
  owners?: CommandBranch[];
  configuration?: string;
  instruction?: number;
  checkpoints?: Record<string,string>;
  automatic?: { jobId: string; sequence: number; steps: string[] }[];

  command: AgentCommand;
  target: string;
  targetHead: string;
  destination: string | null;
  /** Absent on legacy plans and projects using the default. */
  deployTimeoutMinutes?: number;
  source?: CommandBranch;
  eligible: CommandBranch[];
  skipped: { branch: string; why: string }[];
  reason: string | null;
  cleanupAfter?: true;
  /** Amendment 251: an agent's finalize pushes only when asked (or when it deploys). Absent: it pushes, as before. */
  push?: boolean;
}
export interface CommandRun {
  progress?: {
    commits: Record<string,string>;
    merges: Record<string,string>;
    target: string;
    tested?: string;
    verified?: string;
    cleaned: string[];
    retries: number;
  };
  id: string;
  plan: CommandPlan;
  state: 'awaiting_approval' | 'queued' | 'running' | 'done' | 'failed' | 'interrupted';
  current: string | null;
  check?: { stage: string; startedAt: string; limitMinutes: number; elapsedMs?: number };
  report: string[];
  /** Amendment 251: the deployment command was started, and it passed. Absent on older reports. */
  deployStarted?: true;
  deployed?: true;
  /** Amendment 252: the project's deployment reservation this run holds, until it is accounted for. */
  reservation?: DeployReservation;
}

/** A process as the kernel knows it (Amendment 252): its pid, its start in clock ticks since boot, and the boot. */
export interface WorkerIdentity { pid: number; start: string; boot: string }

/**
 * Amendment 252: kept in a deploying run's own result from just before the external deployment starts
 * until it is accounted for. While one is not, no other deployment of the project starts, by any path,
 * across restarts. Mutual exclusion only: it grants and approves nothing.
 */
export interface DeployReservation {
  revision: string;
  destination: string;
  phase: 'deploying' | 'verifying' | 'uncertain' | 'settled';
  since: string;
  /** A fingerprint of the approved deployment configuration: recovery verifies with that one, or not at all. */
  config: string;
  /** The process the deployment ran in, once started. */
  worker?: WorkerIdentity;
  /** How it was accounted for: its verification passed, or you reviewed it and released it. */
  settled?: 'completed' | 'verified' | 'reviewed';
}

/** Whether a reservation still holds the project's deployments (Amendment 252). */
export const reservationHolds = (r: DeployReservation | undefined): boolean => !!r && r.phase !== 'settled';


/**
 * What a deployment that did not end cleanly did, in words (Amendment 251): deployed but not verified,
 * maybe deployed, or nothing deployed. Null when it finished, or for a command that deploys nothing.
 */
export function workflowStatus(run: CommandRun): string | undefined {
  if (!run.plan.workflow && run.reservation?.config !== 'environment:workflow') return;
  if (run.state === 'queued') return 'Queued';
  if (run.state === 'running') return 'Running';
  if (run.reservation?.settled === 'completed' || run.reservation?.settled === 'verified') return 'Verified';
  if (run.deployed) return 'Deployed, verification failed';
  if (run.state === 'interrupted') return 'Interrupted';
  if (run.report.some(line => /permission denied|turn on .allow/i.test(line))) return 'Permission denied';
  return run.deployStarted ? 'Deployment failed' : 'Stopped before deployment';
}

export function deployOutcome(run: Pick<CommandRun, 'state' | 'deployStarted' | 'deployed'> & { plan: Pick<CommandPlan, 'command'> }): string | null {
  if (run.state !== 'failed' && run.state !== 'interrupted') return null;
  if (run.deployed) return 'Deployed, but verification did not complete. Check the live revision before you retry.';
  if (run.deployStarted) return 'The deployment did not finish and may have changed the live service. Check the live revision before you retry.';
  return run.plan.command === 'deploy' || run.plan.command.endsWith('-deploy') ? 'Nothing was deployed: it stopped before the deployment ran.' : null;
}

export const PRINCIPLES_KEY = 'conductor.operatingPrinciples';
export const DEFAULT_PRINCIPLES = `The user determines permissions and acceptable risk. Honor current grants and never ask again for a permission already granted.
Accept natural language. Respect explicit exclusions and never reintroduce procedures or restrictions the user rejected.
Preserve existing functionality, permissions, conversations and user decisions across sessions and upgrades. Never silently remove, hide or disable capabilities.
Resolve routine technical problems autonomously. Ask only for a genuine decision, missing authorization or an unresolved blocker.
Continue unfinished work from verified results. Check interrupted operations before retrying and never duplicate completed work.`;

/** A job has one owner when every other member is a helper of that lead. */
export function releaseLead<T extends { id: string; parentId?: string | null }>(members: readonly T[]): T | undefined {
  const lead = members.find(a => !a.parentId);
  return lead && members.every(a => a === lead || a.parentId === lead.id) ? lead : undefined;
}

export const COMMAND_GUIDANCE_KEY = 'conductor.agentCommandGuidance';
export const RELEASE_GUIDANCE = 'Interpret the user’s intent in context, including exclusions, project names and file scope. Never treat a question or quoted example as authorization. For an explicit release use command_finalize once with steps containing exactly the requested commit, merge, push, deploy and cleanup operations. Use scope job for my branch (default), project only when asked to coordinate across branches. For multiple explicitly named repositories pass their names together in projects and report each result. Commit with push and no merge publishes the owned job branch. Push alone publishes the integration target. Omit excluded steps and list excluded automatic steps in exclude. Helpers leave releases to their lead. Preview with preview=true if useful. Never infer push from merge or deployment. For a standalone deploy or cleanup without exclusions use command_deploy, command_safe_cleanup and command_preview_cleanup tools. They run at once under the permissions the user gave you, with no approval to wait for, and return the result; if a result says running, follow it with command_status and wait. A missing permission is a hard denial: name it and stop. Request only the steps the user asked for; a preview grants nothing. Never use shell or Git tools to bypass these tools or to delete branches or worktrees.';
export const commandInstructions = (principles = DEFAULT_PRINCIPLES) => [principles, RELEASE_GUIDANCE].join('\n\n');
export const COMMAND_SAFETY = commandInstructions();
export const DEFAULT_COMMAND_GUIDANCE = 'Check Preview cleanup and review the target, skipped branches and final report before taking any further action.';
export const deploymentKey = (projectId: string) => `conductor.deployment.${projectId}`;

export const DEFAULT_DEPLOY_MINUTES = 30;
export const MAX_DEPLOY_MINUTES = 180;

export interface DeploymentConfig {
  destination: string;
  command: string;
  verify: string;
  deployTimeoutMinutes?: number;
}

export function commandDeployment(raw: string | null | undefined): DeploymentConfig | null {
  try {
    const p = JSON.parse(raw ?? 'null');
    const minutes = p?.deployTimeoutMinutes;
    if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_DEPLOY_MINUTES)) return null;
    return p && ['destination', 'command', 'verify'].every((k) => typeof p[k] === 'string' && p[k].trim() && p[k].length <= 2000)
      ? { destination: p.destination.trim(), command: p.command.trim(), verify: p.verify.trim(),
          ...(minutes === undefined ? {} : { deployTimeoutMinutes: minutes }) } : null;
  } catch {
    return null;
  }
}

/** An operator's immutable manifest. Commands are content digests, never shell input. */
export interface EnvironmentGrant {
  projectId: string;
  agentId: string;
  jobId: string;
  actionId: string;
  actionNumber: number;
  actionUpdatedAt: string;
  host: string;
  instance: string;
  region: string;
  identity: string;
  deployDigest: string;
  verifyDigest: string;
  repositories: { directory: string; branch: string; revision: string }[];
}

// A direct Workflow DEV deployment can belong to the chat alone. A stored
// environment grant always retains its required Action identity.
export type DeploymentScope = EnvironmentGrant | (Omit<EnvironmentGrant, 'actionId' | 'actionNumber' | 'actionUpdatedAt'> & {
  actionId: null; actionNumber: null; actionUpdatedAt: null;
});

export const NO_ENVIRONMENT_GRANT = 'No environment grant for this agent and job.';
export interface DeployEligibility {
  agentId: string;
  agentName: string;
  projectId: string;
  projectName: string;
  jobId: string;
  actionNumber?: number;
  general: boolean;
  source: 'environment' | 'general' | 'none';
  target: string | null;
  revision: string | null;
  approved: DeploymentScope | null;
  candidate: DeploymentScope | null;
  reasons: string[];
  denials: { seq: number; ts: string; agentId: string; jobId: string }[];
}
/** Where a deployment's permission comes from, as a person reads it. The standard grant is the usual one. */
export const DEPLOY_SOURCES: Record<DeployEligibility['source'], string> = {
  general: RELEASE_PERMISSIONS.deploy, environment: 'environment grant', none: 'none',
};
