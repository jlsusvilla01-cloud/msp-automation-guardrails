import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { shouldSkipWebhookLoop, validateAndRouteOrder, executeWithBackoff } from '../src/guardrails.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const catalogSkus = new Set(['SKU-100', 'SKU-205']);

test('routes clean high-confidence order to auto_push with tenant-scoped idempotency key', () => {
  const result = validateAndRouteOrder(
    {
      tenantId: 'tenant-a',
      orderId: 'ORD-101',
      confidence: 0.94,
      totalUsd: 1500,
      items: [{ sku: 'SKU-100', qty: 2 }]
    },
    { catalogSkus }
  );
  assert.equal(result.route, 'auto_push');
  assert.equal(result.idempotencyKey, 'tenant-a:ORD-101');
});

test('routes blurry PDF or unknown SKU to exception_queue', () => {
  const result = validateAndRouteOrder(
    {
      tenantId: 'tenant-a',
      orderId: 'ORD-102',
      confidence: 0.58,
      totalUsd: 300,
      items: [{ sku: 'SKU-UNKNOWN', qty: 1 }]
    },
    { catalogSkus }
  );
  assert.equal(result.route, 'exception_queue');
  assert.ok(result.reasons.some((r) => r.startsWith('low_confidence')));
  assert.ok(result.reasons.some((r) => r.includes('SKU-UNKNOWN')));
});

test('gates refunds and high-value orders behind human_approval_gate', () => {
  const refundRes = validateAndRouteOrder(
    { tenantId: 'tenant-a', orderId: 'ORD-103', action: 'refund', totalUsd: 100 },
    { catalogSkus }
  );
  assert.equal(refundRes.route, 'human_approval_gate');

  const highValRes = validateAndRouteOrder(
    {
      tenantId: 'tenant-a',
      orderId: 'ORD-104',
      confidence: 0.99,
      totalUsd: 7500,
      items: [{ sku: 'SKU-205', qty: 10 }]
    },
    { catalogSkus, approvalThreshold: 5000 }
  );
  assert.equal(highValRes.route, 'human_approval_gate');
});

test('blocks bot echo webhook loops and duplicate idempotency keys', () => {
  const processedKeys = new Set(['tenant-a:ORD-101']);
  const echo = shouldSkipWebhookLoop(
    { actorId: 'svc-automation', idempotencyKey: 'tenant-a:ORD-999' },
    { botActorId: 'svc-automation', processedKeys }
  );
  assert.deepEqual(echo, { skip: true, reason: 'bot_echo_loop' });

  const dup = shouldSkipWebhookLoop(
    { actorId: 'human-tech', idempotencyKey: 'tenant-a:ORD-101' },
    { botActorId: 'svc-automation', processedKeys }
  );
  assert.deepEqual(dup, { skip: true, reason: 'duplicate_event' });
});

test('honors Retry-After on 429 and recovers cleanly with backoff', async () => {
  const sleeps = [];
  const res = await executeWithBackoff(
    async ({ attempt, idempotencyKey }) => {
      assert.equal(idempotencyKey, 'tenant-a:ORD-101');
      if (attempt === 1) return { status: 429, retryAfterSec: 2 };
      if (attempt === 2) return { status: 504 };
      return { status: 200, data: { saved: true } };
    },
    {
      idempotencyKey: 'tenant-a:ORD-101',
      maxAttempts: 3,
      baseMs: 100,
      maxJitterMs: 0,
      sleepFn: async (ms) => { sleeps.push(ms); }
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 3);
  assert.deepEqual(sleeps, [2000, 200]);
});

test('routes persistent 504 failures to dead_letter_exception after max attempts', async () => {
  const res = await executeWithBackoff(
    async () => ({ status: 504 }),
    {
      idempotencyKey: 'tenant-a:ORD-555',
      maxAttempts: 3,
      baseMs: 50,
      maxJitterMs: 0,
      sleepFn: async () => {}
    }
  );
  assert.equal(res.ok, false);
  assert.equal(res.route, 'dead_letter_exception');
  assert.equal(res.lastStatus, 504);
  assert.equal(res.attempts, 3);
});

test('MCP stdio server responds to initialize, tools/list, and tools/call', async () => {
  const serverPath = join(__dirname, '..', 'src', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });

  const responses = [];
  let buffer = '';
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP server test timed out')), 5000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        responses.push(JSON.parse(line));
        if (responses.length >= 3) {
          clearTimeout(timer);
          child.kill();
          resolve();
        }
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'validate_order_payload',
        arguments: {
          tenantId: 'acme-mfg',
          orderId: 'ORD-77',
          confidence: 0.97,
          totalUsd: 900,
          items: [{ sku: 'SKU-100', qty: 2 }]
        }
      }
    }
  ];
  for (const r of requests) {
    child.stdin.write(JSON.stringify(r) + '\n');
  }
  await done;

  assert.equal(responses[0].result.serverInfo.name, 'msp-automation-guardrails');
  assert.equal(responses[1].result.tools.length, 3);
  const callPayload = JSON.parse(responses[2].result.content[0].text);
  assert.equal(callPayload.route, 'auto_push');
  assert.equal(callPayload.idempotencyKey, 'acme-mfg:ORD-77');
});

test('data-studio schema and sku_catalog.csv integrate cleanly with validateAndRouteOrder', () => {
  const schemaPath = join(__dirname, '..', 'data-studio', 'schema.sql');
  const csvPath = join(__dirname, '..', 'data-studio', 'sku_catalog.csv');

  const schemaSql = readFileSync(schemaPath, 'utf8');
  for (const table of ['sku_catalog', 'processed_events', 'exception_audit_log']) {
    assert.match(schemaSql, new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${table}\\b`));
  }

  const lines = readFileSync(csvPath, 'utf8').trim().split(/\r?\n/).slice(1);
  const activeSkus = new Set(
    lines
      .map((line) => line.split(','))
      .filter((cols) => cols[3]?.trim().toLowerCase() === 'true')
      .map((cols) => cols[0].trim())
  );

  assert.ok(activeSkus.has('SKU-100'));
  assert.ok(!activeSkus.has('SKU-450'));

  const ok = validateAndRouteOrder(
    {
      tenantId: 'acme-mfg',
      orderId: 'ORD-CSV-1',
      confidence: 0.96,
      totalUsd: 250,
      items: [{ sku: 'SKU-100', qty: 2 }]
    },
    { catalogSkus: activeSkus }
  );
  assert.equal(ok.route, 'auto_push');

  const discontinued = validateAndRouteOrder(
    {
      tenantId: 'acme-mfg',
      orderId: 'ORD-CSV-2',
      confidence: 0.96,
      totalUsd: 70,
      items: [{ sku: 'SKU-450', qty: 2 }]
    },
    { catalogSkus: activeSkus }
  );
  assert.equal(discontinued.route, 'exception_queue');
  assert.ok(discontinued.reasons.some((r) => r.includes('SKU-450')));
});
