/**
 * lib/services/reconcile-service.js — Did it actually print?
 * -----------------------------------------------------------------------------
 * MASTER SPEC §11 step 15: "detect and record eventual print completion where
 * supported". That is now this file's entire job.
 *
 * In v2.0.0 this was a settlement engine. It read the institutional account's
 * print history, and every decision it made moved LabDDB money: a completed row
 * settled a hold, an expired code released one. §9 removes that money, so what
 * is left is a *status* reconciler — it answers "did this job print?" and writes
 * the answer to the job record and the audit trail. Nothing here debits or
 * credits anything, and nothing here imports the ledger.
 *
 * Three structural changes follow from students owning their accounts:
 *
 *   1. History is per-user. There is no single account whose history covers
 *      every job, so open jobs are grouped by LabDDB UID and each group is
 *      reconciled through that user's own session (§14, §27). A user with no
 *      connected account is never contacted — their jobs simply time out.
 *
 *   2. Expiry no longer deletes anything at UprintBD. In v2.0.0, INV-6 said
 *      "delete the record before releasing the hold", because a code that still
 *      worked after LabDDB had refunded it was a way to print on the operator's
 *      money for free. That risk is gone with the wallet. What remains is a
 *      queued job the student paid for out of their own balance — deleting it on
 *      our schedule would be destroying their property. So LabDDB marks the job
 *      `expired` locally and leaves the UprintBD record alone; if the student
 *      walks to the kiosk late and the code still works, that is between them
 *      and UprintBD. Deletion now happens only when the student asks for it, in
 *      `PrintService.cancelPrint`.
 *
 *   3. The unmatched-print leak detector (INV-17) is gone. On the institutional
 *      account, a completed row whose filename matched no LabDDB job meant money
 *      had left the operator's account without a hold behind it — a leak worth
 *      flagging and, sometimes, chasing. On a student's own account the same row
 *      means only that the student printed something through UprintBD without
 *      going through LabDDB, which they are entitled to do and which costs
 *      LabDDB nothing. Writing those filenames to `admin/uprint/unmatched` would
 *      be recording a student's unrelated private printing in an operator's
 *      anomaly queue, with no security question for it to answer. So the loop
 *      below reads the history for matches and ignores the rest. The existing
 *      rows and the admin viewer stay, labelled as v2.0.0 data.
 *
 * INV-7 survives intact, per user: if a user's history fetch fails, no decision
 * is made about any of that user's jobs in this pass.
 */

'use strict';

const auditLogger = require('./audit-service.js');
const { EventType, emit } = require('./audit-events.js');
const { JobStatus } = require('../domain/print-job.js');
const { FundingModel } = require('./uprint-account-service.js');

function isLegacyJob(job) {
  return !job.fundingModel || job.fundingModel === FundingModel.LEGACY_INSTITUTIONAL;
}

// Drain holds issued before the switch using the account that issued them.
async function reconcileLegacyJobs(ctx, jobs, graceMs, summary) {
  const session = ctx.legacyInstitutionalSession;
  const sinceMs = Math.min(...jobs.map((job) => Number(job.createdAt) || Date.now())) - 86400000;
  const history = await session.getPrintHistory({ sinceMs });
  const completed = new Map(history.filter((row) => /^completed$/i.test(row.status))
    .map((row) => [normName(row.filename), row]));
  let queued;
  for (const job of jobs) {
    const row = completed.get(normName(job.filename));
    if (row) {
      const result = await ctx.walletService.settle(job.uid, job, {
        actualCost: row.cost, deviceId: row.deviceId, historyAt: row.dateTime,
      });
      auditLogger.scheduleTask(ctx, auditLogger.logLedgerTx(ctx, {
        id: 'chg_' + job.id, uid: job.uid, type: 'charge', amount: -job.price,
        balanceAfter: result.wallet.balance, jobId: job.id, timestamp: Date.now(),
      }));
      auditLogger.scheduleTask(ctx, auditLogger.updatePrintJobStatus(ctx, job.id, {
        status: JobStatus.PRINTED, actualCost: row.cost, settledAt: Date.now(), deviceId: row.deviceId,
      }));
      summary.settled++;
      continue;
    }
    const created = Number(job.createdAt) || 0;
    const deadline = job.recordId ? (Number(job.expiresAt) || created + 3600000) + graceMs : created + NO_RECORD_TIMEOUT_MS;
    if (Date.now() <= deadline) continue;
    if (job.recordId) {
      queued = queued || await session.getQueuedRecordIds();
      if (queued.has(String(job.recordId)) && !await session.deletePrintRequest(job.recordId)) {
        summary.failedDeletes++;
        continue;
      }
    }
    const status = job.recordId ? JobStatus.EXPIRED : JobStatus.FAILED;
    await ctx.walletService.release(job.uid, job, status, 'Legacy kiosk code expired or never issued.');
    auditLogger.scheduleTask(ctx, auditLogger.updatePrintJobStatus(ctx, job.id, { status, releasedAt: Date.now() }));
    summary.released++;
  }
}

