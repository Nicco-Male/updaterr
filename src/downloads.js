// Download the approved candidate and monitor its progress:
//   - torrent makes no progress (stalled): remove from client, block it, try the next candidate
//   - Radarr/Sonarr rejects import as "not an upgrade" (their rules do not recognize our language): force manual import
//   - after import, verify actual audio tracks using MediaInfo (release may have misrepresented its language)
//
// One download can contain multiple torrents (parts): a set of individual episodes. A multiple-season pack is one torrent
// but replaces multiple items (itemKeys); import only the seasons being replaced (seasons).
const L = require('./lang');
const S = require('./seasons');
const { newId } = require('./store');
const { fetchReleases, searchItem, itemLabel, seasonLabel, combineCurrent, reopenProposal } = require('./search');
const { refreshItem, minCodec } = require('./library');
const { badDonorOf, badDonorCode } = require('./merge');
const LC = require('./langcheck');
const { t } = require('./i18n');
const W = require('./watch');

const FRESH_MS = 20 * 60e3;            // revalidate search results older than this before downloading
const UPGRADE_REJECTION = /upgrade|cutoff|existing (movie |episode )?file|custom format/i;
// Filename cannot be parsed (e.g. typo in year): Radarr knows the movie by downloadId, only quality is missing.
const PARSE_REJECTION = /unable to parse/i;
// Multi-season pack: Sonarr expects only the season in the folder name.
const PACK_REJECTION = /was unexpected considering/i;
const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|ts|m2ts|wmv|mov|mpe?g)$/i;
const GONE = new Set(['failed', 'dismissed']);
// Radarr/Sonarr queue states in which a torrent may legitimately be stopped: queued in qBittorrent, manually paused, or client unresponsive.
const WAITING = /^(queued|paused|delay|downloadClientUnavailable)$/i;

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const reasons = (x) => (x.rejections || []).map((r) => (typeof r === 'string' ? r : r?.reason || '')).filter(Boolean);
const newPart = (x) => ({ guid: x.guid, indexerId: x.indexerId, infoHash: x.infoHash || null, title: x.title, size: x.size || 0, state: 'grabbed', progress: 0 });
const uniqJoin = (list) => [...new Set(list)].join(' | ');

class Downloads {
  constructor(ctx) {
    this.ctx = ctx;
    this.running = false;
  }

  client(app) { return app === 'radarr' ? this.ctx.radarr : this.ctx.sonarr; }

  active() { return Object.values(this.ctx.store.s.downloads).filter((d) => d.active); }

  // Records predating episode sets contain a single torrent directly.
  partsOf(d) {
    if (!d.parts) {
      d.parts = [{
        guid: d.guid, indexerId: d.indexerId, title: d.title, size: d.size || 0, state: d.state, progress: d.progress || 0,
        downloadId: d.downloadId, queueId: d.queueId, seenInQueue: d.seenInQueue, lastSeenInQueue: d.lastSeenInQueue,
        lastProgressAt: d.lastProgressAt, lastSizeLeft: d.lastSizeLeft, completedAt: d.completedAt, forceImportAt: d.forceImportAt,
      }];
    }
    return d.parts;
  }

  // Proposal release is old: search again, verify seeds and refresh the Radarr/Sonarr release cache.
  async refreshCandidate(p, idx, cand, item, label) {
    const { store } = this.ctx;
    const st = store.settings;
    store.log('info', t('download.verifyingAlive', { label, title: cand.title }));
    store.countSearch();
    const searched = cand.searchSeason != null ? store.s.items[`sonarr:${item.arrId}:${cand.searchSeason}`] || item : item;
    // fresh search: verify seed count now and refresh the Radarr/Sonarr release cache
    const releases = await fetchReleases(this.ctx, searched, { fresh: true });
    const find = (x) => releases.find((r) => r.guid === x.guid) || releases.find((r) => r.indexerId === x.indexerId && r.title === x.title);
    const dead = (r) => r.protocol !== 'usenet' && (Number(r.seeders) || 0) < st.minSeeders;
    const gone = (title) => {
      this.ctx.searcher.enqueue(searched.key, { reason: t('download.reason.releaseGone') });
      return new Error(title ? t('download.goneTitled', { title }) : t('download.gone'));
    };

    if (cand.set) {
      const parts = [];
      for (const part of cand.parts) {
        const r = find(part);
        if (!r) throw gone(part.title);
        if (dead(r)) {
          this.ctx.searcher.enqueue(searched.key, { reason: t('download.reason.setEpisodeDied') });
          throw new Error(t('download.partDied', { title: part.title, seeders: r.seeders || 0 }));
        }
        parts.push({ ...part, guid: r.guid, seeders: r.protocol === 'usenet' ? null : Number(r.seeders) || 0 });
      }
      const seeds = parts.map((x) => x.seeders).filter((x) => x != null);
      cand = { ...cand, parts, seeders: seeds.length ? Math.min(...seeds) : null };
    } else {
      const r = find(cand);
      if (!r) throw gone();
      cand = { ...cand, guid: r.guid, seeders: r.seeders, leechers: r.leechers, arr: { quality: r.quality, languages: r.languages || [] } };
      if (dead(r)) {
        p.candidates[idx] = cand;
        store.save();
        throw new Error(t('download.torrentDied', { seeders: r.seeders || 0 }));
      }
    }
    cand.searchedAt = Date.now();
    p.candidates[idx] = cand;
    p.searchedAt = Date.now();
    store.save();
    return cand;
  }

