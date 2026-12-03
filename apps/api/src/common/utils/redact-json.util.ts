import { redactSecrets } from './telemetry-redaction.util.js';

const MASK = '[REDACTED]';
/** Keys whose values are never shown, whatever they look like. */
const SECRET_KEY =
  /(password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential)/i;

/** `value` with secret-looking keys masked and secrets in strings redacted (a copy). */
function redact(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (value === null || typeof value !== 'object' || depth > 20) return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) ? MASK : redact(item, depth + 1),
    ]),
  );
}

/**
 * A JSON value made fit to show to people: secrets redacted, and cut when its JSON is longer than
 * `maxChars` (then the value is the beginning of its JSON, as a string, and truncated is true).
 */
export function redactForDisplay(
  value: unknown,
  maxChars = 4_000,
): { value: unknown; truncated: boolean } {
  const redacted = redact(value ?? null, 0);
  const text = JSON.stringify(redacted);
  if (text.length <= maxChars) return { value: redacted, truncated: false };
  return { value: `${text.slice(0, maxChars)}…`, truncated: true };
}
