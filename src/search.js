// Upgrade search: fetch releases through Radarr/Sonarr interactive searches (all Prowlarr indexers),
// evaluate language, quality and seeders, and create a proposal for approval.
//
// For TV shows, in addition to single-season packs, support:
//  - multi-season packs ("S01-S04 (CZ/EN)", "S01-S02 (CZ) / S03-S06 (EN)") – one shared proposal for all
//    affected seasons (groupKey "sonarr:<id>:multi"), downloaded through Sonarr with manually specified episodes (override),
//  - sets of individual episodes if no pack exists and every episode needing an upgrade has a better release.
const crypto = require('node:crypto');
const L = require('./lang');
const C = require('./codec');
const S = require('./seasons');
const { newId, stagingFor } = require('./store');
const { fileState, minCodec } = require('./library');
const { mergeCandidates, badDonorOf, badDonorsAmong, badDonorCode, badDonorLengthMin, neededLang, indexerFailing } = require('./merge');
const W = require('./watch');
const D = require('./donors');
const LC = require('./langcheck');
const { t } = require('./i18n');

// Radarr/Sonarr rejection reasons that make a release unsuitable for a proposal.
// (Other reasons – "not an upgrade", "quality not in profile", "file meets cutoff" – are intentionally ignored,
//  because those rules do not account for language. We handle "Multi-season releases are not supported" ourselves.)
const HARD_REJECT = /unknown (movie|series)|unable to (match|parse|identify)|wrong (movie|series|season|episode)|blocklist|sample|hardcoded|already in (the )?(download )?queue|in (the )?queue already|not wanted in (this )?season|couldn.t find|does not match|wasn.t requested/i;
const MULTI_SEASON_REJECT = /multi-season/i;
// "Already in queue" is acceptable for the first download (firstgrab.js); the external download may be cancelled.
const QUEUE_REJECT = /queue/i;

const CONF_RANK = { sure: 2, likely: 1, guess: 0 };
const CONF_BY_RANK = ['guess', 'likely', 'sure'];
// Scan order: secondary language only (best chance of finding a dub), unknown, then primary only (look for secondary too).
const TIER_PRIORITY = { 1: 0, 0: 1, 2: 2, 3: 3 };

const seasonLabel = (title, seasons) => t('search.seasonLabel', { title, seasons: S.formatSeasons(seasons), count: seasons.length });

function itemLabel(item) {
  if (item.app === 'sonarr') return seasonLabel(item.title, [item.season]);
  return `${item.title} (${item.year})`;
}

const groupKeyOf = (item) => `sonarr:${item.arrId}:multi`;

// Stable short candidate ID (for web, Telegram and ntfy buttons – ordering changes after a new search).
// The same release may appear twice in a proposal (file replacement and audio addition), so a merge has its own ID;
// otherwise the "Download" button could start a merge (or vice versa). Replacement retains the original ID.
const hash10 = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10);
// For an additional dub, the ID also includes the language: one release (CZ/SK) can be a donor for two languages in the same proposal.
const candId = (c) => hash10(c.kind === 'merge' ? `merge|${c.guid}${c.extraLang ? `|${c.mergeLang}` : ''}` : c.kind === 'cutmatch' ? `cutmatch|${c.guid}|${c.donor?.guid}` : String(c.guid));
// Candidate by ID (string) or position (number – internal calls only).
function resolveCandidate(p, ref) {
  const list = p?.candidates || [];
  if (typeof ref === 'number') return ref >= 0 && ref < list.length ? ref : -1;
  const idx = list.findIndex((c) => candId(c) === String(ref));
  if (idx >= 0) return idx;
  // Legacy merge button (ID derived only from GUID): only if the release appears once in the proposal, otherwise ambiguous.
  const legacy = list.map((c, i) => (hash10(String(c.guid)) === String(ref) ? i : -1)).filter((i) => i >= 0);
  return legacy.length === 1 ? legacy[0] : -1;
}

// Download/merge ended unsuccessfully with no replacement → reopen the proposal with the remaining candidates.
function reopenProposal(ctx, job, { dropGuid = null, note } = {}) {
  const p = ctx.store.s.proposals[job.proposalId];
  if (!p || p.status !== 'grabbed' || p.downloadId !== job.id) return;
  if (dropGuid) p.candidates = (p.candidates || []).filter((c) => c.guid !== dropGuid);
  // A fallback search may have created a new proposal for the same item in the meantime – just close the old one.
  const keys = proposalKeys(p);
  const newer = Object.values(ctx.store.s.proposals).some((x) => x !== p && x.status === 'pending'
    && Boolean(x.groupKey) === Boolean(p.groupKey) && proposalKeys(x).some((k) => keys.includes(k)));
  p.status = p.candidates?.length && !newer ? 'pending' : 'expired';
  p.note = note || null;
  p.updatedAt = new Date().toISOString();
  p.searchedAt = 0; // recheck seeders before the next download
  delete p.grabbedIdx;
  delete p.grabbedGuid;
  delete p.grabbedKind;
  delete p.downloadId;
  ctx.store.save();
}
const proposalKeys = (p) => p.itemKeys || [p.itemKey];

// After a library scan: the proposal used files that are no longer current (new episode, file replaced outside Updaterr) –
// an episode set would omit the new episode, a merge would target a different file. Discard the proposal and search again.
function expireStaleProposals(ctx) {
  const { store } = ctx;
  const ids = (list) => [...(list || [])].sort((a, b) => a - b).join();
  let n = 0;
  for (const p of Object.values(store.s.proposals || {})) {
    if (p.status !== 'pending' || p.first || !p.current?.fileIds) continue;
    const items = proposalKeys(p).map((k) => store.s.items[k]);
    if (items.some((i) => !i || i.missing)) continue;
    if (ids(items.flatMap((i) => i.current.fileIds || [])) === ids(p.current.fileIds)) continue;
    Object.assign(p, { status: 'expired', note: t('search.stale.note'), updatedAt: new Date().toISOString() });
    if (!ctx.busyKeys?.().has(p.itemKey)) ctx.searcher?.enqueue(p.itemKey, { reason: t('search.reason.libraryChange') });
    store.log('info', t('search.stale.log', { label: p.label }));
    n++;
  }
  return n;
}

// want – wanted languages for the item (W.wantOf), null = both languages; codec – wanted video format (W.codecOf), null = ignore
// "Only add audio" mode: the existing file's video is never changed – Radarr/Sonarr manages video quality.
const mergeOnly = (settings) => Boolean(settings.mergeEnabled && settings.mergeOnly);

function itemNeeds(item, settings, want = null, codec = null) {
  const c = item.current || {};
  const lang = L.wantScore(c.tier, want, item.origLang) < 3;
  // Adding audio cannot improve video quality or codec, nor replace a truncated file.
  // Additional dubbing languages are added only as tracks – searching makes sense only when merging is enabled.
  const extra = Boolean(settings.mergeEnabled) && L.audioVerified(c) && (c.extraMissing || []).some((x) => L.extra().includes(x));
  if (mergeOnly(settings)) return { lang, quality: false, codec: false, broken: false, extra, any: lang || extra };
  const quality = settings.qualityUpgrades && c.res > 0 && c.res < settings.maxResolution;
  // Ignore codecs not reported by MediaInfo (null): we do not know whether they are older.
  const vcodec = Boolean(codec) && c.vcodec != null && c.vcodec < C.wantRank(codec);
  // Truncated/corrupt file (library.js truncationOf): look for a replacement even if the language matches.
  const broken = Boolean(c.truncated);
  return { lang, quality, codec: vcodec, broken, extra, any: lang || quality || vcodec || broken || extra };
}

// Combined state of several seasons (proposal/download of a multi-season pack).
function combineCurrent(items) {
  const cs = items.map((i) => i.current);
  if (cs.length === 1) return { ...cs[0] };
  const uniq = (k) => [...new Set(cs.map((c) => c[k]))].join(' | ');
  const tierCounts = [0, 0, 0, 0];
  cs.forEach((c) => (c.tierCounts || []).forEach((n, t) => { tierCounts[t] += n; }));
  return {
    tier: Math.min(...cs.map((c) => c.tier)),
    audio: uniq('audio'),
    audioSource: cs.some((c) => c.audioSource === 'nazev') ? 'nazev' : 'mediainfo',
    quality: uniq('quality'),
    qrank: Math.min(...cs.map((c) => c.qrank)),
    res: Math.min(...cs.map((c) => c.res)),
    vcodec: minCodec(cs),
    vcodecName: uniq('vcodecName'),
    size: cs.reduce((a, c) => a + (c.size || 0), 0),
    files: cs.reduce((a, c) => a + (c.files || 0), 0),
    fileIds: cs.flatMap((c) => c.fileIds || []).sort((a, b) => a - b),
    tierCounts,
  };
}

