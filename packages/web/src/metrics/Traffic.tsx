import { useEffect, useMemo, useState } from 'react';
import type { TrafficHistory } from '@conductor/shared';
import { errorText } from '../lib/errors.js';
import { api } from '../lib/feed.js';
import { providerLabel } from '../lib/providers.js';
import { normalizeTrafficHistory, type TrafficResponse } from './rules.js';
import './traffic.css';

const MINUTE = 60_000;
const time = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const axisTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const axisDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const ranges = [{ value: 15, label: '15 minutes' }, { value: 60, label: '1 hour' }, { value: 360, label: '6 hours' }, { value: 1440, label: '24 hours' }];
const count = new Intl.NumberFormat();
const providerName = (id: string) => id === 'unknown' ? 'Unknown provider' : providerLabel(id);

const tokens = [
  { key: 'input', label: 'Input tokens', color: 'var(--you)' },
  { key: 'output', label: 'Output tokens', color: 'var(--live)' },
] as const;
const signals = [
  { key: 'reports', label: 'Usage reports', color: 'var(--idle)' },
  { key: 'retries', label: 'Retry events', color: 'var(--fail)' },
] as const;
const activity = [
  { key: 'messages', label: 'Messages', color: 'var(--you)' },
  { key: 'replies', label: 'Reply events', color: 'var(--live)' },
  { key: 'tools', label: 'Tool starts', color: 'var(--idle)' },
  { key: 'requests', label: 'Requests', color: 'var(--need)' },
] as const;

const series = [...tokens, ...signals, ...activity];
type Series = (typeof series)[number];
type Bucket = Record<Series['key'], number>;

function bucketsFor(history: TrafficHistory, provider: string): Bucket[] {
  const buckets = Array.from({ length: Math.ceil((history.end - history.start) / history.bucketMs) }, (): Bucket => ({
    input: 0, output: 0, reports: 0, retries: 0, messages: 0, replies: 0, tools: 0, requests: 0,
  }));
  for (const point of history.points) {
    if (provider && point.provider !== null && point.provider !== provider) continue;
    const bucket = buckets[(point.minute - history.start) / history.bucketMs];
    if (bucket) for (const { key } of series) bucket[key] += point[key];
  }
  return buckets;
}

