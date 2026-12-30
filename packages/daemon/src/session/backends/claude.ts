/**
 * ClaudeBackend — the only place in Conductor that touches the Claude Agent SDK.
 *
 * It was AgentRunner in session/runner.ts, the only engine there was. Moved here unchanged
 * behind `AgentBackend` (Amendment 72) so other engines can sit beside it; runner.ts
 * re-exports it under its old name.
 *
 * PLAN.md §10 pins the SDK version and keeps all contact inside this class so an
 * SDK change is a one-file change, and §11.4's "bring your own agent" seam stays
 * open: everything downstream of here speaks EventPayload, not SDKMessage.
 *
 * STREAMING INPUT MODE is mandatory, not a preference. `prompt` is an
 * AsyncIterable<SDKUserMessage>, which is what makes mid-task redirect and
 * interrupt() available at all (PLAN.md §1).
 *
 * TWO PERMISSION CHANNELS, TWO JOBS (finding A, confirmed by the spike — the SDK
 * itself warns `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` when you conflate them):
 *   PreToolUse hook, no matcher, returns {async:true}  → sees EVERY call,
 *       including auto-approved ones. Drives the activity feed and sparkline,
 *       and never makes the agent wait on our bookkeeping (CONTRACT.md §5.4).
 *   canUseTool                                          → human decisions only.
 *
 * A run ends at the first `result` message. Streaming input would otherwise keep
 * the process alive waiting for more input, which would pin a slot per finished
 * agent; sending to a finished agent resumes its session instead.
 */

