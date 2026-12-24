export type WorkMapProvider = (submission?: Record<string, unknown>) => Promise<unknown>;

export class WorkMapConflict extends Error {}

const actions = new Set(['add', 'review', 'correct', 'decide', 'idea', 'undo']);
const keys = new Set(['id', 'version', 'action', 'note', 'title', 'group', 'acceptance', 'priority',
  'paused', 'until', 'link', 'unlink', 'kind', 'target_version']);

export function validWorkChange(data: Record<string, unknown>) {
  return typeof data.action === 'string' && actions.has(data.action) &&
    Object.keys(data).every(key => keys.has(key)) &&
    (data.action === 'add' ? typeof data.title === 'string' :
      typeof data.id === 'string' && typeof data.version === 'string');
}

// Only the local viewer can validate a work revision or change its assignment.
// No pane text, URL, headers or HTML are accepted from the client.
export const localWorkMap: WorkMapProvider = async submission => {
  const origin = 'http://127.0.0.1:8789';
  const response = await fetch(origin + (submission ? '/map' : '/map/data'), {
    redirect: 'error', signal: AbortSignal.timeout(8000),
    method: submission ? 'POST' : 'GET',
    headers: { Accept: 'application/json', 'Accept-Encoding': 'identity',
      'Content-Type': 'application/json', Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
    body: submission ? JSON.stringify(submission) : undefined,
  });
  if (response.status === 409) throw new WorkMapConflict();
  const size = Number(response.headers.get('content-length'));
  if (response.status !== 200 || !(size > 0 && size <= 8 * 1024 * 1024) ||
      response.headers.has('content-encoding') ||
      !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error('Work map unavailable');
  }
  const result = await response.json();
  if (submission ? typeof result?.message !== 'string' :
    !Array.isArray(result?.groups) || !Array.isArray(result?.check)) throw new Error('Invalid work map');
  return result;
};
