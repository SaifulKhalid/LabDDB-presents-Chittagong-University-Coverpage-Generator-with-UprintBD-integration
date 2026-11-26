/**
 * lib/api/handlers/uprint.js — "Bring your own UprintBD account" endpoints.
 * -----------------------------------------------------------------------------
 * MASTER SPEC §28. Four routes, all of them authenticated, none of them taking
 * an account identifier from the caller:
 *
 *   POST   /api/uprint/connect     {email, password} -> {ok, connected, email, balance}
 *   GET    /api/uprint/account     -> {ok, connected, email, balance, lastCheckedAt}
 *   POST   /api/uprint/refresh     -> {ok, connected, email, balance, lastCheckedAt}
 *   DELETE /api/uprint/disconnect  -> {ok, connected: false}
 *
 * The one rule that shapes every handler here: the account operated on is the
 * one belonging to the *server-verified* LabDDB UID (§27). Each handler starts
 * with `verifyRequest`, and `identity.uid` is the only account selector that
 * reaches the service layer. A body containing `{"uprintUserId": "..."}` or a
 * `uid` field is not read — there is no parameter for it, so User A cannot name
 * User B's account even in principle.
 *
 * The password appears exactly once, in the body of `connect`, and travels
 * straight into `UprintAccountService.connect()` where it is sealed. It is never
 * echoed back, never logged, and never written to an audit event (§7, §20).
 */

'use strict';

const { json } = require('../response.js');
const { ValidationError, ProviderError } = require('../../domain/errors.js');
const { EventType, eventContext } = require('../../services/audit-events.js');
const { Status } = require('../../services/uprint-account-service.js');

/**
 * Shape the response the Settings panel renders (§6).
 * Only ever built from `UprintAccountService.toPublic()`, which cannot emit
 * sealed material.
 */
function accountResponse(account) {
  return {
    ok: true,
    connected: !!(account && account.connected),
    email: (account && account.email) || null,
    balance: account && account.balance != null ? account.balance : null,
    status: (account && account.status) || null,
    lastCheckedAt: (account && account.lastCheckedAt) || null,
    lastAuthenticatedAt: (account && account.lastAuthenticatedAt) || null,
    connectedAt: (account && account.connectedAt) || null,
    fundingModel: (account && account.fundingModel) || null,
  };
}

/**
 * POST /api/uprint/connect — attach the student's own UprintBD account.
 *
 * The credentials are proven against UprintBD before anything is stored, so a
 * typo surfaces here in Settings rather than at the kiosk with a cover already
 * generated.
 */
async function handleUprintConnect(request, ctx) {
  const identity = await ctx.authService.verifyRequest(request);
  await ctx.ensureUser(identity, request);

  const events = eventContext(ctx, { identity, request });

  const body = await request.json().catch(() => null);
  if (!body) throw new ValidationError('No credentials were received.', 400);

  const email = body.email ? String(body.email).trim() : '';
  const password = body.password ? String(body.password) : '';

  if (!email) throw new ValidationError('Enter the email address you use for UprintBD.', 400);
  if (!password) throw new ValidationError('Enter your UprintBD password.', 400);

  // The attempt is logged with the email only. Note there is no `metadata`
  // carrying the body: §20 forbids the password reaching the audit trail, and
  // the safest way to honour that is never to hand it to the logger at all.
  events.setUprintEmail(email);
  events.emit(EventType.UPRINT_CONNECT_ATTEMPTED);

  let result;
  try {
    result = await ctx.uprintAccountService.connect(identity.uid, { email, password });
  } catch (err) {
    events.fail(EventType.UPRINT_CONNECT_FAILED, err, {
      metadata: { code: (err && err.code) || null },
    });
    throw err;
  }

  events.emit(result.wasReconnect ? EventType.UPRINT_RECONNECTED : EventType.UPRINT_CONNECTED, {
    metadata: { balance: result.account.balance },
  });
  if (result.wasReconnect) {
    events.emit(EventType.UPRINT_CREDENTIALS_UPDATED);
  }

  return json(accountResponse(result.account));
}

/**
 * GET /api/uprint/account — the cached view, with no UprintBD round-trip.
 *
 * Settings opens with this so the panel paints immediately; the student presses
 * "Refresh Balance" for a live read.
 */
async function handleUprintAccount(request, ctx) {
  const identity = await ctx.authService.verifyRequest(request);
  const account = await ctx.uprintAccountService.get(identity.uid);
  return json(accountResponse(account));
}

/**
 * POST /api/uprint/refresh — read this account's live balance from UprintBD.
 *
 * Uses `run` rather than `runSerialized`: a balance read is a single
 * self-contained request, so it does not need to hold the user's queue against
 * their own concurrent print.
 */
async function handleUprintRefresh(request, ctx) {
  const identity = await ctx.authService.verifyRequest(request);
  const events = eventContext(ctx, { identity, request });

  const existing = await ctx.uprintAccountService.get(identity.uid);
  if (!existing || !existing.connected) {
    events.emit(EventType.PRINT_NOT_CONNECTED);
    throw new ProviderError('Connect your UprintBD account in Settings before printing.', 409, {
      code: 'UPRINT_NOT_CONNECTED',
    });
  }
  events.setUprintEmail(existing.email);

  let balance;
  let connectionId;
  try {
    balance = await ctx.uprintSessionPool.run(identity.uid, (adapter, version) => {
      connectionId = version;
      return adapter.getAccountBalance();
    });
  } catch (err) {
    const code = err && err.code;

    if (code === 'UPRINT_AUTH_FAILED' || code === 'UPRINT_SESSION_EXPIRED') {
      // Record the real cause, then tell the student the one thing they can act
      // on. §17 forbids showing them the protocol detail.
      events.fail(
        code === 'UPRINT_AUTH_FAILED'
          ? EventType.UPRINT_AUTH_FAILURE
          : EventType.UPRINT_SESSION_EXPIRED,
        err
      );
      await ctx.uprintAccountService.markStatus(
        identity.uid,
        code === 'UPRINT_AUTH_FAILED' ? Status.AUTH_FAILED : Status.SESSION_EXPIRED,
        connectionId
      );
      throw new ProviderError(
        'UprintBD authentication failed. Reconnect your UprintBD account from Settings.',
        409,
        { code: 'UPRINT_AUTH_FAILED' }
      );
    }

    events.fail(EventType.UPRINT_UNAVAILABLE, err);
    throw new ProviderError('UprintBD is temporarily unavailable. Please try again later.', 502, {
      code: 'UPRINT_UNAVAILABLE',
    });
  }

  await ctx.uprintAccountService.recordBalance(identity.uid, balance, connectionId);
  events.emit(EventType.UPRINT_BALANCE_REFRESHED, { metadata: { balance } });

  const account = await ctx.uprintAccountService.get(identity.uid);
  return json(accountResponse(account));
}

/**
 * DELETE /api/uprint/disconnect — forget the student's UprintBD account.
 *
 * Drops the live session first, then deletes the stored record, so no in-flight
 * request can keep using credentials the student just revoked (§7).
 */
async function handleUprintDisconnect(request, ctx) {
  const identity = await ctx.authService.verifyRequest(request);
  const events = eventContext(ctx, { identity, request });

  const result = await ctx.uprintAccountService.disconnect(identity.uid);

  if (result.wasConnected) {
    events.setUprintEmail(result.email);
    events.emit(EventType.UPRINT_DISCONNECTED);
  }

  return json({ ok: true, connected: false });
}

module.exports = {
  handleUprintConnect,
  handleUprintAccount,
  handleUprintRefresh,
  handleUprintDisconnect,
  accountResponse,
};
