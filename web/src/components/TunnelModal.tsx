import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  Play,
  Shield,
  Smartphone,
  Square,
  X,
} from 'lucide-react';
import { api } from '../api';
import type { TunnelStatus } from '../types';

interface TunnelModalProps {
  open: boolean;
  onClose: () => void;
  onStatusChange?: (status: TunnelStatus) => void;
}

export function TunnelModal({ open, onClose, onStatusChange }: TunnelModalProps) {
  const [status, setStatus] = useState<TunnelStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [anonymous, setAnonymous] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getTunnel();
      setStatus(data);
      setAnonymous(data.authMode === 'anonymous');
      onStatusChange?.(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load tunnel status');
    } finally {
      setLoading(false);
    }
  }, [onStatusChange]);

  useEffect(() => {
    if (open) {
      void loadStatus();
    }
  }, [open, loadStatus]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || (!mutating && !status?.installing)) return;
    const timer = window.setInterval(() => {
      void api
        .getTunnel()
        .then((next) => {
          setStatus(next);
          onStatusChange?.(next);
        })
        .catch(() => {
          // Ignore transient poll errors while starting/downloading
        });
    }, 600);
    return () => window.clearInterval(timer);
  }, [open, mutating, status?.installing, onStatusChange]);

  if (!open) return null;

  const handleStart = async () => {
    setMutating(true);
    setError(null);
    try {
      const next = await api.startTunnel(anonymous);
      setStatus(next);
      onStatusChange?.(next);
      if (next.error) setError(next.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start DevTunnel');
    } finally {
      setMutating(false);
    }
  };

  const handleStop = async () => {
    setMutating(true);
    setError(null);
    try {
      const next = await api.stopTunnel();
      setStatus(next);
      onStatusChange?.(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to stop DevTunnel');
    } finally {
      setMutating(false);
    }
  };

  const handleCopy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedUrl(value);
      window.setTimeout(() => setCopiedUrl((cur) => (cur === value ? null : cur)), 1600);
    } catch {
      // Ignore
    }
  };

  const activeUrl = status?.url || status?.localUrl || window.location.origin;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Remote access"
      className="fixed inset-0 z-50 flex items-end justify-center bg-ink/25 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-t-3xl border border-line bg-white shadow-lg sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-line bg-subtle text-emerald-800">
              <Globe className="h-4.5 w-4.5" />
            </div>
            <div>
              <h2 className="text-[15px] font-semibold text-ink">Remote Access</h2>
              <p className="text-xs text-muted">Connect from iPhone via DevTunnel</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-muted hover:bg-zinc-100 hover:text-ink"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        <div className="max-h-[78dvh] space-y-4 overflow-y-auto px-5 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {loading && !status ? (
            <div className="flex items-center justify-center py-10 text-muted">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              <span className="text-sm">Checking tunnel status...</span>
            </div>
          ) : (
            <>
              {/* QR Code Card */}
              {status?.qrDataUrl && (
                <div className="flex flex-col items-center rounded-2xl border border-line bg-subtle p-4">
                  <div className="rounded-2xl bg-white p-2.5 shadow-lg">
                    <img
                      src={status.qrDataUrl}
                      alt="Scan to open Herdr Mobile"
                      className="h-44 w-44 object-contain"
                    />
                  </div>
                  <p className="mt-2.5 text-xs font-medium text-body">
                    {status.running ? 'Scan with iPhone Camera to open HTTPS tunnel' : 'Scan on same Wi-Fi network'}
                  </p>
                </div>
              )}

              {/* URLs */}
              <div className="space-y-2">
                {status?.url && (
                  <div className="rounded-2xl border border-emerald-500/25 bg-emerald-500/[0.07] p-3">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-800">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                        DevTunnel HTTPS ({status.authMode || 'private'})
                      </span>
                      <a
                        href={status.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] text-emerald-800 hover:text-emerald-950"
                      >
                        Open
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                    <div className="flex items-center gap-2">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink">
                        {status.url}
                      </code>
                      <button
                        type="button"
                        onClick={() => void handleCopy(status.url!)}
                        className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-line bg-subtle/90 px-2.5 text-xs font-medium text-ink hover:bg-zinc-200"
                      >
                        {copiedUrl === status.url ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-800" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}

                <div className="rounded-2xl border border-line bg-subtle p-3">
                  <div className="mb-1 text-[11px] font-medium text-muted">Local URL</div>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate font-mono text-xs text-body">
                      {status?.localUrl || activeUrl}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopy(status?.localUrl || activeUrl)}
                      className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-line bg-white px-2.5 text-xs font-medium text-body hover:text-ink"
                    >
                      {copiedUrl === (status?.localUrl || activeUrl) ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-800" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>

              {/* Live CLI download / installation progress */}
              {status?.installing && (
                <div className="flex items-center gap-2.5 rounded-2xl border border-violet-500/30 bg-violet-500/[0.09] px-3.5 py-2.5 text-xs text-violet-800">
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-violet-800" />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-violet-800">Installing DevTunnels CLI (first-time setup)</p>
                    <p className="mt-0.5 break-words text-[11px] leading-snug text-violet-800">
                      {status.installMessage || 'Downloading official Microsoft Dev Tunnels CLI...'}
                    </p>
                  </div>
                </div>
              )}

              {/* One-time DevTunnel sign-in guidance */}
              {status?.authRequired && (
                <div className="space-y-2 rounded-2xl border border-amber-500/35 bg-amber-500/[0.08] p-3.5 text-xs text-amber-800">
                  <p className="font-semibold text-amber-800">One-time DevTunnel sign-in required</p>
                  <p className="text-[11px] leading-relaxed text-amber-800">
                    The DevTunnels CLI is ready. Sign in once in your terminal (or restart with{' '}
                    <code className="rounded bg-subtle px-1 py-0.5 font-mono text-[10.5px]">
                      herdr-mobile --tunnel
                    </code>
                    ), then tap Start again:
                  </p>
                  {[
                    { label: 'Microsoft', cmd: status.loginCommand || 'devtunnel user login' },
                    { label: 'GitHub', cmd: status.loginCommandGithub || 'devtunnel user login -g' },
                  ].map((item) => (
                    <div
                      key={item.label}
                      className="flex items-center gap-2 rounded-xl border border-line bg-subtle px-2.5 py-1.5"
                    >
                      <span className="w-16 shrink-0 text-[10.5px] font-semibold text-amber-800">
                        {item.label}
                      </span>
                      <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink">
                        {item.cmd}
                      </code>
                      <button
                        type="button"
                        onClick={() => void handleCopy(item.cmd)}
                        className="flex h-7 shrink-0 items-center gap-1 rounded-lg border border-line bg-subtle/90 px-2 text-[11px] font-medium text-ink hover:bg-zinc-200"
                      >
                        {copiedUrl === item.cmd ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-800" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Error banner */}
              {(error || status?.error) && !status?.authRequired && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-800">
                  {error || status?.error}
                </div>
              )}

              {/* Tunnel controls */}
              <div className="space-y-2.5 rounded-2xl border border-line bg-subtle p-3.5">
                {!status?.running && (
                  <label className="flex cursor-pointer items-start gap-2.5 text-xs text-body">
                    <input
                      type="checkbox"
                      checked={anonymous}
                      onChange={(e) => setAnonymous(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-line bg-subtle accent-emerald-500"
                    />
                    <span>
                      <span className="font-medium text-ink">Anonymous / Public access</span>
                      <span className="mt-0.5 block text-[11px] text-muted">
                        Unchecked uses Private Microsoft Auth (recommended).
                      </span>
                    </span>
                  </label>
                )}

                {status?.running ? (
                  <button
                    type="button"
                    onClick={() => void handleStop()}
                    disabled={mutating}
                    className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/15 text-sm font-semibold text-rose-800 transition-all hover:bg-rose-500/25 active:scale-[0.99] disabled:opacity-50"
                  >
                    {mutating ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Square className="h-3.5 w-3.5 fill-current" />
                    )}
                    <span>Stop DevTunnel</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleStart()}
                    disabled={mutating || Boolean(status?.installing)}
                    className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-accent text-sm font-semibold text-white transition-all hover:bg-emerald-900 active:scale-[0.99] disabled:opacity-50"
                  >
                    {mutating ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5 fill-current" />
                    )}
                    <span>Start DevTunnel</span>
                  </button>
                )}
              </div>

              {/* iPhone PWA Install Instructions */}
              <div className="flex items-start gap-2.5 rounded-2xl border border-line bg-subtle p-3 text-xs text-muted">
                <Smartphone className="mt-0.5 h-4 w-4 shrink-0 text-muted" />
                <div className="space-y-0.5 leading-relaxed">
                  <p className="font-medium text-body">Install on iPhone (Full-Screen App)</p>
                  <p>
                    1. Open the tunnel URL in Safari, then tap the Share icon.
                    <br />
                    2. Choose <span className="text-ink">Add to Home Screen</span> for native standalone mode.
                  </p>
                </div>
              </div>

              {!anonymous && !status?.running && (
                <div className="flex items-center gap-1.5 px-1 text-[11px] text-muted">
                  <Shield className="h-3.5 w-3.5 shrink-0 text-emerald-800" />
                  <span>Private DevTunnels require signing in with your Microsoft or GitHub account.</span>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
