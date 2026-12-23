// After a server restart, Radarr, Sonarr and qBittorrent start alongside Updaterr and may still be unresponsive
// for a few seconds. Wait for them rather than reporting errors immediately; report an error only after the deadline.

// Waiting cannot fix an invalid key or address (HTTP 4xx) – report that immediately.
const permanent = (e) => /\bHTTP 4\d\d\b/.test(String(e?.message || e));

/**
 * Call fn; on failure retry after delayMs until deadline expires (time in milliseconds).
 * Return fn's result or throw the last error. onWait is called once, before the first wait.
 */
async function connectWithWait(fn, { deadline = 0, delayMs = 3000, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onWait } = {}) {
  let waited = false;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      const left = deadline - now();
      if (permanent(e) || left <= 0) throw e;
      if (!waited) { waited = true; onWait?.(e, left); }
      await sleep(Math.min(delayMs, left));
    }
  }
}

// STARTUP_WAIT_SEC: how long to wait for services after startup (default 90 s, 0 = no wait).
function startupWaitMs(env = process.env) {
  const n = Number(env.STARTUP_WAIT_SEC);
  return (env.STARTUP_WAIT_SEC != null && env.STARTUP_WAIT_SEC !== '' && Number.isFinite(n) ? Math.min(600, Math.max(0, n)) : 90) * 1000;
}

module.exports = { connectWithWait, startupWaitMs, permanent };
