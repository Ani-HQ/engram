import { describe, expect, test } from 'bun:test';
import { canonicalAgentProduct } from './agent-product.js';

describe('closed product identity', () => {
  test('normalizes exact runtime identifiers across source and client naming forms', () => {
    for (const source of ['Hermes', 'hermes-agent', 'hermes_agent', 'Hermes Agent', 'hermesagent']) expect(canonicalAgentProduct(source)).toBe('hermes');
    for (const source of ['OpenClaw', 'open-claw', 'open_claw', 'Open Claw', 'OpenClaw Gateway', 'openclaw-gateway', 'openclaw_gateway']) expect(canonicalAgentProduct(source)).toBe('openclaw');
    expect(canonicalAgentProduct(' Codex ')).toBe('codex');
    expect(canonicalAgentProduct('antigravity')).toBe('antigravity');
  });

  test('does not infer a product from a nickname, model, bridge or lookalike', () => {
    for (const source of ['fleet-vm-new', 'Hermes delivery', 'nous-hermes', 'hermes-3-llama', 'hermes-agent-compatible', 'openclaw-mcp-proxy', 'my-openclaw', 'openclawish', 'constructor', '__proto__', 'Hermes\u200b Agent', '', null, {}, ['hermes'], 'hermes'.repeat(20)]) expect(canonicalAgentProduct(source)).toBeNull();
  });
});