function rejectionsOf(r) {
  return (r.rejections || []).map((x) => (typeof x === 'string' ? x : x?.reason || '')).filter(Boolean);
}

function isLocalIndexer(name, settings) {
  const n = String(name || '').toLowerCase();
  return String(settings.localIndexers || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean).some((x) => n.includes(x));
}

const releaseRes = (r) => L.resolutionOf(r.quality) || L.resolutionFromTitle(r.title);
const qualityName = (r, res) => (r.quality?.quality?.name && r.quality.quality.name !== 'Unknown' ? r.quality.quality.name : `${res}p`);
const indexerName = (r) => String(r.indexer || '').replace(/\s*\(Prowlarr\)\s*$/i, '');

// Number of episodes in the season that currently have a better language than the release would provide (the season is rated by its worst episode,
// so a primary-only pack upgrades a season with one secondary-only episode – but would downgrade the other
// episodes that have both languages).
function worsenedEpisodes(cur, tier, sc = (x) => x) {
  return (cur.tierCounts || []).reduce((a, n, x) => a + (sc(x) > sc(tier) ? n || 0 : 0), 0);
}

// Is the release better than the current state? → { kind, warnings, worse, worseText, lowerRes } or null
//   sc – score with respect to the wanted languages (L.wantScore)
//   vc – release codec (C.codecOfTitle, null = unspecified), want – wanted codec rank (C.wantRank, null = ignore)
//   langs – wanted languages (W.wantOf, null = both): a release without them is not proposed even for quality or format upgrades.
function judge(cur, tier, res, st, sc = (x) => x, { vc = null, want = null, langs = null } = {}) {
  const warnings = [];
  let lowerRes = false;
  const offTarget = Boolean(langs) && sc(tier) < 3;
  // When a format is specified, warn if the release would downgrade the codec (H.265 → H.264).
  const codecDrop = () => {
    if (want && cur.vcodec != null && vc != null && vc < cur.vcodec) warnings.push(t('search.warn.codecDrop', { from: C.nameOf(cur.vcodec), to: C.nameOf(vc) }));
  };
  const lower = () => {
    warnings.push(t('search.warn.lowerRes', { from: cur.res, to: res }));
    lowerRes = true;
  };
  const verdict = (kind) => {
    const worse = worsenedEpisodes(cur, tier, sc);
    const worseText = worse ? t('search.warn.worsens', { count: worse, tier: L.tierLabel(tier) }) : null;
    if (worseText) warnings.push(worseText);
    return { kind, warnings, worse, worseText, ...(lowerRes ? { lowerRes: true } : {}) };
  };
  // Truncated/corrupt file: replace with a complete file even in the same language (and possibly at lower resolution).
  if (cur.truncated && sc(tier) >= sc(cur.tier)) {
    if (res < cur.res) lower();
    codecDrop();
    return verdict(sc(tier) > sc(cur.tier) ? 'language' : 'repair');
  }
  if (sc(tier) > sc(cur.tier)) {
    if (res < cur.res) {
      if (!st.allowLowerQualityForLanguage) return null;
      lower();
    }
    codecDrop();
    return verdict('language');
  }
  // Release without wanted languages (only primary wanted, release has only secondary): quality or format cannot compensate.
  if (offTarget) return null;
  // Newer video format: requested codec, language and resolution must not be downgraded.
  if (want && cur.vcodec != null && cur.vcodec < want && vc != null && vc >= want && sc(tier) >= sc(cur.tier) && res >= cur.res) {
    return verdict('codec');
  }
  // (with wanted languages a release that has them and one more is as good: CZ → CZ + EN in a better picture)
  if (sc(tier) === sc(cur.tier) && tier >= cur.tier && st.qualityUpgrades && res > cur.res) {
    codecDrop();
    return verdict('quality');
  }
  return null;
}

// Common release filters. Returns the rejection reason (stats key), or null.
function basicReject(r, ctx, { allowMultiSeason = false, ignoreQueue = false } = {}) {
  const st = ctx.store.settings;
  if (ctx.store.s.ignoredGuids[r.guid]) return 'ignored';
  const rej = rejectionsOf(r).filter((x) => !(allowMultiSeason && MULTI_SEASON_REJECT.test(x)) && !(ignoreQueue && QUEUE_REJECT.test(x)));
  if (rej.some((x) => HARD_REJECT.test(x) || MULTI_SEASON_REJECT.test(x))) return 'rejected';
  if (L.JUNK_RE.test(r.title) || /cam|telesync|telecine|workprint|dvdscr/i.test(r.quality?.quality?.source || '')) return 'junk';
  if (r.protocol !== 'usenet' && (Number(r.seeders) || 0) < st.minSeeders) return 'dead';
  const res = releaseRes(r);
  if (!res || res < st.minResolution || res > st.maxResolution) return 'res';
  return null;
}

// Candidate has worse video than the current file (in exchange for better language). Older entries contain only the warning text.
const lowerRes = (c) => Boolean(c?.lowerRes ?? (c?.warnings || []).some((w) => w.includes('nižší')));

function makeCandidate(r, { lang, tier, res, kind, warnings, lowerRes: lower = false }) {
  const vcodec = C.codecOfTitle(r.title);
  const isTorrent = r.protocol !== 'usenet';
  return {
    guid: r.guid,
    indexerId: r.indexerId,
    indexer: indexerName(r),
    title: r.title,
    size: r.size || 0,
    seeders: isTorrent ? Number(r.seeders) || 0 : null,
    leechers: isTorrent ? Number(r.leechers) || 0 : null,
    protocol: r.protocol,
    quality: qualityName(r, res),
    res,
    qrank: L.qualityRank(L.resolutionOf(r.quality) ? r.quality : { quality: { ...r.quality?.quality, resolution: res } }),
    vcodec,
    vcodecName: vcodec != null ? C.nameOf(vcodec, r.title.match(/vp9/i)?.[0]) : null,
    tier,
    pri: lang.pri,
    sec: lang.sec,
    confidence: lang.confidence,
    notes: [...lang.notes],
    kind,
    warnings,
    ...(lower ? { lowerRes: true } : {}),
    ageDays: Math.round(r.ageHours != null ? r.ageHours / 24 : r.age || 0),
    infoUrl: r.infoUrl || r.commentUrl || null,
    infoHash: r.infoHash || null,
    arrRejections: rejectionsOf(r),
    // for Sonarr override (multi-season packs)
    arr: { quality: r.quality, languages: r.languages || [] },
  };
}

// Multi-season pack: separate language for each section of the title ("S01-S02 (CZ) / S03-S06 (EN)").
function packLangs(r, evalOpts) {
  const fullLang = L.evaluateRelease(r.title, evalOpts);
  const segments = S.seasonSegments(r.title);
  const langFor = (season) => {
    const seg = segments.length > 1 ? segments.find((x) => x.seasons.includes(season)) : null;
    if (!seg) return fullLang;
    const p = L.parseReleaseTitle(seg.text);
    if (!p.audio.size && !p.subs.size && !p.multi && !p.dual) return fullLang;
    // Sonarr reports languages for the whole release; do not apply them to a segment with its own language.
    return L.evaluateRelease(seg.text, { ...evalOpts, arrLangs: [] });
  };
  return { segments, langFor };
}

