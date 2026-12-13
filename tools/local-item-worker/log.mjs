/**
 * Structured JSONL logger (one JSON object per line on stdout).
 * Guarantees that no problem text, student data, teacher notes or secrets are ever logged:
 * only short ASCII codes/ids (<= 100 chars, no whitespace, not secret-shaped), numbers, booleans and null pass through.
 * Everything else — Korean text, sentences, query URLs, tokens — is replaced with "[redacted]".
 */
const SAFE_STRING = /^[A-Za-z0-9._:+;,/-]{1,100}$/;
const SAFE_KEY = /^[A-Za-z][A-Za-z0-9]{0,30}$/;
const SECRETISH = /^(?:sb_|eyJ|xox[abp]-|sk-|AIza|ya29\.)|[A-Za-z0-9_-]{48,}/;

export function safeLogValue(value) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return SAFE_STRING.test(value) && !SECRETISH.test(value) ? value : '[redacted]';
  return '[redacted]';
}

export function createLogger({ write = line => process.stdout.write(`${line}\n`), now = () => new Date() } = {}) {
  return function log(event, fields = {}) {
    const record = { t: now().toISOString(), ev: safeLogValue(String(event)) };
    for (const [key, value] of Object.entries(fields ?? {})) {
      if (value === undefined || !SAFE_KEY.test(key) || key === 't' || key === 'ev') continue;
      record[key] = safeLogValue(value);
    }
    try { write(JSON.stringify(record)); } catch { /* a closed stdout must not stop the worker */ }
  };
}
