/**
 * Track A's endpoints — /api/projects, /api/jobs, /api/agents, /api/requests.
 *
 * Route files are auto-globbed by index.ts, so adding endpoints means adding
 * THIS file and never editing a shared route table (CONTRACT.md §3).
 *
 * This is also where Track A initialises, because index.ts is W0-owned and
 * read-only: the plugin body runs once, after openDb/initEventLog/initHub, which
 * is exactly the window the Arbiter and Supervisor need.
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { reconcileGrants, releaseReview } from '../session/agent-commands.js';
import { releaseLead, PERSONAS_KEY, personasFrom, readingAgent, readingAutonomy, RELEASE_PERMISSIONS, supportsAgentRelease, WHEN_DONE_STEPS, WRITE_TOOLS, type AgentEdit, type AgentEditSnapshot } from '@conductor/shared';
import { identifyLegacyStacks, parseLink, SETUPS, stackPlans, validateStack, type Stack } from '../session/stack-sync.js';
import type { StackSelection } from '@conductor/shared';
import { patchSettings, readSettings } from '../settings.js';
import { projectCommand } from '../session/command-lock.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type {
  ActionGroup,
  AddAgentResponse,
  Agent,
  AgentSpec,
  Autonomy,
  CreateJobRequest,
  CreateJobResponse,
  CreateJobsResponse,
  CreateProjectRequest,
  DecideRequest,
  Decision,
  EffortLevel,
  FolderRefusalBody,
  HandOffRequest,
  HelperRole,
  HelperSetup,
  Isolation,
  ModelTier,
  PendingRequest,
  Project,
  RemoveAgentResponse,
  RerunResponse,
  SendMessageRequest,
  SetAutonomyRequest,
  SetAutonomyResponse,
  SetModelRequest,
  PauseAgentRequest,
  PauseAgentResponse,
  ResumeAtRequest,
  SetModelResponse,
  StackLaunch,
  StopRetryingResponse,
  StopWaitingResponse,
} from '@conductor/shared';
import { HELPERS_MAX, NOTE_MAX, PIPELINE_HELPERS_MAX, PROJECT_COLORS, PIPELINE_ROLES_MAX, pipelineHelperCap, isReadOnlyRole, readOnlyRefusal, whenDoneFrom, whenDoneOf, type ProjectColor, type ProviderInfo, type WhenDone } from '@conductor/shared';
import { PROVIDERS, isProvider, type ProviderId } from '../session/backend.js';
import { codexAutonomyProblem, codexUnavailable } from '../session/backends/codex.js';
import { backendFor, providerRefusal } from '../session/backends/index.js';
import { arbiter, initArbiter } from '../arbiter/index.js';
import { initScheduler, scheduler, timeProblem, userPauseNote } from '../session/schedule.js';
import { openDb, tx } from '../db/index.js';
import { eventLog } from '../eventlog.js';
import { hub } from '../hub.js';
import { alerts, initAlerts } from '../session/alerts.js';
import { budgetUnitRefusal } from '../session/budget.js';
import { PERSONA_ID, skillsProblem, systemPromptProblem } from '../session/persona.js';
import { catalog, known, providerModelRefusal, providerModels, refusal } from '../session/models.js';
import {
  agentsForJob,
  cancelPendingWorkflow,
  getAgent,
  getAgentPersona,
  getAgentProvider,
  localInstructions,
  type AgentPersona,
  getHelperModel,
  getHelperRoles,
  getJob,
  getProject,
  listAgents,
  listJobs,
  listProjects,
} from '../session/store.js';
import { deleteNote, deleteRule, getNote, getRule, insertNote, rulesForProject, setProjectColor, setProjectMonthlyBudget, setProjectTestCommand, updateNote } from '../session/store.js';
import { monthlyBudgetProblem } from '../daily.js';
import { describeRule } from '../session/rules.js';
import {
  ActionError,
  projectActions,
  addActionGroup,
  addActionItem,
  assignActions,
  deleteActionGroup,
  deleteActionItems,
  getActionGroup,
  getActionItem,
  moveActionItem,
  orderActionItems,
  reopenActionItem,
  unassignActions,
  updateActionGroup,
  updateActionItem,
} from '../session/actions.js';
import { LaunchBranchError } from '../workspace/worktree.js';
import { STACKS_KEY, stacksLimit } from '../slots.js';
import { recoverFinishes } from '../session/finish.js';
import { workflowMessage, ownerMessage } from '../session/workflow.js';
import { attested } from '../session/environment.js';
import { directRelease, requestRelease } from '../session/release-requests.js';
import { refreshInstructions, resolveInstructions } from '../session/instructions.js';
import { RELEASE_SCOPE_HEADER } from '../session/release-scope.js';
import { BranchError } from '../workspace/branches.js';
import {
  currentPersona,
  FolderGoneError,
  HandOffRefusedError,
  initSupervisor,
  ProjectBusyError,
  RerunRefusedError,
  RetryRefusedError,
  supervisor,
} from '../session/supervisor.js';

const ISOLATIONS: Isolation[] = ['worktree', 'branch', 'in_place'];
const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODES: Autonomy['mode'][] = [
  'default',
  'acceptEdits',
  'plan',
  'dontAsk',
  'bypassPermissions',
  'auto',
];

function fail(reply: FastifyReply, code: number, error: string, detail?: string): FastifyReply {
  return reply.code(code).send(detail ? { error, detail } : { error });
}

/** A folder refusal's 409: the sentence, and what the composer needs to offer recreating it (Amendment 199). */
function folderRefused(reply: FastifyReply, error: string, err: FolderGoneError): FastifyReply {
  if (!err.refusal) return fail(reply, 409, error, err.message);
  const body: FolderRefusalBody = { error, detail: err.message, ...err.refusal };
  return reply.code(409).send(body);
}

/** The longest test command a project takes (Amendment 219): a line of shell, not a script. */
const TEST_COMMAND_MAX = 2000;

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/**
 * Autonomy arrives from a browser form, so every field is checked. A token cap that isn't
 * a whole positive number is refused rather than dropped, since dropping it would launch
 * an agent with no cap at all (Amendment 77).
 */
function parseAutonomy(raw: unknown): Autonomy {
  const a = asRecord(raw);
  const mode = MODES.includes(a['mode'] as Autonomy['mode'])
    ? (a['mode'] as Autonomy['mode'])
    : 'default';
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const budget = a['budgetUsd'];
  const capTokens = a['budgetTokens'] ?? null;
  if (capTokens !== null && !(typeof capTokens === 'number' && Number.isSafeInteger(capTokens) && capTokens > 0)) {
    throw new Error('budgetTokens is a whole number of tokens, more than 0, or null for no cap');
  }

  // An unknown effort is DROPPED rather than defaulted, so the SDK applies its own
  // default instead of us inventing one that might drift from it.
  const effort = EFFORTS.includes(a['effort'] as EffortLevel)
    ? (a['effort'] as EffortLevel)
    : undefined;
  // Amendment 219: only `true` turns a step on; anything else is off, and none on is left out.
  // A body from before it, `mergeWhenDone: true`, is merge and clean up (`whenDoneOf`).
  const whenDone = whenDoneFrom(whenDoneOf({ whenDone: a['whenDone'] as WhenDone | undefined, mergeWhenDone: a['mergeWhenDone'] }));
  const release = asRecord(a['release']);

  return {
    mode,
    ...(a['allowGithub'] === true ? { allowGithub: true } : {}),
    ...(a['allowNetwork'] === true ? { allowNetwork: true } : {}),
    ...(Object.keys(RELEASE_PERMISSIONS).some((key) => release[key] === true) ? {
      release: Object.fromEntries(Object.keys(RELEASE_PERMISSIONS).filter((key) => release[key] === true).map((key) => [key, true])),
    } : {}),
    allowedTools: list(a['allowedTools']),
    disallowedTools: list(a['disallowedTools']),
    budgetUsd: typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? budget : null,
    // Absent when uncapped, so a Claude agent's autonomy is the shape it always was.
    ...(capTokens !== null ? { budgetTokens: capTokens } : {}),
    ...(effort ? { effort } : {}),
    ...(whenDone ? { whenDone } : {}),
  };
}

/**
 * A change of autonomy from a client from before Amendment 219, which sends `mergeWhenDone` and no
 * `whenDone`: true turns merge and clean up on beside the agent's other steps, and false turns
 * those two off and leaves the rest. Anything else passes as it came.
 */
function withOldMerge(current: Autonomy, change: Record<string, unknown>): Record<string, unknown> {
  if (!('mergeWhenDone' in change) || 'whenDone' in change) return change;
  const { mergeWhenDone, ...rest } = change;
  const steps: WhenDone = { ...whenDoneOf(current) };
  if (mergeWhenDone === true) {
    steps.merge = true;
    steps.cleanup = true;
  } else {
    delete steps.merge;
    delete steps.cleanup;
  }
  return { ...rest, whenDone: steps };
}

/**
 * Autonomy for an agent on `provider`: parsed, and with its cap in the unit that engine
 * reports — dollars for Claude, tokens for one that can't say what a run cost.
 */
function autonomyFor(provider: ProviderId, raw: unknown): Autonomy {
  const autonomy = parseAutonomy(raw);
  const costUsd = backendFor(provider)?.capabilities.costUsd ?? provider === 'claude';
  const wrongUnit = budgetUnitRefusal(provider, costUsd, autonomy);
  if (wrongUnit) throw new Error(wrongUnit);
  if (autonomy.allowNetwork && provider !== 'codex') throw new Error('Allow network is only available for Codex agents.');
  if (autonomy.allowGithub && provider !== 'codex') throw new Error('Allow GitHub is only available for Codex agents.');
  if (provider === 'codex') {
    const problem = codexAutonomyProblem(autonomy);
    if (problem) throw new Error(problem);
  }
  return autonomy;
}

/**
 * A persona's fields on one spec: refused, not trimmed into shape, since a system prompt
 * cut short or a skill list half-dropped would launch an agent that isn't what was asked
 * for. Empty values are left out, so the agent runs with Claude Code's defaults.
 */
function parsePersona(role: string, e: Record<string, unknown>): Pick<AgentSpec, 'persona' | 'systemPrompt' | 'skills'> {
  const out: Pick<AgentSpec, 'persona' | 'systemPrompt' | 'skills'> = {};
  const persona = e['persona'];
  if (persona !== undefined && persona !== null && persona !== '') {
    if (typeof persona !== 'string' || !PERSONA_ID.test(persona)) {
      throw new Error(`agent ${role}: persona is an id of at most 60 lowercase letters, digits and dashes`);
    }
    out.persona = persona;
  }
  const prompt = e['systemPrompt'];
  if (prompt !== undefined && prompt !== null) {
    const why = systemPromptProblem(prompt);
    if (why) throw new Error(`agent ${role}: ${why}`);
    if ((prompt as string).trim()) out.systemPrompt = (prompt as string).trim();
  }
  const skills = e['skills'];
  if (skills !== undefined && skills !== null) {
    const why = skillsProblem(skills);
    if (why) throw new Error(`agent ${role}: ${why}`);
    const names: string[] = [];
    for (const s of skills as string[]) if (!names.includes(s.trim())) names.push(s.trim());
    if (names.length > 0) out.skills = names;
  }
  return out;
}

/** Limits on the roles an orchestrated stack lists (Amendment 128). */
const HELPER_ROLE_ID = /^[a-z][a-z0-9-]{0,30}$/;
const HELPER_TIERS: ModelTier[] = ['opus', 'sonnet', 'haiku'];
const ROLE_BRIEF_MAX = 8_000;
/** The longest display name a navigator row may be given. */
const DISPLAY_NAME_MAX = 60;

/**
 * The roles an orchestrated stack's orchestrator may start (Amendment 128), checked as a spec's
 * own persona and rope are: refused, not trimmed into shape, since a role with its rope loosened
 * would start helpers that are not what was listed. A reading role whose rope does not keep it
 * reading is refused here (`readOnlyRefusal`) and again when a helper is started.
 */
