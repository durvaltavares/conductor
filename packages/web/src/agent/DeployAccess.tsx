import { useState } from 'react';
import { DEPLOY_SOURCES, NO_ENVIRONMENT_GRANT, RELEASE_PERMISSIONS, type Agent, type DeployEligibility, type DeploymentScope, type EnvironmentGrant } from '@conductor/shared';
import { api } from '../lib/feed.js';
import { errorText } from '../lib/errors.js';
import { useAgentLabel } from './label.js';

export function matchesJob(agent: Pick<Agent, 'id' | 'jobId' | 'projectId'>, access: DeployEligibility): boolean {
  return access.agentId === agent.id && access.jobId === agent.jobId && access.projectId === agent.projectId;
}

export function ScopeDetails({ scope }: { scope: DeploymentScope }) {
  return <>
    <div>{scope.actionId === null ? 'Direct chat' : 'Action #' + scope.actionNumber} · {scope.host} · {scope.instance} · {scope.region}</div>
    <div>Identity · {scope.identity}</div>
    {scope.repositories.map((r) => <div key={r.directory}>{r.directory} · {r.branch} · <code>{r.revision}</code></div>)}
    {scope.deployDigest && <div>Deploy SHA-256 · <code>{scope.deployDigest}</code></div>}
    {scope.verifyDigest && <div>Verify SHA-256 · <code>{scope.verifyDigest}</code></div>}
  </>;
}

/** Mounted by agent and job so a late response never replaces another tab's policy. */
export function DeployAccess({ agent, manage = false }: { agent: Agent; manage?: boolean }) {
  const name = useAgentLabel(agent);
  const [access, setAccess] = useState<DeployEligibility | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = async (scope?: EnvironmentGrant | null) => {
    setBusy(true);
    setError('');
    setAccess(null);
    const base = '/api/agents/' + encodeURIComponent(agent.id) + '/commands/';
    try {
      const result = scope === undefined ? await api<DeployEligibility>(base + 'eligibility') :
        await api<DeployEligibility>(base + 'environment', { method: 'POST', body: { jobId: agent.jobId, scope } });
      if (!matchesJob(agent, result) || (scope !== undefined && JSON.stringify(scope) !== JSON.stringify(result.approved))) {
        throw new Error('Could not confirm the grant for this agent and job. Check again.');
      }
      setAccess(result);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  };
  const scope = access?.approved ?? access?.candidate;
  return <div style={{ flexBasis: '100%', overflowWrap: 'anywhere' }}>
    <button type="button" className={manage ? 'st-pill' : 'ag-pill'} disabled={busy} onClick={() => void load()}>
      {busy ? 'Checking…' : 'Check deployment access'}
    </button>
    {error && <div role="alert">{error}</div>}
    {access && <div role="status">
      <div>{access.projectName} ({access.projectId}) · {name} ({agent.id}) · {agent.jobId}</div>
      <div>{access.reasons.length ? 'Not eligible' : 'Eligible'} · Permission: {DEPLOY_SOURCES[access.source]} · {RELEASE_PERMISSIONS.deploy} {access.general ? 'on' : 'off'}</div>
      {scope ? <ScopeDetails scope={scope} /> : <div>{access.target ?? 'No target'} · {access.revision ?? 'No confirmed revision'}</div>}
      {access.reasons.map((r, i) => <div key={i}>{r}</div>)}
      {access.denials.map((d) => <div key={d.seq}>Denied or failed deployment · {d.agentId} · {d.jobId} · event {d.seq} · {d.ts}</div>)}
      {manage && access.approved?.actionId && <button type="button" className="st-pill" onClick={() => void load(null)}>Revoke environment grant</button>}
      {manage && !access.approved && scope?.actionId && access.reasons.length === 1 && access.reasons[0] === NO_ENVIRONMENT_GRANT &&
        <button type="button" className="st-pill" onClick={() => void load(scope)}>Grant only this environment and these revisions</button>}
    </div>}
  </div>;
}
