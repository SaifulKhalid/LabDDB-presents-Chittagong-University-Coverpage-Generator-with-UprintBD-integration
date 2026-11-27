/**
 * lib/services/print-service.js — The v2.1.0 print flow, end to end.
 * -----------------------------------------------------------------------------
 * MASTER SPEC §11, step for step. In v2.0.0 this file reserved money from a
 * LabDDB wallet and printed through one institutional UprintBD login. It now
 * does neither: the student's own UprintBD account pays, and LabDDB's only
 * financial role is to *quote* the cost so the UI can warn before the kiosk
 * does.
 *
 *   1-2  The client generates a cover and asks for a kiosk OTP.
 *   3-4  The router has already verified the LabDDB token; `identity.uid` is
 *        server-derived. Nothing in this file reads a uid from the body (§4).
 *   5-6  Load *that user's* UprintBD account; refuse with UPRINT_NOT_CONNECTED
 *        if there is none (§17 "Connect your UprintBD account in Settings").
 *   7    The session pool restores or re-authenticates that account's session.
 *   8-10 Read that account's live balance and compare it with the cost.
 *   11   Submit under that account.
 *   12   Retrieve the genuine OTP UprintBD minted.
 *   13   Return the OTP plus safe metadata — no cookies, no protocol internals.
 *   14   Every step above emits a lifecycle event (§18).
 *   15   Completion is detected later by the reconciler.
 *
 * Three structural consequences worth stating plainly:
 *
 *   - No LabDDB money moves. There is no hold, no settle, no release, and no
 *     import from `wallet.js` anywhere in this file — §9 and §35 ask for the
 *     dependency to be gone, not hidden, and `grep -n "wallet" ` on this file is
 *     how you check that.
 *   - Steps 8 through 12 run inside one `runSerialized` block on that user's own
 *     queue. Balance-read and submit therefore cannot interleave with the same
 *     student's other request, which is what stops a double-clicked button from
 *     spending the same 6 taka twice — while a *different* student printing at
 *     the same moment is not blocked at all (§15).
 *   - The job is persisted before the upload (INV-10) but after the balance
 *     check, so an insufficient-balance attempt leaves no orphan in `openJobs`
 *     for the reconciler to trip over.
 */

'use strict';

const { PrintJob, JobStatus } = require('../domain/print-job.js');
const { countPdfPages, checkLimits, DEFAULT_LIMITS } = require('../domain/pricing.js');
const { uniqueFilename, fileKey, newJobId } = require('../domain/job-identity.js');
const { computeExpectedCost, UNIT_PRICE_MONO, UNIT_PRICE_COLOR } = require('../infrastructure/uprint/adapter.js');
const { ValidationError, LedgerError, ProviderError } = require('../domain/errors.js');
const auditLogger = require('./audit-service.js');
const { isLegacyJob } = require('./reconcile-service.js');
const { EventType, eventContext } = require('./audit-events.js');

const MAX_PDF_BYTES = 15 * 1024 * 1024; // 15MB
const CURRENCY = 'BDT';
const FUNDING_MODEL = 'USER_OWNED_UPRINT';

function base64ToUint8Array(b64) {
  const clean = String(b64).replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(clean, 'base64'));
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function isPdf(bytes) {
  return (
    bytes &&
    bytes.length > 4 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d    // -
  );
}

function sanitizeStr(v, max = 120) {
  return String(v == null ? '' : v).slice(0, max);
}

/**
 * Map an upstream failure onto the exact copy §17 specifies, and onto the event
 * type §18 wants recorded. Raw exceptions never reach the browser: the `detail`
 * we attach is the already-scrubbed `message` of a typed ProviderError, never a
 * stack, a cookie, or a chunk of UprintBD HTML.
 */
