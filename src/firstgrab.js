// First download of newly added movies and seasons (settings.firstGrab): Updaterr chooses the release instead of Radarr/Sonarr
// according to its rules (dub + original › dub › original, then resolution and seeders), so nothing is downloaded twice – first
// the version selected by Radarr, then immediately an upgrade from Updaterr.
//
//  - New = a movie or season without files that has only now appeared among missing items (monitored, released):
//    added, for example, via Jellyseerr, newly released, or a newly enabled season. The first pass (including after enabling)
//    only records what is currently missing; older missing items remain with Radarr/Sonarr. Anything that already
//    had a file in the library (deleted file) is not downloaded.
//  - Radarr/Sonarr may have started its own download in the meantime (search after adding, RSS). If it selected the same release,
//    let it continue; otherwise cancel its download (firstGrabCancelArr), including one that appears in the queue later.
//  - Nothing suitable, or all attempts failed → return the item to Radarr/Sonarr and trigger their search
//    (firstGrabFallback). Only normal upgrades run after that.
//  - If neither release has all wanted languages, plan a merge of the missing track after import.
//  - Seasons still missing after import return to the first-download search.
//
// A missing item lives in store.s.items with `missing: true` and an empty `current` until downloaded, so download
// monitoring (downloads.js) treats it like an upgrade (dead torrents, next candidate, forced import, language
// verification). It is not shown in Library or overview.
const L = require('./lang');
const S = require('./seasons');
const { newId, stagingFor } = require('./store');
const { posterOf } = require('./library');
const { fetchReleases, itemLabel, itemNeeds, basicReject, makeCandidate, releaseRes, packLangs, isLocalIndexer, HARD_REJECT, rejectionsOf } = require('./search');
const W = require('./watch');
const D = require('./donors');
const { t } = require('./i18n');

const MARGIN_MS = 10 * 60e3;          // allow external downloads this far before discovery of a new item (search after adding)
const RETRY_MS = 10 * 60e3;           // error (e.g. unavailable indexer) → retry after this interval
const MAX_TRIES = 3;
const FOLLOW_MS = 14 * 86400e3;       // automatic completion window after first import
const MAX_ROUNDS = 2;                 // requeue rounds before Sonarr takes over

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const hashOf = (x) => String(x || '').toUpperCase();
const CONF_RANK = { sure: 2, likely: 1, guess: 0 };
const appName = (app) => (app === 'radarr' ? 'Radarr' : 'Sonarr');

// State of an item without a file.
const emptyCurrent = () => ({
  tier: 0, audio: '–', audioSource: 'none', quality: '–', qrank: 0, res: 0, vcodec: null, vcodecName: '–',
  size: 0, fileIds: [], files: 0, tierCounts: [0, 0, 0, 0],
});

// --- Missing items -------------------------------------------------------------------
// Movies: monitored, without a file and released (according to minimum availability in Radarr).
function missingMovies(movies) {
  const out = new Map();
  for (const m of movies || []) {
    if (!m.monitored || m.hasFile || !m.isAvailable) continue;
    out.set(`radarr:${m.id}`, {
      key: `radarr:${m.id}`, app: 'radarr', arrId: m.id, season: null, title: m.title, year: m.year,
      poster: posterOf(m.images), origLang: L.origLangOf(m.originalLanguage), originalLanguage: m.originalLanguage?.name,
      addedAt: m.added,
    });
  }
  return out;
}

// Seasons: monitored show and season, no files, and at least one monitored episode has aired.
function missingSeasons(series) {
  const out = new Map();
  for (const s of series || []) {
    if (!s.monitored) continue;
    for (const x of s.seasons || []) {
      const st = x.statistics || {};
      if (!x.seasonNumber || !x.monitored || st.episodeFileCount > 0 || !(st.episodeCount > 0)) continue;
      const key = `sonarr:${s.id}:${x.seasonNumber}`;
      out.set(key, {
        key, app: 'sonarr', arrId: s.id, season: x.seasonNumber, title: s.title, year: s.year,
        poster: posterOf(s.images), origLang: L.origLangOf(s.originalLanguage), originalLanguage: s.originalLanguage?.name,
        episodeCount: st.totalEpisodeCount || st.episodeCount, addedAt: s.added,
      });
    }
  }
  return out;
}

