import { useEffect, useRef, useState } from 'react';
import { COMMAND_LABELS, WRITE_TOOLS, commandDeployment, deploymentKey, isReadOnlyRole, type Agent, type AgentCommand, type CommandPlan, type CommandRun } from '@conductor/shared';
import { errorText } from '../lib/errors.js';
import { api } from '../lib/feed.js';
import { useNavParams } from '../lib/nav.js';
import { useSetting } from '../lib/settings.js';
import { Chevron } from '../shell/chevron.js';
import { previewAgentCommand, readAgentCommand, startAgentCommand } from './endpoints.js';

const FINALIZE = ['finalize', 'finalize-deploy', 'finalize-all', 'finalize-all-deploy'] as const;

export function CommandScope({ plan }: { plan: CommandPlan }) {
  return <>
    <div>{COMMAND_LABELS[plan.command]} · target <code>{plan.target}</code> at <code>{plan.targetHead || 'unavailable'}</code></div>
    {plan.source && <div>Job branch <code>{plan.source.name}</code> at <code>{plan.source.head}</code></div>}
    {plan.destination && <div>Deployment destination {plan.destination}</div>}
    {plan.cleanupAfter && <div>Preview and safely clean up this worktree after all requested release steps succeed.</div>}
    {plan.reason && <div role="status">{plan.reason}</div>}
    {plan.eligible.length > 0 && <ul aria-label="Eligible branches">
      {plan.eligible.map((b) => <li key={b.name}><code>{b.name}</code> at <code>{b.head}</code> · {b.path}
        {b.stagedPaths && <div>Staged for your review · {b.stagedPaths.join(', ')}</div>}</li>)}
    </ul>}
    {plan.skipped.length > 0 && <ul aria-label="Preserved branches">
      {plan.skipped.map((b) => <li key={b.branch}>Kept <code>{b.branch}</code> · {b.why}</li>)}
    </ul>}
    {!plan.reason && plan.command !== 'deploy' && plan.eligible.length === 0 && <div>No eligible branches.</div>}
  </>;
}

