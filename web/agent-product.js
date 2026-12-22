// Exact product identifiers only. Private agent names, models and compatible
// clients never supply a product identity through this shared boundary.
const products = new Set([
  'codex', 'claude-code', 'claude', 'cursor', 'chatgpt', 'grok-bot', 'grok',
  'muse', 'muse-code', 'instinct',
  'gemini-cli', 'antigravity', 'opencode', 'cline', 'windsurf', 'aider', 'goose',
  'amp', 'github-copilot', 'openclaw', 'hermes', 'devin', 'vscode', 'other',
]);

export const AGENT_PRODUCT_ALIASES = Object.freeze({
  'meta-muse': 'muse',
  'meta muse': 'muse',
  muse_code: 'muse-code',
  'muse code': 'muse-code',
  'hermes-agent': 'hermes',
  hermes_agent: 'hermes',
  'hermes agent': 'hermes',
  hermesagent: 'hermes',
  'open-claw': 'openclaw',
  open_claw: 'openclaw',
  'open claw': 'openclaw',
  'openclaw-gateway': 'openclaw',
  openclaw_gateway: 'openclaw',
  'openclaw gateway': 'openclaw',
});

export function canonicalAgentProduct(value) {
  if (typeof value !== 'string' || value.length > 80) return null;
  const key = value.trim().toLowerCase();
  return Object.hasOwn(AGENT_PRODUCT_ALIASES, key) ? AGENT_PRODUCT_ALIASES[key]
    : products.has(key) ? key : null;
}
