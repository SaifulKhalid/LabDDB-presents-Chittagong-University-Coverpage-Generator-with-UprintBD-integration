/**
 * lib/api/context.js — Dependency injection context builder.
 * -----------------------------------------------------------------------------
 * Built once per runtime isolate, caching OAuth tokens, database connections,
 * and authenticated session instances.
 *
 * v2.1.0 changed what "session" means here. There used to be exactly one
 * UprintBD session per isolate, built from the operator's own credentials, and
 * every student's print went through it. That is the shared-account model
 * MASTER SPEC §10 forbids. Now:
 *
 *   - `uprintSessionPool` holds one session per *student*, built from that
 *     student's own stored credentials. This is what the print path uses.
 *   - `legacyInstitutionalSession` is the operator's account, kept only for
 *     admin tooling and migration (§29). It is deliberately not reachable from
 *     `printService`, so there is no path by which an unconnected student's job
 *     can be silently funded by the owner.
 */

'use strict';

const { ServiceAccount } = require('../infrastructure/firebase/service-account.js');
const { Rtdb } = require('../infrastructure/firebase/rtdb-client.js');
const { UprintBDAdapter } = require('../infrastructure/uprint/adapter.js');
const { UprintSessionPool } = require('../infrastructure/uprint/session-pool.js');
const { SecretBox } = require('../infrastructure/crypto/secret-box.js');
const { WalletService } = require('../services/wallet-service.js');
const { AuthService } = require('../services/auth-service.js');
const { PrintService } = require('../services/print-service.js');
const { UprintAccountService } = require('../services/uprint-account-service.js');
const { CatalogueService } = require('../services/catalogue-service.js');
const auditLogger = require('../services/audit-service.js');
const { LedgerError } = require('../domain/errors.js');

