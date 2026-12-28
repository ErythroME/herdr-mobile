import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { api, getWsUrl } from '../api';
import type {
  ChatTranscript,
  HerdrClientMessage,
  HerdrServerMessage,
  HerdrSnapshot,
  MachineSummary,
  PaneOutput,
} from '../types';

function mergePaneActivity(
  prev: Record<string, number>,
  incoming?: Record<string, number>
): Record<string, number> {
  if (!incoming) return prev;
  let changed = false;
  const next: Record<string, number> = { ...prev };
  for (const [paneId, ts] of Object.entries(incoming)) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > (next[paneId] ?? 0)) {
      next[paneId] = ts;
      changed = true;
    }
  }
  return changed ? next : prev;
}

export type SocketState = 'connecting' | 'connected' | 'reconnecting';

export interface UseHerdrSocketResult {
  socketState: SocketState;
  herdrConnected: boolean;
  machines: MachineSummary[];
  activeMachineId: string;
  machineConnecting: boolean;
  machineError: string | null;
  snapshot: HerdrSnapshot | null;
  previews: Record<string, string>;
  paneActivity: Record<string, number>;
  paneOutputs: Record<string, PaneOutput>;
  archivedPaneIds: string[];
  setArchivedPaneIds: Dispatch<SetStateAction<string[]>>;
  lastAutoRestored: { paneIds: string[]; seq: number } | null;
  tunnelUrl: string | null;
  lastError: string | null;
  selectMachine: (machineId: string) => void;
  subscribePane: (paneId: string | null, lines?: number) => void;
  refreshSnapshot: () => void;
  recoverPane: (paneId: string, signal: AbortSignal) => Promise<boolean>;
  sendKeys: (paneId: string, keys: string[]) => Promise<void>;
  sendText: (paneId: string, text: string) => Promise<void>;
  /** `onlyWhenReady`: rejects instead of sending when the agent is busy or waits for an answer. */
  sendPrompt: (paneId: string, text: string, useAgentPrompt?: boolean, onlyWhenReady?: boolean, expectedAgent?: string, sideChatId?: string) => Promise<void>;
}

