import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentManifestEntry,
  AgentStartOptions,
  HerdrAgent,
  HerdrEvent,
  HerdrSnapshot,
  IHerdrClient,
  PaneReadOptions,
  PaneSplitOptions,
  TabCreateOptions,
  WorkspaceCreateOptions,
} from './types.js';

export const HERDR_EVENT_SUBSCRIPTIONS = [
  'workspace.created',
  'workspace.updated',
  'workspace.closed',
  'workspace.renamed',
  'workspace.focused',
  'tab.created',
  'tab.closed',
  'tab.focused',
  'tab.renamed',
  'pane.created',
  'pane.closed',
  'pane.updated',
  'pane.focused',
  'pane.moved',
  'pane.exited',
  'pane.agent_detected',
  'layout.updated',
] as const;

export class HerdrRpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HerdrRpcError';
    this.code = code;
  }
}

export interface HerdrClientOptions {
  socketPath?: string;
  session?: string;
  rpcTimeoutMs?: number;
  tcpHost?: string;
  tcpPort?: number;
}

export function resolveHerdrSocketPath(options?: { socketPath?: string; session?: string }): string {
  const explicit = options?.socketPath?.trim() || process.env.HERDR_SOCKET_PATH?.trim();
  if (explicit) {
    return explicit;
  }

  const session = options?.session?.trim() || process.env.HERDR_SESSION?.trim();
  const relSock = session ? path.join('sessions', session, 'herdr.sock') : 'herdr.sock';

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'herdr', relSock);
  }

  const home = os.homedir();
  const candidates =
    process.platform === 'darwin'
      ? [
          path.join(home, 'Library', 'Application Support', 'herdr', relSock),
          path.join(home, '.local', 'state', 'herdr', relSock),
        ]
      : [
          path.join(home, '.local', 'state', 'herdr', relSock),
          path.join(home, 'Library', 'Application Support', 'herdr', relSock),
        ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export function toConnectTarget(socketPath: string): string {
  if (process.platform === 'win32') {
    if (socketPath.startsWith('\\\\.\\pipe\\')) {
      return socketPath;
    }
    return `\\\\.\\pipe\\${socketPath}`;
  }
  return socketPath;
}

export function formatHerdrConnectionError(
  err: unknown,
  options?: { isLocal?: boolean; session?: string },
): string {
  const code =
    err && typeof err === 'object' ? (err as NodeJS.ErrnoException).code : undefined;
  const raw = err instanceof Error ? err.message.trim() : String(err ?? '').trim();

  const isSocketNotRunning =
    code === 'ENOENT' ||
    code === 'ECONNREFUSED' ||
    (/\b(?:ENOENT|ECONNREFUSED)\b/i.test(raw) && /(?:herdr\.sock|\\\\\.\\pipe\\)/i.test(raw));

  if (isSocketNotRunning) {
    if (options?.isLocal === false) {
      return 'Remote Herdr TUI is not running yet. Start "herdr" on the remote machine, then tap Retry.';
    }
    const session = options?.session?.trim();
    const cmd = session ? `herdr --session ${session}` : 'herdr';
    return `Herdr TUI is not running yet. Open a terminal and run "${cmd}" — herdr-mobile will connect automatically.`;
  }

  return (
    raw ||
    (options?.isLocal === false
      ? 'Disconnected from remote Herdr daemon'
      : 'Disconnected from Herdr daemon')
  );
}

interface RpcResponseEnvelope {
  id?: string;
  result?: Record<string, unknown>;
  error?: { code?: string; message?: string } | string;
}

export function extractId(obj: unknown, ...keys: string[]): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const rec = obj as Record<string, unknown>;
  const nestedKeys = [...keys, 'pane_id', 'tab_id', 'workspace_id', 'id'];
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.length > 0) {
      return val;
    }
    if (val && typeof val === 'object') {
      const nested = val as Record<string, unknown>;
      for (const nk of nestedKeys) {
        const nval = nested[nk];
        if (typeof nval === 'string' && nval.length > 0) {
          return nval;
        }
      }
    }
  }
  return null;
}