export function Traffic({ fixture }: { fixture: boolean }) {
  const [history, setHistory] = useState<ReturnType<typeof normalizeTrafficHistory> | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [provider, setProvider] = useState('');
  const [selected, setSelected] = useState<number | null>(null);
  const [duration, setDuration] = useState('60');
  const [paused, setPaused] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [custom, setCustom] = useState<{ start: number; end: number } | null>(null);
  const [rangeError, setRangeError] = useState<string | null>(null);

  useEffect(() => {
    if (fixture || paused || (duration === 'custom' && !custom)) return;
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const end = Date.now();
        const range = duration === 'custom' ? custom! : { start: end - Number(duration) * MINUTE, end };
        const response = await api<TrafficResponse>(`/api/diagnostics/traffic?start=${range.start}&end=${range.end}`);
        if (mounted) {
          const data = normalizeTrafficHistory(response);
          setHistory(data);
          setNote(null);
          if (data.hourlyOnly && duration !== '60') setDuration('60');
        }
      } catch (err) {
        if (mounted) setNote(errorText(err));
      } finally {
        if (mounted && duration !== 'custom') timer = setTimeout(() => void load(), 10_000);
      }
    }
    void load();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [fixture, duration, paused, custom]);

  const providers = useMemo(
    () => [...new Set(history?.points.flatMap((p) => p.provider === null ? [] : [p.provider]))].sort(),
    [history],
  );
  const filter = providers.includes(provider) ? provider : '';
  const buckets = useMemo(() => history ? bucketsFor(history, filter) : [], [history, filter]);

  if (fixture) return <p className="diag-traffic-note">Traffic history is available when connected to the daemon.</p>;
  const activeIndex = history && selected !== null
    ? Math.min(buckets.length - 1, Math.max(0, Math.floor((selected - history.start) / history.bucketMs)))
    : buckets.length - 1;
  const active = history && history.start + activeIndex * history.bucketMs;
  const interval = history && active !== null ? `${time.format(active)} to ${time.format(Math.min(history.end, active + history.bucketMs))}` : '';
  const axis = history && new Date(history.start).toDateString() !== new Date(history.end).toDateString() ? axisDate : axisTime;
  return (
    <div className="diag-traffic">
      <div className="diag-traffic-controls">
        <label>Time range{' '}
          <select className="ui-select" value={duration} disabled={history?.hourlyOnly} onChange={(event) => {
            setDuration(event.target.value);
            setHistory(null);
            setSelected(null);
            setCustom(null);
            setPaused(false);
            setNote(null);
            setRangeError(null);
          }}>
            {ranges.map((range) => <option key={range.value} value={range.value}>{range.label}</option>)}
            <option value="custom">Custom</option>
          </select>
        </label>
        {duration !== 'custom' && <button type="button" className="mt-btn" disabled={!history} onClick={() => setPaused(!paused)}>{paused ? 'Resume live' : 'Pause live'}</button>}
        <label>Provider{' '}
          <select className="ui-select" value={filter} onChange={(event) => setProvider(event.target.value)}>
            <option value="">All providers</option>
            {providers.map((id) => <option key={id} value={id}>{providerName(id)}</option>)}
          </select>
        </label>
      </div>
      {duration === 'custom' && <form className="diag-traffic-controls" onSubmit={(event) => {
        event.preventDefault();
        const start = Date.parse(from), end = Date.parse(to);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end > Date.now() || end - start > 7 * 1440 * MINUTE) {
          setRangeError('Choose a range of up to seven days ending at or before now.');
          return;
        }
        setRangeError(null);
        setNote(null);
        setHistory(null);
        setSelected(null);
        setCustom({ start, end });
      }}>
        <label>Start <input type="datetime-local" required value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>End <input type="datetime-local" required value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <button type="submit" className="mt-btn">Apply range</button>
      </form>}
      {rangeError && <p role="alert" className="diag-traffic-note">{rangeError}</p>}
      {note && <p role="status" className="diag-traffic-note">{history ? 'Showing the last available data. ' : ''}{note}</p>}
      {history?.hourlyOnly && <p className="diag-traffic-note">The running daemon provides the last hour. More time ranges are available when it loads the updated version.</p>}
      {!history && !note && (duration !== 'custom' || custom) && <p role="status" className="diag-traffic-note">Loading traffic history…</p>}
      {history && <>
      <p className="diag-traffic-note">{time.format(history.start)} to {time.format(history.end)} · All projects</p>
      <Plot title="Provider tokens" series={tokens} buckets={buckets} active={activeIndex} />
      <Plot title="Provider reports and retries" series={signals} buckets={buckets} active={activeIndex} />
      <Plot title="Conductor activity" series={activity} buckets={buckets} active={activeIndex} />
      <div className="diag-traffic-times">
        {[history.start, history.start + (history.end - history.start) / 2, history.end].map((minute) => <span key={minute}>{axis.format(minute)}</span>)}
      </div>
      <label className="diag-traffic-controls">
        Inspect · {interval}
        <input
          type="range"
          min={0}
          max={buckets.length - 1}
          value={activeIndex}
          aria-valuetext={interval}
          onChange={(event) => {
            const index = event.target.valueAsNumber;
            setSelected(index === buckets.length - 1 ? null : history.start + index * history.bucketMs);
          }}
        />
      </label>
      <p className="diag-traffic-note">Tokens are recorded when providers report usage. Earlier events may only show a usage report.</p>
      </>}
    </div>
  );
}

function Plot({ title, series, buckets, active }: {
  title: string;
  series: readonly Series[];
  buckets: Bucket[];
  active: number;
}) {
  const peak = Math.max(0, ...buckets.map((bucket) => series.reduce((total, { key }) => total + bucket[key], 0)));
  return (
    <div className="diag-traffic-plot">
      <div className="diag-traffic-controls">
        <h3>{title} <small className="diag-traffic-note">· peak {count.format(peak)}</small></h3>
        <div className="diag-traffic-legend">
          {series.map(({ key, label, color }) => (
            <span key={key}><i style={{ background: color }} />{label} <b>{count.format(buckets[active]?.[key] ?? 0)}</b></span>
          ))}
        </div>
      </div>
      <div className="diag-traffic-bars" style={{ gridTemplateColumns: `repeat(${buckets.length}, minmax(0, 1fr))` }} aria-hidden="true">
        {buckets.map((bucket, i) => (
          <div key={i} className="diag-traffic-minute" data-active={i === active}>
            {series.map(({ key, color }) => bucket[key] > 0 && (
              <span key={key} style={{ height: `${100 * bucket[key] / peak}%`, background: color }} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
