import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { RefreshCw, Server, Terminal as TerminalIcon } from 'lucide-react';
import { terminalTheme } from '../utils/terminalTheme';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { getWsUrl } from '../api';
import { useDesktopControls } from '../hooks/useDesktopControls';
import type { PtyClientMessage, PtyServerMessage } from '../types';

export interface RawTuiHandle {
  sendInput: (data: string) => boolean;
  focus: () => void;
}

/** `pane`: the open session's own terminal. `herdr`: the whole Herdr TUI. `shell`: a new shell. */
export type TuiMode = 'pane' | 'herdr' | 'shell';

interface RawTuiViewProps {
  fontSize: number;
  wide: boolean;
  ptyAvailable: boolean;
  machineId: string;
  machineLabel: string;
  mode: TuiMode;
  onModeChange: (mode: TuiMode) => void;
  /** The open session's pane; `pane` mode needs it (local machine only). */
  paneId?: string | null;
  onMobileTap?: () => void;
}

type PtyStatus = 'connecting' | 'connected' | 'exited' | 'error';

const WIDE_COLS = 110;
const LINE_HEIGHT = 1.18;
const PANE_KEEPALIVE_MS = 20_000;

const MODE_BUTTONS: { mode: TuiMode; label: string; title: string }[] = [
  { mode: 'pane', label: 'Session', title: 'This session only' },
  { mode: 'herdr', label: 'Herdr TUI', title: 'The whole Herdr TUI, as on your computer' },
  { mode: 'shell', label: 'Shell', title: 'A new shell on your computer' },
];

