(function () {
  'use strict';

  var KEY = 'vaf_theme';
  var media = window.matchMedia('(prefers-color-scheme: dark)');

  function currentSetting() {
    var saved = localStorage.getItem(KEY);
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  }

  function apply(setting) {
    var next = setting === 'light' || setting === 'dark' ? setting : 'system';
    if (next === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
    document.documentElement.dataset.themeSetting = next;
    document.documentElement.dataset.theme = next === 'system' ? (media.matches ? 'dark' : 'light') : next;
    return next;
  }

  apply(currentSetting());
  media.addEventListener('change', function () {
    if (currentSetting() === 'system') apply('system');
  });

  window.VAFTheme = { get: currentSetting, set: apply };
})();
