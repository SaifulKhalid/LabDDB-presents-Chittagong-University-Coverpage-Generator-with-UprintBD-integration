/* =============================================================================
   uprint.js — UprintBD Kiosk Bridge Client & Interactive OTP Modal
   Native-feeling Mobile Bottom Sheet, Real-time Timers, History Drawer & Toasts
   -----------------------------------------------------------------------------
   One shared print flow lives here: Uprint.requestPrint(). All four generator
   pages call it, so the auth gate, the money rules and the modal states exist in
   exactly one place. A page only has to say *what* to print.
   ============================================================================= */
(function (global) {
  'use strict';

  // The bridge is same-origin in the demo. Override for a hosted bridge, e.g.
  // window.UPRINT_BRIDGE_URL = 'https://bridge.labddb.app';
  var BRIDGE = (global.UPRINT_BRIDGE_URL || '').replace(/\/$/, '');

  function api(path) {
    return BRIDGE + path;
  }

  /** LabDDB.auth, once labddb-auth.js has loaded. Absent on pages without it. */
  function auth() {
    return global.LabDDB && global.LabDDB.auth ? global.LabDDB.auth : null;
  }

  function pricing() {
    return (global.LabDDB && global.LabDDB.pricing) || { mono: 3, color: 5, currency: 'BDT' };
  }

  /** Render a DOM element to an A4 PDF and return a base64 string (no prefix). */
  function elementToPdfBase64(el) {
    return new Promise(function (resolve, reject) {
      if (!global.html2canvas || !global.jspdf) {
        reject(new Error('PDF libraries not loaded.'));
        return;
      }

      // Create an unscaled offscreen wrapper to completely isolate rendering
      // from any ancestor CSS transforms (like .preview-scale-wrapper)
      var wrapper = document.createElement('div');
      wrapper.style.cssText =
        'position: fixed !important; left: -99999px !important; top: 0 !important;' +
        'width: 794px !important; height: 1123px !important; min-height: 1123px !important;' +
        'margin: 0 !important; padding: 0 !important; transform: none !important;' +
        'background: #ffffff !important; z-index: -99999 !important; overflow: hidden !important;';

      var clone = el.cloneNode(true);
      clone.classList.remove('editing');
      clone.querySelectorAll('[contenteditable]').forEach(function (n) {
        n.removeAttribute('contenteditable');
      });

      // Force exact A4 dimensions at standard 96 DPI (794px × 1123px)
      clone.style.cssText =
        'width: 794px !important; height: 1123px !important; min-height: 1123px !important;' +
        'max-height: 1123px !important; transform: none !important; margin: 0 !important;' +
        'box-sizing: border-box !important; box-shadow: none !important; background: #ffffff !important;';

      wrapper.appendChild(clone);
      document.body.appendChild(wrapper);

      // Give browser one frame to layout and resolve fonts/images
      setTimeout(function () {
        global
          .html2canvas(clone, {
            scale: 2,
            useCORS: true,
            backgroundColor: '#ffffff',
            logging: false,
            width: 794,
            height: 1123,
            windowWidth: 794,
            windowHeight: 1123,
            scrollX: 0,
            scrollY: 0,
          })
          .then(function (canvas) {
            if (wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);

            var img = canvas.toDataURL('image/jpeg', 0.98);
            var pdf = new global.jspdf.jsPDF({
              orientation: 'portrait',
              unit: 'mm',
              format: 'a4',
              compress: true,
            });

            // Exact 1:1 A4 mapping — 12mm margins and double border are built into the canvas
            pdf.addImage(img, 'JPEG', 0, 0, 210, 297, undefined, 'FAST');

            var uri = pdf.output('datauristring'); // data:application/pdf;base64,....
            resolve(uri.split(',').pop());
          })
          .catch(function (err) {
            if (wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
            reject(err);
          });
      }, 100);
    });
  }

  /** POST the PDF to the bridge and resolve with { otp, cost, ... }. */
  function requestOtp(pdfBase64, meta) {
    var payload = JSON.stringify({
      pdfBase64: pdfBase64,
      filename: meta.filename || 'CoverPage.pdf',
      copies: meta.copies || 1,
      color: !!meta.color,
      clientJobId: meta.clientJobId || null,
      meta: {
        tool: meta.tool || '',
        title: meta.title || '',
        courseCode: meta.courseCode || '',
        roll: meta.roll || '',
      },
    });

    // Signed-in path: LabDDB.auth.fetch attaches the Firebase ID token and
    // retries once with a fresh one if it expired while the page was open.
    var a = auth();
    if (a && a.user) return a.fetch('/api/print', { method: 'POST', body: payload });

    return Promise.reject(Object.assign(new Error('Sign in to request a kiosk code.'), { status: 401 }));
  }

  /**
   * Generates a standardized coverpage filename:
   * Format: LabDDB_[Dept]_[course code]_[exp/assignment no]_Roll.pdf
   * Example: LabDDB_EEE_417_03_24702008.pdf
   */
  function formatCoverFilename(dept, courseCode, expOrAssignmentNo, roll) {
    var d = String(dept || '').trim();
    var c = String(courseCode || '').trim();

    // 1. Dept abbreviation & Course Code Number
    var deptFromCode = '';
    var numFromCode = '';
    var codeMatch = c.match(/^([A-Za-z]+)[\s_-]*([0-9]+[A-Za-z]*)$/);
    if (codeMatch) {
      deptFromCode = codeMatch[1].toUpperCase();
      numFromCode = codeMatch[2];
    } else {
      var numMatch = c.match(/(\d+[A-Za-z]*)/);
      if (numMatch) {
        numFromCode = numMatch[1];
      } else {
        numFromCode = c.replace(/[^A-Za-z0-9]/g, '');
      }
    }

    var finalDept = '';
    if (deptFromCode) {
      finalDept = deptFromCode;
    } else if (d) {
      var cleanD = d.replace(/Dept\.?\s*(of)?/i, '').trim();
      var alphaOnly = cleanD.replace(/[^A-Za-z]/g, '');
      if (alphaOnly.length >= 2 && alphaOnly.length <= 5 && /^[A-Z]+$/.test(alphaOnly)) {
        finalDept = alphaOnly;
      } else {
        var words = cleanD.replace(/department|dept\.?|of|and|the|engineering/gi, ' ').trim().split(/[\s-]+/);
        var letters = words.map(function (w) { return w.charAt(0).toUpperCase(); }).filter(function (l) { return /[A-Z]/.test(l); });
        finalDept = letters.join('');
      }
    }
    if (!finalDept) finalDept = 'EEE';

    var finalCode = numFromCode || '417';

    // 2. Format exp / assignment number
    var noStr = String(expOrAssignmentNo || '').trim();
    var numOnly = noStr.match(/\d+/);
    var finalNo = '';
    if (numOnly) {
      var n = parseInt(numOnly[0], 10);
      finalNo = n < 10 ? ('0' + n) : String(n);
    } else if (noStr) {
      finalNo = noStr.replace(/[^A-Za-z0-9]/g, '');
    } else {
      finalNo = '01';
    }

    // 3. Format roll
    var finalRoll = String(roll || '').trim().replace(/[^A-Za-z0-9]/g, '') || 'Roll';

    return 'LabDDB_' + finalDept + '_' + finalCode + '_' + finalNo + '_' + finalRoll + '.pdf';
  }

  /**
   * The one print flow, shared by every generator page.
   *
   * @param {object} opts
   * @param {HTMLElement} opts.element     the A4 preview node to rasterise
   * @param {string}      opts.filename    base name; the server adds a unique suffix
   * @param {number}     [opts.copies]
   * @param {boolean}    [opts.color]
   * @param {string}     [opts.tool]       which generator asked (for admin reporting)
   * @param {string}     [opts.title]
   * @param {string}     [opts.courseCode]
   * @param {string}     [opts.roll]
   * @param {function}   [opts.validate]   return a string to abort with that message
   * @returns {Promise<object|null>} the mint result, or null if the user backed out
   */
  var printInFlight = false;

  function requestPrint(opts, retryId) {
    opts = opts || {};

    if (printInFlight) {
      showToast('Still working on your last code…', '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>');
      return Promise.resolve(null);
    }

    if (typeof opts.validate === 'function') {
      var complaint = opts.validate();
      if (complaint) {
        showToast(complaint, '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>');
        return Promise.resolve(null);
      }
    }

    var el = opts.element;
    if (!el) {
      renderError('Nothing to print — the preview is missing.');
      return Promise.resolve(null);
    }

    var a = auth();
    if (!a || !a.isConfigured()) {
      renderError('LabDDB sign-in is unavailable. Please reload before requesting a kiosk code.');
      return Promise.resolve(null);
    }
    var gate = a.requireUser(opts.reason);
    var requesterUid;

    printInFlight = true;
    // A stable id for this gesture: a double tap or a retried POST cannot mint
    // two OTPs and charge two holds for one document.
    var clientJobId = retryId || 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

    return gate
      .then(function (user) {
        requesterUid = user.uid;
        return a.fetch('/api/uprint/account');
      })
      .then(function (account) {
        if (!account.connected || account.status !== 'active') {
          var err = new Error('Connect your personal UPrint account to get a kiosk code.');
          err.data = { code: 'UPRINT_NOT_CONNECTED' };
          throw err;
        }
        renderLoading('Rendering your page…');
        return elementToPdfBase64(el);
      })
      .then(function (pdfBase64) {
        if (!a.user || a.user.uid !== requesterUid) throw Object.assign(new Error(), { cancelled: true });
        if (!pdfBase64) return null;
        renderLoading('Sending it to the kiosk…');
        return requestOtp(pdfBase64, {
          filename: opts.filename || 'LabDDB_Print.pdf',
          copies: opts.copies || 1,
          color: !!opts.color,
          clientJobId: clientJobId,
          tool: opts.tool || '',
          title: opts.title || '',
          courseCode: opts.courseCode || '',
          roll: opts.roll || '',
        });
      })
      .then(function (data) {
        printInFlight = false;
        if (!data || !a.user || a.user.uid !== requesterUid) return null;
        renderSuccess(data, opts);
        if (a && a.refresh) a.refresh();
        return data;
      })
      .catch(function (err) {
        printInFlight = false;

        // Dismissed the sign-in sheet — that is not an error, say nothing.
        if (err && err.cancelled) {
          hide();
          return null;
        }

        var status = err && err.status;
        var code = err && err.data && err.data.code;

        if (['UPRINT_NOT_CONNECTED', 'UPRINT_AUTH_FAILED', 'UPRINT_SESSION_EXPIRED', 'UPRINT_CREDENTIAL_UNREADABLE'].includes(code)) {
          renderError(err.message, function () {
            hide();
            a.openUprintSettings(function () { requestPrint(opts); });
          }, 'Connect UPrint account');
          return null;
        }
        if (status === 402) {
          renderInsufficient(err.data || {});
          return null;
        }
        if (status === 401) {
          renderError('Authentication required. Please sign in again.', function () {
            hide();
            if (a) a.openSignIn('Sign in again to get your kiosk code.');
          }, 'Sign in');
          return null;
        }
        if (status === 403) {
          renderError('Access restricted. Your account is not permitted to perform this action.', function () {
            hide();
          }, 'Dismiss');
          return null;
        }
        if (code === 'DUPLICATE') {
          renderError(
            'That page was already sent. Check your recent codes rather than paying twice.',
            function () {
              hide();
              if (a) a.openWallet();
            },
            'View my codes'
          );
          return null;
        }
        if (status === 429 || code === 'TOO_MANY_HOLDS') {
          renderError(err.message || 'You have reached the maximum pending print holds.', function () {
            hide();
            if (a) a.openWallet();
          }, 'Manage my codes');
          return null;
        }
        if (status === 400) {
          renderError(err.message || 'Invalid print request parameters.', function () {
            requestPrint(opts, clientJobId);
          }, 'Try again');
          return null;
        }
        if (code === 'UPRINT_OTP_RETRIEVAL_FAILED') {
          renderError(err.message, function () { hide(); a.openWallet(); }, 'View my codes');
          return null;
        }
        if (status >= 500) {
          renderError(err.message || 'The print service is unavailable.', function () {
            requestPrint(opts, clientJobId);
          }, 'Retry print');
          return null;
        }

        renderError(err.message || 'Could not create a kiosk code.', function () {
          requestPrint(opts);
        });
        return null;
      });
  }

  function health() {
    return fetch(api('/api/health')).then(function (r) {
      return r.json();
    });
  }

  /**
   * Drive the header "kiosk link" badge from /api/health.
   */
  function bindBridgeBadge(dotEl, textEl, intervalMs) {
    if (!dotEl && !textEl) return null;

    function paint(cls, label) {
      if (dotEl) dotEl.className = 'pulse-dot ' + cls;
      if (textEl) textEl.textContent = label;
    }

    function poll() {
      return health()
        .then(function (h) {
          var configured = h && h.configured;
          // /api/health reports `configured` as a boolean. Older builds exposed
          // an object keyed per subsystem, so accept either shape.
          var ok = configured === true ||
            (configured && typeof configured === 'object' && configured.kiosk !== false);
          if (ok) return paint('up', 'Kiosk link ready');
          var missing = (h && h.missing) || [];
          return paint('down', missing.length ? 'Kiosk link unconfigured' : 'Kiosk link offline');
        })
        .catch(function () {
          paint('down', 'Bridge offline');
        });
    }

    poll();
    if (intervalMs) return setInterval(poll, intervalMs);
    return null;
  }

  // ---- Toast System --------------------------------------------------------
  function showToast(message, icon) {
    var container = document.getElementById('toastContainer');
    if (!container) return;
    var toast = document.createElement('div');
    toast.className = 'toast';
    toast.innerHTML = (icon ? '<span class="toast-icon">' + icon + '</span>' : '') + '<span>' + esc(message) + '</span>';
    container.appendChild(toast);
    setTimeout(function () {
      toast.style.transition = 'opacity 0.2s, transform 0.2s';
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      setTimeout(function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 200);
    }, 2800);
  }

  // ---- History Storage Helper ----------------------------------------------
  function historyKey() {
    var a = auth();
    return a && a.user ? 'uprint_recent_otps_v2_' + a.user.uid : null;
  }
  
  function getHistory() {
    try {
      return historyKey() ? JSON.parse(localStorage.getItem(historyKey()) || '[]') : [];
    } catch (e) {
      return [];
    }
  }

  function saveToHistory(record) {
    try {
      var key = historyKey();
      if (!key) return;
      var list = getHistory();
      list.unshift({
        jobId: record.jobId || null,
        otp: record.otp,
        cost: record.cost,
        currency: record.currency || 'BDT',
        copies: record.copies || 1,
        pages: record.pages || 1,
        color: !!record.color,
        courseCode: record.courseCode || 'CU',
        roll: record.roll || '',
        timestamp: Date.now(),
        validUntil: Date.now() + (record.validForSeconds || 3600) * 1000,
      });
      // Keep latest 10
      list = list.slice(0, 10);
      localStorage.setItem(key, JSON.stringify(list));
      updateHistoryBadge();
      if (global.updateHistoryUI) global.updateHistoryUI();
    } catch (e) {
      console.warn('[history] storage unavailable', e);
    }
  }

  function updateHistoryBadge() {
    var badge = document.getElementById('historyCount');
    if (!badge) return;
    var list = getHistory();
    if (list.length > 0) {
      badge.textContent = list.length;
      badge.style.display = 'flex';
    } else {
      badge.style.display = 'none';
    }
  }

  // Global helper to copy OTP from history
  global.copyOtpFromHistory = function (code) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code);
    }
    showToast('OTP ' + code + ' copied to clipboard!', '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>');
  };

  // Standard History Drawer initializer
  function initHistoryDrawer() {
    var historyBtn = document.getElementById('historyBtn');
    var drawer = document.getElementById('historyDrawer');
    var backdrop = document.getElementById('historyDrawerBackdrop');
    var closeBtn = document.getElementById('historyDrawerClose');
    var listEl = document.getElementById('historyList');

    // Server-side job status, keyed by jobId. localStorage knows what a code was;
    // only the server knows whether it turned into a real charge.
    var jobStatus = {};

    var STATUS_LABEL = {
      reserving: ['Creating…', 'pending'],
      reserved: ['Not printed yet', 'pending'],
      printed: ['Printed', 'done'],
      expired: ['Expired', 'refunded'],
      cancelled: ['Cancelled', 'refunded'],
      failed: ['Failed', 'refunded'],
    };

    function statusChip(item) {
      var job = item.jobId ? jobStatus[item.jobId] : null;
      var status = job ? job.status : null;

      if (!status) {
        // No server view (anonymous, or offline). Fall back to the local clock.
        status = Date.now() > (item.validUntil || 0) ? 'expired' : 'reserved';
      }
      var pair = STATUS_LABEL[status] || [status, 'pending'];
      var extra = '';
      if (status === 'printed' && job && job.actualCost != null) extra = ' ৳' + job.actualCost;
      return '<span class="history-status history-status--' + pair[1] + '">' + esc(pair[0] + extra) + '</span>';
    }

    function renderList() {
      if (!listEl) return;
      var list = getHistory();
      updateHistoryBadge();

      if (!list.length) {
        listEl.innerHTML =
          '<div class="history-empty-state">' +
          '<div class="empty-history-icon">' +
          '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' +
          '<rect x="2" y="4" width="20" height="16" rx="2"></rect><line x1="2" y1="10" x2="22" y2="10"></line><line x1="7" y1="15" x2="7.01" y2="15"></line><line x1="11" y1="15" x2="13" y2="15"></line>' +
          '</svg>' +
          '</div>' +
          '<p>No recent OTPs generated yet. Generate one now and it will be stored here for quick kiosk access.</p>' +
          '</div>';
        return;
      }

      listEl.innerHTML = list
        .map(function (item) {
          var dt = new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          var job = item.jobId ? jobStatus[item.jobId] : null;
          var live = job ? job.status === 'reserved' : Date.now() < (item.validUntil || 0);
          return (
            '<div class="history-card">' +
            '<div class="history-card-header">' +
            '<span class="history-otp-badge">' + esc(item.otp) + '</span>' +
            (live
              ? '<button type="button" class="chip-btn" onclick="window.copyOtpFromHistory(\'' + esc(item.otp) + '\')">Copy</button>'
              : '') +
            '</div>' +
            '<div class="history-meta">' +
            '<span>' + esc(item.courseCode) + (item.roll ? ' · Roll: ' + esc(item.roll) : '') + '</span><br/>' +
            '<span>৳' + esc(item.cost) + ' · ' + esc(item.copies) + ' cp · ' + dt + '</span>' +
            '</div>' +
            statusChip(item) +
            '</div>'
          );
        })
        .join('');
    }

    /** Pull the authoritative status for the codes we have locally. */
    function syncStatus() {
      var a = global.LabDDB && global.LabDDB.auth;
      if (!a || !a.user) return Promise.resolve();
      return a
        .fetch('/api/jobs')
        .then(function (data) {
          (data.jobs || []).forEach(function (j) {
            jobStatus[j.id] = j;
          });
          renderList();
        })
        .catch(function () {
          /* keep the local view */
        });
    }

    global.updateHistoryUI = renderList;

    function openDrawer() {
      renderList();
      syncStatus();
      if (drawer) {
        drawer.classList.add('show');
        drawer.classList.add('active');
      }
      if (backdrop) {
        backdrop.classList.add('show');
        backdrop.classList.add('active');
      }
    }

    function closeDrawer() {
      if (drawer) {
        drawer.classList.remove('show');
        drawer.classList.remove('active');
      }
      if (backdrop) {
        backdrop.classList.remove('show');
        backdrop.classList.remove('active');
      }
    }

    if (historyBtn) historyBtn.addEventListener('click', openDrawer);
    if (closeBtn) closeBtn.addEventListener('click', closeDrawer);
    if (backdrop) backdrop.addEventListener('click', closeDrawer);

    var previousUid;
    if (auth()) auth().onChange(function (state) {
      var uid = state.user && state.user.uid;
      if (uid !== previousUid) {
        previousUid = uid;
        jobStatus = {};
        closeDrawer();
        hide();
        renderList();
      }
    });
    updateHistoryBadge();
  }

  // ---- OTP Modal Controller ------------------------------------------------
  var overlay, body, closeBtn, countdownTimer = null;

  function ensureModal() {
    overlay = document.getElementById('otpModal');
    body = document.getElementById('otpBody');
    closeBtn = document.getElementById('otpClose');
    if (closeBtn) closeBtn.onclick = hide;
    if (overlay) {
      overlay.onclick = function (e) {
        if (e.target === overlay) hide();
      };
    }
    // Close on Escape
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && overlay && (overlay.classList.contains('show') || overlay.classList.contains('active'))) hide();
    });
  }

  function show() {
    if (!overlay) ensureModal();
    if (overlay) {
      overlay.hidden = false;
      overlay.classList.add('show');
      overlay.classList.add('active');
    }
  }

  function hide() {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    if (overlay) {
      overlay.classList.remove('show');
      overlay.classList.remove('active');
      overlay.hidden = true;
    }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function renderLoading(stage) {
    show();
    if (body) {
      body.innerHTML =
        '<div class="modal-spinner-wrap">' +
        '<div class="spinner"></div>' +
        '<div class="modal-state-text">' +
        '<strong>' + esc(stage || 'Connecting to UprintBD Kiosk Bridge…') + '</strong><br/>' +
        'Using your personal UPrint account.' +
        '</div>' +
        '</div>';
    }
  }

  function startCountdown(seconds) {
    if (countdownTimer) clearInterval(countdownTimer);
    var remaining = seconds;
    var timerEl = document.getElementById('otpCountdownVal');
    
    function tick() {
      if (!timerEl) return;
      var m = Math.floor(remaining / 60);
      var s = remaining % 60;
      timerEl.textContent = (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
      if (remaining <= 0) {
        clearInterval(countdownTimer);
        timerEl.textContent = 'Expired';
      }
      remaining--;
    }
    tick();
    countdownTimer = setInterval(tick, 1000);
  }

  function renderSuccess(data, meta) {
    show();
    var validSec = data.validForSeconds || 3600;

    // Save to local history
    saveToHistory({
      jobId: data.jobId,
      otp: data.otp,
      cost: data.cost,
      currency: data.currency || 'BDT',
      copies: (meta && meta.copies) || data.copies || 1,
      pages: data.pages || 1,
      color: !!(meta && meta.color),
      courseCode: meta && meta.courseCode,
      roll: meta && meta.roll,
      validForSeconds: validSec,
    });

    var pages = data.pages || 1;
    var copies = data.copies || 1;

    if (body) {
      body.innerHTML =
        '<div class="otp-display-box">' +
        '<div class="otp-box-label">Your Kiosk Print OTP</div>' +
        '<div class="otp-big-code" id="otpBigCode">' + esc(data.otp) + '</div>' +
        '<button type="button" class="otp-copy-btn" id="otpCopyBtn">' +
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>' +
        '<span id="otpCopyBtnText">Copy Code</span>' +
        '</button>' +
        '<div class="otp-timer-bar">' +
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block; vertical-align:-1px; margin-right:4px;"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>' +
        '<span>Valid for: </span>' +
        '<strong id="otpCountdownVal">--:--</strong>' +
        '</div>' +
        '</div>' +

        '<div class="otp-metrics-grid">' +
        '<div class="metric-item">' +
        '<span class="metric-label">Estimated cost</span>' +
        '<span class="metric-val">৳' + esc(data.cost) + '</span>' +
        '</div>' +
        '<div class="metric-item">' +
        '<span class="metric-label">Pages</span>' +
        '<span class="metric-val">' + esc(pages) + ' × ' + esc(copies) + (data.color ? ' clr' : ' b/w') + '</span>' +
        '</div>' +
        '<div class="metric-item">' +
        '<span class="metric-label">Location</span>' +
        '<span class="metric-val">Any CU Kiosk</span>' +
        '</div>' +
        '</div>' +

        '<div class="otp-steps-card">' +
        '<ol>' +
        '<li>Go to any <strong>Uprint kiosk</strong> (e.g. Dept. of EEE / CU Library).</li>' +
        '<li>Tap <strong>Print with OTP</strong> on the kiosk screen.</li>' +
        '<li>Enter code <strong style="color:var(--cu-navy); font-family:monospace;">' + esc(data.otp) + '</strong> to print immediately.</li>' +
        '</ol>' +
        '</div>' +

        (data.uprint && data.uprint.email
          ? '<p class="wallet-hint">UPrint account: ' + esc(data.uprint.email) + '</p>'
          : '');
    }

    startCountdown(validSec);

    var copyBtn = document.getElementById('otpCopyBtn');
    var copyText = document.getElementById('otpCopyBtnText');
    if (copyBtn) {
      copyBtn.onclick = function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(data.otp);
        }
        if (copyText) copyText.textContent = 'Copied ✓';
        showToast('OTP Code ' + data.otp + ' copied to clipboard!', '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>');
        setTimeout(function () {
          if (copyText) copyText.textContent = 'Copy Code';
        }, 1500);
      };
    }
  }

  function renderInsufficient(info) {
    show();
    if (!body) return;
    body.innerHTML =
      '<div class="insufficient-panel"><h3>Insufficient UPrint balance</h3>' +
      '<p>Your UPrint account has ৳' + esc(info.balance) + '. This job requires ৳' + esc(info.required) + '.</p>' +
      '<a href="https://uprintbd.com/uprint/dashboard/" target="_blank" rel="noopener noreferrer">Recharge at UPrint</a>' +
      '<button type="button" class="btn-small-action" id="insufClose">Close</button></div>';
    body.querySelector('#insufClose').onclick = hide;
  }

  function renderError(message, onRetry, retryLabel) {
    show();
    if (body) {
      body.innerHTML =
        '<div class="otp-error-box">' +
        '<div style="display:flex; align-items:center; gap:6px; margin-bottom:4px; font-weight:600;">' +
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>' +
        '<span>Kiosk Link Error</span>' +
        '</div>' +
        esc(message) +
        '</div>' +
        (onRetry
          ? '<button type="button" class="otp-retry-btn" id="otpRetryBtn" style="margin-top:14px;">' +
            esc(retryLabel || 'Try Again') +
            '</button>'
          : '');
    }
    var r = document.getElementById('otpRetryBtn');
    if (r && onRetry) r.onclick = onRetry;
  }

  /**
   * The price of a job at the live rates. One implementation, so the calculator on
   * every page and the number the server charges can never disagree.
   */
  function quote(opts) {
    var p = pricing();
    var pages = Math.max(1, parseInt(opts.pages, 10) || 1);
    var copies = Math.max(1, parseInt(opts.copies, 10) || 1);
    var unit = opts.color ? p.color : p.mono;
    return {
      unitPrice: unit,
      pages: pages,
      copies: copies,
      total: pages * copies * unit,
      currency: p.currency || 'BDT',
    };
  }

  // Global helper for LabDDB tools switcher dropdown
  function initLabDDBToolsSwitcher() {
    var btn = document.getElementById('labddbSwitcherBtn');
    var switcher = document.getElementById('labddbSwitcher');
    if (!btn || !switcher) return;

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      var isOpen = switcher.classList.toggle('open');
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });

    document.addEventListener('click', function (e) {
      if (!switcher.contains(e.target)) {
        switcher.classList.remove('open');
        btn.setAttribute('aria-expanded', 'false');
      }
    });
  }

  function bindKioskControls(getPrintOptions, onPrinted) {
    document.body.insertAdjacentHTML('beforeend', `
  <dialog id="kioskOptions" class="app-dialog" aria-labelledby="kioskOptionsTitle">
    <form method="dialog">
      <h2 id="kioskOptionsTitle">Kiosk print options</h2>
      <label class="form-label" for="copies">Copies</label>
      <input class="form-input" type="number" id="copies" min="1" max="20" value="1" required />
      <label class="form-label" for="colorMode">Colour mode</label>
      <select class="form-input" id="colorMode">
        <option value="mono">Black and white</option>
        <option value="color">Colour</option>
      </select>
      <button class="btn btn-primary" type="submit">Done</button>
    </form>
  </dialog>
    `);
    var optionsDialog = document.getElementById('kioskOptions');
    var copies = optionsDialog.querySelector('#copies');
    var colorMode = optionsDialog.querySelector('#colorMode');
    var printButtons = document.querySelectorAll('.kiosk-action');
    function applyCopyLimit(pricing) {
      if (pricing && Number(pricing.maxCopies) > 0) copies.max = pricing.maxCopies;
    }
    applyCopyLimit(global.LabDDB.pricing);
    global.onPricingLoaded = applyCopyLimit;

    document.querySelectorAll('[data-kiosk-options]').forEach(function (button) {
      button.onclick = function () { optionsDialog.showModal(); };
    });
    printButtons.forEach(function (button) {
      button.onclick = async function () {
        if (!copies.checkValidity()) {
          optionsDialog.showModal();
          copies.reportValidity();
          return;
        }
        var options = getPrintOptions();
        options.copies = copies.valueAsNumber;
        options.color = colorMode.value === 'color';
        printButtons.forEach(function (item) { item.disabled = true; });
        try {
          if (button.hasAttribute('data-direct-print')) {
            if (await global.openDirectPrint(options)) onPrinted();
          } else {
            var result = await global.Uprint.requestPrint(options);
            if (result && result.otp) onPrinted();
          }
        } catch (err) {
          showToast(err.message || 'Could not complete the print request.');
        } finally {
          printButtons.forEach(function (item) { item.disabled = false; });
        }
      };
    });
  }

  // Export module
  global.Uprint = {
    bindKioskControls: bindKioskControls,
    elementToPdfBase64: elementToPdfBase64,
    formatCoverFilename: formatCoverFilename,
    requestOtp: requestOtp,
    requestPrint: requestPrint,
    quote: quote,
    pricing: pricing,
    health: health,
    bindBridgeBadge: bindBridgeBadge,
    showToast: showToast,
    saveToHistory: saveToHistory,
    initHistoryDrawer: initHistoryDrawer,
    initLabDDBToolsSwitcher: initLabDDBToolsSwitcher,
    renderSuccess: renderSuccess,
    renderInsufficient: renderInsufficient,
    renderError: renderError,
    renderLoading: renderLoading,
  };

  global.OtpModal = {
    loading: renderLoading,
    success: renderSuccess,
    error: renderError,
    insufficient: renderInsufficient,
    show: show,
    hide: hide,
  };

  // Initialize history badge and tools switcher on DOMContentLoaded
  function initSharedChrome() {
    updateHistoryBadge();
    initLabDDBToolsSwitcher();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSharedChrome);
  } else {
    initSharedChrome();
  }
})(window);
