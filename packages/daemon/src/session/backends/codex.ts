/** Run Conductor agents on Codex using the daemon user's ChatGPT subscription. */
import { TURN_OUTCOME_INSTRUCTIONS } from '../turn-outcome.js';
import type { Autonomy, CodexUsageResponse, CodexUsageWindow, EventPayload, PermissionSuggestion } from '@conductor/shared';
import { DEFAULT_PORT } from '@conductor/shared';
import { releaseScopeHeaders } from '../release-scope.js';
import { arbiter } from '../../arbiter/index.js';
import { broadcastSpend } from '../../daily.js';
import type { Db } from '../../db/index.js';
import { eventLog } from '../../eventlog.js';
import { modelAnswered } from '../alerts.js';
import type { AgentBackend, ProviderModel, RunOpts, RunOutcome, RunnerScope } from '../backend.js';
import { addSpendToday, finishRun, getAgent, setAgentSession, setAgentUsage, startRun } from '../store.js';
import { toolLabel, toolSummary } from '../translate.js';
import { beginEdit } from '../checkpoint.js';
import { serveCodexGithub } from './codex-github.js';
import { array, type CodexConnection, codexRuntime, type Json, object, string } from './codex-client.js';
import { UsageCache } from '../usage-cache.js';
import { subscriptionAllowance } from '../allowance-history.js';

type End = { error?: string; interrupted?: boolean };
const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }];
const errorLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 400);
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

async function requireChatGPT(client: CodexConnection): Promise<string | null> {
  const status = await client.call('account/read', { refreshToken: false });
  const account = object(status.account);
  if (account.type !== 'chatgpt') {
    client.close();
    throw new Error('Run codex login as the Conductor daemon user and choose Sign in with ChatGPT.');
  }
  const email = string(account.email);
  return email ? JSON.stringify([email, account.planType, account.accountId, account.workspaceId]) : null;
}

export async function codexUnavailable(): Promise<string | null> {
  try {
    await requireChatGPT(await codexRuntime.client());
    return null;
  } catch (err) {
    return errorLine(err);
  }
}

function usageWindow(value: unknown): CodexUsageWindow | null {
  const { usedPercent, windowDurationMins, resetsAt } = object(value);
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0) return null;
  const reset = typeof resetsAt === 'number' && resetsAt > 0 ? new Date(resetsAt * 1000) : null;
  return {
    remainingPercent: Math.max(0, 100 - usedPercent),
    durationMinutes: typeof windowDurationMins === 'number' && Number.isSafeInteger(windowDurationMins) && windowDurationMins > 0
      ? windowDurationMins : null,
    resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
  };
}

const codexUsageCache = new UsageCache();
let codexUsageInFlight: ReturnType<typeof readCodexUsage> | undefined;

export async function codexUsage(db: Db, includeHistory: boolean): Promise<CodexUsageResponse> {
  codexUsageInFlight ??= readCodexUsage().finally(() => { codexUsageInFlight = undefined; });
  const { account, data } = await codexUsageInFlight;
  return { ...data, windows: data.windows.map((window) => window.durationMinutes === 10_080
    ? subscriptionAllowance(db, 'chatgpt-week', account, window, data.checkedAt, data.stale, includeHistory) : window) };
}

async function readCodexUsage() {
  const client = await codexRuntime.client();
  const account = await requireChatGPT(client);
  const data = await codexUsageCache.read(account, async () => {
    const response = await client.call('account/rateLimits/read', {});
    const limits = object(object(response.rateLimitsByLimitId).codex ?? response.rateLimits);
    return [usageWindow(limits.primary), usageWindow(limits.secondary)].filter((window) => window !== null);
  });
  return { account, data };
}

export async function codexModels(): Promise<ProviderModel[]> {
  const client = await codexRuntime.client();
  await requireChatGPT(client);
  const models = new Map<string, ProviderModel>();
  let cursor: string | null = null;
  do {
    const response = await client.call('model/list', { cursor, limit: 100, includeHidden: false, modelProvider: 'openai' });
    for (const entry of array(response.data)) {
      const model = object(entry);
      const id = string(model.model) || string(model.id);
      if (!id || model.hidden === true) continue;
      const efforts = array(model.supportedReasoningEfforts).map((e) => string(object(e).reasoningEffort)).filter(Boolean);
      models.set(id, { id, displayName: string(model.displayName) || id, ...(efforts.length ? { efforts } : {}) });
    }
    const next = string(response.nextCursor) || null;
    if (next === cursor) break;
    cursor = next;
  } while (cursor);
  return [...models.values()];
}

