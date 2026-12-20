# MSP Automation Guardrails

Zero-dependency Node.js reference implementation demonstrating **production-safe guardrails** for multi-tenant MSP AI automation workflows (such as email-to-ERP order processing and PSA ticket triage).

## Architecture Flow

```mermaid
flowchart LR
  A["Inbound Email / PSA Webhook"] --> B{"Loop & Duplicate Filter"}
  B -->|"bot_echo_loop / duplicate"| X["Skip Safely"]
  B -->|"Valid Event"| C["Validate Schema & Catalog SKUs"]
  C -->|"Blurry PDF / Bad SKU"| D["Exception Queue (Human Review)"]
  C -->|"Refund / Delete / High Value"| E["Human Approval Gate (My Tasks)"]
  C -->|"Clean Order"| F["ERP / PSA Push (Idempotency-Key + Backoff)"]
  F -->|"Max Retries Hit (429/504)"| D
```

## Guardrails Included

- **Webhook Loop Protection (`shouldSkipWebhookLoop`)** — blocks self-triggered bot echo events and duplicate `Idempotency-Key` deliveries before invoking any LLM.
- **Strict Validation & Routing (`validateAndRouteOrder`)** — pushes clean, high-confidence orders straight through (`auto_push`), isolates bad SKUs or blurry scans (`exception_queue`), and pauses refunds, deletions, or high-value orders (`human_approval_gate`).
- **Bounded Backoff Retries (`executeWithBackoff`)** — honors `Retry-After` on `429`, retries transient `502`/`503`/`504` with exponential backoff + jitter, preserves `Idempotency-Key`, and falls back to a dead-letter exception queue.
- **Connector Contracts** — includes [`openapi.yaml`](./openapi.yaml) (OpenAPI 3.1.0 with vault-injected Bearer auth & `X-Tenant-Id`) and [`mcp-tools.json`](./mcp-tools.json) (least-privilege MCP tool schemas).

## Quick Start

```bash
# Run the 4-scenario demo
npm start

# Run the unit test suite (Node built-in test runner)
npm test

# Launch MCP Inspector against the live stdio MCP server
npx @modelcontextprotocol/inspector node src/mcp-server.mjs
```

## Verified Live MCP Inspector Runs

Both happy-path and messy-input safety checks were verified live against `src/mcp-server.mjs` inside **MCP Inspector**:

- **Clean Order (`confidence: 0.98`, `SKU-100`) → `auto_push`:**
  ![MCP Inspector auto_push result](./docs/mcp-auto-push.png)
- **Blurry PDF / Bad SKU (`confidence: 0.55`, `BAD-SKU`) → `exception_queue`:**
  ![MCP Inspector exception_queue result](./docs/mcp-exception-queue.png)
- **Refund Request (`$650`, `action: refund`) → `my_tasks_hitl_approval` (`paused: true`):**
  ![MCP Inspector HITL approval result](./docs/mcp-hitl-approval.png)

## Per-Tenant SQL Blueprint (`data-studio/`)

Ready-to-import artifacts modeling an isolated per-tenant SQL database (e.g., Synthreo Pylon **Data Studio**):

- [`data-studio/schema.sql`](./data-studio/schema.sql) — ANSI/PostgreSQL DDL for `sku_catalog` (deterministic product lookup), `processed_events` (`tenant_id:order_id` idempotency PK), and `exception_audit_log` (confidence scores, failure reasons, and HITL review status), plus 2 ready-to-run SQL Console queries.
- [`data-studio/sku_catalog.csv`](./data-studio/sku_catalog.csv) — seed catalog aligned with active (`SKU-100`, `SKU-205`, `SKU-310`) and discontinued (`SKU-450`) SKUs.
- [`data-studio/processed_events.seed.csv`](./data-studio/processed_events.seed.csv) — sample idempotency ledger rows matching all 3 verified live MCP Inspector paths (`auto_push`, `exception_queue`, `human_approval_gate`).

## Mapping to Multi-Tenant MSP AI Platforms

- **Vault-Injected Auth:** Credentials never enter LLM prompts or sandboxes.
- **Tenant-Scoped Keys:** Every idempotency key is prefixed with `tenantId:` so client data never collides.
- **Cost & Margin Safety:** Bounded retries + entry filters stop runaway loops from burning per-run spend caps.
