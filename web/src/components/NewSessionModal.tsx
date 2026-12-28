import { useSwipeBack } from '../hooks/useSwipeBack';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Columns2,
  Folder,
  Loader2,
  Rows2,
  Search,
  Server,
  X,
} from 'lucide-react';
import { useDesktopControls } from '../hooks/useDesktopControls';
import { automaticWorkspaceId, folderKey } from '../../../server/src/session-workspace';
import { api } from '../api';
import type {
  AgentDescriptor,
  CreateSessionAgentKind,
  FolderEntry,
  PaneInfo,
  WorkspaceInfo,
} from '../types';
import { basenamePath, getAgentTheme } from '../utils/format';

interface NewSessionModalProps {
  open: boolean;
  machineId: string;
  machineLabel: string;
  activePane: PaneInfo | null;
  workspaces: WorkspaceInfo[];
  panes: PaneInfo[];
  defaultWorkspaceId?: string | null;
  onClose: () => void;
  onCreated: (paneId?: string, agentKind?: CreateSessionAgentKind) => void;
}

type PlacementMode = 'tab' | 'workspace' | 'split';

const FALLBACK_AGENTS: AgentDescriptor[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    description: 'Anthropic agent',
    command: 'claude',
    installed: true,
    runningCount: 0,
    hasTranscriptAdapter: true,
    source: 'builtin',
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    description: 'OpenAI agent',
    command: 'codex',
    installed: true,
    runningCount: 0,
    hasTranscriptAdapter: true,
    source: 'builtin',
  },
  {
    id: 'copilot',
    label: 'Copilot CLI',
    description: 'GitHub agent',
    command: 'copilot',
    installed: true,
    runningCount: 0,
    hasTranscriptAdapter: true,
    source: 'builtin',
  },
];

const DEFAULT_AGENT = 'codex';
const DEFAULT_ARGS = new Map([
  ['codex', import.meta.env.VITE_CODEX_ARGS ?? ''],
  ['claude', import.meta.env.VITE_CLAUDE_ARGS ?? ''],
]);
const CORE_AGENT_IDS = [DEFAULT_AGENT, 'claude', 'copilot'] as const;
const MAX_PRIMARY_AI_AGENTS = 5;
const MIN_PRIMARY_AI_AGENTS = 3;

function partitionAgents(allAgents: AgentDescriptor[]): {
  primaryAgents: AgentDescriptor[];
  extraAgents: AgentDescriptor[];
} {
  const aiAgents = allAgents.filter((a) => a.id.trim().toLowerCase() !== 'shell');
  const primary: AgentDescriptor[] = [];
  const seen = new Set<string>();

  const add = (agent: AgentDescriptor | undefined) => {
    if (!agent) return;
    const key = agent.id.toLowerCase();
    if (seen.has(key) || primary.length >= MAX_PRIMARY_AI_AGENTS) return;
    seen.add(key);
    primary.push(agent);
  };

  const corePresent = CORE_AGENT_IDS.map((id) =>
    aiAgents.find((a) => a.id.toLowerCase() === id)
  ).filter((a): a is AgentDescriptor => Boolean(a));

  const installedOrActive = aiAgents.filter((a) => a.installed || a.runningCount > 0);
  const installedCore = corePresent.filter((a) => a.installed || a.runningCount > 0);
  const otherInstalled = installedOrActive.filter(
    (a) => !CORE_AGENT_IDS.includes(a.id.toLowerCase() as (typeof CORE_AGENT_IDS)[number])
  );

  for (const agent of installedCore) add(agent);
  for (const agent of otherInstalled) {
    const remainingCoreCount = corePresent.filter((c) => !seen.has(c.id.toLowerCase())).length;
    if (primary.length + remainingCoreCount >= MAX_PRIMARY_AI_AGENTS) break;
    add(agent);
  }

  for (const agent of corePresent) add(agent);
  for (const agent of otherInstalled) add(agent);

  if (primary.length < MIN_PRIMARY_AI_AGENTS) {
    for (const agent of aiAgents) {
      if (primary.length >= MIN_PRIMARY_AI_AGENTS) break;
      add(agent);
    }
  }

  const extra = aiAgents.filter((a) => !seen.has(a.id.toLowerCase()));
  return { primaryAgents: primary, extraAgents: extra };
}

