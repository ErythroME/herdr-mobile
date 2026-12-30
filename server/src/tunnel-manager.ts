import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import QRCode from 'qrcode';
import {
  checkDevtunnelAuth,
  ensureDevtunnelBinary,
  formatDevtunnelLoginCommand,
  isDevtunnelAuthErrorText,
  runInteractiveDevtunnelLogin,
  type DevtunnelAuthStatus,
  type DevtunnelBinarySource,
  type DevtunnelInstallProgress,
  type DevtunnelResolution,
} from './devtunnel-installer.js';
import type { TunnelStatus } from './types.js';

const execFileAsync = promisify(execFile);

interface PersistedTunnelConfig {
  privateTunnelId?: string;
  anonymousTunnelId?: string;
  privatePorts?: number[];
  anonymousPorts?: number[];
  /** URL per port of a tunnel hosted by another process (`npm run tunnel`), for the server's Origin check. */
  urls?: Record<string, string>;
  /** Tunnel id → ports whose stored settings keep the browser's real Origin. */
  originKept?: Record<string, number[]>;
}

/**
 * Keep the browser's real Origin. By default devtunnel rewrites it to https://localhost, and
 * every *.devtunnels.ms page is the same site, so anyone's tunnel page would pass as this app.
 * The setting is stored on the tunnel port and also given to `devtunnel host`.
 */
const KEEP_ORIGIN_ARGS = ['--origin-header', 'unchanged'];

function getDefaultConfigPath(): string {
  return path.join(os.homedir(), '.herdr-web', 'tunnel.json');
}

function loadPersistedConfig(configPath: string): PersistedTunnelConfig {
  try {
    if (!fs.existsSync(configPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return parsed as PersistedTunnelConfig;
    }
  } catch {
    // Ignore corrupt config
  }
  return {};
}

function savePersistedConfig(configPath: string, data: PersistedTunnelConfig): void {
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  } catch {
    // Non-fatal if config cannot be persisted
  }
}

/**
 * Saves the URL of a tunnel hosted outside the server process (scripts/tunnel.mjs), so a
 * server on that port accepts pages coming through it.
 */
export function rememberTunnelUrl(port: number, url: string, configPath = getDefaultConfigPath()): void {
  const saved = loadPersistedConfig(configPath);
  if (saved.urls?.[String(port)] === url) return;
  saved.urls = { ...(saved.urls ?? {}), [String(port)]: url };
  savePersistedConfig(configPath, saved);
}

/** Drops that URL again when the separate tunnel stops. */
export function forgetTunnelUrl(port: number, configPath = getDefaultConfigPath()): void {
  const saved = loadPersistedConfig(configPath);
  if (!saved.urls?.[String(port)]) return;
  const urls = { ...saved.urls };
  delete urls[String(port)];
  saved.urls = urls;
  savePersistedConfig(configPath, saved);
}

/** Only a devtunnel URL for this exact port counts (the file is not a place to add any host). */
export function isTunnelUrlForPort(url: string | null | undefined, port: number): boolean {
  if (!url) return false;
  return new RegExp(`^https://[a-z0-9-]+-${port}\\.[a-z0-9]+\\.devtunnels\\.ms/?$`, 'i').test(url.trim());
}

/**
 * The devtunnel label that marks this computer's tunnel. All of a user's computers share one
 * account, so a bare label would let a second computer find and host the first one's tunnel;
 * devtunnel then serves one host at a time and the phone lands on whichever connected last.
 * Labels allow letters, digits, `-`, `_` and `=`, up to 50 characters.
 */
export function machineTunnelLabel(base: string, hostname: string = os.hostname()): string {
  const slug = hostname.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
  return `${base}-host-${slug}`.slice(0, 50).replace(/-+$/, '');
}

/**
 * The tunnel-ID address of a port (`name-7681.cluster.devtunnels.ms` for `name.cluster`).
 * devtunnel answers on it as well as on the port's own address, so a phone may open either.
 */
export function tunnelIdHost(tunnelId: string | null | undefined, port: number): string | null {
  const match = /^([a-z0-9][a-z0-9-]*)\.([a-z0-9]+)$/i.exec(tunnelId?.trim() ?? '');
  return match ? `${match[1]}-${port}.${match[2]}.devtunnels.ms`.toLowerCase() : null;
}

function hostOfUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export interface DevtunnelJsonResult {
  data: Record<string, unknown> | null;
  errorText: string | null;
  notFound: boolean;
}

const DEVTUNNEL_NOT_FOUND_REGEX =
  /\b(?:404|not\s+found|does\s+not\s+exist|could\s+not\s+find|expired|deleted)\b/i;

export function parseDevtunnelJsonOutput(output: string): Record<string, unknown> | null {
  const clean = stripAnsi(output).trim();
  if (!clean) return null;

  const firstBrace = clean.indexOf('{');
  if (firstBrace === -1) return null;

  const tryParseObject = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to balanced-brace scan
    }
    return null;
  };

  const lastBrace = clean.lastIndexOf('}');
  if (lastBrace > firstBrace) {
    const direct = tryParseObject(clean.slice(firstBrace, lastBrace + 1));
    if (direct) return direct;
  }

  for (let start = firstBrace; start !== -1; start = clean.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < clean.length; i += 1) {
      const ch = clean[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParseObject(clean.slice(start, i + 1));
          if (parsed) return parsed;
          break;
        }
      }
    }
  }

  return null;
}

function toUtf8Text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

