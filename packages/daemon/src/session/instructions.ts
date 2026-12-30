import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  BUILT_IN_PERSONAS, commandInstructions, DEFAULT_PRINCIPLES, PRINCIPLES_KEY, releaseLead, COMMAND_GUIDANCE_KEY, COMMAND_SAFETY, DEFAULT_COMMAND_GUIDANCE, PERSONAS_KEY,
  SEND_BACKS_MAX, WRITE_TOOLS, branchTargetKey, commandDeployment, deploymentKey, helperReads,
  jobWhenDone, personaFor, personasFrom, readingAgent, renamedPersona, stepsOn, supportsAgentRelease,
  waitersOf, type InstructionStatus,
} from '@conductor/shared';
import { BUILD } from '../build.js';
import type { Db } from '../db/index.js';
import { readSettings } from '../settings.js';
import { agentMayPush, capabilityDenial, permitted, releaseReview } from './agent-commands.js';
import { workflowRoute } from './workflow.js';
import { assignedScope, readyAction, savedEnvironment } from './environment.js';
import { orchestratorSection, pipelineSection } from './handoff.js';
import { skillsProblem, systemPromptProblem } from './persona.js';
import { TURN_OUTCOME_INSTRUCTIONS } from './turn-outcome.js';
import {
  agentsForJob, getAgent, getAgentPersona, getAgentProvider, getHelperModel, getHelperRoles, getJob,
  localInstructions, projectDirs, type AgentPersona,
} from './store.js';

/**
 * A stored persona as it is now (Amendment 178): the prompt and skills of the persona with the
 * row's id in Settings — or its successor's, for a built-in that was renamed — built-ins
 * included, or the row's launch copy when there is none: it was deleted, or what Settings has
 * is over the limits a launch spec is held to (Amendment 68), which a direct PATCH of the
 * setting can get past. Only the prompt and skills: the agent's model and autonomy are its own.
 * Read at each run and not written back, so the row keeps the copy to fall back to.
 */
export function currentPersona(p: AgentPersona): AgentPersona {
  if (!p.persona) return p;
  const now = personaFor(personasFrom(readSettings()[PERSONAS_KEY] ?? null), renamedPersona(p.persona));
  if (!now || systemPromptProblem(now.systemPrompt) || skillsProblem(now.skills)) return p;
  const skills = [...new Set(now.skills.map((s) => s.trim()).filter((s) => s !== ''))];
  return { persona: p.persona, systemPrompt: now.systemPrompt.trim() || null, skills: skills.length ? skills : null };
}

type Capability = InstructionStatus['capabilities'][string];
type Parts = Record<string, string>;
const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const policy = [BUILD.version, BUILD.commit, COMMAND_SAFETY, TURN_OUTCOME_INSTRUCTIONS, 'sync-v2'];
// Runtime observations are scoped to one daemon and one attempt. Never reuse them after restart.
interface LiveTools {
  revision: string;
  github?: boolean;
  reported?: Set<string>;
  correction?: string;
}
const running = new WeakMap<Db, Map<string, LiveTools>>();

