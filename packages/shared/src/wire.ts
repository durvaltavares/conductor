/**
 * Wire types — REST request/response bodies and WebSocket frames.
 *
 * FROZEN CONTRACT (W0). Read-only for all tracks.
 *
 * Endpoint ownership (one route file per track, auto-globbed — no shared
 * route table to conflict on):
 *   W0        GET  /api/health                     routes/health.ts
 *   Track A   /api/projects /api/jobs /api/agents /api/requests
 *                                                 routes/session.ts
 *   Track C   /api/jobs/:jobId/{tree,file,diff}   routes/workspace.ts
 *   Track D   /api/jobs/:jobId/{servers,console}  routes/preview.ts
 *             /preview/:jobId/*  (reverse proxy)
 */

import type {
  AgentRole,
  AgentStatus,
  BlockMode,
  DaySpend,
  Decision,
  Event,
  PendingRequest,
} from './events.js';
import type { WhenDone, WhenDoneStep } from './whendone.js';

// ─────────────────────────────────────────────────────────────────────────────
// Domain entities
// ─────────────────────────────────────────────────────────────────────────────

export interface Project {
  id: string;
  name: string;
  /** Absolute path to the repo root. */
  path: string;
  defaultBranch: string;
  createdAt: string;
  /**
   * The project's directories after `path`, absolute, in the order they were added
   * (Amendment 39). Agents start in `path` and can reach these too; the Files screen
   * shows `path` and these, and nothing else. Absent from an older daemon.
   */
  extraDirs?: string[];
  /** Your notes on it, newest first (Amendment 55). Absent when there are none. */
  notes?: ProjectNote[];
  /**
   * Its monthly budget in dollars (Amendment 182), set on the Fleet card's edit form. Absent, or
   * null, when it has none. It only warns: this local month's spend reaching it is a
   * `monthly_budget` alert, and nothing stops.
   */
  monthlyBudgetUsd?: number | null;
  /**
   * The colour of its bar (Amendment 210): a key of `PROJECT_COLORS`, never a colour, set on the
   * Fleet card's edit form. Absent, or null, for auto: the web picks one (lib/projectColor.ts).
   */
  color?: ProjectColor | null;
  /**
   * The command the when-done Test step runs in a job's worktree (Amendment 219), set on the Fleet
   * card's edit form: `make test`, `npm test`. Run with your login shell, as the terminal is.
   * Absent, or null, when it has none, and the Test step can't run.
   */
  testCommand?: string | null;
  /** Its Actions (Amendment 224): groups sorted by name, each with its items in order. Absent when there are none. */
  actions?: ActionGroup[];
}

/**
 * Amendment 224. An action's status. You make it `new`; giving it to an agent makes it `assigned`;
 * only the agent makes it `active` (its `action_next`) and `closed` (its `action_close`). You can put
 * it on `hold` and take it off, and reopen a closed one, which makes it `new` again.
 */
export type ActionStatus = 'new' | 'assigned' | 'active' | 'hold' | 'closed';
export const ACTION_STATUSES: readonly ActionStatus[] = ['new', 'assigned', 'active', 'hold', 'closed'];

/**
 * A group's status, never stored: `hold` when you held it, `done` when it has items and all are
 * closed, `active` while its agent is working on one of them, `new` otherwise (`actionGroupStatus`).
 */
export type ActionGroupStatus = 'new' | 'active' | 'hold' | 'done';

/** An Action owner without a live turn or an automatic start already queued. */
export function actionAgentIdle(status: AgentStatus): boolean {
  return status === 'done' || status === 'failed' || status === 'stopped' || status === 'paused';
}

/** Read the current Action and the remaining queue in scheduler order, without claiming work.
 * The caller supplies one owner's items in group/position order and the daemon's dependency results. */
export function actionSequence<T extends { status: ActionStatus }>(
  ordered: readonly T[], held: (item: T) => boolean, waiting: (item: T) => boolean,
) {
  const available = ordered.filter(item => !held(item) && !waiting(item));
  return {
    active: available.find(item => item.status === 'active'),
    ready: available.filter(item => item.status === 'assigned'),
  };
}

export type ActionDependencies = number[] | 'group';

/** One thing to do (Amendment 224). */
export interface ActionItem {
  id: string;
  groupId: string;
  /** Its #, per project, as people and agents call it: `#12`. */
  number: number;
  name: string;
  description: string;
  /** 1 is the highest, 5 the lowest. It says how much it matters; the order is what an agent follows. */
  priority: number;
  status: ActionStatus;
  /** The agent it is given to, alone or with its group. Absent when it is given to none. */
  agentId?: string;
  /** What the agent said when it closed it. */
  closeSummary?: string;
  /** Latest release receipt associated with this Action. */
  release?: { id: string; agentId: string; state: import('./agent-commands.js').CommandRun['state'] };
  /**
   * Amendment 231: why it is blocked, in its agent's words, when the agent called `action_blocked`. A
   * blocked item is on hold, so its agent went on to its next; it reads as Blocked until it comes off hold.
   */
  blockedReason?: string;
  dependencies?: ActionDependencies;
  waitingOn?: number[];
  createdAt: string;
  updatedAt: string;
}

/** A named list of actions in a project (Amendment 224). */
export interface ActionGroup {
  id: string;
  projectId: string;
  name: string;
  /** Read from its items and `held`; see ActionGroupStatus. */
  status: ActionGroupStatus;
  held: boolean;
  /** The one agent the whole group is given to. Absent when none is. */
  agentId?: string;
  /** In the order an agent works them in. */
  items: ActionItem[];
  createdAt: string;
  updatedAt: string;
}

/** The longest action name and description the daemon takes. */
export const ACTION_NAME_MAX = 200;
export const ACTION_DESCRIPTION_MAX = 8000;

/**
 * A group's status from its parts (Amendment 224). Pure and shared, so the daemon stores no copy
 * and the web reads it the same way.
 */
export function actionGroupStatus(held: boolean, items: readonly Pick<ActionItem, 'status'>[]): ActionGroupStatus {
  if (held) return 'hold';
  if (items.length > 0 && items.every((i) => i.status === 'closed')) return 'done';
  if (items.some((i) => i.status === 'active')) return 'active';
  return 'new';
}

/** Whether you can still change an item's name, description and priority: only while new or assigned. */
export function actionEditable(status: ActionStatus): boolean {
  return status === 'new' || status === 'assigned';
}

/** A closed Action keeps its agent for attribution. That is no longer an assignment. */
function actionAssignmentRefusal(item: Pick<ActionItem, 'number' | 'status' | 'agentId'>, operation: 'deleting' | 'moving'): string | null {
  if (item.status === 'active') return `#${item.number} is active. Unassign it or let the agent finish before ${operation}.`;
  if (item.status === 'assigned' || (item.status !== 'closed' && item.agentId)) {
    return `#${item.number} is assigned. Unassign it before ${operation}.`;
  }
  return null;
}

export function actionDeleteRefusal(item: Pick<ActionItem, 'number' | 'status' | 'agentId'>): string | null {
  return actionAssignmentRefusal(item, 'deleting');
}

export function actionMoveRefusal(item: Pick<ActionItem, 'number' | 'status' | 'agentId'>): string | null {
  return actionAssignmentRefusal(item, 'moving');
}

export function actionGroupDeleteRefusal(group: Pick<ActionGroup, 'agentId' | 'items'>): string | null {
  if (group.agentId) return 'This group is assigned. Unassign the group before deleting.';
  return group.items.map(actionDeleteRefusal).find((reason) => reason !== null) ?? null;
}

/**
 * The keys a project's bar can have (Amendment 210). Each is a `--proj-<key>` token (tokens.css) in
 * both themes. The daemon refuses any other at PATCH /api/projects/:id; the order is auto's order.
 */
export const PROJECT_COLORS = ['sky', 'mint', 'plum', 'yellow', 'blue', 'pink', 'indigo', 'magenta'] as const;
export type ProjectColor = (typeof PROJECT_COLORS)[number];

/** A note you keep on a project, to track where you are (Amendment 55). */
export interface ProjectNote {
  id: string;
  projectId: string;
  text: string;
  createdAt: string;
  updatedAt: string;
  /** When it's due, as a local date `YYYY-MM-DD` (Amendment 63). Absent: no date. */
  due?: string;
  /** When it was ticked done. Absent: not done. */
  doneAt?: string;
  /**
   * Amendment 214. The agent whose screen it was typed on, and that agent's role as it read then
   * (`developer`), which still reads once the agent is removed. Both absent for a note typed on a
   * Fleet card or the Project screen, and for every note from before this. Set only when the note
   * is made; a change never moves them.
   */
  agentId?: string;
  agentLabel?: string;
}

/** The longest note the daemon takes. */
export const NOTE_MAX = 4000;

/**
 * Isolation for a job's writes.
 *
 * DECIDED (PLAN.md §11.1): one worktree per JOB, not per agent. Agents inside a
 * job are coordinated — sequential handoff, or disjoint file scopes enforced by
 * an Edit(path) deny rule. Worktree-per-agent makes merge conflicts the product;
 * a shared checkout corrupts silently.
 */
export type Isolation = 'worktree' | 'branch' | 'in_place';

export interface Job {
  id: string;
  projectId: string;
  /** The human's original instruction. */
  prompt: string;
  isolation: Isolation;
  /** Absolute path agents actually work in. Equals project.path for in_place. */
  worktreePath: string;
  branch: string;
  status: AgentStatus;
  createdAt: string;
  endedAt: string | null;
  /** Pause the job when cumulative cost crosses this. null = uncapped. */
  budgetUsd: number | null;
  /**
   * The name its stack heading shows instead of the prompt. Present only when you gave
   * one; clearing it restores the prompt. Only a label: the instruction is untouched.
   */
  name?: string;
  /**
   * The schedule that started it (Amendment 211), present only when one did. It stays when the
   * schedule is cancelled, so the job can still say it came from one.
   */
  recurringId?: string;
  /**
   * Present when the job keeps the setup it was launched from (Amendment 216): every Spawn launch
   * and recurring run from then on. Such a job can be repeated with `fromJobId`.
   */
  repeatable?: true;
}

