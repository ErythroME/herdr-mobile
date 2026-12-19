import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as webpush from 'web-push';

export interface PushPreferences {
  enabled: boolean;
  notifyBlocked: boolean;
  notifyDone: boolean;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface StoredPushSubscription extends PushSubscriptionInput {
  prefs: PushPreferences;
  userAgent?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PushPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
  machineId: string;
  paneId?: string;
  status?: 'blocked' | 'done' | 'test';
}

export interface PushManagerOptions {
  configPath?: string;
  subject?: string;
  sender?: (sub: PushSubscriptionInput, payload: string) => Promise<void>;
}

export interface AgentTransitionEvent {
  turnId?: string;
  machineId: string;
  machineLabel: string;
  paneId: string;
  title: string;
  status: 'blocked' | 'done';
  preview?: string;
}

export class PushError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'PushError';
    this.statusCode = statusCode;
  }
}

interface PersistedPushConfig {
  vapidKeys: {
    publicKey: string;
    privateKey: string;
  };
  subscriptions: StoredPushSubscription[];
}

const DEFAULT_PREFERENCES: PushPreferences = {
  enabled: true,
  notifyBlocked: true,
  notifyDone: true,
};

const DEDUP_WINDOW_MS = 8000;

function isValidEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string') return false;
  const trimmed = endpoint.trim();
  return trimmed.startsWith('https://') || trimmed.startsWith('http://');
}

function getPushErrorStatusCode(err: unknown): number | null {
  if (err && typeof err === 'object' && 'statusCode' in err) {
    const code = (err as { statusCode?: unknown }).statusCode;
    if (typeof code === 'number') return code;
  }
  return null;
}

function isExpiredSubscriptionError(err: unknown): boolean {
  const code = getPushErrorStatusCode(err);
  return code === 404 || code === 410;
}

function normalizePreferences(
  base: PushPreferences,
  patch?: Partial<PushPreferences>,
): PushPreferences {
  return {
    enabled: typeof patch?.enabled === 'boolean' ? patch.enabled : base.enabled,
    notifyBlocked:
      typeof patch?.notifyBlocked === 'boolean' ? patch.notifyBlocked : base.notifyBlocked,
    notifyDone: typeof patch?.notifyDone === 'boolean' ? patch.notifyDone : base.notifyDone,
  };
}

function parseStoredSubscription(raw: unknown): StoredPushSubscription | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!isValidEndpoint(obj.endpoint)) return null;
  const keys = obj.keys as Record<string, unknown> | undefined;
  if (
    !keys ||
    typeof keys !== 'object' ||
    typeof keys.p256dh !== 'string' ||
    !keys.p256dh.trim() ||
    typeof keys.auth !== 'string' ||
    !keys.auth.trim()
  ) {
    return null;
  }
  const rawPrefs = obj.prefs && typeof obj.prefs === 'object'
    ? (obj.prefs as Partial<PushPreferences>)
    : undefined;
  const now = Date.now();
  return {
    endpoint: obj.endpoint.trim(),
    keys: {
      p256dh: keys.p256dh.trim(),
      auth: keys.auth.trim(),
    },
    prefs: normalizePreferences(DEFAULT_PREFERENCES, rawPrefs),
    ...(typeof obj.userAgent === 'string' && obj.userAgent.trim()
      ? { userAgent: obj.userAgent.trim() }
      : {}),
    createdAt: typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : now,
  };
}

export class PushManager {
  private readonly configPath: string;
  private readonly subject: string;
  private readonly sender: (sub: PushSubscriptionInput, payload: string) => Promise<void>;
  private readonly vapidKeys: { publicKey: string; privateKey: string };
  private readonly subscriptions = new Map<string, StoredPushSubscription>();
  private readonly recentNotifications = new Map<string, number>();
  private persisted = false;

  constructor(options: PushManagerOptions = {}) {
    this.configPath =
      options.configPath ?? path.join(os.homedir(), '.herdr-web', 'push.json');
    this.subject =
      options.subject ??
      (process.env.HERDR_PUSH_SUBJECT?.trim() || 'mailto:notifications@herdr.dev');

    const loaded = this.loadFromDisk();
    if (loaded) {
      this.vapidKeys = loaded.vapidKeys;
      for (const sub of loaded.subscriptions) {
        this.subscriptions.set(sub.endpoint, sub);
      }
      this.persisted = true;
    } else {
      this.vapidKeys = webpush.generateVAPIDKeys();
      this.persisted = false;
    }

    this.sender =
      options.sender ??
      (async (sub: PushSubscriptionInput, payload: string) => {
        await webpush.sendNotification(sub, payload, {
          vapidDetails: {
            subject: this.subject,
            publicKey: this.vapidKeys.publicKey,
            privateKey: this.vapidKeys.privateKey,
          },
          urgency: 'high',
          TTL: 300,
        });
      });
  }