const LOCK_PATH = 'admin/uprint/lock';
const STATE_PATH = 'admin/uprint';
const LOCK_TTL_MS = 90 * 1000;
const STALE_AFTER_MS = 3 * 60 * 1000;

/** Grace period past `expiresAt` before a job is called expired. */
const DEFAULT_GRACE_MS = 300 * 1000;
/** A job that never got a record id is a failed mint after this long. */
const NO_RECORD_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * Upper bound on how many students one pass will contact. A pass is triggered
 * lazily from the print path, so it has to stay bounded: each user costs at
 * least one authenticated round-trip to UprintBD, and a Worker request has a
 * budget. Users not reached this pass are reached by the next one.
 */
const MAX_USERS_PER_PASS = 12;

async function isStale(rtdb) {
  const last = await rtdb.get(`${STATE_PATH}/lastReconcileAt`);
  return !last || Date.now() - Number(last) > STALE_AFTER_MS;
}

async function acquireLock(rtdb, owner) {
  const res = await rtdb.transaction(LOCK_PATH, (current) => {
    if (current && current.at && Date.now() - Number(current.at) < LOCK_TTL_MS) {
      return undefined; // Lock held by another pass
    }
    return { at: Date.now(), owner };
  });
  return res.committed;
}

async function releaseLock(rtdb) {
  try {
    await rtdb.remove(LOCK_PATH);
  } catch (_) {
    /* TTL will expire it */
  }
}

function normName(name) {
  return String(name || '').trim().toLowerCase();
}

/** Close a job out: status on the job record, gone from the open set. */
async function closeJob(ctx, job, status, reason, extra = {}) {
  const at = Date.now();
  const patch = { status, ...extra };
  if (status === JobStatus.PRINTED) {
    patch.printedAt = at;
    patch.settledAt = at;
  } else {
    patch.releasedAt = at;
    if (reason) patch.reason = String(reason).slice(0, 300);
  }

  await ctx.rtdb.patch(`jobs/${job.uid}/${job.id}`, patch);
  await ctx.rtdb.remove(`openJobs/${job.id}`);

  auditLogger.scheduleTask(
    ctx,
    auditLogger.updatePrintJobStatus(ctx, job.id, {
      status,
      actualCost: extra.actualCost != null ? extra.actualCost : undefined,
      deviceId: extra.deviceId != null ? extra.deviceId : undefined,
      settledAt: status === JobStatus.PRINTED ? at : undefined,
      releasedAt: status === JobStatus.PRINTED ? undefined : at,
      failureReason: status === JobStatus.PRINTED ? undefined : reason || undefined,
    })
  );
}

/** The §19 event row for one job, so the timeline reads consistently. */
function jobEventFields(job) {
  return {
    labddbUid: job.uid,
    labddbEmail: job.email || job.labddbEmail || null,
    labddbDisplayName: job.labddbDisplayName || null,
    uprintEmail: job.uprintEmail || null,
    jobId: job.id,
    uprintRecordId: job.recordId || null,
    pages: job.pages,
    copies: job.copies,
    color: job.color,
    expectedCost: job.expectedCost != null ? job.expectedCost : job.price,
    requestId: job.requestId || null,
  };
}

/**
 * Reconcile one student's open jobs against their own UprintBD print history.
 *
 * @returns {Promise<{settled: number, expired: number, failed: number, error: string|null}>}
 */