  async grab(proposalId, idx, { auto = false, retryOf = null } = {}) {
    const { store, notify } = this.ctx;
    const p = store.s.proposals[proposalId];
    if (!p) throw new Error(t('err.proposalNotFound'));
    if (p.status !== 'pending') throw new Error(t('err.proposalDone', { status: p.status }));
    const item = store.s.items[p.itemKey];
    if (!item) throw new Error(t('err.itemGone'));
    let cand = p.candidates?.[idx];
    if (!cand) throw new Error(t('err.candidateNotFound'));
    const keys = cand.itemKeys || [item.key];
    const targets = keys.map((k) => store.s.items[k]);
    if (targets.some((t) => !t)) throw new Error(t('err.seasonGone'));
    const busy = this.ctx.busyKeys({ except: proposalId });
    if (keys.some((k) => busy.has(k))) throw new Error(keys.length > 1 ? t('err.seasonsBusy') : t('err.itemBusy'));
    const label = keys.length > 1 ? seasonLabel(item.title, targets.map((t) => t.season)) : itemLabel(item);
    const multiSeason = cand.seasons?.length > 1;

    if (Date.now() - (cand.searchedAt || p.searchedAt || 0) > FRESH_MS) cand = await this.refreshCandidate(p, idx, cand, item, label);

    if ((auto || retryOf) && targets.some((target) => !W.preservesSecondary(store, target, cand))) {
      throw new Error('Automatic replacement may discard existing secondary audio; review the proposal.');
    }
    const client = this.client(item.app);
    let parts;
    if (cand.set) {
      // Episode set: submit each episode separately; just log failed submissions.
      parts = [];
      const errors = [];
      for (const part of cand.parts) {
        try {
          await client.grab(part.guid, part.indexerId);
          parts.push(newPart(part));
        } catch (e) {
          errors.push(t('download.partError', { title: part.title, error: e.message }));
        }
      }
      if (!parts.length) throw new Error(t('download.setGrabNone', { error: errors[0] }));
      if (errors.length) store.log('warn', t('download.setGrabPartial', { label, count: errors.length, total: cand.parts.length, errors: errors.join('; ') }));
    } else if (multiSeason) {
      // Sonarr rejects multiple-season packs: download with manually specified episodes of the seasons being replaced.
      const episodes = await client.get('/episode', { seriesId: item.arrId });
      const episodeIds = episodes.filter((e) => cand.targetSeasons.includes(e.seasonNumber)).map((e) => e.id);
      if (!episodeIds.length) throw new Error(t('download.noEpisodes'));
      if (!cand.arr?.quality) throw new Error(t('download.noQuality'));
      await client.grabOverride({
        guid: cand.guid, indexerId: cand.indexerId, seriesId: item.arrId, episodeIds,
        quality: cand.arr.quality, languages: cand.arr.languages || [],
      });
      parts = [newPart(cand)];
    } else {
      await client.grab(cand.guid, cand.indexerId);
      parts = [newPart(cand)];
    }

    const prev = combineCurrent(targets);
    const d = {
      id: newId(),
      itemKey: item.key, itemKeys: keys, groupKey: p.groupKey || null, seasons: multiSeason ? cand.targetSeasons : null,
      proposalId, label, app: item.app, arrId: item.arrId, season: item.season,
      title: cand.title, guid: cand.guid, indexerId: cand.indexerId, candidate: cand,
      prev: { tier: prev.tier, audio: prev.audio, quality: prev.quality, vcodec: prev.vcodec, vcodecName: prev.vcodecName },
      prevFileIds: item.current.fileIds,
      prevFileIdsByKey: Object.fromEntries(targets.map((t) => [t.key, t.current.fileIds])),
      parts,
      grabbedAt: Date.now(),
      state: 'grabbed', active: true, auto,
      first: Boolean(p.first), // first download of a new item (firstgrab.js), no file is being replaced
      attempt: retryOf ? (retryOf.attempt || 1) + 1 : 1,
      retryOf: retryOf?.id || null,
      progress: 0,
    };
    store.s.downloads[d.id] = d;
    p.status = 'grabbed';
    p.grabbedIdx = idx;
    p.downloadId = d.id;
    p.updatedAt = new Date().toISOString();
    // Multiple-season pack supersedes individual proposals for the affected seasons as well.
    if (keys.length > 1) {
      for (const x of Object.values(store.s.proposals)) {
        if (x === p || x.status !== 'pending' || x.groupKey || !keys.includes(x.itemKey)) continue;
        x.status = 'expired';
        x.updatedAt = p.updatedAt;
        x.note = t('download.note.packDownloading', { seasons: S.formatSeasons(cand.targetSeasons) });
      }
    }
    const how = cand.set ? t('download.how.set', { count: parts.length })
      : multiSeason ? t('download.how.multi', { seasons: S.formatSeasons(cand.seasons), targets: S.formatSeasons(cand.targetSeasons) }) : '';
    store.log('info', t('download.grabbing', {
      label, title: cand.title, indexer: cand.indexer, seeders: cand.seeders ?? '?', how,
      auto: d.first ? t('download.tag.first') : auto ? t('download.tag.auto') : '', retry: retryOf ? t('download.tag.retry', { attempt: d.attempt }) : '',
    }));
    store.save();
    // Identify our own torrent by hash (from Radarr/Sonarr history) to avoid confusing it with one that Radarr/Sonarr
    // downloaded itself; otherwise we might adopt (and delete after import) another torrent of the same movie.
    await this.ctx.firstGrab?.identify(d).catch(() => {});
    if (auto || retryOf) notify.download(d, 'grabbed').catch(() => {});
    return d;
  }

