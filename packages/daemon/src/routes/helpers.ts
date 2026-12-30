/**
 * The Conductor tools an agent calls — an MCP server over HTTP. (Amendments 51, 104)
 *
 * One endpoint per agent, `/mcp/agents/:agentId`, so the call names who is asking and
 * no tool argument can claim to be someone else. It speaks the few JSON-RPC methods a
 * client needs for tools — `initialize`, `tools/list`, `tools/call`, plus notifications,
 * answered with 202 — and replies with plain JSON, which the streamable-HTTP transport
 * allows. No streams, no sessions: every call is answered at once.
 *
 * An orchestrator gets `start_helper` and `list_helpers`; an agent that others wait for gets
 * `hand_off` (Amendment 104); one agent can be both. `toolsFor` says which, and `tools/list`
 * answers with that agent's own. A helper never gets `hand_off`: it hands its reply to the agent
 * that started it, and an orchestrated stack's orchestrator judges the result in its place
 * (Amendment 128).
 *
 * The orchestrator of an orchestrated stack (Amendment 128) has a `start_helper` that takes a
 * `role`, one of the roles it was launched with, and a cheaper `tier`; the schema it is given
 * names them. An ordinary orchestrator's is as it always was.
 *
 * Bound like everything else here: the daemon's localhost guard runs first, and a
 * CONDUCTOR_TOKEN, when set, is sent by the runner as a header.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { RELEASE_TOOLS, SEND_BACKS_MAX, type ReleaseTool } from '@conductor/shared';
import { actionCorrection, resolveInstructions } from '../session/instructions.js';
import { openDb } from '../db/index.js';
import { ACTION_DECISION_INSTRUCTIONS } from '../session/actions.js';
import { callReleaseTool } from '../session/release-requests.js';
import { ownsReleaseScope, RELEASE_SCOPE_HEADER } from '../session/release-scope.js';
import { BranchError } from '../workspace/branches.js';
import { supervisor } from '../session/supervisor.js';

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export const HAND_OFF = 'hand_off';
/** Amendment 224: the Actions an agent is given, worked one at a time. */
export const ACTION_NEXT = 'action_next';
export const ACTION_CLOSE = 'action_close';
/** Amendment 225: every agent reads its project's Actions, adds to them and changes them. */
export const ACTIONS_LIST = 'actions_list';
export const ACTION_ADD = 'action_add';
export const ACTION_UPDATE = 'action_update';
/** Amendment 231: an Action its agent cannot finish without the user. */
export const ACTION_BLOCKED = 'action_blocked';
/** Amendment 233: an agent manages its project's Actions, deleting included. */
export const ACTION_DELETE = 'action_delete';
export const ACTION_GROUP_DELETE = 'action_group_delete';
export const ACTIONS_MANAGE = 'actions_manage';
const ACTION_TOOLS = new Set([ACTIONS_MANAGE, ACTIONS_LIST, ACTION_ADD, ACTION_UPDATE, ACTION_NEXT, ACTION_CLOSE, ACTION_BLOCKED, ACTION_DELETE, ACTION_GROUP_DELETE]);

const TURN_OUTCOME = 'turn_outcome';
const PERMISSIONS = 'get_current_permissions';
const releaseTools = new Set<string>(RELEASE_TOOLS);

const releaseDescriptions: Record<ReleaseTool, string> = {
  command_finalize: 'Interpret the user’s natural language, including exclusions. For multiple named projects supply projects together. Follow each pending result with command_status by id. Set steps to exactly the requested operations. Default scope job means my branch. Use project for a request covering all branches. Put explicit exclusions in exclude, including any automatic steps to omit. Preview lists the target, included and skipped branches without running. No second approval. Follow running or queued receipts with command_status.',
  command_deploy: 'Deploy and verify on explicit user instruction. For Workflow pass workflowTarget with workflowRelease (number or intended) or both automationRevision and dashboardRevision commit IDs. No Action needed. Use command_finalize for combined operations. For general releases with exclusions use command_finalize. Follow the receipt with command_status.',
  command_preview_cleanup: 'Preview which of your work can be safely cleaned up. This is read-only and gives no consent to clean up.',
  command_safe_cleanup: 'Safely clean up your exclusively owned, integrated worktree now, under "Allow Safe Cleanup by Agents". Runs at once with no approval.',
  command_status: 'Read your latest scoped command report, or one by receipt id. Set wait to follow a running one until it ends or the call must answer.',
};

