import assert from 'node:assert/strict';
import test from 'node:test';
import { agentNotice, backgroundTasks, type NoticeState } from './agent-notice.js';
import { parseCodexJsonlContent } from './transcript-reader.js';

test('only count live CLI footer tasks, including wrapped and mixed counters', () => {
  assert.equal(backgroundTasks('❯ \n────\n ⏵⏵ auto mode on · 2 shells, 1 local agent', false), 3);
  assert.equal(backgroundTasks('❯ \n────\n 1 background task running', false), 1);
  assert.equal(backgroundTasks('2 shells ran\n❯ \n────\n auto mode on', false), 0);
  assert.equal(backgroundTasks('› Ask anything\n 1 background terminal\n running · /ps to view', true), 1);
  assert.equal(backgroundTasks('Working (17m 34s • esc to interrupt) · 6 background ter…\n  └ Tip: shortcuts\n\n\n› Ask anything', true), 6);
  assert.equal(backgroundTasks('  2 background terminals running · /ps to view · /stop to close\n\n› Ask anything', true), 2);
  assert.equal(backgroundTasks('• No background terminals running.\n› Ask anything', true), 0);
});

function history() {
  const events: string[] = [];
  const state: NoticeState = {};
  const observe = (status: string, goal?: string) =>
    agentNotice(state, status, { agent: 'codex', goal: goal && { status: goal } },
      parseCodexJsonlContent(events.join('\n'), 'session', Date.now()));
  const record = (type: string, turn_id: string, trigger = 'user') =>
    events.push(JSON.stringify({ type: 'event_msg', payload: {
      type, turn_id, turn_attribution: { turn_trigger: trigger },
    } }));
  return { observe, record };
}

test('Codex: intermediate done, delayed completion, repeated snapshots and interruption', () => {
  const { record, observe } = history();
  record('task_started', 'first');
  assert.equal(observe('working'), null);
  assert.equal(observe('done'), null);
  assert.equal(observe('working'), null);
  assert.equal(observe('blocked'), 'blocked');
  assert.equal(observe('blocked'), null);
  assert.equal(observe('idle'), null);
  record('task_complete', 'first');
  assert.equal(observe('idle'), 'done');
  assert.equal(observe('working'), null);
  assert.equal(observe('done'), null);
  record('task_started', 'next');
  record('turn_aborted', 'next');
  assert.equal(observe('done'), null);
  record('task_started', 'third');
  record('task_complete', 'third');
  assert.equal(observe('done'), 'done');
});

test('goal iterations stay quiet until the goal and its final turn both finish', () => {
  const { record, observe } = history();
  record('task_started', 'user');
  assert.equal(observe('working', 'active'), null);
  record('task_complete', 'user');
  assert.equal(observe('done', 'active'), null);
  record('task_started', 'loop', 'goal');
  assert.equal(observe('blocked', 'active'), 'blocked');
  record('task_complete', 'loop');
  assert.equal(observe('idle', 'active'), null);
  assert.equal(observe('idle'), null);
  assert.equal(observe('idle', 'complete'), 'done');
  assert.equal(observe('done', 'complete'), null);
});

test('a completed turn already present on startup never generates a new alert', () => {
  const { record, observe } = history();
  record('task_complete', 'old');
  assert.equal(observe('idle'), null);
  assert.equal(observe('done'), null);
});