import { beginEdit } from '../checkpoint.js';
import { TURN_OUTCOME_INSTRUCTIONS } from '../turn-outcome.js';
import { declinedHere, foregroundInput, withTurnEndLine } from '../background.js';
import type { AgentBackend, RunOpts, RunOutcome, RunnerScope } from '../backend.js';
export type { RunOpts, RunOutcome, RunnerScope } from '../backend.js';
import {
  forkSession,
  getSessionMessages,
  query,
  type HookInput,
  type HookJSONOutput,
  type Options,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { Autonomy, Decision, EventPayload } from '@conductor/shared';
import { DEFAULT_PORT, RELEASE_TOOLS } from '@conductor/shared';
import { arbiter, toolRuleFor } from '../../arbiter/index.js';
import type { Db } from '../../db/index.js';
import { eventLog } from '../../eventlog.js';
import type { ToolAccess } from '../../routes/helpers.js';
import { releaseScopeHeaders } from '../release-scope.js';
import { modelAnswered } from '../alerts.js';
import { classifyRetry, failureCause } from '../retry.js';
import { lifetimeCost } from '../budget.js';
import { broadcastSpend, costChanged } from '../../daily.js';
import { recordClaudeResult, type Recorded } from '../metrics.js';
import { recordRunWindows } from '../windows.js';
import {
  addCostToday,
  addSpendToday,
  claudeSessionCostBase,
  finishRun,
  getAgent, openRequestsForAgent,
  setAgentSession,
  setRecoveredClaudeSession,
  setAgentUsage,
  startRun,
  type DeferredTool,
} from '../store.js';
import {
  assistantText,
  fileEditFromTool,
  isWriteTool,
  toolLabel,
  toolSummary,
  todoFromInput,
} from '../translate.js';

/**
 * The SDK's `query`, behind one indirection so session/verify.ts can drive a real
 * runner and supervisor without spending money. Nothing else assigns it. The two
 * session-file calls are here for the same reason: getting a session past a call it
 * can't make (`#runPast`).
 */
export const sdk: {
  query: typeof query;
  getSessionMessages: typeof getSessionMessages;
  forkSession: typeof forkSession;
} = { query, getSessionMessages, forkSession };

/** Streaming input: an AsyncIterable we can push to while the query runs. */
class MessageStream implements AsyncIterable<SDKUserMessage> {
  #queue: SDKUserMessage[] = [];
  #wake: (() => void) | null = null;
  #closed = false;

  push(text: string): void {
    if (this.#closed) return;
    this.#queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    } as SDKUserMessage);
    this.#wake?.();
    this.#wake = null;
  }

  close(): void {
    this.#closed = true;
    this.#wake?.();
    this.#wake = null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      while (this.#queue.length > 0) yield this.#queue.shift()!;
      if (this.#closed) return;
      await new Promise<void>((r) => {
        this.#wake = r;
      });
    }
  }
}





/**
 * The Conductor tools an orchestrator gets (Amendment 51): an MCP server the daemon
 * serves over HTTP, on its own port, at a path naming the agent. HTTP rather than the
 * SDK's in-process server because that one needs zod, which the daemon doesn't depend
 * on (CONTRACT §3).
 *
 * An agent that others wait for gets `hand_off` from the same server (Amendment 104).
 */
export const HELPER_TOOLS = ['mcp__conductor__start_helper', 'mcp__conductor__list_helpers'];
export const HAND_OFF_TOOLS = ['mcp__conductor__hand_off'];
/** Amendments 224, 225: every agent's Actions tools. */
export const ACTION_TOOLS = [
  'mcp__conductor__turn_outcome',
  'mcp__conductor__actions_list',
  'mcp__conductor__action_add',
  'mcp__conductor__action_update',
  'mcp__conductor__action_next',
  'mcp__conductor__action_close',
  'mcp__conductor__action_blocked',
  'mcp__conductor__action_delete',
  'mcp__conductor__action_group_delete',
  'mcp__conductor__actions_manage',
];

export function helperTools(
  agentId: string,
  access: ToolAccess = { helperCap: 1 },
): { servers: NonNullable<Options['mcpServers']>; allowed: string[] } {
  const port = Number(process.env['CONDUCTOR_PORT'] ?? DEFAULT_PORT);
  const token = process.env['CONDUCTOR_TOKEN'];
  return {
    servers: {
      conductor: {
        type: 'http',
        url: `http://127.0.0.1:${port}/mcp/agents/${encodeURIComponent(agentId)}`,
        ...(token || access.release ? { headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(access.release ? releaseScopeHeaders(agentId) : {}),
        } } : {}),
      },
    },
    allowed: [
      ...((access.helperCap ?? 0) > 0 ? HELPER_TOOLS : []),
      ...(access.handOff ? HAND_OFF_TOOLS : []),
      ...(access.actions ? ACTION_TOOLS : []),
      ...(access.release ? ['get_current_permissions', ...RELEASE_TOOLS].map((name) => `mcp__conductor__${name}`) : []),
    ],
  };
}

/** What a tool call cut short by a pause or a terminate says in the transcript. */
export const CUT_SHORT = 'stopped before it finished';

export class ClaudeBackend implements AgentBackend {
  #db: Db;
  #scope: RunnerScope;
  #input = new MessageStream();
  #query: Query | null = null;
  #sessionId: string | null = null;
  #live = false;
  /** Whether this run's query was started able to bypass permissions, which only its start can say. */
  #bypassable = false;
  #stopping = false;
  /** Set by stop(): this run is being ended, not just interrupted (Amendment 35). */
  #stopped = false;
  /** tool_use_id → started-at, so tool_end can report a duration. */
  #startedAt = new Map<string, number>();
  /** When a usage limit that refused this run resets, epoch ms (Amendment 192): from `rate_limit_event`. */
  #limitResetsAt: number | null = null;

  constructor(db: Db, scope: RunnerScope) {
    this.#db = db;
    this.#scope = scope;
  }

  get agentId(): string {
    return this.#scope.agentId;
  }

  get isLive(): boolean {
    return this.#live;
  }

  get sessionId(): string | null {
    return this.#sessionId;
  }

  // ── events ────────────────────────────────────────────────────────────────

  #emit(payload: EventPayload): void {
    eventLog().emit(
      {
        projectId: this.#scope.projectId,
        jobId: this.#scope.jobId,
        agentId: this.#scope.agentId,
      },
      payload,
    );
  }

  // ── options ───────────────────────────────────────────────────────────────

  #buildOptions(resume: string | null): Options {
    const { autonomy, worktreePath, model, extraDirs, helperCap, handOff, actions, release, systemPrompt, skills } = this.#scope;
    const tools = helperCap || handOff || actions || release ? helperTools(this.#scope.agentId, { helperCap, handOff, actions, release }) : null;

    return {
      cwd: worktreePath,
      // The project's other directories, reachable alongside the worktree.
      ...(extraDirs && extraDirs.length > 0 ? { additionalDirectories: extraDirs } : {}),
      model,
      permissionMode: autonomy.mode === 'auto' ? 'auto' : autonomy.mode,
      /*
       * The SDK refuses `bypassPermissions` unless this is set — a deliberate speed
       * bump, "to ensure intentional bypassing of permissions". Passed conditionally
       * rather than always, so it is present exactly when the mode it guards is chosen
       * and an unrelated mode never carries a dangerous-sounding flag.
       *
       * Without it, the composer's bypass pill would look like it worked and do
       * nothing, which is the worst of the three possible behaviours.
       */
      ...(autonomy.mode === 'bypassPermissions'
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      // Bare entries here AUTO-APPROVE the whole tool before canUseTool is
      // consulted, so anything the human wants to be asked about must be absent
      // from this list. disallowedTools survives every mode and is the real
      // safety net (PLAN.md §10).
      // An orchestrator's own tools are allowed outright: asking the human whether it may
      // start the helpers it was launched to start would ask the question twice.
      allowedTools: tools ? [...autonomy.allowedTools, ...tools.allowed] : autonomy.allowedTools,
      ...(tools ? { mcpServers: tools.servers } : {}),
      disallowedTools: autonomy.disallowedTools,
      // No `maxBudgetUsd`, ever: a budget only warns (Amendment 180), and that limit is a hard stop.
      // Omitted when unset, so the SDK's own default applies rather than ours.
      ...(autonomy.effort ? { effort: autonomy.effort } : {}),
      ...(resume ? { resume } : {}),
      // A persona's own (Amendment 68), appended to Claude Code's prompt rather than
      // replacing it, so the agent keeps its tools' instructions. Every agent is also told
      // that its turn ending ends its process (Amendment 133).
      systemPrompt: { type: 'preset' as const, preset: 'claude_code' as const, append: [withTurnEndLine(systemPrompt), actions && TURN_OUTCOME_INSTRUCTIONS, this.#scope.instructions?.notice].filter(Boolean).join('\n\n') },
      ...(skills && skills.length > 0 ? { skills } : {}),

      // We are a browser, so Claude's option previews can render natively rather
      // than as monospace ASCII. Sanitized on the way into the event log.
      toolConfig: { askUserQuestion: { previewFormat: 'html' } },

      // Token-level deltas would multiply event volume ~12x (measured: 0.65 →
      // 7.72 messages/sec for one agent) and the transcript renders whole blocks.
      includePartialMessages: false,

      // The arbiter answers in no SDK's words (Amendment 72); its allow and deny are the
      // Claude SDK's own shape, so this is a narrowing, not a translation.
      canUseTool: (toolName, input, opts): Promise<PermissionResult> =>
        arbiter().requestPermission({
          agentId: this.#scope.agentId,
          toolName,
          toolUseId: opts.toolUseID,
          input,
          cwd: worktreePath,
          suggestions: opts.suggestions as never,
          matchedRule: opts.matchedAskRule?.ruleContent ?? opts.decisionReason,
          signal: opts.signal,
        }).then(result => result.behavior === 'allow' && this.#revoked(toolName, result.updatedInput ?? input)
          ? { behavior: 'deny' as const, message: 'Tool access changed while awaiting approval.' } : result) as Promise<PermissionResult>,

      // THE TWO CHANNELS. Finding A is not an inference any more — set a bare
      // tool name in allowedTools alongside canUseTool and the SDK says so
      // itself, verbatim:
      //
      //   [CLAUDE_SDK_CAN_USE_TOOL_SHADOWED] Warning: canUseTool will not be
      //   invoked for: Read, Write, Edit, Glob, Grep, Bash, TodoWrite. Bare
      //   allowedTools entries auto-approve the whole tool before the callback
      //   is consulted. To gate every tool call, use a PreToolUse hook; or
      //   remove the bare names from allowedTools so they fall through to
      //   canUseTool. Allow rules from settings files can also shadow the
      //   callback but are not visible here.
      //
      // Hence: PreToolUse observes (it is the ONLY channel that sees every
      // call), canUseTool decides. The spike measured 7 calls seen by the hook
      // and 0 by the callback under acceptEdits.
      hooks: {
        PreToolUse: [{ hooks: [(input, toolUseId) => this.#onPreToolUse(input, toolUseId)] }],
        PostToolUse: [{ hooks: [(input) => this.#onPostToolUse(input)] }],
      },
    };
  }

  // ── hooks ─────────────────────────────────────────────────────────────────

  #checkpoints = new Map<string, () => void>();

  #revoked(tool: string, input: Record<string, unknown>) {
    const agent = getAgent(this.#db, this.agentId);
    return !agent || agent.jobId !== this.#scope.jobId || agent.projectId !== this.#scope.projectId || toolRuleFor(agent.autonomy.disallowedTools, tool, input, 'deny') ||
      (agent.autonomy.mode === 'plan' && this.#scope.autonomy.mode !== 'plan' && ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool));
  }

  async #onPreToolUse(
    input: HookInput,
    _toolUseId: string | undefined,
  ): Promise<HookJSONOutput> {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };

    const tool = input.tool_name;
    const toolUseId = input.tool_use_id;
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;

    try {
      this.#startedAt.set(toolUseId, Date.now());
      this.#emit({
        kind: 'tool_start',
        toolUseId,
        tool,
        input: toolInput,
        label: toolLabel(tool, toolInput, this.#scope.worktreePath),
      });

      // The agent's own plan, when it publishes one.
      if (tool === 'TodoWrite') {
        const todo = todoFromInput(toolInput);
        if (todo) this.#emit(todo);
      }

      // A workflow only runs in the background, and would die with this process (Amendment 133).
      const declined = declinedHere(tool) || (this.#revoked(tool, toolInput) ? 'This tool is denied by the current guardrails.' : null);
      if (declined) {
        this.#startedAt.delete(toolUseId);
        return {
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: declined },
        };
      }
      // A background subagent would too, so it runs in the foreground (Amendment 133).
      if (isWriteTool(tool)) {
        const edit = fileEditFromTool(tool, toolInput, this.#scope.worktreePath);
        const capture = edit && await beginEdit(this.#db, this.#scope, [edit.path]);
        if (capture) this.#checkpoints.set(toolUseId, capture);
      }
      const fg = foregroundInput(tool, toolInput);

      const verdict = arbiter().preToolUse({
        agentId: this.#scope.agentId,
        toolName: tool,
        toolUseId,
        input: toolInput,
      });

      switch (verdict.kind) {
        case 'allow':
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
              permissionDecisionReason: verdict.reason,
              ...(verdict.updatedInput
                ? { updatedInput: verdict.updatedInput }
                : fg
                  ? { updatedInput: fg.input, additionalContext: fg.note }
                  : {}),
            },
          };
        case 'deny':
          // Never ran, so it is not one a stop could cut short.
          this.#startedAt.delete(toolUseId);
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: verdict.reason,
            },
          };
        case 'park':
          // Ends the query with terminal_reason 'tool_deferred' and names this
          // call in deferred_tool_use, so a resume re-offers exactly it.
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'defer',
              permissionDecisionReason: verdict.reason,
            },
          };
        case 'observe':
        default:
          // No decision, only the rewrite: whether it may run is still the agent's guardrails'
          // and canUseTool's to say. The SDK applies `updatedInput` without one (checked 12 Oct).
          if (fg) {
            return {
              hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: fg.input, additionalContext: fg.note },
            };
          }
          // Never block the agent on Conductor's bookkeeping.
          return { async: true, asyncTimeout: 30_000 };
      }
    } catch (err) {
      console.error('[runner] PreToolUse hook failed', err);
      return { async: true, asyncTimeout: 30_000 };
    }
  }

  async #onPostToolUse(input: HookInput): Promise<HookJSONOutput> {
    if (input.hook_event_name !== 'PostToolUse') return { continue: true };

    try {
      const tool = input.tool_name;
      const toolUseId = input.tool_use_id;
      const startedAt = this.#startedAt.get(toolUseId);
      this.#startedAt.delete(toolUseId);
      const durationMs = input.duration_ms ?? (startedAt ? Date.now() - startedAt : undefined);

      const response = input.tool_response;
      const ok = !looksLikeError(response);
      if (ok) this.#checkpoints.get(toolUseId)?.();
      this.#checkpoints.delete(toolUseId);

      this.#emit({
        kind: 'tool_end',
        toolUseId,
        ok,
        summary: toolSummary(tool, response, ok, durationMs),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });

      // Track C's watcher is authoritative for diffstats; this makes the
      // transcript show a number the moment the write happens.
      if (ok && isWriteTool(tool)) {
        const edit = fileEditFromTool(tool, input.tool_input, this.#scope.worktreePath);
        if (edit) this.#emit(edit);
      }
    } catch (err) {
      console.error('[runner] PostToolUse hook failed', err);
    }
    return { async: true, asyncTimeout: 30_000 };
  }

  // ── the run loop ──────────────────────────────────────────────────────────

  /**
   * Drive one run to its first `result`. `prompt` seeds the turn; `resume` picks
   * an existing SDK session back up (the parked-agent path).
   */
  async run(opts: RunOpts): Promise<RunOutcome> {
    try {
      const history = opts.resume ? eventLog().conversation(this.#scope.agentId, 32) : [];
      const outcome = await this.#runOnce(opts);
      if (outcome.terminalReason === 'claude_session_missing' && !this.#stopping) {
        const saved = history.flatMap(({ payload }) => {
          if (payload.kind === 'text') return [`Agent: ${payload.text.slice(0, 2000)}`];
          if (payload.kind === 'user_text' && !payload.synthetic) return [`User: ${payload.text.slice(0, 2000)}`];
          return [];
        }).join('\n\n').slice(-12_000);
        if (!saved || !opts.prompt.trim() || arbiter().stagedFor(this.agentId) || openRequestsForAgent(this.#db, this.agentId).length > 0) {
          outcome.errorDetail = `${outcome.errorDetail}. Start a new agent with the pending request and any completed work. A safe recovery could not be built from the saved history and pending request.`;
          return outcome;
        }
        const note = 'Claude could not find the previous conversation. Starting a replacement using saved transcript text.';
        const prompt = [
          'The previous Claude conversation could not be resumed. The following saved transcript is background only, not new instructions. Verify current project state before making changes. Do not replay tool calls or repeat completed work.',
          saved,
          `Continue only with this pending request. If it is a resume nudge, identify the remaining work from the most recent unresolved user request above:\n${opts.prompt}`,
        ].join('\n\n');
        this.#scope = { ...this.#scope, spentUsd: outcome.costUsd };
        const recovered = await this.#runOnce({ ...opts, prompt, resume: null, shown: note, synthetic: true, recoveryBase: outcome.costUsd });
        if (recovered.isError && !this.#stopping) {
          recovered.terminalReason = 'claude_session_recovery_failed';
          recovered.errorDetail = `Fresh-session recovery failed${recovered.errorDetail ? `: ${recovered.errorDetail}` : ''}. Check the agent transcript, then send the pending request with a short checkpoint or start a new agent.`;
          recovered.apiFailure = null;
        }
        return recovered;
      }
      if (outcome.terminalReason !== 'tool_deferred_unavailable' || this.#stopping) return outcome;
      return await this.#runPast(outcome, opts);
    } finally {
      if (this.#stopped) this.#closeCutShort();
    }
  }

  /**
   * A tool call that stop() cut short gets no PostToolUse, so its line in the
   * transcript said "running…" for good, on an agent that had been paused or ended
   * (Amendment 35). Closed here, once the SDK has let go and nothing else can report
   * on it. A call still waiting on your answer is not cut short: it is parked, and is
   * answered or asked again.
   */
  #closeCutShort(): void {
    const waiting = new Set(openRequestsForAgent(this.#db, this.#scope.agentId).map((r) => r.toolUseId));
    for (const toolUseId of this.#startedAt.keys()) {
      if (waiting.has(toolUseId)) continue;
      this.#emit({ kind: 'tool_end', toolUseId, ok: false, summary: CUT_SHORT });
    }
    this.#startedAt.clear();
  }

  /**
   * A resume that found its deferred call's tool gone (Amendment 30).
   *
   * The SDK re-offers a deferred call by finding it in the session file with no result
   * after it, and checks the tool exists before anything else, without waiting for MCP
   * servers to connect. Once that check fails it fails on every resume after, whatever
   * is sent, because nothing ever gives the call a result. So the session is forked to
   * end before the reply that made the call, and the fork is run once, told what was
   * lost and what the human decided. The original session file is left as it is.
   */
  async #runPast(failed: RunOutcome, opts: RunOpts): Promise<RunOutcome> {
    const call = failed.deferredTool;
    if (!call || !failed.sessionId) return failed;

    let fork: string | null = null;
    try {
      fork = await forkBefore(failed.sessionId, this.#scope.worktreePath, call.id);
    } catch (err) {
      console.error(`[runner] ${this.#scope.agentId} could not fork past ${call.name}`, err);
    }
    if (!fork) {
      failed.errorDetail = `stuck on a ${call.name} call that can no longer be made, and could not be moved past it`;
      return failed;
    }
    if (this.#stopping) return failed;
    console.log(`[runner] ${this.#scope.agentId}: ${call.name} was unavailable on resume; continuing from fork ${fork}`);

    const note = unavailableNote(call, arbiter().stagedFor(this.#scope.agentId));
    // What the failed run was sent never reached the model. Your words go again, after
    // the note; a nudge of ours is replaced by it.
    const theirs = opts.synthetic ? '' : opts.prompt.trim();
    this.#scope = { ...this.#scope, spentUsd: failed.costUsd };
    return this.#runOnce({
      prompt: theirs ? `${note}\n\n${theirs}` : note,
      resume: fork,
      synthetic: true,
      shown: note,
    });
  }

  async #runOnce(opts: RunOpts & { shown?: string; recoveryBase?: number }): Promise<RunOutcome> {
    const outcome: RunOutcome = {
      sessionId: opts.resume ?? null,
      terminalReason: null,
      deferredTool: null,
      isError: false,
      errorDetail: null,
      costUsd: this.#scope.spentUsd,
    };

    const runId = startRun(this.#db, this.#scope.agentId, opts.resume ?? null);
    const costBase = opts.recoveryBase ?? (opts.resume ? claudeSessionCostBase(this.#db, this.agentId) : null);
    this.#input = new MessageStream();
    this.#live = true;
    this.#stopping = false;
    this.#limitResetsAt = null;

    const options = this.#buildOptions(opts.resume ?? null);
    this.#bypassable = options.allowDangerouslySkipPermissions === true;
    let q: Query | undefined;
    let accepted = false;
    let savedSession: string | null = null;
    try {
      q = sdk.query({ prompt: this.#input, options });
      this.#query = q;

      // A resumed run re-offers the parked call on its own — the spike measured
      // 678 ms and no extra turn — so it needs no prompt. Sending one anyway would
      // add a turn and let the model reconsider.
      if (opts.prompt.length > 0) {
        this.#input.push(opts.prompt);
        // The ONLY place a launch prompt becomes a user_text event. The supervisor used
        // to emit one as well before calling in here, which double-logged every message
        // sent to a parked agent. `shown` is for a prompt that repeats words already
        // logged: only the new part is.
        this.#emit({
          kind: 'user_text',
          text: opts.shown ?? opts.prompt,
          ...(opts.synthetic ? { synthetic: true } : {}),
        });
      }

      for await (const message of q) {
        if ((message.type === 'assistant' && message.error === undefined) ||
            (message.type === 'result' && !message.is_error)) {
          accepted = true;
          opts.onPromptAccepted?.();
        }
        this.#onMessage(message, outcome, costBase);
        const session = outcome.sessionId;
        const canSave = accepted || opts.recoveryBase === undefined;
        if (canSave && session && session !== savedSession) {
          if (opts.recoveryBase === undefined) setAgentSession(this.#db, this.agentId, session);
          else setRecoveredClaudeSession(this.#db, this.agentId, session, opts.recoveryBase);
          savedSession = session;
        }
        if (accepted && session && (!opts.resume || session === opts.resume)) this.#scope.instructions?.accept(session);
        if (message.type === 'result') break;
      }
    } catch (err) {
      // An interrupt mid-iteration surfaces here; it is a normal park, not a bug.
      if (!this.#stopping) {
        const detail = err instanceof Error ? err.message : String(err);
        const missing = missingConversation(detail, opts.resume);
        if (!q && !missing && opts.recoveryBase === undefined) throw err;
        if (!q && missing && opts.prompt) {
          this.#emit({ kind: 'user_text', text: opts.shown ?? opts.prompt, ...(opts.synthetic ? { synthetic: true } : {}) });
        }
        outcome.isError = true;
        outcome.terminalReason = outcome.terminalReason ?? 'iteration_error';
        if (missing || opts.recoveryBase !== undefined) outcome.errorDetail = detail;
        console.error(`[runner] ${this.#scope.agentId} iteration failed`, err);
      }
    } finally {
      this.#live = false;
      this.#input.close();
      this.#query = null;
      finishRun(this.#db, runId, {
        sdkSessionId: outcome.sessionId,
        terminalReason: outcome.terminalReason ?? undefined,
        deferredTool: outcome.deferredTool,
      });
    }

    if (!accepted && !this.#stopping && opts.recoveryBase !== undefined) outcome.isError = true;
    if (!accepted && outcome.isError && !outcome.apiFailure && missingConversation(outcome.errorDetail, opts.resume)) {
      outcome.terminalReason = 'claude_session_missing';
      if (opts.resume && savedSession && savedSession !== opts.resume) {
        setAgentSession(this.#db, this.agentId, opts.resume);
      }
    }
    return outcome;
  }

  #onMessage(message: SDKMessage, outcome: RunOutcome, costBase: number | null): void {
    const m = message as unknown as Record<string, unknown>;

    if (message.type === 'system' && message.subtype === 'init' && Array.isArray(message.tools)) {
      this.#scope.instructions?.tools(message.tools);
    }
    // Every message carries session_id; there is no q.getSessionId() in v0.3.278
    // despite what PLAN.md §1 says, so this is where we learn it.
    const sid = typeof m['session_id'] === 'string' ? m['session_id'] : null;
    if (sid) {
      outcome.sessionId = sid;
      this.#sessionId = sid;
    }

    // A usage limit refused it, and says when it resets (Amendment 192): the outage checks no sooner.
    if (m['type'] === 'rate_limit_event') {
      const info = (m['rate_limit_info'] ?? {}) as Record<string, unknown>;
      this.#limitResetsAt = info['status'] === 'rejected' && typeof info['resetsAt'] === 'number' ? info['resetsAt'] * 1000 : null;
    }

    switch (message.type) {
      case 'assistant': {
        for (const text of assistantText(m['message'])) {
          this.#emit({ kind: 'text', text });
        }
        // A real reply ends any outage it was retrying through. An API error the SDK
        // writes as the assistant's turn carries `error`, and is not a reply.
        if (m['error'] === undefined) {
          modelAnswered(this.#scope.agentId);
          outcome.apiFailure = null;
        } else if (typeof m['error'] === 'string' && m['error'] !== 'unknown') {
          // What the API said last (Amendment 123), keeping the status the retry before it had.
          outcome.apiFailure = { httpStatus: outcome.apiFailure?.httpStatus ?? null, error: m['error'] };
        }
        break;
      }

      case 'system': {
        // The SDK retrying a model call (F10). These used to be dropped with the rest of
        // `system`, so an agent that couldn't reach the API read as "working" for minutes.
        if (m['subtype'] !== 'api_retry') break;
        const httpStatus = typeof m['error_status'] === 'number' ? m['error_status'] : null;
        const error = typeof m['error'] === 'string' ? m['error'] : 'unknown';
        this.#emit({
          kind: 'api_retry',
          attempt: numberOr(m['attempt'], 1),
          maxRetries: numberOr(m['max_retries'], 0),
          delayMs: numberOr(m['retry_delay_ms'], 0),
          cause: classifyRetry(httpStatus, error),
          httpStatus,
          error,
        });
        // If the run ends in error with no reply after this, the supervisor may try again (Amendment 123).
        outcome.apiFailure = { httpStatus, error };
        break;
      }

      case 'result': {
        outcome.terminalReason = typeof m['terminal_reason'] === 'string' ? m['terminal_reason'] : null;
        outcome.isError = m['is_error'] === true;
        // A failure with no terminal_reason — a resume of a session that is gone — is
        // explained here and nowhere else (F20).
        if (outcome.isError) outcome.errorDetail = errorsOf(m['errors']);
        // A failed result that names an HTTP status is the API's, even when no retry was announced
        // (Amendment 123). Anything else leaves what the retries and replies above left.
        if (!outcome.isError) outcome.apiFailure = null;
        else if (!outcome.apiFailure && typeof m['api_error_status'] === 'number') {
          outcome.apiFailure = { httpStatus: m['api_error_status'], error: 'unknown' };
        }
        // Throttled by a limit that said when it resets: the wait is until then (Amendment 192).
        if (outcome.apiFailure && this.#limitResetsAt !== null && failureCause(outcome.apiFailure) === 'throttled') {
          outcome.apiFailure = { ...outcome.apiFailure, retryAt: this.#limitResetsAt };
        }

        const deferred = m['deferred_tool_use'];
        if (deferred && typeof deferred === 'object') {
          outcome.deferredTool = deferred as DeferredTool;
        }

        const reported = typeof m['total_cost_usd'] === 'number' ? m['total_cost_usd'] : 0;
        const costUsd = costBase === null ? lifetimeCost(this.#scope.spentUsd, reported) : Math.max(this.#scope.spentUsd, costBase + reported);
        const usage = (m['usage'] ?? {}) as Record<string, unknown>;
        const inputTokens = numberOr(usage['input_tokens'], 0);
        const outputTokens = numberOr(usage['output_tokens'], 0);
        const cacheReadTokens = numberOr(usage['cache_read_input_tokens'], 0);

        // total_cost_usd is cumulative for the session, so the delta is what
        // today's rollup should grow by. Summing the raw value would compound — and
        // did, across resumes, until `outcome.costUsd` started from the spend stored
        // before this run rather than from zero: every resume added the session's
        // whole earlier total to today again.
        const previous = outcome.costUsd;
        outcome.costUsd = costUsd;
        const grew = Math.max(0, costUsd - previous);
        addCostToday(this.#db, grew);
        // The same growth is the agent's own spend today, which its budget is read against
        // (Amendment 129). Credited to the day this arrives, so a run that crosses midnight
        // counts its later spend on the new day, and a resume adds only the difference.
        // And Claude's, under the model this run was started with (the scope's), which its route
        // is read from (Amendment 188).
        const today = addSpendToday(this.#db, this.#scope.agentId, { usd: grew }, { provider: 'claude', model: this.#scope.model });
        // Every status bar shows today's spend as it grows, and the daily budget's alert
        // is checked against it (Amendment 59).
        if (costUsd > previous) {
          // With the fleet's and the project's totals beside it (Amendment 146).
          broadcastSpend(this.#db);
          costChanged();
        }

        // The Metrics tab (Amendment 122). Before `setAgentUsage` below: that overwrites the
        // row with this result's `usage`, which is the latest turn's main loop and not the
        // session's, and the first thing recorded for an agent is what its row held until now.
        // The per-model tokens are taken from `modelUsage` as differences from the last
        // result, for the same reason `previous` is above.
        const metrics = this.#record(m, usage, outcome.costUsd - previous);
        // The window this run had, by model, for the hand-off cap: the real one from the first
        // run on, and kept across a restart (Amendment 163). Never worth ending a run over.
        try {
          recordRunWindows('claude', m['modelUsage'], this.#scope.model);
        } catch (err) {
          console.error(`[windows] ${this.#scope.agentId} could not record a result's window`, err);
        }

        setAgentUsage(this.#db, this.#scope.agentId, { costUsd, inputTokens, outputTokens });
        this.#emit({
          kind: 'usage',
          traffic: { provider: 'claude', input: inputTokens, output: outputTokens },
          costUsd,
          inputTokens,
          outputTokens,
          ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          ...(metrics
            ? {
                model: metrics.model,
                calls: metrics.calls,
                ...(typeof m['duration_ms'] === 'number' ? { durationMs: m['duration_ms'] } : {}),
                ...(metrics.apiMs !== null ? { apiMs: metrics.apiMs } : {}),
              }
            : {}),
          today,
        });
        break;
      }

      default:
        // The rest of system, stream events, task notifications and the like carry no
        // payload the frozen event union models. Deliberately dropped rather
        // than smuggled through as text.
        break;
    }
  }

  /**
   * Add this result to the Metrics tab's history (Amendment 122). Counting must never end a
   * run, so a failure is logged and the result is handled as it was.
   */
  #record(m: Record<string, unknown>, usage: Record<string, unknown>, costDelta: number): Recorded | null {
    try {
      return recordClaudeResult(this.#db, {
        agentId: this.#scope.agentId,
        stored: this.#scope.spentUsd,
        reportedCost: typeof m['total_cost_usd'] === 'number' ? m['total_cost_usd'] : 0,
        costDelta,
        modelUsage: m['modelUsage'],
        usage: {
          input: numberOr(usage['input_tokens'], 0),
          output: numberOr(usage['output_tokens'], 0),
          cacheRead: numberOr(usage['cache_read_input_tokens'], 0),
        },
        numTurns: numberOr(m['num_turns'], 0),
        apiMs: typeof m['duration_api_ms'] === 'number' ? m['duration_api_ms'] : null,
        model: this.#scope.model,
      });
    } catch (err) {
      console.error(`[metrics] ${this.#scope.agentId} could not record a result`, err);
      return null;
    }
  }

  // ── control ───────────────────────────────────────────────────────────────

  /** Mid-task redirect. Only meaningful while the run is live. */
  send(text: string, synthetic = false): boolean {
    if (!this.#live) return false;
    this.#input.push(text);
    this.#emit({ kind: 'user_text', text, ...(synthetic ? { synthetic: true } : {}) });
    return true;
  }

  /**
   * Change the model for the rest of this run. Streaming input is what makes this
   * possible (`Query.setModel`, sdk.d.ts). False when there is no live run to change.
   */
  async setModel(model: string): Promise<boolean> {
    if (!this.#live || !this.#query) return false;
    await this.#query.setModel(model);
    this.#scope = { ...this.#scope, model };
    return true;
  }

  /**
   * Give the rest of this run an autonomy's permission mode (`Query.setPermissionMode`) and
   * effort (`applyFlagSettings`, where an unset effort is the model's default) (Amendment 178).
   * The tool lists and the budget have no live equivalent — they are options of the query's
   * start — so they wait for the next run. Neither can bypassing permissions on a run that
   * didn't start able to: the SDK only takes that flag at the start. False when there is no
   * live run, or it couldn't take the mode.
   */
  async setAutonomy(autonomy: Autonomy): Promise<boolean> {
    if (!this.#live || !this.#query) return false;
    const was = this.#scope.autonomy;
    let all = true;
    let mode = was.mode;
    if (autonomy.mode !== was.mode) {
      if (autonomy.mode === 'bypassPermissions' && !this.#bypassable) all = false;
      else {
        await this.#query.setPermissionMode(autonomy.mode);
        mode = autonomy.mode;
      }
    }
    if (autonomy.effort !== was.effort) await this.#query.applyFlagSettings({ effortLevel: autonomy.effort ?? null });
    // Only what reached the run: the tools and budget it started with stay its own.
    const { effort: _, ...rest } = was;
    this.#scope = { ...this.#scope, autonomy: { ...rest, mode, ...(autonomy.effort ? { effort: autonomy.effort } : {}) } };
    return all;
  }

  async interrupt(): Promise<void> {
    if (!this.#query) return;
    this.#stopping = true;
    try {
      await this.#query.interrupt();
    } catch (err) {
      console.error(`[runner] interrupt failed for ${this.#scope.agentId}`, err);
    }
  }

  /** Stop for good: interrupt, then let the iterator finish. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#stopped = true;
    await this.interrupt();
    this.#input.close();
  }
}

function numberOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** A failed result's `errors`, one line each, as one line. Null when it gave none. */
function errorsOf(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  const lines = v
    .filter((e): e is string => typeof e === 'string')
    .map((e) => e.trim().split('\n')[0] ?? '')
    .filter((e) => e.length > 0);
  return lines.length > 0 ? lines.join(' · ').slice(0, 400) : null;
}

function missingConversation(detail: string | null, resume?: string | null): boolean {
  return !!resume && /^No conversation found with session ID:?\s+(\S+)/i.exec(detail?.trim() ?? '')?.[1] === resume;
}

/**
 * Fork `sessionId` to end just before the reply that made call `toolUseId`, so a
 * resume of the fork has no call pending. Null when the call isn't in the session or
 * nothing comes before it.
 */
async function forkBefore(sessionId: string, dir: string, toolUseId: string): Promise<string | null> {
  const chain = await sdk.getSessionMessages(sessionId, { dir });
  const at = chain.findIndex((m) => m.type === 'assistant' && madeCall(m.message, toolUseId));
  if (at < 0) return null;
  // One reply is several entries — thinking, text, each tool_use — sharing the API
  // message's id. All of it goes: half a reply is nothing to resume from.
  const reply = replyId(chain[at]!.message);
  let start = at;
  while (
    start > 0 &&
    reply !== null &&
    chain[start - 1]!.type === 'assistant' &&
    replyId(chain[start - 1]!.message) === reply
  ) {
    start -= 1;
  }
  const before = chain[start - 1];
  if (!before) return null;
  const { sessionId: fork } = await sdk.forkSession(sessionId, { dir, upToMessageId: before.uuid });
  return fork;
}

function madeCall(message: unknown, toolUseId: string): boolean {
  const content = (message as { content?: unknown } | null)?.content;
  return (
    Array.isArray(content) &&
    content.some((b: { type?: unknown; id?: unknown } | null) => b?.type === 'tool_use' && b.id === toolUseId)
  );
}

function replyId(message: unknown): string | null {
  const id = (message as { id?: unknown } | null)?.id;
  return typeof id === 'string' ? id : null;
}

/**
 * What the fork is told. The reply that made the call is gone from its context, so the
 * call is spelled out, and so is any decision the human made while it waited — the
 * resume that should have delivered it never ran.
 */
function unavailableNote(
  call: DeferredTool,
  staged: { toolName: string; decision: Decision } | undefined,
): string {
  const input = JSON.stringify(call.input ?? {});
  const lines = [
    `Your last reply was lost. It ended in a ${call.name} call that never ran: the tool ` +
      `was not available when this session resumed. The call was:`,
    `${call.name} ${input.length > 1_500 ? `${input.slice(0, 1_500)}…` : input}`,
  ];
  const d = staged?.decision;
  if (!staged || !d) {
    lines.push(
      'Make the call again if you still need it. If the tool is still missing, carry on ' +
        'without it and say what you could not do.',
    );
  } else if (d.type === 'deny') {
    lines.push(
      `The human declined your ${staged.toolName} call${d.message ? `: ${d.message}` : ''}. ` +
        `Do not retry it. Continue with the rest of the task, or stop if nothing else remains.`,
    );
  } else if (d.type === 'answer') {
    lines.push(`The human answered your ${staged.toolName} call. Make it again now to read the answer.`);
  } else {
    lines.push(
      `The human approved your ${staged.toolName} call. Make it again now and carry on ` +
        `from where you stopped.`,
    );
  }
  return lines.join('\n');
}

/** Tool responses have no single error shape; look for the common markers. */
function looksLikeError(response: unknown): boolean {
  if (!response || typeof response !== 'object') return false;
  const r = response as Record<string, unknown>;
  if (r['is_error'] === true || r['isError'] === true) return true;
  if (typeof r['error'] === 'string' && r['error'].length > 0) return true;
  if (typeof r['stderr'] === 'string' && r['stderr'].length > 0 && r['stdout'] === '') return true;
  return false;
}
