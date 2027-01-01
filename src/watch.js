// Watched items are checked more often (watchIntervalDays), and discovered upgrades can download automatically.
// For a TV series, watching applies to the whole series, including future seasons.
const L = require('./lang');
const C = require('./codec');

function watchOf(store, item) {
  if (!item) return null;
  if (item.watch) return item.watch;
  if (item.app === 'sonarr') return store.s.watchSeries?.[item.arrId] || null;
  return null;
}

function setWatch(store, item, { enabled, auto = true, series = item.app === 'sonarr', origin }) {
  const w = enabled ? { auto: Boolean(auto), since: new Date().toISOString(), ...(origin ? { origin } : {}) } : null;
  if (item.app === 'sonarr' && series) {
    store.s.watchSeries ??= {};
    if (w) store.s.watchSeries[item.arrId] = w;
    else delete store.s.watchSeries[item.arrId];
    for (const it of Object.values(store.s.items)) {
      if (it.app === 'sonarr' && it.arrId === item.arrId) {
        delete it.watch;
        if (w) { it.ignoredUntil = null; it.lastSearchedAt = null; }
      }
    }
  } else {
    if (w) { item.watch = w; item.ignoredUntil = null; item.lastSearchedAt = null; }
    else delete item.watch;
  }
  store.save();
}

// New titles (settings.autoWatchNew): a movie or series appearing in the library for the first time (first downloaded
// file) is watched automatically, e.g. an English-only file still needs an upgrade to all wanted languages.
// prevKeys = item keys before loading the library. Without previous items for the app (first load or
// previously unavailable Radarr/Sonarr), watch nothing to avoid watching the entire library. Only a new
// TV series qualifies (no season previously in the library), not a new season of an existing series.
function autoWatchNew(store, app, prevKeys, seen) {
  const mode = store.settings.autoWatchNew;
  if (!['auto', 'ask'].includes(mode)) return [];
  const prevOfApp = [...prevKeys].filter((k) => k.startsWith(app + ':'));
  if (!prevOfApp.length) return [];
  const knownSeries = new Set(prevOfApp.map((k) => k.split(':')[1]));
  const watched = [];
  for (const key of seen) {
    if (prevKeys.has(key)) continue;
    const it = store.s.items[key];
    if (!it || it.missing || watchOf(store, it)) continue;
    if (app === 'sonarr' && knownSeries.has(String(it.arrId))) continue;
    setWatch(store, it, { enabled: true, auto: mode === 'auto', origin: 'new' });
    watched.push(it);
  }
  return watched;
}

// Updaterr first download (firstgrab.js) is finished; apply autoWatchNew as with other new titles.
// The item entered the library before its file, so autoWatchNew does not consider it new. For a TV series, only a new
// series qualifies: no other season has files in the library (apart from the just-downloaded items).
function watchFirst(store, items) {
  const mode = store.settings.autoWatchNew;
  if (!['auto', 'ask'].includes(mode)) return [];
  const keys = new Set(items.map((it) => it.key));
  const watched = [];
  for (const it of items) {
    if (watchOf(store, it)) continue;
    if (it.app === 'sonarr' && Object.values(store.s.items).some((x) => x.app === 'sonarr' && x.arrId === it.arrId && !x.missing && !keys.has(x.key))) continue;
    setWatch(store, it, { enabled: true, auto: mode === 'auto', origin: 'new' });
    watched.push(it);
  }
  return watched;
}

// Wanted languages: null override inherits the library default. Series overrides also apply to future seasons.
const wantKey = (item) => (item.app === 'sonarr' ? `sonarr:${item.arrId}` : item.key);
function wantOverrideOf(store, item) {
  return (item && store.s?.wantLangs?.[wantKey(item)]) || null;
}

function wantOf(store, item) {
  const override = wantOverrideOf(store, item);
  if (override) return L.normWant(override);
  return store.settings.defaultWantedLanguages === 'primary' ? ['pri'] : null;
}

function setWant(store, item, langs) {
  store.s.wantLangs ??= {};
  if (langs === null) delete store.s.wantLangs[wantKey(item)];
  else store.s.wantLangs[wantKey(item)] = L.WANT_LANGS.filter(l => langs.includes(l));
  store.save();
  return wantOf(store, item);
}

// Wanted video format (null = ignore, 'hevc' | 'av1'). Applies to the same scope as wanted languages.
function codecOf(store, item) {
  return (item && store.s?.wantCodec?.[wantKey(item)]) || null;
}

function setCodec(store, item, codec) {
  const want = C.normWantCodec(codec);
  store.s.wantCodec ??= {};
  if (want) store.s.wantCodec[wantKey(item)] = want;
  else delete store.s.wantCodec[wantKey(item)];
  store.save();
  return want;
}

