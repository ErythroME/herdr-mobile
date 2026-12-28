#!/usr/bin/env node
/**
 * Playwright E2E regression suite for Herdr Mobile Web on mobile and desktop.
 *
 * Usage:
 *   npm run build && npm run test:e2e
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnv } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const buildEnv = loadEnv('production', path.join(ROOT_DIR, 'web'));

function expectedArgs(value) {
  return value?.trim() ? value.trim().split(/\s+/) : undefined;
}
const STATIC_DIR = path.resolve(__dirname, '../web/dist');
const SERVER_DIST_DIR = path.resolve(__dirname, '../server/dist');

const MOBILE_VIEWPORT = { width: 390, height: 844 };
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

// Valid 1x1 emerald PNG (68 bytes) for inline image + lightbox testing
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// ---------------------------------------------------------------------------
// Portable Playwright & Chromium resolution
// ---------------------------------------------------------------------------

function resolvePlaywright() {
  const req = createRequire(import.meta.url);

  const tryRequire = (id) => {
    try {
      const mod = req(id);
      if (mod && mod.chromium) return mod;
    } catch {
      // Continue searching
    }
    return null;
  };

  // 1. Local / workspace node_modules
  const direct = tryRequire('playwright');
  if (direct) return direct;

  // 2. NODE_PATH entries
  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter)) {
      const dir = entry.trim();
      if (!dir) continue;
      const mod = tryRequire(path.join(dir, 'playwright'));
      if (mod) return mod;
    }
  }

  // 3. Global npm root
  try {
    const globalRoot = (
      process.platform === 'win32'
        ? execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm root -g'], {
            encoding: 'utf8',
            timeout: 5000,
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
          })
        : execFileSync('npm', ['root', '-g'], {
            encoding: 'utf8',
            timeout: 5000,
            stdio: ['ignore', 'pipe', 'ignore'],
          })
    ).trim();
    if (globalRoot) {
      const mod = tryRequire(path.join(globalRoot, 'playwright'));
      if (mod) return mod;
    }
  } catch {
    // Ignore global npm lookup failures
  }

  // 4. npx cache scan (Windows LOCALAPPDATA or POSIX ~/.npm)
  const npxDirs = [];
  if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    npxDirs.push(path.join(localAppData, 'npm-cache', '_npx'));
  } else {
    npxDirs.push(path.join(os.homedir(), '.npm', '_npx'));
  }

  for (const npxRoot of npxDirs) {
    try {
      if (!fs.existsSync(npxRoot)) continue;
      const entries = fs
        .readdirSync(npxRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const candidate = path.join(npxRoot, d.name, 'node_modules', 'playwright');
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(candidate).mtimeMs;
          } catch {
            mtimeMs = -1;
          }
          return { candidate, mtimeMs };
        })
        .filter((x) => x.mtimeMs >= 0)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const { candidate } of entries) {
        const mod = tryRequire(candidate);
        if (mod) return mod;
      }
    } catch {
      // Ignore unreadable npx cache
    }
  }

  console.error(
    'Playwright is not installed. Run `npm i -D playwright` (or `npx playwright install chromium`) and retry.',
  );
  process.exit(1);
}

function resolveChromiumExecutable(playwright) {
  try {
    const bundled = playwright.chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return undefined; // Let Playwright launch its bundled Chromium
    }
  } catch {
    // Fall through to system browser auto-detection
  }

  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push(
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    );
    if (process.env.LOCALAPPDATA) {
      candidates.push(
        path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }

  for (const exe of candidates) {
    try {
      if (exe && fs.existsSync(exe) && fs.statSync(exe).isFile()) {
        return exe;
      }
    } catch {
      // Continue
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Load compiled server modules
// ---------------------------------------------------------------------------

function ensureBuiltArtifacts() {
  const indexHtml = path.join(STATIC_DIR, 'index.html');
  const serverJs = path.join(SERVER_DIST_DIR, 'server.js');
  if (!fs.existsSync(indexHtml) || !fs.existsSync(serverJs)) {
    console.error('Build artifacts missing. Run `npm run build` first.');
    process.exit(1);
  }
}

ensureBuiltArtifacts();

const { createAppServer } = await import(pathToFileURL(path.join(SERVER_DIST_DIR, 'server.js')).href);
const { PushManager } = await import(pathToFileURL(path.join(SERVER_DIST_DIR, 'push-manager.js')).href);
const { clearTranscriptCaches, encodeClaudeProjectDir } = await import(
  pathToFileURL(path.join(SERVER_DIST_DIR, 'transcript-reader.js')).href
);

// ---------------------------------------------------------------------------
// Reusable Mock Herdr Client & Isolated Test Harness
// ---------------------------------------------------------------------------

class MockHerdrClient extends EventEmitter {
  constructor(initialSnapshot, paneContent = {}, options = {}) {
    super();
    this.connected = true;
    this.version = '0.9.1';
    this.protocol = 2;
    this.calls = [];
    this.snapshot = structuredClone(initialSnapshot);
    this.paneContent = structuredClone(paneContent);
    this.agentManifests = options.agentManifests ?? null;
    this.onCreateTab = options.onCreateTab ?? null;
    this.onStartAgent = options.onStartAgent ?? null;
    this.enableSendInput = options.enableSendInput ?? true;
    if (this.enableSendInput) {
      this.sendInput = async (paneId, opts) => {
        this.calls.push({ method: 'sendInput', args: [paneId, opts] });
      };
    }
  }

  isConnected() {
    return this.connected;
  }

  getVersionInfo() {
    return { version: this.version, protocol: this.protocol };
  }

  async ping() {
    this.calls.push({ method: 'ping', args: [] });
    return { ok: this.connected, version: this.version, protocol: this.protocol };
  }

  async getSnapshot() {
    this.calls.push({ method: 'getSnapshot', args: [] });
    return structuredClone(this.snapshot);
  }

  async readPane(paneId, opts) {
    this.calls.push({ method: 'readPane', args: [paneId, opts] });
    const entry = this.paneContent[paneId] ?? { ansi: '', clean: '' };
    return opts?.format === 'ansi' ? entry.ansi : entry.clean;
  }

  async sendKeys(paneId, keys) {
    this.calls.push({ method: 'sendKeys', args: [paneId, keys] });
  }

  async sendText(paneId, text) {
    this.calls.push({ method: 'sendText', args: [paneId, text] });
  }

  async promptAgent(paneId, text) {
    this.calls.push({ method: 'promptAgent', args: [paneId, text] });
  }

  async focusPane(paneId) {
    this.calls.push({ method: 'focusPane', args: [paneId] });
  }

  async splitPane(paneId, opts) {
    this.calls.push({ method: 'splitPane', args: [paneId, opts] });
    return { paneId: `split-${Date.now()}` };
  }

  async closePane(paneId) {
    this.calls.push({ method: 'closePane', args: [paneId] });
    this.snapshot.panes = this.snapshot.panes.filter((p) => (p.pane_id ?? p.id) !== paneId);
    this.snapshot.agents = this.snapshot.agents.filter((a) => a.pane_id !== paneId);
  }

  async renameTab(tabId, label) {
    this.calls.push({ method: 'renameTab', args: [tabId, label] });
    const tab = this.snapshot.tabs.find((t) => (t.tab_id ?? t.id) === tabId);
    if (tab) {
      tab.label = label;
    }
  }

  async renamePane(paneId, label) {
    this.calls.push({ method: 'renamePane', args: [paneId, label] });
    const pane = this.snapshot.panes.find((p) => (p.pane_id ?? p.id) === paneId);
    if (pane) {
      pane.label = label;
    }
  }

  async createTab(opts = {}) {
    this.calls.push({ method: 'createTab', args: [opts] });
    if (this.onCreateTab) {
      return this.onCreateTab(opts, this);
    }
    const id = `p-new-${this.snapshot.panes.length + 1}`;
    const tabId = `t-new-${this.snapshot.tabs.length + 1}`;
    const wsId = opts.workspace_id || this.snapshot.focused_workspace_id || this.snapshot.workspaces[0]?.workspace_id;
    this.snapshot.tabs.push({
      tab_id: tabId,
      workspace_id: wsId,
      number: this.snapshot.tabs.length + 1,
      label: opts.label || 'new-tab',
      focused: opts.focus ?? true,
      pane_count: 1,
    });
    this.snapshot.panes.push({
      pane_id: id,
      workspace_id: wsId,
      tab_id: tabId,
      focused: opts.focus ?? true,
      cwd: opts.cwd || '',
      agent_status: 'idle',
    });
    return { tabId, paneId: id };
  }

  async createWorkspace(opts = {}) {
    this.calls.push({ method: 'createWorkspace', args: [opts] });
    const wsId = `ws-${this.snapshot.workspaces.length + 1}`;
    const tabId = `t-ws-${this.snapshot.tabs.length + 1}`;
    const paneId = `p-ws-${this.snapshot.panes.length + 1}`;
    this.snapshot.workspaces.push({
      workspace_id: wsId,
      number: this.snapshot.workspaces.length + 1,
      label: opts.label || 'New Workspace',
      focused: true,
      pane_count: 1,
      tab_count: 1,
    });
    this.snapshot.tabs.push({
      tab_id: tabId,
      workspace_id: wsId,
      number: 1,
      label: opts.label || 'Tab 1',
      focused: true,
      pane_count: 1,
    });
    this.snapshot.panes.push({
      pane_id: paneId,
      workspace_id: wsId,
      tab_id: tabId,
      focused: true,
      cwd: opts.cwd || '',
      agent_status: 'idle',
    });
    return { workspaceId: wsId, tabId, paneId };
  }

  async startAgent(opts) {
    this.calls.push({ method: 'startAgent', args: [opts] });
    if (this.onStartAgent) {
      await this.onStartAgent(opts, this);
    }
  }

  async listAgentManifests() {
    this.calls.push({ method: 'listAgentManifests', args: [] });
    if (Array.isArray(this.agentManifests)) {
      return structuredClone(this.agentManifests);
    }
    return [
      { agent: 'claude' },
      { agent: 'codex' },
      { agent: 'copilot' },
    ];
  }

  startEventStream() {}
  stopEventStream() {}
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `herdr-e2e-${prefix}-`));
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

function writeClaudeSession(claudeProjectsDir, cwd, sessionId, lines) {
  const dir = ensureDir(path.join(claudeProjectsDir, encodeClaudeProjectDir(cwd)));
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(
    filePath,
    lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n',
    'utf8',
  );
  return filePath;
}

async function startIsolatedServer(
  tmpDir,
  { herdrClient, machines, transcriptReaderOptions, agentStartDelayMs = 5, token, paneStreamFactory,
    workMapProvider = async () => { throw new Error('No test work map'); },
    teachingProvider = async () => ({ questions: [] }) },
) {
  clearTranscriptCaches();
  const pushConfigPath = path.join(tmpDir, 'push.json');
  const archiveConfigPath = path.join(tmpDir, 'archived.json');
  const pushManager = new PushManager({
    configPath: pushConfigPath,
    sender: async () => {},
  });

  const app = createAppServer({
    host: '127.0.0.1',
    port: 0,
    token,
    herdrClient,
    machines,
    pushManager,
    archiveConfigPath,
    readCopilotUsage: async () => ({
      usedUsd: 24.25, limitUsd: 100, resetAt: Date.now() + 86400000, updatedAt: Date.now(),
    }),
    discoverMachines: false,
    autoConnectHerdr: false,
    staticDir: STATIC_DIR,
    pollFastMs: 60,
    pollIdleMs: 140,
    previewRefreshMs: 500,
    agentStartDelayMs,
    transcriptReaderOptions,
    paneStreamFactory,
    teachingProvider,
    workMapProvider,
  });

  const { host, port } = await app.start();
  return {
    app,
    baseUrl: `http://${host}:${port}`,
  };
}

async function createTrackedContext(browser, options = {}) {
  const context = await browser.newContext({
    viewport: MOBILE_VIEWPORT,
    ...options,
  });
  const errors = [];
  const attachErrorListeners = (page) => {
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error: ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => {
      errors.push(`pageerror: ${err?.message || String(err)}`);
    });
  };
  return {
    context,
    errors,
    async newPage() {
      const page = await context.newPage();
      attachErrorListeners(page);
      return page;
    },
    assertNoErrors() {
      assert.equal(
        errors.length,
        0,
        `Expected 0 console/page errors, got ${errors.length}:\n  - ${errors.join('\n  - ')}`,
      );
    },
  };
}

/** Option taps within 450 ms of a menu appearing or changing are ignored on purpose; wait past that. */
async function settleOptionTapGuard(page) {
  await page.waitForTimeout(500);
}

async function waitFor(fn, { timeout = 8000, interval = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(
    `Timed out waiting for ${label} after ${timeout}ms${lastErr ? `: ${lastErr.message}` : ''}`,
  );
}

// Stands in for `herdr terminal session control`: paints a frame, echoes keys, records the rest.
function createFakePaneStreams() {
  const streams = [];
  const factory = (opts) => {
    const outputListeners = [];
    const paint = (text) => {
      for (const listener of outputListeners) listener(text);
    };
    const stream = {
      opts,
      pid: 4100 + streams.length,
      command: `herdr terminal session control ${opts.paneId}`,
      inputs: [],
      sizes: [],
      scrolls: [],
      closed: false,
      onOutput: (listener) => outputListeners.push(listener),
      onEnd: () => {},
      write(data) {
        stream.inputs.push(data);
        paint(`\x1b[3;1HIN ${JSON.stringify(data)}`);
      },
      resize(cols, rows) {
        stream.sizes.push([cols, rows]);
      },
      scroll(direction, lines) {
        stream.scrolls.push([direction, lines]);
      },
      close() {
        stream.closed = true;
      },
    };
    streams.push(stream);
    setTimeout(() => paint(`\x1b[2J\x1b[1;1HSESSION ${opts.paneId} OPEN\r\n\ue0b6 user \ue0b0 \uea83 ~ \ue0b0 \uf00c \ue0b4`), 30);
    return stream;
  };
  return { streams, factory };
}

async function assertNoHorizontalOverflow(page, maxWidth) {
  const widths = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    widths.scrollWidth <= maxWidth,
    `Horizontal overflow detected: scrollWidth=${widths.scrollWidth} > maxWidth=${maxWidth} (clientWidth=${widths.clientWidth})`,
  );
  return widths;
}

async function getCardTitles(page) {
  return page.locator('aside [role="button"] h3').allTextContents();
}

async function assertSelectedOptionInView(option) {
  // Playwright visibility alone doesn't account for clipping by a scroll container.
  await waitFor(
    () => option.evaluate((row) => new Promise((resolve) => {
      const observer = new IntersectionObserver(([entry]) => {
        observer.disconnect();
        resolve(row.getAttribute('aria-selected') === 'true' && entry.intersectionRatio >= 0.99);
      });
      observer.observe(row);
    })),
    { label: 'keyboard-selected option fully in view' },
  );
}

// ---------------------------------------------------------------------------
// Suite 1: Default Recent ranking, Workspace tabs, Recent/Grouped toggle & Search
// ---------------------------------------------------------------------------

async function runSuite1(browser) {
  const tmpDir = makeTempDir('s1');
  let app = null;
  let ctx = null;
  try {
    const claudeProjectsDir = ensureDir(path.join(tmpDir, 'claude-projects'));
    const cwdNew = ensureDir(path.join(tmpDir, 'repos', 'api-gateway'));
    const cwdMid = ensureDir(path.join(tmpDir, 'repos', 'checkout-ui'));
    const cwdOld = ensureDir(path.join(tmpDir, 'repos', 'legacy-cache'));

    const now = Date.now();
    const ts1m = new Date(now - 60_000).toISOString();
    const ts15m = new Date(now - 15 * 60_000).toISOString();
    const ts3d = new Date(now - 3 * 86_400_000).toISOString();
    const tsNow = new Date(now).toISOString();

    writeClaudeSession(claudeProjectsDir, cwdNew, 'sess-new', [
      { type: 'user', uuid: 'u1', timestamp: ts1m, message: { content: 'Deploy api-gateway' } },
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: ts1m,
        message: { id: 'm1', content: [{ type: 'text', text: 'Gateway deployed cleanly.' }] },
      },
    ]);
    writeClaudeSession(claudeProjectsDir, cwdMid, 'sess-mid', [
      { type: 'user', uuid: 'u2', timestamp: ts15m, message: { content: 'Fix checkout cart' } },
      {
        type: 'assistant',
        uuid: 'a2',
        timestamp: ts15m,
        message: { id: 'm2', content: [{ type: 'text', text: 'Checkout UI totals fixed.' }] },
      },
    ]);
    // Last REAL message is 3 days ago, BUT append a brand-new cost-state line so file mtimeMs is NOW!
    writeClaudeSession(claudeProjectsDir, cwdOld, 'sess-old', [
      { type: 'user', uuid: 'u3', timestamp: ts3d, message: { content: 'Audit legacy cache' } },
      {
        type: 'assistant',
        uuid: 'a3',
        timestamp: ts3d,
        message: { id: 'm3', content: [{ type: 'text', text: 'Cache eviction policy audited.' }] },
      },
      { type: 'cost-state', timestamp: tsNow, totalCostUsd: 0.42 },
    ]);

    const snapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-old',
      focused_pane_id: 'p-old',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Backend', focused: true, pane_count: 2, tab_count: 2 },
        { workspace_id: 'ws-2', number: 2, label: 'Web App', focused: false, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { tab_id: 't-old', workspace_id: 'ws-1', number: 1, label: 'legacy-cache', focused: true, pane_count: 1 },
        { tab_id: 't-mid', workspace_id: 'ws-2', number: 1, label: 'checkout-ui', focused: false, pane_count: 1 },
        { tab_id: 't-new', workspace_id: 'ws-1', number: 2, label: 'api-gateway', focused: false, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-old',
          workspace_id: 'ws-1',
          tab_id: 't-old',
          focused: true,
          cwd: cwdOld,
          agent: 'claude',
          agent_status: 'idle',
          agent_session: { agent: 'claude', kind: 'id', value: 'sess-old' },
        },
        {
          pane_id: 'p-mid',
          workspace_id: 'ws-2',
          tab_id: 't-mid',
          focused: false,
          cwd: cwdMid,
          agent: 'claude',
          agent_status: 'idle',
          agent_session: { agent: 'claude', kind: 'id', value: 'sess-mid' },
        },
        {
          pane_id: 'p-new',
          terminal_id: 'terminal-1',
          workspace_id: 'ws-1',
          tab_id: 't-new',
          focused: false,
          cwd: cwdNew,
          agent: 'claude',
          agent_status: 'idle',
          agent_session: { agent: 'claude', kind: 'id', value: 'sess-new' },
        },
      ],
      agents: [
        { pane_id: 'p-old', kind: 'claude', status: 'idle' },
        { pane_id: 'p-mid', kind: 'claude', status: 'idle' },
        { pane_id: 'p-new', kind: 'claude', status: 'idle' },
      ],
    };

    const client = new MockHerdrClient(snapshot);
    const srv = await startIsolatedServer(tmpDir, {
      herdrClient: client,
      transcriptReaderOptions: { claudeProjectsDir },
    });
    app = srv.app;

    ctx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    const page = await ctx.newPage();
    await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });

    // Mobile keeps workspace order and sorts by recent activity within each group.
    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        return (
          titles.length === 3 &&
          titles[0] === 'api-gateway' &&
          titles[1] === 'legacy-cache' &&
          titles[2] === 'checkout-ui'
        );
      },
      { label: 'Backend sessions by recency, then Web App' },
    );

    // Verify legacy-cache displays '3d ago' and was NOT floated by cost-state mtime
    const oldCardText = await page.locator('aside [role="button"]', { hasText: 'legacy-cache' }).textContent();
    assert.ok(
      oldCardText && oldCardText.includes('3d ago'),
      `Expected legacy-cache card to show "3d ago", got: ${oldCardText}`,
    );

    const workspaces = page.getByRole('tablist', { name: 'Workspaces' });
    const statuses = page.getByRole('tablist', { name: 'Session status filters' });
    const tunnel = page.getByRole('button', { name: 'Remote Tunnel' });
    for (const control of [workspaces, statuses, tunnel]) assert.equal(await control.count(), 0);

    await page.setViewportSize(DESKTOP_VIEWPORT);
    await workspaces.waitFor();
    assert.deepEqual(await getCardTitles(page), ['api-gateway', 'checkout-ui', 'legacy-cache']);
    await workspaces.getByRole('tab', { name: /Web App/ }).click();
    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        return titles.length === 1 && titles[0] === 'checkout-ui';
      },
      { label: 'Web App tab filters to checkout-ui only' },
    );

    await workspaces.getByRole('tab', { name: /^All/ }).click();
    await waitFor(async () => (await getCardTitles(page)).length === 3, {
      label: 'All tab restores 3 cards',
    });

    await page.locator('aside button', { hasText: /^Recent$/ }).click();
    const sectionHeaders = await page.locator('aside section h2').allTextContents();
    assert.ok(
      sectionHeaders.includes('Backend') && sectionHeaders.includes('Web App'),
      `Expected Backend and Web App group headers, got: ${JSON.stringify(sectionHeaders)}`,
    );

    // Neither an open desktop dialog nor saved grouping and filters should leak onto mobile.
    await statuses.getByRole('tab', { name: /Done/ }).click();
    await tunnel.click();
    const remoteAccess = page.getByRole('dialog', { name: 'Remote access' });
    await remoteAccess.waitFor();
    await page.setViewportSize(MOBILE_VIEWPORT);
    await remoteAccess.waitFor({ state: 'detached' });
    await waitFor(async () => (await getCardTitles(page)).length === 3, {
      label: 'mobile restores all non-archived sessions',
    });
    assert.deepEqual(await page.locator('aside section h2').allTextContents(), ['Backend', 'Web App']);
    const backend = page.locator('aside button[aria-expanded]', { hasText: 'Backend' });
    await backend.click();
    await page.reload({ waitUntil: 'networkidle' });
    await backend.waitFor();
    assert.equal(await backend.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(await getCardTitles(page), ['checkout-ui']);

    // Search replaces the mobile toolbar without shifting the list.
    const firstTitle = page.locator('aside h3').first();
    const beforeSearch = await firstTitle.boundingBox();
    await page.locator('button[aria-label="Search sessions"]').click();
    const searchInput = page.getByRole('searchbox', { name: 'Search sessions' });
    await searchInput.waitFor({ state: 'visible' });
    assert.equal((await firstTitle.boundingBox()).y, beforeSearch.y);
    assert.equal(await page.locator('aside h1').isVisible(), false);
    await searchInput.fill('legacy');
    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        return titles.length === 1 && titles[0] === 'legacy-cache';
      },
      { label: 'search filters to legacy-cache' },
    );
    assert.equal(await page.locator('aside section h2').count(), 0);
    await page.locator('aside .session-row').getByText('Backend', { exact: true }).waitFor();
    await page.locator('button[aria-label="Clear search"]').click();
    await backend.waitFor();
    assert.deepEqual(await getCardTitles(page), ['checkout-ui']);

    assert.ok(await searchInput.evaluate(el => document.activeElement === el));
    await page.getByRole('button', { name: 'Cancel search' }).click();
    assert.ok(await page.locator('aside h1').isVisible());
    assert.equal(await searchInput.count(), 0);
    await backend.click();

    // The terminal stays open and still has a title and history after the agent exits.
    const previousAgents = client.snapshot.agents;
    client.snapshot.agents = previousAgents.filter((a) => a.pane_id !== 'p-mid');
    client.emit('event', { type: 'snapshot_refresh' });
    await waitFor(async () => (await getCardTitles(page)).length === 2, { label: 'agent exited' });
    assert.ok(!(await getCardTitles(page)).includes('checkout-ui'));
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await page.locator('aside h3', { hasText: 'checkout-ui' }).waitFor();
    await page.setViewportSize(MOBILE_VIEWPORT);
    await page.locator('aside h3', { hasText: 'checkout-ui' }).waitFor({ state: 'detached' });
    client.snapshot.agents = previousAgents;
    client.emit('event', { type: 'snapshot_refresh' });
    await page.locator('aside h3', { hasText: 'checkout-ui' }).waitFor();

    // Make the switcher scroll without disturbing the ranking fixture above.
    for (let i = 1; i <= 10; i++) {
      const { paneId } = await client.createTab({ label: `Extra ${i}`, cwd: tmpDir });
      client.snapshot.agents.push({ pane_id: paneId, kind: 'codex', status: 'idle' });
    }
    client.emit('event', { type: 'snapshot_refresh' });
    await page.locator('aside h3', { hasText: 'Extra 10' }).waitFor();
    const switcher = page.getByRole('dialog', { name: 'Quick switcher' });
    const jump = switcher.getByPlaceholder('Jump to session, agent, or folder...');
    const options = switcher.getByRole('option');
    await page.keyboard.press('Control+k');
    await jump.dispatchEvent('keydown', { key: 'ArrowDown', isComposing: true });
    await jump.press('ArrowUp');
    await assertSelectedOptionInView(options.last());
    await jump.press('ArrowDown');
    await assertSelectedOptionInView(options.first());
    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);

    await jump.fill('checkout-ui');
    await jump.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.ok(await switcher.isVisible(), 'IME confirmation must not select a session');
    await jump.press('Tab');
    const close = switcher.getByRole('button', { name: 'Close quick switcher' });
    assert.ok(await close.evaluate((el) => document.activeElement === el), 'Tab should focus Close');
    await page.keyboard.press('Enter');
    await switcher.waitFor({ state: 'hidden' });
    assert.ok(await page.locator('aside').isVisible(), 'Enter on Close must not open checkout-ui');

    await page.keyboard.press('Control+k');
    await jump.fill('api-gateway');
    await jump.press('Enter');
    await page.locator('main header h2', { hasText: 'api-gateway' }).waitFor();

    // Complete A's upload only after B is active, without writing an actual upload.
    let upload;
    await page.route('**/api/upload', (route) => { upload = route; });
    const back = page.getByRole('button', { name: 'Back to sessions' });
    const composer = page.locator('main textarea');
    const send = page.getByRole('button', { name: 'Send message' });
    const attachment = page.getByRole('button', { name: 'Remove draft.png' });
    const buffer = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
    await composer.fill('gateway draft');
    await page.locator('main input[type="file"]').setInputFiles({ name: 'draft.png', mimeType: 'image/png', buffer });
    await waitFor(() => upload, { label: 'intercepted draft upload' });
    await back.click();

    // A transient empty snapshot must not discard drafts or their pending uploads.
    const populated = client.snapshot;
    client.snapshot = { ...populated, panes: [], agents: [] };
    client.emit('event', { type: 'snapshot_refresh' });
    await page.locator('aside').getByText('No active sessions', { exact: true }).waitFor();
    client.snapshot = populated;
    client.emit('event', { type: 'snapshot_refresh' });
    await page.locator('aside h3', { hasText: 'checkout-ui' }).click();
    await page.locator('main header h2', { hasText: 'checkout-ui' }).waitFor();
    assert.ok(await page.getByRole('button', { name: 'Attach photo or screenshot' }).isEnabled());
    await upload.fulfill({
      json: {
        ok: true, name: 'draft.png', path: path.join(tmpDir, 'draft.png'),
        size: buffer.length, url: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
      },
    });
    await (await upload.request().response()).finished();
    assert.equal(await composer.inputValue(), '');
    assert.ok(await send.isDisabled(), 'An empty second session must not be sendable');
    assert.equal(await attachment.count(), 0, 'Late attachment leaked into checkout-ui');
    await back.click();
    await page.locator('aside h3', { hasText: 'api-gateway' }).click();
    await attachment.waitFor({ state: 'visible' });
    assert.equal(await composer.inputValue(), 'gateway draft');
    assert.ok(await send.isEnabled());

    // Reload keeps the right draft, including references to completed uploads.
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('aside h3', { hasText: 'api-gateway' }).click();
    await attachment.waitFor();
    assert.equal(await composer.inputValue(), 'gateway draft');
    let rejectSend;
    client.promptAgent = () => new Promise((_, reject) => { rejectSend = reject; });
    await send.click();
    await waitFor(() => Boolean(rejectSend), { label: 'Herdr received the pending message' });
    assert.equal(await composer.inputValue(), 'gateway draft');
    assert.ok(await send.isDisabled());
    ctx.assertNoErrors();
    const failure = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/pane/p-new/prompt' && response.status() === 500
    );
    rejectSend(new Error('Mock delivery failed'));
    assert.match(await (await failure).text(), /Mock delivery failed/);
    await page.getByRole('alert').filter({ hasText: 'not confirmed' }).waitFor();
    // Chromium logs the deliberately rejected POST as a network error.
    if (/^console.error: Failed to load resource: .*status of 500\b/.test(ctx.errors[0])) ctx.errors.shift();
    assert.equal(await composer.inputValue(), 'gateway draft');
    assert.ok(await attachment.isVisible());
    await attachment.click();
    let acceptSend;
    client.promptAgent = () => new Promise((resolve) => { acceptSend = resolve; });
    await send.click();
    await waitFor(() => Boolean(acceptSend), { label: 'retry is in flight' });
    await composer.fill('next draft');
    acceptSend();
    await waitFor(() => send.isEnabled(), { label: 'new draft can be sent after the previous ACK' });
    assert.ok(await send.locator('svg.lucide-arrow-up').isVisible());
    assert.equal(await page.locator('.reply-tools span:not(.sr-only)').filter({ hasText: 'Sent to Herdr' }).count(), 0);
    assert.equal(await composer.inputValue(), 'next draft', 'Acknowledging an older message must not erase new edits');
    client.promptAgent = async () => {};
    await send.click();
    await waitFor(async () => !(await composer.inputValue()), { label: 'confirmed message cleared' });
    await composer.fill('belongs to terminal-1');

    // Unlike a transient disconnect, a replacement terminal can reuse the old pane ID.
    client.snapshot.panes.find((p) => p.pane_id === 'p-new').terminal_id = 'terminal-2';
    client.snapshot.tabs.find((t) => t.tab_id === 't-new').label = 'replacement-terminal';
    client.emit('event', { type: 'snapshot_refresh' });
    await page.locator('aside h3', { hasText: 'replacement-terminal' }).click();
    await page.locator('main header h2', { hasText: 'replacement-terminal' }).waitFor();
    assert.equal(await composer.inputValue(), '');
    assert.equal(await attachment.count(), 0, 'Replacement terminal inherited the prior image');
    assert.ok(await send.isDisabled());
    await client.closePane('p-new');
    client.emit('event', { type: 'snapshot_refresh' });
    await page.locator('aside').waitFor({ state: 'visible' });
    assert.equal(await page.locator('main').isVisible(), false, 'An external close must not navigate to a different conversation');

    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 2: Archive, Undo toast, idle->blocked auto-restore, blocked stays archived, Rename, 2-tap Close
