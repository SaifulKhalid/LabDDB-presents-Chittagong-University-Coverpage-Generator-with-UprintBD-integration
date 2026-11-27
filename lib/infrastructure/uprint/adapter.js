/**
 * lib/infrastructure/uprint/adapter.js — UprintBD web scraping provider adapter.
 * -----------------------------------------------------------------------------
 * Implements the PrintProvider interface by driving UprintBD's web interface.
 *
 * v2.1.0 — ONE ADAPTER PER USER (MASTER SPEC §14).
 *
 * In v2.0.0 exactly one adapter existed per isolate, holding the institutional
 * account's cookies, and `SessionQueue` serialized every student's print through
 * it. That serialization was not arbitrary: UprintBD's upload step answers with
 * a 302 whose Location carries the record id, and the CSRF token for the
 * following `accept_print_info` call is read back out of the shared cookie jar.
 * Two interleaved uploads through one jar can cross their record ids — which is
 * exactly the `Session A → Job B` failure §14 forbids.
 *
 * The fix is not to drop the queue. Each user now gets their own adapter with
 * its own `CookieJar` and its own `SessionQueue`, so the invariant the queue
 * protects (one in-flight upload per cookie jar) still holds, while two students
 * printing at once no longer wait on each other. Per-user serialization is
 * strictly more correct than global serialization here, and it is what makes
 * `Session A → Account A → Job A` structural rather than hoped-for.
 *
 * Session reuse (§7: "Prefer a reusable authenticated session/token mechanism
 * over repeated password submission") is supported through `restoreSession()` /
 * `exportSession()`. The caller seals that state at rest; this module only ever
 * holds it in memory, and never logs it.
 */

'use strict';

const { PrintProvider } = require('../../domain/print-provider.js');
const { ProviderError } = require('../../domain/errors.js');
const { countPdfPages } = require('../../domain/pricing.js');
const { CookieJar } = require('./cookie-jar.js');
const { SessionQueue } = require('./session-queue.js');
const {
  extractCsrfInput,
  cellText,
  parseBalance,
  uploadIdFromLocation,
  checkoutRecordId,
  parseDashboardJob,
  parseQueuedRecordIds,
  parsePrintHistory,
  dhakaDate,
} = require('./parsers.js');

const DEFAULT_BASE_URL = 'https://uprintbd.com';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/125.0 Safari/537.36';

/**
 * The unit prices UprintBD itself applies, and the ones this adapter declares in
 * `total_cost` on every submission. §13 forbids inventing a new pricing model,
 * so these are exported rather than module-private: the print service quotes the
 * student the same number that is sent upstream, instead of a second figure
 * derived from LabDDB's old `config/pricing` node.
 */
const { mono: UNIT_PRICE_MONO, color: UNIT_PRICE_COLOR } = require('../../domain/pricing.js').DEFAULT_PRICING;
const REQUEST_TIMEOUT_MS = 15000;

/** How long a freshly-minted login is trusted without revalidation. */
const FRESH_LOGIN_MS = 8 * 60 * 1000;
/**
 * How long a *restored* session is trusted. Django's `sessionid` outlives our
 * 8-minute window by a wide margin, so a restored session is optimistically
 * reused and only re-authenticated when UprintBD actually bounces us to /login/.
 * That is the whole point of storing it: fewer password submissions (§7).
 */
const RESTORED_SESSION_MS = 12 * 60 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeFilename(name) {
  return String(name || 'Document.pdf')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_');
}

/**
 * The canonical cost of a print job, in taka.
 *
 * This is the number written into UprintBD's `total_cost` field, which means it
 * is also the number UprintBD debits from the student's own balance. §13's
 * "pages × copies × applicable unit price", unchanged from v2.0.0.
 */
function computeExpectedCost(pages, copies, color) {
  const p = Math.max(1, parseInt(pages, 10) || 1);
  const c = Math.max(1, parseInt(copies, 10) || 1);
  return p * c * (color ? UNIT_PRICE_COLOR : UNIT_PRICE_MONO);
}