// Newly missing items from one application. fg = store.s.firstGrab, items = store.s.items.
// Without a previous pass (first startup or feature enabled), only record what is currently missing.
function detectNew(fg, app, missing, items, now = Date.now()) {
  const primed = fg.primed[app];
  const fresh = [];
  for (const [key, info] of missing) {
    if (fg.known[key]) continue;
    fg.known[key] = now;
    if (!primed) continue;
    if (items[key] && !items[key].missing) continue; // already had a file – a deleted file is not a new title
    fresh.push(info);
  }
  for (const key of Object.keys(fg.known)) if (key.startsWith(app + ':') && !missing.has(key)) delete fg.known[key];
  fg.primed[app] = true;
  return fresh;
}

// --- Release evaluation --------------------------------------------------------------
// Audio languages not requested: neither primary, secondary, extra languages nor the original.
function foreignLangs(langs, origLang) {
  const wanted = new Set([L.primary(), L.secondary(), ...L.extra(), origLang].filter(Boolean));
  return (langs || []).filter((c) => !wanted.has(c));
}

// Releasy, ze kterých by šel po stažení přidat zvuk (stejná pravidla jako merge.js donorsFor): { pri: [], sec: [] }.
// Bez slučování stop (vypnuté, chybí qBittorrent i NZBGet nebo pracovní složka) nic.
function mergeDonors(item, releases, ctx) {
  const st = ctx.store.settings;
  const out = { pri: [], sec: [] };
  if (!st.mergeEnabled || !D.anyClient(ctx) || !stagingFor(st, item.app)) return out;
  const maxGB = item.app === 'radarr' ? st.mergeMaxDonorGB : st.maxEpisodeSizeGB * Math.max(1, item.episodeCount || 10);
  for (const r of releases) {
    if (!D.canDownload(ctx, r) || ctx.store.s.ignoredGuids[r.guid]) continue;
    if (item.app === 'sonarr' && (!r.fullSeason || S.parseSeasons(r.title).length > 1 || (r.mappedSeasonNumber ?? r.seasonNumber) !== item.season)) continue;
    if (rejectionsOf(r).some((x) => HARD_REJECT.test(x)) || L.JUNK_RE.test(r.title)) continue;
    if (D.isDead(r, st) || (r.size || 0) / 1024 ** 3 > maxGB) continue;
    const lang = L.evaluateRelease(r.title, { origLang: item.origLang, arrLangs: r.languages, localIndexer: isLocalIndexer(r.indexer, st) });
    if (lang.confidence === 'guess') continue;
    for (const slot of ['pri', 'sec']) if (lang[slot]) out[slot].push(r);
  }
  return out;
}

// Deduplicate releases, retaining the best-seeded copy. Prefer a satisfied language goal,
// then a feasible merge plan, then other releases. Compare video resolution for merge plans;
// prefer confidence, pack coverage, resolution, fewer unwanted languages and seeders.
function rankFirst(out, item, want = null) {
  const dedup = new Map();
  for (const c of out) {
    const k = c.title.toLowerCase().replace(/[^a-z0-9]+/g, '') + ':' + Math.round(c.size / 50e6);
    const prev = dedup.get(k);
    if (!prev || (c.seeders || 0) > (prev.seeders || 0)) dedup.set(k, c);
  }
  const sc = (c) => L.wantScore(c.tier, want, item.origLang);
  const goal = (c) => (sc(c) >= 3 ? 2 : c.plan ? 1 : 0);
  const conf = (c) => (!c.pri && item.origLang === L.secondary() ? CONF_RANK.sure : CONF_RANK[c.confidence]);
  const seeds = (c) => Math.floor(Math.log2((c.seeders ?? 64) + 1));
  return [...dedup.values()].sort((a, b) =>
    goal(b) - goal(a) ||
    (a.plan && b.plan ? b.res - a.res : 0) ||
    sc(b) - sc(a) ||
    conf(b) - conf(a) ||
    (b.targetSeasons?.length || 1) - (a.targetSeasons?.length || 1) ||
    b.res - a.res ||
    (a.foreign?.length || 0) - (b.foreign?.length || 0) ||
    seeds(b) - seeds(a) ||
    b.qrank - a.qrank ||
    (b.seeders || 0) - (a.seeders || 0));
}

