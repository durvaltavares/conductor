/**
 * Screen 9 — SETTINGS. (Amendment 47)
 *
 * One place for what changes how Conductor behaves, which used to be spread around or
 * not in the UI at all. Every value here is a setting the daemon keeps in
 * `~/.conductor/settings.json` (Amendment 46), so a change here is a change in every
 * browser, and the next start.
 *
 * Reserved slot: order 90, hotkey `9`.
 */

import { AgentInstructions } from './AgentInstructions.js';
import { useNavParams } from '../lib/nav.js';
import { useCallback, useEffect, useState } from 'react';
import {
  BUDGET_ENGINES,
  GATEWAY_BUDGET_KEY,
  PROVIDER_BUDGETS_KEY,
  parseProviderBudgets,
  providerBudgetLabel,
  type BudgetUnit,
  type ClaudeSourceResponse,
  type CopilotQuota,
  type OpenRouterKeyUsage,
  type EffortLevel,
  type ModelTier,
  type ProviderSpend,
  type RuleView,
} from '@conductor/shared';
import type { ScreenDef } from '../lib/screens.js';
import { useMonthCorrection, useProjects, useProviderSpend, useStatusBar } from '../lib/store.js';
import { GatewayBudgetField, MonthCorrectionLine, ProviderCorrectionNote } from '../shell/monthfix.js';
import { highlight, recall } from '../shell/nav.js';
import { REVOKE_NOTE, copyLine, listRules, revokeRule, ruleOrigin, ruleTitle } from './rules.js';
import { readSetting, useSetting, writeSetting } from '../lib/settings.js';
import { useModels } from '../lib/models.js';
import { ModelSelect } from '../shell/ui.js';
import { CodexUsage } from '../shell/CodexUsage.js';
import { chooseTheme, useTheme, type ThemeChoice } from '../shell/theme.js';
import { AGENT_INSPECTOR, AGENT_NEEDS, PREVIEW_DOCK, PROJECT_COLUMN, PROJECT_DOCK, QUEUE_PANEL, TERMINAL_DOCK } from '../shell/panels.js';
import { EFFORTS, MODES, PILLS, WHEN_DONE_PILLS } from '../spawn/autonomy.js';
import { PRESETS } from '../spawn/presets.js';
import { DEVELOPMENT_MODES } from '../spawn/development.js';
import { BUILT_IN, LAUNCH_KEYS, launchDefaults, launchPatch, type LaunchDefaults } from '../spawn/defaults.js';
import { METHODS } from '../spawn/launch.js';
import {
  PERSONAS_KEY,
  isEdited,
  newPersonaId,
  personasFrom,
  resetPersona,
  withPersona,
  withoutPersona,
  type Persona,
  type PersonaTools,
} from '../spawn/personas.js';
import { errorText } from '../lib/errors.js';
import { api } from '../lib/feed.js';
import { fmtWhen } from '../lib/when.js';
import { homeish, saveHome } from './storage.js';
import { setStorage, useStorage } from './always.js';
import {
  SLOTS_DEFAULT,
  SLOTS_KEY,
  SLOTS_MAX,
  STACKS_DEFAULT,
  STACKS_KEY,
  STACKS_MAX,
  slotsProblem,
  stacksProblem,
} from './slots.js';
import {
  RETRY_DELAYS_KEY,
  retryDelaysFieldProblem,
  retryDelaysShown,
  retryDelaysValue,
  retryDelaysWords,
} from './budgets.js';
import {
  DAILY_KEY,
  MONTHLY_KEY,
  OVER_AT,
  WARN_AT,
  budgetProblem,
  dailyMeter,
  monthMeter,
  parseBudget,
  providerBudgetDraft,
  providerMonthWords,
  withProviderBudget,
} from '../shell/spend.js';
import {
  keyLine,
  loginLine,
  readCopilotLogin,
  readKeyState,
  saveKey,
  type CopilotLogin,
  type OpenRouterKeyState,
} from '../lib/providers.js';
import { listShells } from '../agent/term.js';
import {
  TERM_FONT_SIZE,
  TERM_SCROLLBACK,
  TERM_SHELL_KEY,
  termNumberProblem,
  termNumberValue,
} from '../terminal/prefs.js';
import type { TermShellsResponse } from '@conductor/shared';
import './settings.css';

/** The sizes and folds a reset puts back. Named here so nothing is missed by accident. */
const LAYOUT_KEYS = [
  AGENT_INSPECTOR.key,
  AGENT_NEEDS.key,
  QUEUE_PANEL.key,
  PROJECT_COLUMN.key,
  PROJECT_DOCK.key,
  PREVIEW_DOCK.key,
  TERMINAL_DOCK.key,
  'conductor.composerH',
  'conductor.filesTreeW',
];

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="st-sec">
      <h2 className="ui-lab">{title}</h2>
      {children}
    </section>
  );
}

function StorageSection() {
  const s = useStorage();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!s) return <p className="st-dim">Asking the daemon…</p>;
  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setStorage(await saveHome());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {s.mode === 'home' && (
        <p>
          Kept in <code>{homeish(s.dir)}</code>: the database, and these settings in{' '}
          <code>settings.json</code>.
        </p>
      )}
      {s.mode === 'override' && (
        <p>
          The database is <code>{s.db}</code>, named by <code>CONDUCTOR_DB</code>. Settings are not
          saved: they last until the daemon stops.
        </p>
      )}
      {s.mode === 'memory' && (
        <>
          <p className="st-warn">
            Nothing is being saved. Conductor is running in memory, so projects, transcripts and these
            settings go when it stops.
          </p>
          {s.savedAt ? (
            <p>
              Saved to <code>{homeish(s.dir)}</code>. Restart Conductor (<code>make restart</code>) to
              keep saving there.
            </p>
          ) : (
            <button type="button" className="st-btn" disabled={busy} onClick={() => void save()}>
              {busy ? 'saving…' : `save to ${homeish(s.dir)}`}
            </button>
          )}
        </>
      )}
      {s.legacy && (
        <p className="st-dim">
          The database from before, <code>{homeish(s.legacy)}</code>, is left where it is and not opened.
        </p>
      )}
      {error && <p className="st-err">{error}</p>}
    </>
  );
}