export interface Agent {
  /** A reading persona or role pinned by Edit Agent. */
  editReadOnly?: true;
  id: string;
  jobId: string;
  projectId: string;
  role: AgentRole;
  model: string;
  /** SDK session id, once known. Needed for options.resume. */
  sdkSessionId: string | null;
  status: AgentStatus;
  blockMode: BlockMode | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** Agent ids that must reach 'done' before this one starts. */
  dependsOn: string[];
  /**
   * How much rope this agent has. Amendment 7 — the `agents.autonomy` column and
   * the fixtures both carried this from the start, but the shared type did not,
   * so Track B had to read it defensively off an object the contract said had no
   * such field. The UI needs it to render the autonomy pills honestly.
   */
  autonomy: Autonomy;
  startedAt: string | null;
  endedAt: string | null;
  /**
   * Amendment 51. How many helpers this agent may start — an orchestrator has one or more
   * — and, on a helper, the orchestrator that started it. Optional so recordings from
   * before still replay.
   */
  helperCap?: number;
  parentId?: string | null;
  /**
   * Amendment 74: the engine it runs on — `copilot` or `openrouter`. Absent is `claude`,
   * which every agent from before this is.
   */
  provider?: string;
  /**
   * Amendment 120. True while the agent is `done` but held for not handing off (Amendment
   * 104): it ended its turn without calling `hand_off`, so the agents after it have not
   * started. Present only when true, so every other agent's shape is what it was. It is what
   * `rerunPlan` reads to refuse a re-run, and what Fleet and the Project lane read to show
   * "not handed off".
   */
  handoffHeld?: boolean;
  /**
   * Amendment 128. The roles an orchestrated stack's orchestrator may start (`developer`,
   * `reviewer`, …), by id: it is what marks the agent as the orchestrator of an orchestrated
   * stack, on Fleet, the Project lanes and the Agent tabs. Present only on such an agent, so
   * every other agent's shape is what it was. The roles' system prompts and rope stay off the
   * wire, as a persona's do.
   */
  pipelineRoles?: string[];
  /**
   * Amendment 166. The headings its hand-off closes with, read from the system prompt it was
   * launched with (`closingHeadingsOf`): what `hand_off` checks its summary for, and what the
   * hand-off card in Needs You checks a person's draft for. Present only when there are some,
   * so every other agent's shape is what it was. The prompt itself stays off the wire.
   */
  closingHeadings?: string[];
  /**
   * Amendment 129. What the agent has spent TODAY, stamped with the day it is for: the figure
   * its budget (`autonomy.budgetUsd` or `budgetTokens`) is read against. `costUsd` stays the
   * agent's lifetime spend and is no longer what the budget counts. `agentBudget` (budget.ts)
   * reads this when the stamp is the day the caller passes and reads 0 when it is older, so
   * a page left open past midnight shows the new day's zero before the daemon says a word.
   * Absent reads as 0: an agent from before this, or a recording, has spent nothing today.
   */
  spentToday?: DaySpend;
  /**
   * Amendment 184. The name you gave it, which the navigator and the Agent tabs show in place
   * of its role. Present only when you gave one, so every other agent's shape is what it was.
   * Only a label: `role` is still what it is.
   */
  name?: string;
  /**
   * Amendment 193. The seq of the agent's latest reply: the last `text` event of a run that ended
   * on prose, after its last tool call or ask. It is the key the transcript ticks that reply read
   * by, and what the navigator and the Agent tabs read to say **to read** without loading the
   * transcript. Absent until it has replied, and from a daemon before this.
   */
  replySeq?: number;
  /**
   * Amendment 205. When a paused agent wakes by itself, an ISO instant: you paused it until then.
   * The daemon resumes it once it has passed, as ▶ resume would. Present only while it is paused
   * with one; a pause for the fleet hold or a model that can't be reached never has one.
   */
  resumeAt?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Spawning work  (Track A · screen 7)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How hard the model thinks. The SDK's own `EffortLevel`, mirrored rather than
 * reinterpreted — `'high'` is its default and ours.
 */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** How much rope an agent gets. Maps onto SDK permission options. */
export interface Autonomy {
  /** SDK permissionMode. */
  mode: 'default' | 'acceptEdits' | 'plan' | 'dontAsk' | 'bypassPermissions' | 'auto';
  /** Codex can use repository-scoped GitHub tools. Defaults to off. */
  allowGithub?: boolean;
  /** One-shot release authorization is required separately. */
  release?: Partial<Record<import('./agent-commands.js').ReleasePermission, true>>;
  /** Allow outbound shell networking for this Codex agent. Defaults to off. */
  allowNetwork?: boolean;
  /** SDK allowedTools. */
  allowedTools: string[];
  /** SDK disallowedTools. Survives every mode — the real safety net. */
  disallowedTools: string[];
  /**
   * The agent's budget in dollars, PER DAY (Amendment 129): what it may spend today before it
   * is warned, and twice that stops it. It went back to zero at midnight; it was a lifetime
   * cap before (Amendments 77, 124).
   */
  budgetUsd: number | null;
  /**
   * Amendment 77: the same budget in input plus output tokens, per day since Amendment 129
   * (it was a lifetime cap), for an engine that can't say what a run cost in dollars
   * (`ProviderInfo.capabilities.costUsd` false). Such an agent takes this and not `budgetUsd`;
   * a Claude agent takes `budgetUsd` and not this. Optional, so absent is uncapped and every
   * agent from before it reads as it did.
   */
  budgetTokens?: number | null;
  /**
   * SDK `effort`. Optional because agents created before this field existed have no
   * value stored, and absent must keep meaning "whatever the SDK defaults to" rather
   * than silently becoming 'low'.
   */
  effort?: EffortLevel;
  /**
   * What its job does by itself when it settles `done` (Amendment 219): commit, test, merge, push,
   * clean up, in that order, each only when the one before it went through or was off. A step runs
   * when any agent of the job has it on, and only for a job isolated in a worktree of its own
   * (finish.ts). Optional; absent is all off. Amendment 144's `mergeWhenDone: true`, still stored
   * on older agents, reads as `{ merge: true, cleanup: true }` (`normaliseAutonomy`, whendone.ts);
   * nothing writes it any more.
   */
  whenDone?: WhenDone;
}

export interface AgentSpec {
  stackLink?: { stackId: string; rowId: string };
  /** Optional display name, independent of role and dependency wiring. */
  name?: string;
  role: AgentRole;
  model: string;
  /** Extra instruction appended to the job prompt for this role. */
  brief?: string;
  /** Roles that must finish first. Resolved to agent ids on creation. */
  dependsOnRoles?: AgentRole[];
  autonomy: Autonomy;
  /**
   * Put several agents on this role (Amendment 51): this one orchestrates, and may start
   * up to this many helpers. 0 or absent for an ordinary agent; at most HELPERS_MAX, or with
   * `helperRoles` (Amendment 128) at least 1 and at most PIPELINE_HELPERS_MAX (Amendment 151).
   * Spawn sends `pipelineHelperCap` for those unless the launch chose another number.
   */
  helpers?: number;
  /**
   * Amendment 228. The model this orchestrator's helpers run on, a second model of its own engine:
   * on Codex, another ChatGPT model, so the orchestrator plans on one and its helpers do the work on
   * another. Needs `helpers` above 0. Absent: they run on its own `model`, as they always did.
   */
  helperModel?: string;
  /**
   * From its persona (Amendment 68). `persona` is the persona's id, for the record.
   * `systemPrompt` is appended to Claude Code's own; `skills` are the skills its session
   * may use, preloaded — absent means Claude Code's defaults. All three are kept on the
   * agent, so a resume or a wake runs with what it launched with.
   */
  persona?: string;
  systemPrompt?: string;
  skills?: string[];
  /** The engine (Amendment 74): `claude` (the default), `copilot` or `openrouter`. */
  provider?: string;
  /**
   * Amendment 128. Makes this agent the orchestrator of an orchestrated stack: the roles it
   * may start, each with what a helper of that role runs with. `start_helper` takes one of
   * their ids as its `role`, and refuses any other. Needs `helpers` above 0, which is how many
   * helpers it may start in all, send-backs included (`pipelineHelperCap` unless the launch chose
   * another, up to PIPELINE_HELPERS_MAX). Send-backs are counted per lane: a role and the `name`
   * `start_helper` was given (Amendment 151).
   */
  helperRoles?: HelperRole[];
}

/**
 * One role an orchestrated stack's orchestrator may start (Amendment 128), as Spawn resolved it
 * at launch. Copied into the orchestrator's row, as a persona's fields are copied into an
 * agent's, so a later edit of a persona or a tier changes nothing about a stack that is running.
 */
export interface HelperRole {
  /** The role's name, which is its persona's id: `developer`. Lowercase letters, digits and dashes. */
  id: string;
  /** The tier it was listed on, when the engine has tiers (Claude). Spawn lets you change it per role. */
  tier?: ModelTier;
  /** The exact model id its helpers run on: what the tier meant at launch. */
  model: string;
  /** What the role is for, from its persona: part of every helper's brief. */
  brief?: string;
  /** The persona's system prompt and skills, which its helpers run with (Amendment 68, 126). */
  systemPrompt?: string;
  skills?: string[];
  /**
   * Its rope, pinned the way Spawn pins that role: a reading role has the write tools denied and
   * nothing auto-approved. The daemon checks it with `readOnlyRefusal` when it is launched and
   * again when a helper is started.
   */
  autonomy: Autonomy;
  /**
   * What each tier meant at launch, so the orchestrator can ask for a cheaper one than listed
   * (`start_helper`'s `tier`). Absent on an engine without tiers.
   */
  tiers?: Partial<Record<ModelTier, string>>;
}

export interface HelperSetup {
  helpers: number;
  helperModel: string | null;
  helperRoles: HelperRole[];
}

export const HELPERS_MAX = 8;

/** What GET /api/providers says about each engine (Amendment 74). */
export interface ProviderInfo {
  id: string;
  /** Null when it can launch agents; otherwise why not (no login, no key, not built). */
  unavailable: string | null;
  capabilities: {
    defer: boolean;
    resume: boolean;
    costUsd: boolean;
    effort: boolean;
    planMode: boolean;
    helperTools: boolean;
    githubTools?: boolean;
  };
}

export interface ClaudeSourceResponse {
  mode: 'gateway' | 'api' | 'subscription' | 'signed-out' | 'unknown';
  host: string | null;
  plan: string | null;
  platform: string | null;
}

export interface CopilotQuota {
  kind: string;
  remainingPercent: number | null;
  unlimited: boolean;
  resetsAt: string | null;
}

export interface OpenRouterKeyUsage {
  monthUsd: number | null;
  remainingUsd: number | null;
  limitUsd: number | null;
  reset: 'daily' | 'weekly' | 'monthly' | null;
}

/** Account allowance reported by Codex. Resets are ISO timestamps. */
export interface CodexUsageWindow {
  remainingPercent: number;
  durationMinutes: number | null;
  resetsAt: string | null;
  history?: AllowanceReading[];
}

export interface AllowanceReading {
  at: number;
  remaining: number;
}

export interface GatewayAllowanceHistory {
  /** Timestamp of the balance this history matches. */
  checkedAt: number;
  history: AllowanceReading[];
}

export interface CodexUsageResponse {
  windows: CodexUsageWindow[];
  checkedAt?: string;
  stale?: boolean;
}

export interface ClaudeUsageResponse {
  fiveHour: CodexUsageWindow | null;
  weekly: CodexUsageWindow | null;
  checkedAt: string | null;
  stale?: boolean;
}

export interface CreateJobRequest {
  projectId: string;
  prompt: string;
  /** Optional stack title, kept separate from the instruction. */
  name?: string;
  /** Explicitly create the stack queued until a user sends its first instruction. */
  waitForInstructions?: boolean;
  isolation: Isolation;
  /** Preset name for the UI's benefit; the daemon only reads `agents`. */
  preset?: string;
  agents: AgentSpec[];
  budgetUsd?: number | null;
  /**
   * Methodology (2), "new branch: <name>" (Amendment 115): the branch the job's worktree is
   * on. Only with `isolation: 'worktree'`; absent, it is `conductor/<jobId>` as before.
   */
  branch?: string;
}

export interface CreateJobResponse {
  job: Job;
  agents: Agent[];
}

/**
 * `POST /api/jobs/batch` (Amendment 181): several stacks from one Spawn launch, each its own
 * job. Every request is checked first, and a refusal of any makes none (400, or 409 for two
 * naming one branch). Then each is created in turn.
 */
export interface CreateJobsRequest {
  jobs: CreateJobRequest[];
}

/** One stack of a batch, numbered from 1 in the order asked: started, with its job, or failed, with why. */
export type StackLaunch = { stack: number; jobId: string } | { stack: number; error: string };

/**
 * 201 when every stack started; 207 when one failed after others had (a git error on stack
 * 2's branch), which are kept: a job that has started has already spent.
 */
export interface CreateJobsResponse {
  /** The jobs made, in the order asked. */
  jobs: CreateJobResponse[];
  /** Every stack asked for, in order. */
  stacks: StackLaunch[];
}

/**
 * `POST /api/jobs/:jobId/agents` (Amendment 89): one more agent in a job that is already
 * running, or finished (it reopens). The spec is checked as a launch's is, and
 * `dependsOnRoles` names roles already in the job. `feeds` names roles of agents in the job
 * that haven't started (queued, no session) that should now wait for this one as well —
 * inserting it in the middle.
 */
export interface AddAgentRequest extends AgentSpec {
  feeds?: AgentRole[];
}

export interface AddAgentResponse {
  agent: Agent;
  /** The agents named in `feeds`, now waiting for it too. */
  fed: Agent[];
}

/**
 * What `DELETE /api/agents/:id` did (Amendment 88). The agent is removed from the stack:
 * each agent that waited on it and hadn't started now waits on what it waited on
 * (`rewireOnRemoval`, stack.ts). `rewired` lists them with their new `dependsOn`.
 */
export interface RemoveAgentResponse {
  removed: string;
  rewired: { agentId: string; dependsOn: string[] }[];
}

export interface CreateProjectRequest {
  /** The MAIN folder: where agents work, and where worktrees are cut. */
  path: string;
  name?: string;
  /**
   * REFERENCED folders, added with the project in one step (Amendment 45). Agents can
   * read and edit them in place; they become `Project.extraDirs`. Every one is checked
   * before anything is created, so a typo in the third refuses the whole project rather
   * than leaving half of one behind.
   */
  dirs?: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Driving a live agent  (Track A · screens 3, 4)
// ─────────────────────────────────────────────────────────────────────────────

export interface SendMessageRequest {
  text: string;
  synthetic?: boolean;
  /** Browser-generated idempotency key for a direct /release command. */
  releaseRequestId?: string;
}

/**
 * POST /api/agents/:agentId/message. `sent` into a live run; `resumed` a finished or parked one
 * in a free slot; `queued` with every slot taken (Amendment 168): it waits as a `slot`
 * scheduled message, and goes when one frees. `deferred` (Amendment 251): it waits for the
 * project's running command (`waitingFor` says whether a deployment) or its job's when-done
 * steps, and goes once, in order, when they end.
 */
export interface SendMessageResponse {
  ok: true;
  delivery: 'sent' | 'resumed' | 'queued' | 'deferred';
  waitingFor?: 'deployment' | 'command' | 'finish';
  command?: import('./agent-commands.js').CommandRun;
}

/**
 * The 409 for a job whose folder is gone or is there already (Amendment 199), from POST
 * /api/agents/:agentId/message and POST /api/jobs/:jobId/folder. `folder_gone` with
 * `restorable` means that POST can recreate it; `folder_present` means it is there.
 */
export interface FolderRefusalBody {
  error: string;
  detail: string;
  code: 'folder_gone' | 'folder_present';
  jobId: string;
  restorable: boolean;
}

/**
 * Hand off for an agent that ended its turn without calling `hand_off` (Amendment 104):
 * the summary the agents after it are told, edited by the person.
 */
export interface HandOffRequest {
  summary: string;
}

/** The longest summary an agent or a person can hand off with, in characters. */
export const HANDOFF_SUMMARY_MAX = 20_000;

/**
 * The note on the `done` status event of an agent that ended its turn without handing off
 * (Amendment 104). The transcript reads it, so the two sides say it the same way.
 */
export const HANDOFF_HELD_NOTE = 'stopped without handing off';

/** The note on the `done` status event written when a person handed off for it. */
export const HANDOFF_BY_USER_NOTE = 'handed off by you';

export interface DecideRequest {
  decision: Decision;
}

export interface SetAutonomyRequest {
  autonomy: Partial<Autonomy>;
}

export interface SetAutonomyResponse {
  agentId?: string;
  jobId?: string;
  autonomy: Autonomy;
  /**
   * 'now' when a live run took everything the change made: its permission mode and effort;
   * else 'next run' (Amendment 178). The tool lists and the budget are always the next run's,
   * so a change to them is 'next run' even when the mode or effort in it went live.
   */
  appliesTo: 'now' | 'next run';
}

/**
 * Nicknames Claude Code resolves through `~/.claude/settings.json`. Conductor does not
 * store them: an agent keeps the exact id it was given, so what it runs on cannot change
 * under it when a setting or a gateway changes (Amendment 40). The daemon refuses these
 * as a model and says what each currently means.
 */
export const MODEL_NICKNAMES = ['default', 'best', 'opus', 'sonnet', 'haiku', 'opusplan'] as const;

/**
 * The class of model a preset wants for a role. Presets name a tier, not an id, because
 * ids differ per deployment; Spawn turns the tier into the exact id the catalog says it
 * means at launch, and that id is what the agent keeps.
 */
export type ModelTier = 'opus' | 'sonnet' | 'haiku';

export interface ModelOption {
  /** The exact id, passed to the SDK as `model` and stored on the agent. */
  id: string;
  /** A name for people: Claude Code's ("Opus 5.5") when it knows the model, else the id. */
  label: string;
  /** A Claude model. Anything else is served by the gateway but may not handle Claude Code's tools. */
  claude: boolean;
  /** The effort levels Claude Code says it takes, when Claude Code knows the model. */
  effortLevels?: EffortLevel[];
}

/** GET /api/models — what an agent can be given (Amendment 40). */
export interface ModelCatalog {
  /** Claude models first, in Claude Code's order; the rest by id. */
  models: ModelOption[];
  /** The exact id each tier means right now, when that model is in `models`. */
  tiers: Partial<Record<ModelTier, string>>;
  /**
   * Where `models` came from. 'gateway': the model API's own list of what it serves.
   * 'claude-code': the API could not be asked, so this is Claude Code's list, which
   * says what your settings name rather than what is live. 'none': neither answered.
   */
  source: 'gateway' | 'claude-code' | 'none';
  /** The API host that was asked. */
  host?: string;
  /** Why a source did not answer, in words. */
  note?: string;
  fetchedAt: string;
}

/**
 * GET /api/models?provider=<id> for any provider but `claude` (Amendment 78), whose
 * answer stays the ModelCatalog above. Ids are free-form — `anthropic/claude-sonnet-4.5`
 * on OpenRouter — and are kept exactly; the opus/sonnet/haiku tiers are Claude's alone.
 */
export interface ProviderModelList {
  provider: string;
  /** What the provider says it offers, in its order. Empty when it couldn't be asked. */
  models: { id: string; displayName: string; efforts?: string[] }[];
  /** Why the list is empty or partial, in words. Never a stack trace, never a key. */
  note?: string;
  fetchedAt: string;
}

export interface SetModelRequest {
  /** An exact id from GET /api/models — `?provider=` the agent's, when it isn't Claude. */
  model: string;
}

export interface SetModelResponse {
  model: string;
  /** 'now' when a live run switched for its next reply; else from the next run. */
  appliesTo: 'now' | 'next run';
}

// ─────────────────────────────────────────────────────────────────────────────
// Workspace  (Track C · screen 5)
// ─────────────────────────────────────────────────────────────────────────────

export interface FileNode {
  /** Worktree-relative POSIX path. */
  path: string;
  name: string;
  type: 'file' | 'dir';
  children?: FileNode[];
  /**
   * Populated when an agent has touched it this session. `deleted` (Amendment 29)
   * marks a path the tree keeps listing because its deletion is a change to review.
   */
  change?: { added: number; removed: number; created: boolean; at: string; deleted?: true };
  /** Set on a directory that is its own git repo: a nested clone or a submodule (Amendment 90). */
  repo?: { branch: string | null };   // null: detached HEAD, or no commits yet
}

export interface FileTreeResponse {
  root: FileNode;
  changedFiles: number;
  added: number;
  removed: number;
  /**
   * Set when the tree hit its entry cap and was cut short — the number of
   * entries omitted. The UI must show this; silent truncation in a file browser
   * makes someone believe a file does not exist.
   *
   * Added in Amendment 4. Track C had been smuggling the notice through as a
   * tree node with a NUL byte in its path (unopenable by construction, since
   * path validation rejects NUL before any fs call). That worked, but it was an
   * undocumented convention spanning two packages with no shared constant —
   * exactly what a later refactor deletes without knowing why it was there.
   */
  truncated?: number;
}

export interface FileContentResponse {
  path: string;
  /** Raw file text. */
  raw: string;
  /** Sanitized HTML, present only for markdown. */
  html?: string;
  /** Unified diff against HEAD, when the file is dirty. */
  diff?: string;
  /** ISO timestamp of last write, and which agent did it if known. */
  lastWriteAt?: string;
  lastWriteBy?: string;
  /**
   * The file is gone from the worktree, and `raw` is git's last copy of it — the
   * index's, else HEAD's. Amendment 29: before it, opening a deleted file that the
   * tree still listed was a 404, which reads as the viewer being broken.
   */
  deleted?: true;
  /** A read-only copy from this project branch after the job's worktree disappeared. */
  fallbackBranch?: string;
}

export interface WriteFileRequest {
  path: string;
  content: string;
  /**
   * Make a new file and refuse to replace one (Amendment 121). With it set, a name that
   * is taken, whether by a file, a folder or a link, is a 409 whose sentence ends
   * "already exists", and nothing is written. Without it the write replaces the file, as
   * editing always has. Missing folders are still made.
   */
  createOnly?: boolean;
}

/**
 * The rest of the verbs on a root (Amendment 138): a job's worktree at
 * `/api/jobs/:jobId/…`, or a project folder at `/api/projects/:projectId/dir/…?dir=`.
 * Every path is root-relative and crosses the same gate as a write: `..`, an absolute
 * path and anything under `.git` are a 400, and so is the root itself.
 *
 *   POST   …/folders              ← CreateFolderRequest → CreateFolderResponse (201)
 *   POST   …/rename               ← RenameRequest       → RenameResponse
 *   GET    …/entry?path=          → EntryResponse
 *   DELETE …/entry?path=[&recursive=1] → DeleteEntryResponse
 */
export interface CreateFolderRequest {
  /** Missing folders above it are made too. Anything already at the path is a 409. */
  path: string;
}

export interface CreateFolderResponse {
  /** The daemon's spelling of the path. */
  path: string;
}

export interface RenameRequest {
  /** A file or a folder. Missing is a 404. */
  from: string;
  /**
   * Taken is a 409, except by `from` itself under another case on a case-insensitive
   * filesystem (`readme.md` → `README.md`), which is a rename. A folder into itself is a 400.
   */
  to: string;
}

export interface RenameResponse {
  from: string;
  to: string;
  type: 'file' | 'dir';
}

/** What a delete would take, so the confirm can name it before anything goes. */
export interface EntryResponse {
  path: string;
  type: 'file' | 'dir';
  /** Files under it on disk, ignored ones included (1 for a file). */
  files: number;
  /** Folders under it, not counting itself. */
  folders: number;
  /** The count stopped at the daemon's ceiling: there are at least `files`. */
  capped?: true;
  /** How many of those files git tracks. Null when the root is not a git repo. */
  tracked: number | null;
}

export interface DeleteEntryResponse {
  path: string;
  type: 'file' | 'dir';
  /** Files that went with it (1 for a file). */
  files: number;
}

export interface DiffResponse {
  /** Unified diff for the whole worktree against HEAD. */
  diff: string;
  added: number;
  removed: number;
  files: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Preview  (Track D · screen 6)
// ─────────────────────────────────────────────────────────────────────────────

export interface DevServer {
  jobId: string;
  port: number;
  pid: number | null;
  /**
   * Which loopback family the server actually answered on.
   *
   * Added in Amendment 6. Dev servers frequently bind only `::1`: `localhost`
   * resolves to both families on macOS and the server picks one. An IPv4-only
   * probe then reports "no dev server" for a server that is serving perfectly —
   * indistinguishable from the frame-blocking failure this whole feature exists
   * to fix. Track D hit it mid-build; I reproduced it in my own verification
   * minutes after reading the report, and drew exactly the wrong conclusion
   * until I checked both families.
   *
   * Never hardcode `127.0.0.1` when probing or dialling. Probe both, remember
   * which answered, use that one.
   */
  host: '127.0.0.1' | '::1';
  /** Path served through the daemon's own origin — iframe THIS, not localhost:port.
   *  Cross-origin iframes break on X-Frame-Options; the proxy strips them. */
  proxyPath: string;
  startedByAgentId: string | null;
  detectedAt: string;
  alive: boolean;
}

export interface DevServersResponse {
  servers: DevServer[];
}

export interface ConsoleEntry {
  level: 'log' | 'warn' | 'error';
  text: string;
  at: string;
}

export interface PostConsoleRequest {
  entries: ConsoleEntry[];
}

/** Persisted console history for a job's preview. */
export interface ConsoleLogResponse {
  entries: ConsoleEntry[];
}

/** "Send these errors to the agent" — becomes a synthetic user turn. */
export interface SendConsoleToAgentRequest {
  agentId: string;
  entries: ConsoleEntry[];
}

/**
 * Amendment 6. Track D invented this shape because the contract froze the
 * request and not the response, then reported it rather than leaving an
 * undeclared type on the wire.
 *
 * `delivered: false` is the honest outcome while the receiving endpoint is
 * absent — it returns the composed `text` so the UI can show what *would* have
 * been sent instead of throwing, and can't imply an agent was told something it
 * never received.
 */
export interface SendConsoleToAgentResponse {
  delivered: boolean;
  /** How many entries were included. */
  count: number;
  /** The composed user turn, so the UI can show it either way. */
  text: string;
  /** Why it wasn't delivered, when it wasn't. */
  detail?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Alerts — what needs a person that is not a tool call (Amendment 28, F10 + F13)
// ─────────────────────────────────────────────────────────────────────────────

/**
 *  - 'failed':      an agent ended `failed`. `cause` is the terminal reason.
 *  - 'budget':      an agent the old ceiling paused, on its cap (`budget_exhausted`) or its
 *                   job's (`job_budget_reached`), before Amendment 180 took the ceiling away.
 *                   Nothing raises a new one; it lasts while that agent stays paused, and
 *                   continue carries on, since no budget refuses anything now.
 *  - 'connection':  the model API is unreachable or refusing the login, or the retries
 *                   ran out. `cause` is a RetryCause. One alert per outage, not per agent.
 *                   Since Amendment 192 also one per provider whose agents wait for it to
 *                   come back (`provider`, `waiting`, `nextCheckAt`, `limitResetsAt`).
 *  - 'server_down': a dev server stopped answering and nobody asked it to stop.
 *  - 'blocked_dep': a queued agent is waiting on one that failed or was stopped
 *                   (Amendment 85). `agentIds` is the waiting agent, `blockedBy` the one
 *                   it waits on, and `cause` that one's status. It stays queued, so it
 *                   still starts if the other is continued and finishes.
 *  - 'handoff_held': an agent that others wait for ended its turn without calling
 *                   `hand_off` (Amendment 104). It is `done` and the agents after it stay
 *                   queued until you hand off for it or it hands off itself. `agentIds` is
 *                   the held agent.
 *  - 'reconnecting': the model couldn't be reached and the agent is waiting to be tried
 *                   again (Amendment 123). `agentIds` is that agent, `cause` a RetryCause,
 *                   `attempt` of `maxRetries` this retry, and `retryAt` when it happens.
 *                   Held in memory, like a connection alert. It clears when the try starts.
 *  - 'budget_over': an agent, or its job, is past its budget and still working
 *                   (Amendment 124). A warning, and only that: nothing is paused or
 *                   stopped, however far past it is (Amendment 180). `cause` is 'budget_over' for an agent (`agentIds` is
 *                   it) or 'job_budget_over' for a job (`jobId`, no `agentIds`), `spent`
 *                   and `budget` are in `unit`.
 */
export type AlertKind =
  | 'failed'
  | 'budget'
  | 'connection'
  | 'server_down'
  | 'daily_budget'
  /**
   * This local month's spend reached a monthly budget (Amendment 182): the fleet's, from Settings
   * (`projectId` null, id `monthly:YYYY-MM`), or a project's own (`projectId` set, id
   * `monthly:YYYY-MM:<projectId>`). `spent` and `budget` are dollars. A warning only, dismissed
   * for the month.
   */
  | 'monthly_budget'
  | 'note_due'
  | 'blocked_dep'
  | 'handoff_held'
  | 'reconnecting'
  | 'budget_over'
  /** A worktree job finished with its branch ahead of the target: merge it? (Amendment 144) */
  | 'finished'
  /** A finished job's branch was merged by itself, and cleaned up (Amendment 144). Information only. */
  | 'merged'
  /**
   * A message to an agent that is not failed was refused because its job's worktree is gone
   * (Amendment 199): recreate it. Clears once the folder is back. A failed agent's is `failed`.
   */
  | 'folder_gone'
  /**
   * An agent ended its turn with one of its Actions still Active (Amendment 230): it stopped mid-way
   * and nothing will wake it, so its group waits behind that item. `actionNumber`, `actionName` and
   * `actionItemId` say which; `detail` is the agent's last reply, its reason. Clears when the item
   * moves or the agent works again.
   */
  | 'action_stalled'
  /**
   * An agent said it is blocked on one of its Actions (Amendment 231, `action_blocked`): it put it on hold
   * and went on, and needs you. `detail` is what it needs. Clears when the item comes off hold.
   */
  | 'action_blocked'
  | 'action_ready'
  | 'release_approval'
  /**
   * Amendment 252: a deployment whose outcome is not known holds the project's deployments: interrupted,
   * failed after it started, or a process that outlived a restart and ended unseen. `release` names the
   * run; `detail` what is known and the safe next step: verify it now, or check it and release it.
   */
  | 'deploy_unaccounted'
  | 'turn_complete'
  | 'turn_manual'
  | 'turn_unresolved';

/** Informational alerts appear under Updates and leave the attention count alone. */
export const STATUS_ALERT_KINDS: readonly AlertKind[] = [
  'merged', 'finished', 'budget_over', 'daily_budget', 'monthly_budget', 'reconnecting',
  'action_ready', 'action_stalled', 'turn_complete', 'turn_unresolved',
];

export function alertIsStatus(alert: Pick<Alert, 'kind'> & Partial<Pick<Alert, 'cause' | 'gaveUp' | 'confirmationPending'>>): boolean {
  return STATUS_ALERT_KINDS.includes(alert.kind) ||
    (alert.kind === 'turn_manual' && alert.confirmationPending === true) ||
    (alert.kind === 'connection' && alert.cause !== undefined && alert.cause !== 'auth' && !alert.gaveUp);
}

/**
 * Not a PendingRequest: a pending request is a tool call waiting for approve or deny,
 * with a requestId, a toolName and a blockMode, and an outage has none of those.
 *
 * Failures, budget stops and dead servers are derived from what is stored, so a reload
 * or a daemon restart can't lose one; only a dismissal is stored. Connection alerts are
 * held in memory, because they describe the present.
 */
export interface Alert {
  release?: { id: string; plan: import('./agent-commands.js').CommandPlan };
  turnId?: string;
  confirmationPending?: boolean;
  confirmationError?: string;
  /** Stable for one occurrence. The same agent failing again gets a new id. */
  id: string;
  kind: AlertKind;
  cause: string;
  /** Null for a connection alert, which can span projects. */
  projectId: string | null;
  jobId: string | null;
  /** Who is affected. Empty for a dev server nobody is recorded as starting. */
  agentIds: string[];
  since: string;
  /** connection: the host from ANTHROPIC_BASE_URL, when the daemon can read one. */
  endpoint?: string;
  /** connection: the latest attempt across the affected agents, and the SDK's cap. reconnecting: this retry, of how many. */
  attempt?: number;
  maxRetries?: number;
  /** connection: every affected agent's run has ended, so retrying needs you. */
  gaveUp?: boolean;
  /** server_down */
  port?: number;
  /** note_due (Amendment 63): the note, its text, its due date, and whether it's late. */
  noteId?: string;
  noteText?: string;
  due?: string;
  late?: boolean;
  /**
   * daily_budget (Amendment 59): today's spend, and the budget it reached. monthly_budget
   * (Amendment 182): this month's, the fleet's or the project's, or an engine's (Amendment 188).
   */
  spent?: number;
  budget?: number;
  /**
   * monthly_budget (Amendment 188): the engine or route whose budget it is, as its setting's key
   * (`claude/us`). connection, for an outage (Amendment 192): the engine it is, `claude`,
   * `copilot` or `openrouter`.
   */
  provider?: string;
  /**
   * failed: what the SDK said, from the status event's `detail`. folder_gone (Amendment 199): the folder
   * that is gone. action_stalled (Amendment 230): the agent's last reply.
   */
  detail?: string;
  /** action_stalled (Amendment 230), action_blocked (Amendment 231): the Action, by its #, name and id. */
  actionNumber?: number;
  actionName?: string;
  actionItemId?: string;
  /**
   * blocked_dep (Amendment 85): the agent being waited on. Not in `agentIds`, so it isn't
   * counted twice: its own failure already has an alert.
   */
  blockedBy?: string;
  /** reconnecting (Amendment 123): when the next try starts, as an ISO time. */
  retryAt?: string;
  /**
   * connection, for a provider's outage (Amendment 192; `provider` says which, as the engine's
   * key): how many agents wait in it, when the next check is (ISO), and, when the API said when
   * to come back (a Retry-After, a usage limit's reset), that time (ISO). No check is before it.
   */
  waiting?: number;
  nextCheckAt?: string;
  limitResetsAt?: string;
  /** budget_over (Amendment 124), and an engine's monthly_budget (Amendment 188): what `spent` and `budget` count. Absent is dollars. */
  unit?: 'usd' | 'tokens';
  /**
   * finished and merged (Amendment 144): the job's branch, the branch it goes into, and how
   * many commits it had that one lacked when the job finished. finished: `detail` says why it
   * wasn't merged by itself, when the agent's setting asked for that.
   */
  branch?: string;
  into?: string;
  ahead?: number;
  /** merged: the merge commit. */
  sha?: string;
  /**
   * merged: its folder and its branch were removed too (the job itself, too, before Amendment 219;
   * now it stays, done). When false, `detail` says why not.
   */
  cleaned?: boolean;
  /**
   * finished and merged (Amendment 219): what each when-done step that ran came to, in order, as
   * the transcript says it ("committed a1b2c3d", "tests passed (make test, 2m 10s)"). Absent for a
   * finish with no steps on.
   */
  steps?: string[];
  /** finished and merged (Amendment 219): the step that couldn't run and stopped the rest; `detail` says why. */
  stoppedAt?: WhenDoneStep;
  /** finished and merged (Amendment 219): when Test stopped them, the last lines it printed (200 at most). */
  testOutput?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Snapshot — what a fresh page load needs before the feed takes over
// ─────────────────────────────────────────────────────────────────────────────

export interface Snapshot {
  projects: Project[];
  jobs: Job[];
  agents: Agent[];
  pending: PendingRequest[];
  servers: DevServer[];
  /** Amendment 28. */
  alerts: Alert[];
  /** Highest seq included. Subscribe with `since` = this. */
  seq: number;
  /** Daemon-wide facts for the status bar. */
  slots: AgentSlots;
  costToday: number;
  /**
   * Amendment 146: everything the fleet has spent, every day `cost_daily` has counted, summed.
   * It keeps what removed agents and projects spent. Optional, so a daemon or a recording from
   * before it still renders (as today's figure alone).
   */
  costTotal?: number;
  /** Amendment 146: each project's spend today and over its whole life. Optional for the same reason. */
  projectSpend?: ProjectSpend[];
  /** Amendment 182: what the fleet has spent this local month. Optional for the same reason. */
  costMonth?: number;
  /** Amendment 188: each engine's today and month, and each Claude route's. Optional for the same reason. */
  providerSpend?: ProviderSpend[];
  /**
   * Amendment 206: the correction in `costMonth`, which sets the fleet's month to the AI gateway's
   * figure; null when there is none this month. Absent from a daemon before it.
   */
  monthCorrection?: MonthCorrection | null;
  /** Amendment 46. Optional so a recording made before it still replays. */
  settings?: Record<string, string>;
  /** Amendment 111: messages waiting for their time. Optional for the same reason. */
  scheduled?: ScheduledMessage[];
  /** Amendment 211: jobs that repeat. Optional for the same reason. */
  recurring?: RecurringJob[];
}

/**
 * Amendment 146. What one project's agents spent, today and since Conductor started counting:
 * read from `project_spend_daily`, which nothing removes when an agent or a job is removed, so a
 * total does not fall when one goes. Dollars for engines that report them; tokens (input plus
 * output) for engines that don't, as `DaySpend` counts them. Today is the daemon's local day.
 */
export interface ProjectSpend {
  projectId: string;
  today: number;
  /** This local month, its days summed (Amendment 182). Optional, so an older daemon still renders. */
  month?: number;
  total: number;
  tokensToday: number;
  /** The same in tokens. */
  tokensMonth?: number;
  tokensTotal: number;
}

/**
 * Amendment 188. What one engine spent today and this local month, in the unit it reports:
 * dollars for Claude, input plus output tokens for Copilot and OpenRouter. Under Claude, one row
 * for each route (`claudeRoute`) seen this month or given a budget. Read from
 * `provider_spend_daily`, which grows with `cost_daily`, so Claude's month is the fleet's.
 */
export interface ProviderSpend {
  /** The budget setting's key: `claude`, `claude/<route>`, `copilot` or `openrouter`. */
  key: string;
  provider: string;
  /** Under Claude only: the prefix before `.anthropic.`, or `direct` when there is none. */
  route?: string;
  unit: 'usd' | 'tokens';
  today: number;
  month: number;
}

/**
 * Amendment 206. The fleet's month set to what the AI gateway says it is. `gatewayUsd` is the figure
 * you typed, `usd` what was added to Conductor's own count then to reach it (negative when the
 * gateway's is lower), and `at` when. It is for `month` alone: the setting
 * `conductor.monthCorrection` holds it, and a new month starts with none. Conductor's records are
 * not rewritten, and the engines', routes' and projects' months are as counted.
 */
export interface MonthCorrection {
  /** `YYYY-MM`, the local month it corrects. */
  month: string;
  usd: number;
  gatewayUsd: number;
  at: string;
  /**
   * Set when it was read from the gateway's balance rather than typed (Amendment 247): what the gateway
   * said it had left, and the monthly budget `gatewayUsd` is that budget less.
   */
  read?: { leftUsd: number; budgetUsd: number; startsAt?: string; resetsAt?: string };
}

/** POST /api/spend/gateway-balance (Amendment 247): the gateway's balance read now. */
export interface GatewayBalanceResponse {
  /** `read`, or why not: no budget set, no gateway in front of Claude, or what went wrong. */
  outcome: 'read' | 'off' | 'failed';
  said: string;
  costMonth: number;
  counted: number;
  monthCorrection: MonthCorrection | null;
}

/** POST /api/spend/month-correction (Amendment 206): the gateway's figure for this month, or null to clear the correction. */
export interface MonthCorrectionRequest {
  gatewayUsd: number | null;
}

/** Its answer: the month as corrected, as Conductor counted it, and the correction now (null when cleared). */
export interface MonthCorrectionResponse {
  costMonth: number;
  counted: number;
  monthCorrection: MonthCorrection | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scheduling  (Amendment 111)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The setting that pauses everything until a time: an ISO instant, or absent. Set, and in
 * the future, nothing starts by itself and every working agent is paused; at the time,
 * they carry on. The daemon removes it once it has passed.
 */
export const PAUSE_UNTIL_KEY = 'conductor.pauseUntil';

/**
 * What sends a scheduled message (Amendment 157): its time; its agent's turn ending as `done`
 * (one per turn, oldest first; a question, a failure or a pause don't count); or a free slot
 * (Amendment 168), for a message sent while every slot was taken, which only the daemon writes.
 */
export type ScheduleTrigger = 'at' | 'done' | 'slot';

/** A message to send an agent at a time. Gone once it is sent: the transcript has it then. */
export interface ScheduledMessage {
  id: string;
  agentId: string;
  /** When to send it, ISO. Chosen in the browser's local time. For a `trigger` other than `at`, when it was made. */
  at: string;
  /** What sends it (Amendment 157). `at` for every message made before there was a choice. */
  trigger: ScheduleTrigger;
  text: string;
  createdAt: string;
  /** Why it could not be sent, once it was due; null while it waits. It is not tried again. */
  error: string | null;
}

/**
 * When a repeating job runs again (Amendment 211): every day at a time, on some weekdays at a
 * time, or every N hours. Times are `HH:MM` on the daemon's local clock; days are 0 (Sunday)
 * to 6. The rule, its check and its words are in recurring.ts.
 */
export type Every =
  | { kind: 'daily'; at: string }
  | { kind: 'weekly'; days: number[]; at: string }
  | { kind: 'hours'; n: number };

/**
 * Something that repeats until you cancel it (Amendment 211): a saved Spawn setup, launched as a
 * new job each time it is due. If the last run's job has not ended by then, that run is
 * skipped; times missed while the daemon was down launch once, on its first tick back.
 *
 * Or (Amendment 216) a message to an agent, sent on the rule exactly as if you had pressed send
 * then: into its live run, or resuming a finished one. It is never skipped.
 */
export interface RecurringJob {
  id: string;
  /** The project of the setup, or of the agent a message goes to. */
  projectId: string;
  name: string;
  /** A new job each time (`request`), or a message to an agent (`agentId` and `text`). */
  kind: 'job' | 'message';
  /** A job: what each run launches, the exact request Spawn would send. */
  request?: CreateJobRequest;
  /** A message: the agent it is sent to. Removing the agent removes the schedule. */
  agentId?: string;
  /** A message: what is sent. */
  text?: string;
  every: Every;
  /** When it is next due, ISO. */
  nextAt: string;
  /** When it last came due, or was run now, ISO; null before the first time. */
  lastAt: string | null;
  /** A job: the job its last run started; null until one has, and always for a message. */
  lastJobId: string | null;
  /**
   * `started`, `skipped` (the last run was still going), `sent` (a message) or `failed: <why>`;
   * null before the first time. Amendment 216's review added `started (waits for Pause all to
   * end)` (run now while everything is paused), `sent (waiting for a slot)`, and `waiting: <why>`
   * (a message to an agent that has not started yet, tried again at each look).
   */
  lastResult: string | null;
  createdAt: string;
  /** Paused, it does not run; resumed, it is next due by its rule from then. */
  paused: boolean;
}

/**
 * POST /api/recurring (Amendments 211, 216). One of: a Spawn setup; a job you ran, whose kept
 * setup is copied with its prompt replaced if you give one; or a message to an agent. The
 * project is the request's, the job's or the agent's.
 */
export type CreateRecurringRequest =
  | { name: string; every: Every; request: CreateJobRequest }
  | { name: string; every: Every; fromJobId: string; prompt?: string }
  | { name: string; every: Every; agentId: string; text: string };

/** PATCH /api/recurring/:id (Amendments 211, 216). `text` is a message's; `prompt` a job's. */
export interface PatchRecurringRequest {
  name?: string;
  every?: Every;
  paused?: boolean;
  text?: string;
  prompt?: string;
}

/**
 * POST /api/recurring/:id/run (Amendment 216). `skipped` says why nothing ran, when the schedule
 * was already being run (by the clock, or another run now): its last result is that run's.
 */
export interface RunRecurringResponse {
  recurring: RecurringJob;
  skipped?: string;
}

/** POST /api/agents/:agentId/scheduled. `at` is required unless `trigger` is `done` (Amendment 157). */
export interface ScheduleMessageRequest {
  at?: string;
  /** Default `at`. `slot` is refused: only the daemon makes one (Amendment 168). */
  trigger?: ScheduleTrigger;
  text: string;
}

/**
 * POST /api/agents/:agentId/pause (Amendment 205). With no body, or no `until`, it is paused
 * until you resume it, as it always was. `until`, an ISO instant, is when it wakes by itself.
 */
export interface PauseAgentRequest {
  until?: string;
}

/**
 * The answer to a pause: `resumeAt` is the time it wakes, null when there is none — or when it
 * kept a question it was waiting on, which your answer wakes instead (Amendment 205).
 */
export interface PauseAgentResponse {
  ok: true;
  resumeAt: string | null;
}

/**
 * POST /api/agents/:agentId/resume-at (Amendment 205): change when an agent you paused wakes, or
 * with null clear it. 409 when it isn't paused, or wasn't paused by you.
 */
export interface ResumeAtRequest {
  until: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Branches  (Amendment 109, ADR 0008)
// ─────────────────────────────────────────────────────────────────────────────

/** One commit on a branch that its target doesn't have. */
export interface BranchCommit {
  sha: string;
  subject: string;
  /** ISO. */
  at: string;
}

/** A local branch of a project's repo, as it stands against the project's default branch. */
export interface BranchInfo {
  /** 'conductor/job_…', 'main', 'feature/x'. */
  name: string;
  /** Its tip's sha. */
  head: string;
  /** Its tip commit's subject and time (ISO). */
  subject: string;
  at: string;
  /** The project's `defaultBranch`: what "merge into main" merges into. */
  isTarget: boolean;
  /** Commits on it that the target doesn't have, and the other way round. */
  ahead: number;
  behind: number;
  /** The merge-base with the target; null when they share no history. */
  forkedAt: string | null;
  /** target..branch, newest first, at most 20. */
  commits: BranchCommit[];
  /** Where it is checked out, with the files changed there and not committed (untracked too). */
  worktree: { path: string; uncommitted: number } | null;
  /** Set when it is a known job's branch. */
  jobId: string | null;
  /** An agent on that job is working, blocked or queued: every action on it is refused. */
  live: boolean;
  /** Its upstream, and how far it is ahead of and behind it. Null when it has none. */
  upstream: { ref: string; ahead: number; behind: number } | null;
  /**
   * Set when Conductor rebased it while it had an upstream, and it has diverged from that
   * upstream since (N3): its next push needs a force, which Conductor never does.
   */
  rebased?: true;
}

/**
 * Where the branch everything is drawn against came from (Amendment 113): the one you chose
 * on the screen, origin's default (`origin/HEAD`), the one recorded when the project was
 * added, `main` or `master`, or whatever the repo has checked out.
 */
export type BranchTargetSource = 'chosen' | 'origin' | 'project' | 'main' | 'head';

/** The setting that holds the branch you chose to compare with, per project (Amendment 113). */
export const branchTargetKey = (projectId: string): string => `conductor.branchTarget.${projectId}`;

export interface BranchesResponse {
  projectId: string;
  /**
   * The branch everything is drawn against, and what "merge all" merges into. Always one
   * that exists, when the repo has any branch at all (Amendment 113).
   */
  target: string;
  /** Where `target` came from. Optional for a daemon from before Amendment 113. */
  targetFrom?: BranchTargetSource;
  /** 'origin' when the repo has it, else null. */
  remote: string | null;
  /**
   * Origin's web page, `https://github.com/owner/repo` (Amendment 248), any user or token in
   * its URL left out. Null for a local origin or none; absent from an older daemon.
   */
  remoteUrl?: string | null;
  /** Where a merge into the target would run, and whether it has no tracked changes. */
  targetCheckout: { path: string; clean: boolean } | null;
  /** The target first, then by tip time, newest first. */
  branches: BranchInfo[];
  /** What the project's own folder has checked out (Amendment 117); null when detached. */
  rootBranch?: string | null;
  /**
   * Whether `rootBranch`'s checkout — the project's own folder — has no tracked changes
   * (Amendment 117, added by lane D beyond `rootBranch` above: the screen's "make default
   * and check out" needs this and `rootLive` to say why it's disabled before it tries).
   * Absent when the folder couldn't be read.
   */
  rootClean?: boolean;
  /**
   * Whether an `in_place` or `branch` job of this project currently has a live agent
   * (Amendment 117, same addition as `rootClean`): checking out in the folder would be
   * refused while this is true.
   */
  rootLive?: boolean;
  /**
   * Branches origin has (as last fetched) that have no local branch of the same name, by
   * name, sorted; `origin/HEAD` left out (Amendment 139). Spawn's branch picker lists them
   * as "on origin": a named launch on one tracks it. Absent from a daemon from before.
   */
  remoteOnly?: string[];
  /**
   * The repo this listing is of (N4): absolute, as `?repo=` takes it. Absent from a daemon
   * from before, which only ever listed the project's own folder.
   */
  repo?: string;
  /**
   * Every repo of the project the screen can open (N4), the project's own folder first:
   * that folder, the extra directories that are repos, and the repos nested in either up to
   * four deep — the repos Files shows. Absent from a daemon from before.
   */
  repos?: BranchRepoChoice[];
}

/** One repo the Branches screen can open (N4). */
export interface BranchRepoChoice {
  /** Absolute: what `?repo=` takes. */
  path: string;
  /** How the picker names it: the folder's name, then the path inside it for a nested repo. */
  name: string;
  /** The project's own folder: the only one with a default branch and a chosen target. */
  main: boolean;
}

export type BranchAction =
  /** `into` is any local branch; absent, the target (Amendment 110). */
  | { action: 'merge'; branch: string; into?: string }
  | { action: 'merge_all' }
  | { action: 'commit'; branch: string; message: string }
  | { action: 'push'; branch: string }
  | { action: 'fetch' }
  /**
   * Bring a branch up to its upstream (N3): fetch its remote, then `merge --ff-only` in its
   * worktree. Refused while an agent is on it, it isn't checked out, it has tracked changes,
   * it has no upstream, it isn't behind, or it has diverged ("merge or rebase").
   */
  | { action: 'pull'; branch: string }
  /**
   * Rebase a branch onto `onto` (N3), the target when absent, in its worktree. On a conflict
   * the rebase is aborted and the files are reported. A branch with an upstream may be
   * rebased; its next push then needs a force, which Conductor never does (`rebased`).
   */
  | { action: 'rebase'; branch: string; onto?: string }
  /**
   * Make `branch` the project's default (Amendment 117), and with `checkout`, switch the
   * project's own folder to it. Refused while the folder has tracked changes or anything
   * works in it.
   */
  | { action: 'set_default'; branch: string; checkout: boolean }
  /**
   * Remove a branch that is merged into the target, and its worktree (Amendment 143):
   * `git worktree remove` (never forced), `worktree prune`, `git branch -d` (never `-D`).
   * Refused while its folder has changes, an agent is on it, or it is the target or the
   * project folder's. A job that owns it keeps it unless `forgetJob`: that job is removed
   * first, as DELETE /api/jobs/:jobId does, and its transcripts stay. Remotes are never touched.
   */
  | { action: 'delete'; branch: string; forgetJob?: boolean }
  /** `delete` for every merged branch, oldest tip first; what was refused is listed as kept (Amendment 143). */
  | { action: 'clean_merged'; forgetJobs?: boolean };

export interface BranchActionResult {
  ok: boolean;
  /** In order, for merge and merge_all. */
  merged: string[];
  /** The branch a merge went into, for merge: the target unless `into` named another. For rebase, what it went onto. */
  into?: string;
  /** The merge (or rebase) stopped here and was aborted cleanly. */
  conflict?: { branch: string; files: string[] };
  /** The new commit, for commit and merge; the branch's new tip, for pull and rebase. */
  sha?: string;
  /** Git's own words, trimmed, for push, fetch, pull and rebase. */
  output?: string;
  /** The branches removed, in order, for delete and clean_merged (Amendment 143). */
  removed?: string[];
  /** The merged branches clean_merged left, each with the sentence `delete` refused it with. */
  kept?: { branch: string; why: string }[];
  /** The jobs removed first because `forgetJob(s)` was set; their transcripts stay. */
  forgotJobs?: string[];
  /** The state after, so the screen redraws once. */
  branches: BranchesResponse;
}

/**
 * What merging `branch` into `into` would do, worked out without touching any checkout
 * (Amendment 110): `GET /api/projects/:projectId/branches/preview?branch=&into=`.
 */
export interface BranchMergePreview {
  branch: string;
  into: string;
  /** Commits on `branch` that `into` doesn't have, and the other way round. */
  ahead: number;
  behind: number;
  /** into..branch, newest first, at most 20. */
  commits: BranchCommit[];
  /** The files the merge would conflict in: [] for none, null when this git can't tell beforehand. */
  conflicts: string[] | null;
  /** Why the merge would be refused, in the words the POST would use; null when it would run. */
  reason: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// WebSocket frames
// ─────────────────────────────────────────────────────────────────────────────

export type ClientFrame =
  /** Sent immediately on open. Server replays everything after `since`. */
  | { type: 'subscribe'; since: number }
  | { type: 'ping' };

export type ServerFrame =
  | { type: 'hello'; seq: number; snapshot: Snapshot }
  /** Ordered, contiguous, ascending by seq. */
  | { type: 'events'; events: Event[] }
  /** Entities changed in a way the event log doesn't fully describe. */
  | { type: 'entities'; jobs?: Job[]; agents?: Agent[]; projects?: Project[] }
  | { type: 'pending'; pending: PendingRequest[] }
  | { type: 'servers'; servers: DevServer[] }
  /** The whole list, each time it changes (Amendment 28). */
  | { type: 'alerts'; alerts: Alert[] }
  /** The whole settings map, each time it changes (Amendment 46). */
  | { type: 'settings'; settings: Record<string, string> }
  /**
   * Today's spend, each time it grows (Amendment 59). It used to arrive only with a snapshot.
   * Amendment 146 adds the fleet's all-time total and each project's today and total, optional
   * so a page from before reads the frame as it did. Amendment 206 adds the month's correction to
   * the gateway's figure, null when there is none, with every `costMonth`.
   */
  | { type: 'cost'; costToday: number; costMonth?: number; costTotal?: number; projectSpend?: ProjectSpend[]; providerSpend?: ProviderSpend[]; monthCorrection?: MonthCorrection | null }
  /** Slots in use and the limit, each time either changes (Amendment 47). */
  | { type: 'slots'; slots: AgentSlots }
  /** A terminal command started, or ended (Amendment 58). */
  | { type: 'terminal_run'; run: TerminalRun }
  /** Output from a terminal command, batched. */
  | { type: 'terminal_out'; agentId: string; runId: string; stream: 'out' | 'err'; text: string }
  /** A project's branches changed through the Branches screen (Amendment 109). */
  | { type: 'branches'; projectId: string }
  /** Amendment 111: every scheduled message, whenever one is added, sent, fails or is cancelled. */
  | { type: 'scheduled'; scheduled: ScheduledMessage[] }
  /** Amendment 211: every repeating job, whenever one is added, changed, run, skipped or cancelled. */
  | { type: 'recurring'; recurring: RecurringJob[] }
  /**
   * Amendment 141: one scope's terminals, whole, whenever one is opened, exits or is closed,
   * so a terminal opened in one browser tab is listed in the others. Never carries output.
   */
  | { type: 'terminals'; scope: TermScope; terminals: TermInfo[] }
  /** The gap was too large to replay — client should refetch the snapshot. */
  | { type: 'resync' }
  | { type: 'pong' };

// ─────────────────────────────────────────────────────────────────────────────
// A terminal on the Agent screen  (Track A · Amendment 58)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One command you ran in an agent's folder. A command runner, not a terminal: each runs
 * in `$SHELL -c`, with no input, and its output comes back as text.
 */
export interface TerminalRun {
  id: string;
  agentId: string;
  command: string;
  cwd: string;
  startedAt: string;
  /** Null while it runs. */
  endedAt: string | null;
  exitCode: number | null;
  /** The signal that ended it, when one did — SIGINT for a stop. */
  signal: string | null;
  /** True once its output passed the cap and the rest was dropped. */
  cut?: boolean;
}

export interface TerminalChunk {
  stream: 'out' | 'err';
  text: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// "Allow always" rules  (Track A · Amendment 48)
// ─────────────────────────────────────────────────────────────────────────────

/** Where Claude Code was asked to keep its own copy of a rule, and whether it's there. */
export interface RuleCopy {
  /** The SDK's destination: 'localSettings', 'projectSettings', 'userSettings', 'session', … */
  destination: string;
  /** The settings file it would be in; null for a session-only copy. */
  file: string | null;
  /** The entry as it appears in that file's `permissions.allow`. */
  entry: string;
  /** Whether the file holds it now. Null when the file can't be read, or there is none. */
  present: boolean | null;
}

export interface RuleView {
  id: string;
  projectId: string;
  toolName: string;
  /** Null: the whole tool. */
  ruleContent: string | null;
  grantedAt: string;
  /** Who asked. Null for rules from before Amendment 48, or an agent since removed. */
  agent: { id: string; role: string } | null;
  /** The SDK's copy, when the suggestion said where it went. */
  copy: RuleCopy | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Where Conductor keeps its data  (W0 · Amendment 46)
// ─────────────────────────────────────────────────────────────────────────────

export type StorageMode =
  /** Asked for nothing yet: the setup server is answering. */
  | 'undecided'
  /** `~/.conductor/` — the user allowed it, now or on an earlier start. */
  | 'home'
  /** The user said no: everything is in memory and goes when the daemon stops. */
  | 'memory'
  /** `CONDUCTOR_DB` names the database; nobody is asked. */
  | 'override';

export interface StorageState {
  mode: StorageMode;
  /** The folder Conductor would use, or uses. */
  dir: string;
  /** What is saved across a restart: nothing, in memory mode. */
  saved: boolean;
  /** Where the database is, or `:memory:`. */
  db: string;
  /** Where settings are written, or null when they aren't. */
  settings: string | null;
  /** Set once a memory session has been copied home: restart to keep saving there. */
  savedAt?: string;
  /**
   * The database from before this folder existed, inside the Conductor checkout, when
   * it is still there. Never opened, moved or deleted — the user chose to start fresh —
   * only named, so nobody wonders where their history went.
   */
  legacy?: string;
  /** What the old database holds, while the question is open — so it can say what comes over. */
  legacyHolds?: { projects: number; agents: number };
  /** Set when the old database was copied in on allowing (Amendment 53). */
  broughtFrom?: string;
}

export interface ApiError {
  error: string;
  detail?: string;
}

export const WS_PATH = '/ws';
export const DEFAULT_PORT = 7777;

// ── A full terminal (Amendment 112; scopes, settings and bytes, Amendment 141) ────

/**
 * Whose a terminal is (Amendment 141). An agent's is shown on the Agent screen's terminal tab;
 * a project's is shown in the Terminal dock under every screen (Ctrl-`). Both start in the
 * project folder (Amendment 191) and live by the same rules (service.ts).
 */
export type TermScope = { kind: 'agent'; agentId: string } | { kind: 'project'; projectId: string };

/** A scope as one string, `agent:<id>` or `project:<id>`: a map key, the same on both sides. */
export function termScopeKey(s: TermScope): string {
  return s.kind === 'agent' ? `agent:${s.agentId}` : `project:${s.projectId}`;
}

/** A terminal: a real shell on a pseudo-terminal, kept by the daemon. */
export interface TermInfo {
  id: string;
  /** Whose it is (Amendment 141). */
  scope: TermScope;
  /** Where its shell started: the project folder (an agent's too, since Amendment 191). */
  cwd: string;
  /**
   * The branch checked out there when it started (Amendment 191), for its title. Absent outside
   * a git repo, before the first commit, and from an older daemon.
   */
  branch?: string;
  /** The shell that ran (Amendment 141), e.g. `/bin/zsh`. */
  shell: string;
  startedAt: string;
  /** The shell has ended. It stays listed, with its last output, until closed. */
  exited: boolean;
  exitCode: number | null;
}

/**
 * `GET /api/agents/:agentId/terminals` and (Amendment 141) `GET /api/projects/:projectId/terminals`.
 * `available: false` says why, and the agent's tab shows the runner instead.
 */
export interface TermListResponse {
  available: boolean;
  reason?: string;
  terminals: TermInfo[];
}

/** `POST` to either list. The size is the panel's, so the prompt is drawn at it. */
export interface TermCreateRequest {
  cols?: number;
  rows?: number;
}

export interface TermCreateResponse {
  id: string;
}

/** A shell this machine has, for the Settings screen's picker (Amendment 141). */
export interface TermShell {
  /** What runs, and what `conductor.terminal.shell` holds. */
  path: string;
  /** `zsh`, or `zsh · /usr/local/bin/zsh` when two have the same name. */
  label: string;
}

/** `GET /api/terminals/shells`: the shells found, and the one used when the setting is empty. */
export interface TermShellsResponse {
  shells: TermShell[];
  default: string;
}

/**
 * What the page sends down `/ws/term/:id`: keys and paste (`in`), the panel's size, and
 * (Amendment 141) `bin`, bytes that are not text, base64: xterm.js's `onBinary`, which is how
 * a mouse report past column 95 arrives in the X10 encoding. Sent as `in` they would be UTF-8
 * encoded on the way to the shell, and each byte over 127 would become two. Output comes back
 * as binary frames.
 */
export type TermClientFrame =
  | { t: 'in'; d: string }
  | { t: 'bin'; d: string }
  | { t: 'resize'; cols: number; rows: number };

/**
 * The terminal's settings (Amendment 141), in Settings (9) under Terminal. The daemon has a
 * rule for each (daemon/src/terminal/prefs.ts); the page reads them (web/src/agent/Xterm.tsx).
 */
export const TERM_FONT_SIZE = { key: 'conductor.terminal.fontSize', min: 9, max: 24, fallback: 13 } as const;
export const TERM_SCROLLBACK = { key: 'conductor.terminal.scrollback', min: 1000, max: 100000, fallback: 5000 } as const;
export const TERM_SHELL_KEY = 'conductor.terminal.shell';

/** Digits in a setting's range, or null for anything else (`5e3`, `13.0`, empty or unset included). */
export function termNumber(raw: string | null | undefined, range: { min: number; max: number }): number | null {
  const v = raw?.trim() ?? '';
  if (!/^\d{1,7}$/.test(v)) return null;
  const n = Number(v);
  return n >= range.min && n <= range.max ? n : null;
}

/** `/ws/term/:id`, the socket for one terminal. */
export const TERM_WS_PREFIX = '/ws/term/';

// ─────────────────────────────────────────────────────────────────────────────
// Metrics  (Amendment 122)
// ─────────────────────────────────────────────────────────────────────────────

/** GET /api/metrics?range=. `today` and `7d` count the daemon's local days, today included. */
export type MetricsRange = 'today' | '7d' | 'all';

/**
 * What one row, one day or the whole range adds up to. Sums only: rates (an error rate,
 * a time per call, tokens per second) are the reader's to divide, since only it knows
 * which of two figures it has.
 */
export interface MetricsCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Dollars, where the engines counted here report them; null when none does. */
  costUsd: number | null;
  /** Model round-trips. */
  calls: number;
  /** Model calls the SDK retried (`api_retry` events). Only Claude reports them. */
  retries: number;
  /**
   * The calls made by Claude, the one engine that reports a retry: the retry rate's whole
   * (Amendment 136). Equal to `calls` when nothing else ran; dividing by `calls` with a
   * Copilot or OpenRouter agent in the range would count calls nobody could have retried.
   */
  claudeCalls: number;
  /** Runs that ended, however they ended. */
  runs: number;
  /** Runs that ended `failed`. Your own stop, a pause and a budget stop are not among them. */
  failedRuns: number;
  /** Wall time of those runs, in ms. */
  runMs: number;
  /** Time the engine spent in model calls, in ms, over `timedCalls` calls. */
  apiMs: number;
  timedCalls: number;
  /** The output tokens of those timed calls, so tokens per second divides like by like. */
  timedOutputTokens: number;
}

export interface MetricsModelRow extends MetricsCounts {
  provider: string;
  model: string;
}

export interface MetricsDay extends MetricsCounts {
  /** The local day, YYYY-MM-DD. */
  day: string;
}

/**
 * Agents that spent before metrics were recorded. Their totals come from the agent rows
 * (Claude's tokens there are from the agent's last run only) and have no calls or times;
 * each is credited to the model the agent has now.
 */
export interface MetricsBefore {
  agents: number;
  costUsd: number | null;
  inputTokens: number;
  outputTokens: number;
  models: Array<{
    provider: string;
    model: string;
    agents: number;
    costUsd: number | null;
    inputTokens: number;
    outputTokens: number;
  }>;
}

export interface MetricsResponse {
  range: MetricsRange;
  /** The first and last local day the range covers. `all` starts when recording did. */
  from: string;
  to: string;
  /** The local day recording began. Nothing earlier is in the rows below. */
  since: string;
  total: MetricsCounts;
  /** Busiest first (by tokens). */
  models: MetricsModelRow[];
  /** Newest first; only days with something in them. */
  days: MetricsDay[];
  /** Present for `all`, when there is anything from before. Never for one project. */
  before: MetricsBefore | null;
  /**
   * The project these counts are for (`?projectId=`, Amendment 136), or null for all of
   * them. With a project, `since` is the day per-project counting began: earlier counts
   * have no project and are only in the all-projects view.
   */
  project: MetricsProject | null;
}

/** GET /api/metrics?projectId= — which project the report is for. 404 for one that is not there. */
export interface MetricsProject {
  id: string;
  name: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Trying again when the model can't be reached  (Amendment 123)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/agents/:agentId/stop-retrying — give up waiting: the agent ends `failed`, as it
 * did before retries. 409, with the sentence in `detail`, when it is not waiting to retry.
 * (POST /api/agents/:agentId/retry-now takes no body and answers `{ ok: true }`, 409 likewise.)
 */
export interface StopRetryingResponse {
  agent: Agent;
}

/**
 * A provider's outage (Amendment 192), keyed by its engine (`claude`, `copilot`, `openrouter`):
 *  - POST /api/outages/:provider/retry-now: check now whether it answers, and resume one agent if
 *    it does. `{ ok: true }`. 409, with the sentence in `detail`, when no agent waits for it, or
 *    while everything is paused until a time.
 *  - POST /api/outages/:provider/stop-waiting: every agent waiting for it ends `failed`, as its
 *    run would have before the wait. 409 likewise when none waits.
 * Each agent's own retry-now and stop-retrying (above) also answer for one that waits in an outage.
 */
export interface StopWaitingResponse {
  agents: Agent[];
}

export interface AgentSlots {
  used: number;
  total: number;
  /** Agents currently counted against the shared limit. */
  agentIds?: string[];
}

/** Sparse buckets for the Metrics timeline. Times are Unix milliseconds. */
export interface TrafficHistory {
  start: number;
  end: number;
  bucketMs: number;
  points: {
    minute: number;
    provider: string | null;
    input: number;
    output: number;
    reports: number;
    retries: number;
    messages: number;
    replies: number;
    tools: number;
    requests: number;
  }[];
}

/** A description for one authenticated agent. Never an authorization token. */
export interface InstructionStatus {
  releaseReview?: string[];
  savedGrants: string[];
  agentId: string;
  jobId: string;
  projectId: string;
  provider: string;
  role: string;
  current: string;
  delivered: string | null;
  deliveredAt: string | null;
  state: 'synced' | 'pending' | 'failed';
  changes: string[];
  error: string | null;
  whenDone: string[];
  deployment: string;
  active: boolean;
  mode: Autonomy['mode'];
  helperCap: number;
  capabilities: Record<string, {
    permission: 'allowed' | 'denied' | 'conditional' | 'unsupported';
    tool: string;
    availability: 'configured' | 'active' | 'unavailable' | 'pending';
    reason: string;
    requires: string;
  }>;
}

export interface InstructionResult {
  agentId: string;
  jobId: string;
  name: string;
  status?: InstructionStatus;
  error?: string;
}

export interface StackEditPreview {
  agentId: string;
  jobId: string;
  project: string;
  name: string;
  revision: string;
  changes: string[];
  overrides: string[];
  expansion: string[];
  problem?: string;
}

export interface StackSelection {
  agentId: string;
  revision: string;
  expand: boolean;
}