function parseHelperRoles(owner: string, provider: ProviderId, raw: unknown): HelperRole[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`agent ${owner}: helperRoles is an array of the roles it may start`);
  if (raw.length > PIPELINE_ROLES_MAX) throw new Error(`agent ${owner}: at most ${PIPELINE_ROLES_MAX} roles may be listed`);
  const out: HelperRole[] = [];
  for (const entry of raw) {
    const e = asRecord(entry);
    const id = typeof e['id'] === 'string' ? e['id'].trim() : '';
    if (!HELPER_ROLE_ID.test(id)) {
      throw new Error(`agent ${owner}: a listed role's id is lowercase letters, digits and dashes, starting with a letter, at most 31 characters`);
    }
    if (out.some((r) => r.id === id)) throw new Error(`agent ${owner}: role ${id} is listed twice`);
    const label = `agent ${owner}, role ${id}`;
    const model = typeof e['model'] === 'string' ? e['model'].trim() : '';
    if (!model) throw new Error(`${label} needs a model`);
    const refused = provider === 'claude' ? refusal(model) : null;
    if (refused) throw new Error(`${label}: ${refused}`);
    const tier = e['tier'];
    if (tier !== undefined && tier !== null && !HELPER_TIERS.includes(tier as ModelTier)) {
      throw new Error(`${label}: tier is one of ${HELPER_TIERS.join(', ')}`);
    }
    const brief = e['brief'];
    if (brief !== undefined && brief !== null) {
      if (typeof brief !== 'string') throw new Error(`${label}: brief must be a string`);
      if (brief.length > ROLE_BRIEF_MAX) throw new Error(`${label}: brief is at most ${ROLE_BRIEF_MAX} characters`);
    }
    let autonomy: Autonomy;
    try {
      autonomy = autonomyFor(provider, e['autonomy']);
    } catch (err) {
      throw new Error(`${label}: ${(err as Error).message}`);
    }
    const rope = readOnlyRefusal(id, autonomy, provider);
    if (rope) throw new Error(`${label}: ${rope}`);
    if (provider === 'codex' && (tier != null || Object.keys(asRecord(e['tiers'])).length > 0)) {
      throw new Error(`${label}: choose an exact Codex model with no tiers`);
    }
    const tiers: Partial<Record<ModelTier, string>> = {};
    for (const [k, v] of Object.entries(asRecord(e['tiers']))) {
      if (!HELPER_TIERS.includes(k as ModelTier) || typeof v !== 'string' || !v.trim() || v.length > 200) {
        throw new Error(`${label}: tiers names opus, sonnet or haiku, each with a model id`);
      }
      tiers[k as ModelTier] = v.trim();
    }
    const { systemPrompt, skills } = parsePersona(label, e);
    out.push({
      id,
      ...(typeof tier === 'string' ? { tier: tier as ModelTier } : {}),
      model,
      ...(typeof brief === 'string' && brief.trim() ? { brief: brief.trim() } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(skills ? { skills } : {}),
      autonomy,
      ...(Object.keys(tiers).length > 0 ? { tiers } : {}),
    });
  }
  return out;
}

function parseHelperSetup(role: string, provider: ProviderId, e: Record<string, unknown>): HelperSetup {
  const helperRoles = parseHelperRoles(role, provider, e['helperRoles']);
  const helpers = e['helpers'] ?? 0;
  const helpersMax =
    helperRoles.length > 0 ? Math.max(pipelineHelperCap(helperRoles.length), PIPELINE_HELPERS_MAX) : HELPERS_MAX;
  if (typeof helpers !== 'number' || !Number.isInteger(helpers) || helpers < 0 || helpers > helpersMax) {
    throw new Error(`agent ${role}: helpers is a whole number from 0 to ${helpersMax}`);
  }
  if (helperRoles.length > 0 && helpers === 0) {
    throw new Error(`agent ${role}: helperRoles are the roles it may start, so helpers must be above 0`);
  }
  // The model its plain helpers run on (Amendment 228): a second model of its engine, checked with its list.
  const rawHelperModel = e['helperModel'];
  if (rawHelperModel !== undefined && rawHelperModel !== null && typeof rawHelperModel !== 'string') {
    throw new Error(`agent ${role}: helperModel is a model id`);
  }
  const helperModel = typeof rawHelperModel === 'string' ? rawHelperModel.trim() : '';
  if (helperModel && helpers === 0) throw new Error(`agent ${role}: helperModel is for its helpers, so helpers must be above 0`);
  if (helperModel && helperRoles.length > 0) throw new Error(`agent ${role}: an orchestrated stack's helpers run on their roles' models, so leave helperModel out`);
  // Claude's is checked against Claude's list here; another engine's in checkProviderModels.
  const helperRefused = helperModel && provider === 'claude' ? refusal(helperModel) : null;
  if (helperRefused) throw new Error(`agent ${role}, its helpers' model: ${helperRefused}`);
  return { helpers, helperModel: helperModel || null, helperRoles };
}

/**
 * One agent's spec, checked as a launch checks each of its agents: what Spawn sends, and
 * what `POST /api/jobs/:jobId/agents` adds to a running job (Amendment 89). Its
 * `dependsOnRoles` are checked by the caller, against the launch or against the job.
 */
function parseAgentSpec(entry: unknown): AgentSpec {
  const e = asRecord(entry);
  const role = typeof e['role'] === 'string' ? e['role'].trim() : '';
  const model = typeof e['model'] === 'string' ? e['model'].trim() : '';
  const name = typeof e['name'] === 'string' ? e['name'].trim() : '';
  if (name.length > DISPLAY_NAME_MAX) throw new Error(`a name is at most ${DISPLAY_NAME_MAX} characters`);
  if (!role) throw new Error('every agent needs a role');
  if (!model) throw new Error(`agent ${role} needs a model`);
  // The engine (Amendment 74): absent is claude, as every spawn before this was.
  const provider = e['provider'] ?? 'claude';
  if (!isProvider(provider)) {
    throw new Error(`agent ${role}: unknown provider ${JSON.stringify(provider)} — one of ${PROVIDERS.join(', ')}`);
  }
  const unavailable = providerRefusal(provider);
  if (unavailable) throw new Error(`agent ${role}: ${unavailable}`);
  // Claude's model list checks Claude's models. Each other provider's is asked for, so it
  // is checked after these, in checkProviderModels (Amendment 78).
  const refused = provider === 'claude' ? refusal(model) : null;
  if (refused) throw new Error(`agent ${role}: ${refused}`);
  // An orchestrated stack (Amendment 128) lists the roles its orchestrator may start. Its helpers
  // are counted in all, send-backs included. Spawn sends the roles times the starts each may have
  // unless you chose another number, up to PIPELINE_HELPERS_MAX (Amendment 151): a plan of many
  // lanes starts one role many times.
  const { helpers, helperModel, helperRoles } = parseHelperSetup(role, provider, e);
  let autonomy: Autonomy;
  try {
    autonomy = autonomyFor(provider, e['autonomy']);
    if (provider === 'codex' && isReadOnlyRole(role) && autonomy.mode !== 'plan') {
      throw new Error('Codex reading roles require read-only mode.');
    }
  } catch (err) {
    throw new Error(`agent ${role}: ${(err as Error).message}`);
  }

  return {
    role,
    model,
    ...(e.stackLink ? { stackLink: parseLink(e.stackLink) } : {}),
    ...(name ? { name } : {}),
    ...(typeof e['brief'] === 'string' && e['brief'].trim() ? { brief: e['brief'].trim() } : {}),
    dependsOnRoles: Array.isArray(e['dependsOnRoles'])
      ? e['dependsOnRoles'].filter((x): x is string => typeof x === 'string')
      : [],
    autonomy,
    ...(helpers > 0 ? { helpers } : {}),
    ...(helperModel ? { helperModel } : {}),
    ...parsePersona(role, e),
    ...(provider !== 'claude' ? { provider } : {}),
    ...(helperRoles.length > 0 ? { helperRoles } : {}),
  };
}

function parseAgentSpecs(raw: unknown): AgentSpec[] {
  if (!Array.isArray(raw)) throw new Error('agents must be an array');
  const specs: AgentSpec[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const spec = parseAgentSpec(entry);
    if (seen.has(spec.role)) throw new Error(`duplicate role ${spec.role} — roles resolve dependsOn`);
    seen.add(spec.role);
    specs.push(spec);
  }
  if (specs.length === 0) throw new Error('at least one agent is required');

  /*
   * dependsOnRoles must name a sibling, or the agent would never start, and one listed
   * before it (Amendment 98). Spawn only offers the agents above a row, and the order is
   * the stack's order, so this is the same rule, held where a request can't skip it. It
   * also rules out a loop: two agents waiting for each other, neither ever starting.
   */
  const order = new Map(specs.map((s, i) => [s.role, i]));
  for (const [i, spec] of specs.entries()) {
    for (const dep of spec.dependsOnRoles ?? []) {
      const at = order.get(dep);
      if (at === undefined) throw new Error(`agent ${spec.role} depends on unknown role ${dep}`);
      if (at === i) throw new Error(`agent ${spec.role} cannot depend on itself`);
      if (at > i) throw new Error(`agent ${spec.role} depends on ${dep}, which comes after it — an agent can only wait for one before it`);
    }
  }
  return specs;
}

/**
 * A non-Claude spec's model, against what its provider says it offers (Amendment 78).
 * Apart from parseAgentSpecs because asking is async; run after it, so every other
 * refusal reads as it did. A provider that couldn't be asked refuses nothing.
 */
async function checkProviderModels(specs: AgentSpec[]): Promise<void> {
  if (specs.some((spec) => spec.provider === 'codex')) {
    const why = await codexUnavailable();
    if (why) throw new Error(why);
  }
  for (const spec of specs) {
    if (!spec.provider || spec.provider === 'claude' || !isProvider(spec.provider)) continue;
    const list = await providerModels(spec.provider, backendFor(spec.provider));
    const refused = providerModelRefusal(list, spec.model);
    if (refused) throw new Error(`agent ${spec.role}: ${refused}`);
    // The model its helpers run on (Amendment 228).
    if (spec.helperModel) {
      const why = providerModelRefusal(list, spec.helperModel);
      if (why) throw new Error(`agent ${spec.role}, its helpers' model: ${why}`);
    }
    // And the models of the roles it may start (Amendment 128).
    for (const r of spec.helperRoles ?? []) {
      const why = providerModelRefusal(list, r.model);
      if (why) throw new Error(`agent ${spec.role}, role ${r.id}: ${why}`);
    }
  }
}

/** A launch request as checked, or the refusal: its status, error and detail. */
type ParsedJob = { ok: true; request: CreateJobRequest } | { ok: false; status: number; error: string; detail?: string };

/**
 * `POST /api/jobs`'s checks, in one place, so the batch (Amendment 181) checks each stack
 * exactly as one launch is checked: the prompt, the agents and their models, and a branch's
 * shape. Git's word on the branch comes later, in `createJob`.
 */
