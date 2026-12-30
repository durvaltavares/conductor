/**
 * Talking back to an agent.  TRACK B.
 *
 * Commands go out through `api()` from lib/feed.ts and nowhere else, so bearer
 * auth stays in one place.
 *
 * THE ROUTES ARE TRACK A'S. `routes/session.ts` owns /api/agents/*, and
 * shared/src/wire.ts freezes the request bodies (`SendMessageRequest`,
 * `SetAutonomyRequest`) but not the paths. They are collected here so that when
 * Track A lands there is exactly one file to reconcile, and a rename never
 * reaches into a component.
 *
 * Until then every one of these 404s, which is expected rather than exceptional:
 * `useCommand` turns a failure into an inline notice next to the control that
 * caused it and keeps whatever the user typed. Nothing throws into render.
 */

import { useCallback, useState } from 'react';
import { api } from '../lib/feed.js';
import { explain, folderPresent, type Notice } from '../lib/errors.js';
import type {
  Agent,
  HandOffRequest,
  HelperSetup,
  Job,
  PauseAgentRequest,
  PauseAgentResponse,
  RemoveAgentResponse,
  RerunResponse,
  ResumeAtRequest,
  ScheduleMessageRequest,
  ScheduledMessage,
  SendMessageRequest,
  SendMessageResponse,
  SetAutonomyRequest,
  SetAutonomyResponse,
  SetModelRequest,
  SetModelResponse,
  StopWaitingResponse,
} from '@conductor/shared';

const agentPath = (agentId: string, verb: string) =>
  `/api/agents/${encodeURIComponent(agentId)}/${verb}`;

export function sendMessage(agentId: string, body: SendMessageRequest): Promise<SendMessageResponse> {
  const workflow = /^deploy release [0-9]{2} to workflow\.(dev|us|au)\.?$/i.test(body.text.trim());
  if (!body.synthetic && (workflow || body.text.trim().startsWith('/release ')) && !body.releaseRequestId) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    body = { ...body, releaseRequestId: (workflow ? Date.now() + '-' : '') + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('') };
  }
  return api(agentPath(agentId, 'message'), { method: 'POST', body });
}

/** What a message sent while every slot was taken says (Amendment 168). */
export const SLOT_WAIT_TEXT = 'Waiting for a slot: it goes when one frees.';

/** The notice for a sent message: the slot wait when it waits, else `otherwise`. */
export function sentText(r: SendMessageResponse, otherwise = ''): string {
  if (r.command) return `Release ${r.command.state === 'done' ? 'succeeded' : r.command.state}. Its report is in the transcript.`;
  // Waiting for the project's command or the job's when-done steps (Amendment 251): it goes once they end.
  if (r.delivery === 'deferred') return r.waitingFor === 'deployment' ? DEPLOY_WAIT_TEXT : r.waitingFor === 'finish' ? 'Message queued until the when-done steps finish.' : 'Message queued until the running command finishes.';
  return r.delivery === 'queued' ? SLOT_WAIT_TEXT : otherwise;
}

/** What a message sent during a deployment says (Amendment 251): it waits, and never stops the deployment. */
export const DEPLOY_WAIT_TEXT = 'Message queued until deployment finishes.';

export function interruptAgent(agentId: string): Promise<unknown> {
  return api(agentPath(agentId, 'interrupt'), { method: 'POST', body: {} });
}

/**
 * Stop an agent temporarily. Resumable — `resumeAgent` picks it back up.
 *
 * Wired in the daemon and documented in the manual since I1, and until now unreachable
 * from the UI: an endpoint with no button is a feature nobody has.
 */
export function pauseAgent(agentId: string, until?: string): Promise<PauseAgentResponse> {
  // With a time it wakes by itself then (Amendment 205); without one, when you resume it.
  const body: PauseAgentRequest = until ? { until } : {};
  return api(agentPath(agentId, 'pause'), { method: 'POST', body });
}

