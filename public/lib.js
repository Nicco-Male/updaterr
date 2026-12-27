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
  doc.body.appendChild(ta);
  try {
    ta.select();
    return Boolean(doc.execCommand?.('copy'));
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

// Release notes (Markdown from GitHub) → safe HTML. Only supports what the notes use: headings,
// two levels of bullets, bold and italic text, `code` and http(s) links. Escape the entire input first,
// so anything else (including HTML in the notes) stays plain text.
function mdLite(src) {
  const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const inline = (s) => escHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(„“"])\*([^*\s][^*]*)\*(?=[\s).,;:!?”“]|$)/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const out = [];
  let para = [];
  let depth = 0;
  const flush = () => { if (para.length) out.push(`<p>${para.join('<br>')}</p>`); para = []; };
  const lists = (d) => { while (depth > d) { out.push('</li></ul>'); depth--; } };
  for (const raw of String(src ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { flush(); lists(0); continue; }
    const h = /^(#{1,4})\s+(.*?)\s*#*$/.exec(line);
    if (h) { flush(); lists(0); out.push(`<h${h[1].length <= 2 ? 3 : 4}>${inline(h[2])}</h${h[1].length <= 2 ? 3 : 4}>`); continue; }
    const b = /^(\s*)[-*]\s+(.*)$/.exec(raw);
    if (b) {
      flush();
      const d = Math.min(b[1].length >= 2 ? 2 : 1, depth + 1);
      if (d > depth) { out.push('<ul><li>'); depth = d; } else { lists(d); out.push('</li><li>'); }
      out.push(inline(b[2].trim()));
      continue;
    }
    if (depth && /^\s/.test(raw)) { out.push(` ${inline(line)}`); continue; } // bullet continuation
    lists(0);
    para.push(inline(line));
  }
  flush();
  lists(0);
  return out.join('');
}

if (typeof module !== 'undefined') module.exports = { fold, textCompare, compareValues, copyText, mdLite };
