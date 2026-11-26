/**
 * lib/api/handlers/admin.js — Administrative API route handlers.
 * -----------------------------------------------------------------------------
 * Gated by verified email match (INVARIANT INV-14).
 * Provides overview metrics, student top-up, adjustments, forced actions,
 * pricing configuration, and audit access.
 */

'use strict';

const { json } = require('../response.js');
const { reconcile, closeJob, isLegacyJob } = require('../../services/reconcile-service.js');
const { LedgerError, ValidationError } = require('../../domain/errors.js');
const { DEFAULT_LIMITS, DEFAULT_PRICING } = require('../../domain/pricing.js');
const { normalizeWallet } = require('../../ledger.js');
const { safeErrorMessage } = require('../../services/audit-redact.js');
const { EventType, emit } = require('../../services/audit-events.js');
const { JobStatus } = require('../../domain/print-job.js');
const analytics = require('../../services/admin-analytics-service.js');

function str(v, max = 120) {
  return String(v == null ? '' : v).slice(0, max);
}

async function requireAdmin(request, ctx) {
  return ctx.authService.verifyAdminRequest(request);
}

/**
 * GET /api/admin/overview — the top-of-console summary.
 *
 * Reshaped for v2.1.0. The v2.0.0 version led with `accountBalance` (how much
 * money was left in the operator's UprintBD account) and `unmatchedPrints` (how
 * much of it had leaked), because that was the number that decided whether the
 * service could keep running. Neither is a live signal any more: students pay
 * from their own balances, so the operator's balance funds nothing and an
 * unmatched print on a student's account is just that student printing something
 * else (§25 — do not present user expenditure as a LabDDB cost).
 *
 * What replaces them is adoption: how many students have connected an account,
 * out of how many exist. `legacy` keeps the old counters visible so v2.0.0 data
 * does not silently vanish from the console, clearly named as history.
 */
async function handleAdminOverview(request, ctx) {
  await requireAdmin(request, ctx);
  const [users, wallets, openJobs, state, limits, connected] = await Promise.all([
    ctx.rtdb.get('users'),
    ctx.rtdb.get('wallets'),
    ctx.rtdb.get('openJobs'),
    ctx.rtdb.get('admin/uprint'),
    ctx.walletService.loadLimits(),
    ctx.uprintAccountService.countConnected().catch(() => 0),
  ]);

  const walletList = Object.values(wallets || {}).map(normalizeWallet);
  const open = Object.values(openJobs || {});
  const userCount = Object.keys(users || {}).length;
  const lastRun = (state && state.lastRun) || null;

  return json({
    ok: true,
    fundingModel: 'USER_OWNED_UPRINT',
    uprint: {
      connectedAccounts: connected,
      totalUsers: userCount,
      // Reconciler health, in the shape the v2.1.0 pass actually writes.
      lastReconcileAt: (state && state.lastReconcileAt) ?? null,
      lastRun,
      lastError: (state && state.lastError) || null,
      usersReached: lastRun ? lastRun.usersReached ?? null : null,
      reconcileErrors: lastRun && Array.isArray(lastRun.errors) ? lastRun.errors.length : 0,
    },
    totals: {
      users: userCount,
      connectedAccounts: connected,
      openJobs: open.length,
    },
    // v2.0.0 wallet figures. Kept so the historical statement still has a
    // heading, but they are no longer part of the print path (§9): no new job
    // holds, settles or releases any of this.
    legacy: {
      fundingModel: 'LEGACY_INSTITUTIONAL',
      floatHeld: walletList.reduce((s, w) => s + w.balance, 0),
      reserved: walletList.reduce((s, w) => s + w.reserved, 0),
      unmatchedPrints: Object.keys((state && state.unmatched) || {}).length,
      institutionalAccountConfigured: !!(ctx.env.UPRINT_EMAIL && ctx.env.UPRINT_PASSWORD),
    },
    pricing: { ...DEFAULT_PRICING, maxCopies: limits.maxCopies },
    limits,
  });
}