export const MCP_TOOLS = [
  {
    name: 'start_helper',
    description:
      'Start a helper agent on one part of the task. It works in this same folder, at the same time, with your model and ' +
      'permissions, and replies with what it did. Returns its role. Give each helper a part that does not touch the ' +
      'same files as another.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The part of the work this helper does, said in full.' },
        name: { type: 'string', description: 'A short name for it, like "api" or "tests". Optional.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'list_helpers',
    description: 'See your helpers’ roles, statuses and replies, plus current slot usage and available slots across all jobs.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: HAND_OFF,
    description:
      'Hand your work on to the agents that wait for you. Call it when you are done, with a summary of what they need: ' +
      'what you did, what you decided and why, what is left, and the files to look at. They start after your turn ends, ' +
      'and are told this summary first, then your conversation. If your turn ends without calling it they do not start: ' +
      'you wait for the user to hand off for you.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'What the next agents need from your work, said in full.' },
      },
      required: ['summary'],
    },
  },
  {
    name: TURN_OUTCOME,
    description: 'Report the outcome of this turn before ending it. Use actual permission tools for approval.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { enum: ['complete', 'waiting_for_answer', 'waiting_for_approval', 'waiting_for_user_action'] },
        detail: { type: 'string', description: 'The exact question, manual step, or completed milestone. Omit for optional offers.' },
        action_number: { type: 'number', description: 'The Action you are handling, if any.' },
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { label: { type: 'string' }, description: { type: 'string' } },
                  required: ['label'],
                },
              },
            },
            required: ['question'],
          },
          description: 'The required decision and its choices, when known.',
        },
      },
      required: ['status'],
    },
  },
  {
    name: ACTIONS_LIST,
    description:
      "This project's Actions: its to-do list, in named groups, kept in Conductor and shown to the user on the Actions " +
      'screen. Each item has a #, a status (new, assigned, active, hold, closed), a priority (P1 highest to P5 lowest) and ' +
      'the agent it is given to. Give a group to see it in full, with descriptions and what was done on closed ones.',
    inputSchema: {
      type: 'object',
      properties: { group: { type: 'string', description: 'A group name, to see that group in full. Optional.' } },
    },
  },
  {
    name: ACTION_ADD,
    description:
      "Add a to-do to this project's Actions, at the end of a group, by the group's name; a group that is not there yet is " +
      'made. Add work on the user’s instruction. Check for an existing item before retrying. ' +
      'If the group is given to an agent, the item is given to it too.',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: 'The group to add it to, by name.' },
        name: { type: 'string', description: 'What to do, in a line.' },
        description: { type: 'string', description: 'The detail: what done looks like, the files, anything to know. Optional.' },
        priority: { type: 'integer', minimum: 1, maximum: 5, description: '1 is the highest, 5 the lowest; 3 when not given.' },
      },
      required: ['group', 'name'],
    },
  },
  {
    name: ACTION_UPDATE,
    description:
      "Change one of this project's Actions by its #: its name, description or priority (only while it is new or assigned), " +
      'or put it on hold and take it off. Use actions_manage to manage assignments on user instruction.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'integer', description: "The Action's #." },
        name: { type: 'string' },
        description: { type: 'string' },
        priority: { type: 'integer', minimum: 1, maximum: 5 },
        hold: { type: 'boolean', description: 'true puts it on hold; false takes it off.' },
      },
      required: ['number'],
    },
  },
  {
    name: ACTION_NEXT,
    description:
      "Your next Action: the next thing the user gave you to do in this project's Actions, with its # and what it asks. " +
      'It is marked active. Do it, then call action_close with its # and what you did. Call action_next again for the one after, until it says there is nothing left. ' +
      ACTION_DECISION_INSTRUCTIONS,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: ACTION_CLOSE,
    description:
      'Close an Action you have finished, by its #, with a summary of what you did and anything left for the user. Only ' +
      'your own; one the user put on hold, stop working on.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'integer', description: "The Action's #, as action_next gave it." },
        summary: { type: 'string', description: 'What you did, the files you changed, and anything left for the user.' },
      },
      required: ['number', 'summary'],
    },
  },
  {
    name: ACTION_BLOCKED,
    description:
      'Say you are blocked on one of your Actions: you cannot finish it without the user (access or a password, a ' +
      'decision, something only they can set up, like a DNS record). It goes on hold and shows as Blocked to the ' +
      'user in Needs You with your reason, and you go on: call action_next for your next one. For a decision, write ' +
      'the exact question, including choices and consequences when known. Use this when setting the Action aside. ' +
      'If waiting for an immediate answer to continue, use the structured question tool instead.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'integer', description: "The Action's #." },
        reason: { type: 'string', description: 'Exactly what you need from the user to finish it, and what you have done so far.' },
      },
      required: ['number', 'reason'],
    },
  },
  {
    name: ACTION_DELETE,
    description:
      "Delete Actions of this project by their #s to tidy up closed ones or remove unassigned, inactive ones " +
      'when the user asks. An active, assigned, or missing Action prevents the whole deletion.',
    inputSchema: {
      type: 'object',
      properties: {
        numbers: { type: 'array', items: { type: 'integer' }, minItems: 1, description: 'The #s to delete, like [3, 7, 12].' },
      },
      required: ['numbers'],
    },
  },
  {
    name: ACTION_GROUP_DELETE,
    description: "Delete a group of this project's Actions, by its name, with every item in it. The group must be unassigned and all its Actions must be inactive and unassigned, or closed.",
    inputSchema: {
      type: 'object',
      properties: { group: { type: 'string', description: 'The group, by name.' } },
      required: ['group'],
    },
  },
  {
    name: ACTIONS_MANAGE,
    description: 'Manage this project’s Actions on the user’s instruction. Select numbers, inclusive ranges or named groups. ' +
      'Group assignment also changes the default. For item-only changes omit groups. Hold/unhold on a group preserves individual holds. ' +
      'Create an item in destination, rename_group with name, move to destination, order one group with every number in order. ' +
      'Use edit for fields and dependencies. Close with summary, block with reason. Report saved owners, skipped reasons and queue state.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['list', 'create_group', 'create', 'rename_group', 'edit', 'order', 'move',
          'assign', 'reassign', 'unassign', 'hold', 'unhold', 'start', 'resume', 'block', 'close', 'reopen', 'delete'] },
        numbers: { type: 'array', items: { type: 'integer' } },
        ranges: { type: 'array', items: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'integer' } } },
        groups: { type: 'array', items: { type: 'string' } },
        exclude: { type: 'array', items: { type: 'integer' }, description: 'Action numbers to leave unchanged.' },
        agent: { type: 'string', description: 'Agent or stack name or ID. Stacks route to their lead.' },
        destination: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' },
        priority: { type: 'integer', minimum: 1, maximum: 5 },
        dependencies: { anyOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'string', enum: ['group'] }] },
        reason: { type: 'string' }, summary: { type: 'string' },
      },
    },
  },
];


