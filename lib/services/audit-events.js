/**
 * lib/services/audit-events.js — The v2.1.0 lifecycle event model.
 * -----------------------------------------------------------------------------
 * MASTER SPEC §18 asks for full operator visibility: "I need full visibility into
 * who is using the service because I personally maintain and operate LabDDB."
 * That is a stronger requirement than the v2.0.0 audit trail, which recorded
 * money movements well and protocol steps barely at all.
 *
 * So this module adds one purpose-built D1 table, `uprint_events`, holding the
 * structured schema from §19 — every row carries both identities (LabDDB and
 * UprintBD), the correlating `requestId`, and the print parameters. The legacy
 * `audit_logs` / `user_history` tables are left exactly as they were and are
 * still mirrored into, so the existing admin viewer keeps working while the new
 * one gets a table it can actually reconstruct a lifecycle from.
 *
 * §20 is absolute: an audit event must NEVER contain a password, an encrypted
 * password, a cookie, a session token, a CSRF token, a service-account secret,
 * a private key, or an Authorization header. The scrubber below is therefore
 * applied to *every* write through this module rather than to one code path, and
 * it is applied to error messages too, because upstream exceptions are the most
 * common way a token reaches a log.
 */

'use strict';

const {
  getClientInfo,
  toJsonString,
  scheduleTask,
  logAudit,
  logUserHistory,
} = require('./audit-service.js');

const {
  scrub,
  redactString,
  safeErrorMessage,
  maskEmail,
  FORBIDDEN_KEY_FRAGMENTS,
} = require('./audit-redact.js');

/**
 * Canonical event vocabulary. Keeping these as constants rather than inline
 * strings is what lets the admin panel filter reliably and lets a typo fail at
 * import rather than silently create a new event type nobody queries.
 */
const EventType = {
  // --- LabDDB authentication (§18.1) ---------------------------------------
  AUTH_SIGN_IN: 'AUTH_SIGN_IN',
  AUTH_SIGN_OUT: 'AUTH_SIGN_OUT',
  AUTH_FAILED: 'AUTH_FAILED',
  AUTH_EXPIRED: 'AUTH_EXPIRED',
  ACCOUNT_CREATED: 'ACCOUNT_CREATED',

  // --- UprintBD account connection (§18.2) ---------------------------------
  UPRINT_CONNECT_ATTEMPTED: 'UPRINT_CONNECT_ATTEMPTED',
  UPRINT_CONNECTED: 'UPRINT_CONNECTED',
  UPRINT_CONNECT_FAILED: 'UPRINT_CONNECT_FAILED',
  UPRINT_RECONNECTED: 'UPRINT_RECONNECTED',
  UPRINT_CREDENTIALS_UPDATED: 'UPRINT_CREDENTIALS_UPDATED',
  UPRINT_BALANCE_REFRESHED: 'UPRINT_BALANCE_REFRESHED',
  UPRINT_SESSION_RENEWED: 'UPRINT_SESSION_RENEWED',
  UPRINT_SESSION_EXPIRED: 'UPRINT_SESSION_EXPIRED',
  UPRINT_DISCONNECTED: 'UPRINT_DISCONNECTED',

  // --- Printing lifecycle (§18.3) ------------------------------------------
  PRINT_REQUEST_INITIATED: 'PRINT_REQUEST_INITIATED',
  PRINT_REQUEST_ACCEPTED: 'PRINT_REQUEST_ACCEPTED',
  PRINT_BALANCE_CHECKED: 'PRINT_BALANCE_CHECKED',
  PRINT_BALANCE_INSUFFICIENT: 'PRINT_BALANCE_INSUFFICIENT',
  PRINT_NOT_CONNECTED: 'PRINT_NOT_CONNECTED',
  PRINT_JOB_SUBMITTED: 'PRINT_JOB_SUBMITTED',
  PRINT_DIRECT_SENT: 'PRINT_DIRECT_SENT',
  PRINT_RECORD_ID_OBTAINED: 'PRINT_RECORD_ID_OBTAINED',
  PRINT_OTP_GENERATED: 'PRINT_OTP_GENERATED',
  PRINT_OTP_RETURNED: 'PRINT_OTP_RETURNED',
  PRINT_DETECTED: 'PRINT_DETECTED',
  PRINT_COMPLETED: 'PRINT_COMPLETED',
  PRINT_FAILED: 'PRINT_FAILED',
  PRINT_CANCELLED: 'PRINT_CANCELLED',
  PRINT_EXPIRED: 'PRINT_EXPIRED',
  PRINT_RETRY_ATTEMPTED: 'PRINT_RETRY_ATTEMPTED',

  // --- Protocol / upstream errors (§18.4) ----------------------------------
  UPRINT_AUTH_FAILURE: 'UPRINT_AUTH_FAILURE',
  UPRINT_TIMEOUT: 'UPRINT_TIMEOUT',
  UPRINT_CSRF_FAILURE: 'UPRINT_CSRF_FAILURE',
  UPRINT_INVALID_RESPONSE: 'UPRINT_INVALID_RESPONSE',
  UPRINT_PARSE_FAILURE: 'UPRINT_PARSE_FAILURE',
  UPRINT_OTP_RETRIEVAL_FAILED: 'UPRINT_OTP_RETRIEVAL_FAILED',
  UPRINT_PROTOCOL_FAILURE: 'UPRINT_PROTOCOL_FAILURE',
  UPRINT_UNEXPECTED_REDIRECT: 'UPRINT_UNEXPECTED_REDIRECT',
  UPRINT_UNAVAILABLE: 'UPRINT_UNAVAILABLE',
  DUPLICATE_REQUEST: 'DUPLICATE_REQUEST',

  // --- Security (§18.5) ----------------------------------------------------
  SECURITY_UNAUTHORIZED_API_CALL: 'SECURITY_UNAUTHORIZED_API_CALL',
  SECURITY_OWNERSHIP_VIOLATION: 'SECURITY_OWNERSHIP_VIOLATION',
  SECURITY_ACCESS_DENIED: 'SECURITY_ACCESS_DENIED',
  SECURITY_RATE_LIMITED: 'SECURITY_RATE_LIMITED',
  SECURITY_SUSPICIOUS_REPEAT: 'SECURITY_SUSPICIOUS_REPEAT',
};