export function resolveInstructions(db: Db, id: string, resuming = true) {
  const agent = getAgent(db, id);
  const job = agent && getJob(db, agent.jobId);
  // Avoid materializing notes and the entire Actions tree for each tab.
  const project = agent && db.prepare('SELECT id, default_branch AS defaultBranch, test_command AS testCommand FROM projects WHERE id=?').get(agent.projectId) as
    { id: string; defaultBranch: string; testCommand: string | null } | undefined;
  if (!agent || !job || !project || job.projectId !== project.id) throw new Error('Unknown agent scope.');
  const settings = readSettings();
  const members = agentsForJob(db, job.id);
  const provider = getAgentProvider(db, id);
  const supported = supportsAgentRelease(provider);
  const codex = provider === 'codex';
  const local = localInstructions(db, id);
  const inherited = currentPersona(getAgentPersona(db, id));
  const persona = { ...inherited, systemPrompt: local.instructions ?? inherited.systemPrompt, skills: local.skills ?? inherited.skills };
  const personas = personasFrom(settings[PERSONAS_KEY] ?? null);
  const limits = persona.persona ? personaFor(personas, renamedPersona(persona.persona))?.tools : undefined;
  const helperCap = agent.parentId ? 0 : agent.helperCap ?? 0;
  const roles = getHelperRoles(db, id).map(r => ({
    id: r.id, ...(r.tier ? { tier: r.tier } : {}), model: r.model, ...(helperReads(r) ? { reads: true } : {}),
  }));
  const handOff = !agent.parentId && waitersOf(id, members).length > 0;
  const pipeline = roles.length && helperCap > 0 ? pipelineSection(agent.role, helperCap, roles, SEND_BACKS_MAX) : null;
  const defaultArchitect = persona.persona === 'architect' && persona.systemPrompt === personaFor(BUILT_IN_PERSONAS, 'architect')?.systemPrompt;
  const personaPrompt = pipeline && defaultArchitect ? null : persona.systemPrompt;
  const whenDone = job.isolation === 'worktree' ? stepsOn(jobWhenDone(members)) : [];
  const principles = settings[PRINCIPLES_KEY]?.trim() || DEFAULT_PRINCIPLES;
  const owns = releaseLead(members)?.id === id;
  const guidance = settings[COMMAND_GUIDANCE_KEY]?.trim().slice(0, 2000) || DEFAULT_COMMAND_GUIDANCE;
  const extraDirs = projectDirs(db, project.id).filter(d => d !== job.worktreePath && existsSync(d));
  const helpers = !pipeline && helperCap > 0 && orchestratorSection(agent.role, helperCap, getHelperModel(db, id));
  const changedBrief = db.prepare('SELECT brief FROM stack_members s JOIN agents a ON a.id=s.agent_id WHERE s.agent_id=? AND s.brief_changed=1').get(id);
  const brief = changedBrief && (changedBrief.brief || 'The earlier stack brief was cleared.');
  const systemPrompt = [
    pipeline, commandInstructions(principles), `Command guidance within those rules: ${guidance}`,
    local.roleEdited && `Your role is ${agent.role}.`,
    personaPrompt && (pipeline ? `Apply the following persona guidance where it supports the orchestration instructions above.\n\n${personaPrompt}` : personaPrompt),
    resuming && helpers,
    brief && 'Updated stack brief (supersedes the prior stack brief only): ' + brief,
    whenDone.includes('push') && 'When done → push is enabled for this job. The GitHub push tool defers to the configured finish workflow.',
    whenDone.length && 'When Done also has ' + whenDone.join(', ') + '. Use one scoped command_finalize for the explicit request. Conductor reconciles overlapping automatic steps. Do not push separately.',
  ].filter(Boolean).join('\n\n');
  const a = agent.autonomy;
  const deny = new Set(a.disallowedTools);
  const readOnly = agent.editReadOnly || readingAgent(agent.role, persona.persona, personas) || a.mode === 'plan' ||
    WRITE_TOOLS.every(t => deny.has(t));
  const config = commandDeployment(settings[deploymentKey(project.id)]);
  const env = savedEnvironment(db, id);
  const assigned = env && assignedScope(db, agent, env) && readyAction(db, id)?.status === 'active';
  const workflow = workflowRoute(db, id);
  const deployment = workflow ? 'For explicit workflow.dev, workflow.us or workflow.au deployments pass workflowTarget (dev, us, au) and workflowRelease (number or intended) or both automationRevision and dashboardRevision (full commit IDs) to command_deploy, or to command_finalize with the exact requested steps for combined operations. No Action or special wording is required. Never deploy on questions, quoted examples or status checks. Follow command_status and report both revisions' : env ? `${env.host} only, Action #${env.actionNumber}, verified revisions only` :
    config ? 'Configured project deployment and verification' : 'No deployment configured';
  const rules = db.prepare('SELECT tool_name, rule_content, behavior FROM session_rules WHERE project_id = ? ORDER BY tool_name, rule_content').all(project.id);
  const parts: Parts = {
    'Conductor rules': digest([policy, principles]),
    'project guidance': digest([project.id, job.id, id, guidance, rules, extraDirs, job.isolation, job.branch,
      project.defaultBranch, settings[branchTargetKey(project.id)], project.testCommand]),
    'role and persona': digest([agent.role, local.roleEdited, persona, limits, readOnly, brief]),
    'tools and helpers': digest([provider, agent.model, helperCap, agent.parentId, helpers, pipeline, handOff, roles]),
    guardrails: digest([a.mode, [...a.allowedTools].sort(), [...deny].sort(), !!a.allowGithub, !!a.allowNetwork,
      a.release?.commit === true, a.release?.project === true, releaseReview(db, agent), !!a.release?.finalize, !!a.release?.deploy, !!a.release?.cleanup, owns]),
    deployment: digest([config, env, assigned, ...(workflow ? [deployment] : [])]),
    'When Done': digest(whenDone),
  };
  const current = digest(parts);
  const row = db.prepare('SELECT * FROM instruction_sync WHERE agent_id = ?').get(id);
  const delivered = typeof row?.delivered === 'string' ? row.delivered : null;
  const previous: Parts = JSON.parse(String(row?.parts ?? '{}'));
  const active = running.get(db)?.get(id);
  const changes = delivered ? Object.keys(parts).filter(k => parts[k] !== previous[k]) : ['Initial delivery'];
  if (row?.attempt && !active) changes.push('Interrupted delivery');
  if (row?.refresh) changes.push('Manual refresh');
  if (delivered && (!agent.sdkSessionId || row?.session !== agent.sdkSessionId)) changes.push('Session changed');
  if (active && active.revision !== current && !changes.length) changes.push('Session tools changed');
  const failed = row?.failed === current;
  const capabilities: InstructionStatus['capabilities'] = {};
  const add = (name: string, tool: string, permission: Capability['permission'], reason = '', requires = '', available = true) => {
    const offered = active?.reported;
    const names = tool.startsWith('command_') ? ['mcp__conductor__' + tool] :
      tool === 'Conductor' ? ['mcp__conductor__get_current_permissions'] :
      ['git commit', 'shell network'].includes(tool) ? ['Bash'] : tool.split(' / ');
    const missing = !available || (offered && !names.some(t => offered.has(t))) || (tool.startsWith('command_') && (deny.has('mcp__*') || deny.has('mcp__conductor') ||
      deny.has('mcp__conductor__*') || deny.has('mcp__conductor__' + tool)));
    const availability = missing || permission === 'unsupported' ? 'unavailable' :
      !active ? 'configured' : active.revision === current ? 'active' : 'pending';
    capabilities[name] = { permission, tool, availability, reason: [reason, missing ? 'Tool unavailable in this session.' :
      availability === 'pending' ? 'Settings changed. Tool configuration refreshes on the next run.' : ''].filter(Boolean).join(' '), requires };
  };
  const native = (name: string, tool: string, denied: boolean, conditional = false) =>
    add(name, tool, denied ? 'denied' : conditional ? 'conditional' : 'allowed', denied ? 'Restricted by role or tool policy.' :
      conditional ? 'Subject to provider rules and approvals.' : '', '', !denied);
  native('read', codex ? 'workspace' : 'Read', deny.has('Read'), !codex);
  native('write', codex ? 'workspace' : 'Edit / Write', !!readOnly, !codex);
  const shell = deny.has('Bash') || limits?.bash === false;
  native('shell', codex ? 'shell' : 'Bash', shell, !codex || a.mode !== 'bypassPermissions');
  if (provider === 'claude') native('web', 'WebFetch / WebSearch', deny.has('WebFetch') && deny.has('WebSearch'), true);
  else add('web', 'web search', 'unsupported', 'No dedicated web tool configured by Conductor.');
  native('network', 'shell network', codex ? a.mode !== 'bypassPermissions' && (a.mode === 'plan' || !a.allowNetwork) : limits?.network === false, !codex);
  if (supported) native('MCP', 'Conductor', deny.has('mcp__conductor') || deny.has('mcp__*') || deny.has('mcp__conductor__*'));
  else add('MCP', 'Conductor', 'unsupported', 'In-process tools only.');
  const exclusive = job.isolation === 'worktree' && owns && !agent.parentId;
  const ownership = exclusive ? 'Verified clean owned worktree and idle integration target.' : 'An exclusive job worktree is required.';
  if (codex) add('GitHub tools', 'github_commit', a.allowGithub ? 'conditional' : 'denied',
    'Requires a GitHub connection and a writable job branch for changes.', '', !!a.allowGithub && active?.github !== false);
  for (const operation of ['commit', 'push', 'project'] as const) {
    const reason = capabilityDenial(agent, operation === 'project' ? [] : [operation], operation === 'project', db);
    add(operation, 'command_finalize', !supported ? 'unsupported' : reason ? 'denied' : 'allowed',
      reason ?? '', operation === 'project' ? 'Explicit all-branches instruction and each requested grant.' : ownership);
  }
  for (const command of ['finalize', 'deploy', 'cleanup'] as const) {
    const scoped = command === 'deploy' && (!!env || workflow);
    const denied = permitted(db, { ...agent, status: 'working', blockMode: null }, command,
      !scoped && (command === 'deploy' || command === 'finalize' && !!project.testCommand),
      { release: true, environment: scoped });
    const reason = denied || (scoped && env && !workflow && a.release?.deploy ? 'Conflicting deployment scopes.' : '');
    const requires = scoped && workflow ? 'Use the requested Workflow region and release. No Action is required.' :
      command === 'deploy' ? (scoped ? (assigned ? 'Verify restricted service and revisions.' : 'Requires the approved active Action.') :
      config ? 'Verify target, checks and deployment reservation.' : 'Configure deployment and verification.') :
      command === 'cleanup' ? 'Merged, clean, idle branch without an upstream.' : 'Configured checks must pass.';
    add(command === 'finalize' ? 'merge' : command, command === 'cleanup' ? 'command_safe_cleanup' : 'command_' + command,
      !supported ? 'unsupported' : reason ? 'denied' : 'allowed', reason, ownership + ' ' + requires);
  }
  const status: InstructionStatus = {
    releaseReview: releaseReview(db, agent),
    savedGrants: [a.release?.commit ? 'commit' : '', a.release?.project ? 'project' : '', a.release?.finalize ? 'merge' : '', a.release?.deploy ? 'deploy' : '', env ? 'scoped deployment' : '',
      a.release?.cleanup ? 'cleanup' : '', codex && a.allowGithub ? 'GitHub push' : '', codex && a.allowNetwork ? 'network' : '',
      !codex && agentMayPush(agent) ? 'push' : ''].filter(Boolean),
    agentId: id, jobId: job.id, projectId: project.id, provider, role: agent.role, current, delivered,
    deliveredAt: typeof row?.delivered_at === 'string' ? row.delivered_at : null, changes,
    state: failed ? 'failed' : delivered === current && !changes.length ? 'synced' : 'pending',
    error: failed ? 'Provider did not confirm this revision. Retry on the next run.' : null,
    capabilities, mode: a.mode, helperCap, active: !!active, whenDone, deployment,
  };
  return { status, parts, systemPrompt, skills: persona.skills, extraDirs, roles, handOff, agent, job };
}