/** A role an orchestrated stack's orchestrator may start, as its `start_helper` is told (Amendment 128). */
export interface ToolRole {
  id: string;
  /** The tier it was listed on, when the engine has tiers. */
  tier?: string;
  /** The exact model id its helpers run on. */
  model?: string;
  /** A reading role: its helpers cannot change files. */
  reads?: boolean;
}

/** What an agent is given of these: set when its run is built, and again by `tools/list`. */
export interface ToolAccess {
  /** An orchestrator's helper cap: any above 0 gives it `start_helper` and `list_helpers`. */
  helperCap?: number;
  /** Agents wait for it: it gets `hand_off`. */
  handOff?: boolean;
  /** Amendment 128: the roles its `start_helper` may name. Absent or empty: an ordinary orchestrator, with no role. */
  roles?: readonly ToolRole[];
  /** Amendment 224, 225: the Actions tools. Every agent has them (`Supervisor.toolAccess`). */
  actions?: boolean;
  release?: boolean;
}

/** One tool as the endpoint lists it, and as Copilot's and OpenRouter's in-process tools are defined from it. */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * `start_helper` for an orchestrator that was launched with roles (Amendment 128): it names a
 * `role` it must give, and may give a `tier` for a cheaper model. Built per orchestrator, so the
 * roles are in the schema the model reads. The check that a role is listed is the daemon's
 * (`Supervisor.startHelper`), not this text's.
 */
