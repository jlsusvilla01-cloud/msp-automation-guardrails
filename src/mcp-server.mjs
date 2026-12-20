import readline from 'node:readline';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { validateAndRouteOrder } from './guardrails.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'mcp-tools.json'), 'utf8'));
const DEFAULT_SKUS = new Set(['SKU-100', 'SKU-205', 'SKU-310']);

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function handleRequest(req) {
  const { id, method, params } = req || {};

  // Notifications carry no id and expect no response
  if (id === undefined || id === null) {
    return;
  }

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: {
          name: 'msp-automation-guardrails',
          version: '1.0.0'
        }
      }
    });
    return;
  }

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: manifest.tools
      }
    });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};

    let resultObj;
    if (toolName === 'validate_order_payload') {
      resultObj = validateAndRouteOrder(args, { catalogSkus: DEFAULT_SKUS });
    } else if (toolName === 'route_to_exception_queue') {
      resultObj = {
        queued: true,
        queue: 'exception_queue',
        tenantId: args.tenantId,
        orderId: args.orderId,
        reasons: args.reasons || []
      };
    } else if (toolName === 'request_human_approval') {
      resultObj = {
        paused: true,
        gate: 'my_tasks_hitl_approval',
        tenantId: args.tenantId,
        orderId: args.orderId,
        action: args.action,
        summary: args.summary
      };
    } else {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` }
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify(resultObj, null, 2)
          }
        ]
      }
    });
    return;
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` }
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed);
    handleRequest(req);
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `Parse error: ${err.message}` }
    });
  }
});
