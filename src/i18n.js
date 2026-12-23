// Translations of server text (logs, notifications, error messages). Dictionaries are in src/locales/<language>.json,
// keys are flat ("search.nothingBetter"). Missing keys fall back to English, then return the key itself.
//
//   t('key', { name: 'X' })        → "… X …"   ({name} in the text)
//   t('key', { count: 3 })         → plural form via Intl.PluralRules: value is an object { one, few, many, other }
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, 'locales');
const DICT = {};
for (const f of fs.readdirSync(DIR)) {
  if (f.endsWith('.json')) DICT[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
}
const LOCALES = Object.keys(DICT).sort();

let current = 'en';

// 'auto' → text language according to the wanted dubbing language (if a translation exists), otherwise English.
function resolveLocale(uiLanguage, primary) {
  if (uiLanguage && uiLanguage !== 'auto' && DICT[uiLanguage]) return uiLanguage;
  return DICT[primary] ? primary : 'en';
}

function setLocale(l) { current = DICT[l] ? l : 'en'; }
const locale = () => current;

function format(s, params) {
  return String(s).replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined && params[k] !== null ? params[k] : m));
}

function t(key, params = {}, loc = current) {
  let s = DICT[loc]?.[key] ?? DICT.en?.[key];
  if (s === undefined) return key;
  if (typeof s === 'object') {
    const n = Number(params.count ?? 0);
    s = s[new Intl.PluralRules(loc).select(n)] ?? s.other ?? Object.values(s)[0];
  }
  return format(s, params);
}

// Language name in the text language ("cs" → "čeština" / "Czech").
function langName(code, loc = current) {
  try { return new Intl.DisplayNames([loc], { type: 'language' }).of(code) || code; } catch { return code; }
}

const fmtDate = (d, loc = current) => new Date(d).toLocaleDateString(loc);
const fmtDateTime = (d, loc = current) => new Date(d).toLocaleString(loc);

module.exports = { t, setLocale, locale, resolveLocale, langName, fmtDate, fmtDateTime, LOCALES };