function SlotsSection() {
  const stored = useSetting(SLOTS_KEY);
  const { slots } = useStatusBar();
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? stored ?? String(slots.total || SLOTS_DEFAULT);
  const problem = draft === null ? null : slotsProblem(draft);
  const commit = (): void => {
    if (draft === null || problem) return;
    writeSetting(SLOTS_KEY, draft.trim() === String(SLOTS_DEFAULT) ? null : draft.trim());
    setDraft(null);
  };
  return (
    <>
      <label className="st-field">
        <span>agents running at once</span>
        <input
          type="number"
          min={1}
          max={SLOTS_MAX}
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') setDraft(null);
          }}
        />
        <span className="st-dim">
          {slots.used} running now. Default {SLOTS_DEFAULT}, up to {SLOTS_MAX}.
        </span>
      </label>
      {problem ? (
        <p className="st-err">{problem}</p>
      ) : (
        <p className="st-dim">
          Applies at once. Raising it starts agents that are waiting for a slot. Lowering it stops
          nobody: running agents finish, and nothing new starts until fewer than the limit are running.
        </p>
      )}
    </>
  );
}

/**
 * How many stacks one Spawn launch may start from one plan (Amendment 181), as SlotsSection
 * edits the slot limit; the daemon's `stacksLimit()` reads it and refuses a batch over it.
 */
function StacksRow() {
  const stored = useSetting(STACKS_KEY);
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? stored ?? String(STACKS_DEFAULT);
  const problem = draft === null ? null : stacksProblem(draft);
  const commit = (): void => {
    if (draft === null || problem) return;
    writeSetting(STACKS_KEY, draft.trim() === String(STACKS_DEFAULT) ? null : draft.trim());
    setDraft(null);
  };
  return (
    <>
      <label className="st-field">
        <span>stacks one orchestrated launch may start</span>
        <input
          type="number"
          min={1}
          max={STACKS_MAX}
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') setDraft(null);
          }}
        />
        <span className="st-dim">
          Default {STACKS_DEFAULT}, up to {STACKS_MAX}.
        </span>
      </label>
      {problem ? (
        <p className="st-err">{problem}</p>
      ) : (
        <p className="st-dim">
          Spawn's stacks control goes up to this. Each stack is a job of its own, with its own worktree, branch and
          budget, told its number by {'{track}'} in the prompt; each takes a slot for its orchestrator.
        </p>
      )}
    </>
  );
}

/**
 * How long an agent waits before each try when the model can't be reached (Amendment 140),
 * as SlotsSection edits the slot limit: a draft written on Enter or when the field is left,
 * put back by Esc, the default written as nothing. The daemon's rule is the same one
 * (`retryDelaysProblem`), so what this lets through it takes.
 */
function RetryDelaysRow() {
  const stored = useSetting(RETRY_DELAYS_KEY);
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? retryDelaysShown(stored);
  const problem = draft === null ? null : retryDelaysFieldProblem(draft);
  const commit = (): void => {
    if (draft === null || problem) return;
    writeSetting(RETRY_DELAYS_KEY, retryDelaysValue(draft));
    setDraft(null);
  };
  return (
    <>
      <label className="st-field">
        <span>when the model can't be reached, wait before each try (seconds, commas between)</span>
        <input
          className="st-wide"
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') setDraft(null);
          }}
        />
      </label>
      {problem ? (
        <p className="st-err">{problem}</p>
      ) : (
        <p className="st-dim">
          Now {retryDelaysWords(stored)}. One to five waits, each from 1 s to 30 min (1800); how many there are is how
          many tries. Default 5, 15, 30, 60, 300. A change applies to the next failure; a wait already counting keeps its
          time. Needs You has the card from the first try.
        </p>
      )}
    </>
  );
}

/**
 * One of the terminal's numbers (Amendment 141), as SlotsSection edits the slot limit: a draft
 * that is written on Enter or when the field is left, and put back by Esc. The default is
 * written as nothing, so the settings file keeps only what you chose.
 */
function TermNumber({ label, range, note }: { label: string; range: { key: string; min: number; max: number; fallback: number }; note: string }) {
  const stored = useSetting(range.key);
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? stored ?? String(range.fallback);
  const problem = draft === null ? null : termNumberProblem(draft, range);
  const commit = (): void => {
    if (draft === null || problem) return;
    writeSetting(range.key, termNumberValue(draft, range));
    setDraft(null);
  };
  return (
    <>
      <label className="st-field">
        <span>{label}</span>
        <input
          type="number"
          min={range.min}
          max={range.max}
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') setDraft(null);
          }}
        />
        <span className="st-dim">
          Default {range.fallback.toLocaleString('en-US')}, from {range.min.toLocaleString('en-US')} to {range.max.toLocaleString('en-US')}. {note}
        </span>
      </label>
      {problem && <p className="st-err">{problem}</p>}
    </>
  );
}

