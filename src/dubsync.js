// Dub synchronization for files that already have Czech and English tracks: background checks and repair on request.
//
// Check: one file at a time with a delay between files. Both tracks are read in one ffmpeg pass with the lowest
// CPU and disk priority; look for offsets only within ±10 s and stop as soon as the result is reliable (typically
// 5–6 positions of 80 s → read roughly 7% of the movie). No checks during track merging or repair.
// Store the result on the item: item.syncCheck = { offsetMs, matched, at, …, files: { [fileId]: measurement } }.
//
// Repair (on click only): remeasure Czech tracks at all eight positions, shift them into a new file via mkvmerge --sync;
// remeasure the new file at positions that gave reliable measurements before repair, and back up the original (hardlink into stagingDir/backup, as with merging)
// then import the new file through Radarr/Sonarr (ManualImport). The library is unchanged until then.
const fs = require('node:fs');
const path = require('node:path');
const L = require('./lang');
const A = require('./audio');
const { newId, stagingFor } = require('./store');
const { refreshItem } = require('./library');
const { backupOriginal, assertReplaceable, isTransient } = require('./merge');
const { itemLabel } = require('./search');
const Sidecars = require('./sidecars');
const I18N = require('./i18n');
const S = require('./speech');
const LC = require('./langcheck');
const LANGS = require('./languages');

const CHECK_OPTS = { maxOffsetSec: 10, earlyStop: true, lowPriority: true };
const MEASURE_OPTS = { maxOffsetSec: 10 };                        // Before repair: all eight positions.
// Verify the repair result at positions where the tracks correlated reliably before repair (A.verifyOpts).
const verifyOpts = (m) => A.verifyOpts(m, MEASURE_OPTS);
const FIX_MIN_MS = 40;              // Leave smaller track offsets unchanged during repair.
const VERIFY_MAX_MS = 40;           // Tracks must match within at least this threshold after repair.
const ERROR_RETRY_MS = 24 * 3600e3; // File read error → retry after one day.
const SKIP_MS = 3600e3;             // Radarr/Sonarr reports different files than the library → wait for synchronization.
const MAX_TRANSIENT = 20;
const COMMENTARY = /comment|koment/i;

// Track label for UI/log: file track title, otherwise language + codec ("CZ eac3 6 ch").
const trackLabel = (a) => (a ? a.title || [a.lang && L.label(a.lang), a.codec, a.channels && `${a.channels} ch`].filter(Boolean).join(' ') : '');
// Název opraveného souboru v out/ (vždy MKV)
const outName = (t) => t.name.replace(/\.[^.]+$/, '') + '.mkv';

// Tracks to compare: original = secondary language (file tag first, then default); dub = all tracks
// in the primary language (excluding commentaries).
function pickTracks(audio) {
  const usable = audio.filter((a) => !COMMENTARY.test(a.title || ''));
  const pref = (lang) => usable.filter((a) => a.lang === lang)
    .sort((x, y) => Number(y.from === 'tag') - Number(x.from === 'tag') || Number(y.default) - Number(x.default));
  const ref = pref(L.secondary());
  const dubs = pref(L.primary());
  if (!ref.length || !dubs.length) return null;
  return { ref: ref[0], primary: dubs[0], dubs };
}

/**
 * Measurement summary for current item files. Shifted = |offset| > warnMs.
 * For a TV series, offsetMs is the worst episode offset.
 */
function syncSummary(item, warnMs = 80) {
  const ids = item?.current?.fileIds || [];
  const files = item?.syncCheck?.files || {};
  // Episodes without Czech or English (in Czech series) are excluded.
  const entries = ids.map((id) => files[id] && { id, ...files[id] }).filter((e) => e && !e.skipped);
  if (!entries.length) return null;
  const measured = entries.filter((e) => e.ok);
  const bad = measured.filter((e) => Math.abs(e.offsetMs) > warnMs);
  const worst = measured.reduce((w, e) => (!w || Math.abs(e.offsetMs) > Math.abs(w.offsetMs) ? e : w), null);
  const failed = entries.find((e) => !e.ok);
  return {
    offsetMs: worst ? worst.offsetMs : null,
    matched: worst ? worst.matched : null,
    at: entries.map((e) => e.at).sort().pop(),
    ok: Boolean(worst),
    warn: bad.length > 0,
    reason: worst ? null : failed?.reason || failed?.error || null,
    fixedFrom: worst?.fixedFrom ?? null,
    checked: entries.length,
    total: ids.filter((id) => !files[id]?.skipped).length,
    measured: measured.length,
    bad: bad.length,
    badFiles: bad.map((e) => ({ fileId: e.id, name: e.name, offsetMs: e.offsetMs })),
  };
}

