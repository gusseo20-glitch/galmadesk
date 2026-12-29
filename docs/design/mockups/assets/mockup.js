// Tiny helper for the static mockups (no framework): copies URL parameters onto <html data-*>,
// so one HTML file can show every state:  home.html?theme=dark&state=offline
// Recognised: theme, state, section, panel, popover, variant.
(function () {
  var p = new URLSearchParams(location.search);
  ['theme', 'state', 'section', 'panel', 'popover', 'variant'].forEach(function (k) {
    if (p.has(k)) document.documentElement.dataset[k] = p.get(k);
  });
})();
