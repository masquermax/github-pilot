/**
 * Secret redaction and safe token masking utilities.
 * Ensures GitHub credentials never leak into stderr logs, tool outputs, or errors.
 */

const SECRET_PATTERNS = [
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-]{16,}/gi,
  /(authorization["']?\s*[:=]\s*["']?)(?:token|bearer)\s+[^\s"',}]+/gi,
];

/**
 * Redact potential GitHub tokens or Authorization headers from a string.
 * @param {unknown} value
 * @returns {string}
 */
export function redactSecrets(value) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (match, prefix) => {
      if (typeof prefix === 'string' && prefix.length > 0) {
        return `${prefix}[REDACTED]`;
      }
      if (/^bearer\s+/i.test(match)) {
        return 'Bearer [REDACTED]';
      }
      return '[REDACTED_TOKEN]';
    });
  }
  return text;
}

/**
 * Return a safe display mask for a token (prefix + last 4 characters only).
 * @param {string | null | undefined} token
 * @returns {string}
 */
export function maskToken(token) {
  if (!token || typeof token !== 'string') return '(none)';
  const trimmed = token.trim();
  if (trimmed.length <= 10) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}