// Is measurement useful? Both languages verified from tracks (a work originally in the primary language without the secondary
// language also has tier 3, but there is nothing to compare).
function syncable(item) {
  const a = L.audioFromMediaInfo(item?.current?.audio);
  return item?.current?.tier === 3 && item.current.audioSource === 'mediainfo' && a.pri && a.sec;
}

// Item files not yet measured (or measurement failed due to an error and it is time to retry).
function uncheckedIds(item, ids = item.current?.fileIds || [], now = Date.now()) {
  const files = item.syncCheck?.files || {};
  return ids.filter((id) => !files[id] || (files[id].error && now - Date.parse(files[id].at) > ERROR_RETRY_MS));
}

// Log/notification text: negative offset = the dub must be moved earlier → it is delayed.
const describeOffset = (ms) => I18N.t(ms < 0 ? 'sync.offset.late' : 'sync.offset.early', { ms: Math.abs(ms) });

class DubSync {
  constructor(ctx) {
    this.ctx = ctx;
    this.running = false;
    this.current = null;      // { key, label, name } – what is currently being measured.
    this.manual = [];         // [{ key, since }] – "Measure again" (without delay, even when checking is disabled).
    this.nextAt = 0;
    this.skip = new Map();    // key → skip until this time.
    this.queueWasFull = false;
    this.ctx.store.s.syncFixes ??= {};
    for (const j of this.jobs()) if (j.active && j.state === 'processing') j.state = 'queued';
    // Items that cannot be measured (Czech work with Czech only, file without English) must not remain marked as failed measurements.
    for (const it of Object.values(this.ctx.store.s.items)) {
      if (it.syncCheck && !syncable(it) && !Object.values(it.syncCheck.files || {}).some((f) => f.ok)) delete it.syncCheck;
    }
  }

  get st() { return this.ctx.store.settings; }
  client(app) { return app === 'radarr' ? this.ctx.radarr : this.ctx.sonarr; }
  jobs() { return Object.values(this.ctx.store.s.syncFixes); }
  active() { return this.jobs().filter((j) => j.active); }
  summary(item) { return syncSummary(item, this.st.syncWarnMs); }

  log(j, level, msg) {
    j.message = msg;
    this.ctx.store.log(level, `${j.label}: ${msg}`);
  }

  // Item files from Radarr/Sonarr (paths, quality and languages for import; also episodes for series).
  async files(item, { episodes = false } = {}) {
    const pick = (f) => ({
      fileId: f.id, path: f.path, name: path.basename(f.path || ''), size: f.size || 0,
      audio: L.audioFromMediaInfo(f.mediaInfo?.audioLanguages),
      quality: f.quality, languages: f.languages, releaseGroup: f.releaseGroup || '', sceneName: f.sceneName,
    });
    if (item.app === 'radarr') {
      const m = await this.ctx.radarr.get(`/movie/${item.arrId}`);
      return m.movieFile ? [{ ...pick(m.movieFile), episodeIds: null }] : [];
    }
    const sonarr = this.ctx.sonarr;
    const [files, eps] = await Promise.all([
      sonarr.get('/episodefile', { seriesId: item.arrId }),
      episodes ? sonarr.get('/episode', { seriesId: item.arrId }) : [],
    ]);
    const byFile = new Map();
    for (const e of eps) if (e.seasonNumber === item.season && e.episodeFileId) byFile.set(e.episodeFileId, [...(byFile.get(e.episodeFileId) || []), e.id]);
    return files.filter((f) => f.seasonNumber === item.season).map((f) => ({ ...pick(f), episodeIds: byFile.get(f.id) || [] }));
  }

  // --- Background check ---------------------------------------------------------

  candidates() {
    const now = Date.now();
    const busy = this.ctx.busyKeys();
    return Object.values(this.ctx.store.s.items)
      .filter(syncable)
      .filter((it) => !busy.has(it.key) && !(this.skip.get(it.key) > now))
      .filter((it) => uncheckedIds(it, undefined, now).length)
      .sort((a, b) => (a.app === 'radarr' ? 0 : 1) - (b.app === 'radarr' ? 0 : 1) || String(b.addedAt || '').localeCompare(String(a.addedAt || '')));
  }

  enqueue(key) {
    this.manual = this.manual.filter((m) => m.key !== key);
    this.manual.push({ key, since: new Date().toISOString() });
    this.skip.delete(key);
  }

  queued(key) { return this.manual.some((m) => m.key === key) || this.current?.key === key; }

  status() {
    const items = Object.values(this.ctx.store.s.items);
    return {
      enabled: this.st.syncCheckEnabled,
      checking: this.current ? `${this.current.label}${this.current.name && this.current.files > 1 ? ` – ${this.current.name}` : ''}` : null,
      queue: this.candidates().length + this.manual.length,
      bad: items.filter((it) => this.summary(it)?.warn).length,
    };
  }