async function reconcileUser(ctx, uid, jobs, graceMs) {
  const out = { settled: 0, expired: 0, failed: 0, error: null };
  const now = Date.now();

  // Jobs that never produced a record id need no history at all: UprintBD was
  // never told about them, so they cannot have printed.
  const pending = [];
  for (const job of jobs) {
    if (!job.recordId) {
      if (now - (Number(job.createdAt) || 0) > NO_RECORD_TIMEOUT_MS) {
        await closeJob(ctx, job, JobStatus.FAILED, 'No OTP was issued.');
        emit(ctx, {
          ...jobEventFields(job),
          eventType: EventType.PRINT_FAILED,
          status: JobStatus.FAILED,
          metadata: { reason: 'No OTP was issued' },
        });
        out.failed++;
      }
      continue;
    }
    pending.push(job);
  }
  if (!pending.length) return out;

  // A student who disconnected mid-flight cannot be asked. Their jobs are not
  // guessed about — they time out locally and nothing is claimed about whether
  // they printed.
  const connection = await ctx.uprintAccountService.get(uid);
  const connected = connection.connected;
  if (!connected) {
    for (const job of pending) {
      const expiresAt = Number(job.expiresAt) || Number(job.createdAt) + 3600 * 1000;
      if (now > expiresAt + graceMs) {
        await closeJob(ctx, job, JobStatus.EXPIRED, 'Kiosk code expired.');
        emit(ctx, {
          ...jobEventFields(job),
          eventType: EventType.PRINT_EXPIRED,
          status: JobStatus.EXPIRED,
          metadata: { reason: 'expired without a connected UprintBD account' },
        });
        out.expired++;
      }
    }
    return out;
  }

  let oldestMs = now;
  for (const job of pending) {
    const at = Number(job.createdAt) || 0;
    if (at > 0 && at < oldestMs) oldestMs = at;
  }

  // INV-7: no history, no decisions. Anything short of a successful fetch leaves
  // every one of this user's jobs exactly as it was.
  let historyRows;
  try {
    historyRows = await ctx.uprintSessionPool.run(uid, (adapter) => {
      if (adapter.email !== connection.email) throw new Error('UPrint connection changed.');
      return adapter.getPrintHistory({ sinceMs: oldestMs - 24 * 3600 * 1000 });
    });
  } catch (err) {
    out.error = (err && err.message) || 'history fetch failed';
    return out;
  }

  // INV-9: print-history rows carry no record id, only a filename. The unique
  // filename minted at submission is the sole join key between a job LabDDB sent
  // and a job UprintBD actually printed.
  const completed = new Map();
  for (const row of historyRows || []) {
    if (!row || !/^completed$/i.test(row.status)) continue;
    const key = normName(row.filename);
    if (key && !completed.has(key)) completed.set(key, row);
  }

  for (const job of pending) {
    try {
      const row = job.uprintEmail === connection.email && completed.get(normName(job.filename));

      if (row) {
        await closeJob(ctx, job, JobStatus.PRINTED, null, {
          actualCost: row.cost != null ? row.cost : null,
          deviceId: row.deviceId || null,
        });
        emit(ctx, {
          ...jobEventFields(job),
          eventType: EventType.PRINT_DETECTED,
          status: JobStatus.PRINTED,
          metadata: { deviceId: row.deviceId || null, at: row.dateTime || null },
        });
        emit(ctx, {
          ...jobEventFields(job),
          eventType: EventType.PRINT_COMPLETED,
          status: JobStatus.PRINTED,
          // `actualCost` is what UprintBD charged the student's own balance. It
          // is recorded as user-funded expenditure, never as LabDDB revenue or
          // LabDDB cost (§25).
          metadata: { actualCost: row.cost != null ? row.cost : null, fundedBy: 'USER_UPRINT' },
        });
        out.settled++;
        continue;
      }

      const expiresAt = Number(job.expiresAt) || Number(job.createdAt) + 3600 * 1000;
      if (now <= expiresAt + graceMs) continue; // still usable at the kiosk

      await closeJob(ctx, job, JobStatus.EXPIRED, 'Kiosk code expired unused.');
      emit(ctx, {
        ...jobEventFields(job),
        eventType: EventType.PRINT_EXPIRED,
        status: JobStatus.EXPIRED,
        metadata: { reason: 'no completed row in UprintBD print history' },
      });
      out.expired++;
    } catch (err) {
      out.error = `job ${job.id}: ${(err && err.message) || 'unknown'}`;
    }
  }

  return out;
}

/**
 * Run a full reconciliation pass across every student with open jobs.
 *
 * @param {object} ctx Request context ({ rtdb, uprintSessionPool, uprintAccountService, env }).
 * @param {object} [opts] { force, reason }
 */