/**
 * Did UprintBD just tell us we are not logged in?
 *
 * Every request runs with `redirect: 'manual'` (required so the uploader's 302
 * Location stays readable), so an expired session surfaces as a 302 to /login/
 * rather than as a rendered login page.
 */
function isLoginRedirect(res) {
  if (!res) return false;
  if (res.status !== 302 && res.status !== 301) return false;
  const location = res.headers.get('location') || '';
  return /\/login\/?(\?|$)/.test(location);
}

class UprintBDAdapter extends PrintProvider {
  /**
   * @param {object} config
   * @param {string} [config.email] UprintBD account email.
   * @param {string} [config.password] Plaintext password — held in memory only,
   *   for the duration of one request. Never logged, never returned.
   * @param {string} [config.baseUrl]
   * @param {object} [config.session] Previously exported session state.
   * @param {function} [config.onSessionChange] Called with fresh session state
   *   whenever a login succeeds, so the caller can re-seal it at rest.
   */
  constructor(config = {}) {
    super();
    this.email = config.email;
    this.password = config.password;
    this.baseUrl = config.baseUrl || DEFAULT_BASE_URL;
    this.jar = new CookieJar();
    this.queue = new SessionQueue();
    this.loggedInAt = 0;
    this.restored = false;
    this.onSessionChange = typeof config.onSessionChange === 'function' ? config.onSessionChange : null;
    /** Set when this adapter is the legacy institutional one (§10/§29). */
    this.fundingModel = config.fundingModel || 'USER_OWNED_UPRINT';

    if (config.session) this.restoreSession(config.session);
  }

  get csrf() {
    return this.jar.get('csrftoken');
  }

  /**
   * Load a previously exported session so this adapter can act without
   * resubmitting the password.
   */
  restoreSession(state) {
    if (!state || !state.cookies) return false;
    const { sessionid, csrftoken } = state.cookies;
    if (!sessionid) return false;
    this.jar.set('sessionid', sessionid);
    if (csrftoken) this.jar.set('csrftoken', csrftoken);
    this.loggedInAt = Number(state.loggedInAt) || Date.now();
    this.restored = true;
    return true;
  }

  /**
   * Export the minimum session state needed to resume later.
   *
   * Deliberately only two cookies — §16's "do not store unnecessary auth
   * material". The caller seals this before it touches storage.
   */
  exportSession() {
    const sessionid = this.jar.get('sessionid');
    if (!sessionid) return null;
    return {
      cookies: { sessionid, csrftoken: this.jar.get('csrftoken') || null },
      loggedInAt: this.loggedInAt,
    };
  }

  isFresh(maxAgeMs) {
    if (!this.jar.get('sessionid')) return false;
    const window = maxAgeMs != null ? maxAgeMs : this.restored ? RESTORED_SESSION_MS : FRESH_LOGIN_MS;
    return Date.now() - this.loggedInAt < window;
  }

  /** True once this adapter can act at all — either a session or a password. */
  get canAuthenticate() {
    return !!(this.jar.get('sessionid') || (this.email && this.password));
  }