// Duplicates (same release on several indexers / repeated): keep the one with the most seeders, then sort.
//   wantCodec – requested codec rank (C.wantRank): after language, prefer releases that meet it.
function rank(out, wantCodec = null) {
  const codecOk = (c) => (wantCodec && c.vcodec != null && c.vcodec >= wantCodec ? 1 : 0);
  const dedup = new Map();
  for (const c of out) {
    const k = c.title.toLowerCase().replace(/[^a-z0-9]+/g, '') + ':' + Math.round(c.size / 50e6);
    const prev = dedup.get(k);
    if (!prev || (c.seeders || 0) > (prev.seeders || 0)) dedup.set(k, c);
  }
  return [...dedup.values()].sort((a, b) =>
    b.tier - a.tier ||
    codecOk(b) - codecOk(a) ||
    CONF_RANK[b.confidence] - CONF_RANK[a.confidence] ||
    (b.targetSeasons?.length || 1) - (a.targetSeasons?.length || 1) ||
    b.res - a.res ||
    // Put seeders in logarithmic buckets so 400 vs 380 seeders does not outweigh a better source.
    Math.floor(Math.log2((b.seeders ?? 64) + 1)) - Math.floor(Math.log2((a.seeders ?? 64) + 1)) ||
    b.qrank - a.qrank ||
    (b.seeders || 0) - (a.seeders || 0));
}

// Evaluate a list of releases against the item's current state.
//   siblings – { [season]: item } other seasons of the same show in the library (for multi-season packs)
// Returns { candidates (movies / single-season packs), multi (multi-season packs), stats }.
function evaluateReleases(item, releases, ctx, { siblings } = {}) {
  const st = ctx.store.settings;
  const cur = item.current;
  const want = W.wantOf(ctx.store, item);
  const sc = (t) => L.wantScore(t, want, item.origLang);
  const wantCodec = C.wantRank(W.codecOf(ctx.store, item));
  const out = [];
  const multi = [];
  const stats = { total: releases.length, notPack: 0, multiSeason: 0, dead: 0, junk: 0, rejected: 0, notBetter: 0, size: 0, res: 0, ignored: 0 };
  const seasonItems = { ...(siblings || {}), ...(item.app === 'sonarr' ? { [item.season]: item } : {}) };
  const known = Object.values(seasonItems).map((i) => i.episodeCount || i.current.files || 0).filter(Boolean);
  const avgEpisodes = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 10;
  const lowSeeds = (r) => r.protocol !== 'usenet' && (Number(r.seeders) || 0) < st.minSeeders * 3;

  for (const r of releases) {
    let seasons = null;
    if (item.app === 'sonarr') {
      // Individual episodes are handled by evaluateEpisodeSet.
      if (!r.fullSeason) { stats.notPack++; continue; }
      seasons = S.parseSeasons(r.title);
      if (seasons.length <= 1) seasons = [r.mappedSeasonNumber ?? r.seasonNumber];
      if (!seasons.includes(item.season)) { stats.notPack++; continue; }
      if (seasons.length > 1 && !st.multiSeasonPacks) { stats.notPack++; continue; }
    }
    const isMulti = seasons?.length > 1;

    const why = basicReject(r, ctx, { allowMultiSeason: isMulti });
    if (why) { stats[why]++; continue; }
    const res = releaseRes(r);

    const sizeGB = (r.size || 0) / 1024 ** 3;
    if (item.app === 'radarr' && sizeGB > st.maxMovieSizeGB) { stats.size++; continue; }
    if (item.app === 'sonarr') {
      const episodes = seasons.reduce((a, s) => a + (seasonItems[s]?.episodeCount || seasonItems[s]?.current.files || avgEpisodes), 0);
      if (sizeGB / Math.max(1, episodes) > st.maxEpisodeSizeGB) { stats.size++; continue; }
    }

    const evalOpts = { origLang: item.origLang, arrLangs: r.languages, localIndexer: isLocalIndexer(r.indexer, st) };

    if (!isMulti) {
      const lang = L.evaluateRelease(r.title, evalOpts);
      const tier = L.fileTier(lang, item.origLang);
      const verdict = judge(cur, tier, res, st, sc, { vc: C.codecOfTitle(r.title), want: wantCodec, langs: want });
      if (!verdict) { stats.notBetter++; continue; }
      const warnings = verdict.warnings;
      if (!L.audioVerified(cur)) warnings.push(t('search.warn.currentGuessed'));
      if (lang.confidence === 'guess') warnings.push(t('search.warn.releaseGuess'));
      if (lowSeeds(r)) warnings.push(t('search.warn.lowSeeds'));
      const cut = item.app === 'radarr' && otherCut(ctx, item, r);
      if (cut) warnings.unshift(cut);
      if (cur.truncated) warnings.unshift(truncatedWarning(cur));
      const c = makeCandidate(r, { lang, tier, res, kind: verdict.kind, warnings, lowerRes: verdict.lowerRes });
      if (verdict.worse) c.worsens = verdict.worse;
      if (cut) c.otherEdition = true;
      if (cur.truncated) c.replacesTruncated = true;
      const why = mergeFailedNote(ctx, item, r);
      if (why) {
        c.notes.unshift(why.note);
        c.badDonorId = why.id;
      }
      out.push(c);
      continue;
    }

    stats.multiSeason++;
    const { segments, langFor } = packLangs(r, evalOpts);
    const seasonTiers = {};
    const targets = [];
    const warnings = new Set();
    let kind = 'quality';
    let shown = null; // language of the weakest season being replaced (for flags and confidence)
    let lower = false;
    let worsens = 0;
    for (const s of seasons) {
      const lang = langFor(s);
      const tier = L.fileTier(lang, item.origLang);
      seasonTiers[s] = tier;
      const sib = seasonItems[s];
      if (!sib) continue; // season not in the library – extra in this pack
      if (sib !== item && sib.ignoredUntil && Date.parse(sib.ignoredUntil) > Date.now()) continue;
      const verdict = judge(sib.current, tier, res, st, sc, { vc: C.codecOfTitle(r.title), want: wantCodec, langs: want });
      if (!verdict) continue;
      targets.push(s);
      if (verdict.kind === 'language') kind = 'language';
      else if (verdict.kind === 'codec' && kind !== 'language') kind = 'codec';
      if (verdict.lowerRes) lower = true;
      verdict.warnings.filter((w) => w !== verdict.worseText).forEach((w) => warnings.add(w));
      worsens += verdict.worse || 0;
      if (!L.audioVerified(sib.current)) warnings.add(t('search.warn.currentGuessed'));
      if (!shown || tier < shown.tier || (tier === shown.tier && CONF_RANK[lang.confidence] < CONF_RANK[shown.lang.confidence])) shown = { lang, tier };
    }
    if (!targets.includes(item.season)) { stats.notBetter++; continue; }
    if (worsens) warnings.add(t('search.warn.worsensPack', { count: worsens }));
    if (shown.lang.confidence === 'guess') warnings.add(t('search.warn.releaseGuess'));
    if (lowSeeds(r)) warnings.add(t('search.warn.lowSeeds'));
    const c = makeCandidate(r, { lang: shown.lang, tier: shown.tier, res, kind, warnings: [...warnings], lowerRes: lower });
    if (worsens) c.worsens = worsens;
    const extra = seasons.filter((s) => !targets.includes(s));
    c.notes.unshift(extra.length
      ? t('search.note.multiPackReplaces', { seasons: S.formatSeasons(seasons), targets: S.formatSeasons(targets), count: targets.length })
      : t('search.note.multiPack', { seasons: S.formatSeasons(seasons) }));
    if (segments.length > 1) c.notes.push(seasons.map((s) => `S${String(s).padStart(2, '0')} ${L.tierLabel(seasonTiers[s])}`).join(', '));
    Object.assign(c, {
      seasons,
      targetSeasons: targets,
      itemKeys: targets.map((s) => seasonItems[s].key),
      seasonTiers,
      searchSeason: item.season,
      searchedAt: Date.now(),
    });
    multi.push(c);
  }

  const merges = mergeCandidates(item, releases, ctx, { HARD_REJECT, rejectionsOf, isLocalIndexer });
  // A dub for the existing cut (merge without a different edit) is preferable to replacing the cut; do not propose the latter then.
  // Only add audio: no whole-file replacement (not even by another dubbed cut of the movie – cutmatch).
  if (mergeOnly(st)) return { candidates: [], multi: [], merges, combos: [], stats };
  const combos = merges.some((m) => !m.otherCut && !m.extraLang) ? [] : cutMatchCandidates(item, releases, ctx);
  return { candidates: rank(out, wantCodec), multi: rank(multi, wantCodec), merges, combos, stats };
}

// Replacing the whole file with another cut of the movie (theatrical instead of Extended): warn so it cannot download without approval.
// We know for certain if a merge with this release failed because of duration; otherwise infer from the title only.
// With a truncated file, duration tells us nothing about the cut; only the title remains.
function otherCut(ctx, item, r) {
  const bad = !item.current.truncated && badDonorOf(ctx.store, item.key, r);
  const min = badDonorLengthMin(bad);
  if (min) return t('search.warn.otherCutLength', { min });
  return L.editionWarning(item.current.sceneName, r.title);
}

