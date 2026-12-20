import { useSwipeBack } from '../hooks/useSwipeBack';
import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Check,
  Folder,
  Loader2,
  Monitor,
  Pencil,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useDesktopControls } from '../hooks/useDesktopControls';
import type { PaneInfo, TabInfo } from '../types';
import { basenamePath, getAgentMeta, getPaneDisplayInfo } from '../utils/format';

interface SessionActionSheetProps {
  open: boolean;
  pane: PaneInfo | null;
  tab?: TabInfo;
  workspaceLabel?: string;
  isArchived: boolean;
  onClose: () => void;
  onToggleArchive: (pane: PaneInfo, nextArchived: boolean) => Promise<void>;
  onRename: (pane: PaneInfo, label: string) => Promise<void>;
  onFocusDesktop: (pane: PaneInfo) => Promise<void>;
  onOpenFullHerdr?: (paneId: string) => void;
  onClosePane: (pane: PaneInfo) => Promise<void>;
}

type BusyAction = 'archive' | 'rename' | 'focus' | 'close' | null;

export function SessionActionSheet({
  open,
  pane,
  tab,
  workspaceLabel,
  isArchived,
  onClose,
  onToggleArchive,
  onRename,
  onFocusDesktop,
  onOpenFullHerdr,
  onClosePane,
}: SessionActionSheetProps) {
  const desktopControls = useDesktopControls();
  const [renaming, setRenaming] = useState(false);
  const [draftLabel, setDraftLabel] = useState('');
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);

  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setRenaming(false);
    setDraftLabel('');
    setConfirmingClose(false);
    setBusyAction(null);
    setError(null);
  }, [open, pane?.pane_id, pane?.terminal_id]);

  useEffect(() => {
    if (!renaming) return;
    const id = window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(id);
  }, [renaming]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (renaming) {
        e.preventDefault();
        setRenaming(false);
        setError(null);
        return;
      }
      if (!busyAction) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, renaming, busyAction, onClose]);

  const swipe = useSwipeBack(busyAction ? undefined : () => {
    if (renaming) {
      setRenaming(false);
      setError(null);
    } else if (confirmingClose) {
      setConfirmingClose(false);
    } else {
      onClose();
    }
  });
  if (!open || !pane) return null;

  const display = getPaneDisplayInfo(pane, tab);
  const agent = getAgentMeta(pane, tab);
  const folder = desktopControls ? basenamePath(pane.cwd) : pane.cwd;
  const subtitleParts = [...new Set([workspaceLabel, folder])].filter(Boolean);
  const isBusy = busyAction !== null;

  const handleToggleArchive = async () => {
    if (isBusy) return;
    setBusyAction('archive');
    setError(null);
    try {
      await onToggleArchive(pane, !isArchived);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update archive');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartRename = () => {
    if (isBusy) return;
    setConfirmingClose(false);
    setError(null);
    setDraftLabel(display.title);
    setRenaming(true);
  };

  const handleSubmitRename = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isBusy) return;
    const trimmed = draftLabel.trim();
    if (!trimmed) {
      setError('Session name cannot be empty');
      return;
    }
    setBusyAction('rename');
    setError(null);
    try {
      await onRename(pane, trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rename session');
    } finally {
      setBusyAction(null);
    }
  };

  const handleFocus = async () => {
    if (isBusy) return;
    setBusyAction('focus');
    setError(null);
    try {
      await onFocusDesktop(pane);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to focus session');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCloseAction = async () => {
    if (isBusy) return;
    if (!confirmingClose) {
      setRenaming(false);
      setError(null);
      setConfirmingClose(true);
      return;
    }
    setBusyAction('close');
    setError(null);
    try {
      await onClosePane(pane);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to close session');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      {...swipe}
      role="dialog"
      aria-modal="true"
      aria-label="Session actions"
      className="modal-viewport z-50 flex select-none [-webkit-touch-callout:none] items-end justify-center bg-ink/25 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => {
        if (!isBusy) onClose();
      }}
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
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-[16px] font-semibold tracking-tight text-ink">
                {display.title}
              </h2>
              <span
                className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold tracking-wide ${agent.badgeClass}`}
              >
                {agent.label}
              </span>
            </div>
            {subtitleParts.length > 0 && (
              <p className="mt-1 flex items-center gap-1.5 text-[12px] text-muted">
                {folder && !workspaceLabel && <Folder className="h-3 w-3 shrink-0 text-muted" />}
                <span className={desktopControls ? 'truncate' : '[overflow-wrap:anywhere]'}>{subtitleParts.join(' / ')}</span>
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="Close actions"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-muted transition-colors hover:bg-zinc-100 hover:text-ink disabled:opacity-40"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        {/* Action rows */}
        <div className="session-actions flex-1 space-y-2 overflow-y-auto px-4 py-3.5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {/* Primary Action: Archive / Restore */}
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleToggleArchive()}
            className={`flex w-full items-center gap-3.5 rounded-2xl border px-3.5 py-3 text-left transition-all active:scale-[0.99] disabled:opacity-50 ${
              isArchived
                ? 'border-emerald-500/30 bg-emerald-500/[0.09] hover:border-emerald-400/45 hover:bg-emerald-500/[0.14]'
                : 'border-violet-500/30 bg-violet-500/[0.09] hover:border-violet-400/45 hover:bg-violet-500/[0.14]'
            }`}
          >
            <div
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                isArchived
                  ? 'bg-emerald-500/20 text-emerald-800'
                  : 'bg-violet-500/20 text-violet-800'
              }`}
            >
              {busyAction === 'archive' ? (
                <Loader2 className="h-4.5 w-4.5 animate-spin" />
              ) : isArchived ? (
                <ArchiveRestore className="h-4.5 w-4.5" />
              ) : (
                <Archive className="h-4.5 w-4.5" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-semibold text-ink">
                {isArchived ? 'Restore from Archive' : 'Archive Session'}
              </p>
              <p className="mt-0.5 text-[12px] text-muted">
                {isArchived
                  ? 'Move back to active list'
                  : 'Hide from list — keeps terminal running'}
              </p>
            </div>
          </button>

          {/* Rename Session */}
          {renaming ? (
            <form
              onSubmit={(e) => void handleSubmitRename(e)}
              className="rounded-2xl border border-line bg-subtle p-3"
            >
              <label className="mb-2 block text-[11px] font-semibold tracking-wide text-muted uppercase">
                Rename Session
              </label>
              <div className="flex items-center gap-2">
                <input
                  ref={renameInputRef}
                  type="text"
                  value={draftLabel}
                  disabled={isBusy}
                  onChange={(e) => setDraftLabel(e.target.value)}
                  onFocus={(e) => {
                    const el = e.currentTarget;
                    window.setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'center' }), 140);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      setRenaming(false);
                      setError(null);
                    }
                  }}
                  placeholder="Session title"
                  className="h-11 min-w-0 flex-1 select-text [-webkit-touch-callout:default] rounded-xl border border-line bg-white px-3 text-[16px] text-ink placeholder:text-muted focus:border-violet-400/50 focus:outline-none sm:h-10 sm:text-[13.5px]"
                />
                <button
                  type="submit"
                  disabled={isBusy}
                  className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-accent px-3.5 text-xs font-semibold text-white transition-all hover:bg-emerald-900 active:scale-95 disabled:opacity-45 sm:h-10"
                >
                  {busyAction === 'rename' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5 stroke-[2.5]" />
                  )}
                  <span>Save</span>
                </button>
              </div>
            </form>
          ) : (
            <button
              type="button"
              disabled={isBusy}
              onClick={handleStartRename}
              className="flex w-full items-center gap-3.5 rounded-2xl border border-line bg-subtle px-3.5 py-3 text-left transition-all hover:border-zinc-300 hover:bg-subtle active:scale-[0.99] disabled:opacity-50"
            >
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-subtle text-body">
                <Pencil className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-medium text-ink">Rename Session</p>
                <p className="hidden md:block mt-0.5 text-[12px] text-muted">
                  Update the tab label in Herdr
                </p>
              </div>
            </button>
          )}

          {!desktopControls && onOpenFullHerdr && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                onClose();
                onOpenFullHerdr(pane.pane_id);
              }}
              className="flex w-full items-center gap-3.5 text-left text-base font-medium text-ink disabled:opacity-50"
            >
              <div className="flex h-10 w-10 shrink-0 items-center justify-center">
                <Terminal className="h-4 w-4" />
              </div>
              Open full Herdr
            </button>
          )}

          {desktopControls && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleFocus()}
              className="flex w-full items-center gap-3.5 rounded-2xl border border-line bg-subtle px-3.5 py-3 text-left transition-all hover:border-zinc-300 hover:bg-subtle active:scale-[0.99] disabled:opacity-50"
            >
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-subtle text-body">
                {busyAction === 'focus' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Monitor className="h-4 w-4" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-medium text-ink">Focus on Desktop</p>
                <p className="mt-0.5 text-[12px] text-muted">
                  Switch active Herdr pane to this session
                </p>
              </div>
            </button>
          )}

          <div className="my-1.5 h-px bg-subtle" />

          {/* Destructive Action: Close Session in Herdr (2-tap inline confirmation) */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleCloseAction()}
              className={`flex min-w-0 flex-1 items-center gap-3.5 rounded-2xl border px-3.5 py-3 text-left transition-all active:scale-[0.99] disabled:opacity-50 ${
                confirmingClose
                  ? 'border-rose-500/50 bg-rose-50 hover:border-rose-400/70'
                  : 'border-rose-500/20 bg-rose-500/[0.07] hover:border-rose-500/35 hover:bg-rose-500/[0.12]'
              }`}
            >
              <div
                className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                  confirmingClose
                    ? 'bg-rose-500/30 text-rose-800'
                    : 'bg-rose-500/15 text-rose-800'
                }`}
              >
                {busyAction === 'close' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : confirmingClose ? (
                  <AlertTriangle className="h-4.5 w-4.5 text-amber-800" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-semibold text-rose-800">
                  {confirmingClose ? 'Tap again to terminate terminal' : 'Close Session in Herdr'}
                </p>
                <p
                  className={`mt-0.5 text-[12px] ${
                    confirmingClose ? 'text-amber-800' : 'text-rose-800'
                  }`}
                >
                  {confirmingClose
                    ? 'This kills the running agent process'
                    : 'Permanently close this pane'}
                </p>
              </div>
            </button>

            {confirmingClose && !isBusy && (
              <button
                type="button"
                onClick={() => setConfirmingClose(false)}
                className="flex h-12 shrink-0 items-center justify-center rounded-2xl border border-line bg-subtle px-3 text-xs font-medium text-body transition-colors hover:bg-zinc-100 hover:text-ink"
              >
                Cancel
              </button>
            )}
          </div>
          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-800">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
