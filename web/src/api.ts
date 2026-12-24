import type {
  AgentsResponse,
  ChatTranscript,
  CheckImagesResponse,
  CommandsResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  FoldersResponse,
  HealthResponse,
  MachinesResponse,
  PushConfigResponse,
  PushPreferences,
  PushSubscriptionPayload,
  SnapshotResponse,
  TunnelStatus,
  UploadImageResponse,
} from './types';

interface ReaderSource {
  paneId: string;
  sessionId: string;
  messageId: string;
  href: string;
}

interface TeachingItem {
  id: string;
  revision: number;
  today: boolean;
}

interface QuestionText {
  topic: string;
  situation: string;
  question: string;
  options: string[];
}

export type TeachingQuestion = TeachingItem & (
  | ({ state: 'open' } & QuestionText)
  | ({ state: 'answered'; at: number; prediction: string; choice: string | null; reason: string | null } & QuestionText)
  | { state: 'inactive'; at: number }
  | { state: 'skipped' | 'withdrawn' }
);

export interface TeachingSubmission {
  id: string;
  revision: number;
  action: 'answer' | 'skip' | 'withdraw';
  option: number | null;
  reason: string;
  seconds: number;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

type UnauthorizedHandler = () => void;
let onUnauthorized: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null) {
  onUnauthorized = handler;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  const contentType = res.headers.get('content-type') ?? '';
  const data = contentType.includes('application/json')
    ? await res.json().catch(() => ({}))
    : await res.text().catch(() => '');

  if (!res.ok) {
    const serverMessage =
      typeof data === 'object' && data && 'error' in data && typeof data.error === 'string' && data.error
        ? data.error
        : typeof data === 'object' && data && 'message' in data && typeof data.message === 'string' && data.message
          ? data.message
          : null;

    if (res.status === 401) {
      if (!path.startsWith('/api/auth/login')) {
        onUnauthorized?.();
      }
      throw new ApiError(serverMessage ?? 'Authentication required', 401);
    }

    throw new ApiError(serverMessage ?? `Request failed (${res.status})`, res.status);
  }

  return data as T;
}

export function getWsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}