/**
 * Event types that describe a failure. The admin reliability panel counts these
 * rather than pattern-matching on the string, so a renamed event cannot quietly
 * fall out of the failure rate.
 */
const FAILURE_EVENTS = new Set([
  EventType.AUTH_FAILED,
  EventType.AUTH_EXPIRED,
  EventType.UPRINT_CONNECT_FAILED,
  EventType.UPRINT_AUTH_FAILURE,
  EventType.UPRINT_TIMEOUT,
  EventType.UPRINT_CSRF_FAILURE,
  EventType.UPRINT_INVALID_RESPONSE,
  EventType.UPRINT_PARSE_FAILURE,
  EventType.UPRINT_OTP_RETRIEVAL_FAILED,
  EventType.UPRINT_PROTOCOL_FAILURE,
  EventType.UPRINT_UNEXPECTED_REDIRECT,
  EventType.UPRINT_UNAVAILABLE,
  EventType.PRINT_FAILED,
]);

const SECURITY_EVENTS = new Set([
  EventType.SECURITY_UNAUTHORIZED_API_CALL,
  EventType.SECURITY_OWNERSHIP_VIOLATION,
  EventType.SECURITY_ACCESS_DENIED,
  EventType.SECURITY_RATE_LIMITED,
  EventType.SECURITY_SUSPICIOUS_REPEAT,
]);

// -----------------------------------------------------------------------------
// Identity and correlation
// -----------------------------------------------------------------------------

/**
 * A unique id for one LabDDB request, carried through every downstream step:
 * LabDDB request → UprintBD auth → balance check → submission → record id → OTP
 * → completion (§15). Sortable by time, so a raw string sort orders a timeline.
 */
function newRequestId() {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 10);
  return `req_${t}${r}`;
}

function newEventId() {
  return `evt_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * §26: mask a UprintBD email for summary views. Implementation lives in
 * `audit-redact.js`; re-exported here so call sites have one import.
 */

// -----------------------------------------------------------------------------
// Writing
// -----------------------------------------------------------------------------

const memoryEvents = [];
const MAX_MEMORY_EVENTS = 500;

/**
 * Build the canonical §19 row. Exported so tests can assert on the exact shape
 * that would be written without needing a D1 binding.
 */
function buildEvent(event = {}) {
  const actor = event.actor || {};
  const color = event.color;
  return {
    eventId: event.eventId || newEventId(),
    timestamp: event.timestamp || Date.now(),
    eventType: event.eventType || 'UNKNOWN',
    requestId: event.requestId || null,
    labddbUid: event.labddbUid || actor.uid || null,
    labddbEmail: event.labddbEmail || actor.email || null,
    labddbDisplayName: event.labddbDisplayName || actor.displayName || null,
    uprintEmail: event.uprintEmail || null,
    jobId: event.jobId || null,
    uprintRecordId: event.uprintRecordId != null ? String(event.uprintRecordId) : null,
    pages: event.pages != null ? Number(event.pages) : null,
    copies: event.copies != null ? Number(event.copies) : null,
    color: color == null ? null : color ? 1 : 0,
    expectedCost: event.expectedCost != null ? Number(event.expectedCost) : null,
    status: event.status || null,
    metadata: scrub(event.metadata || {}),
    ip: event.ip || null,
    userAgent: event.userAgent || null,
  };
}

/**
 * Persist one lifecycle event.
 *
 * Best-effort by design, exactly like the v2.0.0 audit path: a logging failure
 * must never break a student's print. Unlike v2.0.0, the scrub is unconditional.
 */
async function writeEvent(ctx, event = {}) {
  const row = buildEvent(event);

  const db = ctx && ctx.env && ctx.env.DB;
  if (!db || typeof db.prepare !== 'function') {
    memoryEvents.push(row);
    if (memoryEvents.length > MAX_MEMORY_EVENTS) memoryEvents.shift();
    return row;
  }

  try {
    await db
      .prepare(
        `INSERT INTO uprint_events (
           event_id, timestamp, event_type, request_id,
           labddb_uid, labddb_email, labddb_display_name, uprint_email,
           job_id, uprint_record_id, pages, copies, color, expected_cost,
           status, metadata, ip, user_agent
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        row.eventId,
        row.timestamp,
        row.eventType,
        row.requestId,
        row.labddbUid,
        row.labddbEmail,
        row.labddbDisplayName,
        row.uprintEmail,
        row.jobId,
        row.uprintRecordId,
        row.pages,
        row.copies,
        row.color,
        row.expectedCost,
        row.status,
        toJsonString(row.metadata),
        row.ip,
        row.userAgent
      )
      .run();
  } catch (err) {
    console.warn('[audit-events] writeEvent failed:', safeErrorMessage(err));
  }
  return row;
}