async function handleAdminUsers(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();

  const [users, wallets, roles] = await Promise.all([
    ctx.rtdb.get('users'),
    ctx.rtdb.get('wallets'),
    ctx.rtdb.get('roles'),
  ]);

  let list = Object.entries(users || {}).map(([uid, u]) => {
    const w = normalizeWallet((wallets || {})[uid]);
    return {
      uid,
      email: u.email || '',
      displayName: u.displayName || '',
      photoURL: u.photoURL || '',
      disabled: !!u.disabled,
      createdAt: u.createdAt || 0,
      lastSeenAt: u.lastSeenAt || 0,
      balance: w.balance,
      reserved: w.reserved,
      available: w.balance - w.reserved,
      coverAdmin: !!((roles || {})[uid] && (roles || {})[uid].coverAdmin),
    };
  });

  if (q) {
    list = list.filter(
      (u) =>
        u.email.toLowerCase().includes(q) ||
        u.displayName.toLowerCase().includes(q) ||
        u.uid === q
    );
  }
  list.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  return json({ ok: true, users: list.slice(0, 200), count: list.length });
}

async function handleAdminTopUp(request, ctx) {
  const admin = await requireAdmin(request, ctx);
  const body = await request.json().catch(() => ({}));
  const uid = str(body.uid, 64);
  if (!uid) throw new ValidationError('User ID is required for top-up.', 400);

  const target = await ctx.rtdb.get(`users/${uid}`);
  if (!target) throw new ValidationError('User not found.', 404);

  const limits = await ctx.walletService.loadLimits();
  const amount = Math.round(Number(body.amount));
  if (!(amount >= limits.minTopUp && amount <= limits.maxTopUp)) {
    throw new ValidationError(
      `Top-up amount must be between ৳${limits.minTopUp} and ৳${limits.maxTopUp}.`,
      400
    );
  }

  const res = await ctx.walletService.topUp(uid, amount, {
    note: str(body.note, 160),
    method: str(body.method, 30) || 'bKash',
    byUid: admin.uid,
  });

  const clientInfo = ctx.auditLogger.getClientInfo(request);
  ctx.auditLogger.scheduleTask(
    ctx,
    ctx.auditLogger.logAudit(ctx, {
      action: 'topup',
      actorUid: admin.uid,
      actorEmail: admin.email,
      targetUid: uid,
      details: { amount, method: body.method || 'bKash', note: body.note, ledgerId: res.entry.id },
      ...clientInfo,
    })
  );

  ctx.auditLogger.scheduleTask(
    ctx,
    ctx.auditLogger.logLedgerTx(ctx, {
      id: res.entry.id,
      uid,
      type: 'topup',
      amount,
      balanceAfter: res.wallet.balance,
      note: str(body.note, 160),
      byUid: admin.uid,
      method: str(body.method, 30) || 'bKash',
      timestamp: Date.now(),
    })
  );

  return json({
    ok: true,
    uid,
    wallet: { ...res.wallet, available: res.available },
    ledgerId: res.entry.id,
  });
}

async function handleAdminAdjust(request, ctx) {
  const admin = await requireAdmin(request, ctx);
  const body = await request.json().catch(() => ({}));
  const uid = str(body.uid, 64);
  if (!uid) throw new ValidationError('User ID is required for adjustment.', 400);
  if (!(await ctx.rtdb.get(`users/${uid}`))) throw new ValidationError('User not found.', 404);

  const res = await ctx.walletService.adjust(uid, Number(body.delta), {
    note: str(body.note, 160),
    byUid: admin.uid,
    type: body.type === 'refund' ? 'refund' : 'adjustment',
  });

  const clientInfo = ctx.auditLogger.getClientInfo(request);
  ctx.auditLogger.scheduleTask(
    ctx,
    ctx.auditLogger.logAudit(ctx, {
      action: body.type === 'refund' ? 'refund' : 'adjustment',
      actorUid: admin.uid,
      actorEmail: admin.email,
      targetUid: uid,
      details: { delta: Number(body.delta), note: body.note, ledgerId: res.entry.id },
      ...clientInfo,
    })
  );

  ctx.auditLogger.scheduleTask(
    ctx,
    ctx.auditLogger.logLedgerTx(ctx, {
      id: res.entry.id,
      uid,
      type: body.type === 'refund' ? 'refund' : 'adjustment',
      amount: Number(body.delta),
      balanceAfter: res.wallet.balance,
      note: str(body.note, 160),
      byUid: admin.uid,
      timestamp: Date.now(),
    })
  );

  return json({
    ok: true,
    uid,
    wallet: { ...res.wallet, available: res.available },
    ledgerId: res.entry.id,
  });
}

