/**
 * lib/services/admin-analytics-service.js — what actually happened, from the record.
 * -----------------------------------------------------------------------------
 * MASTER SPEC §21–§25. Every number this file returns is the result of a query
 * against a table something actually wrote: `uprint_events` (one row per
 * lifecycle event, written by `audit-events.emit`), `print_jobs_archive` (one
 * row per job, written by `audit-service.logPrintJob`), and `user_history`.
 *
 * That is deliberate and it is the whole point of the file. §35 forbids making
 * "the admin dashboard UI look complete while the backend lacks real event
 * tracking", so there is no estimation, no derived-from-nothing counter and no
 * placeholder here. Where the data cannot answer a question — no D1 binding in
 * local dev, a metric whose events predate the migration — the answer is `null`
 * and `d1Available: false`, and the console is expected to say so rather than
 * draw a zero.
 *
 * Two spec rules shape the shapes below:
 *
 *   §25 — LabDDB service usage and user-funded UprintBD expenditure are
 *         different facts and are never added together. `userFundedSpend` is
 *         money that left students' own UprintBD balances; it is not LabDDB
 *         revenue and not a LabDDB cost. `labddbSubsidy` is the one that would
 *         be a LabDDB cost, and in the v2.1.0 funding model it is structurally
 *         zero — it can only be non-zero for LEGACY_INSTITUTIONAL rows.
 *
 *   §26 — an admin may see which UprintBD account was associated with a print,
 *         and may not see anything that could authenticate as it. Summary and
 *         list views therefore carry `uprintEmailMasked`; the canonical address
 *         is returned only by `getUserProfile`, the one view whose subject *is*
 *         a single named student and where the association is the question being
 *         asked.
 */

'use strict';

const { maskEmail } = require('./audit-redact.js');
const { EventType, FAILURE_EVENTS, SECURITY_EVENTS } = require('./audit-events.js');

/** Bangladesh has a fixed +06:00 offset and no DST, so "today" is arithmetic. */
const DHAKA_OFFSET_MS = 6 * 3600 * 1000;
const DAY_MS = 86400000;

function dhakaDayStart(ms) {
  return Math.floor((ms + DHAKA_OFFSET_MS) / DAY_MS) * DAY_MS - DHAKA_OFFSET_MS;
}

/**
 * Resolve one of the §21 time filters to a half-open [from, to) window.
 * Unknown ranges fall back to 30 days rather than silently meaning "all time".
 */
function resolveRange(opts = {}) {
  const now = Date.now();
  const range = String(opts.range || '30d').toLowerCase();

  if (range === 'custom') {
    const from = Number(opts.from);
    const to = Number(opts.to);
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) {
      return { range: 'custom', from, to, label: 'Custom range' };
    }
    // A malformed custom range is a client bug, not a licence to report all time.
    return { range: '30d', from: now - 30 * DAY_MS, to: now, label: 'Last 30 days' };
  }

  switch (range) {
    case 'today':
      return { range, from: dhakaDayStart(now), to: now, label: 'Today' };
    case '7d':
      return { range, from: now - 7 * DAY_MS, to: now, label: 'Last 7 days' };
    case 'all':
      return { range, from: 0, to: now, label: 'All time' };
    case '30d':
    default:
      return { range: '30d', from: now - 30 * DAY_MS, to: now, label: 'Last 30 days' };
  }
}

function db(ctx) {
  const binding = ctx && ctx.env && ctx.env.DB;
  return binding && typeof binding.prepare === 'function' ? binding : null;
}

async function all(conn, sql, params = []) {
  const res = await conn.prepare(sql).bind(...params).all();
  return res.results || [];
}

