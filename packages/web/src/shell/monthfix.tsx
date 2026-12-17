/**
 * The fleet's month set to the AI gateway's figure (Amendment 206): "sometimes there is a gap on
 * spend to month and the actual calculated by the AI gateway, allow me to update the spend to month
 * to align with the AI gateway."
 *
 * The daemon keeps the difference as a correction for this local month and counts on top of it;
 * these show it. The status bar's month wears a mark that says, on hover, by how much and when;
 * Settings, under the monthly budget, sets, changes and clears it; and the tables by provider say
 * that their rows are as counted. With the gateway's budget set, the month is read from its balance
 * instead (Amendment 247). No stylesheet here, so lib/verify.ts renders them.
 */

import { useState } from 'react';
import type { GatewayBalanceResponse, MonthCorrection, MonthCorrectionResponse } from '@conductor/shared';
import { api } from '../lib/feed.js';
import { errorText } from '../lib/errors.js';
import {
  MONTH_CORRECTED_MARK,
  MONTH_TITLE,
  gatewayBudgetDraft,
  gatewayDraft,
  monthCorrectionWords,
  monthMeter,
  monthTitle,
  monthWords,
  providerCorrectionNote,
} from './spend.js';

/** Sets the month to the gateway's figure, or with null clears the correction. */
export function sendMonthCorrection(gatewayUsd: number | null): Promise<MonthCorrectionResponse> {
  return api<MonthCorrectionResponse>('/api/spend/month-correction', { method: 'POST', body: { gatewayUsd } });
}

/**
 * The status bar's month (Amendment 182): against the monthly budget when there is one, in the
 * meter's colours. Corrected, it ends in the mark, and its hover says by how much and when.
 */
export function MonthFigure({
  costMonth,
  budget,
  correction,
  now,
}: {
  costMonth: number;
  budget: number | null;
  correction: MonthCorrection | null;
  now?: Date;
}) {
  const mark = correction === null ? null : <span className="sh-spend-mark">{MONTH_CORRECTED_MARK}</span>;
  if (budget === null) {
    return (
      <span className="sh-spend-total" title={monthTitle(MONTH_TITLE, correction, now)}>
        {monthWords(costMonth)}
        {mark}
      </span>
    );
  }
  const m = monthMeter(costMonth, budget);
  return (
    <span className="sh-spend-month" data-tone={m.tone} title={monthTitle(m.title, correction, now)}>
      · {m.label}
      {mark}
    </span>
  );
}

/**
 * Settings' line under the monthly budget: `this month $X · match the AI gateway`, which opens
 * `the gateway says $ [ ] · set · cancel`; with a correction, what it is, `· change · clear`. In a
 * box of its own, lit, rather than one more dim line, which was hard to find (Amendment 245).
 * `send` is `sendMonthCorrection` on the page; the new month comes back on the feed.
 */
export function MonthCorrectionLine({
  costMonth,
  correction,
  now,
  send = sendMonthCorrection,
  startOpen = false,
}: {
  costMonth: number;
  correction: MonthCorrection | null;
  now?: Date;
  send?: (gatewayUsd: number | null) => Promise<unknown>;
  startOpen?: boolean;
}) {
  const [open, setOpen] = useState(startOpen);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = draft.trim() === '' ? null : gatewayDraft(draft);
  const problem = read !== null && 'problem' in read ? read.problem : null;

  const go = async (gatewayUsd: number | null): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await send(gatewayUsd);
      setOpen(false);
      setDraft('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const set = (): void => {
    if (read !== null && 'gatewayUsd' in read) void go(read.gatewayUsd);
  };
  const cancel = (): void => {
    setOpen(false);
    setDraft('');
    setError(null);
  };

  return (
    <>
      {open ? (
        <p className="st-monthfix" role="group" aria-label="match the AI gateway">
          the gateway says ${' '}
          <input
            inputMode="decimal"
            className="st-monthfix-input"
            aria-label="the AI gateway's spend this month, in dollars"
            value={draft}
            placeholder={costMonth.toFixed(2)}
            disabled={busy}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') set();
              else if (e.key === 'Escape') cancel();
            }}
          />{' '}
          ·{' '}
          <button type="button" className="st-link" disabled={busy || read === null || problem !== null} onClick={set}>
            {busy ? 'setting…' : 'set'}
          </button>{' '}
          ·{' '}
          <button type="button" className="st-link" disabled={busy} onClick={cancel}>
            cancel
          </button>
        </p>
      ) : (
        <p className="st-monthfix">
          {monthCorrectionWords(costMonth, correction, now)} ·{' '}
          {correction === null ? (
            <button type="button" className="st-link" onClick={() => setOpen(true)}>
              match the AI gateway
            </button>
          ) : (
            <>
              <button type="button" className="st-link" disabled={busy} onClick={() => setOpen(true)}>
                change
              </button>{' '}
              ·{' '}
              <button type="button" className="st-link" disabled={busy} onClick={() => void go(null)}>
                clear
              </button>
            </>
          )}
        </p>
      )}
      {(problem ?? error) && <p className="st-err">{problem ?? error}</p>}
    </>
  );
}

/** Reads the gateway's balance now and sets the month from it (Amendment 247). */
export function readGatewayBalance(): Promise<GatewayBalanceResponse> {
  return api<GatewayBalanceResponse>('/api/spend/gateway-balance', { method: 'POST' });
}

/**
 * The gateway's monthly budget (Amendment 247), under the month's line: set, the daemon reads what the
 * gateway has left every 15 minutes and the month is the budget less that. `stored` is the setting,
 * `write` sets it (null clears), and `read` is `readGatewayBalance` on the page.
 */
export function GatewayBudgetField({
  stored,
  write,
  read = readGatewayBalance,
}: {
  stored: string | null;
  write: (value: string | null) => void;
  read?: () => Promise<{ said: string }>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const parsed = draft === null ? null : gatewayBudgetDraft(draft);
  const problem = parsed !== null && 'problem' in parsed ? parsed.problem : null;
  const commit = (): void => {
    if (parsed === null || 'problem' in parsed) return;
    write(parsed.value === null ? null : String(parsed.value));
    setDraft(null);
    setSaid(null);
  };
  const now = async (): Promise<void> => {
    setBusy(true);
    try {
      setSaid((await read()).said);
    } catch (err) {
      setSaid(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <label className="st-field">
        <span>the AI gateway's monthly budget, in dollars — empty not to read its balance</span>
        <input
          inputMode="decimal"
          aria-label="the AI gateway's monthly budget, in dollars"
          value={draft ?? stored ?? ''}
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
      ) : stored ? (
        <p className="st-dim">
          Conductor reads what the gateway has left every 15 minutes and sets this month to the budget less that, which
          is what the gateway bills. Each engine's, project's and agent's spend stays as Conductor counts it.{' '}
          <button type="button" className="st-link" disabled={busy} onClick={() => void now()}>
            {busy ? 'reading…' : 'read now'}
          </button>
          {said !== null && <> · {said}</>}
        </p>
      ) : (
        <p className="st-dim">Set it to read this month from the gateway itself, every 15 minutes, rather than typing its figure in.</p>
      )}
    </>
  );
}

/** Under a table by provider, while the fleet's month is corrected; nothing otherwise. */
export function ProviderCorrectionNote({ correction, className }: { correction: MonthCorrection | null; className: string }) {
  if (correction === null) return null;
  return <p className={className}>{providerCorrectionNote(correction)}</p>;
}