function classifyProviderFailure(err) {
  const code = err && err.code;
  switch (code) {
    case 'UPRINT_AUTH_FAILED':
      return {
        event: EventType.UPRINT_AUTH_FAILURE,
        status: 409,
        code: 'UPRINT_AUTH_FAILED',
        message: 'UprintBD authentication failed. Reconnect your UprintBD account from Settings.',
      };
    case 'UPRINT_SESSION_EXPIRED':
      return {
        event: EventType.UPRINT_SESSION_EXPIRED,
        status: 409,
        code: 'UPRINT_SESSION_EXPIRED',
        message: 'Your UprintBD session expired. Reconnect your UprintBD account from Settings.',
      };
    case 'UPRINT_CREDENTIAL_UNREADABLE':
      return {
        event: EventType.UPRINT_AUTH_FAILURE,
        status: 409,
        code: 'UPRINT_CREDENTIAL_UNREADABLE',
        message: 'Your stored UprintBD credentials could not be read. Reconnect from Settings.',
      };
    case 'UPRINT_TIMEOUT':
      return {
        event: EventType.UPRINT_TIMEOUT,
        status: 504,
        code: 'UPRINT_TIMEOUT',
        message: 'UprintBD is temporarily unavailable. Please try again later.',
      };
    case 'UPRINT_OTP_RETRIEVAL_FAILED':
      return {
        event: EventType.UPRINT_OTP_RETRIEVAL_FAILED,
        status: 502,
        code: 'UPRINT_OTP_RETRIEVAL_FAILED',
        message:
          'UprintBD accepted the document but did not return a code. Check your UprintBD dashboard before retrying.',
      };
    case 'UPRINT_UNEXPECTED_REDIRECT':
      return {
        event: EventType.UPRINT_UNEXPECTED_REDIRECT,
        status: 502,
        code: 'UPRINT_PROTOCOL_FAILURE',
        message: 'UprintBD is temporarily unavailable. Please try again later.',
      };
    case 'UPRINT_PROTOCOL_FAILURE':
      return {
        event: EventType.UPRINT_PROTOCOL_FAILURE,
        status: 502,
        code: 'UPRINT_PROTOCOL_FAILURE',
        message: 'UprintBD is temporarily unavailable. Please try again later.',
      };
    default:
      return {
        event: EventType.UPRINT_UNAVAILABLE,
        status: 502,
        code: 'UPRINT_UNAVAILABLE',
        message: 'UprintBD is temporarily unavailable. Please try again later.',
      };
  }
}

class PrintService {
  /**
   * @param {object} deps
   * @param {import('../infrastructure/firebase/rtdb-client.js').Rtdb} deps.rtdb
   * @param {import('../infrastructure/uprint/session-pool.js').UprintSessionPool} deps.sessionPool
   * @param {import('./uprint-account-service.js').UprintAccountService} deps.accountService
   */
  constructor({ rtdb, sessionPool, accountService, auditService = auditLogger }) {
    this.rtdb = rtdb;
    this.sessions = sessionPool;
    this.accounts = accountService;
    this.audit = auditService;
  }

  /** Operator-tunable quotas. Abuse prevention (§5), not money. */
  async loadLimits() {
    try {
      const stored = await this.rtdb.get('config/limits');
      return Object.assign({}, DEFAULT_LIMITS, stored || {});
    } catch (_) {
      return { ...DEFAULT_LIMITS };
    }
  }

