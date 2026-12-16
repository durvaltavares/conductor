/** The Actions routes (Amendment 224), each answering with the project, which every tab is sent too. */

import type { ActionDependencies, Project } from '@conductor/shared';
import { api } from '../lib/feed.js';

type Sent = Promise<{ project: Project }>;
const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/actions`;
const id = (s: string) => encodeURIComponent(s);

export const addGroup = (projectId: string, name: string): Sent =>
  api(`${base(projectId)}/groups`, { method: 'POST', body: { name } });
export const patchGroup = (projectId: string, groupId: string, patch: { name?: string; held?: boolean }): Sent =>
  api(`${base(projectId)}/groups/${id(groupId)}`, { method: 'PATCH', body: patch });
export const deleteGroup = (projectId: string, groupId: string): Sent =>
  api(`${base(projectId)}/groups/${id(groupId)}`, { method: 'DELETE' });
export const orderItems = (projectId: string, groupId: string, itemIds: string[]): Sent =>
  api(`${base(projectId)}/groups/${id(groupId)}/order`, { method: 'PUT', body: { itemIds } });
export const addItem = (projectId: string, groupId: string, item: { name: string; description: string; priority: number; dependencies?: ActionDependencies }): Sent =>
  api(`${base(projectId)}/groups/${id(groupId)}/items`, { method: 'POST', body: item });
export const patchItem = (
  projectId: string,
  itemId: string,
  patch: { name?: string; description?: string; priority?: number; held?: boolean; dependencies?: ActionDependencies },
): Sent => api(`${base(projectId)}/items/${id(itemId)}`, { method: 'PATCH', body: patch });
export const deleteItem = (projectId: string, itemId: string): Sent =>
  api(`${base(projectId)}/items/${id(itemId)}`, { method: 'DELETE' });
export const moveItem = (projectId: string, itemId: string, groupId: string): Sent =>
  api(`${base(projectId)}/items/${id(itemId)}/move`, { method: 'POST', body: { groupId } });
/** Several items at once (Action #5); all checked first, so one not there deletes none. */
export const deleteItems = (projectId: string, itemIds: string[]): Promise<{ project: Project; deleted: number }> =>
  api(`${base(projectId)}/items/delete`, { method: 'POST', body: { itemIds } });
export const reopenItem = (projectId: string, itemId: string): Sent =>
  api(`${base(projectId)}/items/${id(itemId)}/reopen`, { method: 'POST', body: {} });
export const assign = (
  projectId: string,
  agentId: string,
  target: { groupId: string } | { itemId: string } | { itemIds: string[] },
): Promise<{ project: Project; told: 'sent' | 'when done' | 'not told'; detail?: string }> =>
  api(`${base(projectId)}/assign`, { method: 'POST', body: { agentId, ...target } });
export const unassign = (projectId: string, target: { groupId: string } | { itemId: string }): Sent =>
  api(`${base(projectId)}/unassign`, { method: 'POST', body: target });

export const startItem = (projectId: string, itemId: string): Sent =>
  api(`${base(projectId)}/items/${id(itemId)}/start`, { method: 'POST', body: {} });
