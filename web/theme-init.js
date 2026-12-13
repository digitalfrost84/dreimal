// Synchronous <head> boot script for FOUC-free theme, mode, font, and local text-scale setup.
// Single-SoR driven: reads cached validated metadata written by app.js from /themes/registry.json.
// Strict CSP compliant (script-src 'self', zero inline scripts, strict regex allowlists).
(function () {
  var SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
  var THEME_CSS_RE = /^\/themes\/[a-z0-9-]+\.css$/;
  var FONT_CSS_RE = /^\/fonts\/[a-z0-9-]+\.css$/;
  var HEX_RE = /^#[0-9a-fA-F]{6}$/;
  var TEXT_SCALES = { compact: 1, normal: 1, large: 1, xlarge: 1 };
  var ASSET_V = '14';

  function getDefaultScale() {
    try {
      if (
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(max-width: 720px), (pointer: coarse)').matches
      ) {
        return 'compact';
      }
    } catch {
      // Ignore matchMedia errors
    }
    return 'normal';
  }

  var storedScheme = null;
  var storedTheme = 'threema';
  var storedFont = 'system';
  var storedScale = getDefaultScale();
  var storedThemeCss = null;
  var storedFontCss = null;
  var storedColorLight = '#424242';
  var storedColorDark = '#242422';

  try {
    var s = localStorage.getItem('threema.color-scheme');
    if (s === 'light' || s === 'dark') storedScheme = s;
    var t = localStorage.getItem('threema.theme');
    if (t && SLUG_RE.test(t)) storedTheme = t;
    var f = localStorage.getItem('threema.font');
    if (f && SLUG_RE.test(f)) storedFont = f;
    var sc = localStorage.getItem('threema.text-scale');
    if (sc && Object.prototype.hasOwnProperty.call(TEXT_SCALES, sc)) storedScale = sc;
    var tc = localStorage.getItem('threema.theme-css');
    if (tc && THEME_CSS_RE.test(tc)) storedThemeCss = tc;
    var fc = localStorage.getItem('threema.font-css');
    if (fc && FONT_CSS_RE.test(fc)) storedFontCss = fc;
    var cl = localStorage.getItem('threema.theme-color-light');
    if (cl && HEX_RE.test(cl)) storedColorLight = cl;
    var cd = localStorage.getItem('threema.theme-color-dark');
    if (cd && HEX_RE.test(cd)) storedColorDark = cd;
  } catch {
    // Storage blocked — use safe defaults.
  }

  var root = document.documentElement;
  root.dataset.theme = storedTheme;
  root.dataset.font = storedFont;
  root.dataset.textScale = storedScale;

  var schemeMeta = document.querySelector('meta[name="color-scheme"]');
  if (schemeMeta) {
    schemeMeta.setAttribute('content', storedScheme || 'light dark');
  }

  var resolvedDark =
    storedScheme === 'dark' ||
    (storedScheme === null &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);

  var themeMeta = document.getElementById('theme-color-meta');
  if (themeMeta) {
    themeMeta.setAttribute('content', resolvedDark ? storedColorDark : storedColorLight);
  }

  if (storedTheme !== 'threema' && storedThemeCss) {
    var tl = document.createElement('link');
    tl.id = 'theme-stylesheet';
    tl.rel = 'stylesheet';
    tl.href = storedThemeCss + '?v=' + ASSET_V;
    document.head.appendChild(tl);
  }

  if (storedFont !== 'system' && storedFontCss) {
    var fl = document.createElement('link');
    fl.id = 'font-stylesheet';
    fl.rel = 'stylesheet';
    fl.href = storedFontCss + '?v=' + ASSET_V;
    document.head.appendChild(fl);
  }
})();