export function useHerdrSocket(
  enabled = true,
  pushEndpoint: string | null = null,
  /** Called after an archived_changed broadcast echoing a client archive opId is applied. */
  onArchiveAck?: (machineId: string, paneId: string, opId: string) => void,
  onNotice?: (notice: Extract<HerdrServerMessage, { type: 'agent_notice' }>) => void,
): UseHerdrSocketResult {
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;
  const onArchiveAckRef = useRef(onArchiveAck);
  onArchiveAckRef.current = onArchiveAck;
  const [socketState, setSocketState] = useState<SocketState>('connecting');
  const [herdrConnected, setHerdrConnected] = useState(false);
  const [machines, setMachines] = useState<MachineSummary[]>([]);
  const [activeMachineId, setActiveMachineId] = useState<string>('local');
  const [machineConnecting, setMachineConnecting] = useState(false);
  const [machineError, setMachineError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<HerdrSnapshot | null>(null);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [paneActivity, setPaneActivity] = useState<Record<string, number>>({});
  const [paneOutputs, setPaneOutputs] = useState<Record<string, PaneOutput>>({});
  const [archivedPaneIds, setArchivedPaneIds] = useState<string[]>([]);
  const [lastAutoRestored, setLastAutoRestored] = useState<{
    paneIds: string[];
    seq: number;
  } | null>(null);
  const [tunnelUrl, setTunnelUrl] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const retryCountRef = useRef(0);
  const autoRestoredSeqRef = useRef(0);
  const uiBuildIdRef = useRef<string | null>(null);
  const activeMachineIdRef = useRef<string>('local');
  const machinesRef = useRef<MachineSummary[]>([]);
  const pushEndpointRef = useRef<string | null>(pushEndpoint);
  pushEndpointRef.current = pushEndpoint;
  const subscribedRef = useRef<{ paneId: string | null; lines?: number }>({
    paneId: null,
    lines: 400,
  });

  const recordAutoRestored = useCallback((paneIds?: string[]) => {
    if (Array.isArray(paneIds) && paneIds.length > 0) {
      autoRestoredSeqRef.current += 1;
      setLastAutoRestored({ paneIds, seq: autoRestoredSeqRef.current });
    }
  }, []);

  const sendRaw = useCallback((msg: HerdrClientMessage): boolean => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  const sendPresence = useCallback(
    (visibleOverride?: boolean) => {
      const visible =
        typeof visibleOverride === 'boolean'
          ? visibleOverride
          : typeof document !== 'undefined' && document.visibilityState === 'visible';
      sendRaw({
        type: 'client_presence',
        visible,
        pushEndpoint: pushEndpointRef.current,
      });
    },
    [sendRaw]
  );

  const fetchMachinesFallback = useCallback(() => {
    api
      .getMachines()
      .then((res) => {
        if (Array.isArray(res?.machines) && res.machines.length > 0) {
          machinesRef.current = res.machines;
          setMachines(res.machines);
        }
      })
      .catch(() => {
        // WS will deliver machines list
      });
  }, []);

  const connect = useCallback(() => {
    if (!enabled) return;

    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    const existing = wsRef.current;
    if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
      return;
    }

    setSocketState(retryCountRef.current > 0 ? 'reconnecting' : 'connecting');

    const ws = new WebSocket(getWsUrl('/ws/herdr'));
    wsRef.current = ws;

    ws.onopen = () => {
      if (wsRef.current !== ws) return;
      retryCountRef.current = 0;
      setSocketState('connected');
      setLastError(null);
      sendPresence();
      const mid = activeMachineIdRef.current;
      if (mid !== 'local') {
        ws.send(
          JSON.stringify({
            type: 'select_machine',
            machineId: mid,
          } satisfies HerdrClientMessage)
        );
      }
      if (subscribedRef.current.paneId) {
        ws.send(
          JSON.stringify({
            type: 'subscribe_pane',
            chatDelta: true,
            machineId: mid,
            paneId: subscribedRef.current.paneId,
            lines: subscribedRef.current.lines ?? 400,
          } satisfies HerdrClientMessage)
        );
      }
      ws.send(
        JSON.stringify({
          type: 'refresh_snapshot',
          machineId: mid,
        } satisfies HerdrClientMessage)
      );
      fetchMachinesFallback();
    };

    // Decode ordered frames before React batches updates. A new socket starts without a base.
    let base: { machineId: string; paneId: string; revision: number; chat: ChatTranscript | null } | undefined;
    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return;
      let msg: HerdrServerMessage;
      try {
        msg = JSON.parse(String(event.data)) as HerdrServerMessage;
      } catch {
        return;
      }

      switch (msg.type) {
        case 'agent_notice':
          if (msg.machineId === activeMachineIdRef.current) noticeRef.current?.(msg);
          break;
        case 'machines': {
          const list = Array.isArray(msg.machines) ? msg.machines : [];
          machinesRef.current = list;
          setMachines(list);
          const active = list.find((m) => m.id === activeMachineIdRef.current);
          if (active) {
            setMachineConnecting(Boolean(active.connecting));
            setMachineError(active.error ?? null);
            setHerdrConnected(Boolean(active.connected));
          }
          break;
        }
        case 'snapshot': {
          const msgMachineId = msg.machineId ?? 'local';
          if (msgMachineId !== activeMachineIdRef.current) return;
          setSnapshot(msg.snapshot);
          setPreviews(msg.previews ?? {});
          if (msg.paneActivity) {
            setPaneActivity((prev) => mergePaneActivity(prev, msg.paneActivity));
          }
          if (Array.isArray(msg.archivedPaneIds)) {
            setArchivedPaneIds(msg.archivedPaneIds);
          }
          recordAutoRestored(msg.autoRestoredPaneIds);
          setHerdrConnected(Boolean(msg.connected));
          if (msg.connected || msg.snapshot) {
            setMachineConnecting(false);
          }
          if (msg.connected) {
            setLastError(null);
            setMachineError(null);
          }
          break;
        }
        case 'archived_changed': {
          const msgMachineId = msg.machineId ?? 'local';
          if (msgMachineId !== activeMachineIdRef.current) return;
          setArchivedPaneIds(Array.isArray(msg.archivedPaneIds) ? msg.archivedPaneIds : []);
          recordAutoRestored(msg.autoRestoredPaneIds);
          if (msg.opId && msg.paneId) onArchiveAckRef.current?.(msgMachineId, msg.paneId, msg.opId);
          break;
        }
        case 'pane_output': {
          const msgMachineId = msg.machineId ?? 'local';
          if (msgMachineId !== activeMachineIdRef.current) return;
          const previous = base?.machineId === msgMachineId && base.paneId === msg.paneId ? base : undefined;
          let nextChat = msg.chatUnchanged ? previous?.chat ?? null : msg.chat ?? null;
          if (msg.chatDelta) {
            const { baseRevision, messages, ...metadata } = msg.chatDelta;
            const prior = previous?.chat;
            if (!prior || previous?.revision !== baseRevision || prior.sessionId !== metadata.sessionId ||
                prior.source !== metadata.source || messages.some(m => typeof m === 'number' && !prior.messages[m])) {
              if (subscribedRef.current.paneId === msg.paneId) {
                ws.send(JSON.stringify({ type: 'subscribe_pane', machineId: msgMachineId, ...subscribedRef.current, chatDelta: true }));
              }
              return;
            }
            nextChat = { ...metadata, messages: messages.map(m => typeof m === 'number' ? prior.messages[m] : m) };
          }
          base = { machineId: msgMachineId, paneId: msg.paneId, revision: msg.revision, chat: nextChat };
          setPaneOutputs((prev) => {
            const current = prev[msg.paneId];
            const canReusePrev =
              Boolean(current) &&
              (current.machineId ?? 'local') === msgMachineId &&
              current.paneId === msg.paneId;
            const nextAnsi =
              canReusePrev && msg.ansiUnchanged && msg.ansi === undefined
                ? current.ansi
                : (msg.ansi ?? '');
            const nextClean =
              canReusePrev && msg.cleanUnchanged && msg.clean === undefined
                ? current.clean
                : (msg.clean ?? '');
            const prevInline = current?.inlineImages ?? [];
            const nextInline = msg.inlineImages ?? [];
            const sameInline =
              prevInline.length === nextInline.length &&
              prevInline.every((img, idx) => img.id === nextInline[idx]?.id);
            if (
              current &&
              current.revision === msg.revision &&
              current.ansi === nextAnsi &&
              current.clean === nextClean &&
              sameInline &&
              current.chat === nextChat
            ) {
              return prev;
            }
            return {
              ...prev,
              [msg.paneId]: {
                machineId: msgMachineId,
                paneId: msg.paneId,
                ansi: nextAnsi,
                clean: nextClean,
                revision: msg.revision,
                ts: msg.ts,
                inlineImages: msg.inlineImages,
                chat: nextChat,
              },
            };
          });
          break;
        }
        case 'status': {
          if (typeof msg.uiBuildId === 'string' && msg.uiBuildId) {
            if (uiBuildIdRef.current && uiBuildIdRef.current !== msg.uiBuildId) {
              // Server restarted with a newer frontend bundle; reload so standalone iOS PWAs
              // (which have no browser refresh button) don't stay stuck on stale JS in memory.
              uiBuildIdRef.current = msg.uiBuildId;
              window.location.reload();
              return;
            }
            uiBuildIdRef.current = msg.uiBuildId;
          }
          if (msg.tunnelUrl !== undefined) {
            setTunnelUrl(msg.tunnelUrl ?? null);
          }
          if (msg.machineId && msg.machineId !== activeMachineIdRef.current) return;
          setHerdrConnected(Boolean(msg.herdrConnected));
          if (typeof msg.connecting === 'boolean') {
            setMachineConnecting(msg.connecting);
          } else if (msg.herdrConnected) {
            setMachineConnecting(false);
          }
          if (msg.error) {
            setLastError(msg.error);
            setMachineError(msg.error);
            setMachineConnecting(false);
          } else if (msg.herdrConnected) {
            setLastError(null);
            setMachineError(null);
          }
          break;
        }
        case 'error': {
          if (msg.machineId && msg.machineId !== activeMachineIdRef.current) return;
          setLastError(msg.message);
          if (activeMachineIdRef.current !== 'local') {
            setMachineError(msg.message);
            setMachineConnecting(false);
          }
          break;
        }
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

    ws.onclose = () => {
      // Cleanup or a replacement connection can run before this close event arrives.
      if (wsRef.current !== ws) return;
      wsRef.current = null;

      setSocketState('reconnecting');
      const delay = Math.min(4000, 500 * Math.pow(2, retryCountRef.current));
      retryCountRef.current += 1;
      reconnectTimerRef.current = window.setTimeout(() => {
        connect();
      }, delay);
    };
  }, [enabled, fetchMachinesFallback, recordAutoRestored, sendPresence]);

  useEffect(() => {
    if (!enabled) return;
    sendPresence();
  }, [enabled, pushEndpoint, sendPresence]);

  useEffect(() => {
    if (!enabled) {
      wsRef.current?.close();
      wsRef.current = null;
      return;
    }

    connect();
    fetchMachinesFallback();

    // Hydrate initial snapshot via REST in parallel for instant first paint
    const initialMachine = activeMachineIdRef.current;
    api
      .getSnapshot(initialMachine)
      .then((res) => {
        if (activeMachineIdRef.current !== initialMachine) return;
        if (res.snapshot) {
          setSnapshot((prev) => prev ?? res.snapshot);
          setPreviews((prev) => (Object.keys(prev).length > 0 ? prev : res.previews ?? {}));
        }
        if (res.paneActivity) {
          setPaneActivity((prev) => mergePaneActivity(prev, res.paneActivity));
        }
        if (Array.isArray(res.archivedPaneIds)) {
          setArchivedPaneIds((prev) => (prev.length > 0 ? prev : res.archivedPaneIds ?? []));
        }
        recordAutoRestored(res.autoRestoredPaneIds);
      })
      .catch(() => {
        // WS will retry
      });

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        const ws = wsRef.current;
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          retryCountRef.current = 0;
          connect();
        } else if (ws.readyState === WebSocket.OPEN) {
          sendPresence(true);
          ws.send(
            JSON.stringify({
              type: 'refresh_snapshot',
              machineId: activeMachineIdRef.current,
            } satisfies HerdrClientMessage)
          );
        }
      } else {
        sendPresence(false);
      }
    };

    const handlePageHide = () => {
      sendPresence(false);
    };

    const handlePageShow = () => {
      sendPresence(document.visibilityState === 'visible');
    };

    const handleOnline = () => {
      retryCountRef.current = 0;
      connect();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('online', handleOnline);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('online', handleOnline);
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [enabled, connect, fetchMachinesFallback, recordAutoRestored, sendPresence]);

  const selectMachine = useCallback(
    (machineId: string) => {
      const prevId = activeMachineIdRef.current;
      const target = machinesRef.current.find((m) => m.id === machineId);
      const isSwitching = prevId !== machineId;

      activeMachineIdRef.current = machineId;
      setActiveMachineId(machineId);
      setLastError(null);
      setMachineError(null);

      if (isSwitching || !target?.connected) {
        setSnapshot(null);
        setPreviews({});
        setPaneActivity({});
        setPaneOutputs({});
        setArchivedPaneIds([]);
        setLastAutoRestored(null);
        subscribedRef.current = { paneId: null, lines: 400 };
      }

      setHerdrConnected(Boolean(target?.connected));
      setMachineConnecting(machineId !== 'local' && !target?.connected);

      if (!sendRaw({ type: 'select_machine', machineId })) {
        api
          .getSnapshot(machineId)
          .then((res) => {
            if (activeMachineIdRef.current !== machineId) return;
            setSnapshot(res.snapshot);
            setPreviews(res.previews ?? {});
            if (res.paneActivity) {
              setPaneActivity((prev) => mergePaneActivity(prev, res.paneActivity));
            }
            if (Array.isArray(res.archivedPaneIds)) {
              setArchivedPaneIds(res.archivedPaneIds);
            }
            recordAutoRestored(res.autoRestoredPaneIds);
            setMachineConnecting(false);
          })
          .catch((err) => {
            if (activeMachineIdRef.current !== machineId) return;
            const message = err instanceof Error ? err.message : 'Failed to connect to machine';
            setMachineConnecting(false);
            if (machineId !== 'local') {
              setMachineError(message);
            }
          });
      }
    },
    [sendRaw, recordAutoRestored]
  );

  const subscribePane = useCallback(
    (paneId: string | null, lines = 400) => {
      subscribedRef.current = { paneId, lines };
      sendRaw({
        type: 'subscribe_pane',
        chatDelta: true,
        machineId: activeMachineIdRef.current,
        paneId,
        lines,
      });
    },
    [sendRaw]
  );

  const readSnapshot = useCallback(async (paneId?: string, signal?: AbortSignal) => {
    const mid = activeMachineIdRef.current;
    const res = await api.getSnapshot(mid, signal);
    if (signal?.aborted || activeMachineIdRef.current !== mid) return false;
    if (paneId && (subscribedRef.current.paneId !== paneId ||
        !res.snapshot?.panes.some(p => p.pane_id === paneId))) return false;
    setSnapshot(res.snapshot);
    setPreviews(res.previews ?? {});
    if (res.paneActivity) setPaneActivity(prev => mergePaneActivity(prev, res.paneActivity));
    if (Array.isArray(res.archivedPaneIds)) setArchivedPaneIds(res.archivedPaneIds);
    recordAutoRestored(res.autoRestoredPaneIds);
    return true;
  }, [recordAutoRestored]);

  const refreshSnapshot = useCallback(() => {
    if (!sendRaw({ type: 'refresh_snapshot', machineId: activeMachineIdRef.current })) {
      void readSnapshot().catch(() => {});
    }
  }, [sendRaw, readSnapshot]);

  const recoverPane = useCallback(async (paneId: string, signal: AbortSignal) => {
    const socket = wsRef.current;
    if (!await readSnapshot(paneId, signal)) return false;
    // An OPEN socket can silently miss both the launch broadcast and the refresh.
    // Replace it so onopen restores the current machine and pane subscription.
    if (socket === wsRef.current && !signal.aborted) {
      socket?.close();
      connect();
    }
    return true;
  }, [connect, readSnapshot]);

  const sendKeys = useCallback(
    async (paneId: string, keys: string[]) => {
      const mid = activeMachineIdRef.current;
      if (!sendRaw({ type: 'pane_keys', machineId: mid, paneId, keys })) {
        await api.sendKeys(paneId, keys, mid);
      }
    },
    [sendRaw]
  );

  const sendText = useCallback(
    async (paneId: string, text: string) => {
      const mid = activeMachineIdRef.current;
      if (!sendRaw({ type: 'pane_text', machineId: mid, paneId, text })) {
        await api.sendText(paneId, text, mid);
      }
    },
    [sendRaw]
  );

  const sendPrompt = useCallback(
    async (paneId: string, text: string, useAgentPrompt?: boolean, onlyWhenReady?: boolean, expectedAgent?: string, sideChatId?: string) => {
      const mid = activeMachineIdRef.current;
      // WebSocket.send only queues the frame. The HTTP response confirms Herdr accepted it.
      const result = await api.sendPrompt(paneId, text, useAgentPrompt, mid, onlyWhenReady, expectedAgent, sideChatId);
      if (result?.ok !== true) throw new Error('Send not confirmed');
    },
    []
  );

  return {
    socketState,
    herdrConnected,
    machines,
    activeMachineId,
    machineConnecting,
    machineError,
    snapshot,
    previews,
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
  };
}