export async function runDevtunnelJsonResult(
  binPath: string,
  args: string[],
): Promise<DevtunnelJsonResult> {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, args, {
      timeout: 45_000,
      windowsHide: true,
    });
    const data = parseDevtunnelJsonOutput(stdout);
    if (data) {
      return { data, errorText: null, notFound: false };
    }
    const combined = stripAnsi(
      [toUtf8Text(stderr), toUtf8Text(stdout)].filter((s) => s.trim()).join('\n'),
    ).trim();
    return {
      data: null,
      errorText: combined || null,
      notFound: DEVTUNNEL_NOT_FOUND_REGEX.test(combined),
    };
  } catch (err) {
    const execErr = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
    const stderrText = toUtf8Text(execErr?.stderr);
    const stdoutText = toUtf8Text(execErr?.stdout);
    const msgText =
      err instanceof Error
        ? err.message
        : typeof execErr?.message === 'string'
          ? execErr.message
          : String(err);
    const combined = stripAnsi(
      [stderrText, stdoutText, msgText].filter((s) => s.trim()).join('\n'),
    ).trim();
    return {
      data: null,
      errorText: combined || null,
      notFound: DEVTUNNEL_NOT_FOUND_REGEX.test(combined),
    };
  }
}

async function runDevtunnelJson(
  binPath: string,
  args: string[],
): Promise<Record<string, unknown> | null> {
  const result = await runDevtunnelJsonResult(binPath, args);
  return result.data;
}

function extractTunnelIdFromJson(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const tunnel =
    obj.tunnel && typeof obj.tunnel === 'object'
      ? (obj.tunnel as Record<string, unknown>)
      : obj;
  const id =
    typeof tunnel.tunnelId === 'string' && tunnel.tunnelId.trim()
      ? tunnel.tunnelId.trim()
      : typeof tunnel.id === 'string' && tunnel.id.trim()
        ? tunnel.id.trim()
        : '';
  const cluster = typeof tunnel.clusterId === 'string' ? tunnel.clusterId.trim() : '';
  if (!id) return null;
  if (cluster && !id.includes('.')) {
    return `${id}.${cluster}`;
  }
  return id;
}

export function extractTunnelIdFromListJson(
  obj: Record<string, unknown> | null,
  expectedLabel?: string,
): string | null {
  if (!obj || !Array.isArray(obj.tunnels)) return null;
  const entries = obj.tunnels.filter(
    (entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'),
  );
  if (entries.length === 0) return null;

  const targetLabel = expectedLabel?.trim().toLowerCase();
  if (targetLabel) {
    const matched = entries.find((entry) => {
      if (!Array.isArray(entry.labels)) return false;
      return entry.labels.some(
        (label) => typeof label === 'string' && label.trim().toLowerCase() === targetLabel,
      );
    });
    // Never fall back to an unlabelled pick: it may be another computer's tunnel.
    return matched ? extractTunnelIdFromJson(matched) : null;
  }

  for (const entry of entries) {
    const id = extractTunnelIdFromJson(entry);
    if (id) return id;
  }

  return null;
}

function hasPortInTunnelJson(obj: Record<string, unknown> | null, port: number): boolean {
  if (!obj) return false;
  const tunnel = (obj.tunnel && typeof obj.tunnel === 'object'
    ? (obj.tunnel as Record<string, unknown>)
    : obj);
  const ports = Array.isArray(tunnel.ports) ? tunnel.ports : [];
  return ports.some(
    (p) => p && typeof p === 'object' && Number((p as Record<string, unknown>).portNumber) === port,
  );
}

export function extractHostConnectionsFromJson(obj: Record<string, unknown> | null): number | null {
  if (!obj || typeof obj !== 'object') return null;
  const tunnel =
    obj.tunnel && typeof obj.tunnel === 'object'
      ? (obj.tunnel as Record<string, unknown>)
      : obj;
  const raw =
    tunnel.hostConnections !== undefined ? tunnel.hostConnections : obj.hostConnections;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
    return null;
  }
  return raw;
}

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const DEVTUNNEL_URL_REGEX = /https:\/\/[a-zA-Z0-9._-]+\.devtunnels\.ms[^\s]*/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_REGEX, '');
}

export function cleanMatchedUrl(raw: string): string {
  return raw.replace(/[.,;:)\]}>'"]+$/g, '');
}

export function extractDevtunnelUrls(
  text: string,
  port?: number,
): {
  browserUrl: string | null;
  anyUrl: string | null;
} {
  // A tunnel with several ports prints a browser URL for each: keep this port's.
  const portTag = port ? `-${port}.` : null;
  const clean = stripAnsi(text);
  const lines = clean.split(/\r?\n/);
  let browserUrl: string | null = null;
  let anyUrl: string | null = null;

  for (const line of lines) {
    const matches = line.match(DEVTUNNEL_URL_REGEX);
    if (!matches) continue;
    const isBrowserLine = /connect\s+via\s+browser/i.test(line);
    for (const raw of matches) {
      const cleaned = cleanMatchedUrl(raw);
      if (!cleaned) continue;
      if (isBrowserLine) {
        const currentFits = browserUrl !== null && (!portTag || browserUrl.includes(portTag));
        if (!currentFits || !portTag || cleaned.includes(portTag)) {
          browserUrl = cleaned;
        }
      }
      if (!anyUrl || (!/-inspect\./i.test(cleaned) && /-inspect\./i.test(anyUrl))) {
        anyUrl = cleaned;
      }
    }
  }

  return { browserUrl, anyUrl };
}

export async function renderTerminalQr(url: string): Promise<string> {
  return QRCode.toString(url, { type: 'terminal', small: true });
}

export interface TunnelReconnectingEvent {
  reason: 'host_connections_zero' | 'process_exit' | 'process_error';
  tunnelId: string | null;
  attempt?: number;
  delayMs?: number;
  code?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
}