// Bonus discs and supplemental material are not the movie and cannot serve as replacement video.
const EXTRAS_RE = /\b(bonus|featurettes?|extras|special[ ._-]features|behind[ ._-]the[ ._-]scenes|appendices)\b/i;

// Slot ('pri' | 'sec') for the language with code `code` (neededLang returns the code).
const slotOf = (code) => (code === L.primary() ? 'pri' : 'sec');

// A dub exists only for a different cut than the current file (theatrical dub, Extended file), or
// the file is truncated: offer a pair – a release in the current language, but in the cut that matches the dub by title,
// then add audio from the donor after import (downloads.js chainMerge). Video quality is thus preserved
// (compared with replacing it with a dubbed 720p release). Movies only, always requiring approval.
function cutMatchCandidates(item, releases, ctx) {
  const st = ctx.store.settings;
  const cur = item.current;
  if (item.app !== 'radarr' || !st.mergeEnabled || !D.anyClient(ctx) || !stagingFor(st, item.app) || !L.audioVerified(cur)) return [];
  const need = neededLang(item, W.wantOf(ctx.store, item));
  if (!need) return [];
  const needSlot = slotOf(need);
  const haveSlot = needSlot === 'pri' ? 'sec' : 'pri';
  const curCut = L.editionOf(cur.sceneName);
  const donors = [];
  const bases = [];
  for (const r of releases) {
    if (basicReject(r, ctx) || EXTRAS_RE.test(r.title)) continue;
    const lang = L.evaluateRelease(r.title, { origLang: item.origLang, arrLangs: r.languages, localIndexer: isLocalIndexer(r.indexer, st) });
    if (lang.confidence === 'guess') continue;
    const x = { r, lang, res: releaseRes(r), cut: L.editionOf(r.title) };
    const sizeGB = (r.size || 0) / 1024 ** 3;
    if (lang[needSlot]) {
      if (!D.canDownload(ctx, r) || sizeGB > st.mergeMaxDonorGB) continue;
      // Donor, který k souboru nesedí jen délkou, se k nové verzi hodit může; jiné selhání (mrtvý torrent) ne
      const bad = badDonorOf(ctx.store, item.key, r);
      if (bad && badDonorCode(bad) !== 'length') continue;
      // The cut can only be inferred from its title – the donor title must indicate a different cut from the file (any cut if truncated).
      if (!cur.truncated && (x.cut.key === curCut.key || !otherCut(ctx, item, r))) continue;
      donors.push(x);
    } else if (lang[haveSlot] && sizeGB <= st.maxMovieSizeGB && !/br-?disk/i.test(r.quality?.quality?.name || '')) {
      bases.push(x);
    }
  }
  const conf = (l) => CONF_RANK[l.confidence];
  const seeds = (r) => Math.floor(Math.log2((Number(r.seeders) || 0) + 1));
  // Video: first, releases not significantly smaller than the current file (no bitrate downgrade – this cannot be
  // determined for a truncated file), with healthy seeders and a better source; then more seeders and smaller downloads.
  const big = (x) => Boolean(cur.truncated || !cur.size || (x.r.size || 0) >= cur.size * 0.7);
  const healthy = (x) => (Number(x.r.seeders) || 0) >= st.minSeeders * 3;
  donors.sort((a, b) => Number(b.lang.pri && b.lang.sec) - Number(a.lang.pri && a.lang.sec) || conf(b.lang) - conf(a.lang) || D.seedRank(b.r) - D.seedRank(a.r) || a.r.size - b.r.size);
  bases.sort((a, b) => b.res - a.res || Number(big(b)) - Number(big(a)) || Number(healthy(b)) - Number(healthy(a)) || conf(b.lang) - conf(a.lang) ||
    L.qualityRank(b.r.quality) - L.qualityRank(a.r.quality) || seeds(b.r) - seeds(a.r) || a.r.size - b.r.size);

  const out = [];
  const cuts = new Set();
  for (const d of donors) {
    if (cuts.has(d.cut.key)) continue;
    // Video must be no worse than the current file (or the donor if truncated), and the donor alone must not be a better choice.
    // The two best video releases provide a choice between a smaller download and better quality.
    const fit = bases.filter((x) => x.cut.key === d.cut.key && x.res >= (cur.truncated ? d.res : cur.res) && !(d.lang[haveSlot] && d.res >= x.res)).slice(0, 2);
    if (!fit.length) continue;
    cuts.add(d.cut.key);
    for (const b of fit) out.push(cutMatchCandidate(item, b, d, { need, haveSlot, curCut, conf, st }));
  }
  return out.slice(0, 2);
}

// Candidate from a pair of video (b) and audio source (d).
function cutMatchCandidate(item, b, d, { need, haveSlot, curCut, conf, st }) {
  const cur = item.current;
  const lang = { pri: true, sec: true, confidence: CONF_BY_RANK[Math.min(conf(b.lang), conf(d.lang))], notes: [] };
  const warnings = [];
  if (cur.truncated) warnings.push(truncatedWarning(cur));
  else warnings.push(t('search.cut.warnOther', { cur: curCut.label, rel: b.cut.label, lang: L.label(need) }));
  warnings.push(t('search.cut.warnByTitle'));
  if (Number(b.r.seeders) < st.minSeeders * 3) warnings.push(t('search.warn.lowSeeds'));
  if (!D.isUsenet(d.r) && Number(d.r.seeders) < st.minSeeders * 3) warnings.push(t('search.cut.warnDonorSeeds'));
  const c = makeCandidate(b.r, { lang, tier: L.fileTier(lang, item.origLang), res: b.res, kind: 'cutmatch', warnings });
  c.baseTier = L.fileTier(b.lang, item.origLang);
  c.baseSize = c.size;
  c.size += d.r.size || 0;
  if (!D.isUsenet(d.r)) c.seeders = c.seeders == null ? Number(d.r.seeders) || 0 : Math.min(c.seeders, Number(d.r.seeders) || 0);
  c.notes = [t('search.cut.note', {
    cut: b.cut.label, quality: c.quality, have: L.label(L.slotCode(haveSlot)), lang: L.label(need), title: d.r.title,
    gb: ((d.r.size || 0) / 1024 ** 3).toFixed(1), alive: D.aliveText({ seeders: D.isUsenet(d.r) ? null : d.r.seeders, protocol: d.r.protocol, ageDays: D.ageDays(d.r) }),
  })];
  c.donor = { guid: d.r.guid, indexerId: d.r.indexerId, indexer: indexerName(d.r), title: d.r.title, size: d.r.size || 0, seeders: D.seedersOf(d.r), mergeLang: need, infoHash: d.r.infoHash || null,
    ...(D.isUsenet(d.r) ? { protocol: 'usenet', ageDays: D.ageDays(d.r) } : {}) };
  if (!cur.truncated) c.otherEdition = true;
  return c;
}

// Where to place the pair from cutMatchCandidates in the proposal: before the first worse option (lower language score, poorer video,
// different movie cut, truncated-file replacement). Merging tracks into the current file (same cut) stays first.
function withCutMatch(top, combos) {
  if (!combos.length) return top;
  const worse = (c) => !(c.kind === 'merge' && !c.otherCut) &&
    (c.tier < combos[0].tier || c.otherEdition || c.otherCut || c.replacesTruncated || lowerRes(c));
  const i = top.findIndex(worse);
  return i < 0 ? [...top, ...combos] : [...top.slice(0, i), ...combos, ...top.slice(i)];
}