// Every usable release is a candidate; rankFirst determines its order.
// siblings maps other missing seasons of the same series to their items.
function evaluateFirst(item, releases, ctx, { siblings } = {}) {
  const st = ctx.store.settings;
  const out = [];
  const stats = { total: releases.length, notPack: 0, multiSeason: 0, dead: 0, junk: 0, rejected: 0, size: 0, res: 0, ignored: 0 };
  const seasonItems = { ...(siblings || {}), ...(item.app === 'sonarr' ? { [item.season]: item } : {}) };
  const lowSeeds = (r) => r.protocol !== 'usenet' && (Number(r.seeders) || 0) < st.minSeeders * 3;
  // Exclude releases that failed to provide this season, even from another indexer.
  const avoid = new Set(item.firstAvoid || []);
  const donors = mergeDonors(item, releases, ctx);
  const want = W.wantOf(ctx.store, item);

  for (const r of releases) {
    if (avoid.has(r.guid) || avoid.has(norm(r.title))) { stats.ignored++; continue; }
    let seasons = null;
    if (item.app === 'sonarr') {
      if (!r.fullSeason) { stats.notPack++; continue; }
      seasons = S.parseSeasons(r.title);
      if (seasons.length <= 1) seasons = [r.mappedSeasonNumber ?? r.seasonNumber];
      if (!seasons.includes(item.season)) { stats.notPack++; continue; }
      if (seasons.length > 1 && !st.multiSeasonPacks) { stats.notPack++; continue; }
    }
    const isMulti = seasons?.length > 1;
    const why = basicReject(r, ctx, { allowMultiSeason: isMulti, ignoreQueue: true });
    if (why) { stats[why]++; continue; }
    const res = releaseRes(r);

    const sizeGB = (r.size || 0) / 1024 ** 3;
    if (item.app === 'radarr' && sizeGB > st.maxMovieSizeGB) { stats.size++; continue; }
    if (item.app === 'sonarr') {
      const episodes = seasons.reduce((a, s) => a + (seasonItems[s]?.episodeCount || item.episodeCount || 10), 0);
      if (sizeGB / Math.max(1, episodes) > st.maxEpisodeSizeGB) { stats.size++; continue; }
    }

    const evalOpts = { origLang: item.origLang, arrLangs: r.languages, localIndexer: isLocalIndexer(r.indexer, st) };
    if (!isMulti) {
      const lang = L.evaluateRelease(r.title, evalOpts);
      const warnings = [];
      if (lang.confidence === 'guess') warnings.push(t('search.warn.releaseGuess'));
      if (lowSeeds(r)) warnings.push(t('search.warn.lowSeeds'));
      const c = makeCandidate(r, { lang, tier: L.fileTier(lang, item.origLang), res, kind: 'first', warnings });
      c.foreign = foreignLangs(lang.langs, item.origLang);
      if (c.foreign.length) c.notes.push(t('firstgrab.note.foreign', { langs: c.foreign.map((x) => L.label(x)).join(', ') }));
      // Plan a missing wanted track from a matching release.
      const slot = c.tier < 3 && lang.pri !== lang.sec ? (lang.pri ? 'sec' : 'pri') : null;
      const donor = st.firstGrabComplete !== false && slot && (!want || want.includes(slot))
        ? donors[slot].find((d) => d.guid !== r.guid && !(item.app === 'radarr' && L.editionWarning(r.title, d.title))) : null;
      if (donor) {
        c.plan = { lang: L.slotCode(slot), donor: donor.title };
        c.notes.push(t('firstgrab.note.plan', { lang: L.label(c.plan.lang), title: donor.title }));
      }
      out.push(c);
      continue;
    }

    // Multi-season pack: only import seasons also downloading for the first time.
    stats.multiSeason++;
    const { segments, langFor } = packLangs(r, evalOpts);
    const targets = seasons.filter((s) => seasonItems[s]);
    const seasonTiers = {};
    let shown = null; // language of the weakest season being downloaded
    for (const s of seasons) {
      const lang = langFor(s);
      const tier = L.fileTier(lang, item.origLang);
      seasonTiers[s] = tier;
      if (!targets.includes(s)) continue;
      const score = L.wantScore(tier, W.wantOf(ctx.store, seasonItems[s]), item.origLang);
      if (!shown || score < shown.score || (score === shown.score && CONF_RANK[lang.confidence] < CONF_RANK[shown.lang.confidence])) shown = { lang, tier, score };
    }
    const warnings = [];
    if (shown.lang.confidence === 'guess') warnings.push(t('search.warn.releaseGuess'));
    if (lowSeeds(r)) warnings.push(t('search.warn.lowSeeds'));
    const c = makeCandidate(r, { lang: shown.lang, tier: shown.tier, res, kind: 'first', warnings });
    c.foreign = foreignLangs(shown.lang.langs, item.origLang);
    const extra = seasons.filter((s) => !targets.includes(s));
    c.notes.unshift(t(extra.length ? 'firstgrab.note.packPart' : 'firstgrab.note.pack', { seasons: S.formatSeasons(seasons), targets: S.formatSeasons(targets) }));
    if (segments.length > 1) c.notes.push(seasons.map((s) => `S${String(s).padStart(2, '0')} ${L.tierLabel(seasonTiers[s])}`).join(', '));
    Object.assign(c, {
      seasons, targetSeasons: targets, itemKeys: targets.map((s) => seasonItems[s].key), seasonTiers,
      searchSeason: item.season, searchedAt: Date.now(),
    });
    out.push(c);
  }
  return { candidates: rankFirst(out, item, want), stats };
}