export interface TunnelManagerOptions {
  port: number;
  localUrl?: string;
  tunnelId?: string;
  persistent?: boolean;
  configPath?: string;
  watchdogIntervalMs?: number;
  zeroConfirmDelayMs?: number;
  reconnectBaseDelayMs?: number;
  checkHostConnections?: (tunnelId: string) => Promise<number | null>;
  spawnFn?: typeof spawn;
  ensureBinaryFn?: (
    onProgress?: (event: DevtunnelInstallProgress) => void,
  ) => Promise<DevtunnelResolution>;
  checkAuthFn?: (binPath: string) => Promise<DevtunnelAuthStatus>;
  runJsonFn?: (binPath: string, args: string[]) => Promise<DevtunnelJsonResult>;
  /**
   * Whether herdr-mobile requires its access token. Without one, it refuses to host a
   * tunnel that lets anyone but its owner in (anonymous, tenant, organization…).
   */
  hasAccessToken?: () => boolean;
}

/** True when a tunnel's access list lets anyone besides its owner connect. */
export function tunnelLetsOthersIn(info: unknown): boolean {
  if (!info || typeof info !== 'object') return false;
  const tunnel = ('tunnel' in info ? (info as { tunnel: unknown }).tunnel : info) as Record<string, unknown> | null;
  if (!tunnel || typeof tunnel !== 'object') return false;
  const raw = tunnel.accessControl ?? tunnel.accessControlEntries;
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries)
      ? (raw as { entries: unknown[] }).entries
      : [];
  return entries.some(
    (entry) => !(entry && typeof entry === 'object' && (entry as { isDeny?: unknown }).isDeny === true),
  );
}

export class TunnelManager extends EventEmitter {
  private port: number;
  private localUrl: string;
  private configuredTunnelId?: string;
  private persistent: boolean;
  private configPath: string;
  private watchdogIntervalMs: number;
  private zeroConfirmDelayMs: number;
  private reconnectBaseDelayMs: number;
  private checkHostConnectionsFn: (tunnelId: string) => Promise<number | null>;
  private spawnFn: typeof spawn;
  private ensureBinaryFn: (
    onProgress?: (event: DevtunnelInstallProgress) => void,
  ) => Promise<DevtunnelResolution>;
  private checkAuthFn: (binPath: string) => Promise<DevtunnelAuthStatus>;
  private runJsonFn: (binPath: string, args: string[]) => Promise<DevtunnelJsonResult>;
  private hasCustomRunJsonFn: boolean;
  private hasAccessTokenFn: () => boolean;
  private lastKnownUrl: string | null = null;
  private savedHostCache: { at: number; host: string | null } | null = null;
  private resolvedBinPath: string | null = null;
  private cliSource: DevtunnelBinarySource | null = null;
  private lastAuthOkAt = 0;
  private lastAuthBinPath: string | null = null;
  private lastAuthStatus: DevtunnelAuthStatus | null = null;
  private installing = false;
  private installMessage: string | null = null;
  private authRequired = false;
  private loginCommand: string | null = null;
  private loginCommandGithub: string | null = null;
  private activeTunnelId: string | null = null;
  private child: ChildProcess | null = null;
  private running = false;
  private url: string | null = null;
  private hasBrowserUrl = false;
  private qrDataUrl: string | null = null;
  private authMode: 'private' | 'anonymous' = 'private';
  private error: string | null = null;
  private recentOutput: string[] = [];

  private desiredRunning = false;
  private desiredAnonymous = false;
  private restarting = false;
  private probing = false;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private confirmTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private lastWatchdogTickAt = 0;
  private reconnectAttempt = 0;

  constructor(options: TunnelManagerOptions) {
    super();
    this.port = options.port;
    this.localUrl = options.localUrl ?? `http://127.0.0.1:${options.port}`;
    this.configuredTunnelId = options.tunnelId?.trim() || process.env.HERDR_TUNNEL_ID?.trim() || undefined;
    this.persistent = options.persistent ?? true;
    this.configPath = options.configPath ?? getDefaultConfigPath();
    this.watchdogIntervalMs = options.watchdogIntervalMs ?? 120_000;
    this.zeroConfirmDelayMs = options.zeroConfirmDelayMs ?? 10_000;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 5_000;
    this.spawnFn = options.spawnFn ?? spawn;
    const isMockSpawn = this.spawnFn !== spawn;
    this.ensureBinaryFn =
      options.ensureBinaryFn ??
      (isMockSpawn
        ? async () => ({ binPath: 'devtunnel', source: 'path', installed: false })
        : (onProgress) => ensureDevtunnelBinary({ onProgress }));
    this.checkAuthFn =
      options.checkAuthFn ??
      (isMockSpawn ? async () => ({ loggedIn: true }) : (binPath) => checkDevtunnelAuth(binPath));
    this.runJsonFn = options.runJsonFn ?? runDevtunnelJsonResult;
    this.hasCustomRunJsonFn = Boolean(options.runJsonFn);
    // The app server always passes this; bare TunnelManager users (tests) keep the old behavior.
    this.hasAccessTokenFn = options.hasAccessToken ?? (() => true);
    this.checkHostConnectionsFn =
      options.checkHostConnections ??
      (async (tunnelId: string) => {
        const binPath = this.resolvedBinPath ?? 'devtunnel';
        const data = this.hasCustomRunJsonFn
          ? (await this.runJsonFn(binPath, ['show', tunnelId, '--json'])).data
          : await runDevtunnelJson(binPath, ['show', tunnelId, '--json']);
        return extractHostConnectionsFromJson(data);
      });
  }

  setPort(port: number, localUrl?: string): void {
    this.port = port;
    this.localUrl = localUrl ?? `http://127.0.0.1:${port}`;
  }

