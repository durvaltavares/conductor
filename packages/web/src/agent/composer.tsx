import { useAgentLabel } from './label.js';
import { projClass, useProjectColor } from '../lib/projectColor.js';
import { useDraft } from '../lib/drafts.js';
import { store, useJobs, useProjects } from '../lib/store.js';
import { openProject } from '../shell/nav.js';
import { replyBarLine, replyBarWords } from './replybar.js';
import { useState } from 'react';
import {
  GRANT_HINTS, HELPER_NOT_SCHEDULED, PUSH_PERMISSION, WHEN_DONE_LABELS, WHEN_DONE_STEPS,
  everyWords, whenDoneOf, type Agent, type Autonomy, type Every, type RecurringJob,
  type SendMessageResponse, type WhenDone, type WhenDoneStep,
} from '@conductor/shared';
import { budgetOf } from '../shell/autonomy.js';
import { fmtMoney } from '../shell/ui.js';
import { modelProblem, useModels } from '../lib/models.js';
import { readSetting, useSetting, writeSetting } from '../lib/settings.js';
import { CLAUDE, providerModelProblem, providerOf, tokenWords, useProviderModels } from '../lib/providers.js';
import { CODEX_MODES, WHEN_DONE_HINTS } from '../spawn/autonomy.js';
import { queueWhenDone, restoreFolder, scheduleMessage, sendMessage, sentText, useCommand } from './endpoints.js';
import { LaterRow, RepeatRow, ScheduledList, whenDoneLabel, whenDoneRefusal } from './scheduled.js';
import { saveRecurringMessage } from '../fleet/endpoints.js';
import { fmtWhen } from '../lib/when.js';
import { ENTER_AGENTS_KEY, ENTER_KEY, agentEnterSends, enterAction, overSays, parseEnterChoices, setEnterChoice } from './settingsfold.js';

interface PillDef {
  id: string;
  label: string;
  /** What being off actually costs — shown on hover, per pill. */
  hint?: string;
  /** Is it on, given the current autonomy? */
  on: (a: Autonomy) => boolean;
  /** The patch that flips it. */
  flip: (a: Autonomy, on: boolean) => Partial<Autonomy>;
  guard?: boolean;
}

const BASH = 'Bash';
/** Every MCP server's tools (Amendment 67). */
const MCP_ALL = 'mcp__*';
const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const WEB_TOOLS = ['WebFetch', 'WebSearch'];
const PUSH_RULE = 'Bash(git push:*)';

/** Is `tool` allowed outright — by bare name or by a scoped rule? */
const allows = (a: Autonomy, tool: string): boolean =>
  a.allowedTools.some((t) => t === tool || t.startsWith(`${tool}(`));

/** Is `tool` denied — by bare name or by any rule on it? */
const denies = (a: Autonomy, tool: string): boolean =>
  a.disallowedTools.some((t) => t === tool || t.startsWith(`${tool}(`));

const without = (list: string[], tools: string[]): string[] =>
  list.filter((t) => !tools.some((tool) => t === tool || t.startsWith(`${tool}(`)));

/*
 * GUARDRAILS — the same four questions the Spawn screen asks at launch, asked again
 * of a live agent (CONTRACT Amendment 25). Before this, the only one reachable here
 * was shell: an agent launched read-only stayed read-only for its whole life, and
 * the way to let it write was to kill the job and spawn another.
 *
 * Phrased as `allow X`, matching Spawn, rather than as `ask before X`. The two
 * framings were on opposite sides of the same screen and the inversion was a trap:
 * the pill lit up for the safe state in one place and the permissive state in the
 * other.
 *
 * TWO AXES, NOT ONE, and the difference matters for what each toggle promises:
 *  • `allowedTools` auto-approves before `canUseTool` is consulted. OFF therefore
 *    means "ask me", not "refuse" — the call still reaches your queue.
 *  • `disallowedTools` removes the tool from the agent entirely and survives every
 *    permission mode, including bypass. OFF there means "cannot", full stop.
 * Writes and the web use the deny axis, because "cannot write" has to hold even
 * under bypass. Shell uses the allow axis, because an agent that cannot run `git
 * log` cannot explain anything — off means asked, not forbidden.
 */
