/**
 * SessionDock 敏感凭据自动脱敏模块 (Secret Redaction)
 *
 * 在会话导出、Markdown 序列化以及写入 SessionDock 本地仓库之前，清洗常见 API Key、Token、私钥、
 * URL 内嵌密码、Authorization 认证头、独立 JWT 以及敏感键值赋值，同时最大限度减少代码场景下的误杀：
 * - 保留 TypeScript / JSDoc 类型标注（如 `token: string`、`token: MyType`、`token: string|null`）
 * - 保留属性访问表达式（如 `token: req.token`、`password: user.password`）
 * - 保留函数/方法调用（如 `token: getToken()`、`password: loadPassword()`）
 * - 保留赋予 `pwd` 键的 Unix/Windows 文件系统路径（如 `pwd: /home/user`、`pwd: D:\Code`）
 */

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

/** 常见云厂商与开发者平台凭据前缀（优先于通用键值规则执行） */
const PROVIDER_PATTERNS: readonly RegExp[] = [
  // OpenAI / Anthropic keys (including sk-ant-*, sk-proj-*, sk-svcacct-*, sk-*)
  /\bsk-(?:ant-|proj-|svcacct-)[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{14,}\b/g,
  // Stripe live/test secret & restricted keys
  /\b(?:sk_live|rk_live|sk_test|rk_test)_[A-Za-z0-9]{10,}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  // GitHub tokens
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  // GitLab personal access tokens
  /\bglpat-[A-Za-z0-9_-]{12,}\b/g,
  // npm / PyPI / HuggingFace tokens
  /\bnpm_[A-Za-z0-9]{16,}\b/g,
  /\bpypi-[A-Za-z0-9_-]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{16,}\b/g,
  // Slack tokens
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  // AWS access key IDs
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // Standalone JWT (3-segment base64url starting with base64-encoded JSON `{"`)
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

/**
 * URL 内嵌凭据：匹配 `scheme://user:pass@host`（含 `https://`, `postgres://`, `redis://`, `mongodb+srv://` 等），
 * 仅脱敏密码段以保留协议、用户名与主机信息便于排障。
 */
const URL_CREDENTIAL_RE =
  /(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/:@]*):([^\s/@]+)@/g;

/** HTTP Authorization 头（Basic / Bearer / Token / ApiKey） */
const AUTH_HEADER_RE =
  /(\bAuthorization\s*:\s*(?:Basic|Bearer|Token|ApiKey|Api-Key)\s+)([A-Za-z0-9._~+/=-]{6,})/gi;

/** 独立的 `Bearer <token>` 片段 */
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
  'await',
  'new',
  'typeof',
  'return',
  'default',
  'readonly',
  'optional',
  'required',
  'redacted',
  '[redacted]',
]);

const SENSITIVE_KEY_PART =
  '(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|private[_-]?key|token|password|passwd|pwd)';

const QUOTED_ASSIGNMENT_RE = new RegExp(
  `((?:["']?[A-Za-z0-9_.-]*?${SENSITIVE_KEY_PART}["']?)\\s*[:=]\\s*)(["'])([^"'\\r\\n]{4,})\\2`,
  'gi',
);

const BACKTICK_ASSIGNMENT_RE = new RegExp(
  `((?:[\`"']?[A-Za-z0-9_.-]*?${SENSITIVE_KEY_PART}[\`"']?)\\s*[:=]\\s*)(\`)([^\`\\r\\n]{4,})\\2`,
  'gi',
);

const UNQUOTED_ASSIGNMENT_RE = new RegExp(
  `((?:\\b[A-Za-z0-9_.-]*?${SENSITIVE_KEY_PART})\\s*[:=]\\s*)([^\\s,;)}\\]"'\`<>]{4,})`,
  'gi',
);

