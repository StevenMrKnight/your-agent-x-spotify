// Your agent x Spotify — visualizer lirik kinetic-typography tersinkron
// Spotify. UI setelah terhubung: lirik fullscreen + satu tombol play/pause.
// Tanpa mikrofon, tanpa listening, tanpa kontrol lain.

import {
  SyncClock, CalibrationStore, ClockOffsetEstimator, offsetSampleServerMs,
} from './sync.js';
import { lineState, lyricPositionMs } from './lyrics.js';
import {
  TrackController, createPoller, createWorkerTimers, pollIntervalFor,
  SPLASH_MS, shouldShowSplash, shouldShowEnded,
} from './track-controller.js';
import {
  SCENE_NAMES, renderScene, renderInterlude, renderEnded, renderSplash,
  renderMessage, paletteFor, countdownBoundaryMs,
} from './scenes.js';
import {
  beginLogin, handleCallback, isConnected, currentlyPlaying, setPlaying,
  getClientId, setClientId, redirectUri,
} from './spotify.js';

// Tanpa lead tampilan: bila posisi tertinggal/kepagian >600 ms,
// SyncClock langsung melompat (snap) ke baris/kata yang sedang
// dinyanyikan; drift kecil dikoreksi halus. Margin tahan kata menjaga
// highlight tidak loncat jauh mendahului kata yang masih ditahan.
// Countdown intro dan deteksi lagu habis tetap posisi mentah.
// Poll adaptif (lihat pollIntervalFor): 500 ms saat playing, 350 ms
// menjelang habis/basi/iklan, 1000 ms saat pause — pergantian lagu
// terdeteksi tanpa harus membuka/mengaktifkan Spotify dulu.

const stage = document.getElementById('stage');
const setupEl = document.getElementById('setup');
const playBtn = document.getElementById('play-pause');
const toastEl = document.getElementById('toast');

const clock = new SyncClock();
// Offset jam client<->server bersih dari latensi (sampel terendah,
// titik tengah kirim-terima). Latensi request tidak pernah ditambahkan
// ke posisi lirik.
const clockOffset = new ClockOffsetEstimator();
const calibration = new CalibrationStore(localStorage);
// Identitas lagu, cache, anti-race fetch, dan retry dipegang controller:
// ganti URI (termasuk saat pause, termasuk sesudah snapshot kosong)
// selalu mengganti lirik; fetch lambat lagu lama tidak menimpa lagu baru.
let splashUri = null;
let splashUntilMs = 0;
let nonMusic = false;
const controller = new TrackController({
  onTrackChanged: (snap) => {
    sceneSeed = Math.floor(Math.random() * SCENE_NAMES.length);
    renderedKey = '';
    cachedLineState = null;
    // Transisi pergantian lagu: splash judul+artis ~1,2 dtk (termasuk
    // dari screen lagu habis), dilewati render bila baris pertama
    // sudah mulai supaya tidak menunda lirik.
    splashUri = snap && snap.uri;
    splashUntilMs = performance.now() + SPLASH_MS;
  },
  // Lirik tiba (cache/fetch): gambar segera di posisi saat ini pada
  // frame berikutnya, bukan menunggu poll berikutnya; kunci render
  // dan cache fase direset supaya countdown/lirik langsung tampil.
  onLyricsReady: () => {
    renderedKey = '';
    cachedLineState = null;
  },
});

let sceneSeed = 0;
let renderedKey = '';
let updateScene = () => {};
let toastTimer = null;
let idleTimer = null;
let optimisticPlaying = null;

function toast(message, ms = 3200) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
}

function showPlayButton() {
  playBtn.classList.add('show');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => playBtn.classList.remove('show'), 3000);
}
['mousemove', 'touchstart', 'keydown'].forEach(ev =>
  addEventListener(ev, showPlayButton, { passive: true }));