export class HerdrClient extends EventEmitter implements IHerdrClient {
  readonly socketPath: string;
  readonly connectTarget: string;
  private readonly tcpHost?: string;
  private readonly tcpPort?: number;
  private readonly rpcTimeoutMs: number;
  private reqCounter = 0;

  private connected = false;
  private version: string | null = null;
  private protocol: string | number | null = null;

  private subSocket: net.Socket | null = null;
  private subStopped = true;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private disconnectGraceTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 500;
  private lastRpcOkAt = 0;

  constructor(options?: HerdrClientOptions) {
    super();
    this.tcpHost = options?.tcpHost;
    this.tcpPort = options?.tcpPort;
    if (this.tcpPort) {
      const host = this.tcpHost ?? '127.0.0.1';
      this.socketPath = `${host}:${this.tcpPort}`;
      this.connectTarget = `${host}:${this.tcpPort}`;
    } else {
      this.socketPath = resolveHerdrSocketPath(options);
      this.connectTarget = toConnectTarget(this.socketPath);
    }
    this.rpcTimeoutMs = options?.rpcTimeoutMs ?? 10_000;
  }

  private createSocket(): net.Socket {
    if (this.tcpPort) {
      return net.createConnection({
        host: this.tcpHost ?? '127.0.0.1',
        port: this.tcpPort,
      });
    }
    return net.createConnection(this.connectTarget);
  }

  isConnected(): boolean {
    return this.connected;
  }

  getVersionInfo(): { version: string | null; protocol: string | number | null } {
    return { version: this.version, protocol: this.protocol };
  }

  private cancelDisconnectGrace(): void {
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
  }

  private markConnected(): void {
    this.lastRpcOkAt = Date.now();
    this.cancelDisconnectGrace();
    this.setConnected(true);
  }

  private scheduleDisconnectCheck(err?: Error): void {
    if (!this.connected || this.disconnectGraceTimer) return;
    // Wait briefly and verify via ping before marking Herdr offline so transient
    // stream reconnects never cause the UI to flicker Connected <-> Offline.
    this.disconnectGraceTimer = setTimeout(() => {
      this.disconnectGraceTimer = null;
      if (this.subStopped) {
        this.setConnected(false, err);
        return;
      }
      if (Date.now() - this.lastRpcOkAt < 2000) {
        return;
      }
      void this.ping().catch((pingErr) => {
        this.setConnected(false, pingErr instanceof Error ? pingErr : err);
      });
    }, 2500);
    this.disconnectGraceTimer.unref();
  }

  private setConnected(next: boolean, err?: Error): void {
    if (next) {
      this.cancelDisconnectGrace();
    }
    if (this.connected === next) return;
    this.connected = next;
    if (next) {
      this.emit('connected');
    } else {
      this.emit('disconnected', err);
    }
  }

