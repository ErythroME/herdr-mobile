import { setTimeout as delay } from 'node:timers/promises';
import { focusedCodexText } from './transcript-reader.js';
import type { IHerdrClient } from './types.js';

const openHint = /shift\s*\+\s*(?:←|left)\s+to answer/i;
const submitHint = /enter\s+submit\b.*shift\s*\+\s*(?:→|right)\s+main prompt/i;
const compact = (text: string) => text.replace(/\s+/g, '');
const option = /^\s*([›❯>])?\s*(\d+)\.\s+(.+)$/;

// Ignore the transcript above the active picker, including earlier questions.
function selection(screen: string, title: string, labels: string[]): number | null {
  const lines = screen.replace(/\r/g, '').split('\n');
  let footer = lines.length - 1;
  while (footer >= 0 && !submitHint.test(lines[footer])) footer--;
  if (footer < 0) return null;
  const rows = lines.slice(0, footer);
  let first = rows.length - 1;
  while (first >= 0 && option.exec(rows[first])?.[2] !== '1') first--;
  if (first < 0 || !compact(rows.slice(0, first).join('')).endsWith(compact(title))) return null;

  const choices: string[] = [];
  let cursor = -1;
  for (const line of rows.slice(first)) {
    const match = option.exec(line);
    if (match) {
      if (Number(match[2]) !== choices.length + 1) return null;
      if (match[1]) cursor = choices.length;
      choices.push(match[3]);
    } else if (choices.length) {
      choices[choices.length - 1] += line;
    }
  }
  if (cursor < 0 || !labels.every((label, i) => compact(choices[i] ?? '') === compact(label))) return null;
  return cursor;
}

export async function answerCodexQuestion(
  client: Pick<IHerdrClient, 'readPane' | 'sendKeys'>, paneId: string, title: string, labels: string[], index: number,
): Promise<boolean> {
  const read = () => client.readPane(paneId, { source: 'visible', format: 'text', strip_ansi: true }).then(focusedCodexText);
  const waitFor = async (matches: (screen: string) => boolean) => {
    for (let i = 0; i < 16; i++) {
      await delay(75);
      const screen = await read();
      if (matches(screen)) return screen;
    }
    return null;
  };
  let screen = await read();
  if (openHint.test(screen) && !submitHint.test(screen)) {
    await client.sendKeys(paneId, ['Shift+Left']);
    const opened = await waitFor((text) => submitHint.test(text));
    if (!opened) return false;
    screen = opened;
  }
  const cursor = selection(screen, title, labels);
  if (cursor === null) return false;
  if (cursor !== index) {
    await client.sendKeys(paneId, Array(Math.abs(index - cursor)).fill(index > cursor ? 'Down' : 'Up'));
    if (!await waitFor((text) => selection(text, title, labels) === index)) return false;
  }
  if (selection(await read(), title, labels) !== index) return false;
  await client.sendKeys(paneId, ['Enter']);
  // A successful key RPC alone does not mean the picker accepted the selection.
  return Boolean(await waitFor((text) =>
    !!text.trim() && !submitHint.test(text) && !openHint.test(text) &&
    !/Queued follow-up inputs/i.test(text) && /(?:^|\n)\s*›\s+/m.test(text)
  ));
}