  /**
   * This server's own tunnel URL, kept across reconnects (the status URL is cleared while
   * the tunnel reconnects, but the phone's page still comes from the same host).
   */
  getKnownUrl(): string | null {
    return this.url ?? this.lastKnownUrl;
  }

  /**
   * Host names of this user's own tunnels to this port: the one this process hosts, plus one
   * kept alive by `npm run tunnel` in another terminal. The hosted one also answers on its
   * tunnel-ID address. Pages there are this app's own.
   */
  getOwnTunnelHosts(): string[] {
    const now = Date.now();
    if (!this.savedHostCache || now - this.savedHostCache.at > 5000) {
      const savedUrl = loadPersistedConfig(this.configPath).urls?.[String(this.port)];
      this.savedHostCache = {
        at: now,
        host: isTunnelUrlForPort(savedUrl, this.port) ? hostOfUrl(savedUrl) : null,
      };
    }
    const knownUrl = this.getKnownUrl();
    const hosts = [
      hostOfUrl(knownUrl),
      // The same tunnel under its ID address (`neat-dog-x-7681.asse…` beside `wnl1bdq5-7681.asse…`).
      knownUrl ? tunnelIdHost(this.activeTunnelId, this.port) : null,
      this.savedHostCache.host,
    ];
    return [...new Set(hosts.filter((h): h is string => Boolean(h)))];
  }

  getStatus(): TunnelStatus {
    return {
      running: this.running,
      url: this.url,
      qrDataUrl: this.qrDataUrl,
      authMode: this.authMode,
      localUrl: this.localUrl,
      error: this.error,
      tunnelId: this.activeTunnelId,
      persistent: this.persistent,
      installing: this.installing,
      installMessage: this.installMessage,
      authRequired: this.authRequired,
      loginCommand: this.loginCommand,
      loginCommandGithub: this.loginCommandGithub,
      cliSource: this.cliSource,
    };
  }

  async ensureCliReady(
    onProgress?: (event: DevtunnelInstallProgress) => void,
  ): Promise<DevtunnelResolution> {
    if (this.resolvedBinPath && this.cliSource) {
      return {
        binPath: this.resolvedBinPath,
        source: this.cliSource,
        installed: false,
      };
    }
    this.installing = true;
    this.installMessage = null;
    let emittedProgress = false;
    try {
      const resolution = await this.ensureBinaryFn((event) => {
        emittedProgress = true;
        this.installing = event.phase !== 'ready';
        this.installMessage = event.message;
        this.emit('install_progress', event);
        this.emitStatus();
        onProgress?.(event);
      });
      this.resolvedBinPath = resolution.binPath;
      this.cliSource = resolution.source;
      return resolution;
    } finally {
      this.installing = false;
      this.installMessage = null;
      if (emittedProgress) {
        this.emitStatus();
      }
    }
  }

  async checkCliAuth(binPath?: string): Promise<DevtunnelAuthStatus> {
    const target = binPath ?? this.resolvedBinPath ?? 'devtunnel';
    if (
      this.lastAuthOkAt > 0 &&
      this.lastAuthBinPath === target &&
      this.lastAuthStatus &&
      Date.now() - this.lastAuthOkAt < 60_000
    ) {
      return this.lastAuthStatus;
    }
    const status = await this.checkAuthFn(target);
    if (status.loggedIn === true) {
      this.lastAuthOkAt = Date.now();
      this.lastAuthBinPath = target;
      this.lastAuthStatus = status;
    } else if (status.loggedIn === false) {
      this.lastAuthOkAt = 0;
      this.lastAuthBinPath = null;
      this.lastAuthStatus = null;
    }
    return status;
  }

  private emitStatus(): void {
    this.emit('status', this.getStatus());
  }