  // Leave the disk alone during merging/repair (those read entire files).
  diskBusy() {
    return this.ctx.merger.active().some((j) => j.state === 'processing') || this.active().some((j) => j.state !== 'importing');
  }

  async checkNext() {
    const { store } = this.ctx;
    const now = Date.now();
    if (this.diskBusy()) return;
    let item = null;
    let since = null;
    while (this.manual.length && !item) {
      const m = this.manual[0];
      item = store.s.items[m.key] || null;
      since = m.since;
      if (!item) this.manual.shift();
    }
    if (!item) {
      if (!this.st.syncCheckEnabled || now < this.nextAt) return;
      item = this.candidates()[0];
      if (!item) {
        if (this.queueWasFull) {
          this.queueWasFull = false;
          const s = this.status();
          store.log('info', s.bad ? I18N.t('sync.allMeasuredBad', { count: s.bad }) : I18N.t('sync.allMeasuredOk'));
        }
        return;
      }
      this.queueWasFull = true;
    }

    const label = itemLabel(item);
    let files;
    try {
      files = await this.files(item);
    } catch (e) {
      this.nextAt = now + 5 * 60e3;
      if (!isTransient(e)) {
        store.log('warn', I18N.t('sync.checkError', { label, error: e.message }));
        // Ruční požadavek, který nejde splnit, by jinak každých 10 s blokoval měření všeho ostatního
        if (this.manual[0]?.key === item.key) this.manual.shift();
        // Totéž na pozadí: položka je pořád první na řadě, ostatní by se k měření nedostaly
        this.skip.set(item.key, now + SKIP_MS);
      }
      return;
    }
    const sc = (item.syncCheck ??= { files: {} });
    sc.files ??= {};
    const todo = since
      ? files.filter((f) => !sc.files[f.fileId] || String(sc.files[f.fileId].at) < since)
      : files.filter((f) => uncheckedIds(item, [f.fileId], now).length);
    const f = todo[0];
    if (!f) {
      if (since) this.manual.shift();
      else this.skip.set(item.key, now + SKIP_MS); // The library does not yet know about the file replacement.
      return;
    }

    this.current = { key: item.key, label, name: f.name, files: files.length };
    const t0 = Date.now();
    let entry;
    try {
      entry = f.audio.pri && f.audio.sec ? await this.measure(f.path) : { ok: false, skipped: true, reason: I18N.t('sync.noBothTracks', { p: L.label(L.primary()), s: L.label(L.secondary()) }) };
    } catch (e) {
      entry = { ok: false, error: e.message };
    } finally {
      this.current = null;
    }
    const prev = sc.files[f.fileId];
    sc.files[f.fileId] = { at: new Date().toISOString(), name: f.name, ...entry, ...(prev?.fixedFrom != null && entry.ok ? { fixedFrom: prev.fixedFrom } : {}) };
    this.updateSummary(item, files.map((x) => x.fileId));
    // Pause proportional to measurement time: checks must occupy the disk for only a fraction of the time.
    this.nextAt = Date.now() + Math.max(this.st.syncCheckPauseSec * 1000, (Date.now() - t0) * 3);

    const what = files.length > 1 ? `${label} – ${f.name}` : label;
    if (entry.error) store.log('warn', I18N.t('sync.measureFailed', { what, error: entry.error }));
    else if (entry.ok && Math.abs(entry.offsetMs) > this.st.syncWarnMs) {
      store.log('warn', I18N.t('sync.offsetWarn', { what, p: L.label(L.primary()), offset: describeOffset(entry.offsetMs), matched: entry.matched }));
    }
    store.save();
  }

  // Measure the main primary-language track against the secondary-language track in the same file.
  async measure(file) {
    const p = await A.probe(file);
    const tr = pickTracks(p.audio);
    if (!tr) return { ok: false, reason: I18N.t('sync.tracksMissing', { p: L.label(L.primary()), s: L.label(L.secondary()), tracks: p.audio.map((a) => a.lang || '?').join(', ') || I18N.t('sync.noAudio') }) };
    const T = (a) => ({ file: p.file, duration: p.duration, startTime: p.startTime, stream: a.index });
    const r = await A.checkSync(T(tr.ref), T(tr.primary), CHECK_OPTS);
    return r.ok
      ? { ok: true, offsetMs: r.offsetMs, matched: r.matched, track: trackLabel(tr.primary), ref: trackLabel(tr.ref) }
      : { ok: false, reason: r.reason, track: trackLabel(tr.primary), ref: trackLabel(tr.ref) };
  }