/** The terminal (Amendment 141): its font size, its scrollback and the shell a new one runs. */
function TerminalSection() {
  const stored = useSetting(TERM_SHELL_KEY);
  const [found, setFound] = useState<TermShellsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    listShells().then(
      (r) => live && setFound(r),
      (err: unknown) => live && setError(errorText(err)),
    );
    return () => {
      live = false;
    };
  }, []);
  // A setting naming a shell no longer here is passed over by the daemon; say so rather than hide it.
  const missing = stored !== null && found !== null && !found.shells.some((s) => s.path === stored);
  return (
    <>
      <TermNumber label="font size, in pixels" range={TERM_FONT_SIZE} note="An open terminal redraws at the new size." />
      <TermNumber label="scrollback, in lines" range={TERM_SCROLLBACK} note="What a terminal keeps above the screen, and what a page reattaching is sent." />
      <label className="st-field">
        <span>shell</span>
        <select
          className="ui-select"
          value={stored ?? ''}
          disabled={found === null}
          onChange={(e) => writeSetting(TERM_SHELL_KEY, e.target.value === '' ? null : e.target.value)}
        >
          <option value="">{found ? `the default (${found.default})` : 'the default'}</option>
          {found?.shells.map((s) => (
            <option key={s.path} value={s.path}>
              {s.label}
            </option>
          ))}
          {missing && <option value={stored}>{stored} (not on this machine)</option>}
        </select>
        <span className="st-dim">
          The shells this machine has: <code>$SHELL</code> and <code>/etc/shells</code>. Run as a login shell. A new
          terminal runs it; open ones keep theirs.
        </span>
      </label>
      {missing && <p className="st-warn">That shell is not here any more, so new terminals run the default.</p>}
      {error && <p className="st-err">{error}</p>}
      <p className="st-dim">
        <kbd>Ctrl-`</kbd> opens the Terminal dock under every screen, with the project's shells in its folder.
      </p>
    </>
  );
}

/** The daily budget (Amendment 59): the status bar's meter, and a warning when reached. */
function SpendSection() {
  const stored = useSetting(DAILY_KEY);
  const { costToday } = useStatusBar();
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? stored ?? '';
  const problem = draft === null ? null : budgetProblem(draft);
  const budget = parseBudget(stored);
  const commit = (): void => {
    if (draft === null || problem) return;
    writeSetting(DAILY_KEY, draft.trim() === '' ? null : String(Number(draft.trim())));
    setDraft(null);
  };
  return (
    <>
      <label className="st-field">
        <span>daily budget, in dollars — empty for none</span>
        <input
          inputMode="decimal"
          value={shown}
          placeholder="none"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') setDraft(null);
          }}
        />
      </label>
      {problem ? (
        <p className="st-err">{problem}</p>
      ) : (
        <p className="st-dim">
          {budget !== null ? `${dailyMeter(costToday, budget).label}. ` : `$${costToday.toFixed(2)} spent today. `}
          The status bar shows it as a bar: yellow from {Math.round(WARN_AT * 100)}%, red from{' '}
          {Math.round(OVER_AT * 100)}%. Reaching it is a warning in Needs You; nothing is stopped. The day is yours:
          it resets at midnight here.
        </p>
      )}
      <MonthlyField />
      <ProviderBudgets />
    </>
  );
}

/**
 * The fleet's monthly budget (Amendment 182), beside the daily one and the same field. A project's
 * own is set from its Fleet card's Edit. Under it the month, which can be set to the AI gateway's
 * figure (Amendment 206), and the gateway's budget, set to read that figure from its balance (247).
 */
function MonthlyField() {
  const stored = useSetting(MONTHLY_KEY);
  const { costMonth } = useStatusBar();
  const correction = useMonthCorrection();
  const gatewayBudget = useSetting(GATEWAY_BUDGET_KEY);
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? stored ?? '';
  const problem = draft === null ? null : budgetProblem(draft);
  const budget = parseBudget(stored);
  const spent = costMonth ?? 0;
  const commit = (): void => {
    if (draft === null || problem) return;
    writeSetting(MONTHLY_KEY, draft.trim() === '' ? null : String(Number(draft.trim())));
    setDraft(null);
  };
  return (
    <>
      <label className="st-field">
        <span>monthly budget, in dollars — empty for none</span>
        <input
          inputMode="decimal"
          value={shown}
          placeholder="none"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') setDraft(null);
          }}
        />
      </label>
      {problem ? (
        <p className="st-err">{problem}</p>
      ) : (
        <p className="st-dim">
          {budget !== null ? `${monthMeter(spent, budget).label}. ` : `$${spent.toFixed(2)} spent this month. `}
          Reaching it shows a warning in Needs You. The budget resets on the 1st of each month. Set a project’s own
          budget from Edit on its Fleet card.
        </p>
      )}
      {costMonth !== null && <MonthCorrectionLine costMonth={costMonth} correction={correction} />}
      <GatewayBudgetField stored={gatewayBudget} write={(v) => writeSetting(GATEWAY_BUDGET_KEY, v)} />
    </>
  );
}

/**
 * A monthly budget for each engine, and under Claude for each route (Amendment 188), below the
 * fleet's. Claude and its routes in dollars, the other engines in tokens.
 * One row each: the month's spend in its unit and a field to set or clear. All of them are one
 * setting, a JSON object, written whole through the same settings route as the others.
 */
function ProviderBudgets() {
  const stored = useSetting(PROVIDER_BUDGETS_KEY);
  const budgets = parseProviderBudgets(stored);
  const correction = useMonthCorrection();
  const figures = useProviderSpend() ?? [];
  const rows: ProviderSpend[] = Object.entries(BUDGET_ENGINES).flatMap(([provider, unit]) => [
    figures.find((row) => row.key === provider) ?? { key: provider, provider, unit, today: 0, month: 0 },
    ...figures.filter((row) => row.provider === provider && row.route !== undefined),
  ]);
  return (
    <div className="st-field" role="group" aria-label="monthly budget by provider">
      <span>monthly budget by provider — empty for none</span>
      <ProviderCorrectionNote correction={correction} className="st-dim" />
      {rows.map((r) => (
        <ProviderBudgetRow key={r.key} row={r} budget={budgets[r.key] ?? null} stored={stored} />
      ))}
      <p className="st-dim">
        Claude and its routes show the SDK’s dollar estimates. Route labels come from the prefix before <code>.anthropic.</code>
        in the model name. The other engines count input and output tokens. These monthly budgets warn in
        Needs You and reset on the 1st. Account allowances and billing details are under Providers.
      </p>
    </div>
  );
}

function ProviderBudgetRow({ row, budget, stored }: { row: ProviderSpend; budget: number | null; stored: string | null }) {
  const [draft, setDraft] = useState<string | null>(null);
  const unit: BudgetUnit = row.unit;
  const read = draft === null ? null : providerBudgetDraft(draft, unit);
  const problem = read !== null && 'problem' in read ? read.problem : null;
  const commit = (): void => {
    if (read === null || !('value' in read)) return;
    if (read.value !== budget) writeSetting(PROVIDER_BUDGETS_KEY, withProviderBudget(stored, row.key, read.value));
    setDraft(null);
  };
  const name = providerBudgetLabel(row.key);
  return (
    <div className={row.route !== undefined ? 'st-row st-provider st-route' : 'st-row st-provider'}>
      <span className="st-provider-name">{name}</span>
      <input
        inputMode={unit === 'usd' ? 'decimal' : 'text'}
        aria-label={`${name} monthly budget, in ${unit === 'usd' ? 'dollars' : 'tokens'}`}
        value={draft ?? (budget === null ? '' : String(budget))}
        placeholder={unit === 'usd' ? '$ none' : 'tokens, none'}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') setDraft(null);
        }}
      />
      {problem ? <span className="st-err">{problem}</span> : <span className="st-dim">{providerMonthWords(row.month, budget, unit)}</span>}
    </div>
  );
}

function claudeSourceLine(source: ClaudeSourceResponse | null | undefined): string {
  if (source === undefined) return 'Checking Claude Code…';
  if (!source || source.mode === 'unknown') return 'Claude Code connection details are unavailable.';
  if (source.mode === 'gateway') return `API gateway · ${source.host}`;
  if (source.mode === 'api') {
    const platforms: Record<string, string> = {
      bedrock: 'AWS Bedrock',
      vertex: 'Google Vertex AI',
      foundry: 'Microsoft Foundry',
      anthropicAws: 'Claude on AWS',
      anthropicGoogleCloud: 'Claude on Google Cloud',
      mantle: 'Anthropic Mantle',
      gateway: 'API gateway',
    };
    const platform = platforms[source.platform ?? ''] ?? 'Anthropic API';
    return `${platform} · API billing`;
  }
  if (source.mode === 'signed-out') return 'Claude Code is signed out.';
  const plan = source.plan?.replace(/[-_]/g, ' ').replace(/^./, (letter) => letter.toUpperCase());
  return plan ? `Claude ${plan} subscription` : 'Claude subscription';
}

function copilotQuotaLine(quota: CopilotQuota): string {
  const kind = quota.kind === 'premium_interactions' ? 'Premium requests'
    : quota.kind.replace(/_/g, ' ').replace(/^./, (letter) => letter.toUpperCase());
  const remaining = quota.unlimited ? 'unlimited' : quota.remainingPercent === null ? 'allowance unavailable'
    : `${quota.remainingPercent.toLocaleString(undefined, { maximumFractionDigits: 1 })}% left`;
  return `${kind} · ${remaining}${quota.resetsAt ? `, resets ${fmtWhen(quota.resetsAt)}` : ''}`;
}

const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });

function openRouterUsageLine(usage: OpenRouterKeyUsage): string {
  const month = usage.monthUsd === null ? null : `${usd.format(usage.monthUsd)} billed to this key this month`;
  const limit = usage.limitUsd === null ? 'No key spending cap'
    : usage.remainingUsd === null ? `${usd.format(usage.limitUsd)} key cap`
      : `${usd.format(usage.remainingUsd)} left of ${usd.format(usage.limitUsd)}${usage.reset ? ` ${usage.reset}` : ''} key cap`;
  return [month, limit].filter(Boolean).join(' · ');
}

/**
 * Connection, billing source and available account allowances for each engine.
 *
 * THE KEY IS WRITE-ONLY. The daemon says whether one is set and where from, and nothing
 * more; this screen never holds it except in the field while you type, and empties the
 * field once it has been sent, whether or not the daemon took it. It is never written to
 * a setting — every setting is broadcast to every tab.
 */
function ProvidersSection() {
  // undefined: still asking. null: this daemon has no such route.
  const [key, setKey] = useState<OpenRouterKeyState | null | undefined>(undefined);
  const [login, setLogin] = useState<CopilotLogin | null | undefined>(undefined);
  const [claude, setClaude] = useState<ClaudeSourceResponse | null | undefined>(undefined);
  const [quotas, setQuotas] = useState<CopilotQuota[] | null | undefined>(undefined);
  const [routerUsage, setRouterUsage] = useState<OpenRouterKeyUsage | null | undefined>(undefined);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const failed = (err: unknown): void => {
      if (live) setError(errorText(err));
    };
    void api<ClaudeSourceResponse>('/api/providers/claude/source').then(
      (source) => { if (live) setClaude(source); },
      () => { if (live) setClaude(null); },
    );
    readKeyState().then((k) => {
      if (live) setKey(k);
    }, failed);
    readCopilotLogin().then((l) => {
      if (!live) return;
      setLogin(l);
      if (l?.authenticated) {
        void api<{ quotas: CopilotQuota[] }>('/api/providers/copilot/quota').then(
          ({ quotas: result }) => { if (live) setQuotas(result); },
          () => { if (live) setQuotas(null); },
        );
      }
    }, failed);
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    setRouterUsage(undefined);
    if (!key?.set) return;
    let live = true;
    void api<{ usage: OpenRouterKeyUsage | null }>('/api/providers/openrouter/usage').then(
      ({ usage }) => { if (live) setRouterUsage(usage); },
      () => { if (live) setRouterUsage(null); },
    );
    return () => { live = false; };
  }, [key]);

  const send = async (next: string | null): Promise<void> => {
    setBusy(true);
    setSaid(null);
    setError(null);
    try {
      setKey(await saveKey(next));
      setSaid(next === null ? 'Cleared.' : 'Saved.');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setDraft('');
      setBusy(false);
    }
  };

  const fromEnv = key?.source === 'env';
  return (
    <>
      <div className="st-field">
        <span>{providerBudgetLabel('claude')}</span>
        <p className="st-dim">{claudeSourceLine(claude)}</p>
        {claude?.mode === 'subscription' && <p className="st-dim">Check the Claude subscription allowance in Claude Code with <code>/usage</code>.</p>}
      </div>
      <div className="st-field">
        <span>{providerBudgetLabel('copilot')}</span>
        <p className="st-dim">GitHub account · {login === undefined ? (error ? 'Status unavailable.' : 'Checking sign-in…') : loginLine(login)}</p>
        {login?.note && !login.authenticated && <p className="st-dim">{login.note}</p>}
        {login?.authenticated && (quotas?.length
          ? quotas.map((quota) => <p key={quota.kind} className="st-dim">{copilotQuotaLine(quota)}</p>)
          : <p className="st-dim">{quotas === undefined ? 'Checking account allowance…' : 'Copilot account allowance is unavailable.'}</p>)}
      </div>
      <div className="st-field">
        <span>{providerBudgetLabel('openrouter')}</span>
        <p className="st-dim">API key · {key === undefined ? (error ? 'Status unavailable.' : 'Checking key…') : keyLine(key)}</p>
        {key?.set && <p className="st-dim">{routerUsage === undefined ? 'Checking key usage…' : routerUsage ? openRouterUsageLine(routerUsage) : 'OpenRouter key usage is unavailable.'}</p>}
      </div>
      {key && !fromEnv && (
        <div className="st-row">
          <input
            type="password"
            className="st-key"
            autoComplete="off"
            spellCheck={false}
            value={draft}
            placeholder={key.set ? 'paste a new key to replace it' : 'paste a key'}
            aria-label="OpenRouter API key"
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && draft.trim()) void send(draft.trim());
              else if (e.key === 'Escape') setDraft('');
            }}
          />
          <button type="button" className="st-btn" disabled={busy || !draft.trim()} onClick={() => void send(draft.trim())}>
            {busy ? 'saving…' : 'save'}
          </button>
          {key.set && key.source === 'settings' && (
            <button type="button" className="st-btn st-danger" disabled={busy} onClick={() => void send(null)}>
              clear
            </button>
          )}
        </div>
      )}
      <div className="st-field">
        <span>{providerBudgetLabel('codex')}</span>
        <div className="st-dim"><CodexUsage /></div>
      </div>
      {said && <p className="st-ok">{said}</p>}
      {error && <p className="st-err">{error}</p>}
    </>
  );
}

function LaunchSection() {
  // Every launch key, so a change to any re-renders this.
  for (const k of Object.values(LAUNCH_KEYS)) useSetting(k);
  const d = launchDefaults(readSetting);
  const models = useModels();
  const put = (patch: Partial<LaunchDefaults>): void => {
    for (const [k, v] of Object.entries(launchPatch({ ...d, ...patch }))) writeSetting(k, v);
  };
  const same = JSON.stringify(d) === JSON.stringify(BUILT_IN);
  return (
    <>
      <p className="st-dim">What Spawn starts from. You can still change any of it for one launch.</p>
      <div className="st-field">
        <span>development default</span>
        <div className="st-pills">
          {DEVELOPMENT_MODES.map((choice) => (
            <button key={choice.id} type="button" className="st-pill" title={choice.description}
              aria-pressed={d.development === choice.id} onClick={() => put({ development: choice.id })}>{choice.label}</button>
          ))}
        </div>
      </div>
      <div className="st-field">
        <span>who works on it</span>
        <div className="st-pills">
          {PRESETS.map((p) => (
            <button key={p.id} type="button" className="st-pill" aria-pressed={d.development === 'manual' && d.preset === p.id} onClick={() => put({ preset: p.id, development: 'manual' })}>
              {p.label}
            </button>
          ))}
        </div>
      </div>
      <div className="st-field">
        <span>model</span>
        <ModelSelect
          catalog={models.catalog}
          value={d.model ?? ''}
          none="per role — each preset's own"
          onChange={(id) => put({ model: id || null })}
          onRefresh={models.refresh}
          loading={models.loading}
        />
      </div>
      <div className="st-field">
        <span>git branch</span>
        <div className="st-pills">
          {METHODS.map((m) => (
            <button key={m.id} type="button" className="st-pill" title={m.hint} aria-pressed={d.method === m.id} onClick={() => put({ method: m.id })}>
              {m.words}
            </button>
          ))}
        </div>
        {d.method === 'named' && (
          <p className="st-dim">A launch then waits for a branch name, which you give in Spawn; there is none to keep here.</p>
        )}
      </div>
      <div className="st-field">
        <span>how the agents interact with you</span>
        <div className="st-pills">
          {MODES.map((m) => (
            <button key={m.id} type="button" className="st-pill" title={m.warn ?? m.hint} aria-pressed={d.mode === m.id} onClick={() => put({ mode: m.id })}>
              {m.warn ? '⚠ ' : ''}
              {m.label}
            </button>
          ))}
        </div>
        {MODES.find((m) => m.id === d.mode)?.warn && <p className="st-warn">{MODES.find((m) => m.id === d.mode)!.warn}</p>}
      </div>
      <div className="st-field">
        <span>how much rope — on means the agent may do it unattended</span>
        <div className="st-pills">
          {PILLS.map((p) => (
            <button
              key={p.id}
              type="button"
              className="st-pill"
              title={p.hint}
              aria-pressed={d.pills[p.id] === true}
              onClick={() => put({ pills: { ...d.pills, [p.id]: !d.pills[p.id] } })}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>
      <div className="st-field">
        <span>when done — what a job on a branch of its own does by itself (Amendment 219)</span>
        <div className="st-pills">
          {WHEN_DONE_PILLS.map((p) => (
            <button
              key={p.id}
              type="button"
              className="st-pill"
              title={p.hint}
              aria-pressed={d.pills[p.id] === true}
              onClick={() => put({ pills: { ...d.pills, [p.id]: !d.pills[p.id] } })}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>
      <div className="st-field">
        <span>effort</span>
        <div className="st-pills">
          {EFFORTS.map((e) => (
            <button key={e.id} type="button" className="st-pill" title={e.hint} aria-pressed={d.effort === e.id} onClick={() => put({ effort: e.id as EffortLevel })}>
              {e.label}
            </button>
          ))}
        </div>
      </div>
      <label className="st-field">
        <span>budget per agent per day, in dollars — empty for no cap</span>
        <input
          inputMode="decimal"
          defaultValue={d.budget}
          key={d.budget}
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (v === '' || (Number.isFinite(Number(v)) && Number(v) > 0)) put({ budget: v });
            else e.target.value = d.budget;
          }}
        />
      </label>
      {!same && (
        <button type="button" className="st-btn" onClick={() => put(BUILT_IN)}>
          back to the built-in defaults
        </button>
      )}
    </>
  );
}

// ── personas (Amendment 68) ─────────────────────────────────────────────────

const TIERS: ModelTier[] = ['opus', 'sonnet', 'haiku'];

/**
 * The one tool rule a persona has: whether it writes (Amendment 147). Shell, push, network and
 * MCP are the launch's pills on Spawn whatever a persona says, so the editor doesn't offer them.
 */
const TOOL_RULES: { id: keyof PersonaTools; label: string; hint: string }[] = [
  { id: 'write', label: 'write files', hint: 'Off makes it a reading persona: the write tools are denied, whatever the launch says.' },
];

/** A three-way rule: what the persona says, or nothing, which leaves it to the launch. */
const RULE_CHOICES: { value: boolean | undefined; label: string }[] = [
  { value: true, label: 'on' },
  { value: false, label: 'off' },
  { value: undefined, label: "the launch's" },
];

const skillsText = (skills: readonly string[]): string => skills.join(', ');
const skillsFrom = (text: string): string[] => [...new Set(text.split(',').map((s) => s.trim()).filter(Boolean))];

/** One persona at a time: every field, saved together or not at all. */
function PersonaEditor({
  initial,
  isNew,
  onSave,
  onCancel,
}: {
  initial: Persona;
  isNew: boolean;
  onSave: (p: Persona) => void;
  onCancel: () => void;
}) {
  const models = useModels();
  const [p, setP] = useState<Persona>(initial);
  const [skills, setSkills] = useState(skillsText(initial.skills));
  // An exact id is a choice of its own, so picking "an exact model…" shows the picker
  // before there is an id in it.
  const [exact, setExact] = useState(initial.model !== '' && !TIERS.includes(initial.model as ModelTier));
  const [problem, setProblem] = useState<string | null>(null);
  const put = (patch: Partial<Persona>): void => setP((was) => ({ ...was, ...patch }));
  const rule = (id: keyof PersonaTools, value: boolean | undefined): void => {
    const tools = { ...p.tools };
    if (value === undefined) delete tools[id];
    else tools[id] = value;
    put({ tools });
  };
  const save = (): void => {
    if (!p.name.trim()) return setProblem('A persona needs a name.');
    onSave({ ...p, name: p.name.trim(), description: p.description.trim(), skills: skillsFrom(skills) });
  };
  return (
    <div className="st-persona-edit">
      <h3 className="ui-lab">{isNew ? 'new persona' : `editing ${initial.name}`}</h3>
      <label className="st-field">
        <span>name — and, by default, the role an agent gets</span>
        <input className="st-wide" value={p.name} maxLength={60} onChange={(e) => put({ name: e.target.value })} />
      </label>
      <label className="st-field">
        <span>description</span>
        <input className="st-wide" value={p.description} onChange={(e) => put({ description: e.target.value })} />
      </label>
      <label className="st-field">
        <span>brief — added to the job prompt</span>
        <textarea className="st-text" rows={3} value={p.brief} onChange={(e) => put({ brief: e.target.value })} />
      </label>
      <label className="st-field">
        <span>system prompt</span>
        <textarea
          className="st-text"
          rows={6}
          maxLength={20_000}
          value={p.systemPrompt}
          placeholder="nothing appended"
          onChange={(e) => put({ systemPrompt: e.target.value })}
        />
        <span className="st-dim">
          Appended to Claude Code's own system prompt, not in place of it, so the agent keeps its tools'
          instructions. Up to 20,000 characters.
        </span>
      </label>
      <div className="st-field">
        <span>model</span>
        <div className="st-row">
          <select
            className="ui-select"
            value={exact ? 'exact' : p.model}
            onChange={(e) => {
              const v = e.target.value;
              setExact(v === 'exact');
              if (v !== 'exact') put({ model: v });
            }}
          >
            <option value="">the launch's choice</option>
            {TIERS.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
            <option value="exact">an exact model…</option>
          </select>
          {exact && (
            <ModelSelect
              catalog={models.catalog}
              value={TIERS.includes(p.model as ModelTier) ? '' : p.model}
              none="pick one"
              onChange={(id) => put({ model: id })}
              onRefresh={models.refresh}
              loading={models.loading}
            />
          )}
        </div>
      </div>
      <div className="st-field">
        <span>tool rules — shell, push, network and MCP are the launch's pills</span>
        <div className="st-rulegrid">
          {TOOL_RULES.map((r) => (
            <div key={r.id} className="st-rulerow">
              <span title={r.hint}>{r.label}</span>
              <span className="st-pills">
                {RULE_CHOICES.map((c) => (
                  <button
                    key={c.label}
                    type="button"
                    className="st-pill"
                    aria-pressed={p.tools[r.id] === c.value}
                    onClick={() => rule(r.id, c.value)}
                  >
                    {c.label}
                  </button>
                ))}
              </span>
            </div>
          ))}
        </div>
      </div>
      <label className="st-field">
        <span>skills to preload — names, separated by commas</span>
        <input className="st-wide" value={skills} placeholder="Claude Code's defaults" onChange={(e) => setSkills(e.target.value)} />
        <span className="st-dim">Only these are offered to the agent. Empty: every skill Claude Code would offer.</span>
      </label>
      {problem && <p className="st-err">{problem}</p>}
      <div className="st-row">
        <button type="button" className="st-btn" onClick={save}>
          save
        </button>
        <button type="button" className="st-btn" onClick={onCancel}>
          cancel
        </button>
      </div>
    </div>
  );
}

/**
 * Personas (Amendment 68): what each role is. The built-ins can be changed and put back
 * but not deleted; yours can be deleted. Spawn reads the same setting, so a change here
 * is what the next launch gets. A running or sleeping agent keeps what it launched with.
 */
function PersonasSection() {
  const raw = useSetting(PERSONAS_KEY);
  const list = personasFrom(raw);
  const params = useNavParams('settings');
  const [draft, setDraft] = useState<{ persona: Persona; isNew: boolean } | null>(null);
  useEffect(() => {
    if (params.section !== 'personas') return;
    const selected = personasFrom(raw).find((p) => p.id === params.persona);
    if (selected) setDraft({ persona: { ...selected, tools: { ...selected.tools }, skills: [...selected.skills] }, isNew: false });
    const frame = requestAnimationFrame(() => (document.querySelector('.st-persona-edit') ?? document.getElementById('st-personas'))?.scrollIntoView());
    return () => cancelAnimationFrame(frame);
  }, [params.section, params.persona, !!raw]);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);

  const save = (p: Persona): void => {
    writeSetting(PERSONAS_KEY, withPersona(raw, p));
    setDraft(null);
    setSaid(`Saved ${p.name}. The next launch uses it.`);
  };
  const reset = (p: Persona): void => {
    writeSetting(PERSONAS_KEY, resetPersona(raw, p.id));
    if (draft?.persona.id === p.id) setDraft(null);
    setSaid(`${p.name} is back as it shipped.`);
  };
  const remove = (p: Persona): void => {
    writeSetting(PERSONAS_KEY, withoutPersona(raw, p.id));
    setConfirm(null);
    if (draft?.persona.id === p.id) setDraft(null);
    setSaid(`Deleted ${p.name}. Agents launched as it keep what they launched with.`);
  };
  const create = (): void => {
    const id = newPersonaId(list);
    setConfirm(null);
    setSaid(null);
    setDraft({
      persona: { id, name: '', description: '', brief: '', systemPrompt: '', model: '', tools: {}, skills: [], builtIn: false },
      isNew: true,
    });
  };

  return (
    <>
      <p id="st-personas" className="st-dim">
        What each role is. A preset takes the persona of the same role for its system prompt, skills and tool
        rules, and keeps its own brief and model. A running agent keeps what it launched with.
      </p>
      <ul className="st-rules">
        {list.map((p) => (
          <li key={p.id} aria-current={draft?.persona.id === p.id ? 'true' : undefined}>
            <div className="st-rule-main">
              <span className="st-persona-name">
                <code>{p.name}</code>
                {p.builtIn && isEdited(p) && (
                  <span className="st-changed" title="Changed from the built-in. Reset puts it back.">
                    changed
                  </span>
                )}
                {!p.builtIn && <span className="st-dim">yours</span>}
              </span>
              <span className="st-dim">{p.description || 'No description.'}</span>
            </div>
            <span className="st-row st-persona-acts">
              <button
                type="button"
                className="st-btn"
                onClick={() => {
                  setConfirm(null);
                  setSaid(null);
                  setDraft({ persona: { ...p, tools: { ...p.tools }, skills: [...p.skills] }, isNew: false });
                }}
              >
                edit
              </button>
              {p.builtIn && isEdited(p) && (
                <button type="button" className="st-btn" onClick={() => reset(p)}>
                  reset
                </button>
              )}
              {!p.builtIn &&
                (confirm === p.id ? (
                  <>
                    <button type="button" className="st-btn st-danger" onClick={() => remove(p)}>
                      delete
                    </button>
                    <button type="button" className="st-btn" onClick={() => setConfirm(null)}>
                      keep
                    </button>
                  </>
                ) : (
                  <button type="button" className="st-btn" onClick={() => setConfirm(p.id)}>
                    delete…
                  </button>
                ))}
            </span>
          </li>
        ))}
      </ul>
      {draft ? (
        <PersonaEditor
          key={draft.persona.id}
          initial={draft.persona}
          isNew={draft.isNew}
          onSave={save}
          onCancel={() => setDraft(null)}
        />
      ) : (
        <button type="button" className="st-btn" onClick={create}>
          + new persona
        </button>
      )}
      {said && <p className="st-ok">{said}</p>}
    </>
  );
}

const THEMES: { id: ThemeChoice; label: string }[] = [
  { id: 'system', label: '◐ follow the system' },
  { id: 'light', label: '☀ light' },
  { id: 'dark', label: '☾ dark' },
];

function LookSection() {
  const { choice } = useTheme();
  const [done, setDone] = useState<string | null>(null);
  return (
    <>
      <div className="st-field">
        <span>theme</span>
        <div className="st-pills">
          {THEMES.map((t) => (
            <button key={t.id} type="button" className="st-pill" aria-pressed={choice === t.id} onClick={() => chooseTheme(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
      </div>
      <div className="st-row">
        <button
          type="button"
          className="st-btn"
          onClick={() => {
            for (const k of LAYOUT_KEYS) writeSetting(k, null);
            setDone('Every panel is back to its usual size.');
          }}
        >
          reset panel sizes
        </button>
        <button
          type="button"
          className="st-btn"
          onClick={() => {
            // The opened default folds too (Amendment 164), so an orchestrator's auto turns fold again.
            writeSetting('conductor.agentFolds', null);
            writeSetting('conductor.agentUnfolds', null);
            setDone('Every turn is back to how it starts.');
          }}
        >
          unfold every reply
        </button>
      </div>
      {done && <p className="st-dim">{done}</p>}
      <p className="st-dim">Notifications and the chime are switched on the Needs you screen (4).</p>
    </>
  );
}

function PermissionsSection() {
  const projects = useProjects();
  const [picked, setPicked] = useState<string | null>(null);
  // The highlighted project, like Files (Amendment 44), until you pick another here.
  const projectId =
    picked ?? (projects.some((p) => p.id === recall().projectId) ? recall().projectId! : (projects[0]?.id ?? null));
  const [rules, setRules] = useState<RuleView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!projectId) return;
    setError(null);
    listRules(projectId).then(
      (r) => setRules(r.rules),
      (err: unknown) => setError(errorText(err)),
    );
  }, [projectId]);
  useEffect(() => {
    setRules(null);
    setConfirm(null);
    setSaid(null);
    load();
  }, [load]);

  const revoke = async (r: RuleView): Promise<void> => {
    try {
      const { removed } = await revokeRule(r.id);
      setConfirm(null);
      setSaid([`Revoked ${ruleTitle(removed)}.`, copyLine(removed)].filter(Boolean).join(' '));
      load();
    } catch (err) {
      setError(errorText(err));
    }
  };

  if (projects.length === 0) return <p className="st-dim">No projects yet.</p>;
  return (
    <>
      <label className="st-field">
        <span>project</span>
        <select
          className="ui-select"
          value={projectId ?? ''}
          onChange={(e) => {
            setPicked(e.target.value);
            highlight(e.target.value);
          }}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <p className="st-dim">
        What you answered <b>allow always</b> to. Conductor allows a matching call from any agent in this
        project without asking.
      </p>
      {rules === null && !error && <p className="st-dim">Reading…</p>}
      {rules?.length === 0 && <p className="st-dim">Nothing is allowed always here.</p>}
      {rules && rules.length > 0 && (
        <ul className="st-rules">
          {rules.map((r) => (
            <li key={r.id}>
              <div className="st-rule-main">
                <code>{ruleTitle(r)}</code>
                <span className="st-dim">{ruleOrigin(r)}</span>
                {copyLine(r) && <span className="st-dim">{copyLine(r)}</span>}
              </div>
              {confirm === r.id ? (
                <span className="st-row">
                  <button type="button" className="st-btn st-danger" onClick={() => void revoke(r)}>
                    revoke
                  </button>
                  <button type="button" className="st-btn" onClick={() => setConfirm(null)}>
                    keep
                  </button>
                </span>
              ) : (
                <button type="button" className="st-btn" onClick={() => setConfirm(r.id)} title={REVOKE_NOTE}>
                  revoke…
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {confirm && <p className="st-dim">{REVOKE_NOTE}</p>}
      {said && <p className="st-ok">{said}</p>}
      {error && <p className="st-err">{error}</p>}
    </>
  );
}

function Settings() {
  return (
    <div className="st-screen">
      <div className="st-col">
        <Section title="Where it is kept">
          <StorageSection />
        </Section>
        <Section title="Agents">
          <SlotsSection />
          <StacksRow />
          <RetryDelaysRow />
        </Section>
        <Section title="Spend">
          <SpendSection />
        </Section>
        <Section title="Providers">
          <ProvidersSection />
        </Section>
        <Section title="Launch defaults">
          <LaunchSection />
        </Section>
        <Section title="Personas">
          <PersonasSection />
        </Section>
        <Section title="Agent Instructions">
          <AgentInstructions />
        </Section>
        <Section title="Allowed always">
          <PermissionsSection />
        </Section>
        <Section title="Terminal">
          <TerminalSection />
        </Section>
        <Section title="Look">
          <LookSection />
        </Section>
      </div>
    </div>
  );
}

export const screen: ScreenDef = {
  id: 'settings',
  label: 'Settings',
  hotkey: 's',
  order: 90,
  Component: Settings,
};