// ---------------------------------------------------------------------------

async function runSuite2(browser) {
  const tmpDir = makeTempDir('s2');
  let app = null;
  let ctx = null;
  try {
    const cwdNew = ensureDir(path.join(tmpDir, 'repos', 'api-gateway'));
    const cwdMid = ensureDir(path.join(tmpDir, 'repos', 'checkout-ui'));

    const snapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-new',
      focused_pane_id: 'p-new',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Backend', focused: true, pane_count: 2, tab_count: 2 },
      ],
      tabs: [
        { tab_id: 't-new', workspace_id: 'ws-1', number: 1, label: 'api-gateway', focused: true, pane_count: 1 },
        { tab_id: 't-mid', workspace_id: 'ws-1', number: 2, label: 'checkout-ui', focused: false, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-new',
          workspace_id: 'ws-1',
          tab_id: 't-new',
          focused: true,
          cwd: cwdNew,
          agent: 'claude',
          agent_status: 'idle',
        },
        {
          pane_id: 'p-mid',
          workspace_id: 'ws-1',
          tab_id: 't-mid',
          focused: false,
          cwd: cwdMid,
          agent: 'claude',
          agent_status: 'idle',
        },
      ],
      agents: [
        { pane_id: 'p-new', kind: 'claude', status: 'idle' },
        { pane_id: 'p-mid', kind: 'claude', status: 'idle' },
      ],
    };

    const client = new MockHerdrClient(snapshot, {
      'p-new': { ansi: 'Ready', clean: 'Ready' },
      'p-mid': { ansi: 'Idle', clean: 'Idle' },
    });

    const srv = await startIsolatedServer(tmpDir, { herdrClient: client });
    app = srv.app;

    ctx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    const page = await ctx.newPage();
    const [socket] = await Promise.all([
      page.waitForEvent('websocket', (ws) => new URL(ws.url()).pathname === '/ws/herdr'),
      page.goto(srv.baseUrl, { waitUntil: 'networkidle' }),
    ]);

    await waitFor(async () => (await getCardTitles(page)).length === 2, {
      label: 'initial 2 cards',
    });

    // Right-click on p-mid (checkout-ui) -> Archive
    const midCard = page.locator('aside [role="button"]', { hasText: 'checkout-ui' });
    await midCard.click({ button: 'right' });
    const actionSheet = page.locator('[role="dialog"][aria-label="Session actions"]');
    await actionSheet.waitFor({ state: 'visible' });
    const archiveUrl = '**/api/panes/*/archive';
    const gatewayUrl = `${srv.baseUrl}/api/panes/p-new/archive`;
    const afterPaint = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const settleArchive = async (trigger, expectedIds) => {
      const [response] = await Promise.all([page.waitForResponse(archiveUrl), trigger()]);
      assert.deepEqual((await response.json()).archivedPaneIds, expectedIds);
      await afterPaint();
    };
    await settleArchive(() => actionSheet.getByRole('button', { name: /Archive Session/ }).click(), ['p-mid']);

    // Disappears from All, Undo toast visible
    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        return titles.length === 1 && titles[0] === 'api-gateway';
      },
      { label: 'checkout-ui removed from All after archiving' },
    );
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await undo.waitFor({ state: 'visible' });

    // The server restores first, but its HTTP response arrives after the next Undo re-archives.
    let releaseRestore;
    let releaseArchive;
    await page.route(archiveUrl, async (route) => {
      if (route.request().postDataJSON().archived) {
        releaseArchive = () => route.continue();
        return;
      }
      const response = await route.fetch();
      releaseRestore = () => route.fulfill({ response });
    });
    try {
      await undo.click();
      await waitFor(() => releaseRestore, { label: 'server processed restore of checkout-ui' });
      await midCard.waitFor({ state: 'visible' });
      await undo.click();
      await waitFor(() => releaseArchive, { label: 'pending re-archive of checkout-ui' });
      await midCard.waitFor({ state: 'hidden' });

      // Another client toggles p-new. Its broadcasts still see p-mid as restored.
      const gateway = page.locator('aside h3', { hasText: 'api-gateway' });
      for (const archived of [true, false]) {
        const other = await page.request.post(gatewayUrl, { data: { archived } });
        assert.ok(other.ok());
        await gateway.waitFor({ state: archived ? 'hidden' : 'visible' });
        assert.equal(await midCard.count(), 0, 'Broadcast overrode the pending re-archive');
      }
      await settleArchive(releaseArchive, ['p-mid']);
      await midCard.waitFor({ state: 'hidden' });
      await settleArchive(releaseRestore, []);
    } finally {
      await page.unroute(archiveUrl);
    }
    assert.deepEqual(app.archiveManager.getArchived('local'), ['p-mid']);
    assert.deepEqual(await getCardTitles(page), ['api-gateway'], 'Late restore response undid the newer archive');

    // The pending overlay may hide another client's restore, so observe both server broadcasts.
    const gatewayChanged = (archived) => socket.waitForEvent('framereceived', ({ payload }) => {
      const msg = JSON.parse(String(payload));
      return msg.type === 'archived_changed' && msg.archivedPaneIds.includes('p-new') === archived;
    });
    let heldArchive;
    await page.route(gatewayUrl, (route) => { heldArchive = route; }, { times: 1 });
    await page.locator('aside h3', { hasText: 'api-gateway' }).click({ button: 'right' });
    await actionSheet.getByRole('button', { name: /Archive Session/ }).click();
    await waitFor(() => heldArchive, { label: 'intercepted api-gateway archive' });
    const [, stale] = await Promise.all([gatewayChanged(true), heldArchive.fetch()]);
    await Promise.all([gatewayChanged(false), page.request.post(gatewayUrl, { data: { archived: false } })]);
    await afterPaint();
    await settleArchive(() => heldArchive.fulfill({ response: stale }), ['p-mid', 'p-new']);
    assert.deepEqual(app.archiveManager.getArchived('local'), ['p-mid']);
    assert.deepEqual(await getCardTitles(page), ['api-gateway'], 'Late archive overwrote a newer client restore');

    await page.getByRole('button', { name: 'Archived sessions' }).click();
    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        return titles.length === 1 && titles[0] === 'checkout-ui';
      },
      { label: 'Archived tab shows checkout-ui' },
    );
    await page.locator('button[aria-label="Restore checkout-ui"]').waitFor({ state: 'visible' });

    await page.getByRole('button', { name: 'View active sessions' }).click();
    await waitFor(async () => (await getCardTitles(page)).length === 1, {
      label: 'All tab shows 1 active card',
    });

    // Simulate p-mid transitioning idle -> blocked -> auto-restores into All!
    client.snapshot.panes[1].agent_status = 'blocked';
    client.snapshot.agents[1].status = 'blocked';
    client.emit('event', { type: 'agent_status_changed', pane_id: 'p-mid' });

    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        return titles.includes('checkout-ui') && titles.includes('api-gateway');
      },
      { label: 'checkout-ui auto-restored on idle -> blocked' },
    );

    // Deliberately archive p-mid while ALREADY blocked -> trigger snapshot refresh -> MUST stay archived!
    await page.locator('aside [role="button"]', { hasText: 'checkout-ui' }).click({ button: 'right' });
    await actionSheet.waitFor({ state: 'visible' });
    await actionSheet.getByRole('button', { name: /Archive Session/ }).click();

    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        return titles.length === 1 && titles[0] === 'api-gateway';
      },
      { label: 'already-blocked checkout-ui archived' },
    );

    // Emit multiple snapshot refreshes while still blocked
    client.emit('event', { type: 'snapshot_refresh' });
    await page.waitForTimeout(250);
    client.emit('event', { type: 'snapshot_refresh' });
    await page.waitForTimeout(250);

    const titlesAfterRefresh = await getCardTitles(page);
    assert.deepEqual(
      titlesAfterRefresh,
      ['api-gateway'],
      `Already-blocked archived pane bounced back into All: ${JSON.stringify(titlesAfterRefresh)}`,
    );

    // Open Action Sheet on p-new -> inline Rename to 'Gateway v2'
    await page.locator('aside h3', { hasText: 'api-gateway' }).click({ button: 'right' });
    await actionSheet.waitFor({ state: 'visible' });
    await actionSheet.getByRole('button', { name: /Rename Session/ }).click();
    const renameInput = actionSheet.locator('input[placeholder="Session title"]');
    await renameInput.waitFor({ state: 'visible' });
    await renameInput.fill('Gateway v2');
    await actionSheet.getByRole('button', { name: 'Save' }).click();

    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        return titles.includes('Gateway v2');
      },
      { label: 'card updated to Gateway v2' },
    );
    const renameCalls = client.calls.filter((c) => c.method === 'renameTab');
    assert.ok(
      renameCalls.some((c) => c.args[0] === 't-new' && c.args[1] === 'Gateway v2'),
      `Expected renameTab('t-new', 'Gateway v2'), got: ${JSON.stringify(renameCalls)}`,
    );

    // Closing a running session belongs to the list and requires confirmation.
    await page.locator('aside h3', { hasText: 'Gateway v2' }).click({ button: 'right' });
    await actionSheet.getByRole('button', { name: /Close Session in Herdr/ }).click();
    const confirmBtn = actionSheet.getByRole('button', { name: /Tap again to terminate terminal/ });
    await confirmBtn.waitFor({ state: 'visible' });
    assert.equal(
      client.calls.filter((c) => c.method === 'closePane').length,
      0,
      'closePane must NOT be called on 1st tap',
    );

    // 2nd tap calls closePane
    await confirmBtn.click();
    await waitFor(
      () => client.calls.some((c) => c.method === 'closePane' && c.args[0] === 'p-new'),
      { label: 'closePane called on 2nd tap' },
    );
    await waitFor(async () => (await getCardTitles(page)).length === 0, {
      label: 'Gateway v2 removed after closePane',
    });

    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 3: Dynamic 22+ Herdr Agents, More agents search & Custom CLI, Folder stability (>3s), & 450px iOS Keyboard Viewport
// ---------------------------------------------------------------------------

async function runSuite3(browser) {
  const tmpDir = makeTempDir('s3');
  let app = null;
  let ctx = null;
  try {
    const cwdAlpha = ensureDir(path.join(tmpDir, 'repos', 'alpha-app'));
    const cwdBeta = ensureDir(path.join(tmpDir, 'repos', 'beta-service'));

    const manifests = [
      'claude',
      'codex',
      'copilot',
      'gemini',
      'opencode',
      'cursor',
      'kimi',
      'qwen',
      'grok',
      'devin',
      'cline',
      'droid',
      'amp',
      'nova-agent',
    ].map((agent) => ({ agent, source: 'builtin' }));

    const snapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-1',
      focused_pane_id: 'p-1',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Main', focused: true, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { tab_id: 't-1', workspace_id: 'ws-1', number: 1, label: 'alpha-app', focused: true, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-1',
          workspace_id: 'ws-1',
          tab_id: 't-1',
          focused: true,
          cwd: cwdAlpha,
          agent: 'claude',
          agent_status: 'idle',
        },
      ],
      agents: [{ pane_id: 'p-1', kind: 'claude', status: 'idle' }],
    };

    const client = new MockHerdrClient(snapshot, { 'p-1': { ansi: 'Ready', clean: 'Ready' } }, {
      agentManifests: manifests,
    });
    const srv = await startIsolatedServer(tmpDir, { herdrClient: client });
    app = srv.app;

    // Verify GET /api/agents directly includes all mocked manifests
    const agentsRes = await fetch(`${srv.baseUrl}/api/agents`);
    assert.equal(agentsRes.status, 200);
    const agentsJson = await agentsRes.json();
    const agentIds = agentsJson.agents.map((a) => a.id);
    for (const id of ['claude', 'codex', 'copilot', 'gemini', 'opencode', 'cursor', 'kimi', 'qwen', 'grok', 'devin', 'nova-agent']) {
      assert.ok(agentIds.includes(id), `Expected GET /api/agents to include "${id}"`);
    }

    ctx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    // Install controllable visualViewport mock + window.scrollTo spy BEFORE page scripts run
    await ctx.context.addInitScript(() => {
      const listeners = { resize: new Set(), scroll: new Set() };
      const state = { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 };
      const mockVV = {
        get width() { return state.width; },
        get height() { return state.height; },
        get offsetTop() { return state.offsetTop; },
        get offsetLeft() { return state.offsetLeft; },
        get pageTop() { return state.offsetTop; },
        get pageLeft() { return state.offsetLeft; },
        get scale() { return state.scale; },
        addEventListener(type, fn) { listeners[type]?.add(fn); },
        removeEventListener(type, fn) { listeners[type]?.delete(fn); },
      };
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        get: () => mockVV,
      });
      window.__setMockVV = (height, offsetTop = 0) => {
        state.height = height;
        state.offsetTop = offsetTop;
        for (const fn of listeners.resize) fn(new Event('resize'));
        for (const fn of listeners.scroll) fn(new Event('scroll'));
      };
      window.__scrollToCalls = 0;
      const origScrollTo = window.scrollTo.bind(window);
      window.scrollTo = (...args) => {
        window.__scrollToCalls += 1;
        return origScrollTo(...args);
      };
    });

    const page = await ctx.newPage();
    // The first socket remains open but stops delivering snapshots after Launch.
    let stalled = false;
    let connections = 0;
    let resubscribed = false;
    await page.routeWebSocket('**/ws/herdr*', (ws) => {
      const first = ++connections === 1;
      const server = ws.connectToServer();
      server.onMessage((data) => {
        if (!first || !stalled) ws.send(data);
      });
      ws.onMessage((data) => {
        const message = JSON.parse(data);
        if (!first && message.type === 'subscribe_pane' && message.paneId === 'p-new') resubscribed = true;
        server.send(data);
      });
    });
    await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });

    // Open New Session modal
    await page.locator('aside header button[aria-label="New Session"]').click();
    const modal = page.locator('.modal-viewport > div');
    await modal.waitFor({ state: 'visible' });

    const launch = modal.locator('button[type="submit"]');
    await launch.getByText('Launch Codex CLI', { exact: true }).waitFor();
    await modal.locator('summary', { hasText: 'Agent' }).click();
    // Verify primary grid + More agents button
    await modal.locator('button[type="button"]', { hasText: 'Claude Code' }).waitFor({ state: 'visible' });
    const moreBtn = modal.locator('button[type="button"]', { hasText: /More agents \(\d+\)/ });
    await moreBtn.waitFor({ state: 'visible' });

    // Expand More agents
    await moreBtn.click();
    const filterInput = modal.locator('input[placeholder="Filter agents…"]');
    await filterInput.waitFor({ state: 'visible' });

    // Test Custom CLI command input first
    const customInput = modal.locator('input[placeholder="e.g. aider or goose"]');
    await customInput.fill('aider');
    await waitFor(
      async () => (await modal.locator('button[type="submit"]').textContent())?.includes('Launch Aider'),
      { label: 'Custom CLI updates CTA to Launch Aider' },
    );
    await customInput.fill('');

    // Filter for gemini and select Gemini CLI (works whether gemini is in More agents or promoted if installed locally)
    const geminiInDrawer = (await modal.locator('button[type="button"]', { hasText: 'Gemini CLI' }).count()) > 0;
    if (geminiInDrawer) {
      await filterInput.fill('gemini');
      const filteredGemini = modal.locator('button[type="button"]', { hasText: 'Gemini CLI' }).first();
      await filteredGemini.waitFor({ state: 'visible' });
      await filteredGemini.click();
    } else {
      await filterInput.fill('nova');
      await modal.locator('button[type="button"]', { hasText: 'Nova Agent' }).click();
      await modal.locator('button[type="button"]', { hasText: 'Gemini CLI' }).first().click();
    }

    await waitFor(
      async () => (await modal.locator('button[type="submit"]').textContent())?.includes('Launch Gemini CLI'),
      { label: 'Launch CTA updates to Launch Gemini CLI' },
    );

    // Collapse More agents drawer so folder + name inputs are comfortably positioned
    await moreBtn.click();

    // Pick beta-service folder chip & verify stability for >3.1s across live snapshot updates
    await modal.locator('summary', { hasText: 'Folder' }).click();
    const betaChip = modal.locator('button', { hasText: 'beta-service' });
    await betaChip.waitFor({ state: 'visible' });
    await betaChip.click();

    const cwdInput = modal.locator('input[placeholder*="Custom folder path"]');
    assert.equal(await cwdInput.inputValue(), cwdBeta);

    for (let i = 0; i < 4; i++) {
      await page.waitForTimeout(800);
      client.emit('event', { type: 'pane_updated', seq: i + 1 });
    }
    assert.equal(
      await cwdInput.inputValue(),
      cwdBeta,
      'Selected folder input must NEVER reset across live snapshot updates (>3.1s)',
    );

    // Simulate 450px iOS keyboard viewport + 5 IME resize/scroll jitters while focusing Session name
    await page.evaluate(() => {
      window.__scrollToCalls = 0;
    });
    await modal.locator('summary', { hasText: 'More options' }).click();
    assert.equal(await modal.getByRole('button', { name: 'Split', exact: true }).count(), 0);
    const nameInput = modal.locator('input[placeholder="Session name (optional)"]');
    assert.equal(await modal.getByLabel('CLI arguments').inputValue(), '', 'Gemini must not inherit Codex flags');
    await nameInput.focus();

    const jitters = [
      [450, 0],
      [451, 1],
      [450, 0],
      [449, 0],
      [450, 1],
    ];
    for (const [h, top] of jitters) {
      await page.evaluate(([vh, vt]) => window.__setMockVV(vh, vt), [h, top]);
      await page.waitForTimeout(30);
    }
    await nameInput.type('Sprint Review');
    await page.waitForTimeout(250);

    const modalBox = await modal.boundingBox();
    const inputBox = await nameInput.boundingBox();
    const scrollToCalls = await page.evaluate(() => window.__scrollToCalls);

    assert.ok(modalBox && modalBox.height <= 460, `Expected modal height <= 460px, got ${modalBox?.height}`);
    assert.ok(
      inputBox && inputBox.y >= 0 && inputBox.y + inputBox.height <= 465,
      `Expected focused input inside 0..465px, got y=${inputBox?.y}, bottom=${inputBox ? inputBox.y + inputBox.height : 'null'}`,
    );
    assert.equal(scrollToCalls, 0, `Expected window.scrollTo called 0 times during typing, got ${scrollToCalls}`);

    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    await modal.getByRole('button', { name: 'Close sheet' }).click();
    await page.locator('aside header button[aria-label="New Session"]').click();
    stalled = true;
    let reads = 0;
    await page.route('**/api/snapshot*', (route) => {
      if (++reads === 1) return route.fulfill({ json: { snapshot: client.snapshot, previews: {} } });
      return route.continue();
    });
    await page.route('**/api/session/create', (route) =>
      route.fulfill({ json: { ok: true, paneId: 'p-new', agentStarted: true } })
    );
    const [request] = await Promise.all([
      page.waitForRequest('**/api/session/create'),
      modal.getByRole('button', { name: 'Launch Codex CLI' }).click(),
    ]);
    const payload = request.postDataJSON();
    assert.equal(payload.agentKind, 'codex');
    assert.deepEqual(payload.args, expectedArgs(buildEnv.VITE_CODEX_ARGS));
    assert.equal(payload.mode, 'tab');
    assert.equal(payload.cwd, cwdAlpha);
    assert.equal(payload.workspaceId, 'ws-1');
    assert.equal(payload.label, undefined);
    await modal.waitFor({ state: 'hidden' });
    const input = page.locator('main textarea');
    await input.fill('Keep this draft');
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    assert.ok(await send.isDisabled());
    assert.doesNotMatch(await page.locator('main header h2').innerText(), /Herdr TUI/);
    await waitFor(() => reads > 0, { label: 'check pending pane independently of the open socket' });
    client.snapshot.panes.push({
      ...snapshot.panes[0], pane_id: 'p-new', terminal_id: 'term-new', agent: 'codex',
    });
    client.snapshot.agents.push({ pane_id: 'p-new', kind: 'codex', status: 'idle' });
    client.emit('event', { type: 'snapshot_refresh' });
    await waitFor(() => send.isEnabled(), { label: 'new Codex pane connected' });
    await waitFor(() => resubscribed, { label: 'live output resubscribed to the new pane' });
    assert.equal(await input.inputValue(), 'Keep this draft');
    assert.ok(await input.evaluate((el) => document.activeElement === el));
    await page.route('**/api/pane/p-new/prompt*', route => route.fulfill({ json: { ok: true } }));
    const [sent] = await Promise.all([page.waitForRequest('**/api/pane/p-new/prompt*'), send.click()]);
    assert.equal(sent.postDataJSON().text, 'Keep this draft');
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Mobile session placement with the desktop focused on an automation workspace
// ---------------------------------------------------------------------------

