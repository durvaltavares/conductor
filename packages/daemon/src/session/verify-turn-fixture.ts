import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { callTool } from '../routes/helpers.js';

/** Model a cooperative provider in suites that exercise other end-of-turn behavior. */
export function fakeClaudeOutcome(options: Options | undefined): void {
  const server = options?.mcpServers?.['conductor'];
  if (server?.type !== 'http') return;
  const agentId = decodeURIComponent(new URL(server.url).pathname.split('/').at(-1)!);
  callTool(agentId, 'turn_outcome', { status: 'complete' });
}
