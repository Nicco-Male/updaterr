// HTTP API responses: JSON with compression and ETag, candidates without secret links.
const zlib = require('node:zlib');
const crypto = require('node:crypto');

// JSON is compressed (gzip, ~5× smaller) and gets an ETag: the web UI polls every few seconds and unchanged data
// (304) is not sent at all – proposals can exceed 2 MB.
function send(res, code, data) {
  const json = typeof data !== 'string';
  const body = Buffer.from(json ? JSON.stringify(data) : data);
  const headers = { 'Content-Type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
  const req = res.req;
  if (code === 200 && json && (req?.method || 'GET') === 'GET') {
    headers.ETag = `"${crypto.createHash('sha1').update(body).digest('base64url')}"`;
    if (req?.headers['if-none-match'] === headers.ETag) {
      res.writeHead(304, headers);
      return res.end();
    }
  }
  if (body.length < 1024 || !/\bgzip\b/.test(req?.headers['accept-encoding'] || '')) {
    res.writeHead(code, headers);
    return res.end(body);
  }
  zlib.gzip(body, { level: 6 }, (err, gz) => {
    if (err) { res.writeHead(code, headers); return res.end(body); }
    res.writeHead(code, { ...headers, 'Content-Encoding': 'gzip' });
    return res.end(gz);
  });
}

// Kandidát pro web: bez odkazů ke stažení (obsahují API klíč Prowlarru) a interních dat Radarru/Sonarru
// Sada epizod nese odkazy i u každého dílu (parts) a u jeho záložních zdrojů (alts).
const publicCand = (c) => c && {
  ...c, downloadUrl: undefined, magnetUrl: undefined, arr: undefined, arrRejections: undefined,
  ...(c.parts && { parts: c.parts.map(publicCand) }), ...(c.alts && { alts: c.alts.map(publicCand) }),
};

// CSRF protection: changes (POST/PUT/DELETE to /api/*) only from the same website. Otherwise an external page could
// trigger downloads or backup deletion in the browser of a logged-in user (Basic auth is sent automatically).
// Requests without Origin (ntfy buttons, curl) pass; Radarr/Sonarr webhooks are checked with a token.
function csrfBlocked(req, pathname) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return false;
  if (!pathname.startsWith('/api/') || pathname.startsWith('/api/webhook/')) return false;
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  let host;
  try { host = new URL(origin).host.toLowerCase(); } catch { return true; } // "null" (sandbox, file://) etc.
  // Behind a reverse proxy the original host may be in X-Forwarded-Host.
  const allowed = [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean)
    .flatMap((h) => String(h).split(',')).map((h) => h.trim().toLowerCase());
  return !allowed.includes(host);
}

// Heslo / token: porovnání otisků ve stálém čase (z doby odpovědi nejde poznat, kolik znaků sedí)
const digest = (s) => crypto.createHash('sha256').update(s).digest();
const sameSecret = (given, expected) => typeof given === 'string' && Boolean(given && expected)
  && crypto.timingSafeEqual(digest(given), digest(String(expected)));

// Špatná hesla podle adresy: `max` pokusů za minutu → adresa je na minutu zablokovaná (zkoušení hesel)
function loginGuard({ max = 10, windowMs = 60e3, now = () => Date.now() } = {}) {
  const seen = new Map(); // adresa → { n, since, until }
  return {
    blocked: (addr) => (seen.get(addr)?.until || 0) > now(),
    // Zapíše špatný pokus; true = první v tomto okně (jen ten jde do logu)
    fail(addr) {
      const t = now();
      if (seen.size >= 1000) {
        for (const [k, r] of seen) if (t - r.since > windowMs && r.until <= t) seen.delete(k);
        if (seen.size >= 1000) seen.clear(); // tolik adres naráz: paměť má přednost před počítáním
      }
      let r = seen.get(addr);
      if (!r || (t - r.since > windowMs && r.until <= t)) { r = { n: 0, since: t, until: 0 }; seen.set(addr, r); }
      r.n++;
      if (r.n === max) r.until = t + windowMs;
      return r.n === 1;
    },
    size: () => seen.size,
  };
}

module.exports = { send, publicCand, csrfBlocked, sameSecret, loginGuard };