async function handleAdminUserFlags(request, ctx) {
  const admin = await requireAdmin(request, ctx);
  const body = await request.json().catch(() => ({}));
  const uid = str(body.uid, 64);
  if (!uid) throw new ValidationError('User ID is required.', 400);
  const target = await ctx.rtdb.get(`users/${uid}`);
  if (!target) throw new ValidationError('User not found.', 404);

  const changes = {};
  if (typeof body.disabled === 'boolean') {
    await ctx.rtdb.patch(`users/${uid}`, {
      disabled: body.disabled,
      disabledBy: body.disabled ? admin.uid : null,
      disabledAt: body.disabled ? Date.now() : null,
    });
    changes.disabled = body.disabled;
  }
  if (typeof body.coverAdmin === 'boolean') {
    if (body.coverAdmin) {
      await ctx.rtdb.put(`roles/${uid}`, {
        coverAdmin: true,
        grantedBy: admin.uid,
        grantedAt: Date.now(),
      });
    } else {
      await ctx.rtdb.remove(`roles/${uid}`);
    }
    changes.coverAdmin = body.coverAdmin;
  }
  if (!Object.keys(changes).length) throw new ValidationError('No flags specified to change.', 400);

  const clientInfo = ctx.auditLogger.getClientInfo(request);
  ctx.auditLogger.scheduleTask(
    ctx,
    ctx.auditLogger.logAudit(ctx, {
      action: 'user_flags',
      actorUid: admin.uid,
      actorEmail: admin.email,
      targetUid: uid,
      details: changes,
      ...clientInfo,
    })
  );

  return json({ ok: true, uid, changes });
}

async function handleAdminJobs(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  const scope = url.searchParams.get('scope') || 'open';

  const emails = async () => {
    const users = (await ctx.rtdb.get('users')) || {};
    const out = {};
    for (const [uid, u] of Object.entries(users)) out[uid] = (u && u.email) || '';
    return out;
  };

  if (scope === 'open') {
    const [open, all, byUid] = await Promise.all([
      ctx.rtdb.get('openJobs'),
      ctx.rtdb.get('jobs'),
      emails(),
    ]);
    const jobs = Object.entries(open || {}).map(([id, j]) => {
      const full = (((all || {})[j.uid] || {})[id]) || {};
      return { ...full, ...j, id, status: full.status || 'reserving', email: byUid[j.uid] || '' };
    });
    jobs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return json({ ok: true, scope, jobs, count: jobs.length });
  }

  const [all, byUid] = await Promise.all([ctx.rtdb.get('jobs'), emails()]);
  const jobs = [];
  for (const [uid, byId] of Object.entries(all || {})) {
    for (const [id, j] of Object.entries(byId || {})) {
      jobs.push({ id, uid, email: byUid[uid] || '', ...j });
    }
  }
  jobs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return json({ ok: true, scope: 'all', jobs: jobs.slice(0, 200), count: jobs.length });
}

/**
 * POST /api/admin/jobs/action — force a stuck job to a terminal state.
 *
 * v2.1.0 changed what this button means. It used to move money: `settle` charged
 * the student's LabDDB wallet, `expire` refunded it. There is no LabDDB money in
 * the print path any more (§9), so both actions now only correct the *status* of
 * a job whose real outcome the reconciler could not determine. Whatever UprintBD
 * charged the student, it charged them; nothing here can or should reverse that.
 *
 * `expire`/`cancel` still deletes the queued request at UprintBD first, and it
 * does so through *that student's own session* — the institutional account has
 * no authority over a student's print queue, and reaching for it here would be
 * exactly the shared-account pattern §10 forbids.
 */