  async cancel(id) {
    const { store } = this.ctx;
    const d = store.s.downloads[id];
    if (!d || !d.active) throw new Error(t('err.downloadNotRunning'));
    // Find a torrent not yet matched to the queue; otherwise Radarr/Sonarr would continue downloading and importing it.
    const parts = this.partsOf(d);
    if (parts.some((p) => !p.queueId && !GONE.has(p.state))) {
      const records = await this.client(d.app).queue();
      for (const p of parts) if (!p.queueId) p.queueId = this.findInQueue(d, p, records)?.id;
    }
    const missing = [];
    for (const part of parts) {
      if (GONE.has(part.state)) continue;
      if (!part.queueId) { missing.push(part.title); continue; }
      try { await this.client(d.app).removeFromQueue(part.queueId, { blocklist: false }); } catch (e) { missing.push(part.title); store.log('warn', t('download.removeFailed', { label: d.label, error: e.message })); }
    }
    d.active = false;
    d.state = 'cancelled';
    d.finishedAt = Date.now();
    if (missing.length) d.message = t(d.app === 'radarr' ? 'download.notInQueue.radarr' : 'download.notInQueue.sonarr', { titles: missing.join(', ') });
    if (d.first) await this.ctx.firstGrab.giveUp(d, t('download.giveUp.cancelled'), { search: false });
    else reopenProposal(this.ctx, d, { note: t('download.note.cancelled') });
    store.log('info', missing.length ? t('download.cancelledMissing', { label: d.label, message: d.message }) : t('download.cancelled', { label: d.label }));
    store.save();
  }

  async tick() {
    if (this.running) return;
    const list = this.active();
    if (!list.length) return;
    this.running = true;
    const queues = {};
    try {
      for (const d of list) {
        try {
          queues[d.app] ??= await this.client(d.app).queue();
          // First download: cancel anything Radarr/Sonarr downloaded itself in the meantime (and remove it from the queue to prevent a match).
          if (d.first) queues[d.app] = await this.ctx.firstGrab.cancelForeign(d, queues[d.app]);
          if (d.active) await this.check(d, queues[d.app]); // cancelled in the meantime: do not touch

        } catch (e) {
          this.ctx.store.log('warn', t('download.checkFailed', { label: d.label, error: e.message }));
        }
      }
    } finally {
      this.running = false;
      this.ctx.store.save();
    }
  }

  // Radarr/Sonarr queue contains the torrent title (often a filename), not release title; match using
  // info hash (= downloadId for qBittorrent), then title, finally movie/series if unambiguous.
  findInQueue(d, part, records) {
    const hashOf = (x) => String(x || '').toUpperCase();
    const hash = hashOf(part.downloadId || part.infoHash || (String(part.guid).match(/\b[0-9a-f]{40}\b/i) || [])[0]);
    if (hash) {
      const q = records.find((r) => hashOf(r.downloadId) === hash);
      if (q) return q;
    }
    const same = records.filter((r) => (d.app === 'radarr' ? r.movieId === d.arrId : r.seriesId === d.arrId));
    const byTitle = same.find((r) => norm(r.title) === norm(part.title));
    if (byTitle) return byTitle;
    if (d.parts?.length > 1) return null; // for an episode set, do not guess if no match was found
    // We know the hash (from search or history) but it is not in the queue: it is another torrent, so do not guess.
    if (hash) return null;
    const claimed = new Set(this.active().filter((x) => x.id !== d.id).flatMap((x) => this.partsOf(x).map((y) => hashOf(y.downloadId))).filter(Boolean));
    const free = [...new Map(same.filter((r) => !claimed.has(hashOf(r.downloadId))).map((r) => [r.downloadId, r])).values()];
    // A guess (only queue entry for the movie) may be Radarr's own download; mark it so we do not adopt its hash.
    return free.length === 1 ? { ...free[0], guessed: true } : null;
  }

  // Items whose files changed since download: { [itemKey]: new state }
  async changedTargets(d) {
    const { store } = this.ctx;
    const prevBy = d.prevFileIdsByKey || { [d.itemKey]: d.prevFileIds };
    const out = {};
    for (const k of d.itemKeys || [d.itemKey]) {
      const it = store.s.items[k];
      const cur = it ? await refreshItem(this.ctx, it) : null;
      if (cur && JSON.stringify(cur.fileIds) !== JSON.stringify(prevBy[k])) out[k] = cur;
    }
    return out;
  }