function isSafePlaceholder(val: string): boolean {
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
 * 判断前缀中的键名是否为 `pwd`（Print Working Directory）且值为明显的 Unix/Windows 文件路径。
 * 这样既能避免误杀 `pwd: /home/user`、`pwd: D:\Code`，又不会放过 `pwd=mySecret123` 或 `password: /foo`。
 */
function isPwdFilesystemPath(prefix: string, val: string): boolean {
  const keyMatch = prefix.match(/([A-Za-z0-9_.-]+)["'`]?\s*[:=]\s*$/);
  if (!keyMatch) return false;
  const key = keyMatch[1]!.toLowerCase();
  const isPwdKey = key === 'pwd' || key.endsWith('_pwd') || key.endsWith('-pwd') || key.endsWith('.pwd');
  if (!isPwdKey) return false;

  const trimmed = val.trim();
  // Unix 绝对/相对/家目录路径，或 Windows 盘符/UNC 路径
  return (
    /^(?:\/|~\/|\.\/|\.\.\/)/.test(trimmed) ||
    /^(?:[A-Za-z]:[\\/]|\\\\)/.test(trimmed)
  );
}

/**
 * 判断未加引号的右侧值是否属于代码表达式而非真实秘钥：
 * 1. TS 类型联合（`string|null`、`MyType|undefined`）
 * 2. 冒号分隔的 PascalCase 类型名（`token: MyType`、`password: AuthConfig`）
 * 3. 点号/可选链属性访问（`token: req.token`、`password: user.password`）
 * 4. 函数/方法调用（`token: getToken()`、`secret = loadSecret('x')`）
 */
function isSafeCodeExpression(prefix: string, val: string): boolean {
  const trimmed = val.trim();

  // 1. TS 类型联合，如 `string|null`、`MyType|undefined`
  if (/^[A-Za-z_][A-Za-z0-9_]*\|/.test(trimmed)) {
    return true;
  }

  // 2. 函数或方法调用：UNQUOTED_ASSIGNMENT_RE 在 `)` 处停止，因此 `getToken()` 会捕获为 `getToken(`
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:\?\.)?(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\(/.test(trimmed)) {
    return true;
  }

  // 3. 标识符属性访问（如 `req.token`、`user.password`、`ctx?.auth?.token`）
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(trimmed)) {
    const segments = trimmed.split(/\??\./);
    // 排除形如高熵随机串的带点 Token（单段过长且混合字母与数字）
    const looksLikeHighEntropy = segments.some(
      (seg) => seg.length >= 16 && /[A-Za-z]/.test(seg) && /\d/.test(seg),
    );
    if (!looksLikeHighEntropy) {
      return true;
    }
  }

  // 4. 冒号后的纯字母 PascalCase 类型标注（如 `token: MyType`、`token: AuthToken[]`），
  //    排除全大写常量与包含数字/下划线/短横线的秘钥值
  const isColonSeparated = /:\s*$/.test(prefix);
  if (
    isColonSeparated &&
    trimmed.length <= 48 &&
    /^(?:[A-Z]+[a-z]+)+(?:[A-Z]+)?(?:\[\])?$/.test(trimmed)
  ) {
    return true;
  }

  return false;
}

/**
 * 对任意文本中的敏感凭据执行脱敏，保留键名与常见代码类型/表达式结构。
 */
export function redactSecrets(text: string | null | undefined): string {
  if (text == null) return '';
  let out = typeof text === 'string' ? text : String(text);
  if (out.length === 0) return out;

  // 1. PEM 私钥块
  out = out.replace(PEM_PRIVATE_KEY_RE, '[REDACTED]');

  // 2. 高置信度厂商凭据前缀 & JWT
  for (const re of PROVIDER_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }

  // 3. URL 内嵌凭据（仅替换密码段，保留 scheme://user: 与 @host）
  out = out.replace(
    URL_CREDENTIAL_RE,
    (full: string, scheme: string, user: string, pass: string) => {
      if (isSafePlaceholder(pass)) return full;
      return `${scheme}${user}:[REDACTED]@`;
    },
  );

  // 4. Authorization 请求头 & 独立 Bearer 凭据
  out = out.replace(AUTH_HEADER_RE, (full: string, prefix: string, token: string) => {
    if (isSafePlaceholder(token)) return full;
    return `${prefix}[REDACTED]`;
  });

  out = out.replace(BEARER_RE, (full: string, prefix: string, token: string) => {
    if (isSafePlaceholder(token)) return full;
    return `${prefix}[REDACTED]`;
  });

  // 5. 引号包裹的敏感赋值
  out = out.replace(
    QUOTED_ASSIGNMENT_RE,
    (full: string, prefix: string, quote: string, val: string) => {
      if (isSafePlaceholder(val) || isPwdFilesystemPath(prefix, val)) return full;
      return `${prefix}${quote}[REDACTED]${quote}`;
    },
  );

  // 6. Markdown 反引号包裹的敏感赋值（如 password=`secret123`）
  out = out.replace(
    BACKTICK_ASSIGNMENT_RE,
    (full: string, prefix: string, tick: string, val: string) => {
      if (
        isSafePlaceholder(val) ||
        isPwdFilesystemPath(prefix, val) ||
        isSafeCodeExpression(prefix, val)
      ) {
        return full;
      }
      return `${prefix}${tick}[REDACTED]${tick}`;
    },
  );

  // 7. 未加引号的敏感赋值（过滤 TS 类型、属性访问、函数调用、pwd 路径等误杀）
  out = out.replace(UNQUOTED_ASSIGNMENT_RE, (full: string, prefix: string, val: string) => {
    if (
      isSafePlaceholder(val) ||
      isPwdFilesystemPath(prefix, val) ||
      isSafeCodeExpression(prefix, val)
    ) {
      return full;
    }
    return `${prefix}[REDACTED]`;
  });

  return out;
}
