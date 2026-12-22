/**
 * The status filter (Action #28): any of New, Assigned, Active, Hold and Closed at once, an item showing
 * when its status is any of those chosen. One toggle button each, so a key or a tap works it alike: a chosen
 * one is lit and says ✕, and pressing it again takes it off; All statuses shows every one again, as does
 * taking off the last. The same filter, held by the screen, in the one-project and the All projects views.
 *
 * No CSS import here, so the validator can render it: its styles are in actions.css, which route.tsx imports.
 */

import type { ActionStatus } from '@conductor/shared';
import { ACTION_STATUSES } from '@conductor/shared';
import { ITEM_STATUS, toggleStatus, type StatusPick } from './actions.js';

export function StatusFilter({ statuses, onChange }: { statuses: StatusPick; onChange: (statuses: StatusPick) => void }) {
  const all = statuses.length === 0;
  const press = (s: ActionStatus): void => onChange(toggleStatus(statuses, s));
  return (
    <div className="ac-sfilter" role="group" aria-label="Filter Actions by status">
      <span className="ac-quiet">Status</span>
      <button type="button" className={`ac-btn ac-chip${all ? ' is-on' : ''}`} aria-pressed={all} title="Show every status" onClick={() => onChange([])}>
        All statuses
      </button>
      {ACTION_STATUSES.map((s) => {
        const on = statuses.includes(s);
        return (
          <button
            key={s}
            type="button"
            className={`ac-btn ac-chip${on ? ' is-on' : ''}`}
            aria-pressed={on}
            title={on ? `Stop showing ${ITEM_STATUS[s]}` : `Show ${ITEM_STATUS[s]}${all ? ' only' : ' too'}`}
            onClick={() => press(s)}
          >
            {ITEM_STATUS[s]}
            {on && <span aria-hidden="true"> ✕</span>}
          </button>
        );
      })}
    </div>
  );
}
