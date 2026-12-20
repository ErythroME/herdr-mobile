import type { ChatTranscript } from './transcript-reader.js';

// The long-answer reader serves [rendered HTML, original Markdown] at
// /<random path>/<answer number>. Only return the Markdown to the phone.
const readerLink = /^http:\/\/127\.0\.0\.1:(\d{4,5})\/([A-Za-z0-9_-]{32})\/#([1-9]\d{0,7})$/;
const maxResponseBytes = 32 * 1024 * 1024;

export async function readLocalReport(chat: ChatTranscript | null, request: Record<string, unknown>) {
  if (chat?.source !== 'codex' || chat.sessionId !== request.sessionId) return null;
  const message = chat.messages.find(m => m.role === 'assistant' && m.id === request.messageId);
  const href = request.href;
  if (!message || typeof href !== 'string' || href.length > 96) return null;
  const match = readerLink.exec(href);
  if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535) return null;
  // Match the full link, so a reference to #12 does not authorize #1.
  const links = message.text.match(/http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{32}\/#\d+(?![\w/?#-])/g);
  if (!links?.includes(href)) return null;

  const [, port, prefix, number] = match;
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/' + prefix + '/' + number, {
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' },
    });
    const bytes = Number(response.headers.get('content-length'));
    if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '') ||
        !bytes || bytes > maxResponseBytes || response.headers.has('content-encoding')) {
      await response.body?.cancel();
      return null;
    }
    const data: unknown = await response.json();
    return Array.isArray(data) && data.length === 2 && typeof data[0] === 'string' &&
      typeof data[1] === 'string' && data[1].trim() ? data[1] as string : null;
  } catch {
    return null;
  }
}