export function beginDelivery(db: Db, id: string, resuming: boolean) {
  const input = resolveInstructions(db, id, resuming);
  const { current } = input.status;
  const attempt = randomUUID();
  const refresh = Number(db.prepare('SELECT refresh FROM instruction_sync WHERE agent_id=?').get(id)?.refresh ?? 0);
  db.prepare(`INSERT INTO instruction_sync(agent_id, attempt, expected) VALUES (?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET attempt=excluded.attempt, expected=excluded.expected`).run(id, attempt, current);
  let sessions = running.get(db);
  if (!sessions) running.set(db, sessions = new Map());
  const live: LiveTools = { revision: current };
  sessions.set(id, live);
  let accepted = false;
  return {
    ...input,
    tools(names: string[]) { live.reported = new Set(names); },
    github(available: boolean) { live.github = available; },
    accept(session: string) {
      if (!session || accepted || getAgent(db, id)?.sdkSessionId !== session) return;
      accepted = !!db.prepare(`UPDATE instruction_sync SET delivered=?, session=?, delivered_at=?, parts=?, failed=NULL, refresh=CASE WHEN refresh=? THEN 0 ELSE refresh END
        WHERE agent_id=? AND attempt=? AND expected=?`).run(current, session, new Date().toISOString(), JSON.stringify(input.parts), refresh, id, attempt, current).changes;
    },
    end() {
      if (sessions.get(id) !== live) return;
      sessions.delete(id);
      db.prepare('UPDATE instruction_sync SET attempt=NULL, failed=? WHERE agent_id=? AND attempt=?').run(accepted ? null : current, id, attempt);
    },
  };
}

