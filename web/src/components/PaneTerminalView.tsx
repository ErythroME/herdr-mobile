import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, Image as ImageIcon, X } from 'lucide-react';
import { terminalTheme } from '../utils/terminalTheme';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import type { DetectedImage } from '../types';

interface PaneTerminalViewProps {
  paneId: string;
  ansi: string;
  revision: number;
  fontSize: number;
  wide: boolean;
  detectedImages?: DetectedImage[];
  onOpenImage?: (img: DetectedImage) => void;
  onSendKeys: (keys: string[]) => void;
  onSendText: (text: string) => void;
  onMobileTap?: () => void;
}


const WIDE_COLS = 100;

function mapTerminalInput(data: string): { kind: 'keys'; keys: string[] } | { kind: 'text'; text: string } | null {
  if (!data) return null;
  switch (data) {
    case '\r':
    case '\n':
      return { kind: 'keys', keys: ['Enter'] };
    case '\x7f':
    case '\b':
      return { kind: 'keys', keys: ['Backspace'] };
    case '\x1b':
      return { kind: 'keys', keys: ['Escape'] };
    case '\t':
      return { kind: 'keys', keys: ['Tab'] };
    case '\x1b[Z':
      return { kind: 'keys', keys: ['Shift+Tab'] };
    case '\x1b[1;2D':
      return { kind: 'keys', keys: ['Shift+Left'] };
    case '\x1b[1;2C':
      return { kind: 'keys', keys: ['Shift+Right'] };
    case '\x03':
      return { kind: 'keys', keys: ['Ctrl+C'] };
    case '\x04':
      return { kind: 'keys', keys: ['Ctrl+D'] };
    case '\x1a':
      return { kind: 'keys', keys: ['Ctrl+Z'] };
    case '\x1b[A':
      return { kind: 'keys', keys: ['Up'] };
    case '\x1b[B':
      return { kind: 'keys', keys: ['Down'] };
    case '\x1b[C':
      return { kind: 'keys', keys: ['Right'] };
    case '\x1b[D':
      return { kind: 'keys', keys: ['Left'] };
    case '\x1b[5~':
      return { kind: 'keys', keys: ['PageUp'] };
    case '\x1b[6~':
      return { kind: 'keys', keys: ['PageDown'] };
    default:
      return { kind: 'text', text: data };
  }
}

