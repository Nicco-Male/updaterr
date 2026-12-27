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

// Candidate for web UI: no download links (contain Prowlarr API key) or internal Radarr/Sonarr data.
const publicCand = (c) => c && { ...c, downloadUrl: undefined, magnetUrl: undefined, arr: undefined, arrRejections: undefined };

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

module.exports = { send, publicCand, csrfBlocked };
