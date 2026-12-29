import { useCallback, useEffect, useRef, useState } from 'react';
import type { Agent, InstructionResult, InstructionStatus } from '@conductor/shared';
import { api } from '../lib/feed.js';
import { instructionResults } from './endpoints.js';

const labels = { pending: 'Pending refresh', failed: 'Out of sync', synced: 'Synced' };

export function SyncLabel({ row }: { row: InstructionResult }) {
  const s = row.status;
  const state = row.error ? 'failed' : s?.state === 'synced' && (!s.delivered || s.current !== s.delivered ||
    !s.deliveredAt || s.agentId !== row.agentId || s.jobId !== row.jobId || s.changes.length) ? 'pending' : s?.state ?? 'pending';
  return <span className={'ag-sync is-' + state}>{labels[state]}</span>;
}

export function useInstructionRows(agent?: Agent) {
  const project = agent?.projectId;
  const [rows, setRows] = useState<InstructionResult[]>([]);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!project) return;
    const n = ++seq.current;
    try {
      const data = await instructionResults(project);
      if (n !== seq.current) return;
      setRows(data.filter(r => !r.status || (r.status.projectId === project && r.status.jobId === r.jobId && r.status.agentId === r.agentId)));
      setError('');
    } catch {
      if (n === seq.current) { setRows([]); setError('Could not verify instructions. Try again.'); }
    }
  }, [project]);
  useEffect(() => {
    setRows([]);
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 5000);
    window.addEventListener('focus', load);
    return () => { ++seq.current; clearInterval(timer); window.removeEventListener('focus', load); };
  }, [load, agent?.id, agent?.status, agent?.autonomy, agent?.role]);
  return { rows, error, load };
}

export function SyncDetails({ status: s }: { status: InstructionStatus }) {
  return <>
    <p>{s.role} · {s.provider} · {s.active ? 'Active session' : 'No active session'}</p>
    <dl>
      <dt>Current revision</dt><dd>{s.current}</dd>
      <dt>Last delivered</dt><dd>{s.delivered ?? 'Never'} {s.deliveredAt && new Date(s.deliveredAt).toLocaleString()}</dd>
      <dt>Pending changes</dt><dd>{s.changes.join(', ') || (s.error ? 'Delivery unconfirmed' : 'None')}</dd>
    </dl>
    {s.error && <p role="alert">{s.error}</p>}
    <h3>Saved settings and effective permissions</h3>
    <p>Saved mode {s.mode} · Saved grants {s.savedGrants.join(", ") || "none"}. Configured tools are checked again when the session starts. Every command checks current permissions.</p>
    <table><thead><tr><th>Operation</th><th>Permission</th><th>Tool and availability</th></tr></thead>
      <tbody>{Object.entries(s.capabilities).map(([name, c]) => <tr key={name}>
        <th>{name}</th><td>{c.permission}</td><td>{c.tool} · {c.availability}
          {(c.reason || c.requires) && <small>{c.reason} {c.requires}</small>}</td>
      </tr>)}</tbody>
    </table>
    <p>Deployment scope · {s.deployment}</p>
    <h3>Automatic When Done steps</h3><p>{s.whenDone.join(' → ') || 'None'}</p>
  </>;
}

export function InstructionSync({ agent, project, data }: {
  agent: Agent; project: string; data: ReturnType<typeof useInstructionRows>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<InstructionResult[]>();
  const [results, setResults] = useState<InstructionResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const row = data.rows.find(r => r.agentId === agent.id && r.jobId === agent.jobId);
  const eligible = data.rows.filter(r => r.status && r.status.projectId === agent.projectId);
  async function decide(operation: string, enable: boolean) {
    setBusy(true);
    try {
      await api('/api/agents/' + encodeURIComponent(agent.id) + '/release-review', {
        method: 'POST', body: { jobId: agent.jobId, operation, enable },
      });
      await data.load();
    } catch { setError('Could not save permission. Reload the agent and retry.'); }
    finally { setBusy(false); }
  }
  async function queue(rows: InstructionResult[]) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const targets = rows.flatMap(r => r.status ? [{ agentId: r.agentId, jobId: r.jobId, current: r.status.current }] : []);
      const reply = await instructionResults(agent.projectId, targets);
      setResults(reply.map(r => ({ ...r, name: rows.find(x => x.agentId === r.agentId)?.name ?? r.name })));
      setPreview(undefined);
      await data.load();
    } catch { setError('Refresh failed. Check the connection and retry.'); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" className="ag-pill" aria-haspopup="dialog" title="Agent instructions and effective permissions"
      onClick={() => { setPreview(undefined); setResults([]); void data.load(); dialog.current?.showModal(); }}>
      <SyncLabel row={row ?? { agentId: agent.id, jobId: agent.jobId, name: agent.role, error: data.error }} />
    </button>
    <dialog ref={dialog} className="ag-edit ag-sync-dialog" aria-label="Agent instructions">
      <header><h2>Agent instructions · {row?.name || agent.role}</h2>
        <button type="button" className="ag-pill" onClick={() => dialog.current?.close()}>Close</button></header>
      <div className="ag-sync-body">
        <p>Refresh queues delivery on the next run. It won’t start work, wake agents or run When Done.</p>
        {(data.error || row?.error || error) && <p role="alert">{data.error || row?.error || error} <button type="button" onClick={() => void data.load()}>Reload</button></p>}
        <div className="ag-sync-actions">
          <button className="ag-pill" disabled={busy || !row?.status} onClick={() => row && void queue([row])}>Refresh Agent Instructions</button>
          <button className="ag-pill" disabled={busy || !eligible.length} onClick={() => setPreview(eligible)}>Refresh All Agents</button>
        </div>
        {row?.status?.releaseReview?.map(op => <fieldset key={op} disabled={busy}>
          <legend>Review {op} · {agent.name || agent.role} · {agent.jobId}</legend>
          <p>A previous persona restriction blocked this saved permission. Keeping it off removes the grant.
            {op === 'push' && agent.provider === 'codex' && ' This also disables the Codex GitHub tools.'}</p>
          <button type="button" onClick={() => void decide(op, false)}>Keep {op} off</button>
          <button type="button" onClick={() => void decide(op, true)}>Honor saved {op} permission</button>
        </fieldset>)}
        {preview && <section>
          <h3>{project} · {preview.length} Claude and Codex agents</h3>
          <ul>{preview.map(r => <li key={r.agentId}>{r.name} · {r.jobId} · {r.agentId}</li>)}</ul>
          <button className="ag-pill" disabled={busy} onClick={() => void queue(preview)}>Queue {preview.length} refreshes</button>{' '}
          <button className="ag-pill" disabled={busy} onClick={() => setPreview(undefined)}>Cancel</button>
        </section>}
        <div role="status">{busy ? 'Queueing…' : results.map(r => {
          const latest = eligible.find(x => x.agentId === r.agentId && x.jobId === r.jobId);
          return <p key={r.agentId}>{r.name} · {r.jobId} · {r.error || 'Queued for next run'}
            {r.error && latest && <button className="ag-pill" onClick={() => void queue([latest])}>Retry</button>}</p>;
        })}</div>
        {row?.status && <SyncDetails status={row.status} />}
      </div>
    </dialog>
  </>;
}
