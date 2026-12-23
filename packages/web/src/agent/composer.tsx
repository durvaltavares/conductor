import { AgentCommands } from './AgentCommands.js';
/**
 * The composer.  TRACK B.
 *
 * You can type to a working agent — it keeps going while you do, and the message
 * lands as a user turn on its next pass.
 *
 * THE PILLS ARE THE PERMISSION POLICY, not a display of it. Flipping "ask before
 * bash" off is what stops the agent interrupting you for shell commands, and it
 * goes to the daemon as a `SetAutonomyRequest`.
 *
 * A NOTE ON COLOUR.  The mockup renders the "ask before …" pills, and the send
 * button, in amber. Neither is amber here, deliberately: both are lit whenever
 * the composer is on screen, which is most of the time and while nothing is
 * wrong. Amber in the product means "a human is required right now", and an
 * always-on amber control two inches from the transcript is exactly the
 * decorative use that erodes it. The pills carry a ⚠ glyph and a neutral
 * outline, send is --live; amber stays on the attention rail and on genuinely
 * blocked agents.
 */

import { useAgentLabel } from './label.js';
import { projClass, useProjectColor } from '../lib/projectColor.js';
import { useDraft } from '../lib/drafts.js';
import { store, useJobs, useProjects } from '../lib/store.js';
import { openProject } from '../shell/nav.js';
import { replyBarLine, replyBarWords } from './replybar.js';
import { useEffect, useMemo, useState } from 'react';
import { HELPER_NOT_SCHEDULED, WHEN_DONE_LABELS, WHEN_DONE_STEPS, everyWords, normaliseAutonomy, spentOn, stepsOn, whenDoneOf, type Agent, type Autonomy, type EffortLevel, type Every, type RecurringJob, type SendMessageResponse, type WhenDone, type WhenDoneStep } from '@conductor/shared';
import { RELEASE_PERMISSIONS, isReadOnlyRole, type ReleasePermission } from '@conductor/shared';
import { BUDGET_RAISES, budgetOf, parseBudget, type Budget } from '../shell/autonomy.js';
import { Chevron, ModelSelect, ProviderModelSelect, fmtMoney } from '../shell/ui.js';
import { modelProblem, shortModel, useModels } from '../lib/models.js';
import { readSetting, useSetting, writeSetting } from '../lib/settings.js';
import {
  CLAUDE,
  capabilitiesOf,
  controlsFor,
  offersMode,
  parseTokens,
  providerLabel,
  providerModelProblem,
  providerOf,
  tokenWords,
  useProviderModels,
  CODEX,
  useProviders,
} from '../lib/providers.js';
import {
  CODEX_MODES,
  DEFAULT_EFFORT,
  EFFORTS,
  NO_TEST_COMMAND_TITLE,
  WHEN_DONE_HINTS,
  WHEN_DONE_NEEDS_WORKTREE,
  effortMovedLine,
  effortsFor,
  nearestEffort,
} from '../spawn/autonomy.js';
import { queueWhenDone, restoreFolder, scheduleMessage, sendMessage, sentText, setAutonomy, setModel, useCommand, type Notice } from './endpoints.js';
import { LaterRow, RepeatRow, ScheduledList, whenDoneLabel, whenDoneRefusal } from './scheduled.js';
import { enableAllPatch, everyGuardrailOn, type GuardrailsOffered } from './guardrails.js';
import { saveRecurringMessage } from '../fleet/endpoints.js';
import { fmtWhen } from '../lib/when.js';
import { agentPairWords } from '../shell/spend.js';
import { ENTER_AGENTS_KEY, ENTER_KEY, SETTINGS_KEY, WORKING_SAYS, agentEnterSends, enterAction, appliesSays, dollarsLine, overSays, settingsShown, settingsSummary, parseEnterChoices, setEnterChoice, settingsToggled, tokensLine } from './settingsfold.js';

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
    label: 'allow bash',
    guard: true,
    hint: 'On runs shell commands unattended — even the ones Claude Code itself would question. Off sends every one to your queue; it does not forbid them.',
    on: (a) => allows(a, BASH),
    flip: (a, on) => ({
      allowedTools: on ? [...without(a.allowedTools, [BASH]), BASH] : without(a.allowedTools, [BASH]),
    }),
  },
  {
    id: 'write',
    label: 'allow write',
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
    label: 'allow web',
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
    label: 'allow MCP tools',
    hint: 'On runs your MCP servers’ tools (Jira, Lucid, Obsidian…) unattended. Off sends each to your queue.',
    on: (a) => allows(a, MCP_ALL),
    flip: (a, on) => ({
      allowedTools: on ? [...without(a.allowedTools, [MCP_ALL]), MCP_ALL] : without(a.allowedTools, [MCP_ALL]),
    }),
  },
  {
    id: 'push',
    label: 'allow git push',
    guard: true,
    hint: 'Off adds a deny rule on `git push` that survives every permission mode, without forbidding git.',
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
    says: 'File edits go through unattended. Shell still follows the pill above.',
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

/** `$25` or `$25.50`, the way the field shows a cap it was given. */
const capText = (cap: number | null): string =>
  cap === null ? '' : Number.isInteger(cap) ? String(cap) : cap.toFixed(2);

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
  const policy = useCommand();

  /**
   * Optimistic local copy of the autonomy, so a pill responds to the click
   * rather than to a round trip. Reset whenever the daemon reports something
   * different for this agent.
   */
  // Read through the one normaliser, so an agent saved with Amendment 144's setting shows its steps.
  const reported = useMemo(() => normaliseAutonomy(agent.autonomy), [agent.autonomy]);
  const [draft, setDraft] = useState<Autonomy | null>(null);
  useEffect(() => {
    setDraft(null);
  }, [reported]);

  const autonomy = draft ?? reported;

  // The same pattern for the model, which is a column of its own rather than autonomy.
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  useEffect(() => {
    setModelDraft(null);
  }, [agent.model]);
  const model = modelDraft ?? agent.model;
  const models = useModels();
  /*
   * What its engine can do (Amendment 80). A Claude agent can do everything, so its
   * composer is what it always was; another engine's shows only the controls that work
   * there, and its model comes from that engine's own list.
   */
  const claude = providerOf(agent) === CLAUDE;
  const caps = capabilitiesOf(agent, useProviders());
  const codex = agent.provider === CODEX;
  const has = controlsFor(caps);
  const theirs = useProviderModels(claude ? null : providerOf(agent));
  const [modelText, setModelText] = useState<string | null>(null);
  // An agent from before Amendment 40 can hold a nickname; one can outlive its model.
  const modelWarning = claude ? modelProblem(models.catalog, model) : providerModelProblem(theirs.list, model);
  /** The efforts a model takes, as on Spawn (Amendment 190): its list's, or all five. */
  const effortsOn = (id: string) => effortsFor(claude ? undefined : theirs.list?.models.find((m) => m.id === id)?.efforts);

  /** What is typed in the budget field, while it differs from the cap. null = the cap. */
  const [budgetText, setBudgetText] = useState<string | null>(null);
  const [budgetWhy, setBudgetWhy] = useState<string | null>(null);
  useEffect(() => {
    setBudgetText(null);
  }, [reported.budgetUsd, reported.budgetTokens]);
  const spend = budgetOf({ ...agent, autonomy });
  // What it spent today, in both units: the budget counts these, and the lifetime `costUsd` is
  // shown as information beside them (Amendment 129).
  const { usd: todayUsd, tokens: todayTokens } = spentOn(agent);
  // Today and over its whole life, side by side, in its engine's unit (Amendment 146).
  const pair = agentPairWords(agent, caps.costUsd);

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

  const togglePill = async (pill: PillDef) => {
    const nowOn = pill.on(autonomy);
    const patch = pill.flip(autonomy, !nowOn);
    setDraft({ ...autonomy, ...patch });
    // A when-done step isn't a tool (Amendment 219); the rest are the next run's (Amendment 178).
    const working = agent.status === 'working' && !pill.id.startsWith('done.');
    const ok = await policy.run(
      `Changing "${pill.label}"`,
      () => setAutonomy(agent.id, { autonomy: patch }),
      (r) => appliesSays('tools', working, r.appliesTo),
    );
    // Drop the optimistic copy either way — on success the daemon's own update
    // arrives through the store, and on failure `reported` is still the truth.
    if (!ok) setDraft(null);
  };

  /*
   * Modes are exclusive, so this sets rather than toggles. The patch carries only
   * `mode`: the route merges it over the stored autonomy
   * (`{ ...agent.autonomy, ...body.autonomy }`), so the tool lists and the budget cap
   * are preserved rather than blanked by omission.
   */
  const toggleGithub = async (): Promise<void> => {
    const allowGithub = autonomy.allowGithub !== true;
    setDraft({ ...autonomy, allowGithub });
    const ok = await policy.run(
      allowGithub ? 'Enabling GitHub' : 'Disabling GitHub',
      () => setAutonomy(agent.id, { autonomy: { allowGithub } }),
      allowGithub ? 'GitHub tools will be available on the next turn.' : 'GitHub access disabled.',
    );
    if (!ok) setDraft(null);
  };

  const toggleRelease = async (permission: ReleasePermission): Promise<void> => {
    const release = { ...autonomy.release };
    if (release[permission]) delete release[permission];
    else release[permission] = true;
    setDraft({ ...autonomy, release });
    const ok = await policy.run(`Changing ${RELEASE_PERMISSIONS[permission]}`,
      () => setAutonomy(agent.id, { autonomy: { release } }), 'Release permission saved.');
    if (!ok) setDraft(null);
  };

  const pickMode = async (mode: Autonomy['mode']) => {
    if (mode === autonomy.mode) return;
    setDraft({ ...autonomy, mode });
    const working = agent.status === 'working' || agent.status === 'blocked';
    const ok = await policy.run(
      `Switching to "${mode}"`,
      () => setAutonomy(agent.id, { autonomy: { mode } }),
      (r) => appliesSays('mode', working, r.appliesTo),
    );
    if (!ok) setDraft(null);
  };

  /** Same shape as pickMode: exclusive, patch-only, merged by the route. */
  const pickEffort = async (effort: EffortLevel) => {
    if (effort === (autonomy.effort ?? DEFAULT_EFFORT)) return;
    setDraft({ ...autonomy, effort });
    const working = agent.status === 'working';
    const ok = await policy.run(
      `Setting effort to "${effort}"`,
      () => setAutonomy(agent.id, { autonomy: { effort } }),
      (r) => appliesSays('effort', working, r.appliesTo),
    );
    if (!ok) setDraft(null);
  };

  /*
   * A live run picks the new model up for its next reply (`Query.setModel`); a stopped
   * agent from its next run. The daemon answers which, so the line says what happened
   * rather than what usually happens.
   */
  const pickModel = async (next: string) => {
    if (!next || next === model) return;
    setModelDraft(next);
    let said = '';
    const ok = await policy.run(
      `Switching to ${next}`,
      () => setModel(agent.id, { model: next }),
      (r) =>
        (said =
          r.appliesTo === 'now'
            ? `${r.model} — applies to the next reply.`
            : `${r.model} — takes effect on the next run.`),
    );
    if (!ok) {
      setModelDraft(null);
      return;
    }
    // A model that doesn't take the effort it has moves it to the nearest it does, and says so.
    const from = autonomy.effort ?? DEFAULT_EFFORT;
    const to = nearestEffort(from, effortsOn(next));
    if (!has.effort || to === from) return;
    setDraft({ ...autonomy, effort: to });
    const moved = await policy.run(
      `Setting effort to "${to}"`,
      () => setAutonomy(agent.id, { autonomy: { effort: to } }),
      `${said} ${effortMovedLine(next, from, to)}`,
    );
    if (!moved) setDraft(null);
  };

  /*
   * The cap, as a figure per day (Amendment 129) — what this agent may spend today, and every
   * day after, across every reply. The patch carries only `budgetUsd`; the route merges it
   * like `mode`.
   */
  const commitBudget = async (text: string) => {
    const parsed = parseBudget(text);
    if ('why' in parsed) {
      // The notice slot shows one message, and an older one outranks this — clear it,
      // or a typo gets no answer while "sonnet — takes effect…" sits there instead.
      policy.dismiss();
      setBudgetWhy(parsed.why);
      return;
    }
    setBudgetWhy(null);
    const cap = parsed.cap;
    if (cap === reported.budgetUsd) {
      setBudgetText(null);
      return;
    }
    setDraft({ ...autonomy, budgetUsd: cap });
    const ok = await policy.run(
      cap === null ? 'Removing the budget' : `Setting the budget to ${fmtMoney(cap)}`,
      () => setAutonomy(agent.id, { autonomy: { budgetUsd: cap } }),
      () => {
        // Against what it spent TODAY, which is what the budget counts (Amendment 129). Past
        // it is a warning and nothing more (Amendment 180), so it works on either way.
        if (cap !== null && todayUsd >= cap) {
          return `That is below the ${fmtMoney(todayUsd)} already spent today — a warning only; it keeps working.`;
        }
        return '';
      },
    );
    if (!ok) {
      setDraft(null);
      setBudgetText(null);
    }
  };

  /*
   * The same cap in tokens, for an engine that reports no dollars (Amendment 77). The
   * patch carries only `budgetTokens`; null takes the cap off.
   */
  const commitTokens = async (text: string) => {
    const parsed = parseTokens(text);
    if ('why' in parsed) {
      policy.dismiss();
      setBudgetWhy(parsed.why);
      return;
    }
    setBudgetWhy(null);
    const cap = parsed.cap;
    const was = reported.budgetTokens ?? null;
    if (cap === was) {
      setBudgetText(null);
      return;
    }
    const used = todayTokens;
    setDraft({ ...autonomy, budgetTokens: cap });
    const ok = await policy.run(
      cap === null ? 'Removing the budget' : `Setting the budget to ${tokenWords(cap)} tokens`,
      () => setAutonomy(agent.id, { autonomy: { budgetTokens: cap } }),
      () => {
        if (cap !== null && used >= cap) {
          return `That is below the ${tokenWords(used)} tokens already used today — a warning only; it keeps working.`;
        }
        return '';
      },
    );
    if (!ok) {
      setDraft(null);
      setBudgetText(null);
    }
  };

  const closed = agent.status === 'done' || agent.status === 'failed';
  // Its name, as the navigator and its tab show it (Amendment 232).
  const label = useAgentLabel(agent);
  const codexReadOnly = codex && autonomy.mode === 'plan';
  // Amendment 249: what "enable all" turns on here, and the release switch beside the Allow pills.
  const offered: GuardrailsOffered = {
    github: codex && caps.githubTools === true,
    network: codex && !codexReadOnly,
    release: (claude || codex) && !agent.parentId && autonomy.mode !== 'plan' && !isReadOnlyRole(agent.role),
  };
  const guardPills = codex ? [] : PILLS;
  const allGuardrails = everyGuardrailOn(autonomy, guardPills, offered);
  const enableAll = async (): Promise<void> => {
    const patch = enableAllPatch(autonomy, guardPills, offered);
    setDraft({ ...autonomy, ...patch });
    const ok = await policy.run('Enabling every guardrail', () => setAutonomy(agent.id, { autonomy: patch }),
      (r) => appliesSays('tools', agent.status === 'working', r.appliesTo));
    if (!ok) setDraft(null);
  };
  const toggleReleaseAutonomous = async (): Promise<void> => {
    const releaseAutonomous = autonomy.releaseAutonomous !== true;
    setDraft({ ...autonomy, releaseAutonomous });
    const ok = await policy.run(releaseAutonomous ? 'Letting its releases run unasked' : 'Asking before its releases again',
      () => setAutonomy(agent.id, { autonomy: { releaseAutonomous } }),
      releaseAutonomous ? 'Its release requests now run without your approval.' : 'Its release requests wait for your approval again.');
    if (!ok) setDraft(null);
  };
  const modes: ModeDef[] = codex
    ? CODEX_MODES.filter((m) => codexReadOnly ? m.id === 'plan' : m.id !== 'plan')
      .map(({ id, label, hint, warn }) => ({ id, label, says: warn ?? hint, ...(warn ? { danger: true } : {}) }))
    : MODES.filter((m) => offersMode(m.id, caps, autonomy.mode));
  const activeMode = codex && !codexReadOnly && autonomy.mode !== 'dontAsk' && autonomy.mode !== 'bypassPermissions' ? 'default' : autonomy.mode;
  const current = modes.find((m) => m.id === activeMode) ?? null;
  const notice: Notice | null =
    send.notice ?? policy.notice ?? (budgetWhy ? { tone: 'warn', text: budgetWhy } : null);

  // Folded or open, for every agent (Amendment 96). Folded keeps one line of what's set.
  const open = settingsShown(useSetting(SETTINGS_KEY));
  // What ⏎ does in the box (Amendment 203): sends unless you ticked ⏎ new line, on this agent
  // (Amendment 220); one you haven't ticked or unticked does what the one setting from before says.
  const enterSendsNow = agentEnterSends(parseEnterChoices(useSetting(ENTER_AGENTS_KEY)), agent.id, useSetting(ENTER_KEY));
  // The project's colour (Amendment 210), for the box's edge (Amendment 212).
  const boxColor = useProjectColor(agent.projectId);
  // Which project and agent the box writes to, across its top, tinted in that colour (Amendment 215).
  const project = useProjects().find((p) => p.id === agent.projectId);
  const job = useJobs(agent.projectId).find((j) => j.id === agent.jobId);
  const bar = replyBarWords(project?.name, agent.role, job?.name);
  // When-done steps need a folder of its own, a worktree, and Test a command to run (Amendment 219).
  const ownsFolder = job?.isolation === 'worktree';
  const noTestCommand = !project?.testCommand;
  const toggleSettings = (): void => writeSetting(SETTINGS_KEY, settingsToggled(readSetting(SETTINGS_KEY)));
  const effortLabel = EFFORTS.find((e) => e.id === (autonomy.effort ?? DEFAULT_EFFORT))?.label ?? null;
  // Past the budget it says so (Amendment 124), and nothing stops it (Amendment 180).
  const pastBudget = spend !== null && spend.state !== 'ok';
  const summary = settingsSummary({
    mode: current?.label ?? autonomy.mode,
    effort: has.effort ? effortLabel : null,
    model: shortModel(model),
    whenDone: stepsOn(whenDoneOf(autonomy)).map((st) => WHEN_DONE_LABELS[st]),
    budget:
      has.budget === 'tokens'
        ? tokensLine(
            tokenWords(todayTokens),
            autonomy.budgetTokens ? tokenWords(autonomy.budgetTokens) : null,
            pastBudget,
          )
        : dollarsLine(fmtMoney(todayUsd), autonomy.budgetUsd === null ? null : fmtMoney(autonomy.budgetUsd), pastBudget),
  });
  // The longer sentence, for the open composer: only a warning.
  const budgetSays =
    spend?.state === 'over'
      ? spend.unit === 'tokens'
        ? overSays(tokenWords(spend.spent), tokenWords(spend.cap), true)
        : overSays(fmtMoney(spend.spent), fmtMoney(spend.cap))
      : null;
  // The mode alone is the alarm now; the budget colours itself, green to red (Amendment 125).
  const summaryAlarm = current?.danger === true;

  return (
    <div className="ag-composer">
      <ScheduledList agentId={agent.id} />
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
          {/*
           * The fold (Amendment 110): a header like every other one that opens and closes,
           * the navigator's chevron and a name, rather than a button of its own. Folded,
           * the header carries the one line of what is set, so it is the summary you click.
           */}
          <button
            type="button"
            className={`ag-fold${open ? ' is-open' : ''}`}
            aria-expanded={open}
            onClick={toggleSettings}
            title={open ? 'Hide the guardrails, interaction, effort, model and budget' : 'Show the guardrails, interaction, effort, model and budget'}
          >
            <Chevron open={open} />
            <span className="ag-fold-lab">agent</span>
            {!open && spend && <BudgetMeter spend={spend} />}
            {!open && (
              <span className={`ag-summary${summaryAlarm ? ' is-alarm' : ''}`} data-tone={spend?.tone} title={summary}>
                {summary}
              </span>
            )}
          </button>
          {open && (
          <>
          {!codex && <span className="ui-lab">guardrails</span>}
          <button
            type="button"
            className="ag-pill ag-allon"
            disabled={policy.busy || allGuardrails}
            title={allGuardrails ? 'Every guardrail is on.' : `Turn every guardrail on at once: ${codex ? 'Allow GitHub and Allow network' : 'bash, write, web, MCP tools and git push'}${offered.release ? ', Allow Finalize, Allow Deploy and Allow Safe Cleanup, and Run releases autonomously' : ''}. The interaction mode and when done stay as they are.`}
            onClick={() => void enableAll()}
          >
            ✓ enable all
          </button>
          {codex && (
            <button
              type="button"
              className={`ag-pill${autonomy.allowGithub ? ' is-on' : ''}`}
              aria-pressed={autonomy.allowGithub === true}
              title={caps.githubTools ? 'Read from the project’s GitHub origin. Authorize commits, pushes and pull requests from a job worktree.' : 'GitHub tools require the updated Conductor daemon.'}
              onClick={() => void toggleGithub()}
              disabled={policy.busy || !caps.githubTools}
            >
              Allow GitHub
            </button>
          )}
          {(claude || codex) && (Object.keys(RELEASE_PERMISSIONS) as ReleasePermission[]).map((key) => (
            <button key={key} type="button" className={`ag-pill${autonomy.release?.[key] ? ' is-on' : ''}`}
              aria-pressed={autonomy.release?.[key] === true}
              disabled={policy.busy || Boolean(agent.parentId) || autonomy.mode === 'plan' || isReadOnlyRole(agent.role)}
              title="Requires one-shot consent for the exact release plan."
              onClick={() => void toggleRelease(key)}>{RELEASE_PERMISSIONS[key]}</button>
          ))}
          {(claude || codex) && (
            <button type="button" className={`ag-pill${autonomy.releaseAutonomous ? ' is-on' : ''}`}
              aria-pressed={autonomy.releaseAutonomous === true}
              disabled={policy.busy || (!offered.release && autonomy.releaseAutonomous !== true)}
              title={autonomy.releaseAutonomous
                ? 'On: a finalize, deploy or cleanup this agent asks for, within its Allow pills, runs with no approval in Needs You, as a /release you type does. Staged changes still ask.'
                : 'Let this agent run the releases its Allow pills permit without asking you first, as a /release you type does. Staged changes still ask.'}
              onClick={() => void toggleReleaseAutonomous()}>Run releases autonomously</button>
          )}
          {codex && !codexReadOnly && (
            <button
              type="button"
              className={`ag-pill${autonomy.allowNetwork ? ' is-on' : ''}`}
              aria-pressed={autonomy.allowNetwork === true}
              title="Allow this chat's shell commands to make outbound connections starting on the next turn."
              disabled={policy.busy}
              onClick={() => {
                const allowNetwork = autonomy.allowNetwork !== true;
                void policy.run(
                  allowNetwork ? 'Enabling shell network access' : 'Disabling shell network access',
                  () => setAutonomy(agent.id, { autonomy: { allowNetwork } }),
                  'Network setting applies on the next turn.',
                );
              }}
            >
              Allow network
            </button>
          )}
          {!codex && PILLS.map((p) => {
            const on = p.on(autonomy);
            /*
             * Amber marks the RESTRICTED state, not the pill being on. §5.1: --need
             * means "a human is required", and that is true when a guard is OFF —
             * shell off routes every command to your queue. Lighting the permissive
             * state amber would have inverted the only signal the product is built on.
             */
            return (
              <button
                key={p.id}
                type="button"
                className={`ag-pill${on ? ' is-on' : ''}${p.guard && !on ? ' is-guard' : ''}`}
                onClick={() => void togglePill(p)}
                disabled={policy.busy}
                title={p.hint}
              >
                {p.label}
              </button>
            );
          })}
          <span className="ui-lab">when done:</span>
          {WHEN_DONE_PILLS.map((p) => {
            const on = p.on(autonomy);
            // Shut only while off, so a step set before the folder or the command went can still be turned off.
            const why = !ownsFolder ? WHEN_DONE_NEEDS_WORKTREE : p.step === 'test' && noTestCommand ? NO_TEST_COMMAND_TITLE : null;
            return (
              <button
                key={p.id}
                type="button"
                className={`ag-pill is-step${on ? ' is-on' : ''}${why !== null && !on ? ' is-shut' : ''}`}
                onClick={() => void togglePill(p)}
                disabled={policy.busy || (why !== null && !on)}
                title={why ?? p.hint}
              >
                {p.label}
              </button>
            );
          })}
          </>
          )}

          <div className="ag-crow-r">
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

        <AgentCommands key={agent.id} agent={agent} />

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

        {open && (
        <>
        {/*
         * How this agent behaves. Exclusive, so it reads as a choice rather than as
         * three toggles whose combinations the user has to work out.
         */}
        <div className="ag-modes">
          <span className="ui-lab">interaction</span>
          {codexReadOnly && <span>{current?.label}</span>}
          {!codexReadOnly && modes.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`ag-mode${m.id === activeMode ? ' is-on' : ''}${
                m.danger ? ' is-danger' : ''
              }`}
              aria-pressed={m.id === activeMode}
              onClick={() => void pickMode(m.id)}
              disabled={policy.busy}
              title={m.says}
            >
              {m.label}
            </button>
          ))}
        </div>

        {/*
         * Effort, changeable after launch for the same reason mode is: it is a query()
         * option, so it applies from the agent's next run. Useful mid-job — start an
         * exploration on `low`, then raise it once the agent reaches the part that
         * actually needs thinking.
         */}
        {has.effort && (
        <div className="ag-modes">
          <span className="ui-lab">effort</span>
          {effortsOn(model).map((e) => (
            <button
              key={e.id}
              type="button"
              className={`ag-mode${e.id === (autonomy.effort ?? DEFAULT_EFFORT) ? ' is-on' : ''}`}
              aria-pressed={e.id === (autonomy.effort ?? DEFAULT_EFFORT)}
              onClick={() => void pickEffort(e.id)}
              disabled={policy.busy}
              title={e.hint}
            >
              {e.label}
            </button>
          ))}
        </div>
        )}

        {/*
         * Model and budget share a row: both are about what this agent costs.
         */}
        <div className="ag-modes">
          <span className="ui-lab">model</span>
          {claude ? (
            <ModelSelect
              catalog={models.catalog}
              value={model}
              onChange={(id) => void pickModel(id)}
              onRefresh={models.refresh}
              loading={models.loading}
              disabled={policy.busy}
              title={model}
            />
          ) : (
            (theirs.list?.models.length ?? 0) > 0 ? (
              <ProviderModelSelect
                models={theirs.list!.models}
                value={model}
                onChange={(id) => void pickModel(id)}
                onRefresh={theirs.refresh}
                loading={theirs.loading}
                disabled={policy.busy}
                title={model}
                ariaLabel={`Model on ${providerLabel(agent.provider)}`}
                className="ag-model-in"
              />
            ) : (
              <span className="ui-model">
                <input
                  className="ag-model-in"
                  value={modelText ?? model}
                  spellCheck={false}
                  disabled={policy.busy}
                  aria-label={`Model id on ${providerLabel(agent.provider)}`}
                  title={model}
                  onChange={(e) => setModelText(e.target.value)}
                  onBlur={() => {
                    if (modelText !== null) void pickModel(modelText.trim());
                    setModelText(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (modelText !== null) void pickModel(modelText.trim());
                      setModelText(null);
                    } else if (e.key === 'Escape') setModelText(null);
                  }}
                />
                <button
                  type="button"
                  className="ui-refresh"
                  onClick={theirs.refresh}
                  disabled={theirs.loading}
                  title={`Ask ${providerLabel(agent.provider)} again for what it lists`}
                  aria-label="Refresh the model list"
                >
                  {theirs.loading ? '…' : '↻'}
                </button>
              </span>
            )
          )}

          {has.budget === 'tokens' ? (
          <div className="ag-budget">
            <span className="ui-lab">budget</span>
            <label className="ag-budget-box" data-tone={spend?.tone}>
              <input
                className="ag-budget-in"
                inputMode="numeric"
                value={budgetText ?? (autonomy.budgetTokens ? tokenWords(autonomy.budgetTokens) : '')}
                placeholder="none"
                aria-label="Budget in tokens per day, input plus output, for this agent. It starts again at midnight. Empty for no cap."
                disabled={policy.busy}
                onChange={(e) => {
                  setBudgetText(e.target.value);
                  setBudgetWhy(null);
                }}
                onBlur={() => {
                  if (budgetText !== null) void commitTokens(budgetText);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (budgetText !== null) void commitTokens(budgetText);
                  } else if (e.key === 'Escape') {
                    setBudgetText(null);
                    setBudgetWhy(null);
                  }
                }}
              />
              tokens
            </label>
            {spend && <BudgetMeter spend={spend} />}
            <span className="ag-budget-spent" data-tone={spend?.tone} title="Used today, which the budget counts. It starts again at midnight.">
              {pair.today}
            </span>
            <span className="ag-budget-total" title="Used over its whole life: input plus output tokens. The budget does not count it.">
              · {pair.total}
            </span>
          </div>
          ) : (
          <div className="ag-budget">
            <span className="ui-lab">budget</span>
            <label className="ag-budget-box" data-tone={spend?.tone}>
              $
              <input
                className="ag-budget-in"
                inputMode="decimal"
                value={budgetText ?? capText(autonomy.budgetUsd)}
                placeholder="none"
                aria-label="Budget in dollars per day, for this agent. It starts again at midnight. Empty for no cap."
                disabled={policy.busy}
                onChange={(e) => {
                  setBudgetText(e.target.value);
                  setBudgetWhy(null);
                }}
                onBlur={() => {
                  if (budgetText !== null) void commitBudget(budgetText);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (budgetText !== null) void commitBudget(budgetText);
                  } else if (e.key === 'Escape') {
                    setBudgetText(null);
                    setBudgetWhy(null);
                  }
                }}
              />
            </label>
            {spend && <BudgetMeter spend={spend} />}
            <span
              className="ag-budget-spent"
              data-tone={spend?.tone}
              title="Spent today, which the budget counts. It starts again at midnight."
            >
              {pair.today}
            </span>
            <span className="ag-budget-total" title="Spent over its whole life. The budget does not count it.">
              · {pair.total}
            </span>
            {autonomy.budgetUsd !== null &&
              BUDGET_RAISES.map((n) => (
                <button
                  key={n}
                  type="button"
                  className="ag-mode"
                  disabled={policy.busy}
                  onClick={() => void commitBudget(String((autonomy.budgetUsd ?? 0) + n))}
                  title={`Raise the daily budget to ${fmtMoney((autonomy.budgetUsd ?? 0) + n)}`}
                >
                  +${n}
                </button>
              ))}
          </div>
          )}
        </div>
        </>
        )}

        {/*
         * The consequence, and when it starts. A working run takes a new mode and effort
         * live; its tools and budget are options of its start, so they wait for its next
         * run (Amendment 178).
         */}
        {current && (open || current.danger) && (
          <div className={`ag-modesays${current.danger ? ' is-danger' : ''}`}>
            {current.says}
            {agent.status === 'working' && (
              <span className="ag-modesays-when"> · {codex ? 'changes apply on the next turn' : WORKING_SAYS}</span>
            )}
          </div>
        )}

        {modelWarning && <div className="ag-modesays is-danger">{modelWarning}</div>}

        {open && budgetSays && (
          <div className="ag-modesays ag-budgetsays" data-tone={spend?.tone} role="status">
            {budgetSays}
          </div>
        )}

        {notice && (
          <div
            className={`ag-notice t-${notice.tone}`}
            onClick={() => {
              send.dismiss();
              policy.dismiss();
              setBudgetWhy(null);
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

/**
 * How full the agent's budget is, in the daily meter's colours (Amendment 125): green,
 * yellow from 75%, red from 95%. It stays full past the budget; the words say it is over.
 */
function BudgetMeter({ spend }: { spend: Budget }) {
  return (
    <span
      className="ag-meter"
      data-tone={spend.tone}
      aria-hidden="true"
      title={`${spend.pct}% of today's budget${spend.state === 'ok' ? '' : ' — over it'}`}
    >
      <i style={{ width: `${Math.round(spend.fraction * 100)}%` }} />
    </span>
  );
}