  /**
   * §11 — Request a kiosk OTP for a cover the student just generated.
   *
   * @param {object} ctx        Request context (env, workerCtx).
   * @param {object} identity   Server-verified LabDDB identity. Never from the body.
   * @param {object} user       The LabDDB user record (flags, disabled).
   * @param {object} body       Client payload: pdfBase64, copies, color, meta.
   * @param {Request} [request] For ip/user-agent on audit events.
   */
  async requestPrint(ctx, identity, user, body, request = null, forDirect = false) {
    const events = eventContext(ctx, { identity, request });
    const requestId = events.requestId;

    // --- Steps 3-4: the caller has verified LabDDB auth; assert it anyway. ----
    if (!identity || !identity.uid) {
      events.emit(EventType.SECURITY_UNAUTHORIZED_API_CALL, {
        metadata: { reason: 'print requested without a verified LabDDB identity' },
      });
      throw new ValidationError('You need a LabDDB account to use direct printing.', 401, {
        code: 'LABDDB_AUTH_REQUIRED',
      });
    }

    events.emit(EventType.PRINT_REQUEST_INITIATED, {
      metadata: { tool: sanitizeStr((body && body.meta && body.meta.tool) || '', 40) },
    });

    if (user && user.disabled) {
      events.emit(EventType.SECURITY_ACCESS_DENIED, { metadata: { reason: 'account disabled' } });
      throw new LedgerError('This account has been disabled. Please contact the admin.', 403);
    }

    // --- Document validation -------------------------------------------------
    if (!body || !body.pdfBase64) throw new ValidationError('No document was received.', 400);

    const bytes = base64ToUint8Array(body.pdfBase64);
    if (!bytes.length) throw new ValidationError('The document was empty.', 400);
    if (bytes.length > MAX_PDF_BYTES) throw new ValidationError('That document is too large.', 413);
    if (!isPdf(bytes)) throw new ValidationError('That file is not a PDF.', 400);

    // --- Steps 5-6: this user's own UprintBD account, or nothing. ------------
    // Read the stored record first, so a user who never connected is refused
    // without a single request to UprintBD. §10/§29: there is no institutional
    // fallback below this line — not connected means not printing.
    const account = await this.accounts.get(identity.uid);
    if (!account || !account.connected) {
      events.emit(EventType.PRINT_NOT_CONNECTED);
      throw new ProviderError(
        'Connect your UprintBD account in Settings before printing.',
        409,
        { code: 'UPRINT_NOT_CONNECTED' }
      );
    }
    events.setUprintEmail(account.email);

    // --- Step 9: cost, from the same function that builds the upload payload.
    // §13 forbids inventing a pricing model. `computeExpectedCost` is the
    // adapter's own `total_cost`, so the number we quote here is literally the
    // number UprintBD is asked to charge.
    const color = !!body.color;
    const pages = countPdfPages(bytes); // INV-11: server-side, never client-supplied
    const copies = Math.max(1, Math.min(99, parseInt(body.copies, 10) || 1));
    const expectedCost = computeExpectedCost(pages, copies, color);
    const unitPrice = color ? UNIT_PRICE_COLOR : UNIT_PRICE_MONO;

    // --- Quotas, duplicates, rate limits (§5 abuse prevention) --------------
    const limits = await this.loadLimits();
    const clientJobId = sanitizeStr(body.clientJobId, 60);
    function checkUserJobs(records) {
      const jobs = Object.values(records || {}).filter(Boolean);
      const hourAgo = Date.now() - 3600000;
      const active = jobs.filter((j) => j.status === JobStatus.RESERVED ||
        (j.status === JobStatus.RESERVING && j.createdAt > Date.now() - 180000));
      try {
        checkLimits({
          limits, pages, copies, activeHoldsCount: active.length,
          recentJobsCount: jobs.filter((j) => j.createdAt > hourAgo).length,
          existingDuplicateJob: clientJobId && jobs.find((j) => j.clientJobId === clientJobId &&
            [JobStatus.RESERVING, JobStatus.RESERVED, JobStatus.PRINTED].includes(j.status) &&
            j.createdAt > Date.now() - 600000),
        });
      } catch (err) {
        events.fail(err.code === 'DUPLICATE' ? EventType.DUPLICATE_REQUEST : EventType.SECURITY_RATE_LIMITED,
          err, { pages, copies, color, expectedCost });
        throw err;
      }
    }

    const jobId = newJobId();
    const filename = uniqueFilename(body.filename || 'Document', jobId);
    const meta = body.meta || {};
    const now = Date.now();
    const clientInfo = this.audit.getClientInfo(request);

    const job = new PrintJob({
      id: jobId,
      uid: identity.uid,
      status: JobStatus.RESERVING,
      price: expectedCost,
      unitPrice,
      pages,
      copies,
      color,
      filename,
      createdAt: now,
      clientJobId,
      tool: sanitizeStr(meta.tool, 40),
      title: sanitizeStr(meta.title, 120),
      courseCode: sanitizeStr(meta.courseCode, 40),
      roll: sanitizeStr(meta.roll, 40),
      // §16 attribution: both identities, on every job.
      requestId,
      labddbEmail: identity.email,
      labddbDisplayName: identity.displayName,
      uprintEmail: account.email,
      expectedCost,
      fundingModel: FUNDING_MODEL,
    });

    events.emit(EventType.PRINT_REQUEST_ACCEPTED, {
      jobId,
      pages,
      copies,
      color,
      expectedCost,
      metadata: { tool: job.tool, courseCode: job.courseCode },
    });

    /**
     * Persist the paper trail. INV-10: this happens before the upload, so a job
     * that vanishes into UprintBD mid-request is still recoverable by filename.
     */
    const persist = async () => {
      // Claim the gesture and quota together, including requests on another Worker.
      await this.rtdb.transaction(`jobs/${identity.uid}`, (current) => {
        checkUserJobs(current);
        const record = job.toDatabaseRecord();
        if (forDirect) record.direct = { state: 'preparing', connectionId };
        return { ...current, [jobId]: record };
      });
      persisted = true;
      await this.rtdb.patch('', {
        [`openJobs/${jobId}`]: {
          id: jobId,
          uid: identity.uid,
          filename,
          price: expectedCost,
          expectedCost,
          pages,
          copies,
          color,
          createdAt: now,
          recordId: null,
          expiresAt: null,
          uprintEmail: account.email,
          fundingModel: FUNDING_MODEL,
        },
        // INV-9: the filename is the only join key UprintBD gives us between a
        // job we submitted and a row in its print history.
        [`printIndex/${fileKey(filename)}`]: {
          uid: identity.uid,
          jobId,
          at: now,
        },
      });

      this.audit.scheduleTask(
        ctx,
        this.audit.logPrintJob(ctx, {
          jobId,
          uid: identity.uid,
          email: identity.email,
          roll: job.roll,
          courseCode: job.courseCode,
          title: job.title,
          tool: job.tool,
          pages,
          copies,
          color,
          price: expectedCost,
          unitPrice,
          status: JobStatus.RESERVING,
          createdAt: now,
          // §16/§19 attribution: which request, which UprintBD account paid, and
          // under which funding model. `price` stays for the existing admin
          // queries; `expectedCost` is the same number under the name §13 uses.
          requestId,
          uprintEmail: account.email,
          expectedCost,
          fundingModel: FUNDING_MODEL,
        })
      );

      this.audit.scheduleTask(
        ctx,
        this.audit.archivePdfToR2(ctx, {
          jobId,
          uid: identity.uid,
          filename,
          pdfBytes: bytes,
          roll: job.roll,
          courseCode: job.courseCode,
        })
      );
    };

    // --- Steps 7-12, atomic with respect to this student's other requests ----
    let balance = null;
    let result;
    let persisted = false;
    let connectionId;

    try {
      result = await this.sessions.runSerialized(identity.uid, async (adapter, version) => {
        connectionId = version;
        if (adapter.email !== account.email) {
          throw new ProviderError('Your UPrint connection changed. Please request a new code.', 409, { code: 'UPRINT_ACCOUNT_CHANGED' });
        }
        // Step 8 — THEIR balance. §12 forbids substituting any LabDDB figure.
        balance = await adapter.getAccountBalance();
        this.audit.scheduleTask(ctx, this.accounts.recordBalance(identity.uid, balance, connectionId));

        events.emit(EventType.PRINT_BALANCE_CHECKED, {
          jobId,
          pages,
          copies,
          color,
          expectedCost,
          metadata: { balance, required: expectedCost },
        });

        // Step 10 — sufficiency.
        if (!forDirect && balance < expectedCost) {
          events.emit(EventType.PRINT_BALANCE_INSUFFICIENT, {
            jobId,
            pages,
            copies,
            color,
            expectedCost,
            status: 'insufficient_balance',
            metadata: { balance, required: expectedCost },
          });
          throw new LedgerError(
            'Your UprintBD balance is insufficient for this print job.',
            402,
            {
              code: 'INSUFFICIENT_UPRINT_BALANCE',
              balance,
              required: expectedCost,
            }
          );
        }

        await persist();

        events.emit(EventType.PRINT_JOB_SUBMITTED, {
          jobId,
          pages,
          copies,
          color,
          expectedCost,
        });

        // Step 11 — `submitJob`, not `uploadAndQueue`: we already hold this
        // adapter's queue, and re-entering it would deadlock.
        return adapter.submitJob(bytes, { filename, copies, color, forDirect });
      });
    } catch (err) {
      // Insufficient balance and "not connected" are already-shaped answers, not
      // failures of ours: pass them through untouched so §12's response body
      // reaches the client verbatim.
      if (err instanceof LedgerError || err.code === 'UPRINT_NOT_CONNECTED' || err.code === 'UPRINT_ACCOUNT_CHANGED') {
        if (persisted) await this.markFailed(ctx, identity, jobId, err.message);
        throw err;
      }

      const mapped = classifyProviderFailure(err);
      events.fail(mapped.event, err, {
        jobId,
        pages,
        copies,
        color,
        expectedCost,
        status: 'failed',
      });
      events.fail(EventType.PRINT_FAILED, err, { jobId, expectedCost, status: 'failed' });

      if (err && (err.code === 'UPRINT_AUTH_FAILED' || err.code === 'UPRINT_SESSION_EXPIRED')) {
        // Surface it in Settings as well, so the student is told to reconnect
        // rather than silently failing again at the next print.
        this.audit.scheduleTask(
          ctx,
          this.accounts.markStatus(
            identity.uid,
            err.code === 'UPRINT_AUTH_FAILED' ? 'auth_failed' : 'session_expired',
            connectionId
          )
        );
      }

      if (persisted && err.code === 'UPRINT_OTP_RETRIEVAL_FAILED' && err.recordId) {
        // Checkout succeeded. Keep the actual queue ID so this request can be
        // reconciled or cancelled even while its OTP cannot be read.
        const queued = { recordId: err.recordId, expiresAt: Date.now() + 3600000 };
        await this.rtdb.patch('', {
          [`jobs/${identity.uid}/${jobId}/recordId`]: queued.recordId,
          [`jobs/${identity.uid}/${jobId}/expiresAt`]: queued.expiresAt,
          [`jobs/${identity.uid}/${jobId}/status`]: JobStatus.RESERVED,
          [`openJobs/${jobId}/recordId`]: queued.recordId,
          [`openJobs/${jobId}/expiresAt`]: queued.expiresAt,
        });
        this.audit.scheduleTask(ctx, this.audit.updatePrintJobStatus(ctx, jobId, { ...queued, status: JobStatus.RESERVED }));
      } else if (persisted) {
        await this.markFailed(ctx, identity, jobId, mapped.message);
      }

      throw new ProviderError(mapped.message, mapped.status, { code: mapped.code });
    }

    // --- Steps 12-13: genuine OTP, plus metadata safe to show ---------------
    const expiresAt = Date.now() + (result.validForSeconds || 3600) * 1000;

    events.emit(EventType.PRINT_RECORD_ID_OBTAINED, {
      jobId,
      uprintRecordId: result.recordId,
      expectedCost,
    });

    job.transitionTo(JobStatus.RESERVED, {
      otp: result.otp,
      recordId: result.recordId,
      expiresAt,
    });

    const jobPath = `jobs/${identity.uid}/${jobId}`;
    await this.rtdb.patch('', {
      [jobPath + '/status']: JobStatus.RESERVED,
      [jobPath + '/otp']: result.otp || null,
      [jobPath + '/recordId']: result.recordId,
      [jobPath + '/expiresAt']: expiresAt,
      [jobPath + '/uprintEstimate']: result.cost,
      [jobPath + '/reservedAt']: Date.now(),
      [`openJobs/${jobId}/recordId`]: result.recordId,
      [`openJobs/${jobId}/expiresAt`]: expiresAt,
    });

    this.audit.scheduleTask(
      ctx,
      this.audit.updatePrintJobStatus(ctx, jobId, {
        status: JobStatus.RESERVED,
        otp: result.otp,
        recordId: result.recordId,
        expiresAt,
      })
    );

    if (forDirect) return { ok: true, jobId, recordId: result.recordId, copies, color, pages, filename, connectionId };

    events.emit(EventType.PRINT_OTP_GENERATED, {
      jobId,
      uprintRecordId: result.recordId,
      pages,
      copies,
      color,
      expectedCost,
      status: JobStatus.RESERVED,
    });
    events.emit(EventType.PRINT_OTP_RETURNED, {
      jobId,
      uprintRecordId: result.recordId,
      expectedCost,
      status: JobStatus.RESERVED,
      metadata: { validForSeconds: result.validForSeconds, balanceBefore: balance },
    });

    // The response carries no session state, no cookies and no upstream HTML —
    // only what the student needs to walk to the kiosk (§13, §17).
    return {
      ok: true,
      jobId,
      requestId,
      otp: result.otp,
      recordId: result.recordId,
      filename,
      pages,
      copies,
      color,
      cost: expectedCost,
      expectedCost,
      unitPrice,
      currency: CURRENCY,
      validForSeconds: result.validForSeconds,
      expiresAt,
      fundingModel: FUNDING_MODEL,
      uprint: {
        email: account.email,
        balanceBefore: balance,
        // Checkout reports an estimate. The kiosk records the actual charge later.
        estimatedCost: expectedCost,
      },
    };
  }