async function runWorkspacePlacement(browser) {
  const tmpDir = makeTempDir('workspace-placement');
  let app = null;
  let ctx = null;
  try {
    const personal = ensureDir(path.join(tmpDir, 'personal'));
    const project = ensureDir(path.join(tmpDir, 'project-src'));
    const automation = ensureDir(path.join(tmpDir, 'automation'));
    const client = new MockHerdrClient({
      version: '0.9.1', protocol: 2,
      focused_workspace_id: 'ws-auto', focused_tab_id: 't-auto', focused_pane_id: 'p-auto',
      workspaces: [
        { workspace_id: 'ws-home', number: 1, label: 'Personal', focused: false, pane_count: 1, tab_count: 1 },
        { workspace_id: 'ws-auto', number: 2, label: 'WorkAgent', focused: true, pane_count: 1, tab_count: 1 },
        { workspace_id: 'ws-project', number: 3, label: 'Project', focused: false, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { workspace_id: 'ws-auto', tab_id: 't-auto', number: 1, label: 'Bot', focused: true, pane_count: 1 },
        { workspace_id: 'ws-home', tab_id: 't-home', number: 1, label: 'Notes', focused: false, pane_count: 1 },
        { workspace_id: 'ws-project', tab_id: 't-project', number: 1, label: 'Docs', focused: false, pane_count: 1 },
      ],
      panes: [
        { workspace_id: 'ws-auto', tab_id: 't-auto', pane_id: 'p-auto', focused: true, cwd: automation },
        { workspace_id: 'ws-home', tab_id: 't-home', pane_id: 'p-home', focused: false, cwd: personal },
        { workspace_id: 'ws-project', tab_id: 't-project', pane_id: 'p-project', focused: false, cwd: project },
      ],
      agents: [
        { pane_id: 'p-auto', kind: 'codex', status: 'idle' },
        { pane_id: 'p-home', kind: 'codex', status: 'idle' },
        { pane_id: 'p-project', kind: 'codex', status: 'idle' },
      ],
    });
    const srv = await startIsolatedServer(tmpDir, { herdrClient: client });
    app = srv.app;
    ctx = await createTrackedContext(browser);
    const page = await ctx.newPage();
    await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });
    const open = page.locator('aside header button[aria-label="New Session"]');
    const modal = page.getByRole('dialog', { name: 'New session' });
    const folder = modal.locator('summary', { hasText: 'Folder' });
    const more = modal.locator('summary', { hasText: 'More options' });
    const target = modal.getByLabel('Target workspace');
    const launch = async (workspaceId, cwd) => {
      await more.click();
      const title = `Launch in ${workspaceId}`;
      await modal.getByLabel('Session name').fill(title);
      const [request] = await Promise.all([
        page.waitForRequest('**/api/session/create'),
        modal.getByRole('button', { name: 'Launch Codex CLI' }).click(),
      ]);
      assert.equal(request.postDataJSON().workspaceId, workspaceId);
      await modal.waitFor({ state: 'hidden' });
      await page.locator('main header h2', { hasText: title }).waitFor();
      const opts = client.calls.findLast(c => c.method === 'createTab').args[0];
      assert.equal(opts.workspace_id, workspaceId);
      assert.equal(opts.cwd, cwd);
      assert.equal(opts.focus, false);
      assert.ok(!client.calls.some(c => c.method === 'focusPane'));
      await page.getByRole('button', { name: 'Back to sessions' }).click();
    };

    await open.click();
    await more.getByText('New tab in Personal').waitFor();
    assert.equal(await modal.getByLabel('Folder path').inputValue(), personal);
    await folder.click();
    await modal.getByRole('button', { name: 'project-src', exact: true }).click();
    await more.getByText('New tab in Project').waitFor();
    await modal.getByRole('button', { name: 'personal', exact: true }).click();
    await launch('ws-home', personal);

    await open.click();
    await folder.click();
    await modal.getByLabel('Folder path').fill(project);
    await launch('ws-project', project);

    await open.click();
    await more.click();
    await target.selectOption('ws-auto');
    await folder.click();
    await modal.getByLabel('Folder path').fill(project);
    await more.getByText('New tab in WorkAgent').waitFor();
    await launch('ws-auto', project);

    await page.getByRole('button', { name: 'New session in Project' }).click();
    await more.click();
    assert.equal(await target.inputValue(), 'ws-project');
    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 4: Empty sessions without shell output & Universal Markdown Fallback
// ---------------------------------------------------------------------------

async function runSuite4(browser) {
  const tmpDir = makeTempDir('s4');
  let app = null;
  let ctx = null;
  try {
    const cwdDemo = ensureDir(path.join(tmpDir, 'repos', 'demo-app'));
    const cwdGemini = ensureDir(path.join(tmpDir, 'repos', 'gemini-lab'));
    const cwdGeminiFresh = ensureDir(path.join(tmpDir, 'repos', 'demo'));
    const isolatedGeminiDir = ensureDir(path.join(tmpDir, 'gemini-home'));

    const snapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-gemini',
      focused_pane_id: 'p-gemini',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Lab', focused: true, pane_count: 2, tab_count: 2 },
      ],
      tabs: [
        { tab_id: 't-gemini', workspace_id: 'ws-1', number: 1, label: 'gemini-lab', focused: true, pane_count: 1 },
        { tab_id: 't-gemini-fresh', workspace_id: 'ws-1', number: 2, label: 'gemini', focused: false, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-gemini',
          workspace_id: 'ws-1',
          tab_id: 't-gemini',
          focused: true,
          cwd: cwdGemini,
          agent: 'gemini',
          agent_status: 'idle',
        },
        {
          pane_id: 'p-gemini-fresh',
          workspace_id: 'ws-1',
          tab_id: 't-gemini-fresh',
          focused: false,
          cwd: cwdGeminiFresh,
          agent: undefined,
          terminal_title_stripped: '◇  Ready (demo)',
          agent_status: 'unknown',
        },
      ],
      agents: [
        { pane_id: 'p-gemini', kind: 'gemini', status: 'idle' },
        { pane_id: 'p-gemini-fresh', kind: 'gemini', status: 'idle' },
      ],
    };

    const geminiMd = '**Hello** from Gemini!\n\n```python\nprint(1)\n```';
    const geminiFreshTui = [
      `(base) PS ${cwdGeminiFresh}> & gemini`,
      '▝▜▄ Gemini CLI v0.35.2',
      'Authenticated with Google',
      'Tips for getting started:',
      '1. Ask coding questions, edit code, or run commands.',
      '2. Be specific for the best results.',
      '3. Create GEMINI.md files to customize your interactions with Gemini.',
      '4. /help for more information.',
      'Gemini CLI update available! 0.35.2 -> 0.36.0',
      'Attempting to automatically update... Installed with npm',
      '╭──────────────────────────────────────────────────────╮',
      '│ > Type your message or @path/to/file                 │',
      '╰──────────────────────────────────────────────────────╯',
      'workspace (/directory)       no sandbox       gemini-3.1-pro-preview',
    ].join('\n');
    const pwshBoot = [
      'PowerShell 7.5.0',
      'Loading personal and system profiles took 389ms.',
      `PS ${cwdDemo}> claude`,
    ].join('\n');

    const client = new MockHerdrClient(
      snapshot,
      {
        'p-gemini': { ansi: geminiMd, clean: geminiMd },
        'p-gemini-fresh': { ansi: geminiFreshTui, clean: geminiFreshTui },
      },
      {
        onCreateTab: (opts, self) => {
          const tabId = 't-launch';
          const paneId = 'p-launch';
          self.snapshot.tabs.push({
            tab_id: tabId,
            workspace_id: opts.workspace_id || 'ws-1',
            number: 3,
            label: opts.label || 'claude',
            focused: true,
            pane_count: 1,
          });
          // Initially agent is undefined and pane shows PowerShell profile bootstrap output
          self.snapshot.panes.push({
            pane_id: paneId,
            workspace_id: opts.workspace_id || 'ws-1',
            tab_id: tabId,
            focused: true,
            cwd: opts.cwd || cwdDemo,
            agent: undefined,
            agent_status: 'idle',
          });
          self.paneContent[paneId] = { ansi: pwshBoot, clean: pwshBoot };
          return { tabId, paneId };
        },
      },
    );

    const srv = await startIsolatedServer(tmpDir, {
      herdrClient: client,
      agentStartDelayMs: 5,
      transcriptReaderOptions: { geminiDir: isolatedGeminiDir },
    });
    app = srv.app;

    ctx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    const page = await ctx.newPage();
    const connected = page.waitForEvent('websocket', (ws) => ws.url().includes('/ws/herdr'));
    await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });

    const geminiFreshCard = page.locator('aside [role="button"]', {
      has: page.locator('h3', { hasText: /^gemini$/ }),
    });
    await geminiFreshCard.waitFor({ state: 'visible' });
    assert.match(await geminiFreshCard.getAttribute('aria-description'), /^Gemini,/);
    const geminiFreshCardText = await geminiFreshCard.innerText();
    assert.equal(geminiFreshCardText.split('\n').includes('Gemini'), false);
    for (const forbidden of ['no sandbox', 'Type your message', '& gemini', 'Tips for getting started']) {
      assert.ok(
        !geminiFreshCardText?.includes(forbidden),
        `Gemini startup chrome "${forbidden}" leaked into Home card preview: ${geminiFreshCardText}`,
      );
    }

    const main = page.locator('main');
    await geminiFreshCard.click();
    const composer = main.locator('textarea');
    await composer.waitFor({ state: 'visible' });
    assert.equal(await main.getByRole('heading', { level: 3 }).count(), 0);
    const geminiCanvasText = await main.textContent();
    for (const forbidden of [
      'Explain this codebase',
      'Tips for getting started',
      'Type your message',
      '& gemini',
      'no sandbox',
    ]) {
      assert.ok(
        !geminiCanvasText?.includes(forbidden),
        `Forbidden Gemini startup text "${forbidden}" leaked into empty chat: ${geminiCanvasText}`,
      );
    }

    // Return to Home list before launching Claude Code
    await page.locator('button[aria-label="Back to sessions"]').click();

    // Launch Claude Code from New Session modal
    await page.locator('aside header button[aria-label="New Session"]').click();
    const modal = page.locator('.modal-viewport > div');
    await modal.waitFor({ state: 'visible' });
    await modal.locator('summary', { hasText: 'Agent' }).click();
    await modal.locator('button[type="button"]', { hasText: 'Claude Code' }).click();
    const [claudeRequest] = await Promise.all([
      page.waitForRequest('**/api/session/create'),
      modal.locator('button[type="submit"]').click(),
    ]);
    assert.deepEqual(claudeRequest.postDataJSON().args, expectedArgs(buildEnv.VITE_CLAUDE_ARGS));

    await modal.waitFor({ state: 'hidden' });
    await composer.waitFor({ state: 'visible' });
    const bootingText = await main.textContent();
    assert.ok(
      !bootingText.includes('PowerShell 7.5.0') && !bootingText.includes('Loading personal and system profiles'),
      `PowerShell bootstrap leaked into empty chat: ${bootingText}`,
    );

    assert.ok(!bootingText.includes('Explain this codebase'));
    await composer.fill('Draft while starting');

    // Transition mock pane to agent: 'claude' + Claude mascot / billing / context screen
    const launchedPane = client.snapshot.panes.find((p) => p.pane_id === 'p-launch');
    launchedPane.agent = 'claude';
    client.snapshot.agents.push({ pane_id: 'p-launch', kind: 'claude', status: 'idle' });
    const claudeBanner = [
      ' ▝▜██████▀  Claude Code v2.1',
      '            API Usage Billing',
      '            Context 1M (4%)',
      '❯',
    ].join('\n');
    const received = (await connected).waitForEvent('framereceived', ({ payload }) => {
      const msg = JSON.parse(String(payload));
      return msg.type === 'pane_output' && msg.paneId === 'p-launch' && msg.clean === claudeBanner;
    });
    client.paneContent['p-launch'] = { ansi: claudeBanner, clean: claudeBanner };
    client.emit('event', { type: 'agent_started', pane_id: 'p-launch' });

    await received;
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await composer.inputValue(), 'Draft while starting');
    const readyText = await main.textContent();
    for (const forbidden of ['▝▜██████▀', 'API Usage Billing', 'Context 1M (4%)', 'Explain this codebase', 'Ready for your message']) {
      assert.ok(
        !readyText.includes(forbidden),
        `Claude banner junk "${forbidden}" leaked into empty chat`,
      );
    }

    // Navigate back & open Gemini pane (no JSONL adapter) -> Universal Markdown Fallback
    await page.locator('button[aria-label="Back to sessions"]').click();
    await page
      .locator('aside [role="button"]', {
        has: page.locator('h3', { hasText: /^gemini-lab$/ }),
      })
      .click();

    await main.locator('.md-content strong', { hasText: 'Hello' }).waitFor({ state: 'visible' });
    const pyCode = main.locator('.md-content code.language-python');
    await pyCode.waitFor({ state: 'visible' });
    assert.ok((await pyCode.textContent())?.includes('print(1)'));
    assert.ok(
      (await pyCode.locator('[class*="hljs-"]').count()) > 0,
      'Expected highlight.js spans inside code.language-python',
    );

    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 5: Full CommonMark + GFM Markdown + Inline Image Lightbox (390x844)
// ---------------------------------------------------------------------------

