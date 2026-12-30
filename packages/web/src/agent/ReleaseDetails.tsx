import { useEffect, useState } from 'react';
import { workflowStatus, type CommandRun } from '@conductor/shared';
import { api } from '../lib/feed.js';
import { CommandScope } from './AgentCommands.js';

export function reportHref(agentId: string, id: string) {
  return '#agent?agentId=' + encodeURIComponent(agentId) + '&commandId=' + encodeURIComponent(id);
}

export interface ProjectCommand {
  id: string; agentId: string; jobId: string; name: string | null;
  stage: string | null; state: CommandRun['state']; check?: CommandRun['check'];
  steps?: string[]; createdAt?: number | null; actionNumber?: number | null;
  deployment?: string; destination?: string | null;
  output?: string; tested?: string; verified?: string; target?: string;
}

export function useProjectCommands(projectId: string, dashboard = false) {
  const [rows, setRows] = useState<ProjectCommand[]>([]);
  const [stale, setStale] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const result = await api<ProjectCommand[]>('/api/projects/' + encodeURIComponent(projectId) + '/release-reports' + (dashboard ? '?dashboard=1' : '')).catch(() => undefined);
      if (stopped) return;
      setStale(!result);
      if (result) setRows(result);
      timer = setTimeout(refresh, result?.some(r => r.state === 'running' || r.state === 'queued') ? 2000 : 8000);
    };
    void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, [projectId, dashboard]);
  return { rows, stale };
}

export function ProjectReleases({ projectId }: { projectId:string }) {
  const { rows } = useProjectCommands(projectId);
  return rows.length ? <details className="pj-facts ag-releases">
    <summary>Releases · {rows[0]?.stage ?? rows[0]?.state}</summary>
    {rows.map(row => <p key={row.id}><a href={reportHref(row.agentId,row.id)}>
      {row.name ?? row.agentId} · {row.jobId} · {row.stage ?? row.state} · {row.id.slice(0,8)}
    </a></p>)}
  </details> : null;
}

export function ReleaseDetails({ run, linked, refresh }: { run:CommandRun; linked:boolean; refresh:()=>void }) {
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const { plan, progress } = run;
  const agent = plan.requester;
  const deployment = workflowStatus(run);
  if (!agent) return <section><strong>Release {run.id} · {run.state}</strong>
    <ol>{run.report.map((line,i) => <li key={i}>{line}</li>)}</ol></section>;
  const failed = run.state === 'failed' || run.state === 'interrupted';
  const retry = async () => {
    setBusy(true);
    setError('');
    try {
      await api('/api/agents/' + encodeURIComponent(agent.agentId) + '/commands/' + encodeURIComponent(run.id) + '/retry', {method:'POST',body:{}});
      refresh();
    } catch (e) { setError(e instanceof Error ? e.message : 'Check the current release plan.'); }
    finally { setBusy(false); }
  };
  const output = run.report.at(-1) ?? '';
  return <section className="ag-command-report ag-releases" aria-label="Release report">
    <a href={reportHref(agent.agentId,run.id)}>Release {run.id.slice(0,8)}</a>
    <span role="status"> · {run.current ?? run.state} · {plan.request?.scope === 'project' ? 'Project' : 'Own job'}</span>
    {progress?.verified && <div>Verified origin/{plan.target} · <code>{progress.verified}</code></div>}
    <details open={linked || failed}>
      <summary>Plan and results · {agent.name} · {agent.jobId}</summary>
      <CommandScope plan={plan} />
      {plan.waiting?.length && run.state === 'queued' ? <p>Waiting for {plan.waiting.join(', ')}</p> : null}
      {progress && <p>Integration revision · <code>{progress.target}</code></p>}
      {plan.request?.steps.includes('cleanup') && <p>Cleaned jobs · {progress?.cleaned.join(', ') || 'None'}</p>}
      {progress?.tested && <p>Checks passed at {progress.tested}</p>}
      {deployment ? <p>{plan.destination} · {deployment}</p> : run.deployStarted && <p>Deployment · {run.reservation?.settled === 'completed' ? 'verified' : run.deployed ? 'verification pending' : 'started, check outcome'}</p>}
      <ol id={'output-'+run.id}>{run.report.map((line,i) => <li key={i}>{line}</li>)}</ol>
      {failed && <div>
        {run.deployStarted && !deployment ? <a href="#attention">Check deployment in Needs You</a> :
         /branch|conflict|origin|worktree/i.test(output) ? <a href={'#branches?projectId='+encodeURIComponent(agent.projectId)}>Review branches</a> :
         /permission|allow |denied|grant/i.test(output) ? <a href="#release-guardrails" onClick={e => {
           e.preventDefault();
           document.dispatchEvent(new CustomEvent('conductor:guardrails', { detail: agent.agentId }));
         }}>Review Guardrails</a> : <a href={'#output-'+run.id} onClick={e=>{
           e.preventDefault(); document.getElementById('output-'+run.id)?.lastElementChild?.scrollIntoView();
         }}>Review step output</a>}
        {!deployment && !run.deployStarted && progress && !progress.cleaned.length && progress.retries < 2 &&
          <button className="ag-pill" type="button" disabled={busy} onClick={() => void retry()}>Retry this release</button>}
      </div>}
      {error && <p role="alert">{error}</p>}
    </details>
  </section>;
}
