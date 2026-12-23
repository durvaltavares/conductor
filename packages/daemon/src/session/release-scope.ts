import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const key = randomBytes(32);
export const RELEASE_SCOPE_HEADER = 'x-conductor-release-scope';

function credential(agentId: string): string {
  return createHmac('sha256', key).update(agentId).digest('hex');
}

/** Only the HTTP transport gets this credential. It is never a model argument or report field. */
export function releaseScopeHeaders(agentId: string): Record<string, string> {
  return { [RELEASE_SCOPE_HEADER]: credential(agentId) };
}

export function ownsReleaseScope(agentId: string, offered: unknown): boolean {
  return typeof offered === 'string' && /^[0-9a-f]{64}$/.test(offered) &&
    timingSafeEqual(Buffer.from(credential(agentId), 'hex'), Buffer.from(offered, 'hex'));
}