async function runSuite5(browser) {
  const tmpDir = makeTempDir('s5');
  let app = null;
  let ctx = null;
  try {
    const claudeProjectsDir = ensureDir(path.join(tmpDir, 'claude-projects'));
    const cwdDir = ensureDir(path.join(tmpDir, 'repos', 'md-suite'));

    // Write a real synthetic PNG inside cwd
    const pngName = 'arch-diagram.png';
    fs.writeFileSync(path.join(cwdDir, pngName), Buffer.from(SAMPLE_PNG_BASE64, 'base64'));

    const longBashCmd =
      'curl -sSL https://api.example.com/v2/deployments/canary/status --header "Authorization: Bearer tok_0123456789abcdef0123456789" --retry 5';
    assert.ok(longBashCmd.length >= 110);

    const kitchenSinkMd = [
      '1. Run the verification command:',
      '',
      '   ```bash',
      `   ${longBashCmd}`,
      '   ```',
      '',
      '2. Untagged output snippet inside list:',
      '',
      '   ```',
      '   untagged_block_line = 42',
      '   ```',
      '',
      '```ts',
      'const computeScore = (items: string[]): number => items.length * 2;',
      '```',
      '',
      '```powershell',
      'Get-ChildItem -Path $env:TEMP | Where-Object { $_.Length -gt 0 }',
      '```',
      '',
      '```diff',
      '@@ -1,2 +1,2 @@',
      '-const oldTimeout = 1000;',
      '+const newTimeout = 5000;',
      '```',
      '',
      '- [x] Parser verified',
      '- [ ] Release notes drafted',
      '',
      '| Service | Latency |',
      '| --- | --- |',
      '| Gateway | 12ms |',
      '',
      '> [!TIP]',
      '> Always verify mobile overflow at 390px width.',
      '',
      '$$',
      'E=mc^2',
      '$$',
      '',
      'Keep $PATH and $100 untouched as literal text, and render inline multi-backtick `` ```bash `` cleanly.',
      '',
      '```mermaid',
      'flowchart LR',
      '  Phone[Phone app] --> Relay[Relay server]',
      '  Relay --> Agent{Coding agent}',
      '  Agent --> Hostile["<span onclick=window.__mermaidXss=1>Hostile label</span>"]',
      '```',
      '',
      '```mermaid',
      'flowchart LR',
      '  Broken -->',
      '```',
      '',
      '```mermaid',
      '---',
      'config:',
      '  layout: elk',
      '---',
      'flowchart LR',
      '  ElkA --> ElkB',
      '```',
      '',
      `Saved architecture diagram to ${pngName}.`,
    ].join('\n');

    const nowIso = new Date().toISOString();
    writeClaudeSession(claudeProjectsDir, cwdDir, 'sess-md', [
      { type: 'user', uuid: 'u1', timestamp: nowIso, message: { content: 'Show kitchen sink markdown' } },
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: nowIso,
        message: { id: 'm-md', content: [{ type: 'text', text: kitchenSinkMd }] },
      },
    ]);

    const snapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-md',
      focused_pane_id: 'p-md',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Docs', focused: true, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { tab_id: 't-md', workspace_id: 'ws-1', number: 1, label: 'md-suite', focused: true, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-md',
          workspace_id: 'ws-1',
          tab_id: 't-md',
          focused: true,
          cwd: cwdDir,
          agent: 'claude',
          agent_status: 'idle',
          agent_session: { agent: 'claude', kind: 'id', value: 'sess-md' },
        },
      ],
      agents: [{ pane_id: 'p-md', kind: 'claude', status: 'idle' }],
    };

    const client = new MockHerdrClient(snapshot);
    const srv = await startIsolatedServer(tmpDir, {
      herdrClient: client,
      transcriptReaderOptions: { claudeProjectsDir },
    });
    app = srv.app;

    ctx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    const page = await ctx.newPage();
    // Like Safari (iOS), which has no scroll anchoring: content growing above the fold is not compensated.
    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.textContent = '* { overflow-anchor: none !important; }';
        document.head.appendChild(style);
      });
    });
    await page.goto(`${srv.baseUrl}/?machine=local&pane=p-md`, { waitUntil: 'networkidle' });

    const md = page.locator('main .md-content');
    await md.waitFor({ state: 'visible' });

    // 0. Diagrams draw after the text arrived (changing its height): a chat pinned to the bottom stays there.
    await waitFor(async () => (await md.getByText('Drawing…').count()) === 0, {
      timeout: 20000,
      label: 'mermaid blocks settled',
    });
    await waitFor(
      () =>
        page.evaluate(() => {
          let el = document.querySelector('main .md-content');
          while (el && !(el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto')) {
            el = el.parentElement;
          }
          return Boolean(el) && el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
        }),
      { timeout: 5000, label: 'chat still at the bottom after its diagrams drew' },
    );

    // 1. Nested bash code block inside <ol><li> with 110+ char command
    const nestedBash = md.locator('ol li pre code.language-bash');
    await nestedBash.waitFor({ state: 'visible' });
    assert.ok((await nestedBash.textContent())?.includes('https://api.example.com/v2/deployments/canary/status'));

    // 2. Untagged code block inside <ol><li> has NO inline-code border
    const untaggedCode = md.locator('ol li pre code', { hasText: 'untagged_block_line = 42' });
    await untaggedCode.waitFor({ state: 'visible' });
    const untaggedBorderWidth = await untaggedCode.evaluate(
      (el) => window.getComputedStyle(el).borderTopWidth,
    );
    assert.equal(untaggedBorderWidth, '0px', `Untagged code inside list must have no border, got ${untaggedBorderWidth}`);

    // 3. TypeScript & PowerShell syntax highlighting
    const tsCode = md.locator('code.language-ts');
    await tsCode.waitFor({ state: 'visible' });
    assert.ok((await tsCode.locator('[class*="hljs-"]').count()) > 0, 'TypeScript block should be highlighted');

    const psCode = md.locator('code.language-powershell');
    await psCode.waitFor({ state: 'visible' });
    assert.ok((await psCode.locator('[class*="hljs-"]').count()) > 0, 'PowerShell block should be highlighted');

    // 4. Diff green (+) and red (-) lines
    for (const line of ['+const newTimeout = 5000;', '-const oldTimeout = 1000;']) {
      const row = md.getByText(line, { exact: true });
      await row.waitFor({ state: 'visible' });
      const [red, green, blue] = await row.evaluate((el) => {
        // Resolve the computed color to sRGB, including Tailwind's OKLCH colors.
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.fillStyle = getComputedStyle(el).color;
        ctx.fillRect(0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
      });
      assert.ok(line.startsWith('+') ? green > Math.max(red, blue) : red > Math.max(green, blue),
        `Unexpected diff color rgb(${red}, ${green}, ${blue}) for ${line}`);
    }

    // 5. GFM checkboxes
    const checkboxes = md.locator('input[type="checkbox"]');
    assert.equal(await checkboxes.count(), 2);
    assert.equal(await checkboxes.nth(0).isChecked(), true);
    assert.equal(await checkboxes.nth(1).isChecked(), false);

    // 6. GFM table
    await md.locator('table th', { hasText: 'Service' }).waitFor({ state: 'visible' });
    await md.locator('table td', { hasText: '12ms' }).waitFor({ state: 'visible' });

    // 7. > [!TIP] callout
    await md.getByText('Tip', { exact: true }).waitFor({ state: 'visible' });
    const mdText = await md.textContent();
    assert.ok(!mdText.includes('[!TIP]'), 'Raw [!TIP] marker should be converted to Tip callout');
    assert.ok(mdText.includes('Always verify mobile overflow at 390px width.'));

    // 8. KaTeX $$ E=mc^2 $$
    const katexEl = md.locator('.katex');
    await katexEl.first().waitFor({ state: 'visible' });
    assert.ok((await katexEl.first().textContent())?.includes('E=mc'));

    // 9. $PATH and $100 preserved literally (not swallowed by math)
    assert.ok(mdText.includes('$PATH'), 'Expected $PATH to be preserved');
    assert.ok(mdText.includes('$100'), 'Expected $100 to be preserved');

    // 10. Inline multi-backtick `` ```bash ``
    const inlineMultiTick = md.locator('p code', { hasText: '```bash' });
    await inlineMultiTick.waitFor({ state: 'visible' });
    assert.equal((await inlineMultiTick.textContent())?.trim(), '```bash');

    // 11. Inline image card loads real PNG -> tap to open Lightbox -> close Lightbox
    const inlineImgBtn = page.locator(`button[title="View ${pngName}"]`);
    await inlineImgBtn.waitFor({ state: 'visible' });
    await waitFor(
      async () =>
        inlineImgBtn.locator('img').evaluate((img) => img.complete && img.naturalWidth > 0),
      { label: 'inline PNG loaded' },
    );

    await inlineImgBtn.click();
    const lightbox = page.locator(`[role="dialog"][aria-label="${pngName}"]`);
    await lightbox.waitFor({ state: 'visible' });
    await waitFor(
      async () =>
        lightbox.locator('img').first().evaluate((img) => img.complete && img.naturalWidth > 0),
      { label: 'lightbox enlarged image visible' },
    );

    await page.locator('button[aria-label="Close lightbox"]').click();
    await lightbox.waitFor({ state: 'hidden' });

    // 12. Mermaid: diagrams are drawn (Mermaid loads on demand) with the code a tap away, and their labels are
    //     inert; a block with a syntax error stays code, and one asking for the ELK layout (not shipped) is
    //     drawn with the default layout.
    const diagrams = md.getByTestId('mermaid-diagram');
    const diagram = diagrams.filter({ hasText: 'Relay server' });
    await diagram.waitFor({ state: 'visible', timeout: 20000 });
    await waitFor(async () => (await md.getByText('Drawing…').count()) === 0, {
      timeout: 20000,
      label: 'every mermaid block drawn or settled as code',
    });
    assert.equal(await diagrams.count(), 2, 'The two valid mermaid blocks become diagrams');
    await diagrams.filter({ hasText: 'ElkA' }).waitFor({ state: 'visible' });
    assert.equal(await diagram.locator('[onclick]').count(), 0, 'No event handler survives in a label');
    await diagram.getByText('Hostile label').first().click();
    assert.equal(await page.evaluate(() => window.__mermaidXss), undefined, 'A label never runs script');
    await md.locator('pre code.language-mermaid', { hasText: 'Broken -->' }).waitFor({ state: 'visible' });

    await diagram.getByRole('button', { name: 'Code' }).click();
    await md.locator('pre code.language-mermaid', { hasText: 'Relay[Relay server]' }).waitFor({ state: 'visible' });
    assert.equal(await diagram.count(), 0, 'Code view replaces the diagram');
    await md.getByRole('button', { name: 'Diagram' }).click();
    await diagram.waitFor({ state: 'visible' });

    await diagram.getByRole('button', { name: 'Full screen' }).click();
    const fullDiagram = page.getByTestId('mermaid-fullscreen');
    await fullDiagram.waitFor({ state: 'visible' });
    assert.ok((await fullDiagram.getByTestId('mermaid-fullscreen-svg').textContent()).includes('Relay server'));
    await fullDiagram.getByRole('button', { name: 'Close diagram' }).click();
    await fullDiagram.waitFor({ state: 'hidden' });

    // Strictly scrollWidth === 390 (zero horizontal overflow)
    const { scrollWidth } = await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    assert.equal(scrollWidth, MOBILE_VIEWPORT.width, `Expected scrollWidth === 390, got ${scrollWidth}`);
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// Shared by the transcript continuity and full-screen picker checks.
const CODEX_RESUME_PICKER = [
  ' Resume a previous session',
  '',
  ' Filter:  Cwd  All    Status:  Active  Archived    Sort:  Updated  Created',
  '',
  ' Type to search',
  '',
  '    21m ago     Fix gateway catalog model check',
  '  › 15d ago     Add streaming compression benchmarks',
  '    30d ago     Refactor SSH tunnel reconnection',
  ...Array.from({ length: 30 }, () => ''),
  '────────────────────────────────────────────────────────────────────── 2 / 3 · 100% ─',
  ' enter resume   ctrl+a archive   esc exit   ctrl+c exit   tab focus sort/filter   ←/→ change option',
  ' ctrl+o comfortable view   ctrl+t transcript   ctrl+e expand   ↑/↓ browse',
].join('\n');

// ---------------------------------------------------------------------------
// Suite 6: Structured Transcripts for Claude, Codex (linked session), & Copilot (events.jsonl)
// ---------------------------------------------------------------------------

async function runSuite6(browser) {
  const tmpDir = makeTempDir('s6');
  let app = null;
  let ctx = null;
  try {
    const claudeProjectsDir = ensureDir(path.join(tmpDir, 'claude-projects'));
    const codexSessionsDir = ensureDir(path.join(tmpDir, 'codex-sessions'));
    const copilotSessionStateDir = ensureDir(path.join(tmpDir, 'copilot-state'));

    const cwdClaude = ensureDir(path.join(tmpDir, 'repos', 'claude-repo'));
    const cwdCodex = ensureDir(path.join(tmpDir, 'repos', 'codex-repo'));
    for (const cwd of [cwdClaude, cwdCodex]) {
      const claudeDir = ensureDir(path.join(cwd, '.claude', 'commands'));
      const codexDir = ensureDir(path.join(cwd, '.agents', 'skills', 'check-build'));
      fs.writeFileSync(path.join(claudeDir, 'check-pr.md'), 'Check the pull request');
      fs.writeFileSync(path.join(codexDir, 'SKILL.md'), '---\nname: check-build\ndescription: Check the build\n---\n');
    }
    const cwdCopilot = ensureDir(path.join(tmpDir, 'repos', 'copilot-repo'));

    const nowIso = new Date().toISOString();

    // 1. Claude fixture
    writeClaudeSession(claudeProjectsDir, cwdClaude, 'claude-s6', [
      { type: 'user', uuid: 'cu1', timestamp: nowIso, message: { content: 'Inspect health checks' } },
      // A question already answered in Claude Code's own picker: the answer is the tool result.
      {
        type: 'assistant',
        uuid: 'ca0',
        timestamp: nowIso,
        message: {
          id: 'cm0',
          content: [
            {
              type: 'tool_use',
              id: 'tu-ask',
              name: 'AskUserQuestion',
              input: {
                questions: [
                  {
                    question: 'Which check first?',
                    header: 'Check',
                    multiSelect: false,
                    options: [
                      { label: 'Liveness', description: 'Process is up' },
                      { label: 'Readiness', description: 'Accepts traffic' },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'cu2',
        timestamp: nowIso,
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-ask',
              content: 'User has answered your questions: "Which check first?"="Liveness".',
            },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'ca1',
        timestamp: nowIso,
        message: {
          id: 'cm1',
          content: [{ type: 'text', text: 'Structured **Claude** transcript verified.' }],
        },
      },
    ]);

    // 2. Codex fixture with a session explicitly linked to its pane
    const codexDayDir = ensureDir(path.join(codexSessionsDir, '2026', '12', '14'));
    const codexFile = path.join(codexDayDir, 'rollout-2026-12-14-codex-s6.jsonl');
    const codexLines = [
      { type: 'session_meta', timestamp: nowIso, payload: { id: 'codex-s6', cwd: cwdCodex } },
      { type: 'turn_context', timestamp: nowIso, payload: { model: 'gpt-5-codex', effort: 'medium' } },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<environment_context>HIDDEN_WRAPPER_JUNK</environment_context>' }],
        },
      },
      // An earlier, finished turn in paginated history: the model's only tool is an `exec` script,
      // and the commands / edits it ran arrive as `item_completed` events without a call id.
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run the checks' }] },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'custom_tool_call',
          call_id: 'call-exec-1',
          name: 'exec',
          input:
            'const r = await Promise.allSettled([tools.exec_command({cmd: String.raw`npm test -- --grep fold`}), tools.exec_command({cmd: "git status --short"})]); text(r);',
        },
      },
      {
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            id: 'exec-item-1',
            command: ['pwsh.exe', '-Command', 'npm test -- --grep fold'],
            parsed_cmd: [{ type: 'unknown', cmd: 'npm test -- --grep fold' }],
            status: 'failed',
            aggregated_output: '1 failing\nAssertionError: FOLD_FAILURE_DETAIL',
            exit_code: 1,
          },
        },
      },
      {
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            id: 'exec-item-2',
            command: ['pwsh.exe', '-Command', 'git status --short'],
            parsed_cmd: [{ type: 'unknown', cmd: 'git status --short' }],
            status: 'completed',
            aggregated_output: ' M src/app.ts',
            exit_code: 0,
          },
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call-exec-1',
          output: [{ type: 'input_text', text: 'Script completed\nWall time 1.0 seconds\nOutput:\n' }],
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'custom_tool_call',
          call_id: 'call-exec-2',
          name: 'exec',
          input:
            'await tools.apply_patch(String.raw`*** Begin Patch\n*** Update File: src/app.ts\n@@\n-const a = 1;\n+const a = 2;\n*** End Patch`);',
        },
      },
      {
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'item_completed',
          item: {
            type: 'FileChange',
            id: 'exec-item-3',
            changes: {
              [path.join(cwdCodex, 'src', 'app.ts')]: {
                type: 'update',
                unified_diff: '@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n',
                move_path: null,
              },
            },
            status: 'completed',
            stdout: 'Success. Updated the following files:\nM src/app.ts\n',
            stderr: '',
          },
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call-exec-2',
          output: [{ type: 'input_text', text: 'Script completed\nWall time 0.2 seconds\nOutput:\n' }],
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'custom_tool_call',
          call_id: 'call-exec-3',
          name: 'exec',
          input: 'text(await tools.exec_command({cmd: "Get-Content README.md"}));',
        },
      },
      {
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            id: 'exec-item-4',
            command: ['pwsh.exe', '-Command', 'Get-Content README.md'],
            parsed_cmd: [{ type: 'read', cmd: 'Get-Content README.md', name: 'README.md', path: 'README.md' }],
            status: 'completed',
            aggregated_output: '# demo',
            exit_code: 0,
          },
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call-exec-3',
          output: [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }],
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Checks finished with one failure.' }],
        },
      },
      // The next turn runs at a higher reasoning effort.
      { type: 'turn_context', timestamp: nowIso, payload: { model: 'gpt-5-codex', effort: 'high' } },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'hello codex' }],
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{
            type: 'output_text',
            text: 'Structured **Codex** transcript verified.\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:7-9|note=[fixture]\n</citation_entries>\n<rollout_ids>\nfixture-id\n</rollout_ids>\n</oai-mem-citation>',
          }],
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call',
          call_id: 'live-step',
          name: 'live_work_step',
          arguments: JSON.stringify({ path: 'https://example.invalid/tool-only.png' }),
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call',
          call_id: 'call-q-async',
          name: 'request_user_input_async',
          arguments: JSON.stringify({
            questions: [
              {
                title: 'Choose a plan',
                options: ['Inspect layout', 'Review diff', 'Run tests'],
              },
            ],
          }),
        },
      },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call_output',
          call_id: 'call-q-async',
          output: '{"accepted":true}',
        },
      },
    ];
    fs.writeFileSync(codexFile, codexLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    // 3. Copilot fixture (events.jsonl with synthetic source:'memory' + real user/assistant + tool)
    const copilotSessDir = ensureDir(path.join(copilotSessionStateDir, 'copilot-s6'));
    const copilotEventsPath = path.join(copilotSessDir, 'events.jsonl');
    const copilotLines = [
      { type: 'session.start', timestamp: nowIso, data: { context: { cwd: cwdCopilot } } },
      {
        type: 'user.message',
        id: 'mem-1',
        timestamp: nowIso,
        data: { source: 'memory', content: 'SYNTHETIC_MEMORY_SECRET_DO_NOT_SHOW' },
      },
      {
        type: 'user.message',
        id: 'u-cop-1',
        timestamp: nowIso,
        data: { content: 'Check build script' },
      },
      {
        type: 'assistant.message',
        id: 'a-cop-1',
        timestamp: nowIso,
        data: {
          content: 'Structured **Copilot** transcript verified.',
          toolRequests: [
            { toolCallId: 'tc-cop-1', name: 'view', arguments: { path: 'package.json' } },
          ],
        },
      },
      {
        type: 'tool.execution_complete',
        timestamp: nowIso,
        data: { toolCallId: 'tc-cop-1', success: true, result: { content: '{"name":"herdr"}' } },
      },
      { type: 'assistant.turn_end', timestamp: nowIso, data: {} },
    ];
    fs.writeFileSync(
      copilotEventsPath,
      copilotLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );

    const snapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-claude',
      focused_pane_id: 'p-claude',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Agents', focused: true, pane_count: 3, tab_count: 3 },
      ],
      tabs: [
        { tab_id: 't-claude', workspace_id: 'ws-1', number: 1, label: 'Claude Task', focused: true, pane_count: 1 },
        { tab_id: 't-codex', workspace_id: 'ws-1', number: 2, label: 'Codex Task', focused: false, pane_count: 1 },
        { tab_id: 't-copilot', workspace_id: 'ws-1', number: 3, label: 'Copilot Task', focused: false, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-claude',
          workspace_id: 'ws-1',
          tab_id: 't-claude',
          focused: true,
          cwd: cwdClaude,
          agent: 'claude',
          agent_status: 'idle',
          agent_session: { agent: 'claude', kind: 'id', value: 'claude-s6' },
        },
        {
          pane_id: 'p-codex',
          workspace_id: 'ws-1',
          tab_id: 't-codex',
          focused: false,
          cwd: cwdCodex,
          agent: 'codex',
          agent_status: 'idle',
          agent_session: { agent: 'codex', kind: 'id', value: 'codex-s6' },
        },
        {
          pane_id: 'p-copilot',
          workspace_id: 'ws-1',
          tab_id: 't-copilot',
          focused: false,
          cwd: cwdCopilot,
          agent: 'copilot',
          agent_status: 'idle',
          agent_session: { agent: 'copilot', kind: 'path', value: copilotEventsPath },
        },
      ],
      agents: [
        { pane_id: 'p-claude', kind: 'claude', status: 'idle' },
        { pane_id: 'p-codex', kind: 'codex', status: 'idle' },
        { pane_id: 'p-copilot', kind: 'copilot', status: 'idle' },
      ],
    };

    const codexVisible = 'https://example.invalid/terminal-only.png\nOpenAI Codex (v0.1.0)\n› hello codex\n• Worked for 2s\n';
    const copilotVisible = 'GitHub Copilot CLI v1.0\nCurrent  Sessions  Issues\n';

    const client = new MockHerdrClient(snapshot, {
      'p-claude': { ansi: 'Claude Code banner', clean: 'Claude Code banner' },
      'p-codex': { ansi: codexVisible, clean: codexVisible },
      'p-copilot': { ansi: copilotVisible, clean: copilotVisible },
    });

    const codexGoalsDbPath = path.join(tmpDir, 'goals.sqlite');
    const sqlite = await import('node:sqlite').catch(() => null);
    if (sqlite) {
      const state = new sqlite.DatabaseSync(path.join(tmpDir, 'state_5.sqlite'));
      try {
        state.exec("CREATE TABLE threads (id TEXT, name TEXT, title TEXT, attached_thread_parent_id TEXT, thread_source TEXT, archived INTEGER);" +
          "INSERT INTO threads VALUES ('wrong', 'Notes', 'Side question', 'unrelated', 'tui_side_chat', 0);" +
          "INSERT INTO threads VALUES ('side-s6', 'Notes', 'Side question', 'codex-s6', 'tui_side_chat', 0);");
      } finally {
        state.close();
      }
      const sideMessages = [
        ['user', 'Inherited text that must stay out of side chat'],
        ['user', 'Side conversation boundary.\n\nEverything before this boundary is inherited history from the parent thread.'],
        ['user', 'Side question'],
        ['assistant', 'Side response\n\n1. First point\n2. Second point'],
      ];
      fs.writeFileSync(path.join(codexDayDir, 'rollout-2026-12-14-side-s6.jsonl'),
        sideMessages.map(([role, text]) => JSON.stringify({ type: 'response_item', timestamp: nowIso,
          payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
        })).join('\n') + '\n');
    }
    if (sqlite) {
      const db = new sqlite.DatabaseSync(codexGoalsDbPath);
      try {
        db.exec(`CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY, goal_id TEXT, objective TEXT,
          status TEXT, time_used_seconds INTEGER, tokens_used INTEGER, token_budget INTEGER);
          INSERT INTO thread_goals VALUES ('codex-s6', 'goal1', 'Verify the full release checklist', 'active', 2700, 480, 900);
          INSERT INTO thread_goals VALUES ('another', 'goal2', 'Unrelated objective', 'blocked', 60, 12, NULL);`);
      } finally {
        db.close();
      }
    }
    const teachingCalls = [];
    const lessons = ['Which check comes first?', 'Which result should we keep?'].map((question, i) => ({
      id: String(i + 1).repeat(24), revision: 1, today: true, state: 'open', topic: 'Release checks',
      situation: 'A preview is ready.', question, options: ['Check logs', 'Inspect preview', 'Wait'],
    }));
    const prediction = 'Prioritize logs before preview';
    const teachingProvider = async (submission) => {
      teachingCalls.push(submission);
      if (submission) {
        const lesson = lessons.find(row => row.id === submission.id);
        lesson.revision++;
        lesson.state = { answer: 'answered', skip: 'skipped', withdraw: 'withdrawn' }[submission.action];
      }
      return { questions: lessons.map(lesson => {
        if (lesson.state !== 'answered') return lesson;
        const answer = teachingCalls.findLast(call => call?.id === lesson.id);
        return { ...lesson, prediction, choice: lesson.options[answer.option], reason: answer.reason,
          at: Math.floor(Date.now() / 1000) };
      }) };
    };
    const srv = await startIsolatedServer(tmpDir, {
      herdrClient: client,
      teachingProvider,
      transcriptReaderOptions: {
        claudeProjectsDir,
        codexSessionsDir,
        codexGoalsDbPath,
        copilotSessionStateDir,
      },
    });
    app = srv.app;

    ctx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    const page = await ctx.newPage();
    const [socket] = await Promise.all([
      page.waitForEvent('websocket', (ws) => new URL(ws.url()).pathname === '/ws/herdr'),
      page.goto(srv.baseUrl, { waitUntil: 'networkidle' }),
    ]);

    const main = page.locator('main');
    const back = main.getByRole('button', { name: 'Back to sessions' });

    // Check Claude
    await page.locator('aside [role="button"]', { hasText: 'Claude Task' }).click();
    await main.locator('.md-content strong', { hasText: 'Claude' }).waitFor({ state: 'visible' });
    assert.equal(await main.locator('span', { hasText: /^Claude$/ }).count(), 0, 'No repeated assistant labels');
    assert.ok((await main.textContent())?.includes('Structured Claude transcript verified.'));
    const input = main.locator('textarea');
    const suggestions = main.getByRole('listbox', { name: 'Command suggestions' });
    await input.fill('/');
    await suggestions.getByText('/check-pr', { exact: true }).waitFor();
    assert.equal(await suggestions.getByText('/check-build', { exact: true }).count(), 0);
    assert.equal(await suggestions.getByRole('button', { name: '$ Skills' }).count(), 0);
    await input.fill('$check');
    await suggestions.waitFor({ state: 'hidden' });
    await input.fill('');
    // An answered question shows its options, but a tap must not send one as a new prompt.
    const askCard = main.getByTestId('structured-question-card').filter({ hasText: 'Which check first?' });
    await askCard.waitFor({ state: 'visible' });
    assert.equal(
      await askCard.locator('button[data-testid="structured-question-option"]').count(),
      0,
      'An answered AskUserQuestion must not offer tap-to-send options',
    );

    // Check Codex (linked session)
    await back.click();
    const codexCard = page.locator('aside [role="button"]', { hasText: 'Codex Task' });
    const codexReply = main.locator('.md-content strong', { hasText: 'Codex' });
    const codexPreview = 'Structured Codex transcript verified.';
    if (sqlite) await codexCard.getByRole('img', { name: 'Goal' }).waitFor();
    assert.doesNotMatch(await codexCard.innerText(), /oai-mem-citation|MEMORY\.md/);
    await codexCard.click();
    await codexReply.waitFor({ state: 'visible' });
    if (sqlite) {
      const goal = main.locator('summary', { hasText: 'Goal active' });
      await goal.waitFor();
      assert.match(await goal.innerText(), /45m/);
      assert.ok(!((await main.textContent()).includes('Unrelated objective')));
      await goal.click();
      await main.getByText('480 / 900 tokens', { exact: true }).waitFor();
      await goal.click();
    }
    assert.equal(await main.locator('span', { hasText: /^Codex$/ }).count(), 0, 'No repeated assistant labels');
    const codexDom = await main.textContent();
    assert.ok(codexDom.includes('hello codex'));
    assert.ok(codexDom.includes(codexPreview));
    assert.equal(await main.locator('button[title="View tool-only.png"], button[title="View terminal-only.png"]').count(), 0);
    assert.ok(!codexDom.includes('Generated Images'));
    assert.doesNotMatch(codexDom, /oai-mem-citation|MEMORY\.md|fixture-id/);
    assert.equal(await main.locator('header p').count(), 0, 'No folder/status subtitle on mobile');
    assert.equal(await main.getByRole('button', { name: 'Session actions' }).count(), 0);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => { window.copiedResponse = text; } },
      });
    });
    await main.getByRole('button', { name: 'Copy response', exact: true }).last().click();
    assert.equal(await page.evaluate(() => window.copiedResponse), 'Structured **Codex** transcript verified.');
    await main.getByRole('button', { name: 'Copy response', exact: true }).first().click();
    assert.equal(await page.evaluate(() => window.copiedResponse), 'Checks finished with one failure.');
    assert.ok(!codexDom.includes('HIDDEN_WRAPPER_JUNK'), 'Codex wrapper leaked');
    assert.ok(!codexDom.includes('OpenAI Codex (v0.1.0)'), 'Codex raw banner leaked');

    // Routine tools stay out of the payload, but questions and failed commands remain usable.
    const { chat } = await (await fetch(srv.baseUrl + '/api/pane/p-codex/messages')).json();
    const tools = chat.messages.flatMap(message => message.tools ?? []);
    assert.ok(tools.some(tool => tool.name === 'request_user_input_async'));
    assert.ok(tools.some(tool => tool.status === 'error'));
    assert.ok(tools.every(tool => tool.status === 'error' || tool.name === 'request_user_input_async'));
    assert.ok(!codexDom.includes('tools.exec_command'), 'Raw exec script leaked into a tool row');
    const failedRow = main.locator('button', { hasText: 'Shell · npm test -- --grep fold' });
    await failedRow.waitFor({ state: 'visible' });
    assert.equal(await main.getByTestId('tool-fold').count(), 0);
    assert.ok(!(await main.textContent()).includes('Shell · git status --short'));
    await failedRow.click();
    await main.locator('pre', { hasText: 'FOLD_FAILURE_DETAIL' }).waitFor({ state: 'visible' });
    assert.ok((await main.textContent()).includes('[exit code 1]'), 'Failed command shows its exit code');

    assert.ok(!(await main.innerText()).includes('live_work_step'));
    // Verify Codex request_user_input_async renders as a clickable structured question card
    const qCard = main.getByTestId('structured-question-card');
    await qCard.waitFor({ state: 'visible' });
    assert.equal(await qCard.getByTestId('structured-question-option').count(), 3);
    // Wait for the actual changed viewport before testing continuity, not the previous render.
    const showCodex = async (clean) => {
      const received = socket.waitForEvent('framereceived', ({ payload }) => {
        const msg = JSON.parse(String(payload));
        return msg.type === 'pane_output' && msg.paneId === 'p-codex' && msg.clean === clean;
      });
      client.paneContent['p-codex'] = { ansi: clean, clean };
      await received;
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.ok(await codexReply.isVisible(), 'Codex viewport change displaced the structured reply');
      assert.ok((await main.textContent()).includes('hello codex'), 'Codex lost the original prompt');
    };
    const openPicker = [
      '• Queued follow-up inputs', 'Choose a plan', '› 1. Inspect layout',
      '  2. Review diff', '  3. Run tests', '  4. Other',
      'enter submit   ctrl+] skip   shift+→ main prompt',
    ].join('\n');
    const history = [
      '› See [details]', '• Previous reply', '↪ Re: Which plan?', '  Balanced',
      '▸ 5 tool calls · Ran Get-ChildItem', 'Working (1m 03s • esc to interrupt)',
    ].join('\n');
    const question = [
      '• Queued follow-up inputs', '  1 of 3', '  How many days?', '  Type your answer',
      '  enter submit   ctrl+] skip   shift+→ main prompt   shift+← next question',
    ].join('\n');
    for (const prefix of [history, history.replace('5 tool calls · Ran Get-ChildItem', 'Called browser_snapshot')]) {
      await showCodex(prefix + '\n' + question);
      await main.getByText('How many days?', { exact: true }).waitFor();
      assert.equal(await main.getByTestId('interactive-command-panel').count(), 0);
      assert.equal(await qCard.count(), 0);
      assert.ok(!(await main.innerText()).includes('esc to interrupt'));
    }
    const queued = '• Queued follow-up inputs\n  ? 3 questions\n  shift+← to answer\n› Ask Codex to do anything';
    const codexAgent = client.snapshot.agents.find(a => a.pane_id === 'p-codex');
    codexAgent.status = 'blocked';
    const beforeSend = client.calls.length;
    const sendKeys = client.sendKeys.bind(client);
    client.sendKeys = async (id, keys) => {
      await sendKeys(id, keys);
      if (keys[0] === 'Shift+Right') client.paneContent[id] = { clean: queued, ansi: queued };
    };
    await main.locator('textarea').fill('Use the calendar');
    await main.getByRole('button', { name: 'Send message' }).click();
    await waitFor(async () => (await main.locator('textarea').inputValue()) === '', { label: 'Sent to main input' });
    assert.deepEqual(client.calls.slice(beforeSend).filter(c =>
      ['sendKeys', 'sendInput', 'sendText', 'promptAgent'].includes(c.method)).map(c => c.args[1]),
      [['Shift+Right'], { text: 'Use the calendar', keys: ['Right', 'Enter'] }]);
    client.sendKeys = sendKeys;
    codexAgent.status = 'idle';
    await showCodex(openPicker);
    assert.equal(await qCard.getByTestId('structured-question-option').count(), 3);
    assert.equal(await main.getByTestId('interactive-command-panel').count(), 0);
    await showCodex(history + '\n' + openPicker.replace('Choose a plan', 'Different question'));
    await main.getByTestId('interactive-command-panel').waitFor();
    assert.equal(await main.getByTestId('interactive-menu-option').count(), 4);
    assert.ok(!(await main.getByTestId('interactive-command-panel').innerText()).includes('Get-ChildItem'));
    assert.equal(await qCard.count(), 0);
    await showCodex(codexVisible);
    await qCard.waitFor();
    const setScreen = (clean) => { client.paneContent['p-codex'] = { ansi: clean, clean }; };
    setScreen('• Queued follow-up inputs\n  ? 1 question\n  shift+← to answer\n› Draft');
    const originalKeys = client.sendKeys.bind(client);
    const beforeChoice = client.calls.length;
    client.sendKeys = async (id, keys) => {
      await originalKeys(id, keys);
      if (keys[0] === 'Enter') return setScreen(codexVisible);
      const second = keys[0] === 'Down';
      setScreen([
        '• Queued follow-up inputs', 'Choose a plan',
        second ? '  1. Inspect layout' : '› 1. Inspect layout',
        second ? '› 2. Review diff' : '  2. Review diff',
        '  3. Run tests', '  4. Other', 'enter submit   ctrl+] skip   shift+→ main prompt',
      ].join('\n'));
    };
    await qCard.getByTestId('structured-question-option').nth(1).click();
    await qCard.getByText('Sent: Review diff').waitFor({ timeout: 5000 });
    client.sendKeys = originalKeys;
    const actions = client.calls.slice(beforeChoice);
    assert.deepEqual(actions.filter(c => c.method === 'sendKeys').flatMap(c => c.args[1]),
      ['Shift+Left', 'Down', 'Enter']);
    assert.ok(!actions.some(c => ['promptAgent', 'sendText'].includes(c.method)));
    client.calls.length = beforeChoice;

    // Mobile keeps optional keys in the keyboard tray.
    await main.getByRole('button', { name: 'Toggle terminal keys' }).click();
    const shiftLeftBtn = main.getByRole('button', { name: '⇧←', exact: true });
    await shiftLeftBtn.waitFor({ state: 'visible' });
    await shiftLeftBtn.click();
    await main.getByRole('button', { name: 'Toggle terminal keys' }).click();
    await waitFor(
      () =>
        client.calls.some(
          (c) =>
            c.method === 'sendKeys' &&
            c.args[0] === 'p-codex' &&
            Array.isArray(c.args[1]) &&
            c.args[1][0] === 'Shift+Left',
        ),
      { label: 'Codex composer ⇧← button sends Shift+Left key' },
    );

    await showCodex([
      ...Array.from({ length: 37 }, (_, i) => `  + const sample${i} = ${i};`),
      '› Ask Codex to do anything',
      `  gpt-5-codex · ${cwdCodex} · Main [default]`,
    ].join('\n'));
    const commandInput = main.locator('textarea');
    const commands = main.getByRole('listbox', { name: 'Command suggestions' });
    await commandInput.fill('/');
    await commands.getByText('/subagents', { exact: true }).waitFor({ state: 'attached' });
    assert.equal(await commands.getByText('/check-pr', { exact: true }).count(), 0);
    assert.equal(await commands.getByText('/check-build', { exact: true }).count(), 0);
    await commandInput.fill('$check');
    await commands.getByText('$check-build', { exact: true }).click();
    assert.equal(await commandInput.inputValue(), '$check-build ');
    await commandInput.fill('/bt');
    await commands.getByText('/btw', { exact: true }).click();
    assert.equal(await commandInput.inputValue(), '/btw ');
    if (sqlite) {
      await commandInput.fill('/btw Side question');
      await main.getByRole('button', { name: 'Send message' }).click();
      await waitFor(() => client.calls.some(c => c.method === 'promptAgent' && c.args[1] === '/btw Side question'));
      const side = ' Notes ×    +  ›\n› Side question\n1. First point\n2. Second point\n› Ask a follow-up question';
      setScreen(side);
      await main.getByText('Side response', { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await main.getByTestId('interactive-command-panel').count(), 0);
      assert.equal(await main.getByTestId('structured-question-card').count(), 0);
      assert.equal(await main.locator('.md-content ol li').count(), 2);
      assert.doesNotMatch(await main.innerText(), /Inherited text|Side conversation boundary|hello codex/);
      // Returning keeps the side conversation; closing it is an explicit, separate action.
      // The same side tab is visible in both layouts. Only composer focus changes.
      const parent = [
        '› hello codex        │ Notes ×        +  ›',
        'Working (10m 42s)    │› Side question',
        '› Ask Codex to do anything │›',
        '  · Main [default]   │  · Notes',
        '  ctrl+/ for side    │',
      ].join('\n');
      const splitSide = [
        '› hello codex        │ Notes ×        +  ›',
        'Working (10m 42s)    │› Side question',
        '›                    │› Ask a follow-up question',
        '  · Main title       │  · Notes · Agent',
        '                     │  ← for agents',
      ].join('\n');
      const sideKeys = [];
      client.sendKeys = async (id, keys) => {
        await originalKeys(id, keys);
        const key = keys[0];
        sideKeys.push(key);
        if (key === 'Ctrl+x') {
          setScreen(client.paneContent[id].clean.includes('Ask a follow-up')
            ? 'ctrl+x · Sidebar\n c Main composer' : 'ctrl+x · Conversation\n s Sidebar content');
        } else if (key === 's') setScreen(splitSide);
        else if (key === 'c') setScreen(parent);
        else if (key === 'w') setScreen(codexVisible + '\n› Ask Codex to do anything');
      };
      await commandInput.fill('side draft');
      await main.getByRole('button', { name: 'Back to main chat' }).click();
      await codexReply.waitFor({ timeout: 5000 });
      assert.equal(await commandInput.inputValue(), '');
      await commandInput.fill('parent draft');
      await main.getByRole('button', { name: 'Side chat', exact: true }).click();
      await main.getByText('Side response', { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await commandInput.inputValue(), 'side draft');
      await main.getByRole('button', { name: 'Close side chat' }).click();
      await codexReply.waitFor({ timeout: 5000 });
      assert.equal(await commandInput.inputValue(), 'parent draft');
      assert.equal(await main.getByRole('button', { name: 'Side chat', exact: true }).count(), 0);
      assert.deepEqual(sideKeys, ['Ctrl+x', 'c', 'Ctrl+x', 's', 'Ctrl+x', 'w']);
      client.sendKeys = originalKeys;
      setScreen(codexVisible);
      await commandInput.fill('');
    }
    await commandInput.fill('/go');
    await commands.getByText('/goal', { exact: true }).waitFor();
    assert.equal(await commands.getByText('/logout', { exact: true }).count(), 0);
    await commands.getByText('/goal', { exact: true }).click();
    assert.equal(await commandInput.inputValue(), '/goal ');
    await commands.getByText('/goal pause', { exact: true }).waitFor();
    assert.equal(await commands.getByRole('option').count(), 4);
    await commandInput.fill('/goal re');
    await commands.getByText('/goal resume', { exact: true }).click();
    assert.equal(await commandInput.inputValue(), '/goal resume');
    await commandInput.fill('/goal finish this task');
    assert.equal(await commands.count(), 0);
    await main.getByRole('button', { name: 'Send message' }).click();
    await waitFor(() => client.calls.some((c) =>
      c.method === 'promptAgent' && c.args[0] === 'p-codex' && c.args[1] === '/goal finish this task'
    ), { label: 'Codex received the goal' });
    const picker = main.getByTestId('interactive-command-panel');
    await showCodex('› /goal finish this task\n• Checking progress\n▸ 2 tool calls · Waited for terminal\n• Still working');
    assert.equal(await picker.count(), 0, 'Goal progress appeared as command output');
    await showCodex(history);
    assert.equal(await picker.count(), 0, 'Goal card persisted after the command scrolled away');
    const completedTurn = [
      '  permissions: YOLO mode',
      '› 调整通知面板，去掉底部说明',
      '  关闭会话时也去掉取消按钮',
      '▸ Worked for 3m 53s • 10:52 PM',
      '• 已改好：', '  1. 通知面板', '  2. 关闭会话',
    ];
    for (const screen of [completedTurn.slice(0, 3), completedTurn, ['› See [details]', '• Done']]) {
      await showCodex(screen.join('\n'));
      assert.equal(await picker.count(), 0, 'Codex transcript rendered as selectable options');
    }
    const approval = [
      'Would you like to run the following command?',
      '› 1. Yes, proceed', '  2. No, and tell Codex what to do differently',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    await showCodex(approval);
    assert.equal(await picker.getByTestId('interactive-menu-option').count(), 2);
    await showCodex(approval + '\n• Finished');
    assert.equal(await picker.count(), 0, 'A previous approval is not a live picker');
    await showCodex(codexVisible);
    await commandInput.fill('/resume');
    await main.getByRole('button', { name: 'Send message' }).click();
    await waitFor(() => client.calls.some((c) =>
      c.method === 'promptAgent' && c.args[0] === 'p-codex' && c.args[1] === '/resume'
    ), { label: 'Codex received /resume' });
    await showCodex(CODEX_RESUME_PICKER);
    await picker.getByText('Resume a previous session').waitFor();

    // A changed title proves Home rendered a fresh preview snapshot during the picker.
    await back.click();
    client.snapshot.tabs[1].label = 'Codex Task (browsing)';
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await codexCard.getByText('Codex Task (browsing)', { exact: true }).waitFor();
    assert.ok((await codexCard.innerText()).includes(codexPreview), 'Picker replaced the Home preview');
    await codexCard.click();
    await picker.getByRole('button', { name: 'Dismiss command output' }).click();
    await waitFor(() => client.calls.some((c) =>
      c.method === 'sendKeys' && c.args[0] === 'p-codex' && c.args[1].includes('Escape')
    ), { label: 'Dismissing /resume sent Escape to Codex' });
    await showCodex(codexVisible);
    await picker.waitFor({ state: 'hidden' });

    // Only desktop shows model changes in the transcript.
    await page.setViewportSize(DESKTOP_VIEWPORT);
    const modelMarks = main.getByTestId('reply-model-change');
    await modelMarks.first().waitFor({ state: 'visible' });
    assert.equal(await modelMarks.count(), 1, 'Expected one model/effort change marker');
    assert.equal((await modelMarks.innerText()).trim(), '· gpt-5-codex · high');

    // The composer shows the model and effort in use, fits a 320px screen, and opens Codex's /model.
    const modelChip = main.getByTestId('composer-model-chip');
    await page.setViewportSize(MOBILE_VIEWPORT);
    await modelChip.waitFor({ state: 'hidden' });
    await main.getByRole('button', { name: 'Toggle terminal keys' }).click();
    await modelChip.waitFor({ state: 'visible' });
    assert.equal((await modelChip.innerText()).trim(), 'gpt-5-codex · high');
    await page.setViewportSize({ width: 320, height: 568 });
    const chipBox = await modelChip.boundingBox();
    assert.ok(chipBox && chipBox.width > 0 && chipBox.x + chipBox.width <= 320, 'Model chip must fit a 320px screen');
    await assertNoHorizontalOverflow(page, 320);
    await page.setViewportSize(MOBILE_VIEWPORT);
    await modelChip.click();
    await waitFor(
      () => client.calls.some((c) => c.method === 'promptAgent' && c.args[0] === 'p-codex' && c.args[1] === '/model'),
      { label: 'Tapping the model chip sends /model to Codex' },
    );

    // No tap while Codex waits for an answer (/model + Enter would pick the highlighted option)
    // or works; the model stays readable.
    const codexPaneState = client.snapshot.panes.find((p) => p.pane_id === 'p-codex');
    const codexAgentState = client.snapshot.agents.find((a) => a.pane_id === 'p-codex');
    const setCodexStatus = (status) => {
      codexPaneState.agent_status = status;
      codexAgentState.status = status;
      client.emit('event', { type: 'agent_status_changed', pane_id: 'p-codex' });
    };
    for (const status of ['blocked', 'working']) {
      setCodexStatus(status);
      await waitFor(async () => (await modelChip.count()) === 0 || (await modelChip.isDisabled()), {
        label: `Model chip can't be tapped while ${status}`,
      });
    }
    assert.equal(await main.getByRole('button', { name: 'Approve', exact: true }).count(), 0);
    await showCodex('• Messages to be submitted after next tool call (press esc to interrupt and send immediately)\n  ↳ Follow up');
    const queuedNotice = main.getByText('Message queued.', { exact: false });
    await queuedNotice.waitFor();
    await showCodex(codexVisible);
    await queuedNotice.waitFor({ state: 'hidden' });
    assert.ok(!(await main.innerText()).includes('live_work_step'));
    setCodexStatus('idle');
    await waitFor(async () => (await modelChip.count()) === 1 && !(await modelChip.isDisabled()), {
      label: 'Model chip can be tapped again once Codex is idle',
    });

    // Copilot hides routine calls and synthetic memory.
    await back.click();
    await page.locator('aside [role="button"]', { hasText: 'Copilot Task' }).click();
    await main.locator('.md-content strong', { hasText: 'Copilot' }).waitFor({ state: 'visible' });
    assert.equal(await main.locator('span', { hasText: /^Copilot$/ }).count(), 0, 'No repeated assistant labels');
    assert.equal(await main.getByText('view · package.json').count(), 0);
    const copilotDom = await main.textContent();
    assert.ok(copilotDom.includes('Structured Copilot transcript verified.'));
    assert.ok(!copilotDom.includes('SYNTHETIC_MEMORY_SECRET_DO_NOT_SHOW'), 'Copilot synthetic memory leaked');
    assert.ok(!copilotDom.includes('GitHub Copilot CLI v1.0'), 'Copilot raw banner leaked');

    // A visited session's transcript is saved on the device ...
    const codexSavedOnDevice = () =>
      page.evaluate(
        () =>
          new Promise((resolve) => {
            const req = indexedDB.open('herdr-mobile-cache');
            // Never create the database from the test: only look at what the app wrote.
            req.onupgradeneeded = () => req.transaction.abort();
            req.onerror = () => resolve(false);
            req.onsuccess = () => {
              const db = req.result;
              if (!db.objectStoreNames.contains('transcripts')) {
                db.close();
                resolve(false);
                return;
              }
              const get = db.transaction('transcripts', 'readonly').objectStore('transcripts').get('local:p-codex');
              get.onsuccess = () => {
                db.close();
                resolve(Boolean(get.result?.chat?.messages?.length));
              };
              get.onerror = () => {
                db.close();
                resolve(false);
              };
            };
          }),
      );
    await waitFor(codexSavedOnDevice, { timeout: 6000, label: 'Visited Codex transcript saved on the device' });

    // ... so a fresh page paints it at once, marked as updating and unable to answer, while the
    // live read is held back; the live transcript then replaces it.
    let releaseCodexRead = () => {};
    const codexReadGate = new Promise((resolve) => {
      releaseCodexRead = resolve;
    });
    const readPaneBeforeGate = client.readPane;
    client.readPane = async (paneId, opts) => {
      if (paneId === 'p-codex') await codexReadGate;
      return readPaneBeforeGate.call(client, paneId, opts);
    };
    const page2 = await ctx.newPage();
    try {
      const liveSocket = page2.waitForEvent('websocket', ws => new URL(ws.url()).pathname === '/ws/herdr');
      await page2.goto(`${srv.baseUrl}/?machine=local&pane=p-codex`, { waitUntil: 'domcontentloaded' });
      const main2 = page2.locator('main');
      const cachedBadge = main2.getByTestId('chat-cached-badge');
      await cachedBadge.waitFor({ state: 'visible', timeout: 8000 });
      assert.doesNotMatch(await main2.innerText(), /oai-mem-citation|MEMORY\.md|fixture-id/);
      assert.ok(
        (await main2.textContent()).includes('Structured Codex transcript verified.'),
        'The saved copy shows the conversation before the live read',
      );
      assert.equal(
        await main2.locator('button[data-testid="structured-question-option"]').count(),
        0,
        'A saved copy must not offer answer buttons',
      );
      releaseCodexRead();
      client.readPane = readPaneBeforeGate;
      await cachedBadge.waitFor({ state: 'hidden', timeout: 8000 });
      await main2.locator('button[data-testid="structured-question-option"]').first().waitFor({ state: 'visible' });

      // An identical old prompt and an HTTP ACK are not a receipt from Codex.
      const input = main2.locator('textarea');
      await input.fill('hello codex');
      await main2.getByRole('button', { name: 'Send message', exact: true }).click();
      const sendButton = main2.getByRole('button', { name: 'Send message', exact: true });
      const pending = sendButton.locator('svg.lucide-clock');
      await pending.waitFor({ timeout: 5000 });
      const waitingBox = await sendButton.boundingBox();
      assert.equal(await main2.getByText('Sent to Herdr', { exact: true }).count(), 0);
      const appendPrompt = (text) => fs.appendFileSync(codexFile, JSON.stringify({
        timestamp: new Date().toISOString(), type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      }) + '\n');
      appendPrompt('different desktop message');
      await main2.getByText('different desktop message', { exact: true }).waitFor({ timeout: 5000 });
      assert.ok(await pending.isVisible());
      appendPrompt('hello codex');
      await sendButton.locator('svg.lucide-check').waitFor({ timeout: 5000 });
      assert.deepEqual(await sendButton.boundingBox(), waitingBox, 'Receipt must not shift the send button');
      assert.equal(await pending.count(), 0);
      assert.equal(await main2.locator('.reply-tools span:not(.sr-only)').filter({ hasText: 'Codex received' }).count(), 0);
      await input.fill('next unsent edit');
      assert.ok(await sendButton.locator('svg.lucide-arrow-up').isVisible());
      assert.ok(await sendButton.isEnabled());

      // A growing terminal reply appears before JSONL and is replaced by the saved Markdown.
      // Herdr may still report done while the new Codex turn is running.
      const socket2 = await liveSocket;
      const done = socket2.waitForEvent('framereceived', ({ payload }) =>
        JSON.parse(String(payload)).snapshot?.panes?.some(p => p.pane_id === 'p-codex' && p.agent_status === 'done'));
      setCodexStatus('done');
      await done;
      const started = socket2.waitForEvent('framereceived', ({ payload }) =>
        JSON.parse(String(payload)).chatDelta?.turn?.state === 'running');
      fs.appendFileSync(codexFile, JSON.stringify({
        timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 'preview' },
      }) + '\n');
      await started;
      const preview = main2.getByTestId('codex-reply-preview');
      const paintReply = text => setScreen('› hello codex\n• ' + text +
        '\n\n  1 background terminal running · /ps to view · /stop all\n\n› Ask Codex to do anything\n  esc to interrupt');
      const firstFrame = socket2.waitForEvent('framereceived', ({ payload }) =>
        JSON.parse(String(payload)).clean?.includes('Streaming first'));
      paintReply('Streaming first');
      await firstFrame;
      assert.equal(await preview.count(), 0);
      paintReply('Streaming first l');
      await preview.waitFor({ timeout: 5000 });
      paintReply('Streaming first line');
      await waitFor(async () => (await preview.innerText()) === 'Streaming first line', { label: 'First line' });
      paintReply('Streaming first line\n  and more');
      await waitFor(async () => (await preview.innerText()).includes('and more'), { label: 'Growing reply' });
      fs.appendFileSync(codexFile, JSON.stringify({
        timestamp: new Date().toISOString(), type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Streaming **first line** and more' }] },
      }) + '\n');
      await main2.locator('.md-content strong', { hasText: 'first line' }).waitFor({ timeout: 5000 });
      assert.equal(await preview.count(), 0);
      fs.appendFileSync(codexFile, JSON.stringify({
        timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'preview' },
      }) + '\n');
      setScreen(codexVisible);
      setCodexStatus('idle');

      // Only reports linked by an assistant message in this live session may be read.
      const reportPath = '/abcdefghijklmnopqrstuvwx12345678/';
      const reads = [];
      const reader = createServer((req, res) => {
        reads.push(req.url);
        const data = JSON.stringify(['<script>shouldNotRender()</script>',
          '# Release notes\n\n| Check | Result |\n| --- | --- |\n| Tests | OK |\n\n~~~mermaid\ngraph LR\n A --> B\n~~~']);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data) });
        res.end(data);
      });
      await new Promise(resolve => reader.listen(0, '127.0.0.1', resolve));
      try {
        const href = 'http://127.0.0.1:' + reader.address().port + reportPath + '#12';
        fs.appendFileSync(codexFile, JSON.stringify({
          timestamp: new Date().toISOString(), type: 'response_item',
          payload: { type: 'message', id: 'answer-report', role: 'assistant',
            content: [{ type: 'output_text', text: '[Read report](' + href + ')' }] },
        }) + '\n');
        const open = main2.getByRole('link', { name: 'Read report', exact: true });
        await open.waitFor({ timeout: 5000 });
        const post = async (sessionId, link) => fetch(srv.baseUrl + '/api/pane/p-codex/report', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, messageId: 'answer-report', href: link }),
        });
        assert.equal((await post('another-session', href)).status, 404);
        assert.equal((await post('codex-s6', href.slice(0, -1))).status, 404);
        assert.deepEqual(reads, []);
        await open.click();
        const report = page2.getByRole('dialog', { name: 'Read report' });
        await report.getByRole('heading', { name: 'Release notes' }).waitFor({ timeout: 5000 });
        assert.equal(await report.getByRole('cell', { name: 'OK' }).count(), 1);
        await report.getByTestId('mermaid-diagram').waitFor({ timeout: 10000 });
        assert.ok(!(await report.innerText()).includes('shouldNotRender'));
        assert.deepEqual(reads, [reportPath + '12']);
        const chatScroll = () => main2.locator('.overflow-y-auto.overflow-x-hidden').first().evaluate(el => el.scrollTop);
        const previousTop = await chatScroll();
        const cdp = await page2.context().newCDPSession(page2);
        for (const [type, x] of [['touchStart', 280], ['touchMove', 230], ['touchMove', 110], ['touchEnd', 0]]) {
          await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x ? [{ x, y: 145 }] : [] });
        }
        await report.waitFor({ state: 'hidden', timeout: 3000 });
        assert.equal(await chatScroll(), previousTop);
        assert.equal(await input.inputValue(), 'next unsent edit');
        assert.ok(await open.isVisible());
      } finally {
        reader.close();
        reader.closeAllConnections();
      }

      // Teaching runs through the pane bridge, never through a browser connection to a real local service.
      const teachingHref = 'http://127.0.0.1:8789/review#teaching';
      await ctx.context.route('http://127.0.0.1:8789/**', route => route.abort());
      fs.appendFileSync(codexFile, JSON.stringify({
        timestamp: new Date().toISOString(), type: 'response_item',
        payload: { type: 'message', id: 'answer-teaching', role: 'assistant',
          content: [{ type: 'output_text', text: '[Review decisions](' + teachingHref + ')' }] },
      }) + '\n');
      const review = main2.getByRole('link', { name: 'Review decisions', exact: true });
      await review.waitFor({ timeout: 5000 });
      const requestTeaching = (sessionId, href) => fetch(srv.baseUrl + '/api/pane/p-codex/teaching', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, messageId: 'answer-teaching', href }),
      });
      assert.equal((await requestTeaching('another-session', teachingHref)).status, 404);
      assert.equal((await requestTeaching('codex-s6', teachingHref + '#teaching')).status, 404);
      assert.deepEqual(teachingCalls, []);

      await review.click();
      const teaching = page2.getByRole('dialog', { name: 'Review decisions' });
      const action = name => teaching.getByRole('button', { name, exact: true });
      await teaching.getByText(lessons[0].question).waitFor({ timeout: 5000 });
      assert.equal(await teaching.getByText('原判断').count(), 0);
      assert.ok(!(await teaching.innerText()).includes(prediction));
      await teaching.getByRole('radio', { name: 'Inspect preview' }).click();
      const reason = 'The logs are already clean';
      await teaching.getByRole('textbox', { name: '你的想法或例外情况' }).fill(reason);
      await action('提交').click();
      await teaching.getByText(prediction).waitFor({ timeout: 5000 });
      const comparison = await teaching.innerText();
      assert.match(comparison, /你的回答/);
      assert.match(comparison, /Inspect preview/);
      assert.match(comparison, /原判断/);
      await assertNoHorizontalOverflow(page2, MOBILE_VIEWPORT.width);
      await action('下一题').click();
      await teaching.getByText(lessons[1].question).waitFor();
      await action('跳过').click();
      await teaching.getByText('今天没有待答的题目。').waitFor();
      const recent = teaching.locator('summary', { hasText: '最近的回答' });
      await recent.click();
      await action('撤回回答').click();
      await recent.waitFor({ state: 'hidden' });
      const submissions = teachingCalls.filter(Boolean);
      assert.deepEqual(submissions.map(({ id, revision, action, option, reason }) =>
        [id, revision, action, option, reason]), [
        [lessons[0].id, 1, 'answer', 1, reason],
        [lessons[1].id, 1, 'skip', null, ''],
        [lessons[0].id, 2, 'withdraw', null, ''],
      ]);
      assert.ok(submissions.every(({ seconds }) => Number.isInteger(seconds) && seconds >= 0 && seconds <= 300));
      await action('Back to conversation').click();
      await teaching.waitFor({ state: 'hidden' });
      assert.equal(await input.inputValue(), 'next unsent edit');

      // Pressing on a session card starts fetching its transcript before the tap lands.
      await main2.getByRole('button', { name: 'Back to sessions' }).click();
      const claudeCard2 = page2.locator('aside [role="button"]', { hasText: 'Claude Task' });
      await claudeCard2.waitFor({ state: 'visible' });
      const box = await claudeCard2.boundingBox();
      const prefetched = page2.waitForRequest(
        (req) => new URL(req.url()).pathname === '/api/pane/p-claude/messages',
        { timeout: 5000 },
      );
      await claudeCard2.dispatchEvent('pointerdown', {
        button: 0,
        isPrimary: true,
        pointerType: 'touch',
        clientX: box.x + 24,
        clientY: box.y + 24,
      });
      await prefetched;
    } finally {
      releaseCodexRead();
      client.readPane = readPaneBeforeGate;
      await page2.close().catch(() => {});
    }

    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 7: Mobile Shell Typing (Chat, Term Live mode + Backspace, & TUI Shell ConPTY)
