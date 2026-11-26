/**
 * lib/services/uprint-account-service.js — Each student's own UprintBD account.
 * -----------------------------------------------------------------------------
 * This is the store that replaces the LabDDB printing wallet. In v2.0.0 a print
 * was funded by the operator's balance and executed through one institutional
 * UprintBD login. In v2.1.0 the student connects their own UprintBD account, and
 * UprintBD charges them directly — LabDDB never holds or moves their money.
 *
 * Storage (MASTER SPEC §8), in the LabDDB-Pro RTDB:
 *
 *     uprintAccounts/<labddbUid>/
 *       email                 plaintext — needed for display and admin attribution
 *       sealedPassword        AES-256-GCM, AAD = labddbUid
 *       sealedSession         AES-256-GCM, AAD = labddbUid  (sessionid + csrftoken)
 *       status                active | auth_failed | session_expired | disconnected
 *       lastAuthenticatedAt   ms
 *       lastBalance           taka, last observed
 *       lastBalanceCheckedAt  ms
 *       createdAt / updatedAt ms
 *       fundingModel          USER_OWNED_UPRINT   (§29 — never LEGACY_INSTITUTIONAL)
 *
 * Why this node and not a Firestore/D1 table: `firebase/labddb-pro.rules.json`
 * already denies all browser reads and writes at the root and grants them back
 * only per-path. Adding `uprintAccounts` with `.read: false / .write: false`
 * therefore satisfies §8's "must not be client-readable through Firebase"
 * without weakening any existing rule (§35), and it keeps credentials next to
 * the identity data the same service account already reaches.
 *
 * Three rules this module exists to enforce:
 *
 *   §7  The plaintext password is accepted once, sealed, and never read back out
 *       to any caller outside this file. `get()` returns display fields only.
 *   §8  Every path is keyed by the *server-verified* LabDDB UID. There is no
 *       function here that takes a caller-supplied account identifier.
 *   §27 Sealing binds the blob to its owner's UID as AES-GCM additional data, so
 *       a credential copied into another user's node fails to decrypt.
 */

'use strict';

const { SecretBox } = require('../infrastructure/crypto/secret-box.js');
const { UprintBDAdapter } = require('../infrastructure/uprint/adapter.js');
const { ValidationError, ProviderError, LedgerError } = require('../domain/errors.js');

const ACCOUNT_ROOT = 'uprintAccounts';

const Status = {
  ACTIVE: 'active',
  AUTH_FAILED: 'auth_failed',
  SESSION_EXPIRED: 'session_expired',
  DISCONNECTED: 'disconnected',
};

/** §29 — historical institutional jobs must stay distinguishable forever. */
const FundingModel = {
  USER_OWNED: 'USER_OWNED_UPRINT',
  LEGACY_INSTITUTIONAL: 'LEGACY_INSTITUTIONAL',
};

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isPlausibleEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

class UprintAccountService {
  /**
   * @param {object} deps
   * @param {import('../infrastructure/firebase/rtdb-client.js').Rtdb} deps.rtdb
   * @param {SecretBox} deps.secretBox
   * @param {string} [deps.baseUrl] UprintBD origin.
   */
  constructor({ rtdb, secretBox, baseUrl } = {}) {
    if (!rtdb) throw new Error('UprintAccountService requires an rtdb client.');
    if (!secretBox) {
      // Refusing to start without a key is deliberate. A fallback that stored
      // credentials unsealed would violate §7 silently, which is worse than an
      // outage the operator can see and fix.
      throw new LedgerError(
        'Credential encryption is not configured on the server (UPRINT_CRED_KEY).',
        503
      );
    }
    this.rtdb = rtdb;
    this.box = secretBox;
    this.baseUrl = baseUrl;
  }

  path(uid) {
    if (!uid) throw new ValidationError('A LabDDB user id is required.');
    return `${ACCOUNT_ROOT}/${uid}`;
  }

  /** Raw node. Private to this module and the session pool — never a handler. */
  async _read(uid) {
    return this.rtdb.get(this.path(uid));
  }