  async check(d, records) {
    const { store, notify } = this.ctx;
    const st = store.settings;
    const now = Date.now();
    const parts = this.partsOf(d);
    let inQueue = 0;
    // Hash of our own torrent is not known yet (history is recorded with delay): try again.
    if (parts.some((x) => !GONE.has(x.state) && !x.downloadId && !x.infoHash)) await this.ctx.firstGrab?.identify(d).catch(() => {});
    if (!d.active) return;

    for (const part of parts) {
      if (GONE.has(part.state)) continue;
      const q = this.findInQueue(d, part, records);
      if (!q) {
        if (!part.seenInQueue && now - d.grabbedAt > 15 * 60e3) {
          // A fast download and import may both have occurred between ticks; the summary below handles this.
          if (parts.length === 1 && Object.keys(await this.changedTargets(d)).length) continue;
          // Radarr/Sonarr queue is also empty during qBittorrent outages; that is not the torrent's fault.
          // Torrent is in qBittorrent, just not matched in the Radarr/Sonarr queue: allow time (as for a "lost" torrent).
          const client = await this.clientState(d, [part]);
          if (client?.down || (client?.present && now - d.grabbedAt < 6 * 3600e3)) { d.message = client.message; continue; }
          if (await this.fail(d, t('download.neverAppeared'), part)) return;
        }
        continue;
      }
      inQueue++;
      part.seenInQueue = true;
      part.lastSeenInQueue = now;
      part.queueId = q.id;
      if (q.outputPath) part.outputPath = q.outputPath; // download location for importing remaining seasons
      if (q.guessed) {
        part.guessed = true; // matched only by guess: do not adopt its hash (cleanup might delete someone else's torrent)
        part.queueDownloadId = q.downloadId || null; // only for forced import of this queue entry
      } else part.downloadId = q.downloadId || part.downloadId;
      const size = Number(q.size) || 0;
      const left = Number(q.sizeleft) || 0;
      // Size 0 = magnet metadata has not arrived: nothing is downloading, but it is not downloaded either.
      const noMeta = size <= 0;
      // Metadata arrived (or content changed): reset progress baseline to now.
      if (!noMeta && part.size !== size) {
        part.lastSizeLeft = left;
        part.lastProgressAt = now;
      }
      part.size = size;
      part.progress = size ? Math.max(0, Math.min(1, 1 - left / size)) : 0;
      // Move baseline only when progress occurs; otherwise a slow torrent (a few kB/s) would look dead.
      if (!noMeta && (part.lastSizeLeft == null || left < part.lastSizeLeft - 5e6)) {
        part.lastProgressAt = now;
        part.lastSizeLeft = left;
      }
      // Queued in the client, manually stopped, or client unavailable: do not count as "no progress".
      if (WAITING.test(q.status || '')) part.lastProgressAt = now;
      part.message = (q.statusMessages || []).flatMap((m) => m.messages || [m.title]).filter(Boolean).join(' · ') || q.errorMessage || '';
      part.timeleft = q.timeleft || null;

      if (q.status === 'failed' || /failed/i.test(q.trackedDownloadState || '')) {
        if (await this.fail(d, t('download.failedMsg', { message: part.message || q.status }), part)) return;
        inQueue--;
        continue;
      }
      if (left > 0 || noMeta) {
        part.state = 'downloading';
        if (now - (part.lastProgressAt || d.grabbedAt) > st.stallHours * 3600e3) {
          if (await this.fail(d, t('download.noProgress', { hours: st.stallHours }), part)) return;
          inQueue--;
        }
        continue;
      }
      // Downloaded, awaiting import.
      part.state = 'importing';
      part.completedAt ??= now;
      const blocked = /importBlocked|importPending|importFailed/i.test(q.trackedDownloadState || '') && q.trackedDownloadStatus !== 'ok';
      if (!blocked || now - part.completedAt <= 2 * 60e3) continue;
      // Without forced import, count from completion; otherwise a blocked import could remain indefinitely.
      const blockedSince = part.forceImportAt || (!st.forceImport && part.completedAt);
      if (!blockedSince && !(part.forceImportRetryAt > now)) {
        await this.forceImport(d, part);
      } else if (part.forceImportAt && now - part.forceImportAt > 5 * 60e3 && parts.length === 1 && Object.keys(await this.changedTargets(d)).length && !(await this.importRunning(d, part))) {
        // Forced import completed, only the remainder stays queued (e.g. seasons of a pack that we are not replacing).
        await this.dismiss(d, part, t('download.importedRest'));
      } else if (now - (blockedSince || part.completedAt) > 15 * 60e3) { // i když se vynucený import jen nedaří spustit
        part.state = 'blocked';
        if (!d.blockedNotified) {
          d.blockedNotified = true;
          d.message = part.message;
          store.log('warn', t('download.stillBlocked', { label: d.label, message: part.message }));
          notify.download(d, 'blocked').catch(() => {});
        }
        // Retry occasionally: file may have been renamed or import rules changed.
        if (st.forceImport && part.forceImportAt && now - part.forceImportAt > 6 * 3600e3) await this.forceImport(d, part);
      }
      if (part.state === 'dismissed') inQueue--;
    }

    if (!d.active) return; // failed or cancelled during check
    // Summary across all torrents
    const alive = parts.filter((x) => x.state !== 'failed');
    d.progress = alive.length ? alive.reduce((a, x) => a + (x.state === 'dismissed' ? 1 : x.progress || 0), 0) / alive.length : 0;
    d.size = alive.reduce((a, x) => a + (x.size || 0), 0);
    const states = alive.map((x) => x.state);
    d.state = ['downloading', 'blocked', 'importing', 'grabbed'].find((s) => states.includes(s)) || d.state;
    if (parts.length === 1) {
      Object.assign(d, { queueId: parts[0].queueId, downloadId: parts[0].downloadId, timeleft: parts[0].timeleft });
      if (d.state !== 'blocked' || !d.message) d.message = parts[0].message || '';
    } else {
      const failed = parts.length - alive.length;
      const finished = alive.filter((x) => x.state === 'dismissed' || (x.seenInQueue && x.lastSeenInQueue < now) || x.state === 'importing').length;
      d.message = t('download.partsProgress', { done: finished, total: parts.length, failed: failed ? t('download.partsFailed', { count: failed }) : '' });
      d.timeleft = alive.filter((x) => x.state === 'downloading').map((x) => x.timeleft).filter(Boolean).sort().pop() || null;
    }
    if (inQueue > 0) return;

    // Nothing in the queue: either imported or lost.
    const changed = await this.changedTargets(d);
    if (!d.active) return;
    const keys = Object.keys(changed);
    if (keys.length) {
      // MediaInfo takes a while to calculate after import.
      d.importSeenAt ??= now;
      // Multi-season pack: manually import seasons Sonarr left behind.
      const pending = (d.itemKeys || []).filter((k) => !changed[k] && store.s.items[k]);
      if (d.seasons?.length > 1 && pending.length && await this.importRest(d, parts[0], pending)) {
        d.state = 'importing';
        return;
      }
      if (keys.some((k) => !changed[k].mediaInfoKnown) && now - d.importSeenAt < 15 * 60e3) return;
      for (const k of keys) {
        const { mediaInfoKnown, ...current } = changed[k];
        store.s.items[k].current = current;
        store.s.items[k].lastSearchedAt = new Date().toISOString();
        delete store.s.items[k].missing;
      }
      const results = keys.map((k) => changed[k]);
      d.active = false;
      d.state = 'done';
      d.finishedAt = now;
      d.progress = 1;
      d.result = {
        tier: Math.min(...results.map((c) => c.tier)), audio: uniqJoin(results.map((c) => c.audio)), quality: uniqJoin(results.map((c) => c.quality)),
        vcodec: minCodec(results), vcodecName: uniqJoin(results.map((c) => c.vcodecName || '?')),
      };
      d.message = parts.some((x) => x.forceImportAt) ? t('download.forcedImported', { app: d.app === 'radarr' ? 'Radarr' : 'Sonarr' }) : '';
      const warnings = [];
      // Dubbing version (cutmatch): release itself promises only the video's language; a subsequent merge adds the second language.
      const promised = d.candidate.baseTier ?? d.candidate.tier;
      // Before blaming the release, the new file may just have mislabeled tracks: verify by listening.
      if (d.result.tier < promised && keys.some((k) => LC.needsCheck(this.ctx, store.s.items[k]))) {
        for (const k of keys) {
          try { await LC.verify(this.ctx, store.s.items[k], { reason: t('download.reason.afterDownload') }); } catch (e) { store.log('warn', t('download.langCheckFailed', { label: d.label, error: e.message })); }
        }
        const now2 = keys.map((k) => store.s.items[k].current);
        d.result = { ...d.result, tier: Math.min(...now2.map((c) => c.tier)), audio: uniqJoin(now2.map((c) => c.audio)) };
      }
      // Matched only by guess: Radarr/Sonarr may have imported a file of its own, so do not block the release for that.
      const guessed = parts.some((x) => x.guessed && !x.downloadId);
      if (d.result.tier < promised) {
        warnings.push(t('download.warn.lied', { promised: L.tierLabel(promised), got: L.tierLabel(d.result.tier), audio: d.result.audio }) + (guessed ? t('download.warn.liedGuessed') : ''));
        if (!guessed) store.s.ignoredGuids[d.guid] = now;
      }
      // Video format upgrade: release lied about its codec (x265 in title, H.264 file).
      if (d.candidate.kind === 'codec' && d.result.vcodec != null && d.candidate.vcodec != null && d.result.vcodec < d.candidate.vcodec) {
        warnings.push(t('download.warn.codecLied', { promised: d.candidate.vcodecName, got: d.result.vcodecName }));
        store.s.ignoredGuids[d.guid] = now;
      }
      const unchanged = (d.itemKeys || []).filter((k) => !changed[k] && store.s.items[k]);
      if (unchanged.length) warnings.push(t('download.warn.unchanged', { seasons: S.formatSeasons(unchanged.map((k) => store.s.items[k].season)), count: unchanged.length }));
      const failed = parts.filter((x) => x.state === 'failed').length;
      if (failed) warnings.push(t('download.warn.partsFailed', { count: failed, total: parts.length }));
      if (warnings.length) {
        d.warning = warnings.join(' · ');
        store.log('warn', `${d.label}: ${d.warning}`);
      } else if (d.first) {
        store.log('info', t('download.doneFirst', { label: d.label, tier: L.tierLabel(d.result.tier), audio: d.result.audio, quality: d.result.quality }));
      } else {
        const codec = d.candidate.kind === 'codec' ? `, ${d.prev.vcodecName || '?'} → ${d.result.vcodecName}` : '';
        store.log('info', t('download.done', { label: d.label, from: L.tierLabel(d.prev.tier), to: L.tierLabel(d.result.tier), audio: d.result.audio, quality: d.result.quality + codec }));
      }
      if (d.first) {
        const firstItems = keys.map((k) => store.s.items[k]);
        for (const it of W.watchFirst(store, firstItems)) {
          store.log('info', t(it.watch?.auto || store.s.watchSeries?.[it.arrId]?.auto ? 'download.firstWatchAuto' : 'download.firstWatch', { what: it.app === 'sonarr' ? it.title : itemLabel(it) }));
        }
        // Search immediately for any missing wanted language.
        this.ctx.firstGrab.followUp(firstItems);
        // Search for uncovered seasons separately before handing them back to Sonarr.
        await this.ctx.firstGrab.giveUp(d, t('download.giveUp.notInPack'), { keepProposal: true, requeue: true });
      }
      if (d.candidate.kind === 'cutmatch') await this.chainMerge(d);
      notify.download(d, 'done').catch(() => {});
      return;
    }
    const lastSeen = Math.max(0, ...parts.map((x) => x.lastSeenInQueue || 0));
    if (lastSeen && now - lastSeen > 30 * 60e3) {
      // Before giving up on a download, ask qBittorrent directly. If it is unresponsive, Radarr/Sonarr cannot see it
      // in the queue even though the torrent is still there; wait. If present in qBittorrent, give Radarr/Sonarr time.
      const client = await this.clientState(d, parts);
      if (client?.down || (client?.present && now - lastSeen < 6 * 3600e3)) {
        d.message = client.message;
        return;
      }
      d.active = false;
      d.state = 'lost';
      d.finishedAt = now;
      d.message = t('download.lost');
      if (d.first) await this.ctx.firstGrab.giveUp(d, t('download.giveUp.lost'));
      else reopenProposal(this.ctx, d, { note: t('download.note.lost') });
      store.log('warn', `${d.label}: ${d.message}`);
      notify.download(d, 'lost').catch(() => {});
    }
  }