const PILLS: PillDef[] = [
  {
    id: 'bash',
    label: 'Bash',
    guard: true,
    hint: 'On runs shell commands unattended — even the ones Claude Code itself would question. Off leaves approval to Interaction mode.',
    on: (a) => a.allowedTools.includes(BASH) && !a.disallowedTools.includes(BASH),
    flip: (a, on) => ({
      allowedTools: on ? [...without(a.allowedTools, [BASH]), BASH] : without(a.allowedTools, [BASH]),
    }),
  },
  {
    id: 'write',
    label: 'Write',
    guard: true,
    hint: 'Off denies Edit, Write, MultiEdit and NotebookEdit outright — a deny rule holds even under bypass.',
    on: (a) => !WRITE_TOOLS.some((t) => denies(a, t)),
    flip: (a, on) => ({
      disallowedTools: on
        ? without(a.disallowedTools, WRITE_TOOLS)
        : [...without(a.disallowedTools, WRITE_TOOLS), ...WRITE_TOOLS],
    }),
  },
  {
    id: 'web',
    label: 'Web',
    hint: 'Off denies WebFetch and WebSearch outright.',
    on: (a) => !WEB_TOOLS.some((t) => denies(a, t)),
    flip: (a, on) => ({
      disallowedTools: on
        ? without(a.disallowedTools, WEB_TOOLS)
        : [...without(a.disallowedTools, WEB_TOOLS), ...WEB_TOOLS],
    }),
  },
  {
    id: 'mcp',
    label: 'MCP tools',
    hint: 'On runs your MCP servers’ tools (Jira, Lucid, Obsidian…) unattended. Off leaves approval to Interaction mode.',
    on: (a) => allows(a, MCP_ALL),
    flip: (a, on) => ({
      allowedTools: on ? [...without(a.allowedTools, [MCP_ALL]), MCP_ALL] : without(a.allowedTools, [MCP_ALL]),
    }),
  },
  {
    id: 'push',
    // The push grant (Amendment 251): on, the agent pushes when you ask; off, `git push` is denied in every mode.
    label: PUSH_PERMISSION,
    guard: true,
    hint: `${GRANT_HINTS.push} Off adds a deny rule on \`git push\` that survives every permission mode, without forbidding git.`,
    on: (a) => !a.disallowedTools.includes(PUSH_RULE),
    flip: (a, on) => ({
      disallowedTools: on
        ? a.disallowedTools.filter((t) => t !== PUSH_RULE)
        : [...a.disallowedTools, PUSH_RULE],
    }),
  },
];

/**
 * What its job does by itself when it's done (Amendment 219): commit, test, merge, push, clean
 * up, after **when done:**. Not tool rules: the daemon reads them when the job settles done
 * (session/finish.ts). Each sends the whole set, since the POST merges `autonomy` a field at a
 * time, and none on sends an empty one, which the daemon stores as no field at all.
 */
const WHEN_DONE_PILLS: (PillDef & { step: WhenDoneStep })[] = WHEN_DONE_STEPS.map((step) => ({
  id: `done.${step}`,
  step,
  label: WHEN_DONE_LABELS[step],
  hint: WHEN_DONE_HINTS[step],
  on: (a) => whenDoneOf(a)[step] === true,
  flip: (a, on) => {
    const next: WhenDone = { ...whenDoneOf(a) };
    if (on) next[step] = true;
    else delete next[step];
    return { whenDone: next };
  },
}));

interface ModeDef {
  id: Autonomy['mode'];
  label: string;
  /** What actually happens, in one line. Shown for whichever mode is selected. */
  says: string;
  danger?: boolean;
}

/**
 * The six permission modes, which are exactly the SDK's `PermissionMode` — Conductor's
 * `Autonomy['mode']` mirrors it 1:1 and the daemon forwards the value untranslated.
 *
 * All six were reachable from the daemon and only two from this composer, so `dontAsk`,
 * `auto` and `bypassPermissions` were dead letters in a frozen contract. `bypass`
 * additionally needs `allowDangerouslySkipPermissions` in the runner, without which the
 * SDK refuses the mode — a button for it before that change would have looked like it
 * worked and done nothing.
 */