// Does a Radarr/Sonarr queue entry belong to the item (for a TV show, to one of its seasons)?
function queueOfItem(app, arrId, seasons, r) {
  if (app === 'radarr') return r.movieId === arrId;
  return r.seriesId === arrId && seasons.includes(r.episode?.seasonNumber ?? r.seasonNumber);
}

// --- Scheduler ------------------------------------------------------------------------

class FirstGrab {
  constructor(ctx) {
    this.ctx = ctx;
    this.polling = false;
    this.running = false;
    this.current = null;
    this.pokeTimer = null;
    this.pollErrors = {};
    this.holding = new Set(); // klíče, pro které downloads.js zrovna hledá náhradu za selhané stažení
  }

  get fg() {
    const s = this.ctx.store.s;
    s.firstGrab ??= {};
    s.firstGrab.known ??= {};   // { [key]: when it first appeared among missing items }
    s.firstGrab.primed ??= {};  // { radarr: true } – first pass completed
    s.firstGrab.queue ??= [];   // [{ key, since, reason, tries, notBefore }]
    s.firstGrab.follow ??= {};  // { [key]: expiration of automatic completion window }
    return s.firstGrab;
  }

  client(app) { return app === 'radarr' ? this.ctx.radarr : this.ctx.sonarr; }

  enabledFor(app) {
    const st = this.ctx.store.settings;
    if (!st.firstGrab) return false;
    return app === 'radarr' ? st.firstGrabMovies && this.ctx.radarr.enabled : st.firstGrabSeries && this.ctx.sonarr.enabled;
  }

  // Missing items held by this module (queued, searching, downloading) – the library scan does not delete them.
  tracked(key) {
    return this.current === key || this.holding.has(key) || this.fg.queue.some((j) => j.key === key) || this.ctx.busyKeys().has(key);
  }

  summary() {
    const it = this.current && this.ctx.store.s.items[this.current];
    return {
      queue: this.fg.queue.length,
      current: it ? itemLabel(it) : null,
      downloading: this.ctx.downloads.active().filter((d) => d.first).length,
    };
  }

  // Webhook (add, download) → scan immediately rather than waiting one minute.
  poke(delayMs = 5000) {
    if (!this.ctx.store.settings.firstGrab) return;
    clearTimeout(this.pokeTimer);
    this.pokeTimer = setTimeout(() => this.poll().catch((e) => this.ctx.store.log('error', t('server.firstGrabError', { error: e.message }))), delayMs);
  }

