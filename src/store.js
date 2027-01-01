// Simple persistent JSON storage (atomic writes, debounce).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { t } = require('./i18n');

const env = process.env;
const updateCheckOff = () => /^(0|false|no|off)$/i.test(env.UPDATE_CHECK || '');

const DEFAULT_SETTINGS = {
  // Languages (ISO 639-1, see languages.js): desired dubbing and secondary language (usually the original). Without a primary
  // language the library is not scanned. Configure it in the UI or with PRIMARY_LANGUAGE / SECOND_LANGUAGE defaults.
  language: env.PRIMARY_LANGUAGE || '',
  secondLanguage: env.SECOND_LANGUAGE || 'en',
  defaultWantedLanguages: 'both',
  // Additional dubbing languages (comma-separated codes, e.g. "es,de") are supplied only by adding audio tracks.
  // A file with the audio of its original language needs no second language (Korean film: Korean + dub is complete)
  originalCounts: /^(1|true|yes|on)$/i.test(env.ORIGINAL_COUNTS || ''),
  // Další dabingové jazyky (kódy oddělené čárkou, např. "es,de") – doplňují se jen přidáním zvukové stopy
  extraLanguages: env.EXTRA_LANGUAGES || '',
  uiLanguage: env.UI_LANGUAGE || 'auto', // auto = follow the primary language if a translation exists; otherwise English
  scannerEnabled: true,       // automatically scan the library
  scanRadarr: true,
  scanSonarr: true,
  searchIntervalSec: 90,      // pause between two searches (protects indexers from excessive requests)
  maxSearchesPerDay: 300,
  recheckDays: 14,            // how often to retry an item that has not reached its goal
  librarySyncMin: 60,
  qualityUpgrades: true,      // also suggest quality-only upgrades (same language, better quality)
  allowLowerQualityForLanguage: true, // e.g. CZ 720p instead of EN 1080p (with warning)
  minResolution: 720,
  maxResolution: 1080,
  minSeeders: 3,
  maxMovieSizeGB: 30,
  maxEpisodeSizeGB: 5,
  candidatesPerProposal: 5,
  multiSeasonPacks: true,     // TV series: also offer multi-season packs ("S01-S04"), downloaded via Sonarr override
  episodeSets: true,          // TV series: if no pack exists, offer a set of individual episodes
  maxEpisodeSetParts: 30,     // maximum number of torrents in one episode set
  localIndexers: '',          // parts of local tracker names; a "MULTI" release from these is likely to include the primary language
  autoGrab: 'off',            // off | target (wanted-language goal) | any (any confident upgrade)
  autoMinSeeders: 10,
  stallHours: 3,              // no progress this long: block and try another candidate
  retryOnStall: true,
  maxRetries: 3,
  // Stop stalled torrents in qBittorrent (all torrents, not just Updaterr) to free the queue (stalled.js)
  qbitStopStalled: false,
  qbitStallMin: 30,           // no connection for this long: stop
  qbitStallRetryMin: 120,     // restart stopped torrents after this time and see if they can download
  forceImport: true,          // if Radarr/Sonarr rejects an import as "not an upgrade", use manual import
  qbitRemoveImported: true,   // after import, remove the torrent and files from qBittorrent (cleanup.js); disable to keep seeding
  // Seeding (seeding.js): applies both after importing torrents and to donors when merging tracks
  qbitKeepTorrents: false,    // never delete torrents or their files, even after errors or cancellation (takes precedence)
  seedRespectIndexer: false,  // delete completed torrents only after meeting indexer seeding requirements (Radarr/Sonarr from Prowlarr)
  notifyProposals: true,
  notifyDownloads: true,
  notifyUpdates: true,        // nová verze Updaterru i do Telegramu/ntfy (ve zvonku ve webu je vždy)
  // Kontrola nové verze (updates.js): jediný dotaz na vydání projektu na GitHubu, bez údajů o instalaci
  updateCheck: !updateCheckOff(),
  // Slučování stop: stáhnout jen chybějící jazyk a přidat ho do stávajícího souboru
  mergeEnabled: true,
  mergeOnly: false,           // audio additions only: never suggest whole-file replacement (Radarr/Sonarr manage video quality)
  mergePrimaryDefault: true,  // make the added primary-language track the default
  mergeCredit: true,          // append "(By: Updaterr)" to the added track name
  mergeMaxDonorGB: 20,        // maximum movie donor size (per episode for TV series)
  mergeSaveData: false,       // save data: prefer the smallest suitable donor when adding audio
  mergeMaxOffsetSec: 30,      // maximum track offset to search for
  mergeDeleteDonor: true,     // remove the donor from qBittorrent after merging
  keepBackupDays: 7,          // original-file backup (hardlink): number of days to retain after completion (backups.js)
  maxBackupGB: 0,             // maximum backup storage (0 means unlimited); oldest backups are deleted first
  backupDeleteVerified: false, // delete backup immediately after verified merge/repair; retain and notify if a mismatch is found
  // Donor and backup directory: qBittorrent and Radarr/Sonarr must see it at the same path
  stagingDir: env.STAGING_DIR || '',
  // Optionally use distinct staging directories for movies (Radarr) and series (Sonarr), each on the same
  // filesystem as its media so that backups can be hardlinked and imports are instant renames.
  stagingDirRadarr: env.STAGING_DIR_RADARR || '',
  stagingDirSonarr: env.STAGING_DIR_SONARR || '',
  qbitCategory: env.QBIT_CATEGORY || 'updaterr',
  nzbgetCategory: env.NZBGET_CATEGORY || 'updaterr', // kategorie donorů z Usenetu v NZBGetu
  // Hlídané položky (nastavují se u filmu/seriálu): kontrola častěji + automatický upgrade
  watchIntervalDays: 2,
  autoWatchNew: 'off',        // off | auto | ask: watch newly added movies and series automatically (watch.js)
  // First download of newly added items (firstgrab.js): Updaterr chooses the release instead of Radarr/Sonarr
  firstGrab: false,
  firstGrabMovies: true,
  firstGrabSeries: true,
  firstGrabCancelArr: true,   // cancel any different release downloaded by Radarr/Sonarr in the meantime
  firstGrabFallback: true,    // if no suitable release or every attempt fails, start a search in Radarr/Sonarr
  firstGrabComplete: true,    // search for and add missing wanted audio after first import
  // Verify language by listening (whisper.cpp) to detect mislabeled tracks, e.g. Czech marked as "eng"
  verifySpeech: true,
  useGpu: true,               // Whisper on GPU (Vulkan) if present, otherwise CPU (gpu.js)
  speechModel: 'base',        // base | small: small is more accurate (better at distinguishing Czech and Slovak), about 3x slower on CPU
  // Dub synchronization for files with both languages (dubsync.js)
  syncCheckEnabled: true,     // measure gradually in the background
  syncCheckPauseSec: 60,      // pause between two files (at least 3x measurement duration)
  syncWarnMs: 80,             // offset threshold for warning and suggesting repair
};

