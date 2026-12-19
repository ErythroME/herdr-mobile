import assert from 'node:assert/strict';
import test from 'node:test';
import { answerCodexQuestion } from './codex-question.js';

const picker = (cursor: number) => [
  '• Queued follow-up inputs', 'Plan?',
  ...['First', 'Second', 'Other'].map((label, i) => (cursor === i ? '› ' : '  ') + (i + 1) + '. ' + label),
  'enter submit   ctrl+] skip   shift+→ main prompt',
].join('\n');

test('never submits a draft or a different question', async () => {
  for (const screen of ['› Draft', picker(0).replace('Plan?', 'Other?'), picker(0).replace('Second', 'New')]) {
    assert.equal(await answerCodexQuestion({
      readPane: async () => screen,
      sendKeys: async () => assert.fail('unexpected key'),
    }, 'p', 'Plan?', ['First', 'Second'], 0), false);
  }
});

test('moves from free text but does not confirm when the picker stays open', async () => {
  let screen = picker(2);
  const sent: string[] = [];
  assert.equal(await answerCodexQuestion({
    readPane: async () => screen,
    sendKeys: async (_, keys) => {
      sent.push(...keys);
      screen = picker(0);
    },
  }, 'p', 'Plan?', ['First', 'Second'], 0), false);
  assert.deepEqual(sent, ['Up', 'Up', 'Enter']);
});
