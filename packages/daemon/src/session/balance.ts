/**
 * The fleet's month read from the AI gateway's balance (Amendment 247).
 *
 * "Why is my cost this month so different than AI Gateway": Conductor prices tokens at Claude Code's
 * rates and the gateway bills at its own, about 18% more, so a correction typed in once (Amendment 206)
 * drifts again from the next run. The gateway says what is left of its budget on every answer
 * (`models.ts` `askBalance`), so with that budget set (`conductor.gatewayBudget`) the daemon reads it
 * every 15 minutes, once at start, and whenever the budget changes, and sets the month's correction to
 * the budget less what is left: the figure the gateway will bill. Everything that read a typed
 * correction reads this one: the status bar, Settings and the fleet's monthly budget. The engines',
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
  return { month, usd: gatewayUsd - counted, gatewayUsd, at: at.toISOString(), read: { leftUsd, budgetUsd } };
}

/** Read the balance now and set the month from it. Never throws. */
export async function readBalance(db: Db): Promise<BalanceOutcome> {
  const budget = parseGatewayBudget(readSettings()[GATEWAY_BUDGET_KEY]);
  if (budget === null) return { outcome: 'off', said: "no gateway budget is set, so the gateway's balance isn't read" };
  let left: number | null;
  try {
    left = await balanceSources.left();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  if (left === null) return failed("the gateway's answer says nothing of its balance");
  const next = balanceCorrection(budget, left, costMonthRaw(db), localMonth(), new Date());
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
  const read = (): void => {
    if (parseGatewayBudget(readSettings()[GATEWAY_BUDGET_KEY]) !== null) void readBalance(db);
  };
  const timer = setInterval(read, BALANCE_EVERY_MS);
  timer.unref();
  const off = onSettingsChanged((changed) => {
    if (changed.includes(GATEWAY_BUDGET_KEY)) read();
  });
  read();
  return () => {
    clearInterval(timer);
    off();
  };
}
