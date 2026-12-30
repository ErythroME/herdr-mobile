import assert from 'node:assert/strict';
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { WebSocket } from 'ws';
import { ArchiveManager } from './archive-manager.js';
import {
  clearCommandCatalogCache,
  discoverAgentCommands,
  parseSkillFrontmatter,
} from './command-catalog.js';
import {
  ensureDevtunnelBinary,
  formatDevtunnelLoginCommand,
  getDevtunnelDownloadSpec,
  isDevtunnelAuthErrorText,
  parseDevtunnelAuthOutput,
  resolveExistingDevtunnel,
  type DevtunnelInstallProgress,
} from './devtunnel-installer.js';
import {
  HerdrClient,
  HerdrRpcError,
  extractId,
  formatHerdrConnectionError,
} from './herdr-client.js';
import {
  getHerdrTuiInstallSpec,
  prepareHerdrForCli,
  resolveExistingHerdr,
} from './herdr-installer.js';
import { extractInlineTerminalImages } from './image-utils.js';
import { MachineManager } from './machine-manager.js';
import type { PaneStreamEnd, PaneStreamHandle, PaneStreamOptions } from './pane-stream.js';
import { PtyManager, buildCleanPtyEnv, isPtyAvailable } from './pty-manager.js';
import { PushManager, type PushPayload, type PushSubscriptionInput } from './push-manager.js';
import { createAppServer, type AppServerInstance, type AppServerOptions } from './server.js';
import {
  clearTranscriptCaches,
  codexDayFoldersForThreadId,
  encodeClaudeProjectDir,
  findCodexSessionFileByCwd,
  encodePiSessionDir,
  extractCodexStatusBarCwd,
  hasTranscriptAdapterFor,
  isFreshCodexScreen,
  isFreshGeminiScreen,
  isFreshOpenCodeScreen,
  isFreshPiScreen,
  listTranscriptAdapterIds,
  parseClaudeJsonlContent,
  parseCodexJsonlContent,
  parseCopilotEventsJsonl,
  parseGeminiSessionJson,
  parseOpenCodeSessionRows,
  parsePiJsonlContent,
  readClaudeTranscript,
  readCodexTranscript,
  readPaneTranscript,
  registerTranscriptAdapter,
  shouldFastSkipCodexJsonlLine,
  unregisterTranscriptAdapter,
  type ChatTranscript,
} from './transcript-reader.js';
import {
  TunnelManager,
  extractDevtunnelUrls,
  extractHostConnectionsFromJson,
  extractTunnelIdFromListJson,
  forgetTunnelUrl,
  machineTunnelLabel,
  parseDevtunnelJsonOutput,
  rememberTunnelUrl,
  tunnelIdHost,
  type DevtunnelJsonResult,
  type TunnelReconnectingEvent,
} from './tunnel-manager.js';
import type {
  AgentDescriptor,
  AgentManifestEntry,
  AgentStartOptions,
  HerdrSnapshot,
  IHerdrClient,
  PaneReadOptions,
  PaneSplitOptions,
  TabCreateOptions,
  WorkspaceCreateOptions,
} from './types.js';

interface RecordedCall {
  method: string;
  args: unknown[];
}

class MockHerdrClient extends EventEmitter implements IHerdrClient {
  connected = true;
  version: string | null = '0.9.1';
  protocol: string | number | null = 2;
  calls: RecordedCall[] = [];
  getCodexResumeId?: (paneId: string) => Promise<string | null>;
  failAgentPromptWith: Error | null = null;
  failStartAgentWith: Error | null = null;
  failRenameTabWith: Error | null = null;
  failListAgentManifestsWith: Error | null = null;
  failGetSnapshotWith: Error | null = null;
  agentManifests: AgentManifestEntry[] | null = null;

  snapshot: HerdrSnapshot = {
    version: '0.9.1',
    protocol: 2,
    focused_workspace_id: 'ws-1',
    focused_tab_id: 'tab-1',
    focused_pane_id: 'pane-agent',
    workspaces: [{ id: 'ws-1', label: 'Main' }],
    tabs: [{ id: 'tab-1', workspace_id: 'ws-1', label: 'Tab 1' }],
    panes: [
      { id: 'pane-agent', workspace_id: 'ws-1', tab_id: 'tab-1', title: 'Claude' },
      { id: 'pane-blocked', workspace_id: 'ws-1', tab_id: 'tab-1', title: 'Codex' },
      { id: 'pane-shell', workspace_id: 'ws-1', tab_id: 'tab-1', title: 'Shell' },
    ],
    layouts: {},
    agents: [
      { id: 'ag-1', pane_id: 'pane-agent', kind: 'claude', name: 'claude', status: 'idle' },
      { id: 'ag-2', pane_id: 'pane-blocked', kind: 'codex', name: 'codex', status: 'blocked' },
    ],
  };

  paneContent: Record<string, { ansi: string; clean: string }> = {
    'pane-agent': {
      ansi: '\x1b[32mReady>\x1b[0m awaiting prompt\n──────────\n',
      clean: 'Ready> awaiting prompt\n──────────\n',
    },
    'pane-blocked': {
      ansi: '\x1b[33mApprove command? [y/n]\x1b[0m',
      clean: 'Approve command? [y/n]',
    },
    'pane-shell': {
      ansi: 'PS Q:\\src> ls',
      clean: 'PS Q:\\src> ls',
    },
  };

  isConnected(): boolean {
    return this.connected;
  }

  getVersionInfo(): { version: string | null; protocol: string | number | null } {
    return { version: this.version, protocol: this.protocol };
  }

  async ping(): Promise<{ ok: boolean; version?: string; protocol?: string | number }> {
    this.calls.push({ method: 'ping', args: [] });
    return { ok: this.connected, version: this.version ?? undefined, protocol: this.protocol ?? undefined };
  }

  async getSnapshot(): Promise<HerdrSnapshot> {
    this.calls.push({ method: 'getSnapshot', args: [] });
    if (this.failGetSnapshotWith) {
      throw this.failGetSnapshotWith;
    }
    return structuredClone(this.snapshot);
  }

  async readPane(paneId: string, opts?: PaneReadOptions): Promise<string> {
    this.calls.push({ method: 'readPane', args: [paneId, opts] });
    const entry = this.paneContent[paneId] ?? { ansi: '', clean: '' };
    return opts?.format === 'ansi' ? entry.ansi : entry.clean;
  }

  async sendKeys(paneId: string, keys: string[]): Promise<void> {
    this.calls.push({ method: 'sendKeys', args: [paneId, keys] });
  }

  async sendText(paneId: string, text: string): Promise<void> {
    this.calls.push({ method: 'sendText', args: [paneId, text] });
  }

  sendInput?: (paneId: string, opts: { text?: string; keys?: string[] }) => Promise<void>;

  async promptAgent(paneId: string, text: string): Promise<void> {
    this.calls.push({ method: 'promptAgent', args: [paneId, text] });
    if (this.failAgentPromptWith) {
      throw this.failAgentPromptWith;
    }
  }

  async focusPane(paneId: string): Promise<void> {
    this.calls.push({ method: 'focusPane', args: [paneId] });
  }

  async splitPane(paneId: string, opts?: PaneSplitOptions): Promise<{ paneId: string | null }> {
    this.calls.push({ method: 'splitPane', args: [paneId, opts] });
    return { paneId: 'pane-new-split' };
  }

  async closePane(paneId: string): Promise<void> {
    this.calls.push({ method: 'closePane', args: [paneId] });
  }

  async renameTab(tabId: string, label: string): Promise<void> {
    this.calls.push({ method: 'renameTab', args: [tabId, label] });
    if (this.failRenameTabWith) {
      throw this.failRenameTabWith;
    }
  }

  async renamePane(paneId: string, label: string): Promise<void> {
    this.calls.push({ method: 'renamePane', args: [paneId, label] });
  }

  async createTab(opts?: TabCreateOptions): Promise<{ tabId: string | null; paneId: string | null }> {
    this.calls.push({ method: 'createTab', args: [opts] });
    return { tabId: 'tab-2', paneId: 'pane-tab-2' };
  }

  async createWorkspace(opts?: WorkspaceCreateOptions): Promise<{
    workspaceId: string | null;
    tabId: string | null;
    paneId: string | null;
  }> {
    this.calls.push({ method: 'createWorkspace', args: [opts] });
    return { workspaceId: 'ws-2', tabId: 'tab-3', paneId: 'pane-ws-2' };
  }

  async startAgent(opts: AgentStartOptions): Promise<void> {
    this.calls.push({ method: 'startAgent', args: [opts] });
    if (this.failStartAgentWith) {
      throw this.failStartAgentWith;
    }
  }

  async listAgentManifests(): Promise<AgentManifestEntry[]> {
    this.calls.push({ method: 'listAgentManifests', args: [] });
    if (this.failListAgentManifestsWith) {
      throw this.failListAgentManifestsWith;
    }
    if (this.agentManifests !== null) {
      return structuredClone(this.agentManifests);
    }
    return [
      { agent: 'claude', source: 'builtin' },
      { agent: 'codex', source: 'builtin' },
      { agent: 'copilot', source: 'builtin' },
    ];
  }

  startEventStream(): void {
    this.calls.push({ method: 'startEventStream', args: [] });
  }

  stopEventStream(): void {
    this.calls.push({ method: 'stopEventStream', args: [] });
  }
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for WebSocket message`));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (predicate(parsed)) {
          cleanup();
          resolve(parsed);
        }
      } catch {
        // Ignore non-JSON
      }
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onClose = () => {
      cleanup();
      reject(new Error('WebSocket closed before expected message arrived'));
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
      ws.off('close', onClose);
    };

    ws.on('message', onMessage);
    ws.on('error', onError);
    ws.on('close', onClose);
  });
}

function createTestAppServer(options: AppServerOptions = {}): AppServerInstance {
  const needsPushIsolation = !options.pushManager && !options.pushConfigPath;
  const needsArchiveIsolation = !options.archiveManager && !options.archiveConfigPath;
  // The Origin check reads saved tunnel URLs: never the real ~/.herdr-web/tunnel.json.
  const needsTunnelIsolation = !options.tunnelManager;
  const tmpDir =
    needsPushIsolation || needsArchiveIsolation || needsTunnelIsolation
      ? fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-test-app-'))
      : null;

  const mergedOptions: AppServerOptions = {
    ...options,
    ...(needsTunnelIsolation && tmpDir
      ? {
          tunnelManager: new TunnelManager({
            port: options.port ?? 7681,
            configPath: path.join(tmpDir, 'tunnel.json'),
          }),
        }
      : {}),
    ...(needsPushIsolation && tmpDir
      ? {
          pushManager: new PushManager({
            configPath: path.join(tmpDir, 'push.json'),
            sender: async () => {},
          }),
        }
      : {}),
    ...(needsArchiveIsolation && tmpDir
      ? {
          archiveConfigPath: path.join(tmpDir, 'archived.json'),
        }
      : {}),
  };

  const app = createAppServer(mergedOptions);
  if (!tmpDir) {
    return app;
  }

  const origClose = app.close.bind(app);
  return {
    ...app,
    async close(): Promise<void> {
      try {
        await origClose();
      } finally {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

describe('herdr-web server authentication', () => {
  it('enforces token via Bearer header, query param, and cookie login', async () => {
    const mock = new MockHerdrClient();
    const app = createTestAppServer({
      port: 0,
      token: 'super-secret-token-123',
      herdrClient: mock,
      autoConnectHerdr: false,
    });

    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. /api/health is accessible without auth and reports authRequired: true
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.authRequired, true);

      // 2. Unauthenticated /api/snapshot rejected with 401
      const unauthRes = await fetch(`${baseUrl}/api/snapshot`);
      assert.equal(unauthRes.status, 401);

      // 3. Invalid Bearer token rejected with 401
      const badBearerRes = await fetch(`${baseUrl}/api/snapshot`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(badBearerRes.status, 401);

      // 4. Valid Bearer token succeeds
      const bearerRes = await fetch(`${baseUrl}/api/snapshot`, {
        headers: { Authorization: 'Bearer super-secret-token-123' },
      });
      assert.equal(bearerRes.status, 200);

      // 5. Valid query param ?token=... succeeds
      const queryRes = await fetch(`${baseUrl}/api/snapshot?token=super-secret-token-123`);
      assert.equal(queryRes.status, 200);

      // 6. POST /api/auth/login rejects bad token
      const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'nope' }),
      });
      assert.equal(badLogin.status, 401);

      // 7. POST /api/auth/login sets HttpOnly cookie and cookie authenticates subsequent requests
      const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'super-secret-token-123' }),
      });
      assert.equal(goodLogin.status, 200);
      const setCookie = goodLogin.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /herdr_web_token=super-secret-token-123/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);

      const cookiePair = setCookie.split(';')[0];
      const cookieRes = await fetch(`${baseUrl}/api/snapshot`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(cookieRes.status, 200);

      // 8. Unauthorized WebSocket upgrade rejected with 401
      await assert.rejects(
        () =>
          new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
            ws.once('open', () => {
              ws.close();
              resolve();
            });
            ws.once('unexpected-response', (_req, res) => {
              reject(new Error(`WS HTTP ${res.statusCode}`));
            });
            ws.once('error', reject);
          }),
        /401/,
      );
    } finally {
      await app.close();
    }
  });

  it('returns authRequired: false on authenticated GET /api/health and 401 Invalid token on bad login', async () => {
    const mock = new MockHerdrClient();
    const token = 'health-check-token-456';
    const app = createTestAppServer({
      port: 0,
      token,
      herdrClient: mock,
      autoConnectHerdr: false,
    });

    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated GET /api/health reports authRequired: true
      const unauthHealthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(unauthHealthRes.status, 200);
      const unauthHealth = (await unauthHealthRes.json()) as Record<string, unknown>;
      assert.equal(unauthHealth.ok, true);
      assert.equal(unauthHealth.authRequired, true);

      // Invalid login token returns 401 with { error: 'Invalid token' }
      const badLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'wrong-token' }),
      });
      assert.equal(badLoginRes.status, 401);
      assert.deepEqual(await badLoginRes.json(), { error: 'Invalid token' });

      // Invalid Bearer header still reports authRequired: true on GET /api/health
      const badBearerHealthRes = await fetch(`${baseUrl}/api/health`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(badBearerHealthRes.status, 200);
      const badBearerHealth = (await badBearerHealthRes.json()) as Record<string, unknown>;
      assert.equal(badBearerHealth.authRequired, true);

      // Valid Bearer token reports authRequired: false on GET /api/health
      const bearerHealthRes = await fetch(`${baseUrl}/api/health`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(bearerHealthRes.status, 200);
      const bearerHealth = (await bearerHealthRes.json()) as Record<string, unknown>;
      assert.equal(bearerHealth.ok, true);
      assert.equal(bearerHealth.authRequired, false);

      // Valid POST /api/auth/login HttpOnly cookie reports authRequired: false on GET /api/health
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /HttpOnly/i);
      const cookiePair = setCookie.split(';')[0];

      const cookieHealthRes = await fetch(`${baseUrl}/api/health`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(cookieHealthRes.status, 200);
      const cookieHealth = (await cookieHealthRes.json()) as Record<string, unknown>;
      assert.equal(cookieHealth.ok, true);
      assert.equal(cookieHealth.authRequired, false);
    } finally {
      await app.close();
    }
  });
});

describe('daily checklist proxy', () => {
  it('checks the request guard and login before forwarding the stripped path and body', async () => {
    const requests: { path?: string; method?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
    const daily = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ path: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(req.method === 'POST' ? 409 : 200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': 'unexpected=1',
      });
      res.end('daily response');
    });
    await new Promise<void>((resolve) => daily.listen(0, '127.0.0.1', resolve));
    const address = daily.address();
    assert.ok(address && typeof address !== 'string');
    const app = createTestAppServer({
      port: 0, dailyPort: address.port, token: 'test-login',
      herdrClient: new MockHerdrClient(), autoConnectHerdr: false,
    });
    try {
      const { port } = await app.start();
      const base = `http://127.0.0.1:${port}/apps/daily/`;
      const authorization = 'Bearer test-login';
      assert.equal((await fetch(base)).status, 401);
      assert.equal((await fetch(base + 'labels', { method: 'POST' })).status, 401);
      assert.equal((await fetch(base, { headers: { authorization, origin: 'https://other.example' } })).status, 403);
      assert.equal(requests.length, 0);

      const page = await fetch(base, { headers: { cookie: 'herdr_web_token=test-login' } });
      assert.equal(page.status, 200);
      assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(page.headers.get('cache-control'), 'no-store');
      assert.equal(page.headers.get('set-cookie'), null);
      assert.equal(await page.text(), 'daily response');
      assert.equal(requests[0].path, '/');
      assert.equal(requests[0].headers.cookie, undefined);

      const body = '{"label":"保存"}';
      const post = await fetch(base + 'api/labels?tag=a%2Fb&tag=b', {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json', origin: new URL(base).origin },
        body,
      });
      assert.equal(post.status, 409);
      assert.equal(await post.text(), 'daily response');
      const saved = requests[1];
      assert.equal(saved.method, 'POST');
      assert.equal(saved.path, '/api/labels?tag=a%2Fb&tag=b');
      assert.equal(saved.body, body);
      assert.equal(saved.headers['content-type'], 'application/json');
      assert.equal(saved.headers['content-length'], String(Buffer.byteLength(body)));
      assert.equal(saved.headers.host, `127.0.0.1:${address.port}`);
      assert.equal(saved.headers.authorization, undefined);
      assert.equal(saved.headers.origin, undefined);

      await fetch(base + 'archive?token=test-login&date=2026-01-01');
      assert.equal(requests[2].path, '/archive?date=2026-01-01');
      await new Promise<void>((resolve) => daily.close(() => resolve()));
      assert.equal((await fetch(base, { headers: { authorization } })).status, 502);
    } finally {
      if (daily.listening) daily.close();
      await app.close();
    }
  });
});

describe('herdr-web REST API with mocked HerdrClient', () => {
  it('only sends past queued Codex questions to the same empty main input', async () => {
    const mock = new MockHerdrClient();
    const id = 'pane-blocked';
    const pane = mock.snapshot.panes.find(p => p.id === id)!;
    pane.agent = 'codex';
    pane.agent_session = { agent: 'codex', value: 'original' };
    const queue = '• Queued follow-up inputs\n  ? 3 questions\n  shift+← to answer\n› ';
    const empty = queue + 'Ask Codex to do anything\n  GPT-5 high · ~ · Main';
    const input = mock.paneContent[id];
    const sent: string[] = [];
    mock.sendInput = async (_, args) => { sent.push(args.text!); };
    const app = createTestAppServer({ port: 0, herdrClient: mock, autoConnectHerdr: false });
    const { port } = await app.start();
    const send = (text: string) => fetch('http://127.0.0.1:' + port + '/api/pane/' + id + '/prompt', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, expectedAgent: 'codex' }),
    });
    try {
      input.clean = queue + 'Draft from the computer';
      assert.equal((await send('new message')).status, 409);
      input.clean = empty;
      assert.equal((await send('/model')).status, 409);
      assert.equal((await send('first message')).status, 200);
      assert.deepEqual(sent, ['first message']);
      assert.ok(!mock.calls.some(c => ['sendKeys', 'sendText', 'promptAgent'].includes(c.method)));

      const question = '• Queued follow-up inputs\nDays?\nType your answer\nenter submit   ctrl+] skip   shift+→ main prompt';
      input.clean = question;
      mock.sendKeys = async (_, keys) => {
        assert.deepEqual(keys, ['Shift+Right']);
        pane.agent_session = { agent: 'codex', value: 'different' };
        input.clean = empty;
      };
      assert.equal((await send('wrong session')).status, 409);
      assert.deepEqual(sent, ['first message']);
    } finally {
      await app.close();
    }
  });

  it('handles health, snapshot, previews, read, prompt routing, keys, split, tab/workspace/agent ops', async () => {
    const mock = new MockHerdrClient();
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
    });

    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // GET /api/health
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.herdrConnected, true);
      assert.equal(health.version, '0.9.1');
      assert.equal(health.protocol, 2);
      assert.equal(health.authRequired, false);
      assert.equal(typeof health.ptyAvailable, 'boolean');

      // GET /api/snapshot -> includes meaningful 1-line previews (skipping divider line)
      const snapRes = await fetch(`${baseUrl}/api/snapshot`);
      assert.equal(snapRes.status, 200);
      const snapBody = (await snapRes.json()) as {
        snapshot: HerdrSnapshot;
        previews: Record<string, string>;
      };
      assert.equal(snapBody.snapshot.panes.length, 3);
      assert.equal(snapBody.previews['pane-agent'], 'Ready> awaiting prompt');
      assert.equal(snapBody.previews['pane-blocked'], 'Approve command? [y/n]');
      assert.equal(snapBody.previews['pane-shell'], 'PS Q:\\src> ls');

      // GET /api/pane/:id/read
      const readRes = await fetch(
        `${baseUrl}/api/pane/pane-agent/read?source=recent&format=ansi&lines=120`,
      );
      assert.equal(readRes.status, 200);
      const readBody = (await readRes.json()) as Record<string, unknown>;
      assert.equal(readBody.paneId, 'pane-agent');
      assert.equal(readBody.source, 'recent');
      assert.equal(readBody.format, 'ansi');
      assert.match(String(readBody.text), /Ready>/);

      // POST /api/pane/pane-agent/prompt -> uses agent.prompt for idle agent
      mock.calls = [];
      const agentPromptRes = await fetch(`${baseUrl}/api/pane/pane-agent/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'run tests' }),
      });
      assert.equal(agentPromptRes.status, 200);
      assert.deepEqual(await agentPromptRes.json(), { ok: true, method: 'agent.prompt' });
      assert.deepEqual(mock.calls, [{ method: 'promptAgent', args: ['pane-agent', 'run tests'] }]);

      // POST /api/pane/pane-blocked/prompt -> blocked agent falls back directly to send_text + enter
      mock.calls = [];
      const blockedPromptRes = await fetch(`${baseUrl}/api/pane/pane-blocked/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'y' }),
      });
      assert.equal(blockedPromptRes.status, 200);
      assert.deepEqual(await blockedPromptRes.json(), { ok: true, method: 'pane.send_text' });
      assert.deepEqual(mock.calls, [
        { method: 'sendText', args: ['pane-blocked', 'y'] },
        { method: 'sendKeys', args: ['pane-blocked', ['enter']] },
      ]);

      // POST /api/pane/pane-shell/prompt -> shell pane uses send_text + enter
      mock.calls = [];
      const shellPromptRes = await fetch(`${baseUrl}/api/pane/pane-shell/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'git status' }),
      });
      assert.equal(shellPromptRes.status, 200);
      assert.deepEqual(await shellPromptRes.json(), { ok: true, method: 'pane.send_text' });
      assert.deepEqual(mock.calls, [
        { method: 'sendText', args: ['pane-shell', 'git status'] },
        { method: 'sendKeys', args: ['pane-shell', ['enter']] },
      ]);

      // POST /api/pane/pane-agent/prompt -> fallback if agent.prompt returns agent_not_found
      mock.calls = [];
      mock.failAgentPromptWith = new HerdrRpcError('agent_not_found', 'No agent in pane');
      const fallbackPromptRes = await fetch(`${baseUrl}/api/pane/pane-agent/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      });
      mock.failAgentPromptWith = null;
      assert.equal(fallbackPromptRes.status, 200);
      assert.deepEqual(await fallbackPromptRes.json(), { ok: true, method: 'pane.send_text' });
      assert.deepEqual(mock.calls, [
        { method: 'promptAgent', args: ['pane-agent', 'hello'] },
        { method: 'sendText', args: ['pane-agent', 'hello'] },
        { method: 'sendKeys', args: ['pane-agent', ['enter']] },
      ]);

      // onlyWhenReady (the model chip): re-checks the agent now and is never typed into the pane,
      // where Enter would pick the highlighted option of an approval menu.
      const promptWhenReady = (paneId: string) =>
        fetch(`${baseUrl}/api/pane/${paneId}/prompt`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '/model', onlyWhenReady: true }),
        });
      const sentCalls = () => mock.calls.filter((c) => c.method !== 'getSnapshot');
      const agentEntry = mock.snapshot.agents.find((a) => a.pane_id === 'pane-agent');
      assert.ok(agentEntry);
      for (const [paneId, status] of [
        ['pane-blocked', 'blocked'],
        ['pane-shell', 'no agent'],
        ['pane-agent', 'working'],
      ] as const) {
        if (status === 'working') agentEntry.status = 'working';
        mock.calls = [];
        const refused = await promptWhenReady(paneId);
        agentEntry.status = 'idle';
        assert.equal(refused.status, 409, `${status}: refused`);
        assert.match(String(((await refused.json()) as { error?: string }).error), /nothing was sent/);
        assert.deepEqual(sentCalls(), [], `${status}: nothing typed or sent`);
        assert.ok(mock.calls.some((c) => c.method === 'getSnapshot'), `${status}: status read fresh`);
      }
      mock.calls = [];
      const readyRes = await promptWhenReady('pane-agent');
      assert.equal(readyRes.status, 200);
      assert.deepEqual(await readyRes.json(), { ok: true, method: 'agent.prompt' });
      assert.deepEqual(sentCalls(), [{ method: 'promptAgent', args: ['pane-agent', '/model'] }]);
      // An agent that doesn't take it doesn't get it typed in instead.
      mock.calls = [];
      mock.failAgentPromptWith = new HerdrRpcError('agent_not_found', 'No agent in pane');
      const notTakenRes = await promptWhenReady('pane-agent');
      mock.failAgentPromptWith = null;
      assert.equal(notTakenRes.status, 409);
      assert.deepEqual(sentCalls(), [{ method: 'promptAgent', args: ['pane-agent', '/model'] }]);

      // POST /api/pane/:id/keys
      mock.calls = [];
      const keysRes = await fetch(`${baseUrl}/api/pane/pane-shell/keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: ['ctrl+c'] }),
      });
      assert.equal(keysRes.status, 200);
      assert.deepEqual(await keysRes.json(), { ok: true });
      assert.deepEqual(mock.calls, [{ method: 'sendKeys', args: ['pane-shell', ['ctrl+c']] }]);

      // POST /api/pane/:id/split, /tab/create, /workspace/create, /agent/start, /tunnel
      const splitRes = await fetch(`${baseUrl}/api/pane/pane-shell/split`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ direction: 'down', focus: true }),
      });
      assert.equal(splitRes.status, 200);
      assert.deepEqual(await splitRes.json(), { ok: true, paneId: 'pane-new-split' });

      const tabRes = await fetch(`${baseUrl}/api/tab/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws-1', label: 'New Tab' }),
      });
      assert.equal(tabRes.status, 200);
      assert.deepEqual(await tabRes.json(), { ok: true, tabId: 'tab-2', paneId: 'pane-tab-2' });

      const wsCreateRes = await fetch(`${baseUrl}/api/workspace/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Work' }),
      });
      assert.equal(wsCreateRes.status, 200);
      assert.deepEqual(await wsCreateRes.json(), {
        ok: true,
        workspaceId: 'ws-2',
        tabId: 'tab-3',
        paneId: 'pane-ws-2',
      });

      const startAgentRes = await fetch(`${baseUrl}/api/agent/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paneId: 'pane-shell', kind: 'claude', name: 'claude-1' }),
      });
      assert.equal(startAgentRes.status, 200);
      assert.deepEqual(await startAgentRes.json(), { ok: true });

      const tunnelRes = await fetch(`${baseUrl}/api/tunnel`);
      assert.equal(tunnelRes.status, 200);
      const tunnelStatus = (await tunnelRes.json()) as Record<string, unknown>;
      assert.equal(tunnelStatus.running, false);
      assert.equal(tunnelStatus.url, null);
      assert.equal(tunnelStatus.authMode, 'private');
    } finally {
      await app.close();
    }
  });

  it('falls back cleanly for shell pane prompts (useAgentPrompt=true -> sendInput -> sendText+sendKeys)', async () => {
    const mock = new MockHerdrClient();
    let failSendInputWith: Error | null = null;
    mock.sendInput = async (paneId: string, opts: { text?: string; keys?: string[] }) => {
      mock.calls.push({ method: 'sendInput', args: [paneId, opts] });
      if (failSendInputWith) {
        throw failSendInputWith;
      }
    };

    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
    });

    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. useAgentPrompt=true on a shell pane where promptAgent throws no_agent -> falls back to pane.send_input
      mock.calls = [];
      mock.failAgentPromptWith = new HerdrRpcError('no_agent', 'No agent in pane');
      const shellFallbackRes = await fetch(`${baseUrl}/api/pane/pane-shell/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'ls -la', useAgentPrompt: true }),
      });
      mock.failAgentPromptWith = null;
      assert.equal(shellFallbackRes.status, 200);
      assert.deepEqual(await shellFallbackRes.json(), { ok: true, method: 'pane.send_text' });
      assert.deepEqual(mock.calls, [
        { method: 'promptAgent', args: ['pane-shell', 'ls -la'] },
        { method: 'sendInput', args: ['pane-shell', { text: 'ls -la', keys: ['enter'] }] },
      ]);

      // 2. When pane.send_input fails on an older daemon -> falls back to sendText + sendKeys(['enter'])
      mock.calls = [];
      failSendInputWith = new HerdrRpcError('method_not_found', 'Unknown method pane.send_input');
      const legacyDaemonRes = await fetch(`${baseUrl}/api/pane/pane-shell/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'pwd' }),
      });
      failSendInputWith = null;
      assert.equal(legacyDaemonRes.status, 200);
      assert.deepEqual(await legacyDaemonRes.json(), { ok: true, method: 'pane.send_text' });
      assert.deepEqual(
        mock.calls.filter((c) => c.method !== 'getSnapshot'),
        [
          { method: 'sendInput', args: ['pane-shell', { text: 'pwd', keys: ['enter'] }] },
          { method: 'sendText', args: ['pane-shell', 'pwd'] },
          { method: 'sendKeys', args: ['pane-shell', ['enter']] },
        ],
      );

      // 3. Non-fallback error from promptAgent with useAgentPrompt=true still propagates as an error
      mock.calls = [];
      mock.failAgentPromptWith = new HerdrRpcError('internal_error', 'Unexpected daemon failure');
      const nonFallbackRes = await fetch(`${baseUrl}/api/pane/pane-agent/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello', useAgentPrompt: true }),
      });
      mock.failAgentPromptWith = null;
      assert.ok(nonFallbackRes.status >= 400);
      assert.deepEqual(mock.calls, [{ method: 'promptAgent', args: ['pane-agent', 'hello'] }]);
    } finally {
      await app.close();
    }
  });
});

describe('herdr-web /ws/herdr live streaming & diff push', () => {
  it('sends initial snapshot/status, pushes pane_output only on changes, and handles actions', async () => {
    const mock = new MockHerdrClient();
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
      pollFastMs: 40,
      pollIdleMs: 80,
    });

    const { port } = await app.start();
    let ws: WebSocket | null = null;

    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
      const received: Array<Record<string, unknown>> = [];
      ws.on('message', (raw) => {
        received.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
      });

      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => resolve());
        ws!.once('error', reject);
      });

      // Wait for initial snapshot and status
      const waitUntil = async (fn: () => boolean, timeoutMs = 3000) => {
        const start = Date.now();
        while (!fn()) {
          if (Date.now() - start > timeoutMs) {
            throw new Error(`Condition not met within ${timeoutMs}ms`);
          }
          await new Promise((r) => setTimeout(r, 20));
        }
      };

      await waitUntil(
        () =>
          received.some((m) => m.type === 'snapshot') &&
          received.some((m) => m.type === 'status'),
      );

      const snapMsg = received.find((m) => m.type === 'snapshot')!;
      assert.equal(snapMsg.connected, true);
      assert.ok(snapMsg.snapshot);

      // Subscribe to pane-agent
      ws.send(JSON.stringify({ type: 'subscribe_pane', paneId: 'pane-agent' }));

      await waitUntil(
        () => received.filter((m) => m.type === 'pane_output').length >= 1,
      );

      const firstOut = received.find((m) => m.type === 'pane_output')!;
      assert.equal(firstOut.paneId, 'pane-agent');
      assert.equal(firstOut.revision, 1);
      assert.match(String(firstOut.clean), /awaiting prompt/);

      // Wait 180ms without modifying pane output -> should NOT push duplicate pane_output
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(received.filter((m) => m.type === 'pane_output').length, 1);

      // Mutate pane output -> poller should detect hash diff and push revision 2
      mock.paneContent['pane-agent'] = {
        ansi: '\x1b[32mDone!\x1b[0m All tests passed.',
        clean: 'Done! All tests passed.',
      };

      await waitUntil(
        () => received.filter((m) => m.type === 'pane_output').length >= 2,
      );
      const outputs = received.filter((m) => m.type === 'pane_output');
      assert.equal(outputs[1].revision, 2);
      assert.equal(outputs[1].clean, 'Done! All tests passed.');

      // Test WS pane_keys action
      mock.calls = [];
      ws.send(JSON.stringify({ type: 'pane_keys', paneId: 'pane-agent', keys: ['escape'] }));
      await waitUntil(() => mock.calls.some((c) => c.method === 'sendKeys'));
      assert.deepEqual(
        mock.calls.find((c) => c.method === 'sendKeys'),
        { method: 'sendKeys', args: ['pane-agent', ['escape']] },
      );
    } finally {
      ws?.close();
      await app.close();
    }
  });
});

function createFakeChildProcess(urlToEmit: string): ChildProcess & {
  simulateExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
  killCalls: Array<NodeJS.Signals | number | undefined>;
} {
  const proc = new EventEmitter() as ChildProcess & {
    simulateExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
    killCalls: Array<NodeJS.Signals | number | undefined>;
  };
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(proc, {
    stdout,
    stderr,
    stdin: null,
    pid: 99999,
    exitCode: null,
    killed: false,
    killCalls: [] as Array<NodeJS.Signals | number | undefined>,
    kill(signal?: NodeJS.Signals | number) {
      proc.killCalls.push(signal);
      if (proc.exitCode === null) {
        (proc as { killed: boolean }).killed = true;
        (proc as { exitCode: number | null }).exitCode = 0;
        queueMicrotask(() => {
          proc.emit('exit', 0, typeof signal === 'string' ? signal : 'SIGTERM');
        });
      }
      return true;
    },
    simulateExit(code: number | null, signal: NodeJS.Signals | null = null) {
      if (proc.exitCode === null) {
        (proc as { exitCode: number | null }).exitCode = code;
        proc.emit('exit', code, signal);
      }
    },
  });

  queueMicrotask(() => {
    stdout.write(`Connect via browser: ${urlToEmit}\n`);
  });

  return proc;
}

describe('devtunnel URL extraction helper', () => {
  it('prefers Connect via browser URL and strips ANSI and trailing punctuation', () => {
    const sample = [
      '\x1b[36mHosting port 7681...\x1b[0m',
      'Inspect network activity: https://abc123-7681-inspect.euw.devtunnels.ms/',
      'Connect via browser: \x1b[32mhttps://abc123-7681.euw.devtunnels.ms.\x1b[0m',
    ].join('\n');

    const { browserUrl, anyUrl } = extractDevtunnelUrls(sample);
    assert.equal(browserUrl, 'https://abc123-7681.euw.devtunnels.ms');
    assert.equal(anyUrl, 'https://abc123-7681.euw.devtunnels.ms');
  });

  it('extractHostConnectionsFromJson parses valid counts and returns null for missing/malformed data', () => {
    assert.equal(extractHostConnectionsFromJson({ tunnel: { hostConnections: 1 } }), 1);
    assert.equal(extractHostConnectionsFromJson({ tunnel: { hostConnections: 0 } }), 0);
    assert.equal(extractHostConnectionsFromJson({ hostConnections: 3 }), 3);

    assert.equal(extractHostConnectionsFromJson(null), null);
    assert.equal(extractHostConnectionsFromJson({}), null);
    assert.equal(extractHostConnectionsFromJson({ tunnel: {} }), null);
    assert.equal(extractHostConnectionsFromJson({ tunnel: { hostConnections: -1 } }), null);
    assert.equal(extractHostConnectionsFromJson({ tunnel: { hostConnections: 1.5 } }), null);
    assert.equal(extractHostConnectionsFromJson({ tunnel: { hostConnections: '1' } }), null);
    assert.equal(extractHostConnectionsFromJson({ tunnel: { hostConnections: Number.NaN } }), null);
    assert.equal(
      extractHostConnectionsFromJson({ tunnel: { hostConnections: Number.POSITIVE_INFINITY } }),
      null,
    );
  });

  async function waitUntil(fn: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!fn()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Condition not met within ${timeoutMs}ms`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  it('recovers zombie tunnel via watchdog when hostConnections is confirmed 0 and cleans up timers on stop()', async () => {
    const spawned: Array<{
      args: readonly string[];
      proc: ReturnType<typeof createFakeChildProcess>;
    }> = [];
    const mockSpawn = ((_cmd: string, args: readonly string[] = []) => {
      const proc = createFakeChildProcess('https://zombie123-7681.euw.devtunnels.ms');
      spawned.push({ args, proc });
      return proc;
    }) as unknown as typeof spawn;

    const probeResults: Array<number | null> = [1, 0, 0, 1];
    let probeCalls = 0;
    const reconnectingEvents: TunnelReconnectingEvent[] = [];

    const manager = new TunnelManager({
      port: 7681,
      tunnelId: 'zombie123.euw',
      persistent: true,
      watchdogIntervalMs: 30,
      zeroConfirmDelayMs: 25,
      reconnectBaseDelayMs: 25,
      spawnFn: mockSpawn,
      checkHostConnections: async (tunnelId) => {
        assert.equal(tunnelId, 'zombie123.euw');
        const idx = probeCalls;
        probeCalls += 1;
        return idx < probeResults.length ? probeResults[idx] : 1;
      },
    });
    manager.on('reconnecting', (ev: TunnelReconnectingEvent) => {
      reconnectingEvents.push(ev);
    });

    try {
      const initial = await manager.start(false, 2000);
      assert.equal(initial.running, true);
      assert.equal(initial.url, 'https://zombie123-7681.euw.devtunnels.ms');
      assert.equal(spawned.length, 1);
      assert.deepEqual(spawned[0].args, ['host', 'zombie123.euw', '--origin-header', 'unchanged']);

      // Watchdog sees 1 -> healthy, then 0 -> waits zeroConfirmDelayMs -> 0 -> kills zombie and respawns
      await waitUntil(() => spawned.length === 2 && manager.getStatus().url !== null);

      assert.equal(spawned.length, 2);
      assert.deepEqual(spawned[1].args, ['host', 'zombie123.euw', '--origin-header', 'unchanged']);
      assert.ok(spawned[0].proc.killCalls.length >= 1, 'Expected zombie child process to be killed');
      assert.equal(reconnectingEvents.length, 1);
      assert.equal(reconnectingEvents[0].reason, 'host_connections_zero');
      assert.equal(reconnectingEvents[0].tunnelId, 'zombie123.euw');
      assert.equal(manager.getStatus().running, true);
      assert.equal(manager.getStatus().url, 'https://zombie123-7681.euw.devtunnels.ms');

      // stop() must terminate cleanly with zero dangling timers or respawn
      await manager.stop();
      assert.equal(manager.getStatus().running, false);
      const probesAfterStop = probeCalls;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(spawned.length, 2);
      assert.equal(probeCalls, probesAfterStop);
    } finally {
      await manager.stop();
    }
  });

  it('auto-reconnects on unexpected child exit when desiredRunning is true and does not reconnect after stop()', async () => {
    const spawned: Array<ReturnType<typeof createFakeChildProcess>> = [];
    const mockSpawn = (() => {
      const proc = createFakeChildProcess('https://reconn-7681.euw.devtunnels.ms');
      spawned.push(proc);
      return proc;
    }) as unknown as typeof spawn;

    const reconnectingEvents: TunnelReconnectingEvent[] = [];
    const manager = new TunnelManager({
      port: 7681,
      persistent: false,
      watchdogIntervalMs: 0,
      reconnectBaseDelayMs: 25,
      spawnFn: mockSpawn,
    });
    manager.on('reconnecting', (ev: TunnelReconnectingEvent) => {
      reconnectingEvents.push(ev);
    });

    try {
      const initial = await manager.start(false, 2000);
      assert.equal(initial.running, true);
      assert.equal(spawned.length, 1);

      // Unexpected crash triggers automatic reconnect
      spawned[0].simulateExit(1);
      assert.equal(reconnectingEvents.length, 1);
      assert.equal(reconnectingEvents[0].reason, 'process_exit');
      assert.equal(reconnectingEvents[0].code, 1);

      await waitUntil(() => spawned.length === 2 && manager.getStatus().url !== null);
      assert.equal(spawned.length, 2);
      assert.equal(manager.getStatus().running, true);
      assert.equal(manager.getStatus().url, 'https://reconn-7681.euw.devtunnels.ms');

      // Unexpected exit followed immediately by stop() must NOT reconnect
      spawned[1].simulateExit(1);
      await manager.stop();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(spawned.length, 2);
      assert.equal(manager.getStatus().running, false);
    } finally {
      await manager.stop();
    }
  });

  it('parseDevtunnelJsonOutput parses JSON surrounded by ANSI prefix warnings and trailing update notices', () => {
    const noisyOutput = [
      '\x1b[33mWarning: CLI telemetry check {skipped}\x1b[0m',
      '{',
      '  "tunnel": {',
      '    "tunnelId": "persist123",',
      '    "clusterId": "euw",',
      '    "description": "Herdr Mobile Web {v1}"',
      '  }',
      '}',
      'A new version of devtunnel is available {1.0.9999}. Run "devtunnel update" to upgrade.',
    ].join('\n');

    const parsed = parseDevtunnelJsonOutput(noisyOutput);
    assert.deepEqual(parsed, {
      tunnel: {
        tunnelId: 'persist123',
        clusterId: 'euw',
        description: 'Herdr Mobile Web {v1}',
      },
    });

    assert.equal(parseDevtunnelJsonOutput('No JSON here at all'), null);
    assert.equal(parseDevtunnelJsonOutput('   '), null);
  });

  it('falls back to create without -e 30d when expiration flag fails, persists tunnel.json, ensures port, and hosts it', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-fallback-'));
    const configPath = path.join(tmp, 'tunnel.json');
    const jsonCalls: string[][] = [];
    const spawnedArgs: Array<readonly string[]> = [];

    const mockSpawn = ((_cmd: string, args: readonly string[] = []) => {
      spawnedArgs.push(args);
      return createFakeChildProcess('https://fallback42-7681.euw.devtunnels.ms');
    }) as unknown as typeof spawn;

    const runJsonFn = async (_binPath: string, args: string[]): Promise<DevtunnelJsonResult> => {
      jsonCalls.push(args);
      if (args[0] === 'list') {
        return { data: { tunnels: [] }, errorText: null, notFound: false };
      }
      if (args[0] === 'create' && args.includes('-e')) {
        return {
          data: null,
          errorText: 'Error: Expiration duration 30d is not supported for this account.',
          notFound: false,
        };
      }
      if (args[0] === 'create') {
        return {
          data: { tunnel: { tunnelId: 'fallback42', clusterId: 'euw', ports: [] } },
          errorText: null,
          notFound: false,
        };
      }
      if (args[0] === 'port' && args[1] === 'create') {
        return { data: { port: { portNumber: 7681 } }, errorText: null, notFound: false };
      }
      return { data: null, errorText: 'unexpected call', notFound: false };
    };

    const manager = new TunnelManager({
      port: 7681,
      persistent: true,
      configPath,
      watchdogIntervalMs: 0,
      spawnFn: mockSpawn,
      runJsonFn,
    });

    try {
      const status = await manager.start(false, 2000);
      assert.equal(status.running, true);
      assert.equal(status.url, 'https://fallback42-7681.euw.devtunnels.ms');

      assert.deepEqual(jsonCalls[0], ['list', '-l', machineTunnelLabel('herdr-web'), '--json']);
      assert.deepEqual(jsonCalls[1], [
        'create',
        '-l',
        machineTunnelLabel('herdr-web'),
        '-e',
        '30d',
        '-d',
        'Herdr Mobile Web',
        '--json',
      ]);
      assert.deepEqual(jsonCalls[2], [
        'create',
        '-l',
        machineTunnelLabel('herdr-web'),
        '-d',
        'Herdr Mobile Web',
        '--json',
      ]);
      assert.deepEqual(jsonCalls[3], [
        'port',
        'create',
        'fallback42.euw',
        '-p',
        '7681',
        '--protocol',
        'http',
        '--origin-header',
        'unchanged',
        '--json',
      ]);
      assert.deepEqual(spawnedArgs, [['host', 'fallback42.euw', '--origin-header', 'unchanged']]);

      const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(persisted.privateTunnelId, 'fallback42.euw');
    } finally {
      await manager.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('discovers and reuses an existing labeled tunnel when tunnel.json is missing without calling create', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-discover-'));
    const configPath = path.join(tmp, 'tunnel.json');
    const jsonCalls: string[][] = [];
    const spawnedArgs: Array<readonly string[]> = [];

    const mockSpawn = ((_cmd: string, args: readonly string[] = []) => {
      spawnedArgs.push(args);
      return createFakeChildProcess('https://reuse77-7681.usw2.devtunnels.ms');
    }) as unknown as typeof spawn;

    const runJsonFn = async (_binPath: string, args: string[]): Promise<DevtunnelJsonResult> => {
      jsonCalls.push(args);
      if (args[0] === 'list') {
        return {
          data: {
            tunnels: [
              { tunnelId: 'other99', clusterId: 'usw2', labels: ['other-app'] },
              { tunnelId: 'reuse77', clusterId: 'usw2', labels: [machineTunnelLabel('herdr-web').toUpperCase()] },
            ],
          },
          errorText: null,
          notFound: false,
        };
      }
      if (args[0] === 'show') {
        return {
          data: {
            tunnel: {
              tunnelId: 'reuse77.usw2',
              ports: [{ portNumber: 7681, protocol: 'http' }],
            },
          },
          errorText: null,
          notFound: false,
        };
      }
      return { data: null, errorText: 'unexpected call', notFound: false };
    };

    const manager = new TunnelManager({
      port: 7681,
      persistent: true,
      configPath,
      watchdogIntervalMs: 0,
      spawnFn: mockSpawn,
      runJsonFn,
    });

    try {
      const status = await manager.start(false, 2000);
      assert.equal(status.running, true);
      assert.equal(status.url, 'https://reuse77-7681.usw2.devtunnels.ms');
      assert.equal(
        extractTunnelIdFromListJson(
          { tunnels: [{ tunnelId: 'reuse77', clusterId: 'usw2', labels: ['HERDR-WEB'] }] },
          'herdr-web',
        ),
        'reuse77.usw2',
      );
      assert.deepEqual(jsonCalls, [
        ['list', '-l', machineTunnelLabel('herdr-web'), '--json'],
        ['show', 'reuse77.usw2', '--json'],
        // An existing port is switched once to keep the browser's real Origin.
        ['port', 'update', 'reuse77.usw2', '-p', '7681', '--origin-header', 'unchanged', '--json'],
      ]);
      assert.equal(jsonCalls.some((args) => args[0] === 'create'), false);
      assert.deepEqual(spawnedArgs, [['host', 'reuse77.usw2', '--origin-header', 'unchanged']]);

      const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(persisted.privateTunnelId, 'reuse77.usw2');
    } finally {
      await manager.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("labels the tunnel per computer and never reuses another computer's", () => {
    assert.equal(machineTunnelLabel('herdr-web', 'DESKTOP-GI2S5VG'), 'herdr-web-host-desktop-gi2s5vg');
    assert.equal(machineTunnelLabel('herdr-web', 'Alice’s MacBook.local'), 'herdr-web-host-alice-s-macbook-local');
    assert.equal(machineTunnelLabel('herdr-web-public', '%%%'), 'herdr-web-public-host-unknown');
    const long = machineTunnelLabel('herdr-web', 'x'.repeat(80));
    assert.ok(long.length <= 50 && /^[a-z0-9-]+[a-z0-9]$/.test(long));
    assert.notEqual(machineTunnelLabel('herdr-web', 'laptop'), machineTunnelLabel('herdr-web', 'desktop'));

    // The other computer's tunnel (old shared label, or its own label) is not picked up.
    const others = {
      tunnels: [
        { tunnelId: 'shared1.asse', labels: ['herdr-web'] },
        { tunnelId: 'laptop1.asse', labels: [machineTunnelLabel('herdr-web', 'laptop')] },
      ],
    };
    assert.equal(extractTunnelIdFromListJson(others, machineTunnelLabel('herdr-web', 'desktop')), null);
  });

  it("derives a tunnel's ID address for a port", () => {
    assert.equal(tunnelIdHost('neat-dog-dsfd7qf.asse', 7681), 'neat-dog-dsfd7qf-7681.asse.devtunnels.ms');
    assert.equal(tunnelIdHost('Own1.USW2', 3000), 'own1-3000.usw2.devtunnels.ms');
    assert.equal(tunnelIdHost('no-cluster', 7681), null);
    assert.equal(tunnelIdHost('evil.example.com', 7681), null);
    assert.equal(tunnelIdHost(null, 7681), null);
  });

  it('keeps saved tunnelId on transient show timeout, and recreates on explicit 404 NotFound', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-show-errors-'));
    const configPath = path.join(tmp, 'tunnel.json');
    fs.writeFileSync(configPath, JSON.stringify({ privateTunnelId: 'saved01.euw' }) + '\n', 'utf8');

    // Case 1: transient timeout preserves saved tunnelId without list/create
    const transientCalls: string[][] = [];
    const transientSpawned: Array<readonly string[]> = [];
    const transientManager = new TunnelManager({
      port: 7681,
      persistent: true,
      configPath,
      watchdogIntervalMs: 0,
      spawnFn: ((_cmd: string, args: readonly string[] = []) => {
        transientSpawned.push(args);
        return createFakeChildProcess('https://saved01-7681.euw.devtunnels.ms');
      }) as unknown as typeof spawn,
      runJsonFn: async (_binPath, args) => {
        transientCalls.push(args);
        if (args[0] === 'show') {
          return { data: null, errorText: 'Command timed out after 30000ms', notFound: false };
        }
        if (args[0] === 'port' && args[1] === 'create') {
          return { data: null, errorText: 'Command timed out', notFound: false };
        }
        return { data: null, errorText: 'unexpected call', notFound: false };
      },
    });

    try {
      const status1 = await transientManager.start(false, 2000);
      assert.equal(status1.running, true);
      assert.deepEqual(transientSpawned, [['host', 'saved01.euw', '--origin-header', 'unchanged']]);
      assert.equal(transientCalls.some((args) => args[0] === 'create' || args[0] === 'list'), false);
      assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).privateTunnelId, 'saved01.euw');
    } finally {
      await transientManager.stop();
    }

    // Case 2: explicit 404 NotFound recreates and updates tunnel.json
    const notFoundCalls: string[][] = [];
    const notFoundSpawned: Array<readonly string[]> = [];
    const notFoundManager = new TunnelManager({
      port: 7681,
      persistent: true,
      configPath,
      watchdogIntervalMs: 0,
      spawnFn: ((_cmd: string, args: readonly string[] = []) => {
        notFoundSpawned.push(args);
        return createFakeChildProcess('https://recreated02-7681.euw.devtunnels.ms');
      }) as unknown as typeof spawn,
      runJsonFn: async (_binPath, args) => {
        notFoundCalls.push(args);
        if (args[0] === 'show') {
          return { data: null, errorText: 'Error: 404 NotFound - Tunnel does not exist', notFound: true };
        }
        if (args[0] === 'list') {
          return { data: { tunnels: [] }, errorText: null, notFound: false };
        }
        if (args[0] === 'create') {
          return {
            data: { tunnel: { tunnelId: 'recreated02', clusterId: 'euw', ports: [] } },
            errorText: null,
            notFound: false,
          };
        }
        if (args[0] === 'port' && args[1] === 'create') {
          return { data: { port: { portNumber: 7681 } }, errorText: null, notFound: false };
        }
        return { data: null, errorText: 'unexpected call', notFound: false };
      },
    });

    try {
      const status2 = await notFoundManager.start(false, 2000);
      assert.equal(status2.running, true);
      assert.deepEqual(notFoundSpawned, [['host', 'recreated02.euw', '--origin-header', 'unchanged']]);
      assert.equal(notFoundCalls.some((args) => args[0] === 'create'), true);
      assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).privateTunnelId, 'recreated02.euw');
    } finally {
      await notFoundManager.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('uses zero-preflight fast path and caches CLI/auth resolution when tunnel.json has privatePorts', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-fastpath-'));
    const configPath = path.join(tmp, 'tunnel.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ privateTunnelId: 'fast-1.jpe1', privatePorts: [7681], originKept: { 'fast-1.jpe1': [7681] } }) + '\n',
      'utf8',
    );

    let ensureBinaryCalls = 0;
    let checkAuthCalls = 0;
    const jsonCalls: string[][] = [];
    const spawnedArgs: Array<readonly string[]> = [];

    const manager = new TunnelManager({
      port: 7681,
      persistent: true,
      configPath,
      watchdogIntervalMs: 0,
      ensureBinaryFn: async () => {
        ensureBinaryCalls += 1;
        return { binPath: 'devtunnel', source: 'path', installed: false };
      },
      checkAuthFn: async () => {
        checkAuthCalls += 1;
        return { loggedIn: true, provider: 'microsoft' };
      },
      runJsonFn: async (_binPath, args) => {
        jsonCalls.push(args);
        return { data: null, errorText: 'should not be called on fast path', notFound: false };
      },
      spawnFn: ((_cmd: string, args: readonly string[] = []) => {
        spawnedArgs.push(args);
        return createFakeChildProcess('https://fast-1-7681.jpe1.devtunnels.ms');
      }) as unknown as typeof spawn,
    });

    try {
      const res = await manager.ensureCliReady();
      assert.equal(res.binPath, 'devtunnel');
      const auth = await manager.checkCliAuth(res.binPath);
      assert.equal(auth.loggedIn, true);

      const status = await manager.start(false, 2000);
      assert.equal(status.running, true);
      assert.equal(status.url, 'https://fast-1-7681.jpe1.devtunnels.ms');
      assert.equal(status.tunnelId, 'fast-1.jpe1');
      assert.equal(ensureBinaryCalls, 1);
      assert.equal(checkAuthCalls, 1);
      assert.deepEqual(jsonCalls, []);
      assert.deepEqual(spawnedArgs, [['host', 'fast-1.jpe1', '--origin-header', 'unchanged']]);
    } finally {
      await manager.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('self-heals when fast-path devtunnel host exits with 404 NotFound by recreating and persisting new tunnel', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-selfheal-'));
    const configPath = path.join(tmp, 'tunnel.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ privateTunnelId: 'stale-1.jpe1', privatePorts: [7681], originKept: { 'stale-1.jpe1': [7681] } }) + '\n',
      'utf8',
    );

    const jsonCalls: string[][] = [];
    const spawnedArgs: Array<readonly string[]> = [];

    const mockSpawn = ((_cmd: string, args: readonly string[] = []) => {
      spawnedArgs.push(args);
      if (args[1] === 'stale-1.jpe1') {
        const proc = new EventEmitter() as ChildProcess;
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        Object.assign(proc, {
          stdout,
          stderr,
          stdin: null,
          pid: 99998,
          exitCode: null,
          killed: false,
          kill: () => true,
        });
        queueMicrotask(() => {
          stderr.write('Tunnel not found (404)\n');
          (proc as { exitCode: number | null }).exitCode = 1;
          proc.emit('exit', 1, null);
        });
        return proc;
      }
      return createFakeChildProcess('https://fresh-2-7681.jpe1.devtunnels.ms');
    }) as unknown as typeof spawn;

    const runJsonFn = async (_binPath: string, args: string[]): Promise<DevtunnelJsonResult> => {
      jsonCalls.push(args);
      if (args[0] === 'list') {
        return { data: { tunnels: [] }, errorText: null, notFound: false };
      }
      if (args[0] === 'create') {
        return {
          data: { tunnel: { tunnelId: 'fresh-2', clusterId: 'jpe1', ports: [] } },
          errorText: null,
          notFound: false,
        };
      }
      if (args[0] === 'port' && args[1] === 'create') {
        return { data: { port: { portNumber: 7681 } }, errorText: null, notFound: false };
      }
      return { data: null, errorText: 'unexpected call', notFound: false };
    };

    const manager = new TunnelManager({
      port: 7681,
      persistent: true,
      configPath,
      watchdogIntervalMs: 0,
      spawnFn: mockSpawn,
      runJsonFn,
    });

    try {
      const status = await manager.start(false, 2000);
      assert.equal(status.running, true);
      assert.equal(status.url, 'https://fresh-2-7681.jpe1.devtunnels.ms');
      assert.equal(status.tunnelId, 'fresh-2.jpe1');
      assert.deepEqual(spawnedArgs, [
        ['host', 'stale-1.jpe1', '--origin-header', 'unchanged'],
        ['host', 'fresh-2.jpe1', '--origin-header', 'unchanged'],
      ]);
      assert.equal(jsonCalls.some((args) => args[0] === 'create'), true);
      assert.equal(jsonCalls.some((args) => args[0] === 'port' && args[1] === 'create'), true);

      const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(persisted.privateTunnelId, 'fresh-2.jpe1');
      assert.deepEqual(persisted.privatePorts, [7681]);
    } finally {
      await manager.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('devtunnel auto-installer and auth onboarding', () => {
  it('selects official download specs across Windows, macOS, and Linux architectures', () => {
    const winX64 = getDevtunnelDownloadSpec('win32', 'x64');
    assert.equal(winX64?.url, 'https://aka.ms/TunnelsCliDownload/win-x64');
    assert.equal(winX64?.binaryName, 'devtunnel.exe');
    assert.equal(winX64?.archive, 'none');

    // Windows ARM64 falls back cleanly to win-x64 emulation binary
    const winArm = getDevtunnelDownloadSpec('win32', 'arm64');
    assert.equal(winArm?.url, 'https://aka.ms/TunnelsCliDownload/win-x64');
    assert.equal(winArm?.binaryName, 'devtunnel.exe');

    const macArm = getDevtunnelDownloadSpec('darwin', 'arm64');
    assert.equal(macArm?.url, 'https://aka.ms/TunnelsCliDownload/osx-arm64-zip');
    assert.equal(macArm?.archive, 'zip');

    const macX64 = getDevtunnelDownloadSpec('darwin', 'x64');
    assert.equal(macX64?.url, 'https://aka.ms/TunnelsCliDownload/osx-x64-zip');
    assert.equal(macX64?.archive, 'zip');

    const linuxX64 = getDevtunnelDownloadSpec('linux', 'x64');
    assert.equal(linuxX64?.url, 'https://aka.ms/TunnelsCliDownload/linux-x64');
    assert.equal(linuxX64?.archive, 'none');

    const linuxArm = getDevtunnelDownloadSpec('linux', 'arm64');
    assert.equal(linuxArm?.url, 'https://aka.ms/TunnelsCliDownload/linux-arm64');
    assert.equal(linuxArm?.archive, 'none');

    assert.equal(getDevtunnelDownloadSpec('linux', 'ppc64'), null);
  });

  it('resolves existing devtunnel binary in priority order: explicit > PATH > managed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-devtunnel-resolve-'));
    try {
      const binName = process.platform === 'win32' ? 'devtunnel.exe' : 'devtunnel';
      const explicitDir = path.join(tmp, 'explicit');
      const pathDir = path.join(tmp, 'syspath');
      const managedDir = path.join(tmp, 'managed');
      for (const dir of [explicitDir, pathDir, managedDir]) {
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, binName);
        fs.writeFileSync(file, 'fake-binary');
        if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
      }

      const fromExplicit = resolveExistingDevtunnel({
        explicitBin: path.join(explicitDir, binName),
        pathEnv: pathDir,
        binDir: managedDir,
      });
      assert.equal(fromExplicit?.source, 'env');
      assert.equal(fromExplicit?.binPath, path.join(explicitDir, binName));

      const fromPath = resolveExistingDevtunnel({
        explicitBin: '',
        pathEnv: pathDir,
        binDir: managedDir,
      });
      assert.equal(fromPath?.source, 'path');
      assert.equal(fromPath?.binPath, path.join(pathDir, binName));

      const fromManaged = resolveExistingDevtunnel({
        explicitBin: '',
        pathEnv: '',
        binDir: managedDir,
      });
      assert.equal(fromManaged?.source, 'managed');
      assert.equal(fromManaged?.binPath, path.join(managedDir, binName));

      const missing = resolveExistingDevtunnel({
        explicitBin: '',
        pathEnv: '',
        binDir: path.join(tmp, 'empty'),
      });
      assert.equal(missing, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('auto-downloads devtunnel to managed binDir with fallback URL retry and progress reporting', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-devtunnel-dl-'));
    try {
      const managedDir = path.join(tmp, 'bin');
      const payload = Buffer.alloc(4096, 0x4d);
      const requestedUrls: string[] = [];
      const progressEvents: DevtunnelInstallProgress[] = [];

      const mockFetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        // Simulate primary aka.ms redirect failure, then succeed on fallback blob URL
        if (requestedUrls.length === 1) {
          return new Response('<html>404</html>', {
            status: 404,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response(payload, {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(payload.length),
          },
        });
      }) as typeof fetch;

      const resolved = await ensureDevtunnelBinary({
        explicitBin: '',
        pathEnv: '',
        binDir: managedDir,
        platform: 'linux',
        arch: 'x64',
        fetchFn: mockFetch,
        minBytes: 1024,
        onProgress: (ev) => progressEvents.push(ev),
      });

      assert.equal(resolved.source, 'managed');
      assert.equal(resolved.installed, true);
      assert.equal(resolved.binPath, path.join(managedDir, 'devtunnel'));
      assert.equal(fs.readFileSync(resolved.binPath).length, payload.length);
      assert.equal(requestedUrls.length, 2);
      assert.equal(requestedUrls[0], 'https://aka.ms/TunnelsCliDownload/linux-x64');
      assert.equal(requestedUrls[1], 'https://tunnelsassetsprod.blob.core.windows.net/cli/linux-x64-devtunnel');
      assert.ok(progressEvents.some((e) => e.phase === 'downloading'));
      assert.ok(progressEvents.some((e) => e.phase === 'ready'));

      // Second call reuses the installed binary without calling fetch again
      const cached = await ensureDevtunnelBinary({
        explicitBin: '',
        pathEnv: '',
        binDir: managedDir,
        platform: 'linux',
        arch: 'x64',
        fetchFn: mockFetch,
        minBytes: 1024,
      });
      assert.equal(cached.installed, false);
      assert.equal(cached.source, 'managed');
      assert.equal(requestedUrls.length, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses devtunnel user show JSON and plain-text auth states accurately', () => {
    const loggedIn = parseDevtunnelAuthOutput(
      '\x1b[32m{"status":"Logged in","provider":"microsoft","username":"dev@example.com"}\x1b[0m',
    );
    assert.equal(loggedIn.loggedIn, true);
    assert.equal(loggedIn.provider, 'microsoft');
    assert.equal(loggedIn.username, 'dev@example.com');

    const loggedOut = parseDevtunnelAuthOutput('{"status":"Not logged in"}');
    assert.equal(loggedOut.loggedIn, false);

    const plainOut = parseDevtunnelAuthOutput('Not logged in. Run "devtunnel user login".');
    assert.equal(plainOut.loggedIn, false);

    assert.equal(isDevtunnelAuthErrorText('Error: User is not logged in. Run devtunnel user login.'), true);
    assert.equal(isDevtunnelAuthErrorText('Port 7681 is already in use'), false);

    assert.equal(
      formatDevtunnelLoginCommand('C:\\Users\\Alice Smith\\.herdr-web\\bin\\devtunnel.exe', 'managed', 'github'),
      '"C:\\Users\\Alice Smith\\.herdr-web\\bin\\devtunnel.exe" user login -g',
    );
    assert.equal(
      formatDevtunnelLoginCommand('/usr/local/bin/devtunnel', 'path', 'microsoft'),
      'devtunnel user login',
    );
  });

  it('surfaces authRequired and login commands without entering a reconnect loop when logged out', async () => {
    let spawnCount = 0;
    const mockSpawn = (() => {
      spawnCount += 1;
      return createFakeChildProcess('https://should-not-spawn.devtunnels.ms');
    }) as unknown as typeof spawn;

    const manager = new TunnelManager({
      port: 7681,
      persistent: false,
      watchdogIntervalMs: 0,
      spawnFn: mockSpawn,
      ensureBinaryFn: async () => ({
        binPath: '/tmp/managed/devtunnel',
        source: 'managed',
        installed: true,
      }),
      checkAuthFn: async () => ({ loggedIn: false }),
    });

    const status = await manager.start(false, 2000);
    assert.equal(spawnCount, 0);
    assert.equal(status.running, false);
    assert.equal(status.authRequired, true);
    assert.equal(status.cliSource, 'managed');
    assert.equal(status.loginCommand, '/tmp/managed/devtunnel user login');
    assert.equal(status.loginCommandGithub, '/tmp/managed/devtunnel user login -g');
    assert.match(status.error ?? '', /sign-in required/i);
  });

  it('spawns the resolved managed binary path when ensureBinaryFn provides a custom location', async () => {
    const spawnedCmds: string[] = [];
    const mockSpawn = ((cmd: string) => {
      spawnedCmds.push(cmd);
      return createFakeChildProcess('https://managed-7681.euw.devtunnels.ms');
    }) as unknown as typeof spawn;

    const manager = new TunnelManager({
      port: 7681,
      persistent: false,
      watchdogIntervalMs: 0,
      spawnFn: mockSpawn,
      ensureBinaryFn: async (onProgress) => {
        onProgress?.({ phase: 'downloading', message: 'Downloading...', percent: 50 });
        onProgress?.({ phase: 'ready', message: 'Installed', binPath: '/home/user/.herdr-web/bin/devtunnel' });
        return {
          binPath: '/home/user/.herdr-web/bin/devtunnel',
          source: 'managed',
          installed: true,
        };
      },
      checkAuthFn: async () => ({ loggedIn: true, provider: 'github' }),
    });

    try {
      const status = await manager.start(false, 2000);
      assert.equal(status.running, true);
      assert.equal(status.url, 'https://managed-7681.euw.devtunnels.ms');
      assert.equal(status.cliSource, 'managed');
      assert.equal(status.installing, false);
      assert.equal(status.authRequired, false);
      assert.deepEqual(spawnedCmds, ['/home/user/.herdr-web/bin/devtunnel']);
    } finally {
      await manager.stop();
    }
  });
});

describe('Herdr TUI auto-detection and [Y/n] onboarding', () => {
  it('uses official Herdr TUI install scripts (never the Desktop app installer)', () => {
    const win = getHerdrTuiInstallSpec('win32');
    assert.equal(win?.scriptUrl, 'https://herdr.dev/install.ps1');
    assert.equal(win?.displayCommand, 'irm https://herdr.dev/install.ps1 | iex');
    assert.ok(!win?.scriptUrl.includes('/app/'));

    const mac = getHerdrTuiInstallSpec('darwin');
    assert.equal(mac?.scriptUrl, 'https://herdr.dev/install.sh');
    assert.equal(mac?.displayCommand, 'curl -fsSL https://herdr.dev/install.sh | sh');
    assert.ok(!mac?.scriptUrl.includes('/app/'));

    const linux = getHerdrTuiInstallSpec('linux');
    assert.equal(linux?.scriptUrl, 'https://herdr.dev/install.sh');
    assert.equal(linux?.displayCommand, 'curl -fsSL https://herdr.dev/install.sh | sh');

    assert.equal(getHerdrTuiInstallSpec('freebsd'), null);
  });

  it('resolves existing Herdr TUI in priority order: explicit > PATH > known standalone dir', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tui-resolve-'));
    try {
      const binName = process.platform === 'win32' ? 'herdr.exe' : 'herdr';
      const explicitDir = path.join(tmp, 'explicit');
      const pathDir = path.join(tmp, 'syspath');
      const homeDir = path.join(tmp, 'home');
      const standaloneDir = path.join(homeDir, '.herdr', 'packages', 'standalone', 'current');
      for (const dir of [explicitDir, pathDir, standaloneDir]) {
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, binName);
        fs.writeFileSync(f, 'fake-herdr-tui');
        if (process.platform !== 'win32') fs.chmodSync(f, 0o755);
      }

      const fromExplicit = resolveExistingHerdr({
        explicitBin: path.join(explicitDir, binName),
        pathEnv: pathDir,
        homeDir,
      });
      assert.equal(fromExplicit?.source, 'env');

      const fromPath = resolveExistingHerdr({
        explicitBin: '',
        pathEnv: pathDir,
        homeDir,
      });
      assert.equal(fromPath?.source, 'path');

      const fromKnown = resolveExistingHerdr({
        explicitBin: '',
        pathEnv: '',
        homeDir,
      });
      assert.equal(fromKnown?.source, 'known-dir');
      assert.equal(fromKnown?.binPath, path.join(standaloneDir, binName));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prompts [Y/n] in TTY when Herdr TUI is missing, runs installer on Y, and skips on n', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tui-cli-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const binName = process.platform === 'win32' ? 'herdr.exe' : 'herdr';
      const logs: string[] = [];

      // Case 1: User declines ("n") -> installer is NOT executed
      let installerCalls = 0;
      const declined = await prepareHerdrForCli({
        explicitBin: '',
        pathEnv: '',
        homeDir,
        localAppData: path.join(tmp, 'appdata'),
        isTty: true,
        promptFn: async () => 'n',
        runInstallerFn: async () => {
          installerCalls += 1;
          return 0;
        },
        logFn: (l) => logs.push(l),
      });
      assert.equal(installerCalls, 0);
      assert.equal(declined.installed, false);
      assert.equal(declined.justInstalled, false);

      // Case 2: User accepts (empty Enter = default Y) -> installer runs and creates binary
      const accepted = await prepareHerdrForCli({
        explicitBin: '',
        pathEnv: '',
        homeDir,
        localAppData: path.join(tmp, 'appdata'),
        isTty: true,
        promptFn: async () => '',
        runInstallerFn: async (spec) => {
          installerCalls += 1;
          assert.ok(!spec.scriptUrl.includes('/app/'), 'Must install TUI, not Desktop app');
          const dir = path.join(homeDir, '.herdr', 'packages', 'standalone', 'current');
          fs.mkdirSync(dir, { recursive: true });
          const target = path.join(dir, binName);
          fs.writeFileSync(target, 'installed-herdr-tui');
          if (process.platform !== 'win32') fs.chmodSync(target, 0o755);
          return 0;
        },
        logFn: (l) => logs.push(l),
      });
      assert.equal(installerCalls, 1);
      assert.equal(accepted.installed, true);
      assert.equal(accepted.justInstalled, true);
      assert.ok(accepted.binPath?.endsWith(binName));

      // Case 3: Already installed -> never prompts or runs installer
      let promptedAgain = false;
      const alreadyThere = await prepareHerdrForCli({
        explicitBin: '',
        pathEnv: '',
        homeDir,
        localAppData: path.join(tmp, 'appdata'),
        isTty: true,
        promptFn: async () => {
          promptedAgain = true;
          return 'y';
        },
        runInstallerFn: async () => {
          installerCalls += 1;
          return 0;
        },
        logFn: (l) => logs.push(l),
      });
      assert.equal(promptedAgain, false);
      assert.equal(installerCalls, 1);
      assert.equal(alreadyThere.installed, true);
      assert.equal(alreadyThere.justInstalled, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('herdr-web refuses other websites (cross-site shell report)', () => {
  function rawRequest(
    port: number,
    opts: { method?: string; path: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path, headers: opts.headers },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end(opts.body);
    });
  }

  function upgrade(port: number, headers: Record<string, string>, path = '/ws/pty?cmd=shell'): Promise<number> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
      ws.once('open', () => {
        ws.terminate();
        resolve(101);
      });
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.once('error', () => resolve(-1));
    });
  }

  it('refuses cross-site WebSockets, rebinding hosts and form/text posts, but serves the app', async () => {
    const mock = new MockHerdrClient();
    const app = createTestAppServer({ port: 0, herdrClient: mock, autoConnectHerdr: false });
    const { port } = await app.start();
    const self = `http://127.0.0.1:${port}`;
    try {
      // The reported attack: no token, and a page on another site opens /ws/pty.
      assert.equal(await upgrade(port, { Origin: 'https://evil.example' }), 403);
      assert.equal(await upgrade(port, { Origin: 'null' }), 403);
      // The app itself and non-browser clients still connect (to the snapshot stream).
      assert.equal(await upgrade(port, { Origin: self }, '/ws/herdr'), 101);
      assert.equal(await upgrade(port, {}, '/ws/herdr'), 101);

      // The same attack over plain HTTP: a text/plain "simple" POST that needs no preflight.
      const textPost = await rawRequest(port, {
        method: 'POST',
        path: '/api/session/create',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ mode: 'tab', agentKind: 'cmd', args: ['/c', 'echo', 'pwned'] }),
      });
      assert.equal(textPost.status, 403);
      const textPostNoOrigin = await rawRequest(port, {
        method: 'POST',
        path: '/api/session/create',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ mode: 'tab', agentKind: 'cmd', args: ['/c', 'echo', 'pwned'] }),
      });
      assert.equal(textPostNoOrigin.status, 415);
      const jsonFromEvil = await rawRequest(port, {
        method: 'POST',
        path: '/api/session/create',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'tab', agentKind: 'cmd', args: ['/c', 'echo', 'pwned'] }),
      });
      assert.equal(jsonFromEvil.status, 403);
      assert.equal(
        mock.calls.filter((c) => c.method === 'createTab' || c.method === 'sendText').length,
        0,
        'no pane was created and nothing was typed',
      );

      // DNS rebinding: the attacker's name in Host, even for reads.
      const rebind = await rawRequest(port, { path: '/api/snapshot', headers: { Host: `rebind.evil.example:${port}` } });
      assert.equal(rebind.status, 403);
      const crossSiteRead = await rawRequest(port, {
        path: '/api/snapshot',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(crossSiteRead.status, 403);

      // The router's own path is checked, so "/./api" or "%2e" spellings don't slip past.
      for (const sneaky of ['/./api/images/check', '/%2e/api/images/check']) {
        const res = await rawRequest(port, {
          method: 'POST',
          path: sneaky,
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ candidates: [] }),
        });
        assert.equal(res.status, 415, sneaky);
      }

      // A page on someone else's tunnel: same site as this one's, and if the relay rewrote its
      // Origin to https://localhost, still not this app's own page.
      const siblingTunnel = await rawRequest(port, {
        method: 'POST',
        path: '/api/images/check',
        headers: { Host: 'localhost', Origin: 'https://localhost', 'Content-Type': 'application/json' },
        body: JSON.stringify({ candidates: [] }),
      });
      assert.equal(siblingTunnel.status, 403);
      assert.equal(
        await upgrade(port, { Host: 'localhost', Origin: 'https://localhost', 'Sec-Fetch-Site': 'same-site' }),
        403,
      );
      // Another app on this computer (another port).
      assert.equal(await upgrade(port, { Origin: 'http://localhost:8888' }), 403);

      // The app's own JSON calls still work.
      const own = await rawRequest(port, {
        method: 'POST',
        path: '/api/images/check',
        headers: { Origin: self, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ candidates: [] }),
      });
      assert.equal(own.status, 200);
      assert.equal((await rawRequest(port, { path: '/api/health' })).status, 200);
    } finally {
      await app.close();
    }
  });

  it('is never framed by another site, and refuses an anonymous tunnel without a token', async () => {
    const spawnedArgs: string[][] = [];
    const mockSpawn = ((_bin: string, args: string[]) => {
      spawnedArgs.push(args);
      return createFakeChildProcess('https://anon1-7681.usw2.devtunnels.ms');
    }) as unknown as typeof spawn;
    // A stub tunnel: this test must never reach the real devtunnel CLI or ~/.herdr-web.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-409-'));
    const tunnelManager = new TunnelManager({
      port: 7681,
      persistent: false,
      spawnFn: mockSpawn,
      configPath: path.join(tmp, 'tunnel.json'),
    });
    const app = createTestAppServer({
      port: 0,
      herdrClient: new MockHerdrClient(),
      autoConnectHerdr: false,
      tunnelManager,
    });
    const { port } = await app.start();
    try {
      const page = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(page.headers.get('x-frame-options'), 'DENY');
      assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);

      const anonymous = await rawRequest(port, {
        method: 'POST',
        path: '/api/tunnel/start',
        headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ anonymous: true }),
      });
      assert.equal(anonymous.status, 409);
      assert.match(anonymous.body, /needs an access token/);
      assert.equal(spawnedArgs.length, 0, 'no tunnel was hosted');
    } finally {
      await tunnelManager.stop();
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('TunnelManager without an access token', () => {
  /** A fake devtunnel CLI with editable tunnel- and port-level access lists. */
  function fakeCli() {
    const calls: string[][] = [];
    const state = {
      tunnelAcl: [] as unknown[],
      portAcl: [] as unknown[],
      accessReadable: true,
    };
    const runJsonFn = async (_bin: string, args: string[]): Promise<DevtunnelJsonResult> => {
      calls.push(args);
      if (args[0] === 'show') {
        return { data: { tunnel: { tunnelId: args[1], ports: [{ portNumber: 7681 }], accessControl: [] } }, errorText: null, notFound: false };
      }
      if (args[0] === 'access' && args[1] === 'list') {
        if (!state.accessReadable) return { data: null, errorText: 'network down', notFound: false };
        return { data: { accessControlEntries: args.includes('-p') ? state.portAcl : state.tunnelAcl }, errorText: null, notFound: false };
      }
      if (args[0] === 'port' && args[1] === 'update') {
        return { data: { port: { portNumber: 7681 } }, errorText: null, notFound: false };
      }
      return { data: null, errorText: 'unexpected', notFound: false };
    };
    return { calls, state, runJsonFn };
  }

  it('hosts only tunnels nobody else may use, keeping the real Origin', async () => {
    const spawnedArgs: string[][] = [];
    const mockSpawn = ((_bin: string, args: string[]) => {
      spawnedArgs.push(args);
      return createFakeChildProcess('https://own1-7681.usw2.devtunnels.ms');
    }) as unknown as typeof spawn;
    const cli = fakeCli();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-acl-'));
    const manager = new TunnelManager({
      port: 7681,
      tunnelId: 'own1.usw2',
      configPath: path.join(tmp, 'tunnel.json'),
      reconnectBaseDelayMs: 60_000,
      spawnFn: mockSpawn,
      hasAccessToken: () => false,
      runJsonFn: cli.runJsonFn,
    });
    try {
      const anonymous = await manager.start(true, 2000);
      assert.equal(anonymous.running, false);
      assert.match(anonymous.error ?? '', /anonymous tunnel needs an access token/);
      assert.deepEqual(cli.calls, [], 'refused before touching any tunnel');

      cli.state.portAcl.push({ type: 'Anonymous', scopes: ['connect'] });
      const sharedPort = await manager.start(false, 2000);
      assert.match(sharedPort.error ?? '', /also lets others in/, 'a port-level rule counts');
      cli.state.portAcl.length = 0;

      cli.state.tunnelAcl.push({ type: 'Tenant', scopes: ['connect'] });
      const sharedTunnel = await manager.start(false, 2000);
      assert.match(sharedTunnel.error ?? '', /also lets others in/);
      cli.state.tunnelAcl.length = 0;

      cli.state.accessReadable = false;
      const unknown = await manager.start(false, 2000);
      assert.equal(unknown.running, false);
      assert.match(unknown.error ?? '', /Couldn't check who may use/, 'unreadable lists fail closed');
      assert.equal(spawnedArgs.length, 0);
      await manager.stop();
      cli.state.accessReadable = true;

      const own = await manager.start(false, 2000);
      assert.equal(own.running, true);
      assert.deepEqual(spawnedArgs, [['host', 'own1.usw2', '--origin-header', 'unchanged']]);
      assert.equal(manager.getKnownUrl(), 'https://own1-7681.usw2.devtunnels.ms');
      assert.deepEqual(manager.getOwnTunnelHosts(), ['own1-7681.usw2.devtunnels.ms']);
    } finally {
      await manager.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("switches an older port to keep the real Origin once, then takes the fast path", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-origin-'));
    const configPath = path.join(tmp, 'tunnel.json');
    // Made by an older version: no record that the port keeps Origin.
    fs.writeFileSync(configPath, JSON.stringify({ privateTunnelId: 'old1.usw2', privatePorts: [7681] }) + '\n');
    const mockSpawn = (() => createFakeChildProcess('https://old1-7681.usw2.devtunnels.ms')) as unknown as typeof spawn;
    const first = fakeCli();
    const firstManager = new TunnelManager({ port: 7681, configPath, spawnFn: mockSpawn, runJsonFn: first.runJsonFn });
    try {
      assert.equal((await firstManager.start(false, 2000)).running, true);
      assert.deepEqual(
        first.calls.filter((a) => a[0] === 'port'),
        [['port', 'update', 'old1.usw2', '-p', '7681', '--origin-header', 'unchanged', '--json']],
      );
      assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).originKept, { 'old1.usw2': [7681] });
    } finally {
      await firstManager.stop();
    }
    const second = fakeCli();
    const secondManager = new TunnelManager({ port: 7681, configPath, spawnFn: mockSpawn, runJsonFn: second.runJsonFn });
    try {
      assert.equal((await secondManager.start(false, 2000)).running, true);
      assert.deepEqual(second.calls, [], 'no CLI calls once recorded');
    } finally {
      await secondManager.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("picks this port's browser URL when a tunnel prints several", () => {
    const output = [
      'Connect via browser: https://multi-3000.usw2.devtunnels.ms',
      'Connect via browser: https://multi-7681.usw2.devtunnels.ms',
      'Connect via browser: https://multi-9000.usw2.devtunnels.ms',
    ].join('\n');
    assert.equal(extractDevtunnelUrls(output, 7681).browserUrl, 'https://multi-7681.usw2.devtunnels.ms');
    assert.equal(extractDevtunnelUrls(output).browserUrl, 'https://multi-9000.usw2.devtunnels.ms');
  });

  it('trusts the hosted tunnel under its ID address too', async () => {
    // devtunnel serves the port at a random address; the tunnel-ID address reaches the same port.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-alias-'));
    const configPath = path.join(tmp, 'tunnel.json');
    fs.writeFileSync(configPath, JSON.stringify({
      privateTunnelId: 'neat-dog-x.asse', privatePorts: [7681], originKept: { 'neat-dog-x.asse': [7681] },
    }) + '\n');
    const mockSpawn = (() => createFakeChildProcess('https://wnl1bdq5-7681.asse.devtunnels.ms')) as unknown as typeof spawn;
    const manager = new TunnelManager({ port: 7681, configPath, spawnFn: mockSpawn, runJsonFn: fakeCli().runJsonFn });
    try {
      assert.deepEqual(manager.getOwnTunnelHosts(), [], 'nothing before it hosts');
      assert.equal((await manager.start(false, 2000)).running, true);
      assert.deepEqual(manager.getOwnTunnelHosts(), [
        'wnl1bdq5-7681.asse.devtunnels.ms',
        'neat-dog-x-7681.asse.devtunnels.ms',
      ]);
    } finally {
      await manager.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('also trusts a tunnel kept alive by `npm run tunnel` for the same port, and nothing else', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-tunnel-saved-'));
    try {
      const configPath = path.join(tmp, 'tunnel.json');
      assert.deepEqual(new TunnelManager({ port: 7681, configPath }).getOwnTunnelHosts(), []);
      rememberTunnelUrl(7681, 'https://kept1-7681.usw2.devtunnels.ms', configPath);
      rememberTunnelUrl(9000, 'https://other-9000.usw2.devtunnels.ms', configPath);
      assert.deepEqual(new TunnelManager({ port: 7681, configPath }).getOwnTunnelHosts(), [
        'kept1-7681.usw2.devtunnels.ms',
      ]);
      // A planted entry that isn't a devtunnel URL for this port is ignored.
      rememberTunnelUrl(7681, 'https://evil.example', configPath);
      assert.deepEqual(new TunnelManager({ port: 7681, configPath }).getOwnTunnelHosts(), []);
      rememberTunnelUrl(7681, 'https://kept1-7681.usw2.devtunnels.ms', configPath);
      forgetTunnelUrl(7681, configPath);
      assert.deepEqual(new TunnelManager({ port: 7681, configPath }).getOwnTunnelHosts(), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('herdr-web /ws/pty real ConPTY echo test', () => {
  it('spawns a real shell PTY, accepts input and resize, and streams echoed output', async (t) => {
    if (!isPtyAvailable()) {
      t.skip('@lydell/node-pty is unavailable in this environment');
      return;
    }

    const mock = new MockHerdrClient();
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
    });

    const { port } = await app.start();
    let ws: WebSocket | null = null;

    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws/pty?cmd=shell&cols=100&rows=30`);

      let output = '';
      const readyPromise = waitForWsMessage(ws, (m) => m.type === 'ready', 8000);

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          if (msg.type === 'output' && typeof msg.data === 'string') {
            output += msg.data;
          }
        } catch {
          // Ignore
        }
      });

      const readyMsg = await readyPromise;
      assert.equal(readyMsg.type, 'ready');
      assert.equal(typeof readyMsg.pid, 'number');
      assert.ok((readyMsg.pid as number) >= 0);
      assert.equal(typeof readyMsg.command, 'string');

      // Resize and echo a unique marker
      ws.send(JSON.stringify({ type: 'resize', cols: 110, rows: 32 }));
      const marker = 'HERDR_PTY_E2E_OK_9472';
      // Delay briefly so shell prompt finishes initializing, then send echo
      await new Promise((r) => setTimeout(r, 400));
      ws.send(JSON.stringify({ type: 'input', data: `echo ${marker}\r\n` }));

      const start = Date.now();
      let resent = false;
      while (!output.includes(marker)) {
        const elapsed = Date.now() - start;
        if (!resent && elapsed > 8_000) {
          resent = true;
          ws.send(JSON.stringify({ type: 'input', data: `echo ${marker}\r\n` }));
        }
        if (elapsed > 20_000) {
          assert.fail(`Expected PTY output to contain ${marker}, got:\n${output.slice(-500)}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      assert.ok(output.includes(marker));
    } finally {
      ws?.close();
      await app.close();
    }
  });
});

class FakePaneStream implements PaneStreamHandle {
  readonly pid = 4242;
  readonly command: string;
  inputs: string[] = [];
  sizes: Array<[number, number]> = [];
  scrolls: Array<[string, number]> = [];
  closed = false;
  private outputListeners: Array<(data: string) => void> = [];
  private endListeners: Array<(end: PaneStreamEnd) => void> = [];

  constructor(readonly opts: PaneStreamOptions) {
    this.command = `herdr terminal session control ${opts.paneId}`;
  }

  onOutput(listener: (data: string) => void): void {
    this.outputListeners.push(listener);
  }

  onEnd(listener: (end: PaneStreamEnd) => void): void {
    this.endListeners.push(listener);
  }

  emitOutput(data: string): void {
    for (const listener of this.outputListeners) listener(data);
  }

  emitEnd(end: PaneStreamEnd): void {
    for (const listener of this.endListeners) listener(end);
  }

  write(data: string): void {
    this.inputs.push(data);
    this.emitOutput(`echo:${data}`);
  }

  resize(cols: number, rows: number): void {
    this.sizes.push([cols, rows]);
  }

  scroll(direction: 'up' | 'down', lines: number): void {
    this.scrolls.push([direction, lines]);
  }

  close(): void {
    this.closed = true;
  }
}

describe('herdr-web /ws/pty?cmd=pane: TUI on a session shows that session', () => {
  async function untilTrue(check: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > timeoutMs) assert.fail(`Timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  function startApp(extra: Partial<AppServerOptions> = {}) {
    const streams: FakePaneStream[] = [];
    const app = createTestAppServer({
      port: 0,
      herdrClient: new MockHerdrClient(),
      autoConnectHerdr: false,
      // The session view needs no node-pty.
      ptyManager: Object.assign(new PtyManager(), { isAvailable: () => false }),
      paneStreamFactory: (opts) => {
        const stream = new FakePaneStream(opts);
        streams.push(stream);
        return stream;
      },
      ...extra,
    });
    return { app, streams };
  }

  it('streams the pane and passes keys, size and scrolling; leaving lets the pane go', async () => {
    const { app, streams } = startApp();
    const { port } = await app.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/pty?cmd=pane&paneId=w1%3Ap2&cols=60&rows=20&machine=local`);
    try {
      let output = '';
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'output') output += String(msg.data);
      });
      const ready = await waitForWsMessage(ws, (m) => m.type === 'ready');
      assert.match(String(ready.command), /terminal session control w1:p2/);
      assert.deepEqual(streams[0].opts, { paneId: 'w1:p2', cols: 60, rows: 20 });

      streams[0].emitOutput('frame-1');
      await untilTrue(() => output.includes('frame-1'), 'pane frames on the phone');
      ws.send(JSON.stringify({ type: 'input', data: 'ls\r' }));
      ws.send(JSON.stringify({ type: 'resize', cols: 70, rows: 22 }));
      ws.send(JSON.stringify({ type: 'scroll', direction: 'up', lines: 3 }));
      ws.send(JSON.stringify({ type: 'keepalive' }));
      await untilTrue(() => output.includes('echo:ls\r'), 'typed keys reaching the pane');
      await untilTrue(() => streams[0].scrolls.length === 1, 'scrolling');
      assert.deepEqual(streams[0].inputs, ['ls\r']);
      assert.deepEqual(streams[0].sizes, [[70, 22]]);
      assert.deepEqual(streams[0].scrolls, [['up', 3]]);

      ws.close();
      await untilTrue(() => streams[0].closed, 'the pane to be let go');
    } finally {
      ws.close();
      await app.close();
    }
  });

  it('tells the phone why a session view ended', async () => {
    const { app, streams } = startApp();
    const { port } = await app.start();
    const url = (pane: string) => `ws://127.0.0.1:${port}/ws/pty?cmd=pane&paneId=${pane}&cols=60&rows=20`;
    const byPane = (pane: string) => streams.find((s) => s.opts.paneId === pane)!;
    const takenOver = new WebSocket(url('w1-p2'));
    const gone = new WebSocket(url('w1-p3'));
    const ready = Promise.all([
      waitForWsMessage(takenOver, (m) => m.type === 'ready'),
      waitForWsMessage(gone, (m) => m.type === 'ready'),
    ]);
    try {
      await ready;
      const exitMsg = waitForWsMessage(takenOver, (m) => m.type === 'exit');
      byPane('w1-p2').emitEnd({ reason: 'terminal attach taken over', started: true, exitCode: 0, stderr: '' });
      assert.equal((await exitMsg).reason, 'Opened on another screen');

      const errorMsg = waitForWsMessage(gone, (m) => m.type === 'error');
      byPane('w1-p3').emitEnd({
        reason: 'terminal session control failed: terminal target w1-p3 not found',
        started: false,
        exitCode: 0,
        stderr: '',
      });
      assert.match(String((await errorMsg).message), /session is gone/);
    } finally {
      takenOver.close();
      gone.close();
      await app.close();
    }
  });

  it('needs a pane on this computer', async () => {
    const { app, streams } = startApp();
    const { port } = await app.start();
    const noPane = new WebSocket(`ws://127.0.0.1:${port}/ws/pty?cmd=pane&cols=60&rows=20`);
    const remote = new WebSocket(`ws://127.0.0.1:${port}/ws/pty?cmd=pane&paneId=p1&cols=60&rows=20&machine=build-box`);
    const optionLike = new WebSocket(`ws://127.0.0.1:${port}/ws/pty?cmd=pane&paneId=--takeover&cols=60&rows=20`);
    // Listen on all three now: the server answers and closes right away.
    const noPaneError = waitForWsMessage(noPane, (m) => m.type === 'error');
    const remoteError = waitForWsMessage(remote, (m) => m.type === 'error');
    const optionLikeError = waitForWsMessage(optionLike, (m) => m.type === 'error');
    try {
      assert.equal((await noPaneError).message, 'Pick a session first.');
      assert.match(String((await remoteError).message), /another machine/);
      assert.equal((await optionLikeError).message, 'That session id is not valid.');
      assert.equal(streams.length, 0);
    } finally {
      noPane.close();
      remote.close();
      optionLike.close();
      await app.close();
    }
  });

  it('lets the pane go when the phone goes silent, but not while it checks in', async () => {
    const { app, streams } = startApp({ paneIdleTimeoutMs: 300 });
    const { port } = await app.start();
    const url = (pane: string) => `ws://127.0.0.1:${port}/ws/pty?cmd=pane&paneId=${pane}&cols=60&rows=20`;
    const byPane = (pane: string) => streams.find((s) => s.opts.paneId === pane)!;
    const silent = new WebSocket(url('silent'));
    const alive = new WebSocket(url('alive'));
    const keepalive = setInterval(() => {
      if (alive.readyState === WebSocket.OPEN) alive.send(JSON.stringify({ type: 'keepalive' }));
    }, 60);
    const ready = Promise.all([
      waitForWsMessage(silent, (m) => m.type === 'ready'),
      waitForWsMessage(alive, (m) => m.type === 'ready'),
    ]);
    try {
      await ready;
      await untilTrue(() => byPane('silent').closed, 'the silent phone to lose the pane');
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(byPane('alive').closed, false, 'a phone that checks in keeps it');
    } finally {
      clearInterval(keepalive);
      silent.close();
      alive.close();
      await app.close();
    }
  });

  it('gives every pane back when herdr-mobile stops', async () => {
    const { app, streams } = startApp();
    const { port } = await app.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/pty?cmd=pane&paneId=w1%3Ap2&cols=60&rows=20`);
    try {
      await waitForWsMessage(ws, (m) => m.type === 'ready');
    } finally {
      await app.close();
      ws.close();
    }
    assert.equal(streams[0].closed, true);
  });
});

// Valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('real Herdr snapshot field names & nested RPC IDs', () => {
  it('supports pane_id, tab_id, workspace_id, and agent_status across previews and prompt routing', async () => {
    const mock = new MockHerdrClient();
    mock.snapshot = {
      version: '0.10.0',
      protocol: 2,
      focused_workspace_id: 'ws-real-1',
      focused_tab_id: 'tab-real-1',
      focused_pane_id: 'pane-real-idle',
      workspaces: [{ workspace_id: 'ws-real-1', label: 'Real Workspace' }],
      tabs: [{ tab_id: 'tab-real-1', workspace_id: 'ws-real-1', label: 'Real Tab' }],
      panes: [
        {
          pane_id: 'pane-real-idle',
          workspace_id: 'ws-real-1',
          tab_id: 'tab-real-1',
          agent_status: 'idle',
          title: 'Claude',
        },
        {
          pane_id: 'pane-real-blocked',
          workspace_id: 'ws-real-1',
          tab_id: 'tab-real-1',
          agent_status: 'blocked',
          title: 'Codex',
        },
        {
          pane_id: 'pane-real-shell',
          workspace_id: 'ws-real-1',
          tab_id: 'tab-real-1',
          title: 'PowerShell',
        },
      ],
      agents: [
        { pane_id: 'pane-real-idle', kind: 'claude', agent_status: 'idle' },
        { pane_id: 'pane-real-blocked', kind: 'codex', agent_status: 'blocked' },
      ],
    };
    mock.paneContent = {
      'pane-real-idle': { ansi: 'Claude ready', clean: 'Claude ready' },
      'pane-real-blocked': { ansi: 'Approve? [y/n]', clean: 'Approve? [y/n]' },
      'pane-real-shell': { ansi: 'PS> echo ok', clean: 'PS> echo ok' },
    };

    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
    });
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Previews keyed by pane_id
      const snapRes = await fetch(`${baseUrl}/api/snapshot`);
      assert.equal(snapRes.status, 200);
      const snapBody = (await snapRes.json()) as {
        snapshot: HerdrSnapshot;
        previews: Record<string, string>;
      };
      assert.equal(snapBody.previews['pane-real-idle'], 'Claude ready');
      assert.equal(snapBody.previews['pane-real-blocked'], 'Approve? [y/n]');
      assert.equal(snapBody.previews['pane-real-shell'], 'PS> echo ok');

      // Idle agent with agent_status uses agent.prompt
      mock.calls = [];
      const idleRes = await fetch(`${baseUrl}/api/pane/pane-real-idle/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'inspect diff' }),
      });
      assert.equal(idleRes.status, 200);
      assert.deepEqual(await idleRes.json(), { ok: true, method: 'agent.prompt' });

      // Blocked agent with agent_status falls back to pane.send_text
      mock.calls = [];
      const blockedRes = await fetch(`${baseUrl}/api/pane/pane-real-blocked/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'y' }),
      });
      assert.equal(blockedRes.status, 200);
      assert.deepEqual(await blockedRes.json(), { ok: true, method: 'pane.send_text' });

      // Verify extractId handles real nested Herdr RPC responses
      assert.equal(
        extractId({ pane: { pane_id: 'p-split-1' } }, 'pane_id', 'paneId', 'pane', 'root_pane', 'id'),
        'p-split-1',
      );
      const tabCreatePayload = {
        tab: { tab_id: 't-create-1', workspace_id: 'w-1' },
        root_pane: { pane_id: 'p-root-1', tab_id: 't-create-1' },
      };
      assert.equal(extractId(tabCreatePayload, 'tab_id', 'tabId', 'tab'), 't-create-1');
      assert.equal(
        extractId(tabCreatePayload, 'pane_id', 'paneId', 'root_pane', 'pane'),
        'p-root-1',
      );
      const wsCreatePayload = {
        workspace: { workspace_id: 'w-create-1' },
        tab: { tab_id: 't-create-2', workspace_id: 'w-create-1' },
        root_pane: { pane_id: 'p-root-2', tab_id: 't-create-2', workspace_id: 'w-create-1' },
      };
      assert.equal(
        extractId(wsCreatePayload, 'workspace_id', 'workspaceId', 'workspace'),
        'w-create-1',
      );
      assert.equal(extractId(wsCreatePayload, 'tab_id', 'tabId', 'tab'), 't-create-2');
      assert.equal(
        extractId(wsCreatePayload, 'pane_id', 'paneId', 'root_pane', 'pane'),
        'p-root-2',
      );
    } finally {
      await app.close();
    }
  });
});

describe('image upload, path verification, safe serving, and inline terminal images', () => {
  it('supports POST /api/upload -> POST /api/images/check -> GET /api/image and blocks non-images', async () => {
    const mock = new MockHerdrClient();
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
    });
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-img-test-'));
    const txtFile = path.join(tmpDir, 'notes.txt');
    const envFile = path.join(tmpDir, '.env');
    const svgFile = path.join(tmpDir, 'diagram.svg');
    let uploadedPath: string | null = null;

    try {
      await fs.promises.writeFile(txtFile, 'secret text');
      await fs.promises.writeFile(envFile, 'API_KEY=123');
      await fs.promises.writeFile(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

      // 1. POST /api/upload with valid PNG data URL
      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'screenshot.png',
          dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
        }),
      });
      assert.equal(uploadRes.status, 200);
      const uploaded = (await uploadRes.json()) as {
        ok: boolean;
        path: string;
        name: string;
        size: number;
        url: string;
      };
      assert.equal(uploaded.ok, true);
      assert.ok(uploaded.path.endsWith('.png'));
      assert.ok(uploaded.name.endsWith('-screenshot.png'));
      assert.equal(uploaded.size, Buffer.from(TINY_PNG_BASE64, 'base64').length);
      assert.ok(uploaded.url.startsWith('/api/image?path='));
      uploadedPath = uploaded.path;

      // SVG upload must be rejected
      const svgUploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'evil.svg',
          dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`,
        }),
      });
      assert.equal(svgUploadRes.status, 400);

      // 2. POST /api/images/check validates existing images & rejects non-images / missing files
      const checkRes = await fetch(`${baseUrl}/api/images/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          candidates: [
            `"${uploaded.path}"`,
            'diagram.svg',
            txtFile,
            envFile,
            path.join(tmpDir, 'missing.png'),
          ],
          cwd: tmpDir,
        }),
      });
      assert.equal(checkRes.status, 200);
      const checkBody = (await checkRes.json()) as {
        existing: Array<{ raw: string; resolved: string; name: string; size: number; url: string }>;
      };
      assert.equal(checkBody.existing.length, 2);
      assert.equal(checkBody.existing[0].resolved, path.resolve(uploaded.path));
      assert.equal(checkBody.existing[1].resolved, path.resolve(svgFile));

      // 3. GET /api/image serves uploaded PNG bytes with safe headers
      const imgRes = await fetch(`${baseUrl}${uploaded.url}`);
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get('content-type'), 'image/png');
      assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(imgRes.headers.get('cache-control'), 'private, max-age=15');
      const imgBuf = Buffer.from(await imgRes.arrayBuffer());
      assert.deepEqual(imgBuf, Buffer.from(TINY_PNG_BASE64, 'base64'));

      // GET /api/image serves SVG with sandbox CSP
      const svgRes = await fetch(
        `${baseUrl}/api/image?path=${encodeURIComponent('diagram.svg')}&cwd=${encodeURIComponent(tmpDir)}`,
      );
      assert.equal(svgRes.status, 200);
      assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
      assert.match(svgRes.headers.get('content-security-policy') ?? '', /sandbox/);

      // 4. GET /api/image rejects .txt and .env with 403
      const txtRes = await fetch(`${baseUrl}/api/image?path=${encodeURIComponent(txtFile)}`);
      assert.equal(txtRes.status, 403);
      const envRes = await fetch(`${baseUrl}/api/image?path=${encodeURIComponent(envFile)}`);
      assert.equal(envRes.status, 403);
    } finally {
      await app.close();
      if (uploadedPath) {
        await fs.promises.rm(uploadedPath, { force: true }).catch(() => {});
      }
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('extracts iTerm2 OSC 1337 PNG inline images and streams them in WS pane_output', async () => {
    const encodedName = Buffer.from('plot.png', 'utf8').toString('base64');
    const osc1337 = `\x1b]1337;File=inline=1;name=${encodedName}:${TINY_PNG_BASE64}\x07`;
    const extracted = extractInlineTerminalImages(`before\n${osc1337}\nafter`);

    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].name, 'plot.png');
    assert.equal(extracted[0].dataUrl, `data:image/png;base64,${TINY_PNG_BASE64}`);
    assert.ok(extracted[0].id.length >= 8);

    // Also verify Kitty single-frame PNG extraction
    const kittyAnsi = `\x1b_Ga=T,f=100;${TINY_PNG_BASE64}\x1b\\`;
    const kittyExtracted = extractInlineTerminalImages(kittyAnsi);
    assert.equal(kittyExtracted.length, 1);
    assert.equal(kittyExtracted[0].dataUrl, `data:image/png;base64,${TINY_PNG_BASE64}`);

    // Verify WS pane_output includes inlineImages automatically
    const mock = new MockHerdrClient();
    mock.paneContent['pane-agent'] = {
      ansi: `Chart:\n${osc1337}\n`,
      clean: 'Chart:\n',
    };
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
      pollFastMs: 40,
      pollIdleMs: 80,
    });
    const { port } = await app.start();
    let ws: WebSocket | null = null;

    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => resolve());
        ws!.once('error', reject);
      });

      const outPromise = waitForWsMessage(ws, (m) => m.type === 'pane_output', 3000);
      ws.send(JSON.stringify({ type: 'subscribe_pane', paneId: 'pane-agent' }));
      const outMsg = await outPromise;
      const inlineImages = outMsg.inlineImages as Array<{ id: string; dataUrl: string; name?: string }>;
      assert.equal(inlineImages.length, 1);
      assert.equal(inlineImages[0].name, 'plot.png');
      assert.equal(inlineImages[0].dataUrl, `data:image/png;base64,${TINY_PNG_BASE64}`);
    } finally {
      ws?.close();
      await app.close();
    }
  });
});

describe('pty-manager HERDR_* env sanitization and attach mode', () => {
  it('strips all HERDR_* env vars while preserving other vars and setting TERM/COLORTERM', () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/dev',
      HERDR_ENV: '1',
      HERDR_PANE_ID: 'pane-123',
      HERDR_TAB_ID: 'tab-456',
      HERDR_WORKSPACE_ID: 'ws-789',
      HERDR_TERMINAL_ID: 'term-1',
      HERDR_CLIENT_ID: 'client-1',
      HERDR_SOCKET_PATH: '\\\\.\\pipe\\herdr.sock',
      herdr_custom: 'lower-case',
      TERM: 'dumb',
    };

    const clean = buildCleanPtyEnv(dirtyEnv);
    assert.equal(clean.PATH, '/usr/bin');
    assert.equal(clean.HOME, '/home/dev');
    assert.equal(clean.TERM, 'xterm-256color');
    assert.equal(clean.COLORTERM, 'truecolor');
    for (const key of Object.keys(clean)) {
      assert.ok(!key.toUpperCase().startsWith('HERDR_'), `Unexpected leaked key: ${key}`);
    }
  });

  it('rejects attach mode without paneId and strips HERDR_* in real spawned PTY', async (t) => {
    if (!isPtyAvailable()) {
      t.skip('@lydell/node-pty is unavailable in this environment');
      return;
    }

    const ptyManager = new PtyManager();
    assert.throws(() => ptyManager.spawn({ cmd: 'attach' }), /paneId is required/i);

    const prevHerdrEnv = process.env.HERDR_ENV;
    const prevHerdrPaneId = process.env.HERDR_PANE_ID;
    process.env.HERDR_ENV = '1';
    process.env.HERDR_PANE_ID = 'nested-pane-guard';

    let session;
    try {
      session = ptyManager.spawn({ cmd: 'shell', cols: 100, rows: 30 });
      let output = '';
      session.onData((chunk) => {
        output += chunk;
      });

      await new Promise((r) => setTimeout(r, 400));
      const probeCmd =
        process.platform === 'win32'
          ? 'Write-Output "HERDR_CHECK=[$env:HERDR_ENV][$env:HERDR_PANE_ID]"\r\n'
          : 'printf "HERDR_CHECK=[%s][%s]\\n" "$HERDR_ENV" "$HERDR_PANE_ID"\n';
      session.write(probeCmd);

      const start = Date.now();
      let resent = false;
      while (!output.includes('HERDR_CHECK=[][]')) {
        const elapsed = Date.now() - start;
        if (!resent && elapsed > 8_000) {
          resent = true;
          session.write(probeCmd);
        }
        if (elapsed > 20_000) {
          assert.fail(`Expected HERDR_CHECK=[][] in PTY output, got:\n${output.slice(-600)}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(output.includes('HERDR_CHECK=[][]'));
    } finally {
      session?.kill();
      ptyManager.killAll();
      if (prevHerdrEnv === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = prevHerdrEnv;
      if (prevHerdrPaneId === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = prevHerdrPaneId;
    }
  });
});

describe('transcript-reader Claude & Codex JSONL parsing and server wiring', () => {
  it('parses Claude JSONL with merged assistant chunks, tool results, reminder stripping, and continued-in chain', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-transcript-test-'));
    const claudeProjectsDir = path.join(tmpRoot, 'claude-projects');
    const codexSessionsDir = path.join(tmpRoot, 'codex-sessions');
    const fakeCwd = 'Q:\\src\\MyProject';
    const encodedDir = encodeClaudeProjectDir(fakeCwd);
    assert.equal(encodedDir, 'Q--src-MyProject');

    const projectDir = path.join(claudeProjectsDir, encodedDir);
    await fs.promises.mkdir(projectDir, { recursive: true });
    await fs.promises.mkdir(path.join(codexSessionsDir, '2026', '12', '11'), { recursive: true });

    try {
      // Session 1 -> continued-in -> Session 2
      const sess1Lines = [
        JSON.stringify({
          type: 'user',
          uuid: 'u-old',
          message: { role: 'user', content: 'Old compacted turn' },
        }),
        JSON.stringify({
          type: 'continued-in',
          sessionId: 'sess-1',
          continuedInSessionId: 'sess-2',
        }),
      ];
      await fs.promises.writeFile(path.join(projectDir, 'sess-1.jsonl'), sess1Lines.join('\n') + '\n');

      const sess2Lines = [
        JSON.stringify({ type: 'file-history-snapshot', snapshot: {} }),
        JSON.stringify({ type: 'api-request', id: 'req-1' }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-skip-cmd',
          message: { role: 'user', content: '<command-name>/clear</command-name>' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-skip-reminder-only',
          message: { role: 'user', content: '<system-reminder>hidden prompt</system-reminder>' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-sidechain',
          isSidechain: true,
          message: { role: 'user', content: 'Should be skipped' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-1',
          timestamp: '2026-12-11T10:00:00Z',
          message: {
            role: 'user',
            content: '<system-reminder>system note</system-reminder>\nPlease inspect server.ts and run tests',
          },
        }),
        // Merged assistant chunks sharing message.id = 'msg_1'
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-1a',
          timestamp: '2026-12-11T10:00:01Z',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-4',
            content: [{ type: 'thinking', thinking: 'Let me read server.ts first.' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-1b',
          timestamp: '2026-12-11T10:00:02Z',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-4',
            content: [
              { type: 'text', text: 'Checking **server.ts** now.' },
              {
                type: 'tool_use',
                id: 'tu-read',
                name: 'Read',
                input: { file_path: 'Q:\\src\\MyProject\\src\\server.ts' },
              },
              {
                type: 'tool_use',
                id: 'tu-bash',
                name: 'Bash',
                input: { description: 'Run unit tests', command: 'npm test' },
              },
            ],
          },
        }),
        // Tool results + system notification stripped in user array
        JSON.stringify({
          type: 'user',
          uuid: 'u-tool-res',
          timestamp: '2026-12-11T10:00:03Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu-read', content: 'export function createAppServer() {}' },
              { type: 'tool_result', tool_use_id: 'tu-bash', content: '1 test failed', is_error: true },
              { type: 'text', text: '[SYSTEM NOTIFICATION - NOT USER INPUT] Background task done' },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-2',
          timestamp: '2026-12-11T10:00:05Z',
          message: {
            id: 'msg_2',
            model: 'claude-sonnet-4',
            content: [{ type: 'text', text: 'All **checks** completed cleanly!' }],
          },
        }),
      ];
      await fs.promises.writeFile(path.join(projectDir, 'sess-2.jsonl'), sess2Lines.join('\n') + '\n');

      // Follow continued-in chain from sess-1 -> sess-2
      const claudeChat = await readClaudeTranscript('sess-1', fakeCwd, { claudeProjectsDir });
      assert.ok(claudeChat);
      assert.equal(claudeChat.source, 'claude');
      assert.equal(claudeChat.sessionId, 'sess-2');
      assert.equal(claudeChat.messages.length, 3);

      assert.equal(claudeChat.messages[0].role, 'user');
      assert.equal(claudeChat.messages[0].text, 'Please inspect server.ts and run tests');

      const mergedAssistant = claudeChat.messages[1];
      assert.equal(mergedAssistant.role, 'assistant');
      assert.equal(mergedAssistant.id, 'msg_1');
      assert.equal(mergedAssistant.model, 'claude-sonnet-4');
      assert.equal(mergedAssistant.thinking, 'Let me read server.ts first.');
      assert.equal(mergedAssistant.text, 'Checking **server.ts** now.');
      assert.equal(mergedAssistant.tools?.length, 2);
      assert.equal(mergedAssistant.tools?.[0].summary, 'server.ts');
      assert.equal(mergedAssistant.tools?.[0].status, 'done');
      assert.match(mergedAssistant.tools?.[0].output ?? '', /createAppServer/);
      assert.equal(mergedAssistant.tools?.[1].summary, 'Run unit tests');
      assert.equal(mergedAssistant.tools?.[1].status, 'error');
      assert.equal(mergedAssistant.tools?.[1].output, '1 test failed');

      assert.equal(claudeChat.lastPreview, 'All checks completed cleanly!');

      // Codex JSONL test
      const codexFile = path.join(
        codexSessionsDir,
        '2026',
        '12',
        '11',
        'rollout-2026-12-11T10-00-00-codex-abc-999.jsonl',
      );
      const codexLines = [
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-11T10:00:00Z',
          payload: {
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: 'System instructions' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-11T10:00:01Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: '<environment_context><cwd>Q:\\src</cwd></environment_context>' },
              { type: 'input_text', text: 'Summarize git status' },
            ],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-11T10:00:02Z',
          payload: {
            type: 'custom_tool_call',
            call_id: 'call_1',
            name: 'exec',
            input: JSON.stringify({ cmd: 'git status' }),
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-11T10:00:03Z',
          payload: {
            type: 'custom_tool_call_output',
            call_id: 'call_1',
            output: [{ type: 'text', text: 'On branch master' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-11T10:00:04Z',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Working tree is on master.' }],
          },
        }),
      ];
      await fs.promises.writeFile(codexFile, codexLines.join('\n') + '\n');

      const codexChat = await readCodexTranscript('codex-abc-999', 'id', { codexSessionsDir });
      assert.ok(codexChat);
      assert.equal(codexChat.source, 'codex');
      assert.equal(codexChat.messages.length, 2);
      assert.equal(codexChat.messages[0].text, 'Summarize git status');
      assert.equal(codexChat.messages[1].text, 'Working tree is on master.');
      assert.equal(codexChat.messages[1].tools?.[0].summary, 'git status');
      assert.equal(codexChat.messages[1].tools?.[0].status, 'done');
      assert.equal(codexChat.messages[1].tools?.[0].output, 'On branch master');
      assert.equal(codexChat.lastPreview, 'Working tree is on master.');

      // Verify wiring into server: /api/snapshot preview preference, /api/pane/:id/messages, and WS pane_output
      const mock = new MockHerdrClient();
      mock.snapshot.panes[0] = {
        ...mock.snapshot.panes[0],
        agent: 'claude',
        cwd: fakeCwd,
        agent_session: { agent: 'claude', kind: 'id', source: 'herdr', value: 'sess-1' },
      };
      mock.paneContent['pane-agent'] = {
        ansi: 'bypass permissions on (shift+tab to cycle)',
        clean: 'bypass permissions on (shift+tab to cycle)',
      };

      const app = createTestAppServer({
        port: 0,
        herdrClient: mock,
        autoConnectHerdr: false,
        pollFastMs: 40,
        pollIdleMs: 80,
        transcriptReaderOptions: { claudeProjectsDir, codexSessionsDir },
      });
      const { port } = await app.start();
      const baseUrl = `http://127.0.0.1:${port}`;
      let ws: WebSocket | null = null;

      try {
        const snapRes = await fetch(`${baseUrl}/api/snapshot`);
        assert.equal(snapRes.status, 200);
        const snapBody = (await snapRes.json()) as {
          previews: Record<string, string>;
          paneActivity: Record<string, number>;
        };
        assert.equal(snapBody.previews['pane-agent'], 'All checks completed cleanly!');
        assert.equal(snapBody.paneActivity['pane-agent'], claudeChat.updatedAt);
        assert.equal(snapBody.paneActivity['pane-shell'], undefined);

        const beforePrompt = Date.now();
        const promptRes = await fetch(`${baseUrl}/api/pane/pane-shell/prompt`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'echo hi' }),
        });
        assert.equal(promptRes.status, 200);

        const snapAfterPromptRes = await fetch(`${baseUrl}/api/snapshot`);
        assert.equal(snapAfterPromptRes.status, 200);
        const snapAfterPromptBody = (await snapAfterPromptRes.json()) as {
          paneActivity: Record<string, number>;
        };
        assert.equal(snapAfterPromptBody.paneActivity['pane-agent'], claudeChat.updatedAt);
        assert.ok(
          typeof snapAfterPromptBody.paneActivity['pane-shell'] === 'number' &&
            snapAfterPromptBody.paneActivity['pane-shell'] >= beforePrompt,
        );

        const msgRes = await fetch(`${baseUrl}/api/pane/pane-agent/messages`);
        assert.equal(msgRes.status, 200);
        const msgBody = (await msgRes.json()) as { chat: { sessionId: string; messages: unknown[] } | null };
        assert.ok(msgBody.chat);
        assert.equal(msgBody.chat.sessionId, 'sess-2');
        assert.equal(msgBody.chat.messages.length, 3);

        ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
        await new Promise<void>((resolve, reject) => {
          ws!.once('open', () => resolve());
          ws!.once('error', reject);
        });
        const outPromise = waitForWsMessage(ws, (m) => m.type === 'pane_output', 3000);
        ws.send(JSON.stringify({ type: 'subscribe_pane', paneId: 'pane-agent' }));
        const outMsg = await outPromise;
        const wsChat = outMsg.chat as { sessionId: string; lastPreview: string } | null;
        assert.ok(wsChat);
        assert.equal(wsChat.sessionId, 'sess-2');
        assert.equal(wsChat.lastPreview, 'All checks completed cleanly!');
      } finally {
        ws?.close();
        await app.close();
      }
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('parses Copilot CLI events.jsonl via readPaneTranscript with memory skip, tools, reasoning, and turn_end', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-copilot-test-'));
    const copilotSessionStateDir = path.join(tmpRoot, 'copilot-session-state');
    const sessionId = 'copilot-sess-42';
    const sessionDir = path.join(copilotSessionStateDir, sessionId);
    await fs.promises.mkdir(sessionDir, { recursive: true });

    try {
      const events = [
        JSON.stringify({
          type: 'session.start',
          id: 'ev-start',
          timestamp: '2026-12-12T09:00:00Z',
          data: { context: { cwd: 'Q:\\src\\DemoApp' } },
        }),
        JSON.stringify({
          type: 'user.message',
          id: 'ev-mem',
          timestamp: '2026-12-12T09:00:01Z',
          data: { source: 'memory', content: 'Stored memory note that must be skipped' },
        }),
        JSON.stringify({
          type: 'user.message',
          id: 'ev-u1',
          timestamp: '2026-12-12T09:00:02Z',
          data: { messageId: 'm-u1', content: 'Check build status and inspect package.json' },
        }),
        JSON.stringify({
          type: 'assistant.message',
          id: 'ev-a1',
          timestamp: '2026-12-12T09:00:03Z',
          data: {
            model: 'gpt-5',
            reasoningText: 'First inspect package.json and run the build.',
            content: 'Inspecting project files now.',
            toolRequests: [
              {
                toolCallId: 'tc-read',
                name: 'view',
                arguments: { path: 'Q:\\src\\DemoApp\\package.json' },
              },
              {
                toolCallId: 'tc-hanging',
                name: 'bash',
                arguments: { command: 'npm run lint' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'tool.execution_start',
          id: 'ev-ts1',
          timestamp: '2026-12-12T09:00:04Z',
          data: {
            toolCallId: 'tc-read',
            toolName: 'view',
            toolTitle: 'View package.json',
          },
        }),
        JSON.stringify({
          type: 'tool.execution_complete',
          id: 'ev-tc1',
          timestamp: '2026-12-12T09:00:05Z',
          data: {
            toolCallId: 'tc-read',
            success: true,
            result: { content: '{"name":"demo-app"}' },
          },
        }),
        JSON.stringify({
          type: 'tool.execution_start',
          id: 'ev-ts2',
          timestamp: '2026-12-12T09:00:06Z',
          data: {
            toolCallId: 'tc-extra',
            toolName: 'bash',
            toolTitle: 'Run build script',
            arguments: { command: 'npm run build' },
          },
        }),
        JSON.stringify({
          type: 'tool.execution_complete',
          id: 'ev-tc2',
          timestamp: '2026-12-12T09:00:07Z',
          data: {
            toolCallId: 'tc-extra',
            success: false,
            result: 'Build exited with code 1',
          },
        }),
        // Sequential assistant message within the same turn (including duplicate text guard)
        JSON.stringify({
          type: 'assistant.message',
          id: 'ev-a2',
          timestamp: '2026-12-12T09:00:08Z',
          data: {
            model: 'gpt-5',
            content: 'Inspecting project files now.',
          },
        }),
        JSON.stringify({
          type: 'assistant.message',
          id: 'ev-a3',
          timestamp: '2026-12-12T09:00:09Z',
          data: {
            model: 'gpt-5',
            content: 'Found one build issue in **demo-app**.',
          },
        }),
        JSON.stringify({
          type: 'assistant.turn_end',
          id: 'ev-end',
          timestamp: '2026-12-12T09:00:10Z',
          data: {},
        }),
      ];
      await fs.promises.writeFile(
        path.join(sessionDir, 'events.jsonl'),
        events.join('\n') + '\n',
      );

      const chat = await readPaneTranscript(
        {
          pane_id: 'pane-copilot-1',
          agent: 'copilot',
          cwd: 'Q:\\src\\DemoApp',
          agent_session: { agent: 'copilot', kind: 'id', value: sessionId },
        },
        { copilotSessionStateDir },
      );

      assert.ok(chat);
      assert.equal(chat.source, 'copilot');
      assert.equal(chat.sessionId, sessionId);
      assert.equal(chat.messages.length, 2);

      assert.equal(chat.messages[0].role, 'user');
      assert.equal(chat.messages[0].text, 'Check build status and inspect package.json');

      const assistant = chat.messages[1];
      assert.equal(assistant.role, 'assistant');
      assert.equal(assistant.model, 'gpt-5');
      assert.equal(assistant.thinking, 'First inspect package.json and run the build.');
      assert.equal(
        assistant.text,
        'Inspecting project files now.\n\nFound one build issue in **demo-app**.',
      );
      assert.equal(assistant.tools?.length, 3);
      assert.equal(assistant.tools?.[0].id, 'tc-read');
      assert.equal(assistant.tools?.[0].summary, 'View package.json');
      assert.equal(assistant.tools?.[0].status, 'done');
      assert.equal(assistant.tools?.[0].output, '{"name":"demo-app"}');
      // Marked 'done' by assistant.turn_end so completed turns never stay 'running'
      assert.equal(assistant.tools?.[1].id, 'tc-hanging');
      assert.equal(assistant.tools?.[1].status, 'done');
      assert.equal(assistant.tools?.[2].id, 'tc-extra');
      assert.equal(assistant.tools?.[2].summary, 'Run build script');
      assert.equal(assistant.tools?.[2].status, 'error');
      assert.equal(assistant.tools?.[2].output, 'Build exited with code 1');
      assert.equal(
        chat.lastPreview,
        'Inspecting project files now. Found one build issue in demo-app.',
      );
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('discovers Codex rollout by cwd when agent_session is missing and guards brand-new welcome banners', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-cwd-test-'));
    const codexSessionsDir = path.join(tmpRoot, 'codex-sessions');
    const dayDir = path.join(codexSessionsDir, '2026', '12', '14');
    await fs.promises.mkdir(dayDir, { recursive: true });

    const targetCwd = 'Q:\\src\\DemoRepo';
    const rolloutPath = path.join(dayDir, 'rollout-2026-12-14T10-00-00-cwd-sess-1.jsonl');

    try {
      const codexLines = [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-14T10:00:00Z',
          payload: { id: 'cwd-sess-1', cwd: 'Q:/src/DemoRepo/' },
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-12-14T10:00:01Z',
          payload: { model: 'gpt-5.4' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-14T10:00:02Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: '<tools>available tools</tools>' },
              { type: 'input_text', text: 'hi' },
            ],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-14T10:00:03Z',
          payload: {
            type: 'reasoning',
            id: 'rs-1',
            summary: [{ type: 'summary_text', text: 'Greeting the user briefly.' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-14T10:00:04Z',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Hello! How can I help today?' }],
          },
        }),
      ];
      await fs.promises.writeFile(rolloutPath, codexLines.join('\n') + '\n');

      const codexPane = {
        pane_id: 'pane-codex-nosess',
        agent: 'codex',
        cwd: targetCwd,
      };

      // 1. Active visible screen with user prompt `› hi` attaches the matching recent rollout
      const activeChat = await readPaneTranscript(codexPane, {
        codexSessionsDir,
        visibleText: '› hi\n• Hello! How can I help today?\n',
      });
      assert.ok(activeChat);
      assert.equal(activeChat.source, 'codex');
      assert.equal(activeChat.messages.length, 2);
      assert.equal(activeChat.messages[0].text, 'hi');
      assert.equal(activeChat.messages[1].thinking, 'Greeting the user briefly.');
      assert.equal(activeChat.messages[1].text, 'Hello! How can I help today?');
      assert.equal(activeChat.lastPreview, 'Hello! How can I help today?');

      // 2. Brand-new empty Codex welcome banner returns null (prevents stale chat leakage)
      const freshBanner = [
        '╭────────────────────────────────────────────╮',
        '│ >_ OpenAI Codex (v0.114.0)                 │',
        '│ model:     gpt-5.4 high   /model to change │',
        '│ directory: Q:\\src\\DemoRepo                │',
        '╰────────────────────────────────────────────╯',
        'Update available! 0.114.0 -> 0.115.0',
        'See full release notes: https://example.com/releases',
        'Run powershell -c "npm i -g @openai/codex"',
        '› ',
        'gpt-5.4 high · 100% left · Q:\\src\\DemoRepo',
      ].join('\n');

      const freshChat = await readPaneTranscript(codexPane, {
        codexSessionsDir,
        visibleText: freshBanner,
      });
      assert.equal(freshChat, null);
      const placeholderBanner = freshBanner.replace('› ', '› Ask Codex to do anything');
      assert.equal(
        await readPaneTranscript(codexPane, { codexSessionsDir, visibleText: placeholderBanner }),
        null,
        'A placeholder is not a new prompt and must not load the previous conversation',
      );

      // 3. Server /api/snapshot preview also returns '' for fresh Codex banner (no banner noise or stale chat)
      const mock = new MockHerdrClient();
      mock.snapshot.panes = [
        {
          pane_id: 'pane-codex-fresh',
          workspace_id: 'ws-1',
          tab_id: 'tab-1',
          title: 'Codex',
          agent: 'codex',
          cwd: targetCwd,
        },
      ];
      mock.snapshot.agents = [
        { id: 'ag-codex', pane_id: 'pane-codex-fresh', kind: 'codex', status: 'idle' },
      ];
      mock.paneContent = {
        'pane-codex-fresh': { ansi: freshBanner, clean: freshBanner },
      };

      const app = createTestAppServer({
        port: 0,
        herdrClient: mock,
        autoConnectHerdr: false,
        transcriptReaderOptions: { codexSessionsDir },
      });
      const { port } = await app.start();
      try {
        const snapRes = await fetch(`http://127.0.0.1:${port}/api/snapshot`);
        assert.equal(snapRes.status, 200);
        const snapBody = (await snapRes.json()) as { previews: Record<string, string> };
        assert.equal(snapBody.previews['pane-codex-fresh'], '');
      } finally {
        await app.close();
      }
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('preserves SNAKE_CASE underscores, strips markdown emphasis, and removes trailing CJK citation delimiters in previews', async () => {
    clearTranscriptCaches();

    // 1. Direct transcript preview computation (computeLastPreview + stripMarkdownForPreview)
    const directText =
      'Fixed *bold* and _italic_ errors in UNEXPECTED_EOF_WHILE_READING and CHUNK_CACHE_SIZE”】【';
    const parsedDirect = parseClaudeJsonlContent(
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-preview-1',
        message: { id: 'm-preview-1', content: [{ type: 'text', text: directText }] },
      }),
      'sess-preview-direct',
      1_700_000_000_000,
    );
    assert.equal(
      parsedDirect.transcript.lastPreview,
      'Fixed bold and italic errors in UNEXPECTED_EOF_WHILE_READING and CHUNK_CACHE_SIZE',
    );

    // 2. Post-truncation CJK citation delimiter cleanup right before ellipsis
    const prefix = 'Handling UNEXPECTED_EOF_WHILE_READING with CHUNK_CACHE_SIZE ';
    const padded = `${prefix}${'x'.repeat(116 - prefix.length)}”】【trailing text past 120 chars`;
    const parsedTruncated = parseClaudeJsonlContent(
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-preview-2',
        message: { id: 'm-preview-2', content: [{ type: 'text', text: padded }] },
      }),
      'sess-preview-trunc',
      1_700_000_000_100,
    );
    assert.ok(parsedTruncated.transcript.lastPreview.endsWith('…'));
    assert.ok(parsedTruncated.transcript.lastPreview.includes('UNEXPECTED_EOF_WHILE_READING'));
    assert.ok(parsedTruncated.transcript.lastPreview.includes('CHUNK_CACHE_SIZE'));
    assert.doesNotMatch(parsedTruncated.transcript.lastPreview, /[”’」』】【\]]+…$/);

    // 3. End-to-end readPaneTranscript and GET /api/snapshot previews (transcript + raw fallback)
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-preview-cleanup-'));
    const claudeProjectsDir = path.join(tmpRoot, 'claude-projects');
    const fakeCwd = 'Q:\\src\\PreviewProject';
    const projectDir = path.join(claudeProjectsDir, encodeClaudeProjectDir(fakeCwd));
    await fs.promises.mkdir(projectDir, { recursive: true });

    try {
      const jsonl =
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-preview-3',
          timestamp: '2026-12-11T10:00:00Z',
          message: {
            id: 'm-preview-3',
            content: [
              {
                type: 'text',
                text: 'Check *bold* _italic_ UNEXPECTED_EOF_WHILE_READING and CHUNK_CACHE_SIZE”】【',
              },
            ],
          },
        }) + '\n';
      await fs.promises.writeFile(path.join(projectDir, 'sess-preview.jsonl'), jsonl);

      const pane = {
        id: 'pane-agent',
        workspace_id: 'ws-1',
        tab_id: 'tab-1',
        title: 'Claude',
        agent: 'claude',
        cwd: fakeCwd,
        agent_session: {
          agent: 'claude',
          kind: 'id',
          source: 'herdr',
          value: 'sess-preview',
        },
      };
      const chat = await readPaneTranscript(pane, { claudeProjectsDir });
      assert.ok(chat);
      assert.equal(
        chat.lastPreview,
        'Check bold italic UNEXPECTED_EOF_WHILE_READING and CHUNK_CACHE_SIZE',
      );

      const mock = new MockHerdrClient();
      mock.snapshot.panes[0] = pane;
      mock.paneContent['pane-shell'] = {
        ansi: 'Seen UNEXPECTED_EOF_WHILE_READING with CHUNK_CACHE_SIZE”】【',
        clean: 'Seen UNEXPECTED_EOF_WHILE_READING with CHUNK_CACHE_SIZE”】【',
      };

      const app = createTestAppServer({
        port: 0,
        herdrClient: mock,
        autoConnectHerdr: false,
        transcriptReaderOptions: { claudeProjectsDir },
      });
      const { port } = await app.start();
      try {
        const snapRes = await fetch(`http://127.0.0.1:${port}/api/snapshot`);
        assert.equal(snapRes.status, 200);
        const snapBody = (await snapRes.json()) as { previews: Record<string, string> };
        assert.equal(
          snapBody.previews['pane-agent'],
          'Check bold italic UNEXPECTED_EOF_WHILE_READING and CHUNK_CACHE_SIZE',
        );
        assert.equal(
          snapBody.previews['pane-shell'],
          'Seen UNEXPECTED_EOF_WHILE_READING with CHUNK_CACHE_SIZE',
        );
      } finally {
        await app.close();
      }
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('Codex paginated history: item rows, line skipping, and UUIDv7 lookup', () => {
  const ts = '2026-12-18T09:00:00Z';
  const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: ts, type, payload });
  const userMsg = (text: string) =>
    line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const assistantMsg = (text: string) =>
    line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  const execCall = (callId: string, input: string) =>
    line('response_item', { type: 'custom_tool_call', call_id: callId, name: 'exec', input });
  const execOutput = (callId: string, text: string) =>
    line('response_item', { type: 'custom_tool_call_output', call_id: callId, output: [{ type: 'input_text', text }] });
  const item = (fields: Record<string, unknown>) =>
    line('event_msg', { type: 'item_completed', thread_id: 't', turn_id: 'u', item: fields });
  const command = (id: string, script: string, extra: Record<string, unknown> = {}) =>
    item({
      type: 'CommandExecution',
      id,
      command: ['pwsh.exe', '-NoProfile', '-Command', script],
      parsed_cmd: [{ type: 'unknown', cmd: script }],
      status: 'completed',
      aggregated_output: '',
      exit_code: 0,
      ...extra,
    });
  const parse = (lines: string[]) => parseCodexJsonlContent(lines.join('\n'), 'codex-items', Date.now());
  const toolsOf = (chat: ReturnType<typeof parse>) => chat.messages.flatMap((m) => m.tools ?? []);

  it('tracks the current step independently of the timestamp of a grouped assistant message', () => {
    const steps = [
      assistantMsg('Checking the project'),
      execCall('checks', 'await tools.exec_command({cmd: "npm test -- private-argument"})'),
    ];
    const startedAt = Date.parse(ts);
    assert.deepEqual(parse(steps).activity, { label: 'Running tests', state: 'running', startedAt, updatedAt: startedAt });
    steps.push(execOutput('checks', 'Script running with cell ID 1').replace(ts, '2026-12-18T09:00:03Z'));
    assert.equal(parse(steps).activity?.state, 'waiting');
    steps.push(command('tests', 'npm test -- private-argument').replace(ts, '2026-12-18T09:02:00Z'));
    assert.deepEqual(parse(steps).activity, { label: 'Ran tests', state: 'done', startedAt, updatedAt: startedAt + 120000 });
    assert.equal(parse([...steps, assistantMsg('Checks finished')]).activity, undefined);
  });

  it('replaces exec scripts with the commands, edits, and MCP calls they ran', () => {
    const chat = parse([
      userMsg('run the checks'),
      execCall(
        'call-1',
        'const r = await Promise.allSettled([tools.exec_command({cmd: String.raw`npm test -- --grep pool`}), tools.exec_command({cmd: "git status --short"})]); text(r);',
      ),
      command('exec-a', 'npm test -- --grep pool', {
        status: 'failed',
        aggregated_output: '1 failing\nAssertionError: expected 2',
        exit_code: 1,
      }),
      command('exec-b', 'git status --short', { aggregated_output: ' M src/pool.ts' }),
      execOutput('call-1', 'Script completed\nWall time 1.0 seconds\nOutput:\n'),
      execCall('call-2', 'await tools.apply_patch(String.raw`*** Begin Patch\n*** Update File: src/pool.ts\n*** End Patch`);'),
      item({
        type: 'FileChange',
        id: 'exec-c',
        changes: {
          'C:\\repo\\src\\pool.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-const size = 1;\n+const size = 2;\n', move_path: null },
          'C:\\repo\\src\\new.ts': { type: 'add', content: 'export const added = true;\n' },
        },
        status: 'completed',
        stdout: 'Success.',
        stderr: '',
      }),
      execOutput('call-2', 'Script completed\nWall time 0.1 seconds\nOutput:\n'),
      execCall('call-3', 'text(await tools.mcp__exa__web_search_exa({query: "pool sizing"}));'),
      item({
        type: 'McpToolCall',
        id: 'exec-d',
        server: 'exa',
        tool: 'web_search_exa',
        arguments: { query: 'pool sizing' },
        status: 'completed',
        result: { content: [{ type: 'text', text: 'Result: sizing guide' }] },
      }),
      execOutput('call-3', 'Script completed\nWall time 0.4 seconds\nOutput:\n'),
      assistantMsg('One test fails.'),
    ]);
    const tools = toolsOf(chat);
    assert.deepEqual(
      tools.map((t) => [t.name, t.summary, t.status]),
      [
        ['Shell', 'npm test -- --grep pool', 'error'],
        ['Shell', 'git status --short', 'done'],
        ['Edit', 'pool.ts, new.ts', 'done'],
        ['exa.web_search_exa', 'pool sizing', 'done'],
      ],
    );
    assert.ok(!tools.some((t) => t.name === 'exec'), 'every script was replaced by what it ran');
    assert.equal(tools[0].id, 'call-1', 'the first item takes over the script row (stable id)');
    assert.match(tools[0].output ?? '', /AssertionError: expected 2\n\[exit code 1\]$/);
    assert.equal(tools[0].input, 'npm test -- --grep pool');
    assert.match(tools[2].input ?? '', /\+\+\+ C:\\repo\\src\\pool\.ts\n@@ -1 \+1 @@\n-const size = 1;\n\+const size = 2;/);
    assert.match(tools[2].input ?? '', /--- \/dev\/null\n\+\+\+ C:\\repo\\src\\new\.ts\n\+export const added = true;/);
    assert.equal(tools[3].output, 'Result: sizing guide');
    assert.equal(chat.messages.at(-1)?.text, 'One test fails.');
  });

  it('keeps unmatched and unknown items as rows and drops noise items', () => {
    const chat = parse([
      userMsg('go'),
      execCall('x-1', 'text(await tools.exec_command({cmd: "git log -1"}));'),
      execOutput('x-1', 'Script completed\nWall time 0.1 seconds\nOutput:\n'),
      // Written just after the script ended: it belongs to the script that ended last.
      command('late-1', 'Get-Content README.md', {
        parsed_cmd: [{ type: 'read', cmd: 'Get-Content README.md', name: 'README.md', path: 'README.md' }],
        aggregated_output: '# demo',
      }),
      item({ type: 'ContextCompaction', id: 'cc-1' }),
      item({ type: 'ImageView', id: 'img-1', path: 'file:///C:/shots/screen%201.png' }),
      item({
        type: 'ExitedReviewMode',
        id: 'rv-1',
        review_output: { findings: [{ title: 'Null check missing' }], overall_explanation: 'One issue.' },
      }),
      item({ type: 'FancyNewThing', id: 'new-1', detail: 'shiny' }),
      item({ type: 'Reasoning', id: 'r-1', summary: [] }),
      item({ type: 'SubAgentActivity', id: 's-1' }),
      item({ type: 'CollabAgentToolCall', id: 'c-1' }),
      item({ type: 'Extension', id: 'e-1' }),
      item({ type: 'AgentMessage', id: 'm-1', text: 'dup' }),
      command('late-1', 'Get-Content README.md'),
    ]);
    const tools = toolsOf(chat);
    assert.deepEqual(
      tools.map((t) => [t.id, t.name, t.summary]),
      [
        ['x-1', 'Shell', 'Read README.md'],
        ['codex-item-cc-1', 'Context', 'Context compacted'],
        // No script viewed an image: a row of its own.
        ['codex-item-img-1', 'View Image', 'screen 1.png'],
        ['codex-item-rv-1', 'Review', 'Review done · 1 finding'],
        ['codex-item-new-1', 'FancyNewThing', 'shiny'],
      ],
    );
    assert.equal(tools[2].input, 'C:/shots/screen 1.png');
    assert.match(tools[3].output ?? '', /• Null check missing/);
  });

  it('never gives a retry script’s commands to an earlier failed attempt', () => {
    const chat = parse([
      userMsg('install and test'),
      execCall('s1', 'tools.exec_command({cmd: "npm ci"}); tools.exec_command({cmd: "npm test"}); oops('),
      execOutput('s1', 'Script failed\nWall time 0.0 seconds\nOutput:\nSyntaxError: Unexpected end of input'),
      execCall(
        's2',
        'const r = await Promise.allSettled([tools.exec_command({cmd: "npm ci"}), tools.exec_command({cmd: "npm test"})]); text(r);',
      ),
      command('i-1', 'npm ci'),
      command('i-2', 'npm test', { aggregated_output: 'all passing' }),
      execOutput('s2', 'Script completed\nWall time 3.0 seconds\nOutput:\n'),
    ]);
    const tools = toolsOf(chat);
    assert.deepEqual(
      tools.map((t) => [t.id, t.name, t.summary, t.status]),
      [
        ['s1', 'exec', 'npm ci', 'error'],
        ['s2', 'Shell', 'npm ci', 'done'],
        ['codex-item-i-2', 'Shell', 'npm test', 'done'],
      ],
    );
    assert.match(tools[0].output ?? '', /SyntaxError/);
  });

  it('gives a command built by a stored helper to the running script that called it', () => {
    const chat = parse([
      userMsg('probe the gpu'),
      // Stores a helper whose text contains the command; it runs nothing itself.
      execCall('h-1', "store('gpupy', String.raw`(py)=>tools.exec_command({cmd:\"@'\\n\"+py+\"\\n'@ | ssh gpu 'python3 -'\"})`); text('stored');"),
      execOutput('h-1', 'Script completed\nWall time 0.0 seconds\nOutput:\nstored'),
      execCall('h-2', "const run=eval(load('gpupy')); text(await run(String.raw`import torch`));"),
      command('j-1', "@'\nimport torch\n'@ | ssh gpu 'python3 -'", { aggregated_output: 'cuda ok' }),
      execOutput('h-2', 'Script completed\nWall time 2.0 seconds\nOutput:\n'),
    ]);
    const tools = toolsOf(chat);
    assert.deepEqual(
      tools.map((t) => [t.id, t.name, t.summary]),
      [
        ['h-1', 'exec', 'exec_command'],
        ['h-2', 'Shell', "ssh gpu 'python3 -'"],
      ],
    );
    assert.equal(tools[1].output, 'cuda ok');
  });

  it('marks a command row red when its script then fails', () => {
    const chat = parse([
      userMsg('build'),
      execCall('f-1', 'text(await tools.exec_command({cmd: "npm run build"})); throw new Error("boom");'),
      command('b-1', 'npm run build', { aggregated_output: 'built' }),
      execOutput('f-1', 'Script failed\nWall time 1.0 seconds\nOutput:\nError: boom'),
    ]);
    const [row] = toolsOf(chat);
    assert.equal(row.name, 'Shell');
    assert.equal(row.status, 'error');
    assert.match(row.output ?? '', /^built\n\nScript failed[\s\S]*Error: boom$/);
  });

  it('adds no item rows for tools the model called directly (no exec script)', () => {
    const chat = parse([
      userMsg('direct'),
      line('response_item', {
        type: 'function_call',
        call_id: 'fc-1',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'npm test' }),
      }),
      command('d-1', 'npm test', { aggregated_output: 'ok' }),
      line('response_item', { type: 'function_call_output', call_id: 'fc-1', output: 'ok' }),
    ]);
    assert.deepEqual(
      toolsOf(chat).map((t) => [t.name, t.summary]),
      [['exec_command', 'npm test']],
    );
  });

  it('gives a background command’s late result to its script, even turns later', () => {
    const chat = parse([
      userMsg('run e2e in the background'),
      execCall('bg-1', 'text(await tools.exec_command({cmd: "npm run e2e", yield_time_ms: 1000}));'),
      execOutput('bg-1', 'Script running\nWall time 1.0 seconds\nOutput:\nstarting…'),
      userMsg('meanwhile, lint'),
      // A new script waiting for its first command must not take the background result.
      execCall('c-2', 'text(await lintAll());'),
      command('e2e-1', 'npm run e2e', { status: 'failed', aggregated_output: '2 failed', exit_code: 1 }),
    ]);
    const tools = toolsOf(chat);
    const background = tools.find((t) => t.id === 'bg-1');
    assert.equal(background?.name, 'Shell');
    assert.equal(background?.status, 'error');
    assert.match(background?.output ?? '', /2 failed/);
    assert.equal(tools.find((t) => t.id === 'c-2')?.name, 'exec', 'the new script keeps its own row');
  });

  it('stops matching a background script once its result has arrived', () => {
    const chat = parse([
      userMsg('run e2e in the background'),
      execCall('bg-1', 'text(await tools.exec_command({cmd: "npm run e2e", yield_time_ms: 1000}));'),
      execOutput('bg-1', 'Script running\nWall time 1.0 seconds\nOutput:\nstarting…'),
      command('e2e-1', 'npm run e2e', { aggregated_output: 'all passed' }),
      userMsg('run it again'),
      execCall('r-2', 'text(await rerun());'),
      command('e2e-2', 'npm run e2e', { status: 'failed', aggregated_output: '1 failed', exit_code: 1 }),
    ]);
    const tools = toolsOf(chat);
    assert.equal(tools.find((t) => t.id === 'bg-1')?.output, 'all passed', 'the first run keeps its own result');
    const rerun = tools.find((t) => t.id === 'r-2');
    assert.equal(rerun?.summary, 'npm run e2e');
    assert.equal(rerun?.status, 'error');
  });

  it('gives a late item to the script that just ended, not an older one with matching text', () => {
    const chat = parse([
      userMsg('check'),
      execCall('h-1', 'store("check", String.raw`()=>tools.exec_command({cmd:"npm test"})`); text("stored");'),
      execOutput('h-1', 'Script completed\nWall time 0.0 seconds\nOutput:\nstored'),
      execCall('h-2', 'text(await check());'),
      execOutput('h-2', 'Script completed\nWall time 2.0 seconds\nOutput:\n'),
      command('late-2', 'npm test', { aggregated_output: 'ok' }),
    ]);
    const tools = toolsOf(chat);
    assert.equal(tools.find((t) => t.id === 'h-1')?.name, 'exec', 'the helper script ran nothing');
    assert.equal(tools.find((t) => t.id === 'h-2')?.summary, 'npm test');
  });

  it('treats the js tool as a script for the MCP calls it makes', () => {
    const chat = parse([
      userMsg('search'),
      line('response_item', {
        type: 'custom_tool_call',
        call_id: 'js-1',
        name: 'js',
        input: 'text(await tools.mcp__exa__web_search_exa({query: "pool sizing"}));',
      }),
      item({
        type: 'McpToolCall',
        id: 'mcp-1',
        server: 'exa',
        tool: 'web_search_exa',
        arguments: { query: 'pool sizing' },
        status: 'completed',
        result: { content: [{ type: 'text', text: 'guide' }] },
      }),
    ]);
    const [row] = toolsOf(chat);
    assert.equal(row.id, 'js-1');
    assert.equal(row.name, 'exa.web_search_exa');
    assert.equal(row.output, 'guide');
  });

  it('reads the script of sh -lc / cmd /c argv forms', () => {
    const chat = parse([
      userMsg('posix'),
      execCall('p-1', 'text(await tools.exec_command({cmd: "npm test"}));'),
      item({
        type: 'CommandExecution',
        id: 'z-1',
        command: ['/bin/zsh', '-lc', 'npm test'],
        status: 'completed',
        aggregated_output: '',
        exit_code: 0,
      }),
    ]);
    const [row] = toolsOf(chat);
    assert.equal(row.id, 'p-1', 'matched to its script by text');
    assert.equal(row.summary, 'npm test');
    assert.equal(row.input, 'npm test');
  });

  it('skips compacted and bookkeeping lines by their head, never by text deep inside', () => {
    const compacted = JSON.stringify({
      timestamp: ts,
      type: 'compacted',
      payload: {
        message: '',
        replacement_history: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(5000) }] }],
      },
    });
    assert.equal(shouldFastSkipCodexJsonlLine(compacted), true);
    assert.equal(shouldFastSkipCodexJsonlLine(line('session_meta', { id: 's' })), true);
    assert.equal(shouldFastSkipCodexJsonlLine(line('event_msg', { type: 'token_count', info: {} })), true);
    assert.equal(shouldFastSkipCodexJsonlLine(line('event_msg', { type: 'agent_message', message: 'm' })), true);
    assert.equal(shouldFastSkipCodexJsonlLine(line('event_msg', { type: 'turn_aborted', reason: 'x' })), false);
    assert.equal(shouldFastSkipCodexJsonlLine(command('k', 'ls')), false);
    assert.equal(shouldFastSkipCodexJsonlLine(item({ type: 'Reasoning', id: 'r' })), true);
    assert.equal(shouldFastSkipCodexJsonlLine(item({ type: 'SubAgentActivity', id: 's' })), true);
    assert.equal(shouldFastSkipCodexJsonlLine(line('response_item', { type: 'additional_tools', tools: [] })), true);
    assert.equal(shouldFastSkipCodexJsonlLine(line('response_item', { type: 'reasoning', summary: [] })), true);
    assert.equal(
      shouldFastSkipCodexJsonlLine(line('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'plan' }] })),
      false,
    );
    // A user message quoting a bookkeeping line must still be parsed.
    assert.equal(shouldFastSkipCodexJsonlLine(userMsg('see "payload":{"type":"token_count"}')), false);
    assert.equal(shouldFastSkipCodexJsonlLine(line('turn_context', { model: 'gpt-5-codex' })), false);

    const chat = parse([userMsg('before'), compacted, assistantMsg('after')]);
    assert.deepEqual(
      chat.messages.map((m) => m.text),
      ['before', 'after'],
    );
  });

  it('looks for a UUIDv7 thread in its creation day folders before walking the tree', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-v7-'));
    try {
      clearTranscriptCaches();
      const created = Date.UTC(2026, 9, 30, 23, 30, 0);
      const hex = created.toString(16).padStart(12, '0');
      const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7abc-8def-0123456789ab`;
      assert.deepEqual(codexDayFoldersForThreadId(id), ['2026/10/30', '2026/10/31', '2026/10/29']);
      assert.equal(codexDayFoldersForThreadId('codex-abc-999'), null);
      assert.equal(codexDayFoldersForThreadId('0199a33c-0d3e-4a62-9c63-5d3b8e2d1f00'), null, 'v4 ids are not dated');

      // The host's local date can be the next day: the file is in 2026/10/31.
      const dayDir = path.join(root, '2026', '10', '31');
      await fs.promises.mkdir(dayDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(dayDir, `rollout-2026-10-31T07-30-00-${id}.jsonl`),
        [userMsg('dated thread'), assistantMsg('found by day')].join('\n') + '\n',
      );
      // A copy in an unrelated day folder must not be what is found.
      const decoyDir = path.join(root, '2026', '12', '01');
      await fs.promises.mkdir(decoyDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(decoyDir, `rollout-2026-12-01T00-00-00-${id}.jsonl`),
        [userMsg('decoy'), assistantMsg('wrong file')].join('\n') + '\n',
      );
      const chat = await readCodexTranscript(id, 'id', { codexSessionsDir: root });
      assert.equal(chat?.messages.at(-1)?.text, 'found by day');

      // A thread with no file yet (no first prompt) returns null.
      const fresh = `${(created + 1000).toString(16).padStart(12, '0').slice(0, 8)}-${(created + 1000)
        .toString(16)
        .padStart(12, '0')
        .slice(8, 12)}-7abc-8def-0123456789ac`;
      assert.equal(await readCodexTranscript(fresh, 'id', { codexSessionsDir: root }), null);
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('Codex new sessions never show another session’s chat', () => {
  const ts = '2026-12-18T09:00:00Z';
  const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: ts, type, payload });
  // Codex 0.178 welcome screen as it really prints (no box): the working folder bare, then a
  // permissions line, the empty composer and the footer.
  const freshScreen = (cwd: string) =>
    [
      '  >_ OpenAI Codex (v0.178.0)',
      `     ${cwd}`,
      '  permissions: YOLO mode',
      '› Ask Codex to do anything',
      `  GPT-6.3-Astra high · ${cwd}`,
      '  ← for agents · ? for shortcuts                ⚠ 2 warnings · f2 to view',
    ].join('\n');
  // The older boxed banner.
  const boxedFreshScreen = (cwd: string) =>
    [
      '╭──────────────────────────────────────────────╮',
      '│ >_ OpenAI Codex (v0.170.0)                   │',
      '│                                              │',
      '│ model:     gpt-6.2-sol high                  │',
      `│ directory: ${cwd}                    │`,
      '╰──────────────────────────────────────────────╯',
      '› Explain this codebase',
      '  ? for shortcuts',
    ].join('\n');

  async function writeRollout(
    dir: string,
    name: string,
    cwd: string,
    lines: string[],
    meta: Record<string, unknown> = {},
  ): Promise<string> {
    const day = path.join(dir, '2026', '12', '18');
    await fs.promises.mkdir(day, { recursive: true });
    const filePath = path.join(day, name);
    await fs.promises.writeFile(filePath, [line('session_meta', { id: name, cwd, ...meta }), ...lines].join('\n') + '\n');
    return filePath;
  }

  const updateBox = [
    '╭──────────────────────────────────────────────────────────────╮',
    '│ ✨ Update available! 0.178.0 -> 0.179.0                       │',
    "│ Run powershell -ExecutionPolicy Bypass -c 'irm https://example.test/install.ps1 | iex' to update. │",
    '│                                                              │',
    '│ See full release notes:                                      │',
    '│ https://github.com/openai/codex/releases/latest              │',
    '╰──────────────────────────────────────────────────────────────╯',
  ].join('\n');

  it('recognizes the Codex 0.178 welcome banner as a new session', () => {
    assert.equal(isFreshCodexScreen(freshScreen('Q:\\src\\demo-repo')), true);
    assert.equal(isFreshCodexScreen(freshScreen('/home/dev/demo-repo')), true);
    assert.equal(isFreshCodexScreen(`${updateBox}\n${freshScreen('Q:\\src\\demo-repo')}`), true, 'with the update notice');
    assert.equal(isFreshCodexScreen(boxedFreshScreen('Q:\\src\\demo-repo')), true, 'the older boxed banner');
    assert.equal(
      isFreshCodexScreen(`${freshScreen('Q:\\src\\demo-repo')}\n• Ran npm test\n  └ 3 passing`),
      false,
      'a conversation line means it is not a new session',
    );
  });

  it('does not take output made of paths or settings-like lines for a new session', () => {
    const tail = '› Ask Codex to do anything\n  ? for shortcuts';
    const tscOutput = [
      '/work/repo/src/a.ts:12:5 - error TS2322: Type string is not assignable',
      '/work/repo/src/b.ts:3:1',
    ].join('\n');
    assert.equal(isFreshCodexScreen(`${tscOutput}\n${tail}`), false);
    assert.equal(isFreshCodexScreen(`/srv/app/config.toml\naccount: prod-east\nsandbox: off\n${tail}`), false);
  });

  it('never shows a sub-agent’s thread, which starts with a copy of the conversation that spawned it', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-subagent-'));
    try {
      clearTranscriptCaches();
      const cwd = 'Q:\\src\\demo-repo';
      const prompt = (text: string) =>
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      const reply = (text: string) =>
        line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      const conversation = [
        prompt('explain how the deploy pipeline works'),
        reply('The pipeline builds, runs the tests, then deploys to staging.'),
      ];
      await writeRollout(
        root,
        'rollout-2026-12-18T09-00-00-main.jsonl',
        cwd,
        [...conversation, prompt('why did you open the browser'), reply('I should have used the CLI.')],
        { source: 'cli', thread_source: 'user' },
      );
      const spawn = { thread_spawn: { parent_thread_id: 'main', depth: 1, agent_path: '/root/verify' } };
      await new Promise((resolve) => setTimeout(resolve, 20));
      await writeRollout(
        root,
        'rollout-2026-12-18T09-05-00-verifier.jsonl',
        cwd,
        [...conversation, reply('## Verification Report\nStatus: PASS')],
        { forked_from_id: 'main', source: { subagent: spawn }, thread_source: 'subagent' },
      );
      // Newest: marked only by thread_source, with a first line longer than the head the server reads.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await writeRollout(
        root,
        'rollout-2026-12-18T09-06-00-reviewer.jsonl',
        cwd,
        [...conversation, reply('Review done.')],
        { thread_source: 'subagent', base_instructions: 'x'.repeat(10_000) },
      );

      const screen = [
        '› explain how the deploy pipeline works',
        '• The pipeline builds, runs the tests, then deploys to staging.',
        '› Ask Codex to do anything',
      ].join('\n');
      assert.match((await findCodexSessionFileByCwd(cwd, root, screen)) ?? '', /-main\.jsonl$/, 'by the screen');
      // Without a screen the folder's newest session is the guess, and a sub-agent's thread is never it.
      assert.match((await findCodexSessionFileByCwd(cwd, root)) ?? '', /-main\.jsonl$/, 'the newest guess');
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('shows the session a reported sub-agent thread belongs to', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-subagent-id-'));
    try {
      clearTranscriptCaches();
      const cwd = 'Q:\\src\\demo-repo';
      const prompt = (text: string) =>
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      const reply = (text: string) =>
        line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      const conversation = [prompt('plan the next release'), reply('The release plan is ready.')];
      const subagentOf = (parent: string, extra: Record<string, unknown> = {}) => ({
        forked_from_id: parent,
        parent_thread_id: parent,
        source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: '/root/verify' } } },
        thread_source: 'subagent',
        ...extra,
      });
      await writeRollout(root, 'rollout-2026-12-18T09-00-00-main-thread.jsonl', cwd, conversation, {
        id: 'main-thread',
        source: 'cli',
        thread_source: 'user',
      });
      // Real first lines are longer than the head the server reads: the parent is found in the text.
      await writeRollout(
        root,
        'rollout-2026-12-18T09-01-00-verify-thread.jsonl',
        cwd,
        [...conversation, reply('## Verification Report')],
        subagentOf('main-thread', { id: 'verify-thread', base_instructions: 'x'.repeat(10_000) }),
      );
      await writeRollout(
        root,
        'rollout-2026-12-18T09-02-00-nested-thread.jsonl',
        cwd,
        [...conversation, reply('Nested check done.')],
        subagentOf('verify-thread', { id: 'nested-thread' }),
      );
      await writeRollout(
        root,
        'rollout-2026-12-18T09-03-00-orphan-thread.jsonl',
        cwd,
        [...conversation, reply('Orphan report.')],
        subagentOf('gone-thread', { id: 'orphan-thread' }),
      );

      const byId = (id: string) => readCodexTranscript(id, 'id', { codexSessionsDir: root });
      const verify = await byId('verify-thread');
      assert.equal(verify?.sessionId, 'main-thread');
      assert.equal(verify?.messages.at(-1)?.text, 'The release plan is ready.');
      assert.equal((await byId('nested-thread'))?.sessionId, 'main-thread', 'two levels up');
      assert.equal(await byId('orphan-thread'), null, 'no parent to be found');

      // Read while Codex is still writing its first line: what that read saw is not kept.
      const latePath = await writeRollout(root, 'rollout-2026-12-18T09-04-00-late-thread.jsonl', cwd, [], {});
      const lateMeta = line('session_meta', {
        id: 'late-thread',
        cwd,
        ...subagentOf('main-thread', { base_instructions: 'x'.repeat(10_000) }),
      });
      await fs.promises.writeFile(latePath, lateMeta.slice(0, 120));
      await byId('late-thread');
      await fs.promises.writeFile(latePath, [lateMeta, ...conversation, reply('Late report.')].join('\n') + '\n');
      assert.equal((await byId('late-thread'))?.sessionId, 'main-thread', 'decided on the full first line');

      // A pane reported with the orphan's id: the screen route shows the main session instead.
      const chat = await readPaneTranscript(
        {
          pane_id: 'w1:p1',
          agent: 'codex',
          cwd,
          agent_session: { agent: 'codex', kind: 'id', value: 'orphan-thread' },
        },
        {
          codexSessionsDir: root,
          visibleText: '› plan the next release\n• The release plan is ready.\n› Ask Codex to do anything',
        },
      );
      assert.match(chat?.sessionId ?? '', /main-thread$/);
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('names a session the way it was asked for, whichever read cached it first', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-label-'));
    try {
      clearTranscriptCaches();
      const cwd = 'Q:\\src\\demo-repo';
      const prompt = (text: string) =>
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      const file = await writeRollout(root, 'rollout-2026-12-18T09-00-00-thread-7.jsonl', cwd, [prompt('first prompt')]);
      const byFolder = () => readPaneTranscript({ pane_id: 'w1:p1', agent: 'codex', cwd }, { codexSessionsDir: root });
      const byId = () => readCodexTranscript('thread-7', 'id', { codexSessionsDir: root });

      // A folder scan reads the file first, under its file name; herdr's id still gets its own name.
      assert.equal((await byFolder())?.sessionId, 'rollout-2026-12-18T09-00-00-thread-7');
      assert.equal((await byId())?.sessionId, 'thread-7');
      // After an append (the incremental read), each still gets its own name and the new prompt.
      await fs.promises.appendFile(file, `${prompt('second prompt')}\n`);
      const appended = await byId();
      assert.equal(appended?.sessionId, 'thread-7');
      assert.equal(appended?.messages.at(-1)?.text, 'second prompt');
      assert.equal((await byFolder())?.sessionId, 'rollout-2026-12-18T09-00-00-thread-7');
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  // Windows only: elsewhere the modified time follows the writes and the change time is not used.
  it('counts a session as recent by its last write, though Windows keeps an open file’s modified time', {
    skip: process.platform !== 'win32',
  }, async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-recency-'));
    try {
      clearTranscriptCaches();
      const cwd = 'Q:\\src\\demo-repo';
      const prompt = (text: string) =>
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      // An idle session whose modified time is half an hour old.
      const idle = await writeRollout(root, 'rollout-2026-12-18T09-00-00-idle.jsonl', cwd, [prompt('an idle session')]);
      await fs.promises.utimes(idle, new Date(), new Date(Date.now() - 30 * 60_000));
      await new Promise((resolve) => setTimeout(resolve, 20));
      // The session Codex is writing now: it holds the file open, so the modified time stayed at creation (an
      // hour ago) while the change time follows the writes.
      const active = await writeRollout(root, 'rollout-2026-12-18T08-00-00-active.jsonl', cwd, [prompt('the active one')]);
      await fs.promises.utimes(active, new Date(), new Date(Date.now() - 60 * 60_000));
      const [idleStat, activeStat] = await Promise.all([fs.promises.stat(idle), fs.promises.stat(active)]);
      assert.ok(activeStat.mtimeMs < idleStat.mtimeMs && activeStat.ctimeMs > idleStat.ctimeMs, 'fixture times');

      assert.match((await findCodexSessionFileByCwd(cwd, root)) ?? '', /-active\.jsonl$/);
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('ignores the composer’s rotating suggestion when matching a screen', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-placeholder-'));
    try {
      clearTranscriptCaches();
      const cwd = 'Q:\\src\\demo-repo';
      const prompt = (text: string) =>
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      await writeRollout(root, 'rollout-2026-12-18T09-00-00-mine.jsonl', cwd, [prompt('fix the login bug')]);
      // The other pane's session, written later, whose prompt is one of the suggestions.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await writeRollout(root, 'rollout-2026-12-18T09-05-00-other.jsonl', cwd, [prompt('Explain this codebase')]);
      const screen = [
        freshScreen(cwd).split('\n').slice(0, 3).join('\n'),
        '› fix the login bug',
        '• Working (3s • esc to interrupt)',
        '› Explain this codebase',
        '  ? for shortcuts',
      ].join('\n');
      const picked = await findCodexSessionFileByCwd(cwd, root, screen, { requireVisibleMatch: true });
      assert.match(picked ?? '', /-mine\.jsonl$/);
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('does not match a screen by a path that only the banner and some command output share', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-chrome-'));
    try {
      clearTranscriptCaches();
      const cwd = 'Q:\\src\\demo-repo';
      await writeRollout(root, 'rollout-2026-12-18T09-00-00-older.jsonl', cwd, [
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'where am i' }] }),
        line('response_item', { type: 'custom_tool_call', call_id: 'c-1', name: 'exec', input: 'text(await tools.exec_command({cmd: "Get-Location"}));' }),
        line('event_msg', {
          type: 'item_completed',
          item: { type: 'CommandExecution', id: 'x-1', command: ['pwsh.exe', '-Command', 'Get-Location'], status: 'completed', aggregated_output: cwd, exit_code: 0 },
        }),
      ]);
      // Not a fresh screen (it has a conversation line), and nothing of the old chat is on it.
      const screen = `${freshScreen(cwd)}\n• Ran cargo build`;
      const picked = await findCodexSessionFileByCwd(cwd, root, screen, { requireVisibleMatch: true });
      assert.equal(picked, null);
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('keeps a pane’s screen-matched session while its screen shows nothing matchable', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-sticky-'));
    try {
      clearTranscriptCaches();
      const cwd = path.join(root, 'repo');
      const codexSessionsDir = path.join(root, 'sessions');
      await writeRollout(codexSessionsDir, 'rollout-2026-12-18T09-00-00-mine.jsonl', cwd, [
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'STICKY_PROMPT_TEXT' }] }),
      ]);
      const pane = { pane_id: 'p-sticky', agent: 'codex', cwd } as unknown as Parameters<typeof readPaneTranscript>[0];
      const read = (visibleText: string) =>
        readPaneTranscript(pane, { codexSessionsDir, visibleText, sharedCwd: true });

      assert.equal((await read('› STICKY_PROMPT_TEXT\n• Ran npm test'))?.messages[0]?.text, 'STICKY_PROMPT_TEXT');
      const diff = Array.from({ length: 20 }, (_, i) => `+ const value${i} = compute(${i});`).join('\n');
      assert.equal((await read(diff))?.messages[0]?.text, 'STICKY_PROMPT_TEXT', 'kept through a screen of diff');
      assert.equal(await read(freshScreen(cwd)), null, 'a new session clears it');
      assert.equal(await read(diff), null, 'and it is not brought back');
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('does not match a screen by box borders or the update notice', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-border-'));
    try {
      clearTranscriptCaches();
      const cwd = 'Q:\\src\\demo-repo';
      await writeRollout(root, 'rollout-2026-12-17T18-10-41-older.jsonl', cwd, [
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'how do I update codex' }] }),
        line('response_item', {
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: '──────────────────────────────\nSee full release notes:\nhttps://github.com/openai/codex/releases/latest',
            },
          ],
        }),
      ]);
      // A conversation line keeps it from being a fresh screen; the rest is chrome shared by every screen.
      const screen = `${updateBox}\n${freshScreen(cwd)}\n• Ran cargo build`;
      assert.equal(await findCodexSessionFileByCwd(cwd, root, screen, { requireVisibleMatch: true }), null);
      assert.equal(await findCodexSessionFileByCwd(cwd, root, updateBox.split('\n')[0], { requireVisibleMatch: true }), null);
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('never gives one folder’s newest session to a pane that shares the folder with another unlinked pane', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-shared-'));
    try {
      clearTranscriptCaches();
      const cwd = path.join(root, 'repo');
      const codexSessionsDir = path.join(root, 'sessions');
      await writeRollout(codexSessionsDir, 'rollout-2026-12-18T09-00-00-older.jsonl', cwd, [
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'OLDER_SESSION_PROMPT' }] }),
        line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'older answer' }] }),
      ]);

      const mock = new MockHerdrClient();
      const codexPane = (id: string) => ({ id, workspace_id: 'ws-1', tab_id: 'tab-1', title: 'Codex', agent: 'codex', cwd });
      mock.snapshot.panes = [codexPane('pane-new'), codexPane('pane-busy')];
      mock.snapshot.agents = [];
      // A new session, and a session whose screen shows nothing of the folder's older chat.
      mock.paneContent['pane-new'] = { ansi: freshScreen(cwd), clean: freshScreen(cwd) };
      const busy = '• Ran cargo build\n  └ Finished dev profile\n› ';
      mock.paneContent['pane-busy'] = { ansi: busy, clean: busy };

      const app = createTestAppServer({
        port: 0,
        herdrClient: mock,
        autoConnectHerdr: false,
        transcriptReaderOptions: { codexSessionsDir },
      });
      const { port } = await app.start();
      const baseUrl = `http://127.0.0.1:${port}`;
      const chatOf = async (paneId: string) =>
        ((await (await fetch(`${baseUrl}/api/pane/${paneId}/messages`)).json()) as { chat: ChatTranscript | null }).chat;
      try {
        await fetch(`${baseUrl}/api/snapshot`);
        assert.equal(await chatOf('pane-new'), null, 'a new session shows no chat');
        assert.equal(await chatOf('pane-busy'), null, 'two unlinked panes in one folder: no guessing');

        // A pane that knows its session still shares the folder: its session is no guess for others.
        mock.snapshot.panes = [
          { ...codexPane('pane-linked'), agent_session: { agent: 'codex', kind: 'id', source: 'herdr', value: 'not-on-disk' } },
          codexPane('pane-busy'),
        ];
        await fetch(`${baseUrl}/api/snapshot`);
        assert.equal(await chatOf('pane-busy'), null, 'a linked pane in the folder also rules out guessing');

        // Even an exact copy of another pane's screen is not evidence of ownership.
        const copied = '› OLDER_SESSION_PROMPT\n• older answer';
        mock.paneContent['pane-busy'] = { ansi: copied, clean: copied };
        assert.equal(await chatOf('pane-busy'), null);
        mock.snapshot.panes = [codexPane('pane-busy')];
        await fetch(`${baseUrl}/api/snapshot`);
        assert.equal(await chatOf('pane-busy'), null, 'a folder alone cannot identify a session');
        mock.getCodexResumeId = async id => id === 'pane-busy' ? 'older' : null;
        assert.equal((await chatOf('pane-busy'))?.messages[0]?.text, 'OLDER_SESSION_PROMPT');
      } finally {
        await app.close();
      }
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('OpenCode and Pi: a new session never shows the previous one', () => {
  it('a Pi start screen hides the still-reported previous session on the card and in the chat', async () => {
    clearTranscriptCaches();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-pi-new-card-'));
    const freshPiScreen = [
      ' pi v0.80.0',
      ' escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more',
      ' Press ctrl+o to show full startup help and loaded resources.',
      '~',
    ].join('\n');
    try {
      const file = path.join(root, 'previous.jsonl');
      const at = '2026-12-18T01:00:00.000Z';
      await fs.promises.writeFile(
        file,
        [
          { type: 'session', version: 3, id: 'previous-1', timestamp: at, cwd: root },
          {
            type: 'message',
            id: 'u1',
            parentId: null,
            timestamp: at,
            message: { role: 'user', content: [{ type: 'text', text: 'Old question about the parser' }] },
          },
          {
            type: 'message',
            id: 'a1',
            parentId: 'u1',
            timestamp: at,
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Old answer about the parser' }],
              provider: 'anthropic',
              model: 'claude-sonnet-9',
              stopReason: 'stop',
            },
          },
        ]
          .map((e) => JSON.stringify(e))
          .join('\n') + '\n',
      );
      const mock = new MockHerdrClient();
      // After /new, herdr still reports the previous session file until Pi writes the new one.
      mock.snapshot.panes[0] = {
        ...mock.snapshot.panes[0],
        agent: 'pi',
        cwd: root,
        agent_session: { agent: 'pi', kind: 'path', value: file },
      };
      mock.snapshot.agents = [{ id: 'ag-1', pane_id: 'pane-agent', kind: 'pi', name: 'pi', status: 'idle' }];
      mock.paneContent['pane-agent'] = { ansi: freshPiScreen, clean: freshPiScreen };

      const app = createTestAppServer({ port: 0, herdrClient: mock, autoConnectHerdr: false });
      const { port } = await app.start();
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const snapBody = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as { previews: Record<string, string> };
        assert.equal(snapBody.previews['pane-agent'], '', 'The card shows neither the previous chat nor the start screen');
        const fresh = (await (await fetch(`${baseUrl}/api/pane/pane-agent/messages`)).json()) as { chat: unknown };
        assert.equal(fresh.chat, null);

        // A screen showing the conversation brings the reported session back.
        const convo = 'Old question about the parser\nOld answer about the parser';
        mock.paneContent['pane-agent'] = { ansi: convo, clean: convo };
        const back = (await (await fetch(`${baseUrl}/api/pane/pane-agent/messages`)).json()) as {
          chat: ChatTranscript | null;
        };
        assert.equal(back.chat?.sessionId, 'previous-1');
      } finally {
        await app.close();
      }
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('an OpenCode home screen hides the still-reported previous session on the card and in the chat', async (t) => {
    type SqliteDb = {
      exec(sql: string): void;
      prepare(sql: string): { run(...params: unknown[]): unknown };
      close(): void;
    };
    const sqliteModule = (await import('node:sqlite').catch(() => null)) as {
      DatabaseSync?: new (location: string) => SqliteDb;
    } | null;
    const DatabaseSync = sqliteModule?.DatabaseSync;
    if (!DatabaseSync) {
      t.skip('node:sqlite is not available');
      return;
    }
    clearTranscriptCaches();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-opencode-new-card-'));
    const homeScreen = [
      '█▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█',
      '█  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀',
      '▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀',
      '┃  Ask anything',
      '● Tip Use /share to share the current session',
      'tab agents  ctrl+p commands',
    ].join('\n');
    try {
      const dbPath = path.join(root, 'opencode.db');
      const db = new DatabaseSync(dbPath);
      const now = Date.now();
      db.exec(`
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL,
          directory TEXT NOT NULL, title TEXT, version TEXT NOT NULL, revert TEXT, model TEXT,
          time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_busy INTEGER, time_idle INTEGER,
          time_archived INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
          seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
          type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
          data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
      `);
      db.prepare(
        `INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, version, time_created, time_updated)
         VALUES ('ses_prev', 'global', NULL, 'slug', ?, '2.6.1', ?, ?)`,
      ).run(root, now - 5000, now - 1000);
      const addMessage = db.prepare(
        'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      addMessage.run('msg_1', 'ses_prev', 'user', 1, now - 3000, now - 3000, JSON.stringify({ text: 'Old question about the cache', time: { created: now - 3000 } }));
      addMessage.run('msg_2', 'ses_prev', 'assistant', 2, now - 2000, now - 2000, JSON.stringify({ agent: 'build', content: [], time: { created: now - 2000 } }));
      db.prepare(
        'INSERT INTO session_part (message_id, session_id, ordinal, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('msg_2', 'ses_prev', 0, 'text', now - 2000, now - 2000, JSON.stringify({ type: 'text', text: 'Old answer about the cache' }));
      db.close();

      const mock = new MockHerdrClient();
      // After /new, herdr still reports the previous session id until the first prompt.
      mock.snapshot.panes[0] = {
        ...mock.snapshot.panes[0],
        agent: 'opencode',
        cwd: root,
        agent_session: { agent: 'opencode', kind: 'id', value: 'ses_prev' },
      };
      mock.snapshot.agents = [{ id: 'ag-1', pane_id: 'pane-agent', kind: 'opencode', name: 'opencode', status: 'idle' }];
      mock.paneContent['pane-agent'] = { ansi: homeScreen, clean: homeScreen };

      const app = createTestAppServer({
        port: 0,
        herdrClient: mock,
        autoConnectHerdr: false,
        transcriptReaderOptions: { opencodeDbPath: dbPath },
      });
      const { port } = await app.start();
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const snapBody = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as { previews: Record<string, string> };
        assert.equal(snapBody.previews['pane-agent'], '', 'The card shows neither the previous chat nor the logo');
        const fresh = (await (await fetch(`${baseUrl}/api/pane/pane-agent/messages`)).json()) as { chat: unknown };
        assert.equal(fresh.chat, null);

        const convo = 'Old question about the cache\nOld answer about the cache';
        mock.paneContent['pane-agent'] = { ansi: convo, clean: convo };
        const back = (await (await fetch(`${baseUrl}/api/pane/pane-agent/messages`)).json()) as {
          chat: ChatTranscript | null;
        };
        assert.equal(back.chat?.sessionId, 'ses_prev');
      } finally {
        await app.close();
      }
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('Claude background tasks', () => {
  const xml = (status: string) =>
    `<task-notification><tool-use-id>job</tool-use-id><output-file>temp.output</output-file>` +
    `<status>${status}</status><summary>Build ${status}</summary></task-notification>`;
  const parse = (...entries: object[]) => parseClaudeJsonlContent(
    entries.map(entry => JSON.stringify(entry)).join('\n'), 'background', Date.now(),
  ).transcript.messages;

  it('updates the launch step without starting a user turn', () => {
    const messages = parse(
      { type: 'assistant', message: { id: 'start', content: [
        { type: 'tool_use', id: 'job', name: 'Bash', input: { description: 'Build' } },
      ] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'job', content: 'Started' }] } },
      { type: 'user', origin: { kind: 'task-notification' }, message: { content: xml('completed') } },
    );
    assert.equal(messages.length, 1);
    assert.equal(messages[0].tools?.[0].status, 'done');
    assert.equal(messages[0].tools?.[0].output, 'Build completed');
  });

  it('surfaces failures without a retained launch and keeps identical pasted XML', () => {
    const message = { content: [{ type: 'text', text: xml('failed') }] };
    const messages = parse({ type: 'user', turnOrigin: 'task_notification', message }, { type: 'user', message });
    assert.equal(messages[0].role, 'assistant');
    assert.equal(messages[0].tools?.[0].status, 'error');
    assert.equal(messages[0].tools?.[0].output, 'Build failed');
    assert.equal(messages[1].text, xml('failed'));
  });
});

describe('model and reasoning effort in chats', () => {
  const ts = '2026-12-18T10:00:00Z';
  const replyMeta = (chat: ChatTranscript) =>
    chat.messages.filter((m) => m.role === 'assistant').map((m) => ({ text: m.text, model: m.model, effort: m.effort }));
  const user = (uuid: string, text: string) =>
    JSON.stringify({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content: text } });
  const reply = (uuid: string, model: string, text: string, effort?: string) =>
    JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp: ts,
      ...(effort ? { effort } : {}),
      message: { id: `msg-${uuid}`, role: 'assistant', model, content: [{ type: 'text', text }] },
    });
  const commandOutput = (uuid: string, text: string) => user(uuid, `<local-command-stdout>${text}</local-command-stdout>`);
  const parse = (lines: string[]) => parseClaudeJsonlContent(lines.join('\n'), 'cl-settings', Date.now()).transcript;

  it('Claude: each reply keeps its own model and effort; the chat reports the latest real one', () => {
    const chat = parse([
      user('u1', 'plan it'),
      reply('a1', 'claude-opus-5-5', 'Plan ready.', 'max'),
      user('u2', 'now write it'),
      reply('a2', 'claude-sonnet-5-5', 'Written.', 'high'),
      // Claude Code's own notice is not a model, so it changes nothing.
      reply('a3', '<synthetic>', 'API Error: overloaded'),
    ]);
    assert.deepEqual(chat.settings, { model: 'claude-sonnet-5-5', effort: 'high' });
    assert.deepEqual(replyMeta(chat), [
      { text: 'Plan ready.', model: 'claude-opus-5-5', effort: 'max' },
      { text: 'Written.', model: 'claude-sonnet-5-5', effort: 'high' },
      { text: 'API Error: overloaded', model: '<synthetic>', effort: undefined },
    ]);

    // A model without an effort setting: the old effort must not stay on screen.
    const noEffort = parse([reply('a1', 'claude-opus-5-5', 'One.', 'max'), reply('a2', 'claude-haiku-5-5', 'Two.')]);
    assert.deepEqual(noEffort.settings, { model: 'claude-haiku-5-5' });

    // Only Claude Code's own notices: nothing to report.
    assert.equal(parse([user('u1', 'hi'), reply('a1', '<synthetic>', 'Not logged in')]).settings, undefined);
  });

  it('Claude: a /model or effort switch shows at once, before the next reply names the model', () => {
    const lines = [
      reply('a1', 'claude-opus-5-5', 'One.', 'max'),
      commandOutput(
        'c1',
        'Set model to `Sonnet 5.5`\x1b[2m and saved as your default for new sessions · `high` effort for this session only\x1b[22m',
      ),
    ];
    assert.deepEqual(parse(lines).settings, { model: 'Sonnet 5.5', effort: 'high' });

    lines.push(commandOutput('c2', 'Kept model as `Sonnet 5.5`'));
    assert.deepEqual(parse(lines).settings, { model: 'Sonnet 5.5', effort: 'high' });

    lines.push(commandOutput('c3', 'Set effort level to low (this session only): Quick, straightforward answers.'));
    assert.deepEqual(parse(lines).settings, { model: 'Sonnet 5.5', effort: 'low' });

    lines.push(
      commandOutput('c4', 'Set model to `Opus 5.5 (default)` for this session only\nSOME_MODEL is set to `Other`'),
    );
    assert.deepEqual(parse(lines).settings, { model: 'Opus 5.5', effort: 'low' });

    // The next reply names the model id.
    lines.push(reply('a2', 'claude-opus-5-5', 'Two.', 'low'));
    const chat = parse(lines);
    assert.deepEqual(chat.settings, { model: 'claude-opus-5-5', effort: 'low' });
    // The command outputs are not replies of a model, so they carry none.
    assert.equal(chat.messages.filter((m) => m.role === 'assistant' && m.model).length, 2);
  });

  it('Claude: a continued session with no replies yet keeps the model and effort from before', async () => {
    clearTranscriptCaches();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-settings-chain-'));
    try {
      const claudeProjectsDir = path.join(root, 'claude-projects');
      const cwd = path.join(root, 'repo');
      const projectDir = path.join(claudeProjectsDir, encodeClaudeProjectDir(cwd));
      await fs.promises.mkdir(projectDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(projectDir, 'chain-a.jsonl'),
        [
          user('u1', 'start the migration'),
          reply('a1', 'claude-opus-5-5', 'Started.', 'max'),
          JSON.stringify({ type: 'continued-in', sessionId: 'chain-a', continuedInSessionId: 'chain-b' }),
        ].join('\n') + '\n',
      );
      await fs.promises.writeFile(
        path.join(projectDir, 'chain-b.jsonl'),
        JSON.stringify({ type: 'file-history-snapshot', snapshot: {} }) + '\n',
      );

      const chat = await readClaudeTranscript('chain-a', cwd, { claudeProjectsDir });
      assert.ok(chat);
      assert.equal(chat.sessionId, 'chain-b');
      assert.equal(chat.messages.length, 2);
      assert.deepEqual(chat.settings, { model: 'claude-opus-5-5', effort: 'max' });
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('Codex: turn_context sets each reply; a /model switch shows at once; no effort means the default', () => {
    const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: ts, type, payload });
    const userMsg = (text: string) =>
      line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
    const assistantMsg = (text: string) =>
      line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
    const applied = (threadSettings: Record<string, unknown>) =>
      line('event_msg', { type: 'thread_settings_applied', thread_settings: threadSettings });
    const parse = (lines: string[]) => parseCodexJsonlContent(lines.join('\n'), 'cx-settings', Date.now());

    const lines = [
      line('turn_context', {
        cwd: '/w',
        model: 'gpt-5-codex',
        effort: 'high',
        collaboration_mode: { mode: 'default', settings: { model: 'gpt-5-codex', reasoning_effort: 'high' } },
      }),
      userMsg('first'),
      assistantMsg('Reply one.'),
      // `/model` mid-session: written at once, before the next turn starts.
      applied({ model: 'gpt-5.1', reasoning_effort: 'low', collaboration_mode: { settings: { model: 'gpt-5.1' } } }),
    ];
    assert.deepEqual(parse(lines).settings, { model: 'gpt-5.1', effort: 'low' });

    lines.push(
      // The effort can also come only from the collaboration mode.
      line('turn_context', { cwd: '/w', model: 'gpt-5.1', collaboration_mode: { settings: { reasoning_effort: 'medium' } } }),
      userMsg('second'),
      assistantMsg('Reply two.'),
    );
    const chat = parse(lines);
    assert.deepEqual(chat.settings, { model: 'gpt-5.1', effort: 'medium' });
    assert.deepEqual(replyMeta(chat), [
      { text: 'Reply one.', model: 'gpt-5-codex', effort: 'high' },
      { text: 'Reply two.', model: 'gpt-5.1', effort: 'medium' },
    ]);

    // Codex leaves reasoning_effort out for the model's default: don't keep showing "medium".
    lines.push(applied({ model: 'gpt-5.1-mini', collaboration_mode: { settings: { model: 'gpt-5.1-mini', reasoning_effort: null } } }));
    assert.deepEqual(parse(lines).settings, { model: 'gpt-5.1-mini' });

    // These lines must survive the fast line skip used for big files.
    assert.equal(shouldFastSkipCodexJsonlLine(lines[0]), false);
    assert.equal(shouldFastSkipCodexJsonlLine(lines[3]), false);

    // No turn_context at all: nothing to report.
    assert.equal(parse([userMsg('hi'), assistantMsg('Hello.')]).settings, undefined);
  });

  it('Copilot: session, turn, and usage events set the model and effort; a null effort means the default', () => {
    let seq = 0;
    const ev = (type: string, data: Record<string, unknown>) =>
      JSON.stringify({ type, id: `e${++seq}`, timestamp: ts, data });
    const parse = (lines: string[]) => parseCopilotEventsJsonl(lines.join('\n'), 'cp-settings', Date.now());

    const lines = [
      ev('session.start', { selectedModel: 'gpt-5', reasoningEffort: 'medium' }),
      ev('user.message', {
        content: 'fix the build',
        responsesReasoning: { model: 'gpt-5', initialEffort: 'medium', effort: 'medium' },
      }),
      ev('assistant.message', { messageId: 'm1', content: 'Fixed.', model: 'gpt-5' }),
      ev('session.usage_record', { usage: { model: 'gpt-5', reasoningEffort: 'medium' } }),
    ];
    assert.deepEqual(parse(lines).settings, { model: 'gpt-5', effort: 'medium' });

    lines.push(ev('session.model_change', { previousModel: 'gpt-5', newModel: 'claude-sonnet-4.5', reasoningEffort: 'high' }));
    assert.deepEqual(parse(lines).settings, { model: 'claude-sonnet-4.5', effort: 'high' });

    // Copilot writes `reasoningEffort: null` when the new model uses its default.
    lines.push(
      ev('session.model_change', { previousModel: 'claude-sonnet-4.5', newModel: 'gpt-5.2', reasoningEffort: null }),
    );
    assert.deepEqual(parse(lines).settings, { model: 'gpt-5.2' });

    // The next turn says which effort the default really is.
    lines.push(
      ev('user.message', {
        content: 'and the tests',
        responsesReasoning: { model: 'gpt-5.2', initialEffort: 'low', effort: 'low' },
      }),
      ev('assistant.message', { messageId: 'm2', content: 'Tests pass.', model: 'gpt-5.2' }),
    );
    const chat = parse(lines);
    assert.deepEqual(chat.settings, { model: 'gpt-5.2', effort: 'low' });
    assert.deepEqual(replyMeta(chat), [
      { text: 'Fixed.', model: 'gpt-5', effort: 'medium' },
      { text: 'Tests pass.', model: 'gpt-5.2', effort: 'low' },
    ]);

    // An event with no model in it doesn't wipe what is known.
    lines.push(ev('session.resume', { reasoningEffort: null }));
    assert.deepEqual(parse(lines).settings, { model: 'gpt-5.2', effort: 'low' });
  });
});

describe('1-tap session creation and folder picker APIs', () => {
  it('lists active cwds first followed by sibling directories via GET /api/folders', async () => {
    const tmpParent = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-folders-test-'));
    const activeDir = path.join(tmpParent, 'alpha-active');
    const siblingDir = path.join(tmpParent, 'beta-sibling');
    const hiddenDir = path.join(tmpParent, '.hidden-dir');

    await fs.promises.mkdir(activeDir, { recursive: true });
    await fs.promises.mkdir(siblingDir, { recursive: true });
    await fs.promises.mkdir(hiddenDir, { recursive: true });

    const mock = new MockHerdrClient();
    mock.snapshot.panes[0].cwd = activeDir;
    mock.snapshot.panes[1].cwd = activeDir; // duplicate should be deduped

    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
    });
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const res = await fetch(`${baseUrl}/api/folders`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        folders: Array<{ path: string; name: string; active: boolean }>;
      };
      assert.ok(body.folders.length >= 2);
      assert.equal(body.folders[0].name, 'alpha-active');
      assert.equal(body.folders[0].active, true);
      assert.equal(body.folders[1].name, 'beta-sibling');
      assert.equal(body.folders[1].active, false);
      assert.ok(!body.folders.some((f) => f.name === '.hidden-dir'));
    } finally {
      await app.close();
      await fs.promises.rm(tmpParent, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('routes new tabs by folder or explicit workspace independently of desktop focus', async () => {
    const mock = new MockHerdrClient();
    mock.snapshot.focused_workspace_id = 'auto';
    mock.snapshot.workspaces = [
      { workspace_id: 'auto', number: 2, label: 'WorkAgent', focused: true },
      { workspace_id: 'dev', number: 3, label: 'WorkAgent 开发' },
      { workspace_id: 'project', number: 4, label: 'Project' },
      { workspace_id: 'personal', number: 1, label: 'Personal' },
    ];
    mock.snapshot.panes = [
      { workspace_id: 'auto', cwd: 'C:\\Users\\example' },
      { workspace_id: 'dev', cwd: 'C:\\automation' },
      { workspace_id: 'project', cwd: 'Q:\\src\\Project' },
      { workspace_id: 'project', cwd: '/remote/repo' },
      { workspace_id: 'personal', cwd: 'C:\\Users\\example' },
    ];
    const app = createTestAppServer({ port: 0, herdrClient: mock, autoConnectHerdr: false });
    const { port } = await app.start();
    const create = (cwd?: string, workspaceId?: string, endpoint = 'session') =>
      fetch('http://127.0.0.1:' + port + '/api/' + endpoint + '/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd, workspaceId }),
      });
    try {
      for (const [cwd, requested, expected] of [
        ['C:\\Users\\example', undefined, 'personal'],
        ['q:/SRC/project/', undefined, 'project'],
        ['/remote/repo/', undefined, 'project'],
        ['/remote/Repo', undefined, 'personal'],
        ['C:\\automation', undefined, 'personal'],
        [undefined, undefined, 'personal'],
        ['Q:\\src\\Project', 'auto', 'auto'],
      ]) {
        mock.calls = [];
        const res = await create(cwd, requested);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).workspaceId, expected);
        const tab = mock.calls.find(c => c.method === 'createTab');
        assert.deepEqual(tab?.args[0], { workspace_id: expected, cwd, label: undefined, focus: false });
        assert.ok(!mock.calls.some(c => c.method === 'focusPane'));
      }
      mock.calls = [];
      const tab = await create('Q:\\src\\Project', undefined, 'tab');
      assert.equal(tab.status, 200);
      assert.deepEqual(mock.calls.find(c => c.method === 'createTab')?.args[0], {
        workspace_id: 'project', cwd: 'Q:\\src\\Project', label: undefined, focus: false,
      });

      mock.calls = [];
      assert.equal((await create(undefined, 'removed')).status, 409);
      mock.snapshot.workspaces = mock.snapshot.workspaces.slice(0, 2);
      assert.equal((await create('C:\\automation')).status, 409);
      assert.ok(!mock.calls.some(c => c.method === 'createTab'));
    } finally {
      await app.close();
    }
  });

  it('creates tab/workspace/split sessions via POST /api/session/create and checks agent startup', async () => {
    const mock = new MockHerdrClient();
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
      agentStartDelayMs: 10,
    });
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Default tab mode with agentKind = 'claude'
      mock.calls = [];
      const tabRes = await fetch(`${baseUrl}/api/session/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'tab',
          workspaceId: 'ws-1',
          cwd: 'Q:\\src\\herdr-web',
          agentKind: 'claude',
        }),
      });
      assert.equal(tabRes.status, 200);
      const tabBody = (await tabRes.json()) as Record<string, unknown>;
      assert.deepEqual(tabBody, {
        ok: true,
        workspaceId: 'ws-1',
        tabId: 'tab-2',
        paneId: 'pane-tab-2',
        agentStarted: true,
      });

      const createTabCall = mock.calls.find((c) => c.method === 'createTab');
      assert.ok(createTabCall);
      assert.deepEqual(createTabCall.args[0], {
        workspace_id: 'ws-1',
        cwd: 'Q:\\src\\herdr-web',
        label: undefined,
        focus: false,
      });

      const startCall = mock.calls.find((c) => c.method === 'startAgent');
      assert.ok(startCall);
      const startOpts = startCall.args[0] as AgentStartOptions;
      assert.equal(startOpts.pane_id, 'pane-tab-2');
      assert.equal(startOpts.kind, 'claude');
      assert.match(startOpts.name ?? '', /^[a-z][a-z0-9_-]{0,31}$/);
      assert.ok((startOpts.name ?? '').startsWith('claude-'));

      // A failed agent launch must not type another command into an unknown terminal.
      mock.calls = [];
      mock.failStartAgentWith = new HerdrRpcError('prompt_not_ready', 'Shell prompt not ready');
      const wsRes = await fetch(`${baseUrl}/api/session/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'workspace',
          cwd: 'C:\\src\\demo-project',
          label: 'Demo Project',
          agentKind: 'codex',
          args: ['--model', 'gpt-5'],
        }),
      });
      mock.failStartAgentWith = null;
      assert.equal(wsRes.status, 409);
      assert.equal((mock.calls.find(c => c.method === 'createWorkspace')?.args[0] as WorkspaceCreateOptions).focus, false);
      assert.ok(mock.calls.some(c => c.method === 'startAgent'));
      assert.ok(!mock.calls.some(c => ['sendInput', 'sendText', 'sendKeys'].includes(c.method)));

      mock.calls = [];
      const misrouted = await fetch(baseUrl + '/api/pane/pane-shell/prompt', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'which model?', expectedAgent: 'claude' }),
      });
      assert.equal(misrouted.status, 409);
      assert.ok(!mock.calls.some(c => ['promptAgent', 'sendInput', 'sendText', 'sendKeys'].includes(c.method)));

      // 3. Split mode requires targetPaneId
      const badSplitRes = await fetch(`${baseUrl}/api/session/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'split' }),
      });
      assert.equal(badSplitRes.status, 400);

      // 4. Split mode with shell does not call startAgent
      mock.calls = [];
      const splitRes = await fetch(`${baseUrl}/api/session/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'split',
          targetPaneId: 'pane-shell',
          direction: 'down',
          agentKind: 'shell',
        }),
      });
      assert.equal(splitRes.status, 200);
      assert.equal((mock.calls.find(c => c.method === 'splitPane')?.args[1] as PaneSplitOptions).focus, false);
      assert.deepEqual(await splitRes.json(), {
        ok: true,
        workspaceId: null,
        tabId: null,
        paneId: 'pane-new-split',
        agentStarted: false,
      });
      assert.ok(!mock.calls.some((c) => c.method === 'startAgent'));
    } finally {
      await app.close();
    }
  });
});

describe('multi-machine Herdr support (Local + remote SSH machines)', () => {
  const waitUntil = async (fn: () => boolean, timeoutMs = 3000) => {
    const start = Date.now();
    while (!fn()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Condition not met within ${timeoutMs}ms`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  function makeSamePaneIdMock(label: string, cwd: string, outputText: string): MockHerdrClient {
    const client = new MockHerdrClient();
    client.snapshot = {
      version: '0.10.0',
      protocol: 2,
      focused_workspace_id: 'w1',
      focused_tab_id: 'w1:t1',
      focused_pane_id: 'w1:p1',
      workspaces: [{ workspace_id: 'w1', label }],
      tabs: [{ tab_id: 'w1:t1', workspace_id: 'w1', label: `${label} Tab` }],
      panes: [
        {
          pane_id: 'w1:p1',
          workspace_id: 'w1',
          tab_id: 'w1:t1',
          title: `${label} Claude`,
          cwd,
          agent: 'claude',
          agent_status: 'idle',
        },
      ],
      agents: [{ pane_id: 'w1:p1', kind: 'claude', agent_status: 'idle' }],
    };
    client.paneContent = {
      'w1:p1': {
        ansi: `\x1b[36m${outputText}\x1b[0m`,
        clean: outputText,
      },
    };
    return client;
  }

  it('lists local + mocked remote machine via GET /api/machines and routes REST snapshot/prompt/folders strictly per machine', async () => {
    const localMock = makeSamePaneIdMock('LocalWork', 'Q:\\src\\local-proj', 'LOCAL_OUTPUT_V1');
    const gpuMock = makeSamePaneIdMock('GpuWork', '/home/ubuntu/my_vault', 'GPU_OUTPUT_V1');

    // Verify POSIX Claude project dir encoding too
    assert.equal(encodeClaudeProjectDir('/home/ubuntu/my_vault'), '-home-ubuntu-my-vault');
    const parsedRemote = parseClaudeJsonlContent(
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-remote-1',
        message: { id: 'm1', content: [{ type: 'text', text: 'Remote GPU reply' }] },
      }),
      'remote-sess-1',
      123456,
    );
    assert.equal(parsedRemote.transcript.lastPreview, 'Remote GPU reply');

    const machineManager = new MachineManager({
      localClient: localMock,
      discoverMachines: false,
      machines: [
        {
          id: 'gpu-id-1',
          label: 'gpu',
          target: 'gpu',
          session: 'default',
          client: gpuMock,
        },
      ],
    });

    const app = createTestAppServer({
      port: 0,
      herdrClient: localMock,
      machineManager,
      autoConnectHerdr: false,
    });
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. GET /api/machines returns local + gpu
      const machinesRes = await fetch(`${baseUrl}/api/machines`);
      assert.equal(machinesRes.status, 200);
      const machinesBody = (await machinesRes.json()) as {
        machines: Array<{ id: string; label: string; isLocal: boolean; connected: boolean }>;
      };
      assert.equal(machinesBody.machines.length, 2);
      assert.equal(machinesBody.machines[0].id, 'local');
      assert.equal(machinesBody.machines[0].isLocal, true);
      assert.equal(machinesBody.machines[1].id, 'gpu-id-1');
      assert.equal(machinesBody.machines[1].label, 'gpu');
      assert.equal(machinesBody.machines[1].isLocal, false);
      assert.equal(machinesBody.machines[1].connected, true);

      // 2. GET /api/snapshot?machine=gpu resolves by label and does NOT touch localMock
      localMock.calls = [];
      gpuMock.calls = [];
      const gpuSnapRes = await fetch(`${baseUrl}/api/snapshot?machine=gpu`);
      assert.equal(gpuSnapRes.status, 200);
      const gpuSnapBody = (await gpuSnapRes.json()) as {
        machineId: string;
        snapshot: HerdrSnapshot;
        previews: Record<string, string>;
      };
      assert.equal(gpuSnapBody.machineId, 'gpu-id-1');
      assert.equal(gpuSnapBody.snapshot.workspaces[0].label, 'GpuWork');
      assert.equal(gpuSnapBody.previews['w1:p1'], 'GPU_OUTPUT_V1');
      assert.equal(localMock.calls.length, 0);
      assert.ok(gpuMock.calls.some((c) => c.method === 'getSnapshot'));

      // 3. POST /api/pane/w1:p1/prompt?machine=gpu routes strictly to gpuMock without touching localMock
      localMock.calls = [];
      gpuMock.calls = [];
      const gpuPromptRes = await fetch(`${baseUrl}/api/pane/w1:p1/prompt?machine=gpu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'nvidia-smi' }),
      });
      assert.equal(gpuPromptRes.status, 200);
      assert.deepEqual(await gpuPromptRes.json(), { ok: true, method: 'agent.prompt' });
      assert.equal(localMock.calls.length, 0);
      assert.deepEqual(gpuMock.calls, [{ method: 'promptAgent', args: ['w1:p1', 'nvidia-smi'] }]);

      // 4. POST body.machine routing also routes strictly to gpuMock
      localMock.calls = [];
      gpuMock.calls = [];
      const gpuKeysRes = await fetch(`${baseUrl}/api/pane/w1:p1/keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ machine: 'gpu', keys: ['ctrl+c'] }),
      });
      assert.equal(gpuKeysRes.status, 200);
      assert.equal(localMock.calls.length, 0);
      assert.deepEqual(gpuMock.calls, [{ method: 'sendKeys', args: ['w1:p1', ['ctrl+c']] }]);

      // 5. GET /api/folders?machine=gpu uses POSIX basename cleanly
      const foldersRes = await fetch(`${baseUrl}/api/folders?machine=gpu`);
      assert.equal(foldersRes.status, 200);
      const foldersBody = (await foldersRes.json()) as {
        folders: Array<{ path: string; name: string; active: boolean }>;
      };
      assert.deepEqual(foldersBody.folders, [
        { path: '/home/ubuntu/my_vault', name: 'my_vault', active: true },
      ]);
    } finally {
      await app.close();
    }
  });

  it('switches /ws/herdr snapshots and pane polling cleanly between local and gpu with identical pane_id w1:p1', async () => {
    const localMock = makeSamePaneIdMock('LocalWork', 'Q:\\src\\local-proj', 'LOCAL_PANE_OUT');
    const gpuMock = makeSamePaneIdMock('GpuWork', '/home/ubuntu/my_vault', 'GPU_PANE_OUT');

    const app = createTestAppServer({
      port: 0,
      herdrClient: localMock,
      machines: [
        {
          id: 'gpu',
          label: 'gpu',
          target: 'gpu',
          session: 'default',
          client: gpuMock,
        },
      ],
      autoConnectHerdr: false,
      pollFastMs: 35,
      pollIdleMs: 70,
    });
    const { port } = await app.start();
    let ws: WebSocket | null = null;

    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
      const received: Array<Record<string, unknown>> = [];
      ws.on('message', (raw) => {
        received.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
      });

      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => resolve());
        ws!.once('error', reject);
      });

      // Wait for initial machines, snapshot (local), and status (local)
      await waitUntil(
        () =>
          received.some((m) => m.type === 'machines') &&
          received.some((m) => m.type === 'snapshot' && m.machineId === 'local') &&
          received.some((m) => m.type === 'status' && m.machineId === 'local'),
      );

      // Subscribe to w1:p1 on local
      ws.send(JSON.stringify({ type: 'subscribe_pane', paneId: 'w1:p1' }));
      await waitUntil(() =>
        received.some(
          (m) => m.type === 'pane_output' && m.machineId === 'local' && m.paneId === 'w1:p1',
        ),
      );
      const localOut = received.find(
        (m) => m.type === 'pane_output' && m.machineId === 'local' && m.paneId === 'w1:p1',
      )!;
      assert.equal(localOut.clean, 'LOCAL_PANE_OUT');

      // Switch to gpu
      received.length = 0;
      ws.send(JSON.stringify({ type: 'select_machine', machineId: 'gpu' }));

      await waitUntil(
        () =>
          received.some((m) => m.type === 'status' && m.machineId === 'gpu' && m.connecting === true) &&
          received.some((m) => m.type === 'snapshot' && m.machineId === 'gpu') &&
          received.some(
            (m) =>
              m.type === 'status' &&
              m.machineId === 'gpu' &&
              m.connecting === false &&
              m.herdrConnected === true,
          ),
      );

      const gpuSnap = received.find((m) => m.type === 'snapshot' && m.machineId === 'gpu')! as {
        snapshot: HerdrSnapshot;
        previews: Record<string, string>;
      };
      assert.equal(gpuSnap.snapshot.workspaces[0].label, 'GpuWork');
      assert.equal(gpuSnap.previews['w1:p1'], 'GPU_PANE_OUT');

      // Subscribe to the EXACT SAME pane_id 'w1:p1' on gpu -> must receive GPU_PANE_OUT and NOT local output
      ws.send(JSON.stringify({ type: 'subscribe_pane', paneId: 'w1:p1' }));
      await waitUntil(() =>
        received.some(
          (m) => m.type === 'pane_output' && m.machineId === 'gpu' && m.paneId === 'w1:p1',
        ),
      );
      const gpuOut = received.find(
        (m) => m.type === 'pane_output' && m.machineId === 'gpu' && m.paneId === 'w1:p1',
      )!;
      assert.equal(gpuOut.clean, 'GPU_PANE_OUT');

      // Mutating local pane while viewing gpu must NOT push local pane_output to this client
      localMock.paneContent['w1:p1'] = { ansi: 'LOCAL_MUTATED', clean: 'LOCAL_MUTATED' };
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(
        !received.some((m) => m.type === 'pane_output' && m.clean === 'LOCAL_MUTATED'),
        'Stale local pane_output leaked after switching to gpu',
      );

      // Mutating gpu pane pushes updated gpu pane_output
      gpuMock.paneContent['w1:p1'] = { ansi: 'GPU_MUTATED', clean: 'GPU_MUTATED' };
      await waitUntil(() =>
        received.some(
          (m) => m.type === 'pane_output' && m.machineId === 'gpu' && m.clean === 'GPU_MUTATED',
        ),
      );

      // Switching back to local restores local snapshot & pane polling cleanly
      received.length = 0;
      ws.send(JSON.stringify({ type: 'select_machine', machineId: 'local' }));
      await waitUntil(() => received.some((m) => m.type === 'snapshot' && m.machineId === 'local'));

      ws.send(JSON.stringify({ type: 'subscribe_pane', paneId: 'w1:p1' }));
      await waitUntil(() =>
        received.some(
          (m) => m.type === 'pane_output' && m.machineId === 'local' && m.clean === 'LOCAL_MUTATED',
        ),
      );

      // The reconnect handshake can deliver all frames in one socket read. Emit them
      // synchronously so the test does not depend on TCP packetization or compression.
      received.length = 0;
      const [peer] = app.wssHerdr.clients;
      for (const msg of [
        { type: 'select_machine', machineId: 'gpu' },
        { type: 'subscribe_pane', machineId: 'gpu', paneId: 'w1:p1' },
        { type: 'pane_keys', machineId: 'gpu', paneId: 'w1:p1', keys: ['enter'] },
      ]) {
        peer.emit('message', Buffer.from(JSON.stringify(msg)), false);
      }
      await waitUntil(() => [...localMock.calls, ...gpuMock.calls].some((c) => c.method === 'sendKeys'));
      assert.ok(!localMock.calls.some((c) => c.method === 'sendKeys'));
      assert.ok(gpuMock.calls.some((c) => c.method === 'sendKeys'));
      await waitUntil(() => received.some(
        (m) => m.type === 'pane_output' && m.machineId === 'gpu' && m.clean === 'GPU_MUTATED',
      ));
    } finally {
      ws?.close();
      await app.close();
    }
  });

  describe('/ws/herdr frame ordering across machine switches', () => {
    type Frame = Record<string, unknown>;
    // Parks one gpu ensureConnected call; `entered` counts calls that reached it.
    const makeGate = () => {
      let release!: () => void;
      let fail!: (err: Error) => void;
      const promise = new Promise<void>((resolve, reject) => {
        release = resolve;
        fail = reject;
      });
      promise.catch(() => {});
      return { promise, release, fail, entered: 0 };
    };
    type Gate = ReturnType<typeof makeGate>;
    const inputMethods = new Set(['sendKeys', 'sendText', 'promptAgent']);

    async function setup() {
      const localMock = makeSamePaneIdMock('LocalWork', path.join(os.tmpdir(), 'herdr-ws-local'), 'LOCAL_OUT');
      const gpuMock = makeSamePaneIdMock('GpuWork', '/srv/herdr-ws-gpu', 'GPU_OUT');
      const machineManager = new MachineManager({
        localClient: localMock,
        discoverMachines: false,
        machines: [{ id: 'gpu', label: 'gpu', target: 'gpu', session: 'default', client: gpuMock }],
      });
      const gpuGates: Gate[] = [];
      const realEnsure = machineManager.ensureConnected.bind(machineManager);
      machineManager.ensureConnected = async (machineId?: string) => {
        const gate = machineId === 'gpu' ? gpuGates.shift() : undefined;
        if (gate) {
          gate.entered += 1;
          await gate.promise;
        }
        return realEnsure(machineId);
      };
      const app = createTestAppServer({
        port: 0,
        herdrClient: localMock,
        machineManager,
        autoConnectHerdr: false,
        pollFastMs: 35,
        pollIdleMs: 70,
      });
      const { port } = await app.start();
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
      const received: Frame[] = [];
      ws.on('message', (raw) => received.push(JSON.parse(raw.toString('utf8')) as Frame));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      await waitUntil(() => received.some((m) => m.type === 'status' && m.machineId === 'local'));
      const [peer] = app.wssHerdr.clients;
      // Emit synchronously so all frames land in one tick, like a single socket read.
      const emit = (...frames: unknown[]) => {
        for (const f of frames) peer.emit('message', Buffer.from(JSON.stringify(f)), false);
      };
      const snapshots = (machineId: string) =>
        received.filter((m) => m.type === 'snapshot' && m.machineId === machineId).length;
      // Deterministic barrier: drain pending server microtasks, then round-trip a refresh on
      // the selected machine. Server writes are FIFO, so any earlier frame has arrived.
      const barrier = async (machineId: string) => {
        await new Promise((r) => setImmediate(r));
        const before = snapshots(machineId);
        emit({ type: 'refresh_snapshot', machineId });
        await waitUntil(() => snapshots(machineId) > before);
      };
      return {
        localMock,
        gpuMock,
        gpuGates,
        received,
        emit,
        barrier,
        snapshots,
        inputs: (mock: MockHerdrClient) => mock.calls.filter((c) => inputMethods.has(c.method)),
        errors: () => received.filter((m) => m.type === 'error'),
        hasOutput: (machineId: string) =>
          received.some((m) => m.type === 'pane_output' && m.machineId === machineId),
        close: async () => {
          ws.close();
          await app.close();
        },
      };
    }

    it('lets local→remote→local preempt a parked remote connect without misrouting input', async () => {
      const t = await setup();
      try {
        const gate = makeGate();
        t.gpuGates.push(gate);
        t.received.length = 0;
        t.emit(
          { type: 'select_machine', machineId: 'gpu' },
          { type: 'subscribe_pane', machineId: 'gpu', paneId: 'w1:p1' },
          { type: 'pane_keys', machineId: 'gpu', paneId: 'w1:p1', keys: ['enter'] },
        );
        await waitUntil(() => gate.entered === 1);
        t.emit(
          { type: 'select_machine', machineId: 'local' },
          { type: 'subscribe_pane', machineId: 'local', paneId: 'w1:p1' },
          { type: 'pane_keys', machineId: 'local', paneId: 'w1:p1', keys: ['x'] },
        );
        // Local completes while the gpu connect is still parked.
        await waitUntil(() => t.inputs(t.localMock).length === 1 && t.hasOutput('local'));
        gate.release();
        await waitUntil(() => t.errors().length === 1);
        await t.barrier('local');
        assert.deepEqual(t.inputs(t.localMock), [{ method: 'sendKeys', args: ['w1:p1', ['x']] }]);
        assert.deepEqual(t.inputs(t.gpuMock), []);
        assert.equal(t.snapshots('gpu'), 0);
        assert.equal(t.hasOutput('gpu'), false);
        assert.deepEqual(t.errors(), [
          { type: 'error', machineId: 'gpu', message: 'Input not sent: machine selection changed' },
        ]);
        // A superseded subscribe is not restored by a later select of that machine.
        t.emit({ type: 'select_machine', machineId: 'gpu' });
        await waitUntil(() => t.snapshots('gpu') === 1);
        await t.barrier('gpu');
        assert.equal(t.hasOutput('gpu'), false);
      } finally {
        await t.close();
      }
    });

    it('treats a snapshot error during select as failed, then restores the subscribe on a later refresh', async () => {
      const t = await setup();
      try {
        const failingSelect = [
          { type: 'select_machine', machineId: 'gpu' },
          { type: 'subscribe_pane', machineId: 'gpu', paneId: 'w1:p1' },
          { type: 'refresh_snapshot', machineId: 'gpu' },
          { type: 'pane_keys', machineId: 'gpu', paneId: 'w1:p1', keys: ['enter'] },
        ];
        // Switching to another machine discards the parked subscribe.
        t.gpuMock.failGetSnapshotWith = new Error('herdr server not running');
        t.emit(...failingSelect);
        await waitUntil(() => t.errors().length === 1);
        t.emit({ type: 'select_machine', machineId: 'local' });
        await waitUntil(() => t.snapshots('local') === 2);
        t.gpuMock.failGetSnapshotWith = null;
        t.emit({ type: 'select_machine', machineId: 'gpu' });
        await waitUntil(() => t.received.some((m) => m.type === 'snapshot' && m.machineId === 'gpu' && m.connected));
        await t.barrier('gpu');
        assert.equal(t.hasOutput('gpu'), false);

        // Same machine: a plain refresh (tab wake, no new select) restores it.
        t.gpuMock.failGetSnapshotWith = new Error('herdr server not running');
        t.received.length = 0;
        t.emit(...failingSelect);
        await waitUntil(() => t.errors().length === 1);
        assert.ok(t.received.some((m) => m.type === 'snapshot' && m.machineId === 'gpu' && m.connected === false));
        assert.equal(t.errors()[0].machineId, 'gpu');
        assert.match(String(t.errors()[0].message), /^Input not sent: .*not running/);
        t.gpuMock.failGetSnapshotWith = null;
        t.emit({ type: 'refresh_snapshot', machineId: 'gpu' });
        await waitUntil(() => t.hasOutput('gpu'));
        await t.barrier('gpu');
        assert.deepEqual(t.inputs(t.gpuMock), []);
        assert.deepEqual(t.inputs(t.localMock), []);
        assert.equal(t.errors().length, 1);
      } finally {
        await t.close();
      }
    });

    it('does not remember a subscribe for another machine that waited on a failed select', async () => {
      const t = await setup();
      try {
        const gate = makeGate();
        t.gpuGates.push(gate);
        t.emit(
          { type: 'select_machine', machineId: 'gpu' },
          { type: 'subscribe_pane', machineId: 'local', paneId: 'w1:p1' },
        );
        await waitUntil(() => gate.entered === 1);
        gate.fail(new Error('ssh: connect to host gpu timed out'));
        await waitUntil(() => t.errors().length === 1);
        t.emit({ type: 'select_machine', machineId: 'gpu' });
        await waitUntil(() => t.snapshots('gpu') === 1);
        await t.barrier('gpu');
        assert.equal(t.hasOutput('gpu'), false);
        assert.equal(t.hasOutput('local'), false);
      } finally {
        await t.close();
      }
    });

    it('drops refresh results and errors that complete after an A→B→A switch', async () => {
      const t = await setup();
      try {
        t.emit({ type: 'select_machine', machineId: 'gpu' });
        await waitUntil(() => t.snapshots('gpu') === 1);
        const failing = makeGate();
        const succeeding = makeGate();
        t.gpuGates.push(failing, succeeding);
        t.emit({ type: 'refresh_snapshot', machineId: 'gpu' }, { type: 'refresh_snapshot', machineId: 'gpu' });
        await waitUntil(() => failing.entered === 1 && succeeding.entered === 1);
        t.received.length = 0;
        t.emit({ type: 'select_machine', machineId: 'local' }, { type: 'select_machine', machineId: 'gpu' });
        await waitUntil(() => t.snapshots('gpu') === 1);
        failing.fail(new Error('ssh: gpu went away'));
        succeeding.release();
        await t.barrier('gpu');
        assert.equal(t.snapshots('gpu'), 2, 'stale refresh snapshot leaked');
        assert.deepEqual(t.errors(), []);
      } finally {
        await t.close();
      }
    });

    it('reports dependent input after a delayed connect rejection, then recovers on retry without replay', async () => {
      const t = await setup();
      try {
        const gate = makeGate();
        t.gpuGates.push(gate);
        t.received.length = 0;
        t.emit(
          { type: 'select_machine', machineId: 'gpu' },
          { type: 'subscribe_pane', machineId: 'gpu', paneId: 'w1:p1' },
          { type: 'pane_text', machineId: 'gpu', paneId: 'w1:p1', text: 'ls' },
          { type: 'pane_keys', machineId: 'gpu', paneId: 'w1:p1', keys: ['enter'] },
        );
        await waitUntil(() => gate.entered === 1);
        gate.fail(new Error('ssh: connect to host gpu timed out'));
        const notSent = () => t.errors().filter((m) => String(m.message).startsWith('Input not sent'));
        await waitUntil(() => notSent().length === 2);
        // Drain only: a refresh barrier would itself restore the parked subscribe.
        await new Promise((r) => setImmediate(r));
        assert.deepEqual(t.inputs(t.gpuMock), []);
        assert.deepEqual(t.inputs(t.localMock), []);
        assert.ok(t.received.some((m) => m.type === 'status' && m.machineId === 'gpu' && m.error));
        for (const err of t.errors()) assert.equal(err.machineId, 'gpu');
        for (const err of notSent()) assert.match(String(err.message), /timed out/);

        // The client may retry without re-sending subscribe; the failed one is restored.
        t.received.length = 0;
        t.emit(
          { type: 'select_machine', machineId: 'gpu' },
          { type: 'pane_text', machineId: 'gpu', paneId: 'w1:p1', text: 'pwd' },
          { type: 'pane_keys', machineId: 'gpu', paneId: 'w1:p1', keys: ['enter'] },
        );
        await waitUntil(() => t.inputs(t.gpuMock).length === 2 && t.hasOutput('gpu'));
        await t.barrier('gpu');
        assert.deepEqual(t.inputs(t.gpuMock), [
          { method: 'sendText', args: ['w1:p1', 'pwd'] },
          { method: 'sendKeys', args: ['w1:p1', ['enter']] },
        ]);
        assert.deepEqual(t.errors(), []);
      } finally {
        await t.close();
      }
    });

    it('keeps pane text ahead of Enter while the remote connect is slow', async () => {
      const t = await setup();
      try {
        t.emit({ type: 'select_machine', machineId: 'gpu' });
        await waitUntil(() => t.snapshots('gpu') === 1);
        const gate = makeGate();
        t.gpuGates.push(gate);
        t.emit(
          { type: 'pane_text', machineId: 'gpu', paneId: 'w1:p1', text: 'make test' },
          { type: 'pane_keys', machineId: 'gpu', paneId: 'w1:p1', keys: ['enter'] },
        );
        await waitUntil(() => gate.entered === 1);
        await new Promise((r) => setImmediate(r));
        assert.deepEqual(t.inputs(t.gpuMock), [], 'Enter overtook the parked text');
        gate.release();
        await waitUntil(() => t.inputs(t.gpuMock).length === 2);
        assert.deepEqual(t.inputs(t.gpuMock), [
          { method: 'sendText', args: ['w1:p1', 'make test'] },
          { method: 'sendKeys', args: ['w1:p1', ['enter']] },
        ]);
      } finally {
        await t.close();
      }
    });

    it('drops stale subscribe/refresh silently and suppresses a stale refresh failure after switching', async () => {
      const t = await setup();
      try {
        t.emit({ type: 'select_machine', machineId: 'gpu' });
        await waitUntil(() => t.snapshots('gpu') === 1);
        // No selection is pending: these frames explicitly target the machine just left.
        t.received.length = 0;
        t.emit(
          { type: 'subscribe_pane', machineId: 'local', paneId: 'w1:p1' },
          { type: 'refresh_snapshot', machineId: 'local' },
          { type: 'pane_keys', machineId: 'local', paneId: 'w1:p1', keys: ['q'] },
        );
        await t.barrier('gpu');
        const staleInput = { type: 'error', machineId: 'local', message: 'Input not sent: machine is not selected' };
        assert.deepEqual(t.errors(), [staleInput]);
        assert.equal(t.snapshots('local'), 0);
        assert.deepEqual(t.inputs(t.localMock), []);

        const gate = makeGate();
        t.gpuGates.push(gate);
        t.emit({ type: 'refresh_snapshot', machineId: 'gpu' });
        await waitUntil(() => gate.entered === 1);
        t.emit({ type: 'select_machine', machineId: 'local' });
        await waitUntil(() => t.snapshots('local') === 1);
        gate.fail(new Error('ssh: gpu went away'));
        await t.barrier('local');
        assert.deepEqual(t.errors(), [staleInput]);
      } finally {
        await t.close();
      }
    });

    it('never falls back to the previous machine after an unknown machine selection fails', async () => {
      const t = await setup();
      try {
        t.received.length = 0;
        t.emit(
          { type: 'select_machine', machineId: 'ghost' },
          { type: 'pane_text', machineId: 'ghost', paneId: 'w1:p1', text: 'dependent' },
        );
        await waitUntil(() => t.errors().length === 2);
        t.emit({ type: 'pane_text', paneId: 'w1:p1', text: 'untargeted' });
        await waitUntil(() => t.errors().length === 3);
        assert.deepEqual(t.inputs(t.localMock), []);
        for (const err of t.errors()) assert.equal(err.machineId, 'ghost');

        t.received.length = 0;
        t.emit(
          { type: 'select_machine', machineId: 'local' },
          { type: 'pane_text', machineId: 'local', paneId: 'w1:p1', text: 'ok' },
        );
        await waitUntil(() => t.inputs(t.localMock).length === 1);
        await t.barrier('local');
        assert.deepEqual(t.errors(), []);
      } finally {
        await t.close();
      }
    });

    it('rejects malformed frames without unhandled listener rejections', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      const t = await setup();
      try {
        t.received.length = 0;
        t.emit(null, 42, 'str', { type: 'client_presence', visible: true });
        t.emit({ type: 'pane_keys', machineId: 'local', paneId: 'w1:p1', keys: ['q'] });
        await waitUntil(() => t.inputs(t.localMock).length === 1);
        await t.barrier('local');
        assert.equal(t.errors().length, 3);
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await t.close();
      }
    });
  });

  it('connects HerdrClient over TCP when tcpHost/tcpPort are configured', async () => {
    const net = await import('node:net');
    const tcpServer = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          idx = buf.indexOf('\n');
          if (!line) continue;
          const req = JSON.parse(line) as { id: string; method: string };
          if (req.method === 'ping') {
            socket.write(JSON.stringify({ id: req.id, result: { version: '0.10.0', protocol: 2 } }) + '\n');
          }
        }
      });
    });

    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = tcpServer.address();
    const tcpPort = addr && typeof addr === 'object' ? addr.port : 0;

    try {
      const client = new HerdrClient({ tcpHost: '127.0.0.1', tcpPort });
      const res = await client.ping();
      assert.equal(res.ok, true);
      assert.equal(res.version, '0.10.0');
      assert.equal(res.protocol, 2);
      client.stopEventStream();
    } finally {
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    }
  });

  it('clears stale cached snapshot and surfaces error when remote machine disconnects at runtime', async () => {
    const localMock = makeSamePaneIdMock('LocalWork', 'Q:\\src\\local-proj', 'LOCAL_OUTPUT_V1');
    const gpuMock = makeSamePaneIdMock('GpuWork', '/home/ubuntu/workspace', 'GPU_OUTPUT_V1');

    const machineManager = new MachineManager({
      localClient: localMock,
      discoverMachines: false,
      machines: [
        {
          id: 'gpu',
          label: 'gpu',
          target: 'gpu',
          session: 'default',
          client: gpuMock,
        },
      ],
    });

    const app = createTestAppServer({
      port: 0,
      herdrClient: localMock,
      machineManager,
      autoConnectHerdr: false,
    });
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    let ws: WebSocket | null = null;

    try {
      // 1. Fetch initial snapshot for gpu while connected
      const initialMachinesRes = await fetch(`${baseUrl}/api/machines`);
      assert.equal(initialMachinesRes.status, 200);
      const initialMachinesBody = (await initialMachinesRes.json()) as {
        machines: Array<{ id: string; connected: boolean; error: string | null }>;
      };
      const initialGpu = initialMachinesBody.machines.find((m) => m.id === 'gpu');
      assert.ok(initialGpu);
      assert.equal(initialGpu.connected, true);
      assert.equal(initialGpu.error, null);

      const initialSnapRes = await fetch(`${baseUrl}/api/snapshot?machine=gpu`);
      assert.equal(initialSnapRes.status, 200);
      const initialSnapBody = (await initialSnapRes.json()) as {
        snapshot: HerdrSnapshot;
        previews: Record<string, string>;
      };
      assert.equal(initialSnapBody.snapshot.panes.length, 1);
      assert.equal(initialSnapBody.previews['w1:p1'], 'GPU_OUTPUT_V1');

      // Also attach a /ws/herdr client viewing gpu to verify live disconnect broadcast
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
      const received: Array<Record<string, unknown>> = [];
      ws.on('message', (raw) => {
        received.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
      });
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => resolve());
        ws!.once('error', reject);
      });

      ws.send(JSON.stringify({ type: 'select_machine', machineId: 'gpu' }));
      await waitUntil(() =>
        received.some(
          (m) => m.type === 'snapshot' && m.machineId === 'gpu' && m.connected === true && m.snapshot !== null,
        ),
      );

      // 2. Simulate runtime disconnect on gpu remote client
      received.length = 0;
      const disconnectErr = new Error('SSH tunnel dropped');
      gpuMock.connected = false;
      gpuMock.failGetSnapshotWith = disconnectErr;
      gpuMock.emit('disconnected', disconnectErr);

      // 3. WS client receives cleared snapshot (snapshot: null, connected: false) and error status
      await waitUntil(
        () =>
          received.some(
            (m) =>
              m.type === 'snapshot' &&
              m.machineId === 'gpu' &&
              m.snapshot === null &&
              m.connected === false,
          ) &&
          received.some(
            (m) =>
              m.type === 'status' &&
              m.machineId === 'gpu' &&
              m.herdrConnected === false &&
              m.error === 'SSH tunnel dropped',
          ),
      );

      // 4. GET /api/machines shows gpu disconnected with error populated (local stays connected)
      const afterMachinesRes = await fetch(`${baseUrl}/api/machines`);
      assert.equal(afterMachinesRes.status, 200);
      const afterMachinesBody = (await afterMachinesRes.json()) as {
        machines: Array<{ id: string; connected: boolean; error: string | null }>;
      };
      const localAfter = afterMachinesBody.machines.find((m) => m.id === 'local');
      const gpuAfter = afterMachinesBody.machines.find((m) => m.id === 'gpu');
      assert.equal(localAfter?.connected, true);
      assert.equal(gpuAfter?.connected, false);
      assert.equal(gpuAfter?.error, 'SSH tunnel dropped');

      // 5. GET /api/snapshot?machine=gpu does NOT return stale cached panes; surfaces error
      const failedSnapRes = await fetch(`${baseUrl}/api/snapshot?machine=gpu`);
      assert.ok(failedSnapRes.status >= 500);
      const failedSnapBody = (await failedSnapRes.json()) as {
        snapshot?: unknown;
        previews?: unknown;
        error?: string;
      };
      assert.equal(failedSnapBody.snapshot, undefined);
      assert.equal(failedSnapBody.previews, undefined);
      assert.equal(failedSnapBody.error, 'SSH tunnel dropped');

      // 6. WS refresh_snapshot also returns snapshot: null & connected: false (no stale panes)
      received.length = 0;
      ws.send(JSON.stringify({ type: 'refresh_snapshot' }));
      await waitUntil(() =>
        received.some(
          (m) =>
            m.type === 'snapshot' &&
            m.machineId === 'gpu' &&
            m.snapshot === null &&
            m.connected === false,
        ),
      );
    } finally {
      ws?.close();
      await app.close();
    }
  });
});

describe('Web Push (VAPID) notifications & user preferences', () => {
  const sampleSub: PushSubscriptionInput = {
    endpoint: 'https://web.push.apple.com/Qtest-endpoint-1',
    keys: {
      p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
  };

  const sampleSub2: PushSubscriptionInput = {
    endpoint: 'https://web.push.apple.com/Qtest-endpoint-2',
    keys: {
      p256dh: 'BOtTestKeySecondSubscription1234567890abcdefghijklmnopqrstuvwxyz',
      auth: 'secondAuthSecret987654',
    },
  };

  it('serves VAPID config, subscribes, sends test push, respects preferences on blocked/done transitions, prunes 410, and unsubscribes', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-push-test-'));
    const pushConfigPath = path.join(tmpDir, 'push.json');

    const sent: Array<{ sub: PushSubscriptionInput; payload: PushPayload }> = [];
    let failNextWithStatusCode: number | null = null;
    const failEndpoints = new Map<string, number>();

    const pushManager = new PushManager({
      configPath: pushConfigPath,
      sender: async (sub, rawPayload) => {
        const endpointStatus = failEndpoints.get(sub.endpoint);
        if (endpointStatus !== undefined) {
          throw Object.assign(new Error(`Push error ${endpointStatus}`), {
            statusCode: endpointStatus,
          });
        }
        if (failNextWithStatusCode !== null) {
          const code = failNextWithStatusCode;
          failNextWithStatusCode = null;
          throw Object.assign(new Error(`Push error ${code}`), { statusCode: code });
        }
        sent.push({ sub, payload: JSON.parse(rawPayload) as PushPayload });
      },
    });

    const mock = new MockHerdrClient();
    mock.snapshot = {
      version: '0.10.0',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 'tab-1',
      focused_pane_id: 'pane-1',
      workspaces: [{ workspace_id: 'ws-1', label: 'Main' }],
      tabs: [
        { tab_id: 'tab-1', workspace_id: 'ws-1', label: 'API Refactor' },
        { tab_id: 'tab-2', workspace_id: 'ws-1', label: 'Test Runner' },
      ],
      panes: [
        {
          pane_id: 'pane-1',
          workspace_id: 'ws-1',
          tab_id: 'tab-1',
          title: 'Claude Code',
          agent: 'claude',
          agent_status: 'working',
        },
        {
          pane_id: 'pane-2',
          workspace_id: 'ws-1',
          tab_id: 'tab-2',
          title: 'Codex',
          agent: 'codex',
          agent_status: 'working',
        },
      ],
      agents: [
        { pane_id: 'pane-1', kind: 'claude', agent_status: 'working' },
        { pane_id: 'pane-2', kind: 'codex', agent_status: 'working' },
      ],
    };
    mock.paneContent = {
      'pane-1': { ansi: 'Working on files...', clean: 'Working on files...' },
      'pane-2': { ansi: 'Running suite...', clean: 'Running suite...' },
    };

    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      pushManager,
      autoConnectHerdr: false,
      previewRefreshMs: 0,
    });

    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    const waitUntil = async (fn: () => boolean, timeoutMs = 2000) => {
      const start = Date.now();
      while (!fn()) {
        if (Date.now() - start > timeoutMs) {
          throw new Error(`Condition not met within ${timeoutMs}ms`);
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    try {
      // 1. GET /api/push/config returns VAPID public key and persists config file
      const cfgRes = await fetch(`${baseUrl}/api/push/config`);
      assert.equal(cfgRes.status, 200);
      const cfg = (await cfgRes.json()) as {
        supported: boolean;
        publicKey: string;
        subscriptionCount: number;
      };
      assert.equal(cfg.supported, true);
      assert.ok(typeof cfg.publicKey === 'string' && cfg.publicKey.length > 20);
      assert.equal(cfg.subscriptionCount, 0);
      assert.equal(fs.existsSync(pushConfigPath), true);

      // Reloading PushManager from the same configPath preserves VAPID key
      const reloaded = new PushManager({ configPath: pushConfigPath });
      assert.equal(reloaded.getPublicKey(), cfg.publicKey);

      // 2. POST /api/push/subscribe stores subscription with default preferences
      const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sampleSub }),
      });
      assert.equal(subRes.status, 200);
      assert.deepEqual(await subRes.json(), {
        ok: true,
        prefs: { enabled: true, notifyBlocked: true, notifyDone: true },
      });
      assert.equal(pushManager.hasActiveSubscribers(), true);

      // 3. POST /api/push/test triggers sender with test payload
      const testRes = await fetch(`${baseUrl}/api/push/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: sampleSub.endpoint }),
      });
      assert.equal(testRes.status, 200);
      assert.deepEqual(await testRes.json(), { ok: true });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].sub.endpoint, sampleSub.endpoint);
      assert.equal(sent[0].payload.title, 'Herdr Push Ready');
      assert.equal(sent[0].payload.status, 'test');
      assert.equal(sent[0].payload.tag, 'herdr-test');
      assert.equal(sent[0].payload.url, '/');

      // 4. First snapshot initializes pane statuses without firing spurious notifications
      sent.length = 0;
      const initSnapRes = await fetch(`${baseUrl}/api/snapshot`);
      assert.equal(initSnapRes.status, 200);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(sent.length, 0);

      // 5. Transition working -> blocked triggers push when notifyBlocked: true (via machine-event with 0 WebSockets!)
      mock.snapshot.panes[0].agent_status = 'blocked';
      mock.snapshot.agents[0].agent_status = 'blocked';
      mock.paneContent['pane-1'] = {
        ansi: 'Allow running npm test? [y/n]',
        clean: 'Allow running npm test? [y/n]',
      };
      mock.emit('event', { type: 'pane_updated' });

      await waitUntil(() => sent.length === 1);
      // Prefers Herdr tab.label ('API Refactor') over generic 'Claude Code'
      assert.equal(sent[0].payload.title, 'API Refactor needs your input');
      assert.equal(sent[0].payload.body, 'Allow running npm test? [y/n]');
      assert.equal(sent[0].payload.status, 'blocked');
      assert.equal(sent[0].payload.tag, 'herdr-local-pane-1-blocked');
      assert.equal(sent[0].payload.url, '/?machine=local&pane=pane-1');

      // 6. Disable notifyBlocked via POST /api/push/preferences -> working -> blocked does NOT trigger push
      sent.length = 0;
      const prefBlockedOff = await fetch(`${baseUrl}/api/push/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: sampleSub.endpoint,
          prefs: { notifyBlocked: false },
        }),
      });
      assert.equal(prefBlockedOff.status, 200);
      assert.deepEqual(await prefBlockedOff.json(), {
        ok: true,
        prefs: { enabled: true, notifyBlocked: false, notifyDone: true },
      });

      mock.snapshot.panes[1].agent_status = 'blocked';
      mock.snapshot.agents[1].agent_status = 'blocked';
      mock.paneContent['pane-2'] = { ansi: 'Approve?', clean: 'Approve?' };
      await fetch(`${baseUrl}/api/snapshot`);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(sent.length, 0);

      // 7. Transition blocked -> done triggers push when notifyDone: true
      mock.snapshot.panes[1].agent_status = 'done';
      mock.snapshot.agents[1].agent_status = 'done';
      mock.paneContent['pane-2'].clean = '› Ask anything\n 2 background terminals running · /ps to view';
      const pending = await (await fetch(`${baseUrl}/api/snapshot`)).json();
      assert.equal(pending.snapshot.panes[1].backgroundTasks, 2);
      assert.equal(sent.length, 0);
      mock.paneContent['pane-2'] = { ansi: 'All 42 tests passed', clean: 'All 42 tests passed' };
      await fetch(`${baseUrl}/api/snapshot`);
      await waitUntil(() => sent.length === 1);
      assert.equal(sent[0].payload.title, 'Test Runner finished');
      assert.equal(sent[0].payload.body, 'All 42 tests passed');
      assert.equal(sent[0].payload.status, 'done');
      assert.equal(sent[0].payload.url, '/?machine=local&pane=pane-2');

      // 8. Disable notifyDone -> working -> done does NOT trigger push
      sent.length = 0;
      const prefDoneOff = await fetch(`${baseUrl}/api/push/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: sampleSub.endpoint,
          prefs: { notifyDone: false },
        }),
      });
      assert.equal(prefDoneOff.status, 200);
      assert.equal(pushManager.hasActiveSubscribers(), false);

      mock.snapshot.panes[0].agent_status = 'working';
      mock.snapshot.agents[0].agent_status = 'working';
      await fetch(`${baseUrl}/api/snapshot`);
      mock.snapshot.panes[0].agent_status = 'done';
      mock.snapshot.agents[0].agent_status = 'done';
      await fetch(`${baseUrl}/api/snapshot`);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(sent.length, 0);

      // 9. Re-enable notifyBlocked & notifyDone, then disable master `enabled: false` -> skips push
      await fetch(`${baseUrl}/api/push/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: sampleSub.endpoint,
          prefs: { enabled: false, notifyBlocked: true, notifyDone: true },
        }),
      });
      assert.equal(pushManager.hasActiveSubscribers(), false);
      mock.snapshot.panes[1].agent_status = 'working';
      mock.snapshot.agents[1].agent_status = 'working';
      await fetch(`${baseUrl}/api/snapshot`);
      mock.snapshot.panes[1].agent_status = 'blocked';
      mock.snapshot.agents[1].agent_status = 'blocked';
      await fetch(`${baseUrl}/api/snapshot`);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(sent.length, 0);

      // 10. 410 Gone auto-prunes stale subscription on transition
      await fetch(`${baseUrl}/api/push/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: sampleSub.endpoint,
          prefs: { enabled: true, notifyBlocked: true, notifyDone: true },
        }),
      });
      await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sampleSub2 }),
      });
      assert.equal(pushManager.getSubscriptionCount(), 2);

      failEndpoints.set(sampleSub.endpoint, 410);
      const count = await pushManager.notifyAgentTransition({
        machineId: 'gpu',
        machineLabel: 'gpu',
        paneId: 'pane-gpu-1',
        title: 'Training',
        status: 'done',
        preview: 'Epoch 10 finished',
      });
      assert.equal(count, 1);
      assert.equal(pushManager.getSubscriptionCount(), 1);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].sub.endpoint, sampleSub2.endpoint);
      assert.equal(sent[0].payload.title, '[gpu] Training finished');
      assert.equal(sent[0].payload.url, '/?machine=gpu&pane=pane-gpu-1');

      // Pruned subscription returns 404 on POST /api/push/preferences
      const missingPrefRes = await fetch(`${baseUrl}/api/push/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: sampleSub.endpoint,
          prefs: { enabled: false },
        }),
      });
      assert.equal(missingPrefRes.status, 404);

      // 11. 410 Gone on POST /api/push/test auto-prunes and returns clear expired error
      failNextWithStatusCode = 410;
      const expiredTestRes = await fetch(`${baseUrl}/api/push/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: sampleSub2.endpoint }),
      });
      assert.equal(expiredTestRes.status, 400);
      const expiredErr = (await expiredTestRes.json()) as { error: string };
      assert.match(expiredErr.error, /Subscription expired/i);
      assert.equal(pushManager.getSubscriptionCount(), 0);

      // 12. POST /api/push/unsubscribe removes subscription cleanly
      failEndpoints.clear();
      await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sampleSub }),
      });
      assert.equal(pushManager.getSubscriptionCount(), 1);

      const unsubRes = await fetch(`${baseUrl}/api/push/unsubscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: sampleSub.endpoint }),
      });
      assert.equal(unsubRes.status, 200);
      assert.deepEqual(await unsubRes.json(), { ok: true });
      assert.equal(pushManager.getSubscriptionCount(), 0);
    } finally {
      await app.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('suppresses Web Push for foreground devices via client_presence while still notifying background devices and resumes when hidden or closed', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-push-presence-test-'));
    const pushConfigPath = path.join(tmpDir, 'push.json');
    const sent: Array<{ sub: PushSubscriptionInput; payload: PushPayload }> = [];

    const pushManager = new PushManager({
      configPath: pushConfigPath,
      sender: async (sub, rawPayload) => {
        sent.push({ sub, payload: JSON.parse(rawPayload) as PushPayload });
      },
    });

    const mock = new MockHerdrClient();
    mock.snapshot = {
      version: '0.10.0',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 'tab-1',
      focused_pane_id: 'pane-1',
      workspaces: [{ workspace_id: 'ws-1', label: 'Main' }],
      tabs: [
        { tab_id: 'tab-1', workspace_id: 'ws-1', label: 'Frontend' },
        { tab_id: 'tab-2', workspace_id: 'ws-1', label: 'Backend' },
      ],
      panes: [
        {
          pane_id: 'pane-1',
          workspace_id: 'ws-1',
          tab_id: 'tab-1',
          title: 'Claude Code',
          agent: 'claude',
          agent_status: 'working',
        },
        {
          pane_id: 'pane-2',
          workspace_id: 'ws-1',
          tab_id: 'tab-2',
          title: 'Codex',
          agent: 'codex',
          agent_status: 'working',
        },
      ],
      agents: [
        { pane_id: 'pane-1', kind: 'claude', agent_status: 'working' },
        { pane_id: 'pane-2', kind: 'codex', agent_status: 'working' },
      ],
    };
    mock.paneContent = {
      'pane-1': { ansi: 'Working...', clean: 'Working...' },
      'pane-2': { ansi: 'Building...', clean: 'Building...' },
    };

    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      pushManager,
      autoConnectHerdr: false,
      previewRefreshMs: 0,
    });

    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    let ws: WebSocket | null = null;

    const waitUntil = async (fn: () => boolean, timeoutMs = 2000) => {
      const start = Date.now();
      while (!fn()) {
        if (Date.now() - start > timeoutMs) {
          throw new Error(`Condition not met within ${timeoutMs}ms`);
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    try {
      // Subscribe both devices
      await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sampleSub }),
      });
      await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sampleSub2 }),
      });

      // Connect WS client and wait for initial snapshot (initializes pane statuses)
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
      const initialSnapPromise = waitForWsMessage(ws, (m) => m.type === 'snapshot');
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => resolve());
        ws!.once('error', reject);
      });
      await initialSnapPromise;

      // Mark sampleSub.endpoint as visible in foreground
      ws.send(
        JSON.stringify({
          type: 'client_presence',
          visible: true,
          pushEndpoint: sampleSub.endpoint,
        }),
      );

      // Test push must still work while the device is in the foreground
      const testRes = await fetch(`${baseUrl}/api/push/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: sampleSub.endpoint }),
      });
      assert.equal(testRes.status, 200);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].sub.endpoint, sampleSub.endpoint);
      assert.equal(sent[0].payload.status, 'test');

      // Transition pane-1 working -> blocked: skips foreground sampleSub, still notifies background sampleSub2
      sent.length = 0;
      mock.snapshot.panes[0].agent_status = 'blocked';
      mock.snapshot.agents[0].agent_status = 'blocked';
      mock.paneContent['pane-1'] = { ansi: 'Approve edit? [y/n]', clean: 'Approve edit? [y/n]' };

      const blockedSnapPromise = waitForWsMessage(ws, (m) => m.type === 'snapshot');
      ws.send(JSON.stringify({ type: 'refresh_snapshot', machineId: 'local' }));
      await blockedSnapPromise;

      await waitUntil(() => sent.length === 1);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(sent.length, 1);
      assert.equal(sent[0].sub.endpoint, sampleSub2.endpoint);
      assert.equal(sent[0].payload.status, 'blocked');
      assert.equal(sent[0].payload.title, 'Frontend needs your input');

      // Mark sampleSub.endpoint as hidden (backgrounded) -> next done transition delivers to sampleSub too
      sent.length = 0;
      ws.send(
        JSON.stringify({
          type: 'client_presence',
          visible: false,
          pushEndpoint: sampleSub.endpoint,
        }),
      );
      mock.snapshot.panes[0].agent_status = 'done';
      mock.snapshot.agents[0].agent_status = 'done';
      mock.paneContent['pane-1'] = { ansi: 'Frontend ready', clean: 'Frontend ready' };

      const doneSnapPromise = waitForWsMessage(ws, (m) => m.type === 'snapshot');
      ws.send(JSON.stringify({ type: 'refresh_snapshot', machineId: 'local' }));
      await doneSnapPromise;

      await waitUntil(() => sent.length === 2);
      const doneEndpoints = new Set(sent.map((item) => item.sub.endpoint));
      assert.equal(doneEndpoints.has(sampleSub.endpoint), true);
      assert.equal(doneEndpoints.has(sampleSub2.endpoint), true);
      assert.ok(sent.every((item) => item.payload.status === 'done'));

      // Mark foreground again, then close WS -> closing clears foreground presence so next transition delivers
      sent.length = 0;
      ws.send(
        JSON.stringify({
          type: 'client_presence',
          visible: true,
          pushEndpoint: sampleSub.endpoint,
        }),
      );
      const closedPromise = new Promise<void>((resolve) => ws!.once('close', () => resolve()));
      ws.close();
      await closedPromise;
      ws = null;

      mock.snapshot.panes[1].agent_status = 'done';
      mock.snapshot.agents[1].agent_status = 'done';
      mock.paneContent['pane-2'] = { ansi: 'Backend ready', clean: 'Backend ready' };
      await fetch(`${baseUrl}/api/snapshot`);

      await waitUntil(() => sent.length === 2);
      const afterCloseEndpoints = new Set(sent.map((item) => item.sub.endpoint));
      assert.equal(afterCloseEndpoints.has(sampleSub.endpoint), true);
      assert.equal(afterCloseEndpoints.has(sampleSub2.endpoint), true);
    } finally {
      ws?.close();
      await app.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('session archive, auto-restore on blocked, and rename APIs', () => {
  it('persists archive/unarchive, broadcasts archived_changed, auto-restores blocked panes, prunes closed panes, and renames tabs/panes', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-archive-test-'));
    const archiveConfigPath = path.join(tmpDir, 'archived.json');

    const mock = new MockHerdrClient();
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      archiveConfigPath,
      autoConnectHerdr: false,
    });

    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    let ws: WebSocket | null = null;

    try {
      // Connect WS client and wait for initial snapshot (includes archivedPaneIds)
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
      const initialSnapPromise = waitForWsMessage(ws, (m) => m.type === 'snapshot');
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => resolve());
        ws!.once('error', reject);
      });

      const initialSnap = await initialSnapPromise;
      assert.deepEqual(initialSnap.archivedPaneIds, []);

      // 1. Archive pane-shell -> persists to archived.json, broadcasts archived_changed, reflects in GET /api/archived & GET /api/snapshot
      const archivedChangedPromise = waitForWsMessage(
        ws,
        (m) => m.type === 'archived_changed' && Array.isArray(m.archivedPaneIds),
      );
      const archiveRes = await fetch(`${baseUrl}/api/panes/pane-shell/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      });
      assert.equal(archiveRes.status, 200);
      assert.deepEqual(await archiveRes.json(), {
        ok: true,
        machineId: 'local',
        archivedPaneIds: ['pane-shell'],
      });

      const archivedChangedMsg = await archivedChangedPromise;
      assert.equal(archivedChangedMsg.machineId, 'local');
      assert.deepEqual(archivedChangedMsg.archivedPaneIds, ['pane-shell']);
      assert.equal('opId' in archivedChangedMsg, false);

      // Verify persistence on disk and reload via ArchiveManager
      const rawDisk = JSON.parse(
        await fs.promises.readFile(archiveConfigPath, 'utf8'),
      ) as { archived: Record<string, string[]> };
      assert.deepEqual(rawDisk.archived.local, ['pane-shell']);
      const reloaded = new ArchiveManager({ configPath: archiveConfigPath });
      assert.deepEqual(reloaded.getArchived('local'), ['pane-shell']);

      // GET /api/archived returns archived list
      const getArchivedRes = await fetch(`${baseUrl}/api/archived`);
      assert.equal(getArchivedRes.status, 200);
      assert.deepEqual(await getArchivedRes.json(), {
        machineId: 'local',
        archivedPaneIds: ['pane-shell'],
      });

      // GET /api/snapshot includes archivedPaneIds
      const snapRes1 = await fetch(`${baseUrl}/api/snapshot`);
      assert.equal(snapRes1.status, 200);
      const snapBody1 = (await snapRes1.json()) as {
        archivedPaneIds: string[];
        autoRestoredPaneIds: string[];
      };
      assert.deepEqual(snapBody1.archivedPaneIds, ['pane-shell']);
      assert.deepEqual(snapBody1.autoRestoredPaneIds, []);

      // Unarchive pane-shell -> updates file & broadcasts archived_changed
      const unarchiveWsPromise = waitForWsMessage(
        ws,
        (m) => m.type === 'archived_changed' && (m.archivedPaneIds as string[]).length === 0,
      );
      const unarchiveRes = await fetch(`${baseUrl}/api/panes/pane-shell/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: false, opId: 'op-test-1' }),
      });
      assert.equal(unarchiveRes.status, 200);
      assert.deepEqual(await unarchiveRes.json(), {
        ok: true,
        machineId: 'local',
        archivedPaneIds: [],
      });
      const unarchiveWsMsg = await unarchiveWsPromise;
      assert.deepEqual(unarchiveWsMsg.archivedPaneIds, []);
      assert.equal(unarchiveWsMsg.opId, 'op-test-1');
      assert.equal(unarchiveWsMsg.paneId, 'pane-shell');

      // Reject non-boolean archived value with 400
      const badArchiveRes = await fetch(`${baseUrl}/api/panes/pane-shell/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: 'yes' }),
      });
      assert.equal(badArchiveRes.status, 400);

      // 2. Auto-restore when an archived pane transitions to agent_status: 'blocked' (via GET /api/snapshot)
      const archiveAgentRes = await fetch(`${baseUrl}/api/panes/pane-agent/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(archiveAgentRes.status, 200);
      assert.deepEqual((await archiveAgentRes.json()).archivedPaneIds, ['pane-agent']);

      mock.snapshot.panes[0].agent_status = 'blocked';
      mock.snapshot.agents[0].status = 'blocked';
      const blockedSnapRes = await fetch(`${baseUrl}/api/snapshot`);
      assert.equal(blockedSnapRes.status, 200);
      const blockedSnapBody = (await blockedSnapRes.json()) as {
        archivedPaneIds: string[];
        autoRestoredPaneIds: string[];
      };
      assert.deepEqual(blockedSnapBody.autoRestoredPaneIds, ['pane-agent']);
      assert.deepEqual(blockedSnapBody.archivedPaneIds, []);

      // 2b. Archiving an ALREADY-blocked pane keeps it archived (no bounce-back until a new transition)
      await fetch(`${baseUrl}/api/panes/pane-agent/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      });
      const stillBlockedSnapBody = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as {
        archivedPaneIds: string[];
        autoRestoredPaneIds: string[];
      };
      assert.deepEqual(stillBlockedSnapBody.archivedPaneIds, ['pane-agent']);
      assert.deepEqual(stillBlockedSnapBody.autoRestoredPaneIds, []);

      // 2c. A transient empty snapshot (e.g. during daemon reconnect) must NOT wipe archived panes
      const savedPanes = mock.snapshot.panes;
      mock.snapshot.panes = [];
      const emptySnapBody = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as {
        archivedPaneIds: string[];
        autoRestoredPaneIds: string[];
      };
      assert.deepEqual(emptySnapBody.archivedPaneIds, ['pane-agent']);
      assert.deepEqual(emptySnapBody.autoRestoredPaneIds, []);
      mock.snapshot.panes = savedPanes;

      // Also verify auto-restore via broadcastSnapshot when pane leaves blocked (idle) and enters blocked again
      mock.snapshot.panes[0].agent_status = 'idle';
      mock.snapshot.agents[0].status = 'idle';
      await fetch(`${baseUrl}/api/snapshot`);
      const wsAutoRestorePromise = waitForWsMessage(
        ws,
        (m) =>
          m.type === 'snapshot' &&
          Array.isArray(m.autoRestoredPaneIds) &&
          (m.autoRestoredPaneIds as string[]).includes('pane-agent'),
      );
      mock.snapshot.panes[0].agent_status = 'blocked';
      mock.snapshot.agents[0].status = 'blocked';
      mock.emit('event', { type: 'pane.updated' });
      const wsAutoRestoreMsg = await wsAutoRestorePromise;
      assert.deepEqual(wsAutoRestoreMsg.autoRestoredPaneIds, ['pane-agent']);
      assert.deepEqual(wsAutoRestoreMsg.archivedPaneIds, []);

      // 3. Closed panes missing from snapshot.panes are pruned from archivedPaneIds (not auto-restored)
      await fetch(`${baseUrl}/api/panes/pane-shell/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      });
      mock.snapshot.panes = mock.snapshot.panes.filter((p) => (p.pane_id ?? p.id) !== 'pane-shell');
      const prunedSnapRes = await fetch(`${baseUrl}/api/snapshot`);
      assert.equal(prunedSnapRes.status, 200);
      const prunedSnapBody = (await prunedSnapRes.json()) as {
        archivedPaneIds: string[];
        autoRestoredPaneIds: string[];
      };
      assert.deepEqual(prunedSnapBody.archivedPaneIds, []);
      assert.deepEqual(prunedSnapBody.autoRestoredPaneIds, []);

      // 4. POST /api/panes/pane-agent/rename calls renameTab with the pane's tab_id
      mock.calls = [];
      const renameRes = await fetch(`${baseUrl}/api/panes/pane-agent/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: '  Backend Auth  ' }),
      });
      assert.equal(renameRes.status, 200);
      assert.deepEqual(await renameRes.json(), { ok: true, label: 'Backend Auth' });
      assert.deepEqual(
        mock.calls.filter((c) => c.method === 'renameTab' || c.method === 'renamePane'),
        [{ method: 'renameTab', args: ['tab-1', 'Backend Auth'] }],
      );

      // Fallback to renamePane when renameTab fails
      mock.calls = [];
      mock.failRenameTabWith = new HerdrRpcError('method_not_found', 'tab.rename unsupported');
      const renameFallbackRes = await fetch(`${baseUrl}/api/panes/pane-agent/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Fallback Label' }),
      });
      mock.failRenameTabWith = null;
      assert.equal(renameFallbackRes.status, 200);
      assert.deepEqual(await renameFallbackRes.json(), { ok: true, label: 'Fallback Label' });
      assert.deepEqual(
        mock.calls.filter((c) => c.method === 'renameTab' || c.method === 'renamePane'),
        [
          { method: 'renameTab', args: ['tab-1', 'Fallback Label'] },
          { method: 'renamePane', args: ['pane-agent', 'Fallback Label'] },
        ],
      );

      // Reject empty / whitespace-only label with 400
      const emptyLabelRes = await fetch(`${baseUrl}/api/panes/pane-agent/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: '   ' }),
      });
      assert.equal(emptyLabelRes.status, 400);
    } finally {
      ws?.close();
      await app.close();
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('dynamic multi-agent discovery (GET /api/agents) and TranscriptAdapter registry', () => {
  it('returns manifests including unknown agents, accurate hasTranscriptAdapter flags, runningCount, and fallback', async () => {
    const mock = new MockHerdrClient();
    mock.agentManifests = [
      { agent: 'claude', source: 'builtin', active_version: '1.0' },
      { agent: 'codex', source: 'builtin' },
      { agent: 'copilot', source: 'builtin' },
      { agent: 'gemini', source: 'manifest' },
      { agent: 'nova-coder', source: 'manifest' },
    ];
    mock.snapshot.panes = [
      { pane_id: 'pane-1', workspace_id: 'ws-1', tab_id: 'tab-1', agent: 'claude', title: 'Claude' },
      { pane_id: 'pane-2', workspace_id: 'ws-1', tab_id: 'tab-1', agent: 'claude', title: 'Claude 2' },
      { pane_id: 'pane-3', workspace_id: 'ws-1', tab_id: 'tab-1', title: 'Codex' },
      { pane_id: 'pane-4', workspace_id: 'ws-1', tab_id: 'tab-1', agent: 'nova-coder', title: 'Nova' },
      { pane_id: 'pane-5', workspace_id: 'ws-1', tab_id: 'tab-1', title: 'Shell' },
    ];
    mock.snapshot.agents = [
      { id: 'ag-1', pane_id: 'pane-1', kind: 'claude', status: 'idle' },
      { id: 'ag-2', pane_id: 'pane-2', kind: 'claude', status: 'working' },
      { id: 'ag-3', pane_id: 'pane-3', kind: 'codex', status: 'blocked' },
      { id: 'ag-4', pane_id: 'pane-4', kind: 'nova-coder', status: 'idle' },
    ];

    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
    });
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const res = await fetch(`${baseUrl}/api/agents`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { machineId: string; agents: AgentDescriptor[] };
      assert.equal(body.machineId, 'local');

      const byId = new Map(body.agents.map((a) => [a.id, a]));
      assert.ok(byId.has('claude'));
      assert.ok(byId.has('codex'));
      assert.ok(byId.has('copilot'));
      assert.ok(byId.has('gemini'));
      assert.ok(byId.has('nova-coder'));

      assert.equal(byId.get('claude')?.hasTranscriptAdapter, true);
      assert.equal(byId.get('codex')?.hasTranscriptAdapter, true);
      assert.equal(byId.get('copilot')?.hasTranscriptAdapter, true);
      assert.equal(byId.get('gemini')?.hasTranscriptAdapter, true);
      assert.equal(byId.get('nova-coder')?.hasTranscriptAdapter, false);

      assert.equal(byId.get('claude')?.runningCount, 2);
      assert.equal(byId.get('codex')?.runningCount, 1);
      assert.equal(byId.get('copilot')?.runningCount, 0);
      assert.equal(byId.get('gemini')?.runningCount, 0);
      assert.equal(byId.get('nova-coder')?.runningCount, 1);
      assert.equal(byId.get('nova-coder')?.installed, true);
      assert.equal(byId.get('nova-coder')?.label, 'Nova Coder');
      assert.equal(byId.get('nova-coder')?.description, 'Herdr agent');
      assert.equal(byId.get('nova-coder')?.command, 'nova-coder');
      assert.equal(byId.get('nova-coder')?.source, 'manifest');

      // Fallback to built-in defaults if server.agent_manifests fails
      mock.failListAgentManifestsWith = new HerdrRpcError('method_not_found', 'unsupported');
      const fallbackRes = await fetch(`${baseUrl}/api/agents`);
      mock.failListAgentManifestsWith = null;
      assert.equal(fallbackRes.status, 200);
      const fallbackBody = (await fallbackRes.json()) as {
        machineId: string;
        agents: AgentDescriptor[];
      };
      const fallbackById = new Map(fallbackBody.agents.map((a) => [a.id, a]));
      assert.equal(fallbackById.get('claude')?.source, 'builtin');
      assert.equal(fallbackById.get('codex')?.source, 'builtin');
      assert.equal(fallbackById.get('copilot')?.source, 'builtin');
      // Still includes running agent merged from snapshot
      assert.equal(fallbackById.get('nova-coder')?.runningCount, 1);
    } finally {
      await app.close();
    }
  });

  it('accepts dynamic safe agent kinds in POST /api/session/create and rejects unsafe kinds with 400', async () => {
    const mock = new MockHerdrClient();
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
      agentStartDelayMs: 10,
    });
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Accepts 'gemini'
      mock.calls = [];
      const geminiRes = await fetch(`${baseUrl}/api/session/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'tab',
          workspaceId: 'ws-1',
          agentKind: 'gemini',
        }),
      });
      assert.equal(geminiRes.status, 200);
      const geminiBody = (await geminiRes.json()) as Record<string, unknown>;
      assert.equal(geminiBody.ok, true);
      assert.equal(geminiBody.agentStarted, true);
      const geminiStart = mock.calls.find((c) => c.method === 'startAgent');
      assert.ok(geminiStart);
      assert.equal((geminiStart.args[0] as AgentStartOptions).kind, 'gemini');

      // 2. Accepts 'opencode'
      mock.calls = [];
      const opencodeRes = await fetch(`${baseUrl}/api/session/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'tab',
          workspaceId: 'ws-1',
          agentKind: 'opencode',
          label: 'Manual title',
        }),
      });
      assert.equal(opencodeRes.status, 200);
      const namedTab = mock.calls.find((c) => c.method === 'createTab');
      assert.equal((namedTab?.args[0] as TabCreateOptions).label, 'Manual title');
      const opencodeStart = mock.calls.find((c) => c.method === 'startAgent');
      assert.ok(opencodeStart);
      assert.equal((opencodeStart.args[0] as AgentStartOptions).kind, 'opencode');

      // 3. Rejects unsafe agentKind with 400 and performs no RPC calls
      mock.calls = [];
      const unsafeRes = await fetch(`${baseUrl}/api/session/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'tab',
          workspaceId: 'ws-1',
          agentKind: 'claude; rm -rf /',
        }),
      });
      assert.equal(unsafeRes.status, 400);
      assert.equal(mock.calls.length, 0);
    } finally {
      await app.close();
    }
  });

  it('supports registering and unregistering custom TranscriptAdapters via readPaneTranscript', async () => {
    const adapterId = 'nova-coder-custom';
    assert.deepEqual(listTranscriptAdapterIds().slice(0, 3), ['claude', 'codex', 'copilot']);
    assert.equal(hasTranscriptAdapterFor('nova-coder'), false);

    registerTranscriptAdapter({
      id: adapterId,
      match: (agentName) => agentName === 'nova-coder',
      read: async (pane) => ({
        source: 'nova-coder',
        sessionId: pane.agent_session?.value ?? 'nova-sess-1',
        messages: [
          { id: 'u-1', role: 'user', text: 'Hello Nova' },
          { id: 'a-1', role: 'assistant', text: 'Ready to code!' },
        ],
        lastPreview: 'Ready to code!',
        updatedAt: 1700000000000,
      }),
    });

    try {
      assert.equal(hasTranscriptAdapterFor('nova-coder'), true);
      assert.ok(listTranscriptAdapterIds().includes(adapterId));

      const transcript = await readPaneTranscript({
        pane_id: 'pane-nova',
        agent: 'nova-coder',
        agent_session: { agent: 'nova-coder', kind: 'id', value: 'nova-42' },
      });
      assert.ok(transcript);
      assert.equal(transcript.source, 'nova-coder');
      assert.equal(transcript.sessionId, 'nova-42');
      assert.equal(transcript.messages.length, 2);
      assert.equal(transcript.lastPreview, 'Ready to code!');
    } finally {
      const removed = unregisterTranscriptAdapter(adapterId);
      assert.equal(removed, true);
    }

    assert.equal(hasTranscriptAdapterFor('nova-coder'), false);
    assert.equal(unregisterTranscriptAdapter(adapterId), false);
    const afterUnregister = await readPaneTranscript({
      pane_id: 'pane-nova',
      agent: 'nova-coder',
    });
    assert.equal(afterUnregister, null);
  });

  it('parses Gemini CLI session JSON and reads via built-in gemini TranscriptAdapter with fresh-screen guard', async () => {
    clearTranscriptCaches();
    assert.equal(hasTranscriptAdapterFor('gemini'), true);
    assert.ok(listTranscriptAdapterIds().includes('gemini'));

    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-gemini-test-'));
    try {
      const geminiDir = path.join(tmpRoot, '.gemini');
      const repoCwd = path.join(tmpRoot, 'repos', 'demo');
      const chatsDir = path.join(geminiDir, 'tmp', 'demo-slug', 'chats');
      await fs.promises.mkdir(chatsDir, { recursive: true });
      await fs.promises.mkdir(repoCwd, { recursive: true });

      await fs.promises.writeFile(
        path.join(geminiDir, 'projects.json'),
        JSON.stringify({ projects: { [repoCwd]: 'demo-slug' } }),
        'utf8',
      );

      const sessionJson = JSON.stringify({
        sessionId: 'gem-sess-1',
        lastUpdated: '2026-12-14T10:00:05Z',
        messages: [
          {
            id: 'gu-1',
            timestamp: '2026-12-14T10:00:00Z',
            type: 'user',
            content: [{ text: 'Explain the server layout' }],
          },
          {
            id: 'ga-1',
            timestamp: '2026-12-14T10:00:04Z',
            type: 'gemini',
            model: 'gemini-3.1-pro-preview',
            thoughts: [
              { subject: 'Inspect files', description: 'Check server entry points first.' },
            ],
            toolCalls: [
              {
                id: 'gtc-1',
                name: 'read_file',
                args: { path: 'src/server.ts' },
                result: [{ functionResponse: { response: { output: 'export function createAppServer()' } } }],
                status: 'success',
              },
            ],
            content: 'The server lives in **src/server.ts**.',
          },
        ],
      });

      const directParsed = parseGeminiSessionJson(sessionJson, 'fallback-id', 1700000000000);
      assert.ok(directParsed);
      assert.equal(directParsed.source, 'gemini');
      assert.equal(directParsed.sessionId, 'gem-sess-1');
      assert.equal(directParsed.messages.length, 2);
      assert.equal(directParsed.messages[0].role, 'user');
      assert.equal(directParsed.messages[0].text, 'Explain the server layout');
      assert.equal(directParsed.messages[1].role, 'assistant');
      assert.equal(directParsed.messages[1].model, 'gemini-3.1-pro-preview');
      assert.equal(
        directParsed.messages[1].thinking,
        'Inspect files: Check server entry points first.',
      );
      assert.equal(directParsed.messages[1].tools?.length, 1);
      assert.equal(directParsed.messages[1].tools?.[0].name, 'read_file');
      assert.equal(directParsed.messages[1].tools?.[0].status, 'done');
      assert.match(directParsed.messages[1].tools?.[0].output ?? '', /createAppServer/);
      assert.equal(directParsed.lastPreview, 'The server lives in src/server.ts.');
      assert.equal(directParsed.updatedAt, Date.parse('2026-12-14T10:00:04Z'));

      await fs.promises.writeFile(
        path.join(chatsDir, 'session-2026-12-14-gem-sess-1.json'),
        sessionJson,
        'utf8',
      );

      const freshGeminiScreen = [
        `(base) PS ${repoCwd}> & gemini`,
        '▝▜▄ Gemini CLI v0.35.2',
        'Authenticated with Google',
        'Tips for getting started:',
        '1. Ask coding questions, edit code, or run commands.',
        '2. Be specific for the best results.',
        '3. Create GEMINI.md files to customize your interactions with Gemini.',
        '4. /help for more information.',
        'Gemini CLI update available!',
        '> Type your message or @path/to/file',
        'workspace (/directory)   no sandbox   gemini-3.1-pro-preview',
      ].join('\n');

      assert.equal(isFreshGeminiScreen(freshGeminiScreen), true);

      // Recognize Gemini pane via terminal_title_stripped even when pane.agent is missing
      const geminiPaneWithoutAgent = {
        pane_id: 'w7:p9',
        cwd: repoCwd,
        terminal_title_stripped: '◇  Ready (demo)',
      };

      // Fresh startup screen MUST skip stale previous chat!
      const freshResult = await readPaneTranscript(geminiPaneWithoutAgent, {
        geminiDir,
        visibleText: freshGeminiScreen,
      });
      assert.equal(freshResult, null);

      // Active conversation screen loads structured Gemini transcript!
      const activeGeminiScreen = [
        '> Explain the server layout',
        '✦ The server lives in src/server.ts.',
        '> Type your message or @path/to/file',
      ].join('\n');
      assert.equal(isFreshGeminiScreen(activeGeminiScreen), false);

      const activeResult = await readPaneTranscript(geminiPaneWithoutAgent, {
        geminiDir,
        visibleText: activeGeminiScreen,
      });
      assert.ok(activeResult);
      assert.equal(activeResult.source, 'gemini');
      assert.equal(activeResult.sessionId, 'gem-sess-1');
      assert.equal(activeResult.messages.length, 2);
      assert.equal(activeResult.lastPreview, 'The server lives in src/server.ts.');
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('parses Pi JSONL (with branching, thinking, tools) via built-in pi TranscriptAdapter and guards fresh startup screen', async () => {
    clearTranscriptCaches();
    assert.equal(hasTranscriptAdapterFor('pi'), true);
    assert.ok(listTranscriptAdapterIds().includes('pi'));
    assert.equal(encodePiSessionDir('C:\\Users\\Alice\\repo'), '--C--Users-Alice-repo--');
    assert.equal(encodePiSessionDir('/home/alice/repo/'), '--home-alice-repo--');

    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-pi-test-'));
    try {
      const piSessionsDir = path.join(tmpRoot, 'sessions');
      const repoCwd = path.join(tmpRoot, 'demo-repo');
      const cwdSessionDir = path.join(piSessionsDir, encodePiSessionDir(repoCwd));
      await fs.promises.mkdir(cwdSessionDir, { recursive: true });
      await fs.promises.mkdir(repoCwd, { recursive: true });

      const jsonlLines = [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'pi-sess-42',
          timestamp: '2026-12-15T01:00:00Z',
          cwd: repoCwd,
        }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-15T01:00:01Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Check package.json' }], timestamp: 1797296401000 },
        }),
        // Abandoned sibling branch entry (should be excluded when following leaf m4 -> m3 -> m2 -> m1)
        JSON.stringify({
          type: 'message',
          id: 'm-abandoned',
          parentId: 'm1',
          timestamp: '2026-12-15T01:00:02Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Abandoned draft' }], model: 'gpt-5', timestamp: 1797296402000 },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm2',
          parentId: 'm1',
          timestamp: '2026-12-15T01:00:03Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [
              { type: 'thinking', thinking: 'Reading package.json to inspect scripts.' },
              { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'package.json' } },
            ],
            timestamp: 1797296403000,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm3',
          parentId: 'm2',
          timestamp: '2026-12-15T01:00:04Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc-1',
            toolName: 'read',
            content: [{ type: 'text', text: '{"name":"demo-repo"}' }],
            isError: false,
            timestamp: 1797296404000,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm4',
          parentId: 'm3',
          timestamp: '2026-12-15T01:00:06Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'The package name is **demo-repo**.' }],
            timestamp: 1797296406000,
          },
        }),
      ].join('\n');

      const direct = parsePiJsonlContent(jsonlLines, 'fallback', 1700000000000);
      assert.ok(direct);
      assert.equal(direct.source, 'pi');
      assert.equal(direct.sessionId, 'pi-sess-42');
      assert.equal(direct.messages.length, 3);
      assert.equal(direct.messages[0].text, 'Check package.json');
      assert.equal(direct.messages[1].thinking, 'Reading package.json to inspect scripts.');
      assert.equal(direct.messages[1].tools?.[0].status, 'done');
      assert.match(direct.messages[1].tools?.[0].output ?? '', /demo-repo/);
      assert.equal(direct.messages[2].text, 'The package name is **demo-repo**.');
      assert.equal(direct.updatedAt, Date.parse('2026-12-15T01:00:06Z'));

      await fs.promises.writeFile(
        path.join(cwdSessionDir, '2026-12-15T01-00-00Z_pi-sess-42.jsonl'),
        jsonlLines,
        'utf8',
      );

      const freshPiScreen = [
        `(base) PS ${repoCwd}> & pi`,
        ' pi v0.73.1',
        ' escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more',
        ' Press ctrl+o to show full startup help and loaded resources.',
        ' Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.',
        '[Context]',
        '  AGENTS.md',
        '[Skills]',
        '  arxiv, wiki',
        '',
        ' Update Available',
        ' New version 1.10.0 is available. Run pi update',
        '~',
        '0.0%/0 (auto)                                  unknown',
      ].join('\n');
      assert.equal(isFreshPiScreen(freshPiScreen), true);

      // Pane recognized purely from Greek pi title "π - demo-repo" even when pane.agent is undefined
      const piPaneWithoutAgent = {
        pane_id: 'w8:p1',
        cwd: repoCwd,
        terminal_title_stripped: 'π - demo-repo',
      };

      const freshResult = await readPaneTranscript(piPaneWithoutAgent, {
        piSessionsDir,
        visibleText: freshPiScreen,
      });
      assert.equal(freshResult, null);

      const activeResult = await readPaneTranscript(piPaneWithoutAgent, {
        piSessionsDir,
        visibleText: 'Check package.json\nThe package name is demo-repo.',
      });
      assert.ok(activeResult);
      assert.equal(activeResult.source, 'pi');
      assert.equal(activeResult.sessionId, 'pi-sess-42');
      assert.equal(activeResult.lastPreview, 'The package name is demo-repo.');
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('parses OpenCode SQLite messages/parts via built-in opencode TranscriptAdapter with fresh-screen guard', async () => {
    clearTranscriptCaches();
    assert.equal(hasTranscriptAdapterFor('opencode'), true);
    assert.ok(listTranscriptAdapterIds().includes('opencode'));

    const freshOpenCodeScreen = [
      '█▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█',
      '█  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀',
      '▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀',
      '┃  Ask anything… "Fix a TODO in the codebase"',
      '┃  Build · Big Pickle OpenCode',
      '╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
      'tab agents  ctrl+p commands',
      '● Tip Run /connect to add an AI provider and start coding',
      '~   1.19.6',
    ].join('\n');
    assert.equal(isFreshOpenCodeScreen(freshOpenCodeScreen), true);
    assert.equal(isFreshOpenCodeScreen('User: Fix login bug\nAssistant: Updated auth.ts'), false);

    const parsed = parseOpenCodeSessionRows(
      'ses_oc_1',
      [
        {
          id: 'msg_1',
          time_created: 1797297000000,
          time_updated: 1797297000000,
          data: JSON.stringify({ role: 'user' }),
        },
        {
          id: 'msg_2',
          time_created: 1797297001000,
          time_updated: 1797297005000,
          data: JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4-5', time: { created: 1797297001000, completed: 1797297005000 } }),
        },
      ],
      [
        {
          id: 'prt_1',
          message_id: 'msg_1',
          time_created: 1797297000000,
          time_updated: 1797297000000,
          data: JSON.stringify({ type: 'text', text: 'Summarize server.ts' }),
        },
        {
          id: 'prt_2',
          message_id: 'msg_2',
          time_created: 1797297002000,
          time_updated: 1797297002000,
          data: JSON.stringify({ type: 'reasoning', text: 'Inspecting server entry point.' }),
        },
        {
          id: 'prt_3',
          message_id: 'msg_2',
          time_created: 1797297003000,
          time_updated: 1797297004000,
          data: JSON.stringify({
            type: 'tool',
            callID: 'call_1',
            tool: 'read',
            state: {
              status: 'completed',
              title: 'Read server.ts',
              input: { filePath: 'server/src/server.ts' },
              output: 'export function createAppServer()',
            },
          }),
        },
        {
          id: 'prt_4',
          message_id: 'msg_2',
          time_created: 1797297005000,
          time_updated: 1797297005000,
          data: JSON.stringify({ type: 'text', text: 'It exposes **createAppServer()**.' }),
        },
      ],
      1797297005000,
    );
    assert.ok(parsed);
    assert.equal(parsed.source, 'opencode');
    assert.equal(parsed.sessionId, 'ses_oc_1');
    assert.equal(parsed.messages.length, 2);
    assert.equal(parsed.messages[1].model, 'claude-sonnet-4-5');
    assert.equal(parsed.messages[1].thinking, 'Inspecting server entry point.');
    assert.equal(parsed.messages[1].tools?.[0].summary, 'Read server.ts');
    assert.equal(parsed.messages[1].tools?.[0].status, 'done');
    assert.equal(parsed.lastPreview, 'It exposes createAppServer().');
    assert.equal(parsed.updatedAt, 1797297005000);

    // End-to-end SQLite read when node:sqlite is available (Node 22.5+)
    let sqliteMod: { DatabaseSync?: new (p: string) => { exec(s: string): void; close(): void } } | null = null;
    try {
      sqliteMod = (await import('node:sqlite')) as unknown as {
        DatabaseSync?: new (p: string) => { exec(s: string): void; close(): void };
      };
    } catch {
      sqliteMod = null;
    }

    if (sqliteMod?.DatabaseSync) {
      const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-opencode-db-'));
      try {
        const dbPath = path.join(tmpRoot, 'opencode.db');
        const repoCwd = path.join(tmpRoot, 'project');
        await fs.promises.mkdir(repoCwd, { recursive: true });

        const now = Date.now();
        const db = new sqliteMod.DatabaseSync(dbPath);
        db.exec(`
          CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER);
          CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
          CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
        `);
        const esc = (s: string) => s.replace(/'/g, "''");
        db.exec(`
          INSERT INTO session (id, directory, time_updated, time_archived) VALUES ('ses_live_1', '${esc(repoCwd)}', ${now}, NULL);
          INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('m_u1', 'ses_live_1', ${now - 2000}, ${now - 2000}, '{"role":"user"}');
          INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('m_a1', 'ses_live_1', ${now - 1000}, ${now}, '{"role":"assistant","modelID":"gpt-5"}');
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p_u1', 'm_u1', 'ses_live_1', ${now - 2000}, ${now - 2000}, '{"type":"text","text":"Hello OpenCode"}');
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p_a1', 'm_a1', 'ses_live_1', ${now - 1000}, ${now}, '{"type":"text","text":"Ready to help!"}');
        `);
        db.close();

        const ocPane = { pane_id: 'w8:p2', agent: 'opencode', cwd: repoCwd };
        const skippedFresh = await readPaneTranscript(ocPane, {
          opencodeDbPath: dbPath,
          visibleText: freshOpenCodeScreen,
        });
        assert.equal(skippedFresh, null);

        const loaded = await readPaneTranscript(ocPane, {
          opencodeDbPath: dbPath,
          visibleText: 'Hello OpenCode\nReady to help!',
        });
        assert.ok(loaded);
        assert.equal(loaded.source, 'opencode');
        assert.equal(loaded.sessionId, 'ses_live_1');
        assert.equal(loaded.messages.length, 2);
        assert.equal(loaded.lastPreview, 'Ready to help!');
      } finally {
        clearTranscriptCaches();
        await fs.promises.rm(tmpRoot, { recursive: true, force: true });
      }
    }
  });

  it('falls back to pane.send_input when agent.prompt fails with agent_not_ready (e.g. launching Pi)', async () => {
    const mock = new MockHerdrClient();
    const sentInputs: Array<{ paneId: string; text?: string; keys?: string[] }> = [];
    mock.sendInput = async (paneId, opts) => {
      sentInputs.push({ paneId, ...opts });
    };
    mock.failAgentPromptWith = new HerdrRpcError(
      'agent_not_ready',
      'agent w8:p1 is not an active named agent',
    );
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
    });
    const { port } = await app.start();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/pane/w8%3Ap1/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '/hotkeys', useAgentPrompt: true }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; method: string };
      assert.equal(body.ok, true);
      assert.equal(body.method, 'pane.send_text');
      assert.equal(sentInputs.length, 1);
      assert.deepEqual(sentInputs[0], {
        paneId: 'w8:p1',
        text: '/hotkeys',
        keys: ['enter'],
      });
    } finally {
      await app.close();
    }
  });

  it('surfaces API/session/turn errors with isError=true across all 6 built-in agents', () => {
    // 1. Pi: assistant with empty content[] + stopReason='error' + errorMessage
    const piChat = parsePiJsonlContent(
      [
        JSON.stringify({ type: 'session', version: 3, id: 'pi-err-1', timestamp: '2026-12-15T06:29:15Z', cwd: '/repo' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-15T06:29:26Z',
          message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm2',
          parentId: 'm1',
          timestamp: '2026-12-15T06:29:27Z',
          message: {
            role: 'assistant',
            content: [],
            model: 'gpt-5.4',
            stopReason: 'error',
            errorMessage: '400 The requested model "gpt-5.4" has been deprecated and is no longer available.',
          },
        }),
      ].join('\n'),
      'pi-err-1',
      1797316167000,
    );
    assert.ok(piChat);
    assert.equal(piChat.messages.length, 2);
    assert.equal(piChat.messages[1].isError, true);
    assert.match(piChat.messages[1].text, /400 The requested model "gpt-5\.4" has been deprecated/);
    assert.match(piChat.lastPreview, /^Error: 400 The requested model/);

    // 2. OpenCode: assistant with empty parts + meta.error (APIError)
    const ocChat = parseOpenCodeSessionRows(
      'oc-err-1',
      [
        { id: 'm1', time_created: 1000, time_updated: 1000, data: JSON.stringify({ role: 'user' }) },
        {
          id: 'm2',
          time_created: 2000,
          time_updated: 2000,
          data: JSON.stringify({
            role: 'assistant',
            modelID: 'gpt-5.4',
            error: { name: 'APIError', data: { statusCode: 401, message: 'Invalid API key' } },
          }),
        },
      ],
      [
        { id: 'p1', message_id: 'm1', time_created: 1000, time_updated: 1000, data: JSON.stringify({ type: 'text', text: 'hello' }) },
      ],
      2000,
    );
    assert.ok(ocChat);
    assert.equal(ocChat.messages.length, 2);
    assert.equal(ocChat.messages[1].isError, true);
    assert.match(ocChat.messages[1].text, /401 Invalid API key/);

    // 3. Claude: isApiErrorMessage + system/api_error
    const { transcript: claudeChat } = parseClaudeJsonlContent(
      [
        JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-15T06:00:00Z', message: { content: 'ping' } }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          isApiErrorMessage: true,
          timestamp: '2026-12-15T06:00:01Z',
          message: { id: 'msg-err', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'API Error: 429 rate_limit_error' }] },
        }),
        JSON.stringify({
          type: 'system',
          subtype: 'api_error',
          uuid: 's1',
          timestamp: '2026-12-15T06:00:02Z',
          error: { message: 'Overloaded (529)' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'cmd-1',
          timestamp: '2026-12-15T06:00:03Z',
          message: { content: '<command-name>/model</command-name>\n<command-message>model</command-message>' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'cmd-2',
          timestamp: '2026-12-15T06:00:04Z',
          message: {
            content:
              '<local-command-stdout>Set model to `Claude Opus 5.5`\x1b[2m\x1b[22m\n\x1b[2m     ANTHROPIC_MODEL is set to \x1b[22m`Sonnet`</local-command-stdout>',
          },
        }),
      ].join('\n'),
      'cl-err-1',
      1797314404000,
    );
    assert.equal(claudeChat.messages.length, 4);
    assert.equal(claudeChat.messages[1].isError, true);
    assert.equal(claudeChat.messages[2].isError, true);
    assert.match(claudeChat.messages[2].text, /Overloaded \(529\)/);
    assert.equal(claudeChat.messages[3].role, 'assistant');
    assert.equal(
      claudeChat.messages[3].text,
      'Set model to `Claude Opus 5.5`\nANTHROPIC_MODEL is set to `Sonnet`',
    );

    // 4. Codex: event_msg error & stream_error
    const codexChat = parseCodexJsonlContent(
      [
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-15T06:00:00Z',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix build' }] },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-15T06:00:02Z',
          payload: { type: 'error', message: '400 Model deprecated' },
        }),
      ].join('\n'),
      'cx-err-1',
      1797314402000,
    );
    assert.equal(codexChat.messages.length, 2);
    assert.equal(codexChat.messages[1].isError, true);
    assert.match(codexChat.messages[1].text, /400 Model deprecated/);

    // 5. Copilot: session.error event
    const copilotChat = parseCopilotEventsJsonl(
      [
        JSON.stringify({ type: 'user.message', id: 'u1', timestamp: '2026-12-15T06:00:00Z', data: { content: 'run tests' } }),
        JSON.stringify({
          type: 'session.error',
          id: 'e1',
          timestamp: '2026-12-15T06:00:03Z',
          data: { message: 'Quota exceeded for selected model' },
        }),
      ].join('\n'),
      'cp-err-1',
      1797314403000,
    );
    assert.equal(copilotChat.messages.length, 2);
    assert.equal(copilotChat.messages[1].isError, true);
    assert.match(copilotChat.messages[1].text, /Quota exceeded/);

    // 6. Gemini: type='error' message in session JSON
    const geminiChat = parseGeminiSessionJson(
      JSON.stringify({
        sessionId: 'gem-err-1',
        messages: [
          { id: 'u1', type: 'user', timestamp: '2026-12-15T06:00:00Z', content: 'hello' },
          { id: 'e1', type: 'error', timestamp: '2026-12-15T06:00:02Z', content: '403 Permission denied on API key' },
        ],
      }),
      'gem-err-1',
      1797314402000,
    );
    assert.ok(geminiChat);
    assert.equal(geminiChat.messages.length, 2);
    assert.equal(geminiChat.messages[1].isError, true);
    assert.match(geminiChat.messages[1].text, /403 Permission denied/);
  });

  it('discovers per-agent / commands & local $ skills via command-catalog and GET /api/commands', async () => {
    clearCommandCatalogCache();

    const parsedMeta = parseSkillFrontmatter(
      [
        '---',
        'name: code-review',
        'description: >',
        '  Review the current diff for bugs',
        '  and correctness issues.',
        '---',
        '# Code Review',
      ].join('\n'),
    );
    assert.equal(parsedMeta.name, 'code-review');
    assert.equal(parsedMeta.description, 'Review the current diff for bugs and correctness issues.');

    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-cmd-catalog-'));
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const repoCwd = path.join(tmpRoot, 'repo');
      const subdir = path.join(repoCwd, 'src');
      await fs.promises.mkdir(subdir, { recursive: true });
      await fs.promises.mkdir(path.join(repoCwd, '.git'));
      const nested = path.join(repoCwd, '.claude', 'commands', 'docs');
      await fs.promises.mkdir(nested, { recursive: true });
      await fs.promises.writeFile(path.join(nested, 'publish.md'), 'Publish docs');
      const claudeSkill = path.join(fakeHome, '.claude', 'skills', 'triage');
      await fs.promises.mkdir(claudeSkill, { recursive: true });
      await fs.promises.writeFile(path.join(claudeSkill, 'SKILL.md'), 'Triage issues');
      await fs.promises.writeFile(path.join(nested, 'internal.md'), '---\nuser-invocable: false\n---\nInternal');
      await fs.promises.mkdir(path.join(repoCwd, '.agents', 'skills', 'deploy-check'), { recursive: true });
      await fs.promises.mkdir(path.join(fakeHome, '.codex', 'skills', 'ship-it'), { recursive: true });

      await fs.promises.writeFile(
        path.join(repoCwd, '.claude', 'commands', 'release-notes.md'),
        '---\ndescription: Draft changelog from recent commits\n---\nGenerate release notes.',
        'utf8',
      );
      await fs.promises.writeFile(
        path.join(repoCwd, '.agents', 'skills', 'deploy-check', 'SKILL.md'),
        '---\nname: deploy-check\ndescription: Verify deployment health\n---\n',
        'utf8',
      );
      await fs.promises.writeFile(
        path.join(fakeHome, '.codex', 'skills', 'ship-it', 'SKILL.md'),
        '---\nname: ship-it\ndescription: Build, test, and tag release\n---\n',
        'utf8',
      );

      const piCommands = await discoverAgentCommands({
        agent: 'pi',
        cwd: repoCwd,
        homeDir: fakeHome,
      });
      assert.ok(piCommands.some((c) => c.command === '/model' && c.interactive === true));
      assert.ok(piCommands.some((c) => c.command === '/hotkeys' && c.source === 'builtin'));
      assert.ok(piCommands.some((c) => c.command === '/release-notes' && c.source === 'custom'));
      assert.ok(piCommands.some((c) => c.command === '/deploy-check' && c.source === 'skill'));
      assert.ok(piCommands.some((c) => c.command === '$deploy-check' && c.trigger === '$'));
      assert.ok(piCommands.some((c) => c.command === '$ship-it' && c.trigger === '$'));

      const codexCommands = await discoverAgentCommands({
        agent: 'codex',
        cwd: subdir,
        homeDir: fakeHome,
      });
      assert.ok(codexCommands.some((c) => c.command === '/approvals' && c.interactive === true));
      assert.ok(codexCommands.some((c) => c.command === '$ship-it' && c.description === 'Build, test, and tag release'));
      const localCommands = (items: typeof codexCommands) =>
        items.filter(c => c.source !== 'builtin').map(c => c.command).sort();
      assert.deepEqual(localCommands(codexCommands), ['$deploy-check', '$ship-it']);
      const claudeCommands = await discoverAgentCommands({ agent: 'claude-code', cwd: subdir, homeDir: fakeHome });
      assert.deepEqual(localCommands(claudeCommands), ['/docs:publish', '/release-notes', '/triage']);
      assert.ok(claudeCommands.some(c => c.command === '/goal' && c.argsHint === '[condition|clear]'));
      assert.ok(!claudeCommands.some(c => c.command === '/subagents'));
      const remote = await discoverAgentCommands({ agent: 'claude', cwd: subdir, homeDir: fakeHome, includeLocalSkills: false });
      assert.deepEqual(localCommands(remote), []);

      // Verify REST endpoint GET /api/commands
      const mock = new MockHerdrClient();
      const app = createTestAppServer({
        port: 0,
        herdrClient: mock,
        autoConnectHerdr: false,
      });
      const { port } = await app.start();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/commands?agent=claude`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          machineId: string;
          agent: string;
          commands: Array<{ command: string; trigger: string }>;
        };
        assert.equal(body.machineId, 'local');
        assert.equal(body.agent, 'claude');
        assert.ok(body.commands.some((c) => c.command === '/model'));
        assert.ok(body.commands.some((c) => c.command === '/compact'));
      } finally {
        await app.close();
      }
    } finally {
      clearCommandCatalogCache();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('formats Herdr socket/pipe ENOENT and ECONNREFUSED errors into friendly guidance while preserving other errors', async () => {
    const winPipeErr = Object.assign(
      new Error('connect ENOENT \\\\.\\pipe\\C:\\Users\\demo\\AppData\\Roaming\\herdr\\herdr.sock'),
      { code: 'ENOENT' },
    );
    assert.equal(
      formatHerdrConnectionError(winPipeErr),
      'Herdr TUI is not running yet. Open a terminal and run "herdr" — herdr-mobile will connect automatically.',
    );

    // Works even when .code is missing and only the raw Windows pipe message is present
    const rawWinPipeMsgErr = new Error(
      'connect ENOENT \\\\.\\pipe\\C:\\Users\\demo\\AppData\\Roaming\\herdr\\herdr.sock',
    );
    assert.equal(
      formatHerdrConnectionError(rawWinPipeMsgErr),
      'Herdr TUI is not running yet. Open a terminal and run "herdr" — herdr-mobile will connect automatically.',
    );

    // Unix socket ENOENT & ECONNREFUSED
    const unixSockErr = Object.assign(
      new Error('connect ENOENT /home/demo/.local/state/herdr/herdr.sock'),
      { code: 'ENOENT' },
    );
    assert.equal(
      formatHerdrConnectionError(unixSockErr),
      'Herdr TUI is not running yet. Open a terminal and run "herdr" — herdr-mobile will connect automatically.',
    );
    const refusedErr = Object.assign(new Error('connect ECONNREFUSED /tmp/herdr.sock'), {
      code: 'ECONNREFUSED',
    });
    assert.equal(
      formatHerdrConnectionError(refusedErr),
      'Herdr TUI is not running yet. Open a terminal and run "herdr" — herdr-mobile will connect automatically.',
    );

    // Custom --session flag
    assert.equal(
      formatHerdrConnectionError(winPipeErr, { isLocal: true, session: 'work' }),
      'Herdr TUI is not running yet. Open a terminal and run "herdr --session work" — herdr-mobile will connect automatically.',
    );

    // Remote machine guidance
    assert.equal(
      formatHerdrConnectionError(unixSockErr, { isLocal: false }),
      'Remote Herdr TUI is not running yet. Start "herdr" on the remote machine, then tap Retry.',
    );

    // Non-socket errors pass through unchanged
    assert.equal(
      formatHerdrConnectionError(new Error('SSH tunnel dropped'), { isLocal: false }),
      'SSH tunnel dropped',
    );
    assert.equal(formatHerdrConnectionError(new Error('Invalid token')), 'Invalid token');

    // Empty/undefined fallback
    assert.equal(formatHerdrConnectionError(undefined), 'Disconnected from Herdr daemon');
    assert.equal(
      formatHerdrConnectionError(undefined, { isLocal: false }),
      'Disconnected from remote Herdr daemon',
    );

    // End-to-end REST /api/snapshot returns friendly guidance instead of raw Windows pipe path
    const mock = new MockHerdrClient();
    mock.failGetSnapshotWith = winPipeErr;
    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
      session: 'work',
    });
    const { port } = await app.start();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/snapshot`);
      assert.equal(res.status, 500);
      const body = (await res.json()) as { error: string };
      assert.equal(
        body.error,
        'Herdr TUI is not running yet. Open a terminal and run "herdr --session work" — herdr-mobile will connect automatically.',
      );
      assert.doesNotMatch(body.error, /\\\\\.\\pipe\\/);
    } finally {
      await app.close();
    }
  });
});

describe('HTTP compression, differential pane_output, and tail/incremental JSONL reads', () => {
  it('compresses static text assets and large JSON responses with br/gzip while skipping binary assets', async () => {
    const tmpStaticDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-static-compress-'));
    const jsContent =
      Array.from(
        { length: 90 },
        (_, i) =>
          `export const featureFlag_${i} = "compressible-javascript-bundle-segment-${i}";`,
      ).join('\n') + '\n';
    assert.ok(Buffer.byteLength(jsContent, 'utf8') > 2048);

    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    await fs.promises.writeFile(path.join(tmpStaticDir, 'app.js'), jsContent, 'utf8');
    await fs.promises.writeFile(path.join(tmpStaticDir, 'pixel.png'), png1x1);

    const mock = new MockHerdrClient();
    for (let i = 0; i < 10; i++) {
      const paneId = `pane-extra-${i}`;
      mock.snapshot.panes.push({
        id: paneId,
        workspace_id: 'ws-1',
        tab_id: 'tab-1',
        title: `Worker Pane ${i} — detailed status summary`,
      });
      mock.paneContent[paneId] = {
        ansi: `Worker ${i}: completed build step ${i} with verbose output summary`,
        clean: `Worker ${i}: completed build step ${i} with verbose output summary`,
      };
    }

    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
      staticDir: tmpStaticDir,
    });

    const rawHttpGet = (
      port: number,
      reqPath: string,
      headers: Record<string, string>,
    ): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> =>
      new Promise((resolve, reject) => {
        const req = http.get(
          { hostname: '127.0.0.1', port, path: reqPath, headers },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
              });
            });
            res.on('error', reject);
          },
        );
        req.on('error', reject);
      });

    try {
      const { port } = await app.start();

      // 1. GET /app.js with Accept-Encoding: br, gzip -> brotli
      const brRes = await rawHttpGet(port, '/app.js', { 'Accept-Encoding': 'br, gzip' });
      assert.equal(brRes.statusCode, 200);
      assert.equal(brRes.headers['content-encoding'], 'br');
      assert.equal(brRes.headers['vary'], 'Accept-Encoding');
      const brDecompressed = zlib.brotliDecompressSync(brRes.body).toString('utf8');
      assert.equal(brDecompressed, jsContent);
      assert.ok(brRes.body.byteLength < Buffer.byteLength(jsContent, 'utf8'));

      // 2. GET /app.js with Accept-Encoding: gzip -> gzip
      const gzipJsRes = await rawHttpGet(port, '/app.js', { 'Accept-Encoding': 'gzip' });
      assert.equal(gzipJsRes.statusCode, 200);
      assert.equal(gzipJsRes.headers['content-encoding'], 'gzip');
      assert.equal(gzipJsRes.headers['vary'], 'Accept-Encoding');
      const gzipJsDecompressed = zlib.gunzipSync(gzipJsRes.body).toString('utf8');
      assert.equal(gzipJsDecompressed, jsContent);
      assert.ok(gzipJsRes.body.byteLength < Buffer.byteLength(jsContent, 'utf8'));

      // 3. GET /pixel.png with Accept-Encoding: br, gzip -> uncompressed binary asset
      const pngRes = await rawHttpGet(port, '/pixel.png', { 'Accept-Encoding': 'br, gzip' });
      assert.equal(pngRes.statusCode, 200);
      assert.equal(pngRes.headers['content-encoding'], undefined);
      assert.deepEqual(pngRes.body, png1x1);

      // 4. GET /api/snapshot (>= 1024 bytes JSON) with Accept-Encoding: gzip -> gzip
      const snapRes = await rawHttpGet(port, '/api/snapshot', { 'Accept-Encoding': 'gzip' });
      assert.equal(snapRes.statusCode, 200);
      assert.equal(snapRes.headers['content-encoding'], 'gzip');
      assert.equal(snapRes.headers['vary'], 'Accept-Encoding');
      const snapDecompressed = zlib.gunzipSync(snapRes.body);
      assert.ok(snapDecompressed.byteLength >= 1024);
      assert.ok(snapRes.body.byteLength < snapDecompressed.byteLength);
      const snapJson = JSON.parse(snapDecompressed.toString('utf8')) as {
        snapshot: { panes: Array<{ id: string }> };
        previews: Record<string, string>;
      };
      assert.ok(snapJson.snapshot.panes.some((p) => p.id === 'pane-extra-9'));
      assert.match(snapJson.previews['pane-extra-0'] ?? '', /Worker 0/);
    } finally {
      await app.close();
      await fs.promises.rm(tmpStaticDir, { recursive: true, force: true });
    }
  });

  it('pushes differential pane_output over /ws/herdr with chatUnchanged when only terminal text changes', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-ws-diff-'));
    const claudeProjectsDir = path.join(tmpRoot, 'claude-projects');
    const fakeCwd = path.join(tmpRoot, 'demo-project');
    const encodedDir = path.join(claudeProjectsDir, encodeClaudeProjectDir(fakeCwd));
    await fs.promises.mkdir(encodedDir, { recursive: true });

    const sessionId = 'sess-diff-1';
    const sessionFile = path.join(encodedDir, `${sessionId}.jsonl`);
    const jsonl =
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u-diff-1',
          timestamp: '2026-12-16T09:00:00Z',
          message: { role: 'user', content: 'Run the test suite' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-diff-1',
          timestamp: '2026-12-16T09:00:05Z',
          message: {
            id: 'msg-diff-1',
            role: 'assistant',
            content: [
              { type: 'text', text: 'All unit tests passed.' },
              { type: 'tool_use', id: 'tool-diff', name: 'AskUserQuestion', input: { questions: [{ question: 'Show report?' }] } },
            ],
          },
        }),
      ].join('\n') + '\n';
    await fs.promises.writeFile(sessionFile, jsonl, 'utf8');

    const mock = new MockHerdrClient();
    mock.snapshot.panes[0] = {
      ...mock.snapshot.panes[0],
      agent: 'claude',
      cwd: fakeCwd,
      agent_session: { agent: 'claude', kind: 'id', source: 'herdr', value: sessionId },
    };
    mock.paneContent['pane-agent'] = {
      ansi: '\x1b[36mSpinner 1\x1b[0m',
      clean: 'Spinner 1',
    };

    const app = createTestAppServer({
      port: 0,
      herdrClient: mock,
      autoConnectHerdr: false,
      pollFastMs: 40,
      pollIdleMs: 80,
      transcriptReaderOptions: { claudeProjectsDir },
    });

    let ws: WebSocket | null = null;
    try {
      const { port } = await app.start();
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws/herdr`);
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => resolve());
        ws!.once('error', reject);
      });

      const firstOutPromise = waitForWsMessage(
        ws,
        (m) => m.type === 'pane_output' && m.paneId === 'pane-agent',
        3000,
      );
      ws.send(JSON.stringify({ type: 'subscribe_pane', paneId: 'pane-agent', chatDelta: true }));
      const firstOut = await firstOutPromise;

      assert.equal(firstOut.revision, 1);
      assert.equal(firstOut.ansi, '\x1b[36mSpinner 1\x1b[0m');
      assert.equal(firstOut.clean, 'Spinner 1');
      assert.equal(firstOut.chatUnchanged, undefined);
      const firstChat = firstOut.chat as {
        sessionId: string;
        messages: Array<{ role: string; text: string; tools?: { name: string }[] }>;
      } | null;
      assert.ok(firstChat);
      assert.equal(firstChat.sessionId, sessionId);
      assert.equal(firstChat.messages.length, 2);
      assert.equal(firstChat.messages[1].text, 'All unit tests passed.');
      assert.equal(firstChat.messages[1].tools?.[0].name, 'AskUserQuestion');

      // Update ONLY terminal ansi/clean without touching the JSONL session file
      const secondOutPromise = waitForWsMessage(
        ws,
        (m) => m.type === 'pane_output' && m.paneId === 'pane-agent' && m.revision === 2,
        3000,
      );
      mock.paneContent['pane-agent'] = {
        ansi: '\x1b[32mSpinner 2\x1b[0m',
        clean: 'Spinner 2',
      };
      const secondOut = await secondOutPromise;

      assert.equal(secondOut.revision, 2);
      assert.equal(secondOut.chatUnchanged, true);
      assert.equal(secondOut.chat, undefined);
      assert.equal(secondOut.ansi, '\x1b[32mSpinner 2\x1b[0m');
      assert.equal(secondOut.clean, 'Spinner 2');

      // A failed question disappears without advancing the message timestamp or the viewport.
      const resultPromise = waitForWsMessage(ws, (m) => m.type === 'pane_output' && m.revision === 3);
      const result = JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-diff', is_error: true, content: 'report missing' }] },
      });
      await fs.promises.appendFile(sessionFile, `${result}\n`);
      const resultOut = await resultPromise;
      assert.equal(resultOut.ansiUnchanged, true);
      assert.equal(resultOut.cleanUnchanged, true);
      assert.equal(resultOut.chat, undefined);
      const delta = resultOut.chatDelta as { baseRevision: number; messages: [number, { text: string }] };
      assert.equal(delta.baseRevision, 2);
      assert.equal(delta.messages[0], 0);
      assert.equal(delta.messages[1].text, 'All unit tests passed.');
      assert.ok(!('tools' in delta.messages[1]));

      // Resume with an independent snapshot, even after the poller has been disposed.
      ws.send(JSON.stringify({ type: 'client_presence', visible: false }));
      const resumed = waitForWsMessage(ws, m => m.type === 'pane_output' && !!m.chat);
      ws.send(JSON.stringify({ type: 'client_presence', visible: true }));
      assert.equal((await resumed).revision, 1);
    } finally {
      ws?.close();
      await app.close();
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('applies an appended JSONL row once when preview and pane reads overlap', async () => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-overlap-'));
    const file = path.join(tmpRoot, 'rollout-overlap.jsonl');
    const row = (content: string) => JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content },
      // Consecutive records can end in identical metadata, including the rewrite anchor.
      metadata: 'x'.repeat(80),
    }) + '\n';
    const read = () => readCodexTranscript(file, 'path', { codexSessionsDir: tmpRoot });
    try {
      await fs.promises.writeFile(file, row('first'));
      await read();
      await fs.promises.appendFile(file, row('second'));
      const reads = await Promise.all(Array.from({ length: 6 }, read));
      for (const result of [...reads, await read()]) {
        assert.deepEqual(result?.messages.map((m) => m.text), ['first', 'second']);
      }
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('coalesces overlapping JSONL reads into one shared snapshot without redundant tail reads', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-coalesce-'));
    const file = path.join(tmpRoot, 'rollout-coalesce.jsonl');
    const row = (content: string) => JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content },
    }) + '\n';
    const read = () => readCodexTranscript(file, 'path', { codexSessionsDir: tmpRoot });
    const originalOpen = fs.promises.open;
    let opens = 0;
    // When set, the next open of `file` signals `onGate` and waits for `gate` (holds a read in flight).
    let gate: Promise<void> | null = null;
    let onGate = () => {};
    fs.promises.open = ((...args: Parameters<typeof originalOpen>) => {
      if (path.resolve(String(args[0])) !== path.resolve(file)) return originalOpen(...args);
      opens++;
      const held = gate;
      gate = null;
      if (!held) return originalOpen(...args);
      onGate();
      return held.then(() => originalOpen(...args));
    }) as typeof originalOpen;
    try {
      // A >3 MB file with too few visible messages takes the bounded 3 MB + 16 MB expansion path.
      const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'noise', blob: 'z'.repeat(4096) } });
      await fs.promises.writeFile(
        file,
        row('first') + `${filler}\n`.repeat(Math.ceil((3.5 * 1024 * 1024) / filler.length)),
      );

      // Cold overlapping readers: one bounded tail parse, one shared immutable snapshot. The file's first line
      // (is it a sub-agent's thread?) is read once, shared too.
      opens = 0;
      const cold = await Promise.all(Array.from({ length: 6 }, read));
      assert.equal(opens, 3, 'one head read, one 3 MB tail read and one 16 MB expansion, not one per reader');
      for (const result of cold) assert.equal(result, cold[0]);
      assert.deepEqual(cold[0]?.messages.map((m) => m.text), ['first']);

      // Overlapping readers after an append: a single incremental chunk read, no full fallback.
      await fs.promises.appendFile(file, row('second'));
      opens = 0;
      const appended = await Promise.all(Array.from({ length: 6 }, read));
      assert.equal(opens, 1, 'race-losing readers must not fall back to the whole tail');
      for (const result of appended) assert.equal(result, appended[0]);
      assert.notEqual(appended[0], cold[0]);
      assert.deepEqual(appended[0]?.messages.map((m) => m.text), ['first', 'second']);
      assert.deepEqual(cold[0]?.messages.map((m) => m.text), ['first'], 'published snapshot stays immutable');

      // A reader that sees a newer append while another read is held in flight must not get the
      // older snapshot, and must catch up incrementally rather than re-reading the whole tail.
      await fs.promises.appendFile(file, row('third'));
      let release = () => {};
      gate = new Promise<void>((resolve) => { release = resolve; });
      const gateHit = new Promise<void>((resolve) => { onGate = resolve; });
      const inFlight = read();
      await gateHit;
      await fs.promises.appendFile(file, row('fourth'));
      opens = 0;
      const newer = read();
      release();
      assert.deepEqual((await inFlight)?.messages.map((m) => m.text), ['first', 'second', 'third']);
      assert.deepEqual((await newer)?.messages.map((m) => m.text), ['first', 'second', 'third', 'fourth']);
      assert.equal(opens, 1);

      // Rewrite/truncation still falls back to a fresh parse.
      await fs.promises.writeFile(file, row('rewritten'));
      const rewritten = await Promise.all(Array.from({ length: 3 }, read));
      for (const result of rewritten) {
        assert.deepEqual(result?.messages.map((m) => m.text), ['rewritten']);
      }
    } finally {
      fs.promises.open = originalOpen;
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reads >3MB Claude JSONL from tail window, handles split UTF-8 incremental appends, and falls back on rewrite/shrink', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-tail-inc-'));
    const claudeProjectsDir = path.join(tmpRoot, 'claude-projects');
    const fakeCwd = path.join(tmpRoot, 'demo-project');
    const encodedDir = path.join(claudeProjectsDir, encodeClaudeProjectDir(fakeCwd));
    await fs.promises.mkdir(encodedDir, { recursive: true });

    const sessionId = 'sess-tail-inc';
    const sessionFile = path.join(encodedDir, `${sessionId}.jsonl`);

    try {
      // Early message at byte 0 that falls outside the 3 MB tail window
      const earlyLine = JSON.stringify({
        type: 'user',
        uuid: 'u-early-outside-tail',
        timestamp: '2026-12-16T08:00:00Z',
        message: { role: 'user', content: 'EARLY_OUTSIDE_TAIL_WINDOW_MARKER' },
      });

      // > 3.2 MB of filler JSONL lines between the head and the recent turns
      const fillerChunk = 'x'.repeat(32 * 1024);
      const fillerLines: string[] = [];
      for (let i = 0; i < 105; i++) {
        fillerLines.push(
          JSON.stringify({
            type: 'file-history-snapshot',
            seq: i,
            pad: fillerChunk,
          }),
        );
      }

      const recentTurn1 = JSON.stringify({
        type: 'user',
        uuid: 'u-recent-1',
        timestamp: '2026-12-16T09:30:00Z',
        message: { role: 'user', content: 'Check the latest deployment logs' },
      });
      const recentTurn2 = JSON.stringify({
        type: 'assistant',
        uuid: 'a-recent-1',
        timestamp: '2026-12-16T09:30:05Z',
        message: {
          id: 'msg-recent-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'Deployment logs look healthy.' }],
        },
      });

      const initialContent =
        [earlyLine, ...fillerLines, recentTurn1, recentTurn2].join('\n') + '\n';
      assert.ok(Buffer.byteLength(initialContent, 'utf8') > 3.2 * 1024 * 1024);
      await fs.promises.writeFile(sessionFile, initialContent, 'utf8');

      const initial = await readClaudeTranscript(sessionId, fakeCwd, { claudeProjectsDir });
      assert.ok(initial);
      assert.equal(initial.messages.length, 2);
      assert.ok(
        !initial.messages.some((m) => m.text.includes('EARLY_OUTSIDE_TAIL_WINDOW_MARKER')),
      );
      assert.equal(initial.messages[0].text, 'Check the latest deployment logs');
      assert.equal(initial.messages[1].text, 'Deployment logs look healthy.');

      // Append a multi-byte UTF-8 CJK line split across two writes inside a 3-byte character
      const cjkText = '增量同步完成：你好世界';
      const cjkLine =
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-cjk-2',
          timestamp: '2026-12-16T09:31:00Z',
          message: {
            id: 'msg-cjk-2',
            role: 'assistant',
            content: [{ type: 'text', text: cjkText }],
          },
        }) + '\n';
      const cjkLineBuf = Buffer.from(cjkLine, 'utf8');
      const targetCharBytes = Buffer.from('你', 'utf8');
      assert.equal(targetCharBytes.length, 3);
      const charByteOffset = cjkLineBuf.indexOf(targetCharBytes);
      assert.ok(charByteOffset > 0);

      // Split strictly after byte 1 of the 3-byte UTF-8 character '你'
      const firstHalf = cjkLineBuf.subarray(0, charByteOffset + 1);
      const secondHalf = cjkLineBuf.subarray(charByteOffset + 1);

      await fs.promises.appendFile(sessionFile, firstHalf);
      const afterPartial = await readClaudeTranscript(sessionId, fakeCwd, { claudeProjectsDir });
      assert.ok(afterPartial);
      assert.equal(afterPartial.messages.length, 2);
      assert.ok(afterPartial.messages.every((m) => !m.text.includes('�')));

      await fs.promises.appendFile(sessionFile, secondHalf);
      const afterComplete = await readClaudeTranscript(sessionId, fakeCwd, { claudeProjectsDir });
      assert.ok(afterComplete);
      assert.equal(afterComplete.messages.length, 3);
      assert.equal(afterComplete.messages[2].text, cjkText);
      assert.ok(afterComplete.messages.every((m) => !m.text.includes('�')));

      // Verify exact parity with full parseClaudeJsonlContent on the tail-window turns
      const expectedTail = parseClaudeJsonlContent(
        `${recentTurn1}\n${recentTurn2}\n${cjkLine}`,
        sessionId,
        afterComplete.updatedAt,
      ).transcript;
      assert.deepEqual(afterComplete, expectedTail);

      // Shrink / rewrite the file in place -> must fall back cleanly to full read
      const shrunkContent =
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u-shrunk-1',
            timestamp: '2026-12-16T09:40:00Z',
            message: { role: 'user', content: 'Fresh session after shrink' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a-shrunk-1',
            timestamp: '2026-12-16T09:40:02Z',
            message: {
              id: 'msg-shrunk-1',
              role: 'assistant',
              content: [{ type: 'text', text: 'Rebuilt state cleanly.' }],
            },
          }),
        ].join('\n') + '\n';
      await fs.promises.writeFile(sessionFile, shrunkContent, 'utf8');

      const afterShrink = await readClaudeTranscript(sessionId, fakeCwd, { claudeProjectsDir });
      assert.ok(afterShrink);
      const expectedShrunk = parseClaudeJsonlContent(
        shrunkContent,
        sessionId,
        afterShrink.updatedAt,
      ).transcript;
      assert.deepEqual(afterShrink, expectedShrunk);

      // In-place rewrite with larger size and completely different anchor bytes -> must also fall back cleanly
      const rewrittenContent =
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u-rewritten-1',
            timestamp: '2026-12-16T09:45:00Z',
            message: {
              role: 'user',
              content: 'Completely rewritten file with different earlier bytes and longer content',
            },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a-rewritten-1',
            timestamp: '2026-12-16T09:45:03Z',
            message: {
              id: 'msg-rewritten-1',
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: 'Anchor mismatch detected and full reparse succeeded cleanly without stale messages.',
                },
              ],
            },
          }),
        ].join('\n') + '\n';
      assert.ok(
        Buffer.byteLength(rewrittenContent, 'utf8') > Buffer.byteLength(shrunkContent, 'utf8'),
      );
      await fs.promises.writeFile(sessionFile, rewrittenContent, 'utf8');

      const afterRewrite = await readClaudeTranscript(sessionId, fakeCwd, { claudeProjectsDir });
      assert.ok(afterRewrite);
      const expectedRewritten = parseClaudeJsonlContent(
        rewrittenContent,
        sessionId,
        afterRewrite.updatedAt,
      ).transcript;
      assert.deepEqual(afterRewrite, expectedRewritten);
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Codex /resume cross-CWD, old date folders, stale agent_session, and adaptive >3MB tail reads', () => {
  it('resolves a cross-CWD /resume Codex session from an older date folder beyond 35 newer sessions and matches Unicode hyphens & status-bar CWD', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-resume-'));
    const codexSessionsDir = path.join(tmpRoot, 'sessions');
    const launchCwd = path.join(tmpRoot, 'workspace-bridge');
    const resumedCwd = os.homedir();

    try {
      // 1. Create 42 newer decoy sessions in 2026/12/16 (more than the old 35-file cutoff!)
      const newerDir = path.join(codexSessionsDir, '2026', '12', '16');
      await fs.promises.mkdir(newerDir, { recursive: true });
      const baseTimeMs = Date.now() - 3 * 3600 * 1000;
      for (let i = 0; i < 42; i++) {
        const isLaunchCwdDecoy = i === 41;
        const decoyPath = path.join(
          newerDir,
          `rollout-2026-12-16T10-${String(i).padStart(2, '0')}-00-decoy-${i}.jsonl`,
        );
        const decoyCwd = isLaunchCwdDecoy ? launchCwd : path.join(tmpRoot, `other-${i}`);
        const lines = [
          JSON.stringify({
            timestamp: '2026-12-16T02:00:00.000Z',
            type: 'session_meta',
            payload: { id: `decoy-${i}`, cwd: decoyCwd },
          }),
          JSON.stringify({
            timestamp: '2026-12-16T02:00:01.000Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: isLaunchCwdDecoy ? 'hi' : `prompt ${i}` }],
            },
          }),
          JSON.stringify({
            timestamp: '2026-12-16T02:00:02.000Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              content: [
                {
                  type: 'output_text',
                  text: isLaunchCwdDecoy ? 'Hi. What would you like help with?' : `reply ${i}`,
                },
              ],
            },
          }),
        ].join('\n');
        await fs.promises.writeFile(decoyPath, lines + '\n', 'utf8');
        const ts = new Date(baseTimeMs + i * 1000);
        await fs.promises.utimes(decoyPath, ts, ts);
      }

      // 2. Create the actual resumed session in an OLDER date folder (2026/10/30) with a DIFFERENT cwd (`~`),
      //    but whose mtime was just updated when the user continued it via `/resume`!
      const olderDir = path.join(codexSessionsDir, '2026', '10', '30');
      await fs.promises.mkdir(olderDir, { recursive: true });
      const resumedFile = path.join(
        olderDir,
        'rollout-2026-10-30T15-06-49-resumed-real-session.jsonl',
      );
      const resumedContent = [
        JSON.stringify({
          timestamp: '2026-10-30T07:06:49.000Z',
          type: 'session_meta',
          payload: { id: 'resumed-real-session', cwd: resumedCwd },
        }),
        JSON.stringify({
          timestamp: '2026-12-16T14:43:57.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Check whether GPT-6.3-Preview is available' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-16T14:44:20.000Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'call-gw',
            name: 'exec',
            input: 'python check_gateway.py',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-16T14:44:21.000Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            call_id: 'call-gw',
            output: 'Gateway ready on 4143. PID 24332\nSix catalog cases passed.',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-16T14:45:23.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                // Non-breaking hyphen U+2011 vs ASCII '-'
                text: 'Model **GPT‑6.3 Preview** is now enabled and verified.\n\nSelect **GPT‑6.3 Preview** in `/model`.',
              },
            ],
          },
        }),
      ].join('\n');
      await fs.promises.writeFile(resumedFile, resumedContent + '\n', 'utf8');
      const nowDate = new Date();
      await fs.promises.utimes(resumedFile, nowDate, nowDate);

      // Verify extractCodexStatusBarCwd handles `~` and Windows/POSIX paths
      const visibleText = [
        '• Model GPT-6.3 Preview is now enabled and verified.',
        '  Select GPT-6.3 Preview in /model.',
        '  Worked for 1m 26s • 10:45 PM',
        '',
        '› Ask Codex to do anything',
        '  GPT-6.2-Sol high · ~ · Main [default]',
        '  ← for agents · ? for shortcuts',
      ].join('\n');
      assert.equal(extractCodexStatusBarCwd(visibleText), resumedCwd);

      // Case A: Pane has no agent_session and pane.cwd is the old launch directory (`workspace-bridge`)
      const paneWithoutSession = {
        pane_id: 'w1:pK',
        agent: 'codex',
        cwd: launchCwd,
      };
      const resolvedA = await readPaneTranscript(paneWithoutSession, {
        codexSessionsDir,
        visibleText,
      });
      assert.ok(resolvedA);
      assert.equal(resolvedA.sessionId, 'rollout-2026-10-30T15-06-49-resumed-real-session');
      assert.equal(resolvedA.messages.length, 2);
      assert.match(resolvedA.lastPreview, /GPT.6\.3 Preview/);

      // Case B: Pane is scrolled into tool output only (no assistant prose visible) -> still matches via tool output!
      const toolOnlyVisible = [
        '• Ran check_gateway.py',
        '  └ Gateway ready on 4143. PID 24332',
        '    + Show details',
        '  ↓ Back to bottom · esc',
        '› Ask Codex to do anything',
        '  GPT-6.2-Sol high · ~ · Main [default]',
      ].join('\n');
      const resolvedB = await readPaneTranscript(paneWithoutSession, {
        codexSessionsDir,
        visibleText: toolOnlyVisible,
      });
      assert.ok(resolvedB);
      assert.equal(resolvedB.sessionId, 'rollout-2026-10-30T15-06-49-resumed-real-session');

      // Case C: Herdr still reports stale pre-resume `agent_session` pointing to the old `decoy-41` ("hi") session!
      const paneWithStaleSession = {
        pane_id: 'w1:pK',
        agent: 'codex',
        cwd: launchCwd,
        agent_session: { agent: 'codex', kind: 'id', value: 'decoy-41' },
      };
      const resolvedC = await readPaneTranscript(paneWithStaleSession, {
        codexSessionsDir,
        visibleText,
      });
      assert.ok(resolvedC);
      assert.equal(resolvedC.sessionId, 'rollout-2026-10-30T15-06-49-resumed-real-session');
      assert.match(resolvedC.lastPreview, /GPT.6\.3 Preview/);

      // Merely browsing /resume lists other prompts, including the exact title of this rollout.
      const picker = [
        ' Resume a previous session',
        '  21m ago   Check whether GPT-6.3-Preview is available',
        '› 15d ago   Add streaming compression benchmarks',
        ' enter resume   ctrl+a archive   esc exit',
      ].join('\n');
      const browsing = await readPaneTranscript(paneWithStaleSession, {
        codexSessionsDir,
        visibleText: picker,
      });
      assert.equal(browsing?.lastPreview, 'Hi. What would you like help with?');
      assert.equal(
        await readPaneTranscript(paneWithoutSession, { codexSessionsDir, visibleText: picker }),
        null,
      );
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps the resolved Codex chat and preview while /resume or /fork pickers are open, and only treats real banners as fresh', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-picker-'));
    const codexSessionsDir = path.join(tmpRoot, 'sessions');
    const dayDir = path.join(codexSessionsDir, '2026', '12', '17');
    const repoCwd = path.join(tmpRoot, 'repo');
    await fs.promises.mkdir(dayDir, { recursive: true });

    const writeSession = async (
      id: string,
      prompt: string,
      reply: string,
      ageMs: number,
    ): Promise<void> => {
      const filePath = path.join(dayDir, `rollout-2026-12-17T09-00-00-${id}.jsonl`);
      const lines = [
        { timestamp: '2026-12-17T01:00:00.000Z', type: 'session_meta', payload: { id, cwd: repoCwd } },
        {
          timestamp: '2026-12-17T01:00:01.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
        },
        {
          timestamp: '2026-12-17T01:00:02.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] },
        },
      ];
      await fs.promises.writeFile(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      const ts = new Date(Date.now() - ageMs);
      await fs.promises.utimes(filePath, ts, ts);
    };

    try {
      // Target chat (older) plus a newer same-cwd chat that a cwd fallback would wrongly pick.
      await writeSession(
        'target-chat',
        'Refactor the pane poller',
        'Poller refactor finished.\n\nThe poller now keeps the previous transcript while the picker is open.\nconst keepPreviousTranscript = true;\n- removed stale fallback branch',
        60_000,
      );
      await writeSession('newer-chat', 'Add streaming compression benchmarks', 'Benchmarks added.', 5_000);
      await writeSession('stale-agent-chat', 'Say hello', 'Hello there from the stale session.', 120_000);

      const footer = `  gpt-5.4 high · 100% left · ${repoCwd}`;
      // Long unbulleted assistant tail (bullet scrolled off) above the placeholder composer.
      const longTail = [
        '  The poller now keeps the previous transcript while the picker is open.',
        '  const keepPreviousTranscript = true;',
        '  - removed stale fallback branch',
        '',
        '› Ask Codex to do anything',
        footer,
      ].join('\n');
      const realBanner = [
        '╭────────────────────────────────────────────╮',
        '│ >_ OpenAI Codex (v0.120.0)                 │',
        '│                                            │',
        '│ model:     gpt-5.4 high   /model to change │',
        `│ directory: ${repoCwd} │`,
        '╰────────────────────────────────────────────╯',
        '',
        '  Tip: Use /fork to branch the current conversation into a new',
        '  thread without losing the original.',
        '',
        '› Ask Codex to do anything',
        '',
        footer,
      ].join('\n');
      const picker = [
        ' Resume a previous session',
        '  1m ago    Refactor the pane poller',
        '› 5s ago    Add streaming compression benchmarks',
        ' enter resume   ctrl+a archive   esc exit',
      ].join('\n');
      const forkPicker = picker.replace('Resume a previous session', 'Fork a previous session').replace('enter resume', 'enter fork');

      assert.equal(isFreshCodexScreen(longTail), false, 'assistant prose/code/diff is not a fresh banner');
      assert.equal(isFreshCodexScreen('  + added line\n  - removed line\n› Ask Codex to do anything\n' + footer), false);
      assert.equal(isFreshCodexScreen(realBanner), true);
      assert.equal(isFreshCodexScreen(picker), false);

      const standalone = await readPaneTranscript(
        { pane_id: 'p', agent: 'codex', cwd: repoCwd },
        { codexSessionsDir, visibleText: longTail },
      );
      assert.equal(standalone?.sessionId, 'rollout-2026-12-17T09-00-00-target-chat');

      const mock = new MockHerdrClient();
      mock.snapshot.panes = [
        { pane_id: 'pane-cx', workspace_id: 'ws-1', tab_id: 'tab-1', agent: 'codex', cwd: repoCwd, pid: 101 },
        {
          pane_id: 'pane-stale',
          workspace_id: 'ws-1',
          tab_id: 'tab-1',
          agent: 'codex',
          cwd: repoCwd,
          pid: 102,
          agent_session: { agent: 'codex', kind: 'id', value: 'stale-agent-chat' },
        },
        { pane_id: 'pane-cold', workspace_id: 'ws-1', tab_id: 'tab-1', agent: 'codex', cwd: repoCwd, pid: 103 },
      ];
      mock.snapshot.agents = [];
      mock.getCodexResumeId = async id => id === 'pane-cx' ? 'target-chat' : null;
      const setScreen = (paneId: string, text: string) => {
        mock.paneContent[paneId] = { ansi: text, clean: text };
      };
      setScreen('pane-cx', longTail);
      setScreen('pane-stale', longTail);
      setScreen('pane-cold', picker);

      const app = createTestAppServer({
        port: 0,
        herdrClient: mock,
        autoConnectHerdr: false,
        previewRefreshMs: 0,
        transcriptReaderOptions: { codexSessionsDir },
      });
      const { port } = await app.start();
      const base = `http://127.0.0.1:${port}`;
      const previews = async () =>
        ((await (await fetch(`${base}/api/snapshot`)).json()) as { previews: Record<string, string> }).previews;
      const chatOf = async (paneId: string) =>
        ((await (await fetch(`${base}/api/pane/${paneId}/messages`)).json()) as {
          chat: { sessionId: string; lastPreview: string } | null;
        }).chat;
      const targetId = 'target-chat';
      try {
        let pv = await previews();
        assert.equal((await chatOf('pane-cx'))?.sessionId, targetId);
        assert.equal((await chatOf('pane-stale'))?.sessionId, 'stale-agent-chat');
        const targetPreview = pv['pane-cx'];
        const linkedPreview = pv['pane-stale'];
        assert.notEqual(linkedPreview, targetPreview);
        assert.ok(targetPreview);
        // Cold picker: no mapping => no unrelated chat and no picker row text in the preview.
        assert.equal(await chatOf('pane-cold'), null);
        assert.equal(pv['pane-cold'], '');

        // Opening /resume (and /fork) keeps the same pane's resolved chat across HTTP and Home previews.
        for (const screen of [picker, forkPicker]) {
          setScreen('pane-cx', screen);
          setScreen('pane-stale', screen);
          pv = await previews();
          assert.equal(pv['pane-cx'], targetPreview);
          assert.equal(pv['pane-stale'], linkedPreview, 'another pane’s visible text cannot override a linked session');
          assert.equal((await chatOf('pane-cx'))?.sessionId, targetId);
          assert.equal((await chatOf('pane-stale'))?.sessionId, 'stale-agent-chat');
        }

        // A blank read neither remembers nor forgets.
        setScreen('pane-stale', '');
        await chatOf('pane-stale');
        setScreen('pane-stale', picker);
        assert.equal((await chatOf('pane-stale'))?.sessionId, 'stale-agent-chat');

        // A terminal identity change invalidates the mapping.
        mock.snapshot.panes[0].pid = 201;
        pv = await previews();
        assert.equal(await chatOf('pane-cx'), null);
        assert.equal(pv['pane-cx'], '');

        // A pane leaving the snapshot drops its mapping, even if the same id/identity returns.
        const stalePane = mock.snapshot.panes[1];
        mock.snapshot.panes = mock.snapshot.panes.filter((p) => p !== stalePane);
        await previews();
        mock.snapshot.panes.push(stalePane);
        await previews();
        assert.equal((await chatOf('pane-stale'))?.sessionId, 'stale-agent-chat');

        // Leaving the picker resumes normal resolution.
        setScreen('pane-stale', longTail);
        assert.equal((await chatOf('pane-stale'))?.sessionId, 'stale-agent-chat');

        // A positively identified welcome banner serves neither the stale Herdr session nor the
        // newest same-cwd chat, and clears the remembered mapping.
        setScreen('pane-stale', realBanner);
        setScreen('pane-cold', realBanner);
        pv = await previews();
        assert.equal(pv['pane-stale'], '');
        assert.equal(pv['pane-cold'], '');
        assert.equal(await chatOf('pane-stale'), null);
        assert.equal(await chatOf('pane-cold'), null);
        setScreen('pane-stale', picker);
        assert.equal((await chatOf('pane-stale'))?.sessionId, 'stale-agent-chat');
      } finally {
        await app.close();
      }
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps a cold Copilot welcome screen from loading the newest same-cwd chat', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-copilot-cold-'));
    const copilotSessionStateDir = path.join(tmpRoot, 'copilot-session-state');
    const repoCwd = path.join(tmpRoot, 'repo');
    const sessionDir = path.join(copilotSessionStateDir, 'copilot-previous');
    await fs.promises.mkdir(sessionDir, { recursive: true });
    try {
      const events = [
        { type: 'session.start', id: 'e0', timestamp: '2026-12-17T01:00:00Z', data: { context: { cwd: repoCwd } } },
        { type: 'user.message', id: 'e1', timestamp: '2026-12-17T01:00:01Z', data: { messageId: 'u1', content: 'Fix the flaky build' } },
        { type: 'assistant.message', id: 'e2', timestamp: '2026-12-17T01:00:02Z', data: { content: 'The build is fixed.' } },
      ];
      await fs.promises.writeFile(
        path.join(sessionDir, 'events.jsonl'),
        events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
      const pane = { pane_id: 'pane-copilot', agent: 'copilot', cwd: repoCwd };
      const welcome = [
        ' GitHub Copilot v0.0.380',
        ' Describe a task to get started.',
        '',
        ' Tip: /model Select AI model',
        '',
        '❯ ',
        ` ${repoCwd}    gpt-5 (1x)`,
      ].join('\n');
      assert.equal(await readPaneTranscript(pane, { copilotSessionStateDir, visibleText: welcome }), null);
      const active = await readPaneTranscript(pane, {
        copilotSessionStateDir,
        visibleText: '❯ Fix the flaky build\n● The build is fixed.\n❯ ',
      });
      assert.equal(active?.lastPreview, 'The build is fixed.');
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('expands Codex tail window past 3MB encrypted reasoning blobs, skips codex_internal_context, and formats question replies', async () => {
    clearTranscriptCaches();
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'herdr-codex-expand-'));
    const codexSessionsDir = path.join(tmpRoot, 'sessions');
    const dayDir = path.join(codexSessionsDir, '2026', '12', '16');
    await fs.promises.mkdir(dayDir, { recursive: true });

    try {
      const sessionId = 'codex-big-reasoning-sess';
      const filePath = path.join(dayDir, `rollout-2026-12-16T12-00-00-${sessionId}.jsonl`);
      const lines: string[] = [
        JSON.stringify({
          timestamp: '2026-12-16T04:00:00.000Z',
          type: 'session_meta',
          payload: { id: sessionId, cwd: tmpRoot },
        }),
        // Earlier conversation turn BEFORE >3.5 MB of encrypted reasoning blobs
        JSON.stringify({
          timestamp: '2026-12-16T04:01:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'EARLIER_TURN_BEFORE_3MB_BLOBS' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-16T04:01:05.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'EARLIER_ASSISTANT_REPLY_RECOVERED' }],
          },
        }),
        // Internal daemon recovery wrapper -> must be filtered out
        JSON.stringify({
          timestamp: '2026-12-16T04:02:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '<codex_internal_context source="daemon_recovery">\nThe server restarted.\n</codex_internal_context>',
              },
            ],
          },
        }),
        // Question reply wrapper -> formatted cleanly to the user answer
        JSON.stringify({
          timestamp: '2026-12-16T04:03:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '<send_user_message_question_reply>\n[{"answer":"Use option B","question":"Which mode?"}]\n</send_user_message_question_reply>',
              },
            ],
          },
        }),
      ];

      // Add ~3.6 MB of empty-summary encrypted reasoning blobs (mirroring real Codex rollouts)
      const encryptedBlob = 'A'.repeat(48 * 1024);
      for (let i = 0; i < 76; i++) {
        lines.push(
          JSON.stringify({
            timestamp: '2026-12-16T04:05:00.000Z',
            type: 'response_item',
            payload: {
              type: 'reasoning',
              summary: [],
              encrypted_content: encryptedBlob,
            },
          }),
        );
      }

      lines.push(
        JSON.stringify({
          timestamp: '2026-12-16T04:10:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Latest question after reasoning blobs' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-16T04:10:05.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Latest answer after reasoning blobs' }],
          },
        }),
      );

      const content = lines.join('\n') + '\n';
      assert.ok(Buffer.byteLength(content, 'utf8') > 3.5 * 1024 * 1024);
      await fs.promises.writeFile(filePath, content, 'utf8');

      const tr = await readCodexTranscript(sessionId, 'id', { codexSessionsDir });
      assert.ok(tr);
      // Must recover earlier turns beyond the initial 3 MB tail via the adaptive 16 MB expansion!
      assert.equal(tr.messages.length, 5);
      assert.equal(tr.messages[0].text, 'EARLIER_TURN_BEFORE_3MB_BLOBS');
      assert.equal(tr.messages[1].text, 'EARLIER_ASSISTANT_REPLY_RECOVERED');
      assert.equal(tr.messages[2].text, 'Use option B');
      assert.equal(tr.messages[3].text, 'Latest question after reasoning blobs');
      assert.equal(tr.messages[4].text, 'Latest answer after reasoning blobs');
      // Must NOT leak <codex_internal_context>
      assert.ok(!tr.messages.some((m) => m.text.includes('codex_internal_context')));
    } finally {
      clearTranscriptCaches();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
