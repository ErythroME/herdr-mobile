import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import zlib from 'node:zlib';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { discoverMachineAgents, isSafeAgentKind } from './agent-catalog.js';
import { ArchiveManager } from './archive-manager.js';
import { agentNotice, backgroundTasks, type NoticeState } from './agent-notice.js';
import { readLocalReport } from './local-report.js';
import { localWorkMap, validWorkChange, WorkMapConflict, type WorkMapProvider } from './work-map.js';
import { hasTeachingLink, localTeaching, TeachingConflict, validSubmission, type TeachingProvider } from './teaching.js';
import { createUsageReader } from './copilot-usage.js';
import { switchCodexChat } from './codex-side.js';
import { answerCodexQuestion, focusCodexPrompt } from './codex-question.js';
import { codexFollowUp } from './codex-follow-up.js';
import { AuthManager } from './auth.js';
import { discoverAgentCommands } from './command-catalog.js';
import { HerdrClient, HerdrRpcError, formatHerdrConnectionError } from './herdr-client.js';
import {
  ImageUploadError,
  MAX_SERVE_IMAGE_BYTES,
  checkExistingImages,
  extractInlineTerminalImages,
  getImageMimeType,
  resolveImagePath,
  saveUploadedImage,
  type InlineTerminalImage,
} from './image-utils.js';
import {
  MachineManager,
  type MachineConfig,
  type MachineEntry,
} from './machine-manager.js';
import {
  createHerdrPaneStreamFactory,
  describePaneStreamEnd,
  type PaneStreamFactory,
  type PaneStreamHandle,
} from './pane-stream.js';
import { PtyManager } from './pty-manager.js';
import { createRequestGuard, parseHostList, parsePortList } from './request-guard.js';
import { automaticWorkspaceId } from './session-workspace.js';
import {
  PushError,
  PushManager,
  type PushPreferences,
  type PushSubscriptionInput,
} from './push-manager.js';
import {
  attachCodexGoals,
  isCodexSessionPickerScreen,
  isCodexSideScreen,
  focusedCodexText,
  readCodexSideChat,
  isFreshCodexScreen,
  isFreshOpenCodeScreen,
  isFreshPiScreen,
  isPiAgentName,
  normalizeFsPath,
  readCodexTranscript,
  readPaneTranscript,
  readRemotePaneTranscript,
  readerChat,
  type ChatTranscript,
  type TranscriptReaderOptions,
} from './transcript-reader.js';
import { TunnelManager, stripAnsi } from './tunnel-manager.js';
import type {
  FolderEntry,
  HerdrPane,
  HerdrSnapshot,
  IHerdrClient,
  MachineSummary,
  PaneReadFormat,
  PaneReadSource,
  TunnelStatus,
} from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

const COMPRESSIBLE_STATIC_EXTS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.html',
  '.svg',
  '.json',
  '.txt',
  '.map',
]);

const JSON_COMPRESS_MIN_BYTES = 1024;

type HttpContentEncoding = 'br' | 'gzip' | null;

const resAcceptEncoding = new WeakMap<ServerResponse, HttpContentEncoding>();

function selectHttpEncoding(req: IncomingMessage): HttpContentEncoding {
  const raw = req.headers['accept-encoding'];
  const header = (Array.isArray(raw) ? raw.join(',') : raw ?? '').toLowerCase();
  if (!header) return null;
  const accepts = (enc: string): boolean => {
    const re = new RegExp(`(?:^|[,\\s])${enc}(?:\\s*;\\s*q\\s*=\\s*([0-9.]+))?(?:\\s*,|\\s*$)`);
    const match = re.exec(header);
    if (!match) return false;
    if (match[1] !== undefined) {
      const q = Number(match[1]);
      if (!Number.isNaN(q) && q <= 0) return false;
    }
    return true;
  };
  if (accepts('br')) return 'br';
  if (accepts('gzip')) return 'gzip';
  return null;
}

const VALID_READ_SOURCES = new Set<PaneReadSource>([
  'visible',
  'recent',
  'recent_unwrapped',
  'detection',
]);
const VALID_READ_FORMATS = new Set<PaneReadFormat>(['text', 'ansi']);

export interface AppServerOptions {
  host?: string;
  port?: number;
  dailyPort?: number;
  token?: string;
  /** Extra host names browsers may use to reach this server, e.g. a reverse proxy's. */
  allowedHosts?: string[];
  socketPath?: string;
  session?: string;
  tunnelId?: string;
  herdrClient?: IHerdrClient;
  machineManager?: MachineManager;
  discoverMachines?: boolean;
  machines?: MachineConfig[];
  ptyManager?: PtyManager;
  /** Opens one session's own terminal for TUI on a session (tests pass a fake). */
  paneStreamFactory?: PaneStreamFactory;
  /** A session view with no sign of life from the phone for this long is closed. */
  paneIdleTimeoutMs?: number;
  tunnelManager?: TunnelManager;
  pushManager?: PushManager;
  pushConfigPath?: string;
  archiveManager?: ArchiveManager;
  archiveConfigPath?: string;
  staticDir?: string;
  teachingProvider?: TeachingProvider;
  workMapProvider?: WorkMapProvider;
  autoConnectHerdr?: boolean;
  pollFastMs?: number;
  pollIdleMs?: number;
  previewRefreshMs?: number;
  transcriptReaderOptions?: TranscriptReaderOptions;
  readCopilotUsage?: ReturnType<typeof createUsageReader>;
  agentStartDelayMs?: number;
}

export interface AppServerInstance {
  server: http.Server;
  wssHerdr: WebSocketServer;
  wssPty: WebSocketServer;
  herdrClient: IHerdrClient;
  machineManager: MachineManager;
  ptyManager: PtyManager;
  tunnelManager: TunnelManager;
  pushManager: PushManager;
  archiveManager: ArchiveManager;
  authManager: AuthManager;
  start(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
  getPort(): number;
}

class UnknownMachineError extends Error {
  constructor(machineId: string) {
    super(`Unknown machine: ${machineId}`);
    this.name = 'UnknownMachineError';
  }
}

/** A prompt that may only go to a ready agent was not sent: the agent is busy or waits for an answer. */
class AgentNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentNotReadyError';
  }
}

interface MachineRuntimeState {
  footerPanes: Map<string, HerdrPane>;
  cachedSnapshot: HerdrSnapshot | null;
  cachedPreviews: Record<string, string>;
  paneActivity: Record<string, number>;
  lastPreviewRefreshAt: number;
  previewRefreshPromise: Promise<Record<string, string>> | null;
  snapshotDebounceTimer: NodeJS.Timeout | null;
  /** Last chat resolved per live Codex pane, kept while a /resume or /fork picker hides it. */
  codexPaneChats: Map<string, { identity: string; chat: ChatTranscript }>;
}

interface PanePollState {
  machineId: string;
  paneId: string;
  subscribers: Set<WebSocket>;
  ansiLines: number;
  cleanLines: number;
  lastAnsi: string;
  lastClean: string;
  lastInlineImages: InlineTerminalImage[];
  lastChat: ChatTranscript | null;
  revision: number;
  lastTs: number;
  unchangedCount: number;
  timer: NodeJS.Timeout | null;
  polling: boolean;
  nudgeRequested: boolean;
  disposed: boolean;
}

interface HerdrClientSocketMeta {
  machineId: string;
  subscribedPaneId: string | null;
  lines?: number;
  selectSeq: number;
  visible?: boolean;
  chatDelta?: boolean;
  pushEndpoint: string | null;
}

function panePollerKey(machineId: string, paneId: string): string {
  return `${machineId}\0${paneId}`;
}

function extractRequestedMachineId(url: URL, body?: Record<string, unknown>): string {
  const fromQuery = url.searchParams.get('machine')?.trim();
  if (fromQuery) return fromQuery;
  const fromBody = typeof body?.machine === 'string' ? body.machine.trim() : '';
  if (fromBody) return fromBody;
  return 'local';
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body) ?? 'null', 'utf8');
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  if (payload.byteLength >= JSON_COMPRESS_MIN_BYTES) {
    const encoding = resAcceptEncoding.get(res) ?? null;
    if (encoding === 'br') {
      const compressed = zlib.brotliCompressSync(payload, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
      });
      res.setHeader('Content-Encoding', 'br');
      res.setHeader('Vary', 'Accept-Encoding');
      res.end(compressed);
      return;
    }
    if (encoding === 'gzip') {
      const compressed = zlib.gzipSync(payload, { level: 6 });
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.end(compressed);
      return;
    }
  }
  res.end(payload);
}

const DAILY_PREFIX = '/apps/daily/';

async function proxyDaily(req: IncomingMessage, res: ServerResponse, url: URL, port: number): Promise<void> {
  // The checklist requires Content-Length, even if the tunnel sent a chunked body.
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 1024 * 1024) {
        req.resume();
        sendJson(res, 413, { error: 'Request body too large' });
        return;
      }
      chunks.push(chunk);
    }
  } catch {
    res.destroy();
    return;
  }

  // Keep bridge credentials here. Let Node generate Host for the fixed loopback destination.
  if (url.searchParams.has('token')) url.searchParams.delete('token');
  const headers: http.OutgoingHttpHeaders = { 'content-length': size };
  if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
  const upstream = http.request({
    hostname: '127.0.0.1',
    port,
    method: req.method,
    path: url.pathname.slice(DAILY_PREFIX.length - 1) + url.search,
    headers,
  }, (response) => {
    res.statusCode = response.statusCode ?? 502;
    for (const name of ['content-type', 'content-length', 'content-encoding', 'cache-control', 'content-security-policy']) {
      const value = response.headers[name];
      if (value !== undefined) res.setHeader(name, value);
    }
    response.on('error', () => res.destroy());
    response.pipe(res);
  });
  upstream.setTimeout(30_000, () => upstream.destroy());
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else sendJson(res, 502, { error: 'Daily checklist unavailable' });
  });
  res.on('close', () => upstream.destroy());
  upstream.end(Buffer.concat(chunks, size));
}

function sendWsJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          reject(new Error('Expected JSON object body'));
        }
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const PREVIEW_DIVIDER_RE =
  /^[\s─━│┃┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬╭╮╰╯▀▄█▌▐░▒▓▖▗▘▙▚▛▜▝▞▟▔▕\-_=~.*•·|/\\+`'"^]+$/;

const PREVIEW_CHROME_RE =
  /^(?:[▸►>]+\s*)?(?:bypass permissions|accept edits|plan mode|shift\+tab to cycle|\[OMC#|ctx:\[|branch:|esc to interrupt|[❯›>]\s*$|\|\s*$)/i;

const PREVIEW_BANNER_NOISE_RE =
  /update available|update successful|new version\s+\S+\s+is available|new version will be used|see full release notes|^changelog:\s*https?:\/\/|openai codex \(v|\bcopilot v|\bgemini cli\s+v?\d|^pi\s+v?\d+\.\d+|\bauthenticated with\b|attempting to automatically update|installed with npm|type your message|ask anything[….]+|tab agents\s+ctrl\+p|^[●•]\s*tip\s+run\s+\/connect\b|^build\s*·\s*.*\bopencode\b|escape interrupt\s*·|press ctrl\+o to show full startup help|pi can explain its own features|^(?:fd|ripgrep)\s+not found\.\s*downloading|^failed to download (?:fd|ripgrep):|^(?:\$[\d.]+\s*\([^)]*\)\s*)?\d+(?:\.\d+)?%\/\d+[kKmM]?\s*\([^)]*\)|^~\s+\d+\.\d+\.\d+$|^\[(?:context|skills|skill conflicts)\]$|\bcollision:$|workspace\s*\(\/directory\)|\bno sandbox\b|getting started|use the tabs above|current\s+sessions\s+issues|detected azure devops|failed to load|administrator-managed setting|welcome back|tips for getting started|\/help for more information|create gemini\.md|ask coding questions|be specific for the best results|\b\d+\s+skills?\b|\/model\s+[—–-]|\/model to change|\/experimental|check for mistakes|shift\+tab|ctx:\[|·\s*\d+%\s+left\b|\?\s+for shortcuts\b|^run powershell\b|^directory:\s+\S|^(?:\([^)]+\)\s*)?ps\s+[^>]*>\s*(?:&\s+\S|(?:claude|codex|copilot|gemini|opencode|cursor|kimi|qwen|grok|devin|cline|droid|amp|kiro|pi|kilo|hermes|qodercli|letta)\b)|^windows powershell\b|^powershell\s+7\b|^loading personal and system profiles\b/i;

const TRAILING_PREVIEW_CITATION_RE = /\s*[”’」』】【\]]{2,}$/;

function extractPreviewLine(text: string): string {
  const cleaned = stripAnsi(text).replace(/\r/g, '');
  const lines = cleaned.split('\n');

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/[│┃║]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(TRAILING_PREVIEW_CITATION_RE, '')
      .trim();
    if (!line) continue;
    // Skip lines made exclusively of box-drawing/block/punctuation dividers
    if (PREVIEW_DIVIDER_RE.test(line)) {
      continue;
    }
    // Skip Claude/Codex/Copilot/Gemini/OMC footer chrome and CLI startup banner noise
    if (PREVIEW_CHROME_RE.test(line) || PREVIEW_BANNER_NOISE_RE.test(line)) {
      continue;
    }
    return line.length > 140
      ? line.slice(0, 139).replace(TRAILING_PREVIEW_CITATION_RE, '').trimEnd() + '…'
      : line;
  }

  return '';
}

function paneAgentName(pane: HerdrPane): string {
  return (
    (typeof pane.agent_session?.agent === 'string' && pane.agent_session.agent) ||
    (typeof pane.agent === 'string' && pane.agent) ||
    (typeof pane.display_agent === 'string' && pane.display_agent) ||
    ''
  )
    .trim()
    .toLowerCase();
}

function codexPaneAgentName(pane: HerdrPane): string | null {
  const agentName = paneAgentName(pane);
  return agentName.includes('codex') ? agentName : null;
}

// Anything that changes when the pane hosts a different terminal/agent/session invalidates
// a remembered Codex chat.
function codexPaneIdentity(pane: HerdrPane, agentName: string): string {
  return JSON.stringify([
    agentName,
    pane.pid ?? null,
    typeof pane.terminal_id === 'string' || typeof pane.terminal_id === 'number'
      ? pane.terminal_id
      : null,
    pane.cwd ?? '',
    typeof pane.agent_session?.value === 'string' ? pane.agent_session.value : '',
  ]);
}

/**
 * Terminal fallback preview; Codex picker rows (other sessions) and a new session's start screen
 * (Codex, OpenCode, Pi: logo, tips, key hints) never are.
 */
function fallbackPreviewLine(pane: HerdrPane | undefined, text: string): string {
  if (
    pane &&
    codexPaneAgentName(pane) &&
    (isCodexSessionPickerScreen(text) || isFreshCodexScreen(text))
  ) {
    return '';
  }
  const agentName = pane ? paneAgentName(pane) : '';
  if (agentName.includes('claude') && /Claude Code v\d/i.test(text) && /^\s*❯\s*$/m.test(text)) return '';
  if (agentName.includes('opencode') && isFreshOpenCodeScreen(text)) return '';
  if (isPiAgentName(agentName) && isFreshPiScreen(text)) return '';
  return extractPreviewLine(text);
}

function isCodexOrCopilotWithoutSession(pane: HerdrPane | undefined): boolean {
  if (!pane) return false;
  const agentName = paneAgentName(pane);
  // Always include visible text for Codex, OpenCode and Pi panes so in-place `/resume` or `/new`
  // switches (even across CWDs or when Herdr still reports the earlier agent_session) resolve
  // accurately: a new session's start screen shows no chat, not the previous one.
  if (agentName.includes('codex') || agentName.includes('opencode') || isPiAgentName(agentName)) {
    return true;
  }
  const sessionValue =
    typeof pane.agent_session?.value === 'string' ? pane.agent_session.value.trim() : '';
  if (sessionValue) return false;
  if (agentName.includes('copilot') || agentName.includes('gemini')) {
    return true;
  }
  const title = (
    (typeof pane.terminal_title_stripped === 'string' && pane.terminal_title_stripped) ||
    (typeof pane.terminal_title === 'string' && pane.terminal_title) ||
    ''
  ).trim();
  return (
    /^[◇✦]\s*(?:Ready|Working|Thinking)\b/i.test(title) ||
    /^π(?:\s|$|-)/.test(title) ||
    /^opencode(?:\s|$|-)/i.test(title)
  );
}

function isAgentPromptFallbackError(err: unknown): boolean {
  if (err instanceof HerdrRpcError) {
    const code = err.code.toLowerCase();
    const msg = err.message.toLowerCase();
    if (
      code.includes('agent_not_found') ||
      code.includes('agent_not_ready') ||
      code.includes('no_agent') ||
      code.includes('not_an_agent') ||
      code.includes('agent_blocked') ||
      code.includes('unsupported') ||
      msg.includes('no agent') ||
      msg.includes('agent not found') ||
      msg.includes('not an agent') ||
      msg.includes('not an active named agent') ||
      msg.includes('not ready') ||
      msg.includes('blocked')
    ) {
      return true;
    }
  } else if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (
      msg.includes('agent_not_found') ||
      msg.includes('agent_not_ready') ||
      msg.includes('no_agent') ||
      msg.includes('no agent') ||
      msg.includes('not an active named agent') ||
      msg.includes('agent_blocked')
    ) {
      return true;
    }
  }
  return false;
}

const GENERIC_PANE_TITLES = new Set([
  'claude',
  'claude code',
  'codex',
  'codex cli',
  'copilot',
  'copilot cli',
  'github copilot',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'windows powershell',
  'cmd',
  'cmd.exe',
  'command prompt',
  'bash',
  'zsh',
  'sh',
  'fish',
  'terminal',
  'shell',
]);

function isGenericPaneTitle(raw: string, agent?: string): boolean {
  const normalized = raw.trim().toLowerCase().replace(/^[^\p{L}\p{N}]+/u, '');
  if (!normalized) return true;
  if (GENERIC_PANE_TITLES.has(normalized)) return true;
  if (agent && normalized === agent.trim().toLowerCase()) return true;
  return false;
}

function basenameAnyPath(raw?: string): string | null {
  if (!raw || !raw.trim()) return null;
  const cleaned = raw.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return null;
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || null;
}

function resolvePaneNotificationTitle(pane: HerdrPane, snapshot: HerdrSnapshot): string {
  const paneId = pane.pane_id ?? pane.id ?? '';
  const tab = snapshot.tabs.find((t) => (t.tab_id ?? t.id) === pane.tab_id);
  const tabLabel =
    (typeof tab?.label === 'string' && tab.label.trim()) ||
    (typeof tab?.name === 'string' && tab.name.trim()) ||
    null;
  if (tabLabel) return tabLabel;

  const rawTermTitle = (
    (typeof pane.terminal_title_stripped === 'string' ? pane.terminal_title_stripped.trim() : '') ||
    (typeof pane.terminal_title === 'string' ? pane.terminal_title.trim() : '') ||
    (typeof pane.label === 'string' ? pane.label.trim() : '') ||
    (typeof pane.title === 'string' ? pane.title.trim() : '')
  )
    .replace(/^[✳◐●○⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+/, '')
    .trim();

  const displayAgent =
    typeof pane.display_agent === 'string' ? pane.display_agent : pane.agent;
  if (rawTermTitle && !isGenericPaneTitle(rawTermTitle, displayAgent)) {
    return rawTermTitle;
  }

  const folder = basenameAnyPath(typeof pane.cwd === 'string' ? pane.cwd : undefined);
  if (folder) return folder;

  return rawTermTitle || displayAgent || `Pane ${paneId.slice(0, 6)}`;
}

function parsePushPreferencesPatch(raw: unknown): Partial<PushPreferences> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const patch: Partial<PushPreferences> = {};
  if (typeof obj.enabled === 'boolean') patch.enabled = obj.enabled;
  if (typeof obj.notifyBlocked === 'boolean') patch.notifyBlocked = obj.notifyBlocked;
  if (typeof obj.notifyDone === 'boolean') patch.notifyDone = obj.notifyDone;
  return patch;
}

async function resolveTabWorkspace(client: IHerdrClient, requested: unknown, cwd?: string) {
  const { workspaces, panes } = await client.getSnapshot();
  if (requested != null) {
    const id = typeof requested === 'string' ? requested.trim() : '';
    return id && workspaces.some(ws => (ws.workspace_id ?? ws.id) === id) ? id : undefined;
  }
  return automaticWorkspaceId(workspaces, panes, cwd);
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function collectFolders(snapshot: HerdrSnapshot | null): Promise<FolderEntry[]> {
  const seen = new Set<string>();
  const activeFolders: FolderEntry[] = [];
  const parentDirs = new Map<string, string>();

  if (snapshot) {
    for (const pane of snapshot.panes) {
      const rawCwd = typeof pane.cwd === 'string' ? pane.cwd.trim() : '';
      if (!rawCwd) continue;
      const resolved = path.resolve(rawCwd);
      const key = normalizePathKey(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      activeFolders.push({
        path: resolved,
        name: path.basename(resolved) || resolved,
        active: true,
      });

      const parent = path.dirname(resolved);
      if (parent && parent !== resolved) {
        const parentKey = normalizePathKey(parent);
        if (!parentDirs.has(parentKey)) {
          parentDirs.set(parentKey, parent);
        }
      }
    }
  }

  const siblingFolders: FolderEntry[] = [];
  for (const parentDir of parentDirs.values()) {
    try {
      const entries = await fs.promises.readdir(parentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const lowerName = entry.name.toLowerCase();
        if (
          entry.name.startsWith('.') ||
          entry.name.startsWith('$') ||
          lowerName === 'node_modules' ||
          lowerName === 'system volume information' ||
          lowerName === 'recovery' ||
          lowerName === 'perflogs' ||
          lowerName === 'config.msi'
        ) {
          continue;
        }
        const childPath = path.join(parentDir, entry.name);
        const key = normalizePathKey(childPath);
        if (seen.has(key)) continue;
        seen.add(key);
        siblingFolders.push({
          path: childPath,
          name: entry.name,
          active: false,
        });
      }
    } catch {
      // Ignore unreadable parent directory
    }
  }

  activeFolders.sort((a, b) => a.name.localeCompare(b.name));
  siblingFolders.sort((a, b) => a.name.localeCompare(b.name));

  return [...activeFolders, ...siblingFolders].slice(0, 24);
}

export function createAppServer(options: AppServerOptions = {}): AppServerInstance {
  const host = options.host ?? '127.0.0.1';
  const configuredPort = options.port ?? 7681;
  const dailyPort = options.dailyPort ?? Number(process.env.HERDR_WEB_DAILY_PORT ?? 8793);
  if (!Number.isInteger(dailyPort) || dailyPort < 1 || dailyPort > 65535) {
    throw new Error('Invalid daily checklist port');
  }
  let boundPort = configuredPort;

  const authManager = new AuthManager(options.token);
  const readCopilotUsage = options.readCopilotUsage ?? createUsageReader();
  const herdrClient: IHerdrClient =
    options.herdrClient ??
    new HerdrClient({
      socketPath: options.socketPath,
      session: options.session,
    });
  const shouldDiscoverMachines =
    options.discoverMachines ??
    (options.herdrClient === undefined && options.machineManager === undefined);
  const machineManager =
    options.machineManager ??
    new MachineManager({
      localClient: herdrClient,
      discoverMachines: shouldDiscoverMachines,
      machines: options.machines,
    });
  const ptyManager = options.ptyManager ?? new PtyManager({ session: options.session });
  const paneStreamFactory =
    options.paneStreamFactory ??
    createHerdrPaneStreamFactory({
      socketPath: herdrClient instanceof HerdrClient ? herdrClient.socketPath : undefined,
    });
  const paneIdleTimeoutMs = options.paneIdleTimeoutMs ?? 70_000;
  const activePaneStreams = new Set<PaneStreamHandle>();
  const tunnelManager =
    options.tunnelManager ??
    new TunnelManager({
      port: configuredPort,
      localUrl: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${configuredPort}`,
      tunnelId: options.tunnelId,
      // Without a token, only the owner may come in through the tunnel.
      hasAccessToken: () => authManager.isAuthRequired(),
    });
  // Other websites must not drive this server through the user's browser (see request-guard.ts).
  const requestGuard = createRequestGuard({
    extraHosts: options.allowedHosts ?? parseHostList(process.env.HERDR_WEB_ALLOWED_HOSTS),
    getTunnelHosts: () => tunnelManager.getOwnTunnelHosts(),
    getServerPort: () => boundPort,
    devOriginPorts: parsePortList(process.env.HERDR_WEB_DEV_ORIGIN_PORTS),
  });
  const pushManager =
    options.pushManager ?? new PushManager({ configPath: options.pushConfigPath });
  const archiveManager =
    options.archiveManager ?? new ArchiveManager({ configPath: options.archiveConfigPath });

  const staticDir = options.staticDir ?? path.resolve(__dirname, '../../web/dist');
  // Fingerprint the built frontend index.html so standalone iOS PWAs (which have no browser
  // refresh button) detect a new deployment on WS reconnect and auto-reload cleanly.
  const uiBuildId: string | null = (() => {
    try {
      const indexHtml = fs.readFileSync(path.join(staticDir, 'index.html'));
      return crypto.createHash('sha1').update(indexHtml).digest('hex').slice(0, 12);
    } catch {
      return null;
    }
  })();
  const autoConnectHerdr = options.autoConnectHerdr ?? true;
  const pollFastMs = options.pollFastMs ?? 180;
  const pollIdleMs = options.pollIdleMs ?? 600;
  const previewRefreshMs = options.previewRefreshMs ?? 2500;
  const transcriptReaderOptions = options.transcriptReaderOptions;
  const agentStartDelayMs = options.agentStartDelayMs ?? 600;

  const machineStates = new Map<string, MachineRuntimeState>();
  const notices = new Map<string, NoticeState>();
  let periodicPreviewTimer: NodeJS.Timeout | null = null;
  let fallbackSnapshotTimer: NodeJS.Timeout | null = null;
  let pushWatchTimer: NodeJS.Timeout | null = null;
  let wsHeartbeatTimer: NodeJS.Timeout | null = null;

  const wssHerdr = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 6 },
    },
  });
  const wssPty = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      threshold: 512,
      zlibDeflateOptions: { level: 4 },
    },
  });
  const herdrSockets = new Map<WebSocket, HerdrClientSocketMeta>();
  const panePollers = new Map<string, PanePollState>();

  function getMachineState(machineId: string): MachineRuntimeState {
    let state = machineStates.get(machineId);
    if (!state) {
      state = {
        cachedSnapshot: null,
        footerPanes: new Map(),
        cachedPreviews: {},
        paneActivity: {},
        lastPreviewRefreshAt: 0,
        previewRefreshPromise: null,
        snapshotDebounceTimer: null,
        codexPaneChats: new Map(),
      };
      machineStates.set(machineId, state);
    }
    return state;
  }

  const pendingCodexActions = new Set<string>();

  function touchPaneActivity(machineId: string, paneId: string, ts = Date.now()): void {
    if (!paneId || !(ts > 0 && Number.isFinite(ts))) return;
    const mState = getMachineState(machineId);
    mState.paneActivity[paneId] = Math.max(mState.paneActivity[paneId] ?? 0, ts);
  }

  async function resolveMachineEntry(requestedId: string): Promise<MachineEntry> {
    let machine = machineManager.getMachine(requestedId);
    if (!machine && requestedId !== 'local' && !machineManager.hasDiscovered()) {
      await machineManager.refreshMachines();
      machine = machineManager.getMachine(requestedId);
    }
    if (!machine) {
      throw new UnknownMachineError(requestedId);
    }
    return machine;
  }

  async function resolveMachineClient(
    requestedId: string,
  ): Promise<{ machine: MachineEntry; client: IHerdrClient }> {
    const machine = await resolveMachineEntry(requestedId);
    const client = await machineManager.ensureConnected(machine.id);
    return { machine, client };
  }

  // While a Codex /resume or /fork picker is open the screen only shows other sessions' titles,
  // so keep the chat last resolved for this same live pane instead of losing it (or trusting a
  // stale agent_session). Never infer a session from the picker itself.
  function reconcileCodexPaneChat(
    machineId: string,
    pane: HerdrPane,
    visibleText: string,
    chat: ChatTranscript | null,
  ): ChatTranscript | null {
    const paneId = pane.pane_id ?? pane.id;
    if (!paneId) return chat;
    const remembered = getMachineState(machineId).codexPaneChats;
    const agentName = codexPaneAgentName(pane);
    if (!agentName) {
      remembered.delete(paneId);
      return chat;
    }
    const identity = codexPaneIdentity(pane, agentName);
    let prev = remembered.get(paneId);
    if (prev && prev.identity !== identity) {
      remembered.delete(paneId);
      prev = undefined;
    }
    if (isCodexSessionPickerScreen(visibleText)) return prev?.chat ?? chat;
    // A blank read says nothing about which chat is open; neither remember nor forget.
    if (!visibleText.trim()) return chat;
    if (isFreshCodexScreen(visibleText)) {
      remembered.delete(paneId);
    } else if (chat) {
      remembered.set(paneId, { identity, chat });
    }
    return chat;
  }

  /**
   * Whether another pane of the same agent runs in this pane's folder. Then "the newest session in
   * this folder" may well be the other pane's, so the readers may only pick a session the screen
   * itself shows.
   */
  function sharesCwdWithSameAgentPane(machineId: string, pane: HerdrPane): boolean {
    const agent = paneAgentName(pane);
    const cwd = pane.cwd ? normalizeFsPath(pane.cwd) : '';
    if (!agent || !cwd) return false;
    const paneId = pane.pane_id ?? pane.id;
    return (getMachineState(machineId).cachedSnapshot?.panes ?? []).some(
      (other) =>
        (other.pane_id ?? other.id) !== paneId &&
        paneAgentName(other) === agent &&
        Boolean(other.cwd) &&
        normalizeFsPath(other.cwd ?? '') === cwd,
    );
  }

  async function readTranscriptForMachine(
    machine: MachineEntry,
    pane: HerdrPane | undefined,
    visibleText?: string,
  ): Promise<ChatTranscript | null> {
    if (!pane) return null;
    if (machine.isLocal) {
      if (visibleText && codexPaneAgentName(pane)) visibleText = focusedCodexText(visibleText);
      const opts: TranscriptReaderOptions = {
        ...transcriptReaderOptions,
        ...(visibleText !== undefined ? { visibleText } : {}),
        ...(sharesCwdWithSameAgentPane(machine.id, pane) ? { sharedCwd: true } : {}),
      };
      // A terminal dump in another agent's tool output can match the entire viewport.
      // Live Codex panes must never select a transcript by content or directory recency.
      if (codexPaneAgentName(pane)) {
        const paneId = pane.pane_id ?? pane.id;
        const reported = pane.agent_session?.value?.trim();
        const fresh = isFreshCodexScreen(visibleText);
        const picker = isCodexSessionPickerScreen(visibleText);
        const resumed = !reported && paneId && !fresh && !picker
          ? await machine.client?.getCodexResumeId?.(paneId).catch(() => null)
          : null;
        const id = reported || resumed;
        if (visibleText && isCodexSideScreen(visibleText)) {
          // Never replace the parent's notification state with a side conversation.
          return id ? readCodexSideChat(id, pane, opts).catch(() => null) : null;
        }
        const chat = id && !fresh
          ? await readCodexTranscript(id, reported ? pane.agent_session?.kind : 'id', opts)
          : null;
        return reconcileCodexPaneChat(machine.id, pane, visibleText ?? '', chat);
      }
      return readPaneTranscript(pane, opts);
    }
    if (machine.target && !machine.isCustomClient) {
      return readRemotePaneTranscript(machine.target, pane);
    }
    return null;
  }

  function broadcastAllHerdr(payload: unknown): void {
    const serialized = JSON.stringify(payload);
    for (const ws of herdrSockets.keys()) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  function broadcastToMachine(machineId: string, payload: unknown): void {
    const serialized = JSON.stringify(payload);
    for (const [ws, meta] of herdrSockets.entries()) {
      if (meta.machineId === machineId && ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  function buildStatusPayload(machineId: string): Record<string, unknown> {
    const entry = machineManager.getMachine(machineId);
    const tunnelStatus = tunnelManager.getStatus();
    const herdrConnected = entry
      ? entry.error
        ? false
        : (entry.client?.isConnected() ?? entry.connected)
      : false;
    return {
      type: 'status',
      machineId,
      herdrConnected,
      connecting: entry?.connecting ?? false,
      ...(entry?.error ? { error: entry.error } : {}),
      tunnelUrl: tunnelStatus.url,
      ...(uiBuildId ? { uiBuildId } : {}),
    };
  }

  function broadcastStatusForMachine(machineId: string): void {
    broadcastToMachine(machineId, buildStatusPayload(machineId));
  }

  async function refreshPreviews(
    machine: MachineEntry,
    client: IHerdrClient,
    snapshot: HerdrSnapshot | null,
    force = false,
  ): Promise<Record<string, string>> {
    const mState = getMachineState(machine.id);
    if (!snapshot || snapshot.panes.length === 0) {
      mState.cachedPreviews = {};
      if (snapshot) mState.codexPaneChats.clear();
      return mState.cachedPreviews;
    }

    // A completion can arrive inside the preview throttle window. Check changed
    // screens first, even when the transcript already supplies a preview.
    const screens = new Map<string, string>();
    const previous = mState.footerPanes;
    const current = new Map<string, HerdrPane>();
    await Promise.all(snapshot.panes.map(async pane => {
      const id = pane.pane_id ?? pane.id;
      const agent = paneAgentName(pane);
      if (!id || pane.exited || !/codex|claude/.test(agent)) return;
      const prior = previous.get(id);
      const last = prior && prior.terminal_id === pane.terminal_id &&
        prior.agent_session?.value === pane.agent_session?.value ? prior : undefined;
      current.set(id, pane);
      if (last && pane.revision != null && pane.revision === last.revision &&
          pane.agent_status === last.agent_status && pane.agent_status !== 'working' && !last.backgroundTasks) return;
      try {
        const screen = await client.readPane(id, { source: 'visible', format: 'text', strip_ansi: true });
        screens.set(id, screen);
        const codex = agent.includes('codex');
        pane.backgroundTasks = backgroundTasks(codex ? focusedCodexText(screen) : screen, codex) || undefined;
      } catch {
        // Keep the previous count until the terminal is readable again.
        pane.backgroundTasks = last?.backgroundTasks;
        current.delete(id);
        if (last) current.set(id, last);
      }
    }));
    if (mState.cachedSnapshot === snapshot) mState.footerPanes = current;

    if (machine.isLocal) {
      const dbPath = transcriptReaderOptions?.codexGoalsDbPath ??
        (client instanceof HerdrClient ? path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'goals_1.sqlite') : null);
      if (dbPath) await attachCodexGoals(snapshot.panes, dbPath);
    }

    const now = Date.now();
    if (
      !force &&
      now - mState.lastPreviewRefreshAt < previewRefreshMs &&
      Object.keys(mState.cachedPreviews).length > 0
    ) {
      return mState.cachedPreviews;
    }

    if (mState.previewRefreshPromise) {
      return mState.previewRefreshPromise;
    }

    mState.previewRefreshPromise = (async () => {
      const nextPreviews: Record<string, string> = {};
      const panes = snapshot.panes;
      const concurrency = 6;
      let cursor = 0;

      const worker = async () => {
        while (cursor < panes.length) {
          const idx = cursor++;
          const pane = panes[idx];
          const paneId = pane.pane_id ?? pane.id;
          if (!paneId) continue;
          try {
            const needsVisibleForTranscript = isCodexOrCopilotWithoutSession(pane);
            if (!needsVisibleForTranscript) {
              const chatTranscript = await readTranscriptForMachine(machine, pane);
              if (chatTranscript && chatTranscript.updatedAt > 0) {
                touchPaneActivity(machine.id, paneId, chatTranscript.updatedAt);
              }
              if (chatTranscript && chatTranscript.lastPreview) {
                nextPreviews[paneId] = chatTranscript.lastPreview;
                continue;
              }
            }
            // Use 'visible' (never 'recent' with lines) so background preview
            // refreshes never trigger Herdr's alternate-screen synthetic scrolling.
            const text = screens.get(paneId) ?? await client.readPane(paneId, {
              source: 'visible',
              format: 'text',
              strip_ansi: true,
            });
            if (needsVisibleForTranscript) {
              const chatTranscript = await readTranscriptForMachine(machine, pane, text);
              if (chatTranscript && chatTranscript.updatedAt > 0) {
                touchPaneActivity(machine.id, paneId, chatTranscript.updatedAt);
              }
              if (chatTranscript && chatTranscript.lastPreview) {
                nextPreviews[paneId] = chatTranscript.lastPreview;
                continue;
              }
            }
            nextPreviews[paneId] = fallbackPreviewLine(pane, text);
          } catch {
            if (mState.cachedPreviews[paneId] !== undefined) {
              nextPreviews[paneId] = mState.cachedPreviews[paneId];
            } else {
              nextPreviews[paneId] = '';
            }
          }
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, panes.length) }, () => worker());
      await Promise.all(workers);

      if (snapshot.panes.length > 0) {
        const activePaneIds = new Set<string>();
        for (const pane of panes) {
          const id = pane.pane_id ?? pane.id;
          if (id) activePaneIds.add(id);
        }
        for (const key of Object.keys(mState.paneActivity)) {
          if (!activePaneIds.has(key)) {
            delete mState.paneActivity[key];
          }
        }
        for (const key of mState.codexPaneChats.keys()) {
          if (!activePaneIds.has(key)) {
            mState.codexPaneChats.delete(key);
          }
        }
      }

      mState.cachedPreviews = nextPreviews;
      mState.lastPreviewRefreshAt = Date.now();
      return mState.cachedPreviews;
    })().finally(() => {
      mState.previewRefreshPromise = null;
    });

    return mState.previewRefreshPromise;
  }

  function getForegroundPushEndpoints(): Set<string> {
    const endpoints = new Set<string>();
    for (const [ws, meta] of herdrSockets.entries()) {
      if (ws.readyState === WebSocket.OPEN && meta.visible && meta.pushEndpoint) {
        endpoints.add(meta.pushEndpoint);
      }
    }
    return endpoints;
  }

  function checkPushTransitions(
    machineId: string,
    snapshot: HerdrSnapshot | null,
    previews: Record<string, string>,
  ): void {
    if (!snapshot) return;
    const runtime = getMachineState(machineId);
    const machineLabel = machineManager.getMachine(machineId)?.label ?? machineId;
    const activeKeys = new Set<string>();

    for (const pane of snapshot.panes) {
      const paneId = pane.pane_id ?? pane.id;
      if (!paneId) continue;
      const key = panePollerKey(machineId, paneId);
      activeKeys.add(key);

      const agent = snapshot.agents.find((a) => a.pane_id === paneId);
      const status = (pane.agent_status ?? agent?.agent_status ?? agent?.status ?? '').toLowerCase();
      const codex = codexPaneAgentName(pane);
      const remembered = runtime.codexPaneChats.get(paneId);
      const chat = codex && remembered?.identity === codexPaneIdentity(pane, codex) ? remembered.chat : undefined;
      const state = notices.get(key) ?? {};
      const previous = state.status;
      const notice = agentNotice(state, status, pane, chat);
      if (previous !== undefined && previous !== state.status) touchPaneActivity(machineId, paneId, Date.now());
      notices.set(key, state);
      if (notice) {
        const title = resolvePaneNotificationTitle(pane, snapshot);
        const preview =
          previews[paneId] ||
          (typeof agent?.blocked_reason === 'string' && agent.blocked_reason.trim()
            ? agent.blocked_reason.trim()
            : undefined) ||
          (typeof agent?.summary === 'string' && agent.summary.trim()
            ? agent.summary.trim()
            : undefined);
        broadcastToMachine(machineId, { type: 'agent_notice', machineId, paneId, title, status: notice });
        void pushManager.notifyAgentTransition(
          {
            machineId,
            machineLabel,
            paneId,
            title,
            status: notice,
            turnId: chat?.turn?.id,
            preview,
          },
          { skipEndpoints: getForegroundPushEndpoints() },
        );
      }
    }

    const prefix = `${machineId}\0`;
    for (const key of notices.keys()) {
      if (key.startsWith(prefix) && !activeKeys.has(key)) {
        notices.delete(key);
      }
    }
  }

  async function fetchSnapshotAndPreviews(
    machine: MachineEntry,
    client: IHerdrClient,
    forcePreviews = false,
  ): Promise<{
    snapshot: HerdrSnapshot | null;
    previews: Record<string, string>;
    error?: string;
  }> {
    const mState = getMachineState(machine.id);
    try {
      const snap = await client.getSnapshot();
      mState.cachedSnapshot = snap;
      if (machine.error) {
        machine.error = null;
      }
      if (!machine.connected && client.isConnected()) {
        machine.connected = true;
      }
      const previews = await refreshPreviews(machine, client, snap, forcePreviews);
      checkPushTransitions(machine.id, snap, previews);
      return { snapshot: snap, previews };
    } catch (err) {
      mState.cachedSnapshot = null;
      mState.cachedPreviews = {};
      const errMsg = formatHerdrConnectionError(err, {
        isLocal: machine.isLocal,
        session: options.session,
      });
      if (!machine.isLocal || !client.isConnected()) {
        machine.connected = false;
        if (!machine.error) {
          machine.error = errMsg;
        }
      }
      return { snapshot: null, previews: {}, error: machine.error ?? errMsg };
    }
  }

  async function broadcastSnapshot(machineId: string, forcePreviews = false): Promise<void> {
    const machine = machineManager.getMachine(machineId);
    const client = machine?.client;
    if (!machine || !client) return;
    const { snapshot, previews, error } = await fetchSnapshotAndPreviews(
      machine,
      client,
      forcePreviews,
    );
    const { autoRestoredPaneIds, archivedPaneIds } = archiveManager.reconcileSnapshot(
      machineId,
      snapshot,
    );
    broadcastToMachine(machineId, {
      type: 'snapshot',
      machineId,
      snapshot,
      previews,
      paneActivity: { ...getMachineState(machineId).paneActivity },
      connected: !error && client.isConnected(),
      archivedPaneIds,
      ...(autoRestoredPaneIds.length > 0 ? { autoRestoredPaneIds } : {}),
    });
    if (error) {
      broadcastStatusForMachine(machineId);
      broadcastAllHerdr({ type: 'machines', machines: machineManager.listMachines() });
    }
  }

  function scheduleSnapshotBroadcast(machineId: string): void {
    const mState = getMachineState(machineId);
    if (mState.snapshotDebounceTimer) return;
    mState.snapshotDebounceTimer = setTimeout(() => {
      mState.snapshotDebounceTimer = null;
      void broadcastSnapshot(machineId, false);
    }, 50);
  }

  function isPaneActiveAgent(machineId: string, paneId: string): boolean {
    const cachedSnapshot = getMachineState(machineId).cachedSnapshot;
    if (!cachedSnapshot) return false;
    const agent = cachedSnapshot.agents?.find((a) => a.pane_id === paneId);
    const pane = cachedSnapshot.panes?.find((p) => (p.pane_id ?? p.id) === paneId);
    const status = (agent?.agent_status ?? agent?.status ?? pane?.agent_status)?.toLowerCase();
    if (!status) return false;
    return status === 'working' || status === 'running' || status === 'thinking' || status === 'busy';
  }

  async function sendPanePrompt(
    machineId: string,
    client: IHerdrClient,
    paneId: string,
    text: string,
    useAgentPrompt?: boolean,
    onlyWhenReady = false,
    expectedAgent?: string,
    sideChatId?: string,
  ): Promise<{ method: 'agent.prompt' | 'pane.send_text' | 'pane.send_input' }> {
    if (onlyWhenReady || expectedAgent) {
      // Check again before sending: a failed launch or exited agent can leave a shell here.
      // Never fall back to shell input for a chat addressed to a specific agent.
      let snap: HerdrSnapshot | null;
      try {
        snap = await client.getSnapshot();
      } catch {
        if (expectedAgent) throw new AgentNotReadyError('Could not verify the current agent.');
        snap = getMachineState(machineId).cachedSnapshot;
      }
      const agent = snap?.agents?.find((a) => a.pane_id === paneId);
      const pane = snap?.panes?.find((p) => (p.pane_id ?? p.id) === paneId);
      const status = (agent?.agent_status ?? agent?.status ?? pane?.agent_status)?.toLowerCase();
      const actual = pane?.agent || agent?.agent || agent?.kind;
      if (expectedAgent && (actual !== expectedAgent || agent?.launch_pending || agent?.interactive_ready === false)) {
        throw new AgentNotReadyError('The requested agent is not ready. Nothing was sent.');
      }
      if (expectedAgent === 'codex' && pane && machineId === 'local') {
        const screen = await client.readPane(paneId, { source: 'visible', format: 'text', strip_ansi: true });
        const side = isCodexSideScreen(screen);
        if (side !== Boolean(sideChatId)) throw new AgentNotReadyError('The current conversation changed.');
        if (sideChatId) {
          const chat = await readTranscriptForMachine(await resolveMachineEntry(machineId), pane, screen);
          if (!chat?.sideChat || chat.sessionId !== sideChatId) {
            throw new AgentNotReadyError('The side conversation changed.');
          }
        }
        const key = panePollerKey(machineId, paneId);
        if (pendingCodexActions.has(key)) throw new AgentNotReadyError('Codex is switching inputs. Try again.');
        if (codexFollowUp(focusedCodexText(screen))) {
          if (side || onlyWhenReady || text.trimStart().startsWith('/') || !client.sendInput ||
              !pane.agent_session?.value || !codexPaneAgentName(pane)) {
            throw new AgentNotReadyError('Codex is waiting for an answer. Check Terminal before sending.');
          }
          pendingCodexActions.add(key);
          try {
            if (!await focusCodexPrompt(client, paneId)) {
              throw new AgentNotReadyError('Check the main input in Terminal. Your message was not sent.');
            }
            const fresh = await client.getSnapshot();
            const current = fresh.panes.find(p => (p.pane_id ?? p.id) === paneId);
            const active = fresh.agents.find(a => a.pane_id === paneId);
            if (!current || current.exited || current.agent !== 'codex' || !active ||
                (active.agent ?? active.kind) !== 'codex' || active.launch_pending || active.interactive_ready === false ||
                codexPaneIdentity(current, 'codex') !== codexPaneIdentity(pane, 'codex')) {
              throw new AgentNotReadyError('The current conversation changed.');
            }
            const finalScreen = await client.readPane(paneId, { source: 'visible', format: 'text', strip_ansi: true });
            const prompt = codexFollowUp(focusedCodexText(finalScreen));
            if (isCodexSideScreen(finalScreen) || prompt?.kind !== 'main' || !prompt.empty) {
              throw new AgentNotReadyError('Check the main input in Terminal. Your message was not sent.');
            }
            // Herdr rejects agent.prompt while a question is queued. Use one bracketed
            // submission only for the verified empty main prompt, never retry on failure.
            await client.sendInput(paneId, { text, keys: ['Right', 'Enter'] });
            touchPaneActivity(machineId, paneId, Date.now());
            return { method: 'pane.send_input' };
          } finally {
            pendingCodexActions.delete(key);
          }
        }
      }
      if (!(agent || pane?.agent) || (onlyWhenReady && (status === 'blocked' || status === 'working'))) {
        throw new AgentNotReadyError('The agent is busy or waiting for an answer, so nothing was sent.');
      }
      try {
        await client.promptAgent(paneId, text);
      } catch (err) {
        if (isAgentPromptFallbackError(err)) {
          throw new AgentNotReadyError('The agent did not take it, so nothing was sent.');
        }
        throw err;
      }
      touchPaneActivity(machineId, paneId, Date.now());
      return { method: 'agent.prompt' };
    }

    const fallbackSend = async (): Promise<{ method: 'pane.send_text' }> => {
      if (typeof client.sendInput === 'function') {
        try {
          await client.sendInput(paneId, { text, keys: ['enter'] });
          touchPaneActivity(machineId, paneId, Date.now());
          return { method: 'pane.send_text' };
        } catch {
          // Fall back to sendText + sendKeys on older daemons without pane.send_input
        }
      }
      await client.sendText(paneId, text);
      await client.sendKeys(paneId, ['enter']);
      touchPaneActivity(machineId, paneId, Date.now());
      return { method: 'pane.send_text' };
    };

    if (useAgentPrompt === false) {
      return fallbackSend();
    }

    if (useAgentPrompt === true) {
      try {
        await client.promptAgent(paneId, text);
        touchPaneActivity(machineId, paneId, Date.now());
        return { method: 'agent.prompt' };
      } catch (err) {
        if (isAgentPromptFallbackError(err)) {
          return fallbackSend();
        }
        throw err;
      }
    }

    // Automatic mode: check if pane has a recognized agent whose status !== 'blocked'
    const mState = getMachineState(machineId);
    if (!mState.cachedSnapshot) {
      try {
        mState.cachedSnapshot = await client.getSnapshot();
      } catch {
        // Proceed without cached snapshot
      }
    }

    const agent = mState.cachedSnapshot?.agents?.find((a) => a.pane_id === paneId);
    const pane = mState.cachedSnapshot?.panes?.find((p) => (p.pane_id ?? p.id) === paneId);
    const agentStatus = (agent?.agent_status ?? agent?.status ?? pane?.agent_status)?.toLowerCase();
    const hasAgent =
      Boolean(agent) ||
      Boolean(pane?.agent) ||
      (typeof pane?.agent_status === 'string' &&
        pane.agent_status.length > 0 &&
        pane.agent_status.toLowerCase() !== 'unknown');
    const canUseAgentPrompt = hasAgent && agentStatus !== 'blocked';

    if (!canUseAgentPrompt) {
      return fallbackSend();
    }

    try {
      await client.promptAgent(paneId, text);
      touchPaneActivity(machineId, paneId, Date.now());
      return { method: 'agent.prompt' };
    } catch (err) {
      if (isAgentPromptFallbackError(err)) {
        return fallbackSend();
      }
      throw err;
    }
  }

  function recomputePollerLines(state: PanePollState): void {
    let maxAnsi = 180;
    let maxClean = 240;
    for (const ws of state.subscribers) {
      const meta = herdrSockets.get(ws);
      if (meta?.lines && Number.isFinite(meta.lines) && meta.lines > 0) {
        const clamped = Math.max(20, Math.min(2000, Math.floor(meta.lines)));
        maxAnsi = Math.max(maxAnsi, clamped);
        maxClean = Math.max(maxClean, Math.min(2000, Math.max(clamped, Math.round((clamped * 4) / 3))));
      }
    }
    state.ansiLines = maxAnsi;
    state.cleanLines = maxClean;
  }

  function scheduleNextPanePoll(state: PanePollState, delayMs: number): void {
    if (state.disposed || state.subscribers.size === 0) return;
    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(() => {
      state.timer = null;
      void runPanePoll(state);
    }, delayMs);
  }

  function findPaneInSnapshot(machineId: string, paneId: string): HerdrPane | undefined {
    return getMachineState(machineId).cachedSnapshot?.panes.find((p) => (p.pane_id ?? p.id) === paneId);
  }

  async function runPanePoll(state: PanePollState, initialTarget?: WebSocket): Promise<void> {
    if (state.disposed || state.subscribers.size === 0) return;
    if (state.polling) {
      state.nudgeRequested = true;
      return;
    }

    state.polling = true;
    state.nudgeRequested = false;

    let changed = false;
    try {
      const machine = machineManager.getMachine(state.machineId);
      const client = machine?.client;
      if (!machine || !client) {
        state.unchangedCount += 1;
        return;
      }

      const pane = findPaneInSnapshot(state.machineId, state.paneId);
      // Always use source: 'visible' (without lines) during polling so Herdr reads
      // strictly from the in-memory viewport and NEVER synthetically scrolls the
      // user's live PC alternate-screen pane up and down. Full Claude/Codex chat
      // history is read directly from JSONL transcripts via readTranscriptForMachine.
      const [ansi, viewport] = await Promise.all([
        client.readPane(state.paneId, {
          source: 'visible',
          format: 'ansi',
          strip_ansi: false,
        }),
        client.readPane(state.paneId, {
          source: 'visible',
          format: 'text',
          strip_ansi: true,
        }),
      ]);
      const clean = pane && codexPaneAgentName(pane) ? focusedCodexText(viewport) : viewport;
      // A leader menu covers the active tab. Do not paint a different chat mid-switch.
      if (pendingCodexActions.has(panePollerKey(state.machineId, state.paneId)) && /ctrl\+x\s*·/i.test(clean)) return;
      const chat = readerChat(await readTranscriptForMachine(machine, pane, clean));

      if (state.disposed) return;

      const isFirstPoll = state.revision === 0;
      const ansiChanged = isFirstPoll || ansi !== state.lastAnsi;
      const cleanChanged = isFirstPoll || clean !== state.lastClean;
      // Tool completions can leave the last timestamp and count intact. Cached transcripts
      // compare by identity; only new snapshots need a content comparison.
      const chatChanged = isFirstPoll || !isDeepStrictEqual(chat, state.lastChat);
      const now = Date.now();

      if (chat && chat.updatedAt > 0) {
        touchPaneActivity(state.machineId, state.paneId, chat.updatedAt);
      }

      changed = ansiChanged || cleanChanged || chatChanged;
      if (changed) {
        // Only treat raw terminal diff as activity for panes without a structured chat
        // transcript (e.g. plain Shell); agent panes get exact message timestamps from chat.updatedAt.
        if (state.revision > 0 && (!chat || chat.messages.length === 0)) {
          touchPaneActivity(state.machineId, state.paneId, now);
        }
        const inlineImages = ansiChanged ? extractInlineTerminalImages(ansi) : state.lastInlineImages;

        state.lastAnsi = ansi;
        state.lastClean = clean;
        state.lastInlineImages = inlineImages;
        const previous = state.lastChat;
        state.lastChat = chat;
        state.revision += 1;
        state.lastTs = now;
        state.unchangedCount = 0;

        // Also keep 1-line preview in sync with latest transcript or clean read
        getMachineState(state.machineId).cachedPreviews[state.paneId] =
          chat?.lastPreview || fallbackPreviewLine(pane, clean);

        const fullPayload = {
          type: 'pane_output',
          machineId: state.machineId,
          paneId: state.paneId,
          ansi,
          clean,
          inlineImages,
          chat,
          revision: state.revision,
          ts: state.lastTs,
        };
        const deltaPayload: Record<string, unknown> = {
          type: 'pane_output',
          machineId: state.machineId,
          paneId: state.paneId,
          inlineImages,
          revision: state.revision,
          ts: state.lastTs,
        };
        if (ansiChanged) {
          deltaPayload.ansi = ansi;
        } else {
          deltaPayload.ansiUnchanged = true;
        }
        if (cleanChanged) {
          deltaPayload.clean = clean;
        } else {
          deltaPayload.cleanUnchanged = true;
        }
        if (chatChanged) {
          deltaPayload.chat = chat;
        } else {
          deltaPayload.chatUnchanged = true;
        }

        const fullMsg = initialTarget ? JSON.stringify(fullPayload) : null;
        // References are indices in the preceding snapshot, even when the 80-row window slides.
        let compactMsg: string | undefined;
        let deltaMsg: string | undefined;
        for (const ws of state.subscribers) {
          if (ws.readyState === WebSocket.OPEN) {
            if (initialTarget && ws === initialTarget && fullMsg !== null) {
              ws.send(fullMsg);
            } else if (chatChanged && previous && chat && previous.source === chat.source &&
                previous.sessionId === chat.sessionId && herdrSockets.get(ws)?.chatDelta) {
              if (!compactMsg) {
                const indices = new Map(previous.messages.map((message, index) => [message.id, index]));
                const messages = chat.messages.map(message => {
                  const index = indices.get(message.id);
                  return index !== undefined && isDeepStrictEqual(previous.messages[index], message) ? index : message;
                });
                compactMsg = JSON.stringify({ ...deltaPayload, chat: undefined,
                  chatDelta: { ...chat, messages, baseRevision: state.revision - 1 } });
              }
              ws.send(compactMsg);
            } else {
              ws.send(deltaMsg ??= JSON.stringify(deltaPayload));
            }
          }
        }
      } else {
        state.unchangedCount += 1;
        if (initialTarget && state.subscribers.has(initialTarget)) {
          sendWsJson(initialTarget, {
            type: 'pane_output',
            machineId: state.machineId,
            paneId: state.paneId,
            ansi: state.lastAnsi,
            clean: state.lastClean,
            inlineImages: state.lastInlineImages,
            chat: state.lastChat,
            revision: state.revision,
            ts: state.lastTs || now,
          });
        }
      }
    } catch {
      state.unchangedCount += 1;
    } finally {
      state.polling = false;
      // A temporary disconnect or a switching menu can end a poll early.
      scheduleAfterPoll(state, changed);
    }
  }

  function scheduleAfterPoll(state: PanePollState, changed: boolean): void {
    if (state.disposed || state.subscribers.size === 0) return;

    if (state.nudgeRequested) {
      scheduleNextPanePoll(state, 40);
      return;
    }

    const active = changed || isPaneActiveAgent(state.machineId, state.paneId);
    const delay = active
      ? pollFastMs
      : Math.min(pollIdleMs, pollFastMs + state.unchangedCount * Math.round((pollIdleMs - pollFastMs) / 4));
    scheduleNextPanePoll(state, Math.max(20, delay));
  }

  function subscribeSocketToPane(ws: WebSocket, paneId: string | null, lines?: number): void {
    const meta = herdrSockets.get(ws);
    if (!meta) return;

    const machineId = meta.machineId;
    const prevPaneId = meta.subscribedPaneId;
    if (prevPaneId && prevPaneId !== paneId) {
      unsubscribeSocketFromPane(ws, machineId, prevPaneId);
    }

    meta.subscribedPaneId = paneId;
    meta.lines = lines;

    if (!paneId || meta.visible === false) return;

    const key = panePollerKey(machineId, paneId);
    let state = panePollers.get(key);
    if (!state) {
      state = {
        machineId,
        paneId,
        subscribers: new Set(),
        ansiLines: 180,
        cleanLines: 240,
        lastAnsi: '',
        lastClean: '',
        lastInlineImages: [],
        lastChat: null,
        revision: 0,
        lastTs: 0,
        unchangedCount: 0,
        timer: null,
        polling: false,
        nudgeRequested: false,
        disposed: false,
      };
      panePollers.set(key, state);
    }

    state.subscribers.add(ws);
    recomputePollerLines(state);

    if (state.revision > 0) {
      // Immediately send cached output to the newly subscribed client
      sendWsJson(ws, {
        type: 'pane_output',
        machineId: state.machineId,
        paneId: state.paneId,
        ansi: state.lastAnsi,
        clean: state.lastClean,
        inlineImages: state.lastInlineImages,
        chat: state.lastChat,
        revision: state.revision,
        ts: state.lastTs,
      });
      nudgePanePoller(machineId, paneId);
    } else {
      void runPanePoll(state, ws);
    }
  }

  function unsubscribeSocketFromPane(ws: WebSocket, machineId: string, paneId: string): void {
    const key = panePollerKey(machineId, paneId);
    const state = panePollers.get(key);
    if (!state) return;
    state.subscribers.delete(ws);
    if (state.subscribers.size === 0) {
      state.disposed = true;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      panePollers.delete(key);
    } else {
      recomputePollerLines(state);
    }
  }

  function nudgePanePoller(machineId: string, paneId: string): void {
    const state = panePollers.get(panePollerKey(machineId, paneId));
    if (!state || state.disposed || state.subscribers.size === 0) return;
    state.unchangedCount = 0;
    if (state.polling) {
      state.nudgeRequested = true;
      return;
    }
    scheduleNextPanePoll(state, 35);
  }

  // Subscribe to MachineManager events (covers both local and remote Herdr clients)
  const onMachinesChanged = (machines: MachineSummary[]) => {
    broadcastAllHerdr({ type: 'machines', machines });
  };
  const onMachineEvent = (machineId: string) => {
    scheduleSnapshotBroadcast(machineId);
  };
  const onMachineConnected = (machineId: string) => {
    broadcastStatusForMachine(machineId);
    scheduleSnapshotBroadcast(machineId);
  };
  const onMachineDisconnected = (machineId: string) => {
    const machine = machineManager.getMachine(machineId);
    if (machine && !machine.isLocal) {
      const mState = getMachineState(machineId);
      mState.cachedSnapshot = null;
      mState.cachedPreviews = {};
      broadcastToMachine(machineId, {
        type: 'snapshot',
        machineId,
        snapshot: null,
        previews: {},
        paneActivity: { ...mState.paneActivity },
        connected: false,
        archivedPaneIds: archiveManager.getArchived(machineId),
      });
    }
    broadcastStatusForMachine(machineId);
  };

  machineManager.on('machines', onMachinesChanged);
  machineManager.on('machine-event', onMachineEvent);
  machineManager.on('machine-connected', onMachineConnected);
  machineManager.on('machine-disconnected', onMachineDisconnected);

  // Subscribe to Tunnel status updates
  const onTunnelStatus = (_status: TunnelStatus) => {
    for (const [ws, meta] of herdrSockets.entries()) {
      sendWsJson(ws, buildStatusPayload(meta.machineId));
    }
  };
  tunnelManager.on('status', onTunnelStatus);

  // /ws/herdr connection handler
  wssHerdr.on('connection', (ws: WebSocket) => {
    const meta: HerdrClientSocketMeta = {
      machineId: 'local',
      subscribedPaneId: null,
      selectSeq: 0,
      pushEndpoint: null,
    };
    herdrSockets.set(ws, meta);

    sendWsJson(ws, {
      type: 'machines',
      machines: machineManager.listMachines(),
    });
    if (!machineManager.hasDiscovered()) {
      void machineManager.refreshMachines();
    }

    void (async () => {
      const localMachine = machineManager.getMachine('local');
      if (!localMachine || !localMachine.client) return;
      const mState = getMachineState('local');
      const { snapshot, previews } = mState.cachedSnapshot
        ? { snapshot: mState.cachedSnapshot, previews: mState.cachedPreviews }
        : await fetchSnapshotAndPreviews(localMachine, localMachine.client, false);
      if (meta.machineId !== 'local' || ws.readyState !== WebSocket.OPEN) return;
      const { autoRestoredPaneIds, archivedPaneIds } = archiveManager.reconcileSnapshot(
        'local',
        snapshot,
      );
      sendWsJson(ws, {
        type: 'snapshot',
        machineId: 'local',
        snapshot,
        previews,
        paneActivity: { ...getMachineState('local').paneActivity },
        connected: localMachine.client.isConnected(),
        archivedPaneIds,
        ...(autoRestoredPaneIds.length > 0 ? { autoRestoredPaneIds } : {}),
      });
      sendWsJson(ws, buildStatusPayload('local'));
    })();

    // Reconnect sends select, subscribe and refresh back-to-back. Frames that
    // follow a select wait for it so they never bind to the previous machine.
    // The outcome never rejects; a newer select supersedes without waiting.
    type SelectionOutcome = { status: 'selected' | 'superseded' } | { status: 'failed'; error: string };
    let pendingSelection: Promise<SelectionOutcome> | null = null;
    // A subscribe that depended on a failed select is not always re-sent by the
    // client (deep link, unchanged pane), so restore it when that machine's
    // select is retried successfully. Superseded subscribes are never kept.
    let retrySubscription: { machineId: string; paneId: string | null; lines?: number } | null = null;
    // Called after a successful snapshot (select or refresh) of the bound machine.
    const restoreRetrySubscription = (machineId: string) => {
      const retry = retrySubscription;
      if (retry?.machineId !== machineId) return;
      retrySubscription = null;
      if (!meta.subscribedPaneId) subscribeSocketToPane(ws, retry.paneId, retry.lines);
    };
    const parseSubscription = (msg: Record<string, unknown>) => ({
      paneId: typeof msg.paneId === 'string' && msg.paneId.length > 0 ? msg.paneId : null,
      lines: typeof msg.lines === 'number' ? msg.lines : undefined,
    });
    const isInputFrame = (type: unknown) =>
      type === 'pane_keys' || type === 'pane_text' || type === 'pane_prompt';
    const formatSocketError = (err: unknown, machineId: string) =>
      err instanceof HerdrRpcError
        ? err.message
        : formatHerdrConnectionError(err, {
            isLocal: machineManager.getMachine(machineId)?.isLocal ?? machineId === 'local',
            session: options.session,
          });
    // Pane input to one machine is sent strictly in arrival order (text before
    // Enter) even while that machine is still connecting. Chains are per machine,
    // so input for a newly selected machine never waits on a slow old one.
    const inputChains = new Map<string, Promise<void>>();
    const sendInput = (
      machineId: string,
      send: (machine: MachineEntry, client: IHerdrClient) => Promise<void>,
    ) => {
      const next = (inputChains.get(machineId) ?? Promise.resolve())
        .then(async () => {
          const { machine, client } = await resolveMachineClient(machineId);
          await send(machine, client);
        })
        .catch((err) => {
          sendWsJson(ws, { type: 'error', machineId, message: formatSocketError(err, machineId) });
        });
      inputChains.set(machineId, next);
      void next.then(() => {
        if (inputChains.get(machineId) === next) inputChains.delete(machineId);
      });
    };

    const handleHerdrMessage = async (raw: RawData) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        sendWsJson(ws, { type: 'error', message: 'Invalid JSON message' });
        return;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        sendWsJson(ws, { type: 'error', message: 'Invalid JSON message' });
        return;
      }

      const type = msg.type;
      if (type === 'client_presence') {
        if (typeof msg.visible === 'boolean' && msg.visible !== meta.visible) {
          const wasHidden = meta.visible === false;
          meta.visible = msg.visible;
          if (meta.subscribedPaneId) {
            if (!msg.visible) unsubscribeSocketFromPane(ws, meta.machineId, meta.subscribedPaneId);
            else if (wasHidden) subscribeSocketToPane(ws, meta.subscribedPaneId, meta.lines);
          }
        }
        if (typeof msg.pushEndpoint === 'string' && msg.pushEndpoint.trim()) {
          meta.pushEndpoint = msg.pushEndpoint.trim();
        } else if (msg.pushEndpoint === null) {
          meta.pushEndpoint = null;
        }
        return;
      }

      if (type === 'select_machine') {
        const requestedId =
          typeof msg.machineId === 'string' && msg.machineId.trim()
            ? msg.machineId.trim()
            : 'local';
        const seq = ++meta.selectSeq;
        const superseded = () => meta.selectSeq !== seq || ws.readyState !== WebSocket.OPEN;
        const bindSocket = (machineId: string) => {
          if (retrySubscription && retrySubscription.machineId !== machineId) retrySubscription = null;
          if (meta.subscribedPaneId && meta.machineId !== machineId) {
            unsubscribeSocketFromPane(ws, meta.machineId, meta.subscribedPaneId);
            meta.subscribedPaneId = null;
          }
          meta.machineId = machineId;
        };

        const selection = (async (): Promise<SelectionOutcome> => {
          let targetMachine: MachineEntry;
          try {
            targetMachine = await resolveMachineEntry(requestedId);
          } catch (err) {
            if (superseded()) return { status: 'superseded' };
            const errMsg = err instanceof Error ? err.message : String(err);
            // Unbind from the previous machine so untargeted frames cannot fall back to it.
            bindSocket(requestedId);
            sendWsJson(ws, { type: 'error', machineId: requestedId, message: errMsg });
            return { status: 'failed', error: errMsg };
          }

          if (superseded()) return { status: 'superseded' };
          bindSocket(targetMachine.id);

          sendWsJson(ws, {
            type: 'status',
            machineId: targetMachine.id,
            herdrConnected: false,
            connecting: true,
            tunnelUrl: tunnelManager.getStatus().url,
          });

          try {
            const client = await machineManager.ensureConnected(targetMachine.id);
            if (superseded()) return { status: 'superseded' };

            const { snapshot, previews, error } = await fetchSnapshotAndPreviews(
              targetMachine,
              client,
              false,
            );
            if (superseded()) return { status: 'superseded' };
            const { autoRestoredPaneIds, archivedPaneIds } = archiveManager.reconcileSnapshot(
              targetMachine.id,
              snapshot,
            );

            sendWsJson(ws, {
              type: 'machines',
              machines: machineManager.listMachines(),
            });
            sendWsJson(ws, {
              type: 'snapshot',
              machineId: targetMachine.id,
              snapshot,
              previews,
              paneActivity: { ...getMachineState(targetMachine.id).paneActivity },
              connected: !error && client.isConnected(),
              archivedPaneIds,
              ...(autoRestoredPaneIds.length > 0 ? { autoRestoredPaneIds } : {}),
            });
            sendWsJson(ws, buildStatusPayload(targetMachine.id));
            // A snapshot error is reported above but is not a usable selection.
            if (error) return { status: 'failed', error };
            restoreRetrySubscription(targetMachine.id);
            return { status: 'selected' };
          } catch (err) {
            if (superseded()) return { status: 'superseded' };
            const errMsg = formatSocketError(err, targetMachine.id);
            sendWsJson(ws, {
              type: 'machines',
              machines: machineManager.listMachines(),
            });
            sendWsJson(ws, {
              type: 'status',
              machineId: targetMachine.id,
              herdrConnected: false,
              connecting: false,
              error: errMsg,
              tunnelUrl: tunnelManager.getStatus().url,
            });
            sendWsJson(ws, {
              type: 'error',
              machineId: targetMachine.id,
              message: errMsg,
            });
            return { status: 'failed', error: errMsg };
          }
        })().catch((err): SelectionOutcome => {
          if (superseded()) return { status: 'superseded' };
          const errMsg = err instanceof Error ? err.message : String(err);
          sendWsJson(ws, { type: 'error', machineId: requestedId, message: errMsg });
          return { status: 'failed', error: errMsg };
        });
        pendingSelection = selection;
        void selection.then(() => {
          if (pendingSelection === selection) pendingSelection = null;
        });
        return;
      }

      const requestedId = typeof msg.machineId === 'string' ? msg.machineId.trim() : '';
      if (pendingSelection) {
        const seq = meta.selectSeq;
        const outcome = await pendingSelection;
        if (ws.readyState !== WebSocket.OPEN) return;
        if (outcome.status !== 'selected' || meta.selectSeq !== seq) {
          // Refresh is dropped silently (the select already sent a snapshot or
          // error). Input is never replayed or rerouted; report it scoped to its
          // target so the client ignores it once it has moved on.
          const targetsFailedMachine =
            !requestedId ||
            requestedId === meta.machineId ||
            machineManager.getMachine(requestedId)?.id === meta.machineId;
          if (
            type === 'subscribe_pane' &&
            outcome.status === 'failed' &&
            meta.selectSeq === seq &&
            targetsFailedMachine
          ) {
            retrySubscription = { machineId: meta.machineId, ...parseSubscription(msg) };
          }
          if (isInputFrame(type)) {
            sendWsJson(ws, {
              type: 'error',
              machineId: requestedId || meta.machineId,
              message:
                outcome.status === 'failed' && meta.selectSeq === seq
                  ? `Input not sent: ${outcome.error}`
                  : 'Input not sent: machine selection changed',
            });
          }
          return;
        }
      }
      if (requestedId && machineManager.getMachine(requestedId)?.id !== meta.machineId) {
        // Explicitly targeted at a machine this socket has left: stale. Subscribe
        // and refresh are dropped silently; input is reported, never rerouted.
        if (isInputFrame(type)) {
          sendWsJson(ws, {
            type: 'error',
            machineId: requestedId,
            message: 'Input not sent: machine is not selected',
          });
        }
        return;
      }

      if (type === 'subscribe_pane') {
        meta.chatDelta = msg.chatDelta === true;
        const { paneId, lines } = parseSubscription(msg);
        retrySubscription = null;
        subscribeSocketToPane(ws, paneId, lines);
        return;
      }

      if (type === 'refresh_snapshot') {
        const currentMachineId = meta.machineId;
        // Any select after dispatch makes this refresh stale, even one that
        // returns to the same machine (A→B→A).
        const dispatchSeq = meta.selectSeq;
        const stale = () => meta.selectSeq !== dispatchSeq || meta.machineId !== currentMachineId;
        void (async () => {
          try {
            const { machine, client } = await resolveMachineClient(currentMachineId);
            const { snapshot, previews, error } = await fetchSnapshotAndPreviews(
              machine,
              client,
              true,
            );
            if (stale() || meta.machineId !== machine.id || ws.readyState !== WebSocket.OPEN) return;
            const { autoRestoredPaneIds, archivedPaneIds } = archiveManager.reconcileSnapshot(
              machine.id,
              snapshot,
            );
            sendWsJson(ws, {
              type: 'snapshot',
              machineId: machine.id,
              snapshot,
              previews,
              paneActivity: { ...getMachineState(machine.id).paneActivity },
              connected: !error && client.isConnected(),
              archivedPaneIds,
              ...(autoRestoredPaneIds.length > 0 ? { autoRestoredPaneIds } : {}),
            });
            if (error) {
              sendWsJson(ws, {
                type: 'machines',
                machines: machineManager.listMachines(),
              });
              sendWsJson(ws, buildStatusPayload(machine.id));
            } else {
              restoreRetrySubscription(machine.id);
            }
          } catch (err) {
            if (stale()) return;
            sendWsJson(ws, {
              type: 'error',
              machineId: currentMachineId,
              message: formatSocketError(err, currentMachineId),
            });
          }
        })();
        return;
      }

      if (type === 'pane_keys') {
        const paneId = typeof msg.paneId === 'string' ? msg.paneId : '';
        const keys = Array.isArray(msg.keys)
          ? msg.keys.filter((k): k is string => typeof k === 'string')
          : [];
        if (!paneId || keys.length === 0) {
          sendWsJson(ws, { type: 'error', message: 'pane_keys requires paneId and keys[]' });
          return;
        }
        sendInput(meta.machineId, async (machine, client) => {
          await client.sendKeys(paneId, keys);
          touchPaneActivity(machine.id, paneId, Date.now());
          nudgePanePoller(machine.id, paneId);
        });
        return;
      }

      if (type === 'pane_text') {
        const paneId = typeof msg.paneId === 'string' ? msg.paneId : '';
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (!paneId) {
          sendWsJson(ws, { type: 'error', message: 'pane_text requires paneId' });
          return;
        }
        sendInput(meta.machineId, async (machine, client) => {
          await client.sendText(paneId, text);
          touchPaneActivity(machine.id, paneId, Date.now());
          nudgePanePoller(machine.id, paneId);
        });
        return;
      }

      if (type === 'pane_prompt') {
        const paneId = typeof msg.paneId === 'string' ? msg.paneId : '';
        const text = typeof msg.text === 'string' ? msg.text : '';
        const useAgentPrompt =
          typeof msg.useAgentPrompt === 'boolean' ? msg.useAgentPrompt : undefined;
        if (!paneId) {
          sendWsJson(ws, { type: 'error', message: 'pane_prompt requires paneId' });
          return;
        }
        sendInput(meta.machineId, async (machine, client) => {
          const { method } = await sendPanePrompt(machine.id, client, paneId, text, useAgentPrompt);
          nudgePanePoller(machine.id, paneId);
          sendWsJson(ws, { type: 'prompt_ack', machineId: machine.id, paneId, ok: true, method });
        });
        return;
      }
    };
    // EventEmitter does not await listeners, so handle rejections explicitly.
    ws.on('message', (raw: RawData) => {
      handleHerdrMessage(raw).catch((err) => {
        sendWsJson(ws, { type: 'error', message: err instanceof Error ? err.message : String(err) });
      });
    });

    ws.on('close', () => {
      const currentMeta = herdrSockets.get(ws);
      if (currentMeta?.subscribedPaneId) {
        unsubscribeSocketFromPane(ws, currentMeta.machineId, currentMeta.subscribedPaneId);
      }
      herdrSockets.delete(ws);
    });
  });

  // TUI on a session: that session's own terminal, sized for the phone while it is open.
  // Needs no node-pty; herdr streams the pane as JSON frames.
  function handlePaneStreamConnection(ws: WebSocket, parsedUrl: URL): void {
    const paneId = parsedUrl.searchParams.get('paneId')?.trim() ?? '';
    const machineParam = parsedUrl.searchParams.get('machine')?.trim() || 'local';
    const cols = Number.parseInt(parsedUrl.searchParams.get('cols') ?? '80', 10);
    const rows = Number.parseInt(parsedUrl.searchParams.get('rows') ?? '24', 10);
    const fail = (message: string) => {
      sendWsJson(ws, { type: 'error', message });
      ws.close(1011, 'Session view unavailable');
    };
    if (!paneId) {
      fail('Pick a session first.');
      return;
    }
    // Pane ids look like w1:p2 (or term_…, or an agent name); herdr would read "-…" as an option.
    if (!/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/.test(paneId)) {
      fail('That session id is not valid.');
      return;
    }
    if (machineParam.toLowerCase() !== 'local' && !machineManager.getMachine(machineParam)?.isLocal) {
      fail('This session is on another machine. Use Herdr TUI to see it.');
      return;
    }

    let stream: PaneStreamHandle;
    try {
      stream = paneStreamFactory({
        paneId,
        cols: Number.isFinite(cols) ? cols : 80,
        rows: Number.isFinite(rows) ? rows : 24,
      });
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
      return;
    }
    activePaneStreams.add(stream);

    // A phone that went away (screen locked, network lost) must not keep the pane at its size.
    // Only the page's own messages count: browsers answer pings even while the page is frozen.
    let lastSeen = Date.now();
    const markSeen = () => {
      lastSeen = Date.now();
    };
    const idleTimer = setInterval(
      () => {
        if (Date.now() - lastSeen > paneIdleTimeoutMs) ws.terminate();
      },
      Math.max(50, Math.min(10_000, Math.floor(paneIdleTimeoutMs / 2))),
    );
    idleTimer.unref();

    sendWsJson(ws, { type: 'ready', pid: stream.pid ?? 0, command: stream.command });
    stream.onOutput((data) => {
      sendWsJson(ws, { type: 'output', data });
    });
    stream.onEnd((end) => {
      clearInterval(idleTimer);
      activePaneStreams.delete(stream);
      const { error, note } = describePaneStreamEnd(end);
      if (error) {
        sendWsJson(ws, { type: 'error', message: error });
      } else {
        sendWsJson(ws, { type: 'exit', exitCode: end.exitCode ?? 0, ...(note ? { reason: note } : {}) });
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, 'Session view ended');
      }
    });

    ws.on('message', (raw: RawData) => {
      markSeen();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === 'input' && typeof msg.data === 'string') {
        stream.write(msg.data);
      } else if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
        stream.resize(msg.cols, msg.rows);
      } else if (
        msg.type === 'scroll' &&
        (msg.direction === 'up' || msg.direction === 'down') &&
        typeof msg.lines === 'number'
      ) {
        stream.scroll(msg.direction, msg.lines);
      }
    });

    const cleanup = () => {
      clearInterval(idleTimer);
      activePaneStreams.delete(stream);
      stream.close();
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  // /ws/pty connection handler
  wssPty.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const parsedUrl = new URL(req.url ?? '/ws/pty', 'http://localhost');
    const cmdParam = parsedUrl.searchParams.get('cmd');
    if (cmdParam === 'pane') {
      handlePaneStreamConnection(ws, parsedUrl);
      return;
    }
    const cmd: 'herdr' | 'shell' | 'attach' =
      cmdParam === 'shell' ? 'shell' : cmdParam === 'attach' ? 'attach' : 'herdr';
    const paneId = parsedUrl.searchParams.get('paneId') ?? undefined;
    const cols = Number.parseInt(parsedUrl.searchParams.get('cols') ?? '80', 10);
    const rows = Number.parseInt(parsedUrl.searchParams.get('rows') ?? '24', 10);
    const machineParam = parsedUrl.searchParams.get('machine')?.trim() || 'local';

    if (!ptyManager.isAvailable()) {
      sendWsJson(ws, { type: 'error', message: 'PTY backend is not available on this host' });
      ws.close(1011, 'PTY unavailable');
      return;
    }

    let remoteTarget: string | undefined;
    let remoteSession: string | undefined;
    if (machineParam.toLowerCase() !== 'local') {
      const machine = machineManager.getMachine(machineParam);
      if (!machine || (!machine.isLocal && !machine.target)) {
        sendWsJson(ws, {
          type: 'error',
          message: `Unknown or unconfigured remote machine: ${machineParam}`,
        });
        ws.close(1011, 'Unknown machine');
        return;
      }
      if (!machine.isLocal) {
        remoteTarget = machine.target;
        remoteSession = machine.session;
      }
    }

    let session;
    try {
      session = ptyManager.spawn({
        cmd,
        paneId,
        cols: Number.isFinite(cols) ? cols : 80,
        rows: Number.isFinite(rows) ? rows : 24,
        ...(remoteTarget ? { remoteTarget, session: remoteSession } : {}),
      });
    } catch (err) {
      sendWsJson(ws, {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
      ws.close(1011, 'PTY spawn failed');
      return;
    }

    sendWsJson(ws, {
      type: 'ready',
      pid: session.pid,
      command: session.command,
    });

    session.onData((data) => {
      sendWsJson(ws, { type: 'output', data });
    });

    session.onExit((exitCode) => {
      sendWsJson(ws, { type: 'exit', exitCode });
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, 'PTY exited');
      }
    });

    ws.on('message', (raw: RawData) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'input' && typeof msg.data === 'string') {
        session.write(msg.data);
      } else if (
        msg.type === 'resize' &&
        typeof msg.cols === 'number' &&
        typeof msg.rows === 'number'
      ) {
        session.resize(msg.cols, msg.rows);
      }
    });

    const cleanup = () => {
      session.kill();
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  function serveStaticFile(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    const resolvedRoot = path.resolve(staticDir);
    let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    try {
      relPath = decodeURIComponent(relPath);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }

    let targetPath = path.resolve(resolvedRoot, relPath);
    if (!targetPath.startsWith(resolvedRoot + path.sep) && targetPath !== resolvedRoot) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    const sendFile = (filePath: string) => {
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (ext === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (pathname.startsWith('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
      const encoding = COMPRESSIBLE_STATIC_EXTS.has(ext)
        ? (resAcceptEncoding.get(res) ?? selectHttpEncoding(req))
        : null;
      if (encoding) {
        res.setHeader('Content-Encoding', encoding);
        res.setHeader('Vary', 'Accept-Encoding');
      }
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath);
      if (encoding) {
        const compressor =
          encoding === 'br'
            ? zlib.createBrotliCompress({
                params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
              })
            : zlib.createGzip({ level: 6 });
        const handleStreamError = () => {
          stream.destroy();
          compressor.destroy();
          if (!res.headersSent) {
            res.removeHeader('Content-Encoding');
            res.statusCode = 500;
            res.end('Internal Server Error');
          } else if (!res.writableEnded) {
            res.destroy();
          }
        };
        stream.on('error', handleStreamError);
        compressor.on('error', handleStreamError);
        res.on('close', () => {
          if (!res.writableEnded) {
            stream.destroy();
            compressor.destroy();
          }
        });
        stream.pipe(compressor).pipe(res);
      } else {
        stream.on('error', () => {
          stream.destroy();
          if (!res.headersSent) {
            res.statusCode = 500;
            res.end('Internal Server Error');
          } else if (!res.writableEnded) {
            res.destroy();
          }
        });
        res.on('close', () => {
          if (!res.writableEnded) {
            stream.destroy();
          }
        });
        stream.pipe(res);
      }
    };

    try {
      if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
        sendFile(targetPath);
        return;
      }
    } catch {
      // Fall through to SPA fallback
    }

    // SPA fallback to index.html for non-API / non-WS GET requests
    const indexPath = path.join(resolvedRoot, 'index.html');
    if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
      sendFile(indexPath);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  }

  async function handleApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;

    // Public endpoints: /api/health and /api/auth/login
    if (method === 'GET' && pathname === '/api/health') {
      let herdrConnected = herdrClient.isConnected();
      let { version, protocol } = herdrClient.getVersionInfo();
      if (!herdrConnected || version === null) {
        try {
          const pingRes = await herdrClient.ping();
          herdrConnected = pingRes.ok;
          if (pingRes.version !== undefined) version = pingRes.version;
          if (pingRes.protocol !== undefined) protocol = pingRes.protocol;
        } catch {
          herdrConnected = herdrClient.isConnected();
        }
      }
      sendJson(res, 200, {
        ok: true,
        herdrConnected,
        version,
        protocol,
        teachingForms: true,
        ptyAvailable: ptyManager.isAvailable(),
        authRequired: authManager.isAuthRequired() && !authManager.isRequestAuthorized(req),
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
        return;
      }
      const token = typeof body.token === 'string' ? body.token : '';
      if (!authManager.verifyToken(token)) {
        sendJson(res, 401, { error: 'Invalid token' });
        return;
      }
      if (authManager.isAuthRequired()) {
        authManager.setAuthCookie(res, token);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // Auth check for all remaining /api/* routes
    if (!authManager.isRequestAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    try {
      if (pathname === '/api/work-map' && (method === 'GET' || method === 'POST')) {
        if (extractRequestedMachineId(url) !== 'local' || req.headers['x-herdr-work-map'] !== '1' ||
            (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') ||
            (method === 'POST' && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))) {
          sendJson(res, 403, { error: 'Local request required' });
          return;
        }
        const submission = method === 'POST' ? await readJsonBody(req, 8192) : undefined;
        if (submission && !validWorkChange(submission)) {
          sendJson(res, 400, { error: 'Invalid work change' });
          return;
        }
        try {
          const snapshot = await herdrClient.getSnapshot();
          if (!snapshot.workspaces.some(workspace => workspace.label === 'WorkAgent')) {
            sendJson(res, 404, { error: 'Workspace unavailable' });
            return;
          }
          sendJson(res, 200, await (options.workMapProvider ?? localWorkMap)(submission));
        } catch (error) {
          if (error instanceof WorkMapConflict) sendJson(res, 409, { error: 'Work changed' });
          else sendJson(res, 503, { error: 'Work map unavailable' });
        }
        return;
      }
      if (method === 'GET' && pathname === '/api/copilot/usage') {
        sendJson(res, 200, await readCopilotUsage());
        return;
      }

      if (method === 'GET' && pathname === '/api/machines') {
        if (url.searchParams.get('refresh') === '1') {
          const machines = await machineManager.refreshMachines();
          sendJson(res, 200, { machines });
          return;
        }
        if (!machineManager.hasDiscovered()) {
          void machineManager.refreshMachines();
        }
        sendJson(res, 200, { machines: machineManager.listMachines() });
        return;
      }

      if (method === 'GET' && pathname === '/api/snapshot') {
        const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url));
        const snapshot = await client.getSnapshot();
        getMachineState(machine.id).cachedSnapshot = snapshot;
        const previews = await refreshPreviews(machine, client, snapshot, false);
        checkPushTransitions(machine.id, snapshot, previews);
        const { archivedPaneIds, autoRestoredPaneIds } = archiveManager.reconcileSnapshot(
          machine.id,
          snapshot,
        );
        sendJson(res, 200, {
          snapshot,
          previews,
          paneActivity: { ...getMachineState(machine.id).paneActivity },
          machineId: machine.id,
          archivedPaneIds,
          autoRestoredPaneIds,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/archived') {
        const machine = await resolveMachineEntry(extractRequestedMachineId(url));
        sendJson(res, 200, {
          machineId: machine.id,
          archivedPaneIds: archiveManager.getArchived(machine.id),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/push/config') {
        sendJson(res, 200, {
          supported: true,
          publicKey: pushManager.getPublicKey(),
          subscriptionCount: pushManager.getSubscriptionCount(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/push/subscribe') {
        const body = await readJsonBody(req);
        const rawSub = body.subscription;
        if (!rawSub || typeof rawSub !== 'object' || Array.isArray(rawSub)) {
          sendJson(res, 400, { error: 'subscription object is required' });
          return;
        }
        const subObj = rawSub as Record<string, unknown>;
        const rawKeys = subObj.keys as Record<string, unknown> | undefined;
        const subscription: PushSubscriptionInput = {
          endpoint: typeof subObj.endpoint === 'string' ? subObj.endpoint : '',
          keys: {
            p256dh: typeof rawKeys?.p256dh === 'string' ? rawKeys.p256dh : '',
            auth: typeof rawKeys?.auth === 'string' ? rawKeys.auth : '',
          },
        };
        const prefsPatch = parsePushPreferencesPatch(body.prefs);
        const userAgent =
          typeof body.userAgent === 'string'
            ? body.userAgent
            : typeof req.headers['user-agent'] === 'string'
              ? req.headers['user-agent']
              : undefined;
        const prefs = pushManager.upsertSubscription(subscription, prefsPatch, userAgent);
        sendJson(res, 200, { ok: true, prefs });
        return;
      }

      if (method === 'POST' && pathname === '/api/push/preferences') {
        const body = await readJsonBody(req);
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
        if (!endpoint) {
          sendJson(res, 400, { error: 'endpoint (string) is required' });
          return;
        }
        if (!body.prefs || typeof body.prefs !== 'object' || Array.isArray(body.prefs)) {
          sendJson(res, 400, { error: 'prefs object is required' });
          return;
        }
        const prefs = pushManager.updatePreferences(
          endpoint,
          parsePushPreferencesPatch(body.prefs),
        );
        if (!prefs) {
          sendJson(res, 404, { error: 'Push subscription not found' });
          return;
        }
        sendJson(res, 200, { ok: true, prefs });
        return;
      }

      if (method === 'POST' && pathname === '/api/push/unsubscribe') {
        const body = await readJsonBody(req);
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
        if (!endpoint) {
          sendJson(res, 400, { error: 'endpoint (string) is required' });
          return;
        }
        pushManager.removeSubscription(endpoint);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/push/test') {
        const body = await readJsonBody(req);
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
        if (!endpoint) {
          sendJson(res, 400, { error: 'endpoint (string) is required' });
          return;
        }
        await pushManager.sendTestNotification(endpoint);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/image') {
        const rawPath = url.searchParams.get('path') ?? '';
        const cwd = url.searchParams.get('cwd') ?? undefined;
        if (!rawPath.trim()) {
          sendJson(res, 400, { error: 'path query parameter is required' });
          return;
        }
        const resolved = resolveImagePath(rawPath, cwd);
        if (!resolved) {
          sendJson(res, 403, { error: 'Unsupported or invalid image path' });
          return;
        }
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(resolved);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            sendJson(res, 404, { error: 'Image not found' });
            return;
          }
          sendJson(res, 403, { error: 'Unable to access image path' });
          return;
        }
        if (!stat.isFile()) {
          sendJson(res, 403, { error: 'Path is not a regular file' });
          return;
        }
        if (stat.size > MAX_SERVE_IMAGE_BYTES) {
          sendJson(res, 413, { error: 'Image exceeds maximum allowed size (25MB)' });
          return;
        }
        const mimeType = getImageMimeType(resolved);
        if (!mimeType) {
          sendJson(res, 403, { error: 'Unsupported image extension' });
          return;
        }
        const data = await fs.promises.readFile(resolved);
        res.statusCode = 200;
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Length', String(data.length));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, max-age=15');
        if (path.extname(resolved).toLowerCase() === '.svg') {
          res.setHeader(
            'Content-Security-Policy',
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
          );
        }
        res.end(data);
        return;
      }

      if (method === 'POST' && pathname === '/api/images/check') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.candidates)) {
          sendJson(res, 400, { error: 'candidates (string[]) is required' });
          return;
        }
        const candidates = body.candidates.filter((c): c is string => typeof c === 'string');
        const cwd = typeof body.cwd === 'string' ? body.cwd : undefined;
        const existing = await checkExistingImages(candidates, cwd);
        sendJson(res, 200, { existing });
        return;
      }

      if (method === 'POST' && pathname === '/api/upload') {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req, 20 * 1024 * 1024);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Invalid body';
          const status = message.toLowerCase().includes('too large') ? 413 : 400;
          sendJson(res, status, { error: message });
          return;
        }
        const name = typeof body.name === 'string' ? body.name : 'image';
        const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl : '';
        if (!dataUrl) {
          sendJson(res, 400, { error: 'dataUrl (string) is required' });
          return;
        }
        const saved = await saveUploadedImage(name, dataUrl);
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      if (method === 'GET' && pathname === '/api/tunnel') {
        sendJson(res, 200, tunnelManager.getStatus());
        return;
      }

      if (method === 'POST' && pathname === '/api/tunnel/start') {
        const body = await readJsonBody(req);
        const anonymous = body.anonymous === true;
        if (anonymous && !authManager.isAuthRequired()) {
          // Anyone with the link could otherwise open a shell on this computer.
          sendJson(res, 409, {
            error: 'An anonymous tunnel needs an access token. Restart herdr-mobile with --public (it creates one) or --token.',
          });
          return;
        }
        const status = await tunnelManager.start(anonymous);
        sendJson(res, 200, status);
        return;
      }

      if (method === 'POST' && pathname === '/api/tunnel/stop') {
        const status = await tunnelManager.stop();
        sendJson(res, 200, status);
        return;
      }

      if (method === 'GET' && pathname === '/api/agents') {
        const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url));
        const mState = getMachineState(machine.id);
        let snap = mState.cachedSnapshot;
        if (!snap) {
          try {
            snap = await client.getSnapshot();
            mState.cachedSnapshot = snap;
          } catch {
            snap = null;
          }
        }
        const agents = await discoverMachineAgents({
          machineId: machine.id,
          isLocal: machine.isLocal,
          client,
          snapshot: snap,
        });
        sendJson(res, 200, { machineId: machine.id, agents });
        return;
      }

      if (method === 'GET' && pathname === '/api/commands') {
        const { machine } = await resolveMachineClient(extractRequestedMachineId(url));
        const agent = (url.searchParams.get('agent') ?? '').trim();
        const cwd = (url.searchParams.get('cwd') ?? '').trim();
        const commands = await discoverAgentCommands({
          agent,
          cwd,
          includeLocalSkills: machine.isLocal,
        });
        sendJson(res, 200, { machineId: machine.id, agent, commands });
        return;
      }

      if (method === 'GET' && pathname === '/api/folders') {
        const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url));
        const mState = getMachineState(machine.id);
        let snap = mState.cachedSnapshot;
        if (!snap) {
          try {
            snap = await client.getSnapshot();
            mState.cachedSnapshot = snap;
          } catch {
            snap = null;
          }
        }
        const folders = machine.isLocal
          ? await collectFolders(snap)
          : await machineManager.getRemoteFolders(machine.id, snap);
        sendJson(res, 200, { folders });
        return;
      }

      if (method === 'POST' && pathname === '/api/session/create') {
        const body = await readJsonBody(req);
        const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
        const rawMode = typeof body.mode === 'string' ? body.mode : 'tab';
        const mode: 'tab' | 'workspace' | 'split' =
          rawMode === 'workspace' || rawMode === 'split' ? rawMode : 'tab';
        const targetPaneId = typeof body.targetPaneId === 'string' && body.targetPaneId.trim()
          ? body.targetPaneId.trim()
          : undefined;
        const direction: 'right' | 'down' = body.direction === 'down' ? 'down' : 'right';
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
        const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : undefined;
        let agentKind: string | undefined;
        if (body.agentKind !== undefined && body.agentKind !== null && body.agentKind !== '') {
          if (typeof body.agentKind !== 'string') {
            sendJson(res, 400, { error: 'Invalid agentKind' });
            return;
          }
          const rawAgentKind = body.agentKind.trim().toLowerCase();
          if (rawAgentKind) {
            if (!isSafeAgentKind(rawAgentKind)) {
              sendJson(res, 400, { error: 'Invalid agentKind' });
              return;
            }
            agentKind = rawAgentKind;
          }
        }
        const args = Array.isArray(body.args)
          ? body.args.filter((a): a is string => typeof a === 'string')
          : undefined;

        if (mode === 'split' && !targetPaneId) {
          sendJson(res, 400, { error: 'targetPaneId is required when mode is split' });
          return;
        }

        let workspaceId: string | null = null;
        let tabId: string | null = null;
        let paneId: string | null = null;

        if (mode === 'workspace') {
          const result = await client.createWorkspace({
            cwd,
            label,
            focus: false,
          });
          workspaceId = result.workspaceId;
          tabId = result.tabId;
          paneId = result.paneId;
        } else if (mode === 'split') {
          const result = await client.splitPane(targetPaneId!, {
            direction,
            cwd,
            focus: false,
          });
          paneId = result.paneId;
        } else {
          workspaceId = await resolveTabWorkspace(client, body.workspaceId, cwd) ?? null;
          if (!workspaceId) {
            sendJson(res, 409, { error: 'Choose an available workspace or create a new one.' });
            return;
          }
          // Keep unnamed tabs eligible for Herdr's automatic title plugins.
          const result = await client.createTab({
            workspace_id: workspaceId,
            cwd,
            label,
            focus: false,
          });
          tabId = result.tabId;
          paneId = result.paneId;
        }

        let agentStarted = false;
        if (paneId && agentKind && agentKind !== 'shell') {
          const uniqueName = `${agentKind}-${Date.now().toString(36).slice(-5)}`;
          if (agentStartDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, agentStartDelayMs));
          }
          try {
            await client.startAgent({
              pane_id: paneId,
              kind: agentKind,
              name: uniqueName,
              args,
            });
            agentStarted = true;
          } catch {
            if (agentKind === 'claude' || agentKind === 'codex') {
              sendJson(res, 409, { error: 'Could not confirm agent startup. Check the terminal before retrying.' });
              return;
            }
            try {
              const commandLine = [agentKind, ...(args ?? [])].join(' ');
              await client.sendText(paneId, commandLine);
              await client.sendKeys(paneId, ['enter']);
              agentStarted = true;
            } catch {
              agentStarted = false;
            }
          }
          nudgePanePoller(machine.id, paneId);
        }

        if (paneId) {
          touchPaneActivity(machine.id, paneId, Date.now());
        }

        await broadcastSnapshot(machine.id, false);
        sendJson(res, 200, {
          ok: true,
          workspaceId,
          tabId,
          paneId,
          agentStarted,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/tab/create') {
        const body = await readJsonBody(req);
        const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
        const cwd = typeof body.cwd === 'string' ? body.cwd : undefined;
        const workspaceId = await resolveTabWorkspace(client, body.workspaceId, cwd);
        if (!workspaceId) {
          sendJson(res, 409, { error: 'Choose an available workspace or create a new one.' });
          return;
        }
        const result = await client.createTab({
          workspace_id: workspaceId,
          cwd,
          label: typeof body.label === 'string' ? body.label : undefined,
          focus: body.focus === true,
        });
        scheduleSnapshotBroadcast(machine.id);
        sendJson(res, 200, { ok: true, tabId: result.tabId, paneId: result.paneId });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspace/create') {
        const body = await readJsonBody(req);
        const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
        const result = await client.createWorkspace({
          cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
          label: typeof body.label === 'string' ? body.label : undefined,
          focus: body.focus === true,
        });
        scheduleSnapshotBroadcast(machine.id);
        sendJson(res, 200, {
          ok: true,
          workspaceId: result.workspaceId,
          tabId: result.tabId,
          paneId: result.paneId,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/agent/start') {
        const body = await readJsonBody(req);
        const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
        const paneId = typeof body.paneId === 'string' ? body.paneId : '';
        const kind = typeof body.kind === 'string' ? body.kind : '';
        if (!paneId || !kind) {
          sendJson(res, 400, { error: 'paneId and kind are required' });
          return;
        }
        const args = Array.isArray(body.args)
          ? body.args.filter((a): a is string => typeof a === 'string')
          : undefined;
        await client.startAgent({
          pane_id: paneId,
          kind,
          name: typeof body.name === 'string' && body.name.length > 0 ? body.name : kind,
          args,
        });
        scheduleSnapshotBroadcast(machine.id);
        nudgePanePoller(machine.id, paneId);
        sendJson(res, 200, { ok: true });
        return;
      }

      // /api/pane/:paneId/:action
      const paneMatch = /^\/api\/pane\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (paneMatch) {
        const paneId = decodeURIComponent(paneMatch[1]);
        const action = paneMatch[2];

        const report = method === 'POST' && action === 'report';
        const teaching = method === 'POST' && action === 'teaching';
        if ((method === 'GET' && action === 'messages') || report || teaching) {
          const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url));
          let pane = findPaneInSnapshot(machine.id, paneId);
          if (!pane) {
            try {
              getMachineState(machine.id).cachedSnapshot = await client.getSnapshot();
              pane = findPaneInSnapshot(machine.id, paneId);
            } catch {
              // Ignore snapshot refresh failure
            }
          }
          let visibleText: string | undefined;
          if (isCodexOrCopilotWithoutSession(pane)) {
            try {
              visibleText = await client.readPane(paneId, {
                source: 'visible',
                format: 'text',
                strip_ansi: true,
              });
            } catch {
              // Ignore pane read failure
            }
          }
          const chat = await readTranscriptForMachine(machine, pane, visibleText);
          if (teaching) {
            const body = await readJsonBody(req, 8192);
            if (!machine.isLocal || !hasTeachingLink(chat, body)) {
              sendJson(res, 404, { error: 'Review unavailable' });
              return;
            }
            if (body.submission !== undefined && !validSubmission(body.submission)) {
              sendJson(res, 400, { error: 'Invalid answer' });
              return;
            }
            try {
              const result = await (options.teachingProvider ?? localTeaching)(body.submission);
              sendJson(res, 200, result);
            } catch (error) {
              if (error instanceof TeachingConflict) sendJson(res, 409, { error: 'Question changed' });
              else sendJson(res, 503, { error: 'Review unavailable' });
            }
          } else if (report) {
            const body = await readJsonBody(req, 4096);
            const markdown = machine.isLocal ? await readLocalReport(chat, body) : null;
            if (!markdown) sendJson(res, 404, { error: 'Report unavailable' });
            else sendJson(res, 200, { markdown });
          } else {
            sendJson(res, 200, { chat: readerChat(chat) });
          }
          return;
        }

        if (method === 'GET' && action === 'read') {
          const { client } = await resolveMachineClient(extractRequestedMachineId(url));
          const sourceParam = (url.searchParams.get('source') ?? 'recent_unwrapped') as PaneReadSource;
          const formatParam = (url.searchParams.get('format') ?? 'text') as PaneReadFormat;
          const source: PaneReadSource = VALID_READ_SOURCES.has(sourceParam)
            ? sourceParam
            : 'recent_unwrapped';
          const format: PaneReadFormat = VALID_READ_FORMATS.has(formatParam) ? formatParam : 'text';
          const linesRaw = Number.parseInt(url.searchParams.get('lines') ?? '200', 10);
          const lines = Number.isFinite(linesRaw) && linesRaw > 0 ? Math.min(linesRaw, 5000) : 200;
          const stripParam = url.searchParams.get('strip_ansi');
          const strip_ansi =
            stripParam === 'true' ? true : stripParam === 'false' ? false : format !== 'ansi';
          // A visible read without an explicit `lines` is the exact read the live view polls
          // (no lines, so Herdr never scrolls the pane): answers re-check a menu against it.
          const omitLines = source === 'visible' && !url.searchParams.has('lines');

          const text = await client.readPane(paneId, {
            source,
            format,
            strip_ansi,
            ...(omitLines ? {} : { lines }),
          });
          sendJson(res, 200, { text, paneId, source, format });
          return;
        }

        if (method === 'POST' && action === 'prompt') {
          const body = await readJsonBody(req);
          if (typeof body.text !== 'string') {
            sendJson(res, 400, { error: 'text (string) is required' });
            return;
          }
          const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
          const useAgentPrompt =
            typeof body.useAgentPrompt === 'boolean' ? body.useAgentPrompt : undefined;
          let result: Awaited<ReturnType<typeof sendPanePrompt>>;
          try {
            result = await sendPanePrompt(
              machine.id,
              client,
              paneId,
              body.text,
              useAgentPrompt,
              body.onlyWhenReady === true,
              body.expectedAgent === 'claude' || body.expectedAgent === 'codex' ? body.expectedAgent : undefined,
              typeof body.sideChatId === 'string' ? body.sideChatId : undefined,
            );
          } catch (err) {
            if (err instanceof AgentNotReadyError) {
              sendJson(res, 409, { error: err.message });
              return;
            }
            throw err;
          }
          nudgePanePoller(machine.id, paneId);
          sendJson(res, 200, { ok: true, method: result.method });
          return;
        }

        if (method === 'POST' && action === 'side-chat') {
          const body = await readJsonBody(req);
          const { target, sessionId } = body;
          if ((target !== 'main' && target !== 'side' && target !== 'close') ||
              typeof sessionId !== 'string' || !sessionId) {
            sendJson(res, 400, { error: 'Invalid side chat action' });
            return;
          }
          const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
          const key = panePollerKey(machine.id, paneId);
          if (!machine.isLocal || pendingCodexActions.has(key)) {
            sendJson(res, 409, { error: 'Cannot switch chats right now' });
            return;
          }
          pendingCodexActions.add(key);
          try {
            const pane = (await client.getSnapshot()).panes.find(p => (p.pane_id ?? p.id) === paneId);
            const screen = await client.readPane(paneId, { source: 'visible', format: 'text', strip_ansi: true });
            const chat = pane && codexPaneAgentName(pane) ? await readTranscriptForMachine(machine, pane, screen) : null;
            if (chat?.sessionId !== sessionId || Boolean(chat.sideChat) !== (target !== 'side') ||
                !await switchCodexChat(client, paneId, target, screen)) {
              sendJson(res, 409, { error: 'Could not confirm the switch in Codex' });
              return;
            }
            sendJson(res, 200, { ok: true });
          } finally {
            pendingCodexActions.delete(key);
            nudgePanePoller(machine.id, paneId);
          }
          return;
        }

        if (method === 'POST' && action === 'answer') {
          const body = await readJsonBody(req);
          const { title, labels, index } = body;
          if (typeof title !== 'string' || !title.trim() || !Array.isArray(labels) ||
              !labels.length || labels.length > 50 || !labels.every((v) => typeof v === 'string' && v.trim()) ||
              typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= labels.length) {
            sendJson(res, 400, { error: 'Invalid question or option' });
            return;
          }
          const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
          const key = panePollerKey(machine.id, paneId);
          if (pendingCodexActions.has(key)) {
            sendJson(res, 409, { error: 'Another answer is pending' });
            return;
          }
          pendingCodexActions.add(key);
          try {
            if (!await answerCodexQuestion(client, paneId, title, labels, index)) {
              sendJson(res, 409, { error: 'Could not confirm the selection in Codex' });
              return;
            }
            touchPaneActivity(machine.id, paneId);
            nudgePanePoller(machine.id, paneId);
            sendJson(res, 200, { ok: true });
          } finally {
            pendingCodexActions.delete(key);
          }
          return;
        }

        if (method === 'POST' && action === 'keys') {
          const body = await readJsonBody(req);
          const keys = Array.isArray(body.keys)
            ? body.keys.filter((k): k is string => typeof k === 'string')
            : null;
          if (!keys || keys.length === 0) {
            sendJson(res, 400, { error: 'keys (non-empty string[]) is required' });
            return;
          }
          const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
          await client.sendKeys(paneId, keys);
          touchPaneActivity(machine.id, paneId, Date.now());
          nudgePanePoller(machine.id, paneId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && action === 'text') {
          const body = await readJsonBody(req);
          if (typeof body.text !== 'string') {
            sendJson(res, 400, { error: 'text (string) is required' });
            return;
          }
          const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
          await client.sendText(paneId, body.text);
          touchPaneActivity(machine.id, paneId, Date.now());
          nudgePanePoller(machine.id, paneId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && action === 'focus') {
          const body = await readJsonBody(req);
          const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
          await client.focusPane(paneId);
          touchPaneActivity(machine.id, paneId, Date.now());
          scheduleSnapshotBroadcast(machine.id);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && action === 'split') {
          const body = await readJsonBody(req);
          const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
          const direction = body.direction === 'down' ? 'down' : 'right';
          const result = await client.splitPane(paneId, {
            direction,
            cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
            focus: typeof body.focus === 'boolean' ? body.focus : undefined,
          });
          touchPaneActivity(machine.id, paneId, Date.now());
          if (result.paneId) {
            touchPaneActivity(machine.id, result.paneId, Date.now());
          }
          scheduleSnapshotBroadcast(machine.id);
          sendJson(res, 200, { ok: true, paneId: result.paneId });
          return;
        }

        if (method === 'POST' && action === 'close') {
          const body = await readJsonBody(req);
          const { machine, client } = await resolveMachineClient(extractRequestedMachineId(url, body));
          await client.closePane(paneId);
          scheduleSnapshotBroadcast(machine.id);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // /api/panes/:paneId/:action
      const panesMatch = /^\/api\/panes\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (panesMatch) {
        const paneId = decodeURIComponent(panesMatch[1]);
        const action = panesMatch[2];

        if (method === 'POST' && action === 'archive') {
          const body = await readJsonBody(req);
          if (body.archived !== undefined && typeof body.archived !== 'boolean') {
            sendJson(res, 400, { error: 'archived must be a boolean' });
            return;
          }
          const archived = body.archived === undefined ? true : body.archived;
          // Optional opaque client operation ID, echoed on the broadcast so the issuing
          // client can retire exactly that pending intent. Ignored if malformed.
          const opId =
            typeof body.opId === 'string' && body.opId.length > 0 && body.opId.length <= 64
              ? body.opId
              : undefined;
          const machine = await resolveMachineEntry(extractRequestedMachineId(url, body));
          const mid = machine.id;
          const cachedSnap = getMachineState(mid).cachedSnapshot;
          const cachedPane = cachedSnap?.panes.find((p) => (p.pane_id ?? p.id) === paneId);
          const cachedAgent = cachedSnap?.agents.find((a) => a.pane_id === paneId);
          const currentStatus =
            cachedPane?.agent_status ?? cachedAgent?.agent_status ?? cachedAgent?.status;
          const { archivedPaneIds } = archiveManager.setArchived(
            mid,
            paneId,
            archived,
            currentStatus,
          );
          broadcastToMachine(mid, {
            type: 'archived_changed',
            machineId: mid,
            archivedPaneIds,
            ...(opId ? { opId, paneId } : {}),
          });
          sendJson(res, 200, { ok: true, machineId: mid, archivedPaneIds });
          return;
        }

        if (method === 'POST' && action === 'rename') {
          const body = await readJsonBody(req);
          const trimmedLabel = typeof body.label === 'string' ? body.label.trim() : '';
          if (!trimmedLabel) {
            sendJson(res, 400, { error: 'label (non-empty string) is required' });
            return;
          }
          const { machine, client } = await resolveMachineClient(
            extractRequestedMachineId(url, body),
          );
          let tabId =
            typeof body.tabId === 'string' && body.tabId.trim() ? body.tabId.trim() : undefined;
          if (!tabId) {
            let pane = findPaneInSnapshot(machine.id, paneId);
            if (!pane && !getMachineState(machine.id).cachedSnapshot) {
              try {
                getMachineState(machine.id).cachedSnapshot = await client.getSnapshot();
                pane = findPaneInSnapshot(machine.id, paneId);
              } catch {
                // Ignore snapshot refresh failure
              }
            }
            if (typeof pane?.tab_id === 'string' && pane.tab_id.trim()) {
              tabId = pane.tab_id.trim();
            }
          }

          if (tabId && typeof client.renameTab === 'function') {
            try {
              await client.renameTab(tabId, trimmedLabel);
            } catch (err) {
              if (typeof client.renamePane === 'function') {
                await client.renamePane(paneId, trimmedLabel);
              } else {
                throw err;
              }
            }
          } else if (typeof client.renamePane === 'function') {
            await client.renamePane(paneId, trimmedLabel);
          } else {
            sendJson(res, 501, { error: 'Rename is not supported by Herdr client' });
            return;
          }

          scheduleSnapshotBroadcast(machine.id);
          sendJson(res, 200, { ok: true, label: trimmedLabel });
          return;
        }
      }

      sendJson(res, 404, { error: 'API route not found' });
    } catch (err) {
      if (err instanceof PushError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof ImageUploadError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof UnknownMachineError) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      const statusCode = err instanceof HerdrRpcError ? 502 : 500;
      const code = err instanceof HerdrRpcError ? err.code : undefined;
      const requestedMachineId = extractRequestedMachineId(url);
      const isLocal =
        machineManager.getMachine(requestedMachineId)?.isLocal ?? requestedMachineId === 'local';
      sendJson(res, statusCode, {
        error:
          err instanceof HerdrRpcError
            ? err.message
            : formatHerdrConnectionError(err, { isLocal, session: options.session }),
        ...(code ? { code } : {}),
      });
    }
  }

  /** The path the router will use, so the guard checks exactly that; null when unparseable. */
  function parseRequestUrl(rawUrl: string | undefined): URL | null {
    try {
      return new URL(rawUrl ?? '/', 'http://localhost');
    } catch {
      return null;
    }
  }

  const server = http.createServer((req, res) => {
    resAcceptEncoding.set(res, selectHttpEncoding(req));
    // Never inside another site's frame (clickjacking the approval buttons).
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    const url = parseRequestUrl(req.url);
    if (!url) {
      sendJson(res, 400, { error: 'Bad request' });
      return;
    }
    const pathname = url.pathname;
    const verdict = requestGuard.check(req, 'http', pathname);
    if (!verdict.ok) {
      sendJson(res, verdict.status, { error: verdict.reason });
      return;
    }

    if (pathname.startsWith(DAILY_PREFIX)) {
      if (!authManager.isRequestAuthorized(req)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      void proxyDaily(req, res, url, dailyPort);
      return;
    }

    if (pathname.startsWith('/api/')) {
      void handleApiRequest(req, res, url);
      return;
    }

    if (pathname.startsWith('/ws/')) {
      sendJson(res, 426, { error: 'WebSocket upgrade required' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    serveStaticFile(req, res, pathname);
  });

  server.on('upgrade', (req, socket, head) => {
    const url = parseRequestUrl(req.url);
    if (!url) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const pathname = url.pathname;
    // Browsers let any page open a WebSocket to 127.0.0.1: refuse other websites first.
    const verdict = requestGuard.check(req, 'upgrade', pathname);
    if (!verdict.ok) {
      socket.write(`HTTP/1.1 ${verdict.status} Forbidden\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }

    if (!authManager.isRequestAuthorized(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (pathname === '/ws/herdr') {
      wssHerdr.handleUpgrade(req, socket, head, (ws) => {
        wssHerdr.emit('connection', ws, req);
      });
      return;
    }

    if (pathname === '/ws/pty') {
      wssPty.handleUpgrade(req, socket, head, (ws) => {
        wssPty.emit('connection', ws, req);
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  async function start(): Promise<{ host: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          boundPort = addr.port;
          const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
          tunnelManager.setPort(boundPort, `http://${displayHost}:${boundPort}`);
        }
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(configuredPort, host);
    });

    if (autoConnectHerdr) {
      herdrClient.startEventStream();
      const localMachine = machineManager.getMachine('local');
      if (localMachine && localMachine.client) {
        void fetchSnapshotAndPreviews(localMachine, localMachine.client, false);
      }
    }

    if (shouldDiscoverMachines) {
      void machineManager.refreshMachines();
    }

    // Soft periodic preview refresh when clients are connected
    periodicPreviewTimer = setInterval(() => {
      if (herdrSockets.size === 0) return;
      const activeMachineIds = new Set<string>();
      for (const meta of herdrSockets.values()) {
        activeMachineIds.add(meta.machineId);
      }
      for (const machineId of activeMachineIds) {
        const machine = machineManager.getMachine(machineId);
        const mState = machineStates.get(machineId);
        if (!machine || !machine.client || !mState?.cachedSnapshot) continue;
        const client = machine.client;
        const snap = mState.cachedSnapshot;
        void refreshPreviews(machine, client, snap, false).then((previews) => {
          if (mState.cachedSnapshot !== snap) return;
          checkPushTransitions(machineId, snap, previews);
          broadcastToMachine(machineId, {
            type: 'snapshot',
            machineId,
            snapshot: mState.cachedSnapshot,
            previews,
            paneActivity: { ...mState.paneActivity },
            connected: client.isConnected(),
            archivedPaneIds: archiveManager.getArchived(machineId),
          });
        });
      }
    }, Math.max(previewRefreshMs, 1000));
    periodicPreviewTimer.unref();

    // Fallback snapshot sync when Herdr event stream is down
    fallbackSnapshotTimer = setInterval(() => {
      if (herdrSockets.size === 0) return;
      const activeMachineIds = new Set<string>();
      for (const meta of herdrSockets.values()) {
        activeMachineIds.add(meta.machineId);
      }
      for (const machineId of activeMachineIds) {
        const machine = machineManager.getMachine(machineId);
        const client = machine?.client;
        if (!machine || !client || client.isConnected()) continue;
        void fetchSnapshotAndPreviews(machine, client, false).then(({ snapshot, previews }) => {
          if (snapshot) {
            const { autoRestoredPaneIds, archivedPaneIds } = archiveManager.reconcileSnapshot(
              machineId,
              snapshot,
            );
            broadcastToMachine(machineId, {
              type: 'snapshot',
              machineId,
              snapshot,
              previews,
              paneActivity: { ...getMachineState(machineId).paneActivity },
              connected: client.isConnected(),
              archivedPaneIds,
              ...(autoRestoredPaneIds.length > 0 ? { autoRestoredPaneIds } : {}),
            });
          }
        });
      }
    }, 5000);
    fallbackSnapshotTimer.unref();

    // Background agent transition watcher when push subscribers are active
    // (runs even when iPhone is locked and 0 WebSockets are connected)
    pushWatchTimer = setInterval(() => {
      if (!pushManager.hasActiveSubscribers()) return;
      const watchedMachineIds = new Set<string>(['local']);
      for (const summary of machineManager.listMachines()) {
        if (summary.connected) {
          watchedMachineIds.add(summary.id);
        }
      }
      for (const machineId of watchedMachineIds) {
        const machine = machineManager.getMachine(machineId);
        const client = machine?.client;
        if (!machine || !client) continue;
        void fetchSnapshotAndPreviews(machine, client, false).then(({ snapshot }) => {
          const { changed, autoRestoredPaneIds, archivedPaneIds } =
            archiveManager.reconcileSnapshot(machineId, snapshot);
          if (changed) {
            broadcastToMachine(machineId, {
              type: 'archived_changed',
              machineId,
              archivedPaneIds,
              autoRestoredPaneIds,
            });
          }
        });
      }
    }, 4000);
    pushWatchTimer.unref();

    // Keep WebSockets alive through DevTunnel / mobile NAT proxies
    wsHeartbeatTimer = setInterval(() => {
      for (const ws of wssHerdr.clients) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }
      for (const ws of wssPty.clients) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }
    }, 25_000);
    wsHeartbeatTimer.unref();

    return { host, port: boundPort };
  }

  async function close(): Promise<void> {
    for (const mState of machineStates.values()) {
      if (mState.snapshotDebounceTimer) {
        clearTimeout(mState.snapshotDebounceTimer);
        mState.snapshotDebounceTimer = null;
      }
    }
    if (periodicPreviewTimer) {
      clearInterval(periodicPreviewTimer);
      periodicPreviewTimer = null;
    }
    if (fallbackSnapshotTimer) {
      clearInterval(fallbackSnapshotTimer);
      fallbackSnapshotTimer = null;
    }
    if (pushWatchTimer) {
      clearInterval(pushWatchTimer);
      pushWatchTimer = null;
    }
    if (wsHeartbeatTimer) {
      clearInterval(wsHeartbeatTimer);
      wsHeartbeatTimer = null;
    }

    for (const state of panePollers.values()) {
      state.disposed = true;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    panePollers.clear();

    machineManager.off('machines', onMachinesChanged);
    machineManager.off('machine-event', onMachineEvent);
    machineManager.off('machine-connected', onMachineConnected);
    machineManager.off('machine-disconnected', onMachineDisconnected);
    machineManager.closeAll();

    herdrClient.stopEventStream();

    tunnelManager.off('status', onTunnelStatus);
    await tunnelManager.stop();

    // Give every pane shown on a phone its normal size back.
    for (const stream of activePaneStreams) {
      stream.close();
    }
    activePaneStreams.clear();
    ptyManager.killAll();

    for (const ws of wssHerdr.clients) {
      ws.terminate();
    }
    for (const ws of wssPty.clients) {
      ws.terminate();
    }
    wssHerdr.close();
    wssPty.close();

    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  }

  return {
    server,
    wssHerdr,
    wssPty,
    herdrClient,
    machineManager,
    ptyManager,
    tunnelManager,
    pushManager,
    archiveManager,
    authManager,
    start,
    close,
    getPort: () => boundPort,
  };
}
