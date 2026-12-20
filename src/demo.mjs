import { shouldSkipWebhookLoop, validateAndRouteOrder, executeWithBackoff } from './guardrails.mjs';

const catalogSkus = new Set(['SKU-100', 'SKU-205', 'SKU-310']);
const processedKeys = new Set(['acme-mfg:ORD-900']);

console.log('=== MSP Automation Guardrails Demo ===\n');

// 1. Clean high-confidence order -> auto_push
const cleanOrder = validateAndRouteOrder(
  {
    tenantId: 'acme-mfg',
    orderId: 'ORD-1001',
    confidence: 0.96,
    totalUsd: 1200,
    items: [{ sku: 'SKU-100', qty: 4 }]
  },
  { catalogSkus }
);
console.log('1) Clean order:', cleanOrder.route, '| key:', cleanOrder.idempotencyKey);

// 2. Blurry PDF / missing SKU -> exception_queue
const blurryOrder = validateAndRouteOrder(
  {
    tenantId: 'acme-mfg',
    orderId: 'ORD-1002',
    confidence: 0.62,
    totalUsd: 800,
    items: [{ sku: 'SKU-999', qty: 2 }]
  },
  { catalogSkus }
);
console.log('2) Blurry PDF:', blurryOrder.route, '| reasons:', blurryOrder.reasons.join(', '));

// 3. Refund / high-value write -> human_approval_gate
const refundReq = validateAndRouteOrder(
  {
    tenantId: 'acme-mfg',
    orderId: 'ORD-1003',
    action: 'refund',
    totalUsd: 450
  },
  { catalogSkus }
);
console.log('3) Refund action:', refundReq.route, '| reason:', refundReq.reason);

// 4. Bot echo webhook loop -> blocked
const loopCheck = shouldSkipWebhookLoop(
  { actorId: 'pylon-bot', idempotencyKey: 'acme-mfg:ORD-1004' },
  { botActorId: 'pylon-bot', processedKeys }
);
console.log('4) Bot echo webhook:', loopCheck.skip ? `SKIPPED (${loopCheck.reason})` : 'PROCESS');

// 5. Flaky 429 + 504 -> recovers on attempt 3 with backoff
const flakyResult = await executeWithBackoff(
  async ({ attempt }) => {
    if (attempt === 1) return { status: 429, retryAfterSec: 0.05 };
    if (attempt === 2) return { status: 504 };
    return { status: 200, data: { erpOrderId: 'ERP-7788' } };
  },
  { idempotencyKey: cleanOrder.idempotencyKey, baseMs: 25, maxJitterMs: 10 }
);
console.log('5) Flaky ERP recovery:', flakyResult.ok ? `OK on attempt ${flakyResult.attempts}` : flakyResult.route, '| data:', JSON.stringify(flakyResult.data));