export function startHelperWithRoles(roles: readonly ToolRole[]): McpTool {
  const ids = roles.map((r) => r.id);
  const listed = roles
    .map((r) => `${r.id}${r.tier || r.model || r.reads ? ` (${[r.tier || r.model ? `on ${r.tier ?? r.model}` : '', r.reads ? 'reads only' : ''].filter(Boolean).join(', ')})` : ''}`)
    .join(', ');
  return {
    name: 'start_helper',
    description:
      `Start the next step of the pipeline as one of these roles: ${listed}. It works in this same folder with that ` +
      "role's own instructions, tools and model, and replies with what it did. Write the task in full: it does not see " +
      'this conversation. Give new work a new name; the same role with the same name again sends that work back, at ' +
      `most ${SEND_BACKS_MAX} times. Returns its role. Start one step, then end your turn; you are woken with what it did.`,
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: ids, description: `Which role does this step: ${ids.join(', ')}.` },
        task: { type: 'string', description: 'The brief for this step, said in full: what to do, which files, acceptance criteria, relevant decisions and files or diff, test results, and outstanding issues.' },
        ...(roles.some((r) => r.tier) ? {
          tier: {
            type: 'string',
            enum: ['opus', 'sonnet', 'haiku'],
            description: 'A cheaper model than the one listed for the role, for an easy step. Optional; a dearer one than listed is refused.',
          },
        } : {}),
        name: {
          type: 'string',
          description: `A short name for this piece of work, like "api" or "tests": its lane. A new name is new work; the same name again is a send-back, at most ${SEND_BACKS_MAX} times. Optional.`,
        },
      },
      required: ['role', 'task'],
    },
  };
}

/** The tools this agent is given, in the order of `MCP_TOOLS`. */
const workflowFields = {
  automationRevision: { type: 'string', pattern: '^[0-9a-f]{40}$' },
  dashboardRevision: { type: 'string', pattern: '^[0-9a-f]{40}$' },
  workflowTarget: { type: 'string', enum: ['dev', 'us', 'au'] },
  workflowRelease: { type: 'string', description: 'Requested release number or intended.' },
};

export function toolsFor(access: ToolAccess): McpTool[] {
  const roles = access.roles ?? [];
  const tools: McpTool[] = MCP_TOOLS.filter((t) =>
    t.name === TURN_OUTCOME ? access.actions === true : t.name === HAND_OFF ? access.handOff === true : ACTION_TOOLS.has(t.name) ? access.actions === true : (access.helperCap ?? 0) > 0,
  ).map((t) =>
    t.name === 'start_helper' && roles.length > 0 ? startHelperWithRoles(roles) : t,
  );
  return access.release ? [...tools, {
    name: PERMISSIONS,
    description: 'Read your current permissions, available tools, prerequisites and automatic When Done steps. No action is performed.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  }, ...RELEASE_TOOLS.map((name) => ({
    name, description: releaseDescriptions[name],
    inputSchema: { type: 'object', additionalProperties: false, properties:
      name === 'command_finalize' ? { ...workflowFields, scope: { type: 'string', enum: ['job', 'project'] }, preview: { type: 'boolean' },
        projects: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, uniqueItems: true },
        exclude: { type: 'array', items: { type: 'string', enum: ['commit', 'merge', 'push', 'deploy', 'cleanup'] }, uniqueItems: true },
        steps: { type: 'array', items: { type: 'string', enum: ['commit', 'merge', 'push', 'deploy', 'cleanup'] }, minItems: 1, uniqueItems: true },
        push: { type: 'boolean' }, deploy: { type: 'boolean' }, cleanup: { type: 'boolean' } }
        : name === 'command_deploy' ? { ...workflowFields, workflowDevRelease: { type: 'string' } }
        : name === 'command_status' ? { id: { type: 'string' }, wait: { type: 'boolean' } } : {} },
  }))] : tools;
}