  // Summary fields (offsetMs, matched, at) directly on item.syncCheck; remove old file measurements.
  // (alsoKeep = files already reported by Radarr/Sonarr but not yet by Updaterr's library).
  updateSummary(item, alsoKeep = []) {
    const sc = item.syncCheck;
    if (!sc?.files) return;
    const keep = new Set([...(item.current?.fileIds || []), ...alsoKeep].map(String));
    for (const id of Object.keys(sc.files)) if (!keep.has(String(id))) delete sc.files[id];
    const s = syncSummary(item, this.st.syncWarnMs);
    Object.assign(sc, { offsetMs: s?.offsetMs ?? null, matched: s?.matched ?? null, at: s?.at ?? null, ok: Boolean(s?.ok) });
  }

  // --- Repair ---------------------------------------------------------------------

  start(itemKey) {
    const { store } = this.ctx;
    const item = store.s.items[itemKey];
    if (!item) throw Object.assign(new Error(I18N.t('err.itemNotFound')), { status: 404 });
    if (this.ctx.busyKeys().has(item.key)) throw new Error(I18N.t('err.itemBusyAny'));
    const sum = this.summary(item);
    if (!sum?.warn) throw new Error(I18N.t('err.syncNothingToFix'));
    const st = this.st;
    const staging = stagingFor(st, item.app);
    if (!staging) throw new Error(I18N.t('err.noStagingDir'));
    const id = newId();
    const j = {
      id, type: 'syncfix',
      itemKey: item.key, label: itemLabel(item), app: item.app, arrId: item.arrId, season: item.season,
      title: sum.total > 1 ? I18N.t('sync.titleEpisodes', { bad: sum.bad, total: sum.total }) : sum.badFiles[0]?.name || item.current.sceneName || '',
      fileIds: sum.badFiles.map((f) => f.fileId),
      expectedMs: sum.offsetMs,
      prev: { tier: item.current.tier, audio: item.current.audio, quality: item.current.quality },
      dir: path.join(staging, `sync-${id}`),
      grabbedAt: Date.now(), state: 'queued', active: true, progress: 0,
    };
    store.s.syncFixes[id] = j;
    this.log(j, 'info', I18N.t('sync.fixStart', { p: L.label(L.primary()), offset: describeOffset(sum.offsetMs) }));
    store.save();
    setImmediate(() => this.tick().catch((e) => store.log('error', e.message)));
    return j;
  }

  // Correct language tags using listening results (langcheck.js): a track tagged "eng" in which Whisper hears another language
  // gets the correct tag. Runs as sync repair – new file (unchanged streams, no transcoding),
  // original backup and import via Radarr/Sonarr, which then rereads the file information. The original file
  // is not overwritten, so a seeding torrent's hardlink remains untouched.
  startLangFix(itemKey) {
    const { store } = this.ctx;
    const item = store.s.items[itemKey];
    if (!item) throw Object.assign(new Error(I18N.t('err.itemNotFound')), { status: 404 });
    if (this.ctx.busyKeys().has(item.key)) throw new Error(I18N.t('err.itemBusyAny'));
    if (!langFixable(item)) throw new Error(I18N.t('langfix.nothingToFix'));
    const staging = stagingFor(this.st, item.app);
    if (!staging) throw new Error(I18N.t('err.noStagingDir'));
    const fixes = [...new Set(item.langCheck.files.flatMap((f) => f.tracks.filter(wrongTag).map(fixLabel)))];
    const id = newId();
    const j = {
      id, type: 'syncfix', mode: 'langtags',
      itemKey: item.key, label: itemLabel(item), app: item.app, arrId: item.arrId, season: item.season,
      title: I18N.t('langfix.title', { fixes: fixes.join(', ') }),
      fileIds: [...item.current.fileIds],
      prev: { tier: item.current.tier, audio: item.current.audio, quality: item.current.quality },
      dir: path.join(staging, `sync-${id}`),
      grabbedAt: Date.now(), state: 'queued', active: true, progress: 0,
    };
    store.s.syncFixes[id] = j;
    this.log(j, 'info', I18N.t('langfix.start', { fixes: fixes.join(', ') }));
    store.save();
    setImmediate(() => this.tick().catch((e) => store.log('error', e.message)));
    return j;
  }

  // Bulk repair: create repair jobs for all shifted items (or just keys) that are currently idle.
  // Jobs then run one at a time (tick processes them sequentially).
  startAll(keys = null) {
    const { store } = this.ctx;
    const pool = keys ? keys.map((k) => store.s.items[k]).filter(Boolean) : Object.values(store.s.items);
    const busy = this.ctx.busyKeys();
    const started = [];
    const skipped = [];
    for (const it of pool) {
      if (!this.summary(it)?.warn) continue;
      if (busy.has(it.key)) { skipped.push({ key: it.key, reason: I18N.t('sync.all.busy') }); continue; }
      try {
        started.push(this.start(it.key));
      } catch (e) {
        skipped.push({ key: it.key, reason: e.message });
      }
    }
    if (started.length) store.log('info', I18N.t('sync.all.queued', { count: started.length, skipped: skipped.length ? I18N.t('sync.all.skipped', { n: skipped.length }) : '' }));
    return { started, skipped };
  }

