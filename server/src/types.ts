export interface HerdrWorkspace {
  workspace_id?: string;
  id?: string;
  label?: string;
  name?: string;
  cwd?: string;
  tab_ids?: string[];
  focused_tab_id?: string | null;
  [key: string]: unknown;
}

export interface HerdrTab {
  tab_id?: string;
  id?: string;
  workspace_id?: string;
  label?: string;
  name?: string;
  pane_ids?: string[];
  focused_pane_id?: string | null;
  [key: string]: unknown;
}

export interface HerdrAgentSession {
  agent?: string;
  kind?: 'id' | 'path' | string;
  source?: string;
  value?: string;
  [key: string]: unknown;
}

export interface HerdrPane {
  backgroundTasks?: number;
  pane_id?: string;
  id?: string;
  workspace_id?: string;
  tab_id?: string;
  title?: string;
  label?: string;
  cwd?: string;
  command?: string;
  shell?: string;
  pid?: number;
  exited?: boolean;
  exit_code?: number | null;
  cols?: number;
  rows?: number;
  agent?: string;
  agent_status?: string;
  agent_session?: HerdrAgentSession | null;
  [key: string]: unknown;
}

export interface HerdrAgent {
  id?: string;
  pane_id: string;
  kind?: string;
  name?: string;
  agent_status?: string;
  status?: string;
  summary?: string;
  blocked_reason?: string;
  [key: string]: unknown;
}

export interface HerdrSnapshot {
  version?: string;
  protocol?: string | number;
  focused_workspace_id?: string | null;
  focused_tab_id?: string | null;
  focused_pane_id?: string | null;
  workspaces: HerdrWorkspace[];
  tabs: HerdrTab[];
  panes: HerdrPane[];
  layouts?: unknown;
  agents: HerdrAgent[];
  [key: string]: unknown;
}

export type PaneReadSource = 'visible' | 'recent' | 'recent_unwrapped' | 'detection';
export type PaneReadFormat = 'text' | 'ansi';

export interface PaneReadOptions {
  source?: PaneReadSource;
  format?: PaneReadFormat;
  strip_ansi?: boolean;
  lines?: number;
}

export interface PaneSplitOptions {
  direction?: 'right' | 'down';
  cwd?: string;
  focus?: boolean;
}

export interface TabCreateOptions {
  workspace_id?: string;
  cwd?: string;
  label?: string;
  focus?: boolean;
}

export interface WorkspaceCreateOptions {
  cwd?: string;
  label?: string;
  focus?: boolean;
}

export interface AgentStartOptions {
  pane_id: string;
  kind: string;
  name?: string;
  args?: string[];
}

export interface AgentManifestEntry {
  agent: string;
  source?: string;
  source_kind?: string;
  active_version?: string;
  [key: string]: unknown;
}

export interface AgentDescriptor {
  id: string;
  label: string;
  description: string;
  command: string;
  installed: boolean;
  runningCount: number;
  hasTranscriptAdapter: boolean;
  source: 'manifest' | 'builtin';
}

export interface CommandHintItem {
  trigger: '/' | '$';
  name: string;
  command: string;
  description: string;
  argsHint?: string;
  source: 'builtin' | 'skill' | 'custom';
  interactive?: boolean;
}

export interface HerdrEvent {
  type?: string;
  event?: string;
  data?: unknown;
  payload?: unknown;
  [key: string]: unknown;
}

export interface IHerdrClient {
  isConnected(): boolean;
  getVersionInfo(): { version: string | null; protocol: string | number | null };
  ping(): Promise<{ ok: boolean; version?: string; protocol?: string | number }>;
  getSnapshot(): Promise<HerdrSnapshot>;
  getCodexResumeId?(paneId: string): Promise<string | null>;
  readPane(paneId: string, opts?: PaneReadOptions): Promise<string>;
  sendKeys(paneId: string, keys: string[]): Promise<void>;
  sendText(paneId: string, text: string): Promise<void>;
  sendInput?(paneId: string, opts: { text?: string; keys?: string[] }): Promise<void>;
  promptAgent(paneId: string, text: string): Promise<void>;
  focusPane(paneId: string): Promise<void>;
  splitPane(paneId: string, opts?: PaneSplitOptions): Promise<{ paneId: string | null; raw?: unknown }>;
  closePane(paneId: string): Promise<void>;
  renameTab?(tabId: string, label: string): Promise<void>;
  renamePane?(paneId: string, label: string): Promise<void>;
  createTab(opts?: TabCreateOptions): Promise<{ tabId: string | null; paneId: string | null; raw?: unknown }>;
  createWorkspace(opts?: WorkspaceCreateOptions): Promise<{
    workspaceId: string | null;
    tabId: string | null;
    paneId: string | null;
    raw?: unknown;
  }>;
  startAgent(opts: AgentStartOptions): Promise<void>;
  listAgentManifests?(): Promise<AgentManifestEntry[]>;
  startEventStream(): void;
  stopEventStream(): void;
  on(event: 'event', listener: (ev: HerdrEvent) => void): this;
  on(event: 'connected', listener: () => void): this;
  on(event: 'disconnected', listener: (err?: Error) => void): this;
  off(event: 'event', listener: (ev: HerdrEvent) => void): this;
  off(event: 'connected', listener: () => void): this;
  off(event: 'disconnected', listener: (err?: Error) => void): this;
}

export interface MachineSummary {
  id: string; // 'local' or machine id/label
  label: string;
  target?: string;
  session?: string;
  isLocal: boolean;
  connected: boolean;
  connecting: boolean;
  error?: string | null;
}

export interface FolderEntry {
  path: string;
  name: string;
  active: boolean;
}

export interface TunnelStatus {
  running: boolean;
  url: string | null;
  qrDataUrl: string | null;
  authMode: 'private' | 'anonymous';
  localUrl: string;
  error: string | null;
  tunnelId?: string | null;
  persistent?: boolean;
  installing?: boolean;
  installMessage?: string | null;
  authRequired?: boolean;
  loginCommand?: string | null;
  loginCommandGithub?: string | null;
  cliSource?: 'env' | 'path' | 'managed' | null;
}
