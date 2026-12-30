/**
 * A command's scope, as Needs You's card shows a release request from before Amendment 251. The
 * Commands row this file drew under the message box is gone (Amendment 251): agents run releases
 * under their permissions, and each outcome is in the transcript.
 */
import { COMMAND_LABELS, DEFAULT_DEPLOY_MINUTES, type CommandPlan } from '@conductor/shared';

export function CommandScope({ plan }: { plan: CommandPlan }) {
  return <>
    <div>{plan.request ? (plan.request.scope === 'project' ? 'Project' : 'Own job') + ' · ' + plan.request.steps.join(' → ') : COMMAND_LABELS[plan.command]} · target <code>{plan.target}</code> at <code>{plan.targetHead || 'unavailable'}</code></div>
    {plan.request?.exclude?.length ? <div>Excluded this time · {plan.request.exclude.join(', ')}</div> : null}
    {plan.request?.steps.includes('commit') && plan.request.steps.includes('push') && !plan.request.steps.includes('merge') &&
      <div>Publish the eligible job branches to origin. The integration target stays unchanged.</div>}
    {plan.source && <div>Job branch <code>{plan.source.name}</code> at <code>{plan.source.head}</code></div>}
    {plan.destination && <div>Deployment destination {plan.destination} · deploy limit {plan.deployTimeoutMinutes ?? DEFAULT_DEPLOY_MINUTES} min</div>}
    {plan.cleanupAfter && <div>Preview and safely clean up this worktree after all requested release steps succeed.</div>}
    {plan.reason && <div role="status">{plan.reason}</div>}
    {plan.eligible.length > 0 && <ul aria-label="Eligible branches">
      {plan.eligible.map((b) => <li key={b.name}><code>{b.name}</code> at <code>{b.head}</code> · {b.jobId} · {b.ownerId} · {b.path}
        {b.stagedPaths && <div>Reviewed files · {b.stagedPaths.join(', ')}</div>}</li>)}
    </ul>}
    {plan.skipped.length > 0 && <ul aria-label="Preserved branches">
      {plan.skipped.map((b) => <li key={b.branch}>Kept <code>{b.branch}</code> · {b.why}</li>)}
    </ul>}
    {!plan.reason && !plan.waiting?.length && !plan.request?.steps.includes('push') && plan.command !== 'deploy' && plan.eligible.length === 0 && <div>No eligible branches.</div>}
  </>;
}
