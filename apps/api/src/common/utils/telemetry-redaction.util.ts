const MASK = '[REDACTED]';

type Replacement = string | ((match: string, ...groups: string[]) => string);

/**
 * Patterns of secrets that turn up in application logs, most specific first. Applied to every log
 * line (and error text) ForgeFlow keeps from a user's backend: excerpts it stores and shows should
 * not spread a credential further. Over-redacting a harmless value is the accepted cost.
 */
const PATTERNS: Array<[RegExp, Replacement]> = [
  // PEM private keys, whole.
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    '[REDACTED PRIVATE KEY]',
  ],
  // user:password@ in URLs (postgres://, https://…).
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:]+:[^\s/?#@]+@/gi, `$1${MASK}@`],
  // Authorization headers and their schemes.
  [
    /\b(authorization["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|digest)\s+)?[^\s"',;]+/gi,
    (_match, prefix: string, scheme?: string) => `${prefix}${scheme ? `${scheme} ` : ''}${MASK}`,
  ],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
  // JSON Web Tokens.
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+/g, MASK],
  // ForgeFlow project tokens, GitHub tokens, Slack tokens, AWS access key ids.
  [/\bffp_[A-Za-z0-9_-]{16,}/g, MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  // key=value and "key": "value" where the key names a secret.
  [
    /\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|session[_-]?id|cookie)s?)(["']?\s*[:=]\s*["']?)(?!\[REDACTED)[^\s"',;&}\]]+/gi,
    `$1$2${MASK}`,
  ],
];

/** `text` with the secrets it seems to hold replaced by [REDACTED]. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) {
    out =
      typeof replacement === 'string'
        ? out.replace(pattern, replacement)
        : out.replace(pattern, replacement);
  }
  return out;
}
