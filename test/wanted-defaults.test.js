const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../src/lang');
const W = require('../src/watch');
const { DEFAULT_SETTINGS, validateSettings } = require('../src/store');
const { itemNeeds } = require('../src/search');
const { neededLang } = require('../src/merge');
const mkStore = (mode = 'primary') => ({
  settings: { ...DEFAULT_SETTINGS, defaultWantedLanguages: mode, autoGrab: 'target', autoMinSeeders: 5 },
  s: { wantLangs: {}, watchSeries: {}, items: {} }, save() {},
});
const movie = { key: 'radarr:1', arrId: 1, app: 'radarr', origLang: 'en', current: { tier: 2, audioSource: 'mediainfo', langs: ['it'], res: 1080 } };
const season = { ...movie, key: 'sonarr:1:1', app: 'sonarr', season: 1 };
L.configure({ primary: 'it', secondary: 'en' });

test('global default is backwards-compatible and validates its configuration', () => {
  assert.equal(DEFAULT_SETTINGS.defaultWantedLanguages, 'both');
  assert.equal(W.wantOf(mkStore('both'), movie), null);
  assert.deepEqual(validateSettings({ defaultWantedLanguages: 'primary' }, DEFAULT_SETTINGS).values, { defaultWantedLanguages: 'primary' });
  assert.equal(validateSettings({ defaultWantedLanguages: 'invalid' }, DEFAULT_SETTINGS).errors.length, 1);
});

test('primary only satisfies Italian content; missing Italian remains an upgrade goal', () => {
  const store = mkStore();
  const want = W.wantOf(store, movie);
  assert.deepEqual(want, ['pri']);
  assert.equal(itemNeeds(movie, store.settings, want).lang, false);
  assert.equal(neededLang(movie, want), null);
  const english = { ...movie, current: { ...movie.current, tier: 1, langs: ['en'] } };
  assert.equal(itemNeeds(english, store.settings, want).lang, true);
  assert.equal(neededLang(english, want), 'it');
  assert.equal(itemNeeds({ ...movie, current: { ...movie.current, tier: 3 } }, store.settings, want).lang, false);
});

test('explicit both or single-language overrides survive default changes; null restores inheritance across seasons', () => {
  const store = mkStore();
  W.setWant(store, season, ['pri', 'sec']);
  assert.deepEqual(W.wantOverrideOf(store, season), ['pri', 'sec']);
  assert.equal(W.wantOf(store, { ...season, key: 'sonarr:1:99', season: 99 }), null);
  W.setWant(store, movie, ['sec']);
  assert.deepEqual(W.wantOf(store, movie), ['sec']);
  store.settings.defaultWantedLanguages = 'both';
  assert.deepEqual(W.wantOf(store, movie), ['sec']);
  W.setWant(store, season, null);
  assert.equal(W.wantOverrideOf(store, season), null);
  store.settings.defaultWantedLanguages = 'primary';
  assert.deepEqual(W.wantOf(store, season), ['pri']);
});

test('Italian merge sets only auto-grab with all episode and ordinary safeguards intact', () => {
  const store = mkStore();
  const item = { ...season, current: { tier: 1, audioSource: 'mediainfo', langs: ['en'] } };
  const cand = { set: true, kind: 'merge', mergeLang: 'it', tier: 3, dualDonor: true, confidence: 'sure', seeders: 12,
    parts: [{ dualDonor: true, protocol: "torrent", seeders: 12, episodeIds: [101], episodes: [1] }, { dualDonor: true, protocol: "torrent", seeders: 12, episodeIds: [102], episodes: [2] }] };
  assert.equal(W.autoAllowed(store, item, cand), true);
  for (const bad of [{ kind: 'language' }, { mergeLang: 'en' }, { dualDonor: false }, { confidence: 'likely' }, { seeders: 1 },
    { otherCut: true }, { otherEdition: true }, { worsens: 1 }, { parts: [] }, { parts: [cand.parts[0], cand.parts[0]] },
    { parts: [{ ...cand.parts[0], episodes: [] }] }, { parts: [{ ...cand.parts[0], episodeIds: null }] }]) {
    assert.equal(W.autoAllowed(store, item, { ...cand, ...bad }), false);
  }
  assert.equal(W.autoAllowed(store, { ...item, current: { tier: 1, audioSource: 'nazev' } }, cand), false);
  assert.equal(W.autoAllowed(store, { ...item, app: 'radarr' }, cand), false);
});

test('primary-only automation cannot silently discard known secondary audio', () => {
  const store = mkStore();
  const item = { ...movie, current: { tier: 1, audioSource: 'mediainfo', langs: ['en'] } };
  const cand = { kind: 'language', tier: 2, pri: true, sec: false, confidence: 'sure', seeders: 12, res: 1080 };
  assert.equal(W.autoAllowed(store, item, cand), false);
  assert.equal(W.autoAllowed(store, item, { ...cand, tier: 3, sec: true }), true);
  assert.equal(W.autoAllowed(store, item, { ...cand, kind: 'merge', tier: 3, mergeLang: 'it' }), true);
});

test('automatic Italian sets do not silently expand to Usenet or below-threshold parts', () => {
  const store = mkStore();
  const item = { ...season, current: { tier: 1, audioSource: 'mediainfo', langs: ['en'] } };
  const part = { dualDonor: true, protocol: 'torrent', seeders: 12, episodeIds: [101], episodes: [1] };
  const cand = { set: true, kind: 'merge', mergeLang: 'it', tier: 3, dualDonor: true, protocol: 'torrent', confidence: 'sure', seeders: 12, parts: [part] };
  assert.equal(W.autoAllowed(store, item, cand), true);
  for (const bad of [{ protocol: 'usenet', seeders: null }, { seeders: 2 }, { dualDonor: false }, { lost: true }, { seeders: undefined }]) {
    const source = { ...part, ...bad };
    assert.equal(W.safeAutoSetSource(store, source), false);
    assert.equal(W.autoAllowed(store, item, { ...cand, parts: [source] }), false);
  }
  assert.equal(W.autoAllowed(store, item, { ...cand, protocol: 'usenet' }), false);
});

test('retry cannot automatically replace known secondary audio with primary only', () => {
  const { retryNeedsApproval } = require('../src/downloads');
  const store = mkStore();
  const item = { ...movie, current: { tier: 1, langs: ['en'], audioSource: 'mediainfo' } };
  const candidate = { kind: 'language', tier: 2, pri: true, sec: false };
  assert.equal(retryNeedsApproval(candidate, { tier: 3 }, store, item), true);
  assert.equal(retryNeedsApproval({ ...candidate, tier: 3, sec: true }, { tier: 3 }, store, item), false);
  assert.equal(retryNeedsApproval({ ...candidate, kind: 'merge' }, { tier: 3 }, store, item), false);
});
