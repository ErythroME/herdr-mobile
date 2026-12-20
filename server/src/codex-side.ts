import { setTimeout as delay } from 'node:timers/promises';
import { isCodexSideScreen } from './transcript-reader.js';
import type { IHerdrClient } from './types.js';

const leader = /ctrl\s*\+\s*x\s*·\s*(Sidebar|Conversation)\b/i;
const sideHint = /ctrl\s*\+\s*\/\s+for side\b/i;

export async function switchCodexChat(
  client: Pick<IHerdrClient, 'readPane' | 'sendKeys'>,
  paneId: string,
  target: 'main' | 'side' | 'close',
  original: string,
): Promise<boolean> {
  const read = () => client.readPane(paneId, { source: 'visible', format: 'text', strip_ansi: true });
  const opening = target === 'side';
  const matchesSource = (text: string) => !leader.test(text) &&
    (opening ? sideHint.test(text) && !isCodexSideScreen(text) : isCodexSideScreen(text));
  if (!matchesSource(original) || !matchesSource(await read())) return false;

  // These are Codex's leader shortcuts. Never type the second key into a normal prompt.
  await client.sendKeys(paneId, ['Ctrl+x']);
  const menu = (text: string) => leader.exec(text)?.[1]?.toLowerCase() === (opening ? 'conversation' : 'sidebar');
  for (let i = 0; i < 20; i++) {
    await delay(75);
    if (!menu(await read())) continue;
    if (!menu(await read())) return false;
    await client.sendKeys(paneId, [opening ? 's' : target === 'main' ? 'c' : 'w']);
    for (let j = 0; j < 24; j++) {
      await delay(75);
      const screen = await read();
      if (leader.test(screen) || !screen.trim()) continue;
      if (opening ? isCodexSideScreen(screen) :
          !isCodexSideScreen(screen) && (sideHint.test(screen) || /·\s*Main\b|› Ask Codex to do anything/i.test(screen))) {
        return true;
      }
    }
    return false;
  }
  return false;
}
