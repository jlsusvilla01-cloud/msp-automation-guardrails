-- Per-Tenant Data Studio SQL Blueprint (Synthreo Pylon / MSP Automation Guardrails)
-- ANSI / PostgreSQL-compatible DDL for isolating each client tenant's operational state.

CREATE TABLE IF NOT EXISTS sku_catalog (
  sku TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  unit_price_usd NUMERIC(10, 2) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS processed_events (
  idempotency_key TEXT PRIMARY KEY, -- Format: "<tenant_id>:<order_id>"
  tenant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  route TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_processed_events_tenant_time
  ON processed_events (tenant_id, processed_at DESC);

CREATE TABLE IF NOT EXISTS exception_audit_log (
  audit_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  route TEXT NOT NULL,
  confidence NUMERIC(4, 3),
  reasons_json TEXT NOT NULL,
  hitl_status TEXT NOT NULL DEFAULT 'pending',
  reviewer TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_exception_audit_tenant_status
  ON exception_audit_log (tenant_id, hitl_status, created_at DESC);

-- =============================================================================
-- Practical Data Studio SQL Console Queries
-- =============================================================================

-- 1. Lookup pending My Tasks HITL / exception items for a single tenant
-- SELECT audit_id, order_id, route, confidence, reasons_json, created_at
-- FROM exception_audit_log
-- WHERE tenant_id = 'acme-mfg'
--   AND hitl_status = 'pending'
-- ORDER BY created_at DESC;

-- 2. Check duplicate idempotency_key before writing to an external ERP or PSA
-- SELECT idempotency_key, route, status, attempts, processed_at
-- FROM processed_events
-- WHERE idempotency_key = 'acme-mfg:ORD-2026'
-- LIMIT 1;