/**
 * Record an event and mirror it into the legacy tables so the v2.0.0 admin audit
 * viewer and per-user history keep working during and after the migration.
 *
 * Fire-and-forget: the returned promise is scheduled on `waitUntil` when a
 * Worker context is present, so the caller does not wait on D1.
 */
function emit(ctx, event = {}) {
  const row = buildEvent(event);

  scheduleTask(ctx, writeEvent(ctx, row));

  // Mirror. `details`/`metadata` are already scrubbed inside buildEvent.
  const mirror = {
    requestId: row.requestId,
    jobId: row.jobId,
    uprintRecordId: row.uprintRecordId,
    uprintEmail: row.uprintEmail ? maskEmail(row.uprintEmail) : null,
    pages: row.pages,
    copies: row.copies,
    color: row.color,
    expectedCost: row.expectedCost,
    status: row.status,
    ...row.metadata,
  };

  scheduleTask(
    ctx,
    logAudit(ctx, {
      action: row.eventType,
      actorUid: row.labddbUid || '',
      actorEmail: row.labddbEmail || '',
      targetUid: event.targetUid || row.labddbUid || null,
      details: mirror,
      ip: row.ip,
      userAgent: row.userAgent,
    })
  );

  if (row.labddbUid) {
    scheduleTask(
      ctx,
      logUserHistory(ctx, {
        uid: row.labddbUid,
        email: row.labddbEmail || '',
        displayName: row.labddbDisplayName || '',
        action: row.eventType,
        metadata: mirror,
        ip: row.ip,
        userAgent: row.userAgent,
      })
    );
  }

  return row;
}

/**
 * Convenience wrapper binding an event emitter to one request: identity, client
 * info and requestId are filled in once instead of at every call site, which is
 * what makes it practical to log all fifteen steps of §11.
 */
function eventContext(ctx, { identity = null, request = null, requestId = null, uprintEmail = null } = {}) {
  const clientInfo = getClientInfo(request);
  const base = {
    requestId: requestId || newRequestId(),
    labddbUid: identity ? identity.uid : null,
    labddbEmail: identity ? identity.email : null,
    labddbDisplayName: identity ? identity.displayName : null,
    uprintEmail,
    ip: clientInfo.ip,
    userAgent: clientInfo.userAgent,
  };

  return {
    get requestId() {
      return base.requestId;
    },
    /** Late-bind the UprintBD account once it has been loaded. */
    setUprintEmail(email) {
      base.uprintEmail = email || base.uprintEmail;
    },
    emit(eventType, extra = {}) {
      return emit(ctx, { ...base, ...extra, eventType });
    },
    /** Record a failure with a scrubbed message. */
    fail(eventType, err, extra = {}) {
      return emit(ctx, {
        ...base,
        ...extra,
        eventType,
        status: 'error',
        metadata: { ...(extra.metadata || {}), error: safeErrorMessage(err) },
      });
    },
  };
}

/** Test/local-dev accessor for the in-memory ring buffer. */
function memoryBuffer() {
  return memoryEvents;
}

module.exports = {
  EventType,
  FAILURE_EVENTS,
  SECURITY_EVENTS,
  scrub,
  redactString,
  safeErrorMessage,
  maskEmail,
  newRequestId,
  newEventId,
  buildEvent,
  writeEvent,
  emit,
  eventContext,
  memoryBuffer,
  FORBIDDEN_KEY_FRAGMENTS,
};
