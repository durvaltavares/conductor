import { useState } from 'react';
import { PRINCIPLES_KEY, DEFAULT_PRINCIPLES, COMMAND_GUIDANCE_KEY, RELEASE_GUIDANCE, DEFAULT_COMMAND_GUIDANCE, DEFAULT_DEPLOY_MINUTES, MAX_DEPLOY_MINUTES, commandDeployment, deploymentKey } from '@conductor/shared';
import { useSetting, writeSetting } from '../lib/settings.js';
import { DeployAccess } from '../agent/DeployAccess.js';
import { useAgentLabels } from '../agent/label.js';
import { useAgents, useProjects } from '../lib/store.js';

function Deployment({ projectId }: { projectId: string }) {
  const key = deploymentKey(projectId);
  const current = commandDeployment(useSetting(key));
  const [draft, setDraft] = useState<typeof current>(null);
  const value = draft ?? current ?? { destination: '', command: '', verify: '' };
  return <div className="st-row">
    <label className="st-field">Destination <input value={value.destination} maxLength={2000}
      onChange={(e) => setDraft({ ...value, destination: e.target.value })} /></label>
    <label className="st-field">Deployment command <input value={value.command} maxLength={2000}
      onChange={(e) => setDraft({ ...value, command: e.target.value })} /></label>
    <label className="st-field">Deployment timeout in minutes (1–{MAX_DEPLOY_MINUTES}, blank uses {DEFAULT_DEPLOY_MINUTES})
      <input type="number" min={1} max={MAX_DEPLOY_MINUTES} step={1} placeholder={String(DEFAULT_DEPLOY_MINUTES)}
        value={value.deployTimeoutMinutes ?? ''}
        onChange={(e) => setDraft({ ...value, deployTimeoutMinutes: e.target.validity.badInput ? NaN :
          e.target.value === '' ? undefined : e.target.valueAsNumber })} />
    </label>
    <label className="st-field">Verification command <input value={value.verify} maxLength={2000}
      onChange={(e) => setDraft({ ...value, verify: e.target.value })} /></label>
    <div className="st-row">
      <button className="st-pill" type="button" disabled={!draft || !commandDeployment(JSON.stringify(draft))}
        onClick={() => { writeSetting(key, JSON.stringify(value)); setDraft(null); }}>Save deployment</button>
      <button className="st-pill" type="button" disabled={!current}
        onClick={() => { writeSetting(key, null); setDraft(null); }}>Remove deployment configuration</button>
    </div>
  </div>;
}

function EnvironmentAccess({ projectId }: { projectId: string }) {
  const agents = useAgents().filter((a) => a.projectId === projectId && !a.parentId);
  const names = useAgentLabels();
  const [id, select] = useState('');
  const agent = agents.find((a) => a.id === id);
  return <>
    <label className="st-field">Environment-only deployment
      <select className="ui-select" value={id} onChange={(e) => select(e.target.value)}>
        <option value="">Choose an agent and job</option>
        {agents.map((a) => <option key={a.id} value={a.id}>{names.get(a.id) ?? a.role} · {a.id} · {a.jobId}</option>)}
      </select>
    </label>
    <p className="st-dim">Keep general production off. An independent deployment service must verify the exact identity, target, operations and revisions for this Action. Checking access runs neither operation.</p>
    {agent && <DeployAccess key={`${agent.id}:${agent.jobId}:${!!agent.autonomy.release?.deploy}`} agent={agent} manage />}
  </>;
}

export function AgentInstructions() {
  const principles = useSetting(PRINCIPLES_KEY);
  const [draft, setDraft] = useState<string | null>(null);
  const saved = useSetting(COMMAND_GUIDANCE_KEY);
  const [guidance, setGuidance] = useState<string | null>(null);
  const projects = useProjects();
  const [projectId, setProjectId] = useState('');
  return <>
    <label className="st-field">Global operating principles
      <textarea className="st-text" rows={10} value={draft ?? principles ?? DEFAULT_PRINCIPLES}
        onChange={e => setDraft(e.target.value)} />
    </label>
    <p className="st-dim">Applies to every provider, role and stack on the next turn, including resumed conversations. Permissions are set in Guardrails.</p>
    <div className="st-row">
      <button className="st-pill" type="button" disabled={!draft?.trim()}
        onClick={() => { writeSetting(PRINCIPLES_KEY, draft!.trim()); setDraft(null); }}>Save principles</button>
      <button className="st-pill" type="button"
        onClick={() => { writeSetting(PRINCIPLES_KEY, null); setDraft(null); }}>Restore default principles</button>
    </div>
    <p className="st-dim">{RELEASE_GUIDANCE}</p>
    <label className="st-field">Global command guidance
      <textarea className="st-text" rows={4} maxLength={2000} value={guidance ?? saved ?? DEFAULT_COMMAND_GUIDANCE}
        onChange={(e) => setGuidance(e.target.value)} />
    </label>
    <div className="st-row">
      <button className="st-pill" type="button" disabled={guidance === null}
        onClick={() => { writeSetting(COMMAND_GUIDANCE_KEY, guidance?.trim() || null); setGuidance(null); }}>Save guidance</button>
      <button className="st-pill" type="button"
        onClick={() => { writeSetting(COMMAND_GUIDANCE_KEY, null); setGuidance(null); }}>Reset guidance to defaults</button>
    </div>
    <label className="st-field">Project deployment
      <select className="ui-select" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
        <option value="">Choose a project</option>
        {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </label>
    {projectId && <>
      <EnvironmentAccess key={projectId} projectId={projectId} />
      <h3>General production deployment</h3>
      <p className="st-dim">The deployment and verification commands run in a separate checkout at the verified revision. Both receive the verified commit in <code>CONDUCTOR_DEPLOY_REVISION</code>.</p>
      <p className="st-dim">Enable Allow Production Deployments by Agents to run on request. The timeout applies only to the deployment command. Tests and verification each keep their own 30-minute limit.</p>
      <Deployment key={projectId} projectId={projectId} />
    </>}
  </>;
}
