import { useEffect, useRef, useState } from 'react';
import type { StackEditPreview, StackSelection } from '@conductor/shared';
import { api } from '../lib/feed.js';
import { errorText } from '../lib/errors.js';
import type { SavedSetup } from './custom.js';

export type Scope = 'future' | 'all' | 'selected';

export function stackSelection(rows: StackEditPreview[], scope: Scope, picked: string[], expand: string[]): StackSelection[] {
  return rows.filter(r => !r.problem && r.changes.length && (scope === 'all' || scope === 'selected' && picked.includes(r.agentId)))
    .map(r => ({ agentId: r.agentId, revision: r.revision, expand: expand.includes(r.agentId) }));
}

export function SaveStack({ original, setup, close, saved }: {
  original: string | null; setup: SavedSetup; close(): void; saved(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState<StackEditPreview[]>();
  const [scope, setScope] = useState<Scope>('future');
  const [picked, setPicked] = useState<string[]>([]);
  const [expand, setExpand] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<{agentId: string; error: string}[]>();
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    let active = true;
    void api<StackEditPreview[]>('/api/stacks/edit', { method: 'POST', body: { setup, original } })
      .then(list => { if (active) setRows(list); })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; el.close(); };
  }, [setup, original]);

  const selection = stackSelection(rows ?? [], scope, picked, expand);
  const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id];
  async function apply() {
    if (!rows || busy) return;
    setBusy(true);
    try {
      const response = await api<{ results: {agentId: string; error: string}[] }>('/api/stacks/edit',
        { method: 'POST', body: { original, setup, selection } });
      saved();
      setResults(response.results);
      if (!response.results.length) close();
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  return <dialog className="sp-stack-review" ref={dialog} aria-label="Apply saved stack edits"
    onCancel={e => busy ? e.preventDefault() : close()}>
    <h2>{results ? 'Saved' : 'Save'} {setup.name}</h2>
    {error && <p role="alert">{error}</p>}
    {results ? results.map(result => <p key={result.agentId}>{rows?.find(r => r.agentId === result.agentId)?.name} · {result.agentId} ·
      {' '}{result.error || 'Applied. Instructions refresh on the next run.'}</p>) : <>
      <p>Existing agents keep their work, names, local instructions and guardrails. Changes to dependencies and helper lists apply to future launches only. Review unlinked older agents individually in Edit Agent.</p>
      <fieldset disabled={busy || !rows}>
        <legend>Apply to</legend>
        {(['future', 'all', 'selected'] as const).map((id, i) => <label key={id}>
          <input type="radio" name="scope" checked={scope === id} onChange={() => { setScope(id); setExpand([]); }} />
          {['Future agents only', 'All linked agents', 'Selected linked agents'][i]}
        </label>)}
        {scope !== 'future' && <p>{rows?.length ?? 0} linked across all projects · {selection.length} selected</p>}
        {scope !== 'future' && rows?.map(r => <section key={r.agentId}>
          <label>{scope === 'selected' && <input type="checkbox" disabled={!!r.problem || !r.changes.length}
            checked={picked.includes(r.agentId)} onChange={() => setPicked(toggle(picked, r.agentId))} />}
            <strong>{r.name}</strong> · {r.project} · {r.jobId} · {r.agentId}</label>
          <p>{r.problem || r.changes.join(' · ') || 'Unchanged'}</p>
          {!!r.overrides.length && <p>Keep overrides · {r.overrides.join(', ')}</p>}
          {!!r.expansion.length && !r.problem && <label><input type="checkbox" checked={expand.includes(r.agentId)}
            onChange={() => setExpand(toggle(expand, r.agentId))} />Allow increased access to {r.expansion.join(', ')} for this agent. Otherwise skip this agent.</label>}
        </section>)}
      </fieldset>
      <button className="sp-pill" type="button" disabled={busy || !rows || scope === 'selected' && !selection.length}
        onClick={() => void apply()}>{busy ? 'Saving…' : 'Save stack'}</button>{' '}
    </>}
    <button className="sp-pill" type="button" disabled={busy} onClick={close}>{results ? 'Close' : 'Cancel'}</button>
  </dialog>;
}
