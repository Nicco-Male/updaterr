# Fork maintenance

Upstream: [nechodom/updaterr](https://github.com/nechodom/updaterr).

The fork keeps upstream's default language behavior unless changed in Settings → Languages → Default wanted languages. Select Italian as the primary language and Primary only as the default. Per-title choices take precedence, including explicit Primary + secondary; Use default removes an override. The default does not remove existing audio or request secondary audio by itself. Automatic whole-file replacements that would discard known secondary audio are blocked; compatible audio merges preserve existing tracks.

The Italian episode-set auto-approval policy is restricted to verified Sonarr secondary-only files, dual-language Italian merge donors and unique mapped episode IDs, in addition to the upstream approval checks.

## Updating

1. Keep main as the reviewed fork branch. Fetch upstream into a dedicated branch and merge it on a temporary feature branch; do not overwrite local commits.
2. Run npm test (Node 22 or newer); check both UIs and the language defaults, title overrides, approval safeguards, and merge/import verification.
3. Review upstream release changes and open a PR on the fork. The upstream release checker is informational: an upstream tag is not a tested fork release.
4. Back up application data and configuration before deploying a reviewed revision. Keep a rollback checkout. Never commit application state, credentials or .env files.

### Upstream v1.5.1

The fork retains multi-season import/requeue and immediate missing-audio completion. The first-download ranking uses the inherited or explicit language goal, rather than preferring dual audio unconditionally. Primary-only completion never seeks secondary audio just to satisfy the default, and the known-secondary preservation and lower-resolution approval rules still apply. The upstream multi-season import has only been exercised against mocks, not a live ARR installation.

### Upstream v1.6.2

This branch integrates the stable v1.6.2 audit release, including v1.6.0 and v1.6.1 (optional NZBGet donors, original-language-as-secondary setting, retained sidecars and release names, improved language detection, and fixes for outages, donor tracking, seeding, and authentication). The upstream first-download rank now respects per-title wanted slots; the fork keeps inheritance, explicit overrides, per-season ranking and the option not to plan completion when it is disabled.

The previous Italian automatic episode-set policy is not extended to Usenet or mixed sources. Each selected torrent must still be a dual-language donor with sufficient seeders and unique mapped episodes. A refreshed set is rechecked, unsafe fallback sources are excluded for automatic sets, and retries must not automatically discard known secondary audio for primary-only items. Existing audio is not removed by changing the default.

Local checks: Node 24, 431 tests passed (including regression tests for protocol/seed limits and replacement retry protection). No live ARR, NZBGet, qBittorrent, or CT107 deployment; upstream's optional Usenet needs its own review before enabling. Existing English comments are retained where compatible; newly merged upstream comments are not all translated.