async function handleAdminJobAction(request, ctx) {
  const admin = await requireAdmin(request, ctx);
  const body = await request.json().catch(() => ({}));
  const jobId = str(body.jobId, 60);
  const uid = str(body.uid, 64);
  const action = str(body.action, 20);
  if (!jobId || !uid) throw new ValidationError('Job ID and UID are required.', 400);

  const job = await ctx.rtdb.get(`jobs/${uid}/${jobId}`);
  if (!job) throw new ValidationError('Job not found.', 404);
  const full = { ...job, id: jobId, uid };
  if (job.status !== JobStatus.RESERVED) throw new ValidationError('Only a queued job can be changed.', 409);
  const clientInfo = ctx.auditLogger.getClientInfo(request);

  if (action === 'settle') {
    if (isLegacyJob(job)) await ctx.walletService.settle(uid, full, { actualCost: job.actualCost });
    await closeJob(ctx, full, JobStatus.PRINTED, null, {
      actualCost: job.actualCost ?? null,
      deviceId: job.deviceId || '',
    });

    emit(ctx, {
      eventType: EventType.PRINT_COMPLETED,
      labddbUid: uid,
      labddbEmail: job.email || job.labddbEmail || null,
      uprintEmail: job.uprintEmail || null,
      jobId,
      uprintRecordId: job.recordId || null,
      pages: job.pages,
      copies: job.copies,
      color: job.color,
      expectedCost: job.expectedCost != null ? job.expectedCost : job.price,
      status: JobStatus.PRINTED,
      metadata: { forcedBy: admin.email, fundedBy: isLegacyJob(job) ? 'LEGACY_INSTITUTIONAL' : 'USER_UPRINT' },
    });

    ctx.auditLogger.scheduleTask(
      ctx,
      ctx.auditLogger.logAudit(ctx, {
        action: 'force_settle',
        actorUid: admin.uid,
        actorEmail: admin.email,
        targetUid: uid,
        details: { jobId, expectedCost: job.expectedCost ?? job.price ?? null },
        ...clientInfo,
      })
    );

    return json({ ok: true, action, jobId, status: JobStatus.PRINTED });
  }

  if (action === 'expire' || action === 'cancel') {
    let deleted = null;
    if (job.recordId) {
      // Best effort: a student who has since disconnected leaves nothing to
      // authenticate with, and the local status is still worth correcting.
      deleted = isLegacyJob(job)
        ? await ctx.legacyInstitutionalSession.deletePrintRequest(job.recordId)
        : await ctx.uprintSessionPool.run(uid, (adapter) =>
            adapter.email === job.uprintEmail && adapter.deletePrintRequest(job.recordId)
          );
      if (!deleted) throw new ValidationError('The queued job could not be cancelled at UPrint.', 409);
    }

    if (isLegacyJob(job)) await ctx.walletService.release(uid, full, JobStatus.EXPIRED, 'Cancelled by admin.');
    await closeJob(ctx, full, JobStatus.EXPIRED, `Forced by admin ${admin.email}.`);

    emit(ctx, {
      eventType: EventType.PRINT_CANCELLED,
      labddbUid: uid,
      labddbEmail: job.email || job.labddbEmail || null,
      uprintEmail: job.uprintEmail || null,
      jobId,
      uprintRecordId: job.recordId || null,
      pages: job.pages,
      copies: job.copies,
      color: job.color,
      expectedCost: job.expectedCost != null ? job.expectedCost : job.price,
      status: JobStatus.EXPIRED,
      metadata: { forcedBy: admin.email, providerRecordDeleted: deleted },
    });

    ctx.auditLogger.scheduleTask(
      ctx,
      ctx.auditLogger.logAudit(ctx, {
        action: 'force_expire',
        actorUid: admin.uid,
        actorEmail: admin.email,
        targetUid: uid,
        details: { jobId, providerRecordDeleted: deleted },
        ...clientInfo,
      })
    );

    return json({ ok: true, action, jobId, status: JobStatus.EXPIRED, providerRecordDeleted: deleted });
  }

  throw new ValidationError(`Unknown action '${action}'.`, 400);
}

async function handleAdminLedger(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  const uid = str(url.searchParams.get('uid'), 64);

  const rows = [];
  if (uid) {
    const byId = (await ctx.rtdb.get(`ledger/${uid}`)) || {};
    for (const [id, e] of Object.entries(byId)) rows.push({ id, uid, ...e });
  } else {
    const all = (await ctx.rtdb.get('ledger')) || {};
    for (const [u, byId] of Object.entries(all)) {
      for (const [id, e] of Object.entries(byId || {})) rows.push({ id, uid: u, ...e });
    }
  }
  rows.sort((a, b) => (b.createdAt || b.at || 0) - (a.createdAt || a.at || 0));

  const totals = rows.reduce(
    (t, r) => {
      if (r.type === 'topup') t.topups += r.amount;
      else if (r.type === 'charge') t.revenue += Math.abs(r.amount);
      else t.adjustments += r.amount;
      return t;
    },
    { topups: 0, revenue: 0, adjustments: 0 }
  );

  return json({ ok: true, entries: rows.slice(0, 500), count: rows.length, totals });
}

