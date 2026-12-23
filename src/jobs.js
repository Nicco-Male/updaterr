// Shared download and merge controls: determine what is currently "busy" and approve candidates.
const { proposalKeys, resolveCandidate } = require('./search');
const { t } = require('./i18n');

function attachJobs(ctx) {
  const { store } = ctx;

  // Proposals currently being approved (seed verification can take minutes) – prevents double downloads.
  // Proposal ID → guid of candidate being approved (web UI shows "Verifying…" even after rerender).
  ctx.inflight = new Map();

  // Items with running (or starting) downloads, merges or synchronization repairs.
  // `except` = proposal being approved – its own items do not count as already in progress.
  ctx.busyKeys = ({ except = null } = {}) => new Set([
    ...ctx.downloads.active().flatMap((d) => d.itemKeys || [d.itemKey]),
    ...ctx.merger.active().map((j) => j.itemKey),
    ...(ctx.dubsync ? ctx.dubsync.active().map((j) => j.itemKey) : []),
    ...[...ctx.inflight.keys()].filter((id) => id !== except).flatMap((id) => (store.s.proposals[id] ? proposalKeys(store.s.proposals[id]) : [])),
  ]);

  // Candidate approval (web, Telegram, ntfy, automation): merge tracks or replace the entire file.
  // `ref` is the candidate ID (stable even after a new search), or internally its order.
  ctx.grab = async (proposalId, ref, opts) => {
    const p = store.s.proposals[proposalId];
    if (!p) throw Object.assign(new Error(t('err.proposalNotFound')), { status: 404 });
    const idx = resolveCandidate(p, ref);
    if (idx < 0) throw new Error(t('err.candidateGone'));
    if (ctx.inflight.has(proposalId)) throw new Error(t('err.proposalInflight'));
    ctx.inflight.set(proposalId, p.candidates[idx].guid);
    try {
      const job = p.candidates[idx].kind === 'merge' ? await ctx.merger.start(proposalId, idx, opts) : await ctx.downloads.grab(proposalId, idx, opts);
      // Candidate verification may have replaced it with a fresh one (different guid) – save the one actually downloaded.
      const cand = (p.grabbedIdx != null && p.candidates[p.grabbedIdx]) || p.candidates[idx];
      p.grabbedGuid = cand.guid;
      p.grabbedKind = cand.kind;
      return job;
    } finally {
      ctx.inflight.delete(proposalId);
    }
  };
  return ctx;
}

module.exports = { attachJobs };