const MODES: ModeDef[] = [
  {
    id: 'default',
    label: 'ask me',
    says: 'Stops and asks before anything that needs approval.',
  },
  {
    id: 'acceptEdits',
    label: 'auto-accept edits',
    says: 'File edits go through unattended. Shell follows the Bash permission in Guardrails.',
  },
  {
    id: 'plan',
    label: 'plan only',
    says: 'Proposes and explains. Executes nothing at all.',
  },
  {
    id: 'dontAsk',
    label: "don't ask",
    says: 'Never interrupts you — anything not already approved is denied instead.',
  },
  {
    id: 'auto',
    label: 'auto',
    says: 'A model classifier answers the permission prompts in your place.',
  },
  {
    id: 'bypassPermissions',
    label: '⚠ bypass',
    danger: true,
    says:
      'Approves nearly everything, unattended. Deny rules still hold — a tool in ' +
      'disallowedTools is removed from the agent entirely — but shell is not one of them.',
  },
];

/**
 * This agent's ⏎ new line ticked or unticked (Amendment 220), read from the settings now so two
 * quick ticks both land. The agents the hub no longer has drop out as it is written, as the reply
 * ticks do (`markReply`); none do before the snapshot has any.
 */
function writeEnterChoice(agentId: string, newline: boolean): void {
  const ids = store.select('agents:*', (s) => s.agents).map((a) => a.id);
  const next = setEnterChoice(parseEnterChoices(readSetting(ENTER_AGENTS_KEY)), agentId, newline, ids.length > 0 ? new Set(ids) : undefined);
  writeSetting(ENTER_AGENTS_KEY, JSON.stringify(next));
}

