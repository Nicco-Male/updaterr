// Detect audio languages from file MediaInfo and release names, and calculate the tier.
//
// Uses two languages from settings: the wanted (primary) dubbing language, e.g. Czech, and a second language,
// typically the original (English). Languages are ISO 639-1 codes ('cs', 'en', 'de'…), see languages.js.
// Tiers:
//   3 = primary + secondary (goal)   2 = primary only   1 = secondary only   0 = neither / unknown
// When the original language is the primary language, the primary language alone is the goal (counts as tier 3).
// Wanted languages (want) are slots 'pri' / 'sec' so they still apply after the settings change.
const LANGS = require('./languages');
const { t } = require('./i18n');

let PRI = 'cs';
let SEC = 'en';
// Additional dubbing languages are added only by merging an audio track. Full-file replacement and tier
// are still determined only by the primary and secondary languages.
let EXTRA = [];

// Languages from settings (server calls after loading and saving settings). Empty primary means not configured yet.
function configure({ primary, secondary, extra } = {}) {
  PRI = LANGS.get(primary) ? primary : null;
  SEC = LANGS.get(secondary) && secondary !== PRI ? secondary : PRI === 'en' ? null : 'en';
  EXTRA = parseLangList(extra).known.filter((c) => c !== PRI && c !== SEC);
}
const primary = () => PRI;
const secondary = () => SEC;
const extra = () => EXTRA;

