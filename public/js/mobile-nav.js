(function () {
  'use strict';

  // Some mobile browsers resize only the visual viewport when the keyboard opens.
  var viewport = window.visualViewport;
  if (!viewport) return;

  function alignFooter() {
    var root = document.documentElement;
    var gap = viewport.scale === 1
      ? Math.max(0, root.clientHeight - viewport.height - viewport.offsetTop)
      : 0;
    root.style.setProperty('--mobile-viewport-gap', Math.round(gap) + 'px');
  }

  viewport.addEventListener('resize', alignFooter);
  viewport.addEventListener('scroll', alignFooter);
  window.addEventListener('resize', alignFooter);
  alignFooter();
})();
