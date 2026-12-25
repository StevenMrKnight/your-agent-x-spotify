// Jam lirik: satu epoch per lagu, jalan tepat 1.00x.
//
// Snapshot Spotify (currently-playing) BUKAN suara itu sendiri: progress_ms
// bisa membeku di nilai lama sementara timestamp-nya menua. Jadi posisi
// diturunkan sekali per perubahan state dari epoch = timestamp - progress,
// lalu jam lokal berjalan dari epoch itu. Polling hanya untuk mendeteksi
// ganti lagu / pause / resume / seek.
//
// Offset jam client<->server diestimasi BERSIH dari latensi: timestamp
// snapshot adalah waktu server saat data diambil, yang terjadi di antara
// request dikirim dan respons diterima. Offset = serverMs - titik tengah
// (kirim+terima), diambil dari sampel berlatensi terendah. Latensi TIDAK
// pernah ditambahkan ke posisi lirik — menambahkan setengah latensi jalur
// Spotify (terukur 400-851 ms) pernah membuat lirik 200-425 ms mendahului
// vokal. Posisi = (sekarangClient + offsetBersih) - epoch, tanpa
// display-lead antisipatif: kata berikutnya tidak pernah dimajukan,
// highlight menetap di kata yang ditahan ("you") sampai kata berikutnya
// ("too") benar-benar mulai.
//
// Drift kecil (epoch snapshot berikutnya bergeser puluhan-ratusan ms)
// dulu diabaikan selamanya bila <400 ms, jadi lirik bisa menetap meleset.
// Sekarang drift kecil dikoreksi halus: epoch digeser smoothstep ke nilai
// baru dalam ~1 detik. Laju posisi tidak pernah negatif (monoton, tidak
// mundur) dan tidak pernah membengkok jauh dari 1.00x. Seek besar tetap
// butuh dua poll sepakat; poll outlier tunggal tetap dibuang.

// Snapshot playing yang timestamp-nya sangat tua DAN tidak konsisten
// (progress 0, atau progress+umur melewati durasi) adalah snapshot basi:
// Spotify belum mengaktifkan device-nya (laporan 2026-12-25: No
// Surprises PLAYING progress 0, timestamp ~234 dtk tua). Epoch dari
// snapshot seperti itu salah kunci — posisi melompat ke akhir lagu /
// screen lagu habis palsu — jadi ditandai basi, posisi ditahan di
// progressMs, dan pemanggil memverifikasi ulang cepat. Snapshot beku
// normal (progress di tengah, timestamp menua) BUKAN basi: ekstrapolasi
// epoch-nya memang benar.
export const STALE_SNAPSHOT_AGE_MS = 20000;
export function isStaleSnapshot(snap, clockOffsetMs = 0) {
  if (!snap || !snap.isPlaying) return false;
  if (!Number.isFinite(snap.timestampMs) || !Number.isFinite(snap.receivedAtMs)) return false;
  const ageMs = (snap.receivedAtMs + clockOffsetMs) - snap.timestampMs;
  if (ageMs <= STALE_SNAPSHOT_AGE_MS) return false;
  const progress = snap.progressMs || 0;
  if (progress === 0) return true;
  return snap.durationMs > 0 && progress + ageMs > snap.durationMs + 5000;
}

export const SEEK_TOLERANCE_MS = 400;
// Drift di atas ini dianggap seek/outlier, bukan koreksi halus.
export const DRIFT_CORRECT_MAX_MS = 1500;
// Di bawah ini drift dianggap derau timestamp, tidak dikoreksi.
export const DRIFT_DEADBAND_MS = 40;

// Estimasi offset jam server terhadap client (serverMs - clientMs).
export class ClockOffsetEstimator {
  constructor() {
    this.offsetMs = 0;
    this.bestLatencyMs = Infinity;
    this.samples = 0;
  }