// "es, de;it" → { known: ['es', 'de', 'it'], unknown: [] } – ISO 639-1 codes from the settings list (deduplicated).
function parseLangList(v) {
  const codes = [...new Set((Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  return { known: codes.filter((c) => LANGS.get(c)), unknown: codes.filter((c) => !LANGS.get(c)) };
}

// Language abbreviation for the UI ("CZ", "EN", "DE").
const label = (code) => LANGS.get(code)?.label || String(code || '?').toUpperCase();
const slotCode = (slot) => (slot === 'pri' ? PRI : slot === 'sec' ? SEC : slot);

const SUB_WORDS = new Set(['sub', 'subs', 'subbed', 'subtitle', 'subtitles', 'titles', 'hardsub', 'hc', 'st', 'forced', 'srt',
  ...LANGS.LANGUAGES.flatMap((l) => l.sub)]);
const DUB_WORDS = new Set(['dub', 'dubbed', 'dubbing', 'audio',
  'dd', 'dd2', 'dd5', 'ddp', 'ddp5', 'ddp7', 'dts', 'ac3', 'aac', 'aac2', 'eac3', 'truehd', 'atmos', 'flac', 'mp3', 'opus',
  ...LANGS.LANGUAGES.flatMap((l) => l.dub)]);
// Words that themselves denote subtitles in a language ("VOSTFR" = original with French subtitles).
const SUB_TOKENS = new Map(LANGS.LANGUAGES.flatMap((l) => l.subTokens.map((w) => [w, l.code])));

// Short codes for splitting "CZtitulky", "ENsub", "PLdub".
const SHORT = [...new Set(LANGS.LANGUAGES.flatMap((l) => l.tokens).filter((w) => /^[a-z]{2,3}$/.test(w)))];
const GLUED_RE = new RegExp(`\\b(${SHORT.join('|')})(dab\\w*|dub\\w*|tit\\w*|sub\\w*)\\b`, 'g');

const tierLabels = () => ({
  3: PRI && SEC ? `${label(PRI)} + ${label(SEC)}` : label(PRI || SEC),
  2: label(PRI),
  1: label(SEC),
  0: t('tier.none', { p: label(PRI), s: label(SEC) }),
});
const tierLabel = (tier) => tierLabels()[tier] ?? '?';
// For works originally in the primary language, that language alone is the goal – "CZ + EN" would be misleading.
const tierText = (tier, origLang) => (tier === 3 && origLang && origLang === PRI ? t('tier.origOnly', { p: label(PRI) }) : tierLabel(tier));

const langOf = (tok) => LANGS.fromToken(tok);
const normLangCode = (code) => LANGS.fromTag(code);

// "cze/eng", "Slovak/Czech", "eng/spa/fra" → { pri, sec, langs, known, raw }
function audioFromMediaInfo(audioLanguages) {
  const langs = String(audioLanguages || '').split(/[\/,;|]+/).map(normLangCode).filter(Boolean);
  return { pri: Boolean(PRI) && langs.includes(PRI), sec: Boolean(SEC) && langs.includes(SEC), langs, known: langs.length > 0, raw: audioLanguages || '' };
}

// "(DE/EN)", "ES-EN", "DE+EN": short codes we do not accept alone (de, es, it… are common words) are valid
// in language lists joined by / - + if at least one language is unambiguous. Replace with an unambiguous word.
const PAIR_RE = /(?<![\p{L}\p{N}])[a-z]{2,3}(?:[\/+-][a-z]{2,3})+(?![\p{L}\p{N}])/gu;
const strongToken = (code) => LANGS.get(code)?.tokens.find((w) => langOf(w) === code) || null;
function expandPairs(s) {
  return s.replace(PAIR_RE, (m) => {
    const parts = m.split(/[\/+-]/);
    if (!parts.some((p) => langOf(p)) || !parts.every((p) => langOf(p) || strongToken(p))) return m;
    return parts.map((p) => (langOf(p) ? p : strongToken(p))).join(' ');
  })
    // Standalone code in brackets – "(DE)", "[ES]", "(IT dabing)": a bracketed code denotes a language, not a word.
    .replace(/([([])\s*([a-z]{2,3})(?=\s*[)\]]|\s+\p{L})/gu, (m, br, code) => (!langOf(code) && strongToken(code) ? `${br}${strongToken(code)}` : m));
}

// Group boundaries: brackets, "+" and " - " separate title parts – "(CZ/EN)(CZ titulky)" are two distinct facts.
const GROUP = '|';

function tokenize(title) {
  const raw = expandPairs(String(title || '').toLowerCase())
    // Split "CZtitulky", "CZdab", "ENsub".
    .replace(GLUED_RE, '$1 $2')
    .replace(/[()[\]{}+]|\s[-–]\s/g, ` ${GROUP} `)
    .split(/[^\p{L}\p{N}|]+/u)
    .filter(Boolean)
    .filter((tok, i, all) => tok !== GROUP || (i > 0 && all[i - 1] !== GROUP));
  // "czsk", "czen", "plen" – two concatenated codes, at least one of which is a wanted language.
  const out = [];
  for (const tok of raw) {
    const half = tok.length / 2;
    if (!langOf(tok) && (tok.length === 4 || tok.length === 6)) {
      const a = langOf(tok.slice(0, half));
      const b = langOf(tok.slice(half));
      if (a && b && [a, b].some((x) => x === PRI || x === SEC)) { out.push(tok.slice(0, half), tok.slice(half)); continue; }
    }
    out.push(tok);
  }
  return out;
}

// End of the work's title: year, S01/S01E02, resolution. Language abbreviations before it may be title words
// ("En.man.som.heter.Ove.2015" is a Swedish film, not an English version).
const TITLE_END = /^((19|20)\d\d|s\d{1,2}(e\d{1,3})?|\d{3,4}p|season|serie|staffel|saison|temporada|stagione|sezon)$/;

// Find language mentions in the phrase and distinguish dubbing from subtitles.
function parseReleaseTitle(title) {
  const tk = tokenize(title);
  const audio = new Set();
  const subs = new Set();
  let multi = false;
  let dual = false;
  const titleEnd = tk.findIndex((x) => TITLE_END.test(x));

  for (let i = 0; i < tk.length; i++) {
    const tok = tk[i];
    if (tok === 'multi' || tok === 'multidub' || tok === 'multiaudio') multi = true;
    if (tok === 'dual' || tok === 'dualaudio' || tok === '2audio') dual = true;
    if (SUB_TOKENS.has(tok)) { subs.add(SUB_TOKENS.get(tok)); continue; }
    const lang = langOf(tok);
    if (!lang) continue;

    // Forward: through a chain of languages ("cz en titulky", "cz sk dabing") up to the first non-language word
    // (the chain also ends at a group boundary).
    let j = i + 1;
    while (j < tk.length && langOf(tk[j])) j++;
    const after = tk[j];
    // "German.DL" = German dub + original (DL = dual language).
    if (after === 'dl') dual = true;
    // Backward: "titulky cz en", "sub ita eng".
    let k = i - 1;
    while (k >= 0 && langOf(tk[k])) k--;
    const before = tk[k];

    // A code in the work's title is valid only on its own ("[CZ] Film 2020", "Film CZ 2020") or next to subtitles/dubbing.
    if (i < titleEnd) {
      const explicit = SUB_WORDS.has(after) || DUB_WORDS.has(after) || SUB_WORDS.has(before);
      if (!explicit && !(after === undefined || after === GROUP || j === titleEnd)) continue;
    }

    let kind = 'audio';
    if (after && SUB_WORDS.has(after)) kind = 'sub';
    else if (after && DUB_WORDS.has(after)) kind = 'audio';
    else if (before && SUB_WORDS.has(before)) kind = 'sub';
    (kind === 'sub' ? subs : audio).add(lang);
  }
  return { audio, subs, multi, dual, tokens: tk.filter((x) => x !== GROUP) };
}

// Evaluate the candidate (release) language.
//   origLang – original language of the work (ISO 639-1 code | 'other')
//   arrLangs – languages parsed by Radarr/Sonarr (array of {name})
//   localIndexer – release from a local tracker (localIndexers setting).
function evaluateRelease(title, { origLang = 'en', arrLangs = [], localIndexer = false } = {}) {
  const p = parseReleaseTitle(title);
  let pri = Boolean(PRI) && p.audio.has(PRI);
  let sec = Boolean(SEC) && p.audio.has(SEC);
  let confidence = 'sure';
  const notes = [];
  const P = label(PRI);

  // Supplement with the Radarr/Sonarr parser (recognizes more notations), except for subtitle mentions.
  if (PRI && !pri && !p.subs.has(PRI) && (arrLangs || []).some((l) => LANGS.fromArrName(l?.name) === PRI)) {
    pri = true;
    confidence = 'likely';
  }

  const mentionedAudio = p.audio.size > 0;
  if ((p.multi || p.dual) && !(pri && sec)) {
    // DUAL/MULTI: typically original + dub.
    if (pri && SEC && origLang === SEC) { sec = true; confidence = 'likely'; notes.push(t('lang.note.multiOriginal')); }
    // With primary-language subtitles, that language is present only in subtitles – MULTI from a local tracker then does not imply dubbing.
    else if (PRI && !pri && localIndexer && !p.subs.has(PRI)) { pri = true; sec = sec || (Boolean(SEC) && origLang === SEC); confidence = 'guess'; notes.push(t('lang.note.multiLocal', { p: P })); }
    else if (!sec && SEC && origLang === SEC) { sec = true; confidence = confidence === 'sure' ? 'likely' : confidence; }
    // Work originally in the primary language and DUAL/MULTI: original language is among the tracks.
    else if (PRI && !pri && origLang === PRI) { pri = true; confidence = 'likely'; notes.push(t('lang.note.multiOriginalPrimary', { p: P })); }
  }
  if (!mentionedAudio && !p.multi && !p.dual && !pri) {
    // No mention of a language means original audio.
    if (SEC && origLang === SEC) sec = true;
    if (PRI && origLang === PRI) pri = true;
    if (confidence === 'sure') confidence = 'likely';
    notes.push(t('lang.note.noLanguage'));
  }
  const subsPri = Boolean(PRI) && p.subs.has(PRI);
  if (subsPri) notes.push(t('lang.note.subtitles', { p: P }));

  return { pri, sec, langs: [...p.audio], confidence, notes, subsPri };
}

// Does the release have audio in language code? 'sure' = audio language in the title, 'likely' = only Radarr/Sonarr reports it,
// null = absent (or subtitles only). For additional dubs – do not infer from MULTI or original language.
function releaseHasLang(title, code, arrLangs = []) {
  const p = parseReleaseTitle(title);
  if (p.audio.has(code)) return 'sure';
  if (p.subs.has(code)) return null;
  return (arrLangs || []).some((l) => LANGS.fromArrName(l?.name) === code) ? 'likely' : null;
}

function tierOf({ pri, sec }, origLang = 'en') {
  if (pri && (sec || (PRI && origLang === PRI) || !SEC)) return 3;
  if (pri) return 2;
  if (sec) return 1;
  return 0;
}

// Wanted languages for the item (set per series or movie). Unrestricted ordering is P + S › P › S.
// If only one is selected, having that one is the goal and other languages are not required.
const WANT_LANGS = ['pri', 'sec'];
function normWant(want) {
  const w = WANT_LANGS.filter((l) => (want || []).includes(l));
  return w.length && w.length < WANT_LANGS.length ? w : null; // null = both language slots.
}
const wantLabel = (want) => (want ? want.map((s) => label(slotCode(s))).join(' + ') : tierLabel(3));

// Slots present in a file of the given tier.
function tierSlots(tier, origLang = 'en') {
  if (tier === 3) return PRI && origLang === PRI ? ['pri'] : ['pri', 'sec'];
  return tier === 2 ? ['pri'] : tier === 1 ? ['sec'] : [];
}

// Tier from the perspective of wanted languages: unrestricted = tier, otherwise 3 (all wanted languages present) or 0.
function wantScore(tier, want, origLang = 'en') {
  if (!want) return tier;
  const has = tierSlots(tier, origLang);
  return want.every((l) => has.includes(l)) ? 3 : 0;
}

// Original language from Radarr/Sonarr ({ name: 'Czech' }) → 'cs'; unknown → 'other'.
function origLangOf(languageObj) {
  return LANGS.fromArrName(languageObj?.name) || 'other';
}

// --- Quality -----------------------------------------------------------------

const SOURCE_SCORE = {
  // Radarr
  cam: -10, telesync: -10, telecine: -10, workprint: -10, dvdscr: -5,
  dvd: 1, tv: 2, webrip: 3, webdl: 4, bluray: 5,
  // Sonarr
  television: 2, televisionraw: 2, web: 4, blurayraw: 6,
};

function qualityRank(q) {
  // q = { quality: { name, source, resolution, modifier } }
  const qq = q?.quality || q || {};
  const res = Number(qq.resolution) || 0;
  let src = SOURCE_SCORE[String(qq.source || '').toLowerCase()] ?? 0;
  const mod = String(qq.modifier || '').toLowerCase();
  if (mod === 'remux' || /remux/i.test(qq.name || '')) src = 6;
  if (mod === 'screener' || mod === 'regional') src = Math.min(src, 0);
  const resScore = res >= 2160 ? 4 : res >= 1080 ? 3 : res >= 720 ? 2 : res >= 480 ? 1 : 0;
  return resScore * 10 + src;
}

function resolutionOf(q) {
  return Number((q?.quality || q || {}).resolution) || 0;
}

// Fallback when Radarr/Sonarr does not recognize quality ("Unknown") – Czech trackers use "[720pHD]", "(1080p)", "4K".
function resolutionFromTitle(title) {
  const m = String(title || '').match(/(?:^|[^a-z0-9])(2160|1080|720|576|480)[pi](?![a-z0-9])|(?:^|[^a-z0-9])(?:(4k|uhd)|(fullhd|fhd))(?![a-z0-9])/i)
    || String(title || '').match(/(2160|1080|720)p/i);
  if (!m) return 0;
  if (m[1]) return Number(m[1]);
  if (m[2]) return 2160;
  if (m[3]) return 1080;
  return 0;
}

// Existing file language is verified from track tags (MediaInfo) or listening; 'nazev' = title-based estimate only.
const audioVerified = (cur) => cur?.audioSource === 'mediainfo' || cur?.audioSource === 'poslech';

// Translation type reported by the release title (mostly Russian and Ukrainian trackers): dub, multi-voice,
// two-voice, author or single-voice translation. Use only explicit title information, not guesses.
const VOICE_TYPES = [
  ['dub', /(?<![\p{L}\p{N}])(dub|dubbed|dublyazh|дубляж|дублированн?ый|дубльований)(?![\p{L}\p{N}])/iu],
  ['mvo', /(?<![\p{L}\p{N}])(mvo|многоголос\p{L}*|багатоголос\p{L}*)(?![\p{L}\p{N}])/iu],
  ['dvo', /(?<![\p{L}\p{N}])(dvo|двухголос\p{L}*|двоголос\p{L}*)(?![\p{L}\p{N}])/iu],
  ['avo', /(?<![\p{L}\p{N}])(avo|авторск\p{L}*|авторськ\p{L}*)(?![\p{L}\p{N}])/iu],
  ['vo', /(?<![\p{L}\p{N}])(vo|svo|одноголос\p{L}*)(?![\p{L}\p{N}])/iu],
];
const voiceTypes = (title) => VOICE_TYPES.filter(([, re]) => re.test(String(title || ''))).map(([k]) => k);

// Movie edition (cut) from the title: Extended, Director's Cut… No marker = standard theatrical cut.
// The title cannot tell us the runtime – this is an estimate, confirmed by length comparison during merging.
// Alongside English markers, local spellings (extended/expanded/director's/uncut edition).
const EDITIONS = [
  // EE / EXT = Extended Edition (Tigole "EE", 3Li "EXT").
  ['extended', /\b(extended|prodlouzena|rozsirena|ee|ext)\b/],
  ['directors', /\b(directors?'?s?[ ._-]?cut|rezisersk[aey])\b/],
  ['unrated', /\b(unrated|uncut|nesestrihana)\b/],
  ['ultimate', /\bultimate[ ._-]?(edition|cut)\b/],
  ['final', /\bfinal[ ._-]?cut\b/],
];
function editionOf(title) {
  const s = String(title || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const key = EDITIONS.find(([, re]) => re.test(s))?.[0] || 'theatrical';
  return { key, label: t(`edition.${key}`) };
}
// Warn if the release title suggests a different movie edition than the existing file (otherwise null).
function editionWarning(curTitle, relTitle) {
  const cur = editionOf(curTitle);
  const rel = editionOf(relTitle);
  if (cur.key === rel.key) return null;
  return t(rel.key === 'theatrical' ? 'edition.warningLikely' : 'edition.warning', { cur: cur.label, rel: rel.label });
}

const JUNK_RE = /\b(cam|camrip|hdcam|ts|hdts|telesync|tc|telecine|hdtc|scr|screener|dvdscr|workprint|3d|sbs|hsbs|half[\s.-]?sbs|half[\s.-]?ou)\b/i;

module.exports = {
  extra, parseLangList, releaseHasLang,
  configure, primary, secondary, label, slotCode, tierLabel, tierLabels, tierText, tierSlots,
  WANT_LANGS, normWant, wantLabel, wantScore, audioFromMediaInfo, parseReleaseTitle, evaluateRelease, tierOf, origLangOf,
  qualityRank, resolutionOf, resolutionFromTitle, JUNK_RE, normLangCode, audioVerified, voiceTypes, editionOf, editionWarning,
};