async function one(conn, sql, params = []) {
  return conn.prepare(sql).bind(...params).first();
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** x/y as a percentage to one decimal, or null when there is nothing to divide. */
function rate(hit, total) {
  if (!total) return null;
  return Math.round((hit / total) * 1000) / 10;
}

/** Count events by type in one round trip; everything in §21 reads off this. */
async function eventCounts(conn, from, to) {
  const rows = await all(
    conn,
    `SELECT event_type, COUNT(*) AS n
       FROM uprint_events
      WHERE timestamp >= ? AND timestamp < ?
      GROUP BY event_type`,
    [from, to]
  );
  const map = Object.create(null);
  for (const r of rows) map[r.event_type] = num(r.n);
  return map;
}

function sumOf(counts, types) {
  let n = 0;
  for (const t of types) n += num(counts[t]);
  return n;
}

/** Volume actually printed, from the job archive, split mono/colour. */
async function printedVolume(conn, from, to) {
  const row = await one(
    conn,
    `SELECT COUNT(*) AS jobs,
            COALESCE(SUM(pages * copies), 0) AS sheets,
            COALESCE(SUM(copies), 0) AS copies,
            COALESCE(SUM(CASE WHEN color = 0 THEN pages * copies ELSE 0 END), 0) AS mono_sheets,
            COALESCE(SUM(CASE WHEN color = 1 THEN pages * copies ELSE 0 END), 0) AS color_sheets
       FROM print_jobs_archive
      WHERE status = 'printed' AND created_at >= ? AND created_at < ?`,
    [from, to]
  );
  return {
    jobs: num(row && row.jobs),
    pages: num(row && row.sheets),
    copies: num(row && row.copies),
    monoPages: num(row && row.mono_sheets),
    colorPages: num(row && row.color_sheets),
  };
}

// -----------------------------------------------------------------------------
// §21 — usage metrics
// -----------------------------------------------------------------------------

/**
 * The twelve §21 counters for a time window.
 *
 * "Total LabDDB Users" is deliberately all-time regardless of the window — it is
 * a population, not an activity — while "Active Users" is scoped to the window.
 */
async function getUsageMetrics(ctx, opts = {}) {
  const window = resolveRange(opts);
  const conn = db(ctx);

  const connectedNow = await ctx.uprintAccountService.countConnected().catch(() => null);

  if (!conn) {
    return { ok: true, d1Available: false, window, metrics: null, connectedAccounts: connectedNow };
  }

  const [counts, volume, activeRow, totalUsersRow] = await Promise.all([
    eventCounts(conn, window.from, window.to),
    printedVolume(conn, window.from, window.to),
    one(
      conn,
      `SELECT COUNT(DISTINCT uid) AS n FROM user_history
        WHERE uid <> '' AND timestamp >= ? AND timestamp < ?`,
      [window.from, window.to]
    ),
    one(conn, `SELECT COUNT(DISTINCT uid) AS n FROM user_history WHERE uid <> ''`),
  ]);

  return {
    ok: true,
    d1Available: true,
    window,
    metrics: {
      totalUsers: num(totalUsersRow && totalUsersRow.n),
      activeUsers: num(activeRow && activeRow.n),
      connectedAccounts: connectedNow,
      accountsConnectedInRange: num(counts[EventType.UPRINT_CONNECTED]),
      printRequests: num(counts[EventType.PRINT_REQUEST_INITIATED]),
      successfulPrints: num(counts[EventType.PRINT_COMPLETED]),
      failedPrints: num(counts[EventType.PRINT_FAILED]),
      otpRequests: num(counts[EventType.PRINT_OTP_GENERATED]),
      pagesPrinted: volume.pages,
      copiesPrinted: volume.copies,
      monoPages: volume.monoPages,
      colorPages: volume.colorPages,
      uprintAuthFailures: sumOf(counts, [
        EventType.UPRINT_AUTH_FAILURE,
        EventType.UPRINT_CONNECT_FAILED,
      ]),
    },
  };
}

// -----------------------------------------------------------------------------
// §24 — dashboard
// -----------------------------------------------------------------------------

/** Mean milliseconds from "student pressed the button" to "OTP existed". */
async function otpLatency(conn, from, to) {
  const row = await one(
    conn,
    `SELECT AVG(otp_at - req_at) AS ms, COUNT(*) AS n FROM (
       SELECT request_id,
              MIN(CASE WHEN event_type = ? THEN timestamp END) AS req_at,
              MIN(CASE WHEN event_type = ? THEN timestamp END) AS otp_at
         FROM uprint_events
        WHERE request_id IS NOT NULL AND timestamp >= ? AND timestamp < ?
        GROUP BY request_id
     ) WHERE req_at IS NOT NULL AND otp_at IS NOT NULL AND otp_at >= req_at`,
    [EventType.PRINT_REQUEST_INITIATED, EventType.PRINT_OTP_GENERATED, from, to]
  );
  const n = num(row && row.n);
  return { sampleSize: n, averageMs: n ? Math.round(num(row && row.ms)) : null };
}

async function latestEvents(conn, types, limit = 10) {
  const marks = types.map(() => '?').join(', ');
  return all(
    conn,
    `SELECT event_id, timestamp, event_type, request_id, labddb_uid, labddb_email,
            labddb_display_name, uprint_email, job_id, uprint_record_id,
            pages, copies, color, expected_cost, status
       FROM uprint_events
      WHERE event_type IN (${marks})
      ORDER BY timestamp DESC
      LIMIT ?`,
    [...types, limit]
  );
}

/** §26: list rows carry a masked address, never the canonical one. */
function toSummaryRow(row) {
  return {
    eventId: row.event_id,
    timestamp: row.timestamp,
    eventType: row.event_type,
    requestId: row.request_id,
    labddbUid: row.labddb_uid,
    labddbEmail: row.labddb_email,
    labddbDisplayName: row.labddb_display_name,
    uprintEmailMasked: row.uprint_email ? maskEmail(row.uprint_email) : null,
    jobId: row.job_id,
    uprintRecordId: row.uprint_record_id,
    pages: row.pages,
    copies: row.copies,
    color: row.color,
    expectedCost: row.expected_cost,
    status: row.status,
  };
}

/**
 * The §24 dashboard: usage, reliability, adoption, activity.
 *
 * Reliability is computed from event counts rather than job statuses, because a
 * request that died before a job record existed — a failed UprintBD login, a
 * CSRF rejection — is exactly the kind of failure this panel exists to show, and
 * `print_jobs_archive` never hears about it.
 */
async function getDashboard(ctx, opts = {}) {
  const window = resolveRange(opts);
  const conn = db(ctx);

  const accounts = await ctx.uprintAccountService.listAll().catch(() => []);
  const connectedUids = new Set(accounts.filter((a) => a.connected).map((a) => a.labddbUid));

  if (!conn) {
    return {
      ok: true,
      d1Available: false,
      window,
      adoption: { connectedAccounts: connectedUids.size },
      usage: null,
      reliability: null,
      activity: null,
    };
  }

  const dayFrom = dhakaDayStart(Date.now());
  const weekFrom = Date.now() - 7 * DAY_MS;
  const now = Date.now();

  const [
    counts,
    volume,
    todayCounts,
    todayVolume,
    todayUsers,
    weekUsers,
    latency,
    activeConnected,
    coverGenerators,
    printerUids,
    latestRequests,
    latestFailures,
    latestConnections,
    latestSecurity,
  ] = await Promise.all([
    eventCounts(conn, window.from, window.to),
    printedVolume(conn, window.from, window.to),
    eventCounts(conn, dayFrom, now),
    printedVolume(conn, dayFrom, now),
    one(conn, `SELECT COUNT(DISTINCT uid) AS n FROM user_history WHERE uid <> '' AND timestamp >= ?`, [dayFrom]),
    one(conn, `SELECT COUNT(DISTINCT uid) AS n FROM user_history WHERE uid <> '' AND timestamp >= ?`, [weekFrom]),
    otpLatency(conn, window.from, window.to),
    one(
      conn,
      `SELECT COUNT(DISTINCT labddb_uid) AS n FROM uprint_events
        WHERE labddb_uid IS NOT NULL AND uprint_email IS NOT NULL
          AND timestamp >= ? AND timestamp < ?`,
      [window.from, window.to]
    ),
    all(
      conn,
      `SELECT DISTINCT uid FROM user_history
        WHERE uid <> '' AND action IN ('COVER_GENERATED', 'PDF_DOWNLOADED', 'DIRECT_PRINT_INITIATED')
          AND timestamp >= ? AND timestamp < ?`,
      [window.from, window.to]
    ),
    all(conn, `SELECT DISTINCT uid FROM print_jobs_archive WHERE uid <> '' AND status = 'printed'`),
    latestEvents(conn, [EventType.PRINT_REQUEST_INITIATED], 10),
    latestEvents(conn, [...FAILURE_EVENTS], 10),
    latestEvents(conn, [EventType.UPRINT_CONNECTED, EventType.UPRINT_RECONNECTED, EventType.UPRINT_DISCONNECTED], 10),
    latestEvents(conn, [...SECURITY_EVENTS], 10),
  ]);

  const requests = num(counts[EventType.PRINT_REQUEST_INITIATED]);
  const completed = num(counts[EventType.PRINT_COMPLETED]);
  const failed = num(counts[EventType.PRINT_FAILED]);
  const authAttempts =
    num(counts[EventType.UPRINT_CONNECT_ATTEMPTED]) + num(counts[EventType.UPRINT_SESSION_RENEWED]);
  const authFailures = sumOf(counts, [EventType.UPRINT_AUTH_FAILURE, EventType.UPRINT_CONNECT_FAILED]);
  const providerDown = sumOf(counts, [EventType.UPRINT_UNAVAILABLE, EventType.UPRINT_TIMEOUT]);
  const providerCalls = requests + authAttempts + providerDown;

  const everPrinted = new Set(printerUids.map((r) => r.uid));
  const generatedNotConnected = coverGenerators.filter((r) => !connectedUids.has(r.uid)).length;
  let connectedNeverPrinted = 0;
  for (const uid of connectedUids) if (!everPrinted.has(uid)) connectedNeverPrinted++;

  return {
    ok: true,
    d1Available: true,
    window,

    usage: {
      usersToday: num(todayUsers && todayUsers.n),
      usersThisWeek: num(weekUsers && weekUsers.n),
      printRequestsToday: num(todayCounts[EventType.PRINT_REQUEST_INITIATED]),
      printRequestsThisWeek: requests,
      pagesInRange: volume.pages,
      copiesInRange: volume.copies,
      pagesToday: todayVolume.pages,
      copiesToday: todayVolume.copies,
    },

    reliability: {
      // Denominator is requests that were initiated, so a request that never
      // reached a job record still counts against the success rate.
      printSuccessRate: rate(completed, requests),
      printFailureRate: rate(failed, requests),
      authFailureRate: rate(authFailures, authAttempts + authFailures),
      // "Availability" here means: of everything we asked UprintBD to do, how
      // much of it did not end in a timeout or an outage. It is our view from
      // outside, not a claim about UprintBD's own uptime.
      uprintAvailability: rate(providerCalls - providerDown, providerCalls),
      averageOtpMs: latency.averageMs,
      otpSampleSize: latency.sampleSize,
    },

    adoption: {
      connectedAccounts: connectedUids.size,
      activeConnectedAccounts: num(activeConnected && activeConnected.n),
      generatedButNotConnected: generatedNotConnected,
      connectedButNeverPrinted: connectedNeverPrinted,
    },

    activity: {
      latestPrintRequests: latestRequests.map(toSummaryRow),
      latestFailures: latestFailures.map(toSummaryRow),
      latestConnections: latestConnections.map(toSummaryRow),
      latestSecurityEvents: latestSecurity.map(toSummaryRow),
    },
  };
}

// -----------------------------------------------------------------------------
// §25 — cost analytics
// -----------------------------------------------------------------------------

/**
 * Two totals that must never be added together.
 *
 * `userFundedSpend` left students' own UprintBD balances. LabDDB neither
 * received it nor paid it, and presenting it as either would be a false
 * statement about the operator's finances — §25 names this specifically.
 * `labddbSubsidy` is the amount LabDDB itself paid UprintBD, which can only
 * come from LEGACY_INSTITUTIONAL jobs and is 0 for anything printed under the
 * v2.1.0 model.
 */
async function getCostAnalytics(ctx, opts = {}) {
  const window = resolveRange(opts);
  const conn = db(ctx);
  if (!conn) return { ok: true, d1Available: false, window, cost: null };

  const rows = await all(
    conn,
    `SELECT COALESCE(funding_model, 'LEGACY_INSTITUTIONAL') AS fm,
            COUNT(*) AS jobs,
            COALESCE(SUM(pages * copies), 0) AS sheets,
            COALESCE(SUM(COALESCE(actual_cost, expected_cost, 0)), 0) AS spend
       FROM print_jobs_archive
      WHERE status = 'printed' AND created_at >= ? AND created_at < ?
      GROUP BY fm`,
    [window.from, window.to]
  );

  const byModel = { USER_OWNED_UPRINT: null, LEGACY_INSTITUTIONAL: null };
  for (const r of rows) {
    byModel[r.fm] = { prints: num(r.jobs), pages: num(r.sheets), spend: num(r.spend) };
  }

  const user = byModel.USER_OWNED_UPRINT || { prints: 0, pages: 0, spend: 0 };
  const legacy = byModel.LEGACY_INSTITUTIONAL || { prints: 0, pages: 0, spend: 0 };

  return {
    ok: true,
    d1Available: true,
    window,
    cost: {
      prints: user.prints + legacy.prints,
      pages: user.pages + legacy.pages,
      // §25's own example wording, kept literally so the console cannot drift.
      userFundedSpend: Math.round(user.spend * 100) / 100,
      labddbSubsidy: Math.round(legacy.spend * 100) / 100,
      currency: 'BDT',
      byFundingModel: { userOwned: user, legacyInstitutional: legacy },
      note: 'User-funded UprintBD expenditure is neither LabDDB revenue nor LabDDB cost.',
    },
  };
}

// -----------------------------------------------------------------------------
// §22 — print log
// -----------------------------------------------------------------------------

const JOB_STATUSES = new Set(['reserving', 'reserved', 'printed', 'expired', 'cancelled', 'failed']);

/**
 * The searchable print log.
 *
 * Filters and free-text search are separate: a filter narrows on an exact field
 * the admin already knows (a UID, a record id, a status), and `search` is the
 * fuzzy one for when they only remember part of a name. Both are parameterised —
 * the LIKE patterns are bound, never interpolated.
 */
async function getPrintLog(ctx, opts = {}) {
  const window = resolveRange(opts);
  const conn = db(ctx);
  const limit = Math.min(200, Math.max(1, Number(opts.limit) || 50));
  const offset = Math.max(0, Number(opts.offset) || 0);

  if (!conn) return { ok: true, d1Available: false, window, rows: [], count: 0 };

  const where = ['created_at >= ?', 'created_at < ?'];
  const params = [window.from, window.to];

  const eq = (col, val, transform) => {
    const v = val == null ? '' : String(val).trim();
    if (!v) return;
    where.push(`${col} = ?`);
    params.push(transform ? transform(v) : v);
  };

  eq('uid', opts.uid);
  eq('job_id', opts.jobId);
  eq('record_id', opts.recordId);
  eq('request_id', opts.requestId);
  eq('tool', opts.tool);
  eq('funding_model', opts.fundingModel);

  if (opts.labddbEmail) {
    where.push('LOWER(email) = ?');
    params.push(String(opts.labddbEmail).trim().toLowerCase());
  }
  if (opts.uprintEmail) {
    where.push('LOWER(uprint_email) = ?');
    params.push(String(opts.uprintEmail).trim().toLowerCase());
  }
  if (opts.status && JOB_STATUSES.has(String(opts.status))) {
    where.push('status = ?');
    params.push(String(opts.status));
  }
  if (opts.color === 'mono' || opts.color === 'color') {
    where.push('color = ?');
    params.push(opts.color === 'color' ? 1 : 0);
  }

  const search = opts.search ? String(opts.search).trim().toLowerCase() : '';
  if (search) {
    where.push(
      '(LOWER(email) LIKE ? OR LOWER(uprint_email) LIKE ? OR LOWER(title) LIKE ?' +
        ' OR LOWER(roll) LIKE ? OR LOWER(course_code) LIKE ?' +
        ' OR job_id = ? OR request_id = ? OR record_id = ? OR uid = ?)'
    );
    const like = `%${search}%`;
    const exact = String(opts.search).trim();
    params.push(like, like, like, like, like, exact, exact, exact, exact);
  }

  const clause = `WHERE ${where.join(' AND ')}`;

  const [rows, total] = await Promise.all([
    all(
      conn,
      `SELECT job_id, uid, email, roll, course_code, title, tool,
              pages, copies, color, price, expected_cost, actual_cost,
              status, record_id, request_id, uprint_email, funding_model,
              created_at, settled_at, released_at, failure_reason
         FROM print_jobs_archive ${clause}
        ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    ),
    one(conn, `SELECT COUNT(*) AS n FROM print_jobs_archive ${clause}`, params),
  ]);

  return {
    ok: true,
    d1Available: true,
    window,
    count: num(total && total.n),
    limit,
    offset,
    rows: rows.map((r) => ({
      time: r.created_at,
      jobId: r.job_id,
      requestId: r.request_id,
      labddbUid: r.uid,
      labddbEmail: r.email,
      // §26: the log is a summary view, so the account is identified but not
      // disclosed in full. The per-user profile returns the canonical address.
      uprintEmailMasked: r.uprint_email ? maskEmail(r.uprint_email) : null,
      uprintRecordId: r.record_id,
      roll: r.roll,
      courseCode: r.course_code,
      title: r.title,
      tool: r.tool,
      pages: num(r.pages),
      copies: num(r.copies),
      color: r.color === 1,
      // What UprintBD was expected to charge the student's own account. `price`
      // is the v2.0.0 LabDDB wallet charge and survives only on legacy rows.
      cost: r.actual_cost != null ? r.actual_cost : r.expected_cost,
      legacyWalletCharge: r.funding_model === 'LEGACY_INSTITUTIONAL' ? r.price : null,
      fundingModel: r.funding_model || 'LEGACY_INSTITUTIONAL',
      status: r.status,
      settledAt: r.settled_at,
      releasedAt: r.released_at,
      failureReason: r.failure_reason,
    })),
  };
}

// -----------------------------------------------------------------------------
// §23 — user activity profile
// -----------------------------------------------------------------------------

/**
 * One student: who they are, what they have used, and a chronological timeline
 * of their events.
 *
 * This is the view §26 calls "operationally justified" for the canonical
 * UprintBD address — the admin has navigated to one named student and the
 * question being answered is precisely which account their prints were billed
 * to. Nothing that could authenticate as that account is readable from anywhere,
 * here included: the sealed blobs never leave `uprint-account-service`.
 */
async function getUserProfile(ctx, uid, opts = {}) {
  if (!uid) throw new Error('A LabDDB user id is required.');
  const conn = db(ctx);
  const limit = Math.min(500, Math.max(1, Number(opts.limit) || 100));

  const [profile, account] = await Promise.all([
    ctx.rtdb.get(`users/${uid}`).catch(() => null),
    ctx.uprintAccountService.get(uid).catch(() => null),
  ]);

  const identity = {
    labddbUid: uid,
    displayName: (profile && profile.displayName) || null,
    email: (profile && profile.email) || null,
    photoURL: (profile && profile.photoURL) || null,
    firstSeenAt: (profile && profile.createdAt) || null,
    lastActiveAt: (profile && profile.lastSeenAt) || null,
    uprint: account
      ? {
          connected: !!account.connected,
          email: account.email,
          status: account.status,
          balance: account.balance,
          lastCheckedAt: account.lastCheckedAt,
          connectedAt: account.connectedAt,
        }
      : { connected: false, email: null, status: null, balance: null },
  };

  if (!conn) {
    return { ok: true, d1Available: false, user: identity, stats: null, timeline: [] };
  }

  const [jobStats, eventStats, timeline, firstEvent, lastEvent] = await Promise.all([
    one(
      conn,
      `SELECT COUNT(*) AS jobs,
              COALESCE(SUM(CASE WHEN status = 'printed' THEN 1 ELSE 0 END), 0) AS printed,
              COALESCE(SUM(CASE WHEN status IN ('failed', 'expired', 'cancelled') THEN 1 ELSE 0 END), 0) AS unprinted,
              COALESCE(SUM(CASE WHEN status = 'printed' THEN pages * copies ELSE 0 END), 0) AS sheets,
              COALESCE(SUM(CASE WHEN status = 'printed' AND COALESCE(funding_model, '') = 'USER_OWNED_UPRINT'
                                THEN COALESCE(actual_cost, expected_cost, 0) ELSE 0 END), 0) AS user_spend
         FROM print_jobs_archive WHERE uid = ?`,
      [uid]
    ),
    all(
      conn,
      `SELECT event_type, COUNT(*) AS n FROM uprint_events WHERE labddb_uid = ? GROUP BY event_type`,
      [uid]
    ),
    all(
      conn,
      `SELECT event_id, timestamp, event_type, request_id, labddb_uid, labddb_email,
              labddb_display_name, uprint_email, job_id, uprint_record_id,
              pages, copies, color, expected_cost, status, metadata
         FROM uprint_events WHERE labddb_uid = ?
        ORDER BY timestamp DESC LIMIT ?`,
      [uid, limit]
    ),
    one(conn, `SELECT MIN(timestamp) AS t FROM user_history WHERE uid = ?`, [uid]),
    one(conn, `SELECT MAX(timestamp) AS t FROM user_history WHERE uid = ?`, [uid]),
  ]);

  const counts = Object.create(null);
  for (const r of eventStats) counts[r.event_type] = num(r.n);

  // Fall back to the event trail when the RTDB profile has no timestamps —
  // a user can exist in the audit record without a complete profile node.
  if (!identity.firstSeenAt && firstEvent && firstEvent.t) identity.firstSeenAt = num(firstEvent.t);
  if (!identity.lastActiveAt && lastEvent && lastEvent.t) identity.lastActiveAt = num(lastEvent.t);

  return {
    ok: true,
    d1Available: true,
    user: identity,
    stats: {
      printRequests: num(counts[EventType.PRINT_REQUEST_INITIATED]) || num(jobStats && jobStats.jobs),
      successful: num(jobStats && jobStats.printed),
      failed: num(jobStats && jobStats.unprinted),
      pages: num(jobStats && jobStats.sheets),
      // Money that left this student's own UprintBD balance. Not LabDDB's (§25).
      userFundedSpend: Math.round(num(jobStats && jobStats.user_spend) * 100) / 100,
      currency: 'BDT',
      uprintAuthFailures: sumOf(counts, [
        EventType.UPRINT_AUTH_FAILURE,
        EventType.UPRINT_CONNECT_FAILED,
      ]),
      balanceRefreshes: num(counts[EventType.UPRINT_BALANCE_REFRESHED]),
      securityEvents: sumOf(counts, [...SECURITY_EVENTS]),
    },
    timeline: timeline.map((r) => ({
      ...toSummaryRow(r),
      // The profile is the justified view, so the canonical address appears
      // alongside the mask rather than instead of it.
      uprintEmail: r.uprint_email || null,
      metadata: r.metadata && typeof r.metadata === 'string' ? safeParse(r.metadata) : r.metadata,
    })),
  };
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch (_) {
    return null;
  }
}

// -----------------------------------------------------------------------------
// Raw event feed — the replay view behind §18
// -----------------------------------------------------------------------------

/**
 * Events, filtered. Passing `requestId` gives the full lifecycle of one print
 * request in order, which is the reconstruction §18 asks the admin system to
 * make possible.
 */
async function getEvents(ctx, opts = {}) {
  const conn = db(ctx);
  const limit = Math.min(500, Math.max(1, Number(opts.limit) || 100));
  if (!conn) return { ok: true, d1Available: false, events: [], count: 0 };

  const where = [];
  const params = [];

  if (opts.requestId) {
    where.push('request_id = ?');
    params.push(String(opts.requestId).trim());
  }
  if (opts.uid) {
    where.push('labddb_uid = ?');
    params.push(String(opts.uid).trim());
  }
  if (opts.jobId) {
    where.push('job_id = ?');
    params.push(String(opts.jobId).trim());
  }
  if (opts.recordId) {
    where.push('uprint_record_id = ?');
    params.push(String(opts.recordId).trim());
  }
  if (opts.eventType) {
    where.push('event_type = ?');
    params.push(String(opts.eventType).trim());
  }
  if (opts.category === 'failures') {
    where.push(`event_type IN (${[...FAILURE_EVENTS].map(() => '?').join(', ')})`);
    params.push(...FAILURE_EVENTS);
  } else if (opts.category === 'security') {
    where.push(`event_type IN (${[...SECURITY_EVENTS].map(() => '?').join(', ')})`);
    params.push(...SECURITY_EVENTS);
  }
  if (opts.range || (opts.from != null && opts.to != null)) {
    const window = opts.range
      ? resolveRange(opts)
      : { from: Number(opts.from), to: Number(opts.to) };
    if (Number.isFinite(window.from) && Number.isFinite(window.to)) {
      where.push('timestamp >= ? AND timestamp < ?');
      params.push(window.from, window.to);
    }
  }

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  // A single request's lifecycle reads forwards; every other view reads backwards
  // from now.
  const order = opts.requestId ? 'ASC' : 'DESC';

  const rows = await all(
    conn,
    `SELECT event_id, timestamp, event_type, request_id, labddb_uid, labddb_email,
            labddb_display_name, uprint_email, job_id, uprint_record_id,
            pages, copies, color, expected_cost, status, metadata
       FROM uprint_events ${clause}
      ORDER BY timestamp ${order} LIMIT ?`,
    [...params, limit]
  );

  return {
    ok: true,
    d1Available: true,
    count: rows.length,
    events: rows.map((r) => ({
      ...toSummaryRow(r),
      metadata: r.metadata && typeof r.metadata === 'string' ? safeParse(r.metadata) : r.metadata,
    })),
  };
}

module.exports = {
  resolveRange,
  dhakaDayStart,
  getUsageMetrics,
  getDashboard,
  getCostAnalytics,
  getPrintLog,
  getUserProfile,
  getEvents,
};
