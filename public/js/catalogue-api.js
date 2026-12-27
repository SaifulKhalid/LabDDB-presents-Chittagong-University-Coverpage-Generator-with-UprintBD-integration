/* =============================================================================
   catalogue-api.js — the course catalogue, read from the LabDDB core API.
   -----------------------------------------------------------------------------
   The cover-page generators used to read cvr3_courses straight out of the
   lddb-demo Realtime Database, and the admin page wrote back to it. The
   catalogue now lives in the shared LabDDB database, so every read and write
   goes through core-api:

     GET  /api/academic/catalogue      the whole catalogue, legacy-shaped
     GET  /api/academic/students       one roll -> name, exact match only
     POST /api/tools/pitch/coverpage   anonymous usage counter tick
     *    /api/admin/academic/...      catalogue writes, signed-in accounts

   The payload keeps the shape the generators already understand, so page code
   did not have to change: an object keyed by course code, experiments as an
   array, assignments as an object keyed by id.

   Loaded after labddb-config.js on every page that needs the catalogue.
   ============================================================================= */
(function (global) {
  'use strict';

  var LabDDB = global.LabDDB = global.LabDDB || {};

  var API_BASE = (global.LABDDB_API_BASE || 'https://api.labddb.tech').replace(/\/$/, '');
  var CACHE_KEY = 'cvr3_courses_cache';
  var CACHE_MS = 60000;

  var memo = null;
  var inflight = null;

  function url(path) {
    return API_BASE + path;
  }

  function getJson(path) {
    return fetch(url(path), { method: 'GET', headers: { Accept: 'application/json' } })
      .then(function (res) {
        if (!res.ok) throw new Error('catalogue request failed with ' + res.status);
        return res.json();
      });
  }

  /** Cached copy of the last good catalogue, so a cold API still renders. */
  function readCache() {
    try {
      var raw = global.localStorage.getItem(CACHE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function writeCache(courses) {
    try {
      global.localStorage.setItem(CACHE_KEY, JSON.stringify(courses));
    } catch (_) {}
  }

  // The v1 site kept its own cover counter in the legacy RTDB. The shared API
  // counter started at zero, so the footer looked like a brand-new product.
  // Read the legacy number (public read, CORS-enabled) and add it to the API
  // count. Cached in localStorage so a slow RTDB never blocks the badge.
  var LEGACY_COUNT_KEY = 'cvr3_legacy_cover_count';
  var legacyCount = null;

  function legacyCountUrl() {
    var cfg = LabDDB.dataConfig;
    var base = (cfg && cfg.databaseURL) ? cfg.databaseURL : 'https://lddb-demo-default-rtdb.firebaseio.com';
    return String(base).replace(/\/$/, '') + '/cvr3_meta/stats/coverpageCount.json';
  }

  function cachedLegacyCount() {
    if (legacyCount != null) return legacyCount;
    try {
      var raw = global.localStorage.getItem(LEGACY_COUNT_KEY);
      if (raw != null && raw !== '' && !isNaN(Number(raw))) legacyCount = Number(raw);
    } catch (_) {}
    return legacyCount;
  }

  function loadLegacyCount() {
    var cached = cachedLegacyCount();
    return fetch(legacyCountUrl(), { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (v) {
        if (v != null && !isNaN(Number(v))) {
          legacyCount = Number(v);
          try { global.localStorage.setItem(LEGACY_COUNT_KEY, String(legacyCount)); } catch (_) {}
        }
        return legacyCount || 0;
      })
      .catch(function () { return cached || 0; });
  }

  /**
   * The whole catalogue as { courses, counters }.
   * Memoised for a minute and shared across concurrent callers, so four
   * generators open in four tabs cost one request each, not four.
   */
  function load(options) {
    var fresh = options && options.fresh;
    if (!fresh && memo && Date.now() - memo.at < CACHE_MS) {
      return Promise.resolve(memo.data);
    }
    if (inflight) return inflight;
    inflight = getJson('/api/academic/catalogue')
      .then(function (body) {
        var data = { courses: body.courses || {}, counters: body.counters || {} };
        return loadLegacyCount().then(function (legacy) {
          data.counters.legacy = legacy;
          memo = { at: Date.now(), data: data };
          writeCache(data.courses);
          inflight = null;
          return data;
        });
      })
      .catch(function (err) {
        inflight = null;
        var cached = readCache();
        if (cached) {
          return { courses: cached, counters: (memo && memo.data.counters) || {}, stale: true };
        }
        throw err;
      });
    return inflight;
  }

  /** Course maps callbacks that expect a Firebase-style snapshot. */
  function onCourses(callback, onError) {
    return load()
      .then(function (data) {
        callback(data.courses, { val: function () { return data.courses; } });
      })
      .catch(function (err) {
        if (onError) onError(err);
      });
  }

  /** The cover-page usage badge: API count + the legacy v1 count. */
  function coverCount() {
    var counters = (memo && memo.data && memo.data.counters) || {};
    var api = Number(counters.coverpage) || 0;
    var legacy = counters.legacy;
    if (legacy == null) legacy = cachedLegacyCount();
    return api + (Number(legacy) || 0);
  }

  /** One anonymous usage tick. Fire and forget by design. */
  function bumpCover() {
    try {
      fetch(url('/api/tools/pitch/coverpage'), { method: 'POST', keepalive: true })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (body) {
          if (body && memo && memo.data.counters) memo.data.counters.coverpage = body.coverpage;
        })
        .catch(function () {});
    } catch (_) {}
  }

  /**
   * Exact-roll lookup. The API refuses wildcards on purpose: this returns one
   * student or null, never a list. Fields: roll, full_name, session_label,
   * department_code, department_name.
   */
  function student(roll) {
    var value = String(roll == null ? '' : roll).trim();
    if (!value) return Promise.resolve(null);
    return getJson('/api/academic/students?roll=' + encodeURIComponent(value))
      .then(function (body) {
        var row = body.student;
        if (!row) return null;
        // Legacy field names, because the templates already read these.
        return {
          studentId: row.roll,
          fullName: row.full_name,
          session: row.session_label || '',
          department: row.department_name || '',
          departmentCode: row.department_code || '',
          roll: row.roll,
        };
      })
      .catch(function () { return null; });
  }

  /** Department list for the admin forms: code and display name. */
  function departments() {
    return getJson('/api/academic/departments')
      .then(function (body) { return body.departments || []; })
      .catch(function () { return []; });
  }

  LabDDB.catalogueApi = {
    base: API_BASE,
    load: load,
    onCourses: onCourses,
    coverCount: coverCount,
    bumpCover: bumpCover,
    student: student,
    departments: departments,
  };
})(typeof window !== 'undefined' ? window : this);