function refreshPlayIcon() {
  const playing = optimisticPlaying !== null ? optimisticPlaying : clock.playing;
  playBtn.textContent = playing ? '❚❚' : '▶';
  playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

async function togglePlay() {
  const target = !(optimisticPlaying !== null ? optimisticPlaying : clock.playing);
  optimisticPlaying = target;
  refreshPlayIcon();
  showPlayButton();
  try {
    await setPlaying(target);
    setTimeout(() => poller.triggerNow(), 350); // konfirmasi state asli
  } catch (err) {
    optimisticPlaying = null;
    refreshPlayIcon();
    toast(err.message);
  }
}
playBtn.addEventListener('click', togglePlay);
addEventListener('keydown', (e) => {
  if (e.code === 'Space' && setupEl.classList.contains('visible') === false) {
    e.preventDefault();
    togglePlay();
  }
});

// Kalibrasi: double-tap / double-click tepat saat baris mulai dinyanyikan.
let lastTap = 0;
stage.addEventListener('pointerdown', () => {
  const now = performance.now();
  if (now - lastTap < 350) calibrateNow();
  lastTap = now;
});
stage.addEventListener('dblclick', calibrateNow);

let cachedCalOffset = { uri: null, value: 0 };
function calibrationOffset(uri) {
  if (cachedCalOffset.uri !== uri) {
    cachedCalOffset = { uri, value: calibration.offsetFor(uri) };
  }
  return cachedCalOffset.value;
}

function calibrateNow() {
  const track = controller.currentTrack;
  const lines = controller.currentLines;
  if (!track || !lines || controller.endedTrack) return;
  const rawPos = clock.positionMs(Date.now());
  const starts = lines.map(l => l.startMs);
  const offset = calibration.calibrate(track.uri, rawPos, starts);
  if (offset !== null) {
    cachedCalOffset = { uri: null, value: 0 };
    toast('Sinkron disimpan untuk lagu ini');
  }
}

async function poll() {
  let snap;
  try {
    snap = await currentlyPlaying();
  } catch (err) {
    if (!isConnected()) showSetup(err.message);
    return;
  }
  optimisticPlaying = null;
  if (snap && snap.nonMusic) {
    // Iklan/episode: jangan hapus lirik/screen yang tampil, jangan
    // kunci epoch iklan. Poll lebih rapat (pollIntervalFor) sampai
    // lagu berikutnya mulai, lalu URI baru menggantikannya.
    nonMusic = true;
    return;
  }
  nonMusic = false;
  if (!snap) {
    // Snapshot kosong di antara lagu: reset identitas penuh (controller
    // + clock) supaya lagu berikutnya selalu memuat liriknya sendiri.
    if (controller.handleNoTrack()) renderedKey = '';
    clock.reset();
    refreshPlayIcon();
    return;
  }
  // Sampel offset jam dari timing request poll ini. Snapshot segar
  // memakai timestamp-nya; snapshot beku (progress 0 + timestamp lama
  // identik) memakai waktu server respons supaya skew jam client
  // tetap terkoreksi dan epoch ekstrapolasi tidak meleset diam-diam.
  if (Number.isFinite(snap.sentAtMs) && Number.isFinite(snap.receivedAtMs)) {
    clockOffset.addSample({
      sentMs: snap.sentAtMs,
      receivedMs: snap.receivedAtMs,
      serverMs: offsetSampleServerMs(snap),
    });
    clock.setClockOffset(clockOffset.offsetMs);
  }
  // Identitas lagu diganti DULU (ended/lirik lagu lama lepas seketika
  // saat URI berubah), baru clock menerima snapshot yang sama. Urutan
  // sebaliknya membuka jendela render menilai posisi clock lagu baru
  // terhadap lagu lama — atau sebaliknya — dan screen lagu habis bisa
  // muncul untuk lagu yang baru diputar.
  controller.handleSnapshot(snap);
  const ev = clock.ingest(snap);
  if (ev.snapped || ev.seeked) {
    // Lompat ke baris yang sedang dinyanyikan: gambar ulang frame
    // berikutnya, jangan tunggu batas cache fase lama.
    renderedKey = '';
    cachedLineState = null;
  }
  refreshPlayIcon();
  if (ev.stale) {
    // Snapshot basi (Spotify belum aktif): verifikasi ulang cepat,
    // jangan menunggu interval berikutnya apalagi membuka Spotify.
    setTimeout(() => poller.triggerNow(), 250);
  }
}

// Keadaan baris di-cache sampai batas fase berikutnya: render tiap
// frame hanya menginterpolasi posisi, tidak menghitung ulang timing.
let cachedLineState = null; // { lines, fromMs, untilMs, state }
function lineStateCached(lines, pos) {
  const c = cachedLineState;
  if (c && c.lines === lines && pos >= c.fromMs && pos < c.untilMs) return c.state;
  const state = lineState(lines, pos);
  let untilMs = Infinity;
  const idx = state.index;
  if (state.phase === 'active' && lines[idx]) {
    untilMs = lines[idx].sungEndMs + 1;
    const next = lines[idx + 1];
    if (next) untilMs = Math.min(untilMs, next.startMs - 2000);
    if (untilMs <= pos) untilMs = lines[idx].sungEndMs + 1;
  } else if (state.phase === 'waiting' && lines[idx + 1]) {
    untilMs = lines[idx + 1].startMs - 2000;
    // Cache tidak boleh menahan angka countdown: batas jatuh tepat
    // di pergantian detik countdown berikutnya.
    untilMs = Math.min(untilMs, countdownBoundaryMs(lines[idx + 1].startMs, pos));
  } else if (state.phase === 'preview' && lines[idx]) {
    untilMs = lines[idx].startMs;
  } else if (state.phase === 'interlude') {
    const next = lines[state.nextIndex];
    if (next) {
      untilMs = Math.min(next.startMs - 2000,
        countdownBoundaryMs(next.startMs, pos));
    }
  }
  cachedLineState = { lines, fromMs: pos, untilMs, state };
  return state;
}

function render() {
  requestAnimationFrame(render);
  // Posisi dari jam dinding client (dikonversi offset bersih di clock),
  // BUKAN timestamp rAF yang basisnya beda dari epoch lagu.
  const nowMs = Date.now();
  const currentTrack = controller.currentTrack;
  const currentLines = controller.currentLines;
  const lyricsStatus = controller.lyricsStatus;
  // Lagu habis: posisi mentah jam lagu (tanpa offset kalibrasi, supaya
  // kalibrasi tidak memajukan/menunda akhir lagu) mencapai durasi,
  // playback berhenti di ujung, atau snapshot kosong sesudah selesai.
  // Screen penutup menggantikan lirik lama — tidak membeku — dan lepas
  // sendiri saat lagu berikutnya mulai atau lagu ini di-replay/seek
  // mundur (controller yang memutuskan, lihat track-controller.js).
  if (currentTrack) {
    controller.notePlayback(clock.positionMs(nowMs), clock.playing, clock.uri);
  }
  const ended = controller.endedTrack;
  if (shouldShowEnded({
    endedTrack: ended, currentTrack, clockUri: clock.uri, splashUri,
  })) {
    const key = 'ended:' + ended.uri;
    if (renderedKey !== key) {
      renderedKey = key;
      const palette = paletteFor(5, sceneSeed);
      document.documentElement.style.setProperty('--accent', palette.accent);
      document.documentElement.style.setProperty('--accent-ink', palette.accentInk);
      updateScene = renderEnded(stage, {
        trackName: ended.name,
        artist: ended.artist,
        seed: sceneSeed,
      });
    }
    return;
  }
  // Splash transisi lagu baru: tampil selama lirik dimuat/intro, tapi
  // langsung lepas bila baris pertama sudah mulai (atau posisi sudah
  // jauh di tengah lagu) supaya tidak menunda lirik.
  if (currentTrack && splashUri === currentTrack.uri) {
    const posNow = clock.positionMs(nowMs);
    const firstStart = currentLines && currentLines[0]
      ? currentLines[0].startMs : undefined;
    const show = posNow < 12000 && shouldShowSplash({
      nowMs: performance.now(),
      splashUntilMs,
      positionMs: lyricPositionMs(posNow, calibrationOffset(currentTrack.uri)),
      firstLineStartMs: firstStart,
      lyricsReady: lyricsStatus === 'ready',
    });
    if (show) {
      const key = 'splash:' + currentTrack.uri;
      if (renderedKey !== key) {
        renderedKey = key;
        const palette = paletteFor(2, sceneSeed);
        document.documentElement.style.setProperty('--accent', palette.accent);
        document.documentElement.style.setProperty('--accent-ink', palette.accentInk);
        updateScene = renderSplash(stage, {
          trackName: currentTrack.name,
          artist: currentTrack.artist,
          seed: sceneSeed,
        });
      }
      return;
    }
    splashUri = null; // splash selesai/dilewati: masuk lirik/intro
    if (renderedKey === 'splash:' + currentTrack.uri) renderedKey = '';
  }
  if (!currentTrack) {
    if (renderedKey !== 'no-track') {
      renderedKey = 'no-track';
      updateScene = renderMessage(stage, 'Putar lagu di Spotify…');
    }
    return;
  }
  if (lyricsStatus === 'loading') {
    const key = 'loading:' + currentTrack.uri;
    if (renderedKey !== key) {
      renderedKey = key;
      updateScene = renderMessage(stage, currentTrack.name + ' — memuat lirik…');
    }
    return;
  }
  if (lyricsStatus === 'missing' || !currentLines) {
    const key = 'missing:' + currentTrack.uri;
    if (renderedKey !== key) {
      renderedKey = key;
      updateScene = renderMessage(stage, 'Lirik sinkron tidak ditemukan untuk lagu ini');
    }
    return;
  }

  const rawPos = clock.positionMs(nowMs);
  const calOffset = calibrationOffset(currentTrack.uri);
  // Posisi lirik = mentah + kalibrasi per lagu (tanpa lead).
  const pos = lyricPositionMs(rawPos, calOffset);
  const state = lineStateCached(currentLines, pos);

  // Intro/interlude/jeda: layar hidup (judul, countdown, preview),
  // bukan baris redup berkepanjangan.
  if (state.phase === 'interlude' || state.phase === 'waiting') {
    const nextIdx = state.phase === 'interlude' ? state.nextIndex : state.index + 1;
    const nextLine = currentLines[nextIdx] || null;
    const key = 'interlude:' + currentTrack.uri + ':' + nextIdx;
    if (renderedKey !== key) {
      renderedKey = key;
      updateScene = renderInterlude(stage, {
        trackName: currentTrack.name,
        artist: currentTrack.artist,
        nextLine,
        nextStartMs: nextLine ? nextLine.startMs : null,
        index: nextIdx,
        seed: sceneSeed,
      });
    }
    // Countdown memakai posisi mentah (+kalibrasi).
    updateScene(rawPos + calOffset);
    return;
  }
  if (state.phase === 'preview') {
    const key = 'preview:' + currentTrack.uri + ':' + state.index;
    if (renderedKey !== key) {
      renderedKey = key;
      updateScene = renderMessage(stage, currentLines[state.index].text, 'preview', {
        index: state.index, seed: sceneSeed,
      });
    }
    return;
  }
  if (state.phase === 'empty') return;

  const idx = state.index;
  const sceneName = SCENE_NAMES[(idx + sceneSeed) % SCENE_NAMES.length];
  const key = 'line:' + currentTrack.uri + ':' + idx + ':' + sceneName;
  if (renderedKey !== key) {
    renderedKey = key;
    // Tombol play/pause ikut berganti warna snap bersama scene.
    const palette = paletteFor(idx, sceneSeed);
    document.documentElement.style.setProperty('--accent', palette.accent);
    document.documentElement.style.setProperty('--accent-ink', palette.accentInk);
    updateScene = renderScene(stage, sceneName, {
      line: currentLines[idx],
      prevLine: currentLines[idx - 1] || null,
      nextLine: currentLines[idx + 1] || null,
      index: idx,
      seed: sceneSeed,
    });
  }
  updateScene(pos);
}

// ---------- setup / boot ----------

function showSetup(message) {
  setupEl.classList.add('visible');
  playBtn.classList.remove('visible');
  document.getElementById('redirect-uri').textContent = redirectUri();
  const input = document.getElementById('client-id');
  input.value = getClientId();
  if (message) toast(message, 5000);
}

function hideSetup() {
  setupEl.classList.remove('visible');
  playBtn.classList.add('visible');
  showPlayButton();
  refreshPlayIcon();
}

document.getElementById('connect').addEventListener('click', async () => {
  const id = document.getElementById('client-id').value.trim();
  if (!id) { toast('Isi Client ID dulu ya.'); return; }
  setClientId(id);
  try { await beginLogin(); }
  catch (err) { toast(err.message); }
});

async function boot() {
  try {
    await handleCallback();
  } catch (err) {
    showSetup(err.message);
    return;
  }
  if (!isConnected()) {
    showSetup();
    return;
  }
  hideSetup();
  // Poller anti tumpang-tindih: tidak ada dua poll paralel (respons
  // tidak bisa datang terbalik dan mengembalikan lagu lama), dan jadwal
  // tidak bergantung poll pertama selesai.
  poller.start();
  requestAnimationFrame(render);
}

// Tab di background di-throttle browser (interval bisa jadi 1x/menit):
// begitu tab terlihat/fokus/online lagi, poll sekarang juga supaya
// pergantian lagu yang terjadi selama tab tersembunyi langsung tampil.
// Timer worker supaya polling tidak di-throttle saat tab background:
// lirik lagu baru terdeteksi dan siap walau tab tidak terlihat.
const poller = createPoller(poll, () => pollIntervalFor({
  playing: clock.playing,
  stale: clock.stale,
  nonMusic,
  remainingMs: clock.durationMs > 0
    ? clock.durationMs - clock.positionMs(Date.now()) : undefined,
}), createWorkerTimers());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) poller.triggerNow();
});
addEventListener('focus', () => poller.triggerNow());
addEventListener('pageshow', () => poller.triggerNow());
addEventListener('online', () => poller.triggerNow());

boot();