  async rpc<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.rpcTimeoutMs,
  ): Promise<T> {
    const id = `req-${++this.reqCounter}`;
    const payload = JSON.stringify({ id, method, params }) + '\n';

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let buffer = '';

      const socket = this.createSocket();

      const finish = (err: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.destroy();
        if (err) {
          reject(err);
        } else {
          resolve(value as T);
        }
      };

      const timer = setTimeout(() => {
        finish(new Error(`Herdr RPC '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      socket.on('connect', () => {
        socket.write(payload);
      });

      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let nlIndex = buffer.indexOf('\n');
        while (nlIndex !== -1) {
          const line = buffer.slice(0, nlIndex).trim();
          buffer = buffer.slice(nlIndex + 1);
          nlIndex = buffer.indexOf('\n');

          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as RpcResponseEnvelope;
            if (parsed.error) {
              const code =
                typeof parsed.error === 'string'
                  ? 'rpc_error'
                  : (parsed.error.code ?? 'rpc_error');
              const message =
                typeof parsed.error === 'string'
                  ? parsed.error
                  : (parsed.error.message ?? code);
              this.markConnected();
              finish(new HerdrRpcError(code, message));
              return;
            }
            this.markConnected();
            finish(null, (parsed.result ?? {}) as T);
            return;
          } catch (parseErr) {
            finish(
              new Error(
                `Failed to parse Herdr RPC '${method}' response: ${
                  parseErr instanceof Error ? parseErr.message : String(parseErr)
                }`,
              ),
            );
            return;
          }
        }
      });

      socket.on('error', (err: Error) => {
        if (method === 'ping') {
          this.setConnected(false, err);
        } else {
          this.scheduleDisconnectCheck(err);
        }
        finish(err);
      });

      socket.on('close', () => {
        if (!settled) {
          const trimmed = buffer.trim();
          if (trimmed) {
            try {
              const parsed = JSON.parse(trimmed) as RpcResponseEnvelope;
              if (parsed.error) {
                const code =
                  typeof parsed.error === 'string'
                    ? 'rpc_error'
                    : (parsed.error.code ?? 'rpc_error');
                const message =
                  typeof parsed.error === 'string'
                    ? parsed.error
                    : (parsed.error.message ?? code);
                finish(new HerdrRpcError(code, message));
                return;
              }
              this.setConnected(true);
              finish(null, (parsed.result ?? {}) as T);
              return;
            } catch {
              // Fall through to premature close error
            }
          }
          finish(new Error(`Herdr socket closed before RPC '${method}' completed`));
        }
      });
    });
  }

  async ping(): Promise<{ ok: boolean; version?: string; protocol?: string | number }> {
    const res = await this.rpc<{ version?: string; protocol?: string | number }>('ping', {});
    if (typeof res.version === 'string') {
      this.version = res.version;
    }
    if (res.protocol !== undefined) {
      this.protocol = res.protocol;
    }
    return { ok: true, version: res.version, protocol: res.protocol };
  }

  async getSnapshot(): Promise<HerdrSnapshot> {
    const res = await this.rpc<{ snapshot?: HerdrSnapshot }>('session.snapshot', {});
    const snap = (res.snapshot ?? res) as HerdrSnapshot;
    if (typeof snap.version === 'string') {
      this.version = snap.version;
    }
    if (snap.protocol !== undefined) {
      this.protocol = snap.protocol;
    }
    return {
      ...snap,
      workspaces: Array.isArray(snap.workspaces) ? snap.workspaces : [],
      tabs: Array.isArray(snap.tabs) ? snap.tabs : [],
      panes: Array.isArray(snap.panes) ? snap.panes : [],
      agents: Array.isArray(snap.agents) ? snap.agents : [],
    };
  }

  async getCodexResumeId(paneId: string): Promise<string | null> {
    const res = await this.rpc<{
      process_info?: { foreground_processes?: { argv?: string[] }[] };
    }>('pane.process_info', { pane_id: paneId }, 1500);
    const ids = new Set<string>();
    for (const { argv } of res.process_info?.foreground_processes ?? []) {
      if (!argv?.length) continue;
      const offset = /(?:^|[\\/])node(?:\.exe)?$/i.test(argv[0]) ? 1 : 0;
      if (!/(?:^|[\\/])codex(?:\.exe|\.js)?$/i.test(argv[offset] ?? '')) continue;
      const args = argv.slice(offset + 1);
      const i = args.findIndex(arg => !arg.startsWith('-'));
      if (args[i] !== 'resume' || args.slice(0, i).includes('--')) continue;
      const id = args[i + 1];
      if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) ids.add(id);
    }
    return ids.size === 1 ? [...ids][0] : null;
  }

  async readPane(paneId: string, opts: PaneReadOptions = {}): Promise<string> {
    const params: Record<string, unknown> = {
      pane_id: paneId,
      source: opts.source ?? 'recent_unwrapped',
      format: opts.format ?? 'text',
      strip_ansi: opts.strip_ansi ?? (opts.format === 'ansi' ? false : true),
    };
    if (typeof opts.lines === 'number' && Number.isFinite(opts.lines) && opts.lines > 0) {
      params.lines = Math.floor(opts.lines);
    }
    const res = await this.rpc<{ read?: { text?: string }; text?: string }>('pane.read', params);
    if (typeof res.read?.text === 'string') {
      return res.read.text;
    }
    if (typeof res.text === 'string') {
      return res.text;
    }
    return '';
  }

  async sendKeys(paneId: string, keys: string[]): Promise<void> {
    try {
      await this.rpc('pane.send_keys', { pane_id: paneId, keys });
    } catch (err) {
      // Fallback for modifier+arrow keys (e.g. Shift+Left for Codex) on Herdr builds
      // whose pane.send_keys rejects modifier arrow names with invalid_key.
      const isInvalidKey =
        err instanceof HerdrRpcError &&
        (err.code === 'invalid_key' || /unsupported key/i.test(err.message));
      if (!isInvalidKey) throw err;
      const vtSeqMap: Record<string, string> = {
        'shift+left': '\x1b[1;2D',
        'shift+right': '\x1b[1;2C',
        'shift+up': '\x1b[1;2A',
        'shift+down': '\x1b[1;2B',
      };
      const translated = keys.map((k) => vtSeqMap[k.trim().toLowerCase()]);
      if (translated.every((seq): seq is string => Boolean(seq))) {
        await this.rpc('pane.send_text', { pane_id: paneId, text: translated.join('') });
        return;
      }
      throw err;
    }
  }

  async sendText(paneId: string, text: string): Promise<void> {
    await this.rpc('pane.send_text', { pane_id: paneId, text });
  }

  async sendInput(paneId: string, opts: { text?: string; keys?: string[] }): Promise<void> {
    const params: Record<string, unknown> = { pane_id: paneId };
    if (opts.text !== undefined) params.text = opts.text;
    if (opts.keys && opts.keys.length > 0) params.keys = opts.keys;
    await this.rpc('pane.send_input', params);
  }

  async promptAgent(paneId: string, text: string): Promise<void> {
    await this.rpc('agent.prompt', { target: paneId, text });
  }

  async focusPane(paneId: string): Promise<void> {
    await this.rpc('pane.focus', { pane_id: paneId });
  }

  async splitPane(
    paneId: string,
    opts: PaneSplitOptions = {},
  ): Promise<{ paneId: string | null; raw?: unknown }> {
    const params: Record<string, unknown> = {
      target_pane_id: paneId,
      direction: opts.direction ?? 'right',
    };
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.focus !== undefined) params.focus = opts.focus;
    const res = await this.rpc<Record<string, unknown>>('pane.split', params);
    return {
      paneId: extractId(res, 'pane_id', 'paneId', 'pane', 'root_pane', 'id'),
      raw: res,
    };
  }

  async closePane(paneId: string): Promise<void> {
    await this.rpc('pane.close', { pane_id: paneId });
  }

  async renameTab(tabId: string, label: string): Promise<void> {
    await this.rpc('tab.rename', { tab_id: tabId, label });
  }

  async renamePane(paneId: string, label: string): Promise<void> {
    await this.rpc('pane.rename', { pane_id: paneId, label });
  }

  async createTab(
    opts: TabCreateOptions = {},
  ): Promise<{ tabId: string | null; paneId: string | null; raw?: unknown }> {
    const params: Record<string, unknown> = {};
    if (opts.workspace_id) params.workspace_id = opts.workspace_id;
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.label) params.label = opts.label;
    if (opts.focus !== undefined) params.focus = opts.focus;
    const res = await this.rpc<Record<string, unknown>>('tab.create', params);
    return {
      tabId: extractId(res, 'tab_id', 'tabId', 'tab'),
      paneId: extractId(res, 'pane_id', 'paneId', 'root_pane', 'pane'),
      raw: res,
    };
  }

  async createWorkspace(
    opts: WorkspaceCreateOptions = {},
  ): Promise<{
    workspaceId: string | null;
    tabId: string | null;
    paneId: string | null;
    raw?: unknown;
  }> {
    const params: Record<string, unknown> = {};
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.label) params.label = opts.label;
    if (opts.focus !== undefined) params.focus = opts.focus;
    const res = await this.rpc<Record<string, unknown>>('workspace.create', params);
    return {
      workspaceId: extractId(res, 'workspace_id', 'workspaceId', 'workspace'),
      tabId: extractId(res, 'tab_id', 'tabId', 'tab'),
      paneId: extractId(res, 'pane_id', 'paneId', 'root_pane', 'pane'),
      raw: res,
    };
  }

  async startAgent(opts: AgentStartOptions): Promise<void> {
    const params: Record<string, unknown> = {
      pane_id: opts.pane_id,
      kind: opts.kind,
      name: opts.name || opts.kind,
    };
    if (opts.args && opts.args.length > 0) {
      params.args = opts.args;
    }
    const { agent } = await this.rpc<{ agent?: HerdrAgent }>('agent.start', params);
    // The launch ACK can precede the CLI prompt by several seconds on Windows.
    if (agent?.launch_pending || agent?.interactive_ready === false) {
      const ready = await this.rpc<{ agent?: HerdrAgent }>('agent.wait', {
        target: opts.pane_id, timeout_ms: 30000,
      }, 35000);
      const current = ready.agent;
      if (!current || current.pane_id !== opts.pane_id || current.launch_pending ||
          current.interactive_ready === false || (current.agent ?? current.kind) !== opts.kind) {
        throw new HerdrRpcError('agent_not_ready', 'The requested agent did not start.');
      }
    }
  }

  async listAgentManifests(): Promise<AgentManifestEntry[]> {
    const res = await this.rpc<{ manifests?: AgentManifestEntry[] }>('server.agent_manifests', {});
    return Array.isArray(res.manifests) ? res.manifests : [];
  }

  startEventStream(): void {
    if (!this.subStopped) return;
    this.subStopped = false;
    this.reconnectDelayMs = 500;
    this.connectEventStream();
  }

  stopEventStream(): void {
    this.subStopped = true;
    this.cancelDisconnectGrace();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.subSocket) {
      this.subSocket.removeAllListeners();
      this.subSocket.destroy();
      this.subSocket = null;
    }
  }

  private connectEventStream(): void {
    if (this.subStopped) return;
    if (this.subSocket) {
      this.subSocket.removeAllListeners();
      this.subSocket.destroy();
      this.subSocket = null;
    }

    const socket = this.createSocket();
    this.subSocket = socket;
    let buffer = '';
    let subscribed = false;

    socket.on('connect', () => {
      const subReq =
        JSON.stringify({
          id: 'sub',
          method: 'events.subscribe',
          params: {
            subscriptions: HERDR_EVENT_SUBSCRIPTIONS.map((type) => ({ type })),
          },
        }) + '\n';
      socket.write(subReq);
    });

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let nlIndex = buffer.indexOf('\n');
      while (nlIndex !== -1) {
        const line = buffer.slice(0, nlIndex).trim();
        buffer = buffer.slice(nlIndex + 1);
        nlIndex = buffer.indexOf('\n');

        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.id === 'sub') {
            if ('result' in parsed) {
              subscribed = true;
              this.reconnectDelayMs = 500;
              this.markConnected();
            } else if ('error' in parsed) {
              // Server rejected subscription; close cleanly and back off without flipping connected
              socket.end();
            }
            continue;
          }
          if (!subscribed) {
            subscribed = true;
            this.reconnectDelayMs = 500;
          }
          this.markConnected();
          const eventPayload =
            parsed.event && typeof parsed.event === 'object'
              ? (parsed.event as HerdrEvent)
              : (parsed as HerdrEvent);
          this.emit('event', eventPayload);
        } catch {
          // Ignore malformed event line
        }
      }
    });

    const handleDisconnect = (err?: Error) => {
      if (this.subSocket === socket) {
        this.subSocket = null;
      }
      socket.removeAllListeners();
      socket.destroy();
      if (err) {
        this.scheduleDisconnectCheck(err);
      } else {
        this.scheduleDisconnectCheck();
      }
      this.scheduleReconnect();
    };

    socket.on('error', (err: Error) => {
      handleDisconnect(err);
    });

    socket.on('close', () => {
      handleDisconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.subStopped || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(Math.round(this.reconnectDelayMs * 1.6), 5000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectEventStream();
    }, delay);
  }
}
