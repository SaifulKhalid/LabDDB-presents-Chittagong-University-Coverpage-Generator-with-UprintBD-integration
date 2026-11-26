/**
 * lib/services/audit-redact.js — The one place secrets are stripped from logs.
 * -----------------------------------------------------------------------------
 * MASTER SPEC §20 is unconditional:
 *
 *   "Audit events must NEVER contain: UprintBD password, encrypted password, raw
 *    UprintBD cookies, session tokens, CSRF tokens, Firebase service-account
 *    secrets, private keys, authorization headers. Sanitize exceptions and
 *    upstream responses before writing audit events."
 *
 * The v2.0.0 audit layer had a sanitizer, but it was reachable only through
 * `logEvent()` — `logAudit()`, `logUserHistory()`, `logPrintJob()` and
 * `logLedgerTx()` all wrote whatever they were handed. That gap is the reason
 * this lives in its own module: both the legacy writers in `audit-service.js`
 * and the new lifecycle writer in `audit-events.js` import it, and neither can
 * require the other without a cycle.
 *
 * Two layers of defence, because they fail differently:
 *
 *   1. Key filtering catches the deliberate field — `password`, `sealedSession`,
 *      `csrfToken`. Cheap and exhaustive for data we construct ourselves.
 *
 *   2. Value redaction catches the accidental one. The realistic leak is not a
 *      field somebody named `password`; it is a Django error page or a fetch
 *      exception whose message happens to embed `Set-Cookie: sessionid=…`. Key
 *      filtering cannot see that, so the patterns below run over every string.
 */

'use strict';

/**
 * Key-name fragments that must never reach storage. Matched as substrings of
 * the lowercased key, so `uprintPassword`, `encrypted_password` and
 * `sealedPassword` are all caught by `password`.
 */
const FORBIDDEN_KEY_FRAGMENTS = [
  'password',
  'passwd',
  'secret',
  'cookie',
  'csrf',
  'sessionid',
  'session_id',
  'sessionkey',
  'bearer',
  'authorization',
  'apikey',
  'api_key',
  'privatekey',
  'private_key',
  'serviceaccount',
  'service_account',
  'credential',
  'idtoken',
  'id_token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'authtoken',
  'auth_token',
  'sealed',
  'encrypted',
  'pdfbytes',
  'pdfbase64',
  'token',
];

/**
 * Value shapes that look like credentials even under an innocent key name.
 */
const VALUE_REDACTIONS = [
  [/\b(sessionid|csrftoken|csrfmiddlewaretoken)\s*[=:]\s*[^\s;,"']+/gi, '$1=[redacted]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [/\bset-cookie\s*:\s*[^\n]+/gi, 'Set-Cookie: [redacted]'],
  [/\bcookie\s*:\s*[^\n]+/gi, 'Cookie: [redacted]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted private key]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted jwt]'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, '[redacted api key]'],
];

/**
 * §20: "Do not store raw authenticated HTTP responses indefinitely." A string
 * longer than this in an audit payload is almost always a scraped HTML page.
 */
const MAX_STRING = 500;
const MAX_DEPTH = 6;
const MAX_ARRAY = 50;

function redactString(str) {
  let s = String(str);
  for (const [pattern, replacement] of VALUE_REDACTIONS) {
    s = s.replace(pattern, replacement);
  }
  if (s.length > MAX_STRING) s = s.slice(0, MAX_STRING) + '…[truncated]';
  return s;
}

function isForbiddenKey(key) {
  const lower = String(key).toLowerCase();
  return FORBIDDEN_KEY_FRAGMENTS.some((frag) => lower.includes(frag));
}

/**
 * Recursively strip forbidden keys and redact credential-shaped values.
 *
 * @param {*} value Anything destined for an audit row.
 * @returns {*} A structurally similar value safe to persist.
 */
function scrub(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (depth >= MAX_DEPTH) return '[depth limit]';

  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message || '') };
  }

  // Never serialise byte buffers into an audit row.
  if (value instanceof Uint8Array || (typeof Buffer !== 'undefined' && Buffer.isBuffer(value))) {
    return `[${value.length} bytes]`;
  }
  if (value instanceof ArrayBuffer) return `[${value.byteLength} bytes]`;

  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY).map((v) => scrub(v, depth + 1));
  }
  if (typeof value !== 'object') return String(value);

  const out = {};
  for (const key of Object.keys(value)) {
    if (isForbiddenKey(key)) continue;
    const cleaned = scrub(value[key], depth + 1);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

/**
 * Reduce an exception to a message safe to store and safe to show an admin
 * (§17: "Never display raw backend exceptions, cookies, HTML, CSRF values, or
 * protocol internals"). Stack traces are dropped — they routinely embed request
 * bodies and absolute paths.
 */
function safeErrorMessage(err) {
  if (!err) return null;
  const raw = typeof err === 'string' ? err : err.message || String(err);
  return redactString(raw).slice(0, MAX_STRING);
}

/**
 * §26: mask a UprintBD email for summary views. `student@example.com` becomes
 * `s***t@example.com` — enough to tell two accounts apart, not enough to read
 * one off a shoulder. The canonical value stays in the row for the places where
 * full visibility is operationally justified.
 */
function maskEmail(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  if (at < 1) return s ? '***' : '';
  const local = s.slice(0, at);
  const domain = s.slice(at);
  if (local.length <= 2) return `${local[0]}***${domain}`;
  return `${local[0]}***${local[local.length - 1]}${domain}`;
}

module.exports = {
  scrub,
  redactString,
  isForbiddenKey,
  safeErrorMessage,
  maskEmail,
  FORBIDDEN_KEY_FRAGMENTS,
  MAX_STRING,
};