export function Composer({ agent }: { agent: Agent }) {
  // Outlives the composer: switching to the terminal, another tab or a reload keeps it (Amendment 64).
  const [text, setText] = useDraft(`reply:${agent.id}`);
  const send = useCommand();
  const notice = send.notice;
  const claude = providerOf(agent) === CLAUDE;
  const models = useModels();
  const theirs = useProviderModels(claude ? null : providerOf(agent));
  const modelWarning = claude ? modelProblem(models.catalog, agent.model) : providerModelProblem(theirs.list, agent.model);
  const spend = budgetOf(agent);
  const warning = agent.provider === 'codex'
    ? CODEX_MODES.find(m => m.id === agent.autonomy.mode)?.warn
    : MODES.find(m => m.id === agent.autonomy.mode && m.danger)?.says;

  const submit = async () => {
    const body = text.trim();
    if (body.length === 0) return;
    // Every slot taken (Amendment 168): it waits for one, and the notice says so.
    const ok = await send.run('Sending a message', () => sendMessage(agent.id, { text: body }), (r) => sentText(r));
    // Only clear the box on success — a 404 must not eat what you wrote.
    if (ok) setText('');
  };

  // Its folder is gone (Amendment 199): recreate it on its branch, then send what is in the box.
  const restoreAndSend = async (jobId: string) => {
    const body = text.trim();
    const ok = await send.run(
      'Recreating the folder',
      async () => {
        await restoreFolder(jobId);
        return body.length > 0 ? sendMessage(agent.id, { text: body }) : null;
      },
      (r: SendMessageResponse | null) => (r === null ? 'Folder recreated.' : sentText(r, 'Folder recreated, and sent.')),
    );
    if (ok && body.length > 0) setText('');
  };

  // Send it later (Amendment 111): the same text, at a time you pick, in your local time.
  const [later, setLater] = useState(false);
  const schedule = async (at: string) => {
    const body = text.trim();
    if (body.length === 0) return;
    const ok = await send.run(
      'Scheduling a message',
      () => scheduleMessage(agent.id, at, body),
      () => `Scheduled for ${fmtWhen(at)}.`,
    );
    if (ok) {
      setText('');
      setLater(false);
    }
  };

  // Send it on a rule (Amendment 216): the same text, to this agent, until you cancel it.
  const [repeat, setRepeat] = useState(false);
  // Not on a helper: its orchestrator directs it, and the daemon refuses one (HELPER_NOT_SCHEDULED).
  const helper = Boolean(agent.parentId);
  const saveRepeat = async (name: string, every: Every) => {
    const body = text.trim();
    if (body.length === 0) return;
    const ok = await send.run(
      'Saving the schedule',
      () => saveRecurringMessage(name, every, agent.id, body),
      (r: { recurring: RecurringJob }) => `Repeats ${everyWords(r.recurring.every)}, next ${fmtWhen(r.recurring.nextAt)}.`,
    );
    if (ok) {
      setText('');
      setRepeat(false);
    }
  };

  // Send it when the agent is done (Amendment 157): the same text, once its turn ends as `done`.
  // An orchestrator's goes sooner, at its next wake, with its helpers' report (Amendment 174).
  const doneRefused = whenDoneRefusal(agent.status);
  const orchestrator = (agent.helperCap ?? 0) > 0;
  // Working: the waiting buttons are lit and send isn't; not working, send is (Amendment 202).
  // An orchestrator queued on its helpers is still at work, as the scheduled list says of it.
  const busyNow = agent.status === 'working' || (orchestrator && agent.status === 'queued');
  const whenDone = async () => {
    const body = text.trim();
    if (body.length === 0) return;
    const ok = await send.run(
      'Queueing a message',
      () => queueWhenDone(agent.id, body),
      () => (orchestrator ? "Queued: it goes at its next wake, with its helpers' report, or when this turn ends done." : 'Queued: it goes when this turn ends done.'),
    );
    if (ok) setText('');
  };

  const closed = agent.status === 'done' || agent.status === 'failed';
  // Its name, as the navigator and its tab show it (Amendment 232).
  const label = useAgentLabel(agent);
  const project = useProjects().find((p) => p.id === agent.projectId);
  const job = useJobs(agent.projectId).find((j) => j.id === agent.jobId);
  const bar = replyBarWords(project?.name, label, job?.name);
  // What ⏎ does in the box (Amendment 203): sends unless you ticked ⏎ new line, on this agent
  // (Amendment 220); one you haven't ticked or unticked does what the one setting from before says.
  const enterSendsNow = agentEnterSends(parseEnterChoices(useSetting(ENTER_AGENTS_KEY)), agent.id, useSetting(ENTER_KEY));
  // The project's colour (Amendment 210), for the box's edge (Amendment 212).
  const boxColor = useProjectColor(agent.projectId);
  const budgetSays =
    spend?.state === 'over'
      ? spend.unit === 'tokens'
        ? overSays(tokenWords(spend.spent), tokenWords(spend.cap), true)
        : overSays(fmtMoney(spend.spent), fmtMoney(spend.cap))
      : null;
  return (
    <div className="ag-composer">
      {/* Edged in its project's colour, as thick as the project's bar, so the box says which project it writes to (Amendment 212). */}
      <div className={`ag-cbox${boxColor ? ` has-proj ${projClass(boxColor)}` : ''}`}>
        <div className="ag-cbar" title={replyBarLine(bar)}>
          {bar.project !== null && (
            <>
              <button type="button" className="ag-cbar-proj" title={`Open ${bar.project}`} onClick={() => openProject(agent.projectId)}>
                {bar.project}
              </button>
              <span className="ag-cbar-quiet"> / </span>
            </>
          )}
          <span className="ag-cbar-agent">{bar.agent}</span>
          {bar.job !== null && <span className="ag-cbar-quiet"> · {bar.job}</span>}
        </div>
        <textarea
          className="ag-input"
          value={text}
          rows={2}
          placeholder={
            closed
                ? `${label} has finished — a message will reopen the session`
                : `Reply to ${label} — it keeps working while you type…`
          }
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // ⏎ sends, ⌥⏎ / ⇧⏎ makes a newline; with ⏎ new line ticked, ⏎ is a newline too and
            // only send sends (Amendment 203).
            if (enterAction({ key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, composing: e.nativeEvent.isComposing }, enterSendsNow) === 'send') {
              e.preventDefault();
              void submit();
            }
          }}
        />

        <div className="ag-crow">
          <div className="ag-crow-r">
            <div className="ag-message-options">
              <label
                className={`ag-enter${enterSendsNow ? '' : ' is-on'}`}
                title={enterSendsNow ? '⏎ sends, ⇧⏎ makes a new line. Tick it to make ⏎ a new line on this agent, for a long message; other agents keep their own' : '⏎ makes a new line on this agent; press send to send. Untick it for ⏎ to send again here; other agents keep their own'}
              >
                <input
                  type="checkbox"
                  checked={!enterSendsNow}
                  onChange={(e) => writeEnterChoice(agent.id, e.target.checked)}
                />
                ⏎ new line
              </label>
              {/*
               * While the agent is working, a message you send now interrupts what it's doing, so
               * the waiting kinds (next wake / when done, and later) are the ones lit, and send goes
               * plain. Once it's done, send is lit again (Amendment 202).
               */}
              <button
                type="button"
                className={`ag-later-btn${later ? ' is-on' : ''}${busyNow ? ' is-hot' : ''}`}
                aria-expanded={later}
                onClick={() => setLater((v) => !v)}
                title="Send this message at a time you choose"
              >
                ⏲ later
              </button>
              <button
                type="button"
                className={`ag-later-btn${repeat ? ' is-on' : ''}`}
                aria-expanded={repeat}
                disabled={helper}
                onClick={() => setRepeat((v) => !v)}
                title={helper ? HELPER_NOT_SCHEDULED : 'Send this message on a rule, every day or every few hours, until you cancel it'}
              >
                ⟳ repeat…
              </button>
              <button
                type="button"
                className={`ag-later-btn${busyNow ? ' is-hot' : ''}`}
                onClick={() => void whenDone()}
                disabled={send.busy || text.trim().length === 0 || doneRefused !== null}
                title={
                  doneRefused ??
                  (orchestrator
                    ? "Send this message at its next wake, with its helpers' report, or when its turn ends done: one per wake, in order"
                    : 'Send this message when its turn ends done: one per turn, in order')
                }
              >
                {whenDoneLabel(orchestrator)}
              </button>
            </div>
            <button
              type="button"
              className={busyNow ? 'fl-btn' : 'fl-btn is-primary'}
              onClick={() => void submit()}
              disabled={send.busy || text.trim().length === 0}
            >
              {send.busy ? 'sending…' : 'send'}
            </button>
          </div>
        </div>

        {later && (
          <LaterRow
            busy={send.busy}
            hasText={text.trim().length > 0}
            onSchedule={(at) => void schedule(at)}
            onClose={() => setLater(false)}
          />
        )}

        {repeat && !helper && (
          <RepeatRow busy={send.busy} text={text} onSave={(name, every) => void saveRepeat(name, every)} onClose={() => setRepeat(false)} />
        )}

        <ScheduledList agentId={agent.id} />
        {warning && <div className="ag-modesays is-danger">{warning}</div>}
        {modelWarning && <div className="ag-modesays is-danger">{modelWarning}</div>}

        {budgetSays && (
          <div className="ag-modesays ag-budgetsays" data-tone={spend?.tone} role="status">
            {budgetSays}
          </div>
        )}

        {notice && (
          <div
            className={`ag-notice t-${notice.tone}`}
            onClick={() => {
              send.dismiss();
            }}
            role="status"
          >
            {notice.text}
            {notice.action?.kind === 'restore' && (
              <button
                type="button"
                className="ag-notice-act"
                disabled={send.busy}
                onClick={(e) => {
                  e.stopPropagation();
                  void restoreAndSend(notice.action!.jobId);
                }}
                title="Put the job's worktree back on its branch (or from main if the branch is gone); its conversation is kept"
              >
                {text.trim().length > 0 ? 'recreate folder and send' : 'recreate folder'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export { PILLS, WHEN_DONE_PILLS, MODES };
