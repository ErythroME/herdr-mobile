export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

export type ViewMode = 'clean' | 'terminal' | 'tui';

export type SessionFilter = 'all' | 'active' | 'blocked' | 'done' | 'archived';

export interface WorkspaceInfo {
  workspace_id: string;
  number: number;
  label: string;
  focused: boolean;
  pane_count: number;
  tab_count: number;
  active_tab_id?: string;
  agent_status?: AgentStatus;
}

export interface TabInfo {
  tab_id: string;
  workspace_id: string;
  number: number;
  label: string;
  focused: boolean;
  pane_count: number;
  agent_status?: AgentStatus;
}

export interface CodexGoal {
  id: string;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usage_limited' | 'budget_limited' | 'complete';
  seconds: number;
  tokens: number;
  budget: number | null;
}

export interface PaneInfo {
  backgroundTasks?: number;
  goal?: CodexGoal;
  pane_id: string;
  terminal_id?: string;
  workspace_id: string;
  tab_id: string;
  focused: boolean;
  cwd?: string;
  agent?: string;
  display_agent?: string;
  agent_session?: {
    agent?: string;
    [key: string]: unknown;
  };
  terminal_title?: string;
  terminal_title_stripped?: string;
  agent_status?: AgentStatus;
  revision?: number;
}

export interface AgentInfo {
  launch_pending?: boolean;
  pane_id?: string;
  terminal_id?: string;
  kind?: string;
  name?: string;
  status?: AgentStatus;
  state_change_seq?: number;
  completion_seq?: number;
  [key: string]: unknown;
}

export interface HerdrSnapshot {
  version: string;
  protocol: number | string;
  focused_workspace_id?: string;
  focused_tab_id?: string;
  focused_pane_id?: string;
  workspaces: WorkspaceInfo[];
  tabs: TabInfo[];
  panes: PaneInfo[];
  agents: AgentInfo[];
}

export interface HealthResponse {
  ok: boolean;
  teachingForms?: boolean;
  herdrConnected: boolean;
  version?: string;
  protocol?: number | string;
  ptyAvailable: boolean;
  authRequired: boolean;
}

export interface MachineSummary {
  id: string; // 'local' or remote machine id
  label: string; // 'Local', 'gpu', etc.
  target?: string;
  session?: string;
  isLocal: boolean;
  connected: boolean;
  connecting: boolean;
  error?: string | null;
}

export interface MachinesResponse {
  machines: MachineSummary[];
}

export interface SnapshotResponse {
  snapshot: HerdrSnapshot | null;
  previews: Record<string, string>;
  paneActivity?: Record<string, number>;
  machineId?: string;
  archivedPaneIds?: string[];
  autoRestoredPaneIds?: string[];
}

export interface TunnelStatus {
  running: boolean;
  url: string | null;
  qrDataUrl: string | null;
  authMode: 'private' | 'anonymous' | string;
  localUrl: string;
  error?: string | null;
  tunnelId?: string | null;
  persistent?: boolean;
  installing?: boolean;
  installMessage?: string | null;
  authRequired?: boolean;
  loginCommand?: string | null;
  loginCommandGithub?: string | null;
  cliSource?: 'env' | 'path' | 'managed' | null;
}

export interface PushPreferences {
  enabled: boolean;
  notifyBlocked: boolean;
  notifyDone: boolean;
}

export interface PushConfigResponse {
  supported: boolean;
  publicKey: string;
  subscriptionCount: number;
}

export interface PushSubscriptionPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface InlineImage {
  id: string;
  dataUrl: string;
  name?: string;
}

export interface CheckedImage {
  raw: string;
  resolved: string;
  url: string;
  name: string;
  size: number;
  mtimeMs: number;
}

export interface CheckImagesResponse {
  existing: CheckedImage[];
}

export interface UploadImageResponse {
  ok: true;
  path: string;
  name: string;
  size: number;
  url: string;
}

export interface DetectedImage {
  id: string;
  src: string;
  name: string;
  subtitle?: string;
  kind: 'local' | 'remote' | 'inline';
  raw?: string;
  rawMatches?: string[];
  resolvedPath?: string;
  size?: number;
  mtimeMs?: number;
}

export interface ChatToolCall {
  id: string;
  name: string;
  summary: string;
  input?: string;
  output?: string;
  status: 'running' | 'done' | 'error';
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  thinking?: string;
  tools?: ChatToolCall[];
  /** Model that wrote this reply, as the agent records it. */
  model?: string;
  /** Reasoning effort / thinking level this reply used, when recorded. */
  effort?: string;
  timestamp?: string;
  isError?: boolean;
}