// Why a release has no "Add audio": a previous attempt to merge with it failed (badDonors); offer only whole-file
// replacement. otherCut already warns about duration; report other reasons here (synchronization, etc.).
// Returns { note, id } – the entry ID so the donor can be unblocked and retried directly from the proposal.
// An episode set can only replace files because some donors for audio addition have previously failed; explain why
// and provide an unblock link (badDonorId may contain several comma-separated IDs).
function noteBlockedMergeSet(ctx, item, releases, set) {
  const eps = releases.filter((r) => !r.fullSeason && (r.mappedSeasonNumber ?? r.seasonNumber) === item.season);
  const bad = badDonorsAmong(ctx.store, item.key, eps);
  if (!bad.length) return;
  // older entries have a prefix meaning "Nothing could be merged: " before the reason
  const reason = (b) => String(b.reason || t('search.mergeFailed')).replace(/^Nic nešlo sloučit:\s*/, '');
  const what = bad.slice(0, 3).map((b) => `${(b.title.match(/S\d{1,2}E\d{1,3}/i) || [b.title])[0]}: ${reason(b)}`).join('; ') + (bad.length > 3 ? '; …' : '');
  set.notes.unshift(t('search.note.mergeSetBlocked', { what }));
  set.badDonorId = bad.map((b) => b.id).join(',');
}

function mergeFailedNote(ctx, item, r) {
  if (item.current.truncated) return null;
  const bad = badDonorOf(ctx.store, item.key, r);
  if (!bad || badDonorCode(bad) === 'length') return null;
  // older entries have a prefix meaning "Nothing could be merged: " before the reason
  const reason = String(bad.reason || t('search.mergeFailed')).replace(/^Nic nešlo sloučit:\s*/, '');
  return { note: t('search.note.mergeFailed', { reason }), id: bad.id };
}

// Warn for every replacement of a truncated file (W.autoAllowed will not download it without approval).
const truncatedWarning = (cur) => t('search.warn.truncated', { file: cur.truncated.fileMin, runtime: cur.truncated.runtimeMin });

// Proposal order: merge tracks first if replacing the whole file would not meet the goal or would downgrade video.
function arrange(main, merges) {
  if (!merges.length) return main;
  const best = main[0];
  // (a guessed language too: a sure added track must not wait behind a guess, nor lose its automatic download to it)
  const mergeFirst = !best || best.tier < 3 || lowerRes(best) || best.confidence === 'guess';
  return mergeFirst ? [...merges, ...main] : [...main, ...merges];
}

// --- Episode sets -------------------------------------------------------------------
// [2, 6, 7, 8] → "E02, E06–E08"
function epRanges(nums) {
  const e = (n) => 'E' + String(n).padStart(2, '0');
  return nums.reduce((acc, n) => {
    const last = acc[acc.length - 1];
    if (last && n === last[1] + 1) last[1] = n; else acc.push([n, n]);
    return acc;
  }, []).map(([a, b]) => (a === b ? e(a) : `${e(a)}–${e(b)}`)).join(', ');
}

// If a season has no usable pack, find a live and better release for each episode (with a file) below the target score:
// an individual episode (or "S01E01-02"). If successful for every episode, create one candidate.
//   episodes – show episodes from Sonarr (/episode), files – { [episodeFileId]: file } (/episodefile)
function evaluateEpisodeSet(item, releases, ctx, { episodes, files }) {
  const st = ctx.store.settings;
  const cur = item.current;
  const want = W.wantOf(ctx.store, item);
  const sc = (t) => L.wantScore(t, want, item.origLang);
  const have = episodes
    .filter((e) => e.seasonNumber === item.season && e.hasFile && files[e.episodeFileId])
    .map((e) => ({ id: e.id, num: e.episodeNumber, state: fileState(files[e.episodeFileId], item.origLang) }));
  if (!have.length) return null;

  // Usable releases for episodes of this season.
  const opts = [];
  for (const r of releases) {
    if (r.fullSeason) continue;
    const eps = (r.mappedEpisodeInfo || []).filter((e) => e.seasonNumber === item.season);
    if (!eps.length || (r.mappedSeasonNumber ?? r.seasonNumber) !== item.season) continue;
    if (basicReject(r, ctx)) continue;
    const res = releaseRes(r);
    if ((r.size || 0) / 1024 ** 3 / eps.length > st.maxEpisodeSizeGB) continue;
    const lang = L.evaluateRelease(r.title, { origLang: item.origLang, arrLangs: r.languages, localIndexer: isLocalIndexer(r.indexer, st) });
    opts.push({ r, res, lang, tier: L.fileTier(lang, item.origLang), ids: eps.map((e) => e.id), nums: eps.map((e) => e.episodeNumber) });
  }
  if (!opts.length) return null;

  // Highest achievable goal: each episode below the goal must have a release with a score ≥ goal
  // (with selected languages, only "has all wanted languages" = 3).
  for (const goal of (want ? [3] : [3, 2, 1]).filter((x) => x > sc(cur.tier))) {
    const needing = have.filter((e) => sc(e.state.tier) < goal);
    if (!needing.length) continue;
    const chosen = new Map();
    const warnings = new Set();
    let lower = false;
    let ok = true;
    for (const ep of needing) {
      const fits = opts.filter((o) => o.ids.includes(ep.id) && sc(o.tier) >= goal && (o.res >= ep.state.res || st.allowLowerQualityForLanguage));
      if (!fits.length) { ok = false; break; }
      // Prefer an already selected release that also covers this episode (S01E01-02).
      const best = fits.find((o) => chosen.has(o.r.guid)) || fits.sort((a, b) =>
        b.tier - a.tier || CONF_RANK[b.lang.confidence] - CONF_RANK[a.lang.confidence] || b.res - a.res ||
        (Number(b.r.seeders) || 0) - (Number(a.r.seeders) || 0))[0];
      if (best.res < ep.state.res) { warnings.add(t('search.warn.lowerRes', { from: ep.state.res, to: best.res })); lower = true; }
      chosen.set(best.r.guid, best);
    }
    if (!ok) continue;
    const parts = [...chosen.values()].sort((a, b) => Math.min(...a.nums) - Math.min(...b.nums));
    if (parts.length > st.maxEpisodeSetParts) return null;
    const guid = 'set:' + crypto.createHash('sha1').update(parts.map((p) => p.r.guid).sort().join('\n')).digest('hex').slice(0, 16);
    if (ctx.store.s.ignoredGuids[guid]) return null;

    const confidence = CONF_BY_RANK[Math.min(...parts.map((p) => CONF_RANK[p.lang.confidence]))];
    const torrents = parts.filter((p) => p.r.protocol !== 'usenet');
    const seeders = torrents.length ? Math.min(...torrents.map((p) => Number(p.r.seeders) || 0)) : null;
    const nums = parts.flatMap((p) => p.nums).sort((a, b) => a - b);
    // episodes that remain (S01E01-02 may also replace an episode already meeting the target)
    const kept = have.map((e) => e.num).filter((n) => !nums.includes(n)).sort((a, b) => a - b);
    // resulting season score: selected releases + episodes that remain
    const tier = Math.min(...parts.map((p) => p.tier), ...have.filter((e) => !needing.includes(e)).map((e) => e.state.tier));
    // S01E01-02 přepíše i epizodu, která má teď lepší jazyk než release (úrovně releasů, které něco zhorší)
    const worse = parts.flatMap((p) => have.filter((e) => p.ids.includes(e.id) && sc(e.state.tier) > sc(p.tier)).map(() => p.tier));
    if (worse.length) warnings.add(t('search.warn.worsens', { count: worse.length, tier: L.tierLabel(Math.min(...worse)) }));
    if (!L.audioVerified(cur)) warnings.add(t('search.warn.currentGuessed'));
    if (confidence === 'guess') warnings.add(t('search.warn.releaseGuess'));
    if (seeders != null && seeders < st.minSeeders * 3) warnings.add(t('search.warn.lowSeeds'));
    const first = parts[0].r;
    // Season still airing / missing episodes: the set replaces only what is in the library.
    const partial = item.episodeCount > have.length ? t('search.note.setPartial', { have: have.length, total: item.episodeCount }) : null;
    return {
      set: true,
      guid,
      indexerId: first.indexerId,
      indexer: [...new Set(parts.map((p) => indexerName(p.r)))].join(', '),
      title: parts.length > 1 ? t('search.episodeSetTitle', { count: nums.length, title: first.title, more: parts.length - 1 }) : first.title,
      size: parts.reduce((a, p) => a + (p.r.size || 0), 0),
      seeders,
      leechers: torrents.length ? Math.min(...torrents.map((p) => Number(p.r.leechers) || 0)) : null,
      protocol: first.protocol,
      quality: [...new Set(parts.map((p) => qualityName(p.r, p.res)))].join(' | '),
      res: Math.min(...parts.map((p) => p.res)),
      qrank: Math.min(...parts.map((p) => L.qualityRank(p.r.quality))),
      tier,
      pri: parts.every((p) => p.lang.pri),
      sec: parts.every((p) => p.lang.sec),
      confidence,
      notes: [kept.length
        ? t('search.note.episodesKept', { eps: epRanges(nums), kept: epRanges(kept), lang: want ? L.wantLabel(want) : L.tierLabel(goal), count: kept.length })
        : t('search.note.episodes', { eps: epRanges(nums) }), ...(partial ? [partial] : [])],
      kind: 'language',
      warnings: [...warnings],
      ...(lower ? { lowerRes: true } : {}),
      ...(worse.length ? { worsens: worse.length } : {}),
      ageDays: Math.max(...parts.map((p) => Math.round(p.r.ageHours != null ? p.r.ageHours / 24 : p.r.age || 0))),
      infoUrl: parts.length === 1 ? first.infoUrl || first.commentUrl || null : null,
      arrRejections: [],
      parts: parts.map((p) => ({
        guid: p.r.guid, indexerId: p.r.indexerId, title: p.r.title, size: p.r.size || 0, protocol: p.r.protocol,
        seeders: p.r.protocol === 'usenet' ? null : Number(p.r.seeders) || 0,
        episodeIds: p.ids, episodes: p.nums, tier: p.tier,
      })),
      searchedAt: Date.now(),
    };
  }
  return null;
}