  async poll() {
    if (this.polling) return;
    const { store } = this.ctx;
    const fg = this.fg;
    this.polling = true;
    try {
      for (const [key, until] of Object.entries(fg.follow)) if (until < Date.now()) delete fg.follow[key];
      for (const app of ['radarr', 'sonarr']) {
        // Disabled → when enabled again, only record what is missing (do not download anything added in the meantime).
        if (!this.enabledFor(app)) {
          delete fg.primed[app];
          // Return anything still waiting for selection to Radarr/Sonarr (downloads already started will finish).
          for (const j of fg.queue.filter((x) => x.key.startsWith(app + ':') && x.key !== this.current)) {
            const it = store.s.items[j.key];
            if (it) store.log('info', t('firstgrab.disabled', { label: itemLabel(it), app: appName(app) }));
            if (it) this.release(it); else fg.queue = fg.queue.filter((x) => x !== j);
          }
          continue;
        }
        let missing;
        try {
          missing = app === 'radarr' ? missingMovies(await this.ctx.radarr.get('/movie')) : missingSeasons(await this.ctx.sonarr.get('/series'));
          if (this.pollErrors[app]) store.log('info', t('firstgrab.pollBack', { app: appName(app) }));
          delete this.pollErrors[app];
        } catch (e) {
          if (this.pollErrors[app] !== e.message) store.log('warn', t('firstgrab.pollFailed', { app: appName(app), error: e.message }));
          this.pollErrors[app] = e.message;
          continue;
        }
        for (const info of detectNew(fg, app, missing, store.s.items)) this.add(info);
      }
    } finally {
      this.polling = false;
      store.save();
    }
  }

  add(info, reason = t('firstgrab.reason.added')) {
    const { store } = this.ctx;
    store.s.items[info.key] = Object.assign(store.s.items[info.key] || {}, info, { monitored: true, missing: true, current: emptyCurrent() });
    const fg = this.fg;
    if (!fg.queue.some((j) => j.key === info.key)) fg.queue.push({ key: info.key, since: Date.now(), reason, tries: 0 });
    store.log('info', t(info.app === 'radarr' ? 'firstgrab.newMovie' : 'firstgrab.newSeason', { label: itemLabel(store.s.items[info.key]) }));
  }

  async tick() {
    if (this.running || !this.ctx.store.settings.firstGrab) return;
    const { store } = this.ctx;
    const fg = this.fg;
    const busy = this.ctx.busyKeys();
    // A multi-season pack has covered the season in the meantime, or the item disappeared.
    fg.queue = fg.queue.filter((j) => !busy.has(j.key) && store.s.items[j.key]?.missing);
    const job = fg.queue.find((j) => !j.notBefore || j.notBefore <= Date.now());
    if (!job) return;
    this.running = true;
    this.current = job.key;
    try {
      await this.handle(job);
      fg.queue = fg.queue.filter((j) => j !== job);
    } catch (e) {
      const item = store.s.items[job.key];
      job.tries = (job.tries || 0) + 1;
      if (item && job.tries < MAX_TRIES) {
        job.notBefore = Date.now() + RETRY_MS;
        store.log('warn', t('firstgrab.retry', { label: itemLabel(item), error: e.message, min: RETRY_MS / 60e3 }));
      } else {
        fg.queue = fg.queue.filter((j) => j !== job);
        if (item) await this.handover(item, t('firstgrab.failed', { error: e.message })).catch(() => {});
      }
    } finally {
      this.running = false;
      this.current = null;
      store.save();
    }
  }

  // Still missing? (Radarr/Sonarr may have downloaded and imported it independently in the meantime.)
  async stillMissing(item) {
    if (item.app === 'radarr') return !(await this.ctx.radarr.get(`/movie/${item.arrId}`)).hasFile;
    const files = await this.ctx.sonarr.get('/episodefile', { seriesId: item.arrId });
    return !files.some((f) => f.seasonNumber === item.season);
  }

