import { useSwipeBack } from '../hooks/useSwipeBack';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Bell,
  CalendarCheck,
  Check,
  ChevronDown,
  Clock,
  Flag,
  Folder,
  Globe,
  Laptop,
  Layers,
  Loader2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import type {
  AgentInfo,
  AgentStatus,
  HerdrSnapshot,
  MachineSummary,
  PaneInfo,
  SessionFilter,
  TabInfo,
  WorkspaceInfo,
} from '../types';
import type { SocketState } from '../hooks/useHerdrSocket';
import {
  basenamePath,
  formatRelativeTime,
  getAgentMeta,
  getPaneDisplayInfo,
  getPaneTitle,
  getStatusMeta,
  paneMatchesQuery,
} from '../utils/format';
import { useDesktopControls } from '../hooks/useDesktopControls';
import { CopilotUsage } from './CopilotUsage';
import { WorkMap } from './WorkMap';
import { SessionActionSheet } from './SessionActionSheet';

// Herdr Radar's text symbols work without a terminal icon font.
const agentMarks: Record<string, string> = {
  codex: 'Λ', claude: '§', copilot: '⊙', gemini: '✦', opencode: '◇', pi: 'π',
  cursor: '◆', cline: '∇', deepseek: '≋', qwen: 'Ϙ', kiro: 'Ω',
};

// Match Herdr Radar's idle tiers. No timestamp means normal idle, not stale.
function titleActivity(status: AgentStatus, lastUsedTs: number) {
  if (status !== 'idle' || !lastUsedTs) return status;
  const ageMinutes = (Date.now() - lastUsedTs) / 60_000;
  if (ageMinutes <= 15) return 'fresh';
  if (ageMinutes >= 120) return 'stale';
  return 'idle';
}

interface SessionListProps {
  snapshot: HerdrSnapshot | null;
  previews: Record<string, string>;
  paneActivity?: Record<string, number>;
  selectedPaneId: string | null;
  archivedPaneIds: string[];
  socketState: SocketState;
  herdrConnected: boolean;
  machines: MachineSummary[];
  activeMachineId: string;
  machineConnecting: boolean;
  machineError: string | null;
  tunnelActive: boolean;
  notificationsEnabled: boolean;
  onSelectMachine: (machineId: string) => void;
  onSelectPane: (paneId: string) => void;
  onArchivePane: (pane: PaneInfo, archived: boolean) => Promise<void>;
  onRenamePane: (pane: PaneInfo, label: string) => Promise<void>;
  onFocusPaneDesktop: (pane: PaneInfo) => Promise<void>;
  onClosePane: (pane: PaneInfo) => Promise<void>;
  onOpenTunnel: () => void;
  onOpenNewModal: (workspaceId?: string) => void;
  onOpenNotifications: () => void;
  onOpenRawTui?: (paneId?: string) => void;
  /** A finger has rested on a session's card: start fetching its transcript before the tap lands. */
  onPrefetchPane?: (paneId: string) => void;
}

const LONG_PRESS_MS = 480;
const LONG_PRESS_MOVE_PX = 10;
/** A scroll leaves the touch slop (or is cancelled) sooner than this, so it fetches nothing. */
const PREFETCH_PRESS_MS = 40;
const GROUP_BY_WORKSPACE_STORAGE_KEY = 'herdr_group_by_workspace';
const COLLAPSED_KEY = 'herdr_collapsed_workspaces';

