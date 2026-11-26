/**
 * lib/infrastructure/crypto/secret-box.js — Authenticated encryption at rest.
 * -----------------------------------------------------------------------------
 * AES-256-GCM over WebCrypto, which exists identically on Cloudflare Workers and
 * Node >= 20, so the same code encrypts a student's UprintBD credential in both
 * runtimes with no adapter.
 *
 * Two properties matter here and both come from GCM rather than from discipline:
 *
 *   1. Confidentiality. The key never leaves the server. `UPRINT_CRED_KEY` is a
 *      Worker secret; a database dump without it is inert.
 *
 *   2. Ownership binding. Every sealed blob is authenticated against additional
 *      data containing the owning LabDDB UID. Lifting `uprintAccounts/<A>` into
 *      `uprintAccounts/<B>` does not give B a usable credential — the tag check
 *      fails and `open()` throws. That makes MASTER SPEC §27 ("User A must never
 *      print using User B's credentials") a cryptographic property, not merely a
 *      query-scoping convention.
 *
 * Wire format, deliberately self-describing so a future key rotation can tell
 * old blobs from new ones:
 *
 *     v1.<base64url iv (12 bytes)>.<base64url ciphertext+tag>
 *
 * Nothing in this module ever logs, returns, or stringifies plaintext.
 */

'use strict';

const VERSION = 'v1';
const IV_BYTES = 12; // 96-bit nonce — the GCM standard size.
const KEY_BYTES = 32; // AES-256.

function webcrypto() {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
  if (!c || !c.subtle) {
    throw new Error('WebCrypto is unavailable in this runtime; cannot secure credentials.');
  }
  return c;
}

function utf8(str) {
  return new TextEncoder().encode(String(str));
}

function b64urlEncode(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(arr).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const norm = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  if (typeof atob === 'function') {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

/**
 * Accept the key material in whatever shape a deployment happens to produce:
 * base64, base64url, or hex. Anything that does not decode to exactly 32 bytes
 * is rejected loudly rather than silently truncated or padded.
 */
function decodeKeyMaterial(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('UPRINT_CRED_KEY is empty.');

  if (/^[0-9a-fA-F]{64}$/.test(s)) {
    const out = new Uint8Array(KEY_BYTES);
    for (let i = 0; i < KEY_BYTES; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  let bytes;
  try {
    bytes = b64urlDecode(s);
  } catch (_) {
    throw new Error('UPRINT_CRED_KEY is not valid base64 or hex.');
  }
  if (bytes.length !== KEY_BYTES) {
    throw new Error(
      `UPRINT_CRED_KEY must decode to ${KEY_BYTES} bytes (got ${bytes.length}). ` +
        'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"'
    );
  }
  return bytes;
}

/**
 * A sealed-box bound to one AES-256 key.
 *
 * Instances are cheap to hold for the life of an isolate: `importKey` is called
 * once, lazily, and the CryptoKey is non-extractable.
 */
class SecretBox {
  constructor(keyMaterial) {
    this.raw = decodeKeyMaterial(keyMaterial);
    this.keyPromise = null;
  }

  static isConfigured(env) {
    return !!(env && env.UPRINT_CRED_KEY && String(env.UPRINT_CRED_KEY).trim());
  }

  key() {
    if (!this.keyPromise) {
      this.keyPromise = webcrypto().subtle.importKey(
        'raw',
        this.raw,
        { name: 'AES-GCM' },
        false, // non-extractable
        ['encrypt', 'decrypt']
      );
    }
    return this.keyPromise;
  }

  /**
   * Seal plaintext, authenticated against `aad`.
   *
   * @param {string} plaintext
   * @param {string} aad Ownership context — always the LabDDB UID here.
   * @returns {Promise<string>} `v1.<iv>.<ct>`
   */
  async seal(plaintext, aad) {
    if (plaintext == null || plaintext === '') return null;
    const crypto = webcrypto();
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: utf8(aad || '') },
      await this.key(),
      utf8(plaintext)
    );
    return `${VERSION}.${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ct))}`;
  }

  /**
   * Open a sealed blob. Throws if the key is wrong, the blob was tampered with,
   * or `aad` does not match the value used at seal time.
   *
   * @param {string} sealed
   * @param {string} aad
   * @returns {Promise<string>}
   */
  async open(sealed, aad) {
    if (!sealed) return null;
    const parts = String(sealed).split('.');
    if (parts.length !== 3 || parts[0] !== VERSION) {
      throw new Error('Sealed value is not in the expected v1 format.');
    }
    const iv = b64urlDecode(parts[1]);
    const ct = b64urlDecode(parts[2]);
    const pt = await webcrypto().subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: utf8(aad || '') },
      await this.key(),
      ct
    );
    return new TextDecoder().decode(pt);
  }

  /** Seal a JSON-serialisable value. */
  async sealJson(value, aad) {
    if (value == null) return null;
    return this.seal(JSON.stringify(value), aad);
  }

  /** Open a sealed JSON value, returning null rather than throwing on garbage. */
  async openJson(sealed, aad) {
    const text = await this.open(sealed, aad);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (_) {
      return null;
    }
  }
}

/**
 * Generate fresh key material. Used by `npm run keygen` and the setup docs —
 * never called on a request path.
 */
function generateKeyMaterial() {
  return b64urlEncode(webcrypto().getRandomValues(new Uint8Array(KEY_BYTES)))
    .replace(/-/g, '+')
    .replace(/_/g, '/');
}

module.exports = {
  SecretBox,
  generateKeyMaterial,
  b64urlEncode,
  b64urlDecode,
  KEY_BYTES,
};