function createContext(env, workerCtx = null) {
  let rtdb = null;
  let coverSa = null;
  let catalogueDb = null;
  let session = null;
  let secretBox = null;
  let walletService = null;
  let authService = null;
  let printService = null;
  let uprintAccountService = null;
  let uprintSessionPool = null;
  let catalogueService = null;

  const missing = [];
  // UPRINT_EMAIL/UPRINT_PASSWORD are no longer required to run the service:
  // students bring their own accounts. They remain optional, for admin tooling.
  if (!env.UPRINT_CRED_KEY) missing.push('UPRINT_CRED_KEY');
  if (!env.FIREBASE_API_KEY) missing.push('FIREBASE_API_KEY');
  if (!env.LABDDB_DATABASE_URL) missing.push('LABDDB_DATABASE_URL');
  if (!env.LABDDB_SERVICE_ACCOUNT) missing.push('LABDDB_SERVICE_ACCOUNT');

  const adminEmail = env.ADMIN_EMAIL || 'htmlwithkhalid@gmail.com';
  const allowPublicCatalogue = env.ALLOW_PUBLIC_CATALOGUE_EDIT === 'true' || env.ALLOW_PUBLIC_CATALOGUE_EDIT === true;

  const ctx = {
    env,
    workerCtx,
    missing,
    adminEmail,

    get authOpts() {
      return {
        apiKey: env.FIREBASE_API_KEY,
        projectId: env.LABDDB_PROJECT_ID || null,
        adminEmail,
      };
    },

    get rtdb() {
      if (!rtdb) {
        if (!env.LABDDB_SERVICE_ACCOUNT || !env.LABDDB_DATABASE_URL) {
          throw new LedgerError('The wallet database is not configured on the server.', 503);
        }
        rtdb = new Rtdb({
          databaseURL: env.LABDDB_DATABASE_URL,
          serviceAccount: new ServiceAccount(env.LABDDB_SERVICE_ACCOUNT),
        });
      }
      return rtdb;
    },

    get coverServiceAccount() {
      if (!coverSa) {
        if (!env.LDDB_DEMO_SERVICE_ACCOUNT) {
          throw new LedgerError('Coverpage admin access is not configured on the server.', 503);
        }
        coverSa = new ServiceAccount(env.LDDB_DEMO_SERVICE_ACCOUNT);
      }
      return coverSa;
    },

    get catalogueDb() {
      if (!catalogueDb) {
        catalogueDb = new Rtdb({
          databaseURL: env.LDDB_DEMO_DATABASE_URL || 'https://lddb-demo-default-rtdb.firebaseio.com',
          serviceAccount: this.coverServiceAccount,
        });
      }
      return catalogueDb;
    },

    /**
     * The AES-256-GCM box that seals students' UprintBD credentials (§7).
     *
     * There is no unsealed fallback. If `UPRINT_CRED_KEY` is absent the connect
     * and print endpoints fail with a 503 the operator can see and fix, rather
     * than quietly writing plaintext passwords to the database.
     */
    get secretBox() {
      if (!secretBox) {
        if (!SecretBox.isConfigured(env)) {
          throw new LedgerError(
            'Credential encryption is not configured on the server (UPRINT_CRED_KEY).',
            503
          );
        }
        secretBox = new SecretBox(env.UPRINT_CRED_KEY);
      }
      return secretBox;
    },

    /** Each student's own connected UprintBD account (§6, §8). */
    get uprintAccountService() {
      if (!uprintAccountService) {
        uprintAccountService = new UprintAccountService({
          rtdb: this.rtdb,
          secretBox: this.secretBox,
          baseUrl: env.UPRINT_BASE_URL,
        });
      }
      return uprintAccountService;
    },

    /** One live UprintBD session per student, never one shared session (§14). */
    get uprintSessionPool() {
      if (!uprintSessionPool) {
        uprintSessionPool = new UprintSessionPool({
          accountService: this.uprintAccountService,
          baseUrl: env.UPRINT_BASE_URL,
        });
      }
      return uprintSessionPool;
    },

    /**
     * The operator's own UprintBD account — LEGACY_INSTITUTIONAL (§29).
     *
     * Admin tooling only: reconciling historical institutional jobs, clearing
     * stuck records, and live protocol checks. `printService` has no reference
     * to it, which is the structural guarantee behind §35's "no silent fallback
     * to the owner's UprintBD account".
     */
    get legacyInstitutionalSession() {
      if (!session) {
        if (!env.UPRINT_EMAIL || !env.UPRINT_PASSWORD) {
          throw new LedgerError(
            'No institutional UprintBD account is configured. This is optional in v2.1.0 and is ' +
              'used only for admin tooling — students print with their own accounts.',
            503
          );
        }
        session = new UprintBDAdapter({
          email: env.UPRINT_EMAIL,
          password: env.UPRINT_PASSWORD,
          baseUrl: env.UPRINT_BASE_URL,
          fundingModel: 'LEGACY_INSTITUTIONAL',
        });
      }
      return session;
    },

    /** @deprecated Use `legacyInstitutionalSession` — the name says who pays. */
    get session() {
      return this.legacyInstitutionalSession;
    },

    get walletService() {
      if (!walletService) {
        walletService = new WalletService(this.rtdb);
      }
      return walletService;
    },

    get authService() {
      if (!authService) {
        authService = new AuthService(this.rtdb, this.authOpts);
      }
      return authService;
    },

    get printService() {
      if (!printService) {
        printService = new PrintService({
          rtdb: this.rtdb,
          sessionPool: this.uprintSessionPool,
          accountService: this.uprintAccountService,
          auditService: auditLogger,
        });
      }
      return printService;
    },

    get catalogueService() {
      if (!catalogueService) {
        catalogueService = new CatalogueService(
          env.LDDB_DEMO_SERVICE_ACCOUNT ? this.coverServiceAccount : null,
          this.rtdb,
          this.authService,
          allowPublicCatalogue
        );
      }
      return catalogueService;
    },

    get auditLogger() {
      return auditLogger;
    },

    /** Serialize an admin task on the institutional session's queue. */
    enqueue(task) {
      return this.legacyInstitutionalSession.queue.enqueue(task);
    },

    async ensureUser(identity, request) {
      return this.authService.ensureUser(identity, request);
    },
  };

  return ctx;
}

module.exports = {
  createContext,
};