const text = (t: string, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

export function callTool(agentId: string, name: string, args: Record<string, unknown>) {
  try {
    if (name === TURN_OUTCOME) return text(supervisor().reportTurnOutcome(agentId, args));
    if (name === 'start_helper') {
      const task = typeof args['task'] === 'string' ? args['task'] : '';
      const nm = typeof args['name'] === 'string' ? args['name'] : undefined;
      // A role and a tier are for an orchestrated stack's orchestrator (Amendment 128). A value that
      // is not text is refused, not dropped: dropping it would start a helper with no role.
      for (const key of ['role', 'tier']) {
        const v = args[key];
        if (v !== undefined && v !== null && typeof v !== 'string') return text(`${key} is text: ${key === 'role' ? 'the name of one of the listed roles' : 'opus, sonnet or haiku'}.`, true);
      }
      const role = typeof args['role'] === 'string' && args['role'].trim() ? args['role'] : undefined;
      const tier = typeof args['tier'] === 'string' ? args['tier'] : undefined;
      const h = supervisor().startHelper(agentId, task, nm, role, tier);
      const started = `Started ${h.role}. Use list_helpers to check its current status and fleet slots. `;
      if (role) {
        return text(
          started + 'End your turn now: you will be woken with its ' +
            'whole conversation. Read it before you start the next step.',
        );
      }
      return text(started + "End your turn when you have started the helpers you need; you'll be told what they report.");
    }
    if (name === 'list_helpers') {
      const sup = supervisor();
      if (!sup.toolAccess(agentId).helperCap) return text('This agent cannot list helpers.', true);
      const list = sup.listHelpers(agentId);
      const { used, total } = sup.slots;
      const lines = [`Fleet slots now: ${used} of ${total} in use across all jobs (${Math.max(0, total - used)} free).`];
      if (list.some((h) => h.status === 'queued')) {
        lines.push('Queued status alone does not identify why a helper has not started. Slot usage is a snapshot.');
      }
      if (list.length === 0) lines.push('No helpers started yet.');
      else lines.push(...list.map((h) => `${h.role}: ${h.status}${h.reply ? `\n${h.reply}` : ''}`));
      return text(lines.join('\n\n'));
    }
    if (name === HAND_OFF) {
      const summary = typeof args['summary'] === 'string' ? args['summary'] : '';
      const { waiting, missing } = supervisor().handOff(agentId, summary);
      // Kept either way; a summary short of its closing headings is told so at once.
      if (missing.length > 0) {
        return text(
          `Handed off, but your summary has no heading for ${missing.join(', ')}. It is saved, and ${waiting.join(' and ')} ` +
            'will be told it first once your turn ends. Call hand_off again with the whole summary, those headings ' +
            'included: the new one replaces this one.',
        );
      }
      return text(
        `Handed off. ${waiting.join(' and ')} will start once your turn ends, and will be told your summary first. ` +
          'End your turn now if you have nothing else to do.',
      );
    }
    if (name === ACTIONS_MANAGE) return text(JSON.stringify(supervisor().actionsManage(agentId, args)));
    if (name === ACTIONS_LIST) return text(supervisor().actionsList(agentId, args['group']));
    if (name === ACTION_ADD) {
      const { item, group, made } = supervisor().actionAdd(agentId, args);
      return text(`Added #${item.number} ${item.name} to ${made ? 'the new group ' : ''}${group}, ${item.status}.`);
    }
    if (name === ACTION_UPDATE) {
      const item = supervisor().actionUpdate(agentId, args);
      return text(`#${item.number} ${item.name} is ${item.status}, P${item.priority}.`);
    }
    if (name === ACTION_BLOCKED) {
      const { item, group } = supervisor().actionBlocked(agentId, args['number'], args['reason']);
      return text(`#${item.number} is on hold as blocked, in ${group}; the user sees your reason. Call action_next for your next one.`);
    }
    if (name === ACTION_DELETE) {
      const { deleted } = supervisor().actionDelete(agentId, args['numbers']);
      return text(`Deleted ${deleted.map((d) => `#${d.number} ${d.name}`).join(', ')}.`);
    }
    if (name === ACTION_GROUP_DELETE) {
      const g = supervisor().actionGroupDelete(agentId, args['group']);
      return text(`Deleted the group ${g.name}, with its ${g.items} item${g.items === 1 ? '' : 's'}.`);
    }
    if (name === ACTION_NEXT) {
      const next = supervisor().actionNext(agentId);
      if (next.kind === 'none') {
        return text(
          next.waiting?.length
            ? `No Action is ready. Waiting on ${next.waiting.map((n) => `#${n}`).join(', ')}.`
            : next.held.length > 0
            ? `Nothing to do now: ${next.held.join(' and ')} ${next.held.length === 1 ? 'is' : 'are'} on hold. End your turn.`
            : 'Nothing left: every Action given to you is closed. Say what you did, then end your turn.',
        );
      }
      const { item, group, again } = next;
      return text(
        `${again ? 'Still active' : 'Now active'}: #${item.number} ${item.name} (group ${group}, priority ${item.priority}).\n\n` +
          `${item.description || 'No description: the name is the whole of it.'}\n\n` +
          `When it is done, call action_close with number ${item.number} and what you did.\n\n${ACTION_DECISION_INSTRUCTIONS}` + actionCorrection(openDb(), agentId),
      );
    }
    if (name === ACTION_CLOSE) {
      const { item, group, left } = supervisor().actionClose(agentId, args['number'], args['summary']);
      return text(
        `Closed #${item.number}. ${left > 0 ? `${group} has ${left} left: call action_next for the next one.` : `${group} is done.`}`,
      );
    }
    return text(`No tool called ${name}.`, true);
  } catch (err) {
    return text(err instanceof Error ? err.message : String(err), true);
  }
}

export default async function helperRoutes(app: FastifyInstance): Promise<void> {
  const answer = (reply: FastifyReply, id: RpcRequest['id'], result: unknown) =>
    reply.send({ jsonrpc: '2.0', id: id ?? null, result });
  const error = (reply: FastifyReply, id: RpcRequest['id'], code: number, message: string) =>
    reply.send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  app.post<{ Params: { agentId: string } }>('/mcp/agents/:agentId', async (req, reply) => {
    const body = (req.body ?? {}) as RpcRequest;
    const { agentId } = req.params;
    if (typeof body.method !== 'string') return error(reply.code(400), body.id, -32600, 'not a JSON-RPC request');
    // A notification has no id and wants no answer.
    if (body.id === undefined || body.method.startsWith('notifications/')) return reply.code(202).send();

    switch (body.method) {
      case 'initialize':
        return answer(reply, body.id, {
          protocolVersion: typeof body.params?.['protocolVersion'] === 'string' ? body.params['protocolVersion'] : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'conductor', version: '1' },
        });
      case 'ping':
        return answer(reply, body.id, {});
      case 'tools/list':
        return answer(reply, body.id, { tools: toolsFor(supervisor().toolAccess(agentId)) });
      case 'tools/call': {
        const name = typeof body.params?.['name'] === 'string' ? body.params['name'] : '';
        const input = body.params?.['arguments'] ?? {};
        const args = input as Record<string, unknown>;
        if (name === PERMISSIONS || releaseTools.has(name)) {
          if (!ownsReleaseScope(agentId, req.headers[RELEASE_SCOPE_HEADER])) {
            return answer(reply, body.id, text('This release tool requires the originating agent’s Conductor session.', true));
          }
          if (name === PERMISSIONS) {
            if (typeof input !== 'object' || Array.isArray(input) || Object.keys(args).length) {
              return answer(reply, body.id, text('get_current_permissions takes no arguments.', true));
            }
            try {
              const { status } = resolveInstructions(openDb(), agentId);
              if (status.provider !== 'claude' && status.provider !== 'codex') throw new Error();
              return answer(reply, body.id, text(JSON.stringify(status)));
            } catch {
              return answer(reply, body.id, text('Cannot verify the current agent scope. Retry after refreshing the session.', true));
            }
          }
          if (typeof input !== 'object' || Array.isArray(input)) return answer(reply, body.id, text('Command arguments must be an object.', true));
          try {
            return answer(reply, body.id, text(JSON.stringify(await callReleaseTool(openDb(), agentId, name as ReleaseTool, args))));
          } catch (err) {
            return answer(reply, body.id, text(err instanceof BranchError ? err.message : 'Conductor could not verify the repository or configured origin. Open Branches to check this job.', true));
          }
        }
        return answer(reply, body.id, callTool(agentId, name, args));
      }
      default:
        return error(reply, body.id, -32601, `method not found: ${body.method}`);
    }
  });

  // No server-to-client stream: a client that asks for one is told so, per the transport.
  app.get('/mcp/agents/:agentId', async (_req, reply) => reply.code(405).header('allow', 'POST').send());
}