/** A shell line's words, POSIX quoting undone, or null when a quote is left open. */
function shellWords(line: string): string[] | null {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    const next = line[i + 1];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && next !== undefined && '"\\$`'.includes(next)) word += line[++i];
      else word += c;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      inWord = true;
      if (c === "'" || c === '"') quote = c;
      else if (c === '\\' && next !== undefined) word += line[++i];
      else word += c;
    }
  }
  if (quote) return null;
  if (inWord) words.push(word);
  return words;
}

/** The script of `bash -lc '<script>'`, the way Codex runs a model's command; any other command as it is. */
export function codexScript(command: string): string {
  const words = shellWords(command);
  return words?.length === 3 && /^(?:\S*\/)?(?:ba|z)?sh$/.test(words[0]!) && /^-l?c$/.test(words[1]!) ? words[2]! : command;
}

/**
 * The "allow always" rule offered for a shell approval: the command prefix Codex proposed
 * (`["git", "commit"]` → `git commit:*`), or the exact command when it proposed none, or
 * one a rule can't spell. Saved for the project, so the next `git commit` doesn't ask.
 */
export function codexSuggestions(command: string, proposed: unknown): PermissionSuggestion[] {
  const prefix = Array.isArray(proposed) && proposed.length && proposed.every((w) => typeof w === 'string' && /^[\w@%+=:,./-]+$/.test(w))
    ? `${proposed.join(' ')}:*` : command.trim();
  if (!prefix) return [];
  return [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: prefix }], behavior: 'allow', destination: 'session' }];
}

/** The agent's own Conductor tools endpoint (routes/helpers.ts), as Claude's `helperTools` names it. */
function conductorTools(agentId: string): string {
  return `http://127.0.0.1:${Number(process.env['CONDUCTOR_PORT'] ?? DEFAULT_PORT)}/mcp/agents/${encodeURIComponent(agentId)}`;
}

export function codexAutonomyProblem(autonomy: Autonomy): string | null {
  if (autonomy.allowedTools.length || autonomy.disallowedTools.length) return 'Codex uses its own sandbox and approval modes. Clear Conductor tool rules for this agent.';
  return null;
}

export class CodexBackend implements AgentBackend {
  readonly #db: Db;
  readonly #scope: RunnerScope;
  readonly #asks = new AbortController();
  readonly #checkpoints = new Map<string, ReturnType<typeof beginEdit>>();
  readonly #items = new Map<string, { tool: string; input: Json }>();
  #client: CodexConnection | null = null;
  #threadId: string | null = null;
  #turnId: string | null = null;
  #live = false;
  #stopping = false;
  #end: ((result: End) => void) | null = null;
  #total: { input: number; output: number } | null = null;

  constructor(db: Db, scope: RunnerScope) {
    this.#db = db;
    this.#scope = scope;
  }