  /**
   * The safe projection: everything the UI and the admin panel may see, and
   * nothing that could authenticate as the student.
   *
   * §7 "Never return password through an API" is enforced here rather than at
   * each handler, so a new endpoint cannot leak by forgetting to filter.
   */
  static toPublic(record) {
    if (!record || !record.email) {
      return { connected: false, email: null, balance: null, status: null, lastCheckedAt: null };
    }
    return {
      connected: record.status !== Status.DISCONNECTED && !!record.sealedPassword,
      email: record.email,
      balance: record.lastBalance != null ? record.lastBalance : null,
      status: record.status || Status.ACTIVE,
      lastCheckedAt: record.lastBalanceCheckedAt || null,
      lastAuthenticatedAt: record.lastAuthenticatedAt || null,
      connectedAt: record.createdAt || null,
      fundingModel: record.fundingModel || FundingModel.USER_OWNED,
    };
  }

  /**
   * Public view of a user's connection.
   * @param {string} uid Server-verified LabDDB UID.
   */
  async get(uid) {
    const record = await this._read(uid);
    return UprintAccountService.toPublic(record);
  }

  /** Whether this user can print at all right now. */
  async isConnected(uid) {
    const record = await this._read(uid);
    return !!(record && record.sealedPassword && record.status !== Status.DISCONNECTED);
  }

  /**
   * Decrypt a user's credentials for server-side use.
   *
   * The only function that produces plaintext. Callers are limited to the
   * session pool; the return value must never reach a response body, a log line,
   * or an audit event.
   *
   * @returns {Promise<{email: string, password: string, session: object|null}|null>}
   */
  async loadCredentials(uid) {
    const record = await this._read(uid);
    if (!record || !record.sealedPassword) return null;
    if (record.status === Status.DISCONNECTED) return null;

    let password;
    try {
      // AAD = uid. A blob lifted from another user's node throws here (§27).
      password = await this.box.open(record.sealedPassword, uid);
    } catch (_) {
      throw new ProviderError(
        'Your stored UprintBD credentials could not be read. Reconnect your account from Settings.',
        409,
        { code: 'UPRINT_CREDENTIAL_UNREADABLE' }
      );
    }

    let session = null;
    if (record.sealedSession) {
      try {
        session = await this.box.openJson(record.sealedSession, uid);
      } catch (_) {
        session = null; // A bad session blob is recoverable: just log in again.
      }
    }

    return { email: record.email, password, session, connectionId: record.connectionId || record.createdAt };
  }

  /**
   * Persist a refreshed UprintBD session so the next print does not resubmit the
   * password (§7's stated preference). Best-effort: a failure here costs one
   * extra login, never correctness.
   */
  async updateConnection(uid, connectionId, patch) {
    return this.rtdb.transaction(this.path(uid), (record) => {
      if (!record || !connectionId || (record.connectionId || record.createdAt) !== connectionId) return undefined;
      return { ...record, ...patch };
    });
  }