  // Dubbing version (search.js cutMatchCandidates): new file has been imported, so immediately add audio
  // from the approved proposal's donor. If that donor disappeared, use another donor of the same version.
  async chainMerge(d) {
    const { store } = this.ctx;
    const item = store.s.items[d.itemKey];
    const donor = d.candidate.donor;
    if (!item || !donor) return;
    const need = L.label(donor.mergeLang);
    try {
      if (item.current.truncated) throw new Error(t('download.chain.truncated'));
      if (item.current.tier >= 3) {
        store.log('info', t('download.chain.hasAudio', { label: d.label, lang: need }));
        return;
      }
      // Donor failed merging with old file because of duration (different cut), which does not apply to new file.
      const bad = badDonorOf(store, item.key, donor);
      if (bad && badDonorCode(bad) === 'length') delete store.s.badDonors[bad.id];
      const res = await searchItem(this.ctx, item, { reason: t('download.chain.reason'), silent: true });
      const cands = res.proposal?.candidates || [];
      let idx = cands.findIndex((c) => c.kind === 'merge' && !c.set && (c.guid === donor.guid || c.title === donor.title));
      if (idx < 0) idx = cands.findIndex((c) => c.kind === 'merge' && !c.set && c.mergeLang === donor.mergeLang && !c.otherCut);
      if (idx < 0) throw new Error(t('download.chain.noDonor'));
      const title = cands[idx].title;
      const j = await this.ctx.grab(res.proposal.id, idx, { auto: true });
      d.chainedMergeId = j.id;
      store.log('info', t('download.chain.started', { label: d.label, lang: need, title }));
    } catch (e) {
      d.warning = [d.warning, t('download.chain.failedShort', { lang: need, error: e.message })].filter(Boolean).join(' · ');
      store.log('warn', t('download.chain.failed', { label: d.label, lang: need, error: e.message }));
    }
    store.save();
  }

