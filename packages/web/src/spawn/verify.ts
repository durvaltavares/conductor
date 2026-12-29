import { developmentCodexModel, developmentOrdinaryHelpers, developmentPreset, parallelClaudeModel, preferredDevelopment, unavailableDevelopmentModels, type GuidedDevelopment } from './development.js';
/**
 * Track A verification — the Spawn screen's pure logic.
 *
 * TRACK A owns this file. It does not touch W0's web verify (src/lib/verify.ts).
 *
 *   pnpm --filter @conductor/web exec tsx src/spawn/verify.ts
 *
 * No daemon, no browser, no cost: everything asserted here is a pure function that
 * turns UI state into the `AgentSpec[]` and `Autonomy` the daemon is sent.
 *
 * WHY THIS SCRIPT EXISTS. These functions decide what an agent is allowed to do to
 * your files, and every one of their mistakes is silent. A preset whose plan
 * preview reads "writes nothing" and whose autonomy permits writing looks correct
 * on screen, launches without error, and is discovered when a file changes that
 * should not have. There is no test the SDK can run for us here — the wrong value
 * is a perfectly valid one.
 *
 * So the load-bearing assertions are the negative ones: for every reading role, in
 * every preset, under the most permissive pills a user can set, the write tools are
 * denied and nothing is auto-approved.
 */

import { MODEL_NICKNAMES, PIPELINE_HELPERS_MAX, closingHeadingsOf, helperModel, READ_ONLY_BASH, READ_ONLY_BASH_DENIED, pipelineHelperCap, readOnlyRefusal, showsOrchestrator, type Agent, type AgentSpec, type BranchInfo, type ModelCatalog } from '@conductor/shared';
import { addAgentProblems, addAgentSpec, addedAutonomy, budgetDefault, feedOptions, jobEngine, parseCap, rewirePreview, waitOptions, type AddDraft } from './stack.js';
import {
  DEFAULT_BUDGET_USD,
  DEFAULT_MODE,
  NO_TEST_COMMAND_TITLE,
  WHEN_DONE_HINTS,
  WHEN_DONE_NEEDS_WORKTREE,
  CODEX_MODES,
  WHEN_DONE_PILLS,
  withoutWhenDone,
  MODES,
  EFFORTS,
  PILLS,
  defaultPills,
  describeAutonomy,
  effortMovedLine,
  effortsFor,
  nearestEffort,
  toAutonomy,
  withEveryPill,
  type PillState,
} from './autonomy.js';
import { scopedRules, toolPolicy } from '../shell/autonomy.js';
import { BUILT_IN, LAUNCH_KEYS, launchDefaults, launchPatch } from './defaults.js';
import { BUILT_IN_PERSONAS, isEdited, newPersonaId, personaFor, personasFrom, resetPersona, withPersona, withoutPersona } from './personas.js';
import { stackSelection } from './SaveStack.js';
import { identifySetup, FIRST_ROLE, KNOWN_ROLES, addRow, customProblems, nextRole, orchestratorRow, parseSetups, personaPicks, removeRole, renameRole, renameSetup, roleFromName, rowPersona, setupOf, toPreset, withOrchestrator, withSetup, withoutSetup, type CustomRole, type SavedSetup } from './custom.js';
import { chain, moveRow, onDefault, recheckWaits, removeRow, rolesAbove, sameStack, toggleWait } from './order.js';
import { DEFAULT_METHOD, METHODS, STACKS_KEY, TRACK, branchOptions, branchProblem, isolationOf, launchBody, launchRequest, methodFrom, methodReady, pickedNote, presetLabel, stacksBodies, stacksBudgetLine, stacksFrom, stacksNotes, stacksPreview, stacksRefusal, type LaunchInput } from './launch.js';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { ALL_ON, CLAUDE, NONE, capabilitiesOf, type Capabilities } from '../lib/providers.js';
import { DEFAULT_BUDGET_TOKENS, autonomyOn, jobBudgetUsd, modeOn, specsOn } from './engine.js';
import { DEFAULT_SINGLE, SINGLE_ID, parseSingle, singleKey, singlePreset, singleProblems, singleSetting } from './single.js';
import {
  PRESETS,
  TIER_HINTS,
  isReadOnlyRole,
  presetById,
  startsWhen,
  commonPick,
  modelFor,
  personaOf,
  pickAll,
  pickFor,
  readsOnly,
  rowAutonomy,
  rowOverrides,
  toAgentSpecs,
  unresolvedRoles,
  orchestratedFor,
  type Preset,
} from './presets.js';
import {
  CODEX_PIPELINE_LEAD,
  CODEX_PIPELINE_WORKER,
  moveListedRole,
  ORCHESTRATED_ID,
  defaultListed,
  helperCapFor,
  helperChoices,
  helpersInAll,
  offeredRoles,
  orchestrates,
  sendBackWords,
  stackAgents,
  exactOf,
  unresolvedListed,
  withModel,
  withRole,
  withTier,
  withoutRole,
  type ListedRole,
} from './orchestrated.js';

let failures = 0;

