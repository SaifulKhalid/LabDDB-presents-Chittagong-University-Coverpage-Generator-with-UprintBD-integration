(function () {
  'use strict';

  var trigger = document.getElementById('reportIssueBtn');
  if (!trigger) return;

  var dialog = document.createElement('dialog');
  dialog.className = 'app-dialog';
  dialog.setAttribute('aria-labelledby', 'reportIssueTitle');
  dialog.innerHTML =
    '<form><h2 id="reportIssueTitle">Report an issue</h2>' +
    '<label class="form-label" for="issueDescription">What went wrong?</label>' +
    '<textarea class="form-input" id="issueDescription" rows="5" maxlength="2000" required></textarea>' +
    '<p class="dialog-status" role="status"></p><div class="dialog-actions">' +
    '<button type="button" class="dock-btn">Close</button>' +
    '<button type="submit" class="btn btn-primary">Send report</button></div></form>';
  document.body.appendChild(dialog);

  var form = dialog.querySelector('form');
  var field = form.querySelector('textarea');
  var status = form.querySelector('[role="status"]');
  var send = form.querySelector('[type="submit"]');
  function openReport() {
    if (send.disabled) return;
    status.textContent = '';
    field.hidden = send.hidden = false;
    form.querySelector('label').hidden = false;
    dialog.showModal();
    field.focus();
  }
  trigger.onclick = openReport;
  var actions = document.querySelector('.header-actions');
  if (actions) {
    var mobile = document.createElement('button');
    mobile.type = 'button';
    mobile.className = 'icon-btn mobile-report-issue';
    mobile.setAttribute('aria-label', 'Report an issue');
    mobile.title = 'Report an issue';
    mobile.appendChild(trigger.querySelector('svg').cloneNode(true));
    mobile.onclick = openReport;
    actions.prepend(mobile);
  }
  form.querySelector('[type="button"]').onclick = function () { dialog.close(); };
  dialog.oncancel = function (event) { if (send.disabled) event.preventDefault(); };
  field.oninput = function () { field.setCustomValidity(''); };
  form.onsubmit = async function (event) {
    event.preventDefault();
    if (send.disabled) return;
    if (!field.value.trim()) {
      field.setCustomValidity('Describe the issue before sending.');
      field.reportValidity();
      return;
    }
    var close = form.querySelector('[type="button"]');
    send.disabled = trigger.disabled = close.disabled = true;
    field.readOnly = true;
    status.textContent = 'Sending…';
    try {
      await window.LabDDB.auth.fetch('/api/issues', {
        method: 'POST',
        body: JSON.stringify({ description: field.value.trim(), page: location.pathname.split('/').pop() || 'index.html' }),
      });
      field.value = '';
      field.hidden = send.hidden = form.querySelector('label').hidden = true;
      status.textContent = 'Report received. The LabDDB team can now review it.';
    } catch (err) {
      status.textContent = err.message || 'Could not send the report. Please try again.';
    } finally {
      send.disabled = trigger.disabled = field.readOnly = close.disabled = false;
      if (send.hidden) close.focus();
    }
  };
})();