  // sentMs/receivedMs: jam client saat request dikirim / respons diterima.
  // serverMs: jam server saat data diambil (timestamp snapshot Spotify).
  // Mengembalikan offset yang dipakai, atau null bila sampel ditolak.
  addSample({ sentMs, receivedMs, serverMs }) {
    if (![sentMs, receivedMs, serverMs].every(Number.isFinite)) return null;
    const latencyMs = receivedMs - sentMs;
    if (latencyMs < 0 || latencyMs > 10000) return null;
    // Data server dibuat di antara request dikirim dan respons diterima,
    // biasanya sesudah titik tengah (pemrosesan server + perjalanan
    // pulang). Memakai titik tengah persis membuat offset terlalu besar
    // dan posisi lirik mendahului vokal — highlight loncat dari kata
    // yang masih ditahan. Titik estimasi digeser ke 62% perjalanan:
    // bias sisa mengarah telat tipis, tidak pernah mendahului.
    const offsetMs = serverMs - (sentMs + latencyMs * 0.62);
    // Offset mustahil besar = timestamp snapshot basi (state lama),
    // bukan skew jam client. Sampel seperti itu jangan dipercaya.
    if (Math.abs(offsetMs) > 30000) return null;
    this.samples++;
    // Sampel latensi terendah paling simetris dan paling bisa dipercaya;
    // sampel yang jauh lebih lambat tidak menggeser offset yang bersih.
    const acceptable = latencyMs <= this.bestLatencyMs * 1.5 + 100;
    if (!acceptable) return this.offsetMs;
    this.bestLatencyMs = Math.min(this.bestLatencyMs, latencyMs);
    if (this.samples === 1) {
      this.offsetMs = offsetMs;
    } else {
      // Offset tidak boleh melompat mendadak: lompatan maju membuat
      // highlight pindah kata sebelum suaranya. Perubahan dibatasi
      // 150 ms per sampel; sampel berikutnya mengonvergensi sisanya.
      const step = Math.max(-150, Math.min(150, offsetMs - this.offsetMs));
      this.offsetMs += step;
    }
    return this.offsetMs;
  }
}

export class SyncClock {
  constructor() {
    this.uri = null;
    this.epochMs = null; // waktu server (epoch ms) saat posisi lagu = 0
    this.playing = false;
    this.pausedPosMs = 0;
    this.durationMs = 0;
    this.pendingSeekEpochMs = null;
    this.clockOffsetMs = 0; // server - client, dari ClockOffsetEstimator
    this.correction = null; // { fromEpochMs, toEpochMs, startMs, durationMs }
    this.stale = false; // snapshot terakhir basi: epoch belum terkunci
  }

  // Tidak ada lagu: identitas direset supaya snapshot berikutnya selalu
  // diperlakukan sebagai lagu baru oleh pemanggil.
  reset() {
    this.uri = null;
    this.epochMs = null;
    this.playing = false;
    this.pausedPosMs = 0;
    this.pendingSeekEpochMs = null;
    this.correction = null;
    this.stale = false;
  }

  setClockOffset(offsetMs) {
    if (Number.isFinite(offsetMs)) this.clockOffsetMs = offsetMs;
  }

  // Epoch efektif pada waktu client nowMs, termasuk koreksi drift yang
  // sedang berjalan (smoothstep: mulai & selesai tanpa sentakan).
  effectiveEpochMs(nowMs) {
    const c = this.correction;
    if (!c) return this.epochMs;
    const t = (nowMs - c.startMs) / c.durationMs;
    if (t >= 1) {
      this.epochMs = c.toEpochMs;
      this.correction = null;
      return this.epochMs;
    }
    if (t <= 0) return c.fromEpochMs;
    const s = t * t * (3 - 2 * t);
    return c.fromEpochMs + (c.toEpochMs - c.fromEpochMs) * s;
  }

  startCorrection(toEpochMs, nowMs) {
    const fromEpochMs = this.effectiveEpochMs(nowMs);
    const drift = toEpochMs - fromEpochMs;
    // Durasi sebanding drift: kemiringan epoch maksimum smoothstep
    // 1.5*|drift|/durasi dibatasi (lihat di bawah), jadi laju posisi
    // selalu maju (monoton), tidak pernah mundur.
    // Koreksi yang memajukan posisi (epoch bergerak lebih awal) dibatasi
    // jauh lebih lambat: laju posisi maksimum 1,15x, supaya kata yang
    // sedang ditahan tidak dikejar dan ditinggal sebelum suaranya pindah.
    // Koreksi yang menahan posisi boleh lebih cepat (laju minimum 0,55x).
    const durationMs = drift < 0
      ? Math.max(1000, Math.abs(drift) * 10)
      : Math.max(1000, Math.abs(drift) / 0.3);
    this.correction = { fromEpochMs, toEpochMs, startMs: nowMs, durationMs };
  }

