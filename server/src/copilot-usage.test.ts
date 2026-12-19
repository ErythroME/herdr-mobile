import assert from 'node:assert/strict';
import test from 'node:test';
import { createUsageReader, parseCopilotUsage } from './copilot-usage.js';

const now = Date.now();
const reset = now + 86400000;
function response(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    login: 'private-account',
    quota_reset_date_utc: new Date(reset).toISOString(),
    quota_snapshots: { premium_interactions: {
      token_based_billing: true, credits_used: 2425, entitlement: 10000, ...overrides,
    } },
  });
}

test('only reports current AI credit amounts in USD, without account identifiers', () => {
  assert.deepEqual(parseCopilotUsage(response(), now), {
    usedUsd: 24.25, limitUsd: 100, resetAt: reset, updatedAt: now,
  });
  assert.equal(parseCopilotUsage(response({ unlimited: true }), now)?.limitUsd, null);
  assert.equal(parseCopilotUsage(response({ token_based_billing: false }), now), null);
  assert.equal(parseCopilotUsage(response({ entitlement: 0 }), now), null);
  assert.equal(parseCopilotUsage(response(), reset), null);
});

test('coalesces concurrent openings, caches usage and hides upstream errors', async () => {
  let calls = 0;
  const read = createUsageReader(async () => { calls++; return response(); });
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first?.usedUsd, 24.25);
  assert.deepEqual(second, first);
  assert.deepEqual(await read(), first);
  assert.equal(calls, 1);
  const unavailable = createUsageReader(async () => { throw new Error('private error'); });
  assert.equal(await unavailable(), null);
});
