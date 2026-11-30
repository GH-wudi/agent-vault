const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const PROVIDER_PATTERNS = [
  // OpenAI / Anthropic keys (including sk-ant-*, sk-proj-*, sk-svcacct-*, sk-*)
  /\bsk-(?:ant-|proj-|svcacct-)[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{14,}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  // GitHub tokens
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  // Slack tokens
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  // AWS access key IDs
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
];

const BEARER_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;

const TYPE_OR_SAFE_VALUES = new Set([
  'string',
  'number',
  'boolean',
  'any',
  'unknown',
  'never',
  'void',
  'null',
  'undefined',
  'object',
  'symbol',
  'bigint',
  'true',
  'false',
  'redacted',
  '[redacted]',
]);

const QUOTED_ASSIGNMENT_RE =
  /((?:["']?[A-Za-z0-9_.-]*?(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|private[_-]?key|token|password|passwd|pwd)["']?)\s*[:=]\s*)(["'])([^"'\r\n]{4,})\2/gi;

const UNQUOTED_ASSIGNMENT_RE =
  /((?:\b[A-Za-z0-9_.-]*?(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|private[_-]?key|token|password|passwd|pwd))\s*[:=]\s*)([^\s,;)}\]"'`<>]{4,})/gi;

function isSafePlaceholder(val) {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (TYPE_OR_SAFE_VALUES.has(trimmed.toLowerCase())) return true;
  if (trimmed === '[REDACTED]' || trimmed.includes('[REDACTED]')) return true;
  if (/^\$\{[^}]+\}$/.test(trimmed) || /^<[^>]+>$/.test(trimmed)) return true;
  if (/^(?:process\.env\.|import\.meta\.env\.|os\.environ)/.test(trimmed)) return true;
  if (/^(?:Array|Record|Promise|Partial|Required|Readonly|Set|Map)\b/.test(trimmed)) return true;
  return false;
}

/**
 * Scrub common API keys, tokens, PEM private keys, Bearer headers, and
 * secret/token/password assignments from arbitrary text while preserving
 * key names and TypeScript/JSDoc type annotations like `token: string`.
 */
export function redactSecrets(text) {
  if (text == null) return '';
  let out = typeof text === 'string' ? text : String(text);
  if (out.length === 0) return out;

  out = out.replace(PEM_PRIVATE_KEY_RE, '[REDACTED]');

  for (const re of PROVIDER_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }

  out = out.replace(BEARER_RE, (full, prefix, token) => {
    if (isSafePlaceholder(token)) return full;
    return `${prefix}[REDACTED]`;
  });

  out = out.replace(QUOTED_ASSIGNMENT_RE, (full, prefix, quote, val) => {
    if (isSafePlaceholder(val)) return full;
    return `${prefix}${quote}[REDACTED]${quote}`;
  });

  out = out.replace(UNQUOTED_ASSIGNMENT_RE, (full, prefix, val) => {
    if (isSafePlaceholder(val)) return full;
    // Do not clobber TS type unions like `token: string|null` or `token: MyType`
    // unless the value looks like a secret (digits/special chars or lowercase/mixed token)
    if (/^[A-Za-z_][A-Za-z0-9_]*\|/.test(val)) return full;
    return `${prefix}[REDACTED]`;
  });

  return out;
}
