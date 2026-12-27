// What to do with a torrent Updaterr no longer needs (donor after merge, failed or cancelled donor, torrent after import):
//  - qbitKeepTorrents: never delete it – it remains in qBittorrent with its files and the user handles removal
//  - seedRespectIndexer: delete a fully downloaded torrent only after meeting the indexer's seeding requirements (ratio OR time).
//    Requirements come from Radarr/Sonarr indexers (seedCriteria), where Prowlarr synchronizes them.
//  - otherwise delete immediately (previous behavior)
// Torrents that remain get their seeding limits restored: donors are added without limits so qBittorrent does not remove
// them before processing (qbit.js).
const fs = require('node:fs');
const path = require('node:path');
const { t: tr } = require('./i18n');

const pos = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

/**
 * Radarr/Sonarr indexer seeding requirements: { ratio, minutes }, or null if none exist.
 * pack = season pack (Sonarr has a separate duration for it) – use the longer time.
 */
function criteriaOf(indexer, { pack = false } = {}) {
  const f = Object.fromEntries((indexer?.fields || []).map((x) => [x.name, x.value]));
  const ratio = pos(f['seedCriteria.seedRatio']);
  const time = pos(f['seedCriteria.seedTime']);
  const packTime = pos(f['seedCriteria.seasonPackSeedTime']);
  const minutes = pack ? Math.max(time || 0, packTime || 0) || null : time;
  return ratio || minutes ? { ratio, minutes } : null;
}

// Satisfied when either ratio OR time is reached (like Radarr/Sonarr). `t` = torrent from torrents/info.
function satisfied(t, c) {
  if (!c) return true;
  if (c.ratio && Number(t.ratio) >= c.ratio) return true;
  if (c.minutes && Number(t.seeding_time) >= c.minutes * 60) return true;
  return false;
}

class Seeding {
  constructor(ctx) {
    this.ctx = ctx;
    this.cache = {}; // { [app]: { at, list } }
  }

  get holds() { return (this.ctx.store.s.seedHolds ||= {}); }

  // App indexers (cached for 10 minutes). If they cannot be loaded, requirements are unknown → null.
  async indexers(app) {
    const c = this.cache[app];
    if (c && Date.now() - c.at < 10 * 60e3) return c.list;
    const client = this.ctx[app];
    if (!client?.enabled) return null;
    try {
      const list = (await client.get('/indexer')) || [];
      this.cache[app] = { at: Date.now(), list };
      return list;
    } catch (e) {
      this.ctx.store.log('warn', tr('seeding.indexersFailed', { app: app === 'radarr' ? 'Radarr' : 'Sonarr', error: e.message }));
      return null;
    }
  }

  async criteria(app, indexerId, opts) {
    if (!this.ctx.store.settings.seedRespectIndexer || indexerId == null) return null;
    const list = await this.indexers(app);
    return criteriaOf(list?.find((i) => i.id === indexerId), opts);
  }

  /**
   * Torrent no longer needed. remove = Updaterr would delete it (false = keep it, e.g. "do not delete donor after merge").
   * Returns 'deleted' | 'gone' (not in qBittorrent) | 'kept' (retained indefinitely) | 'held' (delete after seeding).
   * The caller deletes torrent files only on 'deleted' / 'gone'.
   */
  async release({ app, indexerId, pack = false, hash, tag, dir, root, label, title, remove = true }) {
    const { store, qbit } = this.ctx;
    const st = store.settings;
    const keep = !remove || st.qbitKeepTorrents;
    const respect = !keep && st.seedRespectIndexer;
    let t = null;
    if (!hash || keep || respect) {
      t = tag ? await qbit.byTag(tag) : null;
      if (!t && hash && qbit.byHashes) t = (await qbit.byHashes([hash]))[0] || null;
      if (!t) return 'gone';
      hash = t.hash;
    }
    const crit = keep || respect ? await this.criteria(app, indexerId, { pack }) : null;
    if (keep) {
      // Restore seeding limits: according to the indexer, otherwise global qBittorrent defaults (-2).
      await qbit.setShareLimits(hash, crit ? { ratio: crit.ratio ?? -1, minutes: crit.minutes ?? -1, inactive: -1 } : {});
      delete this.holds[String(hash).toLowerCase()];
      return 'kept';
    }
    if (crit && Number(t.progress) >= 1 && !satisfied(t, crit)) {
      const key = String(hash).toLowerCase();
      if (!this.holds[key]) {
        store.log('info', tr('seeding.held', { label, title: title || t.name || hash, need: needLabel(crit) }));
      }
      this.holds[key] = { since: Date.now(), ...this.holds[key], label, title: title || t.name || null, app, indexerId, ...crit, dir: dir || null, root: root || null };
      store.save();
      return 'held';
    }
    await qbit.delete(hash, true);
    return 'deleted';
  }

  // Held torrents: delete with files when requirements are met. Enabled "never delete" leaves them alone.
  async tick() {
    const { store, qbit } = this.ctx;
    const hashes = Object.keys(this.holds);
    if (!hashes.length || !qbit?.enabled) return;
    if (store.settings.qbitKeepTorrents) {
      await qbit.setShareLimits(hashes.join('|'), {}).catch(() => {});
      store.s.seedHolds = {};
      store.save();
      return;
    }
    const byHash = new Map((await qbit.byHashes(hashes)).map((t) => [String(t.hash).toLowerCase(), t]));
    for (const h of hashes) {
      const hold = this.holds[h];
      const t = byHash.get(h);
      // Disabled "respect requirements" = delete immediately; if the torrent has disappeared, just clean up.
      if (t && store.settings.seedRespectIndexer && !satisfied(t, hold)) continue;
      if (t) {
        await qbit.delete(h, true);
        store.log('info', tr('seeding.released', { label: hold.label, title: hold.title || t.name || h }));
      }
      if (hold.dir) fs.rmSync(hold.dir, { recursive: true, force: true });
      // Job directory: remove only when nothing remains after the last torrent.
      if (hold.root) removeEmptyDirs(hold.root, hold.dir);
      delete this.holds[h];
      store.save();
    }
  }
}

// Delete empty directories from `from` upward through `root` (inclusive).
function removeEmptyDirs(root, from) {
  let d = from && from.startsWith(root + path.sep) ? path.dirname(from) : root;
  for (;;) {
    try { fs.rmdirSync(d); } catch { return; }
    if (d === root) return;
    d = path.dirname(d);
  }
}

function needLabel(c) {
  return [c.ratio ? tr('seeding.needRatio', { ratio: c.ratio }) : null, c.minutes ? tr('seeding.needTime', { hours: Math.round(c.minutes / 6) / 10 }) : null]
    .filter(Boolean).join(tr('seeding.or'));
}

module.exports = { Seeding, criteriaOf, satisfied };
