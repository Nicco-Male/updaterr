// Thin client for Radarr / Sonarr v3 API.
const LANGS = require('./languages');

const SEARCH_TIMEOUT_MS = Math.max(30, Number(process.env.SEARCH_TIMEOUT_SEC) || 300) * 1000;

class ArrClient {
  constructor(kind, url, apiKey) {
    this.kind = kind; // 'radarr' | 'sonarr'
    this.url = String(url || '').replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  get enabled() {
    return Boolean(this.url && this.apiKey);
  }

  async req(method, path, { query, body, timeoutMs = 60_000 } = {}) {
    const u = new URL(this.url + '/api/v3' + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) v.forEach((x) => u.searchParams.append(k, x));
      else u.searchParams.set(k, v);
    }
    const res = await fetch(u, {
      method,
      headers: { 'X-Api-Key': this.apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const msg = typeof data === 'object' && data ? (data.message || data.title || JSON.stringify(data)) : text;
      const err = new Error(`${this.kind} ${method} ${path} → HTTP ${res.status}: ${String(msg).slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  get(path, query, opts) { return this.req('GET', path, { query, ...opts }); }
  post(path, body, opts) { return this.req('POST', path, { body, ...opts }); }
  put(path, body, opts) { return this.req('PUT', path, { body, ...opts }); }
  del(path, query) { return this.req('DELETE', path, { query }); }

  status() { return this.get('/system/status', null, { timeoutMs: 10_000 }); }

  // Interactive search – checks all indexers (Prowlarr). Can take more than a minute.
  // With many indexers, series searches can take longer than the default 5 minutes – SEARCH_TIMEOUT_SEC extends the limit.
  searchReleases(params) { return this.get('/release', params, { timeoutMs: SEARCH_TIMEOUT_MS }); }

  // Download a release from the last search cache (cache lasts ~30 minutes).
  grab(guid, indexerId) { return this.post('/release', { guid, indexerId }, { timeoutMs: 120_000 }); }

  // Sonarr: download with explicitly specified series and episodes – bypasses "Multi-season releases are not supported".
  // (Sonarr 4: ReleaseController.DownloadRelease, ShouldOverride branch; quality and languages are mandatory.)
  grabOverride({ guid, indexerId, seriesId, episodeIds, quality, languages }) {
    return this.post('/release', { guid, indexerId, shouldOverride: true, seriesId, episodeIds, quality, languages }, { timeoutMs: 120_000 });
  }

  async queue() {
    const extra = this.kind === 'radarr' ? { includeMovie: false } : { includeSeries: false, includeEpisode: true };
    const records = [];
    // Sonarr má záznam na každou epizodu – pár desítek balíků se na jednu stránku nevejde. Nejvýš 20 stránek, ať chybná odpověď nezacyklí.
    for (let page = 1; page <= 20; page++) {
      const d = await this.get('/queue', { page, pageSize: 1000, includeUnknownMovieItems: false, ...extra });
      records.push(...(d?.records || []));
      if (!d?.records?.length || !(records.length < d.totalRecords)) break;
    }
    return records;
  }

  // removeFromClient=false: only stop monitoring it in the queue (torrent continues seeding)
  removeFromQueue(id, { blocklist = true, removeFromClient = true } = {}) {
    return this.del(`/queue/${id}`, { removeFromClient, blocklist, skipRedownload: true });
  }

  manualImportList(downloadId) {
    return this.get('/manualimport', { downloadId, filterExistingFiles: false }, { timeoutMs: 120_000 });
  }

  // Files in a completed download folder no longer tracked by ARR (multi-season pack after first import).
  manualImportFolder(folder, seriesId) {
    return this.get('/manualimport', { folder, seriesId, filterExistingFiles: true }, { timeoutMs: 300_000 });
  }

  command(body) { return this.post('/command', body); }

  // Languages as Radarr/Sonarr objects ({ id, name }) for manual import – IDs differ between Radarr and Sonarr,
  // so retrieve them from /language (once per run).
  async languageObjs(codes) {
    this.langList ??= this.get('/language').catch((e) => { this.langList = null; throw e; });
    const list = await this.langList;
    return [...new Set(codes)].map((c) => {
      const names = LANGS.get(c)?.names || [];
      return list.find((l) => names.includes(l.name));
    }).filter(Boolean).map(({ id, name }) => ({ id, name }));
  }
}

module.exports = { ArrClient };
