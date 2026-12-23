'use strict';
/* UI translations. Load the text language (from the server) and dictionary before app.js starts, so app.js
   can call t() when loading. Dictionaries: locales/<language>.json, flat keys; missing keys fall back
   to English. Plurals: value is an object { one, few, many, other }, with { count } in the parameters. */
const I18N = { locale: 'en', dict: {}, en: {}, boot: null };

function t(key, params = {}) {
  let s = I18N.dict[key] ?? I18N.en[key];
  if (s === undefined) return key;
  if (typeof s === 'object') {
    const n = Number(params.count ?? 0);
    s = s[new Intl.PluralRules(I18N.locale).select(n)] ?? s.other ?? Object.values(s)[0];
  }
  return String(s).replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined && params[k] !== null ? params[k] : m));
}

// Language name in the UI language ("de" → "němčina" / "German")
function langName(code) {
  try { return new Intl.DisplayNames([I18N.locale], { type: 'language' }).of(code) || code; } catch { return code; }
}

(async () => {
  try {
    const res = await fetch('api/overview');
    if (res.ok) {
      I18N.boot = await res.json();
      I18N.locale = I18N.boot.locale || 'en';
    }
  } catch { /* server unavailable – app.js will show this */ }
  const get = (l) => fetch(`locales/${l}.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  const [en, dict] = await Promise.all([get('en'), I18N.locale === 'en' ? null : get(I18N.locale)]);
  I18N.en = en;
  I18N.dict = dict || en;
  document.documentElement.lang = I18N.locale;
  // app.js followed by notifications.js (uses its functions and state); async=false preserves execution order
  for (const src of ['app.js', 'notifications.js']) {
    const s = document.createElement('script');
    s.src = src;
    s.async = false;
    document.body.append(s);
  }
})();
