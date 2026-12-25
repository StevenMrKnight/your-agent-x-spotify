// Uji logika sync & lirik tanpa browser: node tests/run-tests.mjs
import assert from 'node:assert';
import {
  SyncClock, CalibrationStore, ClockOffsetEstimator, isStaleSnapshot,
  GLOBAL_BIAS_MIN_MS, offsetSampleServerMs,
} from '../assets/js/sync.js';
import {
  parseLrc, parseLyricsFile, selectCandidate, countSyllables,
  distributeWords, prepareLines, lineState, activeWordIndex, wordState,
  isLongVowelWord, WORD_CROSSFADE_MS, cleanTrackTitle, detectVersion,
  primaryArtist, searchVariants, plainLyricsToLines, scaleLines,
  shouldCacheLyrics, lyricsRetryDelayMs, fetchLyrics,
  isDegenerateWordLine, sanitizeWordLines, WORD_HOLD_MARGIN_MS,
  wordHoldMarginMs, tempoSlowness, LYRIC_LEAD_MS, lyricPositionMs,
  splitBackingVocals, localSingingRates,
} from '../assets/js/lyrics.js';
import {
  SCENE_NAMES, PALETTES, paletteFor, contrastInk,
  countdownSeconds, countdownBoundaryMs,
  backingRenderInfo, BACKING_STAMP_ROTATE_DEG, BACKING_STAMP_POP_MS,
  heldStretch, heldStretchMarginEm, HELD_STRETCH_CAP,
  duetSide, marqueeShift, vinylAngles, stickerTransform,
} from '../assets/js/scenes.js';
import { readFileSync } from 'node:fs';
import {
  TrackController, createPoller, isTrackEnded, createWorkerTimers,
  pollIntervalFor, shouldShowSplash, SPLASH_MS, shouldShowEnded,
} from '../assets/js/track-controller.js';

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

