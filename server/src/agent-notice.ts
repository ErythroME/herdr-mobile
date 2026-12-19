import type { ChatTranscript } from './transcript-reader.js';
import type { HerdrPane } from './types.js';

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