export const RawTuiView = forwardRef<RawTuiHandle, RawTuiViewProps>(function RawTuiView(
  { fontSize, wide, ptyAvailable, machineId, machineLabel, mode: cmdMode, onModeChange, paneId, onMobileTap },
  ref
) {
  const desktopControls = useDesktopControls();
  const sessionPaneId = paneId?.trim() || null;
  // A session's own terminal is streamed by herdr itself, so it works without node-pty.
  const canConnect = ptyAvailable || cmdMode === 'pane';
  const [status, setStatus] = useState<PtyStatus>('connecting');
  const [statusDetail, setStatusDetail] = useState<string>('');
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [measured, setMeasured] = useState(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const touchLastYRef = useRef<number | null>(null);
  const scrollPxRef = useRef(0);
  const dimsRef = useRef<{ cols: number; rows: number }>({ cols: 110, rows: 30 });
  const wideRef = useRef(wide);
  wideRef.current = wide;

  const sendWs = useCallback((msg: PtyClientMessage): boolean => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      sendInput: (data: string) => sendWs({ type: 'input', data }),
      focus: () => {
        termRef.current?.focus();
      },
    }),
    [sendWs]
  );

  // A session's scrollback lives in herdr, not in xterm: swipes and the wheel scroll it there.
  // Positive px shows newer lines.
  const scrollPaneBy = useCallback(
    (px: number) => {
      const rowPx = Math.max(6, fontSize * LINE_HEIGHT);
      scrollPxRef.current += px;
      const lines = Math.trunc(scrollPxRef.current / rowPx);
      if (lines === 0) return;
      scrollPxRef.current -= lines * rowPx;
      sendWs({ type: 'scroll', direction: lines < 0 ? 'up' : 'down', lines: Math.abs(lines) });
    },
    [sendWs, fontSize]
  );

  const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    scrollPxRef.current = 0;
    if (e.touches.length === 1) {
      touchStartRef.current = {
        x: e.touches[0].clientX,
        y: e.touches[0].clientY,
      };
      touchLastYRef.current = e.touches[0].clientY;
    } else {
      touchStartRef.current = null;
      touchLastYRef.current = null;
    }
  }, []);

  const handleTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const lastY = touchLastYRef.current;
      if (cmdMode !== 'pane' || e.touches.length !== 1 || lastY === null) return;
      const touch = e.touches[0];
      touchLastYRef.current = touch.clientY;
      const start = touchStartRef.current;
      // Sideways swipes pan the Wide layout instead.
      if (start && Math.abs(touch.clientX - start.x) > Math.abs(touch.clientY - start.y)) return;
      scrollPaneBy(lastY - touch.clientY);
    },
    [cmdMode, scrollPaneBy]
  );

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      touchLastYRef.current = null;
      if (!start || e.changedTouches.length !== 1 || !onMobileTap) return;
      const dx = Math.abs(e.changedTouches[0].clientX - start.x);
      const dy = Math.abs(e.changedTouches[0].clientY - start.y);
      if (
        dx < 10 &&
        dy < 10 &&
        typeof window !== 'undefined' &&
        window.matchMedia('(pointer: coarse)').matches
      ) {
        e.preventDefault();
        termRef.current?.blur();
        onMobileTap();
      }
    },
    [onMobileTap]
  );

  const handleTouchCancel = useCallback(() => {
    touchStartRef.current = null;
    touchLastYRef.current = null;
  }, []);

  const syncTerminalSize = useCallback(() => {
    const container = containerRef.current;
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!container || !term || !fitAddon) return false;
    if (container.clientWidth < 40 || container.clientHeight < 40) return false;

    try {
      const proposed = fitAddon.proposeDimensions();
      if (!proposed || proposed.cols < 20 || proposed.rows < 8) {
        fitAddon.fit();
      } else if (wideRef.current) {
        const cols = Math.max(WIDE_COLS, proposed.cols);
        term.resize(cols, proposed.rows);
      } else {
        fitAddon.fit();
      }
      if (term.cols >= 20 && term.rows >= 8) {
        dimsRef.current = { cols: term.cols, rows: term.rows };
        sendWs({ type: 'resize', cols: term.cols, rows: term.rows });
        return true;
      }
    } catch {
      // Ignore fit error when hidden
    }
    return false;
  }, [sendWs]);

  // Initialize xterm instance once and wait for real container dimensions before opening WS
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !canConnect) return;

    const term = new Terminal({
      theme: terminalTheme,
      minimumContrastRatio: 4.5,
      fontFamily: '"Symbols Nerd Font Mono", "JetBrains Mono", "SF Mono", "Cascadia Code", Menlo, Consolas, monospace',
      fontSize,
      lineHeight: LINE_HEIGHT,
      cursorBlink: true,
      scrollback: 3000,
    });

    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(container);
    if (term.textarea) {
      term.textarea.setAttribute('autocorrect', 'off');
      term.textarea.setAttribute('autocapitalize', 'none');
      term.textarea.setAttribute('autocomplete', 'off');
      term.textarea.spellcheck = false;
      term.textarea.setAttribute('enterkeyhint', 'send');
    }

    termRef.current = term;
    fitRef.current = fitAddon;

    const measureAndMark = () => {
      if (syncTerminalSize()) {
        setMeasured(true);
      }
    };

    const rafId = requestAnimationFrame(measureAndMark);
    const inputDisposable = term.onData((data) => {
      sendWs({ type: 'input', data });
    });

    let resizeFrame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(measureAndMark);
    });
    ro.observe(container);

    return () => {
      cancelAnimationFrame(rafId);
      cancelAnimationFrame(resizeFrame);
      ro.disconnect();
      inputDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      setMeasured(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canConnect, sendWs, syncTerminalSize]);

  // Update font size and width without reconnecting PTY
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    const rafId = requestAnimationFrame(() => {
      if (syncTerminalSize()) {
        setMeasured(true);
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [fontSize, wide, syncTerminalSize]);

  // While a session is open here, herdr sizes that pane for this screen. Let it go whenever
  // the view is off screen (back to the session list, page hidden, screen locked) so the
  // computer gets its size back; it opens again when the view is back.
  const [onScreen, setOnScreen] = useState(true);
  const [pageHidden, setPageHidden] = useState(
    () => typeof document !== 'undefined' && document.visibilityState === 'hidden'
  );
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    // A hidden parent (e.g. the phone showing the session list) gives this view no size.
    const update = () => setOnScreen(el.offsetWidth > 0 && el.offsetHeight > 0);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const onVisibility = () => setPageHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  const paneSuspended = cmdMode === 'pane' && (!sessionPaneId || !onScreen || pageHidden);

  // Manage PTY WebSocket lifecycle — only opens AFTER container has valid measured cols/rows
  useEffect(() => {
    if (!canConnect) {
      setStatus('error');
      setStatusDetail('ConPTY unavailable on server');
      return;
    }
    if (!measured || paneSuspended) return;

    syncTerminalSize();
    const term = termRef.current;
    const cols = Math.max(40, dimsRef.current.cols || term?.cols || WIDE_COLS);
    const rows = Math.max(12, dimsRef.current.rows || term?.rows || 30);

    term?.reset();
    setStatus('connecting');
    setStatusDetail('');

    const target =
      cmdMode === 'pane' && sessionPaneId
        ? `cmd=pane&paneId=${encodeURIComponent(sessionPaneId)}`
        : `cmd=${cmdMode}`;
    const ws = new WebSocket(
      getWsUrl(`/ws/pty?cols=${cols}&rows=${rows}&${target}&machine=${encodeURIComponent(machineId)}`)
    );
    wsRef.current = ws;

    ws.onopen = () => {
      setStatus('connected');
      syncTerminalSize();
    };

    ws.onmessage = (event) => {
      let msg: PtyServerMessage;
      try {
        msg = JSON.parse(String(event.data)) as PtyServerMessage;
      } catch {
        return;
      }

      switch (msg.type) {
        case 'output':
          termRef.current?.write(msg.data);
          break;
        case 'ready':
          setStatus('connected');
          setStatusDetail(msg.command ? `${msg.command} (pid ${msg.pid})` : `pid ${msg.pid}`);
          break;
        case 'exit': {
          const note = msg.reason ?? `Process exited with code ${msg.exitCode}`;
          setStatus('exited');
          setStatusDetail(msg.reason ?? `Exit code ${msg.exitCode}`);
          termRef.current?.write(`\r\n\x1b[90m[${note}]\x1b[0m\r\n`);
          break;
        }
        case 'error':
          setStatus('error');
          setStatusDetail(msg.message);
          termRef.current?.write(`\r\n\x1b[31m[PTY error: ${msg.message}]\x1b[0m\r\n`);
          break;
      }
    };

    ws.onerror = () => {
      setStatus('error');
      setStatusDetail('Connection failed');
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      setStatus((prev) => (prev === 'error' ? prev : 'exited'));
    };

    return () => {
      ws.close();
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    };
  }, [
    cmdMode,
    sessionPaneId,
    machineId,
    reconnectSeq,
    canConnect,
    measured,
    paneSuspended,
    syncTerminalSize,
  ]);

  // Tells the server this screen still shows the session (a ping reply alone doesn't: the
  // browser sends those even while the page is frozen).
  useEffect(() => {
    if (cmdMode !== 'pane') return;
    const keepalive = setInterval(() => sendWs({ type: 'keepalive' }), PANE_KEEPALIVE_MS);
    return () => clearInterval(keepalive);
  }, [cmdMode, sendWs]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || cmdMode !== 'pane') return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      e.stopPropagation();
      const rowPx = Math.max(6, fontSize * LINE_HEIGHT);
      // About 3 lines per mouse-wheel notch (~100px).
      const px = e.deltaMode === 0 ? e.deltaY * 0.03 * rowPx : e.deltaY * rowPx;
      scrollPaneBy(px);
    };
    el.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => el.removeEventListener('wheel', onWheel, { capture: true });
  }, [cmdMode, canConnect, scrollPaneBy, fontSize]);

  const statusDot =
    status === 'connected'
      ? 'bg-emerald-400'
      : status === 'connecting'
        ? 'bg-amber-400 animate-pulse'
        : 'bg-rose-400';

  const statusText =
    status === 'connected'
      ? 'Connected'
      : status === 'connecting'
        ? 'Connecting'
        : status === 'exited'
          ? 'Exited'
          : 'Unavailable';

  const wideWidthPx = Math.ceil(WIDE_COLS * fontSize * 0.64) + 24;

  // On phones, use the session directly. Keep an open desktop TUI on resize and
  // offer it as a fallback when an older Herdr can't stream the session.
  const modes = MODE_BUTTONS.filter(({ mode }) => {
    if (mode === 'pane') return Boolean(sessionPaneId);
    if (!ptyAvailable) return false;
    return mode === 'shell' || desktopControls || machineId !== 'local' ||
      cmdMode === 'herdr' || (cmdMode === 'pane' && status === 'error');
  });

  return (
    <div ref={rootRef} className="flex h-full w-full flex-col overflow-hidden bg-canvas">
      {/* Compact PTY Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-line bg-subtle px-2.5 py-1.5 sm:px-3">
        <div className="flex min-w-0 items-center gap-2">
          <div className="inline-flex shrink-0 rounded-lg border border-line bg-white p-0.5 text-[11px]">
            {modes.map((b) => (
              <button
                key={b.mode}
                type="button"
                title={b.title}
                aria-pressed={cmdMode === b.mode}
                onClick={() => onModeChange(b.mode)}
                className={`rounded-md px-2 py-1 font-medium transition-colors sm:px-2.5 ${
                  cmdMode === b.mode
                    ? 'bg-accent text-white'
                    : 'text-muted hover:text-ink'
                }`}
              >
                {b.label}
              </button>
            ))}
          </div>

          {machineId !== 'local' && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-sky-400/30 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-800">
              <Server className="h-3 w-3 text-sky-800" />
              <span className="max-w-[140px] truncate">
                {machineLabel} / {cmdMode === 'shell' ? 'Shell' : 'Herdr TUI'}
              </span>
            </span>
          )}

          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted">
            <span className={`h-2 w-2 shrink-0 rounded-full ${statusDot}`} title={statusText} />
            <span className="hidden truncate sm:inline">
              {statusText}
              {statusDetail ? ` / ${statusDetail}` : ''}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setReconnectSeq((n) => n + 1)}
            aria-label="Reconnect PTY"
            title="Reconnect"
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-line bg-white px-2 py-1.5 text-[11px] font-medium text-body transition-colors hover:border-zinc-300 hover:text-ink active:scale-95 sm:px-2.5"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Reconnect</span>
          </button>
        </div>
      </div>

      {/* Terminal Viewport */}
      {!canConnect ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center text-muted">
          <TerminalIcon className="mb-3 h-8 w-8 text-muted" />
          <p className="text-sm font-medium text-ink">Raw PTY mode is not available</p>
          <p className="mt-1 max-w-xs text-xs text-muted">
            The backend reported ConPTY is unavailable. Use Chat or Terminal to interact with Herdr panes.
          </p>
        </div>
      ) : (
        <div
          className={`min-h-0 flex-1 overflow-y-hidden ${
            wide ? 'overflow-x-auto' : 'overflow-x-hidden'
          }`}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchCancel}
        >
          <div
            ref={containerRef}
            className="h-full"
            style={
              wide
                ? { width: `${wideWidthPx}px`, minWidth: '100%' }
                : { width: '100%' }
            }
          />
        </div>
      )}
    </div>
  );
});