  private clearWatchdogTimers(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.confirmTimer) {
      clearTimeout(this.confirmTimer);
      this.confirmTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearWatchdogTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startWatchdog(): void {
    this.clearWatchdogTimers();
    if (this.watchdogIntervalMs <= 0 || !this.desiredRunning || !this.activeTunnelId) {
      return;
    }
    this.lastWatchdogTickAt = Date.now();
    this.watchdogTimer = setInterval(() => {
      const now = Date.now();
      this.lastWatchdogTickAt = now;
      if (!this.desiredRunning || this.restarting || !this.activeTunnelId) {
        return;
      }
      if (this.probing || this.confirmTimer) {
        return;
      }
      void this.probeAndRecover();
    }, this.watchdogIntervalMs);
    this.watchdogTimer.unref?.();
  }

  private async probeAndRecover(): Promise<void> {
    const tunnelId = this.activeTunnelId;
    if (!this.desiredRunning || this.restarting || !tunnelId || this.probing || this.confirmTimer) {
      return;
    }

    this.probing = true;
    let count: number | null = null;
    try {
      count = await this.checkHostConnectionsFn(tunnelId);
    } catch {
      count = null;
    } finally {
      this.probing = false;
    }

    if (!this.desiredRunning || this.restarting || this.activeTunnelId !== tunnelId) {
      return;
    }

    if (count === null) {
      // Network or CLI temporarily unavailable; keep potentially live tunnel and retry on next tick
      return;
    }

    if (count >= 1) {
      this.reconnectAttempt = 0;
      return;
    }

    // count === 0: confirm after zeroConfirmDelayMs before killing/restarting
    this.confirmTimer = setTimeout(() => {
      this.confirmTimer = null;
      void this.confirmZeroAndRestart(tunnelId);
    }, this.zeroConfirmDelayMs);
    this.confirmTimer.unref?.();
  }

  private async confirmZeroAndRestart(tunnelId: string): Promise<void> {
    if (!this.desiredRunning || this.restarting || this.activeTunnelId !== tunnelId) {
      return;
    }

    this.probing = true;
    let confirmed: number | null = null;
    try {
      confirmed = await this.checkHostConnectionsFn(tunnelId);
    } catch {
      confirmed = null;
    } finally {
      this.probing = false;
    }

    if (!this.desiredRunning || this.restarting || this.activeTunnelId !== tunnelId) {
      return;
    }

    if (confirmed === null) {
      return;
    }

    if (confirmed >= 1) {
      this.reconnectAttempt = 0;
      return;
    }

    this.error = 'Dev tunnel lost host connection; reconnecting...';
    const event: TunnelReconnectingEvent = {
      reason: 'host_connections_zero',
      tunnelId,
    };
    this.emit('reconnecting', event);
    this.emitStatus();
    await this.restartTunnel();
  }

  private scheduleReconnect(
    reason: 'process_exit' | 'process_error',
    details: { code?: number | null; signal?: NodeJS.Signals | null; error?: string } = {},
  ): void {
    if (!this.desiredRunning || this.restarting || this.reconnectTimer) {
      return;
    }
    this.clearWatchdogTimers();
    const attempt = this.reconnectAttempt;
    const delayMs = Math.min(60_000, this.reconnectBaseDelayMs * 2 ** attempt);
    this.reconnectAttempt += 1;

    const event: TunnelReconnectingEvent = {
      reason,
      tunnelId: this.activeTunnelId,
      attempt: attempt + 1,
      delayMs,
      ...details,
    };
    this.emit('reconnecting', event);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.desiredRunning || this.restarting) {
        return;
      }
      void this.launchHostProcess(this.desiredAnonymous, 60_000, true);
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async restartTunnel(): Promise<void> {
    if (this.restarting || !this.desiredRunning) {
      return;
    }
    this.restarting = true;
    this.clearTimers();

    try {
      const oldChild = this.child;
      this.child = null;
      this.running = false;
      this.url = null;
      this.hasBrowserUrl = false;
      this.qrDataUrl = null;

      await this.killChildProcess(oldChild);

      if (!this.desiredRunning) {
        return;
      }

      this.restarting = false;
      await this.launchHostProcess(this.desiredAnonymous, 60_000, true);
    } finally {
      this.restarting = false;
    }
  }

  private async ensurePersistentTunnel(
    binPath: string,
    anonymous: boolean,
    forceVerify = false,
  ): Promise<string | null> {
    if (!this.persistent) return null;

    if (this.spawnFn !== spawn && !this.hasCustomRunJsonFn) {
      return this.configuredTunnelId ?? null;
    }

    const saved = loadPersistedConfig(this.configPath);
    const savedKey: 'anonymousTunnelId' | 'privateTunnelId' = anonymous
      ? 'anonymousTunnelId'
      : 'privateTunnelId';
    const portsKey: 'anonymousPorts' | 'privatePorts' = anonymous
      ? 'anonymousPorts'
      : 'privatePorts';
    // Per computer: another computer's tunnel on the same account must never be found and reused.
    const label = machineTunnelLabel(anonymous ? 'herdr-web-public' : 'herdr-web');
    let tunnelId = this.configuredTunnelId || saved[savedKey] || null;
    let existingInfo: Record<string, unknown> | null = null;

    // Fast path: reuse saved tunnel ID + confirmed port with zero preflight CLI calls
    // (once that port is known to keep the browser's real Origin).
    if (
      !forceVerify &&
      !this.configuredTunnelId &&
      tunnelId &&
      Array.isArray(saved[portsKey]) &&
      saved[portsKey].includes(this.port) &&
      Boolean(saved.originKept?.[tunnelId]?.includes(this.port))
    ) {
      return tunnelId;
    }

    // Step A: Verify saved/configured tunnel ID
    if (tunnelId) {
      const showRes = await this.runJsonFn(binPath, ['show', tunnelId, '--json']);
      if (showRes.data) {
        existingInfo = showRes.data;
      } else if (showRes.notFound && !this.configuredTunnelId) {
        // Tunnel explicitly expired or deleted; discover or recreate
        tunnelId = null;
      }
      // On transient network/timeout errors (notFound === false), keep tunnelId
    }

    // Step B: Discover and reuse existing labeled tunnel
    if (!tunnelId) {
      const listRes = await this.runJsonFn(binPath, ['list', '-l', label, '--json']);
      const discoveredId = extractTunnelIdFromListJson(listRes.data, label);
      if (discoveredId) {
        tunnelId = discoveredId;
        saved[savedKey] = tunnelId;
        delete saved[portsKey];
        savePersistedConfig(this.configPath, saved);
        const showRes = await this.runJsonFn(binPath, ['show', tunnelId, '--json']);
        if (showRes.data) {
          existingInfo = showRes.data;
        }
      }
    }

    // Step C: Resilient create fallback chain
    if (!tunnelId) {
      const anonymousArgs = anonymous ? ['--allow-anonymous'] : [];
      const createAttempts: string[][] = [
        ['create', '-l', label, '-e', '30d', '-d', 'Herdr Mobile Web', '--json', ...anonymousArgs],
        ['create', '-l', label, '-d', 'Herdr Mobile Web', '--json', ...anonymousArgs],
        ['create', '--json', ...anonymousArgs],
      ];
      let lastError: string | null = null;
      for (const createArgs of createAttempts) {
        const createdRes = await this.runJsonFn(binPath, createArgs);
        const createdId = extractTunnelIdFromJson(createdRes.data);
        if (createdId) {
          tunnelId = createdId;
          saved[savedKey] = tunnelId;
          delete saved[portsKey];
          savePersistedConfig(this.configPath, saved);
          existingInfo = createdRes.data;
          break;
        }
        if (createdRes.errorText) {
          lastError = createdRes.errorText;
        }
      }
      if (!tunnelId) {
        console.warn(
          `[herdr-mobile] Persistent DevTunnel creation failed (${lastError || 'unknown error'}); falling back to a temporary URL.`,
        );
        return null;
      }
    }

    // Step D: Ensure the requested port exists on this persistent tunnel, keeping the real Origin
    let portConfirmed = hasPortInTunnelJson(existingInfo, this.port);
    let originKept = Boolean(saved.originKept?.[tunnelId]?.includes(this.port));
    if (!portConfirmed) {
      const portRes = await this.runJsonFn(binPath, [
        'port',
        'create',
        tunnelId,
        '-p',
        String(this.port),
        '--protocol',
        'http',
        ...KEEP_ORIGIN_ARGS,
        '--json',
      ]);
      if (portRes.data !== null) {
        portConfirmed = true;
        originKept = true;
      } else if (portRes.errorText !== null && /already\s+exists|conflict|409/i.test(portRes.errorText)) {
        portConfirmed = true;
      }
    }
    // A port made by an older version still rewrites Origin: change it once.
    if (portConfirmed && !originKept) {
      const updateRes = await this.runJsonFn(binPath, [
        'port',
        'update',
        tunnelId,
        '-p',
        String(this.port),
        ...KEEP_ORIGIN_ARGS,
        '--json',
      ]);
      originKept = updateRes.data !== null || updateRes.errorText === null;
    }

    let dirty = false;
    if (!this.configuredTunnelId && portConfirmed) {
      const existingPorts = Array.isArray(saved[portsKey])
        ? saved[portsKey].filter((p): p is number => typeof p === 'number' && Number.isInteger(p))
        : [];
      if (!existingPorts.includes(this.port)) {
        saved[savedKey] = tunnelId;
        saved[portsKey] = [...existingPorts, this.port];
        dirty = true;
      }
    }
    if (originKept) {
      const kept = saved.originKept?.[tunnelId] ?? [];
      if (!kept.includes(this.port)) {
        saved.originKept = { ...(saved.originKept ?? {}), [tunnelId]: [...kept, this.port] };
        dirty = true;
      }
    }
    if (dirty) savePersistedConfig(this.configPath, saved);

    return tunnelId;
  }

  /** Stops trying: the tunnel would let people in that it shouldn't. */
  private refuseTunnel(message: string): TunnelStatus {
    this.running = false;
    this.desiredRunning = false;
    this.clearTimers();
    this.error = message;
    this.emitStatus();
    return this.getStatus();
  }

  private setAuthRequiredError(binPath: string, source: DevtunnelBinarySource): void {
    const msCmd = formatDevtunnelLoginCommand(binPath, source, 'microsoft');
    const ghCmd = formatDevtunnelLoginCommand(binPath, source, 'github');
    this.lastAuthOkAt = 0;
    this.lastAuthBinPath = null;
    this.lastAuthStatus = null;
    this.authRequired = true;
    this.loginCommand = msCmd;
    this.loginCommandGithub = ghCmd;
    this.running = false;
    this.desiredRunning = false;
    this.clearTimers();
    this.error = `DevTunnel sign-in required. Run "${msCmd}" (Microsoft) or "${ghCmd}" (GitHub), then retry.`;
  }

  async start(anonymous = false, waitTimeoutMs = 60_000): Promise<TunnelStatus> {
    const requestedMode: 'private' | 'anonymous' = anonymous ? 'anonymous' : 'private';
    if (this.child && this.running) {
      if (this.authMode === requestedMode) {
        return this.getStatus();
      }
      await this.stop();
    }

    this.clearTimers();
    this.desiredRunning = true;
    this.desiredAnonymous = anonymous;
    this.reconnectAttempt = 0;

    return this.launchHostProcess(anonymous, waitTimeoutMs, false);
  }

  private async launchHostProcess(
    anonymous: boolean,
    waitTimeoutMs: number,
    reuseTunnelId: boolean,
    forceVerify = false,
    allowStaleRecovery = true,
  ): Promise<TunnelStatus> {
    const requestedMode: 'private' | 'anonymous' = anonymous ? 'anonymous' : 'private';
    this.authMode = requestedMode;
    this.running = true;
    this.url = null;
    this.hasBrowserUrl = false;
    this.qrDataUrl = null;
    this.error = null;
    this.authRequired = false;
    this.loginCommand = null;
    this.loginCommandGithub = null;
    this.recentOutput = [];
    this.emitStatus();

    // Without a token, anyone with an anonymous link could open a shell: refuse before
    // creating or touching any tunnel.
    if (anonymous && !this.hasAccessTokenFn()) {
      return this.refuseTunnel(
        'An anonymous tunnel needs an access token. Restart herdr-mobile with --public (it creates one) or --token.',
      );
    }

    let resolution: DevtunnelResolution;
    try {
      resolution = await this.ensureCliReady();
    } catch (err) {
      this.running = false;
      this.desiredRunning = false;
      this.clearTimers();
      this.error =
        err instanceof Error
          ? err.message
          : `Failed to install Microsoft Dev Tunnels CLI: ${String(err)}`;
      this.emitStatus();
      return this.getStatus();
    }

    if (!this.running || !this.desiredRunning) {
      return this.getStatus();
    }

    const binPath = resolution.binPath;
    const cliSource = resolution.source;

    // Verify user is logged in before attempting to create/host a tunnel
    const auth = await this.checkCliAuth(binPath);
    if (!this.running || !this.desiredRunning) {
      return this.getStatus();
    }
    if (auth.loggedIn === false) {
      this.setAuthRequiredError(binPath, cliSource);
      this.emitStatus();
      return this.getStatus();
    }

    let persistentId: string | null = reuseTunnelId ? this.activeTunnelId : null;
    if (!persistentId) {
      try {
        persistentId = await this.ensurePersistentTunnel(binPath, anonymous, forceVerify);
      } catch {
        persistentId = null;
      }
    }

    // Check if stop() was called while awaiting ensurePersistentTunnel
    if (!this.running || !this.desiredRunning) {
      return this.getStatus();
    }

    // Without a token, only the owner may come in: check the tunnel's and this port's access
    // lists. If they can't be read, don't host now; try again shortly.
    if (!this.hasAccessTokenFn() && persistentId) {
      const [tunnelLevel, portLevel] = await Promise.all([
        this.runJsonFn(binPath, ['access', 'list', persistentId, '--json']),
        this.runJsonFn(binPath, ['access', 'list', persistentId, '-p', String(this.port), '--json']),
      ]);
      if (!this.running || !this.desiredRunning) {
        return this.getStatus();
      }
      if (tunnelLevel.data === null || portLevel.data === null) {
        this.running = false;
        this.error = `Couldn't check who may use devtunnel ${persistentId}; trying again.`;
        this.emitStatus();
        this.scheduleReconnect('process_error', { error: this.error });
        return this.getStatus();
      }
      if (tunnelLetsOthersIn(tunnelLevel.data) || tunnelLetsOthersIn(portLevel.data)) {
        return this.refuseTunnel(
          `This devtunnel (${persistentId}) also lets others in. Restart herdr-mobile with --token, or make it private again: devtunnel access reset ${persistentId}`,
        );
      }
    }

    this.activeTunnelId = persistentId;
    const args = persistentId
      ? ['host', persistentId, ...KEEP_ORIGIN_ARGS]
      : [
          'host',
          '-p',
          String(this.port),
          '--protocol',
          'http',
          ...KEEP_ORIGIN_ARGS,
          ...(anonymous ? ['--allow-anonymous'] : []),
        ];

    let child: ChildProcess;
    try {
      child = this.spawnFn(binPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const isEnoent = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
      this.running = false;
      this.error = isEnoent
        ? 'devtunnel CLI could not be executed. Check ~/.herdr-web/bin or install Microsoft Dev Tunnels CLI.'
        : err instanceof Error
          ? err.message
          : String(err);
      if (isEnoent) {
        this.desiredRunning = false;
        this.clearTimers();
      }
      this.emitStatus();
      if (!isEnoent && this.desiredRunning && !this.restarting) {
        this.scheduleReconnect('process_error', { error: this.error });
      }
      return this.getStatus();
    }

    this.child = child;
    this.startWatchdog();

    return new Promise<TunnelStatus>((resolve) => {
      let settled = false;
      let buffer = '';

      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(this.getStatus());
      };

      const timeout = setTimeout(() => {
        if (!this.url && this.running) {
          this.error = 'Timed out waiting for devtunnel URL (tunnel process still starting)';
          this.emitStatus();
        }
        settle();
      }, waitTimeoutMs);
      timeout.unref?.();

      const handleUrlFound = async (nextUrl: string, isBrowser: boolean) => {
        if (this.child !== child) return;
        if (this.hasBrowserUrl && !isBrowser) return;
        this.reconnectAttempt = 0;
        if (this.url === nextUrl && this.qrDataUrl) {
          if (isBrowser) this.hasBrowserUrl = true;
          settle();
          return;
        }
        this.url = nextUrl;
        this.lastKnownUrl = nextUrl;
        if (isBrowser) this.hasBrowserUrl = true;
        this.error = null;
        this.authRequired = false;
        try {
          this.qrDataUrl = await QRCode.toDataURL(nextUrl, { width: 280, margin: 2 });
        } catch {
          this.qrDataUrl = null;
        }
        this.emitStatus();
        // Prefer resolving immediately once we have the primary browser URL or a non-inspect URL
        if (isBrowser || !/-inspect\./i.test(nextUrl)) {
          settle();
        }
      };

      const onChunk = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        buffer += text;

        const cleanLines = stripAnsi(text)
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        for (const l of cleanLines) {
          this.recentOutput.push(l);
          if (this.recentOutput.length > 20) {
            this.recentOutput.shift();
          }
        }

        const { browserUrl, anyUrl } = extractDevtunnelUrls(buffer, this.port);
        if (browserUrl) {
          void handleUrlFound(browserUrl, true);
        } else if (anyUrl) {
          void handleUrlFound(anyUrl, false);
        }

        // Prevent unbounded growth while preserving trailing partial line
        const lastNl = buffer.lastIndexOf('\n');
        if (lastNl !== -1 && buffer.length > 4096) {
          buffer = buffer.slice(lastNl + 1);
        }
      };

      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);

      child.on('error', (err: Error) => {
        const isEnoent = (err as NodeJS.ErrnoException).code === 'ENOENT';
        if (this.child === child) {
          this.child = null;
          this.running = false;
          this.url = null;
          this.hasBrowserUrl = false;
          this.qrDataUrl = null;
          this.error = isEnoent
            ? 'devtunnel CLI could not be executed. Check ~/.herdr-web/bin or install Microsoft Dev Tunnels CLI.'
            : err.message;
          if (isEnoent) {
            this.desiredRunning = false;
            this.clearTimers();
          }
          this.emitStatus();
          if (!isEnoent && this.desiredRunning && !this.restarting) {
            this.scheduleReconnect('process_error', { error: err.message });
          }
        }
        settle();
      });

      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null;
          const tail = this.recentOutput.slice(-3).join(' | ');
          const isAuthFailure = code !== 0 && code !== null && isDevtunnelAuthErrorText(tail);
          const isStaleNotFound =
            !isAuthFailure &&
            code !== 0 &&
            code !== null &&
            !this.url &&
            Boolean(persistentId) &&
            !this.configuredTunnelId &&
            allowStaleRecovery &&
            this.desiredRunning &&
            !this.restarting &&
            DEVTUNNEL_NOT_FOUND_REGEX.test(tail);

          if (isStaleNotFound) {
            this.clearWatchdogTimers();
            this.activeTunnelId = null;
            const savedKey: 'anonymousTunnelId' | 'privateTunnelId' = anonymous
              ? 'anonymousTunnelId'
              : 'privateTunnelId';
            const portsKey: 'anonymousPorts' | 'privatePorts' = anonymous
              ? 'anonymousPorts'
              : 'privatePorts';
            const saved = loadPersistedConfig(this.configPath);
            delete saved[savedKey];
            delete saved[portsKey];
            savePersistedConfig(this.configPath, saved);
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              resolve(this.launchHostProcess(anonymous, waitTimeoutMs, false, true, false));
            } else {
              void this.launchHostProcess(anonymous, waitTimeoutMs, false, true, false);
            }
            return;
          }

          this.running = false;
          if (isAuthFailure) {
            this.setAuthRequiredError(binPath, cliSource);
          } else if (!this.error && code !== 0 && code !== null) {
            this.error = tail
              ? `devtunnel exited (${code}): ${tail}`
              : `devtunnel exited with code ${code}`;
          } else if (!this.error && signal && !this.url) {
            this.error = `devtunnel terminated by signal ${signal}`;
          }
          this.url = null;
          this.hasBrowserUrl = false;
          this.qrDataUrl = null;
          this.emitStatus();
          if (!isAuthFailure && this.desiredRunning && !this.restarting) {
            this.scheduleReconnect('process_exit', { code, signal });
          }
        }
        settle();
      });
    });
  }

  private async killChildProcess(child: ChildProcess | null): Promise<void> {
    if (!child || child.exitCode !== null || child.killed) {
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      let killTimer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (killTimer) clearTimeout(killTimer);
        resolve();
      };

      child.once('exit', finish);
      killTimer = setTimeout(() => {
        try {
          if (process.platform === 'win32' && child.pid) {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            });
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          // Ignore
        }
        finish();
      }, 2500);
      killTimer.unref?.();

      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }

  async stop(): Promise<TunnelStatus> {
    this.desiredRunning = false;
    this.clearTimers();

    if (this.authRequired || (this.error && isDevtunnelAuthErrorText(this.error))) {
      this.lastAuthOkAt = 0;
      this.lastAuthBinPath = null;
      this.lastAuthStatus = null;
    }

    const child = this.child;
    this.child = null;
    this.running = false;
    this.url = null;
    this.hasBrowserUrl = false;
    this.qrDataUrl = null;
    this.error = null;
    this.authRequired = false;
    this.loginCommand = null;
    this.loginCommandGithub = null;
    this.reconnectAttempt = 0;

    await this.killChildProcess(child);

    this.emitStatus();
    return this.getStatus();
  }
}

