import { useEffect, useState } from 'react';
import { api } from '../api';
import { formatRelativeTime } from '../utils/format';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function CopilotUsage() {
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof api.copilotUsage>>>();
  useEffect(() => {
    let current = true;
    void api.copilotUsage().catch(() => null).then(value => {
      if (current) setUsage(value);
    });
    return () => { current = false; };
  }, []);

  const ratio = usage?.limitUsd ? usage.usedUsd / usage.limitUsd : null;
  return (
    <section aria-label="Copilot monthly usage" className="min-h-[72px] space-y-2 px-1 py-2 text-sm tabular-nums">
      <div className="flex items-center justify-between gap-3">
        <span className="text-body">Copilot · This month</span>
        <span className="font-semibold text-ink" role="status">
          {usage === undefined ? '…' : !usage ? 'Unavailable' :
            ratio === null ? dollars.format(usage.usedUsd) :
              ratio.toLocaleString('en-US', { style: 'percent', minimumFractionDigits: 2 })}
        </span>
      </div>
      {usage && (
        <>
          {ratio !== null && (
            <div className="h-1 overflow-hidden rounded-full bg-subtle">
              <div className={`h-full rounded-full ${ratio >= 0.9 ? 'bg-rose-600' : ratio >= 0.75 ? 'bg-amber-600' : 'bg-accent'}`}
                style={{ width: Math.min(1, ratio) * 100 + '%' }} />
            </div>
          )}
          <div className="flex flex-wrap justify-between gap-x-2 text-xs text-muted">
            <span>{usage.limitUsd === null ? 'No monthly limit' :
              dollars.format(usage.usedUsd) + ' / ' + dollars.format(usage.limitUsd).replace(/\.00$/, '')}</span>
            <span>Resets {new Date(usage.resetAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
          </div>
          {Date.now() - usage.updatedAt > 300000 && (
            <p className="text-xs text-muted">Updated {formatRelativeTime(usage.updatedAt)}</p>
          )}
        </>
      )}
    </section>
  );
}