// Adding audio from a set of individual episodes: the season has no full-season donor, but the missing language
// is available for every episode that lacks it in its own torrent. Keep the existing video and take only the audio track (merge.js).
function mergeSetPossible(ctx, item) {
  const st = ctx.store.settings;
  return item.app === 'sonarr' && st.mergeEnabled && D.anyClient(ctx) && stagingFor(st, item.app) && L.audioVerified(item.current) && !item.current.truncated
    && Boolean(neededLang(item, W.wantOf(ctx.store, item)));
}

// Donor jedné epizody ze sady (vybraný i záložní zdroj) – torrent nebo release z Usenetu
const setSource = (o) => ({
  guid: o.r.guid, indexerId: o.r.indexerId, indexer: indexerName(o.r), title: o.r.title, size: o.r.size || 0,
  seeders: D.seedersOf(o.r), protocol: o.r.protocol, ageDays: D.ageDays(o.r), dualDonor: o.dual, infoHash: o.r.infoHash || null, downloadUrl: o.r.downloadUrl || null, magnetUrl: o.r.magnetUrl || null,
});

function evaluateMergeSet(item, releases, ctx, { episodes, files }) {
  if (!mergeSetPossible(ctx, item)) return null;
  const st = ctx.store.settings;
  const need = neededLang(item, W.wantOf(ctx.store, item));
  // Which episodes lack the language – as in Merger.targets (do not trust tags after listening; merging makes the final determination).
  const heard = item.current.audioSource === 'poslech';
  const needing = episodes
    .filter((e) => e.seasonNumber === item.season && e.hasFile && files[e.episodeFileId])
    .filter((e) => heard || !L.audioFromMediaInfo(files[e.episodeFileId].mediaInfo?.audioLanguages)[slotOf(need)]);
  if (!needing.length) return null;

  const opts = [];
  for (const r of releases) {
    if (r.fullSeason || !D.canDownload(ctx, r)) continue;
    const eps = (r.mappedEpisodeInfo || []).filter((e) => e.seasonNumber === item.season);
    if (!eps.length || (r.mappedSeasonNumber ?? r.seasonNumber) !== item.season) continue;
    const why = basicReject(r, ctx);
    if (why && why !== 'res') continue; // resolution does not matter – donor video is not used
    if (badDonorOf(ctx.store, item.key, r)) continue;
    if ((r.size || 0) / 1024 ** 3 / eps.length > st.maxEpisodeSizeGB) continue;
    const lang = L.evaluateRelease(r.title, { origLang: item.origLang, arrLangs: r.languages, localIndexer: isLocalIndexer(r.indexer, st) });
    if (!lang[slotOf(need)] || lang.confidence === 'guess') continue;
    opts.push({ r, lang, dual: Boolean(lang.pri && lang.sec), ids: eps.map((e) => e.id), nums: eps.map((e) => e.episodeNumber) });
  }
  if (!opts.length) return null;

  // Každá epizoda bez jazyka musí mít donor; pořadí jako u donorů s celou sérií (mergeCandidates)
  const seeds = (o) => D.seedRank(o.r);
  // Šetřit data: rozhoduje velikost na epizodu, ale donory do 10 % od nejmenšího pro danou epizodu se berou jako
  // stejně velké – o drobném rozdílu (jiný tracker, zaokrouhlená velikost) rozhodnou seedy, ne pár MB.
  // Pevné kroky (po 250 MB) by na hranici kroku rozdělily i torrenty lišící se o desítky MB.
  const epSize = (o) => (o.r.size || 0) / o.nums.length;
  // Put any indexer whose .torrent cannot currently be downloaded (HTTP 429, etc.) last.
  const down = (o) => Number(indexerFailing(ctx.store, o.r.indexerId));
  const better = (min) => (st.mergeSaveData
    ? (a, b) => down(a) - down(b) || CONF_RANK[b.lang.confidence] - CONF_RANK[a.lang.confidence] || sizeRank(a, min) - sizeRank(b, min) ||
      Number(b.dual) - Number(a.dual) || seeds(b) - seeds(a) || epSize(a) - epSize(b)
    : (a, b) => down(a) - down(b) || Number(b.dual) - Number(a.dual) || CONF_RANK[b.lang.confidence] - CONF_RANK[a.lang.confidence] || seeds(b) - seeds(a) || (a.r.size || 0) - (b.r.size || 0));
  const sizeRank = (o, min) => (epSize(o) <= min * 1.1 ? 0 : epSize(o));
  const chosen = new Map();
  for (const ep of needing) {
    const fits = opts.filter((o) => o.ids.includes(ep.id));
    if (!fits.length) return null;
    const best = fits.find((o) => chosen.has(o.r.guid)) || fits.sort(better(Math.min(...fits.map(epSize))))[0];
    // Fallback sources covering the same episodes, next in rank – used if the chosen torrent fails to download.
    best.alts ||= fits.filter((o) => o !== best && o.nums.length === best.nums.length && o.nums.every((n) => best.nums.includes(n))).slice(0, 3);
    chosen.set(best.r.guid, best);
  }
  const parts = [...chosen.values()].sort((a, b) => Math.min(...a.nums) - Math.min(...b.nums));
  if (parts.length > st.maxEpisodeSetParts) return null;
  const guid = 'mset:' + crypto.createHash('sha1').update(parts.map((p) => p.r.guid).sort().join('\n')).digest('hex').slice(0, 16);
  if (ctx.store.s.ignoredGuids[guid]) return null;

  const confidence = CONF_BY_RANK[Math.min(...parts.map((p) => CONF_RANK[p.lang.confidence]))];
  const torrents = parts.filter((p) => !D.isUsenet(p.r));
  const seeders = D.minSeeders(parts.map((p) => p.r));
  const dual = parts.every((p) => p.dual);
  const nums = [...new Set(parts.flatMap((p) => p.nums))].sort((a, b) => a - b);
  const first = parts[0].r;
  return {
    set: true,
    guid,
    indexerId: first.indexerId,
    indexer: [...new Set(parts.map((p) => indexerName(p.r)))].join(', '),
    title: parts.length > 1 ? t('search.set.title', { count: nums.length, title: first.title, more: parts.length - 1 }) : first.title,
    size: parts.reduce((a, p) => a + (p.r.size || 0), 0),
    seeders,
    leechers: torrents.length ? Math.min(...torrents.map((p) => Number(p.r.leechers) || 0)) : null,
    protocol: torrents.length ? 'torrent' : 'usenet',
    quality: item.current.quality,            // video zůstává stávající
    res: item.current.res,
    qrank: item.current.qrank,
    tier: 3,
    pri: true,
    sec: true,
    confidence,
    notes: [t('search.mset.note', { lang: L.label(need), quality: item.current.quality }),
      t(D.setKey('search.mset.episodes', parts.map((p) => p.r)), { eps: epRanges(nums) }),
      ...(dual ? [t('search.mset.dual', { p: L.label(L.primary()), s: L.label(L.secondary()) })] : [])],
    kind: 'merge',
    mergeLang: need,
    dualDonor: dual,
    warnings: seeders != null && seeders < st.minSeeders * 3 ? [t('search.warn.lowSeeds')] : [],
    otherCut: false,
    ageDays: Math.max(...parts.map((p) => Math.round(p.r.ageHours != null ? p.r.ageHours / 24 : p.r.age || 0))),
    infoUrl: parts.length === 1 ? first.infoUrl || first.commentUrl || null : null,
    parts: parts.map((p) => ({
      ...setSource(p), episodeIds: p.ids, episodes: p.nums, alts: (p.alts || []).map(setSource),
    })),
    searchedAt: Date.now(),
  };
}

