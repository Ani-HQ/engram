'use strict';

// Canonical client-side secret redaction and bounded git repo metadata for the
// stdio proxy. Keep PATTERNS synchronized with gateway/src/redact.ts.

const { execFile } = require('node:child_process');

const PATTERNS = [
  { re: /("(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, label: '$1"REDACTED"' },
  { re: /([?&](?:password|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)=)[^&#\s"']+/gi, label: '$1REDACTED' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, label: 'REDACTED_PRIVATE_KEY' },
  { re: /\bsk-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: 'REDACTED_API_KEY' },
  { re: /\bsk-ant-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: 'REDACTED_API_KEY' },
  { re: /\bsk-svcacct-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: 'REDACTED_API_KEY' },
  { re: /\bghp_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g, label: 'REDACTED_TOKEN' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/g, label: 'REDACTED_TOKEN' },
  { re: /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: 'REDACTED_TOKEN' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{20,}(?![A-Za-z0-9-])/g, label: 'REDACTED_TOKEN' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, label: 'REDACTED_ACCESS_KEY' },
  { re: /\beng_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: 'REDACTED_TOKEN' },
  { re: /\bep[rc]_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: 'REDACTED_TOKEN' },
  { re: /\begs_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: 'REDACTED_TOKEN' },
  { re: /\bens_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: 'REDACTED_TOKEN' },
  { re: /\binv_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: 'REDACTED_TOKEN' },
  { re: /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}/gi, label: 'Bearer REDACTED_TOKEN' },
  { re: /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s'"`]+/gi, label: 'REDACTED_CONNECTION' },
  { re: /\bhttps?:\/\/[^\s'"`/]+@[^\s'"`]+/gi, label: 'REDACTED_CONNECTION' },
  { re: /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|DATABASE_URL)[A-Z0-9_]*)\s*=\s*.+$/gim, label: '$1=REDACTED' },
];

function redactSecrets(text) {
  let out = String(text ?? '');
  for (const { re, label } of PATTERNS) {
    out = out.replace(re, label);
    re.lastIndex = 0;
  }
  return out;
}

function normalizeRepo(raw) {
  if (!raw || !raw.trim()) return null;
  let value = raw.trim().replace(/^git\+/, '');
  const scp = value.match(/^git@([^:]+):(.+)$/);
  if (scp) value = `${scp[1]}/${scp[2]}`;
  value = value
    .replace(/^https?:\/\//, '')
    .replace(/^ssh:\/\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .replace(/^www\./, '');
  // Never leak embedded credentials in git remote URLs.
  value = value.replace(/^[^@/]+@/, '');
  return value.toLowerCase() || null;
}

const repoCache = new Map();

function detectGitRepo(cwd, timeoutMs = 500) {
  const key = cwd || process.cwd();
  const cached = repoCache.get(key);
  if (cached && Date.now() - cached.at < 30_000) return Promise.resolve(cached.repo);
  return new Promise(resolve => {
    execFile('git', ['-C', key, 'remote', 'get-url', 'origin'], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      const repo = err ? null : normalizeRepo(String(stdout || ''));
      if (repoCache.size > 64) repoCache.clear();
      repoCache.set(key, { repo, at: Date.now() });
      resolve(repo);
    });
  });
}

async function rememberContext(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const repo = options.skipRepo ? null : await detectGitRepo(cwd);
  return {
    repo,
    harness: env.ENGRAM_HARNESS || null,
    session_id: env.ENGRAM_SESSION_ID || null,
  };
}

module.exports = { redactSecrets, normalizeRepo, detectGitRepo, rememberContext };
