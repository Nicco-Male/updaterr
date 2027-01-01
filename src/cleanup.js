// qBittorrent cleanup after import: delete torrents downloaded through Radarr/Sonarr (Updaterr upgrades) after completion
// along with downloaded files – the imported copy remains in the library (hardlink/copy; Radarr/Sonarr never
// moves torrents). qBittorrent has its own seeding limit, but forced-start torrents ignore it,
// and Radarr/Sonarr "Remove completed" waits for qBittorrent to stop them – otherwise they seed forever.
// Also checks older completed downloads, so enabling cleanup removes what previously remained in qBittorrent.
const { t: tr } = require('./i18n');
const { satisfied } = require('./seeding');

const hashOf = (x) => String(x || '').toLowerCase();
const partsOf = (d) => d.parts || [{ downloadId: d.downloadId }];

/**
 * Decide which torrents to delete. `downloads` = download records, `torrents` = torrents/info from qBittorrent,
 * `busy` = hashes currently used by another running job (do not touch). Returns [{ d, hashes }] – `hashes` may be
 * empty (nothing remains in qBittorrent), then the record is only marked cleaned. `seeded(t, d)` = torrent already meets
 * the indexer's seeding requirements (otherwise retain and retry later).
 */
function plan(downloads, torrents, busy, seeded = () => true) {
  // Only fully downloaded torrents added no later than job completion (the same hash may have been downloaded again).
  const byHash = new Map(torrents.map((t) => [hashOf(t.hash), t]));
  const removable = (h, d) => {
    const t = byHash.get(h);
    return t && Number(t.progress) >= 1 && !(d.finishedAt && t.added_on && t.added_on * 1000 > d.finishedAt) && seeded(t, d);
  };
  const out = [];
  for (const d of downloads) {
    if (d.state !== 'done' || d.torrentsRemoved) continue;
    const hashes = [...new Set(partsOf(d).map((p) => hashOf(p.downloadId)).filter(Boolean))];
    if (hashes.some((h) => busy.has(h))) continue; // same torrent is being downloaded by another job – wait until it finishes
    // Keep an incomplete torrent and retry later (do not mark record cleaned).
    if (hashes.some((h) => byHash.has(h) && !removable(h, d))) continue;
    out.push({ d, hashes: hashes.filter((h) => byHash.has(h)) });
  }
  return out;
}

class TorrentCleanup {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async tick() {
    const { store, qbit, downloads, merger } = this.ctx;
    if (!store.settings.qbitRemoveImported || store.settings.qbitKeepTorrents || !qbit?.enabled) return;
    const all = Object.values(store.s.downloads);
    if (!all.some((d) => d.state === 'done' && !d.torrentsRemoved)) return;
    const busy = new Set([
      ...downloads.active().flatMap((d) => partsOf(d).map((p) => hashOf(p.downloadId))),
      ...merger.active().flatMap((j) => (j.parts || [j]).map((x) => hashOf(x.hash))),
    ].filter(Boolean));
    const torrents = (await qbit.req('torrents/info')) || [];
    // Požadavky indexerů na seedování (seedRespectIndexer): u seriálu se bere delší z dob (epizoda × balík sezóny).
    // Neznámé požadavky (Radarr/Sonarr neodpovídá) nejsou splněné nikdy → torrent se nechá na příště.
    const crit = new Map();
    if (store.settings.seedRespectIndexer && this.ctx.seeding) {
      for (const d of all) {
        if (d.state !== 'done' || d.torrentsRemoved) continue;
        crit.set(d, await this.ctx.seeding.criteria(d.app, d.indexerId ?? d.candidate?.indexerId, { pack: d.app === 'sonarr' }));
      }
    }
    const todo = plan(all, torrents, busy, (t, d) => satisfied(t, crit.get(d)));
    const removed = [];
    for (const { d, hashes } of todo) {
      if (hashes.length) {
        await qbit.delete(hashes.join('|'), true);
        removed.push(d.label);
      }
      d.torrentsRemoved = Date.now();
    }
    if (removed.length) {
      const shown = removed.slice(0, 5).join(', ') + (removed.length > 5 ? tr('cleanup.andMore', { count: removed.length - 5 }) : '');
      store.log('info', tr('cleanup.removed', { count: removed.length, names: shown }));
    }
    if (todo.length) store.save();
  }
}

module.exports = { TorrentCleanup, plan };
