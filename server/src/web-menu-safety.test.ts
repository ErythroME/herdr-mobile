// Table tests for the web app's pure menu-safety rules. The web package has no unit-test runner,
// so they run here; test files are not part of the server build.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isQuestionAnsweredByPrompt, isRiskyOptionLabel, menuDigestLine } from '../../web/src/utils/menuSafety.js';

describe('menu safety: risky options and volatile text', () => {
  it('asks for a second tap on standing grants and destructive choices', () => {
    const risky = [
      "2. Yes, and don't ask again for npm commands in /repo",
      "Yes, and don't ask again for this command (a)",
      'Yes, allow always',
      'Allow always',
      'Allow for session (s)',
      'Yes, allow all edits during this session (shift+tab)',
      'Yes, and approve git for the rest of the running session',
      'Add Shell(git) to allowlist',
      'Auto-run everything',
      'Always allow',
      'Force push to origin',
      'Delete the branch',
    ];
    for (const label of risky) assert.equal(isRiskyOptionLabel(label), true, label);
  });

  it('lets one tap choose ordinary answers', () => {
    const plain = [
      '1. Yes',
      '2. No',
      'Yes, proceed (y)',
      'No, and tell Codex what to do differently (esc)',
      'Allow once',
      'gpt-5-codex (current)',
      'Resume a previous session',
      'Wait for feedback first (Recommended)',
    ];
    for (const label of plain) assert.equal(isRiskyOptionLabel(label), false, label);
  });

  it('masks only status lines that tick on their own, never a command line', () => {
    const same = (a: string, b: string) => assert.equal(menuDigestLine(a), menuDigestLine(b), `${a} ~ ${b}`);
    const differ = (a: string, b: string) => assert.notEqual(menuDigestLine(a), menuDigestLine(b), `${a} vs ${b}`);
    same('Working (12s • esc to interrupt)', 'Working (13s • esc to interrupt)');
    same('Thinking… 1m 05s · ↓ 1.2k tokens', 'Thinking… 2m 41s · ↓ 3.4k tokens');
    same('context 81% left', 'context 79% left');
    same('⠋ Loading model', '⠙ Loading model');
    differ('rm -rf /srv/releases/1', 'rm -rf /srv/releases/2');
    differ('git push origin release-41', 'git push origin release-42');
    differ('kill 24332', 'kill 24333');
    differ('$ curl http://10.0.0.5:22/health', '$ curl http://10.0.0.5:23/health');
    differ('docker run -m 512m app', 'docker run -m 1024m app');
    differ('sleep 5s && deploy', 'sleep 50s && deploy');
    differ('running-migrations.sh --step 5m', 'running-migrations.sh --step 50m');
  });

  it('sends a tapped question option as a prompt only where a new message is the answer', () => {
    for (const name of ['send_user_message', ' Send_User_Message ']) {
      assert.equal(isQuestionAnsweredByPrompt(name), true, name);
    }
    // These wait in the agent's own picker: a prompt would be typed into it, or arrive after the answer.
    for (const name of ['AskUserQuestion', 'question', 'request_user_input', 'request_user_input_async', 'ask_user']) {
      assert.equal(isQuestionAnsweredByPrompt(name), false, name);
    }
  });
});