function withMachine(path: string, machine?: string): string {
  if (!machine) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}machine=${encodeURIComponent(machine)}`;
}

export const api = {
  copilotUsage: () => request<{
    usedUsd: number;
    limitUsd: number | null;
    resetAt: number;
    updatedAt: number;
  } | null>('/api/copilot/usage'),
  health: () => request<HealthResponse>('/api/health'),
  getMachines: () => request<MachinesResponse>('/api/machines'),
  snapshot: (machine?: string) => request<SnapshotResponse>(withMachine('/api/snapshot', machine)),
  getSnapshot: (machine?: string, signal?: AbortSignal) =>
    request<SnapshotResponse>(withMachine('/api/snapshot', machine), { signal, cache: 'no-store' }),
  getTunnel: () => request<TunnelStatus>('/api/tunnel'),
  startTunnel: (anonymous = false) =>
    request<TunnelStatus>('/api/tunnel/start', {
      method: 'POST',
      body: JSON.stringify({ anonymous }),
    }),
  stopTunnel: () =>
    request<TunnelStatus>('/api/tunnel/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /** `onlyWhenReady`: only to an agent that is neither busy nor waiting for an answer (else 409). */
  sendPrompt: (paneId: string, text: string, useAgentPrompt?: boolean, machine?: string, onlyWhenReady?: boolean, expectedAgent?: string, sideChatId?: string) =>
    request<{ ok: boolean; method?: string }>(
      withMachine(`/api/pane/${encodeURIComponent(paneId)}/prompt`, machine),
      {
        method: 'POST',
        body: JSON.stringify({ text, useAgentPrompt, expectedAgent, sideChatId, ...(onlyWhenReady ? { onlyWhenReady: true } : {}) }),
      }
    ),
  switchCodexChat: (paneId: string, sessionId: string, target: 'main' | 'side' | 'close') =>
    request<{ ok: boolean }>('/api/pane/' + encodeURIComponent(paneId) + '/side-chat?machine=local', {
      method: 'POST',
      body: JSON.stringify({ sessionId, target }),
    }),
  answerCodexQuestion: (paneId: string, machine: string, title: string, labels: string[], index: number) =>
    request<{ ok: boolean }>(withMachine(`/api/pane/${encodeURIComponent(paneId)}/answer`, machine), {
      method: 'POST',
      body: JSON.stringify({ title, labels, index }),
    }),
  sendKeys: (paneId: string, keys: string[], machine?: string) =>
    request<{ ok: boolean }>(withMachine(`/api/pane/${encodeURIComponent(paneId)}/keys`, machine), {
      method: 'POST',
      body: JSON.stringify({ keys }),
    }),
  sendText: (paneId: string, text: string, machine?: string) =>
    request<{ ok: boolean }>(withMachine(`/api/pane/${encodeURIComponent(paneId)}/text`, machine), {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
  focusPane: (paneId: string, machine?: string) =>
    request<{ ok: boolean }>(
      withMachine(`/api/pane/${encodeURIComponent(paneId)}/focus`, machine),
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    ),
  /** The pane's visible screen as plain text: the same read the live view is built from. */
  readPaneVisibleText: (paneId: string, machine?: string) =>
    request<{ text: string }>(
      withMachine(
        `/api/pane/${encodeURIComponent(paneId)}/read?source=visible&format=text&strip_ansi=true`,
        machine
      )
    ),
  readTeachingFrame: (paneId: string, signal: AbortSignal) =>
    request<{ text: string }>(
      withMachine('/api/pane/' + encodeURIComponent(paneId) + '/read?source=recent_unwrapped&format=text&strip_ansi=true&lines=100', 'local'),
      { signal },
    ),
  workMap: <T>(signal: AbortSignal, change?: Record<string, unknown>) =>
    request<T>('/api/work-map', {
      signal, headers: { 'Content-Type': 'application/json', 'X-Herdr-Work-Map': '1' },
      method: change ? 'POST' : 'GET', body: change ? JSON.stringify(change) : undefined,
    }),
  readReport: (
    { paneId, sessionId, messageId, href }: ReaderSource,
    signal: AbortSignal,
  ) => request<{ markdown: string }>('/api/pane/' + encodeURIComponent(paneId) + '/report', {
    method: 'POST', body: JSON.stringify({ sessionId, messageId, href }), signal,
  }),
  teaching: (
    { paneId, sessionId, messageId, href }: ReaderSource,
    signal: AbortSignal,
    submission?: TeachingSubmission,
  ) => request<{ questions: TeachingQuestion[] }>('/api/pane/' + encodeURIComponent(paneId) + '/teaching', {
    method: 'POST', body: JSON.stringify({ sessionId, messageId, href, submission }), signal,
  }),
  getPaneMessages: (paneId: string, machine?: string, init?: RequestInit) =>
    request<{ chat: ChatTranscript | null }>(
      withMachine(`/api/pane/${encodeURIComponent(paneId)}/messages`, machine),
      init
    ),
  splitPane: (
    paneId: string,
    opts?: { direction?: 'right' | 'down'; cwd?: string; focus?: boolean },
    machine?: string
  ) =>
    request<{ ok: boolean; paneId?: string }>(
      withMachine(`/api/pane/${encodeURIComponent(paneId)}/split`, machine),
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {}),
      }
    ),
  closePane: (paneId: string, machine?: string) =>
    request<{ ok: boolean }>(
      withMachine(`/api/pane/${encodeURIComponent(paneId)}/close`, machine),
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    ),
  setPaneArchived: (paneId: string, archived: boolean, machine?: string, opId?: string) =>
    request<{ ok: boolean; machineId: string; archivedPaneIds: string[] }>(
      `/api/panes/${encodeURIComponent(paneId)}/archive`,
      {
        method: 'POST',
        body: JSON.stringify({ machine, archived, opId }),
      }
    ),
  renamePane: (paneId: string, label: string, tabId?: string, machine?: string) =>
    request<{ ok: boolean; label: string }>(
      `/api/panes/${encodeURIComponent(paneId)}/rename`,
      {
        method: 'POST',
        body: JSON.stringify({ machine, label, tabId }),
      }
    ),
  createTab: (opts?: {
    workspaceId?: string;
    cwd?: string;
    label?: string;
    focus?: boolean;
    machine?: string;
  }) =>
    request<{ ok: boolean; tabId?: string; paneId?: string }>('/api/tab/create', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),
  createWorkspace: (opts?: { cwd?: string; label?: string; focus?: boolean; machine?: string }) =>
    request<{ ok: boolean; workspaceId?: string; tabId?: string; paneId?: string }>(
      '/api/workspace/create',
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {}),
      }
    ),
  startAgent: (opts: {
    paneId: string;
    kind: string;
    name?: string;
    args?: string[];
    machine?: string;
  }) =>
    request<{ ok: boolean }>('/api/agent/start', {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  getFolders: (machine?: string) => request<FoldersResponse>(withMachine('/api/folders', machine)),
  getAgents: (machine?: string) => request<AgentsResponse>(withMachine('/api/agents', machine)),
  getCommands: (agent: string, cwd?: string, machine?: string) => {
    const params = new URLSearchParams();
    if (agent) params.set('agent', agent);
    if (cwd) params.set('cwd', cwd);
    if (machine) params.set('machine', machine);
    const qs = params.toString();
    return request<CommandsResponse>(qs ? `/api/commands?${qs}` : '/api/commands');
  },
  createSession: (opts: CreateSessionRequest) =>
    request<CreateSessionResponse>('/api/session/create', {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  checkImages: (candidates: string[], cwd?: string) =>
    request<CheckImagesResponse>('/api/images/check', {
      method: 'POST',
      body: JSON.stringify({ candidates, cwd }),
    }),
  uploadImage: (name: string, dataUrl: string) =>
    request<UploadImageResponse>('/api/upload', {
      method: 'POST',
      body: JSON.stringify({ name, dataUrl }),
    }),
  login: (token: string) =>
    request<{ ok: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  getPushConfig: () => request<PushConfigResponse>('/api/push/config'),
  subscribePush: (subscription: PushSubscriptionPayload, prefs?: Partial<PushPreferences>) =>
    request<{ ok: true; prefs: PushPreferences }>('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription, prefs }),
    }),
  updatePushPreferences: (endpoint: string, prefs: Partial<PushPreferences>) =>
    request<{ ok: true; prefs: PushPreferences }>('/api/push/preferences', {
      method: 'POST',
      body: JSON.stringify({ endpoint, prefs }),
    }),
  unsubscribePush: (endpoint: string) =>
    request<{ ok: true }>('/api/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    }),
  sendTestPush: (endpoint: string) =>
    request<{ ok: true }>('/api/push/test', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    }),
};
