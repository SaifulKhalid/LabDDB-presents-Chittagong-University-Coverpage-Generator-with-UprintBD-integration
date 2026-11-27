'use strict';

const { json } = require('../response.js');
const { ValidationError, ProviderError } = require('../../domain/errors.js');
const { eventContext, EventType } = require('../../services/audit-events.js');
const audit = require('../../services/audit-service.js');

async function directUser(request, ctx) {
  const identity = await ctx.authService.verifyRequest(request);
  const user = await ctx.ensureUser(identity, request);
  if (user.disabled) throw new ValidationError('This account has been disabled.', 403);
  return { identity, user };
}

async function listPrinters(request, ctx) {
  const { identity } = await directUser(request, ctx);
  const saved = await ctx.rtdb.get('directPrinterPreferences/' + identity.uid);
  return ctx.uprintSessionPool.run(identity.uid, async adapter => {
    const { outlets } = await adapter.directDashboard();
    const printers = [];
    // All requests share this account's cookie jar.
    for (const outlet of outlets) printers.push(...await adapter.directPrinters(outlet));
    return json({ ok: true, printers, saved: saved && saved.email === adapter.email ? saved.selection : null });
  });
}

async function prepareDirect(request, ctx) {
  const { identity, user } = await directUser(request, ctx);
  const body = await request.json().catch(() => null);
  if (!body || ![body.outletId, body.printerId, body.clientJobId].every(v => typeof v === 'string' && v.length && v.length <= 160)) {
    throw new ValidationError('Choose a printer for this cover.');
  }
  const job = await ctx.printService.requestPrint(ctx, identity, user, body, request, true);
  const path = 'jobs/' + identity.uid + '/' + job.jobId;
  try {
    const quote = await ctx.uprintSessionPool.run(identity.uid, (adapter, connectionId) => {
      if (job.connectionId !== connectionId) throw new ValidationError('Your UPrint account changed. Choose a printer again.', 409);
      return adapter.quoteDirect(job.recordId, body);
    });
    await ctx.rtdb.transaction(path, current => {
      if (current?.direct?.state !== 'preparing' || current.status !== 'reserved') {
        throw new ValidationError('This print request is no longer active.', 409);
      }
      return { ...current, price: quote.cost, expectedCost: quote.cost, uprintEstimate: quote.cost,
        unitPrice: quote.cost / (current.pages * current.copies),
        direct: { ...current.direct, state: 'quoted', printer: quote.printer, cost: quote.cost } };
    });
    await ctx.rtdb.transaction('openJobs/' + job.jobId, current => current
      ? { ...current, price: quote.cost, expectedCost: quote.cost } : undefined);
    audit.scheduleTask(ctx, audit.updatePrintJobStatus(ctx, job.jobId, {
      quotedCost: quote.cost, unitPrice: quote.cost / (job.pages * job.copies),
    }));
    return json({ ok: true, jobId: job.jobId, printer: quote.printer, cost: quote.cost, copies: job.copies, color: job.color });
  } catch (err) {
    // A disconnected browser can leave a staged record. Normal queue expiry
    // also cleans it up if this best-effort cancellation cannot reach UPrint.
    await ctx.printService.cancelPrint(ctx, identity, job.jobId).catch(() => {});
    throw err;
  }
}

async function confirmDirect(request, ctx) {
  const { identity } = await directUser(request, ctx);
  const body = await request.json().catch(() => null);
  if (body?.confirmed !== true || typeof body.jobId !== 'string' || !/^[a-z0-9]{7,32}$/i.test(body.jobId)) {
    throw new ValidationError('Review and confirm this print first.');
  }
  const path = 'jobs/' + identity.uid + '/' + body.jobId;
  const job = await ctx.rtdb.get(path);
  const direct = job?.direct;
  if (!direct?.printer) throw new ValidationError('Direct print request not found.', 404);
  if (direct.cost !== body.cost || direct.printer.printerId !== body.printerId || direct.printer.outletId !== body.outletId) {
    throw new ValidationError('Review the selected printer and price again.', 409);
  }
  if (direct.state === 'sent') return json({ ok: true, status: 'sent' });
  if (direct.state !== 'quoted') throw new ValidationError('This request is no longer awaiting confirmation. Check UPrint for its status.', 409);
  return ctx.uprintSessionPool.run(identity.uid, async (adapter, connectionId) => {
    if (direct.connectionId !== connectionId) throw new ValidationError('Your UPrint connection changed. Start a new review.', 409);
    const quote = await adapter.quoteDirect(job.recordId, direct.printer);
    if (quote.cost !== direct.cost) throw new ValidationError('The kiosk price changed. Close this review and request a new price.', 409);
    // Claim before the external side effect, including across Worker isolates.
    // A lost response leaves the claim in place for reconciliation by filename.
    await ctx.rtdb.transaction(path, current => {
      if (current?.status !== 'reserved' || current.direct?.state !== 'quoted' || current.expiresAt <= Date.now()) {
        throw new ValidationError('This print request has expired or was already handled.', 409);
      }
      return { ...current, direct: { ...current.direct, state: 'sending' } };
    });
    try {
      await adapter.dispatchDirect(job.recordId, quote, body.savePrinter === true);
    } catch (err) {
      if (err.code === 'KIOSK_LOCKED') {
        await ctx.rtdb.patch(path + '/direct', { state: 'quoted' });
        throw err;
      }
      throw new ProviderError('Delivery is unconfirmed. Check the kiosk or your UPrint history before starting another print.', 502, { code: 'DIRECT_DELIVERY_UNKNOWN' });
    }
    const changes = { [path + '/direct/state']: 'sent' };
    if (body.savePrinter === true) {
      changes['directPrinterPreferences/' + identity.uid] = {
        email: adapter.email, selection: { printerId: body.printerId, outletId: body.outletId },
      };
    }
    await ctx.rtdb.patch('', changes);
    eventContext(ctx, { identity, request, uprintEmail: adapter.email }).emit(EventType.PRINT_DIRECT_SENT, {
      jobId: body.jobId, uprintRecordId: job.recordId, expectedCost: quote.cost,
      metadata: { printerId: quote.printer.printerId, outlet: quote.printer.outletName },
    });
    return json({ ok: true, status: 'sent' });
  });
}

module.exports = { listPrinters, prepareDirect, confirmDirect };