  /** Mark a persisted job failed and take it out of the reconciler's view. */
  async markFailed(ctx, identity, jobId, reason) {
    const at = Date.now();
    await Promise.all([
      this.rtdb
        .patch(`jobs/${identity.uid}/${jobId}`, {
          status: JobStatus.FAILED,
          failureReason: String(reason || 'Print failed.').slice(0, 300),
          releasedAt: at,
        })
        .catch(() => {}),
      this.rtdb.remove(`openJobs/${jobId}`).catch(() => {}),
    ]);

    this.audit.scheduleTask(
      ctx,
      this.audit.updatePrintJobStatus(ctx, jobId, {
        status: JobStatus.FAILED,
        failureReason: String(reason || 'Print failed.').slice(0, 300),
        releasedAt: at,
      })
    );
  }

  /**
   * User-initiated cancellation.
   *
   * INV-6 survives the wallet's removal, in a simpler form: delete the request
   * at UprintBD *first*, and only then mark the job cancelled locally. If the
   * delete fails we refuse, because a job marked cancelled here while still
   * queued there would print anyway — and now it would print on the student's
   * own money, with LabDDB claiming it had been cancelled.
   *
   * The deletion runs on the *owner's* session (§27). There is no code path that
   * lets one student delete another's UprintBD record: `job` is read from
   * `jobs/<identity.uid>/`, and the session is acquired for that same uid.
   */
  async cancelPrint(ctx, identity, jobId) {
    const events = eventContext(ctx, { identity, request: ctx && ctx.request });

    const job = await this.rtdb.get(`jobs/${identity.uid}/${jobId}`);
    if (!job) {
      throw new ValidationError('That print job could not be found.', 404);
    }
    if (job.status === JobStatus.RESERVING) {
      throw new ValidationError('The print request is still being submitted. Refresh your codes shortly.', 409);
    }
    if (job.status !== JobStatus.RESERVED) {
      throw new ValidationError(`This print job is already ${job.status}.`, 409);
    }

    if (job.direct) {
      await this.rtdb.transaction(`jobs/${identity.uid}/${jobId}/direct`, current => {
        if (!current || !['preparing', 'quoted', 'cancelling'].includes(current.state)) {
          throw new ValidationError('This direct print has already been submitted.', 409);
        }
        return { ...current, state: 'cancelling' };
      });
    }

    if (job.recordId) {
      let deleted = false;
      try {
        deleted = isLegacyJob(job)
          ? await ctx.legacyInstitutionalSession.deletePrintRequest(job.recordId)
          : await this.sessions.run(identity.uid, (adapter) =>
              adapter.email === job.uprintEmail && adapter.deletePrintRequest(job.recordId)
            );
      } catch (err) {
        events.fail(EventType.UPRINT_PROTOCOL_FAILURE, err, {
          jobId,
          uprintRecordId: job.recordId,
        });
        deleted = false;
      }
      if (!deleted) {
        throw new ProviderError(
          'Could not cancel that code at UprintBD. It will expire on its own.',
          502,
          { code: 'UPRINT_CANCEL_FAILED' }
        );
      }
    }

    const at = Date.now();
    if (isLegacyJob(job)) {
      await ctx.walletService.release(identity.uid, { ...job, id: jobId }, JobStatus.CANCELLED, 'Cancelled by user.');
    }
    await Promise.all([
      this.rtdb.patch(`jobs/${identity.uid}/${jobId}`, {
        status: JobStatus.CANCELLED,
        reason: 'Cancelled by user.',
        releasedAt: at,
      }),
      this.rtdb.remove(`openJobs/${jobId}`).catch(() => {}),
    ]);

    this.audit.scheduleTask(
      ctx,
      this.audit.updatePrintJobStatus(ctx, jobId, {
        status: JobStatus.CANCELLED,
        releasedAt: at,
        failureReason: 'Cancelled by user',
      })
    );

    events.emit(EventType.PRINT_CANCELLED, {
      jobId,
      uprintRecordId: job.recordId || null,
      pages: job.pages,
      copies: job.copies,
      color: job.color,
      expectedCost: job.expectedCost != null ? job.expectedCost : job.price,
      status: JobStatus.CANCELLED,
      uprintEmail: job.uprintEmail || null,
    });

    return { ok: true, jobId, status: JobStatus.CANCELLED };
  }
}

module.exports = {
  PrintService,
  base64ToUint8Array,
  isPdf,
  sanitizeStr,
  classifyProviderFailure,
  MAX_PDF_BYTES,
  FUNDING_MODEL,
};