  async fetchWithJar(url, opts = {}) {
    const headers = Object.assign(
      {
        'User-Agent': USER_AGENT,
        Accept: '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      opts.headers || {}
    );

    const cookieHeader = this.jar.header();
    if (cookieHeader) headers['Cookie'] = cookieHeader;

    let signal = opts.signal;
    if (!signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    }

    try {
      const res = await fetch(url, {
        method: opts.method || 'GET',
        headers,
        body: opts.body,
        redirect: 'manual',
        signal,
      });
      this.jar.absorb(res);
      return res;
    } catch (err) {
      const isTimeout = err.name === 'TimeoutError' || /timeout|abort/i.test(err.message);
      throw new ProviderError(
        `UprintBD request failed: ${isTimeout ? 'Network timeout after 15s' : err.message}`,
        502,
        { retryable: isTimeout, code: isTimeout ? 'UPRINT_TIMEOUT' : 'UPRINT_UNAVAILABLE' }
      );
    }
  }

  async authenticate() {
    if (!this.email || !this.password) {
      throw new ProviderError('UprintBD credentials are not configured.', 503, {
        code: 'UPRINT_NOT_CONNECTED',
      });
    }

    const base = this.baseUrl;
    // Start from a clean jar: a stale sessionid confuses Django's login view.
    this.jar.clear();
    const getRes = await this.fetchWithJar(`${base}/login/`);
    const loginHtml = await getRes.text();
    const formToken = extractCsrfInput(loginHtml) || this.csrf;
    if (!formToken) {
      throw new ProviderError('Could not extract CSRF token from UprintBD login page.', 502, {
        code: 'UPRINT_CSRF_FAILURE',
      });
    }

    const body = new URLSearchParams({
      csrfmiddlewaretoken: formToken,
      email: this.email,
      password: this.password,
    }).toString();

    const postRes = await this.fetchWithJar(`${base}/login/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: base,
        Referer: `${base}/login/`,
      },
      body,
    });

    if (!this.jar.get('sessionid')) {
      // Note the absence of any credential in this message: it is surfaced to
      // the user and written to the audit trail (§17, §20).
      throw new ProviderError(
        'UprintBD rejected those credentials. Check the email and password.',
        401,
        { code: 'UPRINT_AUTH_FAILED' }
      );
    }
    this.loggedInAt = Date.now();
    this.restored = false;

    if (this.onSessionChange) {
      try {
        await this.onSessionChange(this.exportSession());
      } catch (_) {
        // Persisting the session is an optimisation, never a correctness
        // requirement — the next request can always log in again.
      }
    }
    return true;
  }

  async ensureLogin() {
    if (!this.isFresh()) {
      await this.authenticate();
    }
    return true;
  }

  /**
   * A GET/POST that guarantees an authenticated context.
   *
   * If UprintBD bounces the request to /login/ — the signature of a session that
   * expired server-side — re-authenticate once from the stored password and
   * retry. This is what lets a restored session be reused optimistically without
   * risking a silently-unauthenticated scrape.
   */
  async fetchAuthed(url, opts = {}, _retried = false) {
    await this.ensureLogin();
    const res = await this.fetchWithJar(url, opts);

    if (isLoginRedirect(res) && !_retried) {
      if (!this.email || !this.password) {
        throw new ProviderError('Your UprintBD session has expired.', 401, {
          code: 'UPRINT_SESSION_EXPIRED',
        });
      }
      this.loggedInAt = 0;
      this.restored = false;
      await this.authenticate();
      return this.fetchAuthed(url, opts, true);
    }

    if (isLoginRedirect(res)) {
      throw new ProviderError('Your UprintBD session has expired.', 401, {
        code: 'UPRINT_SESSION_EXPIRED',
      });
    }
    return res;
  }

  /**
   * Upload and queue a print request, serialized on this adapter's own queue.
   *
   * Because the jar is per-user, "serialized" now means serialized per account
   * rather than across the whole service. Kept as the public entry point so
   * every existing caller keeps INV-13 for free.
   *
   * Callers that are *already* running inside this adapter's queue (the session
   * pool's `runSerialized`) must call `submitJob()` instead — re-entering the
   * same `SessionQueue` would deadlock, since the inner task would wait on a
   * chain that includes its own caller.
   */
  async uploadAndQueue(pdfBytes, options = {}) {
    return this.queue.enqueue(() => this.submitJob(pdfBytes, options));
  }

  /**
   * The upload → record id → options → OTP sequence itself.
   *
   * NOT serialized. Safe only when the caller already holds this adapter's
   * queue. Every step below shares one cookie jar, and `accept_print_info` reads
   * its CSRF token back out of that jar, which is precisely why the sequence
   * must not interleave with another request for the same account.
   */
  async submitJob(pdfBytes, options = {}) {
    const base = this.baseUrl;
    const filename = sanitizeFilename(options.filename || 'coverpage.pdf');
    const copies = Math.max(1, Math.min(99, parseInt(options.copies, 10) || 1));
    const color = !!options.color;

    // 1. Get dashboard for fresh CSRF token
    const dashRes = await this.fetchAuthed(`${base}/uprint/dashboard/`);
    const dashHtml = await dashRes.text();
    const uploadToken = extractCsrfInput(dashHtml) || this.csrf;

    // 2. Upload PDF
    const form = new FormData();
    form.append('csrfmiddlewaretoken', uploadToken);
    form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), filename);

    const upRes = await this.fetchWithJar(`${base}/uprint/uploader/`, {
      method: 'POST',
      headers: {
        Origin: base,
        Referer: `${base}/uprint/dashboard/`,
      },
      body: form,
    });

    const location = upRes.headers.get('location') || '';
    const uploadId = uploadIdFromLocation(location, base);
    if (upRes.status < 300 || upRes.status >= 400 || !uploadId) {
      // A redirect to /login/ here means the session died between the dashboard
      // fetch and the upload. Surface it as such rather than as a generic
      // protocol failure, so the caller can prompt a reconnect.
      if (isLoginRedirect(upRes)) {
        throw new ProviderError('Your UprintBD session has expired.', 401, {
          code: 'UPRINT_SESSION_EXPIRED',
        });
      }
      throw new ProviderError(
        `Upload did not return a record id (HTTP ${upRes.status}).`,
        502,
        { code: 'UPRINT_UNEXPECTED_REDIRECT' }
      );
    }

    // 3. Accept options
    const pages = countPdfPages(pdfBytes);
    const totalCost = computeExpectedCost(pages, copies, color);

    const payload = {
      total_copies: copies,
      total_cost: totalCost,
      pages: 'all',
      no_of_page: pages,
      duplex_option: 'one-sided',
      print_progress_status: 'In Queue',
      colorMode: color ? 'COLOR' : 'MONO',
      layout: 'portrait',
      paperSize: 'A4',
      scale: 'false',
      pagesPerSheet: 1,
      watermarkOption: 'no_watermark',
    };

    const acceptRes = await this.fetchWithJar(`${base}/uprint/accept_print_info/${uploadId}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-CSRFToken': this.csrf,
        'X-Requested-With': 'XMLHttpRequest',
        Origin: base,
        Referer: `${base}/uprint/set_options/${uploadId}/`,
      },
      body: JSON.stringify(payload),
    });

