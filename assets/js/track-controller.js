// Pengendali pergantian lagu + penjadwal poll.
//
// Bug yang dicegah di sini (dilaporkan pemilik 2026-12-25: Back In Black
// diganti Dinda tapi lirik tetap Back In Black):
// - Poll yang tumpang-tindih: respons poll lama bisa tiba SETELAH poll
//   baru dan mengembalikan lagu/lirik sebelumnya. Poller tidak pernah
//   menjalankan dua poll bersamaan; permintaan poll saat satu sedang
//   jalan digabung jadi satu poll susulan segera setelahnya.
// - Identitas lagu dicek dari URI snapshot vs URI yang sedang tampil,
//   bukan hanya dari event clock. Snapshot kosong (204 di antara lagu)
//   mereset identitas, jadi lagu yang sama yang kembali tetap memuat
//   ulang liriknya, dan lagu baru saat pause tetap mengganti lirik.
// - Fetch lirik lambat/gagal untuk lagu lama tidak boleh menimpa lagu
//   baru (token urutan + cek URI), dan kegagalan dicoba ulang hanya
//   selama lagu itu masih yang tampil.

import {
  fetchLyrics, prepareLines, shouldCacheLyrics, lyricsRetryDelayMs,
} from './lyrics.js';

// --- Lagu habis -------------------------------------------------------
// Screen penutup khusus saat lagu selesai, bukan lirik lama membeku dan
// bukan pesan "putar lagu". Lagu dianggap habis bila:
// - posisi mencapai/melewati durasi selagi playing (jam lagu di-clamp
//   di durasi, jadi kesamaan persis adalah tandanya), atau
// - playback berhenti (pause) di ujung lagu, dalam 1 dtk terakhir, atau
// - snapshot kosong datang sesudah posisi terakhir yang terlihat
//   playing berada dalam 2,5 dtk terakhir (poll 1 dtk + latensi:
//   lagu bisa selesai di antara dua poll lalu Spotify membalas 204).
// Pause di tengah lagu BUKAN lagu habis. Screen penutup lepas lagi bila
// posisi mundur jelas dari ujung (seek mundur / replay lagu yang sama),
// dengan histeresis supaya koreksi drift kecil di ujung tidak membuat
// screen berkedip. Lagu berikutnya yang mulai selalu menggantikannya
// lewat pergantian URI biasa.
export const PAUSED_AT_END_MS = 1000;
export const EMPTY_AFTER_END_MS = 2500;
export const END_CLEAR_MS = 1500;

export function isTrackEnded({ positionMs, durationMs, playing }) {
  if (!durationMs || durationMs <= 0 || !Number.isFinite(positionMs)) return false;
  if (playing) return positionMs >= durationMs;
  return positionMs >= durationMs - PAUSED_AT_END_MS;
}

