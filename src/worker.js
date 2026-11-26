/**
 * src/worker.js — Cloudflare Worker entry point (production runtime).
 * -----------------------------------------------------------------------------
 * Deliberately thin. Every route, every rule about money, and the reconciler all
 * live in lib/api.js so that this and server.js (local dev) cannot drift.
 *
 * Two entry points:
 *   fetch()     — API routes, then static assets from public/
 *   scheduled() — the Cron Trigger that asks UprintBD which submitted jobs have
 *                 actually printed, and records the outcome. Since v2.1.0 the
 *                 student's own UprintBD account is charged at submission, so
 *                 this pass moves no money — it only closes the loop on status.
 */

import api from '../lib/api.js';

const { createContext, handleApi, reconcile, json } = api;

// One context per isolate: it caches the OAuth access token, the imported RSA
// key, and the per-student UprintBD session pool. Rebuilding those per request
// would blow the CPU budget and hammer UprintBD's login endpoint.
let cached = null;
function contextFor(env, workerCtx = null) {
  if (!cached || cached.env !== env) {
    cached = createContext(env, workerCtx);
  } else if (workerCtx) {
    cached.workerCtx = workerCtx;
  }
  return cached;
}

export default {
  async fetch(request, env, ctx) {
    const context = contextFor(env, ctx);

    const apiResponse = await handleApi(request, context);
    if (apiResponse) return apiResponse;

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('LabDDB UprintBD bridge', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },

  /**
   * Cron Trigger. Asks UprintBD which of the open jobs actually printed and
   * writes the answer to each job record (§11 step 15). No money moves here —
   * UprintBD charged the student's own account at submission time.
   *
   * Errors are logged rather than thrown: a failed pass must simply be retried a
   * minute later, and jobs stay open in the meantime.
   */
  async scheduled(event, env, ctx) {
    const context = contextFor(env, ctx);
    try {
      // The whole context, not a hand-picked subset: the reconciler now walks
      // each student's own UprintBD session and needs the pool to do it.
      const summary = await reconcile(context, { reason: 'cron' });
      console.log(
        `[cron] open=${summary.openJobs} users=${summary.usersReached}/${summary.users} ` +
          `printed=${summary.settled} expired=${summary.expired} failed=${summary.failed}` +
          (summary.skipped ? ' (skipped: lock held)' : '') +
          (summary.errors.length ? ` errors=${summary.errors.length}` : '')
      );
    } catch (err) {
      console.error('[cron] reconcile failed:', err && err.stack ? err.stack : err);
    }
  },
};
