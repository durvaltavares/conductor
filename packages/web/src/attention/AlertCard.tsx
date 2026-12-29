/**
 * The alert card: an agent that stopped, or an outage.  Amendment 28 (F10, F13).
 *
 * Track E owns this file.
 *
 * There is nothing to approve here, so the card says what happened, what to check, and
 * offers first the one button that fixes it. Which buttons it offers is decided in
 * ./alerts.ts, where it can be checked.
 *
 * A button that works does not remove the card. The daemon clears the alert once the
 * agent is running again, so a continue that was accepted and then refused again stays
 * on screen instead of vanishing on the strength of a 200.
 */

import { useAgentLabels } from '../agent/label.js';
import { useEffect, useRef, useState } from 'react';
import { CommandScope } from '../agent/AgentCommands.js';
import { api } from '../lib/feed.js';
import { WHEN_DONE_LABELS, providerBudgetLabel, type Agent, type Alert, type AlertKind, type Project } from '@conductor/shared';
import { checkOutageNow, restoreFolder, retryNowAgent, stopRetryingAgent, stopWaitingOutage, useCommand } from '../agent/endpoints.js';
import { patchItem, startItem } from '../actions/endpoints.js';
import { navigate } from '../lib/nav.js';
import { openBranches } from '../shell/nav.js';
import { alertTitle, isOutage, reconnectLine, retryHead, retryHint } from '../shell/describe.js';
import { tokenWords } from '../lib/providers.js';
import { budgetOf, budgetWords } from '../shell/autonomy.js';
import { useNow } from './useNow.js';
import { fmtMoney } from '../shell/ui.js';
import { editNote } from '../fleet/endpoints.js';
import { Kv } from './bits.jsx';
import { HandOffPanel } from './HandOff.jsx';
import {
  alertActions,
  alertProject,
  completeStep,
  continueAgent,
  finishedConfirm,
  mergeAndClean,
  monthlyNote,
  mergeFinished,
  restoreAndContinue,
  dismissAlert,
  raiseAndContinue,
  raiseBudget,
  waitingRoles,
  whenDoneMergedNote,
  whenDoneStopNote,
  type AlertAction,
} from './alerts.js';

const KIND: Record<AlertKind, { label: string; tone: string }> = {
  release_approval: { label: 'Review release plan', tone: 'var(--need)' },
  deploy_unaccounted: { label: 'Deployment not accounted for', tone: 'var(--need)' },
  turn_manual: { label: 'Waiting for a user action', tone: 'var(--need)' },
  turn_complete: { label: 'Complete', tone: 'var(--done)' },
  turn_unresolved: { label: 'Outcome unresolved', tone: 'var(--idle)' },
  failed: { label: 'Agent failed', tone: 'var(--fail)' },
  budget: { label: 'Paused by its budget', tone: 'var(--need)' },
  connection: { label: 'Model API', tone: 'var(--need)' },
  server_down: { label: 'Dev server down', tone: 'var(--fail)' },
  daily_budget: { label: 'Daily budget', tone: 'var(--fail)' },
  monthly_budget: { label: 'Monthly budget', tone: 'var(--fail)' },
  note_due: { label: 'Note due', tone: 'var(--need)' },
  blocked_dep: { label: 'Waiting', tone: 'var(--need)' },
  handoff_held: { label: 'Not handed off', tone: 'var(--need)' },
  action_stalled: { label: 'Stalled: session ended', tone: 'var(--need)' },
  action_ready: { label: 'Action ready', tone: 'var(--need)' },
  action_blocked: { label: 'Blocked', tone: 'var(--need)' },
  reconnecting: { label: 'Reconnecting', tone: 'var(--need)' },
  budget_over: { label: 'Over its daily budget', tone: 'var(--need)' },
  finished: { label: 'Finished', tone: 'var(--need)' },
  merged: { label: 'Merged', tone: 'var(--done)' },
  folder_gone: { label: 'Folder gone', tone: 'var(--need)' },
};

/** What the strip says once a fix was accepted, until the daemon clears the card. */
const SENT = 'sent — this clears once the agent is running again';