function check(label: string, cond: boolean, detail = ''): void {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/** Every pill on. What a user who wants no interruptions would set. */
const PERMISSIVE: PillState = {
  acceptEdits: true,
  allowBash: true,
  allowPush: true,
  network: true,
  plan: false,
};

const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

console.log('\n1 · the presets are coherent');

check('there are presets', PRESETS.length > 0, `${PRESETS.length}`);
check(
  'ids are unique',
  new Set(PRESETS.map((p) => p.id)).size === PRESETS.length,
  PRESETS.map((p) => p.id).join(','),
);
for (const preset of PRESETS) {
  const roles = preset.roles.map((r) => r.role);
  check(
    `${preset.id}: roles are unique, so dependsOnRoles resolves to one agent each`,
    new Set(roles).size === roles.length,
    roles.join(','),
  );
  check(
    `${preset.id}: every dependency is a role in the same preset`,
    preset.roles.every((r) => (r.dependsOnRoles ?? []).every((d) => roles.includes(d))),
    JSON.stringify(preset.roles.map((r) => r.dependsOnRoles ?? [])),
  );
  check(
    `${preset.id}: at least one agent can start immediately — otherwise nothing ever runs`,
    preset.roles.some((r) => (r.dependsOnRoles ?? []).length === 0),
    JSON.stringify(preset.roles.map((r) => startsWhen(r))),
  );
  check(
    `${preset.id}: every role says what it is for`,
    preset.roles.every((r) => r.does.length > 0),
  );
}

console.log('\n2 · a reading role cannot be promoted into a writer');

/*
 * The check that matters. `acceptEdits: false` alone would pass a naive reading of
 * "read-only" while still letting the agent write the moment a human approved a
 * prompt — so the assertion is about `disallowedTools`, which is the only setting
 * that survives every permission mode.
 */
for (const preset of PRESETS) {
  const specs = toAgentSpecs(preset, PERMISSIVE, 5);
  for (const spec of specs) {
    if (!isReadOnlyRole(spec.role)) continue;
    check(
      `${preset.id}/${spec.role}: write tools denied outright, not merely unapproved`,
      WRITE_TOOLS.every((t) => spec.autonomy.disallowedTools.includes(t)),
      JSON.stringify(spec.autonomy.disallowedTools),
    );
    check(
      `${preset.id}/${spec.role}: not in acceptEdits mode even though the pill is on`,
      spec.autonomy.mode !== 'acceptEdits',
      spec.autonomy.mode,
    );
    check(
      `${preset.id}/${spec.role}: only read-only shell runs unasked, though "run shell unattended" is on (Amendment 148)`,
      !spec.autonomy.allowedTools.includes('Bash') &&
        READ_ONLY_BASH.every((t) => spec.autonomy.allowedTools.includes(t)) &&
        spec.autonomy.allowedTools.every((t) => !t.startsWith('Bash') || READ_ONLY_BASH.includes(t)) &&
        READ_ONLY_BASH_DENIED.every((t) => spec.autonomy.disallowedTools.includes(t)),
      JSON.stringify(spec.autonomy),
    );
    check(
      `${preset.id}/${spec.role}: can still read, or it cannot do its job`,
      ['Read', 'Glob', 'Grep'].every((t) => spec.autonomy.allowedTools.includes(t)),
      JSON.stringify(spec.autonomy.allowedTools),
    );
  }
}

const analysis = presetById('analysis');
check('the analysis preset exists', analysis.id === 'analysis', analysis.id);
check(
  'it is an analyst and then a scribe — the auditor has left it (Amendment 41), the documenter too (Amendment 84)',
  analysis.roles.map((r) => r.role).join(',') === 'analyst,scribe',
  analysis.roles.map((r) => r.role).join(','),
);
const [analystRole, documenterRole] = analysis.roles;
check(
  'the analyst still writes nothing — it starts now, and its report is what the documenter reads',
  isReadOnlyRole(analystRole!.role) && (analystRole!.dependsOnRoles ?? []).length === 0,
);
check(
  'the documenter waits for the analyst, so it is handed the report rather than racing it',
  (documenterRole!.dependsOnRoles ?? []).join() === 'analyst' &&
    startsWhen(documenterRole!) === 'after analyst',
  startsWhen(documenterRole!),
);
const [analystSpec, documenterSpec] = toAgentSpecs(analysis, PERMISSIVE, 5);
check(
  'and it can write — a documenter denied Write would produce a report about docs, not docs',
  !isReadOnlyRole(documenterRole!.role) &&
    documenterSpec!.autonomy.mode === 'acceptEdits' &&
    !documenterSpec!.autonomy.disallowedTools.includes('Write'),
  JSON.stringify(documenterSpec?.autonomy),
);
check(
  'while the analyst in the same job is still denied it',
  analystSpec!.autonomy.disallowedTools.includes('Write') && analystSpec!.autonomy.mode !== 'acceptEdits',
);
check(
  'the documenter\'s brief keeps it to docs — that limit is words, so the words must be there',
  /documentation only/i.test(documenterRole!.brief) && /no source/i.test(documenterRole!.brief),
  documenterRole!.brief,
);
check(
  'an auditor launched before the change is still read-only — its role is what it was promised',
  isReadOnlyRole('auditor'),
);

const fullRoles = presetById('full').roles;
check(
  'the full pipeline runs architect, developer, validator, reviewer, scribe — in that order',
  fullRoles.map((r) => r.role).join(',') === 'architect,developer,validator,reviewer,scribe',
  fullRoles.map((r) => r.role).join(','),
);
check(
  'only the architect starts at once; the developer waits for its plan',
  fullRoles.filter((r) => (r.dependsOnRoles ?? []).length === 0).map((r) => r.role).join() === 'architect' &&
    startsWhen(fullRoles[1]!) === 'after architect',
  fullRoles.map((r) => startsWhen(r)).join(' | '),
);
const analysisOnly = presetById('analysis-only');
check(
  'Analysis Only is the analyst, then the scribe — and the analyst stays read-only',
  analysisOnly.id === 'analysis-only' &&
    analysisOnly.label === 'Analysis Only' &&
    analysisOnly.roles.map((r) => r.role).join() === 'analyst,scribe' &&
    startsWhen(analysisOnly.roles[1]!) === 'after analyst' &&
    isReadOnlyRole('analyst') &&
    !isReadOnlyRole('scribe'),
);
check(
  'developer is a built-in persona, so the full pipeline’s developer row has one',
  BUILT_IN_PERSONAS.some((p) => p.id === 'developer') && KNOWN_ROLES.includes('developer'),
);

const builder = toAgentSpecs(presetById('full'), PERMISSIVE, 5).find((s) => s.role === 'developer');
check(
  'a writing role is left alone — the override is not a blanket ban',
  builder !== undefined &&
    builder.autonomy.mode === 'acceptEdits' &&
    !builder.autonomy.disallowedTools.includes('Write'),
  JSON.stringify(builder?.autonomy),
);

console.log('\n3 · the pills compose into what the screen claims');

const defaults = toAutonomy(defaultPills(), DEFAULT_BUDGET_USD);
check('defaults auto-accept edits', defaults.mode === 'acceptEdits', defaults.mode);
check(
  'defaults run shell unattended: Bash is allowed outright, so no command waits for you (Amendment 175)',
  defaults.allowedTools.includes('Bash') && toolPolicy(defaults, 'Bash') === 'allowed',
  JSON.stringify(defaults.allowedTools),
);
const shellAsks = toAutonomy({ ...defaultPills(), allowBash: false }, DEFAULT_BUDGET_USD);
check(
  'and with the pill off, bash goes to the attention queue by ABSENCE, never by allowing it',
  !shellAsks.allowedTools.includes('Bash') && !shellAsks.allowedTools.some((t) => t.startsWith('Bash')),
  JSON.stringify(shellAsks.allowedTools),
);
check(
  'never-push is a rule, not a bare tool name — it must not forbid git itself',
  defaults.disallowedTools.includes('Bash(git push:*)') &&
    !defaults.disallowedTools.includes('Bash'),
  JSON.stringify(defaults.disallowedTools),
);
check(
  'planning mode overrides auto-accept',
  toAutonomy({ ...defaultPills(), plan: true }, null).mode === 'plan',
);
check(
  'granting "run shell unattended" is the only thing that allows Bash',
  toAutonomy({ ...defaultPills(), allowBash: true }, null).allowedTools.includes('Bash'),
);
check(
  'and the pills are all in the same direction — on grants, never withholds',
  toAutonomy({ ...defaultPills(), allowBash: false }, null).allowedTools.includes('Bash') === false &&
    toAutonomy({ ...defaultPills(), allowPush: true }, null).disallowedTools.every(
      (t) => !t.includes('git push'),
    ),
  JSON.stringify(toAutonomy({ ...defaultPills(), allowPush: true }, null)),
);
check(
  'network off is a denial, not an omission — omission would let the SDK decide',
  toAutonomy(defaultPills(), null).disallowedTools.includes('WebFetch'),
);
check('the budget reaches the spec', defaults.budgetUsd === DEFAULT_BUDGET_USD, `${defaults.budgetUsd}`);
check(
  'and defaults to a lifetime $25 — $5 was a per-message figure',
  DEFAULT_BUDGET_USD === 25,
  `${DEFAULT_BUDGET_USD}`,
);
check(
  'an uncapped budget is null, not zero — zero would stop every agent instantly',
  toAutonomy(defaultPills(), null).budgetUsd === null,
);
check(
  'the summary names the mode a human would recognise',
  describeAutonomy(defaults).includes('edits files unattended'),
  describeAutonomy(defaults),
);
check(
  'every pill the UI renders is one toAutonomy actually reads',
  PILLS.every((p) => p.id in defaultPills()),
  PILLS.map((p) => p.id).join(','),
);

console.log('\n4 · effort');

check(
  'the default is the SDK default, named rather than left blank',
  toAutonomy(defaultPills(), null).effort === 'high',
  toAutonomy(defaultPills(), null).effort,
);
check(
  'a chosen level reaches the autonomy',
  toAutonomy(defaultPills(), null, 'max').effort === 'max',
);
check(
  'and every level the UI offers is one the SDK accepts',
  EFFORTS.every((e) => ['low', 'medium', 'high', 'xhigh', 'max'].includes(e.id)),
  EFFORTS.map((e) => e.id).join(','),
);
// Amendment 190: only the efforts the model's list names; all five where it names none.
const ids = (es: typeof EFFORTS) => es.map((e) => e.id).join(',');
check(
  "a model's list narrows the efforts offered, in the scale's order",
  ids(effortsFor(['high', 'low'])) === 'low,high' && effortsFor(['high']).every((e) => EFFORTS.includes(e)),
  ids(effortsFor(['high', 'low'])),
);
check(
  'a list that names none, or names none of ours, offers all five (Claude, OpenRouter, a typed id)',
  ids(effortsFor(undefined)) === ids(EFFORTS) && ids(effortsFor([])) === ids(EFFORTS) && ids(effortsFor(['turbo'])) === ids(EFFORTS),
);
check(
  'a choice the model takes stays; one it does not moves to the nearest, the lower of two as close',
  nearestEffort('high', effortsFor(['low', 'high'])) === 'high' &&
    nearestEffort('max', effortsFor(['low', 'medium', 'high'])) === 'high' &&
    nearestEffort('low', effortsFor(['xhigh', 'max'])) === 'xhigh' &&
    nearestEffort('medium', effortsFor(['low', 'high'])) === 'low' &&
    nearestEffort('xhigh', effortsFor(['high', 'max'])) === 'high',
);
check(
  'and it says so',
  effortMovedLine('gpt-5-mini', 'max', 'high') === "gpt-5-mini doesn't take effort max, so it is high.",
  effortMovedLine('gpt-5-mini', 'max', 'high'),
);
check(
  'it flows to every agent in a preset, not just the first',
  toAgentSpecs(presetById('analysis'), defaultPills(), null, 'low').every(
    (s) => s.autonomy.effort === 'low',
  ),
);
check(
  'the summary line mentions it, so the resolved panel cannot disagree with the pills',
  describeAutonomy(toAutonomy(defaultPills(), null, 'xhigh')).includes('xhigh'),
  describeAutonomy(toAutonomy(defaultPills(), null, 'xhigh')),
);

console.log('\n5 · the model: tiers resolved to exact ids (Amendment 40)');

/* What the gateway said on 29 Sep 2026: opus and sonnet served, haiku not. */
const TIERS: ModelCatalog['tiers'] = {
  opus: 'us.anthropic.claude-opus-5-5',
  sonnet: 'us.anthropic.claude-sonnet-5',
};

const perRole = toAgentSpecs(presetById('full'), defaultPills(), null, undefined, {}, TIERS);
check(
  'left alone, each role gets the exact id its tier means now — not the tier',
  perRole.find((s) => s.role === 'architect')?.model === 'us.anthropic.claude-opus-5-5' &&
    perRole.find((s) => s.role === 'developer')?.model === 'us.anthropic.claude-opus-5-5' &&
    perRole.find((s) => s.role === 'reviewer')?.model === 'us.anthropic.claude-sonnet-5' &&
    perRole.find((s) => s.role === 'scribe')?.model === 'us.anthropic.claude-sonnet-5',
  perRole.map((s) => `${s.role}=${s.model}`).join(' '),
);
check(
  'no spec Spawn sends names a nickname when every tier resolves',
  PRESETS.every((p) =>
    toAgentSpecs(p, defaultPills(), null, undefined, {}, TIERS).every(
      (s) => !(MODEL_NICKNAMES as readonly string[]).includes(s.model),
    ),
  ),
);

/*
 * Per-role picks (Amendment 41). The question that asked for them: "how do I assign
 * different models to different roles" — one override for every role could not.
 */
const full = presetById('full');
const reviewerRole = full.roles.find((r) => r.role === 'reviewer')!;
const builderRole = full.roles.find((r) => r.role === 'developer')!;
const scribeRole = full.roles.find((r) => r.role === 'scribe')!;
const GPT = 'openai.gpt-5.5';

const onePick = pickFor({}, reviewerRole, GPT, TIERS);
const picked = toAgentSpecs(full, defaultPills(), null, undefined, onePick, TIERS);
check(
  'a pick on one row changes that role and no other',
  picked.every((s, i) => s.model === (s.role === 'reviewer' ? GPT : perRole[i]!.model)),
  picked.map((s) => `${s.role}=${s.model}`).join(' '),
);
check(
  'two rows can be given two different models — the point of it',
  (() => {
    const two = pickFor(onePick, builderRole, TIERS.sonnet!, TIERS);
    const specs = toAgentSpecs(full, defaultPills(), null, undefined, two, TIERS);
    return (
      specs.find((s) => s.role === 'reviewer')?.model === GPT &&
      specs.find((s) => s.role === 'developer')?.model === TIERS.sonnet
    );
  })(),
);
check(
  'and a pick does not disturb anything else — roles, deps and autonomy survive',
  picked.length === perRole.length &&
    picked.every((s, i) => s.role === perRole[i]!.role && (s.dependsOnRoles ?? []).join() === (perRole[i]!.dependsOnRoles ?? []).join()) &&
    picked.find((s) => s.role === 'reviewer')?.autonomy.disallowedTools.includes('Write') === true,
);
check(
  'picking what a row\'s tier already means puts it back on its tier rather than storing a pick',
  pickFor(onePick, reviewerRole, TIERS.sonnet!, TIERS).reviewer === undefined &&
    pickFor({}, scribeRole, TIERS.sonnet!, TIERS).scribe === undefined,
);
check(
  'an empty choice on a row also puts it back on its tier',
  pickFor(onePick, reviewerRole, '', TIERS).reviewer === undefined,
);

const everyGpt = pickAll(full, GPT);
check(
  '"every role" sets every row, not just the first',
  toAgentSpecs(full, defaultPills(), null, undefined, everyGpt, TIERS).every((s) => s.model === GPT),
);
check(
  'and the top picker then says so',
  commonPick(full, everyGpt, TIERS) === GPT,
  String(commonPick(full, everyGpt, TIERS)),
);
check(
  'once one row differs, it says "per role" instead of claiming a model some rows are not on',
  commonPick(full, pickFor(everyGpt, scribeRole, TIERS.sonnet!, TIERS), TIERS) === null,
);
check(
  'with no picks it says "per role", even where every tier happens to mean the same id',
  commonPick(presetById('single'), {}, TIERS) === null &&
    commonPick(full, {}, { opus: GPT, sonnet: GPT }) === null,
);
check(
  '"per role" on the top picker clears every row',
  Object.keys(pickAll(full, '')).length === 0,
);
check(
  'every tier a preset names has a hint for the plan preview',
  PRESETS.every((p) => p.roles.every((r) => typeof TIER_HINTS[r.model] === 'string')),
  PRESETS.flatMap((p) => p.roles.map((r) => r.model)).join(','),
);

const roles = (xs: { role: string }[]): string => xs.map((r) => r.role).join(',');
check(
  'a preset whose tiers are all served has no row without a model',
  unresolvedRoles(full, TIERS, {}).length === 0,
  roles(unresolvedRoles(full, TIERS, {})),
);
check(
  'a tier the model API does not serve names the rows that need a pick — so Spawn can say which',
  roles(unresolvedRoles(full, { opus: TIERS.opus }, {})) === 'validator,reviewer,scribe',
  roles(unresolvedRoles(full, { opus: TIERS.opus }, {})),
);
check(
  'picking a model on one of those rows resolves that row only',
  roles(unresolvedRoles(full, { opus: TIERS.opus }, { validator: GPT })) === 'reviewer,scribe',
);
check(
  'with no catalog yet, every row is unresolved — launching then would send nicknames',
  unresolvedRoles(full, {}, {}).length === full.roles.length,
);
check(
  '"every role" resolves every row, whatever the catalog lacks',
  unresolvedRoles(full, {}, pickAll(full, GPT)).length === 0,
);
check(
  'modelFor is what the row shows and what is sent — the same answer',
  full.roles.every(
    (r, i) => modelFor(r, onePick, TIERS) === picked[i]!.model,
  ),
);

console.log('\n6 · reading a policy back — what the inspector shows');

/*
 * The bug this section exists for: `toolPolicy` matched `disallowedTools` with a prefix
 * test, so `Bash(git push:*)` — which the "never push" default always adds — made the
 * inspector report **bash: denied** for an agent that could run bash all day. A confident
 * one-word answer that was wrong, on the panel whose whole job is telling you what an
 * agent may do.
 *
 * `absent from allowedTools` means ASKS. Only a rule naming the tool itself means denied.
 */
const withDefaults = toAutonomy({ ...defaultPills(), allowBash: false }, null);
check(
  'bash ASKS with the shell pill off — a scoped git-push deny is not a bash deny',
  toolPolicy(withDefaults, 'Bash') === 'asks',
  `${toolPolicy(withDefaults, 'Bash')} · ${JSON.stringify(withDefaults.disallowedTools)}`,
);
check(
  'and the git-push rule is still reported, as the exception it is',
  scopedRules(withDefaults.disallowedTools, 'Bash').length === 1,
  JSON.stringify(scopedRules(withDefaults.disallowedTools, 'Bash')),
);
check(
  'granting shell makes it allowed',
  toolPolicy(toAutonomy({ ...defaultPills(), allowBash: true }, null), 'Bash') === 'allowed',
);
check(
  'and under the defaults bash is allowed while git push stays denied, the one scoped rule (Amendment 175)',
  toolPolicy(toAutonomy(defaultPills(), null), 'Bash') === 'allowed' &&
    JSON.stringify(scopedRules(toAutonomy(defaultPills(), null).disallowedTools, 'Bash')) === JSON.stringify(['Bash(git push:*)']),
  JSON.stringify(toAutonomy(defaultPills(), null)),
);
check(
  'a rule naming the whole tool IS denied',
  toolPolicy({ ...withDefaults, disallowedTools: ['Bash'] }, 'Bash') === 'denied',
);
check(
  'webfetch is denied outright when network is off — that one is a bare rule',
  toolPolicy(withDefaults, 'WebFetch') === 'denied',
  JSON.stringify(withDefaults.disallowedTools),
);
check(
  'write asks by default rather than reading as denied',
  toolPolicy(withDefaults, 'Write') === 'asks',
  toolPolicy(withDefaults, 'Write'),
);
check(
  'a read-only role reports write as denied, because that is a bare rule',
  toolPolicy(
    toAgentSpecs(presetById('analysis'), defaultPills(), null)[0]!.autonomy,
    'Write',
  ) === 'denied',
);
check(
  'and bypass does not override a bare deny — disallowedTools survives every mode',
  toolPolicy({ ...withDefaults, mode: 'bypassPermissions' }, 'WebFetch') === 'denied',
);

console.log("\n7 · Spawn starts from the Settings tab's launch defaults (Amendment 47)");
{
  const none = launchDefaults(() => null);
  check('with nothing set, the built-in defaults', JSON.stringify(none) === JSON.stringify(BUILT_IN), JSON.stringify(none));
  const kept: Record<string, string> = {
    [LAUNCH_KEYS.preset]: 'analysis',
    [LAUNCH_KEYS.isolation]: 'named',
    [LAUNCH_KEYS.pills]: JSON.stringify({ allowBash: true, nonsense: true, network: 'yes' }),
    [LAUNCH_KEYS.budget]: '',
    [LAUNCH_KEYS.effort]: 'low',
    [LAUNCH_KEYS.model]: ' us.anthropic.claude-sonnet-5 ',
  };
  const d = launchDefaults((k) => kept[k] ?? null);
  check('each one set is read', d.preset === 'analysis' && d.method === 'named' && d.effort === 'low' && d.budget === '' && d.model === 'us.anthropic.claude-sonnet-5', JSON.stringify(d));
  check('only real pills, only as booleans; the rest keep their default', d.pills['allowBash'] === true && !('nonsense' in d.pills) && d.pills['network'] === false && d.pills['acceptEdits'] === true, JSON.stringify(d.pills));
  const bad = launchDefaults((k) => ({ [LAUNCH_KEYS.preset]: 'gone', [LAUNCH_KEYS.isolation]: 'moon', [LAUNCH_KEYS.effort]: 'huge', [LAUNCH_KEYS.budget]: '-3', [LAUNCH_KEYS.pills]: '{nope' } as Record<string, string>)[k] ?? null);
  check('a value that is not one reads as the default, so Spawn always opens', JSON.stringify(bad) === JSON.stringify(BUILT_IN), JSON.stringify(bad));
  const patch = launchPatch({ ...BUILT_IN, effort: 'low' });
  check('saving writes only what differs, and clears the rest', patch[LAUNCH_KEYS.effort] === 'low' && patch[LAUNCH_KEYS.preset] === null && patch[LAUNCH_KEYS.pills] === null && patch[LAUNCH_KEYS.model] === null, JSON.stringify(patch));
  check('the built-in defaults write nothing at all', Object.values(launchPatch(BUILT_IN)).every((v) => v === null), JSON.stringify(launchPatch(BUILT_IN)));
  const round = launchDefaults((k) => launchPatch(d)[k] ?? null);
  check('and what it writes reads back the same', JSON.stringify(round) === JSON.stringify(d), JSON.stringify(round));
  const src = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('Spawn reads them when it opens', /useState\(\(\) => launchDefaults\(readSetting\)\)/.test(src) && /useState<Method>\(start\.method\)/.test(src));
}

console.log('\n8 · custom setups, built by hand and saved by name (Amendment 50)');
{
  const roles: CustomRole[] = [
    { role: 'builder-api', brief: 'Build the API.', dependsOnRoles: [] },
    { role: 'builder-ui', brief: 'Build the UI.\nMatch the mockup.', dependsOnRoles: [] },
    { role: 'reviewer', brief: '', dependsOnRoles: ['builder-api', 'builder-ui'] },
  ];
  check('a good setup has no problems', customProblems(roles).length === 0, customProblems(roles).join(' | '));
  check('an empty one needs an agent', customProblems([]).length === 1);
  check('a role twice is refused — the daemon resolves waits by role', customProblems([roles[0]!, roles[0]!]).some((p) => /twice/.test(p)));
  check('so is a role that is not a name', customProblems([{ ...FIRST_ROLE, role: 'Build It' }]).some((p) => /lowercase/.test(p)));
  check('and waiting for one that is not above it', customProblems([{ ...roles[2]! }, roles[0]!, roles[1]!]).some((p) => /isn't above it/.test(p)));
  check('a new row takes the first free known role', nextRole([FIRST_ROLE]) === 'validator');
  const renamed = renameRole(roles, 0, 'api');
  check('renaming a row renames what waits on it', renamed[0]?.role === 'api' && JSON.stringify(renamed[2]?.dependsOnRoles) === JSON.stringify(['api', 'builder-ui']));
  const removed = removeRole(roles, 1);
  check('removing a row removes the waits on it', removed.length === 2 && JSON.stringify(removed[1]?.dependsOnRoles) === JSON.stringify(['builder-api']));
  const p = toPreset('custom', 'mine', roles);
  check('as a preset: same roles, briefs and waits', p.roles.map((r) => r.role).join() === 'builder-api,builder-ui,reviewer' && p.roles[2]?.dependsOnRoles?.length === 2 && p.roles[0]?.brief === 'Build the API.');
  check("the plan preview's line is the brief's first line", p.roles[1]?.does === 'Build the UI.' && p.roles[2]?.does === 'does what the prompt says');
  const specs = toAgentSpecs(p, defaultPills(), 5, undefined, { reviewer: 'openai.gpt-5.5' }, { sonnet: 'us.anthropic.claude-sonnet-5' });
  check('each row gets its own model, the rest the default tier', specs.find((x) => x.role === 'reviewer')?.model === 'openai.gpt-5.5' && specs.find((x) => x.role === 'builder-ui')?.model === 'us.anthropic.claude-sonnet-5');
  check('a custom reviewer is still read-only — the promise is the role, not the preset', specs.find((x) => x.role === 'reviewer')?.autonomy.disallowedTools.includes('Write') === true);
  check('and waits for what it said', specs.find((x) => x.role === 'reviewer')?.dependsOnRoles?.join() === 'builder-api,builder-ui');

  const one = withSetup([], { name: 'api+ui', roles, models: { reviewer: 'openai.gpt-5.5' } });
  const back = parseSetups(one);
  check('a saved setup reads back whole, models and all', back.length === 1 && back[0]?.name === 'api+ui' && back[0]?.roles.length === 3 && back[0]?.models['reviewer'] === 'openai.gpt-5.5', one);
  const two = parseSetups(withSetup(back, { name: 'api+ui', roles: [FIRST_ROLE], models: {} }));
  check('saving the same name replaces it', two.length === 1 && two[0]?.roles.length === 1);
  const beside = parseSetups(withSetup(back, { name: 'docs', roles: [FIRST_ROLE], models: {} }));
  const renamedSetup = parseSetups(renameSetup(beside, 'api+ui', ' product '));
  check('renaming a saved stack preserves its place and contents', renamedSetup.map((s) => s.name).join() === 'product,docs' && renamedSetup[0]?.roles.length === 3 && renamedSetup[0]?.models['reviewer'] === 'openai.gpt-5.5');
  let renameProblem = '';
  try {
    renameSetup(beside, 'api+ui', 'docs');
  } catch (err) {
    renameProblem = (err as Error).message;
  }
  check('renaming over another saved stack is refused', /already exists/.test(renameProblem), renameProblem);
  renameProblem = '';
  try {
    renameSetup(beside, 'api+ui', '  ');
  } catch (err) {
    renameProblem = (err as Error).message;
  }
  check('a saved stack still needs a name', /needs a name/.test(renameProblem), renameProblem);
  renameProblem = '';
  try {
    renameSetup(beside, 'api+ui', 'x'.repeat(61));
  } catch (err) {
    renameProblem = (err as Error).message;
  }
  check('a saved stack name has the same 60-character ceiling', /at most 60/.test(renameProblem), renameProblem);
  check('forgetting the last one clears the setting', withoutSetup(two, 'api+ui') === null);
  check('anything malformed is left out, not fatal', parseSetups('{nope').length === 0 && parseSetups(JSON.stringify([{ name: 'bad', roles: [{ role: 'A B' }] }, { roles: [] }, { name: 'ok', roles: [{ role: 'builder' }] }])).map((x) => x.name).join() === 'ok');
  const src = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('Spawn launches it, and waits while it has a problem', /toPreset\(CUSTOM_ID/.test(src) && /!customBad/.test(src));
  check('a saved stack has a pencil and F2 rename, with Enter save and Escape cancel', /aria-label=\{`Rename saved stack \$\{s\.name\}`\}/.test(src) && /e\.key !== 'F2'/.test(src) && /<form[\s\S]*?onSubmit=/.test(src) && /e\.key !== 'Escape'/.test(src));
}

console.log('\n9 · several agents on one role (Amendment 51)');
{
  const specs = toAgentSpecs(presetById('full'), defaultPills(), 5, undefined, {}, {}, { developer: 3, validator: 0 });
  check('a role given helpers sends how many it may start', specs.find((x) => x.role === 'developer')?.helpers === 3);
  check('the rest send none, so an ordinary job is what it always was', specs.filter((x) => x.role !== 'developer').every((x) => !('helpers' in x)));
  const src = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('each plan row can put helpers on its role, and a preset change clears them', /setHelpers\(\(h\) => \(\{ \.\.\.h, \[r\.role\]/.test(src) && /setHelpers\(\{\}\)/.test(src));
}

console.log('\n10 · how the agents interact with you, chosen at launch (Amendment 65)');
{
  check('five modes, each a mode the SDK takes', MODES.map((m) => m.id).join() === 'default,acceptEdits,plan,auto,bypassPermissions');
  check('only bypass carries a warning, and it says nothing will ask you', MODES.filter((m) => m.warn).map((m) => m.id).join() === 'bypassPermissions' && /Nothing will ask you/.test(MODES.find((m) => m.warn)!.warn!));
  for (const m of MODES) {
    const specs = toAgentSpecs(presetById('full'), defaultPills(), 5, undefined, {}, {}, {}, m.id);
    const builder = specs.find((x) => x.role === 'developer')!;
    const reviewer = specs.find((x) => x.role === 'reviewer')!;
    check(`${m.label}: a writing role gets it`, builder.autonomy.mode === m.id, builder.autonomy.mode);
    check(`${m.label}: a reading role stays read-only — ${m.id === 'plan' ? 'it plans' : 'it asks'}`, reviewer.autonomy.mode === (m.id === 'plan' ? 'plan' : 'default') && reviewer.autonomy.disallowedTools.includes('Write'), reviewer.autonomy.mode);
  }
  const bypass = toAutonomy({ ...defaultPills(), allowPush: false, network: false }, null, undefined, 'bypassPermissions');
  check('the mode leaves the tool rules to the pills: no push, no network still denied under bypass', bypass.disallowedTools.includes('Bash(git push:*)') && bypass.disallowedTools.includes('WebFetch'));
  check('no mode given: worked out from the pills, as before', toAutonomy(defaultPills(), null).mode === 'acceptEdits' && toAutonomy({ ...defaultPills(), plan: true }, null).mode === 'plan');
  check('the default is what Spawn did before: edits accepted', BUILT_IN.mode === 'acceptEdits' && DEFAULT_MODE === 'acceptEdits');
  check('a saved default is read, and a bad one is the default', launchDefaults((k) => (k === LAUNCH_KEYS.mode ? 'auto' : null)).mode === 'auto' && launchDefaults((k) => (k === LAUNCH_KEYS.mode ? 'yolo' : null)).mode === 'acceptEdits');
  check('the summary says when nothing will ask, shell included', describeAutonomy(bypass).startsWith('⚠ asks you nothing · runs shell unattended'), describeAutonomy(bypass));
  const src = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('Spawn sends the mode, and the plan button and edits pill are gone', /toAgentSpecs\(preset, launchPills, budgetPerAgent, effort, picks, tiers, helpers, launchMode(, personas(, listed(, inAll)?)?)?\)/.test(src) && !/plan first, don't write code/.test(src) && !PILLS.some((p) => p.id === 'acceptEdits'));
}

console.log('\n11 · MCP tools, and what a reading role never gets (Amendment 67)');
{
  check('allow MCP tools puts every MCP tool in allowedTools', toAutonomy({ ...defaultPills(), mcp: true }, null).allowedTools.includes('mcp__*'));
  check('and off, none', !toAutonomy(defaultPills(), null).allowedTools.includes('mcp__*'));
  const specs = toAgentSpecs(presetById('full'), { ...defaultPills(), mcp: true, allowBash: true }, null);
  check('a writing role gets them', specs.find((x) => x.role === 'developer')!.autonomy.allowedTools.includes('mcp__*'));
  check('a reading role never does — MCP tools can change things — nor unattended shell', ['mcp__*', 'Bash'].every((t) => !specs.find((x) => x.role === 'reviewer')!.autonomy.allowedTools.includes(t)));
  check('it is a pill, off by default', PILLS.some((p) => p.id === 'mcp') && defaultPills()['mcp'] === false);
}

console.log('\n12 · personas: what a role is, editable (Amendment 68, the shared contract)');
{
  const none = personasFrom(null);
  check('with nothing saved, the built-ins, in order', none.map((p) => p.id).join() === BUILT_IN_PERSONAS.map((p) => p.id).join() && none.every((p) => p.builtIn));
  check('the reading roles are reading personas', ['reviewer', 'debugger', 'analyst'].every((id) => personaFor(none, id)?.tools.write === false));
  const edited = { ...personaFor(none, 'developer')!, systemPrompt: 'Prefer pure functions.', skills: ['tdd'] };
  let raw = withPersona(null, edited);
  check('saving a built-in keeps only what changed', JSON.stringify(JSON.parse(raw).edits.developer) === JSON.stringify({ systemPrompt: 'Prefer pure functions.', skills: ['tdd'] }), raw);
  const after = personasFrom(raw);
  check('and reads back changed, still built-in', personaFor(after, 'developer')?.systemPrompt === 'Prefer pure functions.' && personaFor(after, 'developer')?.builtIn === true && isEdited(personaFor(after, 'developer')!));
  raw = resetPersona(raw, 'developer');
  check('reset puts it back as it shipped', !isEdited(personaFor(personasFrom(raw), 'developer')!));
  const mine = { ...personaFor(none, 'developer')!, id: newPersonaId(none), name: 'migrator', builtIn: false };
  raw = withPersona(raw, mine);
  check('your own is kept whole, after the built-ins', personasFrom(raw).at(-1)?.name === 'migrator' && personasFrom(raw).at(-1)?.builtIn === false && mine.id === 'persona-1');
  check('yours can be deleted; a built-in cannot', !personasFrom(withoutPersona(raw, 'persona-1')).some((p) => p.id === 'persona-1') && personasFrom(withoutPersona(raw, 'developer')).some((p) => p.id === 'developer'));
  check('a broken setting is the built-ins', personasFrom('{nope').length === BUILT_IN_PERSONAS.length);
  check('a stored field of the wrong type is dropped', personaFor(personasFrom(JSON.stringify({ edits: { developer: { brief: 3, skills: ['a', 4] } } })), 'developer')?.skills.join() === 'a');
  check('one of yours cannot take a built-in id', personasFrom(JSON.stringify({ own: [{ id: 'developer', name: 'x' }] })).filter((p) => p.id === 'developer').length === 1);
}

console.log('\n13 · presets and Custom rows take their personas (Amendment 68)');
{
  const tiersNow = { opus: 'us.anthropic.claude-opus-5', sonnet: 'us.anthropic.claude-sonnet-5' };
  for (const p of PRESETS) {
    const plain = toAgentSpecs(p, PERMISSIVE, 5, 'high', {}, tiersNow, {}, 'auto');
    const undef = toAgentSpecs(p, PERMISSIVE, 5, 'high', {}, tiersNow, {}, 'auto', undefined);
    check(`${p.id}: without personas, the specs are what they were`, JSON.stringify(plain) === JSON.stringify(undef) && plain.every((x) => !('persona' in x) && !('systemPrompt' in x) && !('skills' in x)));
  }

  const raw = withPersona(null, { ...personaFor(BUILT_IN_PERSONAS, 'developer')!, ...{ systemPrompt: 'Prefer pure functions.', skills: ['tdd'], tools: { mcp: true }, model: 'haiku', brief: 'A persona brief.' } });
  const personas = personasFrom(raw);
  const full = presetById('full');
  const specs = toAgentSpecs(full, defaultPills(), 5, undefined, {}, tiersNow, {}, undefined, personas);
  const developer = specs.find((x) => x.role === 'developer')!;
  check('a preset role carries its persona: id, system prompt, skills', developer.persona === 'developer' && developer.systemPrompt === 'Prefer pure functions.' && developer.skills?.join() === 'tdd', JSON.stringify(developer));
  check("the persona's tool rules don't go over the pills: MCP stays off, as clicked (Amendment 147)", !developer.autonomy.allowedTools.includes('mcp__*') && !defaultPills()['mcp']);
  check("and the preset keeps its own brief and tier, not the persona's", developer.brief === full.roles.find((r) => r.role === 'developer')!.brief && developer.model === tiersNow.opus);
  // Every built-in has a system prompt since Amendment 126, so "nothing to append" is a validator edited down to none.
  const quietSpecs = toAgentSpecs(full, defaultPills(), 5, undefined, {}, tiersNow, {}, undefined, personasFrom(withPersona(raw, { ...personaFor(personas, 'validator')!, systemPrompt: '' })));
  check('a persona with nothing to append sends no system prompt or skills', quietSpecs.find((x) => x.role === 'validator')?.persona === 'validator' && !('systemPrompt' in quietSpecs.find((x) => x.role === 'validator')!) && !('skills' in quietSpecs.find((x) => x.role === 'validator')!));
  const reviewer = specs.find((x) => x.role === 'reviewer')!;
  check("a reading role's persona can't give it MCP or shell", !reviewer.autonomy.allowedTools.includes('mcp__*') && !reviewer.autonomy.allowedTools.includes('Bash') && reviewer.autonomy.disallowedTools.includes('Write'));
  const writer = personasFrom(withPersona(null, { ...personaFor(BUILT_IN_PERSONAS, 'reviewer')!, tools: { write: true, bash: true } }));
  check('nor make a reading role write', toAgentSpecs(presetById('review'), PERMISSIVE, 5, undefined, {}, {}, {}, undefined, writer)[0]!.autonomy.disallowedTools.includes('Write'));

  const reading = personasFrom(withPersona(raw, { ...personaFor(personas, 'scribe')!, tools: { write: false } }));
  const ro = toAgentSpecs(full, PERMISSIVE, 5, undefined, {}, tiersNow, {}, 'acceptEdits', reading).find((x) => x.role === 'scribe')!;
  check('a persona with write off makes its role read-only: write tools denied', WRITE_TOOLS.every((t) => ro.autonomy.disallowedTools.includes(t)), JSON.stringify(ro.autonomy));
  check('nothing auto-accepted, no unattended shell, no MCP', ro.autonomy.mode !== 'acceptEdits' && !ro.autonomy.allowedTools.includes('Bash') && !ro.autonomy.allowedTools.includes('mcp__*'), JSON.stringify(ro.autonomy));
  check('and the plan preview says read-only', readsOnly(full.roles.find((r) => r.role === 'scribe')!, reading) && !readsOnly(full.roles.find((r) => r.role === 'scribe')!, personas));

  const exact = personasFrom(withPersona(raw, { ...personaFor(personas, 'validator')!, model: 'openai.gpt-5.5' }));
  const rows: CustomRole[] = [
    { role: 'developer-api', brief: '', dependsOnRoles: [], persona: 'developer' },
    { role: 'developer-ui', brief: 'Only the UI.', dependsOnRoles: [], persona: 'developer' },
    { role: 'checker', brief: '', dependsOnRoles: ['developer-api'], persona: 'validator' },
    { role: 'plain', brief: '', dependsOnRoles: [] },
  ];
  const cp = toPreset('custom', 'custom', rows, exact);
  check("a Custom row with a persona takes its brief when its own is empty", cp.roles[0]!.brief === 'A persona brief.');
  check('and its own when typed', cp.roles[1]!.brief === 'Only the UI.');
  check('toPreset carries the persona', cp.roles[0]!.persona === 'developer' && cp.roles[2]!.persona === 'validator' && cp.roles[3]!.persona === '');
  check("a persona's tier is the row's tier; no persona, or an exact id, is sonnet", cp.roles[0]!.model === 'haiku' && cp.roles[2]!.model === 'sonnet' && cp.roles[3]!.model === 'sonnet');
  check('personaPicks gives the exact ids only', JSON.stringify(personaPicks(rows, exact)) === JSON.stringify({ checker: 'openai.gpt-5.5' }));
  const cs = toAgentSpecs(cp, defaultPills(), 5, undefined, { ...personaPicks(rows, exact), 'developer-ui': 'x.model' }, tiersNow, {}, undefined, exact);
  check("two rows share a persona; each sends it, and the row's own pick wins", cs[0]!.persona === 'developer' && cs[1]!.persona === 'developer' && cs[1]!.model === 'x.model' && cs[2]!.model === 'openai.gpt-5.5' && cs[0]!.systemPrompt === 'Prefer pure functions.');
  check('without the persona, toPreset is what it was', JSON.stringify(toPreset('custom', 'c', rows.map(({ persona: _p, ...r }) => r))) === JSON.stringify(toPreset('custom', 'c', rows.map(({ persona: _p, ...r }) => r), exact)));
  check('a deleted persona is no persona', toPreset('custom', 'c', [{ role: 'x', brief: '', dependsOnRoles: [], persona: 'persona-9' }], exact).roles[0]!.brief === '' && toAgentSpecs(toPreset('custom', 'c', [{ role: 'x', brief: '', dependsOnRoles: [], persona: 'persona-9' }], exact), defaultPills(), 5, undefined, {}, {}, {}, undefined, exact)[0]!.persona === undefined);

  const back = parseSetups(withSetup([], { name: 'pair', roles: rows, models: {} }));
  check('a saved setup keeps each persona by id', back[0]?.roles.map((r) => r.persona ?? '-').join() === 'developer,developer,validator,-', JSON.stringify(back));
  check('a persona name becomes a role name', roleFromName('Migrator Pro') === 'migrator-pro' && roleFromName('developer') === 'developer' && /^[a-z]/.test(roleFromName('2 fast')));
  const src = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('Spawn reads the personas setting and hands it on', /personasFrom\(personasRaw\)/.test(src) && /useSetting\(PERSONAS_KEY\)/.test(src) && /mode, personas(, listed)?\)/.test(src) && /personas=\{personas\}/.test(src) && /personaPicks\(custom, personas\)/.test(src));
}

{
  // A row named like a persona runs as it, says so, and "no persona" really is none.
  const ps = personasFrom(withPersona(null, { ...personaFor(personasFrom(null), 'developer')!, systemPrompt: 'Prefer pure functions.' }));
  const plain = { role: 'developer', brief: '', dependsOnRoles: [] };
  check('a row called developer, nothing picked, runs as developer — and the picker says so', rowPersona(plain, ps)?.id === 'developer');
  const preset = toPreset('custom', 'x', [plain, { ...plain, role: 'developer-2', persona: '' }], ps);
  check('its spec carries what the picker shows', toAgentSpecs(preset, defaultPills(), null, undefined, {}, {}, {}, undefined, ps)[0]?.systemPrompt === 'Prefer pure functions.');
  const none = toPreset('custom', 'x', [{ ...plain, persona: '' }], ps);
  check('"no persona" on a row called developer is none: no system prompt, and the picker shows none', toAgentSpecs(none, defaultPills(), null, undefined, {}, {}, {}, undefined, ps)[0]?.systemPrompt === undefined && rowPersona({ ...plain, persona: '' }, ps) === undefined);
  check('and a saved setup keeps that choice', parseSetups(withSetup([], { name: 's', roles: [{ ...plain, persona: '' }], models: {} }))[0]?.roles[0]?.persona === '');
}

console.log('\n14 · an architect among the built-ins (Amendment 70)');
{
  const arch = personaFor(personasFrom(null), 'architect');
  check('there is a built-in architect, first in the list', arch?.builtIn === true && personasFrom(null)[0]?.id === 'architect');
  check('on the strongest model, with a system prompt and a plan-shaped brief', arch?.model === 'opus' && /software architect/.test(arch.systemPrompt) && /ADR in docs\/adr\//.test(arch.brief) && /Change no source code/.test(arch.brief));
  check('it may read, run shell and write its ADR, and never pushes', JSON.stringify(arch?.tools) === JSON.stringify({ bash: true, write: true, network: true, push: false }));
  const specs = toAgentSpecs(toPreset('custom', 'x', [{ role: 'architect', brief: '', dependsOnRoles: [] }, { role: 'developer', brief: '', dependsOnRoles: ['architect'] }], personasFrom(null)), defaultPills(), 5, undefined, {}, {}, {}, undefined, personasFrom(null));
  const a = specs[0]!;
  check("a Custom architect row launches with its system prompt and the launch's pills (Amendment 147)", a.persona === 'architect' && /software architect/.test(a.systemPrompt ?? '') && JSON.stringify(a.autonomy) === JSON.stringify(toAutonomy(defaultPills(), 5)), JSON.stringify(a.autonomy));
  check('and is offered as a role, after the ones new rows have always taken', KNOWN_ROLES.includes('architect') && nextRole([FIRST_ROLE]) === 'validator');
}

console.log('\n15 · an engine other than Claude (Amendment 80)');
{
  const tiersNow = { opus: 'us.anthropic.claude-opus-5', sonnet: 'us.anthropic.claude-sonnet-5', haiku: 'us.anthropic.claude-haiku-5' };
  const preset = presetById('full');
  const base = toAgentSpecs(preset, PERMISSIVE, 25, 'high', {}, tiersNow, { developer: 2 }, 'plan');
  const before = JSON.stringify(base);

  // What Copilot and OpenRouter can do, as the daemon will say (findings, Amendment 75).
  const copilotCaps: Capabilities = { defer: false, resume: true, costUsd: false, effort: true, planMode: false, helperTools: true };
  const claude = specsOn(base, { provider: CLAUDE, caps: ALL_ON, model: 'ignored', budgetTokens: 123 });
  check('a Claude launch is the very same specs: no provider, its own models, its dollars', claude === base && JSON.stringify(claude) === before && !before.includes('"provider"') && !before.includes('budgetTokens'));
  check("and the job's dollar cap is what it always was", jobBudgetUsd(25, 3, ALL_ON) === 75 && jobBudgetUsd(null, 3, ALL_ON) === null);
  const a = toAutonomy(PERMISSIVE, 25, 'high', 'plan');
  check('a Claude autonomy is handed back as it is', autonomyOn(a, { provider: CLAUDE, caps: ALL_ON, model: '', budgetTokens: 5 }) === a);

  const or = specsOn(base, { provider: 'openrouter', caps: copilotCaps, model: 'anthropic/claude-sonnet-4.5', budgetTokens: 500_000 });
  check('another engine: every spec names it, and runs on the one id picked', or.every((x) => x.provider === 'openrouter' && x.model === 'anthropic/claude-sonnet-4.5'), JSON.stringify(or.map((x) => [x.provider, x.model])));
  check('no dollars there: budgetUsd null and the cap in tokens', or.every((x) => x.autonomy.budgetUsd === null && x.autonomy.budgetTokens === 500_000), JSON.stringify(or.map((x) => x.autonomy)));
  check("and no dollar cap on the job, which the daemon would refuse", jobBudgetUsd(25, 3, copilotCaps) === null);
  check('plan mode, which it lacks, is sent as "ask me"', or.every((x) => x.autonomy.mode === 'default') && modeOn('plan', copilotCaps) === 'default' && modeOn('acceptEdits', copilotCaps) === 'acceptEdits' && modeOn('plan', ALL_ON) === 'plan');
  check('effort and helpers, which it has, are kept', or.every((x) => x.autonomy.effort === 'high') && or.find((x) => x.role === 'developer')?.helpers === 2);
  check('the tool rules are untouched — the deny list still holds there', or.every((x, i) => JSON.stringify(x.autonomy.disallowedTools) === JSON.stringify(base[i]!.autonomy.disallowedTools) && JSON.stringify(x.autonomy.allowedTools) === JSON.stringify(base[i]!.autonomy.allowedTools)));
  check('and the Claude specs it came from are unchanged', JSON.stringify(base) === before);

  const codex = specsOn(base, { provider: 'codex', caps: { ...copilotCaps, planMode: true, helperTools: false }, model: 'gpt-test', budgetTokens: 80_000 });
  const codexLaunch = { provider: 'codex', caps: { ...copilotCaps, planMode: true }, model: 'gpt-6.2-sol', budgetTokens: 80_000 };
  const agents = specsOn(base, {
    ...codexLaunch,
    roleModels: { architect: 'gpt-6.2-astra' },
    modelCatalog: [{ id: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra', efforts: ['medium'] }],
  });
  const request = launchRequest({
    projectId: 'p1', title: '', prompt: 'Implement the change', waitForInstructions: false,
    method: 'worktree', branch: '', preset: 'full', agents, budgetUsd: null,
  }, 1);
  check('the Full build request sends Astra for architect and Sol for the other Codex roles',
    request.path === '/api/jobs' && request.body.agents.length === 5 &&
    request.body.agents.every((s) => s.provider === 'codex' && s.model === (s.role === 'architect' ? 'gpt-6.2-astra' : 'gpt-6.2-sol')) &&
    request.body.agents.map((s) => `${s.role}:${s.dependsOnRoles?.join()}`).join('|') ===
      'architect:|developer:architect|validator:developer|reviewer:architect,developer,validator|scribe:architect,reviewer');
  check('the Codex override uses the nearest effort its model supports', agents[0]?.autonomy.effort === 'medium' && agents[1]?.autonomy.effort === 'high');

  const roles = [{ role: 'architect', brief: '', dependsOnRoles: [] }, { ...FIRST_ROLE, dependsOnRoles: ['architect'] }];
  const old = parseSetups(withSetup([], setupOf('old', roles, { architect: tiersNow.opus }, [])))[0]!;
  const saved = parseSetups(withSetup([], setupOf('saved', roles, old.models, [], { architect: 'gpt-6.2-astra' })))[0]!;
  const launchSaved = (setup: SavedSetup) => specsOn(
    toAgentSpecs(toPreset('custom', setup.name, setup.roles), PERMISSIVE, null, undefined, setup.models),
    { ...codexLaunch, roleModels: setup.codexModels ?? {} },
  );
  check('an old setup inherits the Codex default without using its Claude picks', launchSaved(old).every((s) => s.model === 'gpt-6.2-sol'));
  check('a saved Codex override survives reload and leaves the other row on the default',
    launchSaved(saved).map((s) => s.model).join() === 'gpt-6.2-astra,gpt-6.2-sol');
  check('Codex maps the plan preset to its read-only sandbox and uses subscription tokens', codex.every((s) => s.provider === 'codex' && s.autonomy.mode === 'plan' && s.autonomy.budgetTokens === 80_000 && s.autonomy.budgetUsd === null));
  check('Codex leaves out generated Conductor tool rules and helper tools', codex.every((s) => !s.autonomy.allowedTools.length && !s.autonomy.disallowedTools.length && !s.helpers));

  // Amendment 228: a ChatGPT orchestrator starts helpers, on a second ChatGPT model if you choose one.
  const codexCaps = { ...copilotCaps, planMode: true, helperTools: true };
  const orchestrating = specsOn(base, { provider: 'codex', caps: codexCaps, model: 'gpt-big', budgetTokens: 80_000, helperModel: 'gpt-small' });
  const lead = orchestrating.find((x) => x.role === 'developer');
  check('Codex keeps an orchestrator\'s helpers now that it can start them', lead?.helpers === 2, JSON.stringify(lead));
  check('and sends the helpers\' model only to an agent that has helpers', lead?.helperModel === 'gpt-small' && orchestrating.filter((x) => !x.helpers).every((x) => !('helperModel' in x)), JSON.stringify(orchestrating.map((x) => [x.role, x.helpers, x.helperModel])));
  check('the same model as the orchestrator, or none chosen, sends none', specsOn(base, { provider: 'codex', caps: codexCaps, model: 'gpt-big', budgetTokens: 1, helperModel: 'gpt-big' }).every((x) => !('helperModel' in x)) && specsOn(base, { provider: 'codex', caps: codexCaps, model: 'gpt-big', budgetTokens: 1 }).every((x) => !('helperModel' in x)));
  const named = specsOn(
    base.map((x) => x.helpers ? { ...x, helperRoles: [{ id: 'developer', model: 'claude-model', autonomy: x.autonomy }] } : x),
    { provider: 'codex', caps: codexCaps, model: 'gpt-big', budgetTokens: 1, helperModel: 'gpt-mini' },
  ).find((x) => x.helpers);
  check('a named Codex helper uses the worker default instead of the generic helper model',
    named?.helperRoles?.[0]?.model === CODEX_PIPELINE_WORKER && named.helperModel === undefined);
  check('Spawn offers the helpers\' model on Codex once a row has helpers', /codex && Object\.values\(helpers\)\.some\(\(n\) => n > 0\)/.test(readFileSync(new URL('./route.tsx', import.meta.url), 'utf8')) && /same as the lead/.test(readFileSync(new URL('./route.tsx', import.meta.url), 'utf8')));

  const unattended = specsOn(
    base.map((s) => ({ ...s, autonomy: { ...s.autonomy, mode: 'dontAsk' } })),
    { provider: 'codex', caps: { ...copilotCaps, planMode: true, helperTools: false }, model: 'gpt-test', budgetTokens: null },
  );
  check('Codex sends unattended mode for writers and keeps reading roles read-only',
    unattended.some((s) => s.role === 'developer' && s.autonomy.mode === 'dontAsk') &&
      unattended.every((s) => !isReadOnlyRole(s.role) || s.autonomy.mode === 'plan'));

  const github = specsOn(base, { provider: 'codex', caps: { ...copilotCaps, planMode: true }, model: 'gpt-test', budgetTokens: null, allowGithub: true });
  check('GitHub is opt-in on Codex launch specs', github.every((s) => s.autonomy.allowGithub === true) &&
    codex.every((s) => s.autonomy.allowGithub === undefined) && or.every((s) => s.autonomy.allowGithub === undefined));

  const bare = specsOn(base, { provider: 'copilot', caps: NONE, model: 'gpt-5', budgetTokens: null });
  check('an engine that can do nothing: no effort, no helpers, no cap at all when none is typed', bare.every((x) => !('effort' in x.autonomy) && !('helpers' in x) && !('budgetTokens' in x.autonomy) && x.autonomy.budgetUsd === null), JSON.stringify(bare[0]));
  check('an engine the daemon hasn\'t described is trusted with nothing; Claude with everything', capabilitiesOf('copilot', null) === NONE && capabilitiesOf('copilot', []) === NONE && capabilitiesOf(CLAUDE, null) === ALL_ON && capabilitiesOf('copilot', [{ id: 'copilot', unavailable: null, capabilities: copilotCaps }]) === copilotCaps);
  check('the default token cap is a cap, and says so', DEFAULT_BUDGET_TOKENS > 0 && describeAutonomy(or[0]!.autonomy).includes('budget 500k tokens a day') && !describeAutonomy(base[0]!.autonomy).includes('tokens'));

  const src = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('Spawn sends the specs through specsOn, and the job cap through jobBudgetUsd',
    /specsOn\(\s*toAgentSpecs\(preset, launchPills, budgetPerAgent, effort, picks, tiers, helpers, launchMode, personas, listed, inAll\)[\s\S]*?\.map\(/.test(src) &&
    /roleModels: guided \? undefined : codexModels/.test(src) && /const jobBudget = jobBudgetUsd\(budgetPerAgent, specs\.length, caps\);/.test(src) && /budgetUsd: jobBudget,/.test(src));
  check('the engine defaults to Claude, and one that can\'t launch is off with its reason shown', /useState\(CLAUDE\)/.test(src) && /disabled=\{id !== CLAUDE && why !== null\}/.test(src) && /\{providerLabel\(p\.id\)\}: \{p\.unavailable\}/.test(src));
  check("the model picker follows the engine: Claude's catalog, else the engine's visible list or an id when it cannot list", /\{claude \? \(\s*<div className="sp-efforts">\s*<span className="ui-lab">model<\/span>\s*<ModelSelect/.test(src) && /useProviderModels\(claude \? null : provider\)/.test(src) && /<ProviderModelSelect/.test(src) && /theirs\.list\?\.note/.test(src));
  check('the budget field is dollars or tokens, by costUsd, its hint saying it warns and never stops (Amendment 180)', !/ceilingWords/.test(src) && /has\.budget === 'usd' \? \(\s*<span\s+className="sp-pill"\s+aria-pressed=\{budgetPerAgent !== null\}\s+title=\{`[^`]*per day[^`]*never stops it[^`]*`\}\s*>\s*⏱ budget per agent per day \$/.test(src) && /value=\{budgetTok\}/.test(src));
  check(
    "Spawn offers the chosen model's efforts, and moves a choice it doesn't take, saying so (Amendment 190)",
    /engineCatalog\?\.find\(\(model\) => model\.id === id\)\?\.efforts/.test(src) &&
      /if \(!guided\) return claude \? effortsFor\(undefined\) : effortsOf\(resolvedEngineModel\)/.test(src) &&
      /\{offered\.map\(\(e\) => \(/.test(src) && !/\{EFFORTS\.map\(/.test(src) &&
      /const to = nearestEffort\(effort, offered\);\s*if \(to === effort\) return;\s*setEffort\(to\);\s*setEffortMoved\(/.test(src) &&
      /effortMoved\.model === resolvedEngineModel && \(\s*<div className="sp-cf-note">\{effortMoved\.line\}<\/div>/.test(src),
  );
  check('effort, helpers and plan mode show only where the engine has them', /\{has\.effort && \(\s*<div className="sp-efforts">\s*<span className="ui-lab">effort/.test(src) && /\{has\.helpers && !guided && !r\.orchestrates && r\.role !== listsUnder && \(\s*<select/.test(src) && /codex \? CODEX_MODES : MODES\.filter\(\(m\) => offersMode\(m\.id, caps\)\)/.test(src));
}

console.log('\n16 · fewer built-in personas, and the full pipeline reads the plan (Amendment 84)');
{
  const full = presetById('full');
  const row = (role: string) => full.roles.find((r) => r.role === role)!;
  check('the full pipeline: architect, developer, validator, reviewer, scribe', full.roles.map((r) => r.role).join() === 'architect,developer,validator,reviewer,scribe');
  check('its developer and architect run on opus, the validator, reviewer and scribe on sonnet (Amendment 148)', row('developer').model === 'opus' && row('architect').model === 'opus' && row('validator').model === 'sonnet' && row('reviewer').model === 'sonnet' && row('scribe').model === 'sonnet');
  check('the validator tests what was built, against the plan', row('validator').does === 'tests what was built' && /architect's plan/.test(row('validator').brief) && /what the developer built/.test(row('validator').brief) && (row('validator').dependsOnRoles ?? []).join() === 'developer');
  check("the reviewer waits for the architect too, and reviews against its plan", (row('reviewer').dependsOnRoles ?? []).join() === 'architect,developer,validator' && /architect's plan/.test(row('reviewer').brief));
  check('the scribe waits for the architect and the reviewer', (row('scribe').dependsOnRoles ?? []).join() === 'architect,reviewer' && startsWhen(row('scribe')) === 'after architect and reviewer');
  check('bug fix and one agent run a developer, on their own tier and brief', presetById('bugfix').roles[1]?.role === 'developer' && presetById('bugfix').roles[1]?.model === 'opus' && presetById('single').roles[0]?.model === 'opus' && /regression test/.test(presetById('bugfix').roles[1]!.brief) && presetById('single').roles[0]?.role === 'developer' && presetById('single').roles[0]?.brief === '');
  check('analysis keeps its id, label and brief; its writer is a scribe', presetById('analysis').label === 'analysis' && presetById('analysis').roles[1]?.role === 'scribe' && /Change documentation only/.test(presetById('analysis').roles[1]!.brief));
  check('no preset names a removed role', PRESETS.every((p) => p.roles.every((r) => !['builder', 'documenter', 'uiux'].includes(r.role))));

  const ids = BUILT_IN_PERSONAS.map((p) => p.id);
  check('builder, documenter and uiux are no longer built-ins, nor offered as roles', ['builder', 'documenter', 'uiux'].every((id) => !ids.includes(id) && !KNOWN_ROLES.includes(id)));
  check("Custom's first row is a developer", FIRST_ROLE.role === 'developer');
  const dev = personaFor(BUILT_IN_PERSONAS, 'developer')!;
  check('the developer persona is on opus; the validator persona tests what was built', dev.model === 'opus' && personaFor(BUILT_IN_PERSONAS, 'validator')?.description === 'Proves the change works: writes the missing tests, runs them all, reports what fails.');

  const old = JSON.stringify({ edits: { builder: { systemPrompt: 'Old builder.' }, documenter: { brief: 'Old docs.', name: 'documenter' }, uiux: { brief: 'Old ui.' } } });
  const moved = personasFrom(old);
  check('an edit to the builder is now the developer\'s', personaFor(moved, 'developer')?.systemPrompt === 'Old builder.' && isEdited(personaFor(moved, 'developer')!));
  check("an edit to the documenter is now the scribe's, under the scribe's name", personaFor(moved, 'scribe')?.brief === 'Old docs.' && personaFor(moved, 'scribe')?.name === 'scribe');
  check('an edit to uiux is dropped, and no removed persona comes back', moved.length === BUILT_IN_PERSONAS.length && !moved.some((p) => ['builder', 'documenter', 'uiux'].includes(p.id)));
  const both = personasFrom(JSON.stringify({ edits: { builder: { systemPrompt: 'Old builder.' }, developer: { systemPrompt: 'Mine.' } } }));
  check('an edit already under the new id wins', personaFor(both, 'developer')?.systemPrompt === 'Mine.');
  const saved = JSON.parse(withPersona(old, { ...personaFor(moved, 'reviewer')!, brief: 'Changed.' })) as { edits: Record<string, unknown> };
  check('the next save writes the setting without the removed ids', Object.keys(saved.edits).sort().join() === 'developer,reviewer,scribe', JSON.stringify(saved));

  const setup = parseSetups(JSON.stringify([{ name: 'old', roles: [
    { role: 'builder', brief: '', dependsOnRoles: [] },
    { role: 'docs', brief: '', dependsOnRoles: ['builder'], persona: 'documenter' },
    { role: 'ui', brief: '', dependsOnRoles: [], persona: 'uiux' },
    { role: 'plain', brief: '', dependsOnRoles: [], persona: '' },
  ], models: { builder: 'x.model' } }]))[0]!;
  check('a saved setup: a builder row runs as developer, keeping its name and what waits on it', setup.roles[0]?.role === 'builder' && setup.roles[0]?.persona === 'developer' && setup.roles[1]?.dependsOnRoles.join() === 'builder' && setup.models['builder'] === 'x.model');
  check('a documenter pick is now scribe; a uiux pick runs with no persona; none stays none', setup.roles[1]?.persona === 'scribe' && rowPersona(setup.roles[2]!, personasFrom(null)) === undefined && setup.roles[3]?.persona === '');
}

console.log('\n17 · one more agent in a running job, and removing one from its stack (Amendments 88, 89)');
{
  const ag = (id: string, role: string, o: Partial<Agent> = {}): Agent => ({
    id, jobId: 'j', projectId: 'p', role, model: 'us.anthropic.claude-opus-5-5', sdkSessionId: null, status: 'queued', blockMode: null,
    costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], startedAt: null, endedAt: null,
    autonomy: { mode: 'acceptEdits', allowedTools: ['Read', 'Glob', 'Grep'], disallowedTools: ['WebFetch', 'WebSearch', 'Bash(git push:*)'], budgetUsd: 25, effort: 'high' },
    ...o,
  });
  const reads: Agent['autonomy'] = { mode: 'default', allowedTools: ['Read', 'Glob', 'Grep'], disallowedTools: ['WebFetch', 'WebSearch', ...WRITE_TOOLS], budgetUsd: 10 };
  const arch = ag('a', 'architect', { status: 'done', sdkSessionId: 's1' });
  const dev = ag('d', 'developer', { status: 'working', sdkSessionId: 's2', dependsOn: ['a'] });
  const val = ag('v', 'validator', { dependsOn: ['d'] });
  const rev = ag('r', 'reviewer', { dependsOn: ['d', 'v'], autonomy: reads });
  const scr = ag('s', 'scribe', { dependsOn: ['r'] });
  const job = [arch, dev, val, rev, scr];

  check('removing the reviewer: the scribe waits for what it waited for', rewirePreview(job, 'r') === 'scribe will wait for developer and validator instead.', rewirePreview(job, 'r'));
  check('removing the developer moves two, and one of them can start', rewirePreview(job, 'd') === 'validator will start: architect is done. reviewer will wait for architect and validator instead.', rewirePreview(job, 'd'));
  check('an agent nobody waits for moves nobody', rewirePreview(job, 's') === '');
  check(
    'one paused because this one was stopped will start; one paused by you stays paused',
    rewirePreview([ag('x', 'architect', { status: 'stopped' }), ag('y', 'developer', { status: 'paused', dependsOn: ['x'] })], 'x') === 'developer will start, waiting for no one.' &&
      rewirePreview([ag('x', 'architect', { status: 'done' }), ag('y', 'developer', { status: 'paused', dependsOn: ['x'] })], 'x') === 'developer stays paused, and will wait for no one.',
  );

  check('it can wait for any agent here but a stopped one or a helper', waitOptions([...job, ag('h', 'developer-helper-1', { parentId: 'd' }), ag('z', 'tester', { status: 'stopped' })]).map((a) => a.role).join() === 'architect,developer,validator,reviewer,scribe');
  check('and feed only the ones that have not started', feedOptions(job).map((a) => a.role).join() === 'validator,reviewer,scribe');
  check("the job's engine is its agents'", jobEngine(job) === CLAUDE && jobEngine([ag('o', 'developer', { provider: 'openrouter' })]) === 'openrouter');

  const draft = (o: Partial<AddDraft> = {}): AddDraft => ({ role: 'tester', brief: '', dependsOnRoles: ['developer'], feeds: ['scribe'], model: 'us.anthropic.claude-sonnet-5-5', budget: '5', ...o });
  check('a sound draft has no problems', addAgentProblems(draft(), job, true).length === 0, addAgentProblems(draft(), job, true).join(' | '));
  const said = (o: Partial<AddDraft>, usd = true): string => addAgentProblems(draft(o), job, usd).join(' | ');
  check('a role already in the job is a problem', /scribe is already in this job/.test(said({ role: 'scribe', feeds: [] })));
  check('so is a role that is not a role', /lowercase letters/.test(said({ role: 'Tester!' })));
  check('so is feeding one that has started', /developer has already started/.test(said({ dependsOnRoles: [], feeds: ['developer'] })));
  check('so is a loop', /a loop nothing could start/.test(said({ dependsOnRoles: ['scribe'], feeds: ['validator'] })), said({ dependsOnRoles: ['scribe'], feeds: ['validator'] }));
  check('so is waiting for a stopped one', /won't finish/.test(addAgentProblems(draft({ dependsOnRoles: ['tester0'] }), [...job, ag('t0', 'tester0', { status: 'stopped' })], true).join()));
  check('and a missing model or cap: every agent has one of its own', /Pick a model/.test(said({ model: '' })) && /budget in dollars/.test(said({ budget: '' })) && /budget in tokens/.test(said({ budget: '' }, false)));
  check('a token cap reads as typed', parseCap('500k', false) && 'tokens' in parseCap('500k', false) && (parseCap('500k', false) as { tokens: number }).tokens === 500_000);

  const spec = addAgentSpec(draft({ brief: '  Test the change.  ' }), job, undefined, true);
  check(
    'the request: role, model, brief, waits and feeds, the job’s permissions and its own cap',
    spec.role === 'tester' && spec.model === 'us.anthropic.claude-sonnet-5-5' && spec.brief === 'Test the change.' && spec.dependsOnRoles?.join() === 'developer' &&
      spec.feeds?.join() === 'scribe' && spec.autonomy.mode === 'acceptEdits' && spec.autonomy.budgetUsd === 5 && spec.provider === undefined,
    JSON.stringify(spec),
  );
  const reviewer = addAgentSpec(draft({ role: 'auditor', feeds: [] }), job, undefined, true);
  check(
    'a reading role is pinned read-only, as Spawn pins one, and the daemon would take it',
    reviewer.autonomy.mode === 'default' && WRITE_TOOLS.every((t) => reviewer.autonomy.disallowedTools.includes(t)) && readOnlyRefusal('auditor', reviewer.autonomy) === null,
    JSON.stringify(reviewer.autonomy),
  );
  const writerFromReaders = addedAutonomy([rev], 'developer', undefined, { usd: 3 });
  check('a writer added to a job of readers gets Spawn’s defaults, not a reader’s pin', writerFromReaders.mode === 'acceptEdits' && !writerFromReaders.disallowedTools.includes('Edit'), JSON.stringify(writerFromReaders));
  const qa = personaFor(BUILT_IN_PERSONAS, 'reviewer')!;
  const viaPersona = addAgentSpec(draft({ role: 'checker', feeds: [] }), job, { ...qa, tools: { ...qa.tools, write: false } }, true);
  check('a reading persona pins it too, and its prompt and id go with it', WRITE_TOOLS.every((t) => viaPersona.autonomy.disallowedTools.includes(t)) && viaPersona.persona === 'reviewer' && viaPersona.brief === qa.brief.trim());
  const onRouter = [ag('o', 'developer', { provider: 'openrouter', autonomy: { ...dev.autonomy, budgetUsd: null, budgetTokens: 2_000_000 } })];
  const routed = addAgentSpec(draft({ dependsOnRoles: ['developer'], feeds: [], model: 'openai/gpt-5', budget: '1M' }), onRouter, undefined, false);
  check('on another engine: its provider, and a cap in tokens, never dollars', routed.provider === 'openrouter' && routed.autonomy.budgetTokens === 1_000_000 && routed.autonomy.budgetUsd === null, JSON.stringify(routed.autonomy));
  check('its cap field starts at a sibling’s', budgetDefault(job, 'tester', true) === '25' && budgetDefault(onRouter, 'tester', false) === '2000000');
  check('the shared list says which roles read, for Spawn and the daemon alike', isReadOnlyRole('reviewer') && !isReadOnlyRole('scribe'));
}

console.log('\n18 · move rows in Spawn to set who each agent waits for (Amendment 99)');
{
  type Row = { role: string; dependsOnRoles?: string[] };
  const show = (rows: readonly Row[]): string => rows.map((r) => `${r.role}[${(r.dependsOnRoles ?? []).join('+')}]`).join(' ');
  const rows = (...specs: string[]): Row[] =>
    specs.map((x) => {
      const [role, deps = ''] = x.split(':');
      return { role: role!, dependsOnRoles: deps ? deps.split('+') : [] };
    });
  const full = presetById('full');
  const before = JSON.stringify(PRESETS);
  const fullShown = 'architect[] developer[architect] validator[developer] reviewer[architect+developer+validator] scribe[architect+reviewer]';

  check('the full pipeline, as shipped, reads as expected', show(full.roles) === fullShown, show(full.roles));
  check('by default every row waits for the one directly above it, and the first for none', show(chain(full.roles)) === 'architect[] developer[architect] validator[developer] reviewer[validator] scribe[reviewer]', show(chain(full.roles)));
  check(
    'the architect, developer and validator are on that default; the reviewer and the scribe, waiting on several, are not',
    [0, 1, 2].every((i) => onDefault(full.roles, i)) && !onDefault(full.roles, 3) && !onDefault(full.roles, 4),
  );
  check('a row may wait only for the rows above it', rolesAbove(full.roles, 3).join() === 'architect,developer,validator' && rolesAbove(full.roles, 0).length === 0);

  // Moving a row.
  const down = moveRow(full.roles, 3, 4);
  check(
    "moved within bounds, the reviewer keeps all three ticks; the scribe loses the one that now points below it",
    show(down) === 'architect[] developer[architect] validator[developer] scribe[architect] reviewer[architect+developer+validator]',
    show(down),
  );
  const up = moveRow(full.roles, 3, 1);
  check(
    'moved up to the second place, the reviewer keeps the tick still above it and drops the two now below; the rows it passed follow the chain',
    show(up) === 'architect[] reviewer[architect] developer[reviewer] validator[developer] scribe[architect+reviewer]',
    show(up),
  );
  const top = moveRow(full.roles, 3, 0);
  check(
    'moved to the top, every tick of the reviewer points below it and goes; the architect then waits for it',
    show(top) === 'reviewer[] architect[reviewer] developer[architect] validator[developer] scribe[architect+reviewer]',
    show(top),
  );
  const swap = moveRow(full.roles, 0, 1);
  check(
    'the architect moved below the developer: the developer starts, the architect waits for it, the validator waits for the row above it now',
    show(swap) === 'developer[] architect[developer] validator[architect] reviewer[architect+developer+validator] scribe[architect+reviewer]',
    show(swap),
  );
  check('moving a row away and back puts the preset as it was', sameStack(moveRow(swap, 1, 0), full.roles), show(moveRow(swap, 1, 0)));
  check("but a tick that was dropped isn't remembered: the scribe's wait for the reviewer stays gone", !sameStack(moveRow(down, 4, 3), full.roles) && show(moveRow(down, 4, 3)).endsWith('scribe[architect]'), show(moveRow(down, 4, 3)));
  check('the bug fix: the developer moved above the debugger starts, and the debugger waits for it', show(moveRow(presetById('bugfix').roles, 1, 0)) === 'developer[] debugger[developer]', show(moveRow(presetById('bugfix').roles, 1, 0)));

  const loose = rows('a', 'b:a', 'c:b', 'x:b');
  check('a row that waits on its own pick, not the one above, keeps it', !onDefault(loose, 3));
  check('left with nothing above that it waited for, it waits for the one directly above it', show(moveRow(loose, 3, 1)) === 'a[] x[a] b[x] c[b]', show(moveRow(loose, 3, 1)));
  check('a row set to wait for no one stays parallel when others move', show(moveRow(rows('a', 'b', 'c:b'), 2, 0)) === 'c[] a[c] b[]', show(moveRow(rows('a', 'b', 'c:b'), 2, 0)));
  check('no move, or one out of range, changes nothing', show(moveRow(full.roles, 2, 2)) === fullShown && show(moveRow(full.roles, 0, 9)) === fullShown && show(moveRow(full.roles, -1, 1)) === fullShown);
  check('recheckWaits drops a tick at a row below, at itself or at no row', show(recheckWaits(rows('a:b', 'b:b+a+zzz', 'c:b'))) === 'a[] b[a] c[b]', show(recheckWaits(rows('a:b', 'b:b+a+zzz', 'c:b'))));

  // Ticking.
  check('ticking a row above adds a wait, kept in the stack order, not the click order', show(toggleWait(rows('a', 'b:a', 'c'), 2, 'b')) === 'a[] b[a] c[b]' && show(toggleWait(toggleWait(rows('a', 'b', 'c'), 2, 'b'), 2, 'a')) === 'a[] b[] c[a+b]');
  check('unticking removes one', show(toggleWait(full.roles, 3, 'architect')) === show(full.roles).replace('reviewer[architect+developer+validator]', 'reviewer[developer+validator]'));
  check("a row below, or the row itself, can't be ticked", show(toggleWait(full.roles, 1, 'validator')) === fullShown && show(toggleWait(full.roles, 1, 'developer')) === fullShown);

  // Whichever way a row is moved, what comes out is a launch the daemon takes (Amendment 98).
  let broke = '';
  const everyMove: Array<{ id: string; roles: Row[] }> = [
    ...PRESETS.map((p) => ({ id: p.id, roles: p.roles as Row[] })),
    { id: 'loose', roles: loose },
  ];
  for (const { id, roles } of everyMove) {
    for (let from = 0; from < roles.length; from += 1) {
      for (let to = 0; to < roles.length; to += 1) {
        const moved = moveRow(roles, from, to);
        const named = moved.map((r) => r.role).sort().join();
        if (named !== roles.map((r) => r.role).sort().join()) broke ||= `${id} ${from}→${to}: roles changed`;
        moved.forEach((r, i) => {
          const above = moved.slice(0, i).map((x) => x.role);
          if ((r.dependsOnRoles ?? []).some((d) => !above.includes(d))) broke ||= `${id} ${from}→${to}: ${r.role} waits for one not above it`;
          const was = roles.find((x) => x.role === r.role)?.dependsOnRoles ?? [];
          if (i > 0 && was.length > 0 && (r.dependsOnRoles ?? []).length === 0) broke ||= `${id} ${from}→${to}: ${r.role} was waiting and now waits for no one`;
        });
      }
    }
  }
  check('after any move of any preset, every row waits only for rows above it, none is lost, and none that waited is left waiting for no one', broke === '', broke);

  // For this launch only.
  const arranged = { ...full, roles: swap as typeof full.roles };
  const specs = toAgentSpecs(arranged, defaultPills(), 5, undefined, {}, { opus: 'o', sonnet: 's', haiku: 'h' });
  check(
    'the launch is sent in the new order with the new waits',
    specs.map((a) => a.role).join() === 'developer,architect,validator,reviewer,scribe' &&
      specs[0]!.dependsOnRoles?.join() === '' && specs[1]!.dependsOnRoles?.join() === 'developer' && specs[2]!.dependsOnRoles?.join() === 'architect',
    JSON.stringify(specs.map((a) => [a.role, a.dependsOnRoles])),
  );
  check('and every agent of it waits only for one listed before it, as the daemon requires', specs.every((a, i) => (a.dependsOnRoles ?? []).every((d) => specs.slice(0, i).some((x) => x.role === d))));
  check('the preset itself is untouched: same order, same waits, same object', JSON.stringify(PRESETS) === before && presetById('full') === full && show(full.roles) === fullShown);
  check('and so is a row object a move passed', moveRow(full.roles, 0, 1)[0] !== full.roles[0] && full.roles[1]!.dependsOnRoles?.join() === 'architect');
  check('a launch with the preset unmoved is what it always was', toAgentSpecs(full, defaultPills(), 5, undefined, {}, { opus: 'o', sonnet: 's', haiku: 'h' }).map((a) => `${a.role}:${a.dependsOnRoles?.join('+')}`).join() === 'architect:,developer:architect,validator:developer,reviewer:architect+developer+validator,scribe:architect+reviewer');

  // A Custom setup moves the same way, and a new row waits for the one above it.
  const setup: CustomRole[] = [
    { role: 'architect', brief: '', dependsOnRoles: [] },
    { role: 'developer', brief: '', dependsOnRoles: ['architect'] },
    { role: 'validator', brief: '', dependsOnRoles: ['developer'] },
  ];
  check('a new Custom row waits for the row above it; the first waits for none', addRow(setup).at(-1)?.dependsOnRoles.join() === 'validator' && addRow([FIRST_ROLE])[1]?.dependsOnRoles.join() === 'developer' && addRow([]).at(-1)?.dependsOnRoles.length === 0);
  let bad = '';
  for (let from = 0; from < setup.length; from += 1) {
    for (let to = 0; to < setup.length; to += 1) {
      const problems = customProblems(moveRow(setup, from, to));
      if (problems.length > 0) bad ||= `${from}→${to}: ${problems.join(' ')}`;
    }
  }
  check('a Custom setup moved any way still has no problems, and the persona and brief go with each row', bad === '' && moveRow([{ ...setup[0]!, brief: 'Plan it.', persona: 'architect' }, setup[1]!], 0, 1)[1]?.brief === 'Plan it.' && moveRow([{ ...setup[0]!, persona: 'architect' }, setup[1]!], 0, 1)[1]?.persona === 'architect', bad);
  check('its preview keeps the moved order', toPreset('custom', 'c', moveRow(setup, 2, 0)).roles.map((r) => r.role).join() === 'validator,architect,developer');

  // The screen: the pieces are wired, and nothing is stored.
  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  const custom = readFileSync(new URL('./CustomSetup.tsx', import.meta.url), 'utf8');
  const grip = readFileSync(new URL('./reorder.tsx', import.meta.url), 'utf8');
  const roleRow = readFileSync(new URL('./RoleRow.tsx', import.meta.url), 'utf8');
  check(
    "a change to a preset's rows is held in the screen's state only: it isn't written to a setting, and it doesn't make the preset Custom",
    /const arrange = \(roles: PresetRole\[\]\): void =>\s*setArranged\(sameStack\(roles, base\.roles\) \? null : \{ presetId, roles \}\);/.test(route) &&
      !/writeSetting\([^)]*arranged/.test(route) && !/setCustom\([^)]*arranged/.test(route),
  );
  check('choosing a preset puts its own rows back, and so does the button in the plan', /setPresetId\(id\);\s*setArranged\(null\);/.test(route) && /onClick=\{\(\) => setArranged\(null\)\}/.test(route));
  check('the Custom editor saves its own rows, not the plan', /withSetup\(saved, setupOf\(name, custom, ownPicks, listedEdit \?\? defaultListed\(personas\), codexModels\)\)/.test(route));
  check(
    "the preset's plan rows show their waits for, with the same ticks a Custom row has",
    /<WaitsFor\s+who=\{r\.role\}\s+options=\{rolesAbove\(preset\.roles, i\)\}\s+waits=\{r\.dependsOnRoles \?\? \[\]\}\s+onToggle=\{\(on\) => arrange\(toggleWait\(preset\.roles, i, on\)\)\}/.test(route) &&
      /export function WaitsFor/.test(roleRow) && /<WaitsFor who=\{label\}/.test(roleRow),
  );
  check(
    'a Custom row has the buttons too, and a one-row setup or preset has none',
    /useReorder\(\(from, to\) => onChange\(moveRow\(roles, from, to\)\), roles\.length\)/.test(custom) && /roles\.length > 1 \? reorder\.handle/.test(custom) && /const movable = !isCustom && preset\.roles\.length > 1;/.test(route),
  );
  check(
    'a move works from the keyboard: two real buttons, named for the row, that follow it; the drag is native, from a grip',
    /<button\s+type="button"\s+className="sp-mvb"\s+data-move="up"/.test(grip) && /<button\s+type="button"\s+className="sp-mvb"\s+data-move="down"/.test(grip) && /aria-label=\{`Move \$\{name\} up`\}/.test(grip) && /aria-label=\{`Move \$\{name\} down`\}/.test(grip) &&
      /refocus\.current = \{ row:/.test(grip) && /draggable/.test(grip) && /e\.dataTransfer\.setData\(/.test(grip) && /disabled=\{i === 0\}/.test(grip),
  );
  const web = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };
  check('no drag library: React, shared, mermaid as before, and xterm and its add-ons for the terminal (Amendments 112, 141)', Object.keys(web.dependencies).filter((d) => !d.startsWith('@xterm/')).sort().join() === '@conductor/shared,mermaid,react,react-dom' && Object.keys(web.dependencies).filter((d) => d.startsWith('@xterm/')).every((d) => d === '@xterm/xterm' || d.startsWith('@xterm/addon-')));

  // Both themes: the new rules use the measured tokens, and no colour of their own.
  const css = readFileSync(new URL('./spawn.css', import.meta.url), 'utf8');
  const mine = css.slice(css.indexOf('moving a row up or down the stack (Amendment 99)'));
  const vars = [...mine.matchAll(/var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]!);
  const MEASURED = ['ink', 'ink2', 'ink3', 'line', 'line2', 'fs-sm', 'sans'];
  check('the move buttons, grip and drop mark use only tokens lib/verify.ts measures, and no hex', mine.length > 0 && !/#[0-9a-f]{3,8}\b/i.test(mine) && vars.every((v) => MEASURED.includes(v)), [...new Set(vars)].join());
  check('the grip and the note read as --ink3, which clears 4.5:1 in both themes', /\.sp-grip \{[^}]*color: var\(--ink3\)/.test(css) && /\.sp-plan-note \{[^}]*color: var\(--ink3\)/.test(css));
}

console.log('\n19 · a git methodology per launch, and two gaps in Spawn left by Amendment 99 (Amendment 115)');
{
  // The three choices, in the order they are numbered.
  check('three choices: the default branch in the folder, a branch you name, a new branch per launch', METHODS.map((m) => m.id).join() === 'in_place,named,worktree' && METHODS.length === 3);
  check("'branch in place' is no longer offered", !METHODS.some((m) => (m.id as string) === 'branch'));
  check('the git ones are marked as needing a repo; the folder as-is is not, and is the one drawn as a hazard', METHODS.filter((m) => m.requiresGit).map((m) => m.id).join() === 'named,worktree' && METHODS.find((m) => m.id === 'in_place')?.danger === true && !METHODS.some((m) => m.id !== 'in_place' && m.danger));
  check('what each sends: (1) in_place, (2) and (3) a worktree', isolationOf('in_place') === 'in_place' && isolationOf('named') === 'worktree' && isolationOf('worktree') === 'worktree');

  // The request body.
  const agents = toAgentSpecs(presetById('full'), defaultPills(), 5, undefined, {}, { sonnet: 'us.anthropic.claude-sonnet-5', opus: 'us.anthropic.claude-opus-4-1', haiku: 'h' });
  const base = { projectId: 'prj_1', title: 'A separate title', prompt: '  do it \n', waitForInstructions: false, branch: '', preset: 'Full pipeline', agents, budgetUsd: 20 };
  const one = launchBody({ ...base, method: 'in_place' });
  check('(1) sends isolation in_place and no branch', one.isolation === 'in_place' && !('branch' in one), JSON.stringify(one).slice(0, 160));
  const two = launchBody({ ...base, method: 'named', branch: '  feature/refresh-tokens ' });
  check('(2) sends a worktree and the branch you named, trimmed', two.isolation === 'worktree' && two.branch === 'feature/refresh-tokens');
  const three = launchBody({ ...base, method: 'worktree', branch: 'left/over' });
  check('(3) sends a worktree and no branch, even with a name left in the field', three.isolation === 'worktree' && !('branch' in three));
  check('the body keeps title separate from the trimmed prompt', [one, two, three].every((b) => b.name === 'A separate title' && b.prompt === 'do it' && b.waitForInstructions === undefined && b.projectId === 'prj_1' && b.preset === 'Full pipeline' && b.agents === agents && b.budgetUsd === 20));
  check('(1) and (3) include the optional title without changing the instruction field', one.name === 'A separate title' && three.name === 'A separate title');
  const waiting = launchBody({ ...base, title: 'Wait for me', prompt: '', waitForInstructions: true, method: 'in_place' });
  check('a waiting launch sends an explicit wait flag and no instruction', waiting.name === 'Wait for me' && waiting.prompt === '' && waiting.waitForInstructions === true);

  // (2) needs a name.
  check('(2) cannot launch without a name, or with a blank one', !methodReady('named', '') && !methodReady('named', '   '));
  check('or with one git would refuse', ['two words', 'a..b', '-x', 'x.lock', 'x/', '/x', '@{-1}', 'HEAD', 'a~b'].every((n) => !methodReady('named', n)));
  check("or with the project's default branch", !methodReady('named', 'main', ['main']) && methodReady('named', 'main', ['develop']));
  check('with a good name it can', methodReady('named', 'feature/refresh-tokens') && methodReady('named', ' fix/123 '));
  check('(1) and (3) never wait for a name', methodReady('in_place', '') && methodReady('worktree', ''));
  check('an empty name asks for one; a bad one says what is wrong with it', branchProblem('') === 'Name the branch.' && /spaces/.test(branchProblem('a b') ?? '') && /default branch/.test(branchProblem('main', ['main']) ?? ''));

  // The same rule as git's, on a list of names. '@' and 'refs/…' pass git's own rule and are refused on purpose.
  const names = ['feature/x', 'a', 'a-b_c.d', 'fix/123', 'ä/ö', 'x.y', 'x/y', 'v1.2.3', 'wip', 'main', 'conductor/job_1', '', 'two words', 'a..b', '-x', '--evil', '@{-1}', 'HEAD', 'x.lock', 'a/b.lock', 'x/', '/x', 'x//y', '.x', 'a/.b', 'a@{b', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a\tb', 'a.', 'a/b.', '@/x'];
  const git = (n: string): boolean => {
    try {
      return execFileSync('git', ['check-ref-format', '--branch', n], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() === n && n.length > 0;
    } catch {
      return false;
    }
  };
  const disagree = names.filter((n) => git(n) !== (branchProblem(n) === null));
  check("the screen's check agrees with `git check-ref-format --branch` on every name", disagree.length === 0, JSON.stringify(disagree));
  check("'@' and a leading refs/ are refused here although git's rule lets them by", branchProblem('@') !== null && branchProblem('refs/heads/x') !== null);

  // The setting.
  check('the setting holds the values it always held for (1) and (3), and (2) is new', methodFrom('in_place') === 'in_place' && methodFrom('worktree') === 'worktree' && methodFrom('named') === 'named');
  check("and 'branch', which is not offered, or anything else, or nothing, reads as the built-in default", ['branch', 'moon', '', null].every((v) => methodFrom(v) === DEFAULT_METHOD) && DEFAULT_METHOD === 'worktree' && BUILT_IN.method === 'worktree');
  const dm = launchDefaults((k) => (k === LAUNCH_KEYS.isolation ? 'named' : null));
  check('choosing (2) as the default is kept, with no name: Spawn starts with it empty and will not launch', dm.method === 'named' && launchPatch(dm)[LAUNCH_KEYS.isolation] === 'named' && !Object.keys(dm).some((k) => /branch|name/i.test(k)) && !methodReady(dm.method, ''));
  check('the built-in default writes nothing', launchPatch({ ...BUILT_IN, method: 'worktree' })[LAUNCH_KEYS.isolation] === null && LAUNCH_KEYS.isolation === 'conductor.launch.isolation');

  // The screens.
  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../settings/route.tsx', import.meta.url), 'utf8');
  const wire = readFileSync(new URL('../../../shared/src/wire.ts', import.meta.url), 'utf8');
  check("Spawn's pills are the three choices", /\{METHODS\.map\(\(m, i\) => \{/.test(route) && /onClick=\{\(\) => setMethod\(m\.id\)\}/.test(route) && !/branch in place/.test(route) && !/const ISOLATIONS/.test(route));
  check('(2) shows a name field, and only (2)', /\{method === 'named' && \(\s*<div className="sp-branchrow">/.test(route) && /id="sp-branch"/.test(route));
  check('the launch checks its name, roles, models, pipeline and method', /\(waitForInstructions \|\| prompt\.trim\(\)\.length > 0\) &&\s*projectId !== null &&\s*!busy &&\s*modelsReady &&\s*!customBad &&\s*!singleBad &&\s*pipelineBlocked === null &&\s*methodOk &&\s*stacksWhy === null;/.test(route) && /const methodOk = !\(parallel && needsGit\) && methodReady\(method, branchName, refused\);/.test(route));
  check("the project's default branch is among the names it will not take", /const refused = useMemo\(\(\) => \(selected \? \[selected\.defaultBranch\] : \[\]\), \[selected\]\);/.test(route));
  check('what is sent is launchBody, by launchRequest, with the method and the name', /const launchInput: LaunchInput \| null = useMemo\([\s\S]*?\{\s*projectId,\s*title,\s*prompt,\s*waitForInstructions,\s*method,\s*branch: branchName,/.test(route) && /const request = launchRequest\(launchInput, stacks\);/.test(route) && /return n <= 1 \? \{ path: '\/api\/jobs', body: bodies\[0\]! \}/.test(readFileSync(new URL('./launch.ts', import.meta.url), 'utf8')));
  check('a folder with no git moves the launch to (1), and back to what it had', /forced\.current = method;\s*setMethod\('in_place'\);/.test(route) && /setMethod\(back\);/.test(route));
  check('the name is cleared after a launch on it, as the prompt is: the branch is taken now', /if \(method === 'named'\) setBranchName\(''\);/.test(route));
  check('Settings offers the same three, and keeps the choice under the same key', /METHODS\.map\(\(m\) => \(/.test(settings) && /put\(\{ method: m\.id \}\)/.test(settings) && !/ISOLATION_WORDS/.test(settings));
  check('the wire already has the field, and says it goes with a worktree', /branch\?: string;/.test(wire) && /Only with `isolation: 'worktree'`/.test(wire));

  // Gap 1: removing a Custom row re-chains the rows that waited for it.
  const stack = [
    { role: 'architect', dependsOnRoles: [] as string[] },
    { role: 'developer', dependsOnRoles: ['architect'] },
    { role: 'validator', dependsOnRoles: ['developer'] },
    { role: 'reviewer', dependsOnRoles: ['validator'] },
  ];
  const waitsOf = (rows: { role: string; dependsOnRoles?: string[] }[]): string => rows.map((r) => `${r.role}<${(r.dependsOnRoles ?? []).join('+')}`).join(' ');
  check('removing a row in a chain: what waited for it now waits for the row above it', waitsOf(removeRow(stack, 2)) === 'architect< developer<architect reviewer<developer', waitsOf(removeRow(stack, 2)));
  check("removing the first row: what waited for it waits for no one, and the rest keep their chain", waitsOf(removeRow(stack, 0)) === 'developer< validator<developer reviewer<validator', waitsOf(removeRow(stack, 0)));
  check('removing the last row changes nothing else', waitsOf(removeRow(stack, 3)) === 'architect< developer<architect validator<developer');
  const fan = [
    { role: 'a', dependsOnRoles: [] as string[] },
    { role: 'b', dependsOnRoles: [] as string[] },
    { role: 'c', dependsOnRoles: ['a', 'b'] },
    { role: 'd', dependsOnRoles: ['b'] },
    { role: 'e', dependsOnRoles: ['a'] },
  ];
  check('a row that waited for it and others keeps the others; one that waited for exactly it waits for the row above; one that did not wait for it is left alone', waitsOf(removeRow(fan, 1)) === 'a< c<a d<a e<a', waitsOf(removeRow(fan, 1)));
  check('a row two above is untouched, and the removed row\'s own waits are not inherited', waitsOf(removeRow(stack, 1)) === 'architect< validator<architect reviewer<validator');
  check('out of range gives the rows back, and the original is never changed', waitsOf(removeRow(stack, 9)) === waitsOf(stack) && waitsOf(removeRow(stack, -1)) === waitsOf(stack) && stack[2]!.dependsOnRoles.join() === 'developer' && removeRow(stack, 1) !== stack);
  let bad = '';
  for (const rows of [stack, fan, presetById('full').roles, presetById('analysis').roles] as { role: string; dependsOnRoles?: string[] }[][]) {
    for (let i = 0; i < rows.length; i += 1) {
      const out = removeRow(rows, i);
      out.forEach((r, k) => {
        const above = out.slice(0, k).map((x) => x.role);
        if (!(r.dependsOnRoles ?? []).every((d) => above.includes(d))) bad ||= `${i}: ${waitsOf(out)}`;
      });
    }
  }
  check('whichever row goes, every wait points at a row above it, so the daemon takes it (Amendment 98)', bad === '', bad);
  const customStack: CustomRole[] = [
    { role: 'architect', brief: '', dependsOnRoles: [] },
    { role: 'developer', brief: '', dependsOnRoles: ['architect'] },
    { role: 'validator', brief: '', dependsOnRoles: ['developer'] },
  ];
  const cut = removeRole(customStack, 1);
  check('removeRole is that rule on a Custom setup, and the result still launches', cut.map((r) => `${r.role}<${r.dependsOnRoles.join()}`).join(' ') === 'architect< validator<architect' && customProblems(cut).length === 0 && customProblems(removeRole(customStack, 0)).length === 0);
  check("the editor's remove button calls it", /onRemove=\{\(\) => onChange\(removeRole\(roles, i\)\)\}/.test(readFileSync(new URL('./CustomSetup.tsx', import.meta.url), 'utf8')));

  // Gap 2: the preset label is honest.
  check('a preset launched as it is keeps its own name; a changed one says so', presetLabel('Full pipeline', false) === 'Full pipeline' && presetLabel('Full pipeline', true) === 'Full pipeline (changed)');
  const full = presetById('full');
  const labelFor = (rows: typeof full.roles): string => presetLabel(full.label, !sameStack(rows, full.roles));
  check('moving a row changes it, moving it back does not', labelFor(moveRow(full.roles, 0, 2)) === `${full.label} (changed)` && labelFor(moveRow(moveRow(full.roles, 0, 2), 2, 0)) === full.label);
  // validator waits for developer; ticking architect as well is a change, and unticking it again is not.
  const ticked = toggleWait(full.roles, 2, 'architect');
  check('so does a tick, and taking it back does not', ticked[2]?.dependsOnRoles?.join() === 'architect,developer' && labelFor(ticked) === `${full.label} (changed)` && labelFor(toggleWait(ticked, 2, 'architect')) === full.label);
  check('what is sent is that label; a Custom setup keeps its own name (it has no preset to differ from)', /preset: presetLabel\(preset\.label, changed\),/.test(route) && /const changed = !isCustom && !sameStack\(preset\.roles, base\.roles\);/.test(route));
}

console.log('\n20 · better instructions for the built-in roles (Amendment 126)');
{
  const ids = ['architect', 'developer', 'validator', 'reviewer', 'scribe', 'debugger', 'analyst', 'marketing'];
  const lastLine = (p: string): string => p.trimEnd().split('\n').at(-1) ?? '';
  check('there are eight built-ins, in that order', BUILT_IN_PERSONAS.map((p) => p.id).join() === ids.join());
  check(
    'every one has a system prompt, and it ends in an "End with:" line',
    BUILT_IN_PERSONAS.every((p) => p.systemPrompt.trim() !== '' && /^End with: /.test(lastLine(p.systemPrompt))),
    BUILT_IN_PERSONAS.filter((p) => !/^End with: /.test(lastLine(p.systemPrompt))).map((p) => p.id).join(),
  );
  check(
    'and that line says the headings are the summary of hand_off when the agent has the tool, and its last reply when it has not',
    BUILT_IN_PERSONAS.every((p) => /`hand_off` tool, that is its `summary`; otherwise it is your last reply\.$/.test(lastLine(p.systemPrompt))),
  );
  const HEADINGS: Record<string, string[]> = {
    architect: ['Context', 'Options', 'Decision', 'Consequences', 'Plan', 'Risks and open questions'],
    developer: ['Changed', 'How I checked', 'Departures from the plan', 'Left undone'],
    validator: ['Verdict', 'Checks', 'Failures', 'Not covered'],
    reviewer: ['Verdict', 'Findings', 'What I checked'],
    scribe: ['Updated', 'Corrected', 'Not documented, and why'],
    debugger: ['Symptom', 'Reproduction', 'Root cause', 'Evidence', 'Fix belongs at', 'Regression test', 'Confidence'],
    analyst: ['Overview', 'Map', 'Flows', 'Decisions encoded', 'Open questions', 'Not read'],
    marketing: ['Market evidence', 'Target buyer', 'Marketing strategy', 'Sales strategy', 'Prioritized experiments', 'Open questions'],
  };
  check(
    'each closes with its own headings, in bold and in order',
    ids.every((id) => {
      const line = lastLine(personaFor(BUILT_IN_PERSONAS, id)!.systemPrompt);
      const at = HEADINGS[id]!.map((h) => line.indexOf(`**${h}`));
      return at.every((n) => n >= 0) && at.every((n, i) => i === 0 || n > at[i - 1]!);
    }),
  );
  check('the reviewer ranks findings and the debugger names a regression test', /\*\*Findings\*\* \(ranked\)/.test(lastLine(personaFor(BUILT_IN_PERSONAS, 'reviewer')!.systemPrompt)) && /\*\*Regression test\*\* \(what it should assert\)/.test(lastLine(personaFor(BUILT_IN_PERSONAS, 'debugger')!.systemPrompt)));
  check(
    'a system prompt is a few hundred tokens, not a page',
    BUILT_IN_PERSONAS.every((p) => p.systemPrompt.length > 600 && p.systemPrompt.length < 3_000),
    BUILT_IN_PERSONAS.map((p) => `${p.id} ${p.systemPrompt.length}`).join(', '),
  );

  // The daemon reads those headings back from the system prompt a spec carries (closingHeadingsOf).
  check(
    'the headings read from each prompt are those, and only those',
    ids.every((id) => closingHeadingsOf(personaFor(BUILT_IN_PERSONAS, id)!.systemPrompt).join('|') === HEADINGS[id]!.join('|')),
    ids.map((id) => `${id}: ${closingHeadingsOf(personaFor(BUILT_IN_PERSONAS, id)!.systemPrompt).join('|')}`).join('; '),
  );
  const launched = toAgentSpecs(presetById('full'), defaultPills(), null, undefined, {}, {}, {}, undefined, personasFrom(null));
  check(
    "a launched role's spec carries its persona's headings",
    launched.length > 1 && launched.every((s) => s.persona !== undefined && closingHeadingsOf(s.systemPrompt).join('|') === HEADINGS[s.persona]!.join('|')),
    launched.map((s) => `${s.role}: ${closingHeadingsOf(s.systemPrompt).join('|')}`).join('; '),
  );
  const ownEnd = personasFrom(withPersona(null, { ...personaFor(BUILT_IN_PERSONAS, 'developer')!, systemPrompt: 'Be brief.\nEnd with: **Diff**, **Tests**.' }));
  const ownNone = personasFrom(withPersona(null, { ...personaFor(BUILT_IN_PERSONAS, 'developer')!, systemPrompt: 'Be brief.' }));
  const devOf = (ps: ReturnType<typeof personasFrom>): AgentSpec | undefined => toAgentSpecs(presetById('full'), defaultPills(), null, undefined, {}, {}, {}, undefined, ps).find((s) => s.role === 'developer');
  check('an edited prompt brings its own headings, and one with no "End with:" line brings none', closingHeadingsOf(devOf(ownEnd)?.systemPrompt).join('|') === 'Diff|Tests' && closingHeadingsOf(devOf(ownNone)?.systemPrompt).length === 0);

  // The architect keeps what it had, plus one rule; its old rule about "your last reply" went with Amendment 101 and 104.
  const arch = personaFor(BUILT_IN_PERSONAS, 'architect')!;
  check('the architect keeps its rules and gains the one about its hand-off', /Evidence first/.test(arch.systemPrompt) && /AskUserQuestion/.test(arch.systemPrompt) && /don't write the implementation/.test(arch.systemPrompt) && /The developer starts from your hand-off, so make the plan stand alone: name every file/.test(arch.systemPrompt));
  check('and says nothing that is no longer so: the next agent is not given only your last reply', !/last reply is handed/i.test(arch.systemPrompt) && !/8,000/.test(BUILT_IN_PERSONAS.map((p) => p.systemPrompt).join('')));

  // Descriptions and briefs: said on screen, so short; and each limit that is only words is in the words.
  check('every description is one short line, and every brief says what to do', BUILT_IN_PERSONAS.every((p) => p.description.length > 20 && p.description.length < 100 && !/\n/.test(p.description) && p.brief.trim().length > 40));
  const sp = (id: string): string => personaFor(BUILT_IN_PERSONAS, id)!.systemPrompt;
  const br = (id: string): string => personaFor(BUILT_IN_PERSONAS, id)!.brief;
  check('the developer follows the plan, runs the checks, and does not commit, push or rewrite history unless told', /follow it/.test(br('developer')) && /Run the project's checks/.test(br('developer')) && /Don't commit, push or rewrite git history unless the job says to/.test(sp('developer')));
  check('the validator changes tests, not the code under test, and reports a bug it finds', /Change tests, not the code under test/.test(br('validator')) && /Change test files and fixtures only/.test(sp('validator')) && /don't fix it/.test(sp('validator')));
  check('the reviewer changes no files, reads the working tree as well as commits, and ranks', /Change no files/.test(br('reviewer')) && /Change no files/.test(sp('reviewer')) && /git status/.test(sp('reviewer')) && /git diff/.test(sp('reviewer')) && /blocker, should fix or nit/.test(sp('reviewer')));
  check('the scribe changes documentation only, and the code wins over the plan', /Change documentation only/.test(br('scribe')) && /Change documentation only/.test(sp('scribe')) && /source of truth/.test(sp('scribe')));
  check('the debugger and the analyst change no files; the debugger writes no fix, the analyst cites every claim', /Change no files/.test(br('debugger')) && /Don't change the project's files/.test(sp('debugger')) && /Don't write the fix/.test(sp('debugger')) && /Change no files/.test(sp('analyst')) && /Cite file and line for every claim/.test(sp('analyst')));

  // Tools are as they were, tiers as Amendment 148 set them, and push is the launch's: only the architect says anything about it.
  const shape = (id: string): string => { const p = personaFor(BUILT_IN_PERSONAS, id)!; return `${p.model} ${JSON.stringify(p.tools)}`; };
  check(
    'tiers and tool rules: architect, developer and marketing on opus, the rest on sonnet; the reading roles write nothing, the rest leave it to the launch',
    shape('architect') === 'opus {"bash":true,"write":true,"network":true,"push":false}' && shape('developer') === 'opus {}' && shape('validator') === 'sonnet {}' && shape('scribe') === 'sonnet {}' && shape('marketing') === 'opus {}' &&
      shape('reviewer') === 'sonnet {"write":false}' && shape('debugger') === 'sonnet {"write":false}' && shape('analyst') === 'sonnet {"write":false}',
    ids.map(shape).join(' | '),
  );
  check('no built-in but the architect sets push', BUILT_IN_PERSONAS.every((p) => p.id === 'architect' || p.tools.push === undefined));

  // The three preset briefs that were aligned, and the ones that were not.
  const brief = (preset: string, role: string): string => presetById(preset).roles.find((r) => r.role === role)!.brief;
  check('the full stack\'s validator changes tests, not the code under test, and still tests against the plan', /Change tests, not the code under test/.test(brief('full', 'validator')) && /architect's plan/.test(brief('full', 'validator')) && /what the developer built/.test(brief('full', 'validator')));
  check('its reviewer reports findings with file and line, most severe first, and changes no files', /Report findings with file and line, most severe first\. Change no files\./.test(brief('full', 'reviewer')) && !/do not rewrite/.test(brief('full', 'reviewer')) && /architect's plan/.test(brief('full', 'reviewer')));
  check("the bug fix's developer adds the regression test the debugger describes, and shows it fails before the fix", /regression test it describes/.test(brief('bugfix', 'developer')) && /fails before your fix and passes after/.test(brief('bugfix', 'developer')) && /root cause the debugger identified/.test(brief('bugfix', 'developer')));
  check('the other presets\' briefs are as they were', brief('bugfix', 'debugger') === 'Find the root cause before proposing any fix. Report the cause with file and line evidence.' && brief('review', 'reviewer') === 'Review only. Report findings with file and line references. Change no files.' && brief('single', 'developer') === '' && /Change documentation only/.test(brief('analysis', 'scribe')) && /Change documentation only/.test(brief('analysis-only', 'scribe')));

  // The system prompt is the one field that reaches every stack, since a preset keeps its own brief.
  const every = personasFrom(null);
  check(
    'every preset sends each of its roles the persona\'s system prompt, so every agent in every stack is told how to close',
    PRESETS.filter((p) => p.id !== ORCHESTRATED_ID).every((p) => toAgentSpecs(p, PERMISSIVE, 5, undefined, {}, {}, {}, undefined, every).every((a) => a.systemPrompt === personaFor(every, a.persona ?? a.role)!.systemPrompt && /^End with: /.test(lastLine(a.systemPrompt ?? '')))),
  );
  check('and a Custom row of a built-in persona does too', toAgentSpecs(toPreset('custom', 'x', [{ role: 'reviewer', brief: '', dependsOnRoles: [] }], every), PERMISSIVE, 5, undefined, {}, {}, {}, undefined, every)[0]!.systemPrompt === sp('reviewer'));
  check('a reading role is still pinned read-only with its new prompt', toAgentSpecs(presetById('full'), PERMISSIVE, 5, undefined, {}, {}, {}, undefined, every).find((a) => a.role === 'reviewer')!.autonomy.disallowedTools.includes('Write'));

  const marketing = personaFor(every, 'marketing')!;
  const marketingRow = { role: 'marketing', brief: '', dependsOnRoles: [] };
  const marketingPreset = (row: CustomRole) => toPreset('custom', 'Marketing', [row], every);
  const tiers = { opus: 'test-opus', sonnet: 'test-sonnet' };
  const launchMarketing = (preset: Preset, models = {}, personas = every) =>
    toAgentSpecs(preset, PERMISSIVE, 5, 'high', models, tiers, {}, undefined, personas)[0]!;
  check('Marketing is appended to the Custom role picker and has no preloaded skills',
    KNOWN_ROLES.at(-1) === 'marketing' && marketing.skills.length === 0 && !isReadOnlyRole('marketing'));
  const customMarketing = launchMarketing(marketingPreset(marketingRow));
  const singleMarketing = launchMarketing(singlePreset({ role: 'marketing', persona: 'marketing' }));
  check('Custom and One agent pass the Marketing prompt, Opus, and launch effort',
    [customMarketing, singleMarketing].every((spec) => spec.model === tiers.opus &&
      spec.systemPrompt === marketing.systemPrompt && spec.autonomy.effort === 'high' &&
      !spec.autonomy.disallowedTools.includes('Write')));
  check('an explicit model choice wins, and an explicit no-persona choice skips the prompt',
    launchMarketing(marketingPreset(marketingRow), { marketing: 'explicit-model' }).model === 'explicit-model' &&
    launchMarketing(marketingPreset({ ...marketingRow, persona: '' })).systemPrompt === undefined);
  const added = addAgentSpec({ ...marketingRow, feeds: [], model: tiers.opus, budget: '5' }, [], marketing, true);
  check('Add Agent sends the selected model, Marketing brief and prompt with normal write permissions',
    added.model === tiers.opus && added.brief === marketing.brief && added.systemPrompt === marketing.systemPrompt &&
    !added.autonomy.disallowedTools.includes('Write'));
  const people = withPersona(null, { ...marketing, tools: { write: false } });
  check('Marketing accepts a read-only persona override and resets to its built-in permissions',
    launchMarketing(marketingPreset(marketingRow), {}, personasFrom(people)).autonomy.disallowedTools.includes('Write') &&
    personaFor(personasFrom(resetPersona(people, 'marketing')), 'marketing')?.tools.write === undefined);

  // No migration: an edit is kept, a built-in nobody edited is the new text, Reset gives it.
  const mine = withPersona(null, { ...personaFor(every, 'validator')!, brief: 'My own validator brief.' });
  const kept = personasFrom(mine);
  check(
    'someone who edited the validator\'s brief keeps it and gets the new system prompt; a built-in they never edited is the new text',
    personaFor(kept, 'validator')?.brief === 'My own validator brief.' && personaFor(kept, 'validator')?.systemPrompt === sp('validator') && personaFor(kept, 'reviewer')?.systemPrompt === sp('reviewer') && !isEdited(personaFor(kept, 'reviewer')!),
  );
  const theirs = withPersona(null, { ...personaFor(every, 'developer')!, systemPrompt: 'Prefer pure functions.' });
  check('someone who replaced a system prompt keeps theirs, and Reset gives them the new one', personaFor(personasFrom(theirs), 'developer')?.systemPrompt === 'Prefer pure functions.' && personaFor(personasFrom(resetPersona(theirs, 'developer')), 'developer')?.systemPrompt === sp('developer') && JSON.parse(mine).edits.validator && Object.keys(JSON.parse(mine).edits.validator).join() === 'brief');
}

console.log('\n21 · orchestrated stacks: one agent runs the others, with the roles it may start listed before launch (Amendment 128)');
{
  const tiersNow = { opus: 'us.anthropic.claude-opus-5', sonnet: 'us.anthropic.claude-sonnet-5', haiku: 'us.anthropic.claude-haiku-5' };
  const every = personasFrom(null);
  const orch = presetById(ORCHESTRATED_ID);
  const specsFor = (listed: readonly ListedRole[], personas = every, tiers = tiersNow) =>
    toAgentSpecs(orchestratedFor(orch, listed), PERMISSIVE, 5, undefined, {}, tiers, {}, undefined, personas, listed);

  check('there is a preset "orchestrated pipeline", beside the fixed ones', orch.id === 'orchestrated' && orch.label === 'orchestrated pipeline' && PRESETS.some((p) => p.id === 'full') && PRESETS.some((p) => p.id === 'orchestrated'));
  check('it is one row, the orchestrator on a strong model', orch.roles.length === 1 && orch.roles[0]!.role === 'orchestrator' && orch.roles[0]!.model === 'opus' && orch.roles[0]!.orchestrates === true);
  check('and no other preset has an orchestrator row', PRESETS.filter((p) => p.id !== 'orchestrated').every((p) => !p.orchestrated && p.roles.every((r) => !r.orchestrates)));

  // The roles it may start, before launch.
  const defaults = defaultListed(every);
  check('the roles listed are developer, validator, reviewer and scribe, each on its persona\'s tier', defaults.map((r) => `${r.id}:${r.tier}`).join() === 'developer:opus,validator:sonnet,reviewer:sonnet,scribe:sonnet');
  check('as the full pipeline has their tiers', defaults.every((r) => presetById('full').roles.find((x) => x.role === r.id)!.model === r.tier));
  check('a persona edited to another tier moves its role', defaultListed(personasFrom(withPersona(null, { ...personaFor(every, 'scribe')!, model: 'haiku' }))).find((r) => r.id === 'scribe')?.tier === 'haiku');
  check('with no personas loaded, the built-ins\' tiers', defaultListed().map((r) => r.tier).join() === 'opus,sonnet,sonnet,sonnet');

  const specs = specsFor(defaults);
  check('the orchestrator launch leaves its lead instructions to the daemon', specs.length === 1 && specs[0]!.role === 'orchestrator' && !specs[0]!.persona && !specs[0]!.systemPrompt && !specs[0]!.brief);
  const o = specs[0]!;
  check('it may start helpers enough for each role once and sent back twice: 4 roles × 3', o.helpers === 12 && o.helpers === helperCapFor(defaults) && o.helpers === pipelineHelperCap(4));
  check('and carries the roles in the launch request', o.helperRoles?.map((r) => r.id).join() === 'developer,validator,reviewer,scribe', JSON.stringify(o.helperRoles?.map((r) => r.id)));
  const role = (id: string) => o.helperRoles!.find((r) => r.id === id)!;
  check('each with the model its tier means now', role('developer').model === tiersNow.opus && role('reviewer').model === tiersNow.sonnet && role('developer').tier === 'opus' && role('reviewer').tier === 'sonnet');
  check("and its persona's system prompt, brief and skills", role('developer').systemPrompt === personaFor(every, 'developer')!.systemPrompt && role('developer').brief === personaFor(every, 'developer')!.brief.trim() && /^End with: /.test(role('validator').systemPrompt!.trimEnd().split('\n').at(-1) ?? ''));
  check('and what every tier meant at launch, so it can ask for a cheaper one', JSON.stringify(role('developer').tiers) === JSON.stringify(tiersNow));
  check('a reading role is pinned read-only whatever the pills: write tools denied, no shell, not auto-approved', WRITE_TOOLS.every((t) => role('reviewer').autonomy.disallowedTools.includes(t)) && role('reviewer').autonomy.mode !== 'acceptEdits' && !role('reviewer').autonomy.allowedTools.includes('Bash') && readOnlyRefusal('reviewer', role('reviewer').autonomy) === null);
  check('a writing role is as it is in any stack', !role('developer').autonomy.disallowedTools.includes('Write') && role('developer').autonomy.budgetUsd === 5);
  check('each role is launched exactly as the same role is in the full pipeline', ['developer', 'reviewer', 'validator', 'scribe'].every((id) => {
    const inFull = toAgentSpecs(presetById('full'), PERMISSIVE, 5, undefined, {}, tiersNow, {}, undefined, every).find((x) => x.role === id)!;
    return JSON.stringify(role(id).autonomy) === JSON.stringify(inFull.autonomy) && role(id).systemPrompt === inFull.systemPrompt && role(id).model === inFull.model;
  }));
  check('the orchestrator itself is not a reading role: it can write the plan', !o.autonomy.disallowedTools.includes('Write'));

  // The request body.
  const body = launchBody({ projectId: 'p', title: 'Build stack', prompt: 'Build it.', waitForInstructions: false, method: 'worktree', branch: '', preset: presetLabel(orch.label, false), agents: specs, budgetUsd: jobBudgetUsd(5, specs.length, ALL_ON) });
  const wire = JSON.parse(JSON.stringify(body)) as { agents: { helpers?: number; helperRoles?: { id: string; model: string }[] }[]; preset: string };
  check('the launch request carries the roles and the helper cap', wire.preset === 'orchestrated pipeline' && wire.agents[0]!.helpers === 12 && wire.agents[0]!.helperRoles!.length === 4 && wire.agents[0]!.helperRoles![0]!.model === tiersNow.opus);
  check('an ordinary launch sends neither', ['full', 'bugfix', 'review', 'analysis', 'single'].every((id) => {
    const j = JSON.stringify(toAgentSpecs(presetById(id), PERMISSIVE, 5, undefined, {}, tiersNow, {}, undefined, every, defaults));
    return !j.includes('helperRoles') && !j.includes('"helpers"');
  }));

  // Editable, like the other plan rows.
  const noReviewer = withoutRole(defaults, 'reviewer');
  const lighter = withTier(noReviewer, 'developer', 'haiku');
  const s2 = specsFor(lighter)[0]!;
  check('a role can be removed: it is not listed, and the cap follows', s2.helperRoles?.map((r) => r.id).join() === 'developer,validator,scribe' && s2.helpers === 9);
  check('a tier can be changed: the model follows it, and the others are as they were', s2.helperRoles?.find((r) => r.id === 'developer')?.model === tiersNow.haiku && s2.helperRoles?.find((r) => r.id === 'developer')?.tier === 'haiku' && s2.helperRoles?.find((r) => r.id === 'validator')?.model === tiersNow.sonnet);
  check('a role can be added, on its persona\'s tier, at the end', withRole(defaults, 'debugger', every).at(-1)?.id === 'debugger' && withRole(defaults, 'debugger', every).at(-1)?.tier === 'sonnet' && specsFor(withRole(defaults, 'debugger', every))[0]!.helpers === 15);
  check('a debugger it may start is read-only too', WRITE_TOOLS.every((t) => specsFor(withRole(defaults, 'debugger', every))[0]!.helperRoles!.find((r) => r.id === 'debugger')!.autonomy.disallowedTools.includes(t)));
  check('but not one twice', withRole(defaults, 'developer', every).length === 4 && withRole(defaults, 'developer', every).map((r) => r.id).join() === 'developer,validator,reviewer,scribe');
  check('nor more than eight', withRole(Array.from({ length: 8 }, (_, i) => ({ id: `r${i}`, tier: 'sonnet' as const })), 'architect', every).length === 8);
  check('what is left to add is every persona not listed', offeredRoles(defaults, every).map((p) => p.id).join() === 'architect,debugger,analyst,marketing' && offeredRoles([], every).length === every.length);
  check('the list is this launch\'s only: the default is untouched by an edit', defaultListed(every).length === 4 && defaults.length === 4 && noReviewer.length === 3);
  check('a tier with no model served blocks the launch, and names the role', unresolvedListed(defaults, { opus: tiersNow.opus, sonnet: tiersNow.sonnet }).map((r) => r.id).join() === '' && unresolvedListed(lighter, { opus: tiersNow.opus, sonnet: tiersNow.sonnet }).map((r) => r.id).join() === 'developer');

  // A persona whose model is an exact id: its role runs on that id, not on sonnet (Amendment 155).
  const exactClaude = 'us.anthropic.claude-opus-4-1-20250805-v1:0';
  const exactOther = 'anthropic/claude-sonnet-4.5';
  const exactPersonas = personasFrom(withPersona(withPersona(null, { ...personaFor(every, 'developer')!, model: exactClaude }), { ...personaFor(every, 'scribe')!, model: exactOther }));
  const exactListed = defaultListed(exactPersonas);
  check('a persona with an exact Claude id is listed with it, and its tier is the fallback sonnet', exactListed.find((r) => r.id === 'developer')?.model === exactClaude && exactListed.find((r) => r.id === 'developer')?.tier === 'sonnet' && exactOf(personaFor(exactPersonas, 'developer')) === exactClaude);
  check('and one with an exact non-Claude id too', exactListed.find((r) => r.id === 'scribe')?.model === exactOther);
  const exactSpec = specsFor(exactListed, exactPersonas)[0]!;
  const exactRole = (id: string) => exactSpec.helperRoles!.find((r) => r.id === id)!;
  check('both reach the launch request as the role\'s model, its tier kept beside it', exactRole('developer').model === exactClaude && exactRole('developer').tier === 'sonnet' && exactRole('scribe').model === exactOther && exactRole('scribe').tier === 'sonnet', JSON.stringify(exactSpec.helperRoles!.map((r) => [r.id, r.tier, r.model])));
  check('the roles on a tier are as they were', exactRole('validator').model === tiersNow.sonnet && exactRole('reviewer').model === tiersNow.sonnet && JSON.stringify(exactRole('developer').tiers) === JSON.stringify(tiersNow));
  check('tier personas are listed with no exact id, and send what they always sent', defaults.every((r) => !('model' in r)) && JSON.stringify(specsFor(defaults)) === JSON.stringify(specs));
  check('the daemon runs a helper on the exact id, and a cheaper tier is still the tier\'s', (() => {
    const d = helperModel(exactRole('developer'), undefined);
    const cheaper = helperModel(exactRole('developer'), 'haiku');
    return 'model' in d && d.model === exactClaude && 'model' in cheaper && cheaper.model === tiersNow.haiku && 'why' in helperModel(exactRole('developer'), 'opus');
  })());
  check('a role added with an exact id keeps it', withRole(withoutRole(exactListed, 'scribe'), 'scribe', exactPersonas).at(-1)?.model === exactOther);
  check('a tier picked for it drops the exact id, and the exact id can be picked back', !('model' in withTier(exactListed, 'developer', 'opus').find((r) => r.id === 'developer')!) && specsFor(withTier(exactListed, 'developer', 'opus'), exactPersonas)[0]!.helperRoles!.find((r) => r.id === 'developer')!.model === tiersNow.opus && withModel(withTier(exactListed, 'developer', 'opus'), 'developer', exactClaude).find((r) => r.id === 'developer')!.model === exactClaude);
  check('a role with an exact id does not wait for a tier', unresolvedListed(exactListed, { sonnet: tiersNow.sonnet }).length === 0 && unresolvedListed(exactListed, {}).map((r) => r.id).join() === 'validator,reviewer');
  const savedExact = parseSetups(JSON.stringify([{ name: 'x', roles: [{ role: 'lead', orchestrates: true }], models: {}, listed: [...exactListed, { id: 'debugger', tier: 'haiku', model: 'opus' }] }]))[0]?.listed ?? [];
  check('a saved setup keeps the exact id, and a tier written as one is not an exact id', JSON.stringify(savedExact.map((r) => r.model ?? r.tier)) === JSON.stringify([exactClaude, 'sonnet', 'sonnet', exactOther, 'haiku']), JSON.stringify(savedExact));
  const onExact = specsOn([exactSpec], { provider: 'openrouter', caps: ALL_ON, model: exactOther, budgetTokens: null });
  check('off Claude every role still runs on the launch\'s one model (Amendment 80)', onExact[0]!.helperRoles!.every((r) => r.model === exactOther && !('tier' in r)));

  // One agent needs no orchestrator.
  check('with every role removed it is one agent, and one agent has no orchestrator', !orchestrates([]) && !showsOrchestrator(stackAgents([])) && orchestrates(withoutRole(withoutRole(withoutRole([{ id: 'developer', tier: 'sonnet' }, { id: 'scribe', tier: 'sonnet' }], 'developer'), 'scribe'), 'x')) === false);
  const lone = orchestratedFor(orch, []);
  check('the preset then launches that one agent plainly: the architect row, no orchestrator, no list', lone.roles.length === 1 && lone.roles[0]!.role === 'architect' && !lone.roles[0]!.orchestrates && !lone.orchestrated && lone.roles[0]!.persona === undefined);
  const plain = specsFor([])[0]!;
  check('and its spec has no helpers and no roles, so nothing orchestrates', specsFor([]).length === 1 && plain.role === 'architect' && !('helpers' in plain) && !('helperRoles' in plain) && !JSON.stringify(plain).includes('orchestrat'), JSON.stringify(plain));
  check('and is the full pipeline\'s architect: its brief, its tier, its persona', plain.brief === presetById('full').roles[0]!.brief && plain.model === tiersNow.opus && plain.persona === 'architect');
  check('one role listed is two agents, so there is an orchestrator after all', orchestrates([{ id: 'developer', tier: 'sonnet' }]) && showsOrchestrator(stackAgents([{ id: 'developer', tier: 'sonnet' }])) && specsFor([{ id: 'developer', tier: 'sonnet' }])[0]!.helpers === 3 && orchestratedFor(orch, [{ id: 'developer', tier: 'sonnet' }]) === orch);
  check('a preset that is not orchestrated is returned as it is', orchestratedFor(presetById('full'), []) === presetById('full') && orchestratedFor(presetById('single'), defaults) === presetById('single'));
  check('the preset is not changed by launching it plain', orchestratedFor(orch, []) !== orch && orch.roles[0]!.role === 'orchestrator' && orch.orchestrated === true);

  // Without a persona in hand, or off Claude.
  const bare = toAgentSpecs(orchestratedFor(orch, defaults), PERMISSIVE, 5, undefined, {}, tiersNow, {}, undefined, undefined, defaults)[0]!;
  check('without personas the roles are listed with no prompts, still read-only where they read', bare.helperRoles!.length === 4 && bare.helperRoles!.every((r) => !('systemPrompt' in r)) && WRITE_TOOLS.every((t) => bare.helperRoles!.find((r) => r.id === 'reviewer')!.autonomy.disallowedTools.includes(t)));
  const copilotCaps: Capabilities = { defer: false, resume: true, costUsd: false, effort: true, planMode: false, helperTools: true };
  const on = specsOn(specs, { provider: 'copilot', caps: copilotCaps, model: 'gpt-5', budgetTokens: 500_000 });
  check('off Claude every role runs on the launch\'s one model, in tokens, with no tiers', on[0]!.helperRoles!.every((r) => r.model === 'gpt-5' && !('tier' in r) && !('tiers' in r) && r.autonomy.budgetUsd === null && r.autonomy.budgetTokens === 500_000) && on[0]!.helpers === 12);
  check('and a reading role there is still read-only', WRITE_TOOLS.every((t) => on[0]!.helperRoles!.find((r) => r.id === 'reviewer')!.autonomy.disallowedTools.includes(t)));
  const none = specsOn(specs, { provider: 'copilot', caps: NONE, model: 'gpt-5', budgetTokens: null });
  check('an engine that cannot start helpers is sent neither the helpers nor the roles', !('helpers' in none[0]!) && !('helperRoles' in none[0]!));
  check('a Claude launch is the very same specs', specsOn(specs, { provider: CLAUDE, caps: ALL_ON, model: '', budgetTokens: null }) === specs);

  // What Spawn shows.
  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('Spawn lists the roles under the row, and marks the orchestrator only on that row', /listsRoles && r\.role === listsUnder && \(\s*<Pipeline/.test(route) && /\{r\.orchestrates && <OrchestratorMark \/>\}/.test(route) && /\$\{r\.orchestrates \? ' is-orch' : ''\}/.test(route));
  check('the row\'s "+ up to N helpers" is not offered on it, nor on the lone architect it becomes: the list sets the cap, and one agent has no orchestrator affordance', /has\.helpers && !guided && !r\.orchestrates && r\.role !== listsUnder/.test(route));
  check('the list is state of this launch: a preset change puts the default back', /setListedEdit\(null\)/.test(route) && /listedEdit \?\? defaultListed\(personas\)/.test(route));
  check('an engine that cannot start helpers lists none', /has\.helpers \? \(\(thorough \? thoroughRoles : listedEdit\) \?\? defaultListed\(personas\)\) : \[\]/.test(route));
  check('a launch waits for a tier with no model, as it does for a row', /missingListed\.length === 0/.test(route) && /unresolvedListed\(listed, tiers\)/.test(route));
  const picker = readFileSync(new URL('./Pipeline.tsx', import.meta.url), 'utf8');
  check('the list can remove a role, change a tier and add one, and says how work is sent back', /withoutRole\(listed, l\.id\)/.test(picker) && /withTier\(listed, l\.id/.test(picker) && /withRole\(listed, e\.target\.value/.test(picker) && /sendBackWords\(\)/.test(picker));
  check('the role select shows the exact id it runs on, over the tiers, and picking it keeps it (Amendment 155)', /value=\{l\.model \?\? l\.tier\}/.test(picker) && /\{exact && !claudeCatalog\?\.some\(\(\{ id \}\) => id === exact\) && <option value=\{exact\}>\{exact\}<\/option>\}/.test(picker) && /withModel\(listed, l\.id, e\.target\.value\)/.test(picker));
  check('its row note still reads the role as its tier, as Amendment 147 has it', /rowOverrides\(\{ role: l\.id, model: l\.tier, does: '', brief: '' \}, pills, mode, personas\)/.test(picker));
  check('an empty helper list is visible and prevents launching or scheduling the pipeline',
    picker.includes('No helper roles selected.') && route.includes('Add at least one helper role to launch this pipeline.') &&
    /const canLaunch =[\s\S]*?pipelineBlocked === null/.test(route) && route.includes('const repeatBlocked = pipelineBlocked ??'));
  check('the words say what the daemon enforces: twice a lane, then it asks', /send a lane's work back/.test(sendBackWords()) && /at most 2 times, then it asks you/.test(sendBackWords()));

  // Both themes: the new rules use the measured tokens, and no colour of their own, and no status colour.
  const css = readFileSync(new URL('./spawn.css', import.meta.url), 'utf8');
  const mine = css.slice(css.indexOf('an orchestrated stack (Amendment 128)'), css.indexOf('moving a row up or down the stack (Amendment 99)'));
  const vars = [...mine.matchAll(/var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]!);
  const STATUS = ['live', 'need', 'fail', 'done', 'you', 'queue', 'idle'];
  check('the orchestrator\'s plan rules use ink and line tokens only: no hex, and not --live, --done, --need, --fail or --you', mine.length > 0 && !/#[0-9a-f]{3,8}\b/i.test(mine) && vars.every((v) => !STATUS.includes(v)) && ['ink2', 'line2'].every((v) => vars.includes(v)), [...new Set(vars)].join());
}

console.log('\n22 · (2)\'s branch picker: local branches, then the ones only on origin (Amendment 139)');
{
  const b = (name: string, o: Partial<BranchInfo> = {}): BranchInfo => ({
    name, head: 'abc', subject: 's', at: '2026-10-13T00:00:00Z', isTarget: false, ahead: 0, behind: 0,
    forkedAt: null, commits: [], worktree: null, jobId: null, live: false, upstream: null, ...o,
  });
  const res = {
    branches: [
      b('main', { isTarget: true, worktree: { path: '/p', uncommitted: 0 } }),
      b('conductor/job_x', { worktree: { path: '/p/.conductor/wt/job_x', uncommitted: 0 }, jobId: 'job_x', live: true }),
      b('topic/done', { worktree: { path: '/elsewhere', uncommitted: 2 } }),
      b('topic/free'),
    ],
    remoteOnly: ['feature/a', 'feature/b'],
  };
  const opts = branchOptions(res, ['main']);
  check('local branches first, in the order the daemon gives, then origin-only ones', opts.map((o) => `${o.from}:${o.value}`).join() === 'local:main,local:conductor/job_x,local:topic/done,local:topic/free,origin:feature/a,origin:feature/b', opts.map((o) => o.value).join());
  check('the default is marked as the default, and refused', opts[0]!.refused && /default branch/.test(opts[0]!.label));
  check('one an agent is on, and one checked out somewhere, say "(checked out)" and are refused', opts[1]!.refused && /\(checked out\)/.test(opts[1]!.label) && opts[2]!.refused && opts[2]!.label === '(checked out)');
  check('a free local branch is offered plainly', !opts[3]!.refused && opts[3]!.label === 'local');
  check('origin-only ones are labelled "on origin", and not refused', opts.slice(4).every((o) => o.label === 'on origin' && !o.refused));
  check('a daemon from before (no remoteOnly) gives the local ones only; no listing gives none', branchOptions({ branches: res.branches }, ['main']).length === 4 && branchOptions(null).length === 0);
  check('a name both local and in remoteOnly is listed once, as local', branchOptions({ branches: [b('x')], remoteOnly: ['x', 'y'] }).map((o) => `${o.from}:${o.value}`).join() === 'local:x,origin:y');
  check('the default is the project\'s, not the compared-with branch: a target that is not the default is offered', !branchOptions({ branches: [b('develop', { isTarget: true })] }, ['main'])[0]!.refused);
  check('the note for an origin-only pick says it will track origin', /tracks origin\/feature\/a/.test(pickedNote('feature/a', opts) ?? ''));
  check('the note for a checked-out pick says it will be refused; the default is left to branchProblem; anything else says nothing', /will be refused/.test(pickedNote(' topic/done ', opts) ?? '') && pickedNote('main', opts) === null && pickedNote('topic/free', opts) === null && pickedNote('brand/new', opts) === null);
  check('the list never holds a launch back: a checked-out pick is still a name methodReady takes', methodReady('named', 'topic/done', ['main']));

  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('the field is still free text, with the list as its datalist', /list="sp-branch-list"/.test(route) && /<datalist id="sp-branch-list">/.test(route) && /onChange=\{\(e\) => setBranchName\(e\.target\.value\)\}/.test(route));
  check('each option shows its label', /<option key=\{`\$\{o\.from\}:\$\{o\.value\}`\} value=\{o\.value\} label=\{o\.label\} \/>/.test(route));
  check('the branches are fetched when (2) is chosen and when the project changes', /const wantsBranches = method === 'named' && projectId !== null && isRepo !== false;/.test(route) && /getBranches\(projectId\)/.test(route) && /\}, \[wantsBranches, projectId\]\);/.test(route));
  check('the list is built from the project\'s default, as the name check is', /branchOptions\(branchList, refused\)/.test(route));
}

console.log('\n23 · a Custom setup can orchestrate, and saves the roles it lists (Amendment 142)');
{
  const tiersNow = { opus: 'us.anthropic.claude-opus-5', sonnet: 'us.anthropic.claude-sonnet-5', haiku: 'us.anthropic.claude-haiku-5' };
  const every = personasFrom(null);
  const orch = presetById(ORCHESTRATED_ID);
  const defaults = defaultListed(every);
  const specsOf = (p: Preset, listed: readonly ListedRole[], picks: Record<string, string> = {}) =>
    toAgentSpecs(orchestratedFor(p, listed), PERMISSIVE, 5, undefined, picks, tiersNow, {}, undefined, every, listed);
  const custom = (roles: CustomRole[]) => toPreset('custom', 'mine', roles, every);

  // One row at a time.
  const three: CustomRole[] = [
    { role: 'architect', brief: '', dependsOnRoles: [] },
    { role: 'developer', brief: '', dependsOnRoles: ['architect'] },
    { role: 'scribe', brief: '', dependsOnRoles: ['developer'] },
  ];
  const on1 = withOrchestrator(three, 1, true);
  check('ticking a row makes it the one that orchestrates', orchestratorRow(on1)?.role === 'developer' && on1.filter((r) => r.orchestrates).length === 1);
  const on2 = withOrchestrator(on1, 2, true);
  check('ticking another unticks the first: only one orchestrator', orchestratorRow(on2)?.role === 'scribe' && on2.filter((r) => r.orchestrates).length === 1 && !('orchestrates' in on2[1]!));
  const off = withOrchestrator(on2, 2, false);
  check('unticking it leaves the rows as they were, with no field at all', JSON.stringify(off) === JSON.stringify(three) && orchestratorRow(off) === undefined);
  check('two rows orchestrating is a problem, one sentence', customProblems([{ ...three[0]!, orchestrates: true }, { ...three[1]!, orchestrates: true }]).some((p) => /Only one agent can orchestrate/.test(p)) && customProblems(on1).length === 0);
  check('the rest of the rules keep the field: renaming, moving and removing a row', renameRole(on1, 1, 'builder')[1]!.orchestrates === true && moveRow(on1, 1, 0)[0]!.orchestrates === true && removeRole(on1, 0).find((r) => r.role === 'developer')!.orchestrates === true);

  // It becomes an orchestrated stack, launched as the preset is.
  const asPreset: CustomRole[] = [{ role: 'orchestrator', brief: orch.roles[0]!.brief, dependsOnRoles: [], orchestrates: true }];
  const sameModels = { orchestrator: tiersNow.opus };
  const mine = custom(asPreset);
  check('a Custom setup with a row that orchestrates is an orchestrated stack, and its row orchestrates', mine.orchestrated === true && mine.roles[0]!.orchestrates === true);
  check('without one it is as before: neither field', custom(three).orchestrated === undefined && !JSON.stringify(custom(three)).includes('orchestrat'));
  const fromPreset = specsOf(orch, defaults);
  const fromCustom = specsOf(mine, defaults, sameModels);
  check("the launch request from Custom is the preset's, field for field, for the same row and roles", JSON.stringify(fromCustom) === JSON.stringify(fromPreset), JSON.stringify(fromCustom).slice(0, 200));
  const bodyOf = (specs: AgentSpec[]) => JSON.parse(JSON.stringify(launchBody({ projectId: 'p', title: 'Build stack', prompt: 'Build it.', waitForInstructions: false, method: 'worktree', branch: '', preset: 'x', agents: specs, budgetUsd: jobBudgetUsd(5, specs.length, ALL_ON) }))) as { agents: unknown[] };
  check('and so is the body sent to POST /api/jobs', JSON.stringify(bodyOf(fromCustom).agents) === JSON.stringify(bodyOf(fromPreset).agents));
  check('with the helper cap and the roles on that row', fromCustom[0]!.helpers === 12 && fromCustom[0]!.helperRoles?.map((r) => r.id).join() === 'developer,validator,reviewer,scribe');
  const lighter = withTier(withoutRole(defaults, 'scribe'), 'developer', 'haiku');
  check('an edited list is sent the same way from either', JSON.stringify(specsOf(mine, lighter, sameModels)) === JSON.stringify(specsOf(orch, lighter)) && specsOf(mine, lighter, sameModels)[0]!.helpers === 9);

  // Beside other rows, only the orchestrating one changes.
  const mixed = custom(on1);
  const mixedSpecs = specsOf(mixed, defaults);
  const plainSpecs = specsOf(custom(three), defaults);
  check('in a setup of several, only the row that orchestrates takes the roles and the cap', mixedSpecs.filter((x) => x.helperRoles).length === 1 && mixedSpecs[1]!.helpers === 12 && mixedSpecs[1]!.helperRoles!.length === 4);
  check('and the other rows are sent exactly as they were', JSON.stringify(mixedSpecs[0]) === JSON.stringify(plainSpecs[0]) && JSON.stringify(mixedSpecs[2]) === JSON.stringify(plainSpecs[2]));
  const noneListed = orchestratedFor(mixed, []);
  check("with no role listed it keeps its rows, not the preset's architect, and nothing orchestrates", noneListed.roles.map((r) => r.role).join() === 'architect,developer,scribe' && !noneListed.orchestrated && noneListed.roles.every((r) => !r.orchestrates));
  check('and is launched exactly as the setup without the tick', JSON.stringify(specsOf(mixed, [])) === JSON.stringify(specsOf(custom(three), [])));
  check('an engine that cannot start helpers is sent neither', specsOn(mixedSpecs, { provider: 'copilot', caps: NONE, model: 'gpt-5', budgetTokens: null }).every((x) => !('helpers' in x) && !('helperRoles' in x)));

  // Saved, and read back.
  const saved1 = setupOf('pipe', on1, { scribe: 'claude-haiku-x' }, lighter);
  check('saving a setup whose row orchestrates saves the list too', JSON.stringify(saved1.listed) === JSON.stringify(lighter));
  check('saving one without keeps no list: it is saved as before', !('listed' in setupOf('plain', three, {}, defaults)));
  const back = parseSetups(withSetup([], saved1));
  check('it round-trips: the rows with the tick, the picks and the listed roles', back.length === 1 && JSON.stringify(back[0]) === JSON.stringify(saved1), JSON.stringify(back[0]));
  check('and launches as it did before it was saved', JSON.stringify(specsOf(custom(back[0]!.roles), back[0]!.listed!)) === JSON.stringify(specsOf(custom(on1), lighter)));
  check('a saved list beside other setups keeps to its own', parseSetups(withSetup(parseSetups(withSetup([], saved1)), setupOf('plain', three, {}, defaults))).map((x) => `${x.name}:${'listed' in x}`).join() === 'pipe:true,plain:false');

  // A setup saved before Amendment 142.
  const old = JSON.stringify([{ name: 'before', roles: [{ role: 'developer', brief: 'b', dependsOnRoles: [] }, { role: 'reviewer', brief: '', dependsOnRoles: ['developer'] }], models: { developer: 'claude-x' } }]);
  const was = parseSetups(old);
  const expected: SavedSetup = { name: 'before', roles: [{ role: 'developer', brief: 'b', dependsOnRoles: [] }, { role: 'reviewer', brief: '', dependsOnRoles: ['developer'] }], models: { developer: 'claude-x' } };
  check('an older saved setup loads as before: no tick, no list', JSON.stringify(was) === JSON.stringify([expected]) && !JSON.stringify(was).includes('orchestrat') && !JSON.stringify(was).includes('listed'));
  check('and launches as before: no helpers, no roles, whatever list the screen holds', JSON.stringify(specsOf(custom(was[0]!.roles), defaults)) === JSON.stringify(specsOf(custom(was[0]!.roles), [])) && !JSON.stringify(specsOf(custom(was[0]!.roles), defaults)).includes('helper'));
  check('and is written back as it was read', withSetup([], was[0]!) === JSON.stringify([expected]));

  // A broken or hand-edited setting.
  const messy = parseSetups(JSON.stringify([{
    name: 'messy',
    roles: [{ role: 'architect', brief: '', dependsOnRoles: [], orchestrates: true }, { role: 'developer', brief: '', dependsOnRoles: [], orchestrates: true }, { role: 'scribe', brief: '', dependsOnRoles: [], orchestrates: 'yes' }],
    models: {},
    listed: [{ id: 'developer', tier: 'sonnet' }, { id: 'developer', tier: 'opus' }, { id: 'Bad Name', tier: 'sonnet' }, { id: 'reviewer', tier: 'gpt' }, 'scribe', null, { id: 'validator', tier: 'haiku' }],
  }]))[0]!;
  check('two rows saved orchestrating read as one: the first', messy.roles.filter((r) => r.orchestrates).map((r) => r.role).join() === 'architect' && !('orchestrates' in messy.roles[2]!));
  check('a list entry that is not a role and a tier, or is there twice, is left out', JSON.stringify(messy.listed) === JSON.stringify([{ id: 'developer', tier: 'sonnet' }, { id: 'validator', tier: 'haiku' }]));
  const many = parseSetups(JSON.stringify([{ name: 'many', roles: [{ role: 'a', brief: '', dependsOnRoles: [], orchestrates: true }], models: {}, listed: Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, tier: 'sonnet' })) }]))[0]!;
  check('no more than the daemon takes', many.listed!.length === 8);
  const stray = parseSetups(JSON.stringify([{ name: 'stray', roles: [{ role: 'a', brief: '', dependsOnRoles: [] }], models: {}, listed: [{ id: 'developer', tier: 'sonnet' }] }]))[0]!;
  check('a list with no row that orchestrates is not read', !('listed' in stray));

  // What Spawn shows.
  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('the list goes under the Custom row that orchestrates, on an engine with helpers', /isCustom\s*\?\s*\(orchestratorRow\(custom\)\?\.role \?\? null\)/.test(route) && /!has\.helpers\s*\?\s*null/.test(route) && /listsRoles && r\.role === listsUnder && \(\s*<Pipeline/.test(route));
  check("the tick is offered only where helpers are, as the preset's list is", /orchestrable=\{has\.helpers\}/.test(route));
  check('saving takes the list, and loading puts it back (the default for one saved before)', /setupOf\(name, custom, ownPicks, listedEdit \?\? defaultListed\(personas\), codexModels\)/.test(route) && /setListedEdit\(s\.listed \? \[\.\.\.s\.listed\] : null\)/.test(route));
  check('the pipeline launch guard covers a Custom row that opts into orchestration', route.includes('ownRows.orchestrated && !stacked'));
  const editor = readFileSync(new URL('./CustomSetup.tsx', import.meta.url), 'utf8');
  check('each Custom row has the tick, which sets one orchestrator through withOrchestrator', /\{orchestrable && \(\s*<label className="sp-corch"/.test(editor) && /onChange=\{\(e\) => onChange\(withOrchestrator\(roles, i, e\.target\.checked\)\)\}/.test(editor) && /checked=\{r\.orchestrates === true\}/.test(editor));
  const picker = readFileSync(new URL('./Pipeline.tsx', import.meta.url), 'utf8');
  check('the shared picker identifies an empty helper list', picker.includes('No helper roles selected.'));
  const css = readFileSync(new URL('./spawn.css', import.meta.url), 'utf8');
  const at = css.indexOf('.sp-corch {');
  const tick = at === -1 ? '' : css.slice(at, css.indexOf('}', at));
  check("the tick's rule uses ink tokens only: no hex, no status colour", tick.length > 0 && !/#[0-9a-f]{3,8}\b/i.test(tick) && [...tick.matchAll(/var\(--([a-z0-9-]+)\)/g)].every((m) => !['live', 'need', 'fail', 'done', 'you', 'queue', 'idle'].includes(m[1]!)));
}

console.log('\n24 · when done: commit, test, merge, push and clean up, launch options (Amendments 144, 219)');
{
  check('five pills, in the order they run, with their words, all off by default',
    WHEN_DONE_PILLS.map((p) => p.label).join() === 'commit,test,merge,push,clean up' && WHEN_DONE_PILLS.every((p) => defaultPills()[p.id] === false) && !PILLS.some((p) => p.id === 'mergeWhenDone'));
  check("each hint says what it never does, and that it's for worktree jobs only",
    /never amends/.test(WHEN_DONE_HINTS.commit) && /never changes the command/.test(WHEN_DONE_HINTS.test) && /never resolves/.test(WHEN_DONE_HINTS.merge) &&
      /never force-pushes/.test(WHEN_DONE_HINTS.push) && /never removes an unmerged branch, and never removes the agent/.test(WHEN_DONE_HINTS.cleanup) &&
      WHEN_DONE_PILLS.every((p) => p.hint === WHEN_DONE_HINTS[p.step] && /Worktree jobs only\./.test(p.hint)));
  const id = (step: string): string => WHEN_DONE_PILLS.find((p) => p.step === step)!.id;
  const off = toAutonomy(defaultPills(), 5);
  const pills = { ...defaultPills(), [id('commit')]: true, [id('push')]: true };
  const on = toAutonomy(pills, 5);
  check('off, the autonomy has no such field: as before', !('whenDone' in off) && !('mergeWhenDone' in off));
  check('on, it carries the steps that are on, and no tool list changes', JSON.stringify(on.whenDone) === '{"commit":true,"push":true}' && JSON.stringify(on.allowedTools) === JSON.stringify(off.allowedTools) && JSON.stringify(on.disallowedTools) === JSON.stringify(off.disallowedTools) && on.mode === off.mode, JSON.stringify(on.whenDone));
  const specs = toAgentSpecs(presetById('full'), pills, 5);
  check('every agent of the launch gets them, a reading role too', specs.length > 1 && specs.every((x) => x.autonomy.whenDone?.commit === true && x.autonomy.whenDone?.push === true), specs.map((x) => `${x.role}:${JSON.stringify(x.autonomy.whenDone)}`).join(','));
  check('a job in the project\'s own folder launches with none of them', !('whenDone' in toAutonomy(withoutWhenDone(pills), 5)));
  const saved = launchDefaults((k) => (k === LAUNCH_KEYS.pills ? JSON.stringify(pills) : null));
  check('Settings → What Spawn starts from keeps them, as it keeps every pill', saved.pills[id('commit')] === true && saved.pills[id('push')] === true && saved.pills[id('merge')] === false);
  const older = launchDefaults((k) => (k === LAUNCH_KEYS.pills ? JSON.stringify({ allowBash: true, mergeWhenDone: true }) : null));
  check('a set saved with Amendment 144\'s "merge into main and clean up" reads as merge and clean up', older.pills[id('merge')] === true && older.pills[id('cleanup')] === true && older.pills[id('commit')] === false && older.pills['allowBash'] === true);
  const oldest = launchDefaults((k) => (k === LAUNCH_KEYS.pills ? JSON.stringify({ allowBash: true }) : null));
  check('a set from before either reads them as off', WHEN_DONE_PILLS.every((p) => oldest.pills[p.id] === false));
  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('Spawn draws them in a row of their own after "WHEN DONE, CONDUCTOR WILL →", beside the guardrail rows',
    /<span className="ui-lab">WHEN DONE, CONDUCTOR WILL →<\/span>\s*\{WHEN_DONE_PILLS\.map\(\(p\) => \{/.test(route) && route.indexOf('{WHEN_DONE_PILLS.map') > route.indexOf('<GrantControls') && route.indexOf('<GrantControls') > route.indexOf('>GUARDRAILS</span>'));
  check("shut, saying why, when the method doesn't make its own worktree, and what launches has none",
    /const ownsFolder = isolationOf\(method\) === 'worktree';/.test(route) && /ownsFolder \? pills : withoutWhenDone\(pills\)/.test(route) &&
      /const why = !ownsFolder \? WHEN_DONE_NEEDS_WORKTREE : noCommand \? NO_TEST_COMMAND_TITLE : p\.hint;/.test(route) && /disabled=\{shut\}\s*title=\{why\}/.test(route) &&
      isolationOf('in_place') !== 'worktree' && isolationOf('named') === 'worktree' && isolationOf('worktree') === 'worktree');
  check('Test shut, with its title, for a project with no test command', /const noCommand = p\.step === 'test' && !selected\?\.testCommand\?\.trim\(\);/.test(route) && NO_TEST_COMMAND_TITLE === "set a test command on the project's Edit first");
  check('the toAutonomy and toAgentSpecs of the launch are from those pills', /toAutonomy\(launchPills,/.test(route) && /toAgentSpecs\(preset, launchPills,/.test(route));
  const css = readFileSync(new URL('./spawn.css', import.meta.url), 'utf8');
  const shut = css.slice(css.indexOf('.sp-pill.is-step:disabled {'));
  check('a shut step is dashed in --ink3, not faded, so its words clear 4.5:1', /opacity: 1;/.test(shut) && /color: var\(--ink3\);/.test(shut) && /border-style: dashed;/.test(shut));
  check('the worktree title says to pick a new branch', /Pick a new branch/.test(WHEN_DONE_NEEDS_WORKTREE));
  const settings = readFileSync(new URL('../settings/route.tsx', import.meta.url), 'utf8');
  check('and Settings has them too', /\{PILLS\.map\(\(p\) => \(/.test(settings) && /\{WHEN_DONE_PILLS\.map\(\(p\) => \(/.test(settings));
}

console.log('\n25 · what you click is what runs: a persona does not change the guardrails, and a pinned row says so (Amendment 147)');
{
  const every = personasFrom(null);
  const arch = toPreset('custom', 'c', [{ role: 'architect', brief: '', dependsOnRoles: [] }], every);
  const archRow = arch.roles[0]!;
  check('a Custom row called architect takes the architect persona, as before', archRow.persona === 'architect');
  const push = toAgentSpecs(arch, { ...defaultPills(), allowPush: true }, 5, 'high', {}, {}, {}, 'auto', every)[0]!;
  check('allow git push clicked on: no deny on git push, whatever the persona says', !push.autonomy.disallowedTools.includes('Bash(git push:*)'), JSON.stringify(push.autonomy));
  const quiet = toAgentSpecs(arch, { ...defaultPills(), allowBash: false }, 5, 'high', {}, {}, {}, 'auto', every)[0]!;
  check('allow network off: no WebFetch or WebSearch allowed, and both denied', !quiet.autonomy.allowedTools.includes('WebFetch') && !quiet.autonomy.allowedTools.includes('WebSearch') && quiet.autonomy.disallowedTools.includes('WebFetch'), JSON.stringify(quiet.autonomy));
  check('run shell unattended off: no Bash allowed', !quiet.autonomy.allowedTools.includes('Bash'), JSON.stringify(quiet.autonomy));
  check("so the row's autonomy is the launch's, exactly", JSON.stringify(quiet.autonomy) === JSON.stringify(toAutonomy({ ...defaultPills(), allowBash: false }, 5, 'high', 'auto')));
  const full = toAgentSpecs(presetById('full'), defaultPills(), 5, 'high', {}, {}, {}, 'auto', every);
  check("a preset's architect takes the pills too", JSON.stringify(full.find((x) => x.role === 'architect')!.autonomy) === JSON.stringify(toAutonomy(defaultPills(), 5, 'high', 'auto')));

  const reviewer = full.find((x) => x.role === 'reviewer')!;
  check('a reviewer is still read-only under auto: write tools denied, mode "ask me"', WRITE_TOOLS.every((t) => reviewer.autonomy.disallowedTools.includes(t)) && reviewer.autonomy.mode === 'default', JSON.stringify(reviewer.autonomy));
  const loose = toAgentSpecs(presetById('full'), { ...PERMISSIVE, mcp: true }, 5, 'high', {}, {}, {}, 'auto', every).find((x) => x.role === 'reviewer')!;
  check('and with every pill on, no unattended shell or MCP', !loose.autonomy.allowedTools.includes('Bash') && !loose.autonomy.allowedTools.includes('mcp__*'), JSON.stringify(loose.autonomy));
  check('rowAutonomy is what toAgentSpecs sends', presetById('full').roles.every((r, i) => JSON.stringify(rowAutonomy(r, defaultPills(), 5, 'high', 'auto', every)) === JSON.stringify(full[i]!.autonomy)));

  const listed: ListedRole[] = [{ id: 'developer', tier: 'sonnet' }, { id: 'reviewer', tier: 'opus' }, { id: 'architect', tier: 'opus' }];
  const orch: Preset = { id: 'custom', label: 'c', roles: [{ ...archRow, orchestrates: true }] };
  const pills = { ...defaultPills(), allowPush: true, allowBash: true, mcp: true };
  const [o] = toAgentSpecs(orch, pills, 5, 'max', {}, { opus: 'o', sonnet: 's' }, {}, 'auto', every, listed);
  const roles = o!.helperRoles ?? [];
  const role = (id: string) => roles.find((r) => r.id === id)!;
  check('the roles it may start follow the same rules: the architect and developer run as clicked', ['developer', 'architect'].every((id) => JSON.stringify(role(id).autonomy) === JSON.stringify(toAutonomy(pills, 5, 'max', 'auto'))), JSON.stringify(roles.map((r) => r.autonomy)));
  check('and the orchestrator itself', JSON.stringify(o!.autonomy) === JSON.stringify(toAutonomy(pills, 5, 'max', 'auto')));
  check('a listed reviewer is pinned read-only', WRITE_TOOLS.every((t) => role('reviewer').autonomy.disallowedTools.includes(t)) && role('reviewer').autonomy.mode === 'default' && !role('reviewer').autonomy.allowedTools.includes('Bash'));
  check('effort reaches every spec and every listed role', o!.autonomy.effort === 'max' && roles.every((r) => r.autonomy.effort === 'max'));
  check('the mode reaches every writing spec and role; a reading one under plan stays plan', roles.filter((r) => r.id !== 'reviewer').every((r) => r.autonomy.mode === 'auto') &&
    toAgentSpecs(presetById('full'), defaultPills(), 5, 'low', {}, {}, {}, 'plan', every).every((x) => x.autonomy.mode === 'plan' && x.autonomy.effort === 'low'));

  const devRow = presetById('full').roles.find((r) => r.role === 'developer')!;
  const revRow = presetById('full').roles.find((r) => r.role === 'reviewer')!;
  check('rowOverrides: nothing for a writing row, whatever is clicked', rowOverrides(devRow, PERMISSIVE, 'bypassPermissions', every) === null && rowOverrides(archRow, defaultPills(), 'auto', every) === null && rowOverrides(devRow, defaultPills(), undefined) === null);
  const said = rowOverrides(revRow, { ...PERMISSIVE, mcp: true }, 'auto', every);
  check('and for a reading one, why and each thing that changed', said === 'reads only (reviewer): no file edits, read-only shell only, no MCP, mode ask me', said ?? 'null');
  const shellOff = { ...defaultPills(), allowBash: false };
  check('only what changed: plan stays plan, and the shell that asked now runs its read-only commands unasked (Amendment 148)', rowOverrides(revRow, shellOff, 'plan', every) === 'reads only (reviewer): no file edits, read-only shell unattended', rowOverrides(revRow, shellOff, 'plan', every) ?? 'null');
  check('under the defaults, the shell that runs unattended is read-only shell only for a reading row (Amendment 175)', rowOverrides(revRow, defaultPills(), 'plan', every) === 'reads only (reviewer): no file edits, read-only shell only', rowOverrides(revRow, defaultPills(), 'plan', every) ?? 'null');
  const reading = personasFrom(withPersona(null, { ...personaFor(every, 'scribe')!, tools: { write: false } }));
  const scribeRow = presetById('full').roles.find((r) => r.role === 'scribe')!;
  check('a reading persona is named as the reason', rowOverrides(scribeRow, shellOff, 'acceptEdits', reading) === 'reads only (scribe persona): no file edits, read-only shell unattended, mode ask me', rowOverrides(scribeRow, shellOff, 'acceptEdits', reading) ?? 'null');

  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  const pipe = readFileSync(new URL('./Pipeline.tsx', import.meta.url), 'utf8');
  check('the plan rows and the listed roles show it', /rowOverrides\(r, pills, mode, personas\)/.test(route) && /className="sp-rownote"/.test(route) && /rowOverrides\(\{ role: l\.id/.test(pipe) && /pills=\{pills\}/.test(route));

  // A job's "+ agent" too: a persona's shell, push, network and MCP don't change the sibling's autonomy.
  const ag: Agent = {
    id: 'd', jobId: 'j', projectId: 'p', role: 'developer', model: 'm', sdkSessionId: null, status: 'queued', blockMode: null,
    costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], startedAt: null, endedAt: null,
    autonomy: { mode: 'auto', allowedTools: ['Read', 'Glob', 'Grep'], disallowedTools: ['WebFetch', 'WebSearch'], budgetUsd: 25, effort: 'high' },
  };
  const added = addedAutonomy([ag], 'architect-2', personaFor(every, 'architect'), { usd: 3 });
  check("+ agent with the architect persona keeps the job's rules: no Bash, no push deny, network still denied", JSON.stringify({ ...added, budgetUsd: 25 }) === JSON.stringify(ag.autonomy), JSON.stringify(added));

  // The Full preset's architect, resolved by role name rather than a Custom row, also follows
  // the push pill despite the architect persona's own push: false (Amendment 147).
  const fullArch = toAgentSpecs(presetById('full'), { ...defaultPills(), allowPush: true }, 5, 'high', {}, {}, {}, 'auto', every).find((x) => x.role === 'architect')!;
  check("the Full preset's architect, taken by role name, also follows the push pill, not the persona's push:false", !fullArch.autonomy.disallowedTools.includes('Bash(git push:*)'), JSON.stringify(fullArch.autonomy));

  // MCP on and off, for a writing persona that stores a conflicting mcp field: the pill decides, the persona's own value is never read (Amendment 147).
  const mcpStored = personasFrom(withPersona(null, { ...personaFor(every, 'developer')!, tools: { mcp: false } }));
  const mcpBase = toPreset('custom', 'c', [{ role: 'developer', brief: '', dependsOnRoles: [] }], mcpStored);
  const mcpOn = toAgentSpecs(mcpBase, { ...defaultPills(), mcp: true }, 5, undefined, {}, {}, {}, undefined, mcpStored)[0]!;
  const mcpOff = toAgentSpecs(mcpBase, defaultPills(), 5, undefined, {}, {}, {}, undefined, mcpStored)[0]!;
  check('a writing persona that stores mcp:false still follows the mcp pill both ways', mcpOn.autonomy.allowedTools.includes('mcp__*') && !mcpOff.autonomy.allowedTools.includes('mcp__*'), JSON.stringify({ on: mcpOn.autonomy.allowedTools, off: mcpOff.autonomy.allowedTools }));

  // A reviewer alone, under mode plan, keeps plan — isolated from the bundled check above.
  const planReviewer = toAgentSpecs(presetById('full'), defaultPills(), 5, 'high', {}, {}, {}, 'plan', every).find((x) => x.role === 'reviewer')!;
  check('a reviewer alone, under mode plan, keeps plan rather than being forced to default', planReviewer.autonomy.mode === 'plan', planReviewer.autonomy.mode);

  // A Custom row with persona: '' (none) on a reading role is pinned by the role name alone.
  const noPersonaRow = toPreset('custom', 'c', [{ role: 'reviewer', brief: '', dependsOnRoles: [], persona: '' }], every).roles[0]!;
  check("a Custom row named reviewer with persona: '' (none) is still pinned, by its role name", personaOf(noPersonaRow, every) === undefined && readsOnly(noPersonaRow, every) && WRITE_TOOLS.every((t) => rowAutonomy(noPersonaRow, PERMISSIVE, 5, undefined, 'auto', every).disallowedTools.includes(t)));
  // A writing role (developer) given a write:false persona is pinned too, same as a reading role.
  const devReading = personasFrom(withPersona(null, { ...personaFor(every, 'developer')!, tools: { write: false } }));
  const pinnedDev = rowAutonomy(devRow, PERMISSIVE, 5, undefined, 'auto', devReading);
  check('a writing role (developer) given a write:false persona is pinned too: write tools denied, mode ask me, no unattended shell', WRITE_TOOLS.every((t) => pinnedDev.disallowedTools.includes(t)) && pinnedDev.mode === 'default' && !pinnedDev.allowedTools.includes('Bash'), JSON.stringify(pinnedDev));
}

console.log('\n26 · the developer on opus, every other role but the architect on sonnet, and a reading role runs read-only shell unasked (Amendment 148)');
{
  const every = personasFrom(null);
  const OPUS_ROLES = ['architect', 'orchestrator', 'developer', 'marketing'];
  const offTier = PRESETS.flatMap((p) => p.roles.filter((r) => r.model !== (OPUS_ROLES.includes(r.role) ? 'opus' : 'sonnet')).map((r) => `${p.id}/${r.role}=${r.model}`));
  check('every preset row: architect, orchestrator and developer on opus, every other role on sonnet', offTier.length === 0, offTier.join(' '));
  const offPersona = BUILT_IN_PERSONAS.filter((p) => p.model !== (OPUS_ROLES.includes(p.id) ? 'opus' : 'sonnet')).map((p) => `${p.id}=${p.model}`);
  check('every built-in persona likewise: architect, developer and marketing on opus, the other five on sonnet', offPersona.length === 0 && BUILT_IN_PERSONAS.length === 8, offPersona.join(' '));
  check('the tier hints say so: opus for the architect and the developer, sonnet for the rest', /architect and the developer/.test(TIER_HINTS.opus) && /every other role/.test(TIER_HINTS.sonnet) && !/judge/.test(TIER_HINTS.opus));
  check('the roles an orchestrated pipeline lists take the same tiers', defaultListed(every).map((r) => `${r.id}:${r.tier}`).join() === 'developer:opus,validator:sonnet,reviewer:sonnet,scribe:sonnet');

  // The allowlist itself: nothing on it can write a file or run another program.
  const NEVER = ['sed', 'find', 'rg', 'sort', 'uniq', 'file', 'tee', 'xargs', 'make', 'pnpm', 'npm', 'npx', 'node', 'sh', 'bash', 'env', 'rm', 'mv', 'cp', 'touch', 'chmod', 'git checkout', 'git reset', 'git stash', 'git commit', 'git push', 'git restore', 'git switch', 'git clean', 'git apply', 'git am', 'git merge', 'git rebase', 'git branch', 'git tag', 'git add', 'git rm', 'git mv', 'git config', 'git -C', 'git -c'];
  const commandOf = (rule: string): string => /^Bash\((.*?)(?::\*)?\)$/.exec(rule)?.[1] ?? rule;
  check('the read-only commands are Bash rules, each once', READ_ONLY_BASH.every((t) => /^Bash\([^()]+\)$/.test(t)) && new Set(READ_ONLY_BASH).size === READ_ONLY_BASH.length);
  check('and none can write or run something else: no sed (not even -n), find, rg, sort, uniq, file, tee, xargs, make, test runner, or git that changes anything', READ_ONLY_BASH.every((t) => !NEVER.some((n) => commandOf(t) === n || commandOf(t).startsWith(`${n} `))), READ_ONLY_BASH.join(' '));
  check('the reviewer gets what it reads with: git status, diff, log, show and blame, grep, cat, head, tail, ls, wc, diff, stat, pwd', ['git status', 'git diff', 'git log', 'git show', 'git blame', 'grep', 'cat', 'head', 'tail', 'ls', 'wc', 'diff', 'stat'].every((c) => READ_ONLY_BASH.includes(`Bash(${c}:*)`)) && READ_ONLY_BASH.includes('Bash(pwd)'));
  check('the one way they could write, --output on git diff, log and show, is denied', ['diff', 'log', 'show'].every((c) => READ_ONLY_BASH_DENIED.includes(`Bash(git ${c} *--output*)`)) && READ_ONLY_BASH_DENIED.length === 3);

  // Every reading role, every way it is launched.
  const pinnedRight = (a: Agent['autonomy']): boolean =>
    !a.allowedTools.includes('Bash') && !a.allowedTools.includes('mcp__*') &&
    READ_ONLY_BASH.every((t) => a.allowedTools.filter((x) => x === t).length === 1) &&
    WRITE_TOOLS.every((t) => a.disallowedTools.includes(t)) && READ_ONLY_BASH_DENIED.every((t) => a.disallowedTools.includes(t)) &&
    (a.mode === 'default' || a.mode === 'plan');
  for (const pills of [defaultPills(), { ...PERMISSIVE, mcp: true }]) {
    for (const mode of [undefined, 'auto', 'plan', 'bypassPermissions'] as const) {
      const specs = PRESETS.flatMap((p) => toAgentSpecs(p, pills, 5, undefined, {}, {}, {}, mode, every));
      const readers = specs.filter((x) => isReadOnlyRole(x.role));
      check(`shell ${pills['allowBash'] ? 'on' : 'off'}, mode ${mode ?? 'from the pills'}: the reviewer, debugger and analyst each run read-only shell unasked, ask before any other, write nothing`,
        ['reviewer', 'debugger', 'analyst'].every((r) => readers.some((x) => x.role === r)) && readers.every((x) => pinnedRight(x.autonomy)), JSON.stringify(readers.map((x) => x.autonomy)));
      check(`  and no writing role gets the read-only list in its place`, specs.filter((x) => !isReadOnlyRole(x.role)).every((x) => !x.autonomy.allowedTools.some((t) => t.startsWith('Bash(')) && !READ_ONLY_BASH_DENIED.some((t) => x.autonomy.disallowedTools.includes(t))));
    }
  }
  const scribeReads = personasFrom(withPersona(null, { ...personaFor(every, 'scribe')!, tools: { write: false } }));
  const scribe = toAgentSpecs(presetById('full'), PERMISSIVE, 5, undefined, {}, {}, {}, 'auto', scribeReads).find((x) => x.role === 'scribe')!;
  check('a write:false persona gets the same read-only shell', pinnedRight(scribe.autonomy), JSON.stringify(scribe.autonomy));
  const orchRow: Preset = { id: 'custom', label: 'c', roles: [{ role: 'orchestrator', model: 'opus', does: '', brief: '', persona: 'architect', orchestrates: true }] };
  const [orch] = toAgentSpecs(orchRow, PERMISSIVE, 5, undefined, {}, { opus: 'o', sonnet: 's' }, {}, 'auto', every, [...defaultListed(every), { id: 'debugger', tier: 'sonnet' }, { id: 'analyst', tier: 'sonnet' }]);
  const [marketingLead] = toAgentSpecs(orchRow, PERMISSIVE, 5, undefined, {}, { opus: 'o', sonnet: 's' }, {}, 'auto', every, withRole(defaultListed(every), 'marketing', every));
  const helper = marketingLead?.helperRoles?.find((r) => r.id === 'marketing');
  check('an optional Marketing helper launches on Opus with its prompt and normal permissions',
    helper?.model === 'o' && helper.systemPrompt === personaFor(every, 'marketing')?.systemPrompt &&
    !helper.autonomy.disallowedTools.includes('Write'));
  const listedReaders = (orch!.helperRoles ?? []).filter((r) => isReadOnlyRole(r.id));
  check('so do the reading roles an orchestrator may start', listedReaders.map((r) => r.id).join() === 'reviewer,debugger,analyst' && listedReaders.every((r) => pinnedRight(r.autonomy)), JSON.stringify(listedReaders.map((r) => r.autonomy)));
  check('and the daemon still takes every one as read-only', listedReaders.every((r) => readOnlyRefusal(r.id, r.autonomy) === null));

  // An agent added to a running job.
  const ag = (id: string, role: string, autonomy: Agent['autonomy']): Agent => ({
    id, jobId: 'j', projectId: 'p', role, model: 'm', sdkSessionId: null, status: 'queued', blockMode: null,
    costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], startedAt: null, endedAt: null, autonomy,
  });
  const writerRope = toAutonomy(PERMISSIVE, 5, undefined, 'acceptEdits');
  const readerRope = rowAutonomy({ role: 'reviewer', model: 'sonnet', does: '', brief: '' }, PERMISSIVE, 5, undefined, 'auto', every);
  const fromWriter = addedAutonomy([ag('d', 'developer', writerRope)], 'debugger', undefined, { usd: 3 });
  const fromReader = addedAutonomy([ag('d', 'developer', writerRope), ag('r', 'reviewer', readerRope)], 'analyst', undefined, { usd: 3 });
  check('a reading role added to a running job gets it, from a writer template', pinnedRight(fromWriter), JSON.stringify(fromWriter));
  check('and from a reader template, without listing anything twice', pinnedRight(fromReader) && new Set(fromReader.disallowedTools).size === fromReader.disallowedTools.length, JSON.stringify(fromReader));
  const writerAdded = addedAutonomy([ag('r', 'reviewer', readerRope), ag('d', 'developer', writerRope)], 'tester', undefined, { usd: 3 });
  check('a writer added beside a reader takes the writer, not the read-only list', !writerAdded.allowedTools.some((t) => t.startsWith('Bash(')) && writerAdded.allowedTools.includes('Bash'), JSON.stringify(writerAdded));

  const inspector = readFileSync(new URL('../agent/inspector.tsx', import.meta.url), 'utf8');
  check("an agent's inspector counts the allowed shell rules beside \"asks\"", /p === 'asks' \? scopedRules\(autonomy\.allowedTools, tool\)/.test(inspector) && /allowed \{allowedSome\.length === 1 \? 'rule' : 'rules'\}/.test(inspector));
  check('the summary says a reading role runs some shell unasked and asks before the rest', describeAutonomy(readerRope).includes('runs some shell commands unattended, asks before the rest') && describeAutonomy(writerRope).includes('runs shell unattended') && describeAutonomy(toAutonomy({ ...defaultPills(), allowBash: false }, 5)).includes('asks before shell'));
}

console.log('\n27 · an orchestrated stack chooses its helpers in all, and sends work back per lane (Amendment 151)');
{
  const every = personasFrom(null);
  const orch = presetById(ORCHESTRATED_ID);
  const four = defaultListed(every);
  const specsWith = (listed: readonly ListedRole[], inAll?: number) =>
    toAgentSpecs(orchestratedFor(orch, listed), defaultPills(), 5, undefined, {}, {}, {}, undefined, every, listed, inAll);

  check('the choices run from one per role to the default one at a time, then in fours to 48', JSON.stringify(helperChoices(four)) === JSON.stringify([4, 5, 6, 7, 8, 9, 10, 11, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48]) && PIPELINE_HELPERS_MAX === 48, JSON.stringify(helperChoices(four)));
  check('and with one role, from 1 to 48; with none, no choice', helperChoices(four.slice(0, 1))[0] === 1 && helperChoices(four.slice(0, 1)).at(-1) === 48 && helperChoices([]).length === 0);
  check('nothing chosen is helperCapFor the list, as before', helpersInAll(four, null) === helperCapFor(four) && helpersInAll(four, null) === 12 && helpersInAll(four.slice(0, 2), null) === 6);
  check('a choice is kept, within one per role and 48', helpersInAll(four, 20) === 20 && helpersInAll(four, 99) === 48 && helpersInAll(four, 1) === 4);
  check('what is chosen is sent as helpers', specsWith(four, 20)[0]!.helpers === 20 && specsWith(four, 48)[0]!.helpers === 48);
  check('and with none chosen, the default, so a launch that does not choose is as it was', specsWith(four)[0]!.helpers === 12 && specsWith(four, helpersInAll(four, null))[0]!.helpers === 12);
  check('a row that does not orchestrate is not given it', toAgentSpecs(presetById('full'), defaultPills(), 5, undefined, {}, {}, {}, undefined, every, four, 20).every((x) => x.helpers === undefined));

  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  const picker = readFileSync(new URL('./Pipeline.tsx', import.meta.url), 'utf8');
  check('Spawn shows a "helpers in all" select on the listed roles, styled as the helpers picker', /className="ui-select sp-helpers sp-pipe-helpers"/.test(picker) && /aria-label="Helpers in all"/.test(picker) && /helperChoices\(listed\)/.test(picker) && /in all/.test(picker) && /onHelpers\(Number\(e\.target\.value\)\)/.test(picker));
  check('it defaults to helperCapFor and is sent as helpers', /const inAll = helpersInAll\(listed, thorough \? thoroughCap : pipeHelpers\)/.test(route) && /toAgentSpecs\(preset, launchPills, budgetPerAgent, effort, picks, tiers, helpers, launchMode, personas, listed, inAll\)/.test(route) && /helpers=\{inAll\}/.test(route) && /onHelpers=\{thorough \? setThoroughCap : setPipeHelpers\}/.test(route));
  check('it is kept for the launch as the per-role helpers are: a preset change puts the default back', /useState<number \| null>\(null\)/.test(route) && /setHelpers\(\{\}\);\s*setListedEdit\(null\);\s*setPipeHelpers\(null\);/.test(route));
  check('a Custom setup that orchestrates shows the same, under its row', /listsRoles && r\.role === listsUnder && \(\s*<Pipeline[\s\S]*?helpers=\{inAll\}/.test(route));
  check('the plan\'s words say lanes: a role and a name, sent back at most twice each', /Each piece of work is a lane, a role and a name/.test(sendBackWords()) && /send a lane's work back/.test(sendBackWords()) && !/send a role's work back/.test(sendBackWords()));
}

console.log('\n28 · every agent runs shell unattended by default, except a reading role, and git push stays denied (Amendment 175)');
{
  const every = personasFrom(null);
  const specs = toAgentSpecs(presetById('full'), defaultPills(), 5, 'high', {}, {}, {}, DEFAULT_MODE, every);
  const writers = specs.filter((x) => !isReadOnlyRole(x.role));
  const readers = specs.filter((x) => isReadOnlyRole(x.role));
  check('the shell pill is on by default', defaultPills()['allowBash'] === true && BUILT_IN.pills['allowBash'] === true);
  check('a default launch allows Bash outright for every writing role, so no command waits for you', writers.length > 0 && writers.every((x) => x.autonomy.allowedTools.includes('Bash') && toolPolicy(x.autonomy, 'Bash') === 'allowed'), JSON.stringify(writers.map((x) => x.autonomy.allowedTools)));
  check('and its summary says so', writers.every((x) => describeAutonomy(x.autonomy).includes('runs shell unattended')));
  check(
    'a reading role still is not given it: no bare Bash, exactly the read-only commands, the write tools denied',
    readers.length > 0 && readers.every((x) => !x.autonomy.allowedTools.includes('Bash') && JSON.stringify(x.autonomy.allowedTools.filter((t) => t.startsWith('Bash'))) === JSON.stringify(READ_ONLY_BASH) && READ_ONLY_BASH_DENIED.every((t) => x.autonomy.disallowedTools.includes(t)) && WRITE_TOOLS.every((t) => x.autonomy.disallowedTools.includes(t))),
    JSON.stringify(readers.map((x) => x.autonomy)),
  );
  check('and the daemon takes it as read-only (readOnlyRefusal), while a writer\'s default rope it would refuse for a reader', readers.every((x) => readOnlyRefusal(x.role, x.autonomy) === null) && readOnlyRefusal('reviewer', toAutonomy(defaultPills(), 5, 'high', DEFAULT_MODE)) !== null);
  check('a reading persona on a writing role is pinned the same', (() => {
    const reading = personasFrom(withPersona(null, { ...personaFor(every, 'scribe')!, tools: { write: false } }));
    const scribe = toAgentSpecs(presetById('full'), defaultPills(), 5, 'high', {}, {}, {}, DEFAULT_MODE, reading).find((x) => x.role === 'scribe')!;
    return !scribe.autonomy.allowedTools.includes('Bash') && READ_ONLY_BASH.every((t) => scribe.autonomy.allowedTools.includes(t));
  })());
  check('git push stays denied without allow push, for every role', specs.every((x) => x.autonomy.disallowedTools.includes('Bash(git push:*)')), JSON.stringify(specs.map((x) => x.autonomy.disallowedTools)));
  check('and only allow push lifts it', toAgentSpecs(presetById('full'), { ...defaultPills(), allowPush: true }, 5, 'high', {}, {}, {}, DEFAULT_MODE, every).every((x) => !x.autonomy.disallowedTools.includes('Bash(git push:*)')));
  check('the pill turned off still means asking', !toAutonomy({ ...defaultPills(), allowBash: false }, 5).allowedTools.includes('Bash'));
  const added = addedAutonomy([], 'tester', undefined, { usd: 3 });
  const addedReader = addedAutonomy([], 'reviewer', undefined, { usd: 3 });
  check('an agent added to a job with nobody takes Spawn\'s defaults: a writer has Bash, a reader the read-only list', added.allowedTools.includes('Bash') && added.disallowedTools.includes('Bash(git push:*)') && !addedReader.allowedTools.includes('Bash') && READ_ONLY_BASH.every((t) => addedReader.allowedTools.includes(t)), JSON.stringify({ added, addedReader }));
}

console.log('\n29 · "one agent" launches the role and persona you pick, remembered per project (Amendment 179)');
{
  const every = personasFrom(null);
  const own = { ...personaFor(every, 'developer')!, id: 'persona-1', name: 'Tester', builtIn: false, systemPrompt: 'You test things.', skills: ['javascript-typescript-jest'], tools: {} };
  const withTester = personasFrom(withPersona(null, own));
  const launch = (pick: Parameters<typeof singlePreset>[0], personas = every) =>
    toAgentSpecs(singlePreset(pick), defaultPills(), 5, 'high', {}, {}, {}, DEFAULT_MODE, personas);

  check('nothing stored is a developer, the preset as it is', JSON.stringify(parseSingle(null, every)) === JSON.stringify(DEFAULT_SINGLE) && JSON.stringify(singlePreset(DEFAULT_SINGLE)) === JSON.stringify(presetById(SINGLE_ID)));
  const dflt = launch(DEFAULT_SINGLE);
  const dev = personaFor(every, 'developer')!;
  check('so the default launches one developer on opus with no brief, as the developer persona with Bash', dflt.length === 1 && dflt[0]!.role === 'developer' && dflt[0]!.persona === 'developer' && dflt[0]!.systemPrompt === dev.systemPrompt && dflt[0]!.brief === undefined && presetById(SINGLE_ID).roles[0]!.model === 'opus' && dflt[0]!.autonomy.allowedTools.includes('Bash'), JSON.stringify(dflt[0]));

  const picked = launch({ role: 'tester', persona: 'persona-1' }, withTester)[0]!;
  check('a picked persona launches as that persona, with its prompt and skills, and its role', picked.role === 'tester' && picked.persona === 'persona-1' && picked.systemPrompt === 'You test things.' && JSON.stringify(picked.skills) === JSON.stringify(['javascript-typescript-jest']), JSON.stringify(picked));
  check('on the preset\'s model tier and brief, not the persona\'s', singlePreset({ role: 'tester', persona: 'persona-1' }).roles[0]!.model === 'opus' && singlePreset({ role: 'tester', persona: 'persona-1' }).roles[0]!.brief === '' && picked.brief === undefined);

  const readOnly = (x: AgentSpec) => !x.autonomy.allowedTools.includes('Bash') && READ_ONLY_BASH.every((t) => x.autonomy.allowedTools.includes(t)) && WRITE_TOOLS.every((t) => x.autonomy.disallowedTools.includes(t)) && readOnlyRefusal(x.role, x.autonomy) === null;
  const reviewer = launch({ role: 'reviewer' })[0]!;
  check('a reading role picked for one agent is read-only: no bare Bash, the write tools denied, and the daemon takes it', reviewer.persona === 'reviewer' && readOnly(reviewer), JSON.stringify(reviewer.autonomy));
  const readingPersona = launch({ role: 'helper', persona: 'reviewer' })[0]!;
  check('so is a reading persona on a role of any name', !isReadOnlyRole('helper') && readingPersona.persona === 'reviewer' && readOnly(readingPersona) && readOnlyRefusal('reviewer', readingPersona.autonomy) === null, JSON.stringify(readingPersona.autonomy));
  const reader = personasFrom(withPersona(null, { ...own, tools: { write: false } }));
  check('and an own persona that writes nothing', readOnly(launch({ role: 'tester', persona: 'persona-1' }, reader)[0]!));

  const settings: Record<string, string | null> = {};
  const pick = { role: 'reviewer', persona: 'reviewer' };
  settings[singleKey('prj_a')] = singleSetting(pick);
  check('the pick is remembered for its project', JSON.stringify(parseSingle(settings[singleKey('prj_a')] ?? null, every)) === JSON.stringify(pick) && singleKey('prj_a') === 'conductor.launch.single.prj_a');
  check('and not for another', JSON.stringify(parseSingle(settings[singleKey('prj_b')] ?? null, every)) === JSON.stringify(DEFAULT_SINGLE));
  check('back on a developer, the setting is cleared', singleSetting(DEFAULT_SINGLE) === null && singleSetting({ role: 'developer', persona: 'developer' }) === null && singleSetting({ role: 'developer', persona: '' }) !== null);
  const stored = singleSetting({ role: 'tester', persona: 'persona-1' });
  check('a stored pick of a persona since deleted is a developer again', JSON.stringify(parseSingle(stored, withTester)) === JSON.stringify({ role: 'tester', persona: 'persona-1' }) && JSON.stringify(parseSingle(stored, personasFrom(withoutPersona(withPersona(null, own), 'persona-1')))) === JSON.stringify(DEFAULT_SINGLE));
  check('a renamed persona is read as its successor', parseSingle(JSON.stringify({ role: 'builder', persona: 'builder' }), every).persona === 'developer' && parseSingle(JSON.stringify({ role: 'builder' }), every).persona === 'developer');
  check('a malformed or unlaunchable value is a developer', [ '{', '[]', '{"role":3}', '{"role":"Bad Role"}' ].every((v) => JSON.stringify(parseSingle(v, every)) === JSON.stringify(DEFAULT_SINGLE)) && singleProblems({ role: '' }).length > 0 && singleProblems({ role: 'tester' }).length === 0);
  check('other presets are unchanged', presetById('full').roles.length === 5 && presetById('review').roles[0]!.role === 'reviewer' && PRESETS.filter((p) => p.id === SINGLE_ID).length === 1);

  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  const roleRow = readFileSync(new URL('./RoleRow.tsx', import.meta.url), 'utf8');
  check('Spawn shows a RoleRow for one agent, and for no other preset', /\{presetId === SINGLE_ID && \(\s*<div className="sp-single">[\s\S]*?<RoleRow/.test(route) && (route.match(/<RoleRow\b/g) ?? []).length === 1 && /const base = guidedPreset \?\? \(presetId === SINGLE_ID \? singlePreset\(singlePick\) : presetById\(presetId\)/.test(route));
  check('without a brief field, since the prompt is its brief', !/<RoleRow[^>]*onBrief/.test(route.slice(route.indexOf('<RoleRow'), route.indexOf('/>', route.indexOf('<RoleRow')))) && /\{onBrief && \(\s*<textarea/.test(roleRow));
  check('it reads and writes the project\'s setting, and blocks a launch it cannot run', /useSetting\(projectId \? singleKey\(projectId\) : ''\)/.test(route) && /writeSetting\(singleKey\(projectId\), singleSetting\(next\)\)/.test(route) && /!customBad &&\s*!singleBad &&\s*pipelineBlocked === null &&\s*methodOk/.test(route));
}

console.log('\n30 · an orchestrated launch starts several stacks from one plan, each told its number (Amendment 181)');
{
  const agents = toAgentSpecs(orchestratedFor(presetById(ORCHESTRATED_ID), defaultListed(personasFrom(null))), defaultPills(), 5, undefined, {}, {}, {}, undefined, personasFrom(null), defaultListed(personasFrom(null)));
  const input: LaunchInput = {
    projectId: 'p1',
    title: `Wave ${TRACK}`,
    prompt: `Run track **${TRACK}** of docs/plans/wave-13-tracks.md.\nStack ${TRACK}: your lanes are in §${TRACK}.`,
    waitForInstructions: false,
    method: 'named',
    branch: `w13/t${TRACK}`,
    preset: 'orchestrated',
    agents,
    budgetUsd: 500,
  };
  const three = stacksBodies(input, 3);
  check('an explicit title wins over the selected saved name, including each batch track',
    launchBody({ ...input, savedName: 'Other' }).name === input.title && three.every((b, i) => b.name === 'Wave ' + (i + 1)));
  check('blank titles take the selected stack name and never the prompt',
    stacksBodies({ ...input, title: ' ', savedName: 'Website {track}' }, 2).map((b) => b.name).join() === 'Website 1,Website 2' &&
    launchBody({ ...input, title: '' }).name === undefined);
  check('three stacks are three bodies, {track} 1 to 3 in each prompt, every one of them', three.length === 3 && three.every((b, i) => b.prompt === `Run track **${i + 1}** of docs/plans/wave-13-tracks.md.\nStack ${i + 1}: your lanes are in §${i + 1}.`), JSON.stringify(three.map((b) => b.prompt)));
  check('and in the branch named', JSON.stringify(three.map((b) => b.branch)) === JSON.stringify(['w13/t1', 'w13/t2', 'w13/t3']));
  check('with the same project, agents, budget, preset and isolation', three.every((b) => b.projectId === 'p1' && JSON.stringify(b.agents) === JSON.stringify(agents) && b.budgetUsd === 500 && b.preset === 'orchestrated' && b.isolation === 'worktree'));
  const perLaunch = stacksBodies({ ...input, method: 'worktree', branch: '' }, 2);
  check('a new branch per launch names none, so each job gets conductor/<jobId>', perLaunch.length === 2 && perLaunch.every((b) => b.branch === undefined && b.isolation === 'worktree'));

  check('one stack is today\'s body, to /api/jobs, {track} left as typed', JSON.stringify(stacksBodies(input, 1)) === JSON.stringify([launchBody(input)]) && JSON.stringify(launchRequest(input, 1)) === JSON.stringify({ path: '/api/jobs', body: launchBody(input) }));
  check('more go to /api/jobs/batch as { jobs }', (() => {
    const r = launchRequest(input, 3);
    return r.path === '/api/jobs/batch' && JSON.stringify(r.body) === JSON.stringify({ jobs: three });
  })());

  check('one stack is never refused here', stacksRefusal('no placeholder', 'in_place', 'main', 1) === null);
  check('more without {track} in the prompt are refused, in the words agreed', stacksRefusal('Run the plan.', 'worktree', '', 2) === 'Each stack needs its own work: put {track} where its number goes.');
  check('a branch named without {track} is refused', /branch of its own: put \{track\}/.test(stacksRefusal(`t${TRACK}`, 'named', 'w13/shared', 2) ?? ''));
  check('the default branch, in the folder, is refused above one', /checkout of its own/.test(stacksRefusal(`t${TRACK}`, 'in_place', '', 2) ?? ''));
  check('above the limit is refused, and at it is not', /At most 4 stacks/.test(stacksRefusal(`t${TRACK}`, 'worktree', '', 5, 4) ?? '') && stacksRefusal(`t${TRACK}`, 'worktree', '', 4, 4) === null && stacksRefusal(`t${TRACK}`, 'worktree', '', 7) !== null && stacksRefusal(`t${TRACK}`, 'worktree', '', 6) === null);
  check('a prompt with {track} on a new branch per launch, or a named one with it, goes', stacksRefusal(`t${TRACK}`, 'worktree', '', 3) === null && stacksRefusal(`t${TRACK}`, 'named', `w/${TRACK}`, 3) === null);

  check('the preview is each stack\'s first line, filled', JSON.stringify(stacksPreview(input.prompt, 2)) === JSON.stringify(['Run track **1** of docs/plans/wave-13-tracks.md.', 'Run track **2** of docs/plans/wave-13-tracks.md.']) && stacksPreview(input.prompt, 1).length === 0);
  check('the budget line multiplies', stacksBudgetLine(3, 500) === '3 stacks × $500 = $1,500' && stacksBudgetLine(1, 500) === null && stacksBudgetLine(3, null) === null, String(stacksBudgetLine(3, 500)));
  check('the notes say the slots when there are not enough, and the merge lock always', stacksNotes(3, 1).length === 2 && /3 stacks want up to 3 slots at once/.test(stacksNotes(3, 1)[0]!) && stacksNotes(3, 5).length === 1 && /merge lock, as wave-11-tracks\.md §0/.test(stacksNotes(3, 5)[0]!) && stacksNotes(1, 0).length === 0);
  check('the setting reads 1 to 6, else the default 3', STACKS_KEY === 'conductor.launch.stacks' && stacksFrom(null) === 3 && stacksFrom('2') === 2 && stacksFrom('6') === 6 && ['0', '7', '2.5', '', 'x'].every((v) => stacksFrom(v) === 3));

  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  const picker = readFileSync(new URL('./Pipeline.tsx', import.meta.url), 'utf8');
  check('the pills sit beside "helpers in all", one per number up to the setting', /aria-label="Stacks"/.test(picker) && /Array\.from\(\{ length: stacks\.max \}/.test(picker) && /stacks\.onChange\(k\)/.test(picker) && /const stacksMax = stacksFrom\(useSetting\(STACKS_KEY\)\);/.test(route));
  check('shown only where something orchestrates, and 1 otherwise', /const stacked = listsRoles && orchestrates\(listed\);/.test(route) && /const stacks = stacked \? Math\.min\(stacksAsked, stacksMax\) : 1;/.test(route));
  check('the choice is the launch\'s: 1 to start, after a launch, and on a preset change', /useState\(1\);\s*const stacksMax/.test(route) && /setPipeHelpers\(null\);\s*setStacks\(1\);/.test(route) && /setStacks\(1\);\s*setTitle\(''\);\s*setPrompt\(''\);/.test(route));
  check('a 207 is shown per stack, not as "Launch failed"', /function LaunchedStacks/.test(route) && /not started: \{s\.error\}/.test(route) && /stacks launched/.test(route));
}

console.log('\nCodex and Claude use the same ordered orchestrated setup');
{
  const route = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  const picker = readFileSync(new URL('./Pipeline.tsx', import.meta.url), 'utf8');
  const roles = [{ role: 'lead', persona: 'architect', brief: 'Lead the pipeline.', dependsOnRoles: [], orchestrates: true as const }];
  const defaults = defaultListed(personasFrom(null));
  const listed = moveListedRole(defaults, 2, 1).map((r) =>
    r.id === 'reviewer' ? { ...r, codexModel: CODEX_PIPELINE_LEAD } : r);
  const saved = parseSetups(withSetup([], setupOf('adaptive', roles, {}, listed)))[0]!;
  const reloaded = saved.listed!;
  check('the saved setup keeps the order and independent Codex model pick',
    reloaded.map((r) => r.id).join() === 'developer,reviewer,validator,scribe' &&
    reloaded[1]?.codexModel === CODEX_PIPELINE_LEAD && reloaded[1].tier === defaults[2]?.tier);
  const specs = toAgentSpecs(toPreset('custom', saved.name, saved.roles, personasFrom(null)),
    defaultPills(), 5, undefined, {}, {}, {}, undefined, personasFrom(null), reloaded);
  const codex = specsOn(specs, {
    provider: 'codex', caps: { ...ALL_ON, costUsd: false }, model: CODEX_PIPELINE_LEAD, budgetTokens: 10000,
    helperRoleModels: Object.fromEntries(reloaded.map((r) => [r.id, r.codexModel])),
  })[0]!;
  check('Codex sends ordered named roles, exact worker models, and read-only review permission',
    codex.model === CODEX_PIPELINE_LEAD && codex.helperRoles?.map((r) => r.id).join() === 'developer,reviewer,validator,scribe' &&
    codex.helperRoles?.map((r) => r.model).join() === [CODEX_PIPELINE_WORKER, CODEX_PIPELINE_LEAD, CODEX_PIPELINE_WORKER, CODEX_PIPELINE_WORKER].join() &&
    codex.helperRoles?.[1]?.autonomy.mode === 'plan' && codex.helperRoles?.every((r) => !r.tier && !r.tiers));
  check('Spawn lists the roles and supplies the provider catalog, with accessible ordering controls',
    /listsRoles && r\.role === listsUnder && \(\s*<Pipeline/.test(route) &&
    /codexCatalog: engineCatalog/.test(route) && picker.includes('Move ${l.id} up') && picker.includes('Move ${l.id} down'));
}

console.log('\nDevelopment modes');
{
  const key = LAUNCH_KEYS.development;
  check('new and interim single-agent defaults are Parallel, and a saved review preset stays Manual',
    BUILT_IN.development === 'parallel' &&
    launchDefaults((k) => k === LAUNCH_KEYS.preset ? 'single' : null).development === 'parallel' &&
    launchDefaults((k) => k === LAUNCH_KEYS.preset ? 'review' : null).development === 'manual');
  for (const mode of ['fast', 'parallel', 'thorough', 'manual'] as const) {
    const patch = launchPatch({ ...BUILT_IN, development: mode, preset: 'analysis' });
    check(`${mode} preference survives reload without changing the saved manual role preset`,
      launchDefaults((k) => patch[k] ?? null).development === mode &&
      launchDefaults((k) => patch[k] ?? null).preset === 'analysis');
  }
  check('invalid preferences fall back and a saved single non-developer role or persona is preserved',
    launchDefaults((k) => k === key ? 'bogus' : null).development === 'parallel' &&
    preferredDevelopment('parallel', { role: 'analyst' }) === 'manual' &&
    preferredDevelopment('thorough', { role: 'developer', persona: 'reviewer' }) === 'manual');
  const opus = 'eu.anthropic.claude-opus-5-5';
  const sonnet = 'claude-sonnet-5';
  const catalog = { models: [{ id: opus, label: 'Opus 5.5', claude: true }, { id: sonnet, label: 'Sonnet', claude: true }],
    tiers: { opus, sonnet }, source: 'gateway' as const, fetchedAt: '' };
  check('Parallel finds a catalog-specific Opus 5.5 id and never treats a different Opus as a substitute',
    parallelClaudeModel(catalog) === opus && parallelClaudeModel({ ...catalog, models: catalog.models.slice(1), tiers: { sonnet } }) === undefined);
  const manualHelpers = { developer: 6 };
  for (const mode of ['fast', 'parallel', 'thorough'] as const satisfies readonly GuidedDevelopment[]) {
    const preset = developmentPreset(mode);
    const listed = mode === 'thorough' ? defaultListed() : [];
    const plain = developmentOrdinaryHelpers(mode, manualHelpers);
    const claudeSpecs = toAgentSpecs(preset, BUILT_IN.pills, 50, 'high', {}, catalog.tiers, plain, 'plan', undefined, listed);
    const codexSpecs = specsOn(claudeSpecs, { provider: 'codex', caps: { ...ALL_ON, costUsd: false },
      model: developmentCodexModel(mode), helperModel: mode === 'parallel' ? CODEX_PIPELINE_WORKER : undefined, budgetTokens: 1234 });
    const a = claudeSpecs[0]!, b = codexSpecs[0]!;
    const cap = mode === 'parallel' ? 3 : mode === 'thorough' ? helperCapFor(listed) : undefined;
    check(`${mode} emits one Claude lead and one Codex lead in their respective launches with the correct helper limits and safe mode`,
      claudeSpecs.length === 1 && codexSpecs.length === 1 &&
      a.role === (mode === 'thorough' ? 'orchestrator' : 'developer') && a.role === b.role &&
      a.helpers === cap && b.helpers === cap && a.model === (mode === 'fast' ? sonnet : opus) &&
      b.model === (mode === 'fast' ? 'gpt-6.2-sol' : 'gpt-6.3-astra') && b.autonomy.budgetTokens === 1234 &&
      b.autonomy.mode === 'plan' && b.autonomy.allowGithub !== true && a.autonomy.budgetUsd === 50);
    check(`${mode} distinguishes the plain helpers and named pipelines on both providers`,
      (mode === 'thorough'
        ? [a, b].every((spec) => spec.helperRoles?.map(({ id }) => id).join() === 'developer,validator,reviewer,scribe' && !spec.helperModel)
        : !a.helperRoles && !b.helperRoles && !a.helperModel && b.helperModel === (mode === 'parallel' ? 'gpt-6.2-sol' : undefined)));
  }
  check('moving to Manual restores its own helper setting and moving to Fast clears Parallel helpers',
    developmentOrdinaryHelpers(null, manualHelpers) === manualHelpers && Object.keys(developmentOrdinaryHelpers('fast', manualHelpers)).length === 0);
  const spawn = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('release permissions start off and are carried separately on an exclusive worktree launch',
    spawn.includes('useState<Partial<Record<ReleasePermission, true>>>({})') &&
    spawn.includes('ownsFolder && preset.roles.length === 1') &&
    spawn.includes('autonomy: { ...spec.autonomy, release }'));
  check('model validation catches missing leads and workers and allows deliberate catalog picks',
    unavailableDevelopmentModels(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-sol'], ['gpt-6.3-astra']).join() === 'gpt-6.2-sol' &&
    unavailableDevelopmentModels(['gpt-6.2-sol'], ['gpt-6.2-sol']).length === 0);
}

console.log('\n· ✓ enable all at launch, over the four grants (Amendments 250, 251)');
{
  const off: PillState = { allowBash: false, allowPush: false, network: false, mcp: false, 'done.commit': true, 'done.merge': false };
  const on = withEveryPill(off);
  check('every guardrail pill on; the when-done steps as they were', on.allowBash === true && on.allowPush === true && on.network === true && on.mcp === true && on['done.commit'] === true && on['done.merge'] === false, JSON.stringify(on));
  const src = readFileSync(new URL('./route.tsx', import.meta.url), 'utf8');
  check('✓ enable all leads the guardrail pills, shut once every one is on', /<div className="sp-pills sp-grants">\s*<span className="ui-lab">GUARDRAILS<\/span>\s*<button\s+type="button"\s+className="sp-pill sp-allon"\s+disabled=\{everyOn\}/.test(src) && /onClick=\{enableAll\}/.test(src) && /✓ enable all/.test(src));
  check('it turns on the pills (the GitHub push grant on Codex) and, where a release is offered, only commit, merge and cleanup, preserving project and production choices', /if \(!codex\) setPills\(\(prev\) => withEveryPill\(prev, available\)\);/.test(src) && /if \(codex && caps\.githubTools\) setAllowGithub\(true\);/.test(src) && /if \(releaseOn\) setRelease\(prev => \(\{ \.\.\.prev, commit: true, finalize: true, cleanup: true \}\)\);/.test(src));
  check('Run releases autonomously is gone from launch', !/releaseAutonomous|Run releases autonomously/.test(src));
  const controls = readFileSync(new URL('../agent/GrantControls.tsx', import.meta.url), 'utf8');
  check('the grants launch with their names and hints, and the git push pill is the push grant',
    src.includes('<GrantControls pill="sp-pill"') && controls.includes('button(PUSH_PERMISSION, githubHint') &&
    controls.includes('button(RELEASE_PERMISSIONS[key], p.restriction ?? GRANT_HINTS[key]') &&
    PILLS.map((p) => p.label).join() === 'Bash,Write,Web,MCP tools,Allow GitHub Push by Agents');
  check('Write defaults to allowed for old settings, and off denies edits even under bypass',
    launchDefaults(() => null).pills.allowWrite === true && WRITE_TOOLS.every((t) =>
      toAutonomy({ ...defaultPills(), allowWrite: false }, null, undefined, 'bypassPermissions').disallowedTools.includes(t)));
  check('only offered guardrails change for readers', !withEveryPill(off, (id) => id === 'network').allowBash);
  for (const { id, warn } of CODEX_MODES) {
    const a = autonomyOn(toAutonomy(on, null, undefined, id),
      { provider: 'codex', caps: ALL_ON, model: 'fixture', budgetTokens: null, allowNetwork: true });
    check('Codex ' + id + ' keeps finish steps, omits tool rules and only sends workspace network when supported',
      a.mode === id && a.whenDone?.commit === true && !a.allowedTools.length && !a.disallowedTools.length &&
      !!a.allowNetwork === (id === 'default' || id === 'dontAsk') &&
      (id !== 'bypassPermissions' || !!warn?.includes('outside Conductor’s release controls')));
  }
}

{
  const old = { name: 'Team', roles: [FIRST_ROLE], models: {} };
  const first = identifySetup(old);
  const renamed = parseSetups(renameSetup([first], 'Team', 'New'))[0]!;
  const edited = identifySetup({ ...renamed, roles: renameRole(renamed.roles, 0, 'new-role') }, renamed);
  check('stack and role renames keep stable IDs', !!first.stackId && !!first.roles[0]?.rowId &&
    edited.stackId === first.stackId && edited.roles[0]?.rowId === first.roles[0]?.rowId);
  check('old stacks, new copies and recreated names never acquire another stack’s links',
    !parseSetups(JSON.stringify([old]))[0]?.stackId && identifySetup(old).stackId !== first.stackId &&
    identifySetup({ ...first, name: 'Copy' }, first).stackId !== first.stackId);
  const rows = ['a', 'b'].map(agentId => ({ agentId, name: 'same', jobId: 'job_' + agentId, project: 'P', revision: agentId,
    changes: ['role'], overrides: [], expansion: ['push'] }));
  check('future, all and selected use explicit IDs and independent expansion consent',
    !stackSelection(rows, 'future', ['a'], ['a']).length && stackSelection(rows, 'all', [], []).length === 2 &&
    stackSelection(rows, 'all', [], []).every(r => !r.expand) &&
    JSON.stringify(stackSelection(rows, 'selected', ['b'], ['b'])) === '[{"agentId":"b","revision":"b","expand":true}]');
}

console.log(
  failures === 0
    ? '\nTrack A spawn: PASS — presets resolve, each role takes its own model, launch defaults are read, custom setups hold together, presets and Custom rows take their personas, a reading role cannot write, and a launch on another engine sends its provider, its model and a cap in its own unit while a Claude launch is unchanged; and a row moves up or down a stack, its waits following it; and a launch picks its git methodology, a removed row re-chains what waited for it, and a changed preset says so; and (2) offers the project\'s branches, local then on origin; and a Custom setup can orchestrate, launched as the preset is, saving its listed roles, with an older setup read as before; and an orchestrated stack chooses its helpers in all and sends work back per lane; and every writing agent runs shell unattended by default, a reading one only its read-only commands, with git push denied unless allowed; and one agent launches the role and persona picked for its project, a developer the first time; and an orchestrated launch starts several stacks from one plan, each with its number in its prompt and branch.\n'
    : `\nTrack A spawn: FAIL — ${failures} check(s) failed.\n`,
);process.exit(failures === 0 ? 0 : 1);
