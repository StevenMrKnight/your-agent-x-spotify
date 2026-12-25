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
// Drift kecil (<=600 ms) dikoreksi halus: epoch digeser smoothstep ke
// nilai baru dalam ~1 detik, monoton tidak mundur. Selisih lebih besar
// dari itu BUKAN dikejar pelan-pelan dan BUKAN ditutup lead tampilan:
// atas pilihan pemilik (2026-12-25) lirik langsung LOMPAT (timeskip/
// snap) ke baris/kata yang sedang dinyanyikan pada frame itu juga.
// Lompatan sangat besar (>5 dtk) masih diperlakukan seek/outlier:
// butuh dua poll sepakat sebelum epoch dipindah. Snapshot yang posisi
// tersiratnya mustahil (di luar durasi lagu) selalu ditolak.

// Snapshot playing hanya basi bila MUSTAHIL secara aritmetika:
// progress+umur melewati durasi+margin wajar, atau timestamp berada
// jauh di masa depan. Timestamp tua saja BUKAN basi: timestamp adalah
// waktu perubahan state terakhir, jadi progress 0 dengan timestamp
// 150 dtk tua pada lagu 231 dtk (Chamber Of Reflection, laporan
// 2026-12-25) adalah epoch valid — lagu mulai 150 dtk lalu dan
// posisinya memang ~150 dtk. Aturan lama (progress 0 + umur >20 dtk
// = basi) membuat lirik lagu seperti itu delay sebesar umur snapshot
// dan countdown intro salah. Sebaliknya No Surprises (progress 0,
// umur ~234 dtk, durasi 229 dtk) mustahil masih playing di lagu itu:
// epoch-nya salah kunci — posisi melompat ke akhir lagu / screen
// lagu habis palsu. TAPI posisi juga tidak boleh DIBEKUKAN di
// progressMs: laporan lanjutan pemilik, hitung mundur intro tidak jalan
// padahal lagu sudah terputar, karena posisi ditahan selama snapshot
// segar belum datang (bisa lama bila Spotify tidak dibuka). Jadi lagu
// basi di-anchor provisional: posisi terakhir yang diketahui
// (progressMs) pada saat snapshot diterima, lalu jam lokal
// mengekstrapolasinya 1.00x selama playing — countdown bergerak tiap
// detik. Snapshot segar berikutnya melompatkan epoch provisional ke
// epoch sebenarnya (snap bila selisih >600 ms, halus bila kecil).
// Snapshot beku normal (progress di tengah, timestamp menua) BUKAN
// basi: ekstrapolasi epoch-nya memang benar.
// Margin wajar di atas durasi sebelum snapshot dinyatakan mustahil
// (latensi request + derau jam). Kecil saja: No Surprises hanya
// melewati durasinya ~5 dtk dan harus tetap tertangkap basi.
export const STALE_DURATION_MARGIN_MS = 2000;
// Timestamp sejauh ini di masa depan tidak bisa dijelaskan skew jam
// wajar (estimator offset juga menolak sampel >30 dtk).
export const STALE_FUTURE_MS = 30000;
export function isStaleSnapshot(snap, clockOffsetMs = 0) {
  if (!snap || !snap.isPlaying) return false;
  if (!Number.isFinite(snap.timestampMs) || !Number.isFinite(snap.receivedAtMs)) return false;
  const ageMs = (snap.receivedAtMs + clockOffsetMs) - snap.timestampMs;
  if (ageMs < -STALE_FUTURE_MS) return true;
  const progress = snap.progressMs || 0;
  return snap.durationMs > 0 &&
    progress + ageMs > snap.durationMs + STALE_DURATION_MARGIN_MS;
}

export const SEEK_TOLERANCE_MS = 400;
// Drift <= ini dikoreksi halus monoton; di atasnya lirik lompat (snap)
// langsung ke posisi sebenarnya, tidak mengejar pelan-pelan.
export const DRIFT_CORRECT_MAX_MS = 600;
export const SNAP_THRESHOLD_MS = DRIFT_CORRECT_MAX_MS;
// Snap seketika hanya untuk selisih wajar tertinggal/kepagian. Lompatan
// lebih besar dari ini bisa seek pengguna atau poll outlier: butuh dua
// poll sepakat (atau snap pada poll kedua yang konsisten).
export const SNAP_MAX_MS = 5000;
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