export async function parseCreateJob(raw: unknown): Promise<ParsedJob> {
  const body = asRecord(raw);
  const projectId = typeof body['projectId'] === 'string' ? body['projectId'] : '';
  const prompt = typeof body['prompt'] === 'string' ? body['prompt'] : '';
  const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
  const waitForInstructions = body['waitForInstructions'] === true;
  const isolation = ISOLATIONS.includes(body['isolation'] as Isolation)
    ? (body['isolation'] as Isolation)
    : 'in_place';

  if (!projectId) return { ok: false, status: 400, error: 'projectId is required' };
  if (!prompt.trim() && !waitForInstructions) return { ok: false, status: 400, error: 'prompt is required' };
  if (name.length > DISPLAY_NAME_MAX) return { ok: false, status: 400, error: 'not a title', detail: `a title is at most ${DISPLAY_NAME_MAX} characters` };

  let agents: AgentSpec[];
  try {
    agents = parseAgentSpecs(body['agents']);
    await checkProviderModels(agents);
  } catch (err) {
    return { ok: false, status: 400, error: 'invalid agents', detail: String(err) };
  }

  // A branch you name (Amendment 115): a worktree on it. Its name is checked by git in
  // `createJob`; here only its shape, and that it goes with a worktree.
  const named = body['branch'];
  if (named !== undefined && named !== null) {
    if (typeof named !== 'string' || named.length === 0) {
      return { ok: false, status: 400, error: 'branch must be the name of a branch', detail: 'a non-empty string, or leave it out' };
    }
    if (isolation !== 'worktree') {
      return { ok: false, status: 400, error: 'branch goes with isolation "worktree"', detail: 'only a worktree can be on a branch of its own' };
    }
  }

  const budget = body['budgetUsd'];
  return {
    ok: true,
    request: {
      projectId,
      prompt: waitForInstructions ? '' : prompt,
      ...(name ? { name } : {}),
      ...(waitForInstructions ? { waitForInstructions: true } : {}),
      isolation,
      agents,
      ...(typeof body['preset'] === 'string' ? { preset: body['preset'] } : {}),
      ...(typeof named === 'string' ? { branch: named } : {}),
      budgetUsd: typeof budget === 'number' && budget > 0 ? budget : null,
    },
  };
}

/** Narrow the frozen Decision union coming off the wire. */
function parseDecision(raw: unknown): Decision {
  const d = asRecord(raw);
  switch (d['type']) {
    case 'allow_once':
      return { type: 'allow_once' };
    case 'allow_always':
      return {
        type: 'allow_always',
        suggestions: Array.isArray(d['suggestions'])
          ? (d['suggestions'] as Decision extends { suggestions: infer S } ? S : never)
          : ([] as never),
      };
    case 'allow_edited':
      return { type: 'allow_edited', updatedInput: d['updatedInput'] ?? {} };
    case 'deny':
      return { type: 'deny', message: typeof d['message'] === 'string' ? d['message'] : 'denied' };
    case 'answer': {
      const answers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(asRecord(d['answers']))) {
        if (typeof v === 'string') answers[k] = v;
        else if (Array.isArray(v)) answers[k] = v.filter((x): x is string => typeof x === 'string');
      }
      return {
        type: 'answer',
        answers,
        ...(typeof d['response'] === 'string' ? { response: d['response'] } : {}),
      };
    }
    default:
      throw new Error(`unknown decision type ${String(d['type'])}`);
  }
}

