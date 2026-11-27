(function (global) {
  'use strict';

  document.body.insertAdjacentHTML('beforeend', `
  <dialog id="directPrintDialog" class="app-dialog" aria-labelledby="directPrintTitle">
    <h2 id="directPrintTitle">Uprint Direct</h2>
    <form id="directPrintForm">
      <div id="directPrinterPicker">
        <label class="form-label" for="directPrinter">Campus printer</label>
        <select class="form-input" id="directPrinter" required></select>
        <label class="remember-printer"><input type="checkbox" id="savePrinter" /> Save this printer for next time</label>
        <p class="dialog-status">Review uploads your document to UPrint for a quote. You’ll see the price before confirming.</p>
      </div>
      <div id="directPrintWarning" class="direct-warning" hidden>
        <strong>Print immediately at this kiosk?</strong>
        <p id="directPrintSummary"></p>
        <p>Confirming sends the document to the printer and charges your UPrint account. Be there to collect it.</p>
      </div>
      <p class="dialog-status" id="directPrintStatus" role="status"></p>
      <div class="dialog-actions">
        <button class="dock-btn" type="button" id="directClose">Cancel</button>
        <button class="btn btn-primary" type="submit" id="directNext">Review print</button>
      </div>
    </form>
  </dialog>
  `);
  var dialog = document.getElementById('directPrintDialog');
  var form = document.getElementById('directPrintForm');
  var picker = document.getElementById('directPrinterPicker');
  var select = document.getElementById('directPrinter');
  var save = document.getElementById('savePrinter');
  var warning = document.getElementById('directPrintWarning');
  var summary = document.getElementById('directPrintSummary');
  var status = document.getElementById('directPrintStatus');
  var next = document.getElementById('directNext');
  var close = document.getElementById('directClose');
  var running = false;

  // The form has two distinct submit gestures: review, then confirm.
  function waitForChoice() {
    return new Promise(function (resolve) {
      function finish(proceed) {
        form.onsubmit = null;
        dialog.removeEventListener('close', dismiss);
        resolve(proceed);
      }
      function dismiss() { finish(false); }
      dialog.addEventListener('close', dismiss);
      form.onsubmit = function (event) { event.preventDefault(); finish(true); };
    });
  }

  close.onclick = function () { dialog.close(); };
  dialog.oncancel = function (event) { if (close.disabled) event.preventDefault(); };
  global.addEventListener('labddb:signed_out', function () { if (dialog.open) dialog.close(); });

  global.openDirectPrint = async function (options) {
    if (running || dialog.open) return false;
    var complaint = options.validate();
    if (complaint) { global.Uprint.showToast(complaint); return false; }
    running = true;
    var auth = global.LabDDB.auth;
    var user, review;
    var submitted = false;
    function active() { return dialog.open && auth.user && auth.user.uid === user.uid; }
    try {
      user = await auth.requireUser('Sign in to choose a UPrint kiosk.');
      next.hidden = false;
      next.disabled = true;
      next.textContent = 'Review print';
      close.textContent = 'Cancel';
      close.disabled = false;
      picker.hidden = warning.hidden = true;
      save.checked = false;
      status.textContent = 'Finding live printers…';
      dialog.showModal();
      var directory = await auth.fetch('/api/print/printers');
      if (!active()) return false;
      select.replaceChildren(new Option('Choose a printer', ''));
      directory.printers.forEach(function (p, i) {
        var name = p.outletName + ' — ' + p.name + ' (' + p.printerId + ')';
        var option = new Option(name + (p.online ? '' : ' · Unavailable'), String(i));
        option.disabled = !p.online;
        select.add(option);
        if (p.online && directory.saved && p.printerId === directory.saved.printerId && p.outletId === directory.saved.outletId) {
          option.selected = true;
          save.checked = true;
        }
      });
      var available = directory.printers.some(function (p) { return p.online; });
      picker.hidden = false;
      status.textContent = available ? '' : 'No printers are online. Close and check again later.';
      next.disabled = !available;
      if (!await waitForChoice() || !active()) return false;

      var printer = directory.printers[Number(select.value)];
      var savePrinter = save.checked;
      next.disabled = true;
      picker.hidden = true;
      status.textContent = 'Preparing the document and checking the kiosk price…';
      var pdf = await global.Uprint.elementToPdfBase64(options.element);
      if (!active()) return false;
      review = await auth.fetch('/api/print/direct/prepare', {
        method: 'POST', body: JSON.stringify({
          pdfBase64: pdf, filename: options.filename, copies: options.copies, color: options.color,
          clientJobId: crypto.randomUUID(), outletId: printer.outletId, printerId: printer.printerId,
          meta: { tool: options.tool, courseCode: options.courseCode, roll: options.roll, title: options.title },
        }),
      });
      if (!active()) return false;
      summary.textContent = review.printer.outletName + ' — ' + review.printer.name + ' (' + review.printer.printerId + ') · ' +
        review.copies + (review.copies === 1 ? ' copy' : ' copies') + ' · ' + (review.color ? 'Colour' : 'B&W') + ' · ' + review.cost + ' BDT';
      warning.hidden = false;
      status.textContent = '';
      next.disabled = false;
      next.textContent = 'Confirm print';
      close.focus();
      if (!await waitForChoice() || !active()) return false;

      submitted = true;
      close.disabled = next.disabled = true;
      status.textContent = 'Sending to the kiosk…';
      await auth.fetch('/api/print/direct/confirm', {
        method: 'POST', body: JSON.stringify({
          confirmed: true, jobId: review.jobId, cost: review.cost, outletId: review.printer.outletId,
          printerId: review.printer.printerId, savePrinter: savePrinter,
        }),
      });
      if (active()) {
        warning.hidden = next.hidden = true;
        close.textContent = 'Done';
        status.textContent = 'Sent to ' + review.printer.name + '. Collect your document at ' + review.printer.outletName + '.';
      }
      return true;
    } catch (err) {
      if (err.cancelled) return false;
      if (user && !active()) return false;
      if (['UPRINT_NOT_CONNECTED', 'UPRINT_AUTH_FAILED', 'UPRINT_SESSION_EXPIRED'].includes(err.data && err.data.code)) {
        if (dialog.open) dialog.close();
        auth.openUprintSettings(function () { global.openDirectPrint(options); }, 'Connect and choose printer');
      } else if (dialog.open) {
        warning.hidden = next.hidden = true;
        close.textContent = 'Close';
        status.textContent = err.message || 'UPrint could not complete the request.';
        if (submitted && (!err.status || err.status >= 500)) {
          status.textContent = 'Delivery is unconfirmed. Check the kiosk or your UPrint history before starting another print.';
        } else if (submitted) {
          submitted = false;
        }
      } else if (!user) {
        global.Uprint.showToast(err.message);
      }
      return false;
    } finally {
      if (review && !submitted && auth.user && auth.user.uid === user.uid) {
        try {
          await auth.fetch('/api/cancel', { method: 'POST', body: JSON.stringify({ jobId: review.jobId }) });
        } catch (_) {
          global.Uprint.showToast('The staged document could not be cleared from the UPrint queue. Check your UPrint dashboard.');
        }
      }
      close.disabled = false;
      running = false;
    }
  };
})(window);