  async cancel(id) {
    const j = this.ctx.store.s.syncFixes[id];
    if (!j || !j.active) throw new Error(I18N.t('err.notRunning'));
    if (j.state !== 'queued') throw new Error(I18N.t('err.syncFixBusy'));
    j.active = false;
    j.state = 'cancelled';
    j.finishedAt = Date.now();
    this.log(j, 'info', I18N.t('sync.cancelled'));
    this.ctx.store.save();
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      for (const j of this.active()) {
        try {
          if (j.state === 'queued') await this.process(j);
          if (j.state === 'importing') await this.checkImport(j);
          j.transientErrors = 0;
        } catch (e) {
          if (isTransient(e) && (j.transientErrors = (j.transientErrors || 0) + 1) < MAX_TRANSIENT) {
            if (j.state === 'processing') j.state = 'queued';
            j.message = I18N.t('common.waitingForService', { error: e.message });
          } else {
            await this.fail(j, e.message).catch((e2) => {
              Object.assign(j, { active: false, state: 'failed', finishedAt: Date.now() });
              this.ctx.store.log('error', I18N.t('common.cleanupFailed', { label: j.label, error: e.message, error2: e2.message }));
            });
          }
        }
        this.ctx.store.save();
      }
      await this.checkNext();
    } finally {
      this.running = false;
      this.ctx.store.save();
    }
  }

  async process(j) {
    const { store } = this.ctx;
    const st = this.st;
    j.state = 'processing';
    const tags = j.mode === 'langtags';
    j.message = I18N.t(tags ? 'langfix.preparing' : 'sync.measuring');
    store.save();
    const item = store.s.items[j.itemKey];
    if (!item) return this.fail(j, I18N.t('err.itemGone'));
    const targets = (await this.files(item, { episodes: true })).filter((f) => j.fileIds.includes(f.fileId));
    if (!targets.length) return this.fail(j, I18N.t('sync.fileChanged'));

    fs.mkdirSync(j.dir, { recursive: true });
    const need = targets.reduce((s, t) => s + (fs.existsSync(t.path) ? fs.statSync(t.path).size : 0), 0) * 1.05;
    const sfs = fs.statfsSync(j.dir);
    if (sfs.bavail * sfs.bsize < need) return this.fail(j, I18N.t('common.lowDisk', { gb: (need / 1024 ** 3).toFixed(1) }));

    const results = [];
    for (const t of targets) {
      try {
        results.push({ ok: true, ...(await (tags ? this.tagOne(j, t, item) : this.fixOne(j, t))) });
      } catch (e) {
        // Výstup, který neprošel kontrolou, nesmí zůstat vedle dobrých (na out/ odkazuje hlášení o nepovedeném importu)
        fs.rmSync(path.join(j.dir, 'out', outName(t)), { force: true });
        results.push({ ok: false, target: t.name, reason: e.message });
      }
      j.results = results;
      j.progress = results.length / targets.length;
      j.message = I18N.t('common.processed', { done: results.length, total: targets.length });
      store.save();
    }
    const ok = results.filter((r) => r.ok && !r.skipped);

    // Save new measurements (including those requiring no repair) directly on the item.
    const sc = (item.syncCheck ??= { files: {} });
    sc.files ??= {};
    for (const r of tags ? [] : results.filter((x) => x.ok && x.skipped)) {
      sc.files[r.fileId] = { at: new Date().toISOString(), ok: true, offsetMs: r.offsetMs, matched: r.matched, name: r.target, track: r.track, ref: r.ref };
    }
    this.updateSummary(item);

    if (!ok.length) {
      if (results.every((r) => r.ok)) {
        this.cleanup(j);
        Object.assign(j, { active: false, state: 'done', finishedAt: Date.now(), progress: 1 });
        this.log(j, 'info', I18N.t(tags ? 'langfix.nothingToFix' : 'sync.nothingToFix'));
        return;
      }
      return this.fail(j, I18N.t(tags ? 'langfix.failedAll' : 'sync.fixFailedAll', { why: [...new Set(results.filter((r) => !r.ok).map((r) => r.reason))].join('; ') }));
    }

    // Back up originals as with merging; do not import without a backup.
    j.backupDir = path.join(path.dirname(j.dir), 'backup', j.id);
    j.beside = [];
    for (const r of ok) {
      try {
        if (await backupOriginal(r.path, j.backupDir) === 'kopie') r.backup = 'kopie';
        j.beside.push(Sidecars.keep(r.path, j.backupDir, r));
      } catch (e) {
        j.backupUntil = Date.now() + 86400e3;
        return this.fail(j, I18N.t('common.backupAbort', { error: e.message }));
      }
    }
    const files = ok.map((r) => {
      const base = { path: r.out, quality: r.quality, languages: r.languages, releaseGroup: r.releaseGroup || '', indexerFlags: 0 };
      return j.app === 'radarr'
        ? { ...base, movieId: j.arrId }
        : { ...base, seriesId: j.arrId, episodeIds: r.episodeIds, releaseType: 'singleEpisode' };
    });
    // Set state to "importing" before sending: when a response times out, import may have succeeded
    // and repaired files must not be deleted – checkImport determines the outcome.
    j.state = 'importing';
    j.importAt = Date.now();
    j.importedFileIds = ok.map((r) => r.fileId);
    j.backupUntil = Date.now() + Math.max(st.keepBackupDays, 30) * 86400e3; // Shortened after a successful import.
    const failed = results.filter((r) => !r.ok);
    this.log(j, 'info', I18N.t(tags ? 'langfix.fixed' : 'sync.fixed', {
      done: ok.length, total: targets.length,
      failed: failed.length ? I18N.t('sync.fixedFailed', { list: failed.map((r) => `${r.target} – ${r.reason}`).join('; ') }) : '',
    }));
    try {
      await this.client(j.app).command({ name: 'ManualImport', importMode: 'move', files });
    } catch (e) {
      if (e.status && e.status < 500) { j.state = 'processing'; throw e; } // Unambiguous rejection → nothing happened.
      j.message = I18N.t('sync.importNoReply', { error: e.message });
    }
  }

  async fixOne(j, t) {
    const p = await A.probe(t.path);
    const tr = pickTracks(p.audio);
    if (!tr) throw new Error(I18N.t('sync.tracksMissingShort', { p: L.label(L.primary()), s: L.label(L.secondary()) }));
    const T = (pr, a) => ({ file: pr.file, duration: pr.duration, startTime: pr.startTime, stream: a.index });

    // Measure each Czech track separately (Czech 5.1 and 2.0 may have different offsets).
    const shifts = [];
    let primary = null;
    for (const d of tr.dubs) {
      j.message = I18N.t('sync.measuringTrack', { track: trackLabel(d), name: t.name });
      const r = await A.checkSync(T(p, tr.ref), T(p, d), MEASURE_OPTS);
      if (d === tr.primary) primary = r;
      // (hranice z nastavení může být nižší – co web hlásí jako posun, to se musí i opravit)
      if (r.ok && Math.abs(r.offsetMs) > Math.min(FIX_MIN_MS, this.st.syncWarnMs)) shifts.push({ track: d, offsetMs: r.offsetMs, matched: r.matched, verify: verifyOpts(r) });
    }
    if (!primary.ok) throw new Error(I18N.t('sync.cannotMeasure', { reason: primary.reason }));
    const base = { target: t.name, fileId: t.fileId, offsetMs: primary.offsetMs, matched: primary.matched, track: trackLabel(tr.primary), ref: trackLabel(tr.ref) };
    if (!shifts.length) return { ...base, skipped: true };
    assertReplaceable(t.path);

    // New file: everything unchanged, except shifted Czech tracks.
    const outDir = path.join(j.dir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const out = path.join(outDir, outName(t));
    const info = JSON.parse(await A.run('mkvmerge', ['-J', t.path]));
    const aTracks = (info.tracks || []).filter((x) => x.type === 'audio');
    if (aTracks.length !== p.audio.length) throw new Error(I18N.t('sync.trackCountMismatch'));
    // Legacy font MIME types: ffmpeg (Jellyfin, Plex) may not recognize attachments with newer types (font/ttf).
    const args = ['-o', out, '--enable-legacy-font-mime-types'];
    for (const s of shifts) args.push('--sync', `${aTracks[s.track.audioIndex].id}:${s.offsetMs}`);
    args.push(t.path);
    j.message = I18N.t('sync.creating', { name: t.name });
    j.phase = 'fix';
    await A.run('mkvmerge', args, { timeoutMs: 60 * 60e3, okCodes: [0, 1] });

    // Verify output: video, duration, all tracks and synchronization of each shifted track again.
    j.message = I18N.t('sync.verifying', { name: t.name });
    const op = await A.probe(out);
    if (!op.video) throw new Error(I18N.t('merge.resultNoVideo'));
    if (op.duration < p.duration - 2) throw new Error(I18N.t('merge.resultShorter', { out: op.duration.toFixed(0), orig: p.duration.toFixed(0) }));
    if (op.audio.length !== p.audio.length || op.audio.some((a, i) => a.lang !== p.audio[i].lang)) throw new Error(I18N.t('sync.resultTracksMismatch'));
    const applied = [];
    for (const s of shifts) {
      const v = await A.checkSync(T(op, op.audio[tr.ref.audioIndex]), T(op, op.audio[s.track.audioIndex]), s.verify);
      if (!v.ok || Math.abs(v.offsetMs) > VERIFY_MAX_MS) {
        throw new Error(I18N.t('sync.verifyFailed', { track: trackLabel(s.track), reason: v.ok ? `${v.offsetMs} ms` : v.reason }));
      }
      applied.push({ track: trackLabel(s.track), offsetMs: s.offsetMs, verifyMs: v.offsetMs, verifyMatched: v.matched, primary: s.track === tr.primary });
    }
    const main = applied.find((a) => a.primary) || applied[0];
    const langs = t.languages?.length ? t.languages : await this.client(j.app).languageObjs([L.primary(), L.secondary()]);
    return {
      ...base, out, outSize: op.size, path: t.path, applied, verifyMs: main.verifyMs, verifyMatched: main.verifyMatched,
      quality: t.quality, languages: langs, releaseGroup: t.releaseGroup, sceneName: t.sceneName, episodeIds: t.episodeIds,
    };
  }

  // One file: tags based on listening. For a season, only samples were checked; listen to the remaining episodes now.
  async tagOne(j, t, item) {
    const p = await A.probe(t.path);
    let tracks = (item.langCheck?.files || []).find((f) => String(f.id) === String(t.fileId))?.tracks;
    if (!tracks) {
      if (!S.available()) throw new Error(I18N.t('server.err.noSpeech'));
      j.message = I18N.t('langfix.listening', { name: t.name });
      tracks = (await LC.checkFile({ id: t.fileId, path: t.path }, item.origLang, LC.speechOpts(this.st))).tracks;
    }
    const fixes = tracks.filter(wrongTag)
      .map((x) => ({ a: p.audio.find((a) => a.index === x.index), from: x.tag, to: x.used }))
      .filter((f) => f.a && f.a.lang !== f.to);
    const base = { target: t.name, fileId: t.fileId };
    if (!fixes.length) return { ...base, skipped: true };
    assertReplaceable(t.path);

    const outDir = path.join(j.dir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const out = path.join(outDir, outName(t));
    const info = JSON.parse(await A.run('mkvmerge', ['-J', t.path]));
    const aTracks = (info.tracks || []).filter((x) => x.type === 'audio');
    if (aTracks.length !== p.audio.length) throw new Error(I18N.t('sync.trackCountMismatch'));
    const args = ['-o', out, '--enable-legacy-font-mime-types'];
    for (const f of fixes) args.push('--language', `${aTracks[f.a.audioIndex].id}:${LANGS.tagOf(f.to)}`);
    args.push(t.path);
    j.message = I18N.t('sync.creating', { name: t.name });
    j.phase = 'fix';
    await A.run('mkvmerge', args, { timeoutMs: 60 * 60e3, okCodes: [0, 1] });

    // Verify output: video, duration, track count, repaired tags match and other tags are unchanged.
    j.message = I18N.t('sync.verifying', { name: t.name });
    const op = await A.probe(out);
    if (!op.video) throw new Error(I18N.t('merge.resultNoVideo'));
    if (op.duration < p.duration - 2) throw new Error(I18N.t('merge.resultShorter', { out: op.duration.toFixed(0), orig: p.duration.toFixed(0) }));
    const want = p.audio.map((a) => fixes.find((f) => f.a === a)?.to ?? a.lang);
    if (op.audio.length !== want.length || op.audio.some((a, i) => a.lang !== want[i])) throw new Error(I18N.t('sync.resultTracksMismatch'));
    // File languages for Radarr/Sonarr based on corrected tracks (retain the original languages if unknown).
    let langs = [];
    try { langs = await this.client(j.app).languageObjs(want.filter((l) => l && l !== 'other')); } catch { /* Retain original values. */ }
    return {
      ...base, out, outSize: op.size, path: t.path, retagged: fixes.map((f) => fixLabel({ tag: f.from, used: f.to })),
      quality: t.quality, languages: langs.length ? langs : t.languages, releaseGroup: t.releaseGroup, sceneName: t.sceneName, episodeIds: t.episodeIds,
    };
  }

  async checkImport(j) {
    const { store, notify } = this.ctx;
    const now = Date.now();
    const item0 = store.s.items[j.itemKey];
    const cur = item0 ? await refreshItem(this.ctx, item0) : null;
    const replaced = cur && j.importedFileIds.every((id) => !cur.fileIds.includes(id));
    if (replaced && (cur.mediaInfoKnown || now - j.importAt > 15 * 60e3)) {
      if (!await Sidecars.putBack(this.ctx, j, this.client(j.app), now)) return;
      const { mediaInfoKnown, ...current } = cur;
      const item = store.s.items[j.itemKey] || item0;
      item.current = current;
      const done = (j.results || []).filter((r) => r.ok && !r.skipped);
      if (j.mode === 'langtags') {
        // New files: repeat listening verification (langcheck) and synchronization measurements.
        this.enqueue(item.key);
        j.result = { tier: cur.tier, audio: cur.audio, quality: cur.quality };
        this.cleanup(j);
        Object.assign(j, { active: false, state: 'done', finishedAt: now, progress: 1, backupUntil: now + this.st.keepBackupDays * 86400e3 });
        this.log(j, 'info', I18N.t('langfix.done', { fixes: [...new Set(done.flatMap((r) => r.retagged || []))].join(', '), count: this.st.keepBackupDays, dir: j.backupDir }));
        notify.download(j, 'done').catch(() => {});
        return;
      }
      const sc = (item.syncCheck ??= { files: {} });
      sc.files ??= {};
      if (j.app === 'radarr' && done[0]) {
        // Attach verified measurement of the repaired file directly to the new file.
        const r = done[0];
        sc.files[current.fileIds[0]] = { at: new Date().toISOString(), ok: true, offsetMs: r.verifyMs, matched: r.verifyMatched, fixedFrom: r.offsetMs, name: path.basename(r.out), track: r.track, ref: r.ref };
      } else {
        this.enqueue(item.key); // Remeasure new episode files immediately.
      }
      this.updateSummary(item);
      j.result = { tier: cur.tier, audio: cur.audio, quality: cur.quality };
      this.cleanup(j);
      Object.assign(j, { active: false, state: 'done', finishedAt: now, progress: 1, backupUntil: now + this.st.keepBackupDays * 86400e3 });
      const offs = done.map((r) => `${r.offsetMs} → ${r.verifyMs} ms`);
      this.log(j, 'info', I18N.t('sync.done', { p: L.label(L.primary()), offsets: [...new Set(offs)].join(', '), count: this.st.keepBackupDays, dir: j.backupDir }));
      notify.download(j, 'done').catch(() => {});
      return;
    }
    if (now - j.importAt > 20 * 60e3) {
      Object.assign(j, { active: false, state: 'blocked', finishedAt: now, backupUntil: now + Math.max(this.st.keepBackupDays, 30) * 86400e3 });
      this.log(j, 'warn', I18N.t('sync.importFailed', { outDir: path.join(j.dir, 'out'), dir: j.backupDir }));
      notify.download(j, 'blocked').catch(() => {});
    }
  }

  cleanup(j) {
    fs.rmSync(j.dir, { recursive: true, force: true });
  }

  async fail(j, reason) {
    const { notify } = this.ctx;
    if (j.state === 'importing') {
      // Radarr/Sonarr may be moving the repaired file – do not delete anything, just stop watching.
      Object.assign(j, { active: false, state: 'blocked', finishedAt: Date.now(), backupUntil: Date.now() + Math.max(this.st.keepBackupDays, 30) * 86400e3 });
      this.log(j, 'warn', I18N.t('common.importUnknown', { reason, app: j.app === 'radarr' ? 'Radarr' : 'Sonarr', dir: j.backupDir }));
      notify.download(j, 'blocked').catch(() => {});
      return;
    }
    this.cleanup(j);
    if (j.backupDir && !j.backupUntil) j.backupUntil = Date.now() + 86400e3;
    Object.assign(j, { active: false, state: 'failed', finishedAt: Date.now() });
    this.log(j, 'warn', I18N.t(j.mode === 'langtags' ? 'langfix.failed' : 'sync.failed', { reason }));
    notify.download(j, 'failed').catch(() => {});
  }
}

// Track where listening reliably contradicts the tag (uncertain cases such as similar languages are not repaired).
const wrongTag = (x) => Boolean(x.corrected && x.used && x.used !== 'other' && x.used !== x.tag);
const fixLabel = (x) => `${x.tag ? LANGS.tagOf(x.tag) : '?'} → ${LANGS.tagOf(x.used)}`;

// The item's current files have listening verification that identified a mislabeled track.
function langFixable(item) {
  const lc = item?.langCheck;
  return Boolean(lc && !lc.error && !item.missing && LC.sameIds(lc.fileIds, item.current?.fileIds)
    && (lc.files || []).some((f) => (f.tracks || []).some(wrongTag)));
}

module.exports = { DubSync, langFixable, pickTracks, syncSummary, syncable, uncheckedIds, describeOffset };
