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
