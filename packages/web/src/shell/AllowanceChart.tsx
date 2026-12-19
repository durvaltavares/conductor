import { useId, useState, type PointerEvent } from 'react';
import type { AllowanceReading } from '@conductor/shared';
import { fmtIn, fmtWhen, fullStamp } from '../lib/when.js';
import { allowancePlot, dollars } from './spend.js';

type Plot = NonNullable<ReturnType<typeof allowancePlot>>;
const LEFT = 2, RIGHT = 318, TOP = 20, BOTTOM = 125;

export function AllowanceChart({ label, plot, now, currency }: { label: string; plot: Plot; now: number; currency?: boolean }) {
  const id = useId();
  const [selection, setSelection] = useState<number | null>(null);
  const { start, reset, limit, points, segments, forecast } = plot;
  const index = points.findIndex(({ at }) => at === selection);
  const activeIndex = index < 0 ? points.length - 1 : index;
  const active = points[activeIndex];
  const x = (at: number) => LEFT + (Math.max(start, Math.min(reset, at)) - start) / (reset - start) * (RIGHT - LEFT);
  const y = (left: number) => BOTTOM - left / limit * (BOTTOM - TOP);
  const xy = (p: AllowanceReading) => `${x(p.at)},${y(p.remaining)}`;
  const amount = (left: number) => currency ? dollars(left) : `${left.toLocaleString(undefined, { maximumFractionDigits: 2 })}%`;
  const reading = active ? `${amount(active.remaining)} left · ${fullStamp(new Date(active.at).toISOString())}` : 'No measurements for this cycle';
  const estimate = forecast ? forecast.early
    ? `Estimated depletion ${fmtWhen(new Date(forecast.to.at).toISOString())}, ${fmtIn(new Date(reset).toISOString(), new Date(forecast.to.at)).replace(/^in /, '')} before reset.`
    : `Estimated balance at reset ${amount(forecast.to.remaining)}.` : 'Forecast unavailable';
  const nowX = x(now);

  function inspect(event: PointerEvent<SVGSVGElement>) {
    if (!points.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const position = (event.clientX - rect.left) * 320 / rect.width;
    const nearest = points.reduce((best, next) => Math.abs(x(next.at) - position) < Math.abs(x(best.at) - position) ? next : best);
    setSelection(nearest.at);
  }

  return (
    <div className="sh-allowance-chart" role="group" aria-label={`${label} remaining over time`} aria-describedby={id}>
      <div className="sh-allowance-plot" aria-hidden="true">
        <div className="sh-allowance-scale"><span>{amount(limit)}</span><span>{amount(0)}</span></div>
        <svg viewBox="0 0 320 128" onPointerMove={inspect} onPointerDown={inspect} onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') setSelection(null);
        }} aria-hidden="true">
          <line className="sh-allowance-axis" x1={LEFT} x2={RIGHT} y1={BOTTOM} y2={BOTTOM} />
          <line className="sh-allowance-guide" x1={LEFT} y1={TOP} x2={RIGHT} y2={BOTTOM} />
          <line className="sh-allowance-now" x1={nowX} x2={nowX} y1={TOP - 3} y2={BOTTOM} />
          <text x={Math.max(14, Math.min(306, nowX))} y={12} textAnchor="middle">Now</text>
          {segments.map((segment) => segment.length === 1
            ? <circle className="sh-allowance-dot" key={segment[0]!.at} cx={x(segment[0]!.at)} cy={y(segment[0]!.remaining)} r={3} />
            : <polyline className="sh-allowance-measured" key={segment[0]!.at} points={segment.map(xy).join(' ')} />)}
          {forecast && <polyline className="sh-allowance-forecast" points={`${xy(forecast.from)} ${xy(forecast.to)}`} />}
          {active && <circle className="sh-allowance-dot" cx={x(active.at)} cy={y(active.remaining)} r={4} />}
        </svg>
      </div>
      <div className="sh-allowance-times"><span>{fmtWhen(new Date(start).toISOString())}</span><span>{fmtWhen(new Date(reset).toISOString())}</span></div>
      <div className="sh-allowance-legend"><span className="is-measured">Measured</span><span className="is-forecast">Forecast</span><span className="is-guide">Even pace</span></div>
      <div id={id}>{estimate}</div>
      {points.length > 1 && <label className="sh-allowance-inspect">
        Inspect readings
        <input type="range" min={0} max={points.length - 1} value={activeIndex} aria-valuetext={reading}
          onChange={(event) => setSelection(points[event.target.valueAsNumber]!.at)} />
      </label>}
      <div>{reading}{points.length > 1 ? ` (${activeIndex + 1} of ${points.length})` : ''}</div>
    </div>
  );
}