  private loadFromDisk(): PersistedPushConfig | null {
    try {
      if (!fs.existsSync(this.configPath)) {
        return null;
      }
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const vapid = parsed?.vapidKeys as Record<string, unknown> | undefined;
      if (
        !vapid ||
        typeof vapid !== 'object' ||
        typeof vapid.publicKey !== 'string' ||
        !vapid.publicKey.trim() ||
        typeof vapid.privateKey !== 'string' ||
        !vapid.privateKey.trim()
      ) {
        return null;
      }
      const subscriptions: StoredPushSubscription[] = [];
      if (Array.isArray(parsed.subscriptions)) {
        for (const item of parsed.subscriptions) {
          const valid = parseStoredSubscription(item);
          if (valid) subscriptions.push(valid);
        }
      }
      return {
        vapidKeys: {
          publicKey: vapid.publicKey.trim(),
          privateKey: vapid.privateKey.trim(),
        },
        subscriptions,
      };
    } catch {
      return null;
    }
  }

  private persist(): void {
    const dir = path.dirname(this.configPath);
    fs.mkdirSync(dir, { recursive: true });
    const data: PersistedPushConfig = {
      vapidKeys: this.vapidKeys,
      subscriptions: Array.from(this.subscriptions.values()),
    };
    fs.writeFileSync(this.configPath, JSON.stringify(data, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    this.persisted = true;
  }

  private ensurePersisted(): void {
    if (!this.persisted) {
      this.persist();
    }
  }

  getPublicKey(): string {
    this.ensurePersisted();
    return this.vapidKeys.publicKey;
  }

  getSubscriptionCount(): number {
    return this.subscriptions.size;
  }

  hasActiveSubscribers(): boolean {
    for (const sub of this.subscriptions.values()) {
      if (sub.prefs.enabled && (sub.prefs.notifyBlocked || sub.prefs.notifyDone)) {
        return true;
      }
    }
    return false;
  }

  upsertSubscription(
    sub: PushSubscriptionInput,
    prefs?: Partial<PushPreferences>,
    userAgent?: string,
  ): PushPreferences {
    if (!sub || typeof sub !== 'object') {
      throw new PushError(400, 'subscription object is required');
    }
    if (!isValidEndpoint(sub.endpoint)) {
      throw new PushError(400, 'subscription.endpoint must be a valid http(s) URL');
    }
    if (
      !sub.keys ||
      typeof sub.keys !== 'object' ||
      typeof sub.keys.p256dh !== 'string' ||
      !sub.keys.p256dh.trim() ||
      typeof sub.keys.auth !== 'string' ||
      !sub.keys.auth.trim()
    ) {
      throw new PushError(400, 'subscription.keys.p256dh and subscription.keys.auth are required');
    }

    const endpoint = sub.endpoint.trim();
    const existing = this.subscriptions.get(endpoint);
    const now = Date.now();
    const nextPrefs = normalizePreferences(existing?.prefs ?? DEFAULT_PREFERENCES, prefs);
    const trimmedUa = typeof userAgent === 'string' && userAgent.trim() ? userAgent.trim() : undefined;

    const stored: StoredPushSubscription = {
      endpoint,
      keys: {
        p256dh: sub.keys.p256dh.trim(),
        auth: sub.keys.auth.trim(),
      },
      prefs: nextPrefs,
      ...(trimmedUa
        ? { userAgent: trimmedUa }
        : existing?.userAgent
          ? { userAgent: existing.userAgent }
          : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.subscriptions.set(endpoint, stored);
    this.persist();
    return { ...nextPrefs };
  }

  updatePreferences(
    endpoint: string,
    prefs: Partial<PushPreferences>,
  ): PushPreferences | null {
    const trimmed = typeof endpoint === 'string' ? endpoint.trim() : '';
    if (!trimmed) return null;
    const existing = this.subscriptions.get(trimmed);
    if (!existing) return null;

    existing.prefs = normalizePreferences(existing.prefs, prefs);
    existing.updatedAt = Date.now();
    this.persist();
    return { ...existing.prefs };
  }

  removeSubscription(endpoint: string): boolean {
    const trimmed = typeof endpoint === 'string' ? endpoint.trim() : '';
    if (!trimmed) return false;
    const deleted = this.subscriptions.delete(trimmed);
    if (deleted) {
      this.persist();
    }
    return deleted;
  }

  async sendTestNotification(endpoint: string): Promise<void> {
    const trimmed = typeof endpoint === 'string' ? endpoint.trim() : '';
    if (!trimmed) {
      throw new PushError(400, 'endpoint is required');
    }
    const stored = this.subscriptions.get(trimmed);
    if (!stored) {
      throw new PushError(400, 'Push subscription not found — please enable notifications first');
    }

    const payload: PushPayload = {
      title: 'Herdr Push Ready',
      body: 'You will get alerts here when agents need input or finish.',
      tag: 'herdr-test',
      url: '/',
      machineId: 'local',
      status: 'test',
    };

    try {
      await this.sender(
        {
          endpoint: stored.endpoint,
          keys: {
            p256dh: stored.keys.p256dh,
            auth: stored.keys.auth,
          },
        },
        JSON.stringify(payload),
      );
    } catch (err) {
      if (isExpiredSubscriptionError(err)) {
        this.removeSubscription(stored.endpoint);
        throw new PushError(400, 'Subscription expired — please re-enable notifications');
      }
      throw new PushError(502, err instanceof Error ? err.message : String(err));
    }
  }

  async notifyAgentTransition(
    event: AgentTransitionEvent,
    options?: { skipEndpoints?: ReadonlySet<string> },
  ): Promise<number> {
    const skipEndpoints = options?.skipEndpoints;
    const targets: StoredPushSubscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (!sub.prefs.enabled) continue;
      if (event.status === 'blocked' && !sub.prefs.notifyBlocked) continue;
      if (event.status === 'done' && !sub.prefs.notifyDone) continue;
      if (skipEndpoints?.has(sub.endpoint)) continue;
      targets.push(sub);
    }

    if (targets.length === 0) {
      return 0;
    }

    const now = Date.now();
    const dedupKey = `${event.machineId}\0${event.paneId}\0${event.status}` + '\0' + (event.turnId ?? '');
    const prevAt = this.recentNotifications.get(dedupKey);
    if (prevAt !== undefined && now - prevAt < DEDUP_WINDOW_MS) {
      return 0;
    }
    this.recentNotifications.set(dedupKey, now);

    // Periodically prune stale dedup keys
    if (this.recentNotifications.size > 200) {
      for (const [key, ts] of this.recentNotifications.entries()) {
        if (now - ts >= DEDUP_WINDOW_MS) {
          this.recentNotifications.delete(key);
        }
      }
    }

    const prefix = event.machineId !== 'local' ? `[${event.machineLabel}] ` : '';
    const preview = event.preview?.trim() || '';
    const title =
      event.status === 'blocked'
        ? `${prefix}${event.title} needs your input`
        : `${prefix}${event.title} finished`;
    const body =
      event.status === 'blocked'
        ? preview || 'Tap to approve or respond.'
        : preview || 'Agent finished its turn.';

    const payload: PushPayload = {
      title,
      body,
      tag: `herdr-${event.machineId}-${event.paneId}-${event.status}`,
      url: `/?machine=${encodeURIComponent(event.machineId)}&pane=${encodeURIComponent(event.paneId)}`,
      machineId: event.machineId,
      paneId: event.paneId,
      status: event.status,
    };
    const serialized = JSON.stringify(payload);

    const results = await Promise.allSettled(
      targets.map((sub) =>
        this.sender(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.keys.p256dh,
              auth: sub.keys.auth,
            },
          },
          serialized,
        ),
      ),
    );

    let sentCount = 0;
    let pruned = false;
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === 'fulfilled') {
        sentCount += 1;
      } else if (isExpiredSubscriptionError(result.reason)) {
        if (this.subscriptions.delete(targets[i].endpoint)) {
          pruned = true;
        }
      }
    }

    if (pruned) {
      this.persist();
    }

    return sentCount;
  }
}
