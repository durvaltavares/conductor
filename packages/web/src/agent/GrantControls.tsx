import { GRANT_HINTS, PUSH_PERMISSION, RELEASE_PERMISSIONS, type Autonomy, type ReleasePermission } from '@conductor/shared';
import { workspaceNetwork } from './guardrails.js';

interface Props {
  section?: 'tools' | 'release' | 'effective';
  status?: import('@conductor/shared').InstructionStatus;
  pill: 'ag-pill' | 'sp-pill';
  busy?: boolean;
  codex: boolean;
  mode: Autonomy['mode'];
  focusMode: () => void;
  github: boolean;
  githubOn: boolean;
  toggleGithub: () => void;
  networkOn: boolean;
  toggleNetwork: () => void;
  ownsFolder: boolean;
  release: Autonomy['release'];
  restriction: string | null;
  toggleRelease: (key: ReleasePermission) => void;
}

/** Claude's tool pills (including its push rule) precede this row. Codex never gets tool rules. */
export function GrantControls(p: Props) {
  const full = p.mode === 'bypassPermissions';
  const workspace = workspaceNetwork(p.mode);
  const githubHint = !p.github ? 'GitHub tools require an updated Conductor daemon.'
    : !p.ownsFolder || p.mode === 'plan' ? 'GitHub reads only. Push and pull requests require a writable job branch in its own worktree.'
    : GRANT_HINTS.push + ' Also allows GitHub reads and opening pull requests from a job branch.';
  // Leave unavailable controls in the tab order. Reasons are visible and read with the button.
  function button(label: string, hint: string, click?: () => void, on?: boolean) {
    return (
      <button key={label} type="button" className={p.pill + (on ? ' is-on' : '')}
        aria-pressed={on} title={hint} aria-description={hint}
        aria-disabled={!click || p.busy} disabled={p.busy} onClick={click}>{label}</button>
    );
  }
  return (
    <>
      {(!p.section || p.section === 'tools') && p.codex && <>
        {button('Bash → Interaction mode', 'Interaction mode manages shell commands.', p.focusMode)}
        {button('Write → Interaction mode', 'Interaction mode manages file edits.', p.focusMode)}
        {button('Web', 'Codex does not offer a separate web search switch here.')}
        {button('MCP tools', 'Codex does not offer a separate MCP switch here.')}
        {button('Shell network', workspace ? 'Allow outbound connections from workspace commands. This does not control web search.'
          : full ? 'Full access always allows shell network access.' : 'Read-only mode has no shell network switch.',
          workspace ? p.toggleNetwork : undefined, full || (workspace && p.networkOn))}
      </>}
      {(!p.section || p.section === 'release') && <>
      {p.codex && button(PUSH_PERMISSION, githubHint, p.github ? p.toggleGithub : undefined, p.githubOn)}
      {(Object.keys(RELEASE_PERMISSIONS) as ReleasePermission[]).map((key) =>
        button(RELEASE_PERMISSIONS[key], p.restriction ?? GRANT_HINTS[key],
          p.restriction ? undefined : () => p.toggleRelease(key), p.release?.[key] === true))}
      <span className="ui-grant-note">
        {p.release?.project ? 'All eligible project branches only on explicit request.' : 'This job only.'}
        {' '}Enable all leaves production deployment and project-wide access unchanged. When Done runs separately. A lead waits for its helpers before releasing.
      </span>
      </>}
      {(!p.section || p.section === 'effective') && <>
      {p.status ? <details className="ag-effective">
        <summary>Effective now · {p.status.agentId} · {p.status.jobId}</summary>
        <p>Permission changes are checked immediately. Provider tools refresh next turn.</p>
        {['commit','push','merge','deploy','cleanup','project'].map(key => {
          const c = p.status?.capabilities[key];
          return c && <p key={key}><b>{key === 'project' ? 'Project-wide' : key}</b> · {c.permission} · {c.availability} {c.reason} {c.requires}</p>;
        })}
      </details> : p.pill === 'sp-pill' && <span className="ui-grant-note">Selections apply at launch. Each operation also checks the job and target.</span>}
      {(p.codex || p.restriction) && <span className="ui-grant-note">
        {p.codex && <>Codex has no separate Web search or MCP switch here. Shell network applies only to commands.
          {full ? ' Full access always allows network access.' : !workspace ? ' Read-only mode fixes shell access and prevents edits.' : ''}
          {(!p.github || !p.ownsFolder || p.mode === 'plan') && ' ' + githubHint} </>}
        {p.restriction}
      </span>}
      </>}
    </>
  );
}