// Settings bounds (same as the web UI): zero is invalid where nonsensical, e.g. stallHours 0 immediately
// marks every download dead; qbitStallMin 0 stops everything temporarily disconnected; searchIntervalSec 0 overloads indexers.
const SETTING_LIMITS = {
  searchIntervalSec: [10], maxSearchesPerDay: [1], recheckDays: [1], watchIntervalDays: [1], librarySyncMin: [5, 10080],
  maxMovieSizeGB: [1], maxEpisodeSizeGB: [0.5], candidatesPerProposal: [1, 20], maxEpisodeSetParts: [2],
  autoMinSeeders: [1], stallHours: [1], maxRetries: [1, 10], qbitStallMin: [5], qbitStallRetryMin: [15],
  mergeMaxDonorGB: [1], mergeMaxOffsetSec: [1, 600], syncCheckPauseSec: [10], syncWarnMs: [20],
  minResolution: [240, 4320], maxResolution: [240, 4320],
};
const SETTING_CHOICES = { defaultWantedLanguages: ['both', 'primary'], autoGrab: ['off', 'target', 'any'], autoWatchNew: ['off', 'auto', 'ask'], speechModel: ['base', 'small'] };
// Text fields allowed to be empty (language not yet selected, no local trackers, staging not set)
const EMPTY_OK = new Set(['language', 'secondLanguage', 'extraLanguages', 'localIndexers', 'stagingDir', 'stagingDirRadarr', 'stagingDirSonarr']);