check('tertinggal >600ms lompat seketika, seek besar dua poll, outlier mustahil ditolak', () => {
  const clock = new SyncClock();
  const t0 = 1_700_000_000_000;
  clock.ingest({ uri: 'u', progressMs: 10000, timestampMs: t0, isPlaying: true, durationMs: 200000 });
  // Tertinggal 2 dtk (tampilan 11 dtk, sebenarnya 13 dtk): LOMPAT
  // seketika ke baris yang sedang dinyanyikan, frame itu juga.
  let ev = clock.ingest({ uri: 'u', progressMs: 13000, timestampMs: t0 + 1000, isPlaying: true, durationMs: 200000, receivedAtMs: t0 + 1000 });
  assert.equal(ev.snapped, true);
  assert.equal(ev.seeked, false);
  assert.ok(Math.abs(clock.positionMs(t0 + 1000) - 13000) < 50);
  // Kepagian 2 dtk juga lompat balik ke posisi sebenarnya.
  ev = clock.ingest({ uri: 'u', progressMs: 12000, timestampMs: t0 + 2000, isPlaying: true, durationMs: 200000, receivedAtMs: t0 + 2000 });
  assert.equal(ev.snapped, true);
  assert.ok(Math.abs(clock.positionMs(t0 + 2000) - 12000) < 50);
  // Outlier tunggal MUSTAHIL (posisi tersirat melewati durasi):
  // tidak snap, epoch tidak pindah.
  ev = clock.ingest({ uri: 'u', progressMs: 250000, timestampMs: t0 + 3000, isPlaying: true, durationMs: 200000, receivedAtMs: t0 + 3000 });
  assert.equal(ev.snapped, false);
  assert.equal(ev.seeked, false);
  assert.ok(Math.abs(clock.positionMs(t0 + 3000) - 13000) < 50);
  // seek sungguhan +10 dtk: poll pertama ditahan, kedua yang konsisten men-snap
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

check('offset jam bersih: latensi 550ms + skew 2 dtk -> tidak pernah mendahului', () => {
  // Jam server 2 dtk di depan client. Request dikirim client 100000,
  // server mengambil data di tengah jalan (client 100275 = server
  // 102275), respons diterima client 100550. Setengah latensi TIDAK
  // boleh masuk ke offset/posisi (dulu lirik mendahului vokal).
  const est = new ClockOffsetEstimator();
  const offset = est.addSample({ sentMs: 100000, receivedMs: 100550, serverMs: 102275 });
  // Estimasi di 62% perjalanan: offset sedikit di bawah skew sebenarnya
  // (telat tipis), tidak pernah di atasnya (mendahului vokal).
  assert.ok(offset < 2000 && offset > 1900, `offset ${offset}`);
  // Sampel lambat & asimetris berikutnya tidak menggeser sampel terbaik.
  est.addSample({ sentMs: 200000, receivedMs: 201200, serverMs: 202900 });
  assert.ok(Math.abs(est.offsetMs - offset) < 1, `offset setelah sampel lambat ${est.offsetMs}`);
  // Timestamp basi (snapshot beku 75 dtk) ditolak, bukan dianggap skew.
  assert.equal(est.addSample({ sentMs: 300000, receivedMs: 300400, serverMs: 227200 }), null);
  assert.ok(Math.abs(est.offsetMs - offset) < 1);
  // Posisi akhir: progress 10000 saat server 102275; 1 dtk setelah
  // respons diterima posisi sejati 11275. Posisi tampil boleh telat
  // tipis (<100 ms) tapi tidak boleh mendahului.
  const clock = new SyncClock();
  clock.setClockOffset(est.offsetMs);
  clock.ingest({ uri: 'u', progressMs: 10000, timestampMs: 102275, isPlaying: true, durationMs: 200000, receivedAtMs: 100550 });
  const shownPos = clock.positionMs(101550);
  assert.ok(shownPos <= 11275 && shownPos > 11175, `posisi ${shownPos}`);
});

check('drift kecil 300ms dikoreksi halus ~1 dtk, monoton tidak mundur', () => {
  const clock = new SyncClock();
  const t0 = 1_700_000_000_000;
  clock.ingest({ uri: 'u', progressMs: 10000, timestampMs: t0, isPlaying: true, durationMs: 200000, receivedAtMs: t0 });
  // Poll berikutnya: epoch bergeser +300 ms (posisi sebenarnya 300 ms
  // lebih lambat dari jam kita). Dulu drift <400 ms diabaikan selamanya.
  clock.ingest({ uri: 'u', progressMs: 10700, timestampMs: t0 + 1000, isPlaying: true, durationMs: 200000, receivedAtMs: t0 + 1000 });
  let prev = -Infinity;
  for (let dt = 0; dt <= 2000; dt += 50) {
    const pos = clock.positionMs(t0 + 1000 + dt);
    assert.ok(pos >= prev, `posisi mundur di +${dt}ms: ${prev} -> ${pos}`);
    prev = pos;
  }
  // Setelah ~1 dtk koreksi tuntas: posisi = 10700 + 1000 persis.
  assert.ok(Math.abs(clock.positionMs(t0 + 2000) - 11700) < 5,
    `posisi setelah koreksi ${clock.positionMs(t0 + 2000)}`);
  // Arah sebaliknya (posisi sebenarnya 300 ms lebih maju): koreksi
  // memajukan posisi dibatasi laju <=1,15x supaya kata ditahan tidak
  // dikejar, jadi tuntas lebih lambat (~3 dtk) tapi tetap monoton.
  clock.ingest({ uri: 'u', progressMs: 12000, timestampMs: t0 + 2000, isPlaying: true, durationMs: 200000, receivedAtMs: t0 + 2000 });
  prev = -Infinity;
  let prevT = t0 + 2000;
  for (let dt = 0; dt <= 4000; dt += 50) {
    const pos = clock.positionMs(t0 + 2000 + dt);
    assert.ok(pos >= prev, `posisi mundur (maju) di +${dt}ms`);
    if (prev > -Infinity) {
      const rate = (pos - prev) / (t0 + 2000 + dt - prevT);
      assert.ok(rate <= 1.16, `laju koreksi maju ${rate}x di +${dt}ms`);
    }
    prev = pos; prevT = t0 + 2000 + dt;
  }
  assert.ok(Math.abs(clock.positionMs(t0 + 5000) - 15000) < 5,
    `posisi setelah koreksi maju ${clock.positionMs(t0 + 5000)}`);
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

// Kasus asli playlist pengguna (Victor.exe): metadata durasi LRCLIB bisa
// meleset jauh padahal timestamp selaras — durasi bukan filter keras.
{
  const fmt = (ms) => {
    const m = Math.floor(ms / 60000);
    const s = ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
    return `[${String(m).padStart(2, '0')}:${s}]`;
  };
  const lrc = (starts) => starts.map((ms, i) => `${fmt(ms)} baris ${i + 1}`).join('\n');
  const wordFile = (starts) => 'lines:\n' + starts.map((ms, i) =>
    `  - text: "baris ${i + 1}"\n    start_ms: ${ms}\n    end_ms: ${ms + 2000}\n    words:\n      - text: "baris"\n        start_ms: ${ms}\n      - text: "${i + 1}"\n        start_ms: ${ms + 800}`,
  ).join('\n');
  const lineCand = (id, duration, starts) => ({ id, duration, hasWordSync: false, syncedLyrics: lrc(starts) });
  const wordCand = (id, duration, starts) => ({
    id, duration, hasWordSync: true, syncedLyrics: lrc(starts), lyricsfile: wordFile(starts),
  });

  check('Out of Touch: word-sync metadata 261 dtk diterima untuk lagu 249,6 dtk', () => {
    const base = [40470, 46000, 52000, 58000, 64000, 70000, 76000, 82000];
    const wordStarts = base.map(ms => ms - 100); // baris pertama 40.37 vs 40.47
    const picked = selectCandidate([
      lineCand(1, 250, base),
      lineCand(2, 249, base.map(ms => ms + 150)),
      lineCand(5, 250, base.map(ms => ms - 100)),
      wordCand(3, 261, wordStarts),
      wordCand(4, 261, wordStarts.map(ms => ms + 400)),
    ], 249573);
    assert.equal(picked.wordSync, true);
    assert.equal(picked.lines[0].startMs, 40370);
  });

  check('lyricsfile versi album dijangkarkan ulang ke timeline syncedLyrics', () => {
    // Seperti record asli Out of Touch: lyricsfile mulai 44,31 (versi 261),
    // syncedLyrics mulai 40,37 (versi yang diputar).
    const base = [40370, 43340, 48060, 51660, 56320, 60090];
    const album = base.map(ms => ms + 3940);
    const hybrid = {
      id: 9, duration: 261, hasWordSync: true,
      syncedLyrics: lrc(base), lyricsfile: wordFile(album),
    };
    const picked = selectCandidate([lineCand(1, 250, base.map(ms => ms + 100)), hybrid], 249573);
    assert.equal(picked.wordSync, true);
    assert.equal(picked.lines[0].startMs, 40370);
    // phrasing kata di dalam baris dipertahankan relatif awal baris
    assert.equal(picked.lines[0].words[1].startMs, 40370 + 800);
  });

  check('Washing Machine Heart: baris gabungan tidak dijangkarkan ke sub-baris', () => {
    // Record asli: lyricsfile satu baris gabungan mulai 7580, syncedLyrics
    // memecahnya [00:07.75] "Toss your dirty shoes" / [00:09.72] "In my
    // washing machine heart". Pasangan gabungan-vs-pecahan dulu memicu
    // re-anchor palsu: baris pertama tampil 9470, semua kata bergeser.
    const rest = [13110, 16500, 20500, 24500, 28500];
    const hybrid = {
      id: 21, duration: 128, hasWordSync: true,
      syncedLyrics: '[00:07.75] Toss your dirty shoes\n[00:09.72] In my washing machine heart\n' +
        rest.map((ms, i) => `${fmt(ms + 80)} baris ${i + 1}`).join('\n'),
      lyricsfile: 'lines:\n' +
        '  - text: "Toss your dirty shoes in my washing machine heart"\n' +
        '    start_ms: 7580\n    end_ms: 12500\n    words:\n' +
        '      - text: "Toss"\n        start_ms: 7580\n' +
        '      - text: "heart"\n        start_ms: 11000\n' +
        rest.map((ms, i) =>
          `  - text: "baris ${i + 1}"\n    start_ms: ${ms}\n    end_ms: ${ms + 2000}\n    words:\n` +
          `      - text: "baris"\n        start_ms: ${ms}\n` +
          `      - text: "${i + 1}"\n        start_ms: ${ms + 800}`).join('\n'),
    };
    const split = {
      id: 22, duration: 128, hasWordSync: false,
      syncedLyrics: '[00:07.75] Toss your dirty shoes\n[00:09.72] In my washing machine heart\n' +
        rest.map((ms, i) => `${fmt(ms + 80)} baris ${i + 1}`).join('\n'),
    };
    const picked = selectCandidate([split, hybrid], 128000);
    assert.equal(picked.wordSync, true);
    assert.equal(picked.lines[0].startMs, 7580); // bukan 9470
    assert.equal(picked.lines[0].words[0].startMs, 7580);
    assert.equal(picked.lines[1].startMs, 13110); // tidak ikut bergeser
  });

  check('geser sistematis kandidat terpilih dikoreksi ke konsensus', () => {
    const base = [10000, 16000, 22000, 28000, 34000, 40000, 46000, 52000];
    const picked = selectCandidate([
      lineCand(1, 200, base),
      lineCand(2, 200, base.map(ms => ms + 60)),
      lineCand(3, 201, base.map(ms => ms - 60)),
      wordCand(4, 200, base.map(ms => ms + 600)), // word-sync tapi telat tetap
    ], 200000);
    assert.equal(picked.wordSync, true);
    assert.equal(picked.consensusShiftMs, -570); // median konsensus 10030
    assert.equal(picked.lines[0].startMs, 10030);
    assert.equal(picked.lines[0].words[1].startMs, 10830);
  });

  check('geser kecil/tidak konsisten tidak dikoreksi', () => {
    const base = [10000, 16000, 22000, 28000, 34000, 40000, 46000, 52000];
    const picked = selectCandidate([
      lineCand(1, 200, base),
      wordCand(2, 200, base.map(ms => ms + 80)),
    ], 200000);
    assert.equal(picked.lines[0].startMs, 10080);
    assert.equal(picked.consensusShiftMs, undefined);
  });

  check('Dinda Sped Up: versi sped-up tetap tertolak walau word-sync', () => {
    const base = [15730, 19160, 21050, 24750, 31300, 36860, 43000, 49000, 55000, 61000, 67000, 73000];
    const sped = base.map(ms => Math.round(ms * 0.92)); // menyimpang progresif
    const picked = selectCandidate([
      lineCand(1, 211, base),
      lineCand(2, 212, base.map(ms => ms + 120)),
      wordCand(3, 195, sped),
    ], 211000);
    assert.equal(picked.wordSync, false);
    assert.equal(picked.lines[0].startMs, 15730);
  });

  check('Sweet Dreams: tanpa word-sync, pilih terdekat konsensus', () => {
    const base = [8450, 14000, 20000, 26000, 32000, 38000, 44000, 50000];
    const shifted = (d) => base.map(ms => ms + d);
    const picked = selectCandidate([
      lineCand(1, 217, shifted(-600)), // baris pertama 7.85
      lineCand(2, 217, shifted(-250)),
      lineCand(3, 217, shifted(0)),    // konsensus 8.45
      lineCand(4, 216, shifted(250)),
      lineCand(5, 217, shifted(540)),  // baris pertama 8.99
    ], 216933);
    assert.equal(picked.wordSync, false);
    assert.equal(picked.lines[0].startMs, 8450);
  });

  check('Back In Black & Lugu: word-sync durasi cocok tetap terpilih', () => {
    const base = [10000, 16000, 22000, 28000, 34000, 40000];
    const bib = selectCandidate([
      lineCand(1, 256, base),
      wordCand(2, 256, base.map(ms => ms + 60)),
      lineCand(3, 255, base.map(ms => ms - 200)),
    ], 256000);
    assert.equal(bib.wordSync, true);
    const lugu = selectCandidate([
      lineCand(1, 197, base),
      wordCand(2, 197, base.map(ms => ms - 50)),
    ], 197000);
    assert.equal(lugu.wordSync, true);
    assert.equal(lugu.lines[0].startMs, 9950);
  });
}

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

check('fallback bagian lambat mengisi jeda lebih penuh (~93%), jeda panjang tidak direntangkan', () => {
  const lines = prepareLines(parseLrc(
    '[00:24.75] Rindu di dada tak siapa yang tahu\n[00:31.30] Dinda jauh di sana\n[01:06.87] TNT watch me explode\n[01:20.85] I\'m dirty mean and mighty unclean\n',
  ));
  const rindu = lines[0];
  const sung = rindu.sungEndMs - rindu.startMs;
  assert.ok(sung > 5800 && sung < 6300, `Rindu dinyanyikan ${sung}ms dari jeda 6550ms`);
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
  assert.equal(store.offsetFor('uri-lain'), GLOBAL_BIAS_MIN_MS); // bias global dibatasi
  assert.equal(store.calibrate('uri-b', 50000, [10000, 14000]), null); // terlalu jauh
  const reloaded = new CalibrationStore(storage);
  assert.equal(reloaded.offsetFor('uri-a'), -400);
});

// --- Kata ditahan: highlight menetap, tidak loncat duluan ---
check('kata ditahan tetap aktif sampai start kata berikutnya + margin', () => {
  // "you" ditahan 1,8 dtk, baru "too" — selama suara "you" masih
  // terdengar, highlight tidak boleh pindah.
  const lines = prepareLines([{
    startMs: 10000, endMs: 14000, text: 'you too',
    words: [
      { text: 'you', startMs: 10000 },
      { text: 'too', startMs: 11800 },
    ],
  }]);
  const line = lines[0];
  assert.equal(line.words[0].held, true);
  assert.equal(line.words[0].durationMs, 1800);
  assert.equal(activeWordIndex(line, 10000), 0);
  assert.equal(activeWordIndex(line, 11000), 0);
  assert.equal(activeWordIndex(line, 11799), 0); // belum pindah
  assert.equal(activeWordIndex(line, 11800), 0); // tepat di start pun masih ditahan (margin)
  assert.equal(activeWordIndex(line, 11800 + WORD_HOLD_MARGIN_MS - 1), 0);
  assert.equal(activeWordIndex(line, 11800 + WORD_HOLD_MARGIN_MS), 1); // baru pindah
});

check('tanpa lead: posisi lirik = mentah + kalibrasi, you->too terjaga penuh', () => {
  assert.equal(LYRIC_LEAD_MS, 0);
  assert.equal(lyricPositionMs(10000), 10000);
  assert.equal(lyricPositionMs(10000, -300), 9700); // hanya kalibrasi
  // Countdown intro dan screen lagu habis memakai posisi mentah.
  assert.equal(countdownSeconds(160000, 149999), 11);
  assert.equal(isTrackEnded({ positionMs: 230900, durationMs: 231000, playing: true }), false);
  assert.equal(isTrackEnded({ positionMs: 231000, durationMs: 231000, playing: true }), true);
  // Kata ditahan: highlight pindah pada start too + margin penuh,
  // tidak lebih awal (tidak ada lead yang memajukan).
  const lines = prepareLines([{
    startMs: 10000, endMs: 14000, text: 'you too',
    words: [{ text: 'you', startMs: 10000 }, { text: 'too', startMs: 11800 }],
  }]);
  const line = lines[0];
  assert.equal(activeWordIndex(line, lyricPositionMs(11800 + WORD_HOLD_MARGIN_MS - 1)), 0);
  assert.equal(activeWordIndex(line, lyricPositionMs(11800 + WORD_HOLD_MARGIN_MS)), 1);
  // Kata pertama baris masuk tepat di start-nya, tidak lebih awal.
  assert.equal(activeWordIndex(line, lyricPositionMs(9999)), -1);
  assert.equal(activeWordIndex(line, lyricPositionMs(10000)), 0);
});

check('isian kata ditahan mengikuti durasi tahan, tidak selesai lebih awal', () => {
  const lines = prepareLines([{
    startMs: 0, endMs: 4000, text: 'you too',
    words: [{ text: 'you', startMs: 0 }, { text: 'too', startMs: 1800 }],
  }]);
  const line = lines[0];
  const mid = wordState(line, 900);
  assert.equal(mid.index, 0);
  assert.equal(mid.held, true);
  assert.ok(Math.abs(mid.progress - 0.5) < 0.01, `progres tengah ${mid.progress}`);
  const nearEnd = wordState(line, 1799);
  assert.equal(nearEnd.index, 0);
  assert.ok(nearEnd.progress < 1, 'isian belum 100% sebelum kata berikutnya mulai');
  const atStart = wordState(line, 1800);
  assert.equal(atStart.index, 0); // margin: "you" masih aktif di start "too"
  assert.ok(atStart.progress < 1);
  const next = wordState(line, 1800 + WORD_HOLD_MARGIN_MS);
  assert.equal(next.index, 1);
  assert.equal(WORD_CROSSFADE_MS, 240); // menyilang halus, bukan potong kasar
});

check('fallback: kata akhir frasa & vokal panjang dapat alokasi lebih besar', () => {
  assert.equal(isLongVowelWord('you'), true);
  assert.equal(isLongVowelWord('too,'), true);
  assert.equal(isLongVowelWord('cat'), false);
  const words = distributeWords('stay with you, hold on tight', 6000);
  const dur = (i) => (words[i + 1] ? words[i + 1].startOffsetMs : 6000) - words[i].startOffsetMs;
  // "you," akhir frasa + vokal panjang: jauh lebih lama dari kata pendek "with"
  assert.ok(dur(2) > dur(1) * 2, `you ${dur(2)}ms vs with ${dur(1)}ms`);
  // kata terakhir baris tetap yang paling ditahan
  assert.ok(dur(words.length - 1) > dur(3));
  // prepareLines menandai kata akhir frasa fallback sebagai held
  const lines = prepareLines(parseLrc(
    '[00:10.00] stay with you, hold on tight now\n[00:16.00] next line here\n',
  ));
  const youWord = lines[0].words.find(w => w.text === 'you,');
  assert.ok(youWord.durationMs > 600, `durasi you ${youWord.durationMs}ms`);
  assert.equal(youWord.held, true);
});


// --- Lagu di luar playlist: judul bersih, artis utama, plain, sped-up ---
check('judul bersih membuang penanda versi', () => {
  assert.equal(cleanTrackTitle('Dinda - Versi Sped Up'), 'Dinda');
  assert.equal(cleanTrackTitle('Sweet Dreams (Are Made of This) - 2005 Remaster'),
    'Sweet Dreams (Are Made of This)');
  assert.equal(cleanTrackTitle('Lagu (feat. Orang)'), 'Lagu');
  assert.equal(cleanTrackTitle('Lagu - Live at Jakarta'), 'Lagu');
  assert.equal(cleanTrackTitle('Disarankan di Bandung'), 'Disarankan di Bandung');
  assert.equal(detectVersion('Dinda - Versi Sped Up'), 'sped-up');
  assert.equal(detectVersion('X - 2005 Remaster'), 'remaster');
  assert.equal(detectVersion('Dinda'), null);
});

check('artis utama + varian pencarian judul bersih', () => {
  assert.equal(primaryArtist('Dongker, Jason Ranti'), 'Dongker');
  assert.equal(primaryArtist('A feat. B'), 'A');
  const variants = searchVariants({
    name: 'Dinda - Versi Sped Up', artist: 'MASDO, Orang Lain',
  });
  assert.deepEqual(variants[0], { artist: 'MASDO, Orang Lain', title: 'Dinda - Versi Sped Up' });
  assert.ok(variants.some(v => v.artist === 'MASDO' && v.title === 'Dinda'));
  // tanpa duplikat
  assert.equal(new Set(variants.map(v => v.artist + v.title)).size, variants.length);
});

check('lirik polos tetap ditampilkan mengikuti durasi', () => {
  const lines = plainLyricsToLines('baris satu\n\nbaris dua\n[Chorus]\nbaris tiga', 180000);
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startMs < lines[1].startMs && lines[1].startMs < lines[2].startMs);
  assert.ok(lines[2].startMs < 180000);
  const picked = selectCandidate([
    { id: 1, duration: 180, plainLyrics: 'satu\ndua\ntiga' },
  ], 180000);
  assert.equal(picked.plain, true);
  assert.equal(picked.lines.length, 3);
});

check('sped-up memakai timing versi asli yang diskalakan', () => {
  const original = {
    id: 1, duration: 211, trackName: 'Dinda', hasWordSync: false,
    syncedLyrics: '[00:15.73] Apa kabar Dinda\n[03:10.00] baris akhir',
  };
  const picked = selectCandidate([original], 195000, { version: 'sped-up' });
  assert.ok(Math.abs(picked.scaled - 195 / 211) < 0.001);
  assert.equal(picked.lines[0].startMs, Math.round(15730 * 195 / 211));
  assert.ok(picked.lines[1].startMs < 195000);
  // lagu versi asli tidak diskalakan
  const unscaled = selectCandidate([original], 211000, { version: null });
  assert.equal(unscaled.lines[0].startMs, 15730);
  assert.equal(unscaled.scaled, undefined);
  // kandidat yang memang versi sped-up tidak diskalakan dua kali
  const spedCand = { ...original, duration: 211, trackName: 'Dinda - Versi Sped Up' };
  const notTwice = selectCandidate([spedCand], 195000, { version: 'sped-up' });
  assert.equal(notTwice.scaled, undefined);
  assert.deepEqual(scaleLines([{ startMs: 1000, endMs: 2000, text: 'x', words: [{ text: 'x', startMs: 1000 }] }], 0.5)[0].words[0].startMs, 500);
});

check('hasil gagal tidak di-cache, jeda coba-ulang melambat', () => {
  assert.equal(shouldCacheLyrics(null), false);
  assert.equal(shouldCacheLyrics({ lines: [] }), false);
  assert.equal(shouldCacheLyrics({ lines: [{ text: 'halo' }] }), true);
  assert.ok(lyricsRetryDelayMs(0) < lyricsRetryDelayMs(1));
  assert.ok(lyricsRetryDelayMs(99) <= 60000);
});

await (async () => {
  // fetchLyrics mencoba judul bersih + artis utama bila judul persis kosong
  const urls = [];
  const fakeFetch = async (url) => {
    urls.push(decodeURIComponent(url));
    if (url.includes('track_name=Dinda&') || url.includes('track_name=Dinda%')) {
      return {
        ok: true,
        json: async () => url.includes('/search')
          ? [{ id: 7, duration: 211, trackName: 'Dinda', hasWordSync: false,
               syncedLyrics: '[00:15.73] Apa kabar Dinda\n[00:19.16] Lama tak jumpa' }]
          : { id: 7, duration: 211, trackName: 'Dinda', hasWordSync: false,
              syncedLyrics: '[00:15.73] Apa kabar Dinda\n[00:19.16] Lama tak jumpa' },
      };
    }
    return { ok: false, json: async () => ({}) };
  };
  const picked = await fetchLyrics(
    { name: 'Dinda - Versi Sped Up', artist: 'MASDO, Orang', durationMs: 195000 },
    fakeFetch,
  );
  assert.ok(urls.some(u => u.includes('track_name=Dinda') && u.includes('artist_name=MASDO')),
    'mencoba judul bersih + artis utama: ' + urls.join(' | '));
  assert.ok(picked && picked.lines.length === 2);
  assert.ok(picked.scaled, 'timing versi asli diskalakan ke durasi sped-up');
  passed++;
  console.log('ok - fetchLyrics judul bersih + skala sped-up');
})();

check('empat belas scene brutalism + palet kontras terbaca', () => {
  assert.equal(SCENE_NAMES.length, 14);
  assert.deepEqual(SCENE_NAMES, ['tunggal', 'marquee', 'koran', 'duet',
    'karaoke', 'vinyl', 'inisial', 'typewriter', 'terowongan', 'ghost',
    'dinding', 'stiker', 'gradien', 'tumpuk']);
  // Rotasi per baris adil: 14 baris berurutan = semua scene kebagian,
  // seed berapa pun.
  for (const seed of [0, 3, 13]) {
    const seen = new Set(Array.from({ length: 14 },
      (_, i) => SCENE_NAMES[(i + seed) % SCENE_NAMES.length]));
    assert.equal(seen.size, 14);
  }
  for (const p of PALETTES) {
    assert.ok(p.accents.length >= 3);
    for (const a of p.accents) assert.ok(['#0a0a0a', '#ffffff'].includes(contrastInk(a)));
  }
  assert.equal(paletteFor(0, 0), PALETTES[0]);
  assert.equal(paletteFor(8, 0), PALETTES[0]);
  assert.equal(contrastInk('#ffe600'), '#0a0a0a');
  assert.equal(contrastInk('#0018d8'), '#ffffff');
});

// --- Word-sync degenerat (kasus asli ABBA "Lay All Your Love On Me") ---
check('word-sync degenerat ABBA didistribusi ulang mengikuti rentang baris', () => {
  // Kandidat LRCLIB id 7546066: baris 37160..40800 tapi semua kata
  // selesai dalam 643 ms; baris berikutnya 9 kata dalam 216 ms.
  const abba = {
    startMs: 37160, endMs: 40800, text: "I wasn't jealous before we met",
    words: [['I', 37160], ["wasn't", 37177], ['jealous', 37274],
      ['before', 37397], ['we', 37592], ['met', 37803]]
      .map(([text, startMs]) => ({ text, startMs })),
  };
  const next = {
    startMs: 40800, endMs: 44500, text: 'Now every woman I see is a potential threat',
    words: ['Now', 'every', 'woman', 'I', 'see', 'is', 'a', 'potential', 'threat']
      .map((text, i) => ({ text, startMs: 40800 + i * 27 })),
  };
  assert.equal(isDegenerateWordLine(abba), true);
  assert.equal(isDegenerateWordLine(next), true);
  const prepared = prepareLines([abba, next]);
  const w = prepared[0].words;
  assert.equal(w[0].startMs, 37160);
  assert.equal(prepared[0].sungEndMs, 40800);
  // kata terakhir tidak lagi mulai di 37803 dan ditahan 3 detik
  assert.ok(w[w.length - 1].startMs > 39000, `met mulai ${w[w.length - 1].startMs}`);
  assert.ok(w[w.length - 1].durationMs < 1200);
  // di tengah baris highlight masih di tengah, bukan sudah di kata terakhir
  assert.ok(activeWordIndex(prepared[0], 39000) < w.length - 1);
  for (let i = 1; i < w.length; i++) assert.ok(w[i].startMs > w[i - 1].startMs);
  // baris 9 kata/216 ms juga menyebar mengikuti rentangnya
  const w2 = prepared[1].words;
  assert.ok(w2[w2.length - 1].startMs > 42500);
});

check('word-sync sehat tidak disentuh deteksi degenerat', () => {
  // T.N.T. "watch" ditahan 1656 ms: phrasing asli, bukan degenerat.
  const tnt = {
    startMs: 66930, endMs: 69596, text: 'TNT, watch me explode',
    words: [['TNT,', 66930], ['watch', 67226], ['me', 68882], ['explode', 69262]]
      .map(([text, startMs]) => ({ text, startMs })),
  };
  assert.equal(isDegenerateWordLine(tnt), false);
  const prepared = prepareLines([tnt]);
  assert.deepEqual(prepared[0].words.map(w => w.startMs), [66930, 67226, 68882, 69262]);
  // baris pendek/cepat wajar dan baris <4 kata tidak ditandai
  assert.equal(isDegenerateWordLine({
    startMs: 0, endMs: 1200, text: 'one two three four',
    words: [0, 200, 400, 600].map((startMs, i) => ({ text: 'w' + i, startMs })),
  }), false);
  assert.equal(isDegenerateWordLine({
    startMs: 0, endMs: 4000, text: 'you too',
    words: [{ text: 'you', startMs: 0 }, { text: 'too', startMs: 300 }],
  }), false);
});

check('kandidat mayoritas degenerat setara line-only dalam pemilihan', () => {
  const fmt = (ms) => {
    const m = Math.floor(ms / 60000);
    const s = ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
    return `[${String(m).padStart(2, '0')}:${s}]`;
  };
  const texts = ['satu dua tiga empat lima', 'enam tujuh delapan sembilan sepuluh',
    'sebelas duabelas tigabelas empatbelas limabelas', 'enambelas tujuhbelas delapanbelas sembilanbelas duapuluh'];
  const base = [10000, 16000, 22000, 28000];
  const lrc = (starts) => starts.map((ms, i) => `${fmt(ms)} ${texts[i]}`).join('\n');
  // word-sync degenerat: semua kata runtuh di 200 ms pertama tiap baris
  const degenFile = (starts) => 'lines:\n' + starts.map((ms, i) =>
    `  - text: "${texts[i]}"\n    start_ms: ${ms}\n    end_ms: ${ms + 4000}\n    words:\n` +
    texts[i].split(' ').map((w, wi) => `      - text: "${w}"\n        start_ms: ${ms + wi * 50}`).join('\n'),
  ).join('\n');
  const degen = {
    id: 7546066, duration: 240, hasWordSync: true,
    syncedLyrics: lrc(base.map(ms => ms + 300)),
    lyricsfile: degenFile(base.map(ms => ms + 300)),
  };
  const lineCand = (id, starts) => ({ id, duration: 240, hasWordSync: false, syncedLyrics: lrc(starts) });
  // Tanpa bonus word-sync, kandidat per-baris yang tepat konsensus menang
  // atas kandidat degenerat yang bergeser 300 ms.
  const picked = selectCandidate(
    [degen, lineCand(1, base), lineCand(2, base.map(ms => ms + 20))], 240000);
  assert.equal(picked.wordSync, false);
  assert.ok(picked.lines[0].startMs <= 10020, 'yang menang kandidat per-baris konsensus');
  // Sendirian pun ia tidak mengaku word-sync, tapi barisnya tetap
  // terdistribusi ulang terbaca, bukan highlight membeku.
  const alone = selectCandidate([degen], 240000);
  assert.equal(alone.wordSync, false);
  assert.equal(alone.degenerateLines, 4);
  const prepared = prepareLines(alone.lines);
  assert.ok(prepared[0].words[4].startMs > prepared[0].startMs + 2000);
  // Campuran: separuh degenerat bukan mayoritas — word-sync sehat tetap
  // diakui, baris degenerat saja yang dibuang timestamp katanya.
  const mixed = sanitizeWordLines([
    { startMs: 0, endMs: 4000, text: texts[0], words: texts[0].split(' ').map((text, i) => ({ text, startMs: i * 50 })) },
    { startMs: 6000, endMs: 10000, text: texts[1], words: texts[1].split(' ').map((text, i) => ({ text, startMs: 6000 + i * 800 })) },
  ]);
  assert.equal(mixed.degenerate, 1);
  assert.equal(mixed.lines[0].words, null);
  assert.ok(mixed.lines[1].words.length === 5);
});

// --- Regresi 2026-12-25: highlight loncat + lirik tidak terganti ---
check('bias global positif tidak memajukan lagu belum terkalibrasi', () => {
  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const store = new CalibrationStore(storage);
  // Kalibrasi +800 ms di lagu A (jam tertinggal di lagu itu).
  assert.equal(store.calibrate('uri-a', 9200, [10000, 14000]), 800);
  assert.equal(store.offsetFor('uri-a'), 800); // per lagu tetap berlaku
  assert.equal(store.offsetFor('uri-dinda'), 0); // lagu lain TIDAK dimajukan
});

check('bias global negatif besar tidak menyeret lagu baru tertinggal (Baby Doll)', () => {
  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const store = new CalibrationStore(storage);
  // Kalibrasi lagu-lagu lain semuanya sekitar -2 dtk.
  store.calibrate('uri-a', 12000, [10000, 14000]);
  store.calibrate('uri-b', 11800, [10000, 14000]);
  store.calibrate('uri-c', 12200, [10000, 14000]);
  assert.equal(store.offsetFor('uri-a'), -2000); // per lagu tetap utuh
  // Lagu belum-terkalibrasi (Baby Doll) hanya ditahan maks 300 ms,
  // bukan 2 dtk tertinggal dari vokal.
  assert.equal(store.offsetFor('spotify:track:525sHGS4t4GYsFvD3TDWHZ'), GLOBAL_BIAS_MIN_MS);
});

check('snapshot beku melewati durasi: anchor ulang, tidak membeku di lagu-habis (Baby Doll)', () => {
  const t0 = 1_798_182_144_123; // timestamp snapshot live Baby Doll
  const snap = {
    uri: 'spotify:track:525sHGS4t4GYsFvD3TDWHZ', progressMs: 0,
    timestampMs: t0, isPlaying: true, durationMs: 208000,
  };
  const clock = new SyncClock();
  // Saat laporan: snapshot berumur ~108,9 dtk, posisi ekstrapolasi
  // ~108,9 dtk (interlude), belum basi.
  clock.ingest({ ...snap, receivedAtMs: t0 + 108861 }, t0 + 108861);
  assert.equal(clock.positionMs(t0 + 108861), 108861);
  assert.equal(clock.stale, false);
  // Snapshot identik terus datang sesudah lagu seharusnya habis
  // (umur 218 dtk > durasi 208 dtk) tapi status tetap PLAYING:
  // epoch lama terbukti bukan posisi asli. Anchor ulang provisional
  // dari progress, posisi bergerak lagi, bukan membeku di durasi.
  const ev = clock.ingest({ ...snap, receivedAtMs: t0 + 218096 }, t0 + 218096);
  assert.equal(ev.stale, true);
  assert.equal(ev.snapped, true);
  assert.equal(clock.provisional, true);
  assert.equal(clock.positionMs(t0 + 218096), 0);
  assert.equal(clock.positionMs(t0 + 219096), 1000);
  // Snapshot segar berikutnya melompatkan ke posisi sebenarnya.
  const ev2 = clock.ingest({
    ...snap, progressMs: 30000, timestampMs: t0 + 219000,
    receivedAtMs: t0 + 219100,
  }, t0 + 219100);
  assert.equal(ev2.snapped, true);
  assert.ok(Math.abs(clock.positionMs(t0 + 219100) - 30100) < 50);
});

check('snapshot beku: offset jam dari waktu server respons, snap lompat ke baris dinyanyikan', () => {
  const t0 = 1_798_182_144_123;
  // Snapshot Baby Doll beku: progress 0, timestamp 108,9 dtk tua.
  // Timestamp-nya tidak layak sampel offset; waktu server respons
  // (header Date) yang dipakai, +500 ms titik tengah presisi detik.
  const frozen = {
    uri: 'spotify:track:525sHGS4t4GYsFvD3TDWHZ', progressMs: 0,
    timestampMs: t0, sentAtMs: t0 + 108500, receivedAtMs: t0 + 108861,
    serverNowMs: t0 + 108000, isPlaying: true, durationMs: 208000,
  };
  assert.equal(offsetSampleServerMs(frozen), t0 + 108500);
  // Timestamp snapshot adalah cap perubahan state, bukan waktu
  // respons: walau masih "segar" (<30 dtk) ia tidak dipakai sampel
  // offset bila serverNowMs ada. Tanpa serverNowMs, timestamp
  // jadi fallback (estimator yang menilai kelayakannya).
  const fresh = { ...frozen, timestampMs: t0 + 108700 };
  assert.equal(offsetSampleServerMs(fresh), t0 + 108500);
  assert.equal(offsetSampleServerMs({ ...fresh, serverNowMs: undefined }), t0 + 108700);
  // Estimator menerima sampel beku itu dan mengoreksi skew jam:
  // jam client 2 dtk di belakang server -> offset ~+2 dtk terdeteksi
  // bertahap (dibatasi 150 ms/sampel), bukan ditolak selamanya.
  const est = new ClockOffsetEstimator();
  const clientSkew = -2000;
  for (let i = 0; i < 20; i++) {
    const sent = t0 + 108500 + i * 500 + clientSkew;
    est.addSample({
      sentMs: sent, receivedMs: sent + 361,
      serverMs: offsetSampleServerMs({
        ...frozen, sentAtMs: sent, receivedAtMs: sent + 361,
        serverNowMs: t0 + 108000 + i * 500,
      }),
    });
  }
  assert.ok(est.offsetMs > 1500, `offset terkoreksi ${est.offsetMs}ms`);

  // Aturan pemilik: "Kalau lirik tertinggal, lompat ke baris yang
  // sedang dinyanyikan." Posisi tepercaya baru yang 8,6 dtk di depan
  // ekstrapolasi lama -> snap seketika (bukan merayap, bukan tunggu
  // baris berikutnya), frame yang sama sudah di baris bridge.
  const clock = new SyncClock();
  clock.ingest(frozen, t0 + 108861);
  assert.equal(clock.positionMs(t0 + 108861), 108861); // interlude
  const lines = prepareLines([
    { startMs: 85100, endMs: null, text: 'Lalu kau kutinggal pergi', words: null },
    { startMs: 116860, endMs: null, text: 'Kuingin kau rasakan', words: null },
    { startMs: 120000, endMs: null, text: 'Apa yang dulu kau lakukan', words: null },
  ]);
  assert.notEqual(lineState(lines, clock.positionMs(t0 + 108861)).phase, 'active');
  // Selisih 8,6 dtk (>5 dtk) diperlakukan seek/outlier: poll segar
  // pertama ditahan, poll kedua yang sepakat (350 ms kemudian)
  // langsung LOMPAT — bukan merayap mengejar, bukan menunggu baris
  // berikutnya. Selisih 600 ms-5 dtk snap pada poll pertama juga.
  const trusted = {
    ...frozen, progressMs: 117500, timestampMs: t0 + 108861,
    receivedAtMs: t0 + 108861,
  };
  clock.ingest(trusted, t0 + 108861);
  const ev = clock.ingest({
    ...trusted, progressMs: 117850, timestampMs: t0 + 109211,
    receivedAtMs: t0 + 109211,
  }, t0 + 109211);
  assert.equal(ev.seeked, true);
  assert.equal(clock.positionMs(t0 + 109211), 117850);
  const st = lineState(lines, clock.positionMs(t0 + 109211));
  assert.equal(st.phase, 'active');
  assert.equal(lines[st.index].text, 'Kuingin kau rasakan');
});

check('offset jam tidak melompat mendadak antar sampel', () => {
  const est = new ClockOffsetEstimator();
  est.addSample({ sentMs: 0, receivedMs: 400, serverMs: 248 }); // offset ~0
  const before = est.offsetMs;
  // Sampel berikutnya mengklaim offset +2 dtk: hanya boleh bergerak 150 ms.
  est.addSample({ sentMs: 1000, receivedMs: 1400, serverMs: 3248 });
  assert.ok(est.offsetMs - before <= 150, `lompatan offset ${est.offsetMs - before}ms`);
});

check('fallback: start kata selain pertama tidak lebih awal dari estimasi frasa', () => {
  const lines = prepareLines(parseLrc(
    '[00:10.00] i will always love you too tonight\n[00:16.00] next line here now\n'));
  // Lagu ini lambat (jeda 6 dtk / 9 suku kata): isi jeda 92%, distribusi
  // adaptif tempo lambat — acuan estimasi frasanya yang itu.
  const raw = distributeWords('i will always love you too tonight', 6000 * 0.92,
    { msPerSyllable: 650 });
  lines[0].words.forEach((w, i) => {
    assert.ok(w.startMs >= 10000 + raw[i].startOffsetMs,
      `kata ${w.text} mulai ${w.startMs}, estimasi ${10000 + raw[i].startOffsetMs}`);
    if (i > 0) assert.ok(w.startMs > lines[0].words[i - 1].startMs);
  });
  // kata "you" dapat waktu tahan ekstra sebelum "too"
  const you = lines[0].words.find(w => w.text === 'you');
  assert.ok(you.durationMs > 500, `durasi you fallback ${you.durationMs}ms`);
});

await (async () => {
  const tick = () => new Promise(r => setTimeout(r, 0));
  const bib = { uri: 'spotify:track:08mG3Y1vljYA6bvDt4Wqkj', name: 'Back In Black', artist: 'AC/DC', durationMs: 256000, progressMs: 50000, timestampMs: 1000, isPlaying: true };
  const dindaPaused = { uri: 'spotify:track:0YxZwR2nJViImRcbNpDQDj', name: 'Dinda', artist: 'MASDO', durationMs: 211000, progressMs: 43743, timestampMs: 2000, isPlaying: false };
  const lyricFor = (text) => ({ lines: [{ startMs: 1000, endMs: 5000, text, words: null }], wordSync: false });

  // 1) Back In Black -> Dinda saat PAUSE: lirik wajib terganti.
  {
    const ctrl = new TrackController({
      fetchLyricsFn: async (t) => lyricFor(t.name === 'Dinda' ? 'Apa kabar Dinda' : 'Back in black'),
    });
    assert.equal(ctrl.handleSnapshot(bib), true);
    await tick(); await tick();
    assert.equal(ctrl.currentLines[0].text, 'Back in black');
    assert.equal(ctrl.handleSnapshot(dindaPaused), true);
    // lirik lama hilang seketika, bukan menunggu fetch
    assert.equal(ctrl.currentLines, null);
    assert.equal(ctrl.lyricsStatus, 'loading');
    await tick(); await tick();
    assert.equal(ctrl.currentTrack.name, 'Dinda');
    assert.equal(ctrl.currentLines[0].text, 'Apa kabar Dinda');
    passed++; console.log('ok - Back In Black -> Dinda saat pause mengganti lirik');
  }

  // 2) Fetch lagu lama yang lambat tidak menimpa lagu baru.
  {
    let resolveBib;
    const ctrl = new TrackController({
      fetchLyricsFn: (t) => t.name === 'Dinda'
        ? Promise.resolve(lyricFor('Apa kabar Dinda'))
        : new Promise(r => { resolveBib = () => r(lyricFor('Back in black')); }),
    });
    ctrl.handleSnapshot(bib);
    ctrl.handleSnapshot(dindaPaused);
    await tick(); await tick();
    assert.equal(ctrl.currentLines[0].text, 'Apa kabar Dinda');
    resolveBib(); // fetch Back In Black baru selesai belakangan
    await tick(); await tick();
    assert.equal(ctrl.currentTrack.name, 'Dinda');
    assert.equal(ctrl.currentLines[0].text, 'Apa kabar Dinda');
    passed++; console.log('ok - fetch lambat lagu lama tidak menimpa lagu baru');
  }

  // 3) Fetch gagal -> missing + retry terjadwal; retry lagu lama batal.
  {
    const timers = [];
    let calls = 0;
    const ctrl = new TrackController({
      fetchLyricsFn: async (t) => {
        calls++;
        if (t.name === 'Dinda' && calls < 3) throw new Error('jaringan');
        return lyricFor(t.name);
      },
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => {},
    });
    ctrl.handleSnapshot(dindaPaused);
    await tick(); await tick();
    assert.equal(ctrl.lyricsStatus, 'missing');
    assert.equal(timers.length, 1);
    timers[0].fn(); // retry pertama gagal lagi
    await tick(); await tick();
    assert.equal(ctrl.lyricsStatus, 'missing');
    timers[1].fn(); // retry kedua berhasil
    await tick(); await tick();
    assert.equal(ctrl.lyricsStatus, 'ready');
    assert.equal(ctrl.currentLines[0].text, 'Dinda');
    passed++; console.log('ok - fetch lirik gagal dicoba ulang sampai berhasil');
  }

  // 4) Snapshot kosong lalu lagu yang sama kembali: lirik dimuat ulang.
  {
    let fetches = 0;
    const ctrl = new TrackController({
      fetchLyricsFn: async (t) => { fetches++; return lyricFor(t.name); },
    });
    ctrl.handleSnapshot(bib);
    await tick(); await tick();
    assert.equal(ctrl.currentLines[0].text, 'Back In Black');
    assert.equal(ctrl.handleNoTrack(), true);
    assert.equal(ctrl.currentTrack, null);
    assert.equal(ctrl.handleSnapshot(bib), true); // dianggap ganti lagu lagi
    await tick(); await tick();
    assert.equal(ctrl.currentLines[0].text, 'Back In Black');
    passed++; console.log('ok - snapshot kosong mereset identitas lagu');
  }

  // 5) Poller: tidak ada poll paralel, trigger saat jalan = susulan,
  //    urutan respons tidak terbalik, error tidak menghentikan jadwal.
  {
    const order = [];
    let releaseFirst;
    let call = 0;
    const timers = [];
    const poller = createPoller(async () => {
      call++;
      const mine = call;
      order.push('start' + mine);
      if (mine === 1) await new Promise(r => { releaseFirst = r; });
      if (mine === 2) throw new Error('poll gagal');
      order.push('end' + mine);
    }, 1000, {
      setTimeout: (fn, ms) => { timers.push(fn); return timers.length; },
      clearTimeout: () => {},
    });
    poller.start();
    poller.triggerNow(); // saat poll 1 jalan: digabung, bukan paralel
    poller.triggerNow();
    assert.deepEqual(order, ['start1']);
    releaseFirst();
    await tick(); await tick();
    // poll susulan (ke-2) jalan setelah poll 1 selesai, errornya tidak
    // membunuh penjadwal: timer berikutnya tetap dipasang.
    assert.deepEqual(order, ['start1', 'end1', 'start2']);
    assert.equal(timers.length, 1);
    timers[0]();
    await tick(); await tick();
    assert.deepEqual(order, ['start1', 'end1', 'start2', 'start3', 'end3']);
    poller.stop();
    passed++; console.log('ok - poller anti tumpang-tindih + tahan error');
  }

  // 6) Lagu habis: posisi mencapai durasi -> screen penutup; pause di
  //    tengah bukan lagu habis; histeresis tidak berkedip di ujung.
  {
    assert.equal(isTrackEnded({ positionMs: 256000, durationMs: 256000, playing: true }), true);
    assert.equal(isTrackEnded({ positionMs: 255000, durationMs: 256000, playing: true }), false);
    assert.equal(isTrackEnded({ positionMs: 50000, durationMs: 256000, playing: false }), false);
    const ctrl = new TrackController({ fetchLyricsFn: async (t) => lyricFor(t.name) });
    ctrl.handleSnapshot({ ...bib, progressMs: 255500, isPlaying: true });
    await tick(); await tick();
    assert.equal(ctrl.endedTrack, null); // belum habis
    ctrl.notePlayback(256000, true); // posisi mencapai durasi
    assert.equal(ctrl.endedTrack.name, 'Back In Black');
    assert.equal(ctrl.endedTrack.artist, 'AC/DC');
    ctrl.notePlayback(255200, true); // koreksi drift kecil: tidak berkedip
    assert.equal(ctrl.endedTrack.name, 'Back In Black');
    passed++; console.log('ok - lagu habis saat posisi mencapai durasi');
  }

  // 7) Playback berhenti di akhir (pause di ujung) -> screen penutup;
  //    pause di tengah tidak memicu.
  {
    const ctrl = new TrackController({ fetchLyricsFn: async (t) => lyricFor(t.name) });
    ctrl.handleSnapshot(dindaPaused); // pause 43743/211000: tengah lagu
    await tick(); await tick();
    assert.equal(ctrl.endedTrack, null);
    ctrl.handleSnapshot({ ...dindaPaused, progressMs: 210800, isPlaying: false });
    assert.equal(ctrl.endedTrack.name, 'Dinda');
    // Spotify mereset progress ke 0 saat antrean selesai: screen
    // penutup tetap tampil, bukan kembali ke lirik/pesan kosong.
    ctrl.handleSnapshot({ ...dindaPaused, progressMs: 0, isPlaying: false });
    assert.equal(ctrl.endedTrack.name, 'Dinda');
    passed++; console.log('ok - berhenti di akhir memicu screen penutup, pause tengah tidak');
  }

  // 8) Snapshot kosong sesudah lagu selesai -> screen penutup tetap;
  //    snapshot kosong di tengah lagu -> bukan lagu habis.
  {
    const ctrl = new TrackController({ fetchLyricsFn: async (t) => lyricFor(t.name) });
    ctrl.handleSnapshot({ ...bib, progressMs: 254800, isPlaying: true });
    await tick(); await tick();
    ctrl.notePlayback(254900, true); // 1,1 dtk sebelum habis, masih playing
    assert.equal(ctrl.endedTrack, null);
    assert.equal(ctrl.handleNoTrack(), true); // 204 sesudah selesai
    assert.equal(ctrl.currentTrack, null);
    assert.equal(ctrl.endedTrack.name, 'Back In Black');
    assert.equal(ctrl.handleNoTrack(), false); // kosong lagi: tetap tampil
    assert.equal(ctrl.endedTrack.name, 'Back In Black');

    const mid = new TrackController({ fetchLyricsFn: async (t) => lyricFor(t.name) });
    mid.handleSnapshot(bib); // playing di 50000/256000
    await tick(); await tick();
    mid.notePlayback(51000, true);
    mid.handleNoTrack(); // Spotify dihentikan di tengah lagu
    assert.equal(mid.endedTrack, null);
    passed++; console.log('ok - snapshot kosong sesudah selesai mempertahankan screen penutup');
  }

  // 9) Lagu berikutnya mulai -> screen penutup langsung lepas ke lirik
  //    lagu baru; replay/seek mundur lagu yang sama -> kembali lirik.
  {
    const ctrl = new TrackController({
      fetchLyricsFn: async (t) => lyricFor(t.name === 'Dinda' ? 'Apa kabar Dinda' : 'Back in black'),
    });
    ctrl.handleSnapshot({ ...bib, progressMs: 256000, isPlaying: false });
    await tick(); await tick();
    assert.equal(ctrl.endedTrack.name, 'Back In Black');
    assert.equal(ctrl.handleSnapshot(dindaPaused), true); // lagu berikutnya
    assert.equal(ctrl.endedTrack, null);
    await tick(); await tick();
    assert.equal(ctrl.currentLines[0].text, 'Apa kabar Dinda');

    // Replay lagu yang sama dari screen penutup.
    ctrl.handleSnapshot({ ...dindaPaused, progressMs: 211000, isPlaying: false });
    assert.equal(ctrl.endedTrack.name, 'Dinda');
    ctrl.notePlayback(3000, true); // diputar lagi dari awal
    assert.equal(ctrl.endedTrack, null);
    // Seek mundur saat pause juga kembali ke lirik.
    ctrl.handleSnapshot({ ...dindaPaused, progressMs: 210900, isPlaying: false });
    assert.equal(ctrl.endedTrack.name, 'Dinda');
    ctrl.handleSnapshot({ ...dindaPaused, progressMs: 120000, isPlaying: false });
    assert.equal(ctrl.endedTrack, null);
    passed++; console.log('ok - lagu berikutnya/replay/seek mundur melepas screen penutup');
  }

  // 10) Margin tahan diskalakan durasi kata: tempo cepat kata pendek
  //     margin kecil (tidak tertinggal), kata panjang margin penuh.
  {
    assert.equal(wordHoldMarginMs({ durationMs: 160 }), 40);
    assert.equal(wordHoldMarginMs({ durationMs: 1000 }), WORD_HOLD_MARGIN_MS);
    assert.equal(wordHoldMarginMs({ durationMs: 0 }), 0);
    const lines = prepareLines([{
      startMs: 0, endMs: 1000, text: 'fast words here now',
      words: [
        { text: 'fast', startMs: 0 }, { text: 'words', startMs: 160 },
        { text: 'here', startMs: 320 }, { text: 'now', startMs: 480 },
      ],
    }]);
    // kata berikutnya durasi 160 ms: pindah di start+40, bukan +70
    assert.equal(activeWordIndex(lines[0], 199), 0);
    assert.equal(activeWordIndex(lines[0], 200), 1);
    passed++; console.log('ok - margin tahan diskalakan durasi kata (tempo cepat)');
  }

  // 11) Fallback adaptif tempo: lagu cepat bobot lebih rata (kata
  //     terakhir tidak ditahan berlebihan), lagu lambat kata terakhir
  //     ditahan lama dan awal frasa cepat.
  {
    assert.equal(tempoSlowness(220), 0);
    assert.equal(tempoSlowness(650), 1);
    const text = 'stay with you hold on tight tonight';
    const fast = distributeWords(text, 2800, { msPerSyllable: 240 });
    const slow = distributeWords(text, 2800, { msPerSyllable: 620 });
    const lastDur = (ws) => 2800 - ws[ws.length - 1].startOffsetMs;
    assert.ok(lastDur(slow) > lastDur(fast) * 1.15,
      `lambat ${lastDur(slow)} vs cepat ${lastDur(fast)}`);
    assert.ok(fast[1].startOffsetMs > slow[1].startOffsetMs,
      'attack lagu lambat lebih curam dari lagu cepat');
    // prepareLines: jeda sama, lagu lambat mengisi jeda lebih penuh
    const mk = (gap) => prepareLines(parseLrc(
      `[00:00.00] satu dua tiga empat\n[00:${String(gap).padStart(2, '0')}.00] lima enam tujuh delapan\n[00:${String(gap * 2).padStart(2, '0')}.00] sembilan sepuluh sebelas\n`,
    ));
    const slowLines = mk(6); // 6000ms / ~7 suku kata = lambat
    const fastLines = mk(2); // 2000ms / ~7 suku kata = cepat
    const fill = (l) => (l.sungEndMs - l.startMs) / (l.nextStartMs - l.startMs);
    assert.ok(fill(slowLines[0]) > fill(fastLines[0]),
      `isi jeda lambat ${fill(slowLines[0])} vs cepat ${fill(fastLines[0])}`);
    passed++; console.log('ok - fallback distribusi kata adaptif tempo lagu');
  }

  // 12) Interval poll adaptif + latensi deteksi simulasi.
  {
    assert.equal(pollIntervalFor({ playing: true, remainingMs: 60000 }), 500);
    assert.equal(pollIntervalFor({ playing: true, remainingMs: 3000 }), 350);
    assert.equal(pollIntervalFor({ playing: false }), 1000);
    assert.equal(pollIntervalFor({ stale: true }), 350);
    assert.equal(pollIntervalFor({ nonMusic: true }), 350);
    // Simulasi: ganti lagu terjadi acak di antara poll, fetch 300 ms.
    // Interval 500 -> deteksi maks 800 ms, rata-rata 550 ms
    // (interval lama 1000 -> maks 1300, rata-rata 800).
    const fetchMs = 300;
    let maxNew = 0, sumNew = 0, maxOld = 0, sumOld = 0;
    for (let i = 0; i < 1000; i++) {
      const at = (i / 1000) * 1000; // titik ganti dalam siklus 1 dtk
      const waitNew = (500 - (at % 500)) % 500;
      const waitOld = (1000 - at) % 1000;
      maxNew = Math.max(maxNew, waitNew + fetchMs); sumNew += waitNew + fetchMs;
      maxOld = Math.max(maxOld, waitOld + fetchMs); sumOld += waitOld + fetchMs;
    }
    assert.ok(maxNew <= 800 && sumNew / 1000 <= 560, `baru maks ${maxNew} rata ${sumNew / 1000}`);
    assert.ok(maxOld >= 1290 && sumOld / 1000 >= 790, `lama maks ${maxOld} rata ${sumOld / 1000}`);
    console.log(`   latensi deteksi simulasi: maks ${maxNew}ms rata-rata ${Math.round(sumNew / 1000)}ms (lama maks ${maxOld}ms rata-rata ${Math.round(sumOld / 1000)}ms)`);
    passed++; console.log('ok - poll rapat saat playing, latensi deteksi turun');
  }

  // 13) Timer worker: tidak di-throttle background; fallback bila
  //     Worker tidak tersedia.
  {
    const sent = [];
    class FakeWorker {
      constructor(url) { this.url = url; FakeWorker.instance = this; }
      postMessage(msg) { sent.push(msg); }
    }
    const timers = createWorkerTimers({
      Worker: FakeWorker,
      Blob: class { constructor(parts) { this.parts = parts; } },
      URL: { createObjectURL: () => 'blob:fake' },
    });
    assert.equal(timers.isWorker, true);
    let fired = 0;
    const id = timers.setTimeout(() => { fired++; }, 500);
    assert.deepEqual(sent[0], { id, delay: 500 });
    FakeWorker.instance.onmessage({ data: { id } });
    assert.equal(fired, 1);
    const id2 = timers.setTimeout(() => { fired++; }, 500);
    timers.clearTimeout(id2);
    assert.deepEqual(sent[sent.length - 1], { id: id2, clear: true });
    const fb = createWorkerTimers({ Worker: null, Blob: null, URL: null });
    assert.equal(fb.isWorker, false);
    passed++; console.log('ok - timer worker anti-throttle + fallback setTimeout');
  }

  // 14) Snapshot basi (No Surprises: PLAYING progress 0, timestamp
  //     234 dtk tua) tidak mengunci epoch salah DAN tidak membekukan
  //     posisi: anchor provisional lokal mengekstrapolasi countdown,
  //     snapshot segar melompatkan (snap) ke baris yang dinyanyikan.
  //     Snapshot beku normal bukan basi.
  {
    const t0 = 1_800_000_000_000;
    const staleSnap = {
      uri: 'spotify:track:no-surprises', progressMs: 0,
      timestampMs: t0 - 234000, receivedAtMs: t0, isPlaying: true,
      durationMs: 229000,
    };
    assert.equal(isStaleSnapshot(staleSnap), true);
    assert.equal(isStaleSnapshot({ ...staleSnap, progressMs: 60000, timestampMs: t0 - 75000 }), false);
    assert.equal(isStaleSnapshot({ ...staleSnap, isPlaying: false }), false);
    // Regresi Chamber Of Reflection (2026-12-25): PLAYING progress 0,
    // timestamp ~150 dtk tua, durasi 231 dtk. Itu epoch VALID (lagu
    // mulai 150 dtk lalu), bukan basi — aturan lama progress0+umur
    // membuat liriknya delay sebesar umur snapshot.
    const chamberSnap = {
      uri: 'spotify:track:chamber-of-reflection', progressMs: 0,
      timestampMs: t0 - 150000, receivedAtMs: t0, isPlaying: true,
      durationMs: 231000,
    };
    assert.equal(isStaleSnapshot(chamberSnap), false);
    const chamberClock = new SyncClock();
    const chamberEv = chamberClock.ingest(chamberSnap, t0);
    assert.equal(chamberEv.stale, false);
    assert.equal(chamberClock.stale, false);
    assert.equal(chamberClock.provisional, false);
    // Posisi diekstrapolasi dari epoch: ~150 dtk, bukan 0.
    assert.equal(chamberClock.positionMs(t0), 150000);
    assert.equal(chamberClock.positionMs(t0 + 1000), 151000);
    // Countdown ke baris di 160 dtk bergerak 10 -> 9 -> 8.
    assert.equal(countdownSeconds(160000, chamberClock.positionMs(t0)), 10);
    assert.equal(countdownSeconds(160000, chamberClock.positionMs(t0 + 1000)), 9);
    assert.equal(countdownSeconds(160000, chamberClock.positionMs(t0 + 2000)), 8);
    // Timestamp jauh di masa depan tetap mustahil/basi.
    assert.equal(isStaleSnapshot({ ...chamberSnap, timestampMs: t0 + 60000 }), true);
    assert.equal(isStaleSnapshot({ ...chamberSnap, timestampMs: t0 + 5000 }), false);
    const clock = new SyncClock();
    const ev = clock.ingest(staleSnap, t0);
    assert.equal(ev.trackChanged, true);
    assert.equal(ev.stale, true);
    assert.equal(clock.stale, true);
    assert.equal(clock.provisional, true);
    // Countdown intro bergerak tiap detik walau snapshot basi:
    // baris pertama di 10 dtk -> 10, 9, 8 (bukan membeku di 10).
    const firstStart = 10000;
    assert.equal(countdownSeconds(firstStart, clock.positionMs(t0)), 10);
    assert.equal(countdownSeconds(firstStart, clock.positionMs(t0 + 1000)), 9);
    assert.equal(countdownSeconds(firstStart, clock.positionMs(t0 + 2000)), 8);
    assert.equal(clock.positionMs(t0 + 60000), 60000); // ekstrapolasi lokal
    // Snapshot basi berulang lagu sama tidak meng-anchor ulang.
    clock.ingest({ ...staleSnap, receivedAtMs: t0 + 3000 }, t0 + 3000);
    assert.equal(clock.positionMs(t0 + 3000), 3000);
    // Snapshot segar: lagu sebenarnya di 30 dtk, tampilan provisional
    // baru 1,1 dtk. LOMPAT seketika ke posisi sebenarnya (timeskip ke
    // baris yang sedang dinyanyikan), bukan mengejar halus 2,5 dtk.
    const clock2 = new SyncClock();
    clock2.ingest(staleSnap, t0);
    const before = clock2.positionMs(t0 + 1100);
    assert.equal(before, 1100);
    const ev2 = clock2.ingest({
      ...staleSnap, progressMs: 30000, timestampMs: t0 + 1000, receivedAtMs: t0 + 1100,
    }, t0 + 1100);
    assert.equal(ev2.stale, false);
    assert.equal(ev2.snapped, true);
    assert.equal(clock2.stale, false);
    assert.equal(clock2.provisional, false);
    assert.ok(Math.abs(clock2.positionMs(t0 + 1100) - 30100) < 50,
      `snap ke posisi sebenarnya ${clock2.positionMs(t0 + 1100)}`);
    let prev = clock2.positionMs(t0 + 1100);
    for (let dt = 0; dt <= 2600; dt += 100) {
      const p = clock2.positionMs(t0 + 1100 + dt);
      assert.ok(p >= prev - 1, `tidak monoton di +${dt}: ${prev} -> ${p}`);
      prev = p;
    }
    assert.ok(Math.abs(clock2.positionMs(t0 + 1100 + 2600) - 32700) < 100,
      `lanjut 1.00x sesudah snap ${clock2.positionMs(t0 + 3700)}`);
    // Snapshot basi lagu yang sama tidak menimpa epoch terkunci.
    const ev3 = clock2.ingest({ ...staleSnap, receivedAtMs: t0 + 4000 }, t0 + 4000);
    assert.equal(ev3.stale, true);
    assert.ok(Math.abs(clock2.positionMs(t0 + 4100) - 33100) < 100);
    // Pause menghentikan countdown.
    clock2.ingest({
      ...staleSnap, progressMs: 33100, timestampMs: t0 + 4100,
      receivedAtMs: t0 + 4100, isPlaying: false,
    }, t0 + 4100);
    assert.equal(clock2.positionMs(t0 + 4100), 33100);
    assert.equal(clock2.positionMs(t0 + 9000), 33100);
    passed++; console.log('ok - snapshot basi: countdown bergerak, snap ke posisi asli, pause berhenti');
  }

  // 15) Iklan/non-musik tidak menghapus lirik/screen; lagu berikutnya
  //     sesudah iklan menggantikannya.
  {
    const ctrl = new TrackController({ fetchLyricsFn: async (t) => lyricFor(t.name) });
    ctrl.handleSnapshot({ ...bib, progressMs: 256000, isPlaying: false });
    await tick(); await tick();
    assert.equal(ctrl.endedTrack.name, 'Back In Black');
    assert.equal(ctrl.handleSnapshot({ uri: null, isAd: true, nonMusic: true, isPlaying: true }), false);
    assert.equal(ctrl.endedTrack.name, 'Back In Black'); // screen penutup tetap
    assert.equal(ctrl.currentTrack.name, 'Back In Black');
    assert.equal(ctrl.handleSnapshot(dindaPaused), true); // lagu sesudah iklan
    assert.equal(ctrl.endedTrack, null);
    await tick(); await tick();
    assert.equal(ctrl.currentLines[0].text, 'Dinda');
    passed++; console.log('ok - iklan tidak menimpa, lagu berikutnya mengganti');
  }

  // 16) Splash transisi: tampil 1,2 dtk, dilewati bila baris pertama
  //     sudah mulai.
  {
    assert.equal(SPLASH_MS, 1200);
    const until = 10000 + SPLASH_MS;
    assert.equal(shouldShowSplash({ nowMs: 10500, splashUntilMs: until, positionMs: 0, firstLineStartMs: 7000 }), true);
    assert.equal(shouldShowSplash({ nowMs: 10500, splashUntilMs: until, positionMs: 6900, firstLineStartMs: 7000 }), false);
    assert.equal(shouldShowSplash({ nowMs: until, splashUntilMs: until, positionMs: 0, firstLineStartMs: 7000 }), false);
    assert.equal(shouldShowSplash({ nowMs: 10500, splashUntilMs: until, positionMs: 3000, firstLineStartMs: undefined }), true);
    // Splash tidak menahan countdown: lirik siap + baris pertama
    // masih >2 dtk lagi -> splash lepas, countdown tampil.
    assert.equal(shouldShowSplash({
      nowMs: 10500, splashUntilMs: until, positionMs: 0,
      firstLineStartMs: 10000, lyricsReady: true,
    }), false);
    assert.equal(shouldShowSplash({
      nowMs: 10500, splashUntilMs: until, positionMs: 0,
      firstLineStartMs: 10000, lyricsReady: false,
    }), true);
    // Batas cache countdown jatuh di pergantian detik berikutnya.
    assert.equal(countdownBoundaryMs(10000, 0), 1000);
    assert.equal(countdownBoundaryMs(10000, 1500), 2000);
    assert.equal(countdownSeconds(10000, 9500), 1);
    passed++; console.log('ok - splash 1,2 dtk, tidak menahan countdown/lirik');
  }

  // 17) Lirik lagu baru tampil segera saat fetch selesai, tanpa
  //     menunggu poll berikutnya; latensi ganti-lagu->siap terukur.
  {
    let fakeNow = 100000;
    let readyAt = null;
    let resolveFetch;
    const ctrl = new TrackController({
      fetchLyricsFn: () => new Promise(r => { resolveFetch = r; }),
      nowFn: () => fakeNow,
      onLyricsReady: () => { readyAt = fakeNow; },
    });
    ctrl.handleSnapshot({ ...dindaPaused, isPlaying: true, progressMs: 0 });
    assert.equal(ctrl.lyricsStatus, 'loading');
    fakeNow += 300; // fetch 300 ms
    resolveFetch(lyricFor('Apa kabar Dinda'));
    await tick(); await tick();
    assert.equal(ctrl.lyricsStatus, 'ready');
    assert.equal(readyAt, 100300); // callback sinkron saat lirik tiba
    assert.equal(ctrl.lastLyricsLatencyMs, 300);
    assert.equal(ctrl.currentLines[0].text, 'Apa kabar Dinda');
    passed++; console.log('ok - lirik tampil segera saat tiba, latensi 300 ms terukur');
  }
})();

// --- Suara kedua/backing vocal: stempel pop miring brutalist ---
check('backing: kurung dinyanyikan dipisah, anotasi bukan backing dibiarkan', () => {
  // Kasus asli Back In Black.
  assert.deepEqual(splitBackingVocals("Well, I'm back (I'm back)"), {
    main: "Well, I'm back", backing: "I'm back", backingOnly: false,
  });
  assert.deepEqual(splitBackingVocals('(ooh, ooh)'), {
    main: '', backing: 'ooh, ooh', backingOnly: true,
  });
  // Dua grup backing digabung, vokal utama utuh.
  const two = splitBackingVocals('(hey) sing it (hey hey) now');
  assert.equal(two.main, 'sing it now');
  assert.equal(two.backing, 'hey · hey hey');
  // Bukan suara dinyanyikan: kredit/versi/penanda ulang/judul.
  for (const t of [
    'Song title (feat. Someone)', 'Back In Black (Remastered 2011)',
    'Live at Wembley (Live)', 'Chorus line (x2)', 'Tahun (2024)',
  ]) {
    assert.equal(splitBackingVocals(t).backing, null, t);
    assert.equal(splitBackingVocals(t).main, t, t);
  }
  // Kurung tak seimbang dan tanpa kurung: apa adanya.
  assert.equal(splitBackingVocals('half (open').backing, null);
  assert.equal(splitBackingVocals('plain line').backing, null);
});

check('backing: kata backing tidak ikut timing/highlight utama (fallback)', () => {
  const lines = prepareLines(parseLrc(
    "[03:08.05] Well, I'm back (I'm back)\n[03:10.94] Back, well I'm (I'm back)\n[03:14.21] (I'm back)\n[03:16.13] Back (I'm back)"));
  assert.equal(lines[0].text, "Well, I'm back");
  assert.equal(lines[0].backingText, "I'm back");
  assert.deepEqual(lines[0].words.map(w => w.text), ['Well,', "I'm", 'back']);
  // Stempel pop di akhir vokal utama; baris aktif sampai sahutan selesai.
  assert.ok(lines[0].backingStartMs > lines[0].startMs);
  assert.equal(lines[0].words[2].endMs, lines[0].backingStartMs);
  assert.ok(lines[0].sungEndMs > lines[0].backingStartMs);
  // Highlight tidak pernah mendarat di kata backing.
  for (let pos = lines[0].startMs; pos < lines[0].sungEndMs; pos += 50) {
    const idx = activeWordIndex(lines[0], pos);
    assert.ok(idx < 3, `pos ${pos} idx ${idx}`);
  }
  // Baris backing-saja ditandai, kata-katanya tanpa kurung, stempel
  // pop tepat di awal baris.
  assert.equal(lines[2].backingOnly, true);
  assert.equal(lines[2].backingStartMs, lines[2].startMs);
  assert.equal(lines[2].text, "I'm back");
  assert.deepEqual(lines[2].words.map(w => w.text), ["I'm", 'back']);
});

check('backing: word-sync backing dibuang dari highlight, akhir utama di awal backing', () => {
  const lines = prepareLines([{
    text: "Well, I'm back (I'm back)", startMs: 10000, endMs: 14000,
    words: [
      { text: 'Well,', startMs: 10000 }, { text: "I'm", startMs: 10800 },
      { text: 'back', startMs: 11400 }, { text: "(I'm", startMs: 12600 },
      { text: 'back)', startMs: 13200 },
    ],
  }, { text: 'next line here', startMs: 15000, endMs: null, words: null }]);
  assert.deepEqual(lines[0].words.map(w => w.text), ['Well,', "I'm", 'back']);
  assert.deepEqual(lines[0].words.map(w => w.startMs), [10000, 10800, 11400]);
  // Kata utama terakhir selesai saat backing mulai (12600); baris
  // tetap aktif sampai backing selesai (14000) supaya stempel pop
  // terlihat selama sahutan.
  assert.equal(lines[0].backingStartMs, 12600);
  assert.equal(lines[0].words[2].endMs, 12600);
  assert.equal(lines[0].sungEndMs, 14000);
  assert.equal(lines[0].backingText, "I'm back");
});

check('backing: render-state stempel pop miring di semua scene', () => {
  assert.equal(SCENE_NAMES.length, 14);
  assert.equal(BACKING_STAMP_ROTATE_DEG, -6);
  assert.equal(BACKING_STAMP_POP_MS, 220);
  const mixed = backingRenderInfo({ backingText: "I'm back", backingOnly: false, backingStartMs: 12600, startMs: 10000 });
  assert.deepEqual(mixed, { show: true, text: "(I'm back)", only: false, startMs: 12600 });
  // Baris backing-saja juga stempel, pop di awal baris.
  const only = backingRenderInfo({ backingText: 'ooh', backingOnly: true, backingStartMs: 5000, startMs: 5000 });
  assert.deepEqual(only, { show: true, text: '(ooh)', only: true, startMs: 5000 });
  assert.equal(backingRenderInfo({ backingText: null }).show, false);
  const css = readFileSync(new URL('../assets/css/style.css', import.meta.url), 'utf8');
  const block = css.match(/\.backing-stamp \{([^}]*)\}/)[1];
  // Kotak kontras palet, border tebal, hard shadow, rotasi -6deg,
  // uppercase, rata pojok bawah, ruang tereservasi (visibility).
  assert.match(block, /background: var\(--alt\)/);
  assert.match(block, /border: 0\.55vmin solid/);
  assert.match(block, /box-shadow: 1\.1vmin 1\.1vmin 0/);
  assert.match(block, /transform: rotate\(-6deg\)/);
  assert.match(block, /text-transform: uppercase/);
  assert.match(block, /align-self: flex-end/);
  assert.match(block, /visibility: hidden/);
  assert.doesNotMatch(block, /position: absolute/);
  // Pop masuk scale 1,4 -> 1 dalam ~220 ms.
  assert.match(css, /@keyframes backing-stamp-pop \{[^}]*scale\(1\.4\)/);
  assert.match(css, /animation: backing-stamp-pop 0\.22s/);
  // Backing-saja: vokal utama disembunyikan, stempel di tengah.
  assert.match(css, /\.scene\.backing-only \.main-line/);
  assert.match(css, /\.scene\.backing-only \.backing-stamp/);
  // Reduced-motion: tanpa pop/rotasi.
  assert.match(css, /prefers-reduced-motion[\s\S]*\.backing-stamp[^}]*transform: none/);
  // Semua cabang scene memasang stempel; update() mem-pop tepat di
  // backingStartMs (stamp-in), seek mundur menyembunyikan lagi.
  const scenes = readFileSync(new URL('../assets/js/scenes.js', import.meta.url), 'utf8');
  assert.equal((scenes.match(/const bk = backingEl\(line/g) || []).length, 14);
  assert.match(scenes, /posMs >= backing\.startMs/);
  assert.match(scenes, /classList\.toggle\('stamp-in', show\)/);
  assert.doesNotMatch(scenes, /BACKING_OPACITY|backing-line/);
});

// --- Tempo adaptif per bagian (Like a Prayer) ---
check('tempo lokal: intro lambat vs chorus cepat dalam satu lagu', () => {
  // Struktur Like a Prayer (audit LRCLIB asli): intro sangat lambat,
  // chorus jauh lebih cepat. Median global akan mencampur keduanya.
  const raw = [
    { startMs: 9113, endMs: 13356, text: 'Life is a mystery' },
    { startMs: 13870, endMs: 17973, text: 'Everyone must stand alone' },
    { startMs: 18288, endMs: 23073, text: 'I hear you call my name' },
    { startMs: 23275, endMs: 30822, text: 'And it feels like home' },
    { startMs: 37034, endMs: 41174, text: "When you call my name, it's like a little prayer" },
    { startMs: 42252, endMs: 46452, text: "I'm down on my knees, I wanna take you there" },
    { startMs: 46452, endMs: 50753, text: 'In the midnight hour, I can feel your power' },
    { startMs: 50753, endMs: 55164, text: "Just like a prayer, you know I'll take you there" },
  ];
  const rates = localSingingRates(raw);
  assert.ok(rates[0] > rates[6] * 1.3, `intro ${rates[0]} vs chorus ${rates[6]}`);
  const lines = prepareLines(raw.map(({ endMs, ...l }) => l)); // fallback tanpa rentang asli
  assert.ok(lines[0].localSlowness > lines[6].localSlowness + 0.2,
    `slowness intro ${lines[0].localSlowness} vs chorus ${lines[6].localSlowness}`);
  // Fallback bagian lambat mengisi jeda lebih penuh dari bagian cepat.
  const fill = (l) => (l.sungEndMs - l.startMs) / (l.nextStartMs - l.startMs);
  assert.ok(fill(lines[0]) > fill(lines[5]),
    `fill intro ${fill(lines[0])} vs chorus ${fill(lines[5])}`);
  // Kata terakhir intro ditahan proporsional lebih lama.
  const lastFrac = (l) => l.words[l.words.length - 1].durationMs / (l.sungEndMs - l.startMs);
  assert.ok(lastFrac(lines[3]) > lastFrac(lines[5]),
    `home frac ${lastFrac(lines[3])} vs chorus ${lastFrac(lines[5])}`);
  // Interlude tidak memotong sesudah baris lambat "home": jeda 6,1 dtk
  // ke chorus tetap waiting (dulu langsung interlude >6 dtk).
  assert.equal(lineState(lines, 30900).phase, 'waiting');
});

check('tempo lokal: word-sync asli tidak diubah, margin penuh di bagian lambat', () => {
  const lines = prepareLines([
    { startMs: 23275, endMs: 30822, text: 'And it feels like home', words: [
      { text: 'And', startMs: 23275 }, { text: 'it', startMs: 24000 },
      { text: 'feels', startMs: 24800 }, { text: 'like', startMs: 26000 },
      { text: 'home', startMs: 27921 },
    ] },
    { startMs: 37034, endMs: 41174, text: 'When you call my name', words: [
      { text: 'When', startMs: 37034 }, { text: 'you', startMs: 37800 },
      { text: 'call', startMs: 38400 }, { text: 'my', startMs: 39000 },
      { text: 'name', startMs: 39500 },
    ] },
  ]);
  // Timestamp kata asli persis, home ditahan 2901 ms dan held.
  assert.equal(lines[0].words[4].startMs, 27921);
  assert.equal(lines[0].words[4].durationMs, 2901);
  assert.equal(lines[0].words[4].held, true);
  // Fill mengikuti durasi tahan sebenarnya: tengah home ~50%.
  const mid = wordState(lines[0], 27921 + 1450);
  assert.equal(mid.index, 4);
  assert.ok(mid.progress > 0.45 && mid.progress < 0.55, `progress ${mid.progress}`);
  // Margin: kata pendek di bagian lambat margin penuh, cepat 25%.
  assert.equal(wordHoldMarginMs({ durationMs: 160, localSlowness: 1 }), WORD_HOLD_MARGIN_MS);
  assert.equal(wordHoldMarginMs({ durationMs: 160, localSlowness: 0 }), 40);
});

check('tempo lokal regresi: Dinda/Bandung lambat, Back In Black cepat', () => {
  const dinda = prepareLines(parseLrc(
    '[00:15.73] Apa kabar Dinda?\n[00:19.16] Lama tak jumpa\n[00:21.05] Rasanya hampir dua purnama\n[00:24.75] Rindu di dada tak siapa yang tahu\n[00:31.30] Dinda jauh di sana, jauh di mata\n'));
  const bib = prepareLines(parseLrc(
    '[00:26.76] Back in black, I hit the sack\n[00:29.72] I\'ve been too long, I\'m glad to be back\n[00:32.13] Yes, I\'m let loose from the noose\n[00:34.65] That\'s kept me hanging about\n[00:36.90] I\'m just looking at the sky\n'));
  assert.ok(dinda[3].localMsPerSyllable > bib[0].localMsPerSyllable,
    `Dinda ${dinda[3].localMsPerSyllable} vs BIB ${bib[0].localMsPerSyllable}`);
  assert.ok(dinda[3].localSlowness > bib[0].localSlowness);
  // Bandung: jeda instrumental 19 dtk tetap interlude (bukan waiting).
  const bandung = prepareLines(parseLrc(
    "[00:23.39] P'ristiwa penting di masa laluku\n[00:42.50] Tak hanya sekali, ku merasa mesra\n[00:46.77] Berharap mentari terbit dari barat\n"));
  assert.equal(lineState(bandung, 33000).phase, 'interlude');
});

// --- Regangan kata ditahan tidak memaksakan "tellllll" ---
check('stretch ditahan: batas keras, kata pendek lebih sopan', () => {
  // Di akhir tahan + bagian paling lambat sekalipun, ekor tidak
  // pernah lebih lebar dari ~2 huruf (tell -> telll).
  for (const w of ['tell', 'you', 'home', 'prayer', 'kebahagiaan', 'a']) {
    const s = heldStretch(w, 0.985, 1);
    assert.ok(s <= HELD_STRETCH_CAP, `${w} stretch ${s}`);
    assert.ok(s > 1.2, `${w} tetap terasa meregang ${s}`);
  }
  // Kata pendek/satu suku kata batasnya lebih kecil dari kata panjang.
  assert.ok(heldStretch('tell', 0.985, 1) <= 1.6,
    `tell ${heldStretch('tell', 0.985, 1)}`);
  assert.ok(heldStretch('tell', 0.985, 1) < heldStretch('kebahagiaan', 0.985, 1));
  // Tumbuh halus mengikuti progres, mulai dari 1, monoton.
  assert.equal(heldStretch('tell', 0, 1), 1);
  assert.ok(heldStretch('tell', 0.25, 0) < heldStretch('tell', 0.5, 0));
  assert.ok(heldStretch('tell', 0.5, 0) < heldStretch('tell', 0.985, 0));
  // Bagian lambat sedikit lebih meregang, tidak pernah lewat cap.
  assert.ok(heldStretch('home', 0.985, 1) > heldStretch('home', 0.985, 0));
  // Margin kompensasi sebanding regangan dan dibatasi.
  assert.equal(heldStretchMarginEm(1), 0);
  assert.ok(heldStretchMarginEm(HELD_STRETCH_CAP) <= 0.55);
  assert.ok(heldStretchMarginEm(1.6) < heldStretchMarginEm(2.0));
  // Jalur render memakai helper berbatas, bukan rumus lama 0,85+0,6.
  const scenes = readFileSync(new URL('../assets/js/scenes.js', import.meta.url), 'utf8');
  assert.match(scenes, /heldStretch\(line\.words\[active\]/);
  assert.doesNotMatch(scenes, /0\.85 \+ 0\.6/);
});

// --- Enam scene baru (2026-12-25): marquee/duet/vinyl/typewriter/ghost/stiker ---
check('scene baru: helper murni marquee/duet/vinyl/stiker', () => {
  // Duet bergantian sisi mengikuti urutan kata.
  assert.deepEqual([0, 1, 2, 3].map(duetSide),
    ['kiri', 'kanan', 'kiri', 'kanan']);
  // Marquee: kata aktif ditengahkan, ujung track tidak lewat tepi.
  assert.equal(marqueeShift(200, 400, 1000), 0); // track muat: diam
  assert.equal(marqueeShift(100, 2000, 1000), 0); // awal: tidak geser kanan
  assert.equal(marqueeShift(1000, 2000, 1000), -500); // tengah persis
  assert.equal(marqueeShift(1950, 2000, 1000), -1000); // akhir: mentok tepi
  assert.equal(marqueeShift(NaN, 2000, 1000), 0);
  // Vinyl: sudut monoton mengelilingi lingkaran, kata panjang busur
  // lebih lebar, semua dalam satu putaran dari atas.
  const words = ['a', 'kebahagiaan', 'you', 'too'].map(text => ({ text }));
  const angles = vinylAngles(words);
  assert.equal(angles.length, 4);
  for (let i = 1; i < angles.length; i++) {
    assert.ok(angles[i] > angles[i - 1], `sudut ${angles}`);
  }
  assert.ok(angles[0] > -90 && angles[3] < 270);
  assert.ok(angles[1] - angles[0] > angles[3] - angles[2],
    'kata panjang dapat busur lebih lebar');
  assert.deepEqual(vinylAngles([{ text: 'solo' }]), [90]);
  // Stiker: deterministik (render ulang sama), rotasi terbatas ±8°,
  // bervariasi antar kata/baris.
  for (let i = 0; i < 15; i++) {
    const t = stickerTransform(i, 7);
    assert.deepEqual(t, stickerTransform(i, 7));
    assert.ok(Math.abs(t.rotateDeg) <= 8, `rotasi ${t.rotateDeg}`);
    assert.ok(Math.abs(t.offsetVmin) <= 0.8);
  }
  const rots = new Set(Array.from({ length: 10 },
    (_, i) => stickerTransform(i, 7).rotateDeg));
  assert.ok(rots.size >= 6, 'rotasi bervariasi: ' + [...rots].join(','));
  assert.notDeepEqual(stickerTransform(0, 7), stickerTransform(0, 8));
});

check('scene baru: render-state + CSS enam scene', () => {
  const scenes = readFileSync(new URL('../assets/js/scenes.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../assets/css/style.css', import.meta.url), 'utf8');
  for (const name of ['marquee', 'duet', 'vinyl', 'typewriter', 'ghost', 'stiker']) {
    assert.match(scenes, new RegExp(`sceneName === '${name}'`), name);
    assert.match(css, new RegExp(`\\.scene-${name}\\b|\\.${name}-`), name + ' css');
  }
  // Marquee: strip berjalan + track bergeser menengahkan kata aktif,
  // kata aktif membesar berwarna aksen.
  assert.match(css, /@keyframes marquee-scroll/);
  assert.match(css, /\.marquee-track \{[^}]*transition: transform 0\.45s/);
  assert.match(css, /\.marquee-word\.active \{[^}]*font-size: 1\.18em/);
  assert.match(scenes, /marqueeShift\(s\.offsetLeft/);
  // Duet: diagonal clip-path, chip kiri/kanan bergantian.
  assert.match(css, /\.duet-split \{[^}]*clip-path: polygon/);
  assert.match(css, /\.duet-kiri \{[^}]*justify-self: start/);
  assert.match(css, /\.duet-kanan \{[^}]*justify-self: end/);
  assert.match(scenes, /duetSide\(i\)/);
  // Vinyl: piringan lingkaran, ring berputar lambat, kata aktif di
  // tengah label (bigWord yang sama dengan tunggal, font lebih kecil).
  assert.match(css, /\.vinyl-disc \{[^}]*border-radius: 50%/);
  assert.match(css, /\.vinyl-ring \{[^}]*animation: vinyl-spin 60s linear infinite/);
  assert.match(css, /\.vinyl-center \{[^}]*translate\(-50%, -50%\)/);
  assert.match(scenes, /vinylAngles\(line\.words\)/);
  assert.match(scenes, /sceneName === 'vinyl' \? 13 : 26/);
  // Typewriter: monospace, kertas bergaris, kursor blok berkedip.
  assert.match(css, /\.typewriter-line \{[^}]*font-family: ui-monospace/);
  assert.match(css, /\.scene-typewriter \{[^}]*repeating-linear-gradient/);
  assert.match(css, /@keyframes typewriter-cursor/);
  assert.match(css, /\.typewriter-word\.active \{[^}]*animation: typewriter-cursor/);
  // Ghost: outline kosong, aktif solid terisi aksen.
  assert.match(css, /\.ghost-word \{[^}]*color: transparent;[^}]*-webkit-text-stroke/);
  assert.match(css, /\.ghost-word\.active \{[^}]*color: var\(--word-accent/);
  // Stiker: chip miring deterministik, aktif pop stempel.
  assert.match(css, /\.stiker-collage \{[^}]*flex-wrap: wrap/);
  assert.match(css, /@keyframes stiker-pop/);
  assert.match(css, /\.stiker-word\.active \{[^}]*animation: stiker-pop 0\.24s/);
  assert.match(scenes, /stickerTransform\(i,/);
  // Backing-saja menyembunyikan wadah scene baru juga (stempel saja).
  for (const cls of ['marquee-band', 'duet-grid', 'vinyl-ring', 'stiker-collage']) {
    assert.match(css, new RegExp(`\\.scene\\.backing-only \\.${cls}`), cls);
  }
  // Reduced-motion: animasi mati global + miring stiker/duet dihapus.
  assert.match(css, /prefers-reduced-motion[\s\S]*\.stiker-word, \.duet-word \{ transform: none !important; \}/);
  // Highlight persis tetap jalur bersama: wordState + heldStretch cap
  // tidak disentuh scene baru.
  assert.match(scenes, /state = wordState\(line, posMs\)/);
  assert.doesNotMatch(scenes + css, /getUserMedia|microphone/i);
});


// --- Regresi 2026-12-25: lagu baru diputar, screen lagu habis muncul ---
check('Baby Doll beku melewati durasi -> Love Me Not basi: tidak ended', () => {
  const ctrl = new TrackController({ fetchLyricsFn: async () => null, setTimeout: () => 0, clearTimeout: () => {} });
  const clock = new SyncClock();
  const baby = {
    uri: 'spotify:track:525sHGS4t4GYsFvD3TDWHZ', name: 'Baby Doll',
    artist: 'Utopia', durationMs: 208000, progressMs: 0, isPlaying: true,
  };
  const t0 = 1798182144123;
  // Epoch Baby Doll terkunci dari snapshot beku progress 0, lalu
  // ekstrapolasinya melewati durasi: screen lagu habis tampil.
  let snap = { ...baby, timestampMs: t0, receivedAtMs: t0 + 100000 };
  ctrl.handleSnapshot(snap); clock.ingest(snap);
  ctrl.notePlayback(clock.positionMs(t0 + 209000), clock.playing, clock.uri);
  assert.equal(ctrl.endedTrack.name, 'Baby Doll');
  // Poll beku berikutnya: re-anchor provisional (perbaikan Baby Doll)
  // melepas ended dan posisi kembali bergerak dari progress.
  snap = { ...baby, timestampMs: t0, receivedAtMs: t0 + 219000 };
  ctrl.handleSnapshot(snap);
  const ev = clock.ingest(snap);
  assert.equal(ev.snapped, true);
  ctrl.notePlayback(clock.positionMs(t0 + 219000), clock.playing, clock.uri);
  assert.equal(ctrl.endedTrack, null);
  // Lagu baru Love Me Not: snapshot pertama sangat basi (progress
  // 13258, timestamp umur ~54,6 dtk, ekstrapolasi ~67,9 dtk).
  const love = {
    uri: 'spotify:track:1UNEuG9DYOWiikf00ayr52', name: 'Love Me Not',
    artist: 'Ravyn Lenae', durationMs: 213000, progressMs: 13258,
    isPlaying: true, timestampMs: 1798183142384, receivedAtMs: 1798183197031,
  };
  assert.equal(ctrl.handleSnapshot(love), true);
  assert.equal(ctrl.endedTrack, null); // lepas seketika saat URI ganti
  clock.ingest(love);
  const pos = clock.positionMs(love.receivedAtMs);
  assert.ok(Math.abs(pos - 67905) < 100, `posisi ${pos}`);
  ctrl.notePlayback(pos, clock.playing, clock.uri);
  assert.equal(ctrl.endedTrack, null);
  assert.equal(ctrl.currentTrack.name, 'Love Me Not');
  // Posisi clock lagu lama tidak boleh menetapkan ended lagu baru.
  ctrl.notePlayback(213000, true, baby.uri);
  assert.equal(ctrl.endedTrack, null);
  // Render: ended lama tidak menang atas lagu baru / splash lagu baru.
  const oldEnded = { uri: baby.uri, name: 'Baby Doll', artist: 'Utopia' };
  assert.equal(shouldShowEnded({
    endedTrack: oldEnded, currentTrack: ctrl.currentTrack,
    clockUri: love.uri, splashUri: love.uri,
  }), false);
  assert.equal(shouldShowEnded({
    endedTrack: oldEnded, currentTrack: null, clockUri: love.uri,
  }), false);
  assert.equal(shouldShowEnded({
    endedTrack: oldEnded, currentTrack: null, clockUri: null,
  }), true); // antrean selesai: screen penutup tetap tampil
});

check('lagu baru progress 0 tidak ended; ended asli tetap; replay lepas; pause tengah aman', () => {
  const ctrl = new TrackController({ fetchLyricsFn: async () => null, setTimeout: () => 0, clearTimeout: () => {} });
  const a = {
    uri: 'spotify:track:a', name: 'A', artist: 'X', durationMs: 200000,
    progressMs: 200000, isPlaying: false, timestampMs: 1000, receivedAtMs: 1000,
  };
  ctrl.handleSnapshot(a); // pause persis di ujung = habis sebenarnya
  assert.equal(ctrl.endedTrack.name, 'A');
  const b = {
    uri: 'spotify:track:b', name: 'B', artist: 'Y', durationMs: 180000,
    progressMs: 0, isPlaying: true, timestampMs: 2000, receivedAtMs: 2000,
  };
  ctrl.handleSnapshot(b); // lagu baru dari awal
  assert.equal(ctrl.endedTrack, null);
  ctrl.notePlayback(90000, false, b.uri); // pause tengah lagu
  assert.equal(ctrl.endedTrack, null);
  ctrl.notePlayback(180000, true, b.uri); // mencapai akhir sebenarnya
  assert.equal(ctrl.endedTrack.name, 'B');
  ctrl.notePlayback(3000, true, b.uri); // replay dari awal
  assert.equal(ctrl.endedTrack, null);
  ctrl.notePlayback(179500, false, b.uri); // berhenti di ujung
  assert.equal(ctrl.endedTrack.name, 'B');
  ctrl.notePlayback(120000, false, b.uri); // seek mundur saat pause
  assert.equal(ctrl.endedTrack, null);
});

console.log(`\n${passed} uji lulus.`);