/** Change a paused agent's time to wake at, or clear it with null (Amendment 205). */
export function setResumeAt(agentId: string, until: string | null): Promise<PauseAgentResponse> {
  const body: ResumeAtRequest = { until };
  return api(agentPath(agentId, 'resume-at'), { method: 'POST', body });
}

export function resumeAgent(agentId: string): Promise<unknown> {
  return api(agentPath(agentId, 'resume'), { method: 'POST', body: {} });
}

/**
 * Start the agents after this one again, each in its own session, told that its reply changed
 * (Amendment 102). Running ones are stopped first; nothing in the folder is touched. The
 * daemon refuses with the reason (a 409), which `useCommand` shows as it was said.
 */
export function rerunAfter(agentId: string): Promise<RerunResponse> {
  return api(agentPath(agentId, 'rerun'), { method: 'POST', body: {} });
}

/**
 * Hand off for an agent that ended its turn without calling `hand_off` (Amendment 104): the
 * summary the agents after it are told first, as the person edited it. It releases them. The
 * daemon refuses with the reason (a 409) when the agent is not waiting to be handed off.
 */
export function handOffAgent(agentId: string, body: HandOffRequest): Promise<{ agent: Agent }> {
  return api(agentPath(agentId, 'hand-off'), { method: 'POST', body });
}

/**
 * An agent waiting to be tried again because the model couldn't be reached (Amendment 123):
 * try now, instead of at its time. The daemon refuses with the reason (a 409) when it is no
 * longer waiting, or while everything is paused until a time.
 */
export function retryNowAgent(agentId: string): Promise<unknown> {
  return api(agentPath(agentId, 'retry-now'), { method: 'POST', body: {} });
}

/** Give up waiting: the agent ends `failed`, as it did before retries (Amendment 123). */
export function stopRetryingAgent(agentId: string): Promise<{ agent: Agent }> {
  return api(agentPath(agentId, 'stop-retrying'), { method: 'POST', body: {} });
}

/**
 * A provider's outage (Amendment 192): check it now, and resume the agent that has waited
 * longest if it answers.
 */
export function checkOutageNow(provider: string): Promise<unknown> {
  return api(`/api/outages/${encodeURIComponent(provider)}/retry-now`, { method: 'POST', body: {} });
}

/** Stop waiting for it: every agent in the outage ends `failed` (Amendment 192). */
export function stopWaitingOutage(provider: string): Promise<StopWaitingResponse> {
  return api(`/api/outages/${encodeURIComponent(provider)}/stop-waiting`, { method: 'POST', body: {} });
}

/**
 * End an agent for good. NOT a delete: the transcript, the spend and every file it
 * wrote all stay exactly where they are — it just stops, and does not come back.
 */
export function terminateAgent(agentId: string): Promise<{ agent: Agent }> {
  return api(agentPath(agentId, 'terminate'), { method: 'POST', body: {} });
}

/** The same, for every unfinished agent in a job. */
export function terminateJob(jobId: string): Promise<{ agents: Agent[] }> {
  return api(`/api/jobs/${encodeURIComponent(jobId)}/terminate`, { method: 'POST', body: {} });
}

/**
 * Remove an agent from Conductor — the row, so it leaves the screen.
 *
 * Terminate ends the work and leaves the lane reading `stopped`, which is what you want
 * while you still care what it did. This is for afterwards. It terminates first, so it is
 * safe on a live agent, and it touches nothing on disk.
 *
 * It is also "remove from stack" (Amendment 88): the agents that waited on it and hadn't
 * started wait on what it waited on, and `rewired` says which.
 */
