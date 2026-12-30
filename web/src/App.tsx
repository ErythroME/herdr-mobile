import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  ChevronLeft,
  Columns2,
  Command,
  Copy,
  Globe,
  MessageSquare,
  Minus,
  Monitor,
  MoreHorizontal,
  PanelLeft,
  Plus,
  Rows2,
  Server,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { api, setUnauthorizedHandler } from './api';
import type {
  ChatTranscript,
  CreateSessionAgentKind,
  DetectedImage,
  PaneInfo,
  TabInfo,
  TunnelStatus,
  ViewMode,
} from './types';
import { useSwipeBack } from './hooks/useSwipeBack';
import { useDesktopControls } from './hooks/useDesktopControls';
import { useHerdrSocket } from './hooks/useHerdrSocket';
import { useDetectedImages } from './hooks/useDetectedImages';
import { usePushNotifications } from './hooks/usePushNotifications';
import { useVisualViewport } from './hooks/useVisualViewport';
import {
  basenamePath,
  getAgentTheme,
  getPaneTitle,
  getStatusMeta,
} from './utils/format';
import {
  cachedTranscriptFits,
  clearCachedTranscripts,
  forgetCachedTranscript,
  loadCachedTranscript,
  peekCachedTranscript,
  saveCachedTranscript,
  transcriptCacheKey,
} from './utils/transcriptCache';

/** The session a pane reports running (herdr's agent_session value), if any. */
function paneSessionRef(pane: PaneInfo): string {
  const value = pane.agent_session?.value;
  return typeof value === 'string' ? value : '';
}
import { SessionList } from './components/SessionList';
import { CleanReaderView, type ActiveSlashCommand } from './components/CleanReaderView';
import { TeachingReview } from './components/TeachingReview';
import { findTeachingPane } from './teachingPane';
import type { RawTuiHandle, TuiMode } from './components/RawTuiView';
import { MobileComposer, type MobileComposerHandle } from './components/MobileComposer';
import { TunnelModal } from './components/TunnelModal';
import { NewSessionModal } from './components/NewSessionModal';
import { NotificationsModal } from './components/NotificationsModal';
import { AuthGate } from './components/AuthGate';
import { QuickSwitcherModal } from './components/QuickSwitcherModal';
import { ImageLightbox } from './components/ImageLightbox';

const PaneTerminalView = lazy(() =>
  import('./components/PaneTerminalView').then((m) => ({ default: m.PaneTerminalView }))
);
const RawTuiView = lazy(() =>
  import('./components/RawTuiView').then((m) => ({ default: m.RawTuiView }))
);