async function seasonFiles(ctx, item) {
  const [episodes, fileList] = await Promise.all([
    ctx.sonarr.get('/episode', { seriesId: item.arrId }),
    ctx.sonarr.get('/episodefile', { seriesId: item.arrId }),
  ]);
  return { episodes, files: Object.fromEntries(fileList.map((f) => [f.id, f])) };
}

// Release searches query every indexer and may take minutes. Repeated searches in quick succession (webhook immediately
// followed by scheduled scan, several seasons awaiting the same result) therefore use cached results, and identical
// concurrent searches do not start twice. SEARCH_CACHE_SEC=0 disables caching.
const SEARCH_CACHE_MS = Math.max(0, Number(process.env.SEARCH_CACHE_SEC ?? 180) || 0) * 1000;
const searchCache = new WeakMap(); // Radarr/Sonarr client → Map(key → { at, promise })

function cachedSearch(client, key, run, now = Date.now()) {
  if (!searchCache.has(client)) searchCache.set(client, new Map());
  const cache = searchCache.get(client);
  for (const [k, v] of cache) if (now - v.at > SEARCH_CACHE_MS) cache.delete(k);
  const hit = cache.get(key);
  if (hit) return hit.promise;
  const promise = run();
  if (SEARCH_CACHE_MS > 0) {
    cache.set(key, { at: now, promise });
    promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); }); // do not cache errors
  }
  return promise;
}

// fresh = bypass the cache (manual "Search again", webhook) – the result is still stored in the cache.
// Returns { releases, cached } – cached means the indexers were not queried.
async function fetchReleasesInfo(ctx, item, { fresh = false } = {}) {
  const client = item.app === 'radarr' ? ctx.radarr : ctx.sonarr;
  const params = item.app === 'radarr' ? { movieId: item.arrId } : { seriesId: item.arrId, seasonNumber: item.season };
  const key = JSON.stringify(params);
  if (fresh) searchCache.get(client)?.delete(key);
  let cached = true;
  const releases = await cachedSearch(client, key, () => { cached = false; return client.searchReleases(params); });
  return { releases, cached };
}

const fetchReleases = async (ctx, item, opts) => (await fetchReleasesInfo(ctx, item, opts)).releases;

// Other seasons of the same show that can be replaced by the pack (not seasons already downloading).
function siblingsOf(ctx, item) {
  if (item.app !== 'sonarr') return null;
  const { store } = ctx;
  const busy = ctx.busyKeys();
  return Object.fromEntries(Object.values(store.s.items)
    .filter((x) => x.app === 'sonarr' && x.arrId === item.arrId && x.key !== item.key && !x.missing && !busy.has(x.key))
    .map((x) => [x.season, x]));
}

// Reject a proposal (web and Telegram). For a multi-season pack, defer only other packs, not individual seasons.
function rejectProposal(ctx, p, days = 3650) {
  const { store } = ctx;
  if (p.status === 'grabbed') throw new Error(t('err.proposalDownloading'));
  if (ctx.inflight?.has(p.id)) throw new Error(t('server.err.approving'));
  p.status = 'rejected';
  p.updatedAt = new Date().toISOString();
  const until = Number(days) > 0 ? new Date(Date.now() + Number(days) * 86400e3).toISOString() : null;
  if (until && p.groupKey) store.s.groupSnooze[p.groupKey] = until;
  else if (until && store.s.items[p.itemKey]) store.s.items[p.itemKey].ignoredUntil = until;
  store.save();
}

// One shared multi-season pack proposal for the entire show. Candidates found while searching other seasons remain;
// those covering the season just searched are replaced with fresh ones.
function upsertGroupProposal(ctx, item, fresh, { reason, silent }) {
  const { store } = ctx;
  const st = store.settings;
  const gk = groupKeyOf(item);
  const now = new Date().toISOString();
  let p = Object.values(store.s.proposals).find((x) => x.groupKey === gk && x.status === 'pending');
  if (store.s.groupSnooze[gk] && Date.parse(store.s.groupSnooze[gk]) > Date.now()) return p || null;

  const kept = (p?.candidates || []).filter((c) => !c.seasons.includes(item.season) && !store.s.ignoredGuids[c.guid]
    && c.itemKeys.every((k) => store.s.items[k]));
  const list = rank([...fresh, ...kept], C.wantRank(W.codecOf(store, item))).slice(0, st.candidatesPerProposal);
  if (!list.length) {
    if (p) {
      p.status = 'expired';
      p.updatedAt = now;
      p.note = t('search.note.noMultiPack');
    }
    return null;
  }

  const isNew = !p;
  const prevBest = p?.candidates?.[0];
  if (!p) {
    p = { id: newId(), groupKey: gk, createdAt: now, status: 'pending' };
    store.s.proposals[p.id] = p;
  }
  const items = [...new Set(list.flatMap((c) => c.itemKeys))]
    .map((k) => store.s.items[k]).filter(Boolean)
    .sort((a, b) => a.season - b.season);
  Object.assign(p, {
    itemKey: items[0].key,
    itemKeys: items.map((i) => i.key),
    seriesId: item.arrId,
    updatedAt: now,
    searchedAt: Math.min(...list.map((c) => c.searchedAt || 0)),
    label: seasonLabel(item.title, items.map((i) => i.season)),
    current: combineCurrent(items),
    candidates: list,
    kind: list[0].kind,
  });
  store.log('info', t('search.proposalMulti', { label: p.label, tier: L.tierLabel(list[0].tier), quality: list[0].quality, alive: D.candidateAlive(list[0]), title: list[0].title, reason }));

  const improved = !prevBest || list[0].tier > prevBest.tier || list[0].res > prevBest.res
    || list[0].targetSeasons.length > prevBest.targetSeasons.length;
  if (!silent && st.notifyProposals && (isNew || improved)) {
    ctx.notify.proposal(p, store.s.items[p.itemKey]).catch((e) => store.log('warn', t('notify.failed', { error: e.message })));
  }
  return p;
}