  async handle(job) {
    const { store } = this.ctx;
    const item = store.s.items[job.key];
    if (!item?.missing) return;
    const label = itemLabel(item);
    if (!(await this.stillMissing(item))) {
      store.log('info', t('firstgrab.arrGotIt', { label, app: appName(item.app) }));
      this.release(item, { follow: true });
      return;
    }
    const { proposal: p } = await this.search(item, { reason: job.reason });
    if (!store.s.items[item.key]) return;
    if (!p) return this.handover(item, t('firstgrab.nothing'));

    // Radarr/Sonarr already downloading the same release → let it continue.
    const foreign = await this.foreignGrabs(item, job.since - MARGIN_MS);
    const best = p.candidates[0];
    const same = foreign.find((f) => norm(f.title) === norm(best.title));
    if (same) {
      Object.assign(p, { status: 'expired', note: t('firstgrab.sameNote', { app: appName(item.app) }), updatedAt: new Date().toISOString() });
      store.log('info', t('firstgrab.same', { label, app: appName(item.app), title: same.title }));
      this.release(item, { follow: true });
      return;
    }
    const d = await this.ctx.grab(p.id, 0, { auto: true });
    if (foreign.length) {
      try { await this.cancelForeign(d, await this.client(item.app).queue()); } catch { /* retry on the next download check */ }
    }
  }

  // Search and propose for a missing item (also a replacement for a dead torrent – called by search.searchItem).
  async search(item, { reason }) {
    const { store } = this.ctx;
    const st = store.settings;
    const t0 = Date.now();
    store.countSearch();
    item.searching = true;
    let releases;
    try {
      releases = await fetchReleases(this.ctx, item);
    } finally {
      item.searching = false;
    }
    if (!store.s.items[item.key]) return { proposal: null, groupProposal: null, candidates: [] };
    const { candidates, stats } = evaluateFirst(item, releases, this.ctx, { siblings: this.siblings(item) });
    const top = candidates.slice(0, st.candidatesPerProposal);
    item.lastSearchedAt = new Date().toISOString();
    item.lastResult = { found: top.length, bestTier: top[0]?.tier ?? null, stats, ms: Date.now() - t0 };
    const label = itemLabel(item);
    let p = Object.values(store.s.proposals).find((x) => x.first && x.itemKey === item.key && x.status === 'pending');
    if (!top.length) {
      if (p) Object.assign(p, { status: 'expired', updatedAt: item.lastSearchedAt, note: t('firstgrab.nothingNow') });
      store.log('info', t('firstgrab.nothingLog', {
        label, total: stats.total, dead: stats.dead, res: stats.res, size: stats.size,
        notPack: stats.notPack ? t('firstgrab.notPack', { count: stats.notPack }) : '', reason,
      }));
      store.save();
      return { proposal: null, groupProposal: null, candidates: [] };
    }
    if (!p) {
      p = { id: newId(), itemKey: item.key, createdAt: item.lastSearchedAt, status: 'pending', first: true };
      store.s.proposals[p.id] = p;
    }
    Object.assign(p, { updatedAt: item.lastSearchedAt, searchedAt: Date.now(), label, current: { ...item.current }, candidates: top, kind: 'first' });
    const c = top[0];
    store.log('info', t('firstgrab.picked', {
      label, tier: L.tierLabel(c.tier), quality: c.quality, seeders: c.seeders ?? '?', title: c.title, reason,
      pack: c.targetSeasons?.length > 1 ? t('firstgrab.pickedPack', { seasons: S.formatSeasons(c.targetSeasons) }) : '',
      plan: c.plan ? t('firstgrab.pickedPlan', { lang: L.label(c.plan.lang) }) : '',
    }));
    store.save();
    return { proposal: p, groupProposal: null, candidates: top };
  }

  // Other missing seasons of the same show downloading for the first time, with no active download.
  siblings(item) {
    if (item.app !== 'sonarr') return null;
    const busy = this.ctx.busyKeys();
    return Object.fromEntries(Object.values(this.ctx.store.s.items)
      .filter((x) => x.missing && x.app === 'sonarr' && x.arrId === item.arrId && x.key !== item.key && !busy.has(x.key))
      .map((x) => [x.season, x]));
  }

