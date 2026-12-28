import type { HerdrPane, HerdrWorkspace } from './types.js';

type Workspace = Pick<HerdrWorkspace, 'workspace_id' | 'id' | 'label' | 'name' | 'cwd'> & { number?: number };
type Pane = Pick<HerdrPane, 'workspace_id' | 'cwd'>;

// Paths belong to the target machine, which may run a different OS from the bridge.
export function folderKey(path?: string): string {
  const value = path?.trim().replace(/\\/g, '/');
  if (!value) return '';
  const key = value.replace(/\/+$/, '') || '/';
  return /^(?:[a-z]:\/|\/\/)/i.test(value) ? key.toLowerCase() : key;
}

export function automaticWorkspaceId(workspaces: Workspace[], panes: Pane[], cwd?: string) {
  // WorkAgent also creates workspaces with suffixed names. Only target them explicitly.
  const personal = workspaces
    .filter(ws => (ws.workspace_id || ws.id) && !/^workagent/i.test((ws.label || ws.name || '').trim()))
    .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity));
  const key = folderKey(cwd);
  if (key) {
    const matches = new Set(panes.filter(p => folderKey(p.cwd) === key).map(p => p.workspace_id));
    const owners = personal.filter(ws => folderKey(ws.cwd) === key || matches.has(ws.workspace_id || ws.id));
    if (owners.length === 1) return owners[0].workspace_id || owners[0].id;
  }
  // Shared and unfamiliar folders use the first personal workspace in Herdr order.
  return personal[0]?.workspace_id || personal[0]?.id;
}