// ---------------------------------------------------------------------------

async function runSuite7(browser) {
  const tmpDir = makeTempDir('s7');
  let app = null;
  let ctx = null;
  try {
    const cwdShell = ensureDir(path.join(tmpDir, 'repos', 'shell-work'));

    const snapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-shell',
      focused_pane_id: 'p-shell',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Terminal', focused: true, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { tab_id: 't-shell', workspace_id: 'ws-1', number: 1, label: 'PowerShell', focused: true, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-shell',
          workspace_id: 'ws-1',
          tab_id: 't-shell',
          focused: true,
          cwd: cwdShell,
          terminal_title: 'pwsh.exe',
          agent_status: 'unknown',
        },
      ],
      agents: [],
    };

    const client = new MockHerdrClient(
      snapshot,
      {
        'p-shell': { ansi: 'PS > \r\n', clean: 'PS > \n' },
      },
      { enableSendInput: true },
    );

    const mapChanges = [];
    const workMapProvider = async change => {
      if (change) {
        mapChanges.push(change);
        return { id: change.id, message: '已调整优先级。' };
      }
      const item = {
        id: 'goal', version: 'v1', title: 'Check release readiness', group: 'Release',
        priority: mapChanges.length ? 'high' : 'normal', actor: 'Team', state: 'Open', reason: 'New',
        acceptance: 'Confirm in target environment', evidence: 'Preview ready', next_step: 'Verify sample',
        updated: 100, links: [], goals: [], can_undo: !!mapChanges.length,
      };
      return { slot: '14:00', focus: '看变化', check: [item.id], groups: [{ name: item.group, frequency: '每天三次', items: [item] }] };
    };
    const panes = createFakePaneStreams();
    const srv = await startIsolatedServer(tmpDir, {
      herdrClient: client,
      workMapProvider,
      paneStreamFactory: panes.factory,
    });
    app = srv.app;

    ctx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    const page = await ctx.newPage();
    await page.goto(`${srv.baseUrl}/?machine=local&pane=p-shell`, { waitUntil: 'networkidle' });

    // 1. Chat mode on pwsh.exe shell pane
    const shellTextarea = page.locator('textarea[placeholder="Run command in shell…"]');
    await shellTextarea.waitFor({ state: 'visible' });
    assert.equal(await shellTextarea.getAttribute('autocapitalize'), 'none');
    assert.equal(await shellTextarea.getAttribute('autocorrect'), 'off');

    await shellTextarea.fill('ls -la');
    await shellTextarea.press('Enter');

    await waitFor(
      () =>
        client.calls.some(
          (c) =>
            c.method === 'sendInput' &&
            c.args[0] === 'p-shell' &&
            c.args[1]?.text === 'ls -la' &&
            Array.isArray(c.args[1]?.keys) &&
            c.args[1].keys.includes('enter'),
        ),
      { label: 'server received sendInput for shell command' },
    );
    assert.equal(
      client.calls.filter((c) => c.method === 'promptAgent').length,
      0,
      'Shell pane must NOT route commands to promptAgent',
    );

    // Only desktop offers the separate snapshot view.
    const terminalTab = page.locator('main header button[aria-pressed]', { hasText: /^Terminal$/ });
    assert.equal(await terminalTab.count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Session actions' }).count(), 0);
    await page.setViewportSize({ width: 800, height: 700 });
    await terminalTab.click();
    const terminal = page.locator('main .xterm');
    await terminal.waitFor();
    const actions = page.getByRole('button', { name: 'Session actions' });
    await actions.click();
    const scrolling = page.getByRole('checkbox', { name: 'Horizontal scrolling' });
    assert.equal(await scrolling.isChecked(), false);
    const fitWidth = (await terminal.boundingBox()).width;
    await scrolling.check();
    await waitFor(async () => (await terminal.boundingBox()).width > fitWidth,
      { label: 'wide terminal can scroll horizontally' });
    await scrolling.uncheck();
    await actions.click();
    await page.setViewportSize(MOBILE_VIEWPORT);
    await terminal.waitFor({ state: 'detached' });
    assert.equal(await terminalTab.count(), 0);
    assert.equal(panes.streams.length, 0, 'Returning to mobile must not take over the terminal');
    await page.locator('button[aria-label="Switch to live keys mode"]').click();

    const liveInput = page.locator('input[placeholder="Live keys (type / IME)…"]');
    await liveInput.waitFor({ state: 'visible' });
    await liveInput.focus();
    await page.keyboard.type('hi');
    await page.keyboard.press('Backspace');

    await waitFor(
      () => {
        const sentText = client.calls
          .filter((c) => c.method === 'sendText' && c.args[0] === 'p-shell')
          .map((c) => c.args[1])
          .join('');
        const sentBackspace = client.calls.some(
          (c) =>
            c.method === 'sendKeys' &&
            c.args[0] === 'p-shell' &&
            Array.isArray(c.args[1]) &&
            c.args[1].includes('Backspace'),
        );
        return sentText.includes('hi') && sentBackspace;
      },
      { label: 'Live mode sent sendText(hi) and sendKeys([Backspace])' },
    );

    // A shell is accessible by direct link but only joins the mobile list after agent detection.
    await page.getByRole('button', { name: 'Back to sessions' }).click();
    await page.locator('aside').getByText('No active sessions', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Open shell', exact: true }).waitFor();
    client.snapshot.panes[0].agent = 'codex';
    client.snapshot.panes[0].agent_status = 'idle';
    client.snapshot.agents.push({ pane_id: 'p-shell', kind: 'codex', status: 'idle' });
    client.emit('event', { type: 'snapshot_refresh' });
    await page.locator('aside h3').first().click();
    await page.locator('main header h2').waitFor();
    // 3. TUI on a session opens THAT session (not whatever the computer's Herdr TUI shows).
    const sessionTitle = (await page.locator('main header h2').innerText()).trim();
    const openSessionTerminal = () =>
      page.locator('main header').getByRole('button', { name: 'Open terminal' }).click();
    await openSessionTerminal();
    await waitFor(() => panes.streams.length === 1, { label: 'TUI opened the session pane stream' });
    assert.equal(panes.streams[0].opts.paneId, 'p-shell');
    await waitFor(
      async () => (await page.locator('main .xterm-rows').innerText()).includes('SESSION p-shell OPEN'),
      { label: "the session's own terminal on screen" },
    );
    await page.waitForFunction(() =>
      [...document.fonts].some(font => font.family.includes('Symbols Nerd Font Mono') && font.status === 'loaded')
    );
    assert.equal(
      await page.locator('main button', { hasText: /^Session$/ }).getAttribute('aria-pressed'),
      'true',
    );
    assert.equal((await page.locator('main header h2').innerText()).trim(), sessionTitle);
    const toolbarFits = await page.evaluate((width) => {
      const buttons = [...document.querySelectorAll('main button')].filter((b) =>
        /^(Session|Herdr TUI|Shell)$/.test(b.textContent.trim()) || b.getAttribute('aria-label') === 'Reconnect PTY',
      );
      return buttons.length === 3 && buttons.every((b) => {
        const r = b.getBoundingClientRect();
        return r.left >= 0 && r.right <= width;
      });
    }, MOBILE_VIEWPORT.width);
    assert.ok(toolbarFits, 'Session, Shell and Reconnect fit on a 390px phone');
    assert.equal(await page.getByRole('button', { name: 'Herdr TUI', exact: true }).count(), 0);
    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);

    const toCmdMode = page.locator('button[aria-label="Switch to command line mode"]');
    if (await toCmdMode.isVisible()) await toCmdMode.click();
    const sessionCmd = page.locator('input[placeholder="Run command…"]');
    await sessionCmd.waitFor({ state: 'visible' });
    const sendCommand = page.getByRole('button', { name: 'Send command', exact: true });
    const inputs = panes.streams[0].inputs;
    const start = inputs.length;
    await sessionCmd.fill('检查 E2E_SESSION_OK');
    await sendCommand.click();
    await waitFor(() => inputs.length > start, { label: 'one tap submits the Codex prompt' });
    assert.deepEqual(inputs.slice(start), ['检查 E2E_SESSION_OK\x1b[C\r']);
    await sessionCmd.press('Enter');
    await waitFor(() => inputs.length > start + 1, { label: 'empty command sends plain Enter' });
    assert.equal(inputs[start + 1], '\r');

    // Hiding the page lets the pane go (the computer gets its size back); coming back reopens it.
    const setVisibility = (state) =>
      page.evaluate((s) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    await setVisibility('hidden');
    await waitFor(() => panes.streams[0].closed, { label: 'hidden page let the pane go' });
    await setVisibility('visible');
    await waitFor(() => panes.streams.length === 2 && !panes.streams[1].closed, {
      label: 'visible page opened the session again',
    });

    await page.getByRole('button', { name: 'Back to chat' }).click();
    await waitFor(() => panes.streams[1].closed, { label: 'back to chat releases the terminal' });
    await page.locator('main textarea').waitFor();
    assert.equal((await page.locator('main header h2').innerText()).trim(), sessionTitle);
    await openSessionTerminal();
    await waitFor(() => panes.streams.length === 3 && !panes.streams[2].closed, {
      label: 'TUI on the session opened it again',
    });

    // 4. Shell -> verify real PTY connects & Cmd input sends + clears
    await page.locator('main button', { hasText: /^Shell$/ }).click();
    await waitFor(() => panes.streams[2].closed, { label: 'switching to Shell releases the session' });
    assert.equal((await page.locator('main header h2').innerText()).trim(), 'Shell');
    assert.equal(await page.getByRole('button', { name: 'Herdr TUI', exact: true }).count(), 0);

    // Switch back from Live mode to Cmd mode so 'Run command…' input is active
    const toCmdBtn = page.locator('button[aria-label="Switch to command line mode"]');
    if (await toCmdBtn.isVisible()) {
      await toCmdBtn.click();
    }

    // Wait for real PTY shell connection (green Connected dot)
    await page.locator('main span[title="Connected"]').waitFor({ state: 'visible', timeout: 10_000 });

    const cmdInput = page.locator('input[placeholder="Run command…"]');
    await cmdInput.waitFor({ state: 'visible' });
    await cmdInput.fill('echo E2E_SHELL_OK');
    await cmdInput.press('Enter');

    await waitFor(async () => (await cmdInput.inputValue()) === '', {
      label: 'TUI Cmd input cleared after sending to real PTY',
    });

    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    await page.close();
    await checkLegacyTeachingPane(await ctx.newPage(), client, srv.baseUrl, cwdShell, mapChanges);
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function checkLegacyTeachingPane(page, client, baseUrl, cwd, mapChanges) {
  // Only the live form belongs in the mobile list. A shell can retain the same tab title after exit.
  const workspace_id = 'ws-teaching';
  client.snapshot.workspaces.push({ workspace_id, number: 2, label: 'WorkAgent', pane_count: 2, tab_count: 2 });
  for (const [index, pane_id] of ['p-teaching', 'p-exited'].entries()) {
    const tab_id = 'tab-' + pane_id;
    client.snapshot.tabs.push({ workspace_id, tab_id, number: index + 1, label: '教学反馈', pane_count: 1 });
    client.snapshot.panes.push({ workspace_id, tab_id, pane_id, terminal_id: 'term-' + pane_id, cwd });
  }
  const question = {
    id: 'a'.repeat(24), revision: 1, today: true, state: 'open', topic: 'Release checks',
    situation: 'A preview is ready.', question: 'Which check comes first?',
    options: ['Check logs', 'Inspect preview', 'Wait'],
  };
  const revision = '0011223344556677';
  const screen = (revision, item) => {
    const clean = 'WA-TEACH/1 ' + JSON.stringify({ revision, questions: [item], position: 1, total: 1 }) + '\n教学反馈 >';
    return { ansi: clean, clean };
  };
  client.paneContent['p-teaching'] = screen(revision, question);
  client.paneContent['p-exited'] = { ansi: 'PS > ', clean: 'PS > ' };
  client.emit('event', { type: 'snapshot_refresh' });
  await page.route('**/api/health', async route => {
    const response = await route.fetch();
    const health = await response.json();
    delete health.teachingForms;
    await route.fulfill({ response, json: health });
  });
  const writes = () => client.calls.filter(c => ['p-teaching', 'p-exited'].includes(c.args[0]) &&
    ['sendInput', 'sendText', 'sendKeys', 'promptAgent'].includes(c.method));
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  const mapUrl = baseUrl + '/api/work-map';
  assert.equal((await fetch(mapUrl)).status, 403);
  const mapHeaders = { 'X-Herdr-Work-Map': '1', 'Content-Type': 'application/json' };
  assert.equal((await fetch(mapUrl + '?machine=remote', { headers: mapHeaders })).status, 403);
  assert.equal((await fetch(mapUrl, { method: 'POST', headers: mapHeaders, body: '{"action":"dispatch"}' })).status, 400);
  await page.getByRole('button', { name: '核对工作', exact: true }).click();
  const map = page.getByRole('dialog', { name: '工作核对' });
  await map.getByText('Check release readiness').waitFor();
  await map.getByText('工作全貌', { exact: true }).click();
  await map.getByText('调整', { exact: true }).click();
  await map.getByLabel('这次调整属于').selectOption('decide');
  await map.getByLabel('优先级').selectOption('high');
  await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
  assert.deepEqual(mapChanges, []);
  await map.getByText('保存调整', { exact: true }).click();
  await map.getByText('已调整优先级。').waitFor();
  assert.deepEqual(mapChanges, [{ id: 'goal', version: 'v1', note: '', action: 'decide', priority: 'high' }]);
  await map.getByRole('button', { name: '返回', exact: true }).click();
  assert.deepEqual(writes(), []);
  const card = page.locator('aside [role="button"] h3', { hasText: /^教学反馈$/ });
  await card.click({ timeout: 5000 });
  const main = page.locator('main');
  await main.getByText(question.question, { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await main.getByRole('radio').count(), 3);
  for (const name of question.options) assert.ok(await main.getByRole('radio', { name, exact: true }).isVisible());
  assert.equal(await main.getByPlaceholder(/Run command|Live keys/).count(), 0);
  assert.equal(await main.getByRole('button', { name: /terminal/i }).count(), 0);
  assert.doesNotMatch(await main.innerText(), /WA-TEACH\/1|教学反馈 >|原判断/);
  await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
  await main.getByRole('radio', { name: question.options[1] }).click();
  const reason = '检查预览\n日志已通过';
  await main.getByRole('textbox', { name: '你的想法或例外情况' }).fill(reason);
  assert.deepEqual(writes(), []);
  await main.getByRole('button', { name: '提交', exact: true }).click();
  await waitFor(() => writes().length > 0, { label: 'explicit teaching submission' });
  const [write] = writes();
  assert.equal(write.method, 'sendInput');
  assert.equal(write.args[0], 'p-teaching');
  const { text, keys } = write.args[1];
  assert.deepEqual(keys, ['enter']);
  assert.match(text, /^#WA1:[A-Za-z0-9_-]+$/);
  const payload = JSON.parse(Buffer.from(text.slice(5), 'base64url').toString('utf8'));
  const { seconds } = payload.submission;
  assert.ok(Number.isInteger(seconds) && seconds >= 0 && seconds <= 300);
  assert.deepEqual(payload, { revision, submission: {
    id: question.id, revision: 1, action: 'answer', option: 1, reason, seconds,
  } });
  const prediction = 'Prioritize logs before preview';
  client.paneContent['p-teaching'] = screen('0011223344556678', {
    ...question, revision: 2, state: 'answered', choice: question.options[1], reason, prediction,
    at: Math.floor(Date.now() / 1000),
  });
  await main.getByText(prediction, { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(writes().length, 1);
}

// ---------------------------------------------------------------------------
// Suite 8: Push Notifications Modal, iOS Home Screen Banner, & 3-Channel Deep-Link Navigation
// ---------------------------------------------------------------------------

async function runSuite8(browser) {
  const tmpDir = makeTempDir('s8');
  let app = null;
  let ctx = null;
  let iosCtx = null;
  try {
    const cwdAlpha = ensureDir(path.join(tmpDir, 'repos', 'alpha'));
    const cwdBeta = ensureDir(path.join(tmpDir, 'repos', 'beta'));

    const snapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 'p-alpha',
      focused_pane_id: 'p-alpha',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Core', focused: true, pane_count: 2, tab_count: 2 },
      ],
      tabs: [
        { tab_id: 't-alpha', workspace_id: 'ws-1', number: 1, label: 'Alpha', focused: true, pane_count: 1 },
        { tab_id: 't-mid', workspace_id: 'ws-1', number: 2, label: 'Beta', focused: false, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-alpha',
          workspace_id: 'ws-1',
          tab_id: 't-alpha',
          focused: true,
          cwd: cwdAlpha,
          agent: 'claude',
          agent_status: 'idle',
        },
        {
          pane_id: 'p-mid',
          workspace_id: 'ws-1',
          tab_id: 't-mid',
          focused: false,
          cwd: cwdBeta,
          agent: 'claude',
          agent_status: 'idle',
        },
      ],
      agents: [
        { pane_id: 'p-alpha', kind: 'claude', status: 'idle' },
        { pane_id: 'p-mid', kind: 'claude', status: 'idle' },
      ],
    };

    const client = new MockHerdrClient(snapshot, {
      'p-alpha': { ansi: 'Alpha ready', clean: 'Alpha ready' },
      'p-mid': { ansi: 'Beta ready', clean: 'Beta ready' },
    });

    const srv = await startIsolatedServer(tmpDir, { herdrClient: client });
    app = srv.app;

    // Part A: NotificationsModal switches + toggle Task finishes
    ctx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    const page = await ctx.newPage();
    await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });

    await page.locator('button[aria-label="Notifications"]').click();
    const switches = page.locator('[role="switch"]');
    assert.equal(await switches.count(), 3, 'Expected 3 switches in NotificationsModal');

    const doneSwitch = page.locator('[role="switch"][aria-label="Notify when task finishes"]');
    const before = await doneSwitch.getAttribute('aria-checked');
    assert.equal(before, 'true');
    await doneSwitch.click();
    assert.equal(await doneSwitch.getAttribute('aria-checked'), 'false');
    await doneSwitch.click();
    assert.equal(await doneSwitch.getAttribute('aria-checked'), 'true');
    await page.locator('button[aria-label="Close notifications"]').click();

    // Part B: iPhone Safari non-standalone UA -> Home Screen install banner with zero overflow
    iosCtx = await createTrackedContext(browser, {
      viewport: MOBILE_VIEWPORT,
      userAgent: IPHONE_UA,
    });
    const iosPage = await iosCtx.newPage();
    await iosPage.goto(srv.baseUrl, { waitUntil: 'networkidle' });
    await iosPage.locator('button[aria-label="Notifications"]').click();
    await iosPage
      .getByText('Install to Home Screen for iPhone Push')
      .waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(iosPage, MOBILE_VIEWPORT.width);
    iosCtx.assertNoErrors();
    await iosCtx.context.close();
    iosCtx = null;

    // Part C: 3 Deep-Link Navigation Channels (Alpha <-> Beta + dismissing open modals)
    // Open notification settings from the list while Alpha is selected.
    await page.locator('aside [role="button"]', { hasText: 'Alpha' }).click();
    await page.locator('main header h2', { hasText: 'Alpha' }).click();
    assert.equal(await page.getByRole('dialog', { name: 'Quick switcher' }).count(), 0);
    await page.getByRole('button', { name: 'Back to sessions' }).click();
    await page.getByRole('button', { name: 'Notifications', exact: true }).click();
    await page.locator('button[aria-label="Close notifications"]').waitFor({ state: 'visible' });

    // Channel 1: Cache Storage 'herdr-nav-v1' + focus wake (dropped postMessage fallback)
    await page.evaluate(async () => {
      const cache = await caches.open('herdr-nav-v1');
      await cache.put(
        '/__herdr_pending_nav',
        new Response(
          JSON.stringify({
            id: 'e2e-cache-nav-1',
            machineId: 'local',
            paneId: 'p-mid',
            ts: Date.now(),
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
      );
      window.dispatchEvent(new Event('focus'));
    });

    await page.locator('button[aria-label="Close notifications"]').waitFor({ state: 'hidden' });
    await page.locator('main header h2', { hasText: 'Beta' }).waitFor({ state: 'visible' });

    // Channel 2: BroadcastChannel('herdr-nav') while NewSessionModal is open
    await page.getByRole('button', { name: 'Back to sessions' }).click();
    await page.getByRole('button', { name: 'New Session', exact: true }).first().click();
    await page.locator('.modal-viewport > div').waitFor({ state: 'visible' });

    await page.evaluate(() => {
      const bc = new BroadcastChannel('herdr-nav');
      bc.postMessage({
        type: 'OPEN_PANE',
        id: 'e2e-bc-nav-2',
        machineId: 'local',
        paneId: 'p-alpha',
      });
      bc.close();
    });

    await page.locator('.modal-viewport > div').waitFor({ state: 'hidden' });
    await page.locator('main header h2', { hasText: 'Alpha' }).waitFor({ state: 'visible' });

    // Channel 3: Cold-start URL /?machine=local&pane=p-mid
    const coldPage = await ctx.newPage();
    await coldPage.goto(`${srv.baseUrl}/?machine=local&pane=p-mid`, { waitUntil: 'networkidle' });
    await coldPage.locator('main header h2', { hasText: 'Beta' }).waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(coldPage, MOBILE_VIEWPORT.width);

    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    ctx.assertNoErrors();
  } finally {
    if (iosCtx) await iosCtx.context.close().catch(() => {});
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 9: iOS standalone safe area and header placement
// ---------------------------------------------------------------------------

async function runSuite9(browser) {
  const tmpDir = makeTempDir('s9');
  let app = null;
  let pwaCtx = null;
  let safariCtx = null;
  try {
    const cwdApp = ensureDir(path.join(tmpDir, 'repos', 'pwa-app'));
    const snapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-1',
      focused_pane_id: 'p-1',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Mobile', focused: true, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { tab_id: 't-1', workspace_id: 'ws-1', number: 1, label: 'pwa-app', focused: true, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-1',
          workspace_id: 'ws-1',
          tab_id: 't-1',
          focused: true,
          cwd: cwdApp,
          agent: 'claude',
          agent_status: 'idle',
        },
      ],
      agents: [{ pane_id: 'p-1', kind: 'claude', status: 'idle' }],
    };

    const client = new MockHerdrClient(snapshot, { 'p-1': { ansi: 'Ready', clean: 'Ready' } });
    const srv = await startIsolatedServer(tmpDir, { herdrClient: client, paneStreamFactory: createFakePaneStreams().factory });
    app = srv.app;

    // Part A: Simulated iPhone Standalone PWA (390x844, navigator.standalone = true, env safe-area = 0px)
    pwaCtx = await createTrackedContext(browser, {
      hasTouch: true,
      viewport: MOBILE_VIEWPORT,
      userAgent: IPHONE_UA,
    });
    await pwaCtx.context.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', {
        configurable: true,
        get: () => true,
      });
      Object.defineProperty(window, 'screen', {
        configurable: true,
        value: { width: 390, height: 844, availWidth: 390, availHeight: 844 },
      });
    });

    const pwaPage = await pwaCtx.newPage();
    await pwaPage.goto(srv.baseUrl, { waitUntil: 'networkidle' });

    // With a default status bar iOS can already exclude the status area from the viewport.
    const homeHeader = pwaPage.locator('aside header');
    const paddingTop = (header) => header.evaluate((el) => getComputedStyle(el).paddingTop);
    assert.equal(await paddingTop(homeHeader), '0px', 'Do not reserve a second status bar');

    // Simulate an edge-to-edge viewport, including a subsequent rotation.
    const cdp = await pwaCtx.context.newCDPSession(pwaPage);
    const swipe = async (x, y, dx, dy = 0, duringDrag) => {
      const touch = (type, step) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: step === null ? [] : [{ x: x + dx * step, y: y + dy * step }],
      });
      await touch('touchStart', 0);
      await touch('touchMove', 0.3);
      await touch('touchMove', 1);
      if (duringDrag) await duringDrag();
      await touch('touchEnd', null);
      await pwaPage.locator('[data-dragging]').waitFor({ state: 'detached', timeout: 2000 });
      await pwaPage.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
    const setInset = async (top) => {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top } });
      await waitFor(async () => (await paddingTop(homeHeader)) === top + 'px', {
        label: 'Home follows the safe area without adding extra padding',
      });
    };
    await setInset(62);
    await setInset(0);
    await setInset(47);

    await pwaPage.locator('aside [role="button"]', { hasText: 'pwa-app' }).click();
    await pwaPage.locator('main header h2', { hasText: 'pwa-app' }).waitFor({ state: 'visible' });
    const chatHeader = await pwaPage.locator('main header').evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return { position: cs.position, paddingTop: cs.paddingTop };
    });
    assert.equal(chatHeader.position, 'absolute', `Expected Chat header position: absolute, got ${chatHeader.position}`);
    assert.equal(chatHeader.paddingTop, '47px');
    await pwaPage.setViewportSize({ width: 874, height: 402 });
    assert.equal(await pwaPage.locator('aside').isVisible(), false, 'Touch landscape keeps a single column');
    assert.ok(await pwaPage.getByRole('button', { name: 'Back to sessions' }).isVisible());
    await pwaPage.setViewportSize(MOBILE_VIEWPORT);

    const chatPage = pwaPage.locator('main');
    const checkDrag = async (offset) => {
      await waitFor(async () => Math.abs((await chatPage.boundingBox()).x - offset) < 2,
        { timeout: 1500, label: 'page follows the finger' });
      assert.ok(await homeHeader.isVisible(), 'real session list is revealed while dragging');
    };
    await swipe(280, 360, -30, 0, () => checkDrag(-30));
    assert.equal((await chatPage.boundingBox()).x, 0, 'a short drag springs back');
    assert.ok(!await homeHeader.isVisible());
    await swipe(280, 360, -90, -180);
    assert.ok(await pwaPage.locator('main').isVisible(), 'short and vertical gestures stay in chat');
    await pwaPage.locator('main textarea').fill('unsent draft');
    const inputBox = await pwaPage.locator('main textarea').boundingBox();
    await swipe(inputBox.x + inputBox.width - 10, inputBox.y + 12, -140);
    assert.ok(await pwaPage.locator('main').isVisible(), 'editing a draft must not navigate back');
    await swipe(280, 360, -180, 0, () => checkDrag(-180));
    await homeHeader.waitFor({ state: 'visible', timeout: 3000 });
    await pwaPage.getByRole('button', { name: 'Search sessions' }).tap();
    await pwaPage.getByRole('searchbox').waitFor();
    await swipe(20, 300, 145);
    await pwaPage.getByRole('searchbox').waitFor({ state: 'hidden', timeout: 3000 });
    const brand = await pwaPage.getByRole('button', { name: 'Herdr · Copilot usage' }).boundingBox();
    assert.ok(brand);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: brand.x + 16, y: brand.y + 18 }],
    });
    const usage = pwaPage.getByRole('dialog', { name: 'Copilot usage' });
    await usage.waitFor({ timeout: 3000 });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await usage.getByText('24.25%').waitFor();
    assert.equal(await usage.evaluate(el => getComputedStyle(el).borderWidth), '0px');
    assert.equal(await usage.evaluate(el => getComputedStyle(el).outlineWidth), '0px');
    assert.equal(await usage.getByRole('button').count(), 0);
    await swipe(290, 420, -170);
    await usage.waitFor({ state: 'hidden', timeout: 3000 });
    // Keep the finger down as the sheet opens, as on iOS.
    const title = pwaPage.locator('aside h3').first();
    const bounds = await title.boundingBox();
    assert.ok(bounds);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: bounds.x + 10, y: bounds.y + bounds.height / 2 }],
    });
    const sheet = pwaPage.getByRole('dialog', { name: 'Session actions' });
    await sheet.waitFor({ state: 'visible', timeout: 3000 });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    assert.equal(await sheet.locator('h2').evaluate(el => getComputedStyle(el).userSelect), 'none');
    assert.equal(await pwaPage.evaluate(() => window.getSelection()?.toString()), '');
    assert.equal(await sheet.getByRole('region', { name: 'Copilot monthly usage' }).count(), 0);
    await sheet.getByRole('button', { name: /Rename Session/ }).click();
    const rename = sheet.getByPlaceholder('Session title');
    await rename.waitFor();
    assert.equal(await rename.evaluate(el => getComputedStyle(el).userSelect), 'text');
    await rename.press('Escape');
    assert.equal(await sheet.getByRole('button', { name: 'Open terminal' }).count(), 0);
    await swipe(20, 300, 170);
    await sheet.waitFor({ state: 'hidden', timeout: 3000 });
    await title.tap();
    await pwaPage.setViewportSize({ width: 320, height: 568 });
    const openTerminal = pwaPage.locator('main header').getByRole('button', { name: 'Open terminal' });
    await openTerminal.waitFor();
    const titleBox = await pwaPage.locator('main header h2').boundingBox();
    const actionBox = await openTerminal.boundingBox();
    assert.ok(titleBox.width > 0 && titleBox.x + titleBox.width <= actionBox.x);
    assert.ok(actionBox.x + actionBox.width <= 320);
    await openTerminal.click();
    await pwaPage.getByRole('button', { name: 'Back to chat' }).waitFor();
    const termHeader = await pwaPage.locator('main header').evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return { position: cs.position, paddingTop: cs.paddingTop };
    });
    assert.equal(termHeader.position, 'relative', `Expected Term header position: relative, got ${termHeader.position}`);
    assert.equal(termHeader.paddingTop, '47px');

    await pwaPage.locator('main .xterm').waitFor({ state: 'visible', timeout: 5000 });
    await swipe(20, 210, 154);
    await openTerminal.waitFor({ timeout: 3000 });
    assert.equal(await pwaPage.locator('main textarea').inputValue(), 'unsent draft');
    await pwaPage.emulateMedia({ reducedMotion: 'reduce' });
    await swipe(20, 210, 154, 0, async () => {
      assert.equal((await chatPage.boundingBox()).x, 0, 'reduced motion keeps the page still');
      assert.ok(!await homeHeader.isVisible());
    });
    await pwaPage.emulateMedia({ reducedMotion: 'no-preference' });
    await homeHeader.waitFor({ state: 'visible', timeout: 3000 });
    for (const name of ['Notifications', 'New Session']) {
      await homeHeader.getByRole('button', { name, exact: true }).tap();
      const modal = pwaPage.getByRole('dialog');
      await modal.waitFor({ timeout: 3000 });
      await swipe(260, 80, -150);
      await modal.waitFor({ state: 'hidden', timeout: 3000 });
      assert.ok(await homeHeader.isVisible());
    }
    await assertNoHorizontalOverflow(pwaPage, 320);
    pwaCtx.assertNoErrors();

    // Part B: Regular non-standalone Safari keeps headerPaddingTop === '0px'
    safariCtx = await createTrackedContext(browser, {
      viewport: MOBILE_VIEWPORT,
      userAgent: IPHONE_UA,
    });
    await safariCtx.context.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', {
        configurable: true,
        get: () => false,
      });
      Object.defineProperty(window, 'screen', {
        configurable: true,
        value: { width: 390, height: 844, availWidth: 390, availHeight: 844 },
      });
    });

    const safariPage = await safariCtx.newPage();
    await safariPage.goto(srv.baseUrl, { waitUntil: 'networkidle' });
    const safariPaddingTop = await safariPage
      .locator('aside header')
      .evaluate((el) => window.getComputedStyle(el).paddingTop);
    assert.equal(
      safariPaddingTop,
      '0px',
      `Expected non-standalone Safari Home header padding-top: 0px, got ${safariPaddingTop}`,
    );

    await assertNoHorizontalOverflow(safariPage, MOBILE_VIEWPORT.width);
    safariCtx.assertNoErrors();
  } finally {
    if (pwaCtx) await pwaCtx.context.close().catch(() => {});
    if (safariCtx) await safariCtx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 10: Multi-Machine (Local <-> gpu-box identical pane_id 'w1:p1') & Desktop 1280x800
// ---------------------------------------------------------------------------

async function runSuite10(browser) {
  const tmpDir = makeTempDir('s10');
  let app = null;
  let ctx = null;
  try {
    const cwdLocal = ensureDir(path.join(tmpDir, 'repos', 'local-api'));

    const localSnapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-local',
      focused_tab_id: 't-local',
      focused_pane_id: 'w1:p1',
      workspaces: [
        { workspace_id: 'ws-local', number: 1, label: 'Workstation', focused: true, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { tab_id: 't-local', workspace_id: 'ws-local', number: 1, label: 'Local API', focused: true, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'w1:p1',
          workspace_id: 'ws-local',
          tab_id: 't-local',
          focused: true,
          cwd: cwdLocal,
          terminal_title: 'Local API',
          agent_status: 'idle',
        },
      ],
      agents: [],
    };

    const gpuSnapshot = {
      version: '0.9.1',
      protocol: 2,
      focused_workspace_id: 'ws-gpu',
      focused_tab_id: 't-gpu',
      focused_pane_id: 'w1:p1',
      workspaces: [
        { workspace_id: 'ws-gpu', number: 1, label: 'Training', focused: true, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { tab_id: 't-gpu', workspace_id: 'ws-gpu', number: 1, label: 'GPU Trainer', focused: true, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'w1:p1',
          workspace_id: 'ws-gpu',
          tab_id: 't-gpu',
          focused: true,
          cwd: '/home/ubuntu/trainer',
          terminal_title: 'GPU Trainer',
          agent_status: 'working',
        },
      ],
      agents: [],
    };

    const localClient = new MockHerdrClient(localSnapshot, {
      'w1:p1': { ansi: 'LOCAL_API_LIVE_OUTPUT', clean: 'LOCAL_API_LIVE_OUTPUT' },
    });
    const gpuClient = new MockHerdrClient(gpuSnapshot, {
      'w1:p1': { ansi: 'GPU_TRAINER_EPOCH_42', clean: 'GPU_TRAINER_EPOCH_42' },
    });

    const srv = await startIsolatedServer(tmpDir, {
      herdrClient: localClient,
      machines: [
        {
          id: 'gpu-box',
          label: 'gpu-box',
          target: 'ubuntu@gpu-box',
          client: gpuClient,
        },
      ],
    });
    app = srv.app;

    ctx = await createTrackedContext(browser, { viewport: DESKTOP_VIEWPORT });
    const page = await ctx.newPage();
    await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });

    // Verify Desktop Master-Detail layout side-by-side without overflow
    const asideBox = await page.locator('aside').boundingBox();
    const mainBox = await page.locator('main').boundingBox();
    assert.ok(asideBox && asideBox.width >= 300, `Expected visible desktop sidebar, got ${JSON.stringify(asideBox)}`);
    assert.ok(mainBox && mainBox.width >= 700, `Expected visible desktop detail pane, got ${JSON.stringify(mainBox)}`);
    assert.ok(
      asideBox.x + asideBox.width <= mainBox.x + 2,
      `Expected sidebar and detail pane side-by-side, got aside=${JSON.stringify(asideBox)} main=${JSON.stringify(mainBox)}`,
    );

    // Local active initially
    await page.locator('aside [role="button"] h3', { hasText: 'Local API' }).waitFor({ state: 'visible' });
    await page.locator('main header h2', { hasText: 'Local API' }).waitFor({ state: 'visible' });
    await page.locator('main', { hasText: 'LOCAL_API_LIVE_OUTPUT' }).waitFor({ state: 'visible' });
    const composer = page.locator('main textarea');
    await composer.fill('local draft');

    // Switch machine pill to gpu-box (identical pane_id 'w1:p1')
    const machineTabs = page.locator('[role="tablist"][aria-label="Machines"] [role="tab"]');
    await machineTabs.filter({ hasText: 'gpu-box' }).click();

    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        const header = await page.locator('main header h2').textContent();
        const body = await page.locator('main').textContent();
        return (
          titles.length === 1 &&
          titles[0] === 'GPU Trainer' &&
          header?.trim() === 'GPU Trainer' &&
          body?.includes('GPU_TRAINER_EPOCH_42') &&
          !body?.includes('LOCAL_API_LIVE_OUTPUT')
        );
      },
      { label: 'clean switch to gpu-box with zero local leakage' },
    );
    assert.equal(await composer.inputValue(), '', 'Local draft leaked into the matching remote pane');
    await composer.fill('remote draft');

    // The remote identity and session title must both fit on a narrow phone.
    await page.locator('aside h3', { hasText: 'GPU Trainer' }).click();
    await page.setViewportSize({ width: 320, height: 568 });
    const header = page.locator('main header');
    const title = await header.locator('h2', { hasText: 'GPU Trainer' }).boundingBox();
    const badge = await header.locator('span:visible', { hasText: 'gpu-box' }).first().boundingBox();
    assert.equal(await header.getByRole('button', { name: /^(Chat|Terminal)$/ }).count(), 0);
    assert.ok(title && title.width > 0, 'Remote title collapsed on a 320px screen');
    assert.ok(badge && badge.width > 0 && badge.x + badge.width <= 320, 'Remote badge exceeds the screen');
    await assertNoHorizontalOverflow(page, 320);
    await page.setViewportSize(DESKTOP_VIEWPORT);

    // Switch back to Local
    await machineTabs.filter({ hasText: 'Local' }).click();
    await waitFor(
      async () => {
        const titles = await getCardTitles(page);
        const header = await page.locator('main header h2').textContent();
        const body = await page.locator('main').textContent();
        return (
          titles.length === 1 &&
          titles[0] === 'Local API' &&
          header?.trim() === 'Local API' &&
          body?.includes('LOCAL_API_LIVE_OUTPUT') &&
          !body?.includes('GPU_TRAINER_EPOCH_42')
        );
      },
      { label: 'clean switch back to Local with zero gpu-box leakage' },
    );
    assert.equal(await composer.inputValue(), 'local draft');

    // Archive the same ID on both machines so a misdirected Undo would change remote state.
    app.archiveManager.setArchived('gpu-box', 'w1:p1', true);
    await page.getByRole('button', { name: 'Actions for Local API', exact: true }).click();
    const actions = page.getByRole('dialog', { name: 'Session actions' });
    await actions.getByRole('button', { name: /Archive Session/ }).click();
    await waitFor(() => app.archiveManager.getArchived('local').includes('w1:p1'), {
      label: 'Local API archived on the server',
    });
    await machineTabs.filter({ hasText: 'gpu-box' }).click();
    await page.locator('main header h2', { hasText: 'GPU Trainer' }).waitFor();
    await page.getByRole('button', { name: 'Undo' }).click();
    await waitFor(() => !app.archiveManager.getArchived('local').includes('w1:p1'), {
      label: 'Undo after switching machines restores Local API',
    });
    assert.deepEqual(app.archiveManager.getArchived('gpu-box'), ['w1:p1']);
    assert.deepEqual(await getCardTitles(page), [], 'GPU Trainer should remain archived');
    assert.equal(await composer.inputValue(), 'remote draft');

    // The in-session menu has its own confirmation, separate from the list action sheet.
    const closedPanes = (client) => client.calls.filter((c) => c.method === 'closePane').map((c) => c.args[0]);
    await header.getByRole('button', { name: 'Session actions' }).click();
    await header.getByRole('button', { name: 'Close Pane' }).click();
    const confirmClose = header.getByRole('button', { name: 'Tap again to terminate terminal' });
    await confirmClose.waitFor();
    assert.deepEqual(closedPanes(gpuClient), [], 'First tap must only arm Close Pane');
    await confirmClose.click();
    await waitFor(() => closedPanes(gpuClient).length > 0, { label: 'confirmed close on gpu-box' });
    assert.deepEqual(closedPanes(gpuClient), ['w1:p1']);
    assert.deepEqual(closedPanes(localClient), []);

    await assertNoHorizontalOverflow(page, DESKTOP_VIEWPORT.width);
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 11: Slash (/) & Skill ($) Autocomplete Hints + Live /model Panel (390x844)
// ---------------------------------------------------------------------------
async function runSuite11(browser) {
  const tmpDir = makeTempDir('suite11');
  let app = null;
  let ctx = null;
  try {
    const repoCwd = path.join(tmpDir, 'demo-repo');
    const skillDir = path.join(repoCwd, '.agents', 'skills', 'e2e-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: e2e-skill\ndescription: Run isolated mobile E2E verification\n---\n',
      'utf8',
    );

    const snapshot = {
      version: '0.9.5',
      protocol: 22,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-pi',
      focused_pane_id: 'p-pi',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Commands', focused: true, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { tab_id: 't-pi', workspace_id: 'ws-1', number: 1, label: 'Pi Session', focused: true, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-pi',
          workspace_id: 'ws-1',
          tab_id: 't-pi',
          focused: true,
          cwd: repoCwd,
          agent: 'pi',
          terminal_title_stripped: 'π - demo-repo',
          agent_status: 'idle',
          revision: 1,
        },
      ],
      agents: [{ pane_id: 'p-pi', kind: 'pi', status: 'idle' }],
    };

    const client = new MockHerdrClient(snapshot, {
      'p-pi': { ansi: 'pi v0.73.1', clean: 'pi v0.73.1' },
    });

    const origPromptAgent = client.promptAgent.bind(client);
    client.promptAgent = async (paneId, text) => {
      await origPromptAgent(paneId, text);
      if (text.trim() === '/model') {
        // Exact real Claude Code /model format: inline ↑ on top row, inline ↓ on bottom row, "… +3 models", effort bar & session-only hint
        const menuText = [
          '› old previous message that MUST NOT appear in the /model card',
          '• Old assistant prose that MUST NOT leak into the menu',
          '▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔ ◐ medium · /effort ▔',
          '   Select model',
          '   Switch between models for this session.',
          '   ↑ 2.  Model Two ✔              Primary reasoning model.',
          '     3.  Model Three              Everyday coding model.',
          '     4.  Model Four               Fast helper.',
          '     5.  Model Five               Compact model.',
          '     6.  Model Six                Vision model.',
          '     7.  Model Seven              Legacy A.',
          '     8.  Model Eight              Legacy B.',
          '   ❯ 9.  Model Nine               Legacy C.',
          '     10. Model Ten                Legacy D.',
          '   ↓ 11. Model Eleven             Legacy E.',
          '      … +3 models',
          '   ◐ Medium effort (default) ←/→ to adjust',
          '   Enter to set as default · s to use this session only · Esc to cancel',
          '────────────────────────────────────────────────────────',
          '  Gemini 4 Neon | Context 1M (42%)',
          '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
        ].join('\n');
        client.paneContent[paneId] = { ansi: menuText, clean: menuText };
      }
    };

    const srv = await startIsolatedServer(tmpDir, { herdrClient: client });
    app = srv.app;

    ctx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    // Install mock visualViewport to verify iOS keyboard focus/blur resync after /model closes
    await ctx.context.addInitScript(() => {
      const state = { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 };
      const listeners = { resize: new Set(), scroll: new Set() };
      const mockVV = {
        get width() { return state.width; },
        get height() { return state.height; },
        get offsetTop() { return state.offsetTop; },
        get offsetLeft() { return state.offsetLeft; },
        get pageTop() { return state.offsetTop; },
        get pageLeft() { return state.offsetLeft; },
        get scale() { return state.scale; },
        addEventListener(type, fn) { listeners[type]?.add(fn); },
        removeEventListener(type, fn) { listeners[type]?.delete(fn); },
      };
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        get: () => mockVV,
      });
      window.__setMockVV = (height, offsetTop = 0, emit = true) => {
        state.height = height;
        state.offsetTop = offsetTop;
        if (emit) {
          for (const fn of listeners.resize) fn(new Event('resize'));
          for (const fn of listeners.scroll) fn(new Event('scroll'));
        }
      };
    });
    const page = await ctx.newPage();
    await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });

    // Open Pi session on mobile and verify full-width 2-row MobileComposer (textarea >= 300px, zero placeholder clip!)
    await page.locator('aside [role="button"]', { hasText: 'Pi Session' }).click();

    const textarea = page.locator('textarea');
    await textarea.waitFor({ state: 'visible' });
    const composerBox = await textarea.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
    });
    assert.ok(
      composerBox.width >= 300,
      `Expected full-width mobile textarea >= 300px on 390px viewport (got ${composerBox.width}px)`,
    );
    assert.ok(
      composerBox.scrollHeight <= composerBox.clientHeight + 2,
      `Expected unclipped resting textarea height (scrollHeight=${composerBox.scrollHeight}, clientHeight=${composerBox.clientHeight})`,
    );

    assert.equal(await page.getByRole('button', { name: 'Slash commands and skills' }).count(), 0);
    await textarea.fill('/');

    const listbox = page.getByRole('listbox', { name: 'Command suggestions' });
    await listbox.waitFor({ state: 'visible' });
    assert.ok((await listbox.innerText()).includes('/model'), 'Expected /model in slash hints');
    await textarea.press('ArrowUp');
    await assertSelectedOptionInView(listbox.getByRole('option').last());

    // Filter to /mo and trigger Run /model directly from the hint popup
    await textarea.fill('/mo');
    const runModelBtn = page.locator('button[aria-label="Run /model"]');
    await runModelBtn.waitFor({ state: 'visible' });
    await runModelBtn.click();

    // Verify InteractiveCommandCard surfaces ALL 10 visible options (including inline "↑ 2." top row & "↓ 11." bottom row) + tappable scroll-up & "+3 more models" buttons!
    const panel = page.locator('[data-testid="interactive-command-panel"]');
    await panel.waitFor({ state: 'visible', timeout: 8000 });
    await waitFor(
      async () => {
        const t = await panel.innerText();
        return t.includes('Model Two') && t.includes('Model Eleven');
      },
      { label: 'Interactive /model panel shows live model list including ↑ top and ↓ bottom rows' },
    );
    const panelText = await panel.innerText();
    assert.ok(!panelText.includes('MUST NOT appear'), 'Old scrollback leaked into /model card');
    assert.ok(!panelText.includes('bypass permissions'), 'Status bar footer leaked into /model card');
    // Must NOT also render the raw /model terminal screen as a duplicate Markdown list below the card on fresh panes!
    assert.equal(
      await page.locator('main .md-content ol').count(),
      0,
      'Duplicate raw Markdown numbered list rendered alongside InteractiveCommandCard',
    );

    // Verify NO nested scroll container traps iOS touch scrolling inside the /model card
    const listScrollMeta = await panel.locator('[data-testid="interactive-panel-list"]').evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        overflowY: style.overflowY,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    });
    assert.notEqual(listScrollMeta.overflowY, 'auto', 'Interactive menu list must not use nested overflow-y-auto');
    assert.notEqual(listScrollMeta.overflowY, 'scroll', 'Interactive menu list must not use nested overflow-y-scroll');

    // Verify outer Chat scroll container scrolls smoothly from top option to bottom option on 390x844 mobile
    const outerScrollMeta = await page.locator('main .overflow-y-auto').first().evaluate((el) => {
      el.scrollTop = 0;
      const atTop = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      const atBottom = el.scrollTop;
      return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, atTop, atBottom };
    });
    assert.ok(
      outerScrollMeta.scrollHeight > outerScrollMeta.clientHeight && outerScrollMeta.atBottom > outerScrollMeta.atTop,
      `Expected outer Chat container to scroll smoothly across all 10 options (got ${JSON.stringify(outerScrollMeta)})`,
    );

    // All 10 visible options (2..11 including ↑ top & ↓ bottom) must be clickable buttons; effort bar & "+3 models" must NOT be options!
    const options = panel.locator('[data-testid="interactive-menu-option"]');
    assert.equal(await options.count(), 10);
    assert.equal(await options.nth(7).getAttribute('data-selected'), 'true');
    assert.ok((await options.nth(0).innerText()).includes('Model Two'), 'Top ↑ row must be clickable');
    assert.ok((await options.nth(9).innerText()).includes('Model Eleven'), 'Bottom ↓ row must be clickable');

    // Test "Scroll up (1 more above)" button above "↑ 2." top row: MUST send EXACTLY 7 + 1 = 8x Up (zero wrap-around past #1!)
    const scrollUpBtn = panel.locator('[data-testid="interactive-scroll-up"]');
    await scrollUpBtn.scrollIntoViewIfNeeded();
    assert.ok((await scrollUpBtn.innerText()).includes('1 more above'), 'Expected exact hiddenAbove count (1)');
    await scrollUpBtn.click();
    await waitFor(
      async () => {
        const keyCalls = client.calls.filter((c) => c.method === 'sendKeys').map((c) => c.args[1]);
        return keyCalls.some((ks) => ks.length === 8 && ks.every((k) => k === 'Up'));
      },
      { label: 'Clicking Scroll up sent exact 8x Up (no wrap-around past item #1)' },
    );

    // Test Effort ←/→ adjustment buttons
    await page.waitForTimeout(200);
    await panel.locator('button[aria-label="Increase effort"]').scrollIntoViewIfNeeded();
    await panel.locator('button[aria-label="Increase effort"]').click();
    await waitFor(
      async () => {
        const sent = client.calls.filter((c) => c.method === 'sendKeys').flatMap((c) => c.args[1]);
        return sent.includes('Right');
      },
      { label: 'Clicking Increase effort sent Right key' },
    );

    // Tapping "Show +3 more models" jumps past bottom edge (2 remaining + 3 = 5x Down) so TUI scrolls immediately!
    await page.waitForTimeout(200);
    const scrollDownBtn = panel.locator('[data-testid="interactive-scroll-down"]');
    await scrollDownBtn.scrollIntoViewIfNeeded();
    await scrollDownBtn.click();
    await waitFor(
      async () => {
        const keyCalls = client.calls.filter((c) => c.method === 'sendKeys').map((c) => c.args[1]);
        return keyCalls.some((ks) => ks.length === 5 && ks.every((k) => k === 'Down'));
      },
      { label: 'Clicking Show +3 more models sent 5x Down to scroll TUI past bottom edge' },
    );

    // Tapping top "↑ 2. Model Two" (index 0 while index 7 is selected) sends exact 7x Up jump!
    await page.waitForTimeout(200);
    await options.nth(0).scrollIntoViewIfNeeded();
    await options.nth(0).click();
    await waitFor(
      async () => {
        const keyCalls = client.calls.filter((c) => c.method === 'sendKeys').map((c) => c.args[1]);
        return keyCalls.some((ks) => ks.length === 7 && ks.every((k) => k === 'Up'));
      },
      { label: 'Clicking top ↑ row sent exact 7x Up jump' },
    );

    // Test full auto-dismiss lifecycle with REAL Codex post-/model idle screen ("› Ask Codex to do anything" + status footer MUST NOT fake-trigger interactive mode!)
    const origSendKeys = client.sendKeys.bind(client);
    client.sendKeys = async (paneId, keys) => {
      await origSendKeys(paneId, keys);
      if (keys.includes('Enter')) {
        const completedText = [
          '• Model changed to gpt-6.2-sol xhigh',
          '• Model changed to gpt-6.1-sol high',
          '› Ask Codex to do anything',
          '  GPT-6.1-Sol high · ~\\.codex\\worktrees\\930e\\demo-repo\\src\\Module',
          '  ← for agents · ? for shortcuts',
          '  ⚠ 2 warnings · f2 to view',
        ].join('\n');
        client.paneContent[paneId] = { ansi: completedText, clean: completedText };
      }
    };

    // Tap "This session" ('s') first (while still interactive), then tap the selected option (#9 -> sends 'Enter')
    await page.waitForTimeout(200);
    await panel.getByRole('button', { name: 'This session', exact: true }).click();
    await page.waitForTimeout(200);
    await options.nth(7).scrollIntoViewIfNeeded();
    await options.nth(7).click();

    // Panel MUST auto-dismiss back to normal Chat view once TUI exits /model!
    await panel.waitFor({ state: 'hidden', timeout: 5000 });
    await page.waitForTimeout(450);
    assert.equal(await panel.isVisible(), false, 'Panel must stay closed after model selection completes');

    // Verify top-right × also closes cleanly without bouncing back when /model is opened a second time!
    await textarea.fill('/model');
    await page.locator('button[aria-label="Run /model"]').click();
    await panel.waitFor({ state: 'visible', timeout: 8000 });
    await page.waitForTimeout(300);
    await panel.locator('button[aria-label="Dismiss command output"]').scrollIntoViewIfNeeded();
    await panel.locator('button[aria-label="Dismiss command output"]').click();
    await panel.waitFor({ state: 'hidden', timeout: 3000 });
    await page.waitForTimeout(300);
    assert.equal(await panel.isVisible(), false, 'Panel bounced back after clicking top-right ×');

    await waitFor(
      async () => {
        const sent = client.calls.filter((c) => c.method === 'sendKeys').flatMap((c) => c.args[1]);
        return (
          sent.includes('Down') &&
          sent.includes('Up') &&
          sent.includes('Enter') &&
          sent.includes('s') &&
          sent.includes('Escape')
        );
      },
      { label: 'Interactive card sent Down, Up, Enter, s, and Escape (from × button)' },
    );

    // Simulate iOS Safari silent visualViewport.offsetTop settle on re-focusing composer after /model closes:
    // iOS shrinks visualViewport to 394px with offsetTop=160, then silently settles offsetTop -> 0 without emitting a final resize!
    await textarea.blur();
    await page.evaluate(() => window.__setMockVV(844, 0, true));
    await page.waitForTimeout(80);
    await page.evaluate(() => window.__setMockVV(394, 160, true));
    await textarea.focus();
    await page.waitForTimeout(40);
    // Silent iOS snap-back (emit = false!) — useVisualViewport's focus/transition resync MUST catch it!
    await page.evaluate(() => window.__setMockVV(394, 0, false));
    await waitFor(
      async () => {
        const pos = await page.evaluate(() => {
          const shell = document.querySelector('.app-shell');
          const ta = document.querySelector('textarea');
          if (!shell || !ta) return null;
          const sr = shell.getBoundingClientRect();
          const tr = ta.getBoundingClientRect();
          return {
            shellTop: Math.round(sr.top),
            shellBottom: Math.round(sr.bottom),
            taTop: Math.round(tr.top),
            taBottom: Math.round(tr.bottom),
            kbOpen: document.documentElement.dataset.keyboardOpen,
          };
        });
        return Boolean(
          pos &&
            pos.kbOpen === 'true' &&
            pos.shellTop === 0 &&
            Math.abs(pos.shellBottom - 394) <= 2 &&
            pos.taTop >= 0 &&
            pos.taBottom <= 394,
        );
      },
      { label: 'Composer stays locked inside visualViewport after /model exit + silent iOS offsetTop settle' },
    );
    await page.evaluate(() => window.__setMockVV(844, 0, true));
    await page.waitForTimeout(100);

    // Test $ skill autocomplete hint popup, selection insertion, and normal follow-up message submission
    await textarea.fill('$e2e');
    await listbox.waitFor({ state: 'visible' });
    const skillOption = listbox.locator('[role="option"]', { hasText: '$e2e-skill' }).first();
    await skillOption.waitFor({ state: 'visible' });
    const skillButton = skillOption.locator('button').first();
    await skillButton.click();
    assert.equal(await textarea.inputValue(), '$e2e-skill ');

    // Select all immediately after insertion; a stale caret update must not collapse the selection.
    await textarea.fill('$e2e');
    await skillButton.evaluate(async (button) => {
      button.click();
      await Promise.resolve();
      const input = document.querySelector('main textarea');
      input.focus();
      input.select();
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    await page.keyboard.insertText('hello after model switch');
    assert.equal(await textarea.inputValue(), 'hello after model switch');
    await page.locator('button[aria-label="Send message"]').click();
    await waitFor(
      async () =>
        client.calls.some(
          (c) => c.method === 'promptAgent' && c.args[1] === 'hello after model switch',
        ),
      { label: 'Normal follow-up message sent cleanly after /model' },
    );

    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    ctx.assertNoErrors();
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 12: Auth Gate, Interactive Panel Edge Cases, Composer/Markdown/Error Regressions & Layout/ARIA
// ---------------------------------------------------------------------------
async function runSuite12(browser) {
  const tmpDir = makeTempDir('suite12');
  let authApp = null;
  let authCtx = null;
  let mainApp = null;
  let mobileCtx = null;
  let seCtx = null;
  let desktopCtx = null;

  try {
    // -----------------------------------------------------------------------
    // 1. Token Auth Gate login + wrong token message + reload persistence
    // -----------------------------------------------------------------------
    {
      const authTmpDir = ensureDir(path.join(tmpDir, 'auth-server'));
      const authRepoCwd = ensureDir(path.join(authTmpDir, 'auth-repo'));
      const authSnapshot = {
        version: '0.9.5',
        protocol: 22,
        focused_workspace_id: 'ws-auth',
        focused_tab_id: 't-auth',
        focused_pane_id: 'p-auth',
        workspaces: [
          { workspace_id: 'ws-auth', number: 1, label: 'Secured', focused: true, pane_count: 1, tab_count: 1 },
        ],
        tabs: [
          { tab_id: 't-auth', workspace_id: 'ws-auth', number: 1, label: 'Auth Verified Session', focused: true, pane_count: 1 },
        ],
        panes: [
          {
            pane_id: 'p-auth',
            workspace_id: 'ws-auth',
            tab_id: 't-auth',
            focused: true,
            cwd: authRepoCwd,
            agent: 'claude',
            agent_status: 'idle',
            revision: 1,
          },
        ],
        agents: [{ pane_id: 'p-auth', kind: 'claude', status: 'idle' }],
      };

      const authClient = new MockHerdrClient(authSnapshot, {
        'p-auth': { ansi: '', clean: '' },
      });
      const authSrv = await startIsolatedServer(authTmpDir, {
        herdrClient: authClient,
        token: 'secret-e2e-token',
      });
      authApp = authSrv.app;

      authCtx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
      const authPage = await authCtx.newPage();
      await authPage.goto(authSrv.baseUrl, { waitUntil: 'networkidle' });

      // AuthGate must render before login
      await authPage.locator('h1', { hasText: 'Unlock Herdr' }).waitFor({ state: 'visible' });
      const tokenInput = authPage.locator('input[placeholder="Access token"]');
      const continueBtn = authPage.locator('button[type="submit"]', { hasText: 'Continue' });
      await tokenInput.waitFor({ state: 'visible' });

      // Wrong token must display "Invalid token" (NOT "Authentication required")
      await tokenInput.fill('bad-token');
      await continueBtn.click();
      await waitFor(
        async () => {
          const errEl = authPage.locator('form p');
          if ((await errEl.count()) === 0) return false;
          const text = (await errEl.first().innerText()).trim();
          return text.length > 0;
        },
        { label: 'AuthGate error message displayed for bad token' },
      );
      const errText = (await authPage.locator('form p').first().innerText()).trim();
      assert.ok(
        errText.includes('Invalid token'),
        `Expected "Invalid token" error message, got "${errText}"`,
      );
      assert.ok(
        !errText.includes('Authentication required'),
        `Expected wrong token not to show "Authentication required", got "${errText}"`,
      );

      // Valid token logs in and shows Home session list
      await tokenInput.fill('secret-e2e-token');
      await continueBtn.click();
      const authSessionCard = authPage.locator('aside [role="button"]', {
        hasText: 'Auth Verified Session',
      });
      await authSessionCard.waitFor({ state: 'visible', timeout: 8000 });

      // Reload MUST persist auth cookie and stay on Home (not bounce back to AuthGate)
      await authPage.reload({ waitUntil: 'networkidle' });
      await authSessionCard.waitFor({ state: 'visible', timeout: 8000 });
      assert.equal(
        await authPage.locator('h1', { hasText: 'Unlock Herdr' }).count(),
        0,
        'Reload bounced back to AuthGate instead of persisting session cookie',
      );

      await assertNoHorizontalOverflow(authPage, MOBILE_VIEWPORT.width);
      // Only expected 401 network console errors are allowed in the AuthGate test
      const unexpectedAuthErrors = authCtx.errors.filter(
        (e) => !/status of 401/i.test(e),
      );
      assert.equal(
        unexpectedAuthErrors.length,
        0,
        `Unexpected console/page errors during AuthGate test:\n  - ${unexpectedAuthErrors.join('\n  - ')}`,
      );

      await authCtx.context.close();
      authCtx = null;
      await authApp.close();
      authApp = null;
    }

    // -----------------------------------------------------------------------
    // Setup main isolated server for Parts 2, 3, and 4
    // -----------------------------------------------------------------------
    const mainTmpDir = ensureDir(path.join(tmpDir, 'main-server'));
    const claudeProjectsDir = ensureDir(path.join(mainTmpDir, 'claude-projects'));
    const cwdClaude = ensureDir(path.join(mainTmpDir, 'repos', 'core-service'));
    const cwdMenu = ensureDir(path.join(mainTmpDir, 'repos', 'menu-sandbox'));
    const cwdShell = ensureDir(path.join(mainTmpDir, 'repos', 'infra-tools'));

    const nowIso = new Date().toISOString();
    const calloutAndLinkMd = [
      '> [!WARNING]',
      '> Watch **bold** and `code`',
      '',
      'Do not click [bad](javascript:alert(1)) links.',
    ].join('\n');

    writeClaudeSession(claudeProjectsDir, cwdClaude, 'sess-s12-claude', [
      {
        type: 'user',
        uuid: 'u-s12-1',
        timestamp: nowIso,
        message: { content: 'Check callout rendering and deprecation notice' },
      },
      {
        type: 'assistant',
        uuid: 'a-s12-1',
        timestamp: nowIso,
        message: {
          id: 'm-s12-md',
          content: [{ type: 'text', text: calloutAndLinkMd }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-s12-2',
        timestamp: nowIso,
        isApiErrorMessage: true,
        message: {
          id: 'm-s12-err',
          content: [{ type: 'text', text: 'Model deprecated' }],
        },
      },
    ]);

    const mainSnapshot = {
      version: '0.9.5',
      protocol: 22,
      focused_workspace_id: 'ws-1',
      focused_tab_id: 't-menu',
      focused_pane_id: 'p-menu',
      workspaces: [
        { workspace_id: 'ws-1', number: 1, label: 'Core', focused: true, pane_count: 2, tab_count: 2 },
        { workspace_id: 'ws-2', number: 2, label: 'Infra', focused: false, pane_count: 1, tab_count: 1 },
      ],
      tabs: [
        { tab_id: 't-menu', workspace_id: 'ws-1', number: 1, label: 'Interactive Sandbox', focused: true, pane_count: 1 },
        { tab_id: 't-claude', workspace_id: 'ws-1', number: 2, label: 'Claude Diagnostics', focused: false, pane_count: 1 },
        { tab_id: 't-shell', workspace_id: 'ws-2', number: 1, label: 'Shell Runner', focused: false, pane_count: 1 },
      ],
      panes: [
        {
          pane_id: 'p-menu',
          workspace_id: 'ws-1',
          tab_id: 't-menu',
          focused: true,
          cwd: cwdMenu,
          agent: 'pi',
          terminal_title_stripped: 'π - menu-sandbox',
          agent_status: 'idle',
          revision: 1,
        },
        {
          pane_id: 'p-claude',
          workspace_id: 'ws-1',
          tab_id: 't-claude',
          focused: false,
          cwd: cwdClaude,
          agent: 'claude',
          agent_status: 'idle',
          agent_session: { agent: 'claude', kind: 'id', value: 'sess-s12-claude' },
          revision: 1,
        },
        {
          pane_id: 'p-shell',
          workspace_id: 'ws-2',
          tab_id: 't-shell',
          focused: false,
          cwd: cwdShell,
          terminal_title_stripped: 'bash',
          agent_status: 'idle',
          revision: 1,
        },
      ],
      agents: [
        { pane_id: 'p-menu', kind: 'pi', status: 'idle' },
        { pane_id: 'p-claude', kind: 'claude', status: 'idle' },
      ],
    };

    const baselineMenuClean = 'pi v0.73.1\nReady for commands';
    const shellStdout = [
      '> my-app@1.0.0 start',
      'Server listening on http://localhost:3000',
    ].join('\n');

    const mainClient = new MockHerdrClient(mainSnapshot, {
      'p-menu': { ansi: baselineMenuClean, clean: baselineMenuClean },
      'p-claude': {
        ansi: '✗ API Error: Model deprecated',
        clean: '✗ API Error: Model deprecated',
      },
      'p-shell': { ansi: shellStdout, clean: shellStdout },
    });

    const origPromptAgent = mainClient.promptAgent.bind(mainClient);
    mainClient.promptAgent = async (paneId, text) => {
      await origPromptAgent(paneId, text);
      if (paneId === 'p-menu' && text.trim() === '/model') {
        const altMenu = [
          'Select model',
          '❯ 1. Model Alpha ✔',
          '  2. Model Beta',
          'Enter to select · Esc to cancel',
        ].join('\n');
        mainClient.paneContent[paneId] = { ansi: altMenu, clean: altMenu };
      }
    };

    const mainSrv = await startIsolatedServer(mainTmpDir, {
      herdrClient: mainClient,
      transcriptReaderOptions: { claudeProjectsDir },
    });
    mainApp = mainSrv.app;

    // -----------------------------------------------------------------------
    // 2. Interactive Command Panel edge cases + Claude AskUserQuestion & Permission Prompt
    // -----------------------------------------------------------------------
    mobileCtx = await createTrackedContext(browser, { viewport: MOBILE_VIEWPORT });
    await mobileCtx.context.addInitScript(() => {
      const state = { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 };
      const listeners = { resize: new Set(), scroll: new Set() };
      const mockVV = {
        get width() { return state.width; },
        get height() { return state.height; },
        get offsetTop() { return state.offsetTop; },
        get offsetLeft() { return state.offsetLeft; },
        get pageTop() { return state.offsetTop; },
        get pageLeft() { return state.offsetLeft; },
        get scale() { return state.scale; },
        addEventListener(type, fn) { listeners[type]?.add(fn); },
        removeEventListener(type, fn) { listeners[type]?.delete(fn); },
      };
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        get: () => mockVV,
      });
      window.__setMockVV = (height, offsetTop = 0, emit = true) => {
        state.height = height;
        state.offsetTop = offsetTop;
        if (emit) {
          for (const fn of listeners.resize) fn(new Event('resize'));
          for (const fn of listeners.scroll) fn(new Event('scroll'));
        }
      };
    });

    const page = await mobileCtx.newPage();
    await page.goto(mainSrv.baseUrl, { waitUntil: 'networkidle' });

    // (Part 4 mobile Home checks before navigating into chat)
    assert.deepEqual(await page.locator('aside header button:visible').evaluateAll(
      (buttons) => buttons.map((button) => button.getAttribute('aria-label'))
    ), ['Herdr · Copilot usage', 'Search sessions', 'Notifications', 'New Session']);
    const dailyList = page.getByRole('link', { name: 'Daily list' });
    assert.ok(await dailyList.isVisible());
    assert.equal(await dailyList.getAttribute('href'), '/apps/daily/');
    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);

    // Open NewSessionModal at 390x844: verify ARIA dialog + Launch CTA above viewport fold
    await page.locator('aside button[aria-label="New Session"]').first().click();
    const newSessionDialog = page.locator('[role="dialog"][aria-modal="true"]').first();
    await newSessionDialog.waitFor({ state: 'visible' });
    const launchBtn = newSessionDialog.locator('button[type="submit"]').first();
    await launchBtn.waitFor({ state: 'visible' });
    const launchBox = await launchBtn.boundingBox();
    assert.ok(launchBox, 'Expected Launch CTA button bounding box');
    assert.ok(
      launchBox.y + launchBox.height <= MOBILE_VIEWPORT.height + 0.5,
      `Expected sticky Launch CTA above 844px viewport fold (got bottom=${launchBox.y + launchBox.height})`,
    );
    await page.keyboard.press('Escape');
    await newSessionDialog.waitFor({ state: 'hidden' });

    // Open SessionActionSheet rename, clear input to "   ", click Save -> verify empty-name error
    const session = page.locator('aside [role="button"]', { hasText: 'Interactive Sandbox' }).first();
    await session.press('Shift+F10');
    const actionDialog = page.locator('[role="dialog"][aria-modal="true"][aria-label="Session actions"]');
    await actionDialog.waitFor({ state: 'visible' });
    await actionDialog.locator('button', { hasText: 'Rename Session' }).click();
    const renameInput = actionDialog.locator('input[placeholder="Session title"]');
    await renameInput.waitFor({ state: 'visible' });
    await renameInput.fill('   ');
    await actionDialog.locator('button[type="submit"]', { hasText: 'Save' }).click();
    await waitFor(
      async () => (await actionDialog.innerText()).includes('Session name cannot be empty'),
      { label: 'SessionActionSheet shows "Session name cannot be empty"' },
    );
    await actionDialog.locator('button[aria-label="Close actions"]').click();
    await actionDialog.waitFor({ state: 'hidden' });

    // Open Interactive Sandbox pane for Part 2 & Composer checks
    await page.locator('aside [role="button"]', { hasText: 'Interactive Sandbox' }).click();
    const textarea = page.locator('textarea');
    await textarea.waitFor({ state: 'visible' });
    const panel = page.locator('[data-testid="interactive-command-panel"]');

    // 2a. Alt-screen / repeat /model exit: revert clean back to exact baselineClean -> auto-dismisses
    await textarea.fill('/model');
    const runModelBtn = page.locator('button[aria-label="Run /model"]');
    await runModelBtn.waitFor({ state: 'visible' });
    await runModelBtn.click();
    await panel.waitFor({ state: 'visible', timeout: 8000 });
    await waitFor(
      async () => {
        const t = await panel.innerText();
        return t.includes('Model Alpha') && t.includes('Model Beta');
      },
      { label: '/model interactive options rendered before alt-screen revert' },
    );

    mainClient.paneContent['p-menu'] = { ansi: baselineMenuClean, clean: baselineMenuClean };
    await panel.waitFor({ state: 'hidden', timeout: 6000 });
    await page.waitForTimeout(450);
    assert.equal(
      await panel.isVisible(),
      false,
      'Panel must auto-dismiss on revert to baselineClean instead of spinning on Waiting output',
    );

    // 2b. Pi /model with bottom ──────── divider + ~/repo footer -> options stay clickable
    const piFooterMenu = [
      'Select model',
      '❯ 1. anthropic/claude-sonnet-4 ✔',
      '  2. openai/gpt-5.4',
      'Enter to select · Esc to cancel',
      '────────────────────────────────────────',
      '~/repo',
    ].join('\n');
    mainClient.paneContent['p-menu'] = { ansi: piFooterMenu, clean: piFooterMenu };
    await panel.waitFor({ state: 'visible', timeout: 8000 });
    await waitFor(
      async () => (await panel.locator('[data-testid="interactive-menu-option"]').count()) === 2,
      { label: 'Pi /model with bottom divider and ~/repo footer renders 2 clickable options' },
    );
    const piOptions = panel.locator('[data-testid="interactive-menu-option"]');
    assert.ok((await piOptions.nth(0).innerText()).includes('anthropic/claude-sonnet-4'));
    assert.ok((await piOptions.nth(1).innerText()).includes('openai/gpt-5.4'));
    await settleOptionTapGuard(page);
    await piOptions.nth(1).click();
    await waitFor(
      async () =>
        mainClient.calls.some(
          (c) => c.method === 'sendKeys' && Array.isArray(c.args[1]) && c.args[1].includes('Down'),
        ),
      { label: 'Clicking Pi /model option #2 sends Down key' },
    );

    // 2c. OpenCode single-line "Help   esc/enter" -> help and Esc button appear
    const openCodeHelp = 'Help   esc/enter';
    mainClient.paneContent['p-menu'] = { ansi: openCodeHelp, clean: openCodeHelp };
    await waitFor(
      async () => {
        const text = await panel.innerText();
        return text.includes('Help') && text.includes('Esc');
      },
      { label: 'OpenCode single-line Help renders with Esc' },
    );
    await panel.getByRole('button', { name: 'Esc', exact: true }).waitFor({ state: 'visible' });

    // 2d. Claude AskUserQuestion with internal ──── divider AND stale prior Bash approval in scrollback
    // -> title 'Choose an option', heading, 4 options, and ZERO leakage from older scrollback!
    const askUserMenu = [
      '────────────────────────────────────────────────',
      'Bash command',
      '  echo STALE_OLD_COMMAND',
      'Do you want to proceed?',
      '1. Yes',
      '2. No',
      '⎿ STALE_OLD_COMMAND',
      '────────────────────────────────────────────────',
      '← ☐ Scope  ✔ Submit →',
      'Which fixes should we apply?',
      '❯ 1. Fix all',
      '  2. Fix P0 only',
      '  3. Type something.',
      '────────────────────────────',
      '  4. Chat about this',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
    mainClient.paneContent['p-menu'] = { ansi: askUserMenu, clean: askUserMenu };
    await waitFor(
      async () => {
        const t = await panel.innerText();
        const cnt = await panel.locator('[data-testid="interactive-menu-option"]').count();
        return t.includes('Choose an option') && cnt === 4 && !t.includes('STALE_OLD_COMMAND');
      },
      { label: 'Claude AskUserQuestion shows Choose an option and all 4 options without stale scrollback' },
    );
    assert.equal(await page.getByRole('button', { name: 'Approve', exact: true }).count(), 0);
    const askHeader = panel.locator('[data-testid="interactive-panel-list"] div.font-semibold', {
      hasText: 'Which fixes should we apply?',
    });
    await askHeader.waitFor({ state: 'visible' });
    const askOptions = panel.locator('[data-testid="interactive-menu-option"]');
    assert.equal(await askOptions.count(), 4);
    assert.ok((await askOptions.nth(0).innerText()).includes('1. Fix all'));
    assert.ok((await askOptions.nth(1).innerText()).includes('2. Fix P0 only'));
    assert.ok((await askOptions.nth(2).innerText()).includes('3. Type something.'));
    assert.ok((await askOptions.nth(3).innerText()).includes('4. Chat about this'));

    // 2d-multi. Multi-select AskUserQuestion with checkboxes & Space to toggle
    const multiSelectMenu = [
      '────────────────────────────────────────────────',
      '← ☐ Features  ✔ Submit →',
      'Which features do you want to enable?',
      '❯ 1. [ ] Dark OLED theme',
      '  2. [x] Push notifications',
      '  3. Submit',
      'Space to toggle · Enter to confirm · Esc to cancel',
    ].join('\n');
    mainClient.paneContent['p-menu'] = { ansi: multiSelectMenu, clean: multiSelectMenu };
    await waitFor(
      async () => (await panel.getByRole('button', { name: 'Space', exact: true }).count()) === 1,
      { label: 'Multi-select AskUserQuestion renders Space toggle button' },
    );
    const keysBeforeSpace = mainClient.calls.filter((c) => c.method === 'sendKeys').length;
    await settleOptionTapGuard(page);
    await panel.locator('[data-testid="interactive-menu-option"]').first().click();
    await waitFor(
      async () => mainClient.calls.filter((c) => c.method === 'sendKeys').length > keysBeforeSpace,
      { label: 'Tapping selected multi-select checkbox sends Space key' },
    );
    const lastKeyCall = mainClient.calls.filter((c) => c.method === 'sendKeys').at(-1);
    assert.deepEqual(lastKeyCall?.args?.[1], ['Space']);

    // 2d-live. Real Claude Code divider-less single-question AskUserQuestion right below user "❯ ..."
    // and assistant "● ..." turns + 2-line wrapped question -> must NEVER turn chat lines into
    // green options and must merge the 2-line question into ONE bold header!
    const livePhoneAskUser = [
      '* Sautéed for 9m 13s · done 11:31 PM',
      '❯ Pop up an option dialog for me to test',
      '● Sure, popping a real AskUserQuestion dialog right now!',
      '  Thought for 1s',
      '☐ Release',
      '',
      'How does this option dialog look on your phone',
      '— and do you want to publish v0.4.2 now?',
      '',
      '❯ 1. Wait for feedback first (Recommended)',
      '     Keep commit on main for now',
      '  2. Publish v0.4.2 to npm now',
      '     Trigger GitHub Actions npm publish immediately',
      '  3. Just testing mobile UI',
      '     Just checking the mobile card look and feel',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
    mainClient.paneContent['p-menu'] = { ansi: livePhoneAskUser, clean: livePhoneAskUser };
    await waitFor(
      async () => {
        const t = await panel.innerText();
        const cnt = await panel.locator('[data-testid="interactive-menu-option"]').count();
        return cnt === 3 && t.includes('Wait for feedback first') && !t.includes('Pop up an option dialog');
      },
      { label: 'Divider-less AskUserQuestion excludes prior ❯/● chat turns and renders exactly 3 options' },
    );
    assert.equal(await panel.locator('[data-testid="interactive-menu-option"][data-selected="true"]').count(), 1);
    const mergedHeader = panel.locator('[data-testid="interactive-panel-list"] div.font-semibold', {
      hasText: 'How does this option dialog look on your phone — and do you want to publish v0.4.2 now?',
    });
    await mergedHeader.waitFor({ state: 'visible' });

    // 2e. Claude Bash command permission dialog -> 'Approval' card preserves Bash command + npm test & 1. Yes / 2. No
    const bashPermMenu = [
      '────────────────────────────',
      'Bash command',
      '  npm test',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
    ].join('\n');
    mainClient.paneContent['p-menu'] = { ansi: bashPermMenu, clean: bashPermMenu };
    await waitFor(
      async () => {
        const t = await panel.innerText();
        return t.includes('Approval') && t.includes('Bash command') && t.includes('npm test');
      },
      { label: 'Claude Bash permission dialog shows Approval title + Bash command + npm test' },
    );
    const permOptions = panel.locator('[data-testid="interactive-menu-option"]');
    assert.equal(await permOptions.count(), 2);
    assert.ok((await permOptions.nth(0).innerText()).includes('1. Yes'));
    assert.ok((await permOptions.nth(1).innerText()).includes('2. No'));

    const sentKeyCalls = () => mainClient.calls.filter((c) => c.method === 'sendKeys');

    // 2e-guard. A tap landing right after the menu changed (it may have slid under the finger)
    // is ignored.
    const guardMenu = bashPermMenu.replace('  npm test', '  npm run lint');
    const keysBeforeGuard = sentKeyCalls().length;
    mainClient.paneContent['p-menu'] = { ansi: guardMenu, clean: guardMenu };
    await waitFor(async () => (await panel.innerText()).includes('npm run lint'), {
      interval: 10,
      label: 'Changed approval menu rendered',
    });
    const changedAt = Date.now();
    await permOptions.nth(1).click();
    const tapDelayMs = Date.now() - changedAt;
    await page.waitForTimeout(300);
    if (tapDelayMs < 350) {
      assert.equal(sentKeyCalls().length, keysBeforeGuard, `A tap ${tapDelayMs}ms after the menu changed must be ignored`);
    }

    // 2e-changed. Keys are worked out from a fresh read of the pane: if it shows a different
    // menu by then, nothing is sent and the card says so.
    await settleOptionTapGuard(page);
    const keysBeforeChanged = sentKeyCalls().length;
    const otherMenu = ['Edit file', 'Do you want to make this edit to app.ts?', '❯ 1. Yes', '  2. No', 'Esc to cancel'].join(
      '\n',
    );
    const isPaneRead = (url) => url.pathname.startsWith('/api/pane/') && url.pathname.endsWith('/read');
    await page.route(isPaneRead, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ text: otherMenu, paneId: 'p-menu', source: 'visible', format: 'text' }),
      }),
    );
    await permOptions.nth(1).click();
    await panel.getByTestId('interactive-menu-notice').waitFor({ state: 'visible' });
    await page.waitForTimeout(200);
    await page.unroute(isPaneRead);
    assert.equal(sentKeyCalls().length, keysBeforeChanged, 'No keys may be sent when the pane shows a different menu');

    // 2e-risky. A standing grant ("don't ask again") is chosen only on a second tap.
    const riskyPermMenu = [
      '────────────────────────────',
      'Bash command',
      '  npm test',
      'Do you want to proceed?',
      '  1. Yes',
      "❯ 2. Yes, and don't ask again for npm commands in this project",
      '  3. No',
      'Esc to cancel',
    ].join('\n');
    mainClient.paneContent['p-menu'] = { ansi: riskyPermMenu, clean: riskyPermMenu };
    await waitFor(async () => (await permOptions.count()) === 3, { label: 'Risky approval menu renders 3 options' });
    await settleOptionTapGuard(page);
    const keysBeforeRisky = sentKeyCalls().length;
    const riskyOption = permOptions.nth(1);
    // A quick double tap is not a decision: it only arms the option.
    await riskyOption.dblclick();
    await riskyOption.getByText('Tap again to confirm').waitFor({ state: 'visible' });
    assert.equal(await riskyOption.getAttribute('data-armed'), 'true');
    await page.waitForTimeout(450);
    assert.equal(sentKeyCalls().length, keysBeforeRisky, 'A double tap on a risky option must not send keys');
    await riskyOption.click();
    await waitFor(() => sentKeyCalls().length > keysBeforeRisky, { label: 'Second tap on the armed option answers' });
    assert.deepEqual(sentKeyCalls().at(-1)?.args?.[1], ['Enter']);

    // 2f. 320x568 iPhone SE with "This session" ('s') present -> Esc button fits completely inside panel & viewport
    const sessionOnlyMenu = [
      'Select model',
      '❯ 1. Model Prime ✔',
      '  2. Model Lite',
      'Enter to set as default · s to use this session only · Esc to cancel',
    ].join('\n');
    mainClient.paneContent['p-menu'] = { ansi: sessionOnlyMenu, clean: sessionOnlyMenu };

    seCtx = await createTrackedContext(browser, { viewport: { width: 320, height: 568 } });
    const sePage = await seCtx.newPage();
    await sePage.goto(`${mainSrv.baseUrl}/?machine=local&pane=p-menu`, { waitUntil: 'networkidle' });
    const sePanel = sePage.locator('[data-testid="interactive-command-panel"]');
    await sePanel.waitFor({ state: 'visible', timeout: 8000 });
    const seOpt0Text = await sePanel.locator('[data-testid="interactive-menu-option"]').first().innerText();
    assert.ok(seOpt0Text.includes('current') && !seOpt0Text.includes('✔'), 'Expected current badge without redundant raw ✔');
    await sePanel.getByRole('button', { name: 'This session', exact: true }).waitFor({ state: 'visible' });
    const seEscBtn = sePanel.getByRole('button', { name: 'Esc', exact: true });
    await seEscBtn.waitFor({ state: 'visible' });
    const sePanelBox = await sePanel.boundingBox();
    const seEscBox = await seEscBtn.boundingBox();
    assert.ok(sePanelBox && seEscBox, 'Expected panel and Esc button bounding boxes on 320x568');
    assert.ok(
      seEscBox.x >= sePanelBox.x - 1 &&
        seEscBox.x + seEscBox.width <= sePanelBox.x + sePanelBox.width + 1 &&
        seEscBox.x + seEscBox.width <= 320.5,
      `Expected Esc button inside panel & 320px viewport (escRight=${seEscBox.x + seEscBox.width}, panelRight=${sePanelBox.x + sePanelBox.width})`,
    );
    await assertNoHorizontalOverflow(sePage, 320);
    seCtx.assertNoErrors();
    await seCtx.context.close();
    seCtx = null;

    // 2g. Assistant prose mentioning "/model", "esc/enter", and numbered/bulleted lists above an
    // idle "❯" prompt must NEVER false-trigger a phantom InteractiveCommandPanel!
    const proseFalsePositive = [
      '3. 9 个 P1 体验缺陷',
      '- Pi /model 与 OpenCode Help (InteractiveCommandPanel.tsx)：忽略 ~/repo 底部页脚分割线；单行 Help   esc/enter 正确进入交互态。',
      '4. 8 个 P2 细节打磨',
      '- 错 Token 精准报 "Invalid token"；320px 窄屏操作栏不裁切 Esc；$50 金额不闪技能弹窗。',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      'bypass permissions on (shift+tab to cycle)',
    ].join('\n');
    mainClient.paneContent['p-menu'] = { ansi: proseFalsePositive, clean: proseFalsePositive };
    await panel.waitFor({ state: 'hidden', timeout: 6000 });
    await page.waitForTimeout(350);
    assert.equal(
      await page.locator('[data-testid="interactive-command-panel"]').count(),
      0,
      'Completed assistant prose mentioning esc/enter must not trigger a phantom interactive panel',
    );

    // 2h. Real Codex `/resume` full-screen picker with 30 blank padding rows, bottom progress
    // divider ("──── 2 / 3 · 100% ─"), and multi-shortcut footer renders `/resume` title and ALL
    // 3 clickable session rows (never chopped off by the bottom footer divider!)
    mainClient.paneContent['p-menu'] = { ansi: CODEX_RESUME_PICKER, clean: CODEX_RESUME_PICKER };
    await panel.waitFor({ state: 'visible', timeout: 6000 });
    await waitFor(
      async () => {
        const text = await panel.innerText();
        const optCount = await panel.locator('[data-testid="interactive-menu-option"]').count();
        const selCount = await panel
          .locator('[data-testid="interactive-menu-option"][data-selected="true"]')
          .count();
        return (
          text.includes('/resume') &&
          text.includes('Resume a previous session') &&
          text.includes('Fix gateway catalog model check') &&
          text.includes('Add streaming compression benchmarks') &&
          text.includes('Refactor SSH tunnel reconnection') &&
          text.includes('2 / 3 · 100%') &&
          optCount === 3 &&
          selCount === 1
        );
      },
      { label: 'Codex full-screen /resume picker renders all 3 sessions above blank-padded footer divider' },
    );

    // 2i. Codex scrollback banner ("↓ Back to bottom · esc" / "Earlier messages available.") above
    // idle Codex prompt must NOT false-trigger an interactive panel!
    const codexScrollbackIdle = [
      '• Ran check_gateway.py',
      '  └ Gateway ready on 4143. PID 24332',
      '    + Show details',
      '',
      '                                ↓ Back to bottom · esc',
      '',
      '› Ask Codex to do anything',
      '',
      '  GPT-6.2-Sol high · ~ · Main [default]',
      '  Earlier messages available.  enter/esc latest · ? shortcuts',
    ].join('\n');
    mainClient.paneContent['p-menu'] = { ansi: codexScrollbackIdle, clean: codexScrollbackIdle };
    await panel.waitFor({ state: 'hidden', timeout: 6000 });
    await page.waitForTimeout(300);
    assert.equal(
      await page.locator('[data-testid="interactive-command-panel"]').count(),
      0,
      'Codex scrollback hint above idle prompt must not trigger a phantom interactive panel',
    );

    // 2j. Copilot CLI "Copilot needs information." dialog on initial render (default row 1 has
    // only "✓ " with NO "❯" cursor) AND after pressing Down ("✓ " on row 1 + "❯" on row 2)
    const copilotNeedsInfoDefault = [
      ' ○ Asking user Which style do you prefer?',
      '────────────────────────────────────────────────────────────────────────────',
      ' Copilot needs information.',
      ' Which style do you prefer?',
      '',
      ' Style:',
      ' ✓ Orange tabby · curled tail',
      '   Tuxedo cat · yarn ball',
      '   Black cat · crescent moon',
      '   Other (type your answer)',
      '',
      ' ↑/↓ select · enter accept · ctrl+d decline · esc cancel',
      '────────────────────────────────────────────────────────────────────────────',
    ].join('\n');
    mainClient.paneContent['p-menu'] = {
      ansi: copilotNeedsInfoDefault,
      clean: copilotNeedsInfoDefault,
    };
    await panel.waitFor({ state: 'visible', timeout: 6000 });
    await waitFor(
      async () => {
        const text = await panel.innerText();
        const optCount = await panel.locator('[data-testid="interactive-menu-option"]').count();
        const selText = await panel
          .locator('[data-testid="interactive-menu-option"][data-selected="true"]')
          .first()
          .innerText()
          .catch(() => '');
        return (
          text.includes('Choose an option') &&
          text.includes('Copilot needs information.') &&
          optCount === 4 &&
          selText.includes('Orange tabby')
        );
      },
      { label: 'Copilot needs information default state renders all 4 options without ❯ cursor' },
    );

    const copilotNeedsInfoAfterDown = copilotNeedsInfoDefault.replace(
      '   Tuxedo cat · yarn ball',
      ' ❯ Tuxedo cat · yarn ball',
    );
    mainClient.paneContent['p-menu'] = {
      ansi: copilotNeedsInfoAfterDown,
      clean: copilotNeedsInfoAfterDown,
    };
    await waitFor(
      async () => {
        const optCount = await panel.locator('[data-testid="interactive-menu-option"]').count();
        const selText = await panel
          .locator('[data-testid="interactive-menu-option"][data-selected="true"]')
          .first()
          .innerText()
          .catch(() => '');
        const firstText = await panel
          .locator('[data-testid="interactive-menu-option"]')
          .first()
          .innerText()
          .catch(() => '');
        return optCount === 4 && firstText.includes('Orange tabby') && selText.includes('Tuxedo cat');
      },
      { label: 'Copilot needs information after Down preserves row 1 and highlights row 2' },
    );

    // Reset p-menu to baseline so interactive panel is out of the way for composer tests
    mainClient.paneContent['p-menu'] = { ansi: baselineMenuClean, clean: baselineMenuClean };
    await panel.waitFor({ state: 'hidden', timeout: 6000 });

    // -----------------------------------------------------------------------
    // 3. Composer, Error Dedup, Shell `> ` stdout, Markdown Callout/DOM sanitization
    // -----------------------------------------------------------------------
    // 3a. Under simulated 450px iOS keyboard (--app-height: 394px, --safe-top-effective: 58px),
    //     open `/` picker -> [role="listbox"] top is below .ios-glass-header bottom
    await page.evaluate(() => {
      window.__setMockVV(394, 0, true);
      document.documentElement.style.setProperty('--app-height', '394px');
      document.documentElement.style.setProperty('--safe-top-effective', '58px');
    });
    await page.waitForTimeout(80);

    assert.equal(await page.getByRole('button', { name: 'Slash commands and skills' }).count(), 0);
    await textarea.fill('/');
    const listbox = page.locator('[role="listbox"]');
    await listbox.waitFor({ state: 'visible' });
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--app-height', '394px');
      document.documentElement.style.setProperty('--safe-top-effective', '58px');
    });
    await page.waitForTimeout(80);

    const headerBox = await page.locator('main .ios-glass-header').first().boundingBox();
    const listboxBox = await listbox.boundingBox();
    assert.ok(headerBox && listboxBox, 'Expected header and listbox bounding boxes');
    assert.ok(
      listboxBox.y >= headerBox.y + headerBox.height - 2,
      `Expected listbox top (${listboxBox.y}) below header bottom (${headerBox.y + headerBox.height})`,
    );

    // Closing suggestions must preserve the manually typed slash.
    await page.locator('button[aria-label="Close command suggestions"]').click();
    await listbox.waitFor({ state: 'hidden' });
    assert.equal(
      await textarea.inputValue(),
      '/',
      'Dismissing suggestions must not edit the draft',
    );

    // Restore viewport height
    await page.evaluate(() => {
      window.__setMockVV(844, 0, true);
      document.documentElement.style.setProperty('--safe-top-effective', '0px');
    });
    await page.waitForTimeout(80);

    // 3c. Typing "costs $50 today" must NOT show [role="listbox"]
    await textarea.fill('costs $50 today');
    await page.waitForTimeout(150);
    assert.equal(
      await listbox.count(),
      0,
      'Currency "$50" must not open skill autocomplete listbox',
    );

    // 3d & 3f. Navigate to Claude Diagnostics pane -> Error dedup + GitHub Callout & DOM sanitization
    await page.goto(`${mainSrv.baseUrl}/?machine=local&pane=p-claude`, { waitUntil: 'networkidle' });
    await waitFor(
      async () => (await page.locator('main').innerText()).includes('Model deprecated'),
      { label: 'Claude transcript error rendered' },
    );
    await page.waitForTimeout(300);

    // Live terminal "✗ API Error: Model deprecated" matches transcript "Model deprecated" -> exactly 1 ErrorAlertCard
    const errorCards = page.locator('main button[aria-label="Copy error"]');
    assert.equal(
      await errorCards.count(),
      1,
      `Expected exactly 1 deduplicated ErrorAlertCard, got ${await errorCards.count()}`,
    );

    // Single-paragraph GitHub Callout (> [!WARNING]\n> Watch **bold** and `code`) + [bad](javascript:alert(1))
    const warningCallout = page
      .locator('main .md-content div', { hasText: 'Warning' })
      .filter({ has: page.locator('strong', { hasText: 'bold' }) })
      .filter({ has: page.locator('code', { hasText: 'code' }) })
      .first();
    await warningCallout.waitFor({ state: 'visible' });
    assert.equal(await warningCallout.locator('strong', { hasText: 'bold' }).count(), 1);
    assert.equal(await warningCallout.locator('code', { hasText: 'code' }).count(), 1);

    const domSanitization = await page.evaluate(() => ({
      objectNodeAttrs: document.querySelectorAll('[node="[object Object]"]').length,
      blankHrefBlankTarget: document.querySelectorAll('a[target="_blank"][href=""]').length,
      jsHrefLinks: document.querySelectorAll('a[href^="javascript:"]').length,
    }));
    assert.equal(
      domSanitization.objectNodeAttrs,
      0,
      'Expected zero DOM elements with node="[object Object]"',
    );
    assert.equal(
      domSanitization.blankHrefBlankTarget,
      0,
      'Expected zero sanitized links rendered as a[target="_blank"][href=""]',
    );
    assert.equal(
      domSanitization.jsHrefLinks,
      0,
      'Expected zero javascript: links in DOM',
    );

    // 3e. Shell pane stdout "> my-app@1.0.0 start" must NOT render as a right-aligned user prompt bubble
    await page.goto(`${mainSrv.baseUrl}/?machine=local&pane=p-shell`, { waitUntil: 'networkidle' });
    await waitFor(
      async () => (await page.locator('main').innerText()).includes('my-app@1.0.0 start'),
      { label: 'Shell stdout rendered in main view' },
    );
    assert.equal(
      await page.locator('main .items-end', { hasText: 'my-app@1.0.0 start' }).count(),
      0,
      'Shell stdout "> my-app@1.0.0 start" must NOT be rendered as a right-aligned user prompt bubble',
    );

    await assertNoHorizontalOverflow(page, MOBILE_VIEWPORT.width);
    mobileCtx.assertNoErrors();

    // -----------------------------------------------------------------------
    // 4. Home Sidebar at 1280x800: uncrushed "Herdr" title + Recent/Grouped toggle inside sidebar
    // -----------------------------------------------------------------------
    desktopCtx = await createTrackedContext(browser, { viewport: DESKTOP_VIEWPORT });
    const desktopPage = await desktopCtx.newPage();
    await desktopPage.goto(mainSrv.baseUrl, { waitUntil: 'networkidle' });

    const sidebar = desktopPage.locator('aside').first();
    await sidebar.waitFor({ state: 'visible' });
    const herdrHeading = sidebar.locator('h1', { hasText: 'Herdr' }).first();
    await herdrHeading.waitFor({ state: 'visible' });
    const desktopGroupToggle = sidebar
      .locator('button')
      .filter({ hasText: /^(Recent|Grouped)$/ })
      .first();
    await desktopGroupToggle.waitFor({ state: 'visible' });

    const sidebarBox = await sidebar.boundingBox();
    const herdrBox = await herdrHeading.boundingBox();
    const desktopToggleBox = await desktopGroupToggle.boundingBox();
    assert.ok(sidebarBox && herdrBox && desktopToggleBox, 'Expected desktop sidebar/heading/toggle boxes');
    assert.ok(
      herdrBox.width >= 35,
      `Expected uncrushed "Herdr" heading width >= 35px at 1280x800 (got ${herdrBox.width}px)`,
    );
    assert.ok(
      desktopToggleBox.x >= sidebarBox.x &&
        desktopToggleBox.x + desktopToggleBox.width <= sidebarBox.x + sidebarBox.width + 0.5,
      `Expected Recent/Grouped toggle inside sidebar bounds (toggleRight=${desktopToggleBox.x + desktopToggleBox.width}, sidebarRight=${sidebarBox.x + sidebarBox.width})`,
    );

    await assertNoHorizontalOverflow(desktopPage, DESKTOP_VIEWPORT.width);
    desktopCtx.assertNoErrors();
  } finally {
    if (desktopCtx) await desktopCtx.context.close().catch(() => {});
    if (seCtx) await seCtx.context.close().catch(() => {});
    if (mobileCtx) await mobileCtx.context.close().catch(() => {});
    if (mainApp) await mainApp.close().catch(() => {});
    if (authCtx) await authCtx.context.close().catch(() => {});
    if (authApp) await authApp.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const SUITES = [
  {
    name: 'Recent/Grouped ranking, Workspace tabs, Search, Quick Switcher & per-session drafts (390x844)',
    run: runSuite1,
  },
  {
    name: 'Archive, Undo toast, idle->blocked auto-restore, blocked stays archived, Rename, & 2-tap Close (390x844)',
    run: runSuite2,
  },
  {
    name: 'Dynamic Herdr Agents, More agents search & Custom CLI, Folder stability (>3s), & 450px iOS Keyboard (390x844)',
    run: runSuite3,
  },
  {
    name: 'Empty sessions without shell output & Universal Markdown Fallback (390x844)',
    run: runSuite4,
  },
  {
    name: 'Full CommonMark + GFM Markdown + Inline Image Lightbox (390x844)',
    run: runSuite5,
  },
  {
    name: 'Structured Transcripts for Claude, Codex (linked session), & Copilot (events.jsonl) (390x844)',
    run: runSuite6,
  },
  {
    name: 'Mobile Shell Typing (Chat, Term Live mode + Backspace, & TUI Shell ConPTY) (390x844)',
    run: runSuite7,
  },
  {
    name: 'Push Notifications Modal, iOS Home Screen Banner, & 3-Channel Deep-Link Navigation (390x844)',
    run: runSuite8,
  },
  {
    name: 'iOS standalone safe area and header placement (390x844)',
    run: runSuite9,
  },
  {
    name: 'Multi-machine drafts & Archive Undo with identical pane IDs, Desktop Master-Detail (1280x800)',
    run: runSuite10,
  },
  {
    name: 'Slash (/) & Skill ($) Autocomplete Hints + Live /model Interactive Command Panel (390x844)',
    run: runSuite11,
  },
  {
    name: 'Auth Gate, Interactive Panel Edge Cases (AskUserQuestion/Approval/320px), Composer/Markdown/Error Regressions, & Layout/ARIA',
    run: runSuite12,
  },
  {
    name: 'Mobile session placement by folder and explicit workspace without desktop focus (390x844)',
    run: runWorkspacePlacement,
  },
];

async function main() {
  const playwright = resolvePlaywright();
  const executablePath = resolveChromiumExecutable(playwright);

  let browser = null;
  let appHome;
  const originalEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    HERDR_BIN: process.env.HERDR_BIN,
  };
  let passed = 0;
  let failed = 0;
  const startedAt = Date.now();

  try {
    browser = await playwright.chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });

    // Resolve and launch the browser before isolating app home lookups.
    appHome = makeTempDir('home');
    process.env.HOME = appHome;
    process.env.USERPROFILE = appHome;
    // Raw TUI starts in Herdr mode before the Shell PTY test selects Shell.
    process.env.HERDR_BIN = process.execPath;

    for (let i = 0; i < SUITES.length; i++) {
      const suite = SUITES[i];
      const idx = i + 1;
      const t0 = Date.now();
      try {
        await suite.run(browser);
        passed += 1;
        console.log(`✔ [${idx}/${SUITES.length}] ${suite.name} (${Date.now() - t0}ms)`);
      } catch (err) {
        failed += 1;
        console.error(`✖ [${idx}/${SUITES.length}] ${suite.name} (${Date.now() - t0}ms)`);
        console.error(`  ${err instanceof Error ? err.stack || err.message : String(err)}`);
      }
    }
  } finally {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (appHome) fs.rmSync(appHome, { recursive: true, force: true });
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log(`\nE2E summary: ${passed} passed, ${failed} failed (${elapsed}s)`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