    const checkout = acceptRes.ok ? await acceptRes.json().catch(() => null) : null;
    const recordId = checkoutRecordId(checkout, uploadId);
    if (!recordId) {
      throw new ProviderError(
        `UprintBD checkout did not return a queue ID (HTTP ${acceptRes.status}).`,
        502,
        { code: 'UPRINT_PROTOCOL_FAILURE' }
      );
    }

    // Direct checkout uses this queue record as its file_id.
    if (options.forDirect) return { recordId, cost: totalCost };

    // 4. Scrape OTP with quick backoff retry
    let otpResult;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(900);
      otpResult = await this.retrieveOtp(recordId).catch(() => null);
      if (otpResult && otpResult.otp) break;
    }

    if (!otpResult || !otpResult.otp) {
      throw new ProviderError(
        `Job ${recordId} was queued at UprintBD, but no OTP appeared on the dashboard.`,
        502,
        { code: 'UPRINT_OTP_RETRIEVAL_FAILED', recordId }
      );
    }

    return {
      ok: true,
      recordId,
      otp: otpResult.otp,
      filename,
      pages,
      copies,
      color,
      cost: totalCost,
      currency: 'BDT',
      validForSeconds: otpResult.validForSeconds || 3600,
    };
  }

  async retrieveOtp(recordId) {
    const base = this.baseUrl;
    const res = await this.fetchAuthed(`${base}/uprint/dashboard/`);
    const html = await res.text();

    return parseDashboardJob(html, recordId);
  }

  async directDashboard() {
    const res = await this.fetchAuthed(this.baseUrl + '/uprint/dashboard/');
    const html = await res.text();
    const select = html.match(/<select\b[^>]*\bid=["']modal_outlet_selection["'][^>]*>([\s\S]*?)<\/select>/i);
    const userId = html.match(/<input\b[^>]*\bid=["']user_id["'][^>]*\bvalue=["'](\d+)["']/i);
    if (!res.ok || !select || !userId) throw new ProviderError('UPrint’s printer directory is unavailable.');
    const outlets = [];
    for (const option of select[1].matchAll(/<option\b[^>]*\bvalue=["']([^"']+)["'][^>]*>([\s\S]*?)<\/option>/gi)) {
      outlets.push({ id: cellText(option[1]), name: cellText(option[2]) });
    }
    return { outlets, userId: userId[1] };
  }

  async directPrinters(outlet) {
    const res = await this.fetchAuthed(this.baseUrl + '/uprint/fetch_outlet_data/?outlet_id=' + encodeURIComponent(outlet.id), {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    const data = res.ok && await res.json().catch(() => null);
    if (!data || !Array.isArray(data.options)) throw new ProviderError('UPrint could not load the printers at ' + outlet.name + '.');
    return data.options.filter(p => p.kiosk_id != null).map(p => ({
      outletId: outlet.id, outletName: outlet.name, printerId: String(p.kiosk_id),
      name: String(p.kiosk_name || p.kiosk_id), online: p.status === 'Device Online',
    }));
  }

  async directForm(path, fields) {
    // The final print command must never be automatically replayed.
    const res = await this.fetchWithJar(this.baseUrl + '/uprint/' + path + '/', {
      method: 'POST',
      headers: { Origin: this.baseUrl, Referer: this.baseUrl + '/uprint/dashboard/',
        'X-CSRFToken': this.csrf, 'X-Requested-With': 'XMLHttpRequest' },
      body: new URLSearchParams({ ...fields, csrfmiddlewaretoken: this.csrf }),
    });
    const data = res.ok && await res.json().catch(() => null);
    if (!data || typeof data !== 'object') throw new ProviderError('UPrint did not return a checkout response.');
    return data;
  }

  async quoteDirect(recordId, selection) {
    const { outlets, userId } = await this.directDashboard();
    const outlet = outlets.find(o => o.id === selection.outletId);
    const printers = outlet ? await this.directPrinters(outlet) : [];
    const printer = printers.find(p => p.printerId === selection.printerId && p.online);
    if (!printer) throw new ProviderError('The selected printer is unavailable. Choose another printer.', 409);
    const data = await this.directForm('printer_selected', {
      file_id: recordId, outlet_id: outlet.id, printer_id: printer.printerId,
    });
    if (data.status === 'insufficient_balance') throw new ProviderError('Your UPrint balance is too low for this printer.', 402);
    if (data.status === 'unsupported_color') throw new ProviderError('This printer supports black and white only.', 409);
    const cost = Number(data.cost);
    if (data.status !== 'ready_to_print' || data.cost == null || String(data.cost).trim() === '' || !Number.isFinite(cost) || cost < 0) {
      throw new ProviderError('UPrint could not confirm this printer’s availability and price.', 409);
    }
    return { printer, userId, cost };
  }

  async dispatchDirect(recordId, quote, savePrinter) {
    const data = await this.directForm('direct_print_request', {
      file_id: recordId, outlet_id: quote.printer.outletId, printer_id: quote.printer.printerId,
      user_id: quote.userId, total_cost: quote.cost, set_as_default: savePrinter, print_source: 'direct',
    });
    if (data.status === 'kiosk_locked') {
      throw new ProviderError('The printer became unavailable. No command was accepted.', 409, { code: 'KIOSK_LOCKED' });
    }
    if (!['already_processing', 'success', 'ok', 'sent', 'processing'].includes(String(data.status).toLowerCase()) &&
        data.estimate_printing_time == null) throw new ProviderError('UPrint did not confirm the print command.');
  }

  async getPrintHistory(filters = {}) {
    const base = this.baseUrl;
    let url = `${base}/uprint/print_history/`;

    if (filters.sinceMs || filters.startDate) {
      const start = filters.startDate || dhakaDate(filters.sinceMs);
      const end = filters.endDate || dhakaDate(Date.now());
      url += `?start_date=${encodeURIComponent(start)}&end_date=${encodeURIComponent(end)}`;
    }

    const res = await this.fetchAuthed(url);
    if (!res.ok) throw new ProviderError('UPrint print history is unavailable.', 502);
    const html = await res.text();
    if (!html.includes('userPrintHistoryDataTable')) throw new ProviderError('UPrint print history could not be read.', 502);
    return parsePrintHistory(html);
  }

  async getQueuedRecordIds() {
    const res = await this.fetchAuthed(`${this.baseUrl}/uprint/dashboard/`);
    const html = await res.text();
    if (!res.ok || !html.includes('uploadForm')) throw new ProviderError('UPrint queue is unavailable.', 502);
    return parseQueuedRecordIds(html);
  }

  async deletePrintRequest(recordId) {
    if (!recordId) return true;
    const base = this.baseUrl;
    const url = `${base}/uprint/delete_print_request/${recordId}/?file_id=${recordId}`;

    const res = await this.fetchAuthed(url);
    return res.status === 200 || res.status === 302;
  }

  /**
   * This account's balance, in taka.
   *
   * v2.1.0 note: "this account" means the account whose credentials this
   * adapter instance holds — the student's own. §12 forbids ever substituting a
   * LabDDB wallet figure for this number.
   */
  async getAccountBalance() {
    const res = await this.fetchAuthed(`${this.baseUrl}/uprint/dashboard/`);
    const balance = res.ok ? parseBalance(await res.text()) : null;
    if (balance === null) {
      throw new ProviderError('UprintBD did not return an account balance.', 502, {
        code: 'UPRINT_PROTOCOL_FAILURE',
      });
    }
    return balance;
  }

  /** §14 alias. */
  async getBalance() {
    return this.getAccountBalance();
  }

  /** §14 alias. */
  async login() {
    return this.authenticate();
  }

  /** §14 alias. */
  async createPrintJob(pdfBytes, options = {}) {
    return this.uploadAndQueue(pdfBytes, options);
  }

  /** §14 alias. */
  async getOtp(recordId) {
    return this.retrieveOtp(recordId);
  }

  /**
   * Identity + balance for this account, in one dashboard scrape.
   * Used by the Settings panel (§6) and the connect flow.
   */
  async getAccount() {
    return {
      email: this.email || null,
      balance: await this.getAccountBalance(),
      checkedAt: Date.now(),
    };
  }

  /**
   * Where a submitted job currently stands (§11 step 15).
   *
   * Two sources, because UprintBD exposes no single status endpoint:
   *
   *   - The dashboard still listing the record id means the OTP is live and the
   *     job is waiting at the kiosk.
   *   - Print history is keyed by *filename*, not record id — the scraped rows
   *     carry no id at all. That is why v2.0.0 mints `uniqueFilename(base, jobId)`
   *     and indexes it: the filename is the only join key UprintBD gives us
   *     between a job we submitted and a job that actually printed. Removing
   *     that scheme would break completion detection entirely.
   *
   * @param {object} ref
   * @param {string} ref.recordId
   * @param {string} [ref.filename] The unique filename the job was uploaded as.
   */
  async getPrintStatus(ref = {}) {
    const recordId = ref && ref.recordId != null ? String(ref.recordId) : null;
    const filename = ref && ref.filename ? String(ref.filename) : null;
    if (!recordId && !filename) return { status: 'unknown', recordId: null };

    if (recordId) {
      const queued = await this.getQueuedRecordIds();
      if (queued && typeof queued.has === 'function' && queued.has(recordId)) {
        return { status: 'queued', recordId };
      }
    }

    if (filename) {
      const history = await this.getPrintHistory({ sinceMs: Date.now() - 7 * 24 * 3600 * 1000 });
      const match = (history || []).find((row) => row.filename === filename);
      if (match) {
        return {
          status: 'completed',
          recordId,
          actualCost: match.cost != null ? match.cost : null,
          filename: match.filename,
          deviceId: match.deviceId || null,
          printedAt: match.dateTime || null,
        };
      }
    }

    // Left the queue without appearing in history: either too recent for the
    // history table to have caught up, or deleted. INV-7 applies — no history
    // means no decision, so the caller must not treat this as "printed".
    return { status: 'gone', recordId };
  }
}

module.exports = {
  UprintBDAdapter,
  sanitizeFilename,
  computeExpectedCost,
  isLoginRedirect,
  UNIT_PRICE_MONO,
  UNIT_PRICE_COLOR,
  DEFAULT_BASE_URL,
};