/**
 * Validate settings changes from the web UI: { values, errors }. Ignore unknown keys. On any error,
 * save nothing (errors is a list of "key: reason"). choices supplies allowed values for other text settings
 * (UI language: the server knows available translations).
 */
function validateSettings(body, current, choices = {}) {
  const values = {};
  const errors = [];
  const allowed = { ...SETTING_CHOICES, ...choices };
  for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
    if (!body || !(k in body)) continue;
    const v = body[k];
    if (typeof def === 'number') {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
      const [min = 0, max = Infinity] = SETTING_LIMITS[k] || [];
      if (!Number.isFinite(n)) errors.push(t('settings.err.notNumber', { key: k }));
      else if (n < min || n > max) errors.push(t(max === Infinity ? 'settings.err.atLeast' : 'settings.err.range', { key: k, min, max }));
      else values[k] = n;
    } else if (typeof def === 'boolean') {
      if (typeof v === 'boolean') values[k] = v;
      else errors.push(t('settings.err.notBoolean', { key: k }));
    } else if (allowed[k]) {
      if (allowed[k].includes(v)) values[k] = v;
      else errors.push(t('settings.err.choice', { key: k, choices: allowed[k].join(' / ') }));
    } else if (typeof v !== 'string' || (!EMPTY_OK.has(k) && !v.trim())) {
      errors.push(t('settings.err.notText', { key: k }));
    } else if (k.startsWith('stagingDir') && v.trim() && !v.trim().startsWith('/')) {
      errors.push(t('settings.err.notAbsolute', { key: k }));
    } else values[k] = k === 'localIndexers' ? v : v.trim();
  }
  const res = (k) => (k in values ? values[k] : current?.[k]);
  if (res('minResolution') > res('maxResolution')) errors.push(t('settings.err.minAboveMax'));
  return { values, errors };
}

const EMPTY_STATE = () => ({
  settings: { ...DEFAULT_SETTINGS },
  items: {},
  proposals: {},
  downloads: {},
  merges: {},                 // audio track merges (merge.js)
  syncFixes: {},              // dub synchronization repairs (dubsync.js)
  gpuCheck: null,             // last GPU check (gpu.js)
  qbitStalls: {},             // { [hash]: { name, since?, stoppedAt?, tries } } - stalled torrents (stalled.js)
  watchSeries: {},            // { [seriesId]: { auto } } - watched series
  firstGrab: { known: {}, primed: {}, queue: [] }, // first downloads of newly added items (firstgrab.js)
  wantLangs: {},              // { "sonarr:<seriesId>" | "radarr:<movieId>": ["pri"] } - explicit wanted-language slots (pri/sec)
  wantCodec: {},              // { "sonarr:<seriesId>" | "radarr:<movieId>": "hevc" | "av1" } - wanted newer video format
  ignoredGuids: {},
  nzbRemovals: {},            // { [tag]: { id, tag, label, title, dirs, since } } – donory, které NZBGet ještě nesmazal (usenet.js)
  seedHolds: {},              // { [hash]: { label, title, ratio, minutes, dir, since } } – torrenty čekající na doseedování (seeding.js)
  badDonors: {},              // { [id]: { itemKey, title, hashes, guids, reason, jobs } } – donory, se kterými sloučení neprošlo (merge.js)
  groupSnooze: {},            // { "sonarr:<id>:multi": ISO datum } – odmítnuté balíky více sérií
  searchCounter: { day: '', count: 0 },
  notifications: [],          // web notification centre (inbox.js)
  log: [],
});