export function PaneTerminalView({
  paneId,
  ansi,
  revision,
  fontSize,
  wide,
  detectedImages = [],
  onOpenImage,
  onSendKeys,
  onSendText,
  onMobileTap,
}: PaneTerminalViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const [trayOpen, setTrayOpen] = useState(false);

  const lastRenderedRef = useRef<{
    paneId: string;
    revision: number;
    ansi: string;
    wide: boolean;
    fontSize: number;
  }>({
    paneId: '',
    revision: -1,
    ansi: '',
    wide: false,
    fontSize: 0,
  });
  const callbacksRef = useRef({ onSendKeys, onSendText });
  callbacksRef.current = { onSendKeys, onSendText };

  useEffect(() => {
    setTrayOpen(false);
  }, [paneId]);

  useEffect(() => {
    if (detectedImages.length <= 1) {
      setTrayOpen(false);
    }
  }, [detectedImages.length]);

  const doFit = useCallback(() => {
    const fitAddon = fitRef.current;
    if (!fitAddon) return;
    try {
      fitAddon.fit();
    } catch {
      // Ignore fit error when container has zero size
    }
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      theme: terminalTheme,
      minimumContrastRatio: 4.5,
      fontFamily: '"JetBrains Mono", "SF Mono", "Cascadia Code", Menlo, Consolas, monospace',
      fontSize,
      lineHeight: 1.25,
      cursorBlink: true,
      scrollback: 2000,
      convertEol: true,
      allowProposedApi: false,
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
    }

    termRef.current = term;
    fitRef.current = fitAddon;

    const rafId = requestAnimationFrame(doFit);

    const dataDisposable = term.onData((data) => {
      const mapped = mapTerminalInput(data);
      if (!mapped) return;
      if (mapped.kind === 'keys') {
        callbacksRef.current.onSendKeys(mapped.keys);
      } else {
        callbacksRef.current.onSendText(mapped.text);
      }
    });

    let resizeFrame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(doFit);
    });
    ro.observe(container);

    return () => {
      cancelAnimationFrame(rafId);
      cancelAnimationFrame(resizeFrame);
      ro.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastRenderedRef.current = {
        paneId: '',
        revision: -1,
        ansi: '',
        wide: false,
        fontSize: 0,
      };
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doFit]);

  // Update font size & layout mode smoothly and re-render current snapshot cleanly
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    const rafId = requestAnimationFrame(() => {
      doFit();
    });
    return () => cancelAnimationFrame(rafId);
  }, [fontSize, wide, doFit]);

  // Write ANSI snapshot cleanly without flicker
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    const prev = lastRenderedRef.current;
    if (
      prev.paneId === paneId &&
      prev.revision === revision &&
      prev.ansi === ansi &&
      prev.wide === wide &&
      prev.fontSize === fontSize
    ) {
      return;
    }

    const runWrite = () => {
      const t = termRef.current;
      if (!t) return;
      const buffer = t.buffer.active;
      const wasAtBottom = prev.paneId !== paneId || buffer.viewportY >= buffer.baseY - 2;
      const savedViewportY = buffer.viewportY;

      const normalized = ansi.replace(/\r?\n/g, '\r\n');
      t.write('\x1b[2J\x1b[3J\x1b[H' + normalized, () => {
        if (wasAtBottom) {
          t.scrollToBottom();
        } else {
          t.scrollToLine(Math.min(savedViewportY, t.buffer.active.baseY));
        }
      });

      lastRenderedRef.current = { paneId, revision, ansi, wide, fontSize };
    };

    // If layout or font size just changed, wait one animation frame for ResizeObserver/fit
    if (prev.wide !== wide || prev.fontSize !== fontSize) {
      const rafId = requestAnimationFrame(() => {
        doFit();
        runWrite();
      });
      return () => cancelAnimationFrame(rafId);
    }

    runWrite();
  }, [paneId, ansi, revision, wide, fontSize, doFit]);

  const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 1) {
      touchStartRef.current = {
        x: e.touches[0].clientX,
        y: e.touches[0].clientY,
      };
    } else {
      touchStartRef.current = null;
    }
  }, []);

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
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
  }, []);

  const latestImage = detectedImages.length > 0 ? detectedImages[detectedImages.length - 1] : null;
  const wideWidthPx = Math.ceil(WIDE_COLS * fontSize * 0.64) + 24;

  return (
    <div className="relative h-full w-full overflow-hidden bg-canvas">
      {/* Terminal Scroll Wrapper (horizontal touch scroll when Wide mode is active) */}
      <div
        className={`h-full w-full overflow-y-hidden ${
          wide ? 'overflow-x-auto' : 'overflow-x-hidden'
        }`}
        onTouchStart={handleTouchStart}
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

      <div className="pointer-events-none absolute top-2.5 right-2.5 z-20 flex max-w-[calc(100%-1.25rem)] flex-col items-end gap-2">
        {/* Detected Images Pill */}
        {detectedImages.length > 0 && latestImage && (
          <>
            <button
              type="button"
              onClick={() => {
                if (detectedImages.length === 1) {
                  onOpenImage?.(detectedImages[0]);
                } else {
                  setTrayOpen((v) => !v);
                }
              }}
              className="surface-glass pointer-events-auto inline-flex items-center gap-2 rounded-full border border-line py-1 pr-3 pl-1.5 text-xs font-medium text-ink shadow-lg transition-all hover:border-zinc-300 active:scale-95"
            >
              <span className="relative flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-full border border-line bg-subtle">
                <img
                  src={latestImage.src}
                  alt={latestImage.name}
                  className="h-full w-full object-cover"
                />
              </span>
              <ImageIcon className="h-3.5 w-3.5 text-emerald-800" />
              <span>
                {detectedImages.length} {detectedImages.length === 1 ? 'image' : 'images'}
              </span>
              {detectedImages.length > 1 && (
                <ChevronDown
                  className={`h-3.5 w-3.5 text-muted transition-transform ${
                    trayOpen ? 'rotate-180' : ''
                  }`}
                />
              )}
            </button>

            {trayOpen && detectedImages.length > 1 && (
              <div className="surface-glass pointer-events-auto w-full max-w-[min(92vw,420px)] rounded-2xl border border-line p-2 shadow-lg">
                <div className="mb-1.5 flex items-center justify-between px-1">
                  <span className="text-[11px] font-medium text-muted">
                    Session images ({detectedImages.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setTrayOpen(false)}
                    aria-label="Close image tray"
                    className="flex h-6 w-6 items-center justify-center rounded-lg text-muted hover:bg-zinc-100 hover:text-ink"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="no-scrollbar flex items-stretch gap-2 overflow-x-auto pb-0.5">
                  {detectedImages.map((img) => (
                    <button
                      key={img.id}
                      type="button"
                      onClick={() => onOpenImage?.(img)}
                      className="group flex w-24 shrink-0 flex-col overflow-hidden rounded-xl border border-line bg-subtle text-left transition-all hover:border-emerald-400/50 active:scale-95"
                    >
                      <div className="flex h-16 w-full items-center justify-center overflow-hidden bg-subtle">
                        <img
                          src={img.src}
                          alt={img.name}
                          loading="lazy"
                          className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                        />
                      </div>
                      <span className="truncate px-1.5 py-1 font-mono text-[10px] text-body">
                        {img.name}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