async function reconcile(ctx, opts = {}) {
  const { rtdb } = ctx;
  const startedAt = Date.now();
  const summary = {
    startedAt,
    ranAt: startedAt,
    reason: opts.reason || 'cron',
    openJobs: 0,
    users: 0,
    usersReached: 0,
    settled: 0,
    released: 0,
    failedDeletes: 0,
    expired: 0,
    failed: 0,
    skipped: false,
    errors: [],
  };

  const owner = opts.reason || 'cron';
  if (!opts.force && !(await acquireLock(rtdb, owner))) {
    summary.skipped = true;
    summary.note = 'Another reconcile pass is already running.';
    return summary;
  }

  try {
    const openJobs = (await rtdb.get('openJobs')) || {};
    const jobList = Object.entries(openJobs)
      .filter(([, j]) => j && typeof j === 'object' && j.uid)
      .map(([id, j]) => ({ ...j, id }));

    summary.openJobs = jobList.length;

    if (!jobList.length) {
      await writeState(rtdb, { lastRun: summary });
      return summary;
    }

    let graceMs = DEFAULT_GRACE_MS;
    try {
      const limits = await rtdb.get('config/limits');
      if (limits && limits.holdGraceSeconds) graceMs = Number(limits.holdGraceSeconds) * 1000;
    } catch (_) {
      /* default grace */
    }

    /** @type {Map<string, object[]>} */
    const byUser = new Map();
    const legacy = [];
    for (const job of jobList) {
      if (isLegacyJob(job)) {
        legacy.push(job);
        continue;
      }
      if (!byUser.has(job.uid)) byUser.set(job.uid, []);
      byUser.get(job.uid).push(job);
    }
    if (legacy.length) {
      try {
        await reconcileLegacyJobs(ctx, legacy, graceMs, summary);
      } catch (err) {
        summary.errors.push('Legacy print history: ' + err.message);
      }
    }
    summary.users = byUser.size;

    // Oldest jobs first, so a backlog drains in order instead of starving.
    const uids = [...byUser.keys()]
      .sort((a, b) => {
        const oldest = (list) => Math.min(...list.map((j) => Number(j.createdAt) || 0));
        return oldest(byUser.get(a)) - oldest(byUser.get(b));
      })
      .slice(0, MAX_USERS_PER_PASS);

    for (const uid of uids) {
      const res = await reconcileUser(ctx, uid, byUser.get(uid), graceMs);
      summary.usersReached++;
      summary.settled += res.settled;
      summary.expired += res.expired;
      summary.failed += res.failed;
      // Errors are recorded against the UID, never the email: the pass summary
      // is stored in RTDB and surfaced in the admin panel, and there is no
      // reason for it to carry more identity than a lookup key.
      if (res.error) summary.errors.push(`${uid}: ${res.error}`);
    }

    if (byUser.size > uids.length) {
      summary.note = `${byUser.size - uids.length} more user(s) deferred to the next pass.`;
    }

    await writeState(rtdb, { lastRun: summary });
  } finally {
    await releaseLock(rtdb);
  }

  return summary;
}

async function writeState(rtdb, { lastRun, lastError = null }) {
  const patch = {
    lastReconcileAt: Date.now(),
    lastRun,
  };
  if (lastError !== undefined) patch.lastError = lastError;
  try {
    await rtdb.patch(STATE_PATH, patch);
  } catch (_) {}
}

/**
 * Opportunistic pass, triggered from the print path when the last one is stale.
 *
 * Deliberately does not require a configured institutional account: v2.1.0 can
 * run with none at all, and reconciliation must keep working in that
 * configuration.
 */
async function reconcileIfStale(ctx) {
  if (!ctx || !ctx.rtdb) return null;
  try {
    if (await isStale(ctx.rtdb)) {
      return await reconcile(ctx, { reason: 'lazy' });
    }
  } catch (err) {
    console.warn('[reconcile-service] lazy reconcile warning:', err.message);
  }
  return null;
}

module.exports = {
  isLegacyJob,
  reconcile,
  reconcileUser,
  reconcileIfStale,
  isStale,
  acquireLock,
  releaseLock,
  normName,
  closeJob,
  MAX_USERS_PER_PASS,
  NO_RECORD_TIMEOUT_MS,
};