  // snapshot: { uri, progressMs, timestampMs, isPlaying, durationMs,
  //             receivedAtMs? } — timestampMs/progressMs dalam waktu server,
  // receivedAtMs dalam waktu client (untuk memulai koreksi drift).
  // Mengembalikan event: { trackChanged, seeked, paused, resumed }
  ingest(snap, nowMs) {
    const ev = { trackChanged: false, seeked: false, paused: false, resumed: false, stale: false };
    if (!snap || !snap.uri) return ev;
    const now = Number.isFinite(nowMs) ? nowMs
      : Number.isFinite(snap.receivedAtMs) ? snap.receivedAtMs
      : Date.now();
    this.durationMs = snap.durationMs || this.durationMs;
    const impliedEpoch = snap.timestampMs - snap.progressMs;
    const stale = isStaleSnapshot(snap, this.clockOffsetMs);
    ev.stale = stale;

    if (snap.uri !== this.uri) {
      this.uri = snap.uri;
      this.pendingSeekEpochMs = null;
      this.correction = null;
      this.playing = !!snap.isPlaying;
      this.stale = stale;
      if (this.playing && !stale) this.epochMs = impliedEpoch;
      else {
        // Basi: jangan kunci epoch salah. Posisi ditahan di progressMs
        // sampai snapshot segar berikutnya mengunci epoch sebenarnya;
        // identitas lagu tetap berganti supaya lirik/splash jalan.
        this.epochMs = null;
        this.pausedPosMs = snap.progressMs;
      }
      ev.trackChanged = true;
      return ev;
    }

    if (stale) {
      // Lagu sama, snapshot basi: epoch yang sudah terkunci jangan
      // ditimpa data tua. Pemanggil verifikasi ulang cepat.
      this.stale = true;
      return ev;
    }
    this.stale = false;

    if (!snap.isPlaying) {
      if (this.playing) ev.paused = true;
      this.playing = false;
      this.pausedPosMs = snap.progressMs;
      this.pendingSeekEpochMs = null;
      this.correction = null;
      return ev;
    }

    if (!this.playing || this.epochMs === null) {
      // Resume: epoch baru dari snapshot, jangan melompat sejauh lama pause.
      this.playing = true;
      this.epochMs = impliedEpoch;
      this.pendingSeekEpochMs = null;
      this.correction = null;
      ev.resumed = true;
      return ev;
    }

    // Sedang playing dan tetap playing.
    const drift = impliedEpoch - this.effectiveEpochMs(now);
    if (Math.abs(drift) <= DRIFT_DEADBAND_MS) {
      this.pendingSeekEpochMs = null;
      return ev;
    }
    if (Math.abs(drift) <= DRIFT_CORRECT_MAX_MS) {
      // Drift kecil: koreksi halus sampai tuntas, jangan diabaikan.
      // Bila koreksi ke target yang sama sudah berjalan, biarkan selesai.
      if (!this.correction ||
          Math.abs(this.correction.toEpochMs - impliedEpoch) > DRIFT_DEADBAND_MS) {
        this.startCorrection(impliedEpoch, now);
      }
      this.pendingSeekEpochMs = null;
      return ev;
    }
    // Lompatan besar: seek sungguhan atau poll outlier. Butuh dua poll
    // sepakat sebelum epoch dipindah mendadak.
    if (
      this.pendingSeekEpochMs !== null &&
      Math.abs(impliedEpoch - this.pendingSeekEpochMs) <= SEEK_TOLERANCE_MS
    ) {
      this.epochMs = impliedEpoch;
      this.correction = null;
      this.pendingSeekEpochMs = null;
      ev.seeked = true;
      return ev;
    }
    this.pendingSeekEpochMs = impliedEpoch;
    return ev;
  }

  // nowMs: jam client. Dikonversi ke jam server dengan offset bersih;
  // latensi request tidak ikut masuk ke posisi.
  positionMs(nowMs) {
    let pos;
    if (this.playing && this.epochMs !== null) {
      pos = (nowMs + this.clockOffsetMs) - this.effectiveEpochMs(nowMs);
    } else pos = this.pausedPosMs;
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
    // Bias global TIDAK PERNAH memajukan lagu yang belum dikalibrasi:
    // kalibrasi positif di satu lagu (jamnya tertinggal) belum tentu
    // berlaku di lagu lain, dan memajukan posisi membuat highlight
    // loncat dari kata yang masih ditahan. Bias negatif (menahan)
    // tetap dibagikan; positif hanya berlaku per lagu yang dikalibrasi.
    return Math.min(0, this.globalBiasMs());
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
