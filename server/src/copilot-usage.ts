import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

interface Usage {
  usedUsd: number;
  limitUsd: number | null;
  resetAt: number;
  updatedAt: number;
}

export function parseCopilotUsage(json: string, now: number): Usage | null {
  const data = JSON.parse(json);
  const quota = data?.quota_snapshots?.premium_interactions;
  if (quota?.token_based_billing !== true) return null;
  const used = quota.credits_used;
  const limit = quota.unlimited === true ? null : quota.entitlement;
  const resetAt = Date.parse(data.quota_reset_date_utc ?? data.quota_reset_date);
  if (!Number.isFinite(used) || used < 0 || !(resetAt > now) ||
      (quota.unlimited !== true && (!Number.isFinite(limit) || limit <= 0))) return null;
  // GitHub AI credits are cents, not token counts or individual requests.
  return { usedUsd: used / 100, limitUsd: limit === null ? null : limit / 100, resetAt, updatedAt: now };
}

async function fetchUsage(): Promise<string> {
  // Use the host's signed-in gh account, as Codex Status does.
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1' };
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_DEBUG']) delete env[key];
  const { stdout } = await promisify(execFile)('gh', ['api', '--hostname', 'github.com', '/copilot_internal/user'],
    { env, windowsHide: true, timeout: 10000, encoding: 'utf8' });
  return stdout;
}

export function createUsageReader(fetchJson = fetchUsage) {
  let cached: Usage | null = null;
  let retryAt = 0;
  let pending: Promise<void> | undefined;

  return async () => {
    if (Date.now() >= retryAt && !pending) {
      pending = fetchJson().then(json => {
        cached = parseCopilotUsage(json, Date.now());
        retryAt = cached ? Math.min(cached.resetAt, Date.now() + 300000) : Date.now() + 60000;
      }).catch(() => {
        retryAt = Date.now() + 60000;
      }).finally(() => { pending = undefined; });
    }
    await pending;
    return cached && cached.resetAt > Date.now() ? cached : null;
  };
}