// Penjadwal poll anti tumpang-tindih. pollFn boleh async dan boleh
// melempar; jadwal berikutnya selalu dipasang setelah poll selesai,
// jadi satu poll yang lambat/gagal tidak menghentikan polling.
export function createPoller(pollFn, intervalMs, timers = {}) {
  const setT = timers.setTimeout || setTimeout;
  const clearT = timers.clearTimeout || clearTimeout;
  let timer = null;
  let inFlight = false;
  let pendingNow = false;
  let stopped = false;

  async function run() {
    if (stopped) return;
    if (inFlight) { pendingNow = true; return; }
    inFlight = true;
    try {
      await pollFn();
    } catch {
      // pollFn menangani errornya sendiri; penjadwal tidak boleh mati.
    } finally {
      inFlight = false;
      if (stopped) return;
      if (pendingNow) {
        pendingNow = false;
        run();
      } else {
        clearTimeout(timer);
        timer = setT(run, intervalMs);
      }
    }
  }

  return {
    start() { stopped = false; run(); },
    // Minta poll sekarang (tab kembali terlihat, fokus, online).
    // Bila satu poll sedang jalan, poll susulan jalan segera setelahnya
    // — tidak paralel, jadi respons tidak bisa datang terbalik urutan.
    triggerNow() {
      if (stopped) return;
      clearTimeout(timer);
      run();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    get inFlight() { return inFlight; },
  };
}

export class TrackController {
  // deps.fetchLyricsFn / prepareFn / timers bisa diinjeksi untuk tes.
  constructor(deps = {}) {
    this.fetchLyricsFn = deps.fetchLyricsFn || fetchLyrics;
    this.prepareFn = deps.prepareFn || prepareLines;
    this.setT = deps.setTimeout || setTimeout;
    this.clearT = deps.clearTimeout || clearTimeout;
    this.onTrackChanged = deps.onTrackChanged || (() => {});
    this.cache = new Map(); // uri -> { lines, wordSync, plain } (hanya berhasil)
    this.currentTrack = null;
    this.currentLines = null;
    this.lyricsStatus = 'idle'; // idle | loading | ready | missing
    this.fetchSeq = 0;
    this.retryTimer = null;
    // Lagu yang sudah habis dan screen penutupnya sedang tampil
    // ({ uri, name, artist, durationMs } atau null). Tetap ada walau
    // snapshot kosong sesudahnya mengosongkan currentTrack.
    this.endedTrack = null;
    this.lastPlayback = null; // { uri, positionMs, playing, durationMs }
  }

  // Catat posisi/playback terakhir lagu yang tampil (dipanggil render
  // loop tiap frame dan dari snapshot). Mengembalikan endedTrack.
  notePlayback(positionMs, playing) {
    const track = this.currentTrack;
    if (!track) return this.endedTrack;
    const durationMs = track.durationMs || 0;
    this.lastPlayback = { uri: track.uri, positionMs, playing: !!playing, durationMs };
    if (isTrackEnded({ positionMs, durationMs, playing })) {
      this.endedTrack = {
        uri: track.uri, name: track.name, artist: track.artist, durationMs,
      };
    } else if (this.endedTrack && this.endedTrack.uri === track.uri &&
        durationMs > 0 && positionMs < durationMs - END_CLEAR_MS &&
        (playing || positionMs > 1000)) {
      // Seek mundur / replay lagu yang sama: kembali ke lirik.
      // Pause persis di 0 sesudah habis bukan seek: Spotify mereset
      // progress ke 0 saat antrean selesai, screen penutup tetap
      // tampil sampai lagu benar-benar diputar lagi.
      this.endedTrack = null;
    }
    return this.endedTrack;
  }

  // Snapshot kosong: tidak ada lagu. Identitas direset penuh supaya
  // snapshot berikutnya — lagu apa pun, termasuk yang sama — selalu
  // diperlakukan sebagai pergantian dan lirik dimuat ulang.
  handleNoTrack() {
    const had = !!this.currentTrack;
    // Snapshot kosong sesudah lagu selesai (204 di akhir antrean):
    // screen penutup tetap tampil dengan judul/artis lagu itu, bukan
    // pesan "putar lagu". Snapshot kosong di tengah lagu (Spotify
    // ditutup/dihentikan) bukan lagu habis: screen penutup dibersihkan.
    const last = this.lastPlayback;
    if (this.currentTrack && !this.endedTrack && last &&
        last.uri === this.currentTrack.uri && last.playing &&
        last.durationMs > 0 &&
        last.positionMs >= last.durationMs - EMPTY_AFTER_END_MS) {
      const t = this.currentTrack;
      this.endedTrack = {
        uri: t.uri, name: t.name, artist: t.artist, durationMs: t.durationMs,
      };
    } else if (this.currentTrack && this.endedTrack &&
        this.endedTrack.uri !== this.currentTrack.uri) {
      this.endedTrack = null;
    }
    this.currentTrack = null;
    this.currentLines = null;
    this.lyricsStatus = 'idle';
    this.fetchSeq++; // batalkan fetch yang sedang jalan
    this.clearT(this.retryTimer);
    return had;
  }

  // Mengembalikan true bila lagu berganti (URI beda dari yang tampil,
  // termasuk dari keadaan kosong, termasuk saat pause).
  handleSnapshot(snap) {
    if (!snap || !snap.uri) return this.handleNoTrack();
    const changed = !this.currentTrack || this.currentTrack.uri !== snap.uri;
    if (changed) {
      // Lirik lama hilang seketika, bukan menunggu fetch lagu baru.
      // Screen penutup lagu sebelumnya juga langsung lepas: lagu
      // berikutnya (atau replay sesudah snapshot kosong) tampil lirik.
      this.currentTrack = snap;
      this.currentLines = null;
      this.lyricsStatus = 'loading';
      this.endedTrack = null;
      this.lastPlayback = null;
      this.clearT(this.retryTimer);
      this.onTrackChanged(snap);
      this.loadLyrics(snap);
    } else {
      this.currentTrack = { ...this.currentTrack, ...snap };
    }
    // Snapshot pause di ujung lagu = playback berhenti di akhir;
    // snapshot seek mundur/replay melepas screen penutup. Posisi
    // playing yang presisi dicatat render loop lewat notePlayback.
    if (Number.isFinite(snap.progressMs)) {
      this.notePlayback(snap.progressMs, snap.isPlaying);
    }
    return changed;
  }

  async loadLyrics(track, attempt = 0) {
    const seq = ++this.fetchSeq;
    this.clearT(this.retryTimer);
    if (this.cache.has(track.uri)) {
      // Cache hanya diterapkan bila lagu ini masih yang tampil.
      if (this.currentTrack && this.currentTrack.uri === track.uri) {
        this.applyLyrics(this.cache.get(track.uri));
      }
      return;
    }
    this.lyricsStatus = 'loading';
    this.currentLines = null;
    let prepared = null;
    try {
      const result = await this.fetchLyricsFn(track);
      prepared = result
        ? { lines: this.prepareFn(result.lines), wordSync: result.wordSync, plain: !!result.plain }
        : null;
    } catch {
      prepared = null; // jaringan gagal: jangan cache, coba lagi
    }
    // Respons terlambat untuk lagu yang sudah dilewati dibuang, walau
    // fetch-nya baru selesai setelah lagu baru tampil.
    if (seq !== this.fetchSeq || !this.currentTrack ||
        this.currentTrack.uri !== track.uri) return;
    if (shouldCacheLyrics(prepared)) {
      this.cache.set(track.uri, prepared);
      this.applyLyrics(prepared);
      return;
    }
    this.lyricsStatus = 'missing';
    this.currentLines = null;
    this.retryTimer = this.setT(() => {
      if (this.currentTrack && this.currentTrack.uri === track.uri) {
        this.loadLyrics(track, attempt + 1);
      }
    }, lyricsRetryDelayMs(attempt));
  }

  applyLyrics(prepared) {
    if (prepared && prepared.lines.length) {
      this.currentLines = prepared.lines;
      this.lyricsStatus = 'ready';
    } else {
      this.currentLines = null;
      this.lyricsStatus = 'missing';
    }
  }
}