/** The model and reasoning effort the agent is set to use now (absent = unknown). */
export interface ChatSettings {
  model?: string;
  effort?: string;
}

export interface ChatTranscript {
  activity?: {
    label: string;
    state: 'running' | 'waiting' | 'done' | 'error';
    startedAt: number;
    updatedAt: number;
  };
  turn?: { id: string; state: 'running' | 'complete' | 'aborted'; goal: boolean };
  sideChat?: boolean;
  source: string;
  sessionId: string;
  messages: ChatMessage[];
  lastPreview: string;
  updatedAt: number;
  settings?: ChatSettings;
}

export interface FolderEntry {
  path: string;
  name: string;
  active: boolean;
}

export interface FoldersResponse {
  folders: FolderEntry[];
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

export interface AgentsResponse {
  machineId: string;
  agents: AgentDescriptor[];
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

export interface CommandsResponse {
  machineId: string;
  agent: string;
  commands: CommandHintItem[];
}

export type CreateSessionAgentKind = string;

export interface CreateSessionRequest {
  machine?: string;
  mode: 'tab' | 'workspace' | 'split';
  workspaceId?: string;
  targetPaneId?: string;
  direction?: 'right' | 'down';
  cwd?: string;
  label?: string;
  agentKind?: CreateSessionAgentKind;
  args?: string[];
}

export interface CreateSessionResponse {
  ok: true;
  workspaceId?: string;
  tabId?: string;
  paneId?: string;
  agentStarted?: boolean;
}

export interface PaneOutput {
  machineId?: string;
  paneId: string;
  ansi: string;
  clean: string;
  revision: number;
  ts: number;
  inlineImages?: InlineImage[];
  chat?: ChatTranscript | null;
}

export type HerdrServerMessage =
  | { type: 'agent_notice'; machineId: string; paneId: string; title: string; status: 'blocked' | 'done' }
  | {
      type: 'machines';
      machines: MachineSummary[];
    }
  | {
      type: 'snapshot';
      machineId?: string;
      snapshot: HerdrSnapshot | null;
      previews: Record<string, string>;
      paneActivity?: Record<string, number>;
      connected: boolean;
      archivedPaneIds?: string[];
      autoRestoredPaneIds?: string[];
    }
  | {
      type: 'archived_changed';
      machineId?: string;
      archivedPaneIds: string[];
      autoRestoredPaneIds?: string[];
      /** Echo of the client-supplied archive request ID that caused this change, if any. */
      opId?: string;
      /** Pane the echoed `opId` targeted (present together with `opId`). */
      paneId?: string;
    }
  | {
      type: 'pane_output';
      machineId?: string;
      paneId: string;
      ansi?: string;
      clean?: string;
      ansiUnchanged?: boolean;
      cleanUnchanged?: boolean;
      chatUnchanged?: boolean;
      chatDelta?: Omit<ChatTranscript, 'messages'> & { baseRevision: number; messages: (ChatMessage | number)[] };
      revision: number;
      ts: number;
      inlineImages?: InlineImage[];
      chat?: ChatTranscript | null;
    }
  | {
      type: 'status';
      machineId?: string;
      herdrConnected: boolean;
      connecting?: boolean;
      tunnelUrl: string | null;
      uiBuildId?: string;
      error?: string;
    }
  | {
      type: 'error';
      machineId?: string;
      message: string;
    };

export type HerdrClientMessage =
  | { type: 'select_machine'; machineId: string }
  | { type: 'subscribe_pane'; machineId?: string; paneId: string | null; lines?: number; chatDelta?: boolean }
  | { type: 'refresh_snapshot'; machineId?: string }
  | { type: 'client_presence'; visible: boolean; pushEndpoint?: string | null }
  | { type: 'pane_keys'; machineId?: string; paneId: string; keys: string[] }
  | { type: 'pane_text'; machineId?: string; paneId: string; text: string }
  | {
      type: 'pane_prompt';
      machineId?: string;
      paneId: string;
      text: string;
      useAgentPrompt?: boolean;
    };

export type PtyServerMessage =
  | { type: 'output'; data: string }
  | { type: 'ready'; pid: number; command: string }
  | { type: 'exit'; exitCode: number; reason?: string }
  | { type: 'error'; message: string };

export type PtyClientMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'scroll'; direction: 'up' | 'down'; lines: number }
  | { type: 'keepalive' };
