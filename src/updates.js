// New versions and changelog: periodically query GitHub for project releases, compare them
// with the installed version and announce a new version (web bell, Telegram/ntfy). Release notes
// are stored in state.json (store.s.updates), so the changelog is readable even when offline.
// Only one request goes out without installation-specific data; disable it with updateCheck.
const I18N = require('./i18n');

const REPO = 'nechodom/updaterr';
const RELEASES_URL = `https://api.github.com/repos/${REPO}/releases?per_page=15`;
const CHECK_MS = 12 * 3600e3;   // how often to query
const FORCE_MIN_MS = 30e3;      // "Check now" at most once every half minute
const MAX_RELEASES = 15;
const MAX_BODY = 12_000;

const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

// "v1.4.0" / "1.4.0" → [1, 4, 0]; anything else (prerelease, custom tag) → null.
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// > 0: a is newer than b. An unreadable version is always "older".
function cmpVersion(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

const plain = (s) => String(s).replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();

/**
 * Brief extract of release notes: [{ section, items }]. Takes headings (## New, ## Fixes…) followed by
 * bold paragraph headings or first-level bullets – what fits into a notification.
 */
function highlights(body, max = 8) {
  const out = [];
  let cur = null;
  let left = max;
  const sectionOf = (title) => { cur = { section: title, items: [] }; out.push(cur); };
  for (const raw of String(body || '').split(/\r?\n/)) {
    if (left <= 0) break;
    const h = /^#{1,4}\s+(.+?)\s*#*$/.exec(raw);
    if (h) { sectionOf(plain(h[1])); continue; }
    const bold = /^\*\*(.+?)\*\*/.exec(raw);
    const bullet = /^[-*]\s+(.+)$/.exec(raw);
    const text = bold ? plain(bold[1]) : bullet ? plain(bullet[1]) : '';
    if (!text) continue;
    if (!cur) sectionOf('');
    cur.items.push(text.length > 140 ? `${text.slice(0, 137).trimEnd()}…` : text);
    left--;
  }
  return out.filter((s) => s.items.length);
}

// One release from the GitHub response → only what is saved and displayed. Ignore drafts and prereleases.
function toRelease(r) {
  if (!r || r.draft || r.prerelease) return null;
  const v = parseVersion(r.tag_name);
  if (!v) return null;
  const version = v.join('.');
  const url = typeof r.html_url === 'string' && r.html_url.startsWith(`https://github.com/${REPO}/`)
    ? r.html_url : `https://github.com/${REPO}/releases/tag/v${version}`;
  return { version, publishedAt: typeof r.published_at === 'string' ? r.published_at : null, url, body: String(r.body || '').slice(0, MAX_BODY) };
}

class Updates {
  // quiet: do not send to Telegram/ntfy (read-only preview) – the web bell always gets the notification.
  constructor(ctx, { current = require('../package.json').version, fetchImpl = (...a) => fetch(...a), quiet = false, now = () => Date.now() } = {}) {
    this.ctx = ctx;
    this.current = current;
    this.fetch = fetchImpl;
    this.quiet = quiet;
    this.now = now;
    this.checking = null;
    const s = ctx.store.s;
    if (!s.updates || typeof s.updates !== 'object') s.updates = {};
    if (!Array.isArray(s.updates.releases)) s.updates.releases = [];
  }

  get st() { return this.ctx.store.s.updates; }
  get enabled() { return this.ctx.store.settings.updateCheck !== false; }

  // Releases newer than the installed version, newest first.
  newer() { return this.st.releases.filter((r) => cmpVersion(r.version, this.current) > 0); }

  summary() {
    const latest = this.enabled ? this.newer()[0] : null;
    return {
      current: this.current, enabled: this.enabled, latest: latest?.version || null, available: Boolean(latest),
      url: latest?.url || null, checkedAt: this.st.checkedAt || null, error: this.enabled ? this.st.error || null : null,
    };
  }

  // For the web: overview + release notes (newer, installed, and older).
  view() {
    return {
      ...this.summary(),
      repoUrl: `https://github.com/${REPO}/releases`,
      releases: this.st.releases.map((r) => ({ ...r, newer: cmpVersion(r.version, this.current) > 0, installed: cmpVersion(r.version, this.current) === 0 })),
    };
  }

  async check({ force = false } = {}) {
    if (!this.enabled && !force) return this.summary();
    if (force && this.st.checkedAt && this.now() - Date.parse(this.st.checkedAt) < FORCE_MIN_MS) return this.summary();
    if (!this.checking) this.checking = this.run().finally(() => { this.checking = null; });
    await this.checking;
    return this.summary();
  }

  async run() {
    const { store } = this.ctx;
    try {
      const res = await this.fetch(RELEASES_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'updaterr' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error(I18N.t('updates.err.badAnswer'));
      const releases = data.map(toRelease).filter(Boolean)
        .sort((a, b) => cmpVersion(b.version, a.version)).slice(0, MAX_RELEASES);
      // An empty response (e.g. temporarily hidden releases) must not erase the notes we already have.
      if (releases.length) this.st.releases = releases;
      this.st.error = null;
    } catch (e) {
      this.st.error = String(e?.message || e).slice(0, 300);
      store.log('warn', I18N.t('updates.checkFailed', { error: this.st.error }));
    }
    this.st.checkedAt = new Date(this.now()).toISOString();
    store.save();
    if (!this.st.error) await this.announce();
  }

  // Announce a new version once (bell + channels). Announce again only for an even newer version.
  async announce() {
    const latest = this.newer()[0];
    if (!latest || !this.enabled || this.st.notified === latest.version) return;
    this.st.notified = latest.version;
    this.ctx.store.save();
    const hl = highlights(latest.body);
    this.ctx.store.log('info', I18N.t('updates.available', { version: latest.version, current: this.current }));
    this.ctx.inbox?.add({
      kind: 'update', level: 'info', key: `u:new:${latest.version}`,
      title: I18N.t('updates.inbox.newTitle', { version: latest.version }),
      text: I18N.t('updates.inbox.newText', { current: this.current, changes: hl.flatMap((s) => s.items).slice(0, 3).join(' · ') }).trim(),
      link: { whatsnew: true, tab: 'settings' }, // původní web „Co je nového“ nemá, otevře aspoň Nastavení
    });
    const { notify, store } = this.ctx;
    if (this.quiet || !notify?.enabled || store.settings.notifyUpdates === false) return;
    const lines = hl.flatMap((s) => [s.section ? `<b>${esc(s.section)}</b>` : null, ...s.items.map((i) => `• ${esc(i)}`)].filter(Boolean));
    const html = `${I18N.t('updates.notify.new', { version: esc(latest.version), current: esc(this.current) })}` +
      (lines.length ? `\n\n${lines.join('\n')}` : '') + `\n\n${latest.url}`;
    await notify.send(html).catch((e) => store.log('warn', I18N.t('updates.notifyFailed', { error: e.message })));
  }

  // After an update (a newer version is running), add what's new to the bell. The first run only records the version.
  noteUpgrade() {
    const { store } = this.ctx;
    const prev = this.st.ran;
    if (prev === this.current) return;
    this.st.ran = this.current;
    store.save();
    if (!prev || cmpVersion(this.current, prev) <= 0) return;
    const mine = this.st.releases.find((r) => cmpVersion(r.version, this.current) === 0);
    this.ctx.inbox?.add({
      kind: 'update', level: 'ok', key: `u:ran:${this.current}`,
      title: I18N.t('updates.inbox.updatedTitle', { version: this.current }),
      text: highlights(mine?.body).flatMap((s) => s.items).slice(0, 3).join(' · ') || I18N.t('updates.inbox.updatedText', { prev }),
      link: { whatsnew: true, tab: 'settings' }, // původní web „Co je nového“ nemá, otevře aspoň Nastavení
    });
  }

  // Called after startup and then hourly; GitHub is queried at most once per CHECK_MS.
  async tick() {
    if (this.enabled && !(this.st.checkedAt && this.now() - Date.parse(this.st.checkedAt) < CHECK_MS)) await this.check();
    this.noteUpgrade();
  }
}

module.exports = { Updates, parseVersion, cmpVersion, highlights, toRelease, REPO };