  // Download entries for the item from Radarr/Sonarr history since `since`: [{ downloadId, title, date }].
  async grabHistory(app, arrId, season, since) {
    const list = app === 'radarr'
      ? await this.ctx.radarr.get('/history/movie', { movieId: arrId, eventType: 1 })
      : await this.ctx.sonarr.get('/history/series', { seriesId: arrId, seasonNumber: season, eventType: 1 });
    const seen = new Map();
    for (const h of list || []) {
      if (!h.downloadId || Date.parse(h.date) < since) continue;
      if (!seen.has(hashOf(h.downloadId))) seen.set(hashOf(h.downloadId), { downloadId: hashOf(h.downloadId), title: h.sourceTitle, date: h.date });
    }
    return [...seen.values()];
  }

  // Downloads initiated by Radarr/Sonarr (not Updaterr) that are still in the queue.
  async foreignGrabs(item, since) {
    const grabs = await this.grabHistory(item.app, item.arrId, item.season, since);
    if (!grabs.length) return [];
    const queue = await this.client(item.app).queue();
    const inQueue = new Set(queue.filter((r) => queueOfItem(item.app, item.arrId, [item.season], r)).map((r) => hashOf(r.downloadId)));
    const ours = new Set(this.ctx.downloads.active().flatMap((d) => this.ctx.downloads.partsOf(d).map((x) => hashOf(x.downloadId))).filter(Boolean));
    return grabs.filter((g) => inQueue.has(g.downloadId) && !ours.has(g.downloadId));
  }

  // Torrent hash for our own download from history (queue title often differs from the release title) –
  // without it, our download and an external download of the same movie could not be distinguished.
  async identify(d) {
    const parts = this.ctx.downloads.partsOf(d).filter((x) => !x.downloadId && !x.infoHash);
    if (!parts.length) return;
    const grabs = await this.grabHistory(d.app, d.arrId, d.app === 'sonarr' ? (d.seasons || [d.season])[0] : null, d.grabbedAt - 2 * 60e3);
    for (const part of parts) {
      const g = grabs.find((x) => x.title === part.title) || grabs.find((x) => norm(x.title) === norm(part.title));
      if (g) part.downloadId = g.downloadId;
    }
  }

  // The queue also contains a download started by Radarr/Sonarr itself (search after adding, RSS) → cancel it.
  // Only if we know which torrents are ours, and only in-progress downloads (leave completed ones, since they are already downloaded).
  // Returns the queue without the cancelled entries.
  async cancelForeign(d, records) {
    const { store } = this.ctx;
    if (!store.settings.firstGrabCancelArr) return records;
    const parts = this.ctx.downloads.partsOf(d).filter((x) => !['failed', 'dismissed'].includes(x.state));
    if (parts.some((x) => !x.downloadId && !x.infoHash)) {
      await this.identify(d).catch(() => {});
      if (parts.some((x) => !x.downloadId && !x.infoHash)) return records;
    }
    const ours = new Set(this.ctx.downloads.partsOf(d).flatMap((x) => [x.downloadId, x.infoHash]).filter(Boolean).map(hashOf));
    const seasons = d.seasons || [d.season];
    const foreign = new Map();
    for (const r of records) {
      if (!queueOfItem(d.app, d.arrId, seasons, r) || !r.downloadId || ours.has(hashOf(r.downloadId))) continue;
      if (!(Number(r.sizeleft) > 0)) continue;
      if (!foreign.has(hashOf(r.downloadId))) foreign.set(hashOf(r.downloadId), r);
    }
    const removed = new Set();
    for (const [hash, r] of foreign) {
      try {
        await this.client(d.app).removeFromQueue(r.id, { blocklist: false, removeFromClient: true });
        removed.add(hash);
        (d.cancelledForeign ??= []).push(r.title);
        store.log('info', t('firstgrab.cancelled', { label: d.label, app: appName(d.app), title: r.title }));
      } catch (e) {
        store.log('warn', t('firstgrab.cancelFailed', { label: d.label, title: r.title, error: e.message }));
      }
    }
    return removed.size ? records.filter((r) => !removed.has(hashOf(r.downloadId))) : records;
  }

