// Jam lirik: satu epoch per lagu, jalan tepat 1.00x.
//
// Snapshot Spotify (currently-playing) BUKAN suara itu sendiri: progress_ms
// bisa membeku di nilai lama sementara timestamp-nya menua. Jadi posisi
// diturunkan sekali per perubahan state dari epoch = timestamp - progress,
// lalu jam lokal berjalan dari epoch itu. Polling hanya untuk mendeteksi
// ganti lagu / pause / resume / seek. Menghitung ulang kompensasi latency
// atau membengkokkan laju jam tiap poll membuat lirik terasa bergantian
// cepat-lambat — lebih buruk daripada offset kecil yang stabil.

export const SEEK_TOLERANCE_MS = 400;

export class SyncClock {
  constructor() {
    this.uri = null;
    this.epochMs = null; // waktu (epoch ms) saat posisi lagu = 0, saat playing
    this.playing = false;
    this.pausedPosMs = 0;
    this.durationMs = 0;
    this.pendingSeekEpochMs = null;
  }

  // snapshot: { uri, progressMs, timestampMs, isPlaying, durationMs }
  // Mengembalikan event: { trackChanged, seeked, paused, resumed }
  ingest(snap) {
    const ev = { trackChanged: false, seeked: false, paused: false, resumed: false };
    if (!snap || !snap.uri) return ev;
    this.durationMs = snap.durationMs || this.durationMs;
    const impliedEpoch = snap.timestampMs - snap.progressMs;

    if (snap.uri !== this.uri) {
      this.uri = snap.uri;
      this.pendingSeekEpochMs = null;
      this.playing = !!snap.isPlaying;
      if (this.playing) this.epochMs = impliedEpoch;
      else this.pausedPosMs = snap.progressMs;
      ev.trackChanged = true;
      return ev;
    }

    if (!snap.isPlaying) {
      if (this.playing) ev.paused = true;
      this.playing = false;
      this.pausedPosMs = snap.progressMs;
      this.pendingSeekEpochMs = null;
      return ev;
    }

    if (!this.playing) {
      // Resume: epoch baru dari snapshot, jangan melompat sejauh lama pause.
      this.playing = true;
      this.epochMs = impliedEpoch;
      this.pendingSeekEpochMs = null;
      ev.resumed = true;
      return ev;
    }

    // Sedang playing dan tetap playing: epoch yang sudah terkunci tidak
    // diganggu kecuali ada seek yang terkonfirmasi dua poll sepakat.
    const drift = impliedEpoch - this.epochMs;
    if (Math.abs(drift) <= SEEK_TOLERANCE_MS) {
      this.pendingSeekEpochMs = null;
      return ev;
    }
    if (
      this.pendingSeekEpochMs !== null &&
      Math.abs(impliedEpoch - this.pendingSeekEpochMs) <= SEEK_TOLERANCE_MS
    ) {
      this.epochMs = impliedEpoch;
      this.pendingSeekEpochMs = null;
      ev.seeked = true;
      return ev;
    }
    // Poll tunggal yang menyimpang: abaikan dulu, tunggu poll berikutnya.
    this.pendingSeekEpochMs = impliedEpoch;
    return ev;
  }

  positionMs(nowMs) {
    let pos;
    if (this.playing && this.epochMs !== null) pos = nowMs - this.epochMs;
    else pos = this.pausedPosMs;
    if (pos < 0) pos = 0;
    if (this.durationMs > 0 && pos > this.durationMs) pos = this.durationMs;
    return pos;
  }
}

// Kalibrasi double-tap: offset per URI + bias global (median kalibrasi
// terakhir) untuk lagu yang belum pernah dikalibrasi. Tanpa UI tambahan.
export class CalibrationStore {
  constructor(storage) {
    this.storage = storage; // { getItem, setItem } — localStorage atau mock
    this.key = 'vxs-calibration-v1';
    this.data = { perUri: {}, recent: [] };
    try {
      const raw = storage.getItem(this.key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.data.perUri = parsed.perUri || {};
          this.data.recent = Array.isArray(parsed.recent) ? parsed.recent : [];
        }
      }
    } catch { /* abaikan data rusak */ }
  }

  save() {
    try { this.storage.setItem(this.key, JSON.stringify(this.data)); } catch { /* penuh/private mode */ }
  }

  globalBiasMs() {
    const r = this.data.recent.slice(-5);
    if (!r.length) return 0;
    const sorted = [...r].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  offsetFor(uri) {
    if (uri && Object.prototype.hasOwnProperty.call(this.data.perUri, uri)) {
      return this.data.perUri[uri];
    }
    return this.globalBiasMs();
  }

  // Tap tepat saat baris mulai dinyanyikan: offset membuat posisi tampil
  // sama dengan awal baris. Tap yang jauh dari awal baris mana pun diabaikan.
  calibrate(uri, rawPosMs, lineStartsMs, maxDistanceMs = 3000) {
    if (!uri || !lineStartsMs || !lineStartsMs.length) return null;
    let nearest = null;
    for (const start of lineStartsMs) {
      if (nearest === null || Math.abs(start - rawPosMs) < Math.abs(nearest - rawPosMs)) {
        nearest = start;
      }
    }
    const offset = nearest - rawPosMs;
    if (Math.abs(offset) > maxDistanceMs) return null;
    const clamped = Math.max(-5000, Math.min(5000, Math.round(offset)));
    this.data.perUri[uri] = clamped;
    this.data.recent.push(clamped);
    if (this.data.recent.length > 20) this.data.recent = this.data.recent.slice(-20);
    this.save();
    return clamped;
  }
}
