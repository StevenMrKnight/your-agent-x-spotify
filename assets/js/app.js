// Your agent x Spotify — visualizer lirik kinetic-typography tersinkron
// Spotify. UI setelah terhubung: lirik fullscreen + satu tombol play/pause.
// Tanpa mikrofon, tanpa listening, tanpa kontrol lain.

import { SyncClock, CalibrationStore, ClockOffsetEstimator } from './sync.js';
import {
  fetchLyrics, prepareLines, lineState, shouldCacheLyrics, lyricsRetryDelayMs,
} from './lyrics.js';
import {
  SCENE_NAMES, renderScene, renderInterlude, renderMessage, paletteFor,
} from './scenes.js';
import {
  beginLogin, handleCallback, isConnected, currentlyPlaying, setPlaying,
  getClientId, setClientId, redirectUri,
} from './spotify.js';

// Tanpa display-lead: posisi lirik = posisi lagu persis. Kata berikutnya
// tidak boleh muncul sebelum penyanyi benar-benar menyanyikannya — kalau
// vokal masih menahan "you", highlight menetap di "you", bukan loncat
// duluan ke "too".
const POLL_MS = 1000;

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
const lyricsCache = new Map(); // uri -> { lines, wordSync } (hanya hasil berhasil)

let currentTrack = null;
let currentLines = null;
let lyricsStatus = 'idle'; // idle | loading | ready | missing
let fetchSeq = 0;
let sceneSeed = 0;
let renderedKey = '';
let updateScene = () => {};
let toastTimer = null;
let idleTimer = null;
let optimisticPlaying = null;
let retryTimer = null;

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
    setTimeout(poll, 350); // konfirmasi state asli dari Spotify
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
  if (!currentTrack || !currentLines) return;
  const rawPos = clock.positionMs(Date.now());
  const starts = currentLines.map(l => l.startMs);
  const offset = calibration.calibrate(currentTrack.uri, rawPos, starts);
  if (offset !== null) {
    cachedCalOffset = { uri: null, value: 0 };
    toast('Sinkron disimpan untuk lagu ini');
  }
}

async function loadLyrics(track, attempt = 0) {
  const seq = ++fetchSeq;
  clearTimeout(retryTimer);
  if (lyricsCache.has(track.uri)) {
    applyLyrics(track, lyricsCache.get(track.uri));
    return;
  }
  lyricsStatus = 'loading';
  currentLines = null;
  renderedKey = '';
  let prepared = null;
  try {
    const result = await fetchLyrics(track);
    prepared = result
      ? { lines: prepareLines(result.lines), wordSync: result.wordSync, plain: !!result.plain }
      : null;
  } catch {
    prepared = null; // jaringan gagal: jangan cache, coba lagi
  }
  // Respons yang datang terlambat untuk lagu yang sudah dilewati dibuang.
  if (seq !== fetchSeq || !currentTrack || currentTrack.uri !== track.uri) return;
  if (shouldCacheLyrics(prepared)) {
    lyricsCache.set(track.uri, prepared);
    applyLyrics(track, prepared);
    return;
  }
  // Tidak ditemukan/gagal TIDAK di-cache dan dicoba ulang otomatis
  // selama lagu ini masih diputar — lirik tidak hilang selamanya
  // gara-gara satu fetch gagal.
  lyricsStatus = 'missing';
  currentLines = null;
  renderedKey = '';
  retryTimer = setTimeout(() => {
    if (currentTrack && currentTrack.uri === track.uri) loadLyrics(track, attempt + 1);
  }, lyricsRetryDelayMs(attempt));
}

function applyLyrics(track, prepared) {
  if (prepared && prepared.lines.length) {
    currentLines = prepared.lines;
    lyricsStatus = 'ready';
  } else {
    currentLines = null;
    lyricsStatus = 'missing';
  }
  renderedKey = '';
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
  if (!snap) {
    if (currentTrack) {
      currentTrack = null;
      currentLines = null;
      lyricsStatus = 'idle';
      renderedKey = '';
    }
    refreshPlayIcon();
    return;
  }
  // Sampel offset jam dari timing request poll ini (bila timestamp
  // snapshot masih segar; estimator menolak yang basi/mustahil).
  if (Number.isFinite(snap.sentAtMs) && Number.isFinite(snap.receivedAtMs)) {
    clockOffset.addSample({
      sentMs: snap.sentAtMs,
      receivedMs: snap.receivedAtMs,
      serverMs: snap.timestampMs,
    });
    clock.setClockOffset(clockOffset.offsetMs);
  }
  const ev = clock.ingest(snap);
  if (ev.trackChanged) {
    // Identitas lagu = URI. Lirik lama hilang seketika, bukan menunggu fetch.
    currentTrack = snap;
    currentLines = null;
    sceneSeed = Math.floor(Math.random() * SCENE_NAMES.length);
    renderedKey = '';
    loadLyrics(snap);
  } else if (currentTrack) {
    currentTrack = { ...currentTrack, ...snap };
  }
  refreshPlayIcon();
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
  } else if (state.phase === 'preview' && lines[idx]) {
    untilMs = lines[idx].startMs;
  } else if (state.phase === 'interlude') {
    const next = lines[state.nextIndex];
    if (next) untilMs = next.startMs - 2000;
  }
  cachedLineState = { lines, fromMs: pos, untilMs, state };
  return state;
}

function render() {
  requestAnimationFrame(render);
  // Posisi dari jam dinding client (dikonversi offset bersih di clock),
  // BUKAN timestamp rAF yang basisnya beda dari epoch lagu.
  const nowMs = Date.now();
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

  const pos = clock.positionMs(nowMs) + calibrationOffset(currentTrack.uri);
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
    updateScene(pos);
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
  await poll();
  setInterval(poll, POLL_MS);
  requestAnimationFrame(render);
}

boot();
