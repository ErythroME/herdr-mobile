import type { ChatTranscript } from './transcript-reader.js';
import type { HerdrPane } from './types.js';

// Only the live footer counts. Both CLIs can repeat these labels in history.
export function backgroundTasks(screen: string, codex: boolean): number {
  const rows = screen.trimEnd().split('\n').slice(-12);
  let prompt = rows.length - 1;
  while (prompt >= 0 && !/^\s*[›❯>]/.test(rows[prompt])) prompt--;
  if (prompt < 0) return 0;
  const footer = rows.slice(prompt + 1).join(' ').replace(/\s+/g, ' ');
  if (codex) {
    const terminals = /\b(\d+) (?:background )?terminals? (?:(?:is|are) )?running\b/i;
    // Narrow panes truncate the live progress line before "running" and /ps.
    const above = rows.slice(0, prompt).filter(row => row.trim()).slice(-3);
    const progress = above.find(row => /esc to interrupt|^\s*\d+ background ter/i.test(row));
    const count = progress?.match(/\b(\d+) background (?:terminals? running\b|ter[\w ]*…)/i);
    return Number((count ?? footer.match(terminals))?.[1] ?? 0);
  }
  const tasks = /\b(\d+) (?:shells?|monitors?|local agents?|background tasks?|(?:background|remote) (?:dynamic )?workflows?|MCP tasks?)\b/gi;
  return Array.from(footer.matchAll(tasks)).reduce((sum, match) => sum + Number(match[1]), 0);
}

export interface NoticeState {
  status?: string;
  session?: string;
  completed?: string;
  question?: string;
}

// Called on each snapshot, even without a status change: Codex may flush its
// completion after Herdr has already reported the pane as idle.
export function agentNotice(
  state: NoticeState, status: string, pane: HerdrPane, chat?: ChatTranscript,
): 'blocked' | 'done' | null {
  const previous = state.status;
  if (pane.backgroundTasks && status !== 'blocked') status = 'working';
  state.status = status;
  const session = chat?.sessionId || pane.agent_session?.value;
  const initial = previous === undefined || Boolean(session && state.session && session !== state.session);
  if (session) state.session = session;
  const turn = chat?.turn;
  const goal = pane.goal as { status?: string } | undefined;
  if (initial) {
    state.completed = turn?.state === 'complete' ? turn.id : undefined;
    state.question = undefined;
    return null;
  }

  if (status === 'blocked') {
    if (previous === 'blocked') return null;
    const question = chat?.messages.at(-1)?.tools?.find(tool =>
      tool.name === 'request_user_input_async' && tool.status !== 'error');
    if (question) {
      if (question.id === state.question) return null;
      state.question = question.id;
    }
    return 'blocked';
  }

  if (status !== 'done' && status !== 'idle') return null;
  if (goal?.status === 'active' || (turn?.goal && goal?.status !== 'complete')) return null;
  if (turn) {
    if (turn.state !== 'complete' || state.completed === turn.id) return null;
    state.completed = turn.id;
    return 'done';
  }
  // No evidence of completion while a linked local transcript is loading.
  if (session && !chat && pane.agent === 'codex') return null;
  return status === 'done' && previous !== 'done' ? 'done' : null;
}