export interface AlertCardProps {
  alert: Alert;
  agents: readonly Agent[];
  projects: readonly Project[];
  focused: boolean;
  /**
   * Shown on that agent's own Agent screen, in its Needs you panel (Amendment 108): "open"
   * for the alert's own agent would go where you already are, so it isn't offered. An open
   * for another agent, such as the one a waiting agent waits on, still is.
   */
  onAgentScreen?: boolean;
}

export function AlertCard({ alert, agents, projects, focused, onAgentScreen = false }: AlertCardProps) {
  const labels = useAgentLabels();
  const cmd = useCommand();
  const ref = useRef<HTMLDivElement | null>(null);
  // The countdown on a card waiting to retry (Amendment 123): one tick a second, only then.
  const now = useNow(alert.kind === 'reconnecting');
  // The hand-off summary box (Amendment 104). A new hold is a new alert, so it closes with it.
  const [handingOff, setHandingOff] = useState(false);
  // "merge and clean up" asks first (Amendment 144): its agents can't be messaged after.
  const [confirmClean, setConfirmClean] = useState<Extract<AlertAction, { id: 'merge_clean' }> | null>(null);
  const kind = KIND[alert.kind];
  const { head, subject } = alertTitle(alert, agents, labels);
  const project = alertProject(alert, projects);
  const mine = alert.agentIds.flatMap((id) => agents.filter((a) => a.id === id));
  const first = mine[0];
  const actions = alertActions(alert, agents, labels).filter(
    (a) => !(onAgentScreen && a.id === 'open' && alert.agentIds.includes(a.agentId)),
  );

  // Arriving from a notification: the card it was about, in view.
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [focused]);

  const press = (a: AlertAction) => {
    switch (a.id) {
      case 'continue': {
        // Every agent, not only the card's: a blocked one's fix is the agent it waits on.
        const who = agents.filter((m) => a.agentIds.includes(m.id));
        void cmd.run(
          a.label === 'retry' ? 'Retrying' : 'Continuing',
          () => Promise.all(who.map((m) => continueAgent(m))),
          SENT,
        );
        return;
      }
      case 'raise': {
        // A job's warning raises an agent the card is not about, so look in all of them.
        const agent = agents.find((m) => m.id === a.agentId);
        if (!agent) return;
        if (a.onlyRaise) void cmd.run('Raising the budget', () => raiseBudget(agent, a.to, a.unit), 'budget raised — the warning clears');
        else void cmd.run('Raising the budget', () => raiseAndContinue(agent, a.to, a.unit), SENT);
        return;
      }
      case 'open':
        navigate('agent', { agentId: a.agentId });
        return;
      case 'hand_off':
        setHandingOff((open) => !open);
        return;
      case 'preview':
        navigate('preview', { jobId: a.jobId });
        return;
      case 'restore': {
        const agent = mine.find((m) => m.id === a.agentId);
        if (agent) void cmd.run('Recreating the folder', () => restoreAndContinue(a.jobId, agent), SENT);
        return;
      }
      case 'restore_only':
        void cmd.run('Recreating the folder', () => restoreFolder(a.jobId), 'folder recreated — send your message again from its box');
        return;
      case 'note_done':
        void cmd.run('Ticking the note', () => editNote(a.projectId, a.noteId, { done: true }), 'Done.');
        return;
      case 'project':
        navigate('project', { projectId: a.projectId });
        return;
      case 'merge_clean':
        setConfirmClean(a);
        return;
      case 'merge':
        void cmd.run(
          'Merging',
          async () => {
            const sha = await mergeFinished(a);
            await dismissAlert(alert.id);
            return sha;
          },
          (sha: string) => `merged into ${a.into} as ${sha.slice(0, 7)}; the job, its folder and its branch stay`,
        );
        return;
      case 'branches':
        openBranches(a.projectId);
        return;
      case 'complete_step':
        void cmd.run('Confirming the step', () => completeStep(a.alertId));
        return;
      case 'dismiss':
        void cmd.run('Dismissing', () => dismissAlert(alert.id));
        return;
      case 'action_carry_on':
        void cmd.run(`${a.ready ? 'Starting' : 'Resuming'} #${a.number}`, () => startItem(a.projectId, a.itemId), SENT);
        return;
      case 'action_unhold':
        // Off hold clears it as blocked, and the daemon tells its agent (Amendment 229).
        void cmd.run(`Taking #${a.number} off hold`, () => patchItem(a.projectId, a.itemId, { held: false }), SENT);
        return;
      case 'action_hold':
        // The daemon sends the agent on to its next Action when one is put on hold (Amendment 230).
        void cmd.run(`Holding #${a.number}`, () => patchItem(a.projectId, a.itemId, { held: true }), SENT);
        return;
      case 'retry_now':
        void cmd.run('Retrying now', () => retryNowAgent(a.agentId), 'trying again now');
        return;
      case 'stop_retrying':
        void cmd.run('Stopping the retries', () => stopRetryingAgent(a.agentId), 'stopped retrying — it is failed');
        return;
      case 'check_now':
        void cmd.run('Checking now', () => checkOutageNow(a.provider), 'checking now — the first agent goes if it answers');
        return;
      case 'stop_waiting':
        void cmd.run('Stopping the wait', () => stopWaitingOutage(a.provider), (r: { agents: readonly unknown[] }) =>
          r.agents.length === 1 ? 'stopped waiting — its agent is failed' : `stopped waiting — ${r.agents.length} agents are failed`,
        );
    }
  };

  const cleanUp = (a: Extract<AlertAction, { id: 'merge_clean' }>) => {
    setConfirmClean(null);
    void cmd.run(
      'Merging and cleaning up',
      async () => {
        const sha = await mergeAndClean(a);
        // The job is gone, so the card goes with it; put it away in case this tab hears first.
        await dismissAlert(alert.id).catch(() => undefined);
        return sha;
      },
      (sha: string) => `merged into ${a.into} as ${sha.slice(0, 7)}, and cleaned up`,
    );
  };

  const roles = mine.map((m) => labels.get(m.id) ?? m.name ?? m.role).join(' · ');
  const blocker = alert.blockedBy === undefined ? undefined : agents.find((a) => a.id === alert.blockedBy);
  // "Reconnecting in 30 s (3 of 5)", counted down from when the daemon will try (Amendment 123).
  const reconnect =
    alert.kind === 'reconnecting' && alert.retryAt !== undefined
      ? {
          cause: alert.cause as 'unreachable' | 'auth' | 'throttled' | 'server',
          attempt: alert.attempt ?? 1,
          of: alert.maxRetries ?? 5,
          at: Date.parse(alert.retryAt),
        }
      : null;

  return (
    <div
      ref={ref}
      id={`alert-${alert.id}`}
      className="atn-card atn-alert"
      data-kind={alert.kind}
      data-focused={focused}
    >
      <div className="atn-cardhead">
        <i className="atn-dot" />
        <span className="atn-lab" style={{ color: kind.tone }}>
          {kind.label}
        </span>
        {project !== null && <span className="atn-tag">{project}</span>}
        <span className="atn-wait" title={alert.since}>
          since {clock(alert.since)}
        </span>
      </div>

      <div className="atn-cardbody">
        {reconnect ? (
          <div className="atn-alerttitle">
            <b>{reconnectLine(reconnect, now)}</b> · {retryHead({ cause: reconnect.cause, httpStatus: null })}
          </div>
        ) : (
          <div className="atn-alerttitle">
            {head} <b>{subject}</b>
          </div>
        )}

        {roles !== '' && <Kv k={mine.length > 1 ? 'agents' : 'agent'} v={roles} />}
        {alert.kind === 'budget' && first && budgetOf(first) !== null && (
          <Kv k="today" v={spentOf(first)} />
        )}
        {alert.kind === 'budget_over' && alert.spent !== undefined && alert.budget !== undefined && (
          <Kv k="today" v={`${said(alert.spent, alert.unit)} of ${said(alert.budget, alert.unit)}`} tone="var(--need)" />
        )}
        {alert.turnId !== undefined && alert.actionNumber !== undefined && <Kv k="Action" v={`#${alert.actionNumber}`} />}
        {alert.turnId !== undefined && alert.kind !== 'action_blocked' && alert.detail !== undefined && <div className="atn-note">{alert.detail}</div>}
        {alert.kind === 'failed' && <Kv k="reason" v={alert.cause} />}
        {alert.kind === 'blocked_dep' && blocker && <Kv k="waiting on" v={`${labels.get(blocker.id) ?? blocker.name ?? blocker.role} · ${alert.cause}`} />}
        {alert.kind === 'handoff_held' && first && waitingRoles(first.id, agents, labels).length > 0 && (
          <Kv k="waiting" v={waitingRoles(first.id, agents, labels).join(' · ')} />
        )}
        {(alert.kind === 'finished' || alert.kind === 'merged') && alert.branch !== undefined && (
          <Kv k="branch" v={alert.ahead !== undefined ? `${alert.branch} · ${alert.ahead} commit${alert.ahead === 1 ? '' : 's'}` : alert.branch} />
        )}
        {alert.kind === 'merged' && alert.sha !== undefined && <Kv k="merge" v={alert.sha.slice(0, 7)} />}
        {(alert.kind === 'finished' || alert.kind === 'merged') && alert.steps !== undefined && alert.steps.length > 0 && (
          <Kv k="when done" v={alert.steps.join(' · ')} />
        )}
        {alert.stoppedAt !== undefined && alert.detail !== undefined && (
          <Kv k={`stopped at ${WHEN_DONE_LABELS[alert.stoppedAt]}`} v={alert.detail} tone="var(--need)" />
        )}
        {alert.stoppedAt === undefined && alert.kind === 'finished' && alert.detail !== undefined && (
          <Kv k="not merged by itself" v={alert.detail} tone="var(--need)" />
        )}
        {alert.stoppedAt === undefined && alert.kind === 'merged' && alert.detail !== undefined && (
          <Kv k="not cleaned up" v={alert.detail} tone="var(--need)" />
        )}
        {alert.testOutput !== undefined && (
          <details className="atn-fold">
            <summary>the test's last lines</summary>
            <pre>{alert.testOutput}</pre>
          </details>
        )}
        {alert.kind === 'folder_gone' && alert.detail !== undefined && <Kv k="folder" v={alert.detail} tone="var(--need)" />}
        {alert.kind === 'action_stalled' && alert.detail !== undefined && <Kv k="it said" v={alert.detail} tone="var(--need)" />}
        {alert.kind === 'action_blocked' && alert.detail !== undefined && <Kv k="it needs" v={alert.detail} tone="var(--need)" />}
        {alert.turnId === undefined && alert.detail !== undefined && alert.kind !== 'finished' && alert.kind !== 'merged' && alert.kind !== 'folder_gone' && alert.kind !== 'action_stalled' && alert.kind !== 'action_blocked' && <Kv k="sdk said" v={alert.detail} />}
        {alert.endpoint !== undefined && <Kv k="endpoint" v={alert.endpoint} />}
        {alert.port !== undefined && <Kv k="port" v={String(alert.port)} />}
        {alert.kind === 'note_due' && alert.noteText !== undefined && (
          <Kv k={alert.late ? 'late' : 'due'} v={alert.noteText} tone={alert.late ? 'var(--fail)' : 'var(--need)'} />
        )}
        {alert.kind === 'daily_budget' && alert.spent !== undefined && alert.budget !== undefined && (
          <Kv k="today" v={`${fmtMoney(alert.spent)} of ${fmtMoney(alert.budget)}`} tone="var(--fail)" />
        )}
        {alert.kind === 'monthly_budget' && alert.provider !== undefined && <Kv k="provider" v={providerBudgetLabel(alert.provider)} />}
        {alert.kind === 'monthly_budget' && alert.spent !== undefined && alert.budget !== undefined && (
          <Kv k="this month" v={`${monthWord(alert.spent, alert.unit)} of ${monthWord(alert.budget, alert.unit)}`} tone="var(--fail)" />
        )}

        {alert.confirmationPending && <div className="atn-note" role="status">Confirmation queued. It will be sent when the agent can receive it.</div>}
        {alert.confirmationError && <div className="atn-note" role="alert">{alert.confirmationError}</div>}
        {/* Amendment 252: a deployment with an unknown outcome holds the project until you account for it. */}
        {alert.kind === 'deploy_unaccounted' && alert.release && <div className="ag-command-report">
          <CommandScope plan={alert.release.plan} />
          <p>{alert.detail}</p>
          {alert.release.plan.requester && <a href={'#agent?agentId=' + encodeURIComponent(alert.release.plan.requester.agentId) +
            '&commandId=' + encodeURIComponent(alert.release.id)}>Open release report</a>}
          <div className="atn-actions">
            <button type="button" className="atn-btn primary" disabled={cmd.busy}
              title="Run the approved verification against its revision. Passing releases the project's deployments."
              onClick={() => void cmd.run('Verifying the deployment', () => api(`/api/deployments/${encodeURIComponent(alert.release!.id)}/reconcile`, { method: 'POST', body: { action: 'verify' } }))}>
              verify now
            </button>
            <button type="button" className="atn-btn" disabled={cmd.busy}
              title="You checked the live service yourself: release the project's deployments. Nothing runs."
              onClick={() => void cmd.run('Releasing the deployment', () => api(`/api/deployments/${encodeURIComponent(alert.release!.id)}/reconcile`, { method: 'POST', body: { action: 'release' } }))}>
              I checked it: release
            </button>
          </div>
        </div>}
        {alert.kind === 'release_approval' && alert.release && <div className="ag-command-report">
          {alert.actionNumber !== undefined && <div>Action #{alert.actionNumber}</div>}
          <CommandScope plan={alert.release.plan} />
          {alert.release.plan.eligible.some((item) => item.stagedPaths) &&
            <p>Approve only after reviewing the staged contents and confirming they belong to this job.</p>}
          <div className="atn-actions">
            {[true, false].map((approve) => <button key={String(approve)} type="button" disabled={cmd.busy}
              className={`atn-btn${approve ? ' primary' : ''}`}
              onClick={() => void cmd.run(approve ? 'Approving the release plan' : 'Declining the release plan',
                () => api(`/api/release-requests/${encodeURIComponent(alert.release!.id)}/decide`,
                  { method: 'POST', body: { approve } }))}>{approve ? 'Approve once' : 'Decline'}</button>)}
          </div>
        </div>}
        <div className="atn-actions">
          {actions.map((a, i) => (
            <button
              key={`${a.id}-${i}`}
              type="button"
              className={`atn-btn${i === 0 && isFix(a) ? ' primary' : a.id === 'dismiss' ? ' ghost' : ''}`}
              disabled={cmd.busy || (a.id === 'complete_step' && alert.confirmationPending)}
              title={a.id === 'dismiss' && alert.kind === 'turn_manual'
                ? 'Close this alert without notifying the agent'
                : titleOf(a)}
              onClick={() => press(a)}
            >
              {a.id === 'dismiss' && alert.kind === 'turn_manual'
                ? 'Dismiss without sending'
                : a.id === 'complete_step' && alert.confirmationPending
                ? 'Confirmation queued'
                : a.id === 'complete_step' && alert.confirmationError
                  ? 'Retry confirmation'
                  : labelOf(a)}
            </button>
          ))}
        </div>

        {confirmClean && (
          <div className="atn-note" role="alertdialog" aria-label="confirm merge and clean up">
            {finishedConfirm(confirmClean)}{' '}
            <button type="button" className="atn-btn primary" disabled={cmd.busy} onClick={() => cleanUp(confirmClean)}>
              merge and clean up
            </button>{' '}
            <button type="button" className="atn-btn ghost" onClick={() => setConfirmClean(null)}>
              cancel
            </button>
          </div>
        )}
        {alert.kind === 'finished' && alert.stoppedAt !== undefined && (
          <div className="atn-note">
            {whenDoneStopNote(alert.stoppedAt, alert.into ?? 'main')}
          </div>
        )}
        {alert.kind === 'finished' && alert.stoppedAt === undefined && !confirmClean && (
          <div className="atn-note">
            Its job is done and its branch has commits {alert.into ?? 'main'} lacks. Merge keeps the job, its folder and its branch, so
            its agents can still be messaged; merge and clean up removes them, keeping the transcripts. Pushing stays on the Branches
            screen.
          </div>
        )}
        {alert.kind === 'merged' && (
          <div className="atn-note">{whenDoneMergedNote(alert)}</div>
        )}
        {alert.kind === 'handoff_held' && first && (
          <>
            <HandOffPanel agent={first} editing={handingOff} onClose={() => setHandingOff(false)} cmd={cmd} />
            <div className="atn-note">
              It ended its turn without calling hand_off, so the agents after it have not started. Hand off to start them
              with a summary you can edit first, or reply and it works again.
            </div>
          </>
        )}
        {alert.kind === 'reconnecting' && (
          <div className="atn-note">
            <b>{retryHint(alert.cause, false)}</b>
            <br />
            It is waiting, not working: its slot is free. Retry now tries at once; stop retrying ends it as failed.
          </div>
        )}
        {isOutage(alert) && (
          <div className="atn-note">
            <b>{retryHint(alert.cause, false)}</b>
            <br />
            They are paused, waiting for the model to come back: their slots are free and their jobs still running. It is
            checked by itself, and they carry on when it answers. Retry now checks at once; stop waiting ends them as failed.
          </div>
        )}
        {alert.kind === 'connection' && !isOutage(alert) && (
          <div className="atn-note">
            <b>{retryHint(alert.cause, alert.gaveUp === true)}</b>
            <br />
            {alert.gaveUp
              ? 'Every affected run has ended; retry once it is fixed.'
              : 'It clears on its own once the model answers.'}
          </div>
        )}
        {alert.kind === 'blocked_dep' && (
          <div className="atn-note">
            {alert.cause === 'stopped'
              ? 'It is paused, since a stopped agent is not coming back. Resume it to run without that one, or remove that one from the stack on its Agent screen and this waits on what it waited on.'
              : 'It stays queued: continue the failed one, and this starts once that is done.'}
          </div>
        )}
        {alert.kind === 'server_down' && (
          <div className="atn-note">
            It stopped without being asked to. The preview can start it again.
          </div>
        )}
        {alert.kind === 'budget' && (
          <div className="atn-note">
            It was paused when a budget still stopped agents. A budget only warns now, so continue carries it on as it is, with
            no raise first. Nothing continues it by itself.
          </div>
        )}
        {alert.kind === 'budget_over' && (
          <div className="atn-note">
            A warning only: {alert.cause === 'job_budget_over' ? 'the agents keep going' : 'it keeps working'}, however far past
            it goes. Raise the budget to quiet it, or leave it; it starts again at midnight.
          </div>
        )}
        {alert.kind === 'daily_budget' && (
          <div className="atn-note">
            A warning only: agents keep going. Raise the budget on Settings (9), or stop agents yourself. It resets at
            midnight.
          </div>
        )}
        {alert.kind === 'monthly_budget' && <div className="atn-note">{monthlyNote(project, alert.provider)}</div>}
      </div>

      {cmd.busy ? (
        <div className="atn-status" data-phase="submitting">
          <i className="atn-spin" />
          sending…
        </div>
      ) : (
        cmd.notice && (
          <div
            className="atn-status"
            data-phase={cmd.notice.tone === 'ok' ? 'sent' : 'error'}
            onClick={cmd.dismiss}
          >
            {cmd.notice.tone === 'ok' ? '✓' : '✕'} {cmd.notice.text}
          </div>
        )
      )}
    </div>
  );
}

