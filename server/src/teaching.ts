import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ChatTranscript } from './transcript-reader.js';

export type TeachingProvider = (submission?: unknown) => Promise<{ questions: unknown[] }>;

// Only the explicit teaching link in the current assistant message opens the form.
export function hasTeachingLink(chat: ChatTranscript | null, body: Record<string, unknown>) {
  if (chat?.source !== 'codex' || chat.sessionId !== body.sessionId ||
      typeof body.messageId !== 'string' || typeof body.href !== 'string') return false;
  const message = chat.messages.find(m => m.role === 'assistant' && m.id === body.messageId);
  const links = message?.text.match(/(?<![\w/:])http:\/\/127\.0\.0\.1:8789\/review#teaching(?=$|[\s)>\]}"'。，、])/gu);
  return links?.includes(body.href) === true;
}

export function validSubmission(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  if (Object.keys(data).length !== 6 || typeof data.id !== 'string' || !/^[0-9a-f]{24}$/.test(data.id) ||
      !Number.isSafeInteger(data.revision) || Number(data.revision) < 0 ||
      !Number.isInteger(data.seconds) || Number(data.seconds) < 0 || Number(data.seconds) > 300 ||
      typeof data.reason !== 'string' || [...data.reason].length > 500 ||
      !(data.option === null || [0, 1, 2].includes(data.option as number))) return false;
  if (data.action === 'answer') return data.option !== null || Boolean(data.reason.trim());
  return (data.action === 'skip' || data.action === 'withdraw') && data.option === null && !data.reason;
}

export class TeachingConflict extends Error {}

// Use the local installation, not a command supplied by a pane, URL or form.
// The argument list is constant; free-form answers go only through stdin.
export const localTeaching: TeachingProvider = async submission => {
  const windows = process.platform === 'win32';
  const command = windows ? 'workagent.cmd' : 'workagent';
  const dir = (process.env.PATH ?? '').split(path.delimiter).find(folder =>
    path.isAbsolute(folder) && existsSync(path.join(folder, command)));
  if (!dir) throw new Error('Teaching provider unavailable');
  const exe = windows ? process.env.ComSpec || 'cmd.exe' : path.join(dir, command);
  const args = windows ? ['/d', '/q', '/c', '.\\workagent.cmd', 'view', '--mobile-feedback'] : ['view', '--mobile-feedback'];
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, {
      cwd: dir, windowsHide: true, timeout: 10000, maxBuffer: 256 * 1024, encoding: 'utf8',
    }, (err, stdout) => {
      if (err) return reject(err.code === 3 ? new TeachingConflict() : err);
      try {
        const data = JSON.parse(stdout);
        if (!Array.isArray(data?.questions)) throw new Error('Invalid teaching response');
        resolve({ questions: data.questions });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify({ submission }));
  });
};