interface ToastState {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

const VIEW_MODES: { id: ViewMode; label: string }[] = [
  { id: 'clean', label: 'Chat' },
  { id: 'terminal', label: 'Terminal' },
];

const RECENT_PANES_STORAGE_KEY = 'herdr_recent_activity_v2';
const MAX_RECENT_PANES = 200;

function loadLocalPaneActivity(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(RECENT_PANES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveLocalPaneActivity(map: Record<string, number>): void {
  try {
    window.localStorage.setItem(RECENT_PANES_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

// Codex appends a source index to some replies. Keep the raw transcript intact.
function withoutMemoryFooter(text: string, preview = false): string {
  const start = text.lastIndexOf('<oai-mem-citation>');
  if (start < 0) return text;
  const tail = text.slice(start).trimEnd();
  if (!preview && (!/^<oai-mem-citation>\s*<citation_entries>/.test(tail) ||
      !tail.endsWith('</oai-mem-citation>'))) return text;
  if (preview && !/^<oai-mem-citation>\s*<citation_entries>/.test(tail) && !tail.endsWith('…')) return text;
  return text.slice(0, start).trimEnd();
}

function formatTranscriptForCopy(chat: ChatTranscript | null | undefined, cleanText: string): string {
  if (chat && chat.messages.length > 0) {
    const label = getAgentTheme(chat.source).label;
    return chat.messages
      .map((m) => {
        const speaker = m.role === 'user' ? 'You' : label;
        const toolLines = (m.tools ?? []).map((t) => `[${t.name}] ${t.summary}`).join('\n');
        return [
          `### ${speaker}`,
          toolLines,
          m.text.trim(),
        ]
          .filter(Boolean)
          .join('\n');
      })
      .join('\n\n');
  }
  return cleanText;
}

function OpeningSession({ paneId, recover }: {
  paneId: string;
  recover: (paneId: string, signal: AbortSignal) => Promise<boolean>;
}) {
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    let attempts = 0;
    const check = async () => {
      const timeout = window.setTimeout(() => controller.abort(), 8000);
      const found = await recover(paneId, controller.signal).catch(() => false);
      window.clearTimeout(timeout);
      if (found) return;
      if (controller.signal.aborted || ++attempts >= 5) setFailed(true);
      else timer = window.setTimeout(check, 500 * 2 ** attempts);
    };
    timer = window.setTimeout(check, retry ? 0 : 500);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [paneId, recover, retry]);
  return (
    <div className="flex h-full items-center justify-center">
      {failed ? (
        <button type="button" className="p-3 text-sm text-accent" onClick={() => {
          setFailed(false);
          setRetry(n => n + 1);
        }}>Retry connection</button>
      ) : <span role="status" className="text-sm text-muted">Connecting to session…</span>}
    </div>
  );
}

export function App() {
  useVisualViewport();

  const [authRequired, setAuthRequired] = useState(false);
  const [healthChecked, setHealthChecked] = useState(false);
  const [teachingForms, setTeachingForms] = useState(false);
  const [ptyAvailable, setPtyAvailable] = useState(true);

  const initialDeepLinkPane = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const p = new URLSearchParams(window.location.search).get('pane')?.trim();
    return p || null;
  }, []);

  const [selectedPaneId, setSelectedPaneId] = useState<string | null>(initialDeepLinkPane);
  const [newSession, setNewSession] = useState<{ machine: string; pane: string } | null>(null);
  const [mobileScreen, setMobileScreen] = useState<'list' | 'session'>(
    initialDeepLinkPane ? 'session' : 'list'
  );
  const desktopControls = useDesktopControls();
  const [selectedView, setViewMode] = useState<ViewMode>('clean');
  const viewMode = !desktopControls && selectedView === 'terminal' ? 'clean' : selectedView;
  const [wideTerminal, setWideTerminal] = useState(false);
  const [tuiMode, setTuiMode] = useState<TuiMode>('pane');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [fontSize, setFontSize] = useState<number>(() => {
    const saved = window.localStorage.getItem('herdr-font-size');
    const parsed = saved ? Number(saved) : 13;
    return Number.isFinite(parsed) && parsed >= 10 && parsed <= 18 ? parsed : 13;
  });

  const [terminalFontSize, setTerminalFontSize] = useState(() => window.innerWidth < 640 ? 11 : fontSize);
  const displayFontSize = viewMode === 'clean' ? fontSize : terminalFontSize;
  const setDisplayFontSize = viewMode === 'clean' ? setFontSize : setTerminalFontSize;

  const [tunnelModalOpen, setTunnelModalOpen] = useState(false);
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [newModalWorkspaceId, setNewModalWorkspaceId] = useState<string | null>(null);
  const [notificationsModalOpen, setNotificationsModalOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [tunnelStatus, setTunnelStatus] = useState<TunnelStatus | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [launchedAgents, setLaunchedAgents] = useState<Record<string, CreateSessionAgentKind>>({});
  const [activeSlashCommands, setActiveSlashCommands] = useState<
    Record<string, ActiveSlashCommand>
  >({});
  const [localPaneActivity, setLocalPaneActivity] = useState<Record<string, number>>(() =>
    loadLocalPaneActivity()
  );

  const recordPaneInteraction = useCallback((machineId: string, paneId: string) => {
    if (!machineId || !paneId) return;
    const now = Date.now();
    const key = `${machineId}:${paneId}`;
    setLocalPaneActivity((prev) => {
      const next: Record<string, number> = {
        ...prev,
        [key]: Math.max(prev[key] ?? 0, now),
      };
      const entries = Object.entries(next);
      if (entries.length > MAX_RECENT_PANES) {
        entries.sort((a, b) => b[1] - a[1]);
        const trimmed = Object.fromEntries(entries.slice(0, MAX_RECENT_PANES));
        saveLocalPaneActivity(trimmed);
        return trimmed;
      }
      saveLocalPaneActivity(next);
      return next;
    });
  }, []);

  const push = usePushNotifications(healthChecked && !authRequired);

  const rawTuiRef = useRef<RawTuiHandle | null>(null);
  const composerRef = useRef<MobileComposerHandle | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const pendingPaneRef = useRef<{ paneId: string; expiresAt: number } | null>(
    initialDeepLinkPane ? { paneId: initialDeepLinkPane, expiresAt: Date.now() + 15000 } : null
  );
  const deepLinkConsumedRef = useRef(false);

  const showToast = useCallback(
    (
      message: string,
      opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number }
    ) => {
      setToast({
        message,
        actionLabel: opts?.actionLabel,
        onAction: opts?.onAction,
      });
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      const duration = opts?.durationMs ?? (opts?.actionLabel ? 4000 : 2200);
      toastTimerRef.current = window.setTimeout(() => setToast(null), duration);
    },
    []
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Auth & health check
  const checkHealth = useCallback(async () => {
    try {
      const h = await api.health();
      setTeachingForms(h.teachingForms === true);
      setPtyAvailable(Boolean(h.ptyAvailable));
      setAuthRequired(Boolean(h.authRequired));
    } catch {
      // Unauthorized handler already flips authRequired on 401
    } finally {
      setHealthChecked(true);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthRequired(true);
      setHealthChecked(true);
      // Signed out: saved conversations must not outlive access to them.
      void clearCachedTranscripts();
    });
    void checkHealth();
    return () => setUnauthorizedHandler(null);
  }, [checkHealth]);

  // Persist font size
  useEffect(() => {
    window.localStorage.setItem('herdr-font-size', String(fontSize));
  }, [fontSize]);

  useEffect(() => {
    if (!desktopControls) {
      setTunnelModalOpen(false);
      return;
    }
    if (!healthChecked || authRequired) return;
    api
      .getTunnel()
      .then((status) => setTunnelStatus(status))
      .catch(() => {});
  }, [desktopControls, healthChecked, authRequired]);

  // Archive state: the hook's `archivedPaneIds` is the authoritative server list. Pending
  // user intents (latest per [machineId, paneId]) are an immutable Map, overlaid for display
  // until retired by: the server broadcast echoing their opId, settling of the latest REST
  // request, auto-restore, or close. The ref holds the same Map for synchronous checks.
  type ArchiveIntent = { opId: string; machineId: string; paneId: string; archived: boolean };
  const [archiveIntents, setArchiveIntents] = useState(() => new Map<string, ArchiveIntent>());
  const archiveIntentsRef = useRef(archiveIntents);
  const updateArchiveIntents = useCallback(
    (update: (next: Map<string, ArchiveIntent>) => void) => {
      const next = new Map(archiveIntentsRef.current);
      update(next);
      archiveIntentsRef.current = next;
      setArchiveIntents(next);
    },
    []
  );
  const retireArchiveIntent = useCallback(
    (key: string, opId?: string) => {
      const intent = archiveIntentsRef.current.get(key);
      if (!intent || (opId !== undefined && intent.opId !== opId)) return;
      updateArchiveIntents((next) => next.delete(key));
    },
    [updateArchiveIntents]
  );
  const handleArchiveAck = useCallback(
    (machineId: string, paneId: string, opId: string) =>
      retireArchiveIntent(JSON.stringify([machineId, paneId]), opId),
    [retireArchiveIntent]
  );

  const {
    socketState,
    herdrConnected,
    machines,
    activeMachineId,
    machineConnecting,
    machineError,
    snapshot,
    previews: rawPreviews,
    paneActivity,
    paneOutputs,
    archivedPaneIds,
    setArchivedPaneIds,
    lastAutoRestored,
    tunnelUrl,
    lastError,
    selectMachine,
    subscribePane,
    refreshSnapshot,
    recoverPane,
    sendKeys,
    sendText,
    sendPrompt,
  } = useHerdrSocket(healthChecked && !authRequired, push.endpoint, handleArchiveAck, notice => {
    // Both channels use the server's turn boundary, never raw status changes.
    if (push.subscribed || !push.isActive || !push.notificationSupported ||
        !document.hidden || Notification.permission !== 'granted') return;
    const blocked = notice.status === 'blocked';
    if (!(blocked ? push.prefs.notifyBlocked : push.prefs.notifyDone)) return;
    void navigator.setAppBadge?.().catch(() => {});
    try {
      const notification = new Notification(blocked ? 'Herdr · Input needed' : 'Herdr · Done', {
        silent: true,
        body: notice.title, icon: '/herdr-192.png', tag: 'herdr-' + notice.machineId + '-' + notice.paneId,
      });
      notification.onclick = () => {
        window.focus();
        navigateToPane(notice.machineId, notice.paneId);
        notification.close();
      };
    } catch {
      // Some standalone browsers only support service worker notifications.
    }
  });

  // Previews can end halfway through a footer after server-side truncation.
  const previews = useMemo(() => Object.fromEntries(
    Object.entries(rawPreviews).map(([id, text]) => [id, withoutMemoryFooter(text, true)])
  ), [rawPreviews]);

  const activeMachine = useMemo(
    () => machines.find((m) => m.id === activeMachineId) ?? null,
    [machines, activeMachineId]
  );
  const activeMachineLabel =
    activeMachine?.label ?? (activeMachineId === 'local' ? 'Local' : activeMachineId);

  const mergedPaneActivity = useMemo(() => {
    const merged: Record<string, number> = { ...paneActivity };
    const prefix = `${activeMachineId}:`;
    for (const [key, ts] of Object.entries(localPaneActivity)) {
      if (!key.startsWith(prefix)) continue;
      const paneId = key.slice(prefix.length);
      if (!paneId) continue;
      merged[paneId] = Math.max(merged[paneId] ?? 0, ts);
    }
    return merged;
  }, [paneActivity, localPaneActivity, activeMachineId]);

  const tunnelActive = Boolean(tunnelUrl || tunnelStatus?.running);

  const tabsById = useMemo(() => {
    const map = new Map<string, TabInfo>();
    for (const tab of snapshot?.tabs ?? []) map.set(tab.tab_id, tab);
    return map;
  }, [snapshot]);

  const activeMachineIdRef = useRef(activeMachineId);
  activeMachineIdRef.current = activeMachineId;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const tabsByIdRef = useRef(tabsById);
  tabsByIdRef.current = tabsById;

  const displayedArchivedPaneIds = useMemo(() => {
    const set = new Set(archivedPaneIds);
    let changed = false;
    for (const intent of archiveIntents.values()) {
      if (intent.machineId !== activeMachineId || set.has(intent.paneId) === intent.archived) {
        continue;
      }
      changed = true;
      if (intent.archived) set.add(intent.paneId);
      else set.delete(intent.paneId);
    }
    return changed ? [...set] : archivedPaneIds;
  }, [archivedPaneIds, archiveIntents, activeMachineId]);

  // Notify user when an archived pane is auto-restored because it became blocked
  useEffect(() => {
    if (!lastAutoRestored || lastAutoRestored.paneIds.length === 0) return;
    const panes = snapshotRef.current?.panes ?? [];
    const tabs = tabsByIdRef.current;
    const ids = lastAutoRestored.paneIds;
    // Auto-restore events arrive for the machine that is active right now.
    const originMachineId = activeMachineIdRef.current;
    // A server auto-restore is newer than any pending archive intent for those panes:
    // drop the intent so it neither hides the restore nor reconciles/rolls back later.
    for (const id of ids) retireArchiveIntent(JSON.stringify([originMachineId, id]));
    if (ids.length === 1) {
      const paneId = ids[0];
      const pane = panes.find((p) => p.pane_id === paneId);
      const title = pane ? getPaneTitle(pane, tabs.get(pane.tab_id)) : 'Session';
      showToast(`"${title}" needs input — restored from Archive`, {
        actionLabel: 'Open',
        durationMs: 4500,
        onAction: () => {
          if (activeMachineIdRef.current !== originMachineId) {
            // User switched machines since the toast appeared; go back to the origin pane.
            navigateToPaneRef.current(originMachineId, paneId);
            return;
          }
          setSelectedPaneId(paneId);
          setMobileScreen('session');
          setViewMode((cur) => (cur === 'tui' ? 'clean' : cur));
        },
      });
    } else {
      showToast(`${ids.length} sessions need input — restored from Archive`, {
        durationMs: 4500,
      });
    }
  }, [lastAutoRestored, showToast, retireArchiveIntent]);

  // Desktop follows focus. On a phone, never silently replace an open conversation.
  const lastTarget = useRef<{ machine: string; pane: string; terminal?: string; hadAgent: boolean } | null>(null);
  useEffect(() => {
    if (!snapshot) return;
    const panes = snapshot.panes;
    const selected = panes.find((p) => p.pane_id === selectedPaneId);
    const previous = lastTarget.current;
    const inSession = !desktopControls && mobileScreen === 'session';
    const hadAgent = Boolean(selected && snapshot.agents.some((a) => a.pane_id === selected.pane_id));
    const replaced = inSession && previous?.machine === activeMachineId && previous.pane === selected?.pane_id &&
      ((previous.terminal && selected.terminal_id && previous.terminal !== selected.terminal_id) ||
       (previous.hadAgent && !hadAgent));
    lastTarget.current = inSession && selected
      ? { machine: activeMachineId, pane: selected.pane_id, terminal: selected.terminal_id, hadAgent }
      : null;
    if (selected && !replaced) {
      if (pendingPaneRef.current?.paneId === selectedPaneId) {
        pendingPaneRef.current = null;
      }
      return;
    }
    if (
      selectedPaneId &&
      pendingPaneRef.current?.paneId === selectedPaneId &&
      (Date.now() < pendingPaneRef.current.expiresAt ||
        (inSession && newSession?.machine === activeMachineId && newSession.pane === selectedPaneId))
    ) {
      return;
    }
    if (inSession && selectedPaneId) {
      setSelectedPaneId(null);
      setViewMode('clean');
      setMobileScreen('list');
      showToast('Session no longer available');
      return;
    }
    const preferred =
      panes.find((p) => p.pane_id === snapshot?.focused_pane_id) ??
      panes.find((p) => p.focused) ??
      panes[0];
    setSelectedPaneId(preferred?.pane_id ?? null);
  }, [snapshot, selectedPaneId, desktopControls, mobileScreen, activeMachineId, newSession, showToast]);

  // Only expose a live teaching prompt, never the shell left after it exits.
  const teachingPane = useMemo(() => {
    if (activeMachineId !== 'local' || !snapshot) return;
    return findTeachingPane(snapshot, previews);
  }, [activeMachineId, snapshot, previews]);

  // An agent can exit while its shell, tab label and transcript remain.
  // Only filter discovery: a newly launched pane can open before detection.
  const listSnapshot = useMemo(() => {
    if (desktopControls || !snapshot) return snapshot;
    const agents = new Map(snapshot.agents.map((agent) => [agent.pane_id, agent]));
    const panes = snapshot.panes.filter((pane) => {
      const agent = agents.get(pane.pane_id);
      if (pane === teachingPane && !agent) return true;
      return agent && !agent.launch_pending && (!agent.terminal_id || !pane.terminal_id || agent.terminal_id === pane.terminal_id);
    });
    return { ...snapshot, panes };
  }, [desktopControls, snapshot, teachingPane]);

  const activePane = useMemo(() => {
    if (!selectedPaneId || !snapshot) return null;
    return snapshot.panes.find((p) => p.pane_id === selectedPaneId) ?? null;
  }, [selectedPaneId, snapshot]);

  const activeTab = activePane ? tabsById.get(activePane.tab_id) : undefined;
  const teachingView = activeMachineId === 'local' && activePane && !activePane.agent &&
    !activePane.agent_session && activeTab?.label === '教学反馈' && activeTab.pane_count === 1 &&
    snapshot?.workspaces.some(w => w.workspace_id === activePane.workspace_id && w.label === 'WorkAgent') &&
    (activePane === teachingPane || paneOutputs[activePane.pane_id]?.clean?.includes('WA-TEACH/1 '));
  const openingPaneId = newSession && newSession.machine === activeMachineId &&
    newSession.pane === selectedPaneId && mobileScreen === 'session' && viewMode === 'clean'
    ? newSession.pane : undefined;
  useEffect(() => {
    if (!openingPaneId) setNewSession(null);
  }, [openingPaneId]);
  const activeOutput = activePane ? paneOutputs[activePane.pane_id] : undefined;
  const activeChat = activeOutput?.chat ?? null;
  const codexQueued = activePane?.agent_status === 'working' &&
    (activeChat?.source === 'codex' || activePane.agent === 'codex') &&
    /^\s*(?:•\s*)?Messages to be submitted after next tool call\b/im.test(activeOutput?.clean ?? '');
  const activeCleanText = activePane
    ? (activeOutput?.clean ?? previews[activePane.pane_id] ?? '')
    : '';

  // Until the pane's first live output arrives, show the saved copy of its conversation, but only
  // if it came from the session the pane runs now (a pane id can be reused after a restart).
  const activeCacheKey = activePane ? transcriptCacheKey(activeMachineId, activePane.pane_id) : null;
  const activeRefAgent = activePane?.agent ?? '';
  const activeRefCwd = activePane?.cwd ?? '';
  const activeRefSession = activePane ? paneSessionRef(activePane) : '';
  const hasLiveOutput = Boolean(activeOutput);
  const [cachedTranscriptVersion, setCachedTranscriptVersion] = useState(0);
  const cachedChat = useMemo(() => {
    // Bumped once a copy has loaded from the device store, so read the memory copy again.
    void cachedTranscriptVersion;
    if (hasLiveOutput || !activeCacheKey) return null;
    const saved = peekCachedTranscript(activeCacheKey);
    const current = { agent: activeRefAgent, cwd: activeRefCwd, session: activeRefSession };
    if (saved?.chat.source === 'codex' &&
        (!activeRefSession || saved.ref?.session !== activeRefSession || saved.chat.sessionId !== activeRefSession)) {
      return null;
    }
    return saved && cachedTranscriptFits(saved.ref, current) ? saved.chat : null;
  }, [hasLiveOutput, activeCacheKey, activeRefAgent, activeRefCwd, activeRefSession, cachedTranscriptVersion]);
  const displayedChat = useMemo(() => {
    const chat = activeChat ?? cachedChat;
    if (chat?.source !== 'codex') return chat;
    const messages = chat.messages.map((message) => {
      if (message.role !== 'assistant') return message;
      const text = withoutMemoryFooter(message.text);
      return text === message.text ? message : { ...message, text };
    });
    return { ...chat, messages };
  }, [activeChat, cachedChat]);

  useEffect(() => {
    if (!activeCacheKey || hasLiveOutput || peekCachedTranscript(activeCacheKey)) return;
    let cancelled = false;
    void loadCachedTranscript(activeCacheKey).then((record) => {
      if (!cancelled && record) setCachedTranscriptVersion((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [activeCacheKey, hasLiveOutput]);

  useEffect(() => {
    if (!activeCacheKey) return;
    if (activeChat) {
      saveCachedTranscript(activeCacheKey, activeChat, {
        agent: activeRefAgent,
        cwd: activeRefCwd,
        session: activeRefSession,
      });
    } else if (hasLiveOutput) {
      // The live view says this pane shows no conversation now (e.g. a brand-new session):
      // a saved copy would be an older conversation, so it must not flash up next time.
      forgetCachedTranscript(activeCacheKey);
    }
  }, [activeCacheKey, activeChat, hasLiveOutput, activeRefAgent, activeRefCwd, activeRefSession]);

  // A finger resting on a session card fetches its transcript before the tap opens it.
  const prefetchRef = useRef({ inFlight: 0, lastAt: new Map<string, number>() });
  const paneOutputsRef = useRef(paneOutputs);
  paneOutputsRef.current = paneOutputs;
  const handlePrefetchPane = useCallback((paneId: string) => {
    const machineId = activeMachineIdRef.current;
    const key = transcriptCacheKey(machineId, paneId);
    const state = prefetchRef.current;
    const now = Date.now();
    if (paneOutputsRef.current[paneId]?.chat) return;
    if (state.inFlight >= 2 || now - (state.lastAt.get(key) ?? 0) < 5000) return;
    state.lastAt.set(key, now);
    state.inFlight += 1;
    void api
      .getPaneMessages(paneId, machineId)
      .then(({ chat }) => {
        // The live transcript may have arrived meanwhile: it is newer, keep it.
        if (activeMachineIdRef.current !== machineId || paneOutputsRef.current[paneId]?.chat) return;
        if (chat && chat.messages.length > 0) {
          const pane = snapshotRef.current?.panes.find((p) => p.pane_id === paneId);
          saveCachedTranscript(key, chat, {
            agent: pane?.agent ?? '',
            cwd: pane?.cwd ?? '',
            session: pane ? paneSessionRef(pane) : '',
          });
          setCachedTranscriptVersion((v) => v + 1);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        state.inFlight -= 1;
      });
  }, []);

  // Tool logs and the terminal viewport can quote images from unrelated turns.
  const chatMessages = viewMode === 'clean' ? displayedChat?.messages : undefined;
  const imageScanText = useMemo(() => {
    if (viewMode === 'tui') return '';
    return chatMessages?.length ? chatMessages.map(m => m.text).join('\n') : activeCleanText;
  }, [viewMode, chatMessages, activeCleanText]);

  const detectedImages = useDetectedImages(
    imageScanText,
    viewMode === 'tui' ? undefined : activePane?.cwd,
    viewMode === 'tui' || chatMessages?.length ? undefined : activeOutput?.inlineImages
  );

  // Reset lightbox when switching panes; clamp if detected images shrink
  useEffect(() => {
    setLightboxIndex(null);
  }, [selectedPaneId]);

  useEffect(() => {
    setLightboxIndex((cur) => {
      if (cur === null) return null;
      if (detectedImages.length === 0) return null;
      return Math.min(cur, detectedImages.length - 1);
    });
  }, [detectedImages.length]);

  const handleOpenImage = useCallback(
    (img: DetectedImage) => {
      const idx = detectedImages.findIndex((item) => item.id === img.id);
      if (idx >= 0) {
        setLightboxIndex(idx);
      }
    },
    [detectedImages]
  );

  // Subscribe to active pane output when in Chat or Term view
  useEffect(() => {
    if (viewMode === 'tui' || !selectedPaneId || (!desktopControls && mobileScreen === 'list')) {
      subscribePane(null);
      return;
    }
    subscribePane(selectedPaneId, 500);
  }, [activeMachineId, selectedPaneId, viewMode, subscribePane, desktopControls, mobileScreen]);

  // Cmd/Ctrl+K quick switcher shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSwitcherOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const menuRef = useRef<HTMLDivElement>(null);

  // Close dropdown menu on outside click / Escape
  useEffect(() => {
    if (!menuOpen) return;
    if (!desktopControls) {
      setMenuOpen(false);
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) {
        return;
      }
      setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen, desktopControls]);

  const lastHandledNavIdRef = useRef<string | null>(null);

  const navigateToPane = useCallback(
    (machineId?: string, paneId?: string) => {
      const targetMachine = machineId?.trim();
      const targetPane = paneId?.trim();

      // Dismiss any open modal/overlay so the user lands directly on the target session
      setMenuOpen(false);
      setNewModalOpen(false);
      setNotificationsModalOpen(false);
      setSwitcherOpen(false);
      setTunnelModalOpen(false);
      setLightboxIndex(null);

      const switchingMachine = Boolean(targetMachine && targetMachine !== activeMachineId);
      if (switchingMachine && targetMachine) {
        selectMachine(targetMachine);
      }

      if (targetPane) {
        pendingPaneRef.current = { paneId: targetPane, expiresAt: Date.now() + 15000 };
        setSelectedPaneId(targetPane);
        setMobileScreen('session');
        setViewMode('clean');
        if (!switchingMachine) {
          refreshSnapshot();
        }
      } else if (switchingMachine) {
        pendingPaneRef.current = null;
        setSelectedPaneId(null);
        setMobileScreen('list');
      }
    },
    [activeMachineId, selectMachine, refreshSnapshot]
  );

  const navigateToPaneRef = useRef(navigateToPane);
  navigateToPaneRef.current = navigateToPane;

  const consumePendingNavCache = useCallback(async () => {
    if (typeof caches === 'undefined') return;
    try {
      const cache = await caches.open('herdr-nav-v1');
      const cached = await cache.match('/__herdr_pending_nav');
      if (!cached) return;
      await cache.delete('/__herdr_pending_nav');

      const data = (await cached.json()) as {
        id?: string;
        machineId?: string;
        paneId?: string;
        ts?: number;
      };
      if (!data) return;
      if (typeof data.ts === 'number' && Date.now() - data.ts > 60_000) return;
      if (data.id && lastHandledNavIdRef.current === data.id) return;
      if (data.id) {
        lastHandledNavIdRef.current = data.id;
      }
      if (data.machineId || data.paneId) {
        navigateToPaneRef.current(data.machineId, data.paneId);
      }
    } catch {
      // Cache Storage unavailable or malformed
    }
  }, []);

  const clearPendingNavCache = useCallback(() => {
    if (typeof caches === 'undefined') return;
    void caches
      .open('herdr-nav-v1')
      .then((cache) => cache.delete('/__herdr_pending_nav'))
      .catch(() => {});
  }, []);

  // Listen for push notification click deep-links via:
  // 1) Service Worker postMessage
  // 2) BroadcastChannel ('herdr-nav')
  // 3) Cache Storage ('herdr-nav-v1') on visibilitychange / focus / pageshow (iOS PWA wake)
  useEffect(() => {
    const handleNavPayload = (data: unknown) => {
      const payload = data as
        | { type?: string; id?: string; machineId?: string; paneId?: string }
        | undefined;
      if (payload?.type !== 'OPEN_PANE') return;
      if (payload.id && lastHandledNavIdRef.current === payload.id) return;
      if (payload.id) {
        lastHandledNavIdRef.current = payload.id;
      }
      clearPendingNavCache();
      navigateToPaneRef.current(payload.machineId, payload.paneId);
    };

    const handleSwMessage = (event: MessageEvent) => {
      handleNavPayload(event.data);
    };

    const hasSw = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
    if (hasSw) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }

    let bc: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        bc = new BroadcastChannel('herdr-nav');
        bc.onmessage = (event) => handleNavPayload(event.data);
      } catch {
        bc = null;
      }
    }

    const wakeTimers: number[] = [];
    const scheduleConsumePendingNav = () => {
      void consumePendingNavCache();
      // Retry shortly after wake in case iOS foregrounded the PWA before sw.js finished cache.put()
      wakeTimers.push(window.setTimeout(() => void consumePendingNavCache(), 250));
      wakeTimers.push(window.setTimeout(() => void consumePendingNavCache(), 700));
    };

    const handleWake = () => {
      if (document.visibilityState === 'visible') {
        void navigator.clearAppBadge?.().catch(() => {});
        scheduleConsumePendingNav();
      }
    };

    if (hasSw) {
      void navigator.serviceWorker
        .getRegistration('/sw.js')
        .then((reg) => reg?.update())
        .catch(() => {});
    }

    if (document.visibilityState === 'visible') void navigator.clearAppBadge?.().catch(() => {});
    document.addEventListener('visibilitychange', handleWake);
    window.addEventListener('focus', handleWake);
    window.addEventListener('pageshow', handleWake);

    return () => {
      for (const t of wakeTimers) {
        window.clearTimeout(t);
      }
      if (hasSw) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
      if (bc) {
        bc.close();
      }
      document.removeEventListener('visibilitychange', handleWake);
      window.removeEventListener('focus', handleWake);
      window.removeEventListener('pageshow', handleWake);
    };
  }, [consumePendingNavCache, clearPendingNavCache]);

  // Read initial ?machine=...&pane=... deep-link params AND any pending Cache Storage nav
  useEffect(() => {
    if (!healthChecked || authRequired || deepLinkConsumedRef.current) return;
    deepLinkConsumedRef.current = true;

    const params = new URLSearchParams(window.location.search);
    const machineParam = params.get('machine') ?? undefined;
    const paneParam = params.get('pane') ?? undefined;

    if (machineParam || paneParam) {
      clearPendingNavCache();
      navigateToPaneRef.current(machineParam, paneParam);
      params.delete('machine');
      params.delete('pane');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
    } else {
      void consumePendingNavCache();
    }
  }, [healthChecked, authRequired, consumePendingNavCache, clearPendingNavCache]);

  const handleSelectMachine = useCallback(
    (machineId: string) => {
      const switching = machineId !== activeMachineId;
      selectMachine(machineId);
      if (switching) {
        pendingPaneRef.current = null;
        setSelectedPaneId(null);
        setLightboxIndex(null);
        setMobileScreen('list');
      }
    },
    [activeMachineId, selectMachine]
  );

  const handleSelectPane = useCallback((paneId: string) => {
    setSelectedPaneId(paneId);
    setMobileScreen('session');
    setViewMode((cur) => (cur === 'tui' ? 'clean' : cur));
  }, []);

  const handleOpenRawTui = useCallback((paneId?: string) => {
    if (paneId) setSelectedPaneId(paneId);
    setMenuOpen(false);
    if (activeMachineId !== 'local') setTuiMode('herdr');
    else if (paneId) setTuiMode('pane');
    else setTuiMode(desktopControls ? 'herdr' : 'shell');
    setViewMode('tui');
    setMobileScreen('session');
  }, [activeMachineId, desktopControls]);

  const handleOpenNewModal = useCallback((workspaceId?: string) => {
    setNewModalWorkspaceId(workspaceId ?? null);
    setNewModalOpen(true);
  }, []);

  const handleArchivePane = useCallback(
    (pane: PaneInfo, archived: boolean) => {
      // Capture the originating machine, pane ID and title now so a later Undo
      // targets the same pane even after the user switches machines.
      const machineId = activeMachineIdRef.current;
      const paneId = pane.pane_id;
      const title = getPaneTitle(pane, tabsByIdRef.current.get(pane.tab_id));
      const targetKey = JSON.stringify([machineId, paneId]);

      const apply = async (next: boolean): Promise<void> => {
        // Ephemeral unique operation ID; the server echoes it on the matching broadcast.
        const opId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        updateArchiveIntents((intents) =>
          intents.set(targetKey, { opId, machineId, paneId, archived: next })
        );
        // False once superseded, acknowledged by its broadcast, or cancelled.
        const isLatest = () => archiveIntentsRef.current.get(targetKey)?.opId === opId;

        showToast(next ? `Archived "${title}"` : `Restored "${title}"`, {
          actionLabel: 'Undo',
          durationMs: 4000,
          onAction: () => {
            void apply(!next);
          },
        });

        try {
          const res = await api.setPaneArchived(paneId, next, machineId, opId);
          // Latest, unacknowledged intent succeeded: its broadcast was missed (socket down or
          // older server), so reconcile only this target from the reply.
          if (
            isLatest() &&
            activeMachineIdRef.current === machineId &&
            Array.isArray(res.archivedPaneIds)
          ) {
            const serverArchived = res.archivedPaneIds.includes(paneId);
            setArchivedPaneIds((prev) =>
              prev.includes(paneId) === serverArchived
                ? prev
                : serverArchived
                  ? [...prev, paneId]
                  : prev.filter((id) => id !== paneId)
            );
          }
        } catch {
          if (isLatest()) showToast('Failed to update archive');
        } finally {
          // Settling the latest intent drops its overlay; on failure this reverts the
          // pane to the authoritative server state.
          retireArchiveIntent(targetKey, opId);
        }
      };

      return apply(archived);
    },
    [retireArchiveIntent, setArchivedPaneIds, showToast, updateArchiveIntents]
  );

  const handleRenamePane = useCallback(
    async (pane: PaneInfo, label: string) => {
      await api.renamePane(pane.pane_id, label, pane.tab_id, activeMachineId);
      refreshSnapshot();
      showToast('Renamed');
    },
    [activeMachineId, refreshSnapshot, showToast]
  );

  const handleFocusPaneDesktop = useCallback(
    async (pane: PaneInfo) => {
      await api.focusPane(pane.pane_id, activeMachineId);
      showToast(
        activeMachineId !== 'local' ? `Focused on ${activeMachineLabel}` : 'Focused on desktop'
      );
    },
    [activeMachineId, activeMachineLabel, showToast]
  );

  const selectedPaneIdRef = useRef(selectedPaneId);
  selectedPaneIdRef.current = selectedPaneId;

  // Throws on failure so callers can surface the error. After the (possibly slow)
  // response, only touch UI state if the user is still on the originating machine,
  // and only leave the session view if the closed pane is still the selected one.
  const handleCloseSpecificPane = useCallback(
    async (pane: PaneInfo) => {
      const machineId = activeMachineIdRef.current;
      const paneId = pane.pane_id;
      const terminalId = pane.terminal_id;
      await api.closePane(paneId, machineId);
      // Confirmed close: forget the original terminal's draft even if the user has since
      // switched machines (pane IDs can be reused by a replacement terminal).
      composerRef.current?.discardDraft(machineId, paneId, terminalId);
      if (activeMachineIdRef.current === machineId) {
        // A newer terminal may already occupy the same pane ID; leave its UI state alone.
        const current = snapshotRef.current?.panes.find((p) => p.pane_id === paneId);
        const replaced = Boolean(terminalId && current && current.terminal_id !== terminalId);
        if (!replaced) {
          retireArchiveIntent(JSON.stringify([machineId, paneId]));
          setArchivedPaneIds((prev) => prev.filter((id) => id !== paneId));
          if (selectedPaneIdRef.current === paneId) {
            setSelectedPaneId(null);
            setMobileScreen('list');
          }
        }
        refreshSnapshot();
      } else {
        retireArchiveIntent(JSON.stringify([machineId, paneId]));
      }
      showToast('Session closed');
    },
    [retireArchiveIntent, refreshSnapshot, setArchivedPaneIds, showToast]
  );

  const copyText = useCallback(async (content: string, success: string) => {
    if (!content) {
      showToast('Nothing to copy yet');
      return;
    }
    try {
      await navigator.clipboard.writeText(content);
      showToast(success);
    } catch {
      showToast('Clipboard unavailable');
    }
  }, [showToast]);

  const handleFocusDesktop = useCallback(async () => {
    if (!activePane) return;
    setMenuOpen(false);
    try {
      await api.focusPane(activePane.pane_id, activeMachineId);
      showToast(
        activeMachineId !== 'local' ? `Focused on ${activeMachineLabel}` : 'Focused on desktop'
      );
    } catch {
      showToast('Failed to focus pane');
    }
  }, [activePane, activeMachineId, activeMachineLabel, showToast]);

  const handleSplitQuick = useCallback(
    async (direction: 'right' | 'down') => {
      if (!activePane) return;
      setMenuOpen(false);
      try {
        const res = await api.splitPane(
          activePane.pane_id,
          { direction, focus: true },
          activeMachineId
        );
        refreshSnapshot();
        if (res.paneId) {
          setSelectedPaneId(res.paneId);
        }
        showToast(`Split ${direction}`);
      } catch {
        showToast('Failed to split pane');
      }
    },
    [activePane, activeMachineId, refreshSnapshot, showToast]
  );

  // In-session menu Close Pane needs a second tap; dismissing the menu or any
  // target change (including A -> B -> A, or a replacement terminal reusing the
  // pane ID) disarms it.
  const [closeArmed, setCloseArmed] = useState(false);
  useEffect(() => {
    setCloseArmed(false);
  }, [menuOpen, activeMachineId, activePane?.pane_id, activePane?.terminal_id]);

  const handleClosePane = useCallback(async () => {
    if (!activePane) return;
    setMenuOpen(false);
    try {
      await handleCloseSpecificPane(activePane);
    } catch {
      showToast('Failed to close pane');
    }
  }, [activePane, handleCloseSpecificPane, showToast]);

  const handleSendPrompt = useCallback(
    async (text: string, opts?: { onlyWhenReady?: boolean }) => {
      if (!activePane) throw new Error('Session no longer available');
      const paneKey = `${activeMachineId}:${activePane.pane_id}`;
      const trimmed = text.trim();
      const expected = activePane.agent || launchedAgents[paneKey] || activeChat?.source;
      // Goal progress belongs to the conversation. Let real dialogs be auto-detected.
      const inlineCommand = /^\/(?:btw|side)(?:\s|$)/i.test(trimmed) ||
        ((expected === 'codex' || expected === 'claude') && /^\/goal(?:\s|$)/i.test(trimmed));
      const slashCommand = trimmed.startsWith('/') && !inlineCommand
        ? { command: trimmed.split(/\s+/)[0] || trimmed, sentAt: Date.now(), baselineClean: activeCleanText }
        : null;
      if (slashCommand) {
        setActiveSlashCommands((prev) => ({ ...prev, [paneKey]: slashCommand }));
      } else {
        setActiveSlashCommands((prev) => {
          if (!prev[paneKey]) return prev;
          const next = { ...prev };
          delete next[paneKey];
          return next;
        });
      }
      try {
        await sendPrompt(activePane.pane_id, text, undefined, opts?.onlyWhenReady,
          expected === 'codex' || expected === 'claude' ? expected : undefined,
          activeChat?.sideChat ? activeChat.sessionId : undefined);
        recordPaneInteraction(activeMachineId, activePane.pane_id);
      } catch (err) {
        // Nothing reached the agent: stop waiting for this command's output (unless a newer one came).
        if (slashCommand) {
          setActiveSlashCommands((prev) => {
            if (prev[paneKey] !== slashCommand) return prev;
            const next = { ...prev };
            delete next[paneKey];
            return next;
          });
        }
        throw err;
      }
    },
    [activePane, activeMachineId, activeCleanText, recordPaneInteraction, sendPrompt, launchedAgents, activeChat]
  );

  const handleDismissSlashCommand = useCallback(() => {
    if (!activePane) return;
    const paneKey = `${activeMachineId}:${activePane.pane_id}`;
    setActiveSlashCommands((prev) => {
      if (!prev[paneKey]) return prev;
      const next = { ...prev };
      delete next[paneKey];
      return next;
    });
  }, [activePane, activeMachineId]);

  const handleSendKeys = useCallback(
    async (keys: string[]) => {
      if (!activePane) return;
      recordPaneInteraction(activeMachineId, activePane.pane_id);
      await sendKeys(activePane.pane_id, keys);
    },
    [activePane, activeMachineId, recordPaneInteraction, sendKeys]
  );

  const handleSendText = useCallback(
    async (text: string) => {
      if (!activePane) return;
      recordPaneInteraction(activeMachineId, activePane.pane_id);
      await sendText(activePane.pane_id, text);
    },
    [activePane, activeMachineId, recordPaneInteraction, sendText]
  );

  const activePaneId = activePane?.pane_id ?? null;
  // Throws when the computer cannot be reached, so a menu answer can say so instead of guessing.
  const handleReadActivePaneText = useCallback(async (): Promise<string | null> => {
    if (!activePaneId) return null;
    const { text } = await api.readPaneVisibleText(activePaneId, activeMachineId);
    return typeof text === 'string' ? text : null;
  }, [activePaneId, activeMachineId]);

  const handleSendRawInput = useCallback((data: string): boolean => {
    return rawTuiRef.current?.sendInput(data) ?? false;
  }, []);

  const handleMobileTerminalTap = useCallback(() => {
    composerRef.current?.focusInput();
  }, []);

  const backToSessions = () => {
    setViewMode('clean');
    setMobileScreen('list');
  };
  const [switchingChat, setSwitchingChat] = useState(false);
  const localCodex = viewMode === 'clean' && activeMachineId === 'local' && activeChat?.source === 'codex';
  const inSideChat = localCodex && activeChat.sideChat;
  const canResumeSide = localCodex && !inSideChat && /ctrl\s*\+\s*\/\s+for side\b/i.test(activeCleanText);
  const switchChat = async (target: 'main' | 'side' | 'close') => {
    if (!activePane || !activeChat || switchingChat) return;
    setSwitchingChat(true);
    try {
      await api.switchCodexChat(activePane.pane_id, activeChat.sessionId, target);
      refreshSnapshot();
    } catch {
      showToast('Could not confirm the switch. Check Terminal.');
    } finally {
      setSwitchingChat(false);
    }
  };
  const backFromChat = inSideChat ? () => void switchChat('main') : backToSessions;
  const listRef = useRef<HTMLElement>(null);
  const sessionSwipe = useSwipeBack(
    viewMode === 'tui' && activePane ? () => setViewMode('clean') : backFromChat,
    mobileScreen === 'session' && viewMode === 'clean' && !inSideChat ? listRef : undefined,
  );

  if (!healthChecked) {
    return (
      <div className="app-shell flex items-center justify-center bg-canvas">
        <div className="flex flex-col items-center gap-3">
          <img
            src="/icon.svg"
            alt="Herdr"
            className="h-12 w-12 animate-pulse rounded-2xl border border-line"
          />
          <span className="text-xs text-muted">Connecting to Herdr…</span>
        </div>
      </div>
    );
  }

  if (authRequired) {
    return (
      <AuthGate
        onAuthenticated={() => {
          setAuthRequired(false);
          void checkHealth();
        }}
      />
    );
  }

  const activeTitle = activePane ? getPaneTitle(activePane, activeTab) : 'Connecting to session…';
  const activeStatus = activePane ? getStatusMeta(activePane.agent_status) : null;
  const activeFolder = activePane ? basenamePath(activePane.cwd) : '';
  // herdr can show one pane on its own only on this computer.
  const tuiPaneId = activeMachineId === 'local' ? (activePane?.pane_id ?? null) : null;
  const showSessionDetails = viewMode !== 'tui' || (tuiMode === 'pane' && Boolean(tuiPaneId));
  // On desktop, the Terminal tab opens the same live session view as the phone, so it scrolls
  // the session's full history. Remote machines can't stream a pane, so they keep the snapshot view.
  const isLiveTerminal =
    desktopControls && Boolean(activePane) && viewMode === 'tui' && tuiMode === 'pane' && Boolean(tuiPaneId);
  // Not a hook: App returns early above for some screens.
  const openTerminalTab = () => {
    if (tuiPaneId) handleOpenRawTui(tuiPaneId);
    else setViewMode('terminal');
  };
  const isViewTabActive = (id: ViewMode) =>
    viewMode === id || (id === 'terminal' && isLiveTerminal);

  return (
    <div className="app-shell flex bg-canvas text-ink">
      {/* Left Sidebar (Desktop) / Full-Screen Home Feed (Mobile when mobileScreen === 'list') */}
      <aside
        ref={listRef}
        inert={!desktopControls && mobileScreen !== 'list'}
        className={`h-full shrink-0 border-r border-line ${
          desktopControls
            ? sidebarOpen ? 'flex w-[320px] lg:w-[348px]' : 'hidden'
            : mobileScreen === 'list' ? 'flex w-full' : 'hidden'
        }`}
      >
        <SessionList
          snapshot={listSnapshot}
          previews={previews}
          paneActivity={mergedPaneActivity}
          selectedPaneId={selectedPaneId}
          archivedPaneIds={displayedArchivedPaneIds}
          socketState={socketState}
          herdrConnected={herdrConnected}
          machines={machines}
          activeMachineId={activeMachineId}
          machineConnecting={machineConnecting}
          machineError={machineError}
          tunnelActive={tunnelActive}
          notificationsEnabled={push.isActive}
          onSelectMachine={handleSelectMachine}
          onSelectPane={handleSelectPane}
          onArchivePane={handleArchivePane}
          onRenamePane={handleRenamePane}
          onFocusPaneDesktop={handleFocusPaneDesktop}
          onClosePane={handleCloseSpecificPane}
          onOpenTunnel={() => setTunnelModalOpen(true)}
          onOpenNewModal={handleOpenNewModal}
          onOpenNotifications={() => setNotificationsModalOpen(true)}
          onOpenRawTui={ptyAvailable ? handleOpenRawTui : undefined}
          onPrefetchPane={handlePrefetchPane}
        />
      </aside>

      {/* Main Session Workspace */}
      <main
        {...sessionSwipe}
        className={`${
          desktopControls || mobileScreen === 'session' ? 'flex' : 'hidden'
        } relative min-w-0 flex-1 flex-col overflow-hidden bg-canvas`}
      >
        {/* Compact 44px Native iOS Frosted Header (overlays Chat so prose scrolls seamlessly beneath status bar) */}
        <header
          className={`ios-glass-header pt-safe z-30 border-b border-line px-2 sm:px-3.5 ${
            viewMode === 'clean' && activePane && !teachingView
              ? 'absolute inset-x-0 top-0'
              : 'relative shrink-0'
          }`}
        >
          <div className="flex h-11 items-center justify-between gap-2 sm:h-12">
            {/* Left: Back (mobile) / Sidebar toggle (desktop) + Session title */}
            <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={backFromChat}
                hidden={desktopControls && !inSideChat}
                disabled={switchingChat}
                aria-label={inSideChat ? 'Back to main chat' : 'Back to sessions'}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-body transition-colors hover:bg-zinc-100 active:scale-95"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>

              <button
                type="button"
                onClick={() => setSidebarOpen((v) => !v)}
                hidden={!desktopControls}
                aria-label="Toggle sidebar"
                title="Toggle sidebar"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-line bg-white text-muted transition-colors hover:border-zinc-300 hover:text-ink"
              >
                <PanelLeft className="h-4 w-4" />
              </button>

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  {desktopControls && activeStatus && showSessionDetails && (
                    <span
                      title={activeStatus.label}
                      className={`h-2 w-2 shrink-0 rounded-full ${activeStatus.dotClass} ${
                        activeStatus.pulse ? 'animate-pulse' : ''
                      }`}
                    />
                  )}
                  <h2 className="truncate text-[14.5px] font-semibold tracking-tight text-ink">
                    {inSideChat ? 'Side chat' : showSessionDetails ? activeTitle : tuiMode === 'shell' ? 'Shell' : 'Herdr TUI'}
                  </h2>
                  {inSideChat && (
                    <button
                      type="button"
                      aria-label="Close side chat"
                      disabled={switchingChat}
                      onClick={() => void switchChat('close')}
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-muted active:bg-subtle"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                  {activeMachineId !== 'local' && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-sky-400/30 bg-sky-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-sky-800">
                      <Server className="h-2.5 w-2.5 shrink-0" />
                      <span className="max-w-[72px] truncate">{activeMachineLabel}</span>
                    </span>
                  )}
                </div>
                {desktopControls && showSessionDetails && (activeFolder || activeStatus) && (
                  <p className="truncate text-[11px] text-muted">
                    {activeFolder && activeStatus && activeStatus.status !== 'unknown'
                      ? `${activeFolder} / ${activeStatus.label}`
                      : activeFolder || activeStatus?.label}
                  </p>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {canResumeSide && (
                <button
                  type="button"
                  disabled={switchingChat}
                  onClick={() => void switchChat('side')}
                  className="h-11 px-1 text-sm font-medium text-accent active:bg-subtle"
                >
                  Side chat
                </button>
              )}
              {teachingView ? null : !desktopControls && tuiPaneId ? (
                <button
                  type="button"
                  aria-label={viewMode === 'tui' ? 'Back to chat' : 'Open terminal'}
                  onClick={() => viewMode === 'tui' ? setViewMode('clean') : handleOpenRawTui(tuiPaneId)}
                  className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl px-2 text-sm font-medium text-accent active:bg-subtle"
                >
                  {viewMode === 'tui' ? (
                    <><MessageSquare aria-hidden className="h-4 w-4" />Chat</>
                  ) : (
                    <><Terminal aria-hidden className="h-4 w-4" />Terminal</>
                  )}
                </button>
              ) : viewMode === 'tui' && !isLiveTerminal ? (
                <button
                  type="button"
                  onClick={() => setViewMode('clean')}
                  className="h-10 px-2 text-sm font-medium text-accent"
                >
                  {activePane ? 'Back to chat' : 'Exit terminal'}
                </button>
              ) : desktopControls && activePane && (
                <div className="inline-flex rounded-xl border border-line bg-white p-0.5">
                  {VIEW_MODES.map(({ id, label }) => (
                    <button
                      key={id}
                      aria-pressed={isViewTabActive(id)}
                      type="button"
                      onClick={() => (id === 'terminal' ? openTerminalTab() : setViewMode(id))}
                      className={`h-8 rounded-lg px-2.5 text-xs font-medium sm:px-3 ${
                        isViewTabActive(id) ? 'bg-accent text-white' : 'text-muted hover:text-ink'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}

              {/* Desktop Quick Switcher Button */}
              <button
                type="button"
                onClick={() => setSwitcherOpen(true)}
                hidden={!desktopControls}
                title="Quick Switcher (Ctrl/Cmd+K)"
                className="hidden h-9 items-center gap-1 rounded-xl border border-line bg-white px-2.5 text-xs text-muted transition-colors hover:border-zinc-300 hover:text-ink lg:inline-flex"
              >
                <Command className="h-3.5 w-3.5" />
                <span>K</span>
              </button>

              {desktopControls && (
                <div ref={menuRef} className="relative">
                  <button
                    type="button"
                    onClick={() => setMenuOpen((v) => !v)}
                    aria-label="Session actions"
                    aria-expanded={menuOpen}
                    className={`flex h-9 w-9 items-center justify-center rounded-xl border transition-all active:scale-95 ${
                      menuOpen
                        ? 'border-line bg-subtle text-ink'
                        : 'border-line bg-white text-body hover:border-zinc-300 hover:text-ink'
                    }`}
                  >
                    <MoreHorizontal className="h-4.5 w-4.5" />
                  </button>

                  {menuOpen && (
                    <div className="absolute right-0 z-50 mt-2 max-h-[calc(var(--app-height)-var(--safe-top-effective)-5rem)] w-60 overflow-y-auto rounded-2xl border border-line bg-white p-1.5 shadow-lg">
                      {viewMode !== 'tui' && (tuiPaneId || ptyAvailable) && (
                        <button
                          type="button"
                          onClick={() => handleOpenRawTui(tuiPaneId ?? undefined)}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs hover:bg-zinc-100"
                        >
                          <Terminal className="h-4 w-4 shrink-0 text-muted" />
                          <span>
                            <span className="block font-medium text-ink">
                              {tuiPaneId ? 'Control this terminal' : 'Open full Herdr'}
                            </span>
                            {tuiPaneId && <span className="text-muted">Resizes the pane until you leave</span>}
                          </span>
                        </button>
                      )}
                      {viewMode !== 'clean' && (
                        <label className="flex min-h-10 items-center justify-between px-2.5 text-xs text-body">
                          Horizontal scrolling
                          <input
                            type="checkbox"
                            checked={wideTerminal}
                            onChange={(e) => setWideTerminal(e.target.checked)}
                            className="h-4 w-4 accent-accent"
                          />
                        </label>
                      )}
                      <div className="flex items-center justify-between rounded-xl px-2.5 py-2 text-xs text-body">
                        <span>Font size</span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            aria-label="Decrease font size"
                            onClick={() => setDisplayFontSize((s) => Math.max(10, s - 1))}
                            className="flex h-7 w-7 items-center justify-center rounded-lg border border-line bg-subtle hover:bg-zinc-100"
                          >
                            <Minus className="h-3.5 w-3.5" />
                          </button>
                          <span className="w-7 text-center font-mono text-xs">{displayFontSize}</span>
                          <button
                            type="button"
                            aria-label="Increase font size"
                            onClick={() => setDisplayFontSize((s) => Math.min(18, s + 1))}
                            className="flex h-7 w-7 items-center justify-center rounded-lg border border-line bg-subtle hover:bg-zinc-100"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="my-1 h-px bg-subtle" />

                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          handleOpenNewModal();
                        }}
                        className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-ink hover:bg-zinc-100"
                      >
                        <Plus className="h-3.5 w-3.5 text-muted" />
                        <span>New Session</span>
                      </button>

                      {activePane && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setMenuOpen(false);
                              void copyText(formatTranscriptForCopy(displayedChat, activeCleanText).trim(), 'Conversation copied');
                            }}
                            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-ink hover:bg-zinc-100"
                          >
                            <Copy className="h-3.5 w-3.5 text-muted" />
                            <span>Copy conversation</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleFocusDesktop()}
                            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-ink hover:bg-zinc-100"
                          >
                            <Monitor className="h-3.5 w-3.5 text-muted" />
                            <span>Focus on Desktop</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSplitQuick('right')}
                            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-ink hover:bg-zinc-100"
                          >
                            <Columns2 className="h-3.5 w-3.5 text-muted" />
                            <span>Split Right</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSplitQuick('down')}
                            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-ink hover:bg-zinc-100"
                          >
                            <Rows2 className="h-3.5 w-3.5 text-muted" />
                            <span>Split Down</span>
                          </button>
                        </>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          setNotificationsModalOpen(true);
                        }}
                        className="flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-ink hover:bg-zinc-100"
                      >
                        <span className="flex items-center gap-2.5">
                          <Bell className="h-3.5 w-3.5 text-muted" />
                          <span>Notifications</span>
                        </span>
                        {push.isActive && <span className="h-2 w-2 rounded-full bg-emerald-400" />}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          setTunnelModalOpen(true);
                        }}
                        className="flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-left text-xs font-medium text-ink hover:bg-zinc-100"
                      >
                        <span className="flex items-center gap-2.5">
                          <Globe className="h-3.5 w-3.5 text-muted" />
                          <span>Tunnel & QR</span>
                        </span>
                        {tunnelActive && <span className="h-2 w-2 rounded-full bg-emerald-400" />}
                      </button>
                      {activePane && viewMode !== 'tui' && (
                        <>
                          <div className="my-1 h-px bg-subtle" />
                          <button
                            type="button"
                            onClick={() => {
                              if (closeArmed) void handleClosePane();
                              else setCloseArmed(true);
                            }}
                            className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left text-xs font-medium hover:bg-rose-500/15 ${
                              closeArmed ? 'bg-rose-500/20 text-rose-800' : 'text-rose-800'
                            }`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span>{closeArmed ? 'Tap again to terminate terminal' : 'Close Pane'}</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Subtle error banner if backend reports an error */}
        {lastError && (
          <div
            className={`z-20 shrink-0 border-b border-rose-500/20 bg-rose-500/10 px-3.5 py-1.5 text-xs text-rose-800 ${
              viewMode === 'clean' && activePane
                ? 'mt-[calc(var(--safe-top-effective,0px)+2.75rem)] sm:mt-12'
                : ''
            }`}
          >
            {lastError}
          </div>
        )}

        {/* Active View Content */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {teachingView && activePane ? (
            <div className="h-full overflow-y-auto overscroll-contain">
              <article className="mx-auto max-w-3xl px-4 pt-5 pb-[calc(var(--safe-bottom,0px)+2rem)]">
                <TeachingReview key={activePane.terminal_id} pane={activePane} />
              </article>
            </div>
          ) : viewMode === 'tui' ? (
            <Suspense
              fallback={
                <div className="flex h-full w-full flex-1 items-center justify-center bg-canvas text-xs text-muted">
                  Loading terminal…
                </div>
              }
            >
              <RawTuiView
                ref={rawTuiRef}
                fontSize={terminalFontSize}
                wide={desktopControls && wideTerminal}
                ptyAvailable={ptyAvailable}
                machineId={activeMachineId}
                machineLabel={activeMachineLabel}
                mode={tuiMode}
                onModeChange={setTuiMode}
                paneId={tuiPaneId}
                onMobileTap={handleMobileTerminalTap}
              />
            </Suspense>
          ) : activePane ? (
            viewMode === 'clean' ? (
              <CleanReaderView
                key={JSON.stringify([activeMachineId, activePane.pane_id, activePane.terminal_id, activeChat?.sideChat && activeChat.sessionId])}
                clean={activeCleanText}
                onCopyResponse={(text) => void copyText(text, 'Response copied')}
                chat={displayedChat}
                connected={socketState === 'connected' && herdrConnected}
                localMachine={activeMachineId === 'local'}
                onOpenTeachingPane={!teachingForms && teachingPane
                  ? () => handleSelectPane(teachingPane.pane_id) : undefined}
                queued={codexQueued}
                chatIsCached={!activeChat && Boolean(cachedChat)}
                onReadPaneText={handleReadActivePaneText}
                pane={activePane}
                expectedBrand={launchedAgents[`${activeMachineId}:${activePane.pane_id}`]}
                tabLabel={activeTab?.label}
                fontSize={fontSize}
                updatedAt={activeOutput?.ts}
                detectedImages={detectedImages}
                activeSlashCommand={
                  activeSlashCommands[`${activeMachineId}:${activePane.pane_id}`] ?? null
                }
                onDismissSlashCommand={handleDismissSlashCommand}
                onSendKeys={async (keys) => {
                  const result = await api.sendKeys(activePane.pane_id, keys, activeMachineId);
                  if (result?.ok !== true) throw new Error('Input not confirmed');
                  recordPaneInteraction(activeMachineId, activePane.pane_id);
                }}
                onOpenImage={handleOpenImage}
                onAnswerCodex={async (title, labels, index) => {
                  const result = await api.answerCodexQuestion(activePane.pane_id, activeMachineId, title, labels, index);
                  if (result?.ok !== true) throw new Error('Answer not confirmed');
                  recordPaneInteraction(activeMachineId, activePane.pane_id);
                }}
                onQuickPrompt={handleSendPrompt}
                onSwitchToTerm={desktopControls ? openTerminalTab : undefined}
              />
            ) : (
              <Suspense
                fallback={
                  <div className="flex h-full w-full flex-1 items-center justify-center bg-canvas text-xs text-muted">
                    Loading terminal…
                  </div>
                }
              >
                <PaneTerminalView
                  paneId={activePane.pane_id}
                  ansi={activeOutput?.ansi ?? ''}
                  revision={activeOutput?.revision ?? 0}
                  fontSize={terminalFontSize}
                  wide={desktopControls && wideTerminal}
                  detectedImages={detectedImages}
                  onOpenImage={handleOpenImage}
                  onSendKeys={(keys) => void handleSendKeys(keys)}
                  onSendText={(text) => void handleSendText(text)}
                  onMobileTap={handleMobileTerminalTap}
                />
              </Suspense>
            )
          ) : openingPaneId ? (
            <OpeningSession key={openingPaneId} paneId={openingPaneId} recover={recoverPane} />
          ) : selectedPaneId || !desktopControls ? null : (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-line bg-white text-muted">
                <Sparkles className="h-6 w-6" />
              </div>
              <h3 className="text-base font-semibold text-ink">No session selected</h3>
              <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-muted">
                Pick an active coding agent from the sidebar, launch a new session, or open the full Herdr TUI.
              </p>
              <div className="mt-5 flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => handleOpenNewModal()}
                  className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-accent px-4 text-xs font-semibold text-white hover:bg-emerald-900"
                >
                  <Plus className="h-3.5 w-3.5 stroke-[2.5]" />
                  <span>New Session</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenRawTui()}
                  className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-line bg-white px-4 text-xs font-medium text-body hover:border-zinc-300 hover:text-ink"
                >
                  <Terminal className="h-3.5 w-3.5" />
                  <span>Open full Herdr</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Bottom Composer & Quick Controls */}
        {!teachingView && <MobileComposer
          ref={composerRef}
          pane={activePane}
          panes={snapshot?.panes}
          openingPaneId={openingPaneId}
          tab={activeTab}
          machineId={activeMachineId}
          expectedBrand={
            activePane ? launchedAgents[`${activeMachineId}:${activePane.pane_id}`] : undefined
          }
          viewMode={viewMode}
          codexSession={tuiMode === 'pane' && Boolean(tuiPaneId) && activePane?.agent === 'codex'}
          onSendPrompt={handleSendPrompt}
          onSendKeys={handleSendKeys}
          onSendText={handleSendText}
          onSendRawInput={handleSendRawInput}
          liveChat={activeChat}
          codexQueued={codexQueued}
          agentSettings={displayedChat?.settings ?? null}
          agentSettingsCached={!activeChat && Boolean(cachedChat)}
        />}
      </main>

      {/* Modals */}
      <NotificationsModal
        open={notificationsModalOpen}
        onClose={() => setNotificationsModalOpen(false)}
        push={push}
      />

      {desktopControls && (
        <TunnelModal
          open={tunnelModalOpen}
          onClose={() => setTunnelModalOpen(false)}
          onStatusChange={setTunnelStatus}
        />
      )}

      <NewSessionModal
        open={newModalOpen}
        machineId={activeMachineId}
        machineLabel={activeMachineLabel}
        activePane={activePane}
        workspaces={snapshot?.workspaces ?? []}
        panes={snapshot?.panes ?? []}
        defaultWorkspaceId={newModalWorkspaceId}
        onClose={() => {
          setNewModalOpen(false);
          setNewModalWorkspaceId(null);
        }}
        onCreated={(paneId, agentKind) => {
          if (paneId) {
            recordPaneInteraction(activeMachineId, paneId);
            if (agentKind && agentKind !== 'shell') {
              const key = `${activeMachineId}:${paneId}`;
              setLaunchedAgents((prev) => ({ ...prev, [key]: agentKind }));
            }
            setNewSession({ machine: activeMachineId, pane: paneId });
            pendingPaneRef.current = { paneId, expiresAt: Date.now() + 8000 };
            setSelectedPaneId(paneId);
            setMobileScreen('session');
            setViewMode('clean');
          }
          refreshSnapshot();
        }}
      />

      <QuickSwitcherModal
        open={switcherOpen}
        snapshot={listSnapshot}
        previews={previews}
        selectedPaneId={selectedPaneId}
        onSelect={handleSelectPane}
        onClose={() => setSwitcherOpen(false)}
      />

      <ImageLightbox
        images={detectedImages}
        activeIndex={lightboxIndex}
        onClose={() => setLightboxIndex(null)}
        onSelectIndex={setLightboxIndex}
      />

      {/* Floating Toast (global so it is visible on both Home List and Session views) */}
      {toast && (
        <div className="pointer-events-none fixed inset-x-0 top-[calc(var(--safe-top-effective,0px)+3.5rem)] z-50 flex justify-center px-4 sm:top-15">
          <div
            className={`surface-glass flex max-w-full items-center gap-2.5 rounded-full border border-line py-1.5 text-xs font-medium text-ink shadow-lg ${
              toast.actionLabel ? 'pointer-events-auto pr-2 pl-3.5' : 'px-3.5'
            }`}
          >
            <span className="truncate">{toast.message}</span>
            {toast.actionLabel && toast.onAction && (
              <button
                type="button"
                onClick={() => {
                  const fn = toast.onAction;
                  setToast(null);
                  if (toastTimerRef.current !== null) {
                    window.clearTimeout(toastTimerRef.current);
                    toastTimerRef.current = null;
                  }
                  fn?.();
                }}
                className="shrink-0 rounded-full bg-violet-500/25 px-2.5 py-0.5 text-[11.5px] font-semibold text-violet-800 transition-colors hover:bg-violet-500/35 active:scale-95"
              >
                {toast.actionLabel}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
