// Shared by the mobile reader and the server's last check before sending input.
const queue = /^(?:•\s*)?Queued follow-up inputs$/i;
const submit = /^enter\s+submit\b.*shift\s*\+\s*(?:→|right)\s+main prompt\b/i;
const answer = /^shift\s*\+\s*(?:←|left)\s+to answer\b/i;
const cursor = /^[›❯>]\s+\d+\.\s+\S/;

export function codexFollowUp(screen: string) {
  if (!/Queued follow-up inputs|main prompt/i.test(screen)) return null;
  const lines = screen.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let start = lines.length - 1;
  while (start >= 0 && !queue.test(lines[start])) start--;
  // Only the active question belongs to the picker. Everything above the queue is history.
  if (start < 0) return null;
  if (submit.test(lines.at(-1) ?? '')) {
    const body = lines.slice(start + 1, -1);
    if (/^\d+ of \d+$/i.test(body[0])) body.shift();
    if (body.some(line => cursor.test(line))) return { kind: 'choices' as const, lines: body };
    return { kind: 'text' as const, lines: body.filter(line => !/^Type your answer$/i.test(line)) };
  }
  const tail = lines.slice(start + 1);
  const hint = tail.findIndex(line => answer.test(line));
  if (hint < 0) return null;
  return {
    kind: 'main' as const,
    empty: /^›\s+Ask Codex to do anything$/i.test(tail[hint + 1] ?? '') &&
      tail.slice(hint + 2).every(line => /^(?:← for agents|.*\s·\s.*\s·\s)/i.test(line)),
  };
}
