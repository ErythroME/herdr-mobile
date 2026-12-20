import { useSwipeBack } from '../hooks/useSwipeBack';
import { useEffect, useMemo, useState, type ComponentType, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Code2, Loader2, Maximize2, Network, X } from 'lucide-react';

type Mermaid = (typeof import('mermaid'))['default'];

let mermaidLoad: Promise<Mermaid> | null = null;

/** Mermaid is large: it loads once, and only when a chat shows a diagram. */
function loadMermaid(): Promise<Mermaid> {
  if (!mermaidLoad) {
    mermaidLoad = import('mermaid').then(
      ({ default: mermaid }) => {
        mermaid.initialize({
          startOnLoad: false,
          // Diagram text comes from agents and whatever they read: strict keeps labels as text, drops click
          // handlers, and Mermaid sanitizes the SVG it returns.
          securityLevel: 'strict',
          theme: 'neutral',
          fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
          suppressErrorRendering: true,
        });
        return mermaid;
      },
      (err: unknown) => {
        // A failed download is tried again with the next diagram.
        mermaidLoad = null;
        throw err;
      },
    );
  }
  return mermaidLoad;
}

/** How long a source that can't be drawn must stay unchanged before it shows as code. */
const MERMAID_FAILURE_SETTLE_MS = 1200;

/** Drawn diagrams by source, so a chat update or a remount doesn't lay a diagram out again. */
const drawnSvgs = new Map<string, string>();
const MAX_DRAWN_SVGS = 50;
let drawCount = 0;

/** The diagram as SVG, or null when its source doesn't parse (for example while the agent is still writing it). */
async function drawMermaid(source: string): Promise<string | null> {
  const known = drawnSvgs.get(source);
  if (known) return known;
  const mermaid = await loadMermaid();
  if (!(await mermaid.parse(source, { suppressErrors: true }))) return null;
  const id = `herdr-mermaid-${++drawCount}`;
  try {
    const { svg } = await mermaid.render(id, source);
    drawnSvgs.set(source, svg);
    if (drawnSvgs.size > MAX_DRAWN_SVGS) {
      const oldest = drawnSvgs.keys().next().value;
      if (oldest !== undefined) drawnSvgs.delete(oldest);
    }
    return svg;
  } catch {
    // Mermaid lays out in temporary elements on the page: don't leave them behind.
    document.getElementById(`d${id}`)?.remove();
    document.getElementById(id)?.remove();
    return null;
  }
}

function HeaderButton({
  icon: Icon,
  label,
  onClick,
  iconOnly = false,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  onClick: () => void;
  iconOnly?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-zinc-100 hover:text-ink active:scale-95"
    >
      <Icon className="h-3 w-3" />
      {!iconOnly && <span>{label}</span>}
    </button>
  );
}

function MermaidFullScreen({ svg, onClose }: { svg: string; onClose: () => void }) {
  // Mermaid fits the SVG to its container (max-width set to the drawn width): here it shows at that drawn
  // width and scrolls.
  const naturalWidth = useMemo(() => {
    const match = /max-width:\s*([\d.]+)px/.exec(svg);
    return match ? Math.ceil(Number(match[1])) : null;
  }, [svg]);
  const fullSvg = useMemo(() => svg.replace(/max-width:\s*[\d.]+px;?/, ''), [svg]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const swipe = useSwipeBack(onClose);
  return createPortal(
    <div
      {...swipe}
      role="dialog"
      aria-modal="true"
      aria-label="Diagram"
      data-testid="mermaid-fullscreen"
      className="fixed inset-0 z-[70] flex flex-col bg-canvas/95 backdrop-blur-sm"
    >
      <div className="flex items-center justify-between px-4 pt-[calc(var(--safe-top-effective,0px)+0.75rem)] pb-2">
        <span className="text-[13px] font-medium text-body">Diagram</span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close diagram"
          className="rounded-full border border-line bg-subtle p-2 text-ink transition-colors hover:bg-zinc-100 active:scale-95"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain px-4 pb-[calc(var(--safe-bottom,0px)+1rem)]">
        <div
          data-testid="mermaid-fullscreen-svg"
          className="[&_svg]:h-auto"
          style={naturalWidth ? { width: naturalWidth } : undefined}
          dangerouslySetInnerHTML={{ __html: fullSvg }}
        />
      </div>
    </div>,
    document.body,
  );
}

/**
 * A ```mermaid block drawn as a diagram. Until it is drawn, and whenever it can't be (a diagram still being
 * written, a syntax error), it is the ordinary code card.
 */
export function MermaidBlock({
  source,
  renderCode,
}: {
  source: string;
  /** The block as a code card; `action` goes in its header. */
  renderCode: (action?: ReactNode) => ReactNode;
}) {
  // The outcome for the current source (its SVG, or null when it can't be drawn), and the last diagram this
  // block drew: a diagram still being written stays on screen while its next version draws.
  const [result, setResult] = useState<{ source: string; svg: string | null } | null>(() => {
    const known = drawnSvgs.get(source);
    return known ? { source, svg: known } : null;
  });
  const [lastSvg, setLastSvg] = useState<string | null>(() => drawnSvgs.get(source) ?? null);
  const [showCode, setShowCode] = useState(false);
  const [fullScreen, setFullScreen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let settleTimer: number | undefined;
    const settle = (svg: string | null) => {
      if (cancelled) return;
      if (svg) {
        setResult({ source, svg });
        setLastSvg(svg);
        return;
      }
      // A diagram being written fails to parse until it is complete: it becomes code only once its source has
      // stopped changing for a moment.
      settleTimer = window.setTimeout(() => setResult({ source, svg: null }), MERMAID_FAILURE_SETTLE_MS);
    };
    drawMermaid(source).then(settle, () => settle(null));
    return () => {
      cancelled = true;
      window.clearTimeout(settleTimer);
    };
  }, [source]);

  const current = result?.source === source ? result : null;
  // Still drawing this source: the last drawn version, if there is one.
  const svg = current ? current.svg : lastSvg;
  if (!svg) {
    return (
      <>
        {renderCode(
          current ? undefined : (
            <span className="inline-flex items-center gap-1 px-1 text-[11px] text-muted">
              <Loader2 className="h-3 w-3 animate-spin" />
              Drawing…
            </span>
          ),
        )}
      </>
    );
  }
  if (showCode) {
    return <>{renderCode(<HeaderButton icon={Network} label="Diagram" onClick={() => setShowCode(false)} />)}</>;
  }
  return (
    <div
      data-testid="mermaid-diagram"
      className="my-2.5 min-w-0 max-w-full overflow-hidden rounded-xl border border-line bg-subtle shadow-sm"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line bg-subtle px-3 py-1.5">
        <span className="font-mono text-[11px] font-medium text-muted">mermaid</span>
        <div className="flex items-center gap-1">
          <HeaderButton icon={Code2} label="Code" onClick={() => setShowCode(true)} />
          <HeaderButton icon={Maximize2} label="Full screen" onClick={() => setFullScreen(true)} iconOnly />
        </div>
      </div>
      <div
        role="img"
        aria-label="Mermaid diagram"
        className="max-w-full overflow-x-auto p-3 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      {fullScreen && <MermaidFullScreen svg={svg} onClose={() => setFullScreen(false)} />}
    </div>
  );
}
