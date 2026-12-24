// Uji logika sync & lirik tanpa browser: node tests/run-tests.mjs
import assert from 'node:assert';
import { SyncClock, CalibrationStore } from '../assets/js/sync.js';
import {
  parseLrc, parseLyricsFile, selectCandidate, countSyllables,
  distributeWords, prepareLines, lineState, activeWordIndex,
} from '../assets/js/lyrics.js';

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok -', name);
}

// --- SyncClock: epoch dari snapshot beku ---
check('snapshot beku: posisi dari timestamp, bukan progress mentah', () => {
  const clock = new SyncClock();
  const t0 = 1_700_000_000_000;
  // progress membeku di 0, timestamp 75 dtk lalu, status PLAYING
  clock.ingest({ uri: 'spotify:track:a', progressMs: 0, timestampMs: t0 - 75000, isPlaying: true, durationMs: 240000 });
  const pos = clock.positionMs(t0);
  assert.ok(Math.abs(pos - 75000) < 50, `posisi ${pos}`);
  // poll berikutnya identik tidak mereset jam
  clock.ingest({ uri: 'spotify:track:a', progressMs: 0, timestampMs: t0 - 75000, isPlaying: true, durationMs: 240000 });
  assert.ok(Math.abs(clock.positionMs(t0 + 3000) - 78000) < 50);
});

check('poll outlier tunggal diabaikan, seek butuh dua poll sepakat', () => {
  const clock = new SyncClock();
  const t0 = 1_700_000_000_000;
  clock.ingest({ uri: 'u', progressMs: 10000, timestampMs: t0, isPlaying: true, durationMs: 200000 });
  // outlier: epoch menyimpang 3 dtk sekali saja
  let ev = clock.ingest({ uri: 'u', progressMs: 13000, timestampMs: t0 + 1000, isPlaying: true, durationMs: 200000 });
  assert.equal(ev.seeked, false);
  assert.ok(Math.abs(clock.positionMs(t0 + 1000) - 11000) < 50);
  // kembali normal -> pending dibuang
  clock.ingest({ uri: 'u', progressMs: 11000, timestampMs: t0 + 1000, isPlaying: true, durationMs: 200000 });
  // seek sungguhan +10 dtk: poll pertama ditahan, kedua diterima
  ev = clock.ingest({ uri: 'u', progressMs: 22000, timestampMs: t0 + 2000, isPlaying: true, durationMs: 200000 });
  assert.equal(ev.seeked, false);
  ev = clock.ingest({ uri: 'u', progressMs: 23000, timestampMs: t0 + 3000, isPlaying: true, durationMs: 200000 });
  assert.equal(ev.seeked, true);
  assert.ok(Math.abs(clock.positionMs(t0 + 3000) - 23000) < 50);
});

check('pause membekukan, resume tidak melompat', () => {
  const clock = new SyncClock();
  const t0 = 1_700_000_000_000;
  clock.ingest({ uri: 'u', progressMs: 30000, timestampMs: t0, isPlaying: true, durationMs: 200000 });
  clock.ingest({ uri: 'u', progressMs: 32000, timestampMs: t0 + 2000, isPlaying: false, durationMs: 200000 });
  assert.equal(clock.positionMs(t0 + 60000), 32000);
  const ev = clock.ingest({ uri: 'u', progressMs: 32000, timestampMs: t0 + 62000, isPlaying: true, durationMs: 200000 });
  assert.equal(ev.resumed, true);
  assert.ok(Math.abs(clock.positionMs(t0 + 63000) - 33000) < 50);
});

check('ganti URI = ganti lagu, judul sama tidak masalah', () => {
  const clock = new SyncClock();
  const t0 = 1_700_000_000_000;
  clock.ingest({ uri: 'spotify:track:1', progressMs: 5000, timestampMs: t0, isPlaying: true, durationMs: 200000 });
  const ev = clock.ingest({ uri: 'spotify:track:2', progressMs: 0, timestampMs: t0 + 1000, isPlaying: true, durationMs: 180000 });
  assert.equal(ev.trackChanged, true);
  assert.ok(Math.abs(clock.positionMs(t0 + 1000)) < 50);
});

// --- Parsing lirik ---
check('parse LRC termasuk baris kosong penanda akhir', () => {
  const lines = parseLrc('[00:05.82] At first I was afraid\n[00:09.29] Kept thinking\n[01:24.04] \n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0].startMs, 5820);
  assert.equal(lines[2].text, '');
});

check('parse lyricsfile word-sync', () => {
  const sample = `
lines:
  - text: "Oi, oi, oi, oi"
    start_ms: 7650
    end_ms: 10414
    words:
      - text: "Oi,"
        start_ms: 7650
      - text: "oi,"
        start_ms: 8264
      - text: "oi,"
        start_ms: 9170
      - text: "oi"
        start_ms: 10214
  - text: "TNT, watch me explode"
    start_ms: 66930
    end_ms: 69596
    words:
      - text: "TNT,"
        start_ms: 66930
      - text: "watch"
        start_ms: 67226
      - text: "me"
        start_ms: 68882
      - text: "explode"
        start_ms: 69262
`;
  const lines = parseLyricsFile(sample);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].words.length, 4);
  assert.equal(lines[1].words[1].startMs, 67226);
  // kata "watch" ditahan lama: aktif dari 67226 sampai sebelum 68882
  const prepared = prepareLines(lines);
  assert.equal(activeWordIndex(prepared[1], 68000), 1);
  assert.equal(prepared[1].sungEndMs, 69596);
});