/** A figure in the alert's unit: dollars, or tokens as people say them. */
function said(n: number, unit: Alert['unit']): string {
  return budgetWords(unit === 'tokens' ? 'tokens' : 'usd', n);
}

/** A month's figure: dollars as money, or an engine's tokens (Amendment 188) as people say them. */
function monthWord(n: number, unit: Alert['unit']): string {
  return unit === 'tokens' ? `${tokenWords(n)} tokens` : fmtMoney(n);
}

/** What a stopped agent has spent against its budget, in its own unit. */
function spentOf(agent: Agent): string {
  const b = budgetOf(agent);
  return b === null ? '' : `${budgetWords(b.unit, b.spent)} of ${budgetWords(b.unit, b.cap)}`;
}

/** Something that makes the problem go away, as opposed to looking at it. */
function isFix(a: AlertAction): boolean {
  return (
    a.id === 'complete_step' ||
    a.id === 'continue' ||
    a.id === 'raise' ||
    a.id === 'note_done' ||
    a.id === 'hand_off' ||
    a.id === 'restore' ||
    a.id === 'restore_only' ||
    a.id === 'retry_now' ||
    a.id === 'check_now' ||
    a.id === 'merge_clean' ||
    (a.id === 'merge' && a.stopped === true && a.testsFailed !== true) ||
    (a.id === 'branches' && a.primary === true)
  );
}

