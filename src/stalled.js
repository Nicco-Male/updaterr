// Stalled qBittorrent torrents (all categories, not just Updaterr): those disconnected for longer than
// `qbitStallMin` are stopped and tagged to free space in the queue. Every `qbitStallRetryMin`,
// restart stopped torrents – if seeds have appeared, they resume; otherwise stop them again after `qbitStallMin`.
// Forced-start and manually stopped torrents are left alone.
const { t: tr } = require('./i18n');

const TAG = 'updaterr-stalled';
const STALLED = new Set(['stalledDL', 'metaDL']);
const STOPPED = new Set(['stoppedDL', 'pausedDL']);

const hasTag = (t) => String(t.tags || '').split(',').map((s) => s.trim()).includes(TAG);

/**
 * Decide what to do with torrents. `recs` = { [hash]: { name, since?, stoppedAt?, tries } } is modified in place.
 * Returns { stop: [t], start: [t], untag: [t] } and a list of events to log.
 */
// `skip` = hashes (lowercase) of Updaterr downloads: these have their own rule for dead torrents (stallHours,
// then the next candidate) – stopping them would let the no-progress timer run without giving the torrent a chance.
function plan(torrents, recs, { enabled, stallMin, retryMin, skip = new Set() }, now) {
  const out = { stop: [], start: [], untag: [], events: [] };
  const seen = new Set();
  for (const t of torrents) {
    seen.add(t.hash);
    const ours = hasTag(t);
    const rec = recs[t.hash];
    const done = Number(t.progress) >= 1;

    if (!enabled || done || skip.has(String(t.hash).toLowerCase())) {
      // Disabled, downloaded or an Updaterr download → restore original state.
      if (ours) {
        if (STOPPED.has(t.state) && !done) out.start.push(t);
        out.untag.push(t);
      }
      delete recs[t.hash];
      continue;
    }

    if (STOPPED.has(t.state)) {
      if (!ours) { delete recs[t.hash]; continue; } // zastavil uživatel
      const r = recs[t.hash] ||= { name: t.name, stoppedAt: now, tries: 1 }; // štítek přežil ztrátu stavu
      // Od našeho zastavení nebo spuštění už běžel a teď stojí → zastavil ho uživatel, nechat být
      if (r.stoppedAt == null && r.retriedAt == null) { out.untag.push(t); delete recs[t.hash]; continue; }
      // Po spuštění je stoppedAt pryč – když torrent pořád stojí (spuštění v qBittorrentu selhalo), počítá se od pokusu
      if (now - (r.stoppedAt ?? r.retriedAt ?? now) >= retryMin * 60e3) {
        out.start.push(t);
        r.retriedAt = now;
        delete r.stoppedAt;
        delete r.since;
      }
      continue;
    }

    if (STALLED.has(t.state)) {
      const r = recs[t.hash] ||= { name: t.name, tries: 0 };
      delete r.stoppedAt; // běží (i když stojí bez spojení): značky našeho zásahu už neplatí
      delete r.retriedAt;
      r.since ??= now;
      if (now - r.since >= stallMin * 60e3) {
        out.stop.push(t);
        r.stoppedAt = now;
        r.tries++;
        delete r.since;
        out.events.push(tr('stall.stopped', { name: t.name, min: stallMin, tries: r.tries > 1 ? ` (${r.tries}×)` : '', retry: retryMin }));
      }
      continue;
    }

    // Downloading, queued, checking… – queued or forced downloading does not count as stalled.
    if (rec) {
      delete rec.since;
      delete rec.stoppedAt;
      delete rec.retriedAt;
      if (/^(downloading|forcedDL)$/.test(t.state) && Number(t.dlspeed) > 0) {
        if (rec.tries) out.events.push(tr('stall.resumed', { name: t.name }));
        delete recs[t.hash];
        if (ours) out.untag.push(t);
      }
    }
  }
  for (const h of Object.keys(recs)) if (!seen.has(h)) delete recs[h]; // torrent deleted
  return out;
}

class StallGuard {
  constructor(ctx) {
    this.ctx = ctx;
    this.qbit = ctx.qbit;
    this.tagSeen = true; // check once after startup – tags may remain from an earlier run
  }

  get recs() { return (this.ctx.store.s.qbitStalls ||= {}); }

  async tick() {
    const { store } = this.ctx;
    const st = store.settings;
    if (!this.qbit.enabled) return;
    // Disabled and nothing stopped → do not even query.
    if (!st.qbitStopStalled && !Object.keys(this.recs).length && !this.tagSeen) return;
    const list = (await this.qbit.req('torrents/info')) || [];
    this.tagSeen = list.some(hasTag);
    const p = plan(list, this.recs, { enabled: st.qbitStopStalled, stallMin: st.qbitStallMin, retryMin: st.qbitStallRetryMin, skip: this.ownHashes() }, Date.now());
    const hashes = (ts) => ts.map((t) => t.hash).join('|');
    if (p.stop.length) {
      await this.qbit.addTags(hashes(p.stop), TAG);
      await this.qbit.stop(hashes(p.stop));
    }
    if (p.start.length) {
      await this.qbit.start(hashes(p.start));
      store.log('info', tr('stall.restarted', { count: p.start.length }));
    }
    if (p.untag.length) await this.qbit.removeTags(hashes(p.untag), TAG);
    for (const e of p.events) store.log('info', `qBittorrent: ${e}`);
    store.save();
  }

  // Torrents Updaterr monitors itself (upgrade downloads and merge donors).
  ownHashes() {
    const { downloads, merger } = this.ctx;
    const hashes = [
      ...(downloads?.active() || []).flatMap((d) => downloads.partsOf(d).map((x) => x.downloadId)),
      ...(merger?.active() || []).flatMap((j) => (j.parts || [j]).map((x) => x.hash)), // sada epizod má torrent na každý díl
    ];
    return new Set(hashes.filter(Boolean).map((h) => String(h).toLowerCase()));
  }

  // UI overview.
  summary() {
    const r = Object.values(this.recs);
    return { stopped: r.filter((x) => x.stoppedAt).length, watching: r.filter((x) => x.since).length };
  }
}

module.exports = { StallGuard, plan, TAG };