/**
 * CLI-friendly preflight helper for `--tunnel`:
 *  1. Auto-downloads the official Microsoft Dev Tunnels CLI to `~/.herdr-web/bin/` if missing,
 *     printing inline progress to stdout.
 *  2. Checks sign-in state and runs an interactive one-time sign-in prompt if in a TTY.
 */
export async function prepareDevtunnelForCli(manager: TunnelManager): Promise<boolean> {
  let printedInline = false;
  const isTty = Boolean(process.stdout.isTTY);

  let resolution: DevtunnelResolution;
  try {
    resolution = await manager.ensureCliReady((event) => {
      if (event.phase === 'downloading') {
        if (isTty) {
          process.stdout.write(`\r  ${event.message}   `);
          printedInline = true;
        } else if (event.downloadedBytes === 0) {
          console.log(`  ${event.message}`);
        }
      } else if (event.phase === 'extracting' || event.phase === 'verifying') {
        if (printedInline) {
          process.stdout.write('\n');
          printedInline = false;
        }
        console.log(`  ${event.message}`);
      } else if (event.phase === 'ready') {
        if (printedInline) {
          process.stdout.write('\n');
          printedInline = false;
        }
        console.log(`  ${event.message}`);
      }
    });
  } catch (err) {
    if (printedInline) {
      process.stdout.write('\n');
    }
    console.error(
      `  Tunnel setup failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }

  const auth = await manager.checkCliAuth(resolution.binPath);
  if (auth.loggedIn === false) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      const signedIn = await runInteractiveDevtunnelLogin(resolution.binPath, resolution.source);
      if (!signedIn) {
        const msCmd = formatDevtunnelLoginCommand(resolution.binPath, resolution.source, 'microsoft');
        const ghCmd = formatDevtunnelLoginCommand(resolution.binPath, resolution.source, 'github');
        console.error('  DevTunnel sign-in was not completed.');
        console.error(`  Run "${msCmd}" (Microsoft) or "${ghCmd}" (GitHub), then retry.`);
        return false;
      }
      console.log('  Signed in to DevTunnel successfully.');
    } else {
      const msCmd = formatDevtunnelLoginCommand(resolution.binPath, resolution.source, 'microsoft');
      const ghCmd = formatDevtunnelLoginCommand(resolution.binPath, resolution.source, 'github');
      console.error('  DevTunnel sign-in required (one-time setup):');
      console.error(`    Microsoft: ${msCmd}`);
      console.error(`    GitHub:    ${ghCmd}`);
      return false;
    }
  }

  return true;
}
