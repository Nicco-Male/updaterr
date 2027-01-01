// Load the library from Radarr/Sonarr and calculate each item's current state (language + quality).
// Item = movie (radarr:<movieId>) or TV season (sonarr:<seriesId>:<season>).
const L = require('./lang');
const LANGS = require('./languages');
const C = require('./codec');
const { applyLangCheck } = require('./langcheck');
const W = require('./watch');
const I18N = require('./i18n');

function posterOf(images) {
  const p = (images || []).find((i) => i.coverType === 'poster');
  return p?.remoteUrl || null;
}

// Current state of one file.
function fileState(file, origLang) {
  let audio = L.audioFromMediaInfo(file?.mediaInfo?.audioLanguages);
  let source = 'mediainfo';
  if (!audio.known) {
    // MediaInfo gives no information ("und") → at least use what Radarr/Sonarr parsed from the name.
    const names = (file?.languages || []).map((l) => l.name);
    const codes = names.map((n) => LANGS.fromArrName(n));
    // nenastavený jazyk (null) se nesmí potkat s neznámým názvem („Unknown“ → null)
    const has = (code) => Boolean(code) && codes.includes(code);
    audio = { pri: has(L.primary()), sec: has(L.secondary()), langs: codes.filter(Boolean), known: false, raw: names.join('/').toLowerCase() };
    source = 'nazev';
  }
  return {
    tier: L.fileTier(audio, origLang),
    audio: audio.raw || '?',
    audioSource: source,
    // Additional dubbing languages missing from the file – only when track languages are known from the file (not guessed from its name).
    extraMissing: source === 'mediainfo' ? L.extra().filter((c) => !audio.langs.includes(c)) : [],
    // Audio track languages (codes) – only when known from the file; these can be used to find alternative tracks.
    langs: source === 'mediainfo' ? [...audio.langs] : [],
    quality: file?.quality?.quality?.name || '?',
    qrank: L.qualityRank(file?.quality),
    res: L.resolutionOf(file?.quality),
    vcodec: C.rankOfCodec(file?.mediaInfo?.videoCodec), // null = MediaInfo does not specify the codec
    vcodecName: file?.mediaInfo?.videoCodec ? C.nameOf(C.rankOfCodec(file.mediaInfo.videoCodec), file.mediaInfo.videoCodec) : '?',
    size: file?.size || 0,
  };
}