function labelOf(a: AlertAction): string {
  switch (a.id) {
    case 'continue':
      if (a.role !== undefined) return `${a.label} ${a.role}`;
      return a.label === 'retry' && a.agentIds.length > 1 ? `retry ${a.agentIds.length} agents` : a.label;
    case 'raise': {
      const by = a.unit === 'tokens' ? `+${tokenWords(a.by)} tokens` : `+$${a.by}`;
      return a.onlyRaise ? by : `${by} and continue`;
    }
    case 'open':
      return a.role !== undefined ? `open ${a.role}` : 'open agent';
    case 'hand_off':
      return 'hand off';
    case 'preview':
      return 'open preview';
    case 'restore':
      return 'recreate folder and continue';
    case 'restore_only':
      return 'recreate folder';
    case 'note_done':
      return '✓ mark done';
    case 'project':
      return 'open project';
    case 'dismiss':
      return a.keepOnHold ? 'Dismiss and keep on hold' : 'dismiss';
    case 'retry_now':
      return 'retry now';
    case 'stop_retrying':
      return 'stop retrying';
    case 'check_now':
      return 'retry now';
    case 'stop_waiting':
      return 'stop waiting';
    case 'merge_clean':
      return 'merge and clean up';
    case 'merge':
      if (a.testsFailed) return `Merge anyway into ${a.into}`;
      return a.stopped ? `Merge into ${a.into}` : 'merge';
    case 'branches':
      return 'open Branches';
    case 'action_carry_on':
      return `${a.ready ? 'Start' : 'Resume'} #${a.number}`;
    case 'action_hold':
      return `hold #${a.number} and go on`;
    case 'action_unhold':
    case 'complete_step':
      return "I've done this";
  }
}