  // A failed first pack download has a replacement for only some seasons: requeue the rest.
  // FirstGrab searches for another release instead of waiting for a stopped download.
  async returnUncovered(d, replacement, reason) {
    const covered = new Set(replacement.itemKeys || [replacement.itemKey]);
    const rest = (d.itemKeys || [d.itemKey]).filter((k) => !covered.has(k));
    if (rest.length) await this.ctx.firstGrab.giveUp({ ...d, proposalId: null, itemKeys: rest }, t('download.giveUp.notInReplacement', { reason }), { requeue: true });
    return rest;
  }

  // Download folder from the ARR queue, falling back to the qBittorrent content path.
  async contentPath(part) {
    if (part.outputPath) return part.outputPath;
    const hash = String(part.downloadId || part.infoHash || '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hash) || !this.ctx.qbit?.enabled) return null;
    try {
      const [tor] = await this.ctx.qbit.byHashes([hash]);
      return tor?.content_path || null;
    } catch {
      return null;
    }
  }

  // Convert one manual import file into a ManualImport command entry.
  importFile(d, f, downloadId) {
    // Use release metadata for quality or languages that ARR could not parse.
    const quality = f.quality?.quality ? f.quality : d.candidate?.arr?.quality;
    const languages = f.languages?.length ? f.languages : d.candidate?.arr?.languages || [];
    const base = { path: f.path, quality, languages, releaseGroup: f.releaseGroup, downloadId, indexerFlags: f.indexerFlags || 0 };
    return d.app === 'radarr'
      ? { ...base, movieId: d.arrId }
      : { ...base, seriesId: d.arrId, episodeIds: f.episodes.map((e) => e.id), releaseType: f.releaseType };
  }

  // The pack left the queue after Sonarr imported only one season.
  // Import remaining seasons from the download folder once.
  // Return true until import ends; do not close the download or remove its torrent yet.
  async importRest(d, part, pendingKeys) {
    const { store } = this.ctx;
    const now = Date.now();
    if (await this.importRunning(d, part)) return true;
    // Give untrackable commands time to finish if Sonarr returned no ID.
    if (part.restImportAt) return part.restImportCmd == null && part.restImportFiles > 0 && now - part.restImportAt < 10 * 60e3;
    part.restImportAt = now;
    part.restImportFiles = 0;
    const seasons = pendingKeys.map((k) => store.s.items[k].season);
    try {
      const folder = await this.contentPath(part);
      if (!folder) throw new Error(t('download.rest.noFolder'));
      const client = this.client(d.app);
      const list = await client.manualImportFolder(folder, d.arrId);
      const usable = (list || []).filter((f) => f.series?.id === d.arrId && f.episodes?.length
        && f.episodes.every((e) => seasons.includes(e.seasonNumber))
        && reasons(f).every((r) => UPGRADE_REJECTION.test(r) || PACK_REJECTION.test(r)));
      if (!usable.length) throw new Error([...new Set((list || []).flatMap(reasons))].slice(0, 3).join('; ') || t('download.noFiles'));
      const cmd = await client.command({ name: 'ManualImport', importMode: 'auto', files: usable.map((f) => this.importFile(d, f, part.downloadId || part.queueDownloadId)) });
      part.restImportCmd = cmd?.id ?? null;
      part.forceImportCmd = part.restImportCmd;
      part.restImportFiles = usable.length;
      store.log('info', t('download.rest.importing', { label: d.label, count: usable.length, seasons: S.formatSeasons(seasons) }));
      return true;
    } catch (e) {
      store.log('warn', t('download.rest.failed', { label: d.label, seasons: S.formatSeasons(seasons), error: e.message }));
      return false;
    }
  }

  // Download torrent state directly from qBittorrent: null means unavailable;
  // { down } means unresponsive; { present } means at least one torrent still exists.
  async clientState(d, parts) {
    const q = this.ctx.qbit;
    if (!q?.enabled || d.candidate?.protocol === 'usenet') return null;
    const hashes = parts.filter((x) => !GONE.has(x.state)).map((x) => String(x.downloadId || x.infoHash || '').toLowerCase())
      .filter((h) => /^[0-9a-f]{40}$/.test(h));
    try {
      if (!hashes.length) {
        await q.version();
        return { present: false, message: '' };
      }
      const list = await q.byHashes(hashes);
      const present = (list || []).length > 0;
      return { present, message: present ? t('download.client.present', { app: d.app === 'radarr' ? 'Radarr' : 'Sonarr' }) : '' };
    } catch (e) {
      return { down: true, message: t('download.client.down', { error: e.message }) };
    }
  }

  // Forced import still running (first episode in library, others still copying). Do not release torrent until
  // it finishes: after completion cleanup would delete it along with files not yet imported.
  async importRunning(d, part) {
    if (part.forceImportCmd == null) return false;
    try {
      const cmd = await this.client(d.app).get(`/command/${part.forceImportCmd}`);
      return ['queued', 'started'].includes(cmd?.status);
    } catch (e) {
      // 404 = příkaz už Radarr/Sonarr zapomněl (restart) – doběhl. Jiná chyba (timeout při kopírování) nic neříká:
      // brát jako běžící, jinak by úklid smazal torrent i se soubory, které se ještě importují.
      return e.status !== 404;
    }
  }

  // Stop monitoring in Radarr/Sonarr queue, but retain torrent in the client.
  async dismiss(d, part, why) {
    const { store } = this.ctx;
    try {
      await this.client(d.app).removeFromQueue(part.queueId, { blocklist: false, removeFromClient: false });
    } catch (e) {
      store.log('warn', t('download.removeFailed', { label: d.label, error: e.message }));
      return;
    }
    part.state = 'dismissed';
    store.log('info', `${d.label}: ${why}`);
  }

  async forceImport(d, part) {
    const { store, notify } = this.ctx;
    part.forceImportAt = Date.now();
    const client = this.client(d.app);
    const downloadId = part.downloadId || part.queueDownloadId;
    // Chyba Radarru/Sonarru (timeout, restart) není pokus o import: zkusit za chvíli znovu, ne až za 6 h
    const retryLater = (e) => { delete part.forceImportAt; part.forceImportRetryAt = Date.now() + 10 * 60e3; throw e; };
    const list = await client.manualImportList(downloadId).catch(retryLater);
    const unparsed = (f) => d.app === 'radarr' && reasons(f).some((r) => PARSE_REJECTION.test(r));
    const pack = d.seasons?.length > 1;
    let usable = list.filter((f) => {
      const rs = reasons(f);
      if (rs.length && !rs.every((r) => UPGRADE_REJECTION.test(r) || (unparsed(f) && PARSE_REJECTION.test(r)) || (pack && PACK_REJECTION.test(r)))) return false;
      if (d.app === 'radarr') return f.movie?.id === d.arrId && (!unparsed(f) || VIDEO_EXT.test(f.path));
      if (f.series?.id !== d.arrId || !f.episodes?.length) return false;
      // from a multi-season pack, only the seasons we are replacing
      return !d.seasons || f.episodes.every((e) => d.seasons.includes(e.seasonNumber));
    });
    // If filename cannot be parsed, sample cannot be recognized either: only the largest file is the movie.
    if (usable.some(unparsed)) usable = [usable.reduce((a, f) => ((f.size || 0) > (a.size || 0) ? f : a))];
    if (!usable.length) {
      if (Object.keys(await this.changedTargets(d)).length) {
        if (await this.importRunning(d, part)) return;
        await this.dismiss(d, part, t('download.importedWhatCould'));
        return;
      }
      const why = [...new Set(list.flatMap(reasons))].join('; ') || t('download.noFiles');
      part.state = 'blocked';
      d.state = 'blocked';
      d.message = t('download.cannotForce', { why });
      store.log('warn', `${d.label}: ${d.message}`);
      if (!d.blockedNotified) {
        d.blockedNotified = true;
        notify.download(d, 'blocked').catch(() => {});
      }
      return;
    }
    const files = usable.map((f) => this.importFile(d, f, downloadId));
    const cmd = await client.command({ name: 'ManualImport', importMode: 'auto', files }).catch(retryLater);
    part.forceImportCmd = cmd?.id ?? null;
    store.log('info', t('download.forcing', {
      label: d.label, app: d.app, count: files.length,
      seasons: d.seasons ? t('download.forcingSeasons', { seasons: S.formatSeasons(d.seasons), count: d.seasons.length }) : '',
    }));
  }

  // Torrent failure. For an episode set, block only that torrent and leave the rest running (returns false);
  // otherwise finish the entire download (returns true) and optionally download the next candidate.
  async fail(d, reason, part) {
    const { store, notify } = this.ctx;
    if (!d.active) return true; // cancelled in the meantime: do not block the release or download a replacement
    const st = store.settings;
    const parts = this.partsOf(d);
    part ??= parts[0];
    if (part.queueId) {
      try { await this.client(d.app).removeFromQueue(part.queueId, { blocklist: true }); } catch (e) { store.log('warn', t('download.removeFailed', { label: d.label, error: e.message })); }
    }
    store.s.ignoredGuids[part.guid] = Date.now();
    part.state = 'failed';
    part.message = reason;
    if (parts.some((x) => x.state !== 'failed')) {
      store.log('warn', t('download.partBlocked', { label: d.label, title: part.title, reason }));
      return false;
    }

    store.s.ignoredGuids[d.guid] = Date.now();
    d.active = false;
    d.state = 'failed';
    d.finishedAt = Date.now();
    d.message = reason;
    store.log('warn', t('download.blocked', { label: d.label, reason }));

    const item = store.s.items[d.itemKey];
    // První stažení: položku bez souboru teď nedrží žádné stahování – načtení knihovny by ji během hledání náhrady smazalo
    const held = d.first ? d.itemKeys || [d.itemKey] : [];
    for (const k of held) this.ctx.firstGrab.holding?.add(k);
    try {
      if (item && st.retryOnStall && d.attempt < st.maxRetries) {
        try {
          const res = await searchItem(this.ctx, item, { reason: t('download.reason.replacement'), silent: true });
          const next = d.groupKey ? res.groupProposal : res.proposal;
          if (next && !retryNeedsApproval(next.candidates?.[0], d.candidate, store, item)) {
            const r = await this.ctx.grab(next.id, 0, { retryOf: d });
            d.replacedBy = r.id;
            // Původní návrh by jinak navždy visel jako „stahuje se“ (a nešel by odmítnout)
            const old = store.s.proposals[d.proposalId];
            if (old && old.id !== next.id && old.downloadId === d.id && old.status === 'grabbed') {
              Object.assign(old, { status: 'expired', note: `nahrazeno: ${reason}`, updatedAt: new Date().toISOString() });
            }
            if (d.first) await this.returnUncovered(d, r, reason);
            return true;
          }
          d.message += t('download.noAlternative');
        } catch (e) {
          d.message += t('download.replacementFailed', { error: e.message });
        }
      }
      if (d.first) await this.ctx.firstGrab.giveUp(d, t('download.giveUp.failed', { reason }));
      else reopenProposal(this.ctx, d, { dropGuid: d.guid, note: t('common.prevAttemptFailed', { reason }) });
    } finally {
      for (const k of held) this.ctx.firstGrab.holding?.delete(k);
    }
    notify.download(d, 'failed').catch(() => {});
    return true;
  }
}

// Co samo nestáhne ani automat (jiná verze filmu, zhoršení, alternativní stopa, sada epizod, horší rozlišení – watch.js autoAllowed), nestáhne
// ani náhradní pokus po selhání, leda to člověk schválil už u původního stahování. Návrh pak zůstane ke schválení.
function retryNeedsApproval(c, was, store, item) {
  if (c && store && item && !W.preservesSecondary(store, item, c)) return true;
  return Boolean(c) && ((c.kind === 'cutmatch' && was?.kind !== 'cutmatch') || ['otherEdition', 'otherCut', 'worsens', 'altAudio', 'set', 'lowerRes'].some((k) => c[k] && !was?.[k]));
}

module.exports = { Downloads, retryNeedsApproval };
