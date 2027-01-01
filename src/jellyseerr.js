// Jellyseerr / Seerr (optional): does approving a request trigger search in Radarr/Sonarr? For first downloads
// (firstgrab.js) this should be disabled – otherwise Radarr/Sonarr downloads first, and Updaterr cancels that download.
// Source: mounted settings.json (JELLYSEERR_CONFIG), or API (JELLYSEERR_URL + JELLYSEERR_API_KEY).
// JELLYSEERR_URL is also the settings link in the UI. Without Jellyseerr, return null and omit it from the UI.
const fs = require('node:fs');

const CACHE_MS = 60e3;

// Radarr/Sonarr servers from Jellyseerr settings → [{ name, search }].
const servers = (list) => (Array.isArray(list) ? list : []).map((x) => ({ name: x.name || '?', is4k: Boolean(x.is4k), search: !x.preventSearch }));

class Jellyseerr {
  constructor(env) {
    this.file = env.JELLYSEERR_CONFIG || '';
    this.url = String(env.JELLYSEERR_URL || '').replace(/\/+$/, '');
    this.apiKey = env.JELLYSEERR_API_KEY || '';
    this.cache = null;
  }

  get enabled() { return Boolean((this.file && fs.existsSync(this.file)) || (this.url && this.apiKey)); }

  async read() {
    if (this.file && fs.existsSync(this.file)) {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { radarr: servers(s.radarr), sonarr: servers(s.sonarr) };
    }
    const get = async (path) => {
      const res = await fetch(`${this.url}/api/v1${path}`, { headers: { 'X-Api-Key': this.apiKey }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`Jellyseerr ${path} → HTTP ${res.status}`);
      return res.json();
    };
    const [radarr, sonarr] = await Promise.all([get('/settings/radarr'), get('/settings/sonarr')]);
    return { radarr: servers(radarr), sonarr: servers(sonarr) };
  }

  // { url, radarr, sonarr, error? } (at most one minute old), or null without Jellyseerr.
  async status() {
    if (!this.enabled) return null;
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    let value;
    try {
      value = { url: this.url || null, ...(await this.read()) };
    } catch (e) {
      value = { url: this.url || null, radarr: [], sonarr: [], error: e.message };
    }
    this.cache = { at: Date.now(), value };
    return value;
  }

  // Last known state without waiting (the overview is loaded frequently).
  summary() {
    if (!this.enabled) return null;
    if (!this.cache || Date.now() - this.cache.at >= CACHE_MS) this.status().catch(() => {});
    return this.cache?.value || null;
  }
}

module.exports = { Jellyseerr, servers };