function titleOf(a: AlertAction): string | undefined {
  switch (a.id) {
    case 'raise': {
      const to = a.unit === 'tokens' ? `${tokenWords(a.to)} tokens` : fmtMoney(a.to);
      return a.onlyRaise ? `Raise the budget to ${to}` : `Raise the budget to ${to}, then continue`;
    }
    case 'hand_off':
      return 'Edit the summary the agents after it are told, then send it';
    case 'restore':
      return "Put the job's worktree back on its branch (or from main if the branch is gone), then continue in the same session";
    case 'restore_only':
      return "Put the job's worktree back on its branch (or from main if the branch is gone). Its conversation is kept; your message waits in its box";
    case 'dismiss':
      return a.keepOnHold ? 'Dismiss this alert and keep the Action on hold.' : 'Put it away. It comes back only if this happens again.';
    case 'action_carry_on':
      return 'Open a session for this Action with its assigned agent';
    case 'action_hold':
      return 'Put this Action on hold, so its group goes on without it, and tell the agent to take its next one';
    case 'action_unhold':
      return 'You have given it what it needed: take it off hold, and its agent is told to pick it up';
    case 'retry_now':
      return 'Try the model again now instead of waiting';
    case 'stop_retrying':
      return 'Give up: the agent ends failed, as it would have before retries';
    case 'check_now':
      return 'Check the model now instead of at the next check; the agent that has waited longest goes if it answers';
    case 'stop_waiting':
      return a.agents === 1 ? 'Give up: its agent ends failed' : `Give up: all ${a.agents} agents end failed`;
    case 'merge_clean':
      return `Merge ${a.branch} into ${a.into}, then remove its job, folder and branch (asks first)`;
    case 'merge':
      if (a.testsFailed) return `The tests failed: merge ${a.branch} into ${a.into} anyway, untested; the job, its folder and its branch stay`;
      return `Merge ${a.branch} into ${a.into}; the job, its folder and its branch stay`;
    default:
      return undefined;
  }
}

/** When it started, as a time of day: it doesn't need a ticking clock to stay right. */
function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