  get agentId(): string { return this.#scope.agentId; }
  get isLive(): boolean { return this.#live; }
  get sessionId(): string | null { return this.#threadId; }

  #emit(payload: EventPayload): void {
    const { projectId, jobId, agentId } = this.#scope;
    eventLog().emit({ projectId, jobId, agentId }, payload);
  }

  async run(opts: RunOpts): Promise<RunOutcome> {
    const scope = this.#scope;
    this.#threadId = opts.resume ?? null;
    const outcome: RunOutcome = {
      sessionId: this.#threadId, terminalReason: null, deferredTool: null, isError: false,
      errorDetail: null, costUsd: scope.spentUsd,
    };
    const runId = startRun(this.#db, this.agentId, this.#threadId);
    this.#live = true;
    const ended = new Promise<End>((resolve) => { this.#end = resolve; });
    let off: (() => void) | undefined;
    let github: Awaited<ReturnType<typeof serveCodexGithub>> | null = null;

    try {
      const problem = codexAutonomyProblem(scope.autonomy);
      if (problem) throw new Error(problem);
      const client = this.#client = await codexRuntime.client();
      await requireChatGPT(client);
      if (this.#stopping) return this.#aborted(outcome);
      const mode = scope.autonomy.mode;
      const readOnly = mode === 'plan';
      // Full access, no prompts (Amendment 226): no sandbox, and nothing asks. Chosen per agent, on Codex's own list.
      const fullAccess = mode === 'bypassPermissions';
      const approvalPolicy = readOnly || mode === 'dontAsk' || fullAccess ? 'never' : 'on-request';
      if (scope.autonomy.allowGithub && opts.prompt) {
        try {
          github = await serveCodexGithub(this.#db, scope);
        } catch (err) {
          this.#emit({ kind: 'text', text: `GitHub tools are unavailable: ${errorLine(err)}` });
        }
      }
      scope.instructions?.github(!!github);
      const instructions = [
        scope.systemPrompt,
        scope.instructions?.notice,
        scope.autonomy.allowGithub && !github && 'GitHub tools are unavailable in this session. Check the repository configuration.',
        scope.actions && TURN_OUTCOME_INSTRUCTIONS,
        github ? 'Use the conductor_github tools for GitHub operations. The tools act on this job’s repository with its configured credentials.' : null,
        github && 'Use github_publish_tag to tag a specific existing project commit. Accept any valid Git tag name. Only publish tags the user explicitly requests.',
        github?.workflowTags && 'Use github_publish_workflow_tags for paired Automation and Dashboard snapshots. For custom names pass the desired tag and the original frozen reviewTag separately. Tag publication is separate from command_finalize and deployment.',
      ].filter(Boolean).join('\n\n');
      const config = {
        cwd: scope.worktreePath, model: scope.model, modelProvider: 'openai',
        approvalPolicy, approvalsReviewer: 'user',
        sandbox: readOnly ? 'read-only' : fullAccess ? 'danger-full-access' : 'workspace-write',
        config: {
          // Conductor can answer requestUserInput through Needs You in ordinary coding turns.
          'features.default_mode_request_user_input': true,
          mcp_servers: {
            conductor_github: {
              url: github?.url ?? 'http://127.0.0.1:1/',
              enabled: github !== null,
              // The local server checks permission and handles write approvals itself.
              default_tools_approval_mode: 'approve',
              tool_timeout_sec: 300,
            },
            // The supervisor scopes Actions, helpers and hand_off at the same endpoint Claude uses.
            conductor: {
              url: conductorTools(scope.agentId),
              enabled: scope.actions === true || scope.release === true,
              ...(process.env['CONDUCTOR_TOKEN'] || scope.release ? { http_headers: {
                ...(process.env['CONDUCTOR_TOKEN'] ? { authorization: `Bearer ${process.env['CONDUCTOR_TOKEN']}` } : {}),
                ...(scope.release ? releaseScopeHeaders(scope.agentId) : {}),
              } } : {}),
              default_tools_approval_mode: 'approve',
              tool_timeout_sec: 60,
            },
          },
        },
        ...(instructions ? { developerInstructions: instructions } : {}),
      };
      const opened = this.#threadId
        ? await client.call('thread/resume', { ...config, threadId: this.#threadId })
        : await client.call('thread/start', { ...config, serviceName: 'conductor' });
      const threadId = string(object(opened.thread).id);
      if (!threadId || (this.#threadId && threadId !== this.#threadId)) throw new Error('Codex returned an unexpected thread ID.');
      this.#threadId = outcome.sessionId = threadId;
      setAgentSession(this.#db, this.agentId, threadId);
      if (this.#stopping) return this.#aborted(outcome);
      if (!opts.prompt) {
        outcome.terminalReason = 'completed';
        return outcome;
      }

      off = client.watch(threadId, (message) => {
        try {
          this.#receive(client, message);
        } catch (err) {
          this.#end?.({ error: errorLine(err) });
        }
      });
      this.#emit({ kind: 'user_text', text: opts.prompt, ...(opts.synthetic ? { synthetic: true } : {}) });
      const started = await client.call('turn/start', {
        threadId, input: textInput(opts.prompt), approvalPolicy, approvalsReviewer: 'user',
        model: scope.model, ...(scope.autonomy.effort ? { effort: scope.autonomy.effort } : {}),
        sandboxPolicy: readOnly ? { type: 'readOnly' } : fullAccess ? { type: 'dangerFullAccess' } : {
          type: 'workspaceWrite', writableRoots: [scope.worktreePath, ...(scope.extraDirs ?? [])],
          networkAccess: scope.autonomy.allowNetwork === true,
        },
      });
      this.#turnId ??= string(object(started.turn).id) || null;
      if (!this.#turnId) throw new Error('Codex returned no turn ID.');
      scope.instructions?.accept(threadId);
      opts.onPromptAccepted?.();
      if (this.#stopping) await this.#interruptTurn();
      const result = await ended;
      if (this.#stopping) return this.#aborted(outcome);
      if (result.interrupted && scope.handOff) throw new Error('Codex turn interrupted before the handoff could finish.');
      if (result.interrupted) return this.#aborted(outcome);
      if (result.error) throw new Error(result.error);
      outcome.terminalReason = 'completed';
    } catch (err) {
      if (this.#stopping) return this.#aborted(outcome);
      outcome.isError = true;
      outcome.terminalReason = 'session_error';
      outcome.errorDetail = errorLine(err);
      await this.#interruptTurn();
    } finally {
      this.#asks.abort();
      github?.close();
      this.#live = false;
      off?.();
      for (const toolUseId of this.#items.keys()) {
        this.#emit({ kind: 'tool_end', toolUseId, ok: false, summary: 'Codex turn ended before the tool finished.' });
      }
      this.#items.clear();
      if (this.#client && this.#threadId) {
        await this.#client.call('thread/unsubscribe', { threadId: this.#threadId }, 2_000).catch(() => {});
      }
      this.#turnId = null;
      this.#end = null;
      finishRun(this.#db, runId, { sdkSessionId: outcome.sessionId, terminalReason: outcome.terminalReason ?? undefined });
    }
    return outcome;
  }

  #aborted(outcome: RunOutcome): RunOutcome {
    outcome.terminalReason = 'aborted_streaming';
    return outcome;
  }

  #receive(client: CodexConnection, message: Json): void {
    const { id, method } = message;
    const params = object(message.params);
    if (method === 'closed') {
      this.#end?.({ error: string(params.message) });
      return;
    }
    const turn = object(params.turn);
    if (method === 'turn/started') this.#turnId ??= string(turn.id) || null;
    const turnId = string(params.turnId) || string(turn.id);
    if (turnId && this.#turnId && turnId !== this.#turnId) {
      if (typeof id === 'string' || typeof id === 'number') client.rejectRequest(id);
      return;
    }
    if (typeof id === 'string' || typeof id === 'number') {
      void this.#answer(client, id, string(method), params).catch(() => client.rejectRequest(id));
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      this.#item(method === 'item/started', object(params.item));
    } else if (method === 'thread/tokenUsage/updated' && turnId && this.#turnId) {
      this.#usage(object(params.tokenUsage));
    } else if (method === 'turn/completed') {
      const error = string(object(turn.error).message);
      this.#end?.(turn.status === 'failed' ? { error: error || 'Codex turn failed.' } : { interrupted: turn.status === 'interrupted' });
    }
  }

  #item(start: boolean, item: Json): void {
    const toolUseId = string(item.id);
    if (!toolUseId) return;
    if (item.type === 'agentMessage' && !start) {
      const text = string(item.text);
      if (text.trim()) {
        this.#emit({ kind: 'text', text });
        modelAnswered(this.agentId);
      }
      return;
    }
    if (start) {
      let call: { tool: string; input: Json };
      if (item.type === 'commandExecution') {
        call = { tool: 'Bash', input: { command: string(item.command) } };
      } else if (item.type === 'fileChange') {
        const paths = array(item.changes).map((change) => string(object(change).path)).filter(Boolean);
        this.#checkpoints.set(toolUseId, beginEdit(this.#db, this.#scope, paths));
        call = { tool: 'Edit', input: { file_path: paths[0] ?? '', paths } };
      } else if (item.type === 'mcpToolCall') {
        call = { tool: `mcp__${string(item.server)}__${string(item.tool)}`, input: object(item.arguments) };
      } else return;
      this.#items.set(toolUseId, call);
      this.#emit({ kind: 'tool_start', toolUseId, ...call, label: toolLabel(call.tool, call.input, this.#scope.worktreePath) });
    } else {
      const call = this.#items.get(toolUseId);
      if (!call) return;
      this.#items.delete(toolUseId);
      const ok = item.status === 'completed';
      const capture = this.#checkpoints.get(toolUseId);
      this.#checkpoints.delete(toolUseId);
      if (ok && capture) void capture.then(save => save?.());
      this.#emit({ kind: 'tool_end', toolUseId, ok, summary: toolSummary(call.tool, item.aggregatedOutput ?? '', ok) });
    }
  }

  async #answer(client: CodexConnection, id: string | number, method: string, params: Json): Promise<void> {
    const itemId = string(params.itemId) || `codex:${id}`;
    if (method === 'item/permissions/requestApproval') {
      client.reply(id, { permissions: {}, scope: 'turn' });
      return;
    }
    if (method === 'item/tool/requestUserInput') {
      const questions = array(params.questions).map(object).filter((q) => q.isSecret !== true);
      const result = this.#stopping || !questions.length ? null : await this.#ask('AskUserQuestion', itemId, {
        questions: questions.map((q) => ({
          question: string(q.question), header: string(q.header), options: array(q.options).map(object), multiSelect: false,
        })),
      });
      const given = object(result?.behavior === 'allow' ? result.updatedInput?.answers : null);
      client.reply(id, { answers: Object.fromEntries(questions.flatMap((q) => {
        const answer = given[string(q.question)] ?? given[string(q.header)];
        return typeof answer === 'string' ? [[string(q.id), { answers: [answer] }]] : [];
      })) });
      return;
    }
    const shell = method === 'item/commandExecution/requestApproval';
    if (!shell && method !== 'item/fileChange/requestApproval') {
      client.rejectRequest(id);
      return;
    }
    const call = this.#items.get(itemId);
    const command = codexScript(string(params.command) || string(call?.input.command));
    const input = shell ? { command, ...(params.reason ? { description: string(params.reason) } : {}) } : call?.input;
    if (this.#stopping || params.networkApprovalContext || params.grantRoot || !input || (shell && !command)) {
      client.reply(id, { decision: 'decline' });
      return;
    }
    // A file change outside the sandbox is approved once; only a command earns a rule.
    const suggestions = shell ? codexSuggestions(command, params.proposedExecpolicyAmendment) : [];
    const result = await this.#ask(shell ? 'Bash' : 'Edit', itemId, input, string(params.cwd), undefined, suggestions);
    const latest = getAgent(this.#db, this.agentId);
    const allowed = !!latest && latest.autonomy.mode === this.#scope.autonomy.mode &&
      latest.autonomy.allowNetwork === this.#scope.autonomy.allowNetwork && result.behavior === 'allow' && !Object.keys(result.updatedInput ?? {}).length && !this.#stopping;
    client.reply(id, { decision: allowed ? 'accept' : 'decline' });
  }

  #ask(toolName: string, toolUseId: string, input: Json, cwd?: string, signal = this.#asks.signal, suggestions: PermissionSuggestion[] = []) {
    return arbiter().requestPermission({
      agentId: this.agentId, toolName, toolUseId, input, cwd: cwd || this.#scope.worktreePath, suggestions,
      signal: AbortSignal.any([this.#asks.signal, signal]),
    });
  }

  #usage(usage: Json): void {
    const total = object(usage.total);
    const last = object(usage.last);
    const next = { input: count(total.inputTokens), output: count(total.outputTokens) };
    const input = this.#total ? Math.max(0, next.input - this.#total.input) : count(last.inputTokens);
    const output = this.#total ? Math.max(0, next.output - this.#total.output) : count(last.outputTokens);
    this.#total = next;
    if (!input && !output) return;
    const stored = getAgent(this.#db, this.agentId);
    const inputTokens = (stored?.inputTokens ?? 0) + input;
    const outputTokens = (stored?.outputTokens ?? 0) + output;
    const costUsd = this.#scope.spentUsd;
    setAgentUsage(this.#db, this.agentId, { costUsd, inputTokens, outputTokens });
    const today = addSpendToday(this.#db, this.agentId, { tokens: input + output }, { provider: 'codex', model: this.#scope.model });
    broadcastSpend(this.#db);
    this.#emit({
      kind: 'usage', costUsd, inputTokens, outputTokens, today, model: this.#scope.model,
      traffic: { provider: 'codex', input, output },
    });
  }

  send(text: string, synthetic = false): boolean {
    const client = this.#client;
    if (!client || !this.#threadId || !this.#turnId || !this.#live || this.#stopping) return false;
    void client.call('turn/steer', {
      threadId: this.#threadId, expectedTurnId: this.#turnId, input: textInput(text),
    }).then(() => this.#emit({ kind: 'user_text', text, ...(synthetic ? { synthetic: true } : {}) }))
      .catch((err: unknown) => this.#emit({ kind: 'text', text: `Codex could not deliver the message: ${errorLine(err)}` }));
    return true;
  }

  async setModel(): Promise<boolean> { return false; }

  async #interruptTurn(): Promise<void> {
    if (!this.#client || !this.#threadId || !this.#turnId) return;
    await this.#client.call('turn/interrupt', { threadId: this.#threadId, turnId: this.#turnId }, 5_000).catch(() => {});
  }

  async interrupt(): Promise<void> {
    this.#stopping = true;
    this.#asks.abort();
    await this.#interruptTurn();
    this.#end?.({ interrupted: true });
  }

  async stop(): Promise<void> { await this.interrupt(); }
}