async function handleAdminPricing(request, ctx) {
  const admin = await requireAdmin(request, ctx);
  const body = await request.json().catch(() => ({}));
  const limitPatch = {};
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (body[key] != null) {
      const n = Math.round(Number(body[key]));
      if (!Number.isFinite(n) || n < 0) throw new ValidationError(`${key} must be >= 0.`, 400);
      limitPatch[key] = n;
    }
  }
  if (Object.keys(limitPatch).length) await ctx.rtdb.patch('config/limits', limitPatch);

  const clientInfo = ctx.auditLogger.getClientInfo(request);
  ctx.auditLogger.scheduleTask(
    ctx,
    ctx.auditLogger.logAudit(ctx, {
      action: 'pricing_change',
      actorUid: admin.uid,
      actorEmail: admin.email,
      details: { limits: limitPatch },
      ...clientInfo,
    })
  );

  return json({
    ok: true,
    pricing: DEFAULT_PRICING,
    limits: await ctx.walletService.loadLimits(),
  });
}

async function handleAdminReconcile(request, ctx) {
  await requireAdmin(request, ctx);
  // The whole context goes through now, not a hand-picked `{rtdb, session}`.
  // v2.1.0's reconciler walks each student's own session (§14), so it needs
  // `uprintSessionPool` and `uprintAccountService`; the old shape would have
  // silently given it nothing to work with.
  const summary = await reconcile(ctx, { reason: 'admin', force: true });
  return json({ ok: true, summary });
}

/**
 * GET/POST /api/admin/unmatched — a viewer for v2.0.0 leak reports.
 *
 * LEGACY. Nothing writes to `admin/uprint/unmatched` any more. On the
 * institutional account an unmatched completed print meant the operator's money
 * had been spent without a LabDDB hold behind it, so the reconciler recorded
 * every one of them for investigation. In v2.1.0 the history being read belongs
 * to the student, and a completed row LabDDB does not recognise means only that
 * they printed something of their own — not an anomaly, and not the operator's
 * business to file. The detector is gone from reconcile-service.js.
 *
 * This endpoint survives so the rows already in the database can be read and
 * cleared rather than orphaned. It returns `legacy: true` so the console can
 * label the panel instead of presenting stale rows as current findings.
 */
async function handleAdminUnmatched(request, ctx) {
  const admin = await requireAdmin(request, ctx);
  if (request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const key = str(body.key, 200);
    if (!key) throw new ValidationError('Which unmatched record?', 400);
    await ctx.rtdb.remove(`admin/uprint/unmatched/${key}`);

    const clientInfo = ctx.auditLogger.getClientInfo(request);
    ctx.auditLogger.scheduleTask(
      ctx,
      ctx.auditLogger.logAudit(ctx, {
        action: 'unmatched_clear',
        actorUid: admin.uid,
        actorEmail: admin.email,
        details: { key },
        ...clientInfo,
      })
    );

    return json({ ok: true, cleared: key, legacy: true });
  }
  const rows = (await ctx.rtdb.get('admin/uprint/unmatched')) || {};
  return json({
    ok: true,
    legacy: true,
    fundingModel: 'LEGACY_INSTITUTIONAL',
    note: 'Historical v2.0.0 institutional-account leak reports. No longer generated.',
    rows: Object.entries(rows).map(([key, r]) => ({ key, ...r })),
  });
}

async function handleAdminAuditLogs(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  const result = await ctx.auditLogger.getAuditLogs(ctx, {
    limit: url.searchParams.get('limit'),
    offset: url.searchParams.get('offset'),
    action: url.searchParams.get('action'),
    search: url.searchParams.get('search'),
  });
  return json(result);
}

async function handleAdminAnalyticsSummary(request, ctx) {
  await requireAdmin(request, ctx);
  const result = await ctx.auditLogger.getAnalyticsSummary(ctx);
  return json(result);
}

async function handleAdminUserHistory(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  const uid = str(url.searchParams.get('uid'), 64);
  if (!uid) throw new ValidationError('User ID is required.', 400);
  const result = await ctx.auditLogger.getUserActivityHistory(ctx, uid, url.searchParams.get('limit'));
  return json(result);
}

/**
 * GET /api/admin/uprint — the operator's *own* UprintBD account.
 *
 * This is the one endpoint that still touches the institutional account, and
 * §10 requires it to be explicit about that: it reports on LEGACY_INSTITUTIONAL
 * only, and says so in the payload. Students' accounts are never read here —
 * their balances belong to them, and the admin panel shows those through the
 * audit trail rather than by logging into their accounts.
 *
 * In v2.1.0 the institutional account is optional, so "not configured" is a
 * normal answer rather than an error.
 */
