import type { CSSProperties } from 'react';

const percent = (fraction: number) => `${fraction * 100}%`;

export function AllowanceGauge({ label, amount, fraction, onPace }: {
  label: string;
  amount: string;
  fraction: number | null;
  onPace: number | null;
}) {
  const meter = fraction === null ? { 'aria-hidden': true as const } : {
    role: 'meter', 'aria-label': `${label} remaining allowance`, 'aria-valuemin': 0, 'aria-valuemax': 100,
    'aria-valuenow': fraction * 100, 'aria-valuetext': amount,
  };
  return (
    <div className="sh-allowance-gauge" style={onPace === null ? undefined : { '--on-pace': percent(onPace) } as CSSProperties}>
      {onPace !== null && <span className="sh-allowance-pace-label">
        On pace<span className="sr-only"> · {new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(onPace)} remaining</span>
      </span>}
      <div className="sh-allowance-track" {...meter}>
        {fraction !== null && <span className="sh-allowance-fill" style={{ width: percent(fraction) }} />}
        {onPace !== null && <span className="sh-allowance-tick" />}
      </div>
    </div>
  );
}