const ENV_ONLY = {
  stagingDir: 'STAGING_DIR', stagingDirRadarr: 'STAGING_DIR_RADARR', stagingDirSonarr: 'STAGING_DIR_SONARR',
  qbitCategory: 'QBIT_CATEGORY', nzbgetCategory: 'NZBGET_CATEGORY',
};

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.bak = this.file + '.bak';
    fs.mkdirSync(dir, { recursive: true });
    this.state = EMPTY_STATE();
    this.timer = null;
    const { loaded, note } = this.load();
    if (loaded) {
      migrate(loaded);
      this.state = { ...EMPTY_STATE(), ...loaded };
      this.state.settings = { ...DEFAULT_SETTINGS, ...(loaded.settings || {}) };
      // Set environment variables (STAGING_DIR*) take precedence over stored values
      for (const [k, name] of Object.entries(ENV_ONLY)) if (env[name]) this.state.settings[k] = env[name];
      // Uložené nastavení jinak výchozí hodnoty z prostředí přebije: UPDATE_CHECK=false platí vždy, jazyk dokud není vybraný
      if (updateCheckOff()) this.state.settings.updateCheck = false;
      if (!this.state.settings.language && env.PRIMARY_LANGUAGE) this.state.settings.language = env.PRIMARY_LANGUAGE;
    }
    this.loadNote = note; // server ji pošle i do zvonku: v tuhle chvíli log ještě nikdo neposlouchá
    if (note) this.log('error', note);
  }

  // Load state.json or, if corrupted (a write interrupted by power loss), the previous state.json.bak
  load() {
    let note = null;
    if (fs.existsSync(this.file)) {
      try {
        return { loaded: JSON.parse(fs.readFileSync(this.file, 'utf8')) };
      } catch (e) {
        const bad = this.file + '.broken-' + Date.now();
        fs.renameSync(this.file, bad);
        note = t('server.stateLoadFailed', { error: e.message, path: bad });
      }
    }
    if (fs.existsSync(this.bak)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(this.bak, 'utf8'));
        return { loaded, note: t('server.stateRestored', { note: note || t('server.stateMissing'), path: this.bak }) };
      } catch (e) {
        note = t('server.stateBackupBroken', { note: note || t('server.stateMissing'), error: e.message });
      }
    }
    return { loaded: null, note };
  }

  get s() { return this.state; }
  get settings() { return this.state.settings; }

  // Řádek logu (log) čeká déle než běžná změna, ať se kvůli němu celý stav nepřepisuje pořád; dřívější termín vyhrává
  save(delayMs = 2000) {
    const at = Date.now() + delayMs;
    if (this.timer && this.timerAt <= at) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.write().catch((e) => this.writeFailed(e));
    }, delayMs);
    this.timer.unref?.();
  }

  // Do logu a zvonku jen jednou: log sám plánuje další zápis, stejná chyba (složka bez práv, plný disk) by se hlásila dokola
  writeFailed(e) {
    const msg = t('store.writeFailed', { error: e.message });
    if (this.writeError === e.message) { console.error(msg); return; }
    this.writeError = e.message;
    this.log('error', msg);
  }

  // Asynchronní zápis: event loop nesmí nikdy čekat na disk. Média leží na sdíleném HDD poolu,
  // kde extrakce zvuku (ffmpeg/whisper) umí I/O na dlouhé minuty zamrazit – zamrzlý writeFileSync
  // tehdy zablokoval celý server včetně /api/health a liveness probe kontejner zabila. Zápis běží
  // souběžně s obsluhou požadavků; změna stavu uprostřed zápisu se zapíše hned znovu (dirty).
  // Dočasný soubor s fsync (po výpadku proudu nezůstane prázdný soubor); předchozí verze zůstává
  // jako state.json.bak – kdyby se nová přesto nedala přečíst, načte se ta.
  async write() {
    if (this.writing) { this.dirty = true; return; }
    this.writing = true;
    try {
      do {
        this.dirty = false;
        const tmp = this.file + '.tmp';
        const fh = await fs.promises.open(tmp, 'w');
        try {
          await fh.writeFile(JSON.stringify(this.state));
          await fh.sync();
        } finally {
          await fh.close();
        }
        await fs.promises.rename(this.file, this.bak).catch((e) => { if (e.code !== 'ENOENT') throw e; });
        await fs.promises.rename(tmp, this.file);
        this.writeError = null;
        try {
          const dh = await fs.promises.open(this.dir, 'r');
          try { await dh.sync(); } finally { await dh.close(); }
        } catch { /* some filesystems cannot fsync directories */ }
      } while (this.dirty);
    } finally {
      this.writing = false;
    }
  }

  // Synchronous writes only when the process exits (SIGINT/SIGTERM), when waiting for disk is acceptable.
  // As in write(): fsync and preserve the previous version as state.json.bak
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const tmp = this.file + '.tmp-exit'; // vlastní soubor: do .tmp může ještě dobíhat asynchronní zápis
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(this.state));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(this.file)) fs.renameSync(this.file, this.bak);
    fs.renameSync(tmp, this.file);
    try {
      const dfd = fs.openSync(this.dir, 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch { /* some filesystems cannot fsync directories */ }
  }

  // Cleanup (every 6 h and at startup): remove resolved proposals and old logs after 60 days, reduce resolved proposals
  // to the chosen candidate, and forget blocked releases after 90 days.
  prune(now = Date.now()) {
    const s = this.state;
    const cutoff = now - 60 * 86400e3;
    const jobs = [s.downloads, s.merges, s.syncFixes].flatMap((c) => Object.values(c || {}));
    const activeJobs = new Set(jobs.filter((j) => j.active).map((j) => j.id));
    let n = 0;
    for (const [id, p] of Object.entries(s.proposals)) {
      if (p.status === 'pending') continue;
      if (Date.parse(p.updatedAt) < cutoff) { delete s.proposals[id]; n++; continue; }
      // An active download can reopen the proposal after failure, so candidates must be retained
      if (p.status === 'grabbed' && activeJobs.has(p.downloadId)) continue;
      if (compactProposal(p)) n++;
    }
    for (const [id, d] of Object.entries(s.downloads)) if (!d.active && (d.finishedAt || d.grabbedAt) < cutoff) { delete s.downloads[id]; n++; }
    for (const coll of [s.merges, s.syncFixes]) {
      for (const [id, j] of Object.entries(coll)) if (!j.active && (j.backupRemoved || !j.backupDir) && (j.finishedAt || j.grabbedAt) < cutoff) { delete coll[id]; n++; }
    }
    const guidCutoff = now - 90 * 86400e3;
    for (const [guid, at] of Object.entries(s.ignoredGuids)) {
      const ts = typeof at === 'number' ? at : Date.parse(at);
      if (!Number.isFinite(ts)) s.ignoredGuids[guid] = now; // unknown date: count from now
      else if (ts < guidCutoff) { delete s.ignoredGuids[guid]; n++; }
    }
    // Donor, jehož torrent se jen nestáhl (mrtvý, chyba klienta), není nevhodný navždy – obsah mohl být v pořádku
    for (const [id, b] of Object.entries(s.badDonors || {})) if (b.code === 'torrent' && b.at < guidCutoff) { delete s.badDonors[id]; n++; }
    this.save();
    return n;
  }

  log(level, msg, extra) {
    const entry = { t: new Date().toISOString(), level, msg, ...(extra ? { extra } : {}) };
    this.state.log.push(entry);
    if (this.state.log.length > 1000) this.state.log.splice(0, this.state.log.length - 1000);
    console.log(`[${entry.t}] ${level.toUpperCase()} ${msg}`);
    this.save(30_000);
    if (this.onLog) try { this.onLog(entry); } catch { /* notifikace nesmí shodit logování */ }
  }

  // Daily search limit
  canSearchToday() {
    const day = new Date().toISOString().slice(0, 10);
    if (this.state.searchCounter.day !== day) this.state.searchCounter = { day, count: 0 };
    return this.state.searchCounter.count < this.settings.maxSearchesPerDay;
  }

  countSearch() {
    this.canSearchToday();
    this.state.searchCounter.count++;
  }
}

