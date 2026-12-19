import { createHmac } from 'node:crypto';
import type { AllowanceReading, CodexUsageWindow } from '@conductor/shared';
import { tx, type Db } from '../db/index.js';

const KEEP_MS = 35 * 24 * 60 * 60_000;
const MAX_SAMPLES = 40_000;

export interface AllowanceCycle {
  window: 'gateway-month' | 'chatgpt-week' | 'claude-five-hour' | 'claude-week';
  account: string;
  start: number;
  reset: number;
  budget: number;
}

/** Derive a local identifier. Keep provider account metadata and credentials out of SQLite and the wire. */
export function allowanceAccount(db: Db, identity: string, gateway = false): string {
  const row = db.prepare('SELECT secret, gateway_revision FROM allowance_local WHERE id = 1').get()!;
  return createHmac('sha256', String(row.secret)).update(JSON.stringify([gateway ? row.gateway_revision : null, identity])).digest('hex');
}

export function syncGatewayAllowanceBudget(db: Db, budget: number | null): boolean {
  return db.prepare(`UPDATE allowance_local SET gateway_budget = ?, gateway_revision = gateway_revision + 1
    WHERE id = 1 AND gateway_budget IS NOT ?`).run(budget, budget).changes !== 0;
}

function cycleKey(cycle: AllowanceCycle) {
  return [cycle.window, cycle.account, cycle.start, cycle.reset, cycle.budget] as const;
}

export function pruneAllowanceHistory(db: Db, now = Date.now()): void {
  db.prepare('DELETE FROM allowance_samples WHERE checked_at < ?').run(now - KEEP_MS);
  db.prepare(`DELETE FROM allowance_samples WHERE rowid IN (
    SELECT rowid FROM allowance_samples ORDER BY checked_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).run(MAX_SAMPLES);
}

export function recordAllowance(db: Db, cycle: AllowanceCycle, reading: AllowanceReading, now = Date.now()): void {
  if (!Number.isFinite(cycle.start) || !Number.isFinite(cycle.reset) || !Number.isFinite(cycle.budget) || cycle.budget <= 0 ||
      !Number.isFinite(reading.at) || reading.at < cycle.start || reading.at >= cycle.reset || reading.at > now ||
      !Number.isFinite(reading.remaining) || reading.remaining < 0 || reading.remaining > cycle.budget) return;
  tx(db, () => {
    const result = db.prepare(`INSERT OR IGNORE INTO allowance_samples
      (window, account, starts_at, resets_at, budget, checked_at, remaining) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(...cycleKey(cycle), reading.at, reading.remaining);
    if (result.changes) pruneAllowanceHistory(db, now);
  });
}

export function readAllowanceHistory(db: Db, cycle: AllowanceCycle, through: number): AllowanceReading[] {
  return db.prepare(`SELECT checked_at AS at, remaining FROM allowance_samples
    WHERE window = ? AND account = ? AND starts_at = ? AND resets_at = ? AND budget = ? AND checked_at <= ?
    ORDER BY checked_at`).all(...cycleKey(cycle), through).map((row) => ({ at: Number(row.at), remaining: Number(row.remaining) }));
}

export function subscriptionAllowance<T extends CodexUsageWindow | null>(
  db: Db, kind: AllowanceCycle['window'], account: string | null, window: T,
  checkedAt: string | null | undefined, stale: boolean | undefined, includeHistory: boolean,
): T {
  if (!account || !window?.durationMinutes) return window;
  const reset = Date.parse(window.resetsAt ?? ''), at = Date.parse(checkedAt ?? '');
  if (!Number.isFinite(reset) || !Number.isFinite(at) || reset <= Date.now()) return window;
  const cycle = { window: kind, account: allowanceAccount(db, account), start: reset - window.durationMinutes * 60_000, reset, budget: 100 };
  if (!stale) recordAllowance(db, cycle, { at, remaining: window.remainingPercent });
  return includeHistory ? { ...window, history: readAllowanceHistory(db, cycle, at) } : window;
}