check('lyricsfile rusak -> null (fallback LRC)', () => {
  assert.equal(parseLyricsFile('bukan yaml sama sekali'), null);
  assert.equal(parseLyricsFile(''), null);
});

// --- Pemilihan kandidat ---
check('kandidat: word-sync + durasi cocok menang, versi sped-up ditolak', () => {
  const mk = (id, duration, hasWordSync, first) => ({
    id, duration, hasWordSync,
    syncedLyrics: `[00:${String(first).padStart(2, '0')}.00] baris satu\n[00:20.00] baris dua`,
    lyricsfile: hasWordSync
      ? `lines:\n  - text: "baris satu"\n    start_ms: ${first * 1000}\n    end_ms: ${first * 1000 + 2000}\n    words:\n      - text: "baris"\n        start_ms: ${first * 1000}\n      - text: "satu"\n        start_ms: ${first * 1000 + 900}`
      : null,
  });
  const picked = selectCandidate(
    [mk(1, 211, false, 15), mk(2, 195, true, 12), mk(3, 212, true, 16)],
    211000,
  );
  assert.equal(picked.wordSync, true);
  assert.equal(picked.lines[0].startMs, 16000);
});

check('kandidat: outlier timestamp kalah dari konsensus', () => {
  const fmt = (ms) => {
    const m = Math.floor(ms / 60000);
    const s = ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
    return `[${String(m).padStart(2, '0')}:${s}]`;
  };
  const mk = (id, firstMs) => ({
    id, duration: 215, hasWordSync: false,
    syncedLyrics: `${fmt(firstMs)} I'm dirty\n[01:30.00] next`,
  });
  const picked = selectCandidate([mk(1, 80850), mk(2, 81140), mk(3, 81340), mk(4, 81690)], 215000);
  assert.ok(picked.lines[0].startMs >= 81140 && picked.lines[0].startMs <= 81690);
});

// --- Fallback sadar frasa ---
check('suku kata Indonesia/Melayu', () => {
  assert.equal(countSyllables('sentiasa'), 3);
  assert.equal(countSyllables('siapa'), 2);
  assert.equal(countSyllables('purnama'), 3);
  assert.equal(countSyllables('jauh'), 1);
});

check('distribusi frasa: kata terakhir ditahan, bukan rata', () => {
  const words = distributeWords("And so you're back from outer space", 3397);
  assert.equal(words.length, 7);
  assert.equal(words[0].startOffsetMs, 0);
  const last = words[words.length - 1];
  const heldMs = 3397 - last.startOffsetMs;
  assert.ok(heldMs > 500, `kata terakhir ditahan ${heldMs}ms`);
  // awal bergerak lebih cepat daripada pembagian rata
  assert.ok(words[1].startOffsetMs < 3397 / 7);
});

check('fallback jeda normal mengisi ~88%, jeda panjang tidak direntangkan', () => {
  const lines = prepareLines(parseLrc(
    '[00:24.75] Rindu di dada tak siapa yang tahu\n[00:31.30] Dinda jauh di sana\n[01:06.87] TNT watch me explode\n[01:20.85] I\'m dirty mean and mighty unclean\n',
  ));
  const rindu = lines[0];
  const sung = rindu.sungEndMs - rindu.startMs;
  assert.ok(sung > 5400 && sung < 6100, `Rindu dinyanyikan ${sung}ms dari jeda 6550ms`);
  const explode = lines[2];
  const explodeSung = explode.sungEndMs - explode.startMs;
  assert.ok(explodeSung < 5000, `explode tidak direntangkan ke jeda 14 dtk: ${explodeSung}ms`);
});

check('interlude untuk jeda instrumental >6 dtk + preview 2 dtk', () => {
  const lines = prepareLines(parseLrc(
    "[00:23.39] P'ristiwa penting di masa laluku\n[00:42.50] Tak hanya sekali ku merasa mesra\n",
  ));
  assert.equal(lineState(lines, 24000).phase, 'active');
  assert.equal(lineState(lines, 33000).phase, 'interlude');
  assert.equal(lineState(lines, 41000).phase, 'preview');
  assert.equal(lineState(lines, 42600).phase, 'active');
});

// --- Kalibrasi ---
check('kalibrasi per URI + bias global, tap jauh diabaikan', () => {
  const mem = new Map();
  const storage = {
    getItem: k => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
  };
  const store = new CalibrationStore(storage);
  assert.equal(store.calibrate('uri-a', 10400, [10000, 14000]), -400);
  assert.equal(store.offsetFor('uri-a'), -400);
  assert.equal(store.offsetFor('uri-lain'), -400); // bias global
  assert.equal(store.calibrate('uri-b', 50000, [10000, 14000]), null); // terlalu jauh
  const reloaded = new CalibrationStore(storage);
  assert.equal(reloaded.offsetFor('uri-a'), -400);
});

console.log(`\n${passed} uji lulus.`);