async function handleAdminUprint(request, ctx) {
  await requireAdmin(request, ctx);
  const out = { ok: true, fundingModel: 'LEGACY_INSTITUTIONAL', configured: true };

  if (!ctx.env.UPRINT_EMAIL || !ctx.env.UPRINT_PASSWORD) {
    return json({
      ...out,
      configured: false,
      balance: null,
      history: [],
      note: 'No institutional UprintBD account is configured. Students print with their own accounts.',
    });
  }

  try {
    out.balance = await ctx.enqueue(() => ctx.legacyInstitutionalSession.getAccountBalance());
  } catch (err) {
    out.balance = null;
    out.balanceError = safeErrorMessage(err);
  }
  try {
    const sevenDaysAgo = Date.now() - 7 * 24 * 3600 * 1000;
    out.history = await ctx.enqueue(() =>
      ctx.legacyInstitutionalSession.getPrintHistory({ sinceMs: sevenDaysAgo })
    );
  } catch (err) {
    out.history = [];
    out.historyError = safeErrorMessage(err);
  }
  return json(out);
}

// =============================================================================
// v2.1.0 usage tracking (§21–§25)
// =============================================================================
// Every handler below is a thin pass-through to admin-analytics-service.js,
// which answers only from `uprint_events`, `print_jobs_archive` and
// `user_history`. There is no computation here, and deliberately no default
// data: if D1 is not bound the service returns `d1Available: false` and the
// console shows that instead of a row of zeros (§35).

/** Shared parsing of the §21 time filter, so every panel agrees on "today". */
function rangeOpts(url) {
  return {
    range: url.searchParams.get('range') || undefined,
    from: url.searchParams.get('from') || undefined,
    to: url.searchParams.get('to') || undefined,
  };
}

async function handleAdminMetrics(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  return json(await analytics.getUsageMetrics(ctx, rangeOpts(url)));
}

async function handleAdminDashboard(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  return json(await analytics.getDashboard(ctx, rangeOpts(url)));
}

async function handleAdminCostAnalytics(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  return json(await analytics.getCostAnalytics(ctx, rangeOpts(url)));
}

async function handleAdminPrintLog(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  const p = url.searchParams;
  return json(
    await analytics.getPrintLog(ctx, {
      ...rangeOpts(url),
      uid: p.get('uid'),
      labddbEmail: p.get('labddbEmail'),
      uprintEmail: p.get('uprintEmail'),
      jobId: p.get('jobId'),
      requestId: p.get('requestId'),
      recordId: p.get('recordId'),
      status: p.get('status'),
      color: p.get('color'),
      tool: p.get('tool'),
      fundingModel: p.get('fundingModel'),
      search: p.get('search') || p.get('q'),
      limit: p.get('limit'),
      offset: p.get('offset'),
    })
  );
}

async function handleAdminUserProfile(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  const uid = str(url.searchParams.get('uid'), 64);
  if (!uid) throw new ValidationError('User ID is required.', 400);
  return json(await analytics.getUserProfile(ctx, uid, { limit: url.searchParams.get('limit') }));
}

/**
 * GET /api/admin/events — the replay view.
 *
 * `?requestId=req_...` returns one print request's whole lifecycle in order,
 * which is what §18 means by being able to reconstruct what happened.
 */
async function handleAdminEvents(request, ctx) {
  await requireAdmin(request, ctx);
  const url = new URL(request.url);
  const p = url.searchParams;
  return json(
    await analytics.getEvents(ctx, {
      range: p.get('range') || undefined,
      from: p.get('from') || undefined,
      to: p.get('to') || undefined,
      requestId: p.get('requestId'),
      uid: p.get('uid'),
      jobId: p.get('jobId'),
      recordId: p.get('recordId'),
      eventType: p.get('eventType'),
      category: p.get('category'),
      limit: p.get('limit'),
    })
  );
}

module.exports = {
  handleAdminOverview,
  handleAdminUsers,
  handleAdminTopUp,
  handleAdminAdjust,
  handleAdminUserFlags,
  handleAdminJobs,
  handleAdminJobAction,
  handleAdminLedger,
  handleAdminPricing,
  handleAdminReconcile,
  handleAdminUnmatched,
  handleAdminAuditLogs,
  handleAdminAnalyticsSummary,
  handleAdminUserHistory,
  handleAdminUprint,
  handleAdminMetrics,
  handleAdminDashboard,
  handleAdminCostAnalytics,
  handleAdminPrintLog,
  handleAdminUserProfile,
  handleAdminEvents,
};
