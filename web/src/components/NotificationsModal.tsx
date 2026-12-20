import { useSwipeBack } from '../hooks/useSwipeBack';
import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Loader2,
  Send,
  Share,
  Smartphone,
  X,
} from 'lucide-react';
import type { UsePushNotificationsResult } from '../hooks/usePushNotifications';

interface NotificationsModalProps {
  open: boolean;
  onClose: () => void;
  push: UsePushNotificationsResult;
}

interface SwitchProps {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onToggle: () => void;
}

function ToggleSwitch({ checked, disabled, label, onToggle }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-200 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45 ${
        checked
          ? 'border-accent bg-accent'
          : 'border-line bg-zinc-200'
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-5.5 w-5.5 transform rounded-full bg-white shadow-md transition-transform duration-200 ${
          checked ? 'translate-x-[22px]' : 'translate-x-[2px]'
        }`}
      />
    </button>
  );
}

export function NotificationsModal({ open, onClose, push }: NotificationsModalProps) {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (!open) {
      setTestResult(null);
      setTesting(false);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const swipe = useSwipeBack(onClose);
  if (!open) return null;

  const masterDisabled =
    push.busy ||
    (push.needsHomeScreenInstall && !push.notificationSupported) ||
    (!push.pushSupported && !push.notificationSupported);

  const handleToggleMaster = async () => {
    setTestResult(null);
    await push.updatePrefs({ enabled: !push.isActive });
  };

  const handleToggleBlocked = async () => {
    await push.updatePrefs({ notifyBlocked: !push.prefs.notifyBlocked });
  };

  const handleToggleDone = async () => {
    await push.updatePrefs({ notifyDone: !push.prefs.notifyDone });
  };

  const handleSendTest = async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    const res = await push.sendTest();
    setTesting(false);
    if (res.ok) {
      setTestResult({ ok: true, message: 'Test push sent!' });
    } else {
      setTestResult({ ok: false, message: res.error || 'Failed to send test push' });
    }
  };

  return (
    <div
      {...swipe}
      role="dialog"
      aria-modal="true"
      aria-label="Notifications"
      className="fixed inset-0 z-50 flex items-end justify-center bg-ink/25 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[88dvh] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-line bg-white shadow-lg sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab handle */}
        <div className="flex shrink-0 justify-center pt-2.5 pb-1 sm:hidden">
          <div className="h-1 w-10 rounded-full bg-subtle" />
        </div>

        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-line px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div
              className={`flex h-9 w-9 items-center justify-center rounded-xl border ${
                push.isActive
                  ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-800'
                  : 'border-line bg-subtle text-muted'
              }`}
            >
              <Bell className="h-4.5 w-4.5" />
            </div>
            <div className="flex items-center gap-2">
              <h2 className="text-[16px] font-semibold tracking-tight text-ink">
                Notifications
              </h2>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                  push.isActive
                    ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-800'
                    : 'border-line bg-zinc-200/80 text-muted'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    push.isActive ? 'bg-emerald-400' : 'bg-zinc-500'
                  }`}
                />
                {push.isActive ? 'Active' : 'Off'}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close notifications"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-muted transition-colors hover:bg-zinc-100 hover:text-ink"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {/* iOS Safari regular tab banner */}
          {push.needsHomeScreenInstall && (
            <div className="flex items-start gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-left">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-500/20 text-amber-800">
                <Share className="h-4 w-4" />
              </div>
              <div className="space-y-1 text-xs leading-relaxed">
                <p className="font-semibold text-amber-800">
                  Install to Home Screen for iPhone Push
                </p>
                <p className="text-amber-800">
                  On iOS, tap <span className="font-medium text-amber-800">Share → Add to Home Screen</span>, then open Herdr from your Home Screen icon to receive lock-screen alerts.
                </p>
              </div>
            </div>
          )}

          {/* Denied permission hint */}
          {push.permission === 'denied' && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-xs leading-relaxed text-rose-800">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-800" />
              <div>
                <p className="font-semibold text-rose-800">Notifications are blocked</p>
                <p className="mt-0.5 text-rose-800">
                  Allow notifications for Herdr in your iOS Settings (Notifications → Herdr) or browser site settings, then try again.
                </p>
              </div>
            </div>
          )}

          {/* Runtime error banner */}
          {push.error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-800">
              {push.error}
            </div>
          )}

          {/* Master Toggle Card */}
          <div className="rounded-2xl border border-line bg-white p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <p className="text-[14px] font-semibold text-ink">Push Notifications</p>
                  {push.busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted" />}
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-muted">
                  {push.fallbackOnly && push.isActive
                    ? 'In-tab browser alerts active (Web Push unavailable on this browser)'
                    : 'Receive lock-screen & background alerts on this device'}
                </p>
              </div>
              <ToggleSwitch
                checked={push.isActive}
                disabled={masterDisabled}
                label="Toggle push notifications"
                onToggle={() => void handleToggleMaster()}
              />
            </div>
          </div>

          {/* Granular Triggers */}
          <div className="space-y-2">
            <p className="px-1 text-[11.5px] font-semibold tracking-wide text-muted uppercase">
              Notify me when…
            </p>
            <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
              {/* Blocked / Needs Input */}
              <div className="flex items-center justify-between gap-3 px-4 py-3.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[13.5px] font-medium text-ink">
                      Agent needs input
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted">
                    Approval prompts or questions waiting for you
                  </p>
                </div>
                <ToggleSwitch
                  checked={push.prefs.notifyBlocked}
                  disabled={push.busy}
                  label="Notify when agent needs input"
                  onToggle={() => void handleToggleBlocked()}
                />
              </div>

              {/* Done / Finished */}
              <div className="flex items-center justify-between gap-3 px-4 py-3.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[13.5px] font-medium text-ink">Task finishes</span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted">
                    When Claude, Codex, or Copilot completes a turn
                  </p>
                </div>
                <ToggleSwitch
                  checked={push.prefs.notifyDone}
                  disabled={push.busy}
                  label="Notify when task finishes"
                  onToggle={() => void handleToggleDone()}
                />
              </div>
            </div>
          </div>

          {/* Send Test Notification */}
          {push.isActive && push.subscribed && (
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => void handleSendTest()}
                disabled={testing || push.busy}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-line bg-subtle text-sm font-semibold text-ink transition-all hover:border-zinc-300 hover:bg-zinc-100 active:scale-[0.99] disabled:opacity-50"
              >
                {testing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                <span>{testing ? 'Sending test push…' : 'Send Test Notification'}</span>
              </button>

              {testResult && (
                <div
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium ${
                    testResult.ok
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800'
                      : 'border-rose-500/30 bg-rose-500/10 text-rose-800'
                  }`}
                >
                  {testResult.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{testResult.message}</span>
                </div>
              )}
            </div>
          )}

          {/* Footer Note */}
          <div className="flex items-start gap-2.5 rounded-2xl border border-line bg-subtle p-3 text-xs leading-relaxed text-muted">
            <Smartphone className="mt-0.5 h-4 w-4 shrink-0 text-muted" />
            <p>
              Works even when your iPhone is locked (iOS 16.4+ PWA) and across Local &amp; remote SSH machines.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
