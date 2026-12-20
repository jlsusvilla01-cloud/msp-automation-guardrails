/**
 * Production guardrails for multi-tenant MSP AI automation pipelines.
 * Covers: webhook echo-loop prevention, strict schema/SKU routing,
 * human-in-the-loop approval gates, and bounded backoff retries with jitter.
 */

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/**
 * Prevent PSA webhook infinite echo loops and duplicate processing.
 * @param {{ actorId?: string, idempotencyKey?: string }} event
 * @param {{ botActorId: string, processedKeys: Set<string> }} ctx
 */
export function shouldSkipWebhookLoop(event, { botActorId, processedKeys }) {
  if (!event || typeof event !== 'object') {
    return { skip: true, reason: 'invalid_event' };
  }
  if (event.actorId && event.actorId === botActorId) {
    return { skip: true, reason: 'bot_echo_loop' };
  }
  if (event.idempotencyKey && processedKeys && processedKeys.has(event.idempotencyKey)) {
    return { skip: true, reason: 'duplicate_event' };
  }
  return { skip: false };
}

/**
 * Validate an extracted order/action payload before touching an ERP or PSA.
 * Routes clean records to auto_push, messy data to exception_queue,
 * and destructive/high-value writes to human_approval_gate.
 *
 * @param {object} payload
 * @param {{ catalogSkus: Set<string>, approvalThreshold?: number, minConfidence?: number }} options
 */
export function validateAndRouteOrder(
  payload,
  { catalogSkus, approvalThreshold = 5000, minConfidence = 0.85 }
) {
  const reasons = [];
  if (!payload || typeof payload !== 'object') {
    return { route: 'exception_queue', reasons: ['invalid_payload'], payload };
  }

  if (!payload.tenantId || typeof payload.tenantId !== 'string') {
    reasons.push('missing_tenant_id');
  }
  if (!payload.orderId || typeof payload.orderId !== 'string') {
    reasons.push('missing_order_id');
  }

  const action = (payload.action || 'create_order').toLowerCase();
  if (action === 'refund' || action === 'delete') {
    if (reasons.length > 0) {
      return { route: 'exception_queue', reasons, payload };
    }
    return {
      route: 'human_approval_gate',
      reason: 'exceeds_threshold_or_destructive',
      payload
    };
  }

  if (typeof payload.confidence !== 'number' || payload.confidence < minConfidence) {
    reasons.push(`low_confidence:${payload.confidence ?? 'missing'}`);
  }

  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    reasons.push('missing_items');
  } else {
    payload.items.forEach((item, idx) => {
      if (!item || !item.sku || !catalogSkus.has(item.sku)) {
        reasons.push(`invalid_sku_at_${idx}:${item?.sku ?? 'missing'}`);
      }
      if (!item || typeof item.qty !== 'number' || item.qty <= 0) {
        reasons.push(`invalid_qty_at_${idx}`);
      }
    });
  }

  if (reasons.length > 0) {
    return { route: 'exception_queue', reasons, payload };
  }

  if (typeof payload.totalUsd === 'number' && payload.totalUsd >= approvalThreshold) {
    return {
      route: 'human_approval_gate',
      reason: 'exceeds_threshold_or_destructive',
      payload
    };
  }

  return {
    route: 'auto_push',
    idempotencyKey: `${payload.tenantId}:${payload.orderId}`,
    payload
  };
}

/**
 * Execute an external API call with bounded retries, Retry-After support,
 * exponential backoff + jitter, and safe dead-letter fallback.
 *
 * @param {(ctx: { attempt: number, idempotencyKey: string }) => Promise<{ status: number, retryAfterSec?: number, data?: unknown }>} requestFn
 * @param {{ idempotencyKey: string, maxAttempts?: number, baseMs?: number, maxJitterMs?: number, sleepFn?: (ms: number) => Promise<void> }} options
 */
export async function executeWithBackoff(
  requestFn,
  {
    idempotencyKey,
    maxAttempts = 3,
    baseMs = 200,
    maxJitterMs = 50,
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  }
) {
  let lastStatus = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await requestFn({ attempt, idempotencyKey });
    lastStatus = res?.status ?? 0;

    if (lastStatus >= 200 && lastStatus < 300) {
      return { ok: true, attempts: attempt, data: res.data, idempotencyKey };
    }

    if (!RETRYABLE_STATUSES.has(lastStatus)) {
      return {
        ok: false,
        route: 'dead_letter_exception',
        reason: 'non_retryable_status',
        idempotencyKey,
        lastStatus,
        attempts: attempt
      };
    }

    if (attempt < maxAttempts) {
      const jitter = maxJitterMs > 0 ? Math.floor(Math.random() * maxJitterMs) : 0;
      const waitMs = typeof res?.retryAfterSec === 'number' && res.retryAfterSec > 0
        ? res.retryAfterSec * 1000
        : baseMs * Math.pow(2, attempt - 1) + jitter;
      await sleepFn(waitMs);
    }
  }

  return {
    ok: false,
    route: 'dead_letter_exception',
    idempotencyKey,
    lastStatus,
    attempts: maxAttempts
  };
}