export default async function sessionRoutes(app: FastifyInstance): Promise<void> {
  // ── Track A init. Runs once, after the W0 bootstrap. ─────────────────────
  const db = openDb();
  identifyLegacyStacks();
  initArbiter(db);
  const sup = initSupervisor(db);
  sup.register();
  arbiter().attach(sup);
  // What needs you besides a tool call: failures, budgets passed, outages (F10, F13).
  const alertsNow = initAlerts(db);

  // A daemon killed while agents were blocked comes back with requests that
  // claim to be held by a process that no longer exists (PLAN.md §7 I5).
  arbiter().recoverOrphans();
  // Then the agents no request covers: ones left `working` by a hard stop. Order matters —
  // see Supervisor.reconcile.
  sup.reconcile();
  // A finish whose when-done steps a stop cut short is recorded interrupted, nothing re-run (Amendment 219).
  recoverFinishes(db);
  // Pause everything until a time, and messages sent at a time (Amendment 111). Before the
  // pump: a pause still on holds the supervisor before anything queued can start.
  const sched = initScheduler(db, sup);
  await sched.start();
  sup.pump();

  app.addHook('onClose', async () => {
    sched.stop();
    await sup.shutdown();
    alertsNow.stop();
  });

  // ── projects ────────────────────────────────────────────────────────────

  app.get('/api/projects', async (): Promise<{ projects: Project[] }> => ({
    projects: listProjects(db),
  }));

  app.post('/api/projects', async (req, reply) => {
    const body = (req.body ?? {}) as CreateProjectRequest;
    if (!body.path || typeof body.path !== 'string') {
      return fail(reply, 400, 'path is required');
    }
    try {
      if (body.dirs !== undefined && (!Array.isArray(body.dirs) || body.dirs.some((d) => typeof d !== 'string'))) {
        return fail(reply, 400, 'dirs must be a list of paths');
      }
      const { project, existing } = await sup.createProject(body.path, body.name, body.dirs ?? []);
      // 200 for "you already had this", 201 for "made you one" — the status is what
      // lets the UI say which, instead of showing a row the user did not ask for.
      return reply.code(existing ? 200 : 201).send({ project, existing });
    } catch (err) {
      return fail(reply, 400, 'could not add project', String(err));
    }
  });

  /**
   * Edit a project's name and/or path, its monthly budget (Amendment 182) and its colour (210). Bookkeeping
   * only — nothing on disk moves.
   *
   * PATCH rather than PUT: the body is a partial, and a PUT that silently reset
   * the field you left out would be the wrong verb for a two-field form where
   * either can be edited alone.
   *
   * The request body is NOT in `wire.ts`. Per Amendment 2, a body for one form is
   * not a contract between tracks — `Project` itself is unchanged, and freezing a
   * patch shape would mean a W0 edit for every field the form grows.
   */
  app.patch<{ Params: { projectId: string } }>('/api/projects/:projectId', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: unknown; path?: unknown; monthlyBudgetUsd?: unknown; color?: unknown; testCommand?: unknown };
    const patch: { name?: string; path?: string } = {};
    if (typeof body.name === 'string') patch.name = body.name;
    if (typeof body.path === 'string') patch.path = body.path;
    // Dollars, held to the fleet's monthly rule, or null to take it away. Checked before
    // anything is written, so a bad budget changes nothing else either.
    const monthly = body.monthlyBudgetUsd;
    if (monthly !== undefined && monthly !== null) {
      const problem = monthlyBudgetProblem(monthly);
      if (problem) return fail(reply, 400, 'not a monthly budget', problem);
    }
    // A key of the palette, or null for auto (Amendment 210). Never a colour: the web has the
    // values, one for each theme, so a hex or a name it doesn't know is refused here.
    const color = body.color;
    if (color !== undefined && color !== null && !(PROJECT_COLORS as readonly unknown[]).includes(color)) {
      return fail(reply, 400, 'not a project colour', `one of ${PROJECT_COLORS.join(', ')}, or null for auto`);
    }
    // The when-done Test step's command (Amendment 219): a line of shell, or null (or blank) for none.
    const test = body.testCommand;
    if (test !== undefined && test !== null && typeof test !== 'string') {
      return fail(reply, 400, 'not a test command', 'a command as text, such as make test, or null for none');
    }
    if (typeof test === 'string' && test.length > TEST_COMMAND_MAX) {
      return fail(reply, 400, 'not a test command', `at most ${TEST_COMMAND_MAX} characters`);
    }
    if (patch.name === undefined && patch.path === undefined && monthly === undefined && color === undefined && test === undefined) {
      return fail(reply, 400, 'nothing to change', 'send a name, a path, a monthly budget, a colour, a test command, or any of them');
    }
    if (!getProject(db, req.params.projectId)) return fail(reply, 404, 'no such project');
    try {
      let project = patch.name !== undefined || patch.path !== undefined ? await sup.editProject(req.params.projectId, patch) : undefined;
      if (monthly !== undefined) {
        setProjectMonthlyBudget(db, req.params.projectId, monthly as number | null);
        // Tells every page, and the budget may add or clear its alert.
        project = sendProject(req.params.projectId);
      }
      if (color !== undefined) {
        setProjectColor(db, req.params.projectId, color as ProjectColor | null);
        project = sendProject(req.params.projectId);
      }
      if (test !== undefined) {
        setProjectTestCommand(db, req.params.projectId, typeof test === 'string' && test.trim() !== '' ? test.trim() : null);
        project = sendProject(req.params.projectId);
      }
      if (!project) return fail(reply, 404, 'no such project');
      return reply.send({ project });
    } catch (err) {
      return fail(reply, 400, 'could not update the project', String(err));
    }
  });

  /**
   * A project's other directories (Amendment 39). Bookkeeping only, both ways: adding
   * one creates nothing, and removing one forgets it without touching a file. Bodies
   * are per-form, so not in wire.ts (Amendment 2); `Project.extraDirs` is the contract.
   */
  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/dirs', async (req, reply) => {
    const body = (req.body ?? {}) as { path?: unknown };
    if (typeof body.path !== 'string' || body.path.trim() === '') {
      return fail(reply, 400, 'path is required');
    }
    try {
      const added = sup.addProjectDir(req.params.projectId, body.path);
      if (!added) return fail(reply, 404, 'no such project');
      return reply.code(added.existing ? 200 : 201).send(added);
    } catch (err) {
      return fail(reply, 400, 'could not add the directory', String(err));
    }
  });

  app.delete<{ Params: { projectId: string }; Querystring: { path?: string } }>(
    '/api/projects/:projectId/dirs',
    async (req, reply) => {
      const path = req.query.path;
      if (!path) return fail(reply, 400, 'path is required');
      try {
        const project = sup.removeProjectDir(req.params.projectId, path);
        if (!project) return fail(reply, 404, 'no such project');
        return reply.send({ project });
      } catch (err) {
        return fail(reply, 400, 'could not remove the directory', String(err));
      }
    },
  );

  /**
   * Remove a project from Conductor. Bookkeeping only — no file is touched, and
   * `removed.keptOnDisk` lists the worktrees deliberately left behind so the UI
   * can say so rather than leaving the human to hope.
   *
   * 409, not 400, when an agent is still running: the request is well-formed and
   * will succeed once the conflicting state is gone. The confirmation lives in
   * the UI, and DELETE is the confirmation as far as the daemon is concerned —
   * an endpoint that asked twice would just be a state machine to get wrong.
   */
  /**
   * Your notes on a project (Amendment 55): create, change, delete. Every change sends the
   * project again, notes and all, so every browser's Fleet card shows it.
   */
  const noteText = (raw: unknown): string | null => {
    const t = typeof raw === 'string' ? raw.trim() : '';
    return t && t.length <= NOTE_MAX ? t : null;
  };
  const sendProject = (projectId: string) => {
    const project = getProject(db, projectId)!;
    hub().broadcast({ type: 'entities', projects: [project] });
    // A due note is an alert too (Amendment 63): a change may add or clear one.
    alerts().refresh();
    return project;
  };
  /**
   * A due date: `YYYY-MM-DD`, a real calendar day, or null to clear it. Undefined when the
   * body didn't say, and an Error when it said something that isn't one.
   */
  const noteDue = (raw: unknown): string | null | undefined | Error => {
    if (raw === undefined) return undefined;
    if (raw === null || raw === '') return null;
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return new Error('a due date is YYYY-MM-DD');
    const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
    const date = new Date(y, m - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return new Error(`${raw} is not a day`);
    return raw;
  };
  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/notes', async (req, reply) => {
    if (!getProject(db, req.params.projectId)) return fail(reply, 404, 'no such project');
    const body = (req.body ?? {}) as { text?: unknown; due?: unknown; agentId?: unknown };
    const text = noteText(body.text);
    if (!text) return fail(reply, 400, 'a note needs text', `up to ${NOTE_MAX} characters`);
    const due = noteDue(body.due);
    if (due instanceof Error) return fail(reply, 400, 'not a due date', due.message);
    // The agent whose screen it was typed on (Amendment 214): one of this project's, or none.
    let agent: { id: string; label: string } | null = null;
    if (body.agentId !== undefined && body.agentId !== null) {
      const found = typeof body.agentId === 'string' ? getAgent(db, body.agentId) : undefined;
      if (!found) return fail(reply, 400, 'no such agent', 'a note is tagged with an agent of its own project, or none');
      if (found.projectId !== req.params.projectId) {
        return fail(reply, 400, 'that agent is not on this project', 'a note is tagged with an agent of its own project, or none');
      }
      agent = { id: found.id, label: found.role };
    }
    const note = insertNote(db, req.params.projectId, text, due ?? null, agent);
    return reply.code(201).send({ note, project: sendProject(req.params.projectId) });
  });
  app.patch<{ Params: { projectId: string; noteId: string } }>('/api/projects/:projectId/notes/:noteId', async (req, reply) => {
    const note = getNote(db, req.params.noteId);
    if (!note || note.projectId !== req.params.projectId) return fail(reply, 404, 'no such note');
    const body = (req.body ?? {}) as { text?: unknown; due?: unknown; done?: unknown };
    // Each field is changed only when it's sent: a tick sends `done` alone.
    const text = body.text === undefined ? undefined : noteText(body.text);
    if (text === null) return fail(reply, 400, 'a note needs text', `up to ${NOTE_MAX} characters; delete it to remove it`);
    const due = noteDue(body.due);
    if (due instanceof Error) return fail(reply, 400, 'not a due date', due.message);
    if (body.done !== undefined && typeof body.done !== 'boolean') return fail(reply, 400, 'done is true or false');
    if (text === undefined && due === undefined && body.done === undefined) return fail(reply, 400, 'nothing to change', 'send text, due or done');
    const updated = updateNote(db, note.id, {
      ...(text !== undefined ? { text } : {}),
      ...(due !== undefined ? { due } : {}),
      ...(body.done !== undefined ? { done: body.done as boolean } : {}),
    });
    return { note: updated, project: sendProject(note.projectId) };
  });
  app.delete<{ Params: { projectId: string; noteId: string } }>('/api/projects/:projectId/notes/:noteId', async (req, reply) => {
    const note = getNote(db, req.params.noteId);
    if (!note || note.projectId !== req.params.projectId) return fail(reply, 404, 'no such note');
    deleteNote(db, note.id);
    return { project: sendProject(note.projectId) };
  });

  // ── Actions (Amendment 224) ───────────────────────────────────────────────
  /*
   * A project's groups of things to do, and the agent each is given to. The rules are in
   * session/actions.ts, which refuses with an ActionError carrying the status answered here. Every
   * change answers with the project and sends it to every tab, as a note's does.
   */
  const acting = async <T,>(reply: FastifyReply, projectId: string, run: () => T): Promise<T | FastifyReply> => {
    if (!getProject(db, projectId)) return fail(reply, 404, 'no such project');
    try {
      return run();
    } catch (err) {
      if (err instanceof ActionError) return fail(reply, err.status, err.message);
      throw err;
    }
  };
  /** The group or item named in the path, only when it is this project's. */
  const groupIn = (projectId: string, groupId: string) => {
    const g = getActionGroup(db, groupId);
    if (!g || g.projectId !== projectId) throw new ActionError('no such group', 404);
    return g;
  };
  const itemIn = (projectId: string, itemId: string) => {
    const i = getActionItem(db, itemId);
    if (!i || i.projectId !== projectId) throw new ActionError('no such action', 404);
    return i;
  };
  /** Told only while it works: the change is in its next action_next or action_close otherwise. */
  const stop = (agents: readonly string[], why: string): string[] =>
    agents.length > 0 ? sup.tellActions(agents, `${why} Stop working on it; call action_next for what is left, if anything.`) : [];
  type Pid = { Params: { projectId: string } };
  type Gid = { Params: { projectId: string; groupId: string } };
  type Iid = { Params: { projectId: string; itemId: string } };

  app.post<Pid>('/api/projects/:projectId/actions/groups', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const group = addActionGroup(db, req.params.projectId, ((req.body ?? {}) as { name?: unknown }).name);
      return reply.code(201).send({ group, project: sendProject(req.params.projectId) });
    }),
  );
  app.patch<Gid>('/api/projects/:projectId/actions/groups/:groupId', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const was = groupIn(req.params.projectId, req.params.groupId);
      const group = updateActionGroup(db, was.id, (req.body ?? {}) as { name?: unknown; held?: unknown });
      if (group.held && !was.held) {
        stop(group.items.filter((i) => i.status === 'active' && i.agentId).map((i) => i.agentId!), `The user put the Action group ${group.name} on hold.`);
        // Its agent goes on with its work elsewhere, if it has some (Amendment 230).
        if (was.agentId) carryOn(req.params.projectId, was.agentId, `The user put the Action group "${group.name}" on hold.`);
      }
      if (was.held && !group.held && group.agentId) nudge(req.params.projectId, group.agentId, group, `The user took the Action group "${group.name}" off hold.`);
      return { group, project: sendProject(req.params.projectId) };
    }),
  );
  app.delete<Gid>('/api/projects/:projectId/actions/groups/:groupId', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const g = groupIn(req.params.projectId, req.params.groupId);
      deleteActionGroup(db, g.id);
      return { project: sendProject(req.params.projectId) };
    }),
  );
  app.put<Gid>('/api/projects/:projectId/actions/groups/:groupId/order', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const g = groupIn(req.params.projectId, req.params.groupId);
      const group = orderActionItems(db, g.id, ((req.body ?? {}) as { itemIds?: unknown }).itemIds);
      return { group, project: sendProject(req.params.projectId) };
    }),
  );
  app.post<Gid>('/api/projects/:projectId/actions/groups/:groupId/items', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const g = groupIn(req.params.projectId, req.params.groupId);
      const item = addActionItem(db, g.id, (req.body ?? {}) as { name?: unknown; description?: unknown; priority?: unknown; dependencies?: unknown });
      // Added to a group given to an agent, it is that agent's at once: told, so one that had finished picks it up.
      const told = item.agentId && !item.waitingOn?.length ? nudge(req.params.projectId, item.agentId, g, `The user added #${item.number} ${item.name} to the Action group "${g.name}", which is yours.`, item.number) : null;
      return reply.code(201).send({ item, ...(told ?? {}), project: sendProject(req.params.projectId) });
    }),
  );
  app.patch<Iid>('/api/projects/:projectId/actions/items/:itemId', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const was = itemIn(req.params.projectId, req.params.itemId);
      const { item, stopped } = updateActionItem(db, was.id, (req.body ?? {}) as Record<string, unknown>);
      // Working on it now: told to stop and go on. Otherwise, stopped or between Actions, it is woken to go
      // on to its next rather than wait (Amendment 230): the agent that stopped on this one, above all.
      const missed = stopped ? stop([stopped], `The user put #${item.number} ${item.name} on hold.`) : [];
      if (was.status !== 'hold' && item.status === 'hold' && item.agentId && (!stopped || missed.includes(item.agentId))) {
        carryOn(req.params.projectId, item.agentId, `The user put #${item.number} ${item.name} on hold: leave it.`);
      }
      // Off hold and back with an agent: told, as a new one is.
      if (was.status === 'hold' && item.status === 'assigned' && item.agentId) {
        nudge(req.params.projectId, item.agentId, getActionGroup(db, item.groupId)!, `The user took #${item.number} ${item.name} off hold.`, item.number);
      }
      return { item, project: sendProject(req.params.projectId) };
    }),
  );
  app.post<Iid>('/api/projects/:projectId/actions/items/:itemId/move', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const was = itemIn(req.params.projectId, req.params.itemId);
      const { groupId } = (req.body ?? {}) as { groupId?: unknown };
      if (typeof groupId !== 'string' || !groupId) throw new ActionError('Choose a destination group.');
      const group = groupIn(req.params.projectId, groupId);
      const item = moveActionItem(db, was, group);
      if (was.groupId !== group.id && item.status === 'assigned' && item.agentId && !item.waitingOn?.length) {
        nudge(req.params.projectId, item.agentId, group, `The user moved #${item.number} ${item.name} into the Action group "${group.name}", which is yours.`, item.number);
      }
      return { item, project: sendProject(req.params.projectId) };
    }),
  );
  app.delete<Iid>('/api/projects/:projectId/actions/items/:itemId', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const i = itemIn(req.params.projectId, req.params.itemId);
      deleteActionItems(db, [i.id]);
      return { project: sendProject(req.params.projectId) };
    }),
  );
  /**
   * Several items deleted at once (Action #5): `{ itemIds }`, all of this project's. Every one is checked
   * before any goes, so a missing, active or assigned Action prevents the whole deletion.
   */
  app.post<Pid>('/api/projects/:projectId/actions/items/delete', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const ids = ((req.body ?? {}) as { itemIds?: unknown }).itemIds;
      if (!Array.isArray(ids) || ids.length === 0 || !ids.every((x) => typeof x === 'string')) {
        throw new ActionError('itemIds is the ids of the Actions to delete, at least one');
      }
      const items = [...new Set(ids as string[])].map((id) => itemIn(req.params.projectId, id));
      deleteActionItems(db, items.map((i) => i.id));
      return { deleted: items.length, project: sendProject(req.params.projectId) };
    }),
  );
  app.post<Iid>('/api/projects/:projectId/actions/items/:itemId/reopen', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const i = itemIn(req.params.projectId, req.params.itemId);
      const item = reopenActionItem(db, i.id);
      // Its group's agent takes it back: told so, as when the group was given (Amendment 224).
      if (item.agentId && !item.waitingOn?.length) give(item.agentId, `The user reopened #${item.number} ${item.name}, which you closed. Call action_next to work on it again.`, item.number);
      return { item, project: sendProject(req.params.projectId) };
    }),
  );
  /**
   * Tell a group's agent there is work for it again (an item added, or something off hold), unless it
   * is working on one of its Actions now, when its next action_next finds it anyway, or the group is held.
   * Without this an agent that had finished its group, told "nothing left", never heard of the new one.
   */
  const nudge = (projectId: string, agentId: string, group: ActionGroup, what: string, number?: number) => {
    if (group.held || group.items.find((i) => i.number === number)?.waitingOn?.length) return null;
    const busy = projectActions(db, projectId).some((g) => g.items.some((i) => i.agentId === agentId && i.status === 'active'));
    if (busy) return null;
    return give(agentId, `${what} Call action_next for it, do it, then action_close with its # and what you did.`, number);
  };
  /**
   * Something of an agent's was put on hold (Amendment 230): it goes on to its next Action rather than
   * wait, which wakes one that had stopped. Not when it is working on another Action (its next
   * action_next comes anyway), nor when it has nothing left outside a held group.
   */
  const carryOn = (projectId: string, agentId: string, what: string) => {
    const groups = projectActions(db, projectId);
    if (groups.some((g) => !g.held && g.items.some((i) => i.agentId === agentId && i.status === 'active'))) return null;
    if (!groups.some((g) => !g.held && g.items.some((i) => i.agentId === agentId && i.status === 'assigned' && !i.waitingOn?.length))) return null;
    return give(agentId, `${what} Call action_next for your next one, do it, then action_close with its # and what you did.`);
  };
  /** Sent now, or when its turn ends; refused only where a message would be (its folder gone). */
  const give = (agentId: string, text: string, number?: number): { told: 'sent' | 'when done' | 'not told'; detail?: string } => {
    try {
      return { told: sup.giveActions(agentId, text, number) };
    } catch (err) {
      return { told: 'not told', detail: err instanceof Error ? err.message : String(err) };
    }
  };
  app.post<Pid>('/api/projects/:projectId/actions/assign', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const body = (req.body ?? {}) as { agentId?: unknown; groupId?: unknown; itemId?: unknown; itemIds?: unknown };
      const agent = typeof body.agentId === 'string' ? getAgent(db, body.agentId) : undefined;
      if (!agent || agent.projectId !== req.params.projectId) throw new ActionError('an Action is given to an agent of its own project');
      if (agent.status === 'stopped') throw new ActionError(`${agent.name ?? agent.role} was stopped: it cannot take work`, 409);
      if (body.itemIds !== undefined) {
        const ids = body.itemIds;
        if (body.groupId !== undefined || body.itemId !== undefined || !Array.isArray(ids) || ids.length === 0 ||
            !ids.every((id): id is string => typeof id === 'string')) {
          throw new ActionError('send itemIds alone as a nonempty list of Action ids');
        }
        const items = [...new Set(ids)].map((id) => itemIn(req.params.projectId, id));
        tx(db, () => {
          for (const item of items) assignActions(db, agent.id, { itemId: item.id });
        });
        const ready = items.some((item) => !getActionGroup(db, item.groupId)?.held && !item.waitingOn?.length);
        const numbers = items.map((item) => `#${item.number}`).join(', ');
        const text = `The user gave you these Actions: ${numbers}. Call action_next, complete each Action, and call action_close with its number and what you did.`;
        return { ...(ready ? give(agent.id, text) : { told: 'not told', detail: 'Waiting for Action dependencies.' }), project: sendProject(req.params.projectId) };
      }
      if ((typeof body.groupId === 'string') === (typeof body.itemId === 'string')) throw new ActionError('send groupId or itemId, one of them');
      let text: string;
      let number: number | undefined;
      let ready: boolean;
      if (typeof body.groupId === 'string') {
        const g = groupIn(req.params.projectId, body.groupId);
        assignActions(db, agent.id, { groupId: g.id });
        const items = getActionGroup(db, g.id)!.items.filter((i) => i.agentId === agent.id && i.status !== 'closed');
        const open = items.length;
        ready = !g.held && items.some((i) => (i.status === 'assigned' || i.status === 'active') && !i.waitingOn?.length);
        text =
          `The user gave you the Action group "${g.name}" (${open} to do), in this project's Actions. Work through it in ` +
          'order: call action_next for the first, do it, then call action_close with its # and what you did. Repeat until ' +
          'action_next says there is nothing left.';
      } else {
        const i = itemIn(req.params.projectId, body.itemId as string);
        assignActions(db, agent.id, { itemId: i.id });
        number = i.number;
        ready = !getActionGroup(db, i.groupId)?.held && !i.waitingOn?.length;
        text = `The user gave you an Action: #${i.number} ${i.name}. Call action_next for what it asks, do it, then call action_close with number ${i.number} and what you did.`;
      }
      return { ...(ready ? give(agent.id, text, number) : { told: 'not told', detail: 'Waiting for Action dependencies.' }), project: sendProject(req.params.projectId) };
    }),
  );
  app.post<Iid>('/api/projects/:projectId/actions/items/:itemId/start', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const item = itemIn(req.params.projectId, req.params.itemId);
      if (!item.agentId) throw new ActionError('Give this Action to an agent first.', 409);
      sup.startAction(item.agentId, item.number);
      return { project: sendProject(req.params.projectId) };
    }),
  );
  app.post<Pid>('/api/projects/:projectId/actions/unassign', async (req, reply) =>
    acting(reply, req.params.projectId, () => {
      const body = (req.body ?? {}) as { groupId?: unknown; itemId?: unknown };
      if ((typeof body.groupId === 'string') === (typeof body.itemId === 'string')) throw new ActionError('send groupId or itemId, one of them');
      if (typeof body.groupId === 'string') {
        const g = groupIn(req.params.projectId, body.groupId);
        stop(unassignActions(db, { groupId: g.id }), `The user took the Action group ${g.name} back from you.`);
      } else {
        const i = itemIn(req.params.projectId, body.itemId as string);
        stop(unassignActions(db, { itemId: i.id }), `The user took #${i.number} ${i.name} back from you.`);
      }
      return { project: sendProject(req.params.projectId) };
    }),
  );

  /**
   * A project's "allow always" rules, with who asked and where Claude Code keeps its own
   * copy (Amendment 48).
   */
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/rules', async (req, reply) => {
    if (!getProject(db, req.params.projectId)) return fail(reply, 404, 'no such project');
    return { rules: rulesForProject(db, req.params.projectId).map((r) => describeRule(db, r)) };
  });

  /**
   * Revoke one. Conductor stops allowing it from the next request; a running agent keeps
   * what its session was already given until its next run. Claude Code's copy is only
   * reported — the reply says which file and entry — never edited.
   */
  app.delete<{ Params: { ruleId: string } }>('/api/rules/:ruleId', async (req, reply) => {
    const rule = getRule(db, req.params.ruleId);
    if (!rule) return fail(reply, 404, 'no such rule');
    const view = describeRule(db, rule);
    deleteRule(db, rule.id);
    return { removed: view };
  });

  app.delete<{ Params: { projectId: string } }>('/api/projects/:projectId', async (req, reply) => {
    const project = getProject(db, req.params.projectId);
    if (!project) return fail(reply, 404, 'no such project');
    try {
      return reply.send({ removed: await sup.deleteProject(project.id) });
    } catch (err) {
      if (err instanceof ProjectBusyError) {
        return fail(reply, 409, 'the project still has agents running', err.message);
      }
      return fail(reply, 500, 'could not remove the project', String(err));
    }
  });

  // ── jobs ────────────────────────────────────────────────────────────────

  app.get('/api/jobs', async () => ({ jobs: listJobs(db) }));

  app.get<{ Params: { jobId: string } }>('/api/jobs/:jobId', async (req, reply) => {
    const job = getJob(db, req.params.jobId);
    if (!job) return fail(reply, 404, 'no such job');
    return reply.send({
      job,
      agents: listAgents(db).filter((a) => a.jobId === job.id),
      events: eventLog().forJob(job.id),
    });
  });

  /** Rename a launched stack, or clear its name so its original prompt shows again. */
  app.patch<{ Params: { jobId: string } }>('/api/jobs/:jobId', async (req, reply) => {
    const raw = asRecord(req.body)['name'];
    if (raw !== null && typeof raw !== 'string') return fail(reply, 400, 'not a name', 'send a name, or null to take it away');
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (name.length > DISPLAY_NAME_MAX) return fail(reply, 400, 'not a name', `a name is at most ${DISPLAY_NAME_MAX} characters`);
    const job = sup.renameJob(req.params.jobId, name || null);
    if (!job) return fail(reply, 404, 'no such job');
    return reply.send({ job });
  });

  app.post('/api/jobs', async (req, reply) => {
    const parsed = await parseCreateJob(req.body);
    if (!parsed.ok) return fail(reply, parsed.status, parsed.error, parsed.detail);
    try {
      return reply.code(201).send(await sup.createJob(parsed.request));
    } catch (err) {
      // The name git rejects is 400 and a default branch or one checked out elsewhere is 409,
      // each with its sentence (Amendment 115).
      if (err instanceof LaunchBranchError) return fail(reply, err.status, 'could not use that branch', err.message);
      return fail(reply, 400, 'could not create job', String(err));
    }
  });

  /**
   * Several stacks from one Spawn launch (Amendment 181), each its own job, worktree and
   * branch. Every request is checked first, as `POST /api/jobs` checks one, and with them the
   * count (1 to `stacksLimit()`), that each project is there, that above one each is on a
   * worktree, and that no two name one branch: any refusal makes nothing. Then each is created in turn. A stack whose worktree git refuses
   * (a name it rejects, a branch checked out elsewhere) fails alone: the ones before it are
   * kept, the ones after it are still tried, and the reply is 207 with every stack's outcome.
   */
  app.post('/api/jobs/batch', async (req, reply) => {
    const raw = asRecord(req.body)['jobs'];
    const limit = stacksLimit();
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > limit) {
      return fail(reply, 400, 'jobs is a list of 1 to the stacks a launch may start', `from 1 to ${limit} (${STACKS_KEY})`);
    }
    const requests: CreateJobRequest[] = [];
    for (const [i, body] of raw.entries()) {
      const parsed = await parseCreateJob(body);
      if (!parsed.ok) {
        return fail(reply, parsed.status, `stack ${i + 1}: ${parsed.error}`, parsed.detail);
      }
      if (!getProject(db, parsed.request.projectId)) return fail(reply, 400, `stack ${i + 1}: no such project`);
      requests.push(parsed.request);
    }
    // Above one stack each needs a checkout of its own: `in_place` and `branch` are the project folder.
    const shared = requests.findIndex((r) => r.isolation !== 'worktree');
    if (requests.length > 1 && shared !== -1) {
      return fail(reply, 400, `stack ${shared + 1}: several stacks cannot share the project folder`, 'A launch of several stacks needs each in its own checkout: choose a new branch per launch, or a named branch with {track}.');
    }
    const named = requests.map((r) => r.branch).filter((b): b is string => b !== undefined);
    const twice = named.find((b, i) => named.indexOf(b) !== i);
    if (twice !== undefined) {
      return fail(reply, 409, 'two stacks name one branch', `${twice} is named twice. A branch can be checked out in one place at a time: put {track} in its name.`);
    }

    const jobs: CreateJobResponse[] = [];
    const stacks: StackLaunch[] = [];
    for (const [i, request] of requests.entries()) {
      try {
        const made = await sup.createJob(request);
        jobs.push(made);
        stacks.push({ stack: i + 1, jobId: made.job.id });
      } catch (err) {
        stacks.push({ stack: i + 1, error: err instanceof LaunchBranchError ? err.message : String(err) });
      }
    }
    const body: CreateJobsResponse = { jobs, stacks };
    return reply.code(jobs.length === requests.length ? 201 : 207).send(body);
  });

  /**
   * One more agent in a job already running, or finished (ADR 0002, Amendment 89). The spec
   * is checked as a launch's; the supervisor checks it against the job — role, waits,
   * feeds, loops, engine, budget and reading roles — and answers 400 with the sentence.
   */
  app.post<{ Params: { jobId: string } }>('/api/jobs/:jobId/agents', async (req, reply) => {
    if (!getJob(db, req.params.jobId)) return fail(reply, 404, 'no such job');
    const body = asRecord(req.body);
    let spec: AgentSpec;
    let feeds: string[];
    try {
      spec = parseAgentSpec(body);
      await checkProviderModels([spec]);
      const raw = body['feeds'] ?? [];
      if (!Array.isArray(raw) || raw.some((r) => typeof r !== 'string')) throw new Error('feeds is a list of roles in this job');
      feeds = raw as string[];
    } catch (err) {
      return fail(reply, 400, 'invalid agent', String(err));
    }
    try {
      const added: AddAgentResponse = sup.addAgent(req.params.jobId, spec, feeds);
      return reply.code(201).send(added);
    } catch (err) {
      return fail(reply, 400, 'could not add the agent', String(err));
    }
  });

  // A job whose folder was deleted gets it back, so its agents can continue (Amendment 114).
  app.post<{ Params: { jobId: string } }>('/api/jobs/:jobId/folder', async (req, reply) => {
    if (!getJob(db, req.params.jobId)) return fail(reply, 404, 'no such job');
    try {
      return reply.send(await sup.restoreFolder(req.params.jobId));
    } catch (err) {
      if (err instanceof FolderGoneError) return folderRefused(reply, 'could not recreate the folder', err);
      return fail(reply, 500, 'could not recreate the folder', err instanceof Error ? err.message : String(err));
    }
  });

  app.post<{ Params: { jobId: string } }>('/api/jobs/:jobId/stop', async (req, reply) => {
    if (!getJob(db, req.params.jobId)) return fail(reply, 404, 'no such job');
    await sup.stopJob(req.params.jobId);
    return reply.send({ ok: true });
  });

  // ── agents ──────────────────────────────────────────────────────────────

  app.get('/api/agents', async (): Promise<{ agents: Agent[] }> => ({ agents: listAgents(db) }));

  app.get<{ Params: { agentId: string } }>('/api/agents/:agentId', async (req, reply) => {
    const agent = getAgent(db, req.params.agentId);
    if (!agent) return fail(reply, 404, 'no such agent');
    return reply.send({
      agent,
      autonomy: agent.autonomy,
      events: eventLog().forAgent(agent.id),
    });
  });

  type RefreshTarget = { agentId: string; jobId: string; current: string };
  const instructionsPath = '/api/projects/:projectId/instructions';
  app.get<{ Params: { projectId: string } }>(instructionsPath, async (req, reply) => {
    const rows = listAgents(db).filter(a => a.projectId === req.params.projectId && supportsAgentRelease(a.provider));
    return reply.header('Cache-Control', 'no-store').send(rows.map(a => {
      const key = { agentId: a.id, jobId: a.jobId, name: a.name || a.role };
      try { return { ...key, status: resolveInstructions(db, a.id).status }; }
      catch { return { ...key, error: 'Could not verify settings. Reload and retry.' }; }
    }));
  });
  app.post<{ Params: { projectId: string }; Body: { targets: RefreshTarget[] } }>(instructionsPath, async (req, reply) => {
    if (req.headers[RELEASE_SCOPE_HEADER] !== undefined) return fail(reply, 403, 'Refresh from the agent screen.');
    const targets = req.body?.targets;
    if (!Array.isArray(targets) || !targets.length || targets.some(t => !t || typeof t.agentId !== 'string' ||
        typeof t.jobId !== 'string' || typeof t.current !== 'string') || new Set(targets.map(t => t.agentId)).size !== targets.length) {
      return fail(reply, 400, 'Choose agents from a current preview.');
    }
    return reply.send(targets.map(({ agentId, jobId, current }) => {
      try {
        const status = refreshInstructions(db, req.params.projectId, agentId, jobId, current);
        return { agentId, jobId, name: getAgent(db, agentId)?.name || status.role, status };
      } catch { return { agentId, jobId, name: agentId, error: 'Settings changed or unavailable. Reload and retry.' }; }
    }));
  });

  // This form owns a single snapshot. Never replay several independent quick-control writes.
  type AppliedRoles = Map<string, { from: string; to: string }>;
  function editSnapshot(agent: Agent, applied?: AppliedRoles): AgentEditSnapshot {
    const job = getJob(db, agent.jobId)!;
    const launch = getAgentPersona(db, agent.id);
    const base = currentPersona(launch);
    const { instructions, skills } = localInstructions(db, agent.id);
    const agents = agentsForJob(db, job.id);
    const members = agents.map(a => {
      // A sibling renamed earlier in this same batch is the only allowed difference.
      const prior = applied?.get(a.id);
      return [a.id, prior?.to === a.role ? prior.from : a.role];
    });
    const grant = db.prepare('SELECT action_id, scope FROM environment_grants WHERE agent_id = ?').get(agent.id);
    const values: AgentEdit = {
      name: agent.name ?? '', role: agent.role, persona: launch.persona, instructions, skills,
      model: agent.model, autonomy: agent.autonomy,
    };
    const personas = readSettings()[PERSONAS_KEY] ?? null;
    const data = {
      agentId: agent.id, jobId: job.id, values,
      inherited: { instructions: base.systemPrompt ?? '', skills: base.skills ?? [] },
      readOnly: !!agent.editReadOnly || readingAgent(agent.role, launch.persona, personasFrom(personas)) ||
        (agent.provider === 'codex' && agent.autonomy.mode === 'plan'),
      exclusive: job.isolation === 'worktree' && releaseLead(agents)?.id === agent.id,
      worktree: job.isolation === 'worktree',
      test: !!getProject(db, agent.projectId)?.testCommand?.trim(),
      environmentGrant: !!grant,
    };
    const revision = createHash('sha256').update(JSON.stringify([data, agent.provider, agent.projectId, personas, members, grant])).digest('hex');
    const busy = sup.isBusy(agent.id) || agent.status === 'working' || agent.status === 'blocked' ||
      arbiter().pending().some((request) => request.agentId === agent.id) || !!sup.finishing(job.id) || !!projectCommand(agent.projectId);
    return { ...data, revision, busy };
  }

  app.get<{ Params: { agentId: string } }>('/api/agents/:agentId/edit', async (req, reply) => {
    const agent = getAgent(db, req.params.agentId);
    if (!agent) return fail(reply, 404, 'no such agent');
    return reply.header('Cache-Control', 'no-store').send(editSnapshot(agent));
  });

  type EditBody = Pick<AgentEditSnapshot, 'agentId' | 'jobId' | 'revision' | 'values'>;
  async function saveEdit(id: string, body: EditBody, stack?: { saved: string; applied: AppliedRoles; record(): void }) {
    const agent = getAgent(db, id);
    if (!agent) return { code: 404, error: 'no such agent' };
    const before = editSnapshot(agent, stack?.applied);
    const stale = () => ({ code: 409, error: 'Settings changed. Reload this agent before saving.' });
    const busy = () => ({ code: 409, error: 'Wait for the current turn, request or command to finish, then save again.' });
    if (body?.agentId !== id || body.jobId !== agent.jobId || body.revision !== before.revision) return stale();
    if (before.busy) return busy();
    const v = body.values;
    const provider = getAgentProvider(db, id);
    const caps = backendFor(provider)?.capabilities;
    let autonomy: Autonomy;
    let readOnly: boolean;
    let persona: AgentPersona;
    try {
      if (!v || typeof v.name !== 'string' || v.name.trim().length > DISPLAY_NAME_MAX) throw new Error('Use a name of up to 60 characters.');
      if (typeof v.role !== 'string' || !v.role.trim() || v.role.trim().length > 60 || /[\r\n]/.test(v.role)) throw new Error('Provide a role of 1–60 characters.');
      if (typeof v.model !== 'string' || !v.model.trim()) throw new Error('Choose a model.');
      const role = v.role.trim();
      if (role !== agent.role && agentsForJob(db, agent.jobId).some((a) => a.id !== id && a.role === role)) {
        throw new Error('Another agent in this job already has that role.');
      }
      const personas = personasFrom(readSettings()[PERSONAS_KEY] ?? null);
      persona = getAgentPersona(db, id);
      if (v.persona !== persona.persona) {
        const selected = personas.find((p) => p.id === v.persona);
        if (!selected && v.persona !== null) throw new Error('Choose an existing persona or None.');
        persona = { persona: v.persona, systemPrompt: selected?.systemPrompt.trim() || null, skills: selected?.skills ?? null };
      }
      for (const prompt of [v.instructions, persona.systemPrompt]) {
        if (prompt !== null && systemPromptProblem(prompt)) throw new Error(systemPromptProblem(prompt)!);
      }
      for (const skills of [v.skills, persona.skills]) {
        if (skills !== null && skillsProblem(skills)) throw new Error(skillsProblem(skills)!);
      }
      if (provider !== 'claude' && !isDeepStrictEqual(v.skills, before.values.skills)) throw new Error('Only Claude supports skill preloading.');
      const a = v.autonomy;
      if (!a || !MODES.includes(a.mode) || ![a.allowedTools, a.disallowedTools].every((list) =>
        Array.isArray(list) && list.every((t) => typeof t === 'string' && !!t.trim()))) throw new Error('Invalid interaction mode or tool rules.');
      for (const [flags, names] of [[a.release, Object.keys(RELEASE_PERMISSIONS)], [a.whenDone, WHEN_DONE_STEPS]] as const) {
        if (flags !== undefined && (!flags || typeof flags !== 'object' || Array.isArray(flags) ||
          Object.entries(flags).some(([key, on]) => !(names as readonly string[]).includes(key) || on !== true))) {
          throw new Error('Invalid release permissions or When Done steps.');
        }
      }
      if ('mergeWhenDone' in a || [a.allowGithub, a.allowNetwork].some((flag) => flag !== undefined && typeof flag !== 'boolean')) {
        throw new Error('Invalid permission flags.');
      }
      if (a.budgetUsd !== null && (!Number.isFinite(a.budgetUsd) || a.budgetUsd <= 0)) throw new Error('Use a positive dollar budget or leave it blank.');
      if (a.effort !== undefined && (!EFFORTS.includes(a.effort) || (!caps?.effort && a.effort !== agent.autonomy.effort))) {
        throw new Error('Unsupported thinking effort.');
      }
      if (provider === 'codex' && a.mode !== agent.autonomy.mode && !['plan', 'default', 'dontAsk', 'bypassPermissions'].includes(a.mode)) {
        throw new Error('Choose a Codex interaction mode.');
      }
      if (a.mode === 'plan' && !caps?.planMode && provider !== 'codex' && agent.autonomy.mode !== 'plan') throw new Error('Plan mode is unavailable.');
      if (a.allowGithub && !caps?.githubTools) throw new Error('GitHub tools are unavailable.');
      if (a.allowNetwork && ['plan', 'bypassPermissions'].includes(a.mode)) throw new Error('Shell network is a workspace setting.');
      if (a.release && Object.keys(a.release).length && !isDeepStrictEqual(a.release, agent.autonomy.release) && (!before.exclusive || !supportsAgentRelease(provider) ||
          a.mode === 'plan' || WRITE_TOOLS.every((t) => a.disallowedTools.includes(t)))) throw new Error('Release grants require a writing agent in its own worktree.');
      if (a.whenDone && Object.keys(a.whenDone).length && (!before.worktree || (a.whenDone.test && !before.test))) {
        throw new Error('When Done needs a worktree. Test also needs a project test command.');
      }
      autonomy = autonomyFor(provider, a);
      readOnly = readingAgent(role, v.persona, personas) || (provider === 'codex' && autonomy.mode === 'plan');
      if (before.readOnly && !readOnly) throw new Error('This agent must remain read-only. Launch a new agent to enable writing.');
      if (readOnly && !isDeepStrictEqual(autonomy, readingAutonomy(autonomy, provider))) {
        throw new Error('Reading agents cannot retain write access, grants or automatic finish steps.');
      }
      if (v.model.trim() !== agent.model || a.effort !== agent.autonomy.effort) {
        const model = v.model.trim();
        const other = provider === 'claude' ? null : await providerModels(provider, backendFor(provider));
        const problem = other ? providerModelRefusal(other, model) : refusal(model);
        if (problem) throw new Error(problem);
        const levels = other ? other.models.find((m) => m.id === model)?.efforts : known()?.models.find((m) => m.id === model)?.effortLevels;
        if (a.effort && levels?.length && !(levels as string[]).includes(a.effort)) throw new Error('Choose an effort supported by this model.');
      }
    } catch (err) {
      return { code: 400, error: 'invalid agent settings', detail: (err as Error).message };
    }

    // The catalog lookup can yield. Recheck identity, permissions and the turn boundary after it.
    const saved = tx(db, () => {
      const fresh = getAgent(db, id);
      if (!fresh || fresh.jobId !== body.jobId) return null;
      const now = editSnapshot(fresh, stack?.applied);
      if (now.revision !== body.revision || stack && readSettings()[SETUPS] !== stack.saved) return null;
      if (now.busy) return 'busy';
      db.prepare(`UPDATE agents SET name = ?, role = ?, model = ?, autonomy = ?, persona = ?, system_prompt = ?,
        skills = ?, local_prompt = ?, local_skills = ?, role_edited = role_edited OR role <> ?, edit_read_only = ? WHERE id = ? AND job_id = ?`).run(
        v.name.trim() || null, v.role.trim(), v.model.trim(), JSON.stringify(autonomy), persona.persona, persona.systemPrompt,
        persona.skills ? JSON.stringify(persona.skills) : null, v.instructions, v.skills ? JSON.stringify(v.skills) : null,
        v.role.trim(), readOnly ? 1 : 0, id, body.jobId);
      reconcileGrants(db, fresh, { ...fresh, autonomy });
      if (readOnly || !autonomy.release?.deploy) cancelPendingWorkflow(db, id);
      if (readOnly) db.prepare('DELETE FROM environment_grants WHERE agent_id = ?').run(id);
      stack?.record();
      return getAgent(db, id)!;
    });
    if (!saved) return stale();
    if (saved === 'busy') return busy();
    sup.agentEdited(saved);
    return { snapshot: editSnapshot(saved) };
  }

  app.post<{ Params: { agentId: string }; Body: EditBody }>('/api/agents/:agentId/edit', async (req, reply) => {
    const result = await saveEdit(req.params.agentId, req.body);
    return result.snapshot ? reply.send(result.snapshot) : fail(reply, result.code, result.error, result.detail);
  });

  type StackRequest = { original: string | null; setup: Stack; selection?: StackSelection[] };
  app.post<{ Body: StackRequest }>('/api/stacks/edit', async (req, reply) => {
    if (req.headers[RELEASE_SCOPE_HEADER] !== undefined) return fail(reply, 403, 'Edit stacks from Spawn.');
    const { original, setup, selection } = req.body ?? {};
    let saved: string;
    try { saved = validateStack(db, setup, original); }
    catch (err) { return fail(reply, 409, (err as Error).message); }
    const plans = stackPlans(db, setup, editSnapshot);
    if (selection === undefined) return reply.send(plans.map(p => p.preview));
    if (!Array.isArray(selection) || selection.some(t => !t || typeof t.agentId !== 'string' ||
        typeof t.revision !== 'string' || typeof t.expand !== 'boolean') ||
        new Set(selection.map(t => t.agentId)).size !== selection.length) return fail(reply, 400, 'Invalid agent selection.');
    // The template is saved once. Each existing agent then has its own checked transaction.
    const settings = patchSettings({ [SETUPS]: saved });
    hub().broadcast({ type: 'settings', settings });
    const results = [];
    const applied: AppliedRoles = new Map();
    for (const choice of selection) {
      const plan = plans.find(p => p.preview.agentId === choice.agentId);
      let error = !plan || choice.revision !== plan.preview.revision ? 'Stale preview. Reload and retry.' :
        plan.preview.problem || (plan.preview.expansion.length && !choice.expand ? 'Access expansion was not selected.' : '');
      if (!error && plan?.preview.changes.length) {
        try {
          const result = await saveEdit(choice.agentId, { ...plan.before, values: plan.values }, { saved, applied, record: plan.record });
          if (result.snapshot && plan.before.values.role !== plan.values.role) {
            applied.set(choice.agentId, { from: plan.before.values.role, to: plan.values.role });
          }
          error = result.detail || result.error || '';
        } catch { error = 'Settings could not be applied. Review this agent individually.'; }
      }
      results.push({ agentId: choice.agentId, error });
    }
    return reply.send({ results });
  });

  /**
   * Rename an agent (Amendment 184): `{ name }`, trimmed, or null or empty to take the name
   * away, so it reads as its role again. Only the label the navigator and its tab show. The
   * body is one form's, so not in wire.ts (Amendment 2); `Agent.name` is the contract.
   */
  app.patch<{ Params: { agentId: string } }>('/api/agents/:agentId', async (req, reply) => {
    const raw = asRecord(req.body)['name'];
    if (raw !== null && typeof raw !== 'string') return fail(reply, 400, 'not a name', 'send a name, or null to take it away');
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (name.length > DISPLAY_NAME_MAX) return fail(reply, 400, 'not a name', `a name is at most ${DISPLAY_NAME_MAX} characters`);
    const agent = sup.renameAgent(req.params.agentId, name || null);
    if (!agent) return fail(reply, 404, 'no such agent');
    return reply.send({ agent });
  });

  /** Transcript backfill for a deep link, before the feed takes over. */
  app.get<{ Params: { agentId: string } }>('/api/agents/:agentId/events', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    return reply.send({ events: eventLog().forAgent(req.params.agentId) });
  });

  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/message', async (req, reply) => {
    const body = (req.body ?? {}) as SendMessageRequest;
    if (!body.text || typeof body.text !== 'string' || !body.text.trim()) {
      return fail(reply, 400, 'text is required');
    }
    const agent = getAgent(db, req.params.agentId);
    if (!agent) return fail(reply, 404, 'no such agent');
    try {
      const message = body.text.trim();
      const workflow = workflowMessage.exec(message);
      if (workflow) {
        // The normal message hooks already checked host, origin and any configured token.
        if (body.synthetic || req.headers[RELEASE_SCOPE_HEADER] !== undefined) {
          return fail(reply, 403, 'Send the Workflow release request from the Conductor message box.');
        }
        // All regions use ordinary chat. Keep numbered requests from older clients idempotent.
        if (body.releaseRequestId !== undefined) {
          return reply.send(await ownerMessage(db, agent.id, message, body.releaseRequestId,
            () => attested('inspect', agent.id, undefined, undefined, db),
            text => sup.sendMessage(agent.id, text, false)));
        }
      }
      if (!body.synthetic && /^(?:please\s+)?(?:cancel|stop|hold|pause)\s+(?:(?:the|my|this|pending|workflow)\s+)*deployment[.!]?$/i.test(message)) {
        cancelPendingWorkflow(db, agent.id);
      }
      const release = body.synthetic !== true && directRelease(message);
      if (release) {
        if (req.headers[RELEASE_SCOPE_HEADER] !== undefined) return fail(reply, 403, 'Send the release request from the Conductor message box.');
        const key = body.releaseRequestId;
        if (typeof key !== 'string' || !/^[0-9a-f]{32}$/.test(key)) return fail(reply, 400, 'Send the release request from the Conductor message box.');
        const command = await requestRelease(db, agent.id, release, key);
        eventLog().emit({ agentId: agent.id, projectId: agent.projectId, jobId: agent.jobId },
          { kind: 'user_text', text: `${message}\nRelease receipt ${command.id} (${command.state}).` });
        return reply.send({ ok: true, delivery: 'sent', command });
      }
      const result = sup.sendMessage(agent.id, message, body.synthetic === true);
      // Said as it is (Amendment 251): a deferred message names what it waits for.
      const waitingFor = result === 'deferred' ? sup.waitingFor(agent.id) : undefined;
      return reply.send({ ok: true, delivery: result, ...(waitingFor ? { waitingFor } : {}) });
    } catch (err) {
      // A folder that's gone says so in a sentence to show, with what recreates it (Amendment 199).
      if (err instanceof FolderGoneError) return folderRefused(reply, 'could not deliver message', err);
      if (err instanceof BranchError) return fail(reply, err.status, err.message);
      return fail(reply, 409, 'could not deliver message', String(err));
    }
  });

  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/interrupt', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    await sup.interrupt(req.params.agentId);
    return reply.send({ ok: true });
  });

  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/pause', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    // Until a time (Amendment 205), or with none until you resume it.
    const raw = asRecord(req.body as PauseAgentRequest | undefined)['until'];
    let until: string | null = null;
    if (raw !== undefined && raw !== null) {
      const why = timeProblem(raw);
      if (why) return fail(reply, 400, why);
      until = new Date(Date.parse(raw as string)).toISOString();
    }
    await sup.pauseAgent(req.params.agentId, userPauseNote(until), until);
    // A time a moment ago wakes it now rather than on the next look.
    if (until) void scheduler().tick();
    const answer: PauseAgentResponse = { ok: true, resumeAt: getAgent(db, req.params.agentId)?.resumeAt ?? null };
    return reply.send(answer);
  });

  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/resume-at', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    const body = asRecord(req.body as ResumeAtRequest | undefined);
    if (!('until' in body)) return fail(reply, 400, 'until is required: a time, or null for none');
    let until: string | null = null;
    if (body['until'] !== null) {
      const why = timeProblem(body['until']);
      if (why) return fail(reply, 400, why);
      until = new Date(Date.parse(body['until'] as string)).toISOString();
    }
    const refused = sup.setResumeAt(req.params.agentId, until);
    if (refused) return fail(reply, 409, refused);
    if (until) void scheduler().tick();
    const answer: PauseAgentResponse = { ok: true, resumeAt: until };
    return reply.send(answer);
  });

  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/resume', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    // Never refused for a budget (Amendment 180).
    sup.resumeAgent(req.params.agentId);
    return reply.send({ ok: true });
  });

  /*
   * Re-run from here (Amendment 102). Start the agents after this one again, each in its own
   * session, told that this one's reply changed. Running ones are stopped first; nothing in
   * the worktree is touched. A body is not needed: the plan is whatever the job looks like now.
   *
   * 409 when it can't be done, with the reason in `detail` (the agent has nothing after it, is
   * still working, an agent after it was stopped): the state is in the way,
   * not the request.
   */
  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/rerun', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    try {
      const done: RerunResponse = await sup.rerunFrom(req.params.agentId);
      return reply.send(done);
    } catch (err) {
      if (err instanceof RerunRefusedError) return fail(reply, 409, 'could not re-run', err.message);
      return fail(reply, 500, 'could not re-run the agents', String(err));
    }
  });

  /*
   * Hand off for an agent that ended its turn without calling `hand_off` (Amendment 104).
   * The body is the summary the agents after it are told, as the person edited it in Needs You.
   * It releases them. 400 for a summary that is not text; 409, with the sentence in `detail`,
   * when the agent is not waiting to be handed off or the summary is empty or too long.
   */
  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/hand-off', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<HandOffRequest>;
    if (typeof body.summary !== 'string') return fail(reply, 400, 'summary is required');
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    try {
      return reply.send({ agent: sup.handOffByUser(req.params.agentId, body.summary) });
    } catch (err) {
      if (err instanceof HandOffRefusedError) return fail(reply, 409, 'could not hand off', err.message);
      return fail(reply, 500, 'could not hand off', String(err));
    }
  });

  /*
   * Terminate. Deliberately a sibling of interrupt and pause rather than a DELETE:
   * nothing is deleted. The agent, its transcript and its spend all stay, and so does
   * every file it wrote — the agent just stops, permanently.
   */
  app.post<{ Params: { agentId: string } }>(
    '/api/agents/:agentId/terminate',
    async (req, reply) => {
      if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
      try {
        return reply.send({ agent: await sup.terminateAgent(req.params.agentId) });
      } catch (err) {
        return fail(reply, 500, 'could not terminate the agent', String(err));
      }
    },
  );

  /*
   * Remove, as opposed to terminate. A DELETE this time, because something really is
   * deleted: the agent row and — via ON DELETE CASCADE — its requests and run history.
   * The event log and the day's spend survive, and so does every file it wrote.
   *
   * It is also "remove from the stack" (ADR 0002): the agents that waited on it and hadn't
   * started wait on what it waited on. No second route and no mode — the only other
   * behaviour a mode could keep is leaving them waiting for good.
   */
  app.delete<{ Params: { agentId: string } }>('/api/agents/:agentId', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    try {
      // Removed from the stack (Amendment 88): `rewired` is who waits on what now.
      const rewired = await sup.deleteAgent(req.params.agentId);
      const body: RemoveAgentResponse = { removed: req.params.agentId, rewired };
      return reply.send(body);
    } catch (err) {
      return fail(reply, 500, 'could not remove the agent', String(err));
    }
  });

  app.delete<{ Params: { jobId: string } }>('/api/jobs/:jobId', async (req, reply) => {
    if (!getJob(db, req.params.jobId)) return fail(reply, 404, 'no such job');
    try {
      await sup.deleteJob(req.params.jobId);
      return reply.send({ removed: req.params.jobId });
    } catch (err) {
      return fail(reply, 500, 'could not remove the job', String(err));
    }
  });

  /** Terminate every agent in a job that has not already ended. */
  app.post<{ Params: { jobId: string } }>('/api/jobs/:jobId/terminate', async (req, reply) => {
    if (!getJob(db, req.params.jobId)) return fail(reply, 404, 'no such job');
    try {
      return reply.send({ agents: await sup.terminateJob(req.params.jobId) });
    } catch (err) {
      return fail(reply, 500, 'could not terminate the job', String(err));
    }
  });

  app.get<{ Params: { agentId: string } }>('/api/agents/:agentId/helper-setup', async (req, reply) => {
    const agent = getAgent(db, req.params.agentId);
    if (!agent) return fail(reply, 404, 'no such agent');
    return {
      helpers: agent.helperCap ?? 0,
      helperModel: getHelperModel(db, agent.id),
      helperRoles: getHelperRoles(db, agent.id),
    } satisfies HelperSetup;
  });

  app.put<{ Params: { agentId: string } }>('/api/agents/:agentId/helper-setup', async (req, reply) => {
    const agent = getAgent(db, req.params.agentId);
    if (!agent) return fail(reply, 404, 'no such agent');
    const provider = getAgentProvider(db, agent.id);
    if (agent.parentId || agent.status === 'stopped' || !backendFor(provider)?.capabilities.helperTools) {
      return fail(reply, 409, 'this agent cannot start helpers');
    }
    let setup: HelperSetup;
    try {
      const body = asRecord(req.body);
      if (typeof body.helpers !== 'number' || !Array.isArray(body.helperRoles)) {
        throw new Error('Send the helper limit and the complete list of helper roles.');
      }
      setup = parseHelperSetup(agent.role, provider, body);
      if (provider !== 'claude' && setup.helpers > 0) {
        const list = await providerModels(provider, backendFor(provider));
        for (const model of [setup.helperModel, ...setup.helperRoles.map((role) => role.model)]) {
          const why = model && providerModelRefusal(list, model);
          if (why) throw new Error(why);
        }
      }
    } catch (err) {
      return fail(reply, 400, 'invalid helper setup', (err as Error).message);
    }
    try {
      sup.updateHelperSetup(agent.id, setup);
      return setup;
    } catch (err) {
      return fail(reply, 409, 'could not change helper setup', (err as Error).message);
    }
  });

  app.post<{ Params: { agentId: string }; Body: { jobId: string; operation: string; enable: boolean } }>(
    '/api/agents/:agentId/release-review', async (req, reply) => {
      const agent = getAgent(db, req.params.agentId);
      const { operation, jobId, enable } = req.body ?? {};
      if (!agent || agent.jobId !== jobId || typeof enable !== 'boolean') return fail(reply, 409, 'Agent or job changed.');
      const pending = releaseReview(db, agent);
      if (!pending.includes(operation)) return fail(reply, 409, 'Permission already reviewed.');
      if (!enable) {
        const a = { ...agent.autonomy, release: { ...agent.autonomy.release } };
        if (operation === 'push') {
          if (agent.provider === 'codex') delete a.allowGithub;
          else a.disallowedTools = [...new Set([...a.disallowedTools, 'Bash(git push:*)'])];
        } else delete a.release[operation === 'merge' ? 'finalize' : 'deploy'];
        await sup.setAutonomy(agent.id, a);
      }
      const left = releaseReview(db, agent).filter(key => key !== operation);
      db.prepare('UPDATE release_review SET operations=? WHERE agent_id=? AND job_id=?')
        .run(JSON.stringify(left), agent.id, agent.jobId);
      return { remaining: left };
    });

  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/autonomy', async (req, reply) => {
    const agent = getAgent(db, req.params.agentId);
    if (!agent) return fail(reply, 404, 'no such agent');

    const body = (req.body ?? {}) as SetAutonomyRequest;
    let next: Autonomy;
    try {
      const provider = getAgentProvider(db, agent.id);
      next = autonomyFor(provider, { ...agent.autonomy, ...withOldMerge(agent.autonomy, asRecord(body.autonomy)) });
      if (agent.editReadOnly && !isDeepStrictEqual(next, readingAutonomy(next, provider))) {
        throw new Error('This agent must remain read-only. Launch a new agent to enable writing.');
      }
      if (provider === 'codex' && (isReadOnlyRole(agent.role) || agent.autonomy.mode === 'plan') && next.mode !== 'plan') {
        throw new Error('A read-only Codex agent must stay in read-only mode. Launch a new agent to enable edits.');
      }
    } catch (err) {
      return fail(reply, 400, 'invalid autonomy', (err as Error).message);
    }
    // Through the supervisor, which broadcasts it. Writing the row alone left every
    // other tab — and this tab's inspector — showing the old budget and pills.
    // A live run takes the mode and effort now where its engine can; the tool lists and the
    // budget are options of a run's start, so they are its next run's (Amendment 178).
    const appliesTo = await sup.setAutonomy(agent.id, next);
    const saved = getAgent(db, agent.id);
    if (!saved || saved.jobId !== agent.jobId) return fail(reply, 409, 'agent or job changed');
    reconcileGrants(db, agent, saved);
    return reply.send({ agentId: saved.id, jobId: saved.jobId, autonomy: saved.autonomy, appliesTo } satisfies SetAutonomyResponse);
  });

  /*
   * What an agent can be given (Amendment 40): the gateway's served models, named the
   * way Claude Code names them. `?fresh=1` asks again instead of using the ten-minute
   * cache — the picker's refresh, for when a model has just been added or retired.
   */
  /** Every engine, whether it can launch agents now, and what it can do (Amendment 74). */
  app.get('/api/providers', async (): Promise<{ providers: ProviderInfo[] }> => ({
    providers: await Promise.all(PROVIDERS.map(async (id) => {
      const f = backendFor(id);
      return {
        id,
        unavailable: id === 'codex' ? await codexUnavailable() : providerRefusal(id),
        capabilities: f?.capabilities ?? { defer: false, resume: false, costUsd: false, effort: false, planMode: false, helperTools: false },
      };
    })),
  }));

  /*
   * `?provider=` (Amendment 78): none, or `claude`, is the catalog exactly as it was. Any
   * other provider answers a ProviderModelList — empty with a note, never a 500, when it
   * isn't built or couldn't be asked.
   */
  app.get<{ Querystring: { fresh?: string; provider?: string } }>('/api/models', async (req, reply) => {
    const fresh = req.query.fresh === '1';
    const provider = req.query.provider || 'claude';
    if (!isProvider(provider)) {
      return fail(reply, 400, 'unknown provider', `${JSON.stringify(provider)} — one of ${PROVIDERS.join(', ')}`);
    }
    return provider === 'claude' ? catalog(fresh) : providerModels(provider, backendFor(provider), fresh);
  });

  /*
   * Unlike autonomy, a model change can reach a LIVE run: streaming input makes
   * `Query.setModel()` available, so `appliesTo` is 'now' when there is one to change.
   * Only an exact id is accepted, and when the gateway has said what it serves, only
   * one of those — so a typo or a retired model cannot become a run that fails on its
   * first turn.
   */
  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/model', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');

    // Checked against the list of the engine it runs on, which never changes (Amendment 78).
    const provider = getAgentProvider(db, req.params.agentId);
    const raw = asRecord(req.body as SetModelRequest | undefined)['model'];
    const model = typeof raw === 'string' ? raw.trim() : '';
    if (!model) {
      const from = provider === 'claude' ? 'GET /api/models' : `GET /api/models?provider=${provider}`;
      return fail(reply, 400, 'unknown model', `no model was given — pick one from ${from}.`);
    }
    const refused = provider === 'claude'
      ? refusal(model)
      : providerModelRefusal(await providerModels(provider, backendFor(provider)), model);
    if (refused) return fail(reply, 400, 'unknown model', refused);

    try {
      const appliesTo = await sup.setModel(req.params.agentId, model);
      const res: SetModelResponse = { model, appliesTo };
      return reply.send(res);
    } catch (err) {
      return fail(reply, 409, 'could not switch the model', String(err));
    }
  });

  // ── requests (the attention queue) ──────────────────────────────────────

  /**
   * Put an alert away (F13). Stored, so it stays away after a reload and a restart; an
   * alert's id names one occurrence, so the next failure of the same agent still shows.
   */
  app.post<{ Params: { id: string } }>('/api/alerts/:id/dismiss', async (req, reply) => {
    if (!alerts().dismiss(req.params.id)) {
      return fail(reply, 404, 'no such alert', 'it may have cleared on its own');
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/alerts/:id/complete-step', async (req, reply) => {
    try {
      const delivery = await sup.completeManualStep(req.params.id);
      return delivery === 'queued' ? reply.code(202).send({ delivery }) : reply.code(204).send();
    } catch (err) {
      return fail(reply, 409, 'could not confirm step', String(err));
    }
  });

  app.get('/api/requests', async (): Promise<{ pending: PendingRequest[] }> => ({
    pending: arbiter().pending(),
  }));

  app.post<{ Params: { requestId: string } }>(
    '/api/requests/:requestId/decide',
    async (req, reply) => {
      const body = (req.body ?? {}) as DecideRequest;

      let decision: Decision;
      try {
        decision = parseDecision(body.decision);
      } catch (err) {
        return fail(reply, 400, 'invalid decision', String(err));
      }

      // `defer` drops updatedInput, so "edit & run" is only honest on the held
      // path. Refusing here beats silently running the unedited command.
      const pending = arbiter()
        .pending()
        .find((p) => p.requestId === req.params.requestId);
      if (pending && pending.blockMode === 'parked' && decision.type === 'allow_edited') {
        return fail(
          reply,
          409,
          'allow_edited is not available for a parked request',
          'the SDK drops updatedInput on the resume path — deny it and reissue instead',
        );
      }

      try {
        await arbiter().decide(req.params.requestId, decision);
        return reply.send({ ok: true });
      } catch (err) {
        return fail(reply, 409, 'could not apply decision', String(err));
      }
    },
  );

  /*
   * An agent waiting to be tried again because the model couldn't be reached (Amendment 123).
   * `retry-now` ends the wait and tries at once; `stop-retrying` gives up and ends the agent
   * `failed`, as a failure always did. Both 409, with the sentence in `detail`, when the agent
   * is not waiting (it may have started, or been stopped, a moment ago), or, for retry-now,
   * while everything is paused until a time.
   */
  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/retry-now', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    try {
      sup.retryNow(req.params.agentId);
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof RetryRefusedError) return fail(reply, 409, 'could not retry now', err.message);
      return fail(reply, 500, 'could not retry now', String(err));
    }
  });

  app.post<{ Params: { agentId: string } }>('/api/agents/:agentId/stop-retrying', async (req, reply) => {
    if (!getAgent(db, req.params.agentId)) return fail(reply, 404, 'no such agent');
    try {
      const done: StopRetryingResponse = { agent: sup.stopRetrying(req.params.agentId) };
      return reply.send(done);
    } catch (err) {
      if (err instanceof RetryRefusedError) return fail(reply, 409, 'could not stop retrying', err.message);
      return fail(reply, 500, 'could not stop retrying', String(err));
    }
  });

  /*
   * A provider that isn't answering, and the agents waiting for it to come back (Amendment 192).
   * `retry-now` checks it at once, and resumes the agent that has waited longest if it answers;
   * `stop-waiting` ends every agent waiting for it `failed`, as the run that failed would have.
   * Both 409, with the sentence in `detail`, when no agent waits for it, or, for retry-now,
   * while everything is paused until a time.
   */
  app.post<{ Params: { provider: string } }>('/api/outages/:provider/retry-now', async (req, reply) => {
    try {
      sup.checkProvider(req.params.provider);
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof RetryRefusedError) return fail(reply, 409, 'could not check now', err.message);
      return fail(reply, 500, 'could not check now', String(err));
    }
  });

  app.post<{ Params: { provider: string } }>('/api/outages/:provider/stop-waiting', async (req, reply) => {
    try {
      const done: StopWaitingResponse = { agents: sup.stopWaiting(req.params.provider) };
      return reply.send(done);
    } catch (err) {
      if (err instanceof RetryRefusedError) return fail(reply, 409, 'could not stop waiting', err.message);
      return fail(reply, 500, 'could not stop waiting', String(err));
    }
  });

  app.log.info('Track A session engine ready');
}
