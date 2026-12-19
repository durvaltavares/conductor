/**
 * The fleet's month read from the AI gateway's balance (Amendment 247).
 *
 * "Why is my cost this month so different than AI Gateway": Conductor prices tokens at Claude Code's
 * rates and the gateway bills at its own, about 18% more, so a correction typed in once (Amendment 206)
 * drifts again from the next run. The gateway says what is left of its budget on every answer
 * (`models.ts` `askBalance`), so with that budget set (`conductor.gatewayBudget`) the daemon reads it
 * every 15 minutes, once at start, and whenever the budget changes, and sets the month's correction to
 * the budget less what is left: the figure the gateway will bill. Everything that read a typed
 * correction reads this one: Settings and the fleet's monthly budget. The status bar uses the
 * reported remaining balance. The engines',
 * routes', projects' and agents' months stay as counted.
 *
 * A read that fails leaves the last correction where it was, and says why to the log and to a read
 * asked for from Settings. A balance above the budget is a budget set wrong, and changes nothing.
 */

import { GATEWAY_BUDGET_KEY, MONTH_CORRECTION_KEY, parseGatewayBudget, type MonthCorrection } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { hub } from '../hub.js';
import { onSettingsChanged, patchSettings, readSettings } from '../settings.js';
import { askBalance } from './models.js';
import { costMonthRaw, localMonth } from './store.js';

/** How often the balance is read. */
export const BALANCE_EVERY_MS = 15 * 60_000;

export type BalanceOutcome = { outcome: 'read' | 'off' | 'failed'; said: string };

/** The askers, behind one indirection so session/verify.ts can answer for them. Nothing else assigns these. */
export const balanceSources: { left: () => Promise<number | null> } = { left: askBalance };

const money = (usd: number): string => `$${usd.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * The correction that makes the month `budget − left`, as counted now, or why not: a balance above the
 * budget means the budget is set wrong. Pure but for `counted`.
 */
export function balanceCorrection(budgetUsd: number, leftUsd: number, counted: number, month: string, at: Date): MonthCorrection | string {
  if (leftUsd > budgetUsd) {
    return `the gateway has ${money(leftUsd)} left, more than the ${money(budgetUsd)} budget set in Settings: check the budget`;
  }
  const gatewayUsd = budgetUsd - leftUsd;
  const [year, monthNumber] = month.split('-').map(Number) as [number, number];
  const startsAt = new Date(year, monthNumber - 1, 1).toISOString();
  const resetsAt = new Date(year, monthNumber, 1).toISOString();
  return { month, usd: gatewayUsd - counted, gatewayUsd, at: at.toISOString(), read: { leftUsd, budgetUsd, startsAt, resetsAt } };
}

const inFlight = new WeakMap<Db, { budget: number; promise: Promise<BalanceOutcome> }>();

/** Read the balance now and set the month from it. Never throws. */
export function readBalance(db: Db): Promise<BalanceOutcome> {
  const budget = parseGatewayBudget(readSettings()[GATEWAY_BUDGET_KEY]);
  if (budget === null) return Promise.resolve({ outcome: 'off', said: "no gateway budget is set, so the gateway's balance isn't read" });
  const pending = inFlight.get(db);
  if (pending?.budget === budget) return pending.promise;
  const current = (): boolean => inFlight.get(db)?.promise === promise;
  const promise = readForBudget(db, budget, current).finally(() => {
    if (current()) inFlight.delete(db);
  });
  inFlight.set(db, { budget, promise });
  return promise;
}

async function readForBudget(db: Db, budget: number, current: () => boolean): Promise<BalanceOutcome> {
  const month = localMonth();
  let left: number | null;
  try {
    left = await balanceSources.left();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  if (!current() || parseGatewayBudget(readSettings()[GATEWAY_BUDGET_KEY]) !== budget) {
    return { outcome: 'off', said: 'The gateway budget changed during the read.' };
  }
  if (localMonth() !== month) return readForBudget(db, budget, current);
  if (left === null) return failed("the gateway's answer says nothing of its balance");
  const next = balanceCorrection(budget, left, costMonthRaw(db), month, new Date());
  if (typeof next === 'string') return failed(next);
  // The setting's watcher (routes/spend.ts) tells every page the month and looks at the budgets.
  const settings = patchSettings({ [MONTH_CORRECTION_KEY]: JSON.stringify(next) });
  try {
    hub().broadcast({ type: 'settings', settings });
  } catch {
    // The hub isn't up in unit-style use. Not fatal.
  }
  return { outcome: 'read', said: `the gateway has ${money(left)} left of ${money(budget)}, so this month is ${money(next.gatewayUsd)}` };
}

function failed(why: string): BalanceOutcome {
  console.error(`[balance] could not read the gateway's balance: ${why}`);
  return { outcome: 'failed', said: `couldn't read the gateway's balance: ${why}` };
}

/** Read it every 15 minutes, once now, and whenever the gateway budget changes. The stop function. */
export function startBalance(db: Db): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let generation = 0;
  const read = async (): Promise<void> => {
    const attempt = ++generation;
    clearTimeout(timer);
    if (parseGatewayBudget(readSettings()[GATEWAY_BUDGET_KEY]) === null) return;
    await readBalance(db);
    if (stopped || attempt !== generation) return;
    const now = new Date();
    const reset = new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime();
    timer = setTimeout(() => void read(), Math.min(BALANCE_EVERY_MS, reset - now.getTime()));
    timer.unref();
  };
  const off = onSettingsChanged((changed) => {
    if (changed.includes(GATEWAY_BUDGET_KEY)) void read();
  });
  void read();
  return () => {
    stopped = true;
    clearTimeout(timer);
    off();
  };
}