// Duration from MediaInfo ("H:MM:SS", "MM:SS", optionally fractional seconds) → seconds, null = unknown.
function parseRunTime(v) {
  const m = String(v ?? '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,]\d+)?$/);
  if (!m) return null;
  const sec = (Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return sec > 0 ? sec : null;
}

// Movie file significantly shorter than the movie (truncated/damaged, not a different cut) → { fileMin, runtimeMin }, otherwise null.
// Radarr only; if the movie or file duration is unknown, make no determination.
const TRUNCATED_RATIO = 0.6;
function truncationOf(movie) {
  const runtimeMin = Number(movie?.runtime) || 0;
  const sec = parseRunTime(movie?.movieFile?.mediaInfo?.runTime);
  if (!runtimeMin || !sec || sec >= runtimeMin * 60 * TRUNCATED_RATIO) return null;
  return { fileMin: Math.round(sec / 60), runtimeMin };
}

// Oldest known codec (worst episode for a season), null = no file specifies it.
function minCodec(states) {
  const known = states.map((x) => x.vcodec).filter((v) => v != null);
  return known.length ? Math.min(...known) : null;
}

// Aggregate season state = worst episode.
function seasonState(files, origLang) {
  const states = files.map((f) => fileState(f, origLang));
  const tierCounts = [0, 0, 0, 0];
  states.forEach((x) => tierCounts[x.tier]++);
  return {
    tier: Math.min(...states.map((x) => x.tier)),
    audio: [...new Set(states.map((x) => x.audio))].join(' | '),
    audioSource: states.some((x) => x.audioSource === 'nazev') ? 'nazev' : 'mediainfo',
    // Missing in at least one episode; seasons with an episode whose language is known only from the name are skipped (as with movies).
    extraMissing: states.some((x) => x.audioSource === 'nazev') ? [] : L.extra().filter((c) => states.some((x) => x.extraMissing.includes(c))),
    langs: states.some((x) => x.audioSource === 'nazev') ? [] : [...new Set(states.flatMap((x) => x.langs))],
    quality: [...new Set(states.map((x) => x.quality))].join(' | '),
    qrank: Math.min(...states.map((x) => x.qrank)),
    res: Math.min(...states.map((x) => x.res)),
    vcodec: minCodec(states),
    vcodecName: [...new Set(states.map((x) => x.vcodecName))].join(' | '),
    size: files.reduce((a, f) => a + (f.size || 0), 0),
    fileIds: files.map((f) => f.id).sort((a, b) => a - b),
    files: files.length,
    tierCounts,
  };
}

async function syncRadarr(ctx) {
  const { radarr, store } = ctx;
  const movies = await radarr.get('/movie');
  const seen = new Set();
  for (const m of movies) {
    if (!m.hasFile || !m.movieFile) continue;
    const key = `radarr:${m.id}`;
    seen.add(key);
    const origLang = L.origLangOf(m.originalLanguage);
    const cur = fileState(m.movieFile, origLang);
    // Update in place: running searches/downloads retain their reference to the same object.
    store.s.items[key] = Object.assign(store.s.items[key] || {}, {
      key, app: 'radarr', arrId: m.id, season: null,
      title: m.title, year: m.year, poster: posterOf(m.images), monitored: m.monitored,
      origLang, originalLanguage: m.originalLanguage?.name,
      addedAt: m.movieFile.dateAdded,
      current: { ...cur, fileIds: [m.movieFile.id], files: 1, sceneName: m.movieFile.sceneName || m.movieFile.relativePath, truncated: truncationOf(m) },
    });
    delete store.s.items[key].missing; // first download (firstgrab.js) has reached the library
    applyLangCheck(store.s.items[key]);
  }
  return seen;
}

async function syncSonarr(ctx) {
  const { sonarr, store } = ctx;
  const series = await sonarr.get('/series');
  const seen = new Set();
  const withFiles = series.filter((s) => s.statistics?.episodeFileCount > 0);

  let i = 0;
  const worker = async () => {
    while (i < withFiles.length) {
      const s = withFiles[i++];
      const files = await sonarr.get('/episodefile', { seriesId: s.id });
      const origLang = L.origLangOf(s.originalLanguage);
      const bySeason = new Map();
      for (const f of files) {
        if (!f.seasonNumber) continue; // skip specials (S00)
        if (!bySeason.has(f.seasonNumber)) bySeason.set(f.seasonNumber, []);
        bySeason.get(f.seasonNumber).push(f);
      }
      for (const [season, sf] of bySeason) {
        const key = `sonarr:${s.id}:${season}`;
        seen.add(key);
        const seasonInfo = s.seasons?.find((x) => x.seasonNumber === season);
        store.s.items[key] = Object.assign(store.s.items[key] || {}, {
          key, app: 'sonarr', arrId: s.id, season,
          title: s.title, year: s.year, poster: posterOf(s.images), monitored: s.monitored && seasonInfo?.monitored !== false,
          origLang, originalLanguage: s.originalLanguage?.name,
          episodeCount: seasonInfo?.statistics?.totalEpisodeCount || sf.length,
          addedAt: sf.map((f) => f.dateAdded).sort().pop(),
          current: seasonState(sf, origLang),
        });
        delete store.s.items[key].missing;
        applyLangCheck(store.s.items[key]);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return seen;
}

async function syncLibrary(ctx) {
  const { store, radarr, sonarr } = ctx;
  const t0 = Date.now();
  const counts = {};
  const prevKeys = new Set(Object.keys(store.s.items));
  for (const [name, client, fn] of [['radarr', radarr, syncRadarr], ['sonarr', sonarr, syncSonarr]]) {
    if (!client.enabled) continue;
    try {
      const seen = await fn(ctx);
      counts[name] = seen.size;
      // Missing items that Updaterr is currently downloading for the first time (firstgrab.js) – no file yet, do not delete.
      for (const [key, it] of Object.entries(store.s.items)) {
        if (it.missing && key.startsWith(name + ':') && !seen.has(key) && ctx.firstGrab?.tracked(key)) seen.add(key);
      }
      // Položky, které z Radarru/Sonarru zmizely (smazané filmy/série), zahodit
      const fg = store.s.firstGrab?.primed?.[name] ? store.s.firstGrab : null;
      for (const key of Object.keys(store.s.items)) {
        if (!key.startsWith(name + ':') || seen.has(key)) continue;
        // Soubor měla a už nemá (smazaný): první stažení (firstgrab.js detectNew) ji nesmí brát jako nově přidanou
        if (fg && !store.s.items[key].missing) (fg.known ??= {})[key] ??= Date.now();
        delete store.s.items[key];
      }
      const auto = store.settings.autoWatchNew === 'auto';
      for (const it of W.autoWatchNew(store, name, prevKeys, seen)) {
        const what = it.app === 'sonarr' ? it.title : `${it.title}${it.year ? ` (${it.year})` : ''}`;
        store.log('info', I18N.t(auto ? 'library.newWatchedAuto' : 'library.newWatched', { what, tier: L.tierLabel(it.current.tier) }));
      }
    } catch (e) {
      store.log('error', I18N.t('library.syncFailed', { app: name, error: e.message }));
    }
  }
  // Load lazily – search.js imports library.js.
  require('./search').expireStaleProposals(ctx);
  store.s.lastSync = new Date().toISOString();
  store.save();
  store.log('info', I18N.t('library.loaded', { sec: ((Date.now() - t0) / 1000).toFixed(1), counts: Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ') }));
}

// Reload one item (after import).
async function refreshItem(ctx, item) {
  if (item.app === 'radarr') {
    const m = await ctx.radarr.get(`/movie/${item.arrId}`);
    if (!m.movieFile) return null;
    const cur = fileState(m.movieFile, item.origLang);
    return { ...cur, fileIds: [m.movieFile.id], files: 1, sceneName: m.movieFile.sceneName || m.movieFile.relativePath, truncated: truncationOf(m), mediaInfoKnown: cur.audioSource === 'mediainfo' };
  }
  const files = (await ctx.sonarr.get('/episodefile', { seriesId: item.arrId })).filter((f) => f.seasonNumber === item.season);
  if (!files.length) return null;
  const st = seasonState(files, item.origLang);
  return { ...st, mediaInfoKnown: st.audioSource === 'mediainfo' };
}

module.exports = { syncLibrary, refreshItem, fileState, seasonState, minCodec, posterOf, parseRunTime, truncationOf };