export function NewSessionModal({
  open,
  machineId,
  machineLabel,
  activePane,
  workspaces,
  panes,
  defaultWorkspaceId,
  onClose,
  onCreated,
}: NewSessionModalProps) {
  const [agentKind, setAgentKind] = useState<CreateSessionAgentKind>(DEFAULT_AGENT);
  const [useCustomAgent, setUseCustomAgent] = useState(false);
  const [customCommand, setCustomCommand] = useState('');
  const [moreAgentsOpen, setMoreAgentsOpen] = useState(false);
  const [agentFilter, setAgentFilter] = useState('');

  const desktopControls = useDesktopControls();
  const [placement, setMode] = useState<PlacementMode>('tab');
  const mode = !desktopControls && placement === 'split' ? 'tab' : placement;
  const [splitDirection, setSplitDirection] = useState<'right' | 'down'>('right');
  const [explicitWorkspaceId, setExplicitWorkspaceId] = useState('');
  const [cwd, setCwd] = useState('');
  const [label, setLabel] = useState('');
  const [argsByAgent, setArgsByAgent] = useState(DEFAULT_ARGS);

  const [agents, setAgents] = useState<AgentDescriptor[]>(FALLBACK_AGENTS);
  const [loadingAgents, setLoadingAgents] = useState(false);
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Initialize once per opening. Live snapshots must not reset the form.
  const latestRef = useRef({ panes, workspaces, defaultWorkspaceId });
  latestRef.current = { panes, workspaces, defaultWorkspaceId };

  useEffect(() => {
    if (!open) return;
    const {
      panes: currentPanes,
      workspaces: currentWorkspaces,
      defaultWorkspaceId: requestedId,
    } = latestRef.current;
    const initialId = requestedId || automaticWorkspaceId(currentWorkspaces, currentPanes);
    const initialCwd = currentPanes.find(p => p.workspace_id === initialId && p.cwd)?.cwd ?? '';

    setError(null);
    setMode(initialId ? 'tab' : 'workspace');
    setCwd(initialCwd);
    setLabel('');
    setArgsByAgent(DEFAULT_ARGS);
    setAgentKind(DEFAULT_AGENT);
    setMoreAgentsOpen(false);
    setAgentFilter('');
    setUseCustomAgent(false);
    setCustomCommand('');
    setExplicitWorkspaceId(requestedId ?? '');
    setFolders([]);

    let cancelled = false;
    setLoadingFolders(true);
    setLoadingAgents(true);

    api
      .getFolders(machineId)
      .then((res) => {
        if (cancelled) return;
        setFolders(Array.isArray(res?.folders) ? res.folders : []);
      })
      .catch(() => {
        if (!cancelled) setFolders([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingFolders(false);
      });

    api
      .getAgents(machineId)
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.agents) ? res.agents.filter((a) => a && a.id) : [];
        setAgents(list.length > 0 ? list : FALLBACK_AGENTS);
      })
      .catch(() => {
        if (!cancelled) setAgents(FALLBACK_AGENTS);
      })
      .finally(() => {
        if (!cancelled) setLoadingAgents(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, machineId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const { primaryAgents, extraAgents } = useMemo(() => partitionAgents(agents), [agents]);

  const filteredExtraAgents = useMemo(() => {
    const q = agentFilter.trim().toLowerCase();
    if (!q) return extraAgents;
    return extraAgents.filter(
      (a) =>
        a.id.toLowerCase().includes(q) ||
        a.label.toLowerCase().includes(q) ||
        a.command.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q)
    );
  }, [extraAgents, agentFilter]);

  const folderChips = useMemo(() => {
    const seen = new Set<string>();
    const list: FolderEntry[] = [];
    for (const f of folders) {
      const norm = folderKey(f.path);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      list.push(f);
    }
    if (activePane?.cwd && !seen.has(folderKey(activePane.cwd))) {
      list.unshift({
        path: activePane.cwd,
        name: basenamePath(activePane.cwd) || activePane.cwd,
        active: true,
      });
    }
    return list;
  }, [folders, activePane?.cwd]);

  const swipe = useSwipeBack(submitting ? undefined : onClose);
  if (!open) return null;

  const automaticId = automaticWorkspaceId(workspaces, panes, cwd);
  const automatic = workspaces.find(ws => ws.workspace_id === automaticId);
  const targetWorkspace = explicitWorkspaceId
    ? workspaces.find(ws => ws.workspace_id === explicitWorkspaceId)
    : automatic;
  const needsWorkspace = mode === 'tab' && !targetWorkspace;
  const placementLabel = mode === 'workspace' ? 'New workspace'
    : mode === 'split' ? (splitDirection === 'right' ? 'Split right' : 'Split down')
    : targetWorkspace ? `New tab in ${targetWorkspace.label || targetWorkspace.number}`
    : 'Choose a workspace';
  const trimmedCustom = customCommand.trim();
  const effectiveAgentKind = useCustomAgent ? trimmedCustom : agentKind;
  const argsKey = effectiveAgentKind.toLowerCase();
  const agentArgs = argsByAgent.get(argsKey) ?? '';
  const isShellSelected = !useCustomAgent && effectiveAgentKind === 'shell';

  const selectedDescriptor = !useCustomAgent
    ? agents.find((a) => a.id.toLowerCase() === effectiveAgentKind.toLowerCase())
    : undefined;
  const selectedTheme = getAgentTheme(effectiveAgentKind || 'shell');
  const selectedDisplayName = isShellSelected
    ? 'Shell'
    : useCustomAgent
      ? trimmedCustom
        ? selectedTheme.displayName
        : 'Custom CLI'
      : selectedDescriptor?.label || selectedTheme.displayName;

  const selectedExtraAgent = !useCustomAgent
    ? extraAgents.find((a) => a.id.toLowerCase() === agentKind.toLowerCase())
    : undefined;
  const hasDrawerSelection = Boolean(selectedExtraAgent || (useCustomAgent && trimmedCustom));

  const handleSelectAgent = (id: string) => {
    setUseCustomAgent(false);
    setAgentKind(id);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !effectiveAgentKind || needsWorkspace) return;
    setSubmitting(true);
    setError(null);

    try {
      const parsedArgs =
        effectiveAgentKind !== 'shell'
          ? agentArgs
              .trim()
              .split(/\s+/)
              .filter(Boolean)
          : [];

      const res = await api.createSession({
        machine: machineId,
        mode,
        workspaceId: mode === 'tab' ? targetWorkspace?.workspace_id : undefined,
        targetPaneId: mode === 'split' ? activePane?.pane_id : undefined,
        direction: mode === 'split' ? splitDirection : undefined,
        cwd: cwd.trim() || undefined,
        label: label.trim() || undefined,
        agentKind: effectiveAgentKind,
        args: parsedArgs.length > 0 ? parsedArgs : undefined,
      });

      if (!res.paneId || (!isShellSelected && res.agentStarted === false)) {
        throw new Error('Could not confirm agent startup. Check the terminal before retrying.');
      }
      onCreated(res.paneId, effectiveAgentKind);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create session');
    } finally {
      setSubmitting(false);
    }
  };

  const scrollFieldIntoView = (el: HTMLElement) => {
    window.setTimeout(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 140);
  };

  return (
    <div
      {...swipe}
      role="dialog"
      aria-modal="true"
      aria-label="New session"
      className="modal-viewport z-50 flex items-end justify-center bg-ink/25 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[94%] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-line bg-white shadow-lg sm:max-h-[88dvh] sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab handle */}
        <div className="flex shrink-0 justify-center pt-2.5 pb-1 sm:hidden">
          <div className="h-1 w-10 rounded-full bg-subtle" />
        </div>

        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-line px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-[16px] font-semibold tracking-tight text-ink">New Session</h2>
              {machineId !== 'local' && (
                <span className="inline-flex items-center gap-1 rounded-full border border-sky-400/30 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-800">
                  <Server className="h-3 w-3 text-sky-800" />
                  <span>Launching on {machineLabel}</span>
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sheet"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-muted transition-colors hover:bg-zinc-100 hover:text-ink"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        {/* Scrollable Sheet Body + Fixed Sticky Footer */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="min-h-0 divide-y divide-line overflow-y-auto px-5">
            <details className="session-setup" name="session-setup">
              <summary>
                <span className="shrink-0">Agent</span>
                {loadingAgents && <Loader2 className="h-3 w-3 animate-spin" />}
                <span className="ml-auto min-w-0 text-right font-medium text-ink truncate">{selectedDisplayName}</span>
                <ChevronDown />
              </summary>
              <div className="mb-2 grid grid-cols-2 gap-2">
                {primaryAgents.map((agent) => {
                  const theme = getAgentTheme(agent.id);
                  const selected =
                    !useCustomAgent && agentKind.toLowerCase() === agent.id.toLowerCase();
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => handleSelectAgent(agent.id)}
                      aria-pressed={selected}
                      className="agent-choice flex-col items-start"
                    >
                      <div className="flex w-full items-center justify-between gap-1.5">
                        <span className="truncate text-[13.5px] font-semibold">
                          {agent.label || theme.displayName}
                        </span>
                        {selected && <Check className="h-4 w-4 shrink-0" />}
                      </div>
                      <span className="max-w-full truncate text-xs text-muted">
                        {agent.runningCount > 0 ? `${agent.runningCount} active` : agent.installed ? 'Installed' : agent.command}
                      </span>
                    </button>
                  );
                })}

                {/* Dedicated Shell Card */}
                <button
                  type="button"
                  onClick={() => handleSelectAgent('shell')}
                  aria-pressed={isShellSelected}
                  className="agent-choice flex-col items-start"
                >
                  <div className="flex w-full items-center justify-between gap-1.5">
                    <span className="truncate text-[13.5px] font-semibold">Shell</span>
                    {isShellSelected && <Check className="h-4 w-4 shrink-0" />}
                  </div>
                  <span className="text-xs text-muted">Plain terminal</span>
                </button>
              </div>

              {/* Expandable More Agents + Custom CLI Drawer */}
              <div className="overflow-hidden rounded-xl border border-line bg-subtle">
                <button
                  type="button"
                  onClick={() => setMoreAgentsOpen((v) => !v)}
                  aria-expanded={moreAgentsOpen}
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-body transition-colors hover:bg-zinc-100 hover:text-ink"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <ChevronDown
                      className={`h-3.5 w-3.5 text-muted transition-transform ${
                        moreAgentsOpen ? 'rotate-180' : '-rotate-90'
                      }`}
                    />
                    <span>
                      {extraAgents.length > 0
                        ? `More agents (${extraAgents.length})`
                        : 'Custom CLI command'}
                    </span>
                  </span>
                  {hasDrawerSelection && (
                    <span
                      className={`inline-flex max-w-[160px] items-center gap-1.5 truncate rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${selectedTheme.badgeClass}`}
                    >
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${selectedTheme.dotClass}`} />
                      <span className="truncate">{selectedDisplayName}</span>
                    </span>
                  )}
                </button>

                {moreAgentsOpen && (
                  <div className="space-y-2.5 border-t border-line px-3 py-3">
                    {extraAgents.length > 6 && (
                      <div className="relative">
                        <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                        <input
                          type="text"
                          value={agentFilter}
                          onChange={(e) => setAgentFilter(e.target.value)}
                          onFocus={(e) => scrollFieldIntoView(e.currentTarget)}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          placeholder="Filter agents…"
                          className="h-10 w-full rounded-xl border border-line bg-white pr-8 pl-8 text-[16px] text-ink placeholder:text-muted focus:border-zinc-300 focus:outline-none sm:h-9 sm:text-[12.5px]"
                        />
                        {agentFilter && (
                          <button
                            type="button"
                            onClick={() => setAgentFilter('')}
                            aria-label="Clear filter"
                            className="absolute top-1/2 right-2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted hover:text-ink"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    )}

                    {extraAgents.length > 0 && (
                      <div className="max-h-52 overflow-y-auto pr-0.5">
                        {filteredExtraAgents.length === 0 ? (
                          <p className="py-3 text-center text-[11.5px] text-muted">
                            No matching agents
                          </p>
                        ) : (
                          <div className="grid grid-cols-2 gap-1.5">
                            {filteredExtraAgents.map((agent) => {
                              const theme = getAgentTheme(agent.id);
                              const selected =
                                !useCustomAgent &&
                                agentKind.toLowerCase() === agent.id.toLowerCase();
                              return (
                                <button
                                  key={agent.id}
                                  type="button"
                                  onClick={() => handleSelectAgent(agent.id)}
                                  title={agent.description || agent.command}
                                  aria-pressed={selected}
                                  className="agent-choice flex-row items-center justify-between"
                                >
                                  <span className="truncate text-sm">{agent.label || theme.displayName}</span>
                                  {selected && <Check className="h-4 w-4 shrink-0" />}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Custom CLI Command */}
                    <div
                      className={`space-y-1.5 ${
                        extraAgents.length > 0 ? 'border-t border-line pt-2.5' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-muted">
                          Custom CLI command
                        </span>
                        {useCustomAgent && trimmedCustom && (
                          <span className="text-[10.5px] font-semibold text-emerald-800">
                            Selected
                          </span>
                        )}
                      </div>
                      <input
                        type="text"
                        value={customCommand}
                        onChange={(e) => {
                          const val = e.target.value;
                          setCustomCommand(val);
                          setUseCustomAgent(val.trim().length > 0);
                        }}
                        onFocus={(e) => {
                          if (customCommand.trim().length > 0) {
                            setUseCustomAgent(true);
                          }
                          scrollFieldIntoView(e.currentTarget);
                        }}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        placeholder="e.g. aider or goose"
                        className={`h-10 w-full rounded-xl border bg-white px-3 font-mono text-[16px] text-ink placeholder:text-muted focus:outline-none sm:h-9 sm:text-[12.5px] ${
                          useCustomAgent && trimmedCustom
                            ? 'border-emerald-500/45 ring-1 ring-emerald-500/20'
                            : 'border-line focus:border-zinc-300'
                        }`}
                      />
                    </div>
                  </div>
                )}
              </div>
            </details>

            <details className="session-setup" name="session-setup">
              <summary>
                <span className="shrink-0">Folder</span>
                {loadingFolders && <Loader2 className="h-3 w-3 animate-spin" />}
                <span className="ml-auto min-w-0 truncate text-right font-medium text-ink" title={cwd}>
                  {basenamePath(cwd.trim()) || cwd.trim() || 'Default folder'}
                </span>
                <ChevronDown />
              </summary>
              {folderChips.length > 0 && (
                <div className="no-scrollbar mb-2 -mx-1 flex items-center gap-1.5 overflow-x-auto px-1 py-0.5">
                  {folderChips.map((folder) => {
                    const isSelected = folderKey(cwd) === folderKey(folder.path);
                    return (
                      <button
                        key={folder.path}
                        type="button"
                        onClick={() => setCwd(folder.path)}
                        title={folder.path}
                        className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-all active:scale-95 ${
                          isSelected
                            ? 'border-accent bg-accent text-white shadow-sm'
                            : folder.active
                              ? 'border-line bg-white text-body hover:border-zinc-300'
                              : 'border-line bg-subtle text-body hover:border-zinc-300'
                        }`}
                      >
                        {folder.active && !isSelected ? (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                        ) : (
                          <Folder className="h-3 w-3 shrink-0 opacity-70" />
                        )}
                        <span className="max-w-[160px] truncate">{folder.name}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <input
                type="text"
                aria-label="Folder path"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                onFocus={(e) => scrollFieldIntoView(e.currentTarget)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder={
                  machineId !== 'local'
                    ? 'Custom folder path (e.g. /home/ubuntu/repo)'
                    : 'Custom folder path (e.g. Q:\\src\\my-repo)'
                }
                className="h-11 w-full rounded-xl border border-line bg-subtle px-3.5 font-mono text-[16px] text-ink placeholder:text-muted focus:border-zinc-300 focus:outline-none sm:h-10 sm:text-[13px]"
              />
            </details>

            <details className="session-setup" name="session-setup">
              <summary>
                <span className="shrink-0">More options</span>
                <span className="ml-auto min-w-0 text-right font-medium text-ink truncate">{placementLabel}</span>
                <ChevronDown />
              </summary>
              <div className="space-y-2.5">
                <div className="grid auto-cols-fr grid-flow-col gap-1 rounded-xl border border-line bg-subtle p-1">
                  {(
                    [
                      { id: 'tab', label: 'New Tab', disabled: !workspaces.length },
                      { id: 'workspace', label: 'New Workspace' },
                      { id: 'split', label: 'Split', disabled: !activePane },
                    ] as const
                  ).filter((item) => desktopControls || item.id !== 'split').map((item) => {
                    const active = mode === item.id;
                    const isDisabled = 'disabled' in item && item.disabled;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        disabled={isDisabled}
                        onClick={() => setMode(item.id)}
                        className={`h-9 rounded-lg px-2 text-xs font-medium transition-colors disabled:opacity-35 ${
                          active
                            ? 'bg-accent text-white shadow-sm'
                            : 'text-muted hover:text-ink'
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>

                {mode === 'split' && (
                  <div className="mb-2 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setSplitDirection('right')}
                      className={`flex h-10 items-center justify-center gap-1.5 rounded-xl border text-xs font-medium transition-all ${
                        splitDirection === 'right'
                          ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-800'
                          : 'border-line bg-subtle text-muted hover:border-zinc-300'
                      }`}
                    >
                      <Columns2 className="h-3.5 w-3.5" />
                      <span>Split Right</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSplitDirection('down')}
                      className={`flex h-10 items-center justify-center gap-1.5 rounded-xl border text-xs font-medium transition-all ${
                        splitDirection === 'down'
                          ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-800'
                          : 'border-line bg-subtle text-muted hover:border-zinc-300'
                      }`}
                    >
                      <Rows2 className="h-3.5 w-3.5" />
                      <span>Split Down</span>
                    </button>
                  </div>
                )}

                {mode === 'tab' && (workspaces.length > 1 || needsWorkspace || !automatic) && (
                  <select
                    value={explicitWorkspaceId}
                    onChange={(e) => setExplicitWorkspaceId(e.target.value)}
                    aria-label="Target workspace"
                    className="h-11 w-full rounded-xl border border-line bg-subtle px-3 text-[16px] text-ink focus:border-zinc-300 focus:outline-none sm:h-10 sm:text-[13px]"
                  >
                    <option value="" disabled={!automatic}>
                      {automatic ? `Automatic: ${automatic.label || automatic.number}` : 'Choose a workspace'}
                    </option>
                    {explicitWorkspaceId && !targetWorkspace && (
                      <option value={explicitWorkspaceId} disabled>Workspace unavailable</option>
                    )}
                    {workspaces.map((ws) => (
                      <option key={ws.workspace_id} value={ws.workspace_id}>
                        {ws.label || `Workspace ${ws.number}`}
                      </option>
                    ))}
                  </select>
                )}

                {/* Optional Name & Advanced CLI Args */}
                <div className="space-y-2 pt-0.5">
                  <input
                    type="text"
                    aria-label="Session name"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    onFocus={(e) => scrollFieldIntoView(e.currentTarget)}
                    placeholder="Session name (optional)"
                    className="h-11 w-full rounded-xl border border-line bg-subtle px-3.5 text-[16px] text-ink placeholder:text-muted focus:border-zinc-300 focus:outline-none sm:h-10 sm:text-[13px]"
                  />

                  {!isShellSelected && (
                    <input
                      type="text"
                      value={agentArgs}
                      onChange={(e) => setArgsByAgent(new Map(argsByAgent).set(argsKey, e.target.value))}
                      onFocus={(e) => scrollFieldIntoView(e.currentTarget)}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-label="CLI arguments"
                      placeholder="CLI arguments (optional)"
                      className="h-11 w-full rounded-xl border border-line bg-subtle px-3.5 font-mono text-[16px] text-ink placeholder:text-muted focus:border-zinc-300 focus:outline-none sm:h-10 sm:text-[13px]"
                    />
                  )}
                </div>
              </div>
            </details>

            {error && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-800">
                {error}
              </div>
            )}
          </div>

          {/* Sticky Footer with Primary Launch CTA */}
          <div className="shrink-0 border-t border-line bg-white px-5 py-3 pb-[max(0.9rem,env(safe-area-inset-bottom))]">
            <button
              type="submit"
              disabled={submitting || !effectiveAgentKind || needsWorkspace}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-accent text-[15px] font-semibold text-white shadow-sm transition-all hover:bg-emerald-900 active:scale-[0.99] disabled:opacity-50"
            >
              {submitting && <Loader2 className="h-4.5 w-4.5 animate-spin" />}
              <span className="truncate">
                {submitting ? 'Launching…' : `Launch ${selectedDisplayName}`}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
