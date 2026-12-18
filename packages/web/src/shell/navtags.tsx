/**
 * A project's or a stack's headline in the navigator (Amendment 194)
 *
 * The Fleet card's own tags (`headlineTags`, fleet/rest.ts), drawn as the navigator's
 * `sh-nav-tag` chips in the same tones, so the panel and the grid can't disagree. One thing is
 * left out: **needs you**, where the row already has its amber count (`sh-nav-need`), which says
 * the same and how many. A row with no count, an agent blocked with nothing on the rail, keeps the
 * word. Its own file, with no stylesheet, so shell/verify.ts renders it under Node.
 */

import { useId, useState } from 'react';
import type { HeadTag } from '../fleet/rest.js';
import type { NavFailure } from './navtree.js';

/** The tags a row draws: all of them, but needs you when its count already says it. */
export function navTags(tags: readonly HeadTag[], needs: number): HeadTag[] {
  return needs > 0 ? tags.filter((t) => t.tone !== 'need') : [...tags];
}

/** The words a row's tooltip adds: "2 working, finished", with needs you left as the count says it. */
export function navTagWords(tags: readonly HeadTag[], needs: number): string {
  return navTags(tags, needs)
    .map((t) => t.word)
    .join(', ');
}

export function NavTags({ tags, needs, hideFailure = false }: { tags: readonly HeadTag[]; needs: number; hideFailure?: boolean }) {
  return (
    <>
      {navTags(tags, needs).filter((t) => !hideFailure || t.tone !== 'fail').map((t) => (
        <span key={t.word} className={`sh-nav-tag is-${t.tone}`}>
          {t.word}
        </span>
      ))}
    </>
  );
}

export function NavFailureTag({ tags, failures }: { tags: readonly HeadTag[]; failures: readonly NavFailure[] }) {
  const tag = tags.find((t) => t.tone === 'fail');
  const id = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  if (!tag) return null;
  const open = hovered || focused || pinned;
  return (
    <div
      className="sh-nav-failure"
      onPointerEnter={(e) => { if (e.pointerType === 'mouse') setHovered(true); }}
      onPointerLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className="sh-nav-tag is-fail"
        aria-label={`${tag.word}: failure details`}
        aria-expanded={open}
        aria-controls={id}
        aria-describedby={open ? id : undefined}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); setPinned(false); }}
        onClick={() => {
          setFocused(false);
          setHovered(false);
          setPinned(!pinned);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || !open) return;
          e.stopPropagation();
          setHovered(false);
          setFocused(false);
          setPinned(false);
        }}
      >
        {tag.word}
      </button>
      <div className="sh-nav-failure-panel" id={id} hidden={!open}>
        {failures.length === 0 ? 'No agents are currently failed.' : (
          <ul>
            {failures.map((failure) => (
              <li key={failure.agentId}>
                <strong>{failure.label}</strong>
                <span>{failure.at && Number.isFinite(Date.parse(failure.at)) ? new Date(failure.at).toLocaleString() : 'Failure time unavailable'}</span>
                <span>{failure.reason}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