export function SessionList({
  snapshot,
  previews,
  paneActivity,
  selectedPaneId,
  archivedPaneIds,
  socketState,
  herdrConnected,
  machines,
  activeMachineId,
  machineConnecting,
  machineError,
  tunnelActive,
  notificationsEnabled,
  onSelectMachine,
  onSelectPane,
  onArchivePane,
  onRenamePane,
  onFocusPaneDesktop,
  onClosePane,
  onOpenTunnel,
  onOpenNewModal,
  onOpenNotifications,
  onOpenRawTui,
  onPrefetchPane,
}: SessionListProps) {
  const desktopControls = useDesktopControls();
  const [filter, setFilter] = useState<SessionFilter>('all');
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('all');
  const [groupByWorkspace, setGroupByWorkspace] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(GROUP_BY_WORKSPACE_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]'));
    } catch {
      return new Set();
    }
  });
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [actionPaneId, setActionPaneId] = useState<string | null>(null);
  const [, setTimeTick] = useState(0);

  useEffect(() => {
    try {
      window.localStorage.setItem(GROUP_BY_WORKSPACE_STORAGE_KEY, groupByWorkspace ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
  }, [groupByWorkspace]);

  useEffect(() => {
    const id = window.setInterval(() => setTimeTick((t) => t + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef(false);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }, []);

  useEffect(() => clearLongPress, [clearLongPress]);

  const prefetchTimerRef = useRef<number | null>(null);
  const prefetchStartRef = useRef<{ x: number; y: number } | null>(null);

  const cancelPrefetch = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
    prefetchStartRef.current = null;
  }, []);

  useEffect(() => cancelPrefetch, [cancelPrefetch]);

  const handleCardPointerDown = useCallback(
    (paneId: string, e: React.PointerEvent) => {
      if (!onPrefetchPane || e.button > 0) return;
      cancelPrefetch();
      prefetchStartRef.current = { x: e.clientX, y: e.clientY };
      prefetchTimerRef.current = window.setTimeout(() => {
        prefetchTimerRef.current = null;
        prefetchStartRef.current = null;
        onPrefetchPane(paneId);
      }, PREFETCH_PRESS_MS);
    },
    [onPrefetchPane, cancelPrefetch]
  );

  const handleCardPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const start = prefetchStartRef.current;
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > LONG_PRESS_MOVE_PX) {
        cancelPrefetch();
      }
    },
    [cancelPrefetch]
  );

  // A desktop selection must not silently limit the mobile feed.
  useEffect(() => {
    if (!desktopControls) {
      setFilter('all');
      setSelectedWorkspaceId('all');
    }
  }, [desktopControls]);

  // Reset workspace/action state cleanly on machine switch
  useEffect(() => {
    setSelectedWorkspaceId('all');
    setActionPaneId(null);
    setUsageOpen(false);
    setFilter((cur) => (cur === 'archived' ? 'all' : cur));
  }, [activeMachineId]);

  const activeMachine = useMemo(
    () => machines.find((m) => m.id === activeMachineId) ?? null,
    [machines, activeMachineId]
  );
  const activeMachineLabel =
    activeMachine?.label ?? (activeMachineId === 'local' ? 'Local' : activeMachineId);
  const isRemoteMachine = activeMachine ? !activeMachine.isLocal : activeMachineId !== 'local';

  const panes = snapshot?.panes ?? [];
  const workspaces = snapshot?.workspaces ?? [];

  // Smoothly reset selectedWorkspaceId if that workspace disappears
  useEffect(() => {
    if (selectedWorkspaceId === 'all') return;
    if (!workspaces.some((ws) => ws.workspace_id === selectedWorkspaceId)) {
      setSelectedWorkspaceId('all');
    }
  }, [workspaces, selectedWorkspaceId]);

  const archivedSet = useMemo(() => new Set(archivedPaneIds), [archivedPaneIds]);

  const tabsById = useMemo(() => {
    const map = new Map<string, TabInfo>();
    for (const tab of snapshot?.tabs ?? []) {
      map.set(tab.tab_id, tab);
    }
    return map;
  }, [snapshot]);

  const workspacesById = useMemo(() => {
    const map = new Map<string, WorkspaceInfo>();
    for (const ws of workspaces) {
      map.set(ws.workspace_id, ws);
    }
    return map;
  }, [workspaces]);

  const agentByPaneId = useMemo(() => {
    const map = new Map<string, AgentInfo>();
    for (const agent of snapshot?.agents ?? []) {
      if (agent.pane_id) {
        map.set(agent.pane_id, agent);
      }
    }
    return map;
  }, [snapshot]);

  const paneOrderIndex = useMemo(() => {
    const map = new Map<string, number>();
    panes.forEach((p, idx) => {
      map.set(p.pane_id, idx);
    });
    return map;
  }, [panes]);

  const comparePanesByRecent = useCallback(
    (a: PaneInfo, b: PaneInfo): number => {
      const tsA = paneActivity?.[a.pane_id] ?? 0;
      const tsB = paneActivity?.[b.pane_id] ?? 0;
      if (tsA !== tsB) return tsB - tsA;

      const seqA = agentByPaneId.get(a.pane_id)?.state_change_seq ?? 0;
      const seqB = agentByPaneId.get(b.pane_id)?.state_change_seq ?? 0;
      if (seqA !== seqB) return seqB - seqA;

      if (a.focused !== b.focused) return a.focused ? -1 : 1;

      return (paneOrderIndex.get(a.pane_id) ?? 0) - (paneOrderIndex.get(b.pane_id) ?? 0);
    },
    [paneActivity, agentByPaneId, paneOrderIndex]
  );

  // Live non-archived counts and status dots per workspace
  const workspaceStats = useMemo(() => {
    const map = new Map<string, { count: number; hasBlocked: boolean; hasWorking: boolean }>();
    let totalNonArchived = 0;
    let anyBlocked = false;
    let anyWorking = false;

    for (const p of panes) {
      if (archivedSet.has(p.pane_id)) continue;
      totalNonArchived++;
      const isBlocked = p.agent_status === 'blocked';
      const isWorking = getStatusMeta(p).status === 'working';
      if (isBlocked) anyBlocked = true;
      if (isWorking) anyWorking = true;

      const cur = map.get(p.workspace_id) ?? { count: 0, hasBlocked: false, hasWorking: false };
      cur.count += 1;
      if (isBlocked) cur.hasBlocked = true;
      if (isWorking) cur.hasWorking = true;
      map.set(p.workspace_id, cur);
    }

    return { map, totalNonArchived, anyBlocked, anyWorking };
  }, [panes, archivedSet]);

  // Urgent banner excludes archived panes
  const blockedPanes = useMemo(
    () =>
      panes
        .filter((p) => !archivedSet.has(p.pane_id) && p.agent_status === 'blocked')
        .sort(comparePanesByRecent),
    [panes, archivedSet, comparePanesByRecent]
  );

  // Scope status counts & feed to selected workspace
  const workspaceScopedPanes = useMemo(() => {
    if (selectedWorkspaceId === 'all') return panes;
    return panes.filter((p) => p.workspace_id === selectedWorkspaceId);
  }, [panes, selectedWorkspaceId]);

  const counts = useMemo(() => {
    let all = 0;
    let active = 0;
    let blocked = 0;
    let done = 0;
    let archived = 0;
    for (const p of workspaceScopedPanes) {
      if (archivedSet.has(p.pane_id)) {
        archived++;
        continue;
      }
      all++;
      const { status } = getStatusMeta(p);
      if (status === 'working' || status === 'blocked') active++;
      if (p.agent_status === 'blocked') blocked++;
      if (status === 'done') done++;
    }
    return { all, active, blocked, done, archived };
  }, [workspaceScopedPanes, archivedSet]);

  const filteredPanes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return workspaceScopedPanes.filter((pane) => {
      const isArchived = archivedSet.has(pane.pane_id);
      if (filter === 'archived') {
        if (!isArchived) return false;
      } else {
        if (isArchived) return false;
        const { status } = getStatusMeta(pane);
        if (filter === 'active' && status !== 'working' && status !== 'blocked') {
          return false;
        }
        if (filter === 'blocked' && pane.agent_status !== 'blocked') {
          return false;
        }
        if (filter === 'done' && status !== 'done') {
          return false;
        }
      }

      return paneMatchesQuery(
        pane,
        q,
        tabsById.get(pane.tab_id),
        workspacesById.get(pane.workspace_id)?.label,
        previews[pane.pane_id]
      );
    });
  }, [workspaceScopedPanes, archivedSet, filter, query, tabsById, workspacesById, previews]);

  const sortedFilteredPanes = useMemo(
    () => [...filteredPanes].sort(comparePanesByRecent),
    [filteredPanes, comparePanesByRecent]
  );

  const groupedWorkspaces = useMemo(() => {
    const byWs = new Map<string, PaneInfo[]>();
    for (const pane of sortedFilteredPanes) {
      const list = byWs.get(pane.workspace_id) ?? [];
      list.push(pane);
      byWs.set(pane.workspace_id, list);
    }

    const buildSection = (
      id: string,
      label: string,
      wsPanes: PaneInfo[],
      order: number,
      number?: number
    ) => {
      let blocked = 0;
      let working = 0;
      let maxTs = 0;
      let maxSeq = 0;
      for (const p of wsPanes) {
        const ts = paneActivity?.[p.pane_id] ?? 0;
        if (ts > maxTs) maxTs = ts;
        const seq = agentByPaneId.get(p.pane_id)?.state_change_seq ?? 0;
        if (seq > maxSeq) maxSeq = seq;
        if (archivedSet.has(p.pane_id)) continue;
        if (p.agent_status === 'blocked') blocked++;
        if (getStatusMeta(p).status === 'working') working++;
      }
      return { id, label, number, panes: wsPanes, blocked, working, maxTs, maxSeq, order };
    };

    const sections: ReturnType<typeof buildSection>[] = [];

    let orderIdx = 0;
    for (const ws of workspaces) {
      const wsPanes = byWs.get(ws.workspace_id);
      if (wsPanes && wsPanes.length > 0) {
        sections.push(
          buildSection(
            ws.workspace_id,
            ws.label || `Workspace ${ws.number}`,
            wsPanes,
            orderIdx++,
            ws.number
          )
        );
        byWs.delete(ws.workspace_id);
      }
    }
    for (const [wsId, wsPanes] of byWs.entries()) {
      sections.push(buildSection(wsId, 'Workspace', wsPanes, orderIdx++));
    }

    if (!desktopControls) return sections;
    sections.sort((a, b) => {
      if (a.maxTs !== b.maxTs) return b.maxTs - a.maxTs;
      if (a.maxSeq !== b.maxSeq) return b.maxSeq - a.maxSeq;
      return a.order - b.order;
    });

    return sections;
  }, [sortedFilteredPanes, workspaces, archivedSet, paneActivity, agentByPaneId, desktopControls]);

  const actionPane = useMemo(() => {
    if (!actionPaneId) return null;
    return panes.find((p) => p.pane_id === actionPaneId) ?? null;
  }, [actionPaneId, panes]);

  const actionTab = actionPane ? tabsById.get(actionPane.tab_id) : undefined;
  const actionWorkspace = actionPane ? workspacesById.get(actionPane.workspace_id) : undefined;
  const actionWorkspaceLabel = actionWorkspace
    ? actionWorkspace.label || `Workspace ${actionWorkspace.number}`
    : undefined;

  const toggleWorkspaceCollapsed = (key: string) => {
    const next = new Set(collapsedWorkspaces);
    if (!next.delete(key)) next.add(key);
    setCollapsedWorkspaces(next);
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
    } catch {
      // Keep the in-memory preference when storage is unavailable.
    }
  };

  const handleToggleSearch = useCallback(() => {
    if (searchOpen || query) {
      setSearchOpen(false);
      setQuery('');
    } else {
      setSearchOpen(true);
    }
  }, [searchOpen, query]);

  const handleLongPressStart = useCallback(
    (paneId: string | null, e: React.TouchEvent) => {
      const touch = e.touches[0];
      if (!touch) return;
      clearLongPress();
      longPressTriggeredRef.current = false;
      longPressStartRef.current = { x: touch.clientX, y: touch.clientY };
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        longPressStartRef.current = null;
        longPressTriggeredRef.current = true;
        try {
          navigator.vibrate?.(15);
        } catch {
          // Vibration API unsupported
        }
        if (paneId === null) setUsageOpen(true);
        else setActionPaneId(paneId);
      }, LONG_PRESS_MS);
    },
    [clearLongPress]
  );

  const handleCardTouchMove = useCallback(
    (e: React.TouchEvent) => {
      const start = longPressStartRef.current;
      const touch = e.touches[0];
      if (!start || !touch) return;
      const dist = Math.hypot(touch.clientX - start.x, touch.clientY - start.y);
      if (dist > LONG_PRESS_MOVE_PX) {
        clearLongPress();
      }
    },
    [clearLongPress]
  );

  const handleLongPressEnd = (e: React.TouchEvent) => {
    // The sheet now sits under the finger. Don't turn the release into a tap on it.
    if (longPressTriggeredRef.current && e.cancelable) e.preventDefault();
    clearLongPress();
  };

  const handleCardClick = useCallback(
    (paneId: string) => {
      if (longPressTriggeredRef.current) {
        longPressTriggeredRef.current = false;
        return;
      }
      onSelectPane(paneId);
    },
    [onSelectPane]
  );

  const handleCardContextMenu = useCallback(
    (paneId: string, e: React.MouseEvent) => {
      e.preventDefault();
      clearLongPress();
      setActionPaneId(paneId);
    },
    [clearLongPress]
  );

  const connectionLabel =
    socketState === 'reconnecting'
      ? 'Reconnecting'
      : socketState === 'connecting'
        ? 'Connecting'
        : machineConnecting && isRemoteMachine
          ? `Connecting to ${activeMachineLabel}…`
          : machineError && isRemoteMachine
            ? `${activeMachineLabel} unavailable`
            : herdrConnected
              ? isRemoteMachine
                ? `${activeMachineLabel} connected`
                : 'Connected'
              : isRemoteMachine
                ? `${activeMachineLabel} offline`
                : 'Herdr offline';

  const connectionDotClass =
    socketState === 'connected' && herdrConnected && !machineConnecting
      ? 'bg-emerald-400'
      : socketState === 'reconnecting' || socketState === 'connecting' || machineConnecting
        ? 'bg-amber-400 animate-pulse'
        : 'bg-rose-400';

  const defaultNewWorkspaceId = selectedWorkspaceId !== 'all' ? selectedWorkspaceId : undefined;
  const showArchivedPill = counts.archived > 0 || filter === 'archived';
  const showGroupHeaders = desktopControls
    ? selectedWorkspaceId === 'all' && groupByWorkspace
    : workspaces.length > 1 && !query.trim() && filter !== 'archived';
  const showFlatWorkspacePill =
    selectedWorkspaceId === 'all' && !showGroupHeaders && workspaces.length > 1;
  const isSearchActive = searchOpen || query.length > 0;
  const workMap = activeMachineId === 'local' && filter !== 'archived' && !isSearchActive &&
    workspaces.some(w => w.label === 'WorkAgent' && (selectedWorkspaceId === 'all' || selectedWorkspaceId === w.workspace_id));
  const mapButton = workMap && (
    <button type="button" className="min-h-11 px-2 text-sm font-medium text-accent"
      onClick={() => setMapOpen(true)}>核对工作</button>
  );
  const searchSwipe = useSwipeBack(isSearchActive && !usageOpen && !actionPane ? handleToggleSearch : undefined);
  const usageSwipe = useSwipeBack(() => setUsageOpen(false));

  const showAgentMarks = useMemo(() => {
    if (desktopControls || filteredPanes.length < 2) return false;
    const brandOf = (pane: PaneInfo) => getAgentMeta(pane, tabsById.get(pane.tab_id)).brand;
    const first = brandOf(filteredPanes[0]);
    return filteredPanes.some((pane) => brandOf(pane) !== first);
  }, [desktopControls, filteredPanes, tabsById]);

  const renderCard = (pane: PaneInfo) => {
    const tab = tabsById.get(pane.tab_id);
    const ws = workspacesById.get(pane.workspace_id);
    const wsLabel = ws ? ws.label || `Workspace ${ws.number}` : '';
    const agent = getAgentMeta(pane, tab);
    const status = getStatusMeta(pane);
    const display = getPaneDisplayInfo(pane, tab);
    const folder = basenamePath(pane.cwd);
    const preview = previews[pane.pane_id]?.trim();
    const lastUsedTs = paneActivity?.[pane.pane_id] ?? 0;
    const relativeTime = lastUsedTs > 0 ? formatRelativeTime(lastUsedTs) : '';
    const isSelected = pane.pane_id === selectedPaneId;
    const isArchivedView = filter === 'archived';

    return (
      <div
        key={pane.pane_id}
        role="button"
        tabIndex={0}
        onTouchStart={(e) => handleLongPressStart(pane.pane_id, e)}
        onTouchMove={handleCardTouchMove}
        onTouchEnd={handleLongPressEnd}
        onTouchCancel={clearLongPress}
        onPointerDown={(e) => handleCardPointerDown(pane.pane_id, e)}
        onPointerMove={handleCardPointerMove}
        onPointerCancel={cancelPrefetch}
        onClick={() => handleCardClick(pane.pane_id)}
        onContextMenu={(e) => handleCardContextMenu(pane.pane_id, e)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            e.preventDefault();
            setActionPaneId(pane.pane_id);
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectPane(pane.pane_id);
          }
        }}
        aria-description={desktopControls ? undefined : [agent.label, status.label].join(', ')}
        data-activity={desktopControls ? undefined : isArchivedView ? 'archived' : titleActivity(status.status, lastUsedTs)}
        className={`session-row group relative flex w-full cursor-pointer flex-col gap-2 rounded-2xl border p-3.5 text-left transition-all select-none [-webkit-touch-callout:none] focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/50 active:scale-[0.99] ${
          isArchivedView
            ? isSelected
              ? 'border-line bg-subtle opacity-95'
              : 'border-line bg-subtle opacity-80 hover:border-zinc-300 hover:opacity-100'
            : isSelected
              ? 'border-line bg-subtle'
              : pane.agent_status === 'blocked'
                ? 'border-amber-500/25 bg-white hover:border-amber-400/40'
                : 'border-line bg-white hover:border-zinc-300 hover:bg-subtle'
        }`}
      >
        {desktopControls && isSelected && (
          <span className="absolute hidden md:block top-3.5 bottom-3.5 left-0 w-0.5 rounded-r-full bg-emerald-400" />
        )}

        <div className="session-heading flex items-start justify-between gap-2">
          {showAgentMarks && (
            <span aria-hidden="true" title={agent.label} className="w-4 shrink-0 text-center text-sm font-medium text-muted">
              {agentMarks[agent.brand] ?? agent.label.slice(0, 1)}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-[15.5px] font-semibold tracking-tight text-ink">
              {display.title}
            </h3>
            {!desktopControls && showFlatWorkspacePill && wsLabel && (
              <p className="truncate text-xs text-muted">{wsLabel}</p>
            )}
            {desktopControls && display.subtitle && (
              <p className="hidden md:block mt-0.5 truncate text-[12px] font-medium text-muted">
                {display.subtitle}
              </p>
            )}
          </div>

          {pane.goal && pane.goal.status !== 'complete' && (
            <Flag role="img" aria-label="Goal" className={`h-3.5 w-3.5 shrink-0 self-center ${
              pane.goal.status === 'active' ? 'text-accent' : 'text-amber-700'
            }`} />
          )}
          {!desktopControls && relativeTime && !isArchivedView && (
            <time className="shrink-0 text-xs text-muted" dateTime={new Date(lastUsedTs).toISOString()}>
              {relativeTime}
            </time>
          )}
          {(desktopControls || isArchivedView) && (
            <div className="flex shrink-0 items-center gap-1 pt-0.5">
              {isArchivedView ? (
                <button
                  type="button"
                  onTouchStart={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    clearLongPress();
                    void onArchivePane(pane, false);
                  }}
                  aria-label={`Restore ${display.title}`}
                  className="inline-flex h-7 items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 text-[11px] font-semibold text-emerald-800 transition-all hover:border-emerald-400/50 hover:bg-emerald-500/20 active:scale-95"
                >
                  <ArchiveRestore className="h-3 w-3" />
                  <span>Restore</span>
                </button>
              ) : status.status === 'blocked' ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-amber-800">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
                  Input
                </span>
              ) : status.status === 'working' ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[10.5px] font-medium text-emerald-800">
                  <span className="relative flex h-1.5 w-1.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                    <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  </span>
                  {status.label}
                </span>
              ) : status.status === 'done' ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-[10.5px] font-medium text-emerald-800">
                  <Check className="h-3 w-3 stroke-[2.5]" />
                  Done
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-1 py-0.5 text-[10.5px] text-muted">
                  <span className={`h-1.5 w-1.5 rounded-full ${status.dotClass}`} />
                  {status.shortLabel}
                </span>
              )}

              {desktopControls && (
                <button
                  type="button"
                  onTouchStart={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    clearLongPress();
                    setActionPaneId(pane.pane_id);
                  }}
                  aria-label={`Actions for ${display.title}`}
                  title="Session actions"
                  className="hidden md:flex h-7 w-7 items-center justify-center rounded-lg text-muted transition-all hover:bg-zinc-100 hover:text-ink active:scale-95 md:opacity-55 md:group-hover:opacity-100"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>
              )}
            </div>
          )}
        </div>

        {desktopControls && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold tracking-wide ${agent.badgeClass}`}
            >
              {agent.label}
            </span>
            {folder && (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-line bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-muted">
                <Folder className="h-3 w-3 shrink-0 text-muted" />
                <span className="truncate">{folder}</span>
              </span>
            )}
            {showFlatWorkspacePill && wsLabel && wsLabel !== folder && (
              <span className="inline-flex max-w-[120px] items-center gap-1 rounded-md border border-violet-400/15 bg-violet-500/[0.08] px-1.5 py-0.5 text-[10.5px] font-medium text-violet-800">
                <Layers className="h-2.5 w-2.5 shrink-0 text-violet-800" />
                <span className="truncate">{wsLabel}</span>
              </span>
            )}
            {tab?.number !== undefined && (
              <span className="hidden md:inline rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[10.5px] text-muted">
                #{tab.number}
              </span>
            )}
            {relativeTime && (
              <span
                title={new Date(lastUsedTs).toLocaleString()}
                className="hidden md:inline ml-auto shrink-0 text-[10.5px] text-muted"
              >
                {relativeTime}
              </span>
            )}
          </div>
        )}

        {preview && (desktopControls || preview !== display.title) ? (
          <p className={desktopControls ? 'line-clamp-2 text-[13px] leading-[1.45] text-muted' : 'truncate text-sm text-muted'}>
            {preview}
          </p>
        ) : !preview && desktopControls ? (
          <p className="text-[12.5px] text-muted italic">Ready for input</p>
        ) : null}
      </div>
    );
  };

  return (
    <div {...searchSwipe} className="relative flex h-full w-full flex-col overflow-hidden bg-canvas text-ink">
      {/* Unified Edge-to-Edge Scroll Container so cards glide smoothly under the frosted iOS header */}
      <div className="flex-1 overflow-x-hidden overflow-y-auto">
        {/* Compact Native iOS-style Frosted Sticky Header */}
        <header className="inbox-header ios-glass-header pt-safe sticky top-0 z-20 border-b border-line px-3.5 pb-2.5 sm:px-4">
          {/* Top Row: Logo + Status | Daily list, Search, Bell, Tunnel, + New */}
          <div
            hidden={!desktopControls && isSearchActive}
            className="inbox-tools flex h-11 items-center justify-between gap-2 sm:h-12"
          >
            <div className="flex min-w-0 items-center gap-2">
              <img
                src="/icon.svg"
                alt="Herdr"
                className="h-7 w-7 shrink-0 rounded-lg border border-line shadow-sm sm:h-8 sm:w-8"
              />
              <div className="min-w-0">
                <h1 className="truncate text-[15px] leading-tight font-semibold tracking-tight text-ink sm:text-[16px]">
                  {desktopControls || isRemoteMachine ? 'Herdr' : (
                    <button
                      type="button"
                      className="w-auto! select-none text-inherit! [-webkit-touch-callout:none]"
                      aria-label="Herdr · Copilot usage"
                      aria-haspopup="dialog"
                      onTouchStart={e => handleLongPressStart(null, e)}
                      onTouchMove={handleCardTouchMove}
                      onTouchEnd={handleLongPressEnd}
                      onTouchCancel={clearLongPress}
                      onContextMenu={e => { e.preventDefault(); clearLongPress(); setUsageOpen(true); }}
                      onClick={() => setUsageOpen(true)}
                    >Herdr</button>
                  )}
                </h1>
                <div className={`${!desktopControls && socketState === 'connected' && herdrConnected && !machineConnecting && !machineError ? 'hidden' : 'flex'} items-center gap-1.5 text-[10.5px] leading-tight text-muted`}>
                  <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${connectionDotClass}`} />
                  <span className="truncate">{connectionLabel}</span>
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-0.5 lg:gap-1">
              <a
                href="/apps/daily/"
                title="Daily list"
                aria-label="Daily list"
                className="flex h-7 w-7 items-center lg:h-8 lg:w-8 justify-center rounded-xl border border-line bg-white/80 text-muted transition-all hover:border-zinc-300 hover:text-ink active:scale-95"
              >
                <CalendarCheck className="h-4 w-4" />
              </a>

              <button
                type="button"
                onClick={handleToggleSearch}
                title={isSearchActive ? 'Close search' : 'Search sessions'}
                aria-label="Search sessions"
                aria-pressed={isSearchActive}
                className={`flex h-7 w-7 items-center lg:h-8 lg:w-8 justify-center rounded-xl border transition-all active:scale-95 ${
                  isSearchActive
                    ? 'border-line bg-reply text-accent'
                    : 'border-line bg-white/80 text-muted hover:border-zinc-300 hover:text-ink'
                }`}
              >
                <Search className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={onOpenNotifications}
                title={
                  notificationsEnabled
                    ? 'Push notifications active'
                    : 'Configure push notifications'
                }
                aria-label="Notifications"
                className={`relative flex h-7 w-7 items-center lg:h-8 lg:w-8 justify-center rounded-xl border transition-all active:scale-95 ${
                  notificationsEnabled
                    ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-800'
                    : 'border-line bg-white/80 text-muted hover:border-zinc-300 hover:text-ink'
                }`}
              >
                <Bell className="h-4 w-4" />
                {notificationsEnabled && (
                  <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400" />
                )}
              </button>

              {desktopControls && (
                <button
                  type="button"
                  onClick={onOpenTunnel}
                  title="Remote Access (DevTunnel)"
                  aria-label="Remote Tunnel"
                  className={`relative flex h-7 w-7 items-center lg:h-8 lg:w-8 justify-center rounded-xl border transition-all active:scale-95 ${
                    tunnelActive
                      ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-800'
                      : 'border-line bg-white/80 text-muted hover:border-zinc-300 hover:text-ink'
                  }`}
                >
                  <Globe className="h-4 w-4" />
                  {tunnelActive && (
                    <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => onOpenNewModal(defaultNewWorkspaceId)}
                aria-label="New Session"
                className="flex h-7 items-center gap-1.5 rounded-xl bg-accent px-1.5 text-xs font-semibold text-white shadow-sm transition-all hover:bg-emerald-900 active:scale-95 lg:h-8 lg:px-2"
              >
                <Plus className="h-5 w-5 md:h-3.5 md:w-3.5 stroke-[2.5]" />
                {desktopControls && <span>New</span>}
              </button>
            </div>
          </div>

          {isSearchActive && (
            <div className={desktopControls ? 'mt-2' : 'flex h-[60px] items-center gap-3'}>
              <div className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-xl bg-subtle pl-3 text-muted focus-within:text-accent">
                <Search aria-hidden className="h-4 w-4 shrink-0" />
                <input
                  ref={searchInputRef}
                  autoFocus
                  type="text"
                  role="searchbox"
                  aria-label="Search sessions"
                  enterKeyHint="search"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      handleToggleSearch();
                    } else if (e.key === 'Enter' && !desktopControls) {
                      e.currentTarget.blur();
                    }
                  }}
                  placeholder="Search sessions"
                  className="h-full min-w-0 flex-1 bg-transparent pr-2 text-[16px] text-ink placeholder:text-muted focus:outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setQuery('');
                      searchInputRef.current?.focus();
                    }}
                    aria-label="Clear search"
                    className="flex h-10 w-10 shrink-0 items-center justify-center text-muted active:text-ink"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
              {!desktopControls && (
                <button
                  type="button"
                  aria-label="Cancel search"
                  onClick={handleToggleSearch}
                  className="h-11 shrink-0 text-[15px] font-medium text-accent active:opacity-60"
                >
                  Cancel
                </button>
              )}
            </div>
          )}

          {/* Compact Machine Switcher (only when multiple machines are configured) */}
          {machines.length > 1 && (
            <div
              role="tablist"
              aria-label="Machines"
              className="no-scrollbar mt-2 flex items-center gap-1.5 overflow-x-auto pb-0.5"
            >
              {machines.map((machine) => {
                const isActive = machine.id === activeMachineId;
                const isConnecting = machine.connecting || (isActive && machineConnecting);
                const hasError = Boolean(machine.error || (isActive && machineError));
                const isConnected = machine.connected && !isConnecting;

                const dotClass = isConnecting
                  ? 'bg-amber-400 animate-pulse'
                  : hasError
                    ? 'bg-rose-400'
                    : isConnected
                      ? 'bg-emerald-400'
                      : 'bg-zinc-500';

                const pillClass = isActive
                  ? machine.isLocal
                    ? 'border-accent/80 bg-accent text-white shadow-sm'
                    : 'border-sky-400/50 bg-sky-500/18 text-sky-800'
                  : 'border-line bg-white text-muted hover:border-zinc-300 hover:text-ink';

                const iconClass = isActive
                  ? machine.isLocal
                    ? 'text-muted'
                    : 'text-sky-800'
                  : 'text-muted';

                return (
                  <button
                    key={machine.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => onSelectMachine(machine.id)}
                    title={machine.target ? `${machine.label} (${machine.target})` : machine.label}
                    className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${pillClass}`}
                  >
                    {machine.isLocal ? (
                      <Laptop className={`h-3 w-3 shrink-0 ${iconClass}`} />
                    ) : (
                      <Server className={`h-3 w-3 shrink-0 ${iconClass}`} />
                    )}
                    <span className="max-w-[110px] truncate">{machine.label}</span>
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
                  </button>
                );
              })}
            </div>
          )}

          {desktopControls && workspaces.length > 0 && (
            <div
              role="tablist"
              aria-label="Workspaces"
              className="no-scrollbar mt-2 flex items-center gap-1.5 overflow-x-auto pb-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={selectedWorkspaceId === 'all'}
                onClick={() => setSelectedWorkspaceId('all')}
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-semibold transition-all active:scale-95 ${
                  selectedWorkspaceId === 'all'
                    ? 'border-accent bg-accent text-white shadow-sm'
                    : 'border-line bg-white text-body hover:border-zinc-300 hover:text-ink'
                }`}
              >
                {workspaceStats.anyBlocked ? (
                  <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
                ) : workspaceStats.anyWorking ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                ) : null}
                <span>All</span>
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10px] font-semibold ${
                    selectedWorkspaceId === 'all'
                      ? 'bg-white/15 text-white'
                      : 'bg-subtle text-muted'
                  }`}
                >
                  {workspaceStats.totalNonArchived}
                </span>
              </button>

              {workspaces.map((ws) => {
                const isSelected = selectedWorkspaceId === ws.workspace_id;
                const stat = workspaceStats.map.get(ws.workspace_id);
                const wsCount = stat?.count ?? 0;
                const wsLabel = ws.label || `Workspace ${ws.number}`;

                return (
                  <button
                    key={ws.workspace_id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => setSelectedWorkspaceId(ws.workspace_id)}
                    className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition-all active:scale-95 ${
                      isSelected
                        ? 'border-violet-400/45 bg-violet-500/18 text-violet-800'
                        : 'border-line bg-white text-body hover:border-zinc-300 hover:text-ink'
                    }`}
                  >
                    {stat?.hasBlocked ? (
                      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
                    ) : stat?.hasWorking ? (
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                    ) : null}
                    <span className="max-w-[130px] truncate">{wsLabel}</span>
                    <span
                      className={`rounded-full px-1.5 py-0.2 text-[10px] font-semibold ${
                        isSelected
                          ? 'bg-violet-300/20 text-violet-800'
                          : 'bg-subtle text-muted'
                      }`}
                    >
                      {wsCount}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Tier 2: Clear Status Filter Strip (visually distinct segmented bar) */}
          {desktopControls && (
            <div className="mt-2 flex items-center gap-1.5 rounded-xl border border-line bg-subtle/95 p-1">
              <div
                role="tablist"
                aria-label="Session status filters"
                className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
              >
              {/* All */}
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'all'}
                onClick={() => setFilter('all')}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                  filter === 'all'
                    ? 'bg-subtle text-ink shadow-sm'
                    : 'text-muted hover:bg-zinc-100 hover:text-ink'
                }`}
              >
                <span>All</span>
                {counts.all > 0 && (
                  <span
                    className={`rounded-full px-1.5 text-[10px] font-semibold ${
                      filter === 'all'
                        ? 'bg-subtle text-ink'
                        : 'bg-subtle text-muted'
                    }`}
                  >
                    {counts.all}
                  </span>
                )}
              </button>

              {/* Needs Input */}
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'blocked'}
                onClick={() => setFilter('blocked')}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                  filter === 'blocked'
                    ? 'bg-amber-500/22 text-amber-800'
                    : counts.blocked > 0
                      ? 'bg-amber-500/[0.08] text-amber-800 hover:bg-amber-500/15'
                      : 'text-muted hover:bg-zinc-100 hover:text-ink'
                }`}
              >
                {counts.blocked > 0 && (
                  <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
                )}
                <span>Needs Input</span>
                {counts.blocked > 0 && (
                  <span
                    className={`rounded-full px-1.5 text-[10px] font-semibold ${
                      filter === 'blocked'
                        ? 'bg-amber-400/25 text-amber-800'
                        : 'bg-amber-500/20 text-amber-800'
                    }`}
                  >
                    {counts.blocked}
                  </span>
                )}
              </button>

              {/* Active */}
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'active'}
                onClick={() => setFilter('active')}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                  filter === 'active'
                    ? 'bg-emerald-500/18 text-emerald-800'
                    : 'text-muted hover:bg-zinc-100 hover:text-ink'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    counts.active > 0 ? 'bg-emerald-400' : 'bg-zinc-600'
                  }`}
                />
                <span>Active</span>
                {counts.active > 0 && (
                  <span
                    className={`rounded-full px-1.5 text-[10px] font-semibold ${
                      filter === 'active'
                        ? 'bg-emerald-400/20 text-emerald-800'
                        : 'bg-subtle text-muted'
                    }`}
                  >
                    {counts.active}
                  </span>
                )}
              </button>

              {/* Done */}
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'done'}
                onClick={() => setFilter('done')}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                  filter === 'done'
                    ? 'bg-subtle text-ink shadow-sm'
                    : 'text-muted hover:bg-zinc-100 hover:text-ink'
                }`}
              >
                <span>Done</span>
                {counts.done > 0 && (
                  <span
                    className={`rounded-full px-1.5 text-[10px] font-semibold ${
                      filter === 'done'
                        ? 'bg-subtle text-ink'
                        : 'bg-subtle text-muted'
                    }`}
                  >
                    {counts.done}
                  </span>
                )}
              </button>

              {/* Archived (shown whenever archived count > 0 or currently viewing archived) */}
              {showArchivedPill && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === 'archived'}
                  onClick={() => setFilter('archived')}
                  className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-all active:scale-95 ${
                    filter === 'archived'
                      ? 'bg-violet-500/20 text-violet-800'
                      : 'text-muted hover:bg-zinc-100 hover:text-ink'
                  }`}
                >
                  <Archive className="h-3 w-3 shrink-0" />
                  <span>Archived</span>
                  {counts.archived > 0 && (
                    <span
                      className={`rounded-full px-1.5 text-[10px] font-semibold ${
                        filter === 'archived'
                          ? 'bg-violet-400/25 text-violet-800'
                          : 'bg-subtle text-muted'
                      }`}
                    >
                      {counts.archived}
                    </span>
                  )}
                </button>
              )}
              </div>

              {/* Flat Recent vs Grouped by Workspace Toggle */}
              {selectedWorkspaceId === 'all' && workspaces.length > 1 && (
                <div className="shrink-0 border-l border-line pl-1.5">
                  <button
                    type="button"
                    onClick={() => setGroupByWorkspace((v) => !v)}
                    aria-pressed={groupByWorkspace}
                    title={
                      groupByWorkspace
                        ? 'Grouped by workspace — tap for flat Recent ranking'
                        : 'Sorted by recent activity — tap to group by workspace'
                    }
                    className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-all active:scale-95 ${
                      groupByWorkspace
                        ? 'border-violet-400/35 bg-violet-500/15 text-violet-800'
                        : 'border-emerald-400/30 bg-emerald-500/12 text-emerald-800 hover:border-emerald-400/45'
                    }`}
                  >
                    {groupByWorkspace ? (
                      <>
                        <Layers className="h-3 w-3 shrink-0" />
                        <span>Grouped</span>
                      </>
                    ) : (
                      <>
                        <Clock className="h-3 w-3 shrink-0" />
                        <span>Recent</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          )}
        </header>

        {/* Feed Content */}
        <div className="px-3.5 pt-1 pb-[calc(1rem+env(safe-area-inset-bottom))] md:py-3.5">
          {/* Remote Machine Error Banner */}
          {isRemoteMachine && machineError && (
            <div className="mb-3.5 flex items-center justify-between gap-2.5 rounded-2xl border border-rose-500/30 bg-rose-500/12 px-3.5 py-2.5 text-left">
              <div className="flex min-w-0 items-center gap-2.5">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-800" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-rose-800">
                    {activeMachineLabel} connection error
                  </p>
                  <p className="truncate text-[11.5px] text-rose-800">{machineError}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onSelectMachine(activeMachineId)}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl border border-rose-400/35 bg-rose-500/20 px-2.5 text-[11.5px] font-semibold text-rose-800 transition-all hover:bg-rose-500/30 active:scale-95"
              >
                <RefreshCw className="h-3 w-3" />
                <span>Retry</span>
              </button>
            </div>
          )}

          {/* Urgent Blocked Banner (excludes archived panes) */}
          {desktopControls && blockedPanes.length > 0 && (
            <button
              type="button"
              onClick={() => onSelectPane(blockedPanes[0].pane_id)}
              className="mb-4 hidden md:flex w-full items-center justify-between gap-3 rounded-2xl border border-amber-500/30 bg-amber-50 px-4 py-3 text-left transition-all hover:border-amber-400/45 active:scale-[0.99]"
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/20 text-amber-800">
                  <AlertTriangle className="h-4.5 w-4.5" />
                </div>
                <div className="min-w-0">
                  <p className="text-[13.5px] font-semibold text-amber-800">
                    {blockedPanes.length === 1
                      ? '1 agent needs your input'
                      : `${blockedPanes.length} agents need input`}
                  </p>
                  <p className="truncate text-[12px] text-amber-800">
                    Tap to respond to{' '}
                    {getPaneTitle(blockedPanes[0], tabsById.get(blockedPanes[0].tab_id))}
                  </p>
                </div>
              </div>
              <span className="shrink-0 rounded-full bg-amber-400/20 px-3 py-1 text-[11.5px] font-semibold text-amber-800">
                Respond
              </span>
            </button>
          )}

          {/* Workspace Groups or Flat Recent Cards */}
          {(!showGroupHeaders || !groupedWorkspaces.some(g => g.label === 'WorkAgent')) && mapButton}
          {sortedFilteredPanes.length > 0 ? (
            showGroupHeaders ? (
              <div className={desktopControls ? 'space-y-4' : 'space-y-2'}>
                {groupedWorkspaces.map((section) => {
                  const collapseKey = JSON.stringify([activeMachineId, section.id]);
                  const isCollapsed = collapsedWorkspaces.has(collapseKey);
                  return (
                    <section key={section.id}>
                      <div className={desktopControls
                        ? 'mb-2 flex items-center justify-between gap-2 rounded-xl border border-line bg-subtle px-2.5 py-1.5'
                        : 'flex items-stretch pl-1'}>
                        <button
                          type="button"
                          onClick={() => toggleWorkspaceCollapsed(collapseKey)}
                          aria-expanded={!isCollapsed}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-ink"
                        >
                          <ChevronDown
                            className={`h-3.5 w-3.5 shrink-0 text-muted transition-transform duration-150 ${
                              isCollapsed ? '-rotate-90' : ''
                            }`}
                          />
                          {desktopControls && (section.blocked ? (
                            <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
                          ) : section.working ? (
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                          ) : null)}
                          <h2 className={desktopControls
                            ? 'truncate text-[11.5px] font-semibold tracking-wide text-body uppercase'
                            : 'truncate text-sm font-semibold text-ink'}>
                            {section.label}
                          </h2>
                          <span className={desktopControls
                            ? 'shrink-0 rounded-full bg-subtle px-1.5 py-0.2 text-[10px] font-semibold text-muted'
                            : 'shrink-0 text-xs text-muted'}>
                            {section.panes.length}
                          </span>
                          {!desktopControls && isCollapsed && (
                            <span className="ml-auto flex shrink-0 flex-wrap justify-end gap-x-2 text-xs">
                              {section.blocked > 0 && <span className="font-semibold text-red-700">{section.blocked} blocked</span>}
                              {section.working > 0 && <span className="text-muted">{section.working} working</span>}
                            </span>
                          )}
                        </button>

                        {section.label === 'WorkAgent' && mapButton}
                        <button
                          type="button"
                          onClick={() => onOpenNewModal(section.id)}
                          aria-label={`New session in ${section.label}`}
                          title={`New session in ${section.label}`}
                          className={`flex shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-zinc-100 hover:text-ink active:scale-95 ${desktopControls ? 'h-6 w-6' : 'h-11 w-11'}`}
                        >
                          <Plus className={desktopControls ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
                        </button>
                      </div>

                      {!isCollapsed && (
                        <div className={desktopControls ? 'space-y-2.5' : 'flex flex-col'}>
                          {section.panes.map((pane) => renderCard(pane))}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            ) : (
              <div className={desktopControls ? 'space-y-2.5' : 'flex flex-col'}>
                {sortedFilteredPanes.map(renderCard)}
              </div>
            )
          ) : machineConnecting && !snapshot ? (
            <div className="mt-4 space-y-3">
              <div className="flex flex-col items-center justify-center rounded-2xl border border-sky-500/20 bg-sky-500/[0.06] px-5 py-8 text-center">
                <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-sky-400/25 bg-sky-500/15 text-sky-800">
                  <Loader2 className="h-5 w-5 animate-spin" />
                </div>
                <p className="text-sm font-medium text-ink">
                  Connecting to {activeMachineLabel} via SSH…
                </p>
                <p className="mt-1 max-w-[240px] text-xs leading-relaxed text-muted">
                  Opening remote tunnel and loading active Herdr sessions.
                </p>
              </div>
              <div className="space-y-2.5 opacity-60">
                <div className="h-24 animate-pulse rounded-2xl border border-line bg-white" />
                <div className="h-24 animate-pulse rounded-2xl border border-line bg-white" />
              </div>
            </div>
          ) : (
            <div className="mt-10 flex flex-col items-center justify-center rounded-2xl border border-dashed border-line bg-white/60 px-5 py-10 text-center">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-line bg-subtle text-muted">
                {filter === 'archived' ? (
                  <Archive className="h-5 w-5" />
                ) : panes.length === 0 ? (
                  <Sparkles className="h-5 w-5" />
                ) : (
                  <Search className="h-5 w-5" />
                )}
              </div>
              <p className="text-sm font-medium text-ink">
                {filter === 'archived'
                  ? 'No archived sessions'
                  : panes.length === 0
                    ? herdrConnected
                      ? 'No active sessions'
                      : "Herdr TUI isn't running yet"
                    : counts.all === 0 && counts.archived > 0 && !query
                      ? 'All sessions are archived'
                      : 'No matching sessions'}
              </p>
              <p className="mt-1 max-w-[280px] text-xs leading-relaxed text-muted">
                {filter === 'archived' ? (
                  'Long-press or right-click any session card to archive it without closing the terminal.'
                ) : panes.length === 0 ? (
                  herdrConnected ? (
                    'Launch Claude, Codex, Copilot, or a shell in one tap.'
                  ) : (
                    <>
                      Open a terminal on your computer and run{' '}
                      <code className="rounded border border-line bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-ink">
                        herdr
                      </code>{' '}
                      — this page will connect automatically.
                    </>
                  )
                ) : counts.all === 0 && counts.archived > 0 && !query ? (
                  'Switch to Archived to view or restore hidden sessions.'
                ) : (
                  desktopControls ? 'Try clearing your search or switching workspace and status filters.' : 'Try another search.'
                )}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {filter === 'archived' ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFilter('all');
                      setQuery('');
                    }}
                    className="rounded-xl border border-line bg-subtle px-3.5 py-2 text-xs font-medium text-ink hover:bg-zinc-100"
                  >
                    View active sessions
                  </button>
                ) : counts.all === 0 && counts.archived > 0 && !query ? (
                  <button
                    type="button"
                    onClick={() => setFilter('archived')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-violet-400/35 bg-violet-500/15 px-3.5 py-2 text-xs font-medium text-violet-800 hover:bg-violet-500/25"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    <span>View Archived ({counts.archived})</span>
                  </button>
                ) : panes.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFilter('all');
                      setSelectedWorkspaceId('all');
                      setQuery('');
                    }}
                    className="rounded-xl border border-line bg-subtle px-3.5 py-2 text-xs font-medium text-ink hover:bg-zinc-100"
                  >
                    {desktopControls ? 'Reset filters' : 'Clear search'}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => onOpenNewModal(defaultNewWorkspaceId)}
                      className="rounded-xl bg-accent px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-900"
                    >
                      + New Session
                    </button>
                    {onOpenRawTui && (
                      <button
                        type="button"
                        onClick={() => onOpenRawTui()}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-white px-3.5 py-2 text-xs font-medium text-body hover:border-zinc-300 hover:text-ink"
                      >
                        <Terminal className="h-3.5 w-3.5" />
                        {desktopControls || isRemoteMachine ? 'Open full Herdr' : 'Open shell'}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
          {!desktopControls && sortedFilteredPanes.length > 0 && counts.archived > 0 && !query && (
            <button
              type="button"
              onClick={() => setFilter(filter === 'archived' ? 'all' : 'archived')}
              className="flex min-h-12 w-full items-center justify-center gap-2 text-sm text-muted"
            >
              <Archive className="h-4 w-4" />
              {filter === 'archived' ? 'View active sessions' : 'Archived sessions'}
            </button>
          )}
        </div>
      </div>

      {mapOpen && activeMachineId === 'local' && <WorkMap onClose={() => setMapOpen(false)} />}
      {usageOpen && !isRemoteMachine && (
        <dialog
          {...usageSwipe}
          ref={el => { if (el && !el.open) el.showModal(); }}
          aria-label="Copilot usage"
          onClose={() => setUsageOpen(false)}
          onClick={e => { if (e.target === e.currentTarget) e.currentTarget.close(); }}
          className="m-auto w-[calc(100%-2rem)] max-w-sm select-none rounded-2xl border-0 bg-white text-ink outline-0 backdrop:bg-ink/25 [-webkit-touch-callout:none]"
        >
          <div className="p-4">
            <CopilotUsage />
          </div>
        </dialog>
      )}

      {/* Long-Press / Context-Menu Session Action Sheet */}
      <SessionActionSheet
        open={Boolean(actionPane)}
        pane={actionPane}
        tab={actionTab}
        workspaceLabel={actionWorkspaceLabel}
        isArchived={actionPane ? archivedSet.has(actionPane.pane_id) : false}
        onClose={() => setActionPaneId(null)}
        onToggleArchive={onArchivePane}
        onRename={onRenamePane}
        onFocusDesktop={onFocusPaneDesktop}
        onOpenFullHerdr={isRemoteMachine ? onOpenRawTui : undefined}
        onClosePane={onClosePane}
      />
    </div>
  );
}