// State from versions supporting only CZ + EN: language 'cz' to 'cs', flags cz/en to pri/sec (primary/secondary language),
// wanted languages ['cz'] to ['pri'], settings czIndexers / mergeCzDefault to localIndexers / mergePrimaryDefault.
function migrate(st) {
  const s = st.settings || {};
  if (!('czIndexers' in s) && !('mergeCzDefault' in s)) return;
  s.language ||= 'cs';
  s.secondLanguage ||= 'en';
  if ('czIndexers' in s) { s.localIndexers ??= s.czIndexers; delete s.czIndexers; }
  if ('mergeCzDefault' in s) { s.mergePrimaryDefault ??= s.mergeCzDefault; delete s.mergeCzDefault; }
  const code = (l) => (l === 'cz' ? 'cs' : l);
  const flags = (c) => {
    if (!c || typeof c !== 'object') return;
    if ('cz' in c) { c.pri = c.cz; delete c.cz; }
    if ('en' in c) { c.sec = c.en; delete c.en; }
    if ('subsCz' in c) { c.subsPri = c.subsCz; delete c.subsCz; }
    if (c.mergeLang) c.mergeLang = code(c.mergeLang);
    if (c.donor?.mergeLang) c.donor.mergeLang = code(c.donor.mergeLang); // alternate version for dubbing (cutmatch)
    for (const x of c.parts || []) flags(x);
  };
  for (const it of Object.values(st.items || {})) {
    if (it.origLang) it.origLang = code(it.origLang);
    for (const f of it.langCheck?.files || []) for (const tr of f.tracks || []) { tr.tag = code(tr.tag); tr.used = code(tr.used); }
  }
  for (const p of Object.values(st.proposals || {})) (p.candidates || []).forEach(flags);
  for (const coll of [st.downloads, st.merges, st.syncFixes]) {
    for (const j of Object.values(coll || {})) {
      flags(j.candidate);
      if (j.need) j.need = code(j.need);
    }
  }
  for (const [k, w] of Object.entries(st.wantLangs || {})) st.wantLangs[k] = w.map((l) => (l === 'cz' ? 'pri' : l === 'en' ? 'sec' : l));
}

