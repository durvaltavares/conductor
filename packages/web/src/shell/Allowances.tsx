import { useEffect, useState } from 'react';
import { GATEWAY_BUDGET_KEY, parseGatewayBudget, type AllowanceReading, type ClaudeUsageResponse, type CodexUsageResponse, type CodexUsageWindow, type GatewayAllowanceHistory } from '@conductor/shared';
import { api } from '../lib/feed.js';
import { useSetting } from '../lib/settings.js';
import { useMonthCorrection } from '../lib/store.js';
import { fmtIn, fmtWhen } from '../lib/when.js';
import { useNow } from './clock.js';
import { allowancePlot, allowanceStatus, dollars, type AllowanceSample } from './spend.js';
import { AllowanceChart } from './AllowanceChart.js';

const WEEKLY = 10_080;
const POLL_MS = 60_000;
const SUBSCRIPTION_FRESH_MS = 2 * POLL_MS;
const GATEWAY_FRESH_MS = 17 * POLL_MS;

function useAllowance<T>(path: string, live: boolean, resets: (data: T) => (string | null)[]) {
  const [state, setState] = useState<{ data: T | null; stale: boolean }>({ data: null, stale: false });
  useEffect(() => {
    if (!live) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    let delay = POLL_MS;
    async function read() {
      let next = POLL_MS;
      try {
        const data = await api<T>(path);
        if (!current) return;
        setState({ data, stale: false });
        delay = POLL_MS;
        const now = Date.now();
        const untilReset = resets(data).map((at) => at ? Date.parse(at) - now : NaN).filter((ms) => ms > 0);
        next = Math.min(POLL_MS, ...untilReset);
      } catch {
        if (!current) return;
        setState((previous) => ({ ...previous, stale: true }));
        next = delay;
        delay = Math.min(delay * 2, 5 * POLL_MS);
      }
      if (current) timer = setTimeout(() => void read(), Math.max(250, next));
    }
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [live, path, resets]);
  return state;
}

const codexResets = (data: CodexUsageResponse) => data.windows.filter((w) => w.durationMinutes === WEEKLY).map((w) => w.resetsAt);
const claudeResets = (data: ClaudeUsageResponse) => [data.fiveHour?.resetsAt ?? null, data.weekly?.resetsAt ?? null];

function subscription(window: CodexUsageWindow | null | undefined, checked: string | null | undefined, stale: boolean): AllowanceSample | null {
  if (!window && !checked) return null;
  const resetsAt = Date.parse(window?.resetsAt ?? '');
  const duration = window?.durationMinutes ?? 0;
  return { remaining: window?.remainingPercent ?? NaN, limit: 100, checkedAt: Date.parse(checked ?? ''),
    startsAt: duration > 0 ? resetsAt - duration * 60_000 : NaN, resetsAt, stale };
}

function useGatewayHistory(open: boolean, live: boolean, checkedAt: number | undefined) {
  const [data, setData] = useState<GatewayAllowanceHistory | null>(null);
  useEffect(() => {
    if (!open) { setData(null); return; }
    if (!live || !Number.isFinite(checkedAt)) return;
    let current = true;
    api<GatewayAllowanceHistory | null>('/api/spend/gateway-history').then((result) => {
      if (current) setData(result);
    }, () => { if (current) setData(null); });
    return () => { current = false; };
  }, [open, live, checkedAt]);
  return data?.checkedAt === checkedAt ? data?.history : undefined;
}

function Allowance({ label, sample, now, freshMs, currency, history, open, onOpen }: {
  label: string;
  sample: AllowanceSample | null;
  now: number;
  freshMs: number;
  currency?: boolean;
  history?: AllowanceReading[] | undefined;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const status = allowanceStatus(sample, now, freshMs);
  const usable = sample && Number.isFinite(sample.remaining) && sample.remaining >= 0 && sample.remaining <= sample.limit;
  const amount = status.stale ? 'Awaiting refresh' : usable
    ? currency ? `${dollars(sample.remaining)} of ${dollars(sample.limit)} left`
      : `${sample.remaining.toLocaleString(undefined, { maximumFractionDigits: 2 })}% left`
    : 'Unavailable';
  const reset = sample && Number.isFinite(sample.resetsAt) ? new Date(sample.resetsAt).toISOString() : null;
  const checked = sample && Number.isFinite(sample.checkedAt) ? new Date(sample.checkedAt).toISOString() : null;
  const plot = open && sample && (!currency || history) ? allowancePlot(sample, history ?? [], now, freshMs) : null;
  return (
    <details className="sh-status-menu sh-allowance" name="status-bar-details" data-tone={status.tone}
      onToggle={(event) => onOpen(event.currentTarget.open)}>
      <summary aria-label={`${label}, ${amount}. ${status.text}`}>
        {label} <strong>{amount}</strong>
      </summary>
      <div className="sh-status-details">
        <strong>{label}</strong>
        <div>{status.text}</div>
        <div>{reset ? `Resets ${fmtWhen(reset)} (${sample!.resetsAt > now ? fmtIn(reset, new Date(now)) : 'awaiting refresh'})` : 'Reset time unavailable'}</div>
        <div>{checked ? `Last checked ${fmtWhen(checked)}` : 'Last check unavailable'}</div>
        {plot ? <AllowanceChart key={plot.reset} label={label} plot={plot} now={now} currency={currency} /> : open && <div>Chart unavailable</div>}
        {!plot && status.depletion !== null && Number.isFinite(new Date(status.depletion).getTime()) &&
          <div>Estimated depletion at the average rate {fmtWhen(new Date(status.depletion).toISOString())}.</div>}
      </div>
    </details>
  );
}

export function Allowances({ live }: { live: boolean }) {
  type Window = 'gateway' | 'chatgpt' | 'claude-five' | 'claude-week';
  const [open, setOpen] = useState<Window | null>(null);
  const toggle = (window: Window) => (shown: boolean) => setOpen((previous) => shown ? window : previous === window ? null : previous);
  const now = Math.max(useNow(), Date.now());
  const correction = useMonthCorrection();
  const budget = parseGatewayBudget(useSetting(GATEWAY_BUDGET_KEY));
  const codex = useAllowance(open === 'chatgpt' ? '/api/providers/codex/usage?history=1' : '/api/providers/codex/usage', live, codexResets);
  const claude = useAllowance(open === 'claude-five' || open === 'claude-week'
    ? '/api/providers/claude/usage?history=1' : '/api/providers/claude/usage', live, claudeResets);
  const read = correction?.read;
  const gateway = read && read.budgetUsd === budget ? {
    remaining: read.leftUsd, limit: read.budgetUsd, checkedAt: Date.parse(correction!.at),
    startsAt: Date.parse(read.startsAt ?? ''), resetsAt: Date.parse(read.resetsAt ?? ''),
    stale: !live || !read.resetsAt,
  } : null;
  const gatewayHistory = useGatewayHistory(open === 'gateway', live, gateway?.checkedAt);
  const weekly = codex.data?.windows.find((w) => w.durationMinutes === WEEKLY);
  const codexStale = !live || codex.stale || codex.data?.stale === true;
  const claudeStale = !live || claude.stale || claude.data?.stale === true;
  return (
    <>
      <Allowance label="AI Gateway" sample={gateway} now={now} freshMs={GATEWAY_FRESH_MS} currency history={gatewayHistory} open={open === 'gateway'} onOpen={toggle('gateway')} />
      <Allowance label="ChatGPT weekly" sample={subscription(weekly, codex.data?.checkedAt, codexStale)} now={now} freshMs={SUBSCRIPTION_FRESH_MS}
        history={codex.stale ? undefined : weekly?.history} open={open === 'chatgpt'} onOpen={toggle('chatgpt')} />
      <Allowance label="Claude 5-hour" sample={subscription(claude.data?.fiveHour, claude.data?.checkedAt, claudeStale)} now={now} freshMs={SUBSCRIPTION_FRESH_MS}
        history={claude.stale ? undefined : claude.data?.fiveHour?.history} open={open === 'claude-five'} onOpen={toggle('claude-five')} />
      <Allowance label="Claude weekly" sample={subscription(claude.data?.weekly, claude.data?.checkedAt, claudeStale)} now={now} freshMs={SUBSCRIPTION_FRESH_MS}
        history={claude.stale ? undefined : claude.data?.weekly?.history} open={open === 'claude-week'} onOpen={toggle('claude-week')} />
    </>
  );
}
