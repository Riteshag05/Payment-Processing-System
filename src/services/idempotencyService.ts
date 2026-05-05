import crypto from 'crypto';

export const hashRequest = (body: unknown): string => {
  const canonical = canonicalize(body);
  return crypto.createHash('sha256').update(canonical).digest('hex');
};

/**
 * Stable JSON serialization with sorted keys. Without this, two equivalent
 * request bodies with different key ordering would hash differently and
 * trigger spurious idempotency conflicts.
 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalize).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    '{' +
    keys.map((k) => JSON.stringify(k) + ':' + canonicalize(obj[k])).join(',') +
    '}'
  );
}
