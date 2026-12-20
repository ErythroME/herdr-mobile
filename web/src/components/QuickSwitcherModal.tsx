import { useSwipeBack } from '../hooks/useSwipeBack';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Search, X } from 'lucide-react';
import type { HerdrSnapshot, TabInfo } from '../types';
import {
  basenamePath,
  getAgentMeta,
  getPaneTitle,
  getStatusMeta,
  paneMatchesQuery,
} from '../utils/format';

interface QuickSwitcherModalProps {
  open: boolean;
  snapshot: HerdrSnapshot | null;
  previews: Record<string, string>;
  selectedPaneId: string | null;
  onSelect: (paneId: string) => void;
  onClose: () => void;
}

const isComposing = (e: ReactKeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

export function QuickSwitcherModal({
  open,
  snapshot,
  previews,
  selectedPaneId,
  onSelect,
  onClose,
}: QuickSwitcherModalProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const activeOptionRef = useRef<HTMLDivElement>(null);
  // Set by keyboard navigation / filtering so the next highlight change scrolls into
  // view; mouse hover and background snapshot updates never trigger a scroll.
  const scrollPendingRef = useRef(true);
  // Needed for aria-controls / aria-activedescendant on the combobox.
  const baseId = useId();

  const tabsById = useMemo(() => {
    const map = new Map<string, TabInfo>();
    for (const tab of snapshot?.tabs ?? []) map.set(tab.tab_id, tab);
    return map;
  }, [snapshot]);

  const items = useMemo(() => {
    const panes = snapshot?.panes ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return panes;
    const workspaceLabels = new Map(
      (snapshot?.workspaces ?? []).map((ws) => [ws.workspace_id, ws.label])
    );
    return panes.filter((pane) =>
      paneMatchesQuery(
        pane,
        q,
        tabsById.get(pane.tab_id),
        workspaceLabels.get(pane.workspace_id),
        previews[pane.pane_id]
      )
    );
  }, [snapshot, query, tabsById, previews]);

  // Clamp the highlight whenever the result set shrinks.
  const activeIndex = items.length ? Math.min(cursor, items.length - 1) : -1;

  useEffect(() => {
    if (open) {
      setQuery('');
      setCursor(0);
      scrollPendingRef.current = true;
    }
  }, [open]);

  useEffect(() => {
    if (!scrollPendingRef.current || !activeOptionRef.current) return;
    scrollPendingRef.current = false;
    activeOptionRef.current.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex, items]);

  const swipe = useSwipeBack(onClose);
  if (!open) return null;

  const selectAt = (idx: number) => {
    const pane = items[idx];
    if (!pane) return;
    onSelect(pane.pane_id);
    onClose();
  };

  const moveCursor = (delta: number) => {
    if (!items.length) return;
    scrollPendingRef.current = true;
    setCursor((Math.max(activeIndex, 0) + delta + items.length) % items.length);
  };

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isComposing(e)) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveCursor(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveCursor(-1);
    } else if (e.key === 'Enter' && activeIndex >= 0) {
      e.preventDefault();
      selectAt(activeIndex);
    }
  };

  // Escape closes; Tab/Shift+Tab cycle between the input and close button only.
  const handleDialogKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isComposing(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const next =
        document.activeElement === inputRef.current ? closeRef.current : inputRef.current;
      next?.focus();
    }
  };

  return (
    <div
      {...swipe}
      className="modal-viewport z-50 flex items-start justify-center bg-ink/25 px-3 pt-[6vh] pb-3 backdrop-blur-sm sm:px-4 sm:pt-[12vh] sm:pb-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Quick switcher"
        // tabIndex -1 keeps focus inside the dialog when its non-focusable area is clicked.
        tabIndex={-1}
        className="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-line bg-white shadow-lg focus:outline-none"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleDialogKeyDown}
      >
        <div className="flex shrink-0 items-center gap-2.5 border-b border-line px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            autoFocus
            role="combobox"
            aria-label="Search sessions"
            aria-autocomplete="list"
            aria-expanded={items.length > 0}
            aria-controls={`${baseId}-listbox`}
            aria-activedescendant={activeIndex >= 0 ? `${baseId}-${activeIndex}` : undefined}
            value={query}
            onChange={(e) => {
              scrollPendingRef.current = true;
              setQuery(e.target.value);
              setCursor(0);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder="Jump to session, agent, or folder..."
            className="min-w-0 flex-1 bg-transparent text-base text-ink placeholder:text-muted focus:outline-none sm:text-sm"
          />
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close quick switcher"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-zinc-100 hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div
          id={`${baseId}-listbox`}
          role="listbox"
          aria-label="Sessions"
          className="max-h-80 min-h-0 flex-1 overflow-y-auto p-2"
        >
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted" role="presentation">
              No sessions found
            </div>
          ) : (
            items.map((pane, idx) => {
              const tab = tabsById.get(pane.tab_id);
              const agent = getAgentMeta(pane, tab);
              const status = getStatusMeta(pane.agent_status);
              const folder = basenamePath(pane.cwd);
              const highlighted = idx === activeIndex;

              return (
                <div
                  key={pane.pane_id}
                  ref={highlighted ? activeOptionRef : undefined}
                  id={`${baseId}-${idx}`}
                  role="option"
                  aria-selected={highlighted}
                  // mousemove (not mouseenter) so keyboard-driven scrolling under a
                  // stationary pointer does not steal the highlight.
                  onMouseMove={() => {
                    if (highlighted) return;
                    scrollPendingRef.current = false;
                    setCursor(idx);
                  }}
                  // Keep focus in the search input when clicking an option.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => selectAt(idx)}
                  className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                    highlighted ? 'bg-subtle' : 'hover:bg-zinc-100'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-sm font-medium text-ink">
                        {getPaneTitle(pane, tab)}
                      </span>
                      {pane.pane_id === selectedPaneId && (
                        <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 text-[10px] text-muted">
                          current
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-2 text-xs text-muted">
                      <span>{agent.label}</span>
                      {folder && folder !== getPaneTitle(pane, tab) && <span className="truncate">{folder}</span>}
                    </div>
                  </div>
                  {status.status !== 'idle' && status.status !== 'unknown' && (
                    <span className={status.status === 'blocked' ? 'text-xs text-amber-800' : 'text-xs text-muted'}>
                      {status.label}
                    </span>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div
          className="hidden shrink-0 items-center justify-between border-t border-line bg-subtle px-4 py-2 text-[11px] text-muted sm:flex"
          aria-hidden="true"
        >
          <span>↑↓ Navigate · ↵ Select</span>
          <span>Esc Close</span>
        </div>
      </div>
    </div>
  );
}