// Resolved proposal: keep only the selected candidate (downloaded candidate if applicable, otherwise the best) without URLs
// or Radarr/Sonarr data; these otherwise consume unnecessary space in state.json and URLs contain API keys.
function compactProposal(p) {
  if (p.compact) return false;
  const list = p.candidates || [];
  let idx = 0;
  if (p.status === 'grabbed') {
    idx = p.grabbedGuid ? list.findIndex((c) => c.guid === p.grabbedGuid && (!p.grabbedKind || p.grabbedKind === c.kind)) : p.grabbedIdx ?? 0;
    if (idx < 0 || idx >= list.length) idx = 0;
  }
  const keep = list[idx];
  p.candidates = keep ? [{ ...keep, downloadUrl: undefined, magnetUrl: undefined, infoUrl: undefined, arr: undefined, arrRejections: undefined }] : [];
  if (p.status === 'grabbed') p.grabbedIdx = 0;
  p.compact = true;
  return true;
}

const newId = () => crypto.randomBytes(5).toString('hex');

// Staging for the given app ('radarr' | 'sonarr'): its own directory, otherwise shared stagingDir
function stagingFor(settings, app) {
  const own = app === 'sonarr' ? settings.stagingDirSonarr : app === 'radarr' ? settings.stagingDirRadarr : '';
  return own || settings.stagingDir;
}

// Is a staging directory configured (shared or for either app)?
function anyStaging(settings) {
  return Boolean(settings.stagingDir || settings.stagingDirRadarr || settings.stagingDirSonarr);
}

module.exports = { Store, DEFAULT_SETTINGS, newId, migrate, validateSettings, compactProposal, stagingFor, anyStaging, updateCheckOff };
