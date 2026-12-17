/**
 * The daily budget (Amendment 59). W0's: the status bar shows today's spend against it,
 * and reaching it is an alert in Needs You. It warns, by the user's choice: nothing is
 * stopped or paused. "Today" is local, midnight to midnight, as `cost_daily` counts it.
 */

import { GATEWAY_BUDGET_KEY, MONTH_CORRECTION_KEY, PROVIDER_BUDGETS_KEY, gatewayBudgetProblem, monthCorrectionProblem, parseProviderBudgets, providerBudgetsProblem } from '@conductor/shared';
import type { Db } from './db/index.js';
import { hub } from './hub.js';
import { localDay, spendFigures } from './session/store.js';
import { readSettings, settingRule } from './settings.js';

export const DAILY_KEY = 'conductor.dailyBudget';
export const DAILY_MAX = 1_000_000;

/** Dollars, or null when none is set. */
export function dailyBudget(): number | null {
  const n = Number(readSettings()[DAILY_KEY]);
  return Number.isFinite(n) && n > 0 && n <= DAILY_MAX ? n : null;
}

settingRule(DAILY_KEY, (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= DAILY_MAX ? null : `dollars, more than 0 and up to ${DAILY_MAX.toLocaleString('en')}`;
});

/**
 * The fleet's monthly budget (Amendment 182), beside the daily one and read the same way: dollars,
 * or null when none is set. The month is local, as the day is (`localMonth`). It only warns.
 * Each project may have its own, a column of `projects` (290_project_monthly_budget.sql).
 */
export const MONTHLY_KEY = 'conductor.monthlyBudget';

export function monthlyBudget(): number | null {
  const n = Number(readSettings()[MONTHLY_KEY]);
  return Number.isFinite(n) && n > 0 && n <= DAILY_MAX ? n : null;
}

/** Whether `n` may be a monthly budget: a project's is held to the fleet's rule. */
export function monthlyBudgetProblem(n: unknown): string | null {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= DAILY_MAX
    ? null
    : `dollars, more than 0 and up to ${DAILY_MAX.toLocaleString('en')}`;
}

settingRule(MONTHLY_KEY, (v) => monthlyBudgetProblem(Number(v)));

/**
 * The fleet's month set to the AI gateway's figure (Amendment 206): `{ month, usd, gatewayUsd, at }`,
 * written by POST /api/spend/month-correction (routes/spend.ts). `costMonth` adds `usd` for its month
 * only, so an earlier month's is ignored and left, never removed at the turn.
 */
settingRule(MONTH_CORRECTION_KEY, monthCorrectionProblem);

/** The gateway's monthly budget (Amendment 247): set, the month is read from its balance (`session/balance.ts`). */
settingRule(GATEWAY_BUDGET_KEY, gatewayBudgetProblem);

/**
 * A monthly budget for each engine and each Claude route (Amendment 188), beside the fleet's: one
 * setting, `conductor.monthlyBudget.providers`, a JSON object of key → number. Claude and its routes
 * are in dollars, Copilot and OpenRouter in tokens; the rule (shared, so the page says the same)
 * refuses an unknown engine, a route anywhere but under Claude, and a number out of range. It only
 * warns, as every budget does. The budgets set, key → number; none set is an empty object.
 */
export function providerBudgets(): Record<string, number> {
  return parseProviderBudgets(readSettings()[PROVIDER_BUDGETS_KEY]);
}

settingRule(PROVIDER_BUDGETS_KEY, providerBudgetsProblem);

const listeners = new Set<() => void>();

/** Told whenever today's spend grows. */
export function onCostChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function costChanged(): void {
  for (const l of listeners) l();
}

/**
 * Every open page is told what has been spent: today's figure (Amendment 59), the fleet's
 * all-time total and each project's today and total (Amendment 146), and the month's, the fleet's
 * and each project's (Amendment 182), and each engine's and Claude route's (Amendment 188), and the
 * fleet's month's correction to the gateway's figure (Amendment 206). Called whenever spend is
 * credited, in either unit, and at the day change. No hub outside the daemon is not fatal.
 */
export function broadcastSpend(db: Db): void {
  try {
    hub().broadcast({ type: 'cost', ...spendFigures(db) });
  } catch {
    // No hub outside the daemon (the spike). Not fatal.
  }
}

/** How often the day is looked at. Short, because a machine that sleeps through midnight wakes late. */
export const DAY_CHECK_MS = 30_000;

/**
 * Notices the day changing (Amendment 103). The daemon already counts the day right, one
 * `cost_daily` row per local day, but an open page is told today's spend only when it
 * connects and when a run's spend grows; a tab left open past midnight kept yesterday's
 * figure. So the day is looked at on a short interval and compared with the last one
 * seen, rather than waiting on one long timer to midnight: a machine that sleeps through
 * midnight fires that timer late, and a clock moved by hand fires it never.
 *
 * "The day" is the daemon process's local one, as `localDay` reads it. Nothing sets `TZ`.
 */
export class DayWatch {
  #seen: string;
  #timer: NodeJS.Timeout | null = null;

  /**
   * `onTurn` hears the new day and the one before, the first time a look finds them
   * different. `today` is the clock, for a check that has to move the day.
   */
  constructor(
    private readonly onTurn: (day: string, was: string) => void,
    private readonly today: () => string = localDay,
  ) {
    this.#seen = today();
  }

  /** Look once. True when the day was not the one last seen: then it is, and `onTurn` ran. */
  check(): boolean {
    const day = this.today();
    if (day === this.#seen) return false;
    const was = this.#seen;
    this.#seen = day;
    this.onTurn(day, was);
    return true;
  }

  /** Look every `everyMs`. The timer never keeps the daemon alive. */
  start(everyMs = DAY_CHECK_MS): void {
    this.stop();
    this.#timer = setInterval(() => this.check(), everyMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}

let watch: DayWatch | null = null;

const turnListeners = new Set<(day: string, was: string) => void>();

/**
 * Told when the day changes (Amendment 129), after the status bar and the alerts have been:
 * the new day and the one before. The supervisor tells every tab its budgets read from zero
 * here, since an agent's budget is per day. Another listener rather than a change to the watch: the watch stays the
 * one Amendment 103 describes, and a listener that throws does not stop the others.
 */
export function onDayTurn(fn: (day: string, was: string) => void): () => void {
  turnListeners.add(fn);
  return () => turnListeners.delete(fn);
}

/**
 * Every open page is told the new day's total (0, at midnight), and the daily budget's
 * alert is checked against it; then whoever listens (`onDayTurn`) is told. Returns the way
 * to stop. Called by `Alerts.start`, which also refreshes at midnight for notes due.
 */
export function startDayWatch(db: Db): () => void {
  watch?.stop();
  const mine = new DayWatch((day, was) => {
    // Today's figures go back to zero; the totals do not (Amendment 146).
    broadcastSpend(db);
    costChanged();
    for (const l of [...turnListeners]) {
      try {
        l(day, was);
      } catch (err) {
        console.error('[daily] a listener for the day changing failed', err);
      }
    }
  });
  watch = mine;
  mine.start();
  return () => {
    mine.stop();
    if (watch === mine) watch = null;
  };
}

/** The running watch, for a check that drives the clock. Null when none is started. */
export function dayWatch(): DayWatch | null {
  return watch;
}