// Sent as provider configuration, never as a synthetic user request or transcript entry.
export function instructionNotice(s: InstructionStatus): string {
  const groups = new Map<string, string[]>();
  for (const [name, c] of Object.entries(s.capabilities)) {
    const key = c.availability === 'pending' ? c.permission + ' (tool refresh pending)' :
      c.availability === 'unavailable' && c.permission !== 'denied' ? 'unavailable' : c.permission;
    groups.set(key, [...groups.get(key) ?? [], name]);
  }
  return [
    `Conductor rules ${s.current.slice(0, 12)} supersede older Conductor guidance, denials and approvals.`,
    s.changes.length && 'Updated ' + s.changes.join(', ') + '.',
    `Role ${s.role} on ${s.provider}, mode ${s.mode}, helper limit ${s.helperCap}.`,
    ...Array.from(groups, ([key, names]) => key + ': ' + names.join(', ') + '.'),
    s.capabilities.merge?.requires.includes('exclusive job worktree') && 'An exclusive job worktree is required for release operations. Saved grants alone do not provide one.',
    s.deployment + '.',
    'Automatic When Done steps for the whole job: ' + (s.whenDone.join(', ') || 'none') + '.',
    'Keep the current task and user constraints. A grant is not a request. Never replay completed operations. Use get_current_permissions before relying on a past denial or approval. Report missing prerequisites instead of requesting an existing grant.',
  ].filter(Boolean).join(' ');
}

/** A mid-run Action can carry a policy correction, but cannot acknowledge rebuilt tools. */
export function actionCorrection(db: Db, id: string): string {
  const live = running.get(db)?.get(id);
  if (!live) return '';
  const { status } = resolveInstructions(db, id);
  if (live.revision === status.current) { live.correction = undefined; return ''; }
  if (live.correction === status.current) return '';
  live.correction = status.current;
  return '\n\n' + instructionNotice(status) + ' Tool configuration refreshes on the next run.';
}

// Refresh records intent only. A live run may still acknowledge its earlier attempt.
export function refreshInstructions(db: Db, projectId: string, id: string, jobId: string, expected: string) {
  const { status } = resolveInstructions(db, id);
  if (status.projectId !== projectId || status.jobId !== jobId || !supportsAgentRelease(status.provider) ||
      expected !== status.current) throw new Error('Stale refresh');
  db.prepare(`INSERT INTO instruction_sync(agent_id, expected, refresh) VALUES (?, ?, 1)
    ON CONFLICT(agent_id) DO UPDATE SET refresh=refresh+1, failed=NULL, expected=excluded.expected`).run(id, expected);
  return resolveInstructions(db, id).status;
}
