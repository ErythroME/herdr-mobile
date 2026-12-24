import { api, ApiError, type TeachingQuestion, type TeachingSubmission } from './api';
import type { HerdrSnapshot, PaneInfo } from './types';

export function findTeachingPane(snapshot: HerdrSnapshot, previews: Record<string, string>) {
  const workspace = snapshot.workspaces.find(w => w.label === 'WorkAgent');
  if (!workspace) return;
  const tabs = new Set(snapshot.tabs.filter(t => t.workspace_id === workspace.workspace_id &&
    t.label === '教学反馈' && t.pane_count === 1).map(t => t.tab_id));
  const panes = snapshot.panes.filter(p => p.workspace_id === workspace.workspace_id && tabs.has(p.tab_id) &&
    p.terminal_id && !p.agent && !p.agent_session && !snapshot.agents.some(a => a.pane_id === p.pane_id) &&
    previews[p.pane_id]?.trim() === '教学反馈 >');
  return panes.length === 1 ? panes[0] : undefined;
}

export interface TeachingFrame {
  revision: string;
  position: number;
  total: number;
  questions: TeachingQuestion[];
  conflict?: boolean;
}

async function readFrame(paneId: string, signal: AbortSignal) {
  const { text } = await api.readTeachingFrame(paneId, signal);
  const match = /(?:^|\n)WA-TEACH\/1 ([^\r\n]+)\r?\n教学反馈 >\s*$/u.exec(text);
  if (!match) return null;
  const data: TeachingFrame = JSON.parse(match[1]);
  if (!/^[a-f0-9]{16}$/.test(data.revision) || !Array.isArray(data.questions) ||
      !Number.isInteger(data.position) || !Number.isInteger(data.total) || data.total > 5 ||
      data.position < 0 || data.position > data.total ||
      !data.questions.every(q => /^[a-f0-9]{24}$/.test(q.id) && Number.isInteger(q.revision) &&
        (q.state === 'answered' || q.state === 'inactive' || (q.state === 'open' &&
          typeof q.topic === 'string' && typeof q.situation === 'string' && typeof q.question === 'string' &&
          Array.isArray(q.options) && q.options.length === 3 && q.options.every(o => typeof o === 'string'))))) {
    return null;
  }
  return data;
}

/** Existing mobile bridges can transport a local app's form without a second listener. */
export async function paneReview(pane: PaneInfo, signal: AbortSignal, revision?: string,
  submission?: TeachingSubmission): Promise<TeachingFrame> {
  const previous = await readFrame(pane.pane_id, signal);
  if (!previous) throw new Error('Teaching form unavailable');
  if (!submission) return previous;
  if (previous.revision !== revision || !previous.questions.some(q =>
    q.id === submission.id && q.revision === submission.revision)) throw new ApiError('Changed', 409);
  const { snapshot, previews } = await api.getSnapshot('local');
  const current = snapshot && findTeachingPane(snapshot, previews);
  if (!current || current.pane_id !== pane.pane_id || current.terminal_id !== pane.terminal_id ||
      current.tab_id !== pane.tab_id || signal.aborted) throw new ApiError('Changed', 409);

  // Explicit form submissions only. Use a single inert comment line, never
  // user text as shell input; the receiver also verifies both revisions.
  const bytes = new TextEncoder().encode(JSON.stringify({ revision, submission }));
  const data = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  await api.sendPrompt(pane.pane_id, '#WA1:' + data, false, 'local');
  for (let i = 0; i < 12 && !signal.aborted; i++) {
    await new Promise(resolve => setTimeout(resolve, 100 + i * 30));
    const next = await readFrame(pane.pane_id, signal);
    if (next && next.revision !== revision) {
      if (next.conflict) throw new ApiError('Changed', 409);
      return next;
    }
  }
  throw new Error('No receipt');
}