// Search for one item. Create/update proposals and possibly start an automatic download.
async function searchItem(ctx, item, { reason = t('search.reason.schedule'), silent = false, fresh = false } = {}) {
  // Item without a file (first download): evaluation differs; there is nothing to upgrade (firstgrab.js).
  if (item.missing) return ctx.firstGrab.search(item, { reason });
  const { store } = ctx;
  const st = store.settings;
  const t0 = Date.now();
  item.searching = true;
  let releases;
  try {
    const r = await fetchReleasesInfo(ctx, item, { fresh });
    releases = r.releases;
    if (!r.cached) store.countSearch(); // count only searches that actually queried indexers toward the daily limit
  } finally {
    item.searching = false;
  }
  // The item may have disappeared from the library during the search (which can take minutes).
  if (!store.s.items[item.key]) return { proposal: null, groupProposal: null, candidates: [] };
  item = store.s.items[item.key];
  let { candidates, multi, merges, combos, stats } = evaluateReleases(item, releases, ctx, { siblings: siblingsOf(ctx, item) });
  // Before offering anything, verify the language of the current file by listening (track tags sometimes lie).
  if ((candidates.length || multi.length || merges.length || combos.length) && LC.needsCheck(ctx, item)) {
    try {
      const r = await LC.verify(ctx, item, { reason });
      if (r.changed) ({ candidates, multi, merges, combos, stats } = evaluateReleases(item, releases, ctx, { siblings: siblingsOf(ctx, item) }));
    } catch (e) {
      item.langCheck = { fileIds: item.current.fileIds, at: new Date().toISOString(), error: e.message, corrected: false };
      store.log('warn', t('search.langCheckFailed', { label: itemLabel(item), error: e.message }));
    }
  }
  // Additional dubs (extraLang) do not increase the score: they go after everything else in the proposal and do not determine
  // whether to try an episode set or another cut of the movie for the main language.
  const extras = merges.filter((m) => m.extraLang);
  merges = merges.filter((m) => !m.extraLang);
  let top = withCutMatch(arrange(candidates.slice(0, st.candidatesPerProposal), merges), combos);

  // No pack → try individual episode sets; no full-season donor → add audio from individual episode torrents.
  const wantSet = item.app === 'sonarr' && st.episodeSets && !mergeOnly(st) && !candidates.length && !multi.length && !merges.length;
  const wantMergeSet = !merges.length && mergeSetPossible(ctx, item) && releases.some((r) => !r.fullSeason);
  if (wantSet || wantMergeSet) {
    try {
      const sf = await seasonFiles(ctx, item);
      const set = wantSet ? evaluateEpisodeSet(item, releases, ctx, sf) : null;
      const mset = wantMergeSet ? evaluateMergeSet(item, releases, ctx, sf) : null;
      if (set && wantMergeSet && !mset) noteBlockedMergeSet(ctx, item, releases, set);
      top = arrange(set ? [set] : top, mset ? [mset] : []);
    } catch (e) {
      store.log('warn', t('search.episodeSetFailed', { label: itemLabel(item), error: e.message }));
    }
  }

  top = [...top, ...extras];

  item.lastSearchedAt = new Date().toISOString();
  item.searchCount = (item.searchCount || 0) + 1;
  const bestTier = Math.max(top[0]?.tier ?? -1, multi[0]?.tier ?? -1);
  item.lastResult = { found: top.length + multi.length, bestTier: bestTier >= 0 ? bestTier : null, stats, ms: Date.now() - t0 };

  const label = itemLabel(item);
  const groupProposal = item.app === 'sonarr' ? upsertGroupProposal(ctx, item, multi, { reason, silent }) : null;
  // (ne návrh prvního stažení, firstgrab.js: web ho neukazuje, upgrade by v něm zmizel)
  const existing = Object.values(store.s.proposals).find((p) => p.itemKey === item.key && !p.groupKey && !p.first && p.status === 'pending');

  if (!top.length) {
    if (existing) {
      existing.status = 'expired';
      existing.updatedAt = item.lastSearchedAt;
      existing.note = t('search.note.nothingNow');
    }
    if (!groupProposal) {
      store.log('info', t('search.nothingBetter', {
        label, total: stats.total, dead: stats.dead, notBetter: stats.notBetter, reason,
        notPack: stats.notPack ? t('search.nothingBetter.notPack', { count: stats.notPack }) : '',
        multi: stats.multiSeason ? t('search.nothingBetter.multi', { count: stats.multiSeason }) : '',
      }));
    }
    store.save();
    return { proposal: null, groupProposal, candidates: [] };
  }

  let proposal = existing;
  const isNew = !proposal;
  const prevBest = proposal?.candidates?.[0];
  if (!proposal) {
    proposal = { id: newId(), itemKey: item.key, createdAt: item.lastSearchedAt, status: 'pending' };
    store.s.proposals[proposal.id] = proposal;
  }
  Object.assign(proposal, {
    updatedAt: item.lastSearchedAt,
    searchedAt: Date.now(),
    label,
    current: { ...item.current },
    candidates: top,
    kind: top[0].kind,
  });
  store.log('info', t('search.proposal', { label, tier: L.tierLabel(top[0].tier), quality: top[0].quality + (top[0].kind === 'codec' ? ` ${top[0].vcodecName}` : ''), alive: D.candidateAlive(top[0]), title: top[0].title, reason }));
  store.save();

  if (silent) return { proposal, groupProposal, candidates: top };

  // Automatic download – global settings or watched item (episode sets require approval).
  if (W.autoAllowed(store, item, top[0])) {
    try {
      await ctx.grab(proposal.id, 0, { auto: true });
      return { proposal, groupProposal, candidates: top };
    } catch (e) {
      store.log('warn', t('search.autoGrabFailed', { label, error: e.message }));
    }
  }

  const improved = !prevBest || top[0].tier > prevBest.tier || top[0].res > prevBest.res;
  if (st.notifyProposals && (isNew || improved)) ctx.notify.proposal(proposal, item).catch((e) => store.log('warn', t('notify.failed', { error: e.message })));
  return { proposal, groupProposal, candidates: top };
}

// --- Scheduler ------------------------------------------------------------------

class Searcher {
  constructor(ctx) {
    this.ctx = ctx;
    this.manual = []; // [{ key, notBefore, reason }]
    this.busy = false;
    this.current = null;
    this.lastAutoAt = 0;
  }

  enqueue(key, { delayMs = 0, reason = t('search.reason.manual') } = {}) {
    this.manual = this.manual.filter((x) => x.key !== key);
    this.manual.push({ key, notBefore: Date.now() + delayMs, reason });
  }

  eligible() {
    if (!L.primary()) return []; // do not scan the library without a language
    const { store } = this.ctx;
    const st = store.settings;
    const now = Date.now();
    const busyKeys = this.ctx.busyKeys();
    return Object.values(store.s.items)
      .filter((it) => !it.missing && (it.app === 'radarr' ? st.scanRadarr : st.scanSonarr))
      .filter((it) => itemNeeds(it, st, W.wantOf(store, it), W.codecOf(store, it)).any)
      .filter((it) => !busyKeys.has(it.key))
      .filter((it) => !(it.ignoredUntil && Date.parse(it.ignoredUntil) > now))
      .filter((it) => !it.lastSearchedAt || now - Date.parse(it.lastSearchedAt) > W.recheckMs(store, it))
      .sort((a, b) =>
        (W.watchOf(store, a) ? 0 : 1) - (W.watchOf(store, b) ? 0 : 1) || // watched items first
        (a.lastSearchedAt ? 1 : 0) - (b.lastSearchedAt ? 1 : 0) || // never-searched items first
        TIER_PRIORITY[a.current.tier] - TIER_PRIORITY[b.current.tier] ||
        String(b.addedAt || '').localeCompare(String(a.addedAt || '')) || // newer items first
        String(a.lastSearchedAt || '').localeCompare(String(b.lastSearchedAt || '')));
  }

  async tick() {
    if (this.busy) return;
    const { store } = this.ctx;
    const st = store.settings;
    const now = Date.now();

    let job = null;
    const idx = this.manual.findIndex((x) => x.notBefore <= now);
    if (idx >= 0) {
      job = this.manual.splice(idx, 1)[0];
    } else if (st.scannerEnabled && L.primary() && now - this.lastAutoAt >= st.searchIntervalSec * 1000 && store.canSearchToday()) {
      const next = this.eligible()[0];
      if (next) job = { key: next.key, reason: t('search.reason.schedule') };
      this.lastAutoAt = now;
    }
    if (!job) return;
    const item = store.s.items[job.key];
    if (!item || item.missing) return;
    if (this.ctx.busyKeys().has(item.key)) {
      store.log('info', t('search.skippedBusy', { label: itemLabel(item) }));
      return;
    }

    this.busy = true;
    this.current = job.key;
    try {
      // Manual queue (Search again, webhook, library change) always uses a fresh search; scheduled scans may use cache.
      await searchItem(this.ctx, item, { reason: job.reason, fresh: idx >= 0 });
    } catch (e) {
      // Výpadek Radarru/Sonarru není prohledaná položka (jinak by za noc odložil stovky položek o recheckDays):
      // chvíli počkat a vzít ji znovu
      if (require('./merge').isTransient(e)) this.lastAutoAt = Date.now() + 5 * 60e3;
      else item.lastSearchedAt = new Date().toISOString();
      item.lastResult = { error: e.message };
      store.log('error', t('search.failed', { label: itemLabel(item), error: e.message }));
    } finally {
      this.busy = false;
      this.current = null;
      store.save();
    }
  }
}

module.exports = {
  cachedSearch,
  Searcher, searchItem, evaluateReleases, evaluateEpisodeSet, evaluateMergeSet, fetchReleases, itemNeeds, itemLabel, seasonLabel,
  combineCurrent, rejectProposal, reopenProposal, proposalKeys, expireStaleProposals, HARD_REJECT, rejectionsOf, isLocalIndexer,
  candId, resolveCandidate, lowerRes, cutMatchCandidates, withCutMatch, arrange, basicReject, makeCandidate, rank, releaseRes, packLangs, judge, worsenedEpisodes,
};