// Item recheck interval (ms)
function recheckMs(store, item) {
  const st = store.settings;
  return (watchOf(store, item) ? st.watchIntervalDays : st.recheckDays) * 86400e3;
}

// Keep the fork's automatic set approval limited to the tested torrent workflow.
// A mixed or Usenet-only set has different download and seeding semantics.
function safeAutoSetSource(store, source) {
  return source?.dualDonor === true && !source.lost &&
    (source.protocol == null || source.protocol === 'torrent') &&
    Number.isFinite(source.seeders) && source.seeders >= store.settings.autoMinSeeders;
}

function safeItalianSet(store, item, cand) {
  if (!cand || item.app !== 'sonarr' || cand.kind !== 'merge' ||
      L.primary() !== 'it' || cand.mergeLang !== 'it' ||
      item.current?.tier !== 1 || !L.audioVerified(item.current) ||
      !safeAutoSetSource(store, cand) || !Array.isArray(cand.parts) || !cand.parts.length) return false;
  if (!cand.parts.every(p => safeAutoSetSource(store, p) && Array.isArray(p.episodeIds) &&
      p.episodeIds.length && Array.isArray(p.episodes) &&
      p.episodeIds.length === p.episodes.length)) return false;
  const ids = cand.parts.flatMap(p => p.episodeIds);
  return ids.every(Number.isInteger) && new Set(ids).size === ids.length;
}

// A primary-only goal must not silently discard existing secondary audio.
function preservesSecondary(store, item, cand) {
  const want = wantOf(store, item);
  if (want?.length !== 1 || want[0] !== 'pri' || cand.kind === 'merge') return true;
  const cur = item.current || {};
  const hasSecondary = cur.langs?.includes(L.secondary()) ||
    L.tierSlots(cur.tier, item.origLang).includes('sec') ||
    (cur.tierCounts || []).some((n, tier) => n > 0 && L.tierSlots(tier, item.origLang).includes('sec'));
  return !hasSecondary || cand.sec === true;
}

// May the best candidate download without asking?
function autoAllowed(store, item, cand) {
  const st = store.settings;
  if (!cand || (cand.set && !safeItalianSet(store, item, cand))) return false;
  const want = wantOf(store, item);
  if (!preservesSecondary(store, item, cand)) return false;
  // Replacing the movie with another version for dubbing (search.js cutMatchCandidates) loses the current cut.
  if (cand.kind === 'cutmatch') return false;
  // Alternative track in a language already present: the user must choose the translation.
  if (cand.altAudio) return false;
  // Truncated/damaged library file (library.js truncationOf): replacement always requires approval.
  if (item?.current?.truncated) return false;
  const watched = watchOf(store, item)?.auto;
  // Automatic video codec upgrades are allowed only for explicitly watched items, not globally.
  if (cand.kind === 'codec' && !watched) return false;
  // Additional dubbing (extraLang) does not advance the goal; target-only mode does not auto-download it.
  const target = !cand.extraLang && L.wantScore(cand.tier, wantOf(store, item), item.origLang) === 3;
  const global = (st.autoGrab === 'target' && target) || st.autoGrab === 'any';
  // Complete missing wanted audio after first import. For a single-language goal,
  // keep the existing audio and resolution safeguards even during the follow-up window.
  const follow = Boolean(st.firstGrabComplete && !cand.extraLang && (store.s.firstGrab?.follow?.[item?.key] || 0) > Date.now()
    && (want?.length === 1
      ? L.wantScore(item.current?.tier, want, item.origLang) < 3 && (cand.kind === 'merge'
        ? cand.mergeLang === L.slotCode(want[0]) : L.wantScore(cand.tier, want, item.origLang) === 3)
      : (cand.kind === 'merge' || L.wantScore(cand.tier, want, item.origLang) > L.wantScore(item.current?.tier, want, item.origLang))));
  if (!watched && !global && !follow) return false;
  const minConf = watched || (follow && !cand.set) ? ['sure', 'likely'] : ['sure'];
  if (!minConf.includes(cand.confidence)) return false;
  if (cand.seeders != null && cand.seeders < st.autoMinSeeders) return false;
  // Lower resolution for language upgrades requires approval, except audio merges which preserve video.
  if (cand.kind !== 'merge' && require('./search').lowerRes(cand) && (!follow || want?.length === 1)) return false;
  // Releases that worsen the language of any episodes require approval (e.g. dual-language episode in a single-language pack).
  if (cand.worsens) return false;
  // Different movie editions (extended vs theatrical) require approval: replacement loses the cut, and merges may have a duration mismatch.
  if (cand.otherEdition || cand.otherCut) return false;
  return true;
}

module.exports = { watchOf, setWatch, autoWatchNew, watchFirst, wantOf, wantOverrideOf, setWant, codecOf, setCodec, recheckMs, autoAllowed, safeAutoSetSource, safeItalianSet, preservesSecondary };