export function removeAgent(agentId: string): Promise<RemoveAgentResponse> {
  return api(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' });
}

/** The same for a job: its agents go with it. */
export function removeJob(jobId: string): Promise<{ removed: string }> {
  return api(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
}

/**
 * Recreate a job's deleted folder on its branch (Amendments 114, 199). A folder that is there
 * already, put back by hand or by another tab, is what was wanted, so that refusal is success.
 * Any other refusal throws, with the daemon's sentence.
 */
export async function restoreFolder(jobId: string): Promise<void> {
  try {
    await api(`/api/jobs/${encodeURIComponent(jobId)}/folder`, { method: 'POST', body: {} });
  } catch (err) {
    if (!folderPresent(err)) throw err;
  }
}

/** The launched stack's display name, or null to show its original prompt again. */
export function renameJob(jobId: string, name: string | null): Promise<{ job: Job }> {
  return api(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'PATCH', body: { name } });
}

/** A live run takes the mode and effort now where it can — `appliesTo` says whether it did (Amendment 178). */
export function setAutonomy(agentId: string, body: SetAutonomyRequest): Promise<SetAutonomyResponse> {
  return api(agentPath(agentId, 'autonomy'), { method: 'POST', body });
}

/** This can reach a live run too — `appliesTo` says whether it did. */
export function setModel(agentId: string, body: SetModelRequest): Promise<SetModelResponse> {
  return api(agentPath(agentId, 'model'), { method: 'POST', body });
}

export function getHelperSetup(agentId: string): Promise<HelperSetup> {
  return api(agentPath(agentId, 'helper-setup'));
}

export function saveHelperSetup(agentId: string, setup: HelperSetup): Promise<HelperSetup> {
  return api(agentPath(agentId, 'helper-setup'), { method: 'PUT', body: setup });
}

/** The name its row and tab show, or null for none, so it reads as its role again (Amendment 184). */
export function renameAgent(agentId: string, name: string | null): Promise<{ agent: Agent }> {
  return api(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'PATCH', body: { name } });
}

/*
 * The error explainer lives in lib/errors.ts now, beside the `ApiError` it reads, so
 * every screen translates a failure the same way. Re-exported so the screens that
 * import `Notice` from here keep working.
 */
export type { Notice } from '../lib/errors.js';

export interface CommandHandle {
  busy: boolean;
  notice: Notice | null;
  /**
   * Run a command. Resolves true on success, false on failure — never throws. `okText`
   * can read the answer, for commands whose effect depends on it; an empty one says
   * nothing.
   */
  run: {
    (label: string, fn: () => Promise<unknown>, okText?: string): Promise<boolean>;
    <T>(label: string, fn: () => Promise<T>, okText: (result: T) => string): Promise<boolean>;
  };
  dismiss: () => void;
}

export function useCommand(): CommandHandle {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const run = useCallback(
    async (label: string, fn: () => Promise<unknown>, okText?: string | ((result: never) => string)) => {
      setBusy(true);
      setNotice(null);
      try {
        const result = await fn();
        const text = typeof okText === 'function' ? okText(result as never) : okText;
        if (text) setNotice({ tone: 'ok', text });
        return true;
      } catch (err) {
        setNotice(explain(label, err));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  return { busy, notice, run, dismiss: () => setNotice(null) };
}

/** Send `text` to the agent at `at`, an ISO instant (Amendment 111). */
export function scheduleMessage(agentId: string, at: string, text: string): Promise<{ message: ScheduledMessage }> {
  const body: ScheduleMessageRequest = { at, text };
  return api(agentPath(agentId, 'scheduled'), { method: 'POST', body });
}

/** Send `text` once the agent's turn next ends as done (Amendment 157). */
export function queueWhenDone(agentId: string, text: string): Promise<{ message: ScheduledMessage }> {
  const body: ScheduleMessageRequest = { trigger: 'done', text };
  return api(agentPath(agentId, 'scheduled'), { method: 'POST', body });
}

/** Cancel a scheduled message, or clear one that failed. */
export function cancelScheduled(id: string): Promise<unknown> {
  return api(`/api/scheduled/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function instructionResults(projectId: string, targets?: {agentId: string; jobId: string; current: string}[]) {
  return api<import('@conductor/shared').InstructionResult[]>(`/api/projects/${encodeURIComponent(projectId)}/instructions`,
    targets ? { method: 'POST', body: { targets } } : undefined);
}
