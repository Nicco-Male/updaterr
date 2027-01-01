'use strict';
/* ==========================================================================
   DOM-free helper functions – used by app.js and testable in Node (test/web.test.js)
   ========================================================================== */

// Remove diacritics and convert to lowercase: "Pelíšky" also matches "pelisky"
const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

// Sort text according to UI locale (Czech ch after h, Č after C…), numbers and dates by value
const uiLocale = () => globalThis.I18N?.locale || undefined;
const textCompare = (a, b, locale = uiLocale()) => String(a).localeCompare(String(b), locale, { sensitivity: 'base', numeric: true });
function compareValues(x, y, locale = uiLocale()) {
  if (typeof x === 'string' || typeof y === 'string') return textCompare(x ?? '', y ?? '', locale);
  return x > y ? 1 : x < y ? -1 : 0;
}

// Copy text: Clipboard API only works on https/localhost – use a hidden textarea on http
async function copyText(text, { nav = globalThis.navigator, doc = globalThis.document } = {}) {
  if (nav?.clipboard?.writeText && globalThis.isSecureContext !== false) {
    try { await nav.clipboard.writeText(text); return true; } catch { /* try the fallback */ }
  }
  if (!doc?.body) return false;
  const ta = doc.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  // Otevřený modální dialog dělá zbytek stránky netečným (nejde tam označit text) – textarea patří do něj
  (doc.querySelector?.('dialog[open]') || doc.body).appendChild(ta);
  try {
    ta.select();
    return Boolean(doc.execCommand?.('copy'));
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

// Kolik kalendářních dní zbývá do `tm` (0 = dnes, 1 = zítra, záporné = minulost) – podle místní půlnoci,
// ne po 24 hodinách: co vyprší dnes večer, není „zítra“
function calendarDays(tm, now = Date.now()) {
  const day = (x) => { const d = new Date(x); d.setHours(0, 0, 0, 0); return d; };
  return Math.round((day(tm) - day(now)) / 86400e3);
}

if (typeof module !== 'undefined') module.exports = { fold, textCompare, compareValues, copyText, calendarDays };