  async saveSession(uid, sessionState, connectionId) {
    if (!sessionState || !sessionState.cookies) return false;
    try {
      const sealedSession = await this.box.sealJson(sessionState, uid);
      await this.updateConnection(uid, connectionId, {
        sealedSession,
        status: Status.ACTIVE,
        lastAuthenticatedAt: Date.now(),
        updatedAt: Date.now(),
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  /** Record that UprintBD stopped accepting this connection. */
  async markStatus(uid, status, connectionId) {
    try {
      await this.updateConnection(uid, connectionId, { status, updatedAt: Date.now() });
    } catch (_) {
      /* status is advisory; never fail a request over it */
    }
  }

  /** Cache the balance we just observed, for fast Settings renders. */
  async recordBalance(uid, balance, connectionId) {
    try {
      await this.updateConnection(uid, connectionId, {
        lastBalance: balance,
        lastBalanceCheckedAt: Date.now(),
        status: Status.ACTIVE,
        updatedAt: Date.now(),
      });
    } catch (_) {
      /* cache only */
    }
  }

  /**
   * Connect (or re-connect) a student's UprintBD account.
   *
   * The credentials are proven against the live site before anything is stored:
   * a connection that cannot log in is worse than no connection, because it
   * fails later, at the kiosk, instead of here in Settings.
   *
   * @param {string} uid Server-verified LabDDB UID — never client-supplied.
   * @param {{email: string, password: string}} credentials
   * @returns {Promise<{account: object, wasReconnect: boolean}>}
   */
  async connect(uid, { email, password } = {}) {
    if (!uid) throw new ValidationError('A LabDDB user id is required.');

    const cleanEmail = normalizeEmail(email);
    if (!cleanEmail || !isPlausibleEmail(cleanEmail)) {
      throw new ValidationError('Enter the email address you use for UprintBD.');
    }
    if (!password || typeof password !== 'string' || password.length < 1) {
      throw new ValidationError('Enter your UprintBD password.');
    }

    const existing = await this._read(uid);
    const wasReconnect = !!(existing && existing.email);

    // 1. Prove the credentials work, and read the opening balance, before we
    //    store anything. This adapter is transient — it is not pooled, so a
    //    failed connect leaves nothing behind in the isolate.
    const probe = new UprintBDAdapter({
      email: cleanEmail,
      password,
      baseUrl: this.baseUrl,
    });

    let account;
    try {
      await probe.authenticate();
      account = await probe.getAccount();
    } catch (err) {
      // Re-thrown as-is when already typed: ProviderError carries the safe,
      // credential-free message the UI shows (§17).
      if (err instanceof ProviderError) throw err;
      throw new ProviderError('Could not reach UprintBD. Please try again.', 502, {
        code: 'UPRINT_UNAVAILABLE',
      });
    }

    // 2. Seal. AAD binds both blobs to this UID (§27).
    const now = Date.now();
    const sealedPassword = await this.box.seal(password, uid);
    const sealedSession = await this.box.sealJson(probe.exportSession(), uid);

    const record = {
      email: cleanEmail,
      connectionId: crypto.randomUUID(),
      sealedPassword,
      sealedSession,
      status: Status.ACTIVE,
      lastAuthenticatedAt: now,
      lastBalance: account.balance,
      lastBalanceCheckedAt: now,
      createdAt: (existing && existing.createdAt) || now,
      updatedAt: now,
      fundingModel: FundingModel.USER_OWNED,
    };

    await this.rtdb.put(this.path(uid), record);

    return { account: UprintAccountService.toPublic(record), wasReconnect };
  }

  /**
   * Disconnect: remove the credentials and invalidate the stored session (§7).
   *
   * The node is deleted outright rather than flagged. A retained `sealedPassword`
   * on a "disconnected" record would still be a credential at rest for an account
   * the student asked us to forget.
   */
  async disconnect(uid) {
    if (!uid) throw new ValidationError('A LabDDB user id is required.');
    const existing = await this._read(uid);
    if (!existing) return { connected: false, wasConnected: false, email: null };

    await this.rtdb.remove(this.path(uid));
    return { connected: false, wasConnected: true, email: existing.email || null };
  }

  /**
   * Every connected account, for the admin adoption metrics (§21/§24).
   * Returns safe projections only — no sealed material leaves this method.
   */
  async listAll() {
    const all = await this.rtdb.get(ACCOUNT_ROOT);
    if (!all || typeof all !== 'object') return [];
    return Object.keys(all).map((uid) => ({
      labddbUid: uid,
      ...UprintAccountService.toPublic(all[uid]),
    }));
  }

  /** Count of currently connected accounts, without materialising blobs. */
  async countConnected() {
    const list = await this.listAll();
    return list.filter((a) => a.connected).length;
  }
}

module.exports = {
  UprintAccountService,
  Status,
  FundingModel,
  ACCOUNT_ROOT,
  normalizeEmail,
};
