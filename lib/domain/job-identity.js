/**
 * lib/domain/job-identity.js — Job ids and the filename settlement join key.
 * -----------------------------------------------------------------------------
 * These four helpers used to live in `wallet.js`, purely because that is where
 * they were first needed. They are not money logic: they mint ids and build the
 * filename that lets us recognise one of our own jobs in UprintBD's print
 * history.
 *
 * Splitting them out matters for v2.1.0. MASTER SPEC §9 requires the print path
 * to stop depending on the LabDDB wallet, and §35 forbids "merely hiding the old
 * wallet UI while still depending on it internally". With these moved,
 * `print-service.js` imports nothing from `wallet.js` at all — a claim anyone can
 * check with a single grep rather than by reading the call graph.
 *
 * `wallet.js` re-exports them, so existing callers and tests are unaffected.
 */

'use strict';

const ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O/1/I

function randomChars(n) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < n; i++) {
    out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  }
  return out;
}

function newJobId() {
  return Date.now().toString(36) + randomChars(6);
}

function newLedgerId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${randomChars(4)}`;
}

/**
 * INVARIANT INV-9: Server-generated unique filename as the settlement join key.
 * stem + '_' + last 6 chars of jobId in uppercase + '.pdf'
 *
 * UprintBD's print-history table carries no record id — only a filename. This
 * suffix is therefore the only way to match a row in that table back to a job we
 * submitted, which is what makes completion detection possible at all. Do not
 * change the scheme without also changing `printIndex` and the reconciler.
 */
function uniqueFilename(baseName, jobId) {
  const stem = String(baseName || 'Document')
    .replace(/\.pdf$/i, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 90);
  return `${stem}_${String(jobId || '').slice(-6).toUpperCase()}.pdf`;
}

/**
 * Strip invalid Firebase Realtime Database path characters (. $ # [ ] /)
 */
function fileKey(filename) {
  return String(filename || '').replace(/[.$#[\]/]/g, '_');
}

module.exports = {
  ID_ALPHABET,
  randomChars,
  newJobId,
  newLedgerId,
  uniqueFilename,
  fileKey,
};