export function AgentCommands({ agent, locked }: { agent: Agent; locked?: boolean }) {
  const { commandId } = useNavParams('agent');
  const deployment = commandDeployment(useSetting(deploymentKey(agent.projectId)));
  const [selection, setSelection] = useState<{ plan: CommandPlan; confirmation: string | null } | null>(null);
  const [run, setRun] = useState<CommandRun | null>(null);
  const [closedReport, setClosedReport] = useState<string | null>(null);
  // The report opens only for a command you started here, or one you followed a link to: an agent's
  // own release runs keep the panel shut, with a quiet "last report" to open it (Amendment 250).
  const [mine, setMine] = useState<string | null>(null);
  const [finalizeOpen, setFinalizeOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submitting = useRef(false);
  const active = run?.state === 'running' || run?.state === 'queued' || run?.state === 'awaiting_approval';
  const runId = active ? run.id : null;

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const next = await readAgentCommand(agent.id, commandId ?? runId ?? 'latest');
        if (current) {
          setRun(next);
          if (runId) setProblem(null);
        }
      } catch {
        if (current && runId) setProblem('Progress is temporarily unavailable. Rechecking the existing command.');
      } finally {
        if (current) timer = setTimeout(() => void read(), runId ? 700 : 2500);
      }
    };
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [agent.id, commandId, runId]);
  useEffect(() => { setClosedReport(null); }, [agent.id, commandId]);

  const reason = (command: AgentCommand): string | null => {
    if (command === 'preview-cleanup') return null;
    if (locked) return 'This helper is still managed by its orchestrator.';
    if (isReadOnlyRole(agent.role) || agent.autonomy.mode === 'plan' ||
        WRITE_TOOLS.every((tool) => agent.autonomy.disallowedTools.includes(tool))) return 'This agent is read-only.';
    if (agent.status !== 'done' || agent.blockMode) return 'Wait for the agent to finish.';
    if ((command === 'deploy' || command.endsWith('-deploy')) && !deployment) return 'Configure deployment in Settings → Agent Instructions.';
    if (command !== 'cleanup' && agent.provider === 'codex' && !agent.autonomy.allowGithub) return 'Enable GitHub for this agent.';
    return null;
  };

  async function request(command: AgentCommand, confirmation?: string) {
    if (submitting.current || active || reason(command)) return;
    submitting.current = true;
    setBusy(true);
    setProblem(null);
    try {
      if (confirmation) {
        const started = await startAgentCommand(agent.id, confirmation);
        setRun(started);
        setMine(started.id);
        setSelection(null);
        return;
      }
      setRun(null);
      const proposal = await previewAgentCommand(agent.id, command);
      const scoped = command !== 'finalize-all' && command !== 'finalize-all-deploy';
      if (proposal.confirmation && scoped && !proposal.plan.eligible.some((item) => item.stagedPaths)) {
        const started = await startAgentCommand(agent.id, proposal.confirmation);
        setRun(started);
        setMine(started.id);
        setSelection(null);
      } else setSelection(proposal);
    } catch (err) {
      setProblem(errorText(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const button = (command: AgentCommand) => {
    const why = reason(command);
    const hint = deployment && (command === 'deploy' || command.endsWith('-deploy')) ? `Deploy to ${deployment.destination}` : undefined;
    return <button className="ag-pill" key={command} type="button" disabled={Boolean(busy || active || why)} title={why ?? hint}
      onClick={() => { setFinalizeOpen(false); setSelection(null); void request(command); }}>{COMMAND_LABELS[command]}</button>;
  };
  const refusal = reason('finalize') ?? reason('deploy');
  const showing = run !== null && run.id !== closedReport && (run.id === mine || run.id === commandId);
  return <div className="ag-commands">
    {/* One row (Amendment 250): Finalize opens its four choices in line, before Deploy and the rest. */}
    <div className="ag-command-bar">
      <span className="ui-lab">Commands</span>
      <button className="ag-pill ag-command-fold" type="button" aria-expanded={finalizeOpen} onClick={() => setFinalizeOpen((open) => !open)}>
        <Chevron open={finalizeOpen} /> Finalize
      </button>
      {finalizeOpen && FINALIZE.map(button)}
      {button('deploy')}{button('cleanup')}{button('preview-cleanup')}
      {run && !showing && <button className="ag-pill ag-command-last" type="button" title={`The latest command: ${COMMAND_LABELS[run.plan.command]}, ${run.state}`}
        onClick={() => { setMine(run.id); setClosedReport(null); }}>last report</button>}
    </div>
    {refusal && <div className="ag-command-note">{refusal}</div>}
    {problem && <div role="alert">{problem}</div>}
    {busy && <div role="status">Checking command scope…</div>}
    {selection && <div className="ag-command-report">
      <CommandScope plan={selection.plan} />
      {selection.plan.eligible.some((item) => item.stagedPaths) && <div>Confirm that you reviewed the staged contents and verified they belong to these branches.</div>}
      {selection.confirmation && <button className="ag-pill" type="button" disabled={busy || active || Boolean(reason(selection.plan.command))}
        onClick={() => void request(selection.plan.command, selection.confirmation!)}>Confirm {COMMAND_LABELS[selection.plan.command]}</button>}
      <button className="ag-pill" type="button" onClick={() => setSelection(null)}>Close preview</button>
    </div>}
    {showing && <div className="ag-command-report">
      <CommandScope plan={run.plan} />
      <div role="status">{run.current ?? (run.state === 'awaiting_approval' ? 'Review the exact plan in Needs You.' :
        run.state === 'queued' ? 'Queued until the job is settled.' : `Command ${run.state === 'done' ? 'succeeded' : run.state}.`)}</div>
      <ol aria-label="Command report">{run.report.map((entry, i) => <li key={i}>{entry}</li>)}</ol>
      {(run.state === 'queued' || run.state === 'awaiting_approval') && <button className="ag-pill" type="button" disabled={busy}
        onClick={() => {
          setBusy(true);
          void api<CommandRun>(`/api/release-requests/${encodeURIComponent(run.id)}/decide`, { method: 'POST', body: { approve: false } })
            .then(setRun, (err: unknown) => setProblem(errorText(err))).finally(() => setBusy(false));
        }}>Cancel release request</button>}
      {!active && <button className="ag-pill" type="button" onClick={() => setClosedReport(run.id)}>Close report</button>}
    </div>}
  </div>;
}
