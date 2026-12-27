// Season ranges in release titles: "S01-S04", "S01.S02.S03", "Season 1-4", "1.-3. série",
// "S01-S02 (CZ) / S03-S06 (EN)" (different languages for different seasons), and so on.
const { t } = require('./i18n');

const MAX_SEASON = 99;
const DASH = '[-–—~]';
const SEP = '[\\s._]';
const WORD_START = '(?<![\\p{L}\\d])'; // \b is ASCII-based and does not work before "ř"/"Ř".

const range = (a, b) => {
  a = Number(a);
  b = Number(b);
  if (!(a <= b) || b - a > 60) return [a];
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
};

// All seasons mentioned in the text (sorted, excluding S00). Empty array = no mention.
function parseSeasons(text) {
  const t = String(text || '');
  const out = new Set();
  const add = (list) => list.forEach((n) => n > 0 && n <= MAX_SEASON && out.add(n));
  let m;

  // S01-S04, S01-04, S01-4, (S01 - S04)
  const reRange = new RegExp(`\\bS(\\d{1,2})\\s*${DASH}\\s*S?(\\d{1,2})\\b(?!\\s*E\\d)`, 'gi');
  while ((m = reRange.exec(t))) add(range(m[1], m[2]));

  // S01.S02.S03 / S01 S04 (indexer discarded the hyphen) / S01.S01 (duplicate notation)
  const reSeq = new RegExp(`\\bS\\d{1,2}(?:${SEP}+S\\d{1,2})+\\b(?!E\\d)`, 'gi');
  while ((m = reSeq.exec(t))) {
    const nums = [...new Set(m[0].match(/\d{1,2}/g).map(Number))].sort((a, b) => a - b);
    // two nonconsecutive numbers ("S01 S04") = range, otherwise an enumeration
    add(nums.length === 2 ? range(nums[0], nums[1]) : nums);
  }

  // Season 1-4, Seasons 1 to 4, Série 1-3, Season.1.4. The numbers must be whole ("Season 14" is not 1–4)
  // and the second must not be an audio channel count ("Season 1 5.1"). \b does not work before "ř" – use lookbehind with /u.
  const reWordRange = new RegExp(`${WORD_START}(?:seasons?|series|s[eé]rie|serie|řada|rada|sezóna|sezona)${SEP}*(\\d{1,2})(?!\\d)${SEP}*(?:${DASH}|to|až|az)?${SEP}*(\\d{1,2})\\b(?![.,]\\d)(?!\\s*(?:p|i|bit)\\b)(?!${SEP}*(?:ep|eps|episodes?|epizod[aey]?|d[ií]l[yůu]?)\\b)`, 'giu');
  while ((m = reWordRange.exec(t))) add(range(m[1], m[2]));

  // Czech season notation examples: 1-4. série, 1.-3. řada, 1. - 4. sezóna
  const reCzRange = new RegExp(`\\b(\\d{1,2})\\.?\\s*${DASH}\\s*(\\d{1,2})\\.?\\s*(?:s[eé]rie|řada|rada|sezóna|sezona)\\b`, 'gi');
  while ((m = reCzRange.exec(t))) add(range(m[1], m[2]));

  // Single season: S01, S01E05, Season 2, 2. série
  const reSingle = /\bS(\d{1,2})(?=E\d|\b)/gi;
  while ((m = reSingle.exec(t))) add([Number(m[1])]);
  const reWord = /(?<![\p{L}\d])(?:season|series|s[eé]rie|serie|řada|rada|sezóna|sezona)[\s._]*(\d{1,2})\b(?!\s*(?:p|i|bit)\b)/giu;
  while ((m = reWord.exec(t))) add([Number(m[1])]);
  const reCz = /\b(\d{1,2})\.\s*(?:s[eé]rie|řada|rada|sezóna|sezona)\b/gi;
  while ((m = reCz.exec(t))) add([Number(m[1])]);

  return [...out].sort((a, b) => a - b);
}

// Split title into sections by season: "X S01-S02 (CZ) / S03-S06 (EN)" → [{ text, seasons:[1,2] }, { text, seasons:[3..6] }].
// Split only on "/", "|", "+", ";" and only when both sides mention seasons – "(CZ/EN)" remains intact.
function seasonSegments(title) {
  const pieces = String(title || '').split(/([/|+;])/);
  const raw = [];
  for (let i = 0; i < pieces.length; i += 2) {
    const text = pieces[i] + (pieces[i + 1] || '');
    if (!raw.length || parseSeasons(pieces[i]).length) raw.push(text);
    else raw[raw.length - 1] += text;
  }
  // leading section without a season ("Název / Name S01-S03") belongs to the following section
  if (raw.length > 1 && !parseSeasons(raw[0]).length) raw.splice(0, 2, raw[0] + raw[1]);
  // Each season belongs to the first section mentioning it.
  const seen = new Set();
  return raw.map((text) => {
    const own = parseSeasons(text).filter((n) => !seen.has(n));
    own.forEach((n) => seen.add(n));
    return { text: text.replace(/[\s/|+;]+$/, '').trim(), seasons: own };
  }).filter((x) => x.seasons.length);
}

// Release coverage: { seasons, segments }. If no season is mentioned, return an empty array.
function seasonCoverage(title) {
  const seasons = parseSeasons(title);
  const segments = seasons.length > 1 ? seasonSegments(title) : [];
  return { seasons, segments: segments.length > 1 ? segments : [] };
}

// [1,2,3] → "01.–03."   [1,3] → "01., 03."   (in English "1–3", "1, 3")
function formatSeasons(list) {
  const s = [...list].sort((a, b) => a - b);
  const pad = (n) => t('common.seasonNum', { n, nn: String(n).padStart(2, '0') });
  if (s.length === 1) return pad(s[0]);
  const contiguous = s.every((n, i) => i === 0 || n === s[i - 1] + 1);
  return contiguous ? `${pad(s[0])}–${pad(s[s.length - 1])}` : s.map(pad).join(', ');
}

module.exports = { parseSeasons, seasonSegments, seasonCoverage, formatSeasons };