// Waktu server mana yang layak jadi sampel offset jam untuk snapshot
// ini. timestamp snapshot Spotify adalah cap PERUBAHAN STATE terakhir
// (mis. lagu mulai, progress membeku di 0), bukan waktu server saat
// respons dibuat — memakainya sebagai sampel offset menyeret offset
// mundur sampai 150 ms/poll selama intro (umur timestamp <30 dtk
// masih lolos estimator), dan untuk snapshot beku lama (Baby Doll
// 2026-12-25: progress 0 + timestamp identik berpoll-poll) sampelnya
// ditolak estimator sehingga skew jam client tidak pernah terkoreksi
// dan epoch ekstrapolasi meleset diam-diam (snapshot identik = drift
// selalu 0, snap tidak pernah tahu). Jadi sampel offset selalu dari
// waktu server saat respons dibuat (serverNowMs dari header Date,
// presisi detik, +500 ms titik tengahnya) bila tersedia; timestamp
// hanya fallback bila header Date tidak ada.
export function offsetSampleServerMs(snap) {
  if (!snap) return null;
  if (Number.isFinite(snap.serverNowMs)) return snap.serverNowMs + 500;
  return snap.timestampMs;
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
    // Epoch provisional dari snapshot basi: anchor lokal (progressMs
    // saat diterima) yang diekstrapolasi jam lokal supaya posisi &
    // countdown tetap bergerak; di-snap ke epoch sebenarnya saat
    // snapshot segar datang bila selisihnya >600 ms.
    this.provisional = false;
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
    this.provisional = false;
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

  startCorrection(toEpochMs, nowMs, maxDurationMs = Infinity) {
    const fromEpochMs = this.effectiveEpochMs(nowMs);
    const drift = toEpochMs - fromEpochMs;
    // Durasi sebanding drift: kemiringan epoch maksimum smoothstep
    // 1.5*|drift|/durasi dibatasi (lihat di bawah), jadi laju posisi
    // selalu maju (monoton), tidak pernah mundur.
    // Koreksi yang memajukan posisi (epoch bergerak lebih awal) dibatasi
    // jauh lebih lambat: laju posisi maksimum 1,15x, supaya kata yang
    // sedang ditahan tidak dikejar dan ditinggal sebelum suaranya pindah.
    // Koreksi yang menahan posisi boleh lebih cepat (laju minimum 0,55x).
    let durationMs = drift < 0
      ? Math.max(1000, Math.abs(drift) * 10)
      : Math.max(1000, Math.abs(drift) / 0.3);
    // Koreksi halus hanya untuk selisih kecil (<=600 ms; pemulihan
    // provisional yang meleset jauh di-snap di ingest, bukan di sini).
    // maxDurationMs membatasi durasi koreksi kecil itu. Untuk drift
    // positif (posisi harus
    // mundur) durasi minimal dijaga >=1,7x drift agar posisi tetap
    // monoton maju, tidak berbalik arah.
    if (Number.isFinite(maxDurationMs)) {
      durationMs = Math.min(durationMs, maxDurationMs);
      if (drift > 0) durationMs = Math.max(durationMs, Math.min(drift * 1.7, 10000));
      durationMs = Math.max(600, durationMs);
    }
    this.correction = { fromEpochMs, toEpochMs, startMs: nowMs, durationMs };
  }

  // snapshot: { uri, progressMs, timestampMs, isPlaying, durationMs,
  //             receivedAtMs? } — timestampMs/progressMs dalam waktu server,
  // receivedAtMs dalam waktu client (untuk memulai koreksi drift).
  // Mengembalikan event: { trackChanged, seeked, snapped, paused, resumed, stale }
  ingest(snap, nowMs) {
    const ev = { trackChanged: false, seeked: false, snapped: false, paused: false, resumed: false, stale: false };
    if (!snap || !snap.uri) return ev;
    const now = Number.isFinite(nowMs) ? nowMs
      : Number.isFinite(snap.receivedAtMs) ? snap.receivedAtMs
      : Date.now();
    // Durasi lagu lama tidak boleh terbawa ke lagu baru: clamp posisi
    // memakai durasi lagu yang salah bisa menempelkan posisi lagu baru
    // di ujung dan memicu screen lagu habis palsu.
    this.durationMs = snap.uri === this.uri
      ? (snap.durationMs || this.durationMs)
      : (snap.durationMs || 0);
    const impliedEpoch = snap.timestampMs - snap.progressMs;
    const stale = isStaleSnapshot(snap, this.clockOffsetMs);
    ev.stale = stale;
    // Outlier mustahil lagu yang sama: posisi tersirat snapshot segar
    // berada di luar durasi lagu (atau progress negatif). Jangan snap,
    // jangan pindahkan epoch — tampilan tetap di posisi terpercaya.
    if (snap.uri === this.uri && snap.isPlaying && !stale &&
        (Number.isFinite(nowMs) || Number.isFinite(snap.receivedAtMs))) {
      const impliedPosMs = (now + this.clockOffsetMs) - impliedEpoch;
      const dur = snap.durationMs || this.durationMs;
      if (!Number.isFinite(impliedPosMs) || snap.progressMs < 0 ||
          impliedPosMs < -STALE_DURATION_MARGIN_MS ||
          (dur > 0 && impliedPosMs > dur + STALE_DURATION_MARGIN_MS)) {
        return ev;
      }
    }

    if (snap.uri !== this.uri) {
      this.uri = snap.uri;
      this.pendingSeekEpochMs = null;
      this.correction = null;
      this.playing = !!snap.isPlaying;
      this.stale = stale;
      this.provisional = false;
      this.pausedPosMs = snap.progressMs || 0;
      if (this.playing && stale) {
        // Basi tapi lagu jalan: anchor provisional dari posisi
        // terakhir yang diketahui pada jam lokal saat diterima.
        // Posisi/countdown bergerak 1.00x, tidak membeku menunggu
        // Spotify dibuka; snapshot segar melompatkannya ke posisi asli.
        this.epochMs = (now + this.clockOffsetMs) - snap.progressMs;
        this.provisional = true;
      } else if (this.playing) {
        this.epochMs = impliedEpoch;
      } else {
        this.epochMs = null;
        this.pausedPosMs = snap.progressMs;
      }
      ev.trackChanged = true;
      return ev;
    }

    if (stale) {
      // Snapshot beku yang sama terus datang sementara ekstrapolasi
      // epoch sudah melewati durasi lagu + margin dan statusnya tetap
      // PLAYING (Baby Doll 2026-12-25: progress 0 + timestamp tetap
      // identik bahkan 30+ dtk sesudah lagu seharusnya habis): epoch
      // lama terbukti bukan lagi posisi asli — lagu diputar ulang /
      // state berubah tanpa snapshot segar. Mempertahankannya membuat
      // lirik membeku di screen lagu-habis sementara musik jalan
      // (terasa delay total). Anchor ulang provisional dari progress
      // snapshot pada jam lokal; snapshot segar berikutnya melompatkan
      // ke posisi sebenarnya lewat jalur provisional di bawah.
      const dur = snap.durationMs || this.durationMs;
      if (this.playing && this.epochMs !== null && dur > 0 &&
          snap.progressMs < dur - STALE_DURATION_MARGIN_MS &&
          (now + this.clockOffsetMs) - this.effectiveEpochMs(now) >
            dur + STALE_DURATION_MARGIN_MS) {
        this.epochMs = (now + this.clockOffsetMs) - snap.progressMs;
        this.correction = null;
        this.pendingSeekEpochMs = null;
        this.provisional = true;
        this.stale = true;
        ev.snapped = true;
        return ev;
      }
      // Lagu sama, snapshot basi: epoch terkunci/provisional jangan
      // ditimpa data tua dan jangan di-anchor ulang (itu membekukan/
      // mengulang countdown). Ekstrapolasi lokal jalan terus;
      // pemanggil verifikasi ulang cepat.
      this.stale = true;
      if (!this.playing) {
        // Snapshot basi bilang playing padahal jam berhenti (pause
        // tanpa snapshot segar): hidupkan lagi dari posisi terakhir
        // terpercaya supaya countdown bergerak.
        this.playing = true;
        this.epochMs = (now + this.clockOffsetMs) - this.pausedPosMs;
        this.provisional = true;
      } else if (this.epochMs === null) {
        this.epochMs = (now + this.clockOffsetMs) - snap.progressMs;
        this.provisional = true;
      }
      return ev;
    }
    this.stale = false;

    if (!snap.isPlaying) {
      if (this.playing) ev.paused = true;
      this.playing = false;
      this.pausedPosMs = snap.progressMs;
      this.pendingSeekEpochMs = null;
      this.correction = null;
      this.provisional = false;
      return ev;
    }

    if (this.provisional && this.epochMs !== null) {
      // Snapshot segar pertama sesudah basi: epoch provisional hanya
      // tebakan lokal. Selisih >600 ms -> LOMPAT seketika ke baris/kata
      // yang sedang dinyanyikan (pilihan pemilik, menggantikan lead);
      // selisih kecil dikoreksi halus monoton seperti drift biasa.
      this.playing = true;
      this.provisional = false;
      this.pendingSeekEpochMs = null;
      const drift = impliedEpoch - this.effectiveEpochMs(now);
      if (Math.abs(drift) > SNAP_THRESHOLD_MS) {
        this.epochMs = impliedEpoch;
        this.correction = null;
        ev.snapped = true;
      } else if (Math.abs(drift) > DRIFT_DEADBAND_MS) {
        this.startCorrection(impliedEpoch, now, 2500);
      } else {
        this.epochMs = impliedEpoch;
        this.correction = null;
      }
      ev.resumed = true;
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
      // Drift kecil (<=600 ms): koreksi halus sampai tuntas, monoton.
      // Bila koreksi ke target yang sama sudah berjalan, biarkan selesai.
      if (!this.correction ||
          Math.abs(this.correction.toEpochMs - impliedEpoch) > DRIFT_DEADBAND_MS) {
        this.startCorrection(impliedEpoch, now);
      }
      this.pendingSeekEpochMs = null;
      return ev;
    }
    if (Math.abs(drift) <= SNAP_MAX_MS) {
      // Tertinggal/kepagian >600 ms: LOMPAT seketika ke posisi
      // sebenarnya — lirik langsung di baris/kata yang dinyanyikan,
      // tanpa lead dan tanpa mengejar pelan-pelan. Cache render di
      // app berbasis rentang posisi, jadi frame berikutnya menggambar
      // baris baru (atau kata baru dalam baris yang sama).
      this.epochMs = impliedEpoch;
      this.correction = null;
      this.pendingSeekEpochMs = null;
      ev.snapped = true;
      return ev;
    }
    // Lompatan sangat besar: seek sungguhan atau poll outlier. Butuh
    // dua poll sepakat; poll kedua yang konsisten men-snap epoch.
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

// Bias global negatif yang dibagikan ke lagu belum-terkalibrasi
// dibatasi segini: kalibrasi lagu lain bisa -2 dtk (jam lagu itu
// tertinggal), dan membagikannya utuh membuat lirik lagu baru yang
// sebenarnya pas tampil detik-detik TERTINGGAL dari vokal (laporan
// Baby Doll 2026-12-25). -300 ms cukup sebagai perlindungan kata
// ditahan tanpa menyeret lagu baru ke belakang. Offset per lagu yang
// benar-benar dikalibrasi tidak dibatasi aturan ini.
export const GLOBAL_BIAS_MIN_MS = -300;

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
    // dibagikan hanya sampai GLOBAL_BIAS_MIN_MS: lebih dari itu lirik
    // lagu baru tertinggal dari vokal gara-gara kalibrasi lagu lain.
    return Math.max(GLOBAL_BIAS_MIN_MS, Math.min(0, this.globalBiasMs()));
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
