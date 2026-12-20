import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, Loader2 } from 'lucide-react';
import { api } from '../api';
import { useSwipeBack } from '../hooks/useSwipeBack';
import { MarkdownContent } from './MarkdownContent';

export interface ReportLink {
  paneId: string;
  sessionId: string;
  messageId: string;
  href: string;
  title: string;
}

export function ReportReader({ link, onClose }: { link: ReportLink; onClose: () => void }) {
  const [markdown, setMarkdown] = useState<string | null>();
  const dialog = useRef<HTMLDivElement>(null);
  const swipe = useSwipeBack(onClose);

  useEffect(() => {
    const controller = new AbortController();
    const previous = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
    void api.readReport(link, controller.signal).then(({ markdown }) => {
      if (!controller.signal.aborted) setMarkdown(markdown);
    }).catch(() => {
      if (!controller.signal.aborted) setMarkdown(null);
    });
    return () => {
      controller.abort();
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, [link]);

  return createPortal(
    <div
      {...swipe}
      ref={dialog}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={link.title}
      onKeyDown={e => {
        if (e.key === 'Escape' && e.currentTarget.contains(e.target as Node)) onClose();
      }}
      className="app-shell z-[60] flex flex-col bg-canvas text-ink outline-none"
    >
      <header className="pt-safe shrink-0 border-b border-line">
        <div className="mx-auto flex h-11 max-w-3xl items-center gap-1.5 px-2">
          <button
            type="button"
            aria-label="Back to conversation"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-body active:bg-subtle"
            onClick={onClose}
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <h2 className="truncate text-[14.5px] font-semibold">{link.title}</h2>
        </div>
      </header>
      <div className="flex-1 overflow-y-auto overscroll-contain">
        <article className="mx-auto max-w-3xl px-4 pt-4 pb-[calc(var(--safe-bottom,0px)+2rem)]">
          {markdown === undefined ? (
            <Loader2 role="status" aria-label="Loading report" className="mx-auto mt-8 h-5 w-5 text-muted motion-safe:animate-spin" />
          ) : markdown ? (
            <MarkdownContent content={markdown} className="text-[16px]" />
          ) : (
            <p role="alert" className="text-sm text-muted">
              This report is unavailable. The reader may have closed on your computer.
            </p>
          )}
        </article>
      </div>
    </div>,
    document.body,
  );
}