  // Updaterr cannot download it → Radarr/Sonarr takes over (triggers search if it has no active download of its own).
  async handover(item, why) {
    const { store } = this.ctx;
    const app = appName(item.app);
    let note = t('firstgrab.handover.leave', { app });
    if (store.settings.firstGrabFallback) {
      try {
        const queue = await this.client(item.app).queue();
        if (queue.some((r) => queueOfItem(item.app, item.arrId, [item.season], r))) note = t('firstgrab.handover.already', { app });
        else {
          await this.client(item.app).command(item.app === 'radarr'
            ? { name: 'MoviesSearch', movieIds: [item.arrId] }
            : { name: 'SeasonSearch', seriesId: item.arrId, seasonNumber: item.season });
          note = t('firstgrab.handover.search', { app });
        }
      } catch (e) {
        note = t('firstgrab.handover.searchFailed', { app, error: e.message });
      }
    }
    store.log('info', `${itemLabel(item)}: ${why}${note}`);
    this.release(item, { follow: true });
  }

  // Remove a missing item. If ARR will download it, schedule completion after import.
  release(item, { follow = false } = {}) {
    const { store } = this.ctx;
    const now = new Date().toISOString();
    for (const p of Object.values(store.s.proposals)) {
      if (p.first && p.itemKey === item.key && p.status === 'pending') Object.assign(p, { status: 'expired', updatedAt: now });
    }
    this.fg.queue = this.fg.queue.filter((j) => j.key !== item.key);
    if (follow && store.settings.firstGrabComplete) this.fg.follow[item.key] = Date.now() + FOLLOW_MS;
    if (store.s.items[item.key]?.missing) delete store.s.items[item.key];
    store.save();
  }

  // Search for missing wanted audio immediately after first import and allow safe automatic completion.
  followUp(items) {
    const { store } = this.ctx;
    const st = store.settings;
    const out = [];
    for (const it of items) {
      delete it.firstRounds;
      delete it.firstAvoid;
      if (!st.firstGrabComplete || !itemNeeds(it, st, W.wantOf(store, it), W.codecOf(store, it)).lang) continue;
      this.fg.follow[it.key] = Date.now() + FOLLOW_MS;
      this.ctx.searcher?.enqueue(it.key, { reason: t('firstgrab.reason.complete') });
      store.log('info', t('firstgrab.followUp', { label: itemLabel(it), tier: L.tierLabel(it.current.tier) }));
      out.push(it);
    }
    return out;
  }

  // Requeue an uncovered season without the failed release; hand over to Sonarr after MAX_ROUNDS.
  async requeue(item, why, d) {
    const { store } = this.ctx;
    item.firstRounds = (item.firstRounds || 0) + 1;
    if (item.firstRounds > MAX_ROUNDS || !this.enabledFor(item.app)) return this.handover(item, why);
    item.firstAvoid = [...new Set([...(item.firstAvoid || []), d.guid, norm(d.title)].filter(Boolean))];
    this.fg.queue = this.fg.queue.filter((j) => j.key !== item.key);
    this.fg.queue.push({ key: item.key, since: Date.now(), reason: t('firstgrab.reason.rest'), tries: 0 });
    store.log('info', t('firstgrab.requeued', { label: itemLabel(item), why }));
  }

  // Download ended without a replacement. Preserve successful proposals and requeue uncovered seasons if requested.
  async giveUp(d, why, { search = true, keepProposal = false, requeue = false } = {}) {
    const { store } = this.ctx;
    const p = store.s.proposals[d.proposalId];
    if (p && p.downloadId === d.id && !keepProposal) Object.assign(p, { status: 'expired', note: why, updatedAt: new Date().toISOString() });
    for (const k of d.itemKeys || [d.itemKey]) {
      const it = store.s.items[k];
      if (!it?.missing) continue;
      if (requeue) await this.requeue(it, why, d);
      else if (search) await this.handover(it, why);
      else {
        store.log('info', t('firstgrab.giveUp', { label: itemLabel(it), why, app: appName(it.app) }));
        this.release(it);
      }
    }
  }
}

module.exports = { FirstGrab, missingMovies, missingSeasons, detectNew, evaluateFirst, rankFirst, mergeDonors, foreignLangs, emptyCurrent, queueOfItem };
