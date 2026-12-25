// Lirik dari LRCLIB: utamakan kandidat dengan timestamp per kata asli
// (hasWordSync + lyricsfile) yang timestamp-nya selaras dengan konsensus
// kandidat lain. Metadata durasi LRCLIB sering meleset (mis. word-sync
// "Out of Touch" tercatat 261 dtk untuk lagu 249,6 dtk padahal timestamp-nya
// pas), jadi durasi hanya penalti lunak, bukan filter keras. Yang ditolak
// adalah versi beda nyata: timestamp bergeser sistematis >~1,5 dtk dari
// konsensus, atau menyimpang progresif seperti versi sped-up.
// Tanpa word-sync, gerakan kata adalah estimasi sadar frasa — awal baris
// bisa tepat sementara kata di dalamnya perkiraan. Jangan janjikan nol delay.

const LRCLIB = 'https://lrclib.net/api';

// ---------- parsing ----------

export function parseLrc(text) {
  const lines = [];
  if (!text) return lines;
  for (const raw of String(text).split(/\r?\n/)) {
    const m = raw.match(/^\[(\d+):(\d{1,2})(?:[.:](\d{1,3}))?\]\s?(.*)$/);
    if (!m) continue;
    const startMs = (+m[1]) * 60000 + (+m[2]) * 1000 +
      (m[3] ? Math.round(parseFloat('0.' + m[3]) * 1000) : 0);
    lines.push({ startMs, endMs: null, text: (m[4] || '').trim(), words: null });
  }
  lines.sort((a, b) => a.startMs - b.startMs);
  return lines;
}

function unquote(v) {
  v = String(v).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    try { return JSON.parse(v.startsWith("'") ? '"' + v.slice(1, -1).replace(/"/g, '\\"') + '"' : v); }
    catch { return v.slice(1, -1); }
  }
  return v;
}

// lyricsfile LRCLIB: YAML-ish, lines[] { text, start_ms, end_ms,
// words[] { text, start_ms } }. Parser defensif; gagal -> null (fallback LRC).
export function parseLyricsFile(content) {
  if (!content) return null;
  const trimmed = String(content).trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const data = JSON.parse(trimmed);
      const arr = Array.isArray(data) ? data : data.lines;
      if (Array.isArray(arr)) return normalizeWordLines(arr);
    } catch { /* lanjut ke parser YAML-ish */ }
  }
  const lines = [];
  let current = null;
  let currentWord = null;
  let inWords = false;
  let lineIndent = null;
  for (const raw of trimmed.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const indent = raw.match(/^\s*/)[0].length;
    const body = raw.trim();
    const itemMatch = body.match(/^-\s+text:\s*(.*)$/);
    if (itemMatch) {
      if (lineIndent === null) lineIndent = indent;
      if (indent <= lineIndent || !inWords) {
        current = { text: unquote(itemMatch[1]), startMs: null, endMs: null, words: [] };
        lines.push(current);
        currentWord = null;
        inWords = false;
      } else if (current) {
        currentWord = { text: unquote(itemMatch[1]), startMs: null };
        current.words.push(currentWord);
      }
      continue;
    }
    if (/^words:\s*$/.test(body)) { inWords = true; continue; }
    const kv = body.match(/^(start_ms|end_ms|start|end):\s*(\d+(?:\.\d+)?)\s*$/);
    if (kv) {
      const val = Math.round(parseFloat(kv[2]));
      const target = inWords && currentWord ? currentWord : current;
      if (target) {
        if (kv[1].startsWith('start')) target.startMs = val;
        else target.endMs = val;
      }
      continue;
    }
    const textKv = body.match(/^text:\s*(.*)$/);
    if (textKv) {
      const target = inWords && currentWord ? currentWord : current;
      if (target && !target.text) target.text = unquote(textKv[1]);
    }
  }
  return normalizeWordLines(lines);
}

function normalizeWordLines(arr) {
  const lines = [];
  for (const l of arr || []) {
    const startMs = l.startMs ?? l.start_ms ?? l.start;
    if (startMs === null || startMs === undefined) continue;
    const words = (l.words || [])
      .map(w => ({ text: String(w.text ?? ''), startMs: w.startMs ?? w.start_ms ?? w.start }))
      .filter(w => w.text && w.startMs !== null && w.startMs !== undefined)
      .sort((a, b) => a.startMs - b.startMs);
    lines.push({
      startMs: Math.round(startMs),
      endMs: (l.endMs ?? l.end_ms ?? l.end) != null ? Math.round(l.endMs ?? l.end_ms ?? l.end) : null,
      text: String(l.text ?? words.map(w => w.text).join(' ')).trim(),
      words: words.length ? words : null,
    });
  }
  lines.sort((a, b) => a.startMs - b.startMs);
  return lines.length ? lines : null;
}

// ---------- pemilihan kandidat ----------

function tokenSet(t) {
  return new Set(normText(t).split(' ').filter(Boolean));
}

function textSimilarity(a, b) {
  const A = tokenSet(a);
  const B = tokenSet(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const w of A) if (B.has(w)) hit++;
  return hit / Math.max(A.size, B.size);
}

// Record LRCLIB bisa campur versi: lyricsfile bertiming versi album
// (mis. "Out of Touch" mulai 44,31) sementara syncedLyrics-nya bertiming
// versi single yang diputar Spotify (mulai 40,37). Bila offset sistematis
// antara keduanya besar, jangkarkan ulang tiap baris kata ke baris LRC
// pasangannya: posisi baris mengikuti LRC, phrasing kata di dalam baris
// tetap timestamp asli relatif terhadap awal barisnya.
function reanchorWordLines(wordLines, lrcLines) {
  const wordText = wordLines.filter(l => l.text);
  const lrcText = lrcLines.filter(l => l.text);
  if (!wordText.length || !lrcText.length) return wordLines;

  // Pasangkan baris secara monoton berdasarkan kemiripan teks KUAT.
  // Ambang longgar berbahaya: baris gabungan lyricsfile "Toss your dirty
  // shoes in my washing machine heart" (7580) mirip 0,55 dengan sub-baris
  // kedua syncedLyrics "In my washing machine heart" (9470) — pasangan
  // gabungan-vs-pecahan itu memicu re-anchor palsu yang menggeser semua
  // kata ~1,9 dtk (Washing Machine Heart). Re-anchor asli (Out of Touch)
  // memasangkan teks yang nyaris identik, jadi ambang 0,75 aman.
  const pairs = new Map(); // indeks wordText -> indeks lrcText
  let cursor = 0;
  wordText.forEach((wl, wi) => {
    let bestIdx = -1;
    let bestSim = 0.75;
    for (let li = cursor; li < Math.min(lrcText.length, cursor + 6); li++) {
      const sim = textSimilarity(wl.text, lrcText[li].text);
      if (sim > bestSim) { bestSim = sim; bestIdx = li; }
    }
    if (bestIdx >= 0) {
      pairs.set(wi, bestIdx);
      cursor = bestIdx + 1;
    }
  });
  if (pairs.size < 3) return wordLines;

  const deltas = [...pairs.entries()].map(([wi, li]) =>
    lrcText[li].startMs - wordText[wi].startMs);
  const medianDelta = median(deltas);
  if (Math.abs(medianDelta) <= 750) return wordLines; // sudah selaras
  // Offset versi-beda yang asli sistematis: banyak pasangan kuat dan
  // mayoritas delta searah serta besar (Out of Touch: 40 pasangan,
  // delta -3,9 s/d -13 dtk karena versi album memanjang per bagian —
  // besarnya berubah, arahnya tidak). Sedikit pasangan atau delta
  // berlawanan arah berarti pasangan barisnya yang salah.
  const systematic = deltas.filter(d =>
    Math.sign(d) === Math.sign(medianDelta) && Math.abs(d) > 750);
  if (pairs.size < 5 || systematic.length < deltas.length * 0.6) {
    return wordLines;
  }

  return wordLines.map((l) => {
    const wi = wordText.indexOf(l);
    const li = wi >= 0 ? pairs.get(wi) : undefined;
    const delta = li !== undefined
      ? lrcText[li].startMs - l.startMs
      : medianDelta;
    return {
      ...l,
      startMs: l.startMs + delta,
      endMs: l.endMs !== null && l.endMs !== undefined ? l.endMs + delta : null,
      words: l.words
        ? l.words.map(w => ({ ...w, startMs: w.startMs + delta }))
        : null,
    };
  }).sort((a, b) => a.startMs - b.startMs);
}

// ---------- word-sync degenerat ----------
// Sebagian record LRCLIB mengaku hasWordSync tapi timestamp katanya
// runtuh di awal baris. Contoh asli "Lay All Your Love On Me" — ABBA:
// baris 37160..40800, kata-katanya selesai di 37803 (643 ms), kata
// terakhir lalu "ditahan" 3 detik sementara penyanyi masih di tengah
// baris — terasa delay parah. Timestamp kata seperti itu tidak valid:
// buang dan distribusikan ulang sadar frasa mengikuti rentang baris
// sebenarnya. Baris sehat tetap memakai timestamp aslinya.
export function isDegenerateWordLine(line, nextStartMs = null) {
  const words = line && line.words;
  if (!words || words.length < 4) return false;
  const endMs = line.endMs !== null && line.endMs !== undefined
    ? line.endMs
    : nextStartMs;
  if (endMs === null || endMs === undefined) return false;
  const span = endMs - line.startMs;
  if (span <= 1500) return false;
  const lastOffset = words[words.length - 1].startMs - line.startMs;
  // Kata terakhir mulai terlalu dini: sisa baris mayoritas "tahanan"
  // satu kata, bukan phrasing manusia.
  if (lastOffset < span * 0.35) return true;
  // Median jarak antar kata jauh di bawah laju suku kata baris ini:
  // kata-kata dijejalkan di awal walau kata terakhir lolos ambang atas.
  const gaps = [];
  for (let i = 1; i < words.length; i++) {
    gaps.push(words[i].startMs - words[i - 1].startMs);
  }
  const syllables = words.reduce((a, w) => a + countSyllables(w.text), 0);
  const expectedPerSyllable = syllables > 0 ? span / syllables : span;
  return median(gaps) < expectedPerSyllable * 0.3;
}

// Buang timestamp kata baris degenerat (endMs dipertahankan sebagai
// rentang nyanyi sebenarnya); laporkan berapa baris yang kena supaya
// pemilihan kandidat tahu seberapa sehat word-sync kandidat ini.
export function sanitizeWordLines(lines) {
  let eligible = 0;
  let degenerate = 0;
  const textIdx = lines.map((l, i) => (l.text ? i : -1)).filter(i => i >= 0);
  const nextStartOf = new Map();
  textIdx.forEach((idx, k) => {
    nextStartOf.set(idx, k + 1 < textIdx.length ? lines[textIdx[k + 1]].startMs : null);
  });
  const cleaned = lines.map((l, i) => {
    if (!l.words || l.words.length < 4) return l;
    eligible++;
    if (!isDegenerateWordLine(l, nextStartOf.get(i) ?? null)) return l;
    degenerate++;
    return { ...l, words: null, degenerateWordSync: true };
  });
  return { lines: cleaned, eligible, degenerate };
}

function candidateLines(c) {
  const lrc = parseLrc(c.syncedLyrics || '');
  if (c.hasWordSync && c.lyricsfile) {
    const parsed = parseLyricsFile(c.lyricsfile);
    if (parsed && parsed.some(l => l.words)) {
      const anchored = lrc.length ? reanchorWordLines(parsed, lrc) : parsed;
      const { lines, eligible, degenerate } = sanitizeWordLines(anchored);
      // Mayoritas baris degenerat: hasWordSync-nya tidak bernilai,
      // setara kandidat per-baris dalam pemilihan (dan pencarian
      // varian lain tetap lanjut, tidak berhenti di kandidat ini).
      const healthy = !(eligible > 0 && degenerate > eligible / 2);
      return { lines, wordSync: healthy, degenerateLines: degenerate };
    }
  }
  return lrc.length ? { lines: lrc, wordSync: false } : null;
}

// ---------- judul bersih & artis utama ----------
// Lagu di luar playlist sering berversi: "Dinda - Versi Sped Up",
// "Sweet Dreams - 2005 Remaster", "Lagu (feat. X) - Live". LRCLIB
// menyimpan liriknya di judul bersih + artis utama, jadi pencarian
// dengan judul persis Spotify sering kosong dan lirik "tidak terbaca".
const VERSION_PATTERNS = [
  { version: 'sped-up', re: /\bsped[\s-]?up\b/i },
  { version: 'slowed', re: /\bslowed\b/i },
  { version: 'live', re: /\blive\b/i },
  { version: 'remaster', re: /\bremaster(?:ed)?\b/i },
  { version: 'acoustic', re: /\b(?:acoustic|akustik)\b/i },
];

export function detectVersion(title) {
  const t = String(title || '');
  for (const v of VERSION_PATTERNS) if (v.re.test(t)) return v.version;
  return null;
}

export function cleanTrackTitle(title) {
  let t = String(title || '').trim();
  // Buang kurung berisi feat/version/remaster: "(feat. X)", "[Live]".
  t = t.replace(/\s*[\(\[][^)\]]*(?:feat\.?|ft\.?|sped|slowed|live|remaster|acoustic|akustik|version|versi|edit|mix|radio)[^)\]]*[\)\]]/gi, '');
  // Buang ekor " - ..." yang menandai versi: " - 2005 Remaster",
  // " - Versi Sped Up", " - Live at ...", " - Acoustic Version".
  t = t.replace(/\s+-\s+.*(?:sped[\s-]?up|slowed|live|remaster|acoustic|akustik|versi|version|radio edit|single edit).*$/i, '');
  t = t.replace(/\s+-\s+\d{4}\s*$/i, '');
  return t.replace(/\s{2,}/g, ' ').trim() || String(title || '').trim();
}

// "Dongker, Jason Ranti" -> "Dongker"; "A feat. B" -> "A".
// Duo bertanda & ("Celine & Nadya") dipertahankan utuh sebagai varian
// pertama; artis utama hanya varian pencarian tambahan.
export function primaryArtist(artist) {
  const a = String(artist || '').trim();
  const cut = a.split(/\s*(?:,|;|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b)\s*/i)[0];
  return (cut || a).trim();
}

// Urutan varian pencarian: persis Spotify dulu, lalu judul bersih +
// artis utama (yang paling sering ketemu di LRCLIB untuk lagu berversi).
export function searchVariants(track) {
  const name = track.name || '';
  const artist = track.artist || '';
  const clean = cleanTrackTitle(name);
  const primary = primaryArtist(artist);
  const raw = [
    { artist, title: name },
    { artist: primary, title: clean },
    { artist, title: clean },
    { artist: primary, title: name },
  ];
  const seen = new Set();
  return raw.filter(v => {
    const key = (v.artist + '|' + v.title).toLowerCase();
    if (!v.title || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Lirik polos tanpa timestamp: tetap tampilkan terbaca, baris dibagi
// mengikuti durasi lagu (estimasi kasar, lebih baik daripada kosong).
export function plainLyricsToLines(plain, durationMs) {
  const texts = String(plain || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(s => s && !/^\[.*\]$/.test(s));
  if (!texts.length) return [];
  const dur = durationMs && durationMs > 10000 ? durationMs : texts.length * 4000;
  const start = Math.min(4000, dur * 0.03);
  const span = Math.max(dur * 0.94 - start, texts.length * 1000);
  return texts.map((text, i) => ({
    startMs: Math.round(start + (span * i) / texts.length),
    endMs: null,
    text,
    words: null,
  }));
}

// Skala timing versi asli ke durasi versi sped-up/slowed yang diputar.
export function scaleLines(lines, factor) {
  return (lines || []).map(l => ({
    ...l,
    startMs: Math.round(l.startMs * factor),
    endMs: l.endMs !== null && l.endMs !== undefined ? Math.round(l.endMs * factor) : null,
    words: l.words
      ? l.words.map(w => ({ ...w, startMs: Math.round(w.startMs * factor) }))
      : null,
  }));
}

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function normText(t) {
  return String(t).toLowerCase().replace(/[^a-z0-9à-ÿ]+/g, ' ').trim();
}

// candidates: hasil LRCLIB mentah. durationMs: durasi lagu Spotify.
// Mengembalikan { lines, wordSync } atau null.
//
// Skor = deviasi timestamp ke konsensus + penalti durasi lunak
//        - bonus word-sync. Metadata durasi bukan filter keras karena
// sering salah catat; yang menentukan versi lagu yang benar adalah
// keselarasan timestamp-nya. Kandidat ditolak bila bergeser sistematis
// >1,5 dtk dari konsensus atau deviasinya menyimpang progresif
// (tanda versi sped-up/slowed), kecuali bila ia satu-satunya kandidat.
export function selectCandidate(candidates, durationMs, opts = {}) {
  const durationSec = durationMs ? durationMs / 1000 : null;
  const pool = [];
  const plainPool = [];
  for (const c of candidates || []) {
    if (!c) continue;
    if (c.plainLyrics) plainPool.push(c);
    if (!c.syncedLyrics && !c.lyricsfile) continue;
    const got = candidateLines(c);
    if (!got) continue;
    const textLines = got.lines.filter(l => l.text);
    if (!textLines.length) continue;
    pool.push({
      ...got,
      duration: c.duration || null,
      trackName: c.trackName || '',
      textLines,
    });
  }
  if (!pool.length) {
    // Hanya lirik polos: tampilkan mengikuti durasi, jangan kosong.
    if (!plainPool.length) return null;
    const bestPlain = [...plainPool].sort((a, b) => {
      const da = durationSec && a.duration ? Math.abs(a.duration - durationSec) : 9999;
      const db = durationSec && b.duration ? Math.abs(b.duration - durationSec) : 9999;
      return da - db;
    })[0];
    const lines = plainLyricsToLines(bestPlain.plainLyrics, durationMs);
    return lines.length ? { lines, wordSync: false, plain: true } : null;
  }
  // Salinan identik (LRCLIB penuh duplikat) tidak boleh membobot konsensus.
  const seenSig = new Set();
  const deduped = pool.filter((p) => {
    const sig = (p.wordSync ? 'w' : 'l') + p.textLines.map(l => l.startMs).join(',');
    if (seenSig.has(sig)) return false;
    seenSig.add(sig);
    return true;
  });
  pool.length = 0;
  pool.push(...deduped);
  // Lagu yang diputar versi sped-up/slowed tapi yang ditemukan timing
  // versi asli: skala semua timestamp ke durasi yang diputar. Kandidat
  // yang judulnya sendiri menandai versi sama tidak diskalakan, dan
  // lagu versi asli tidak pernah diskalakan (Dinda asli tetap menolak
  // kandidat Sped Up-nya lewat aturan drift di bawah).
  const finish = (picked) => {
    if (!picked) return picked;
    // Koreksi geser sistematis ke median konsensus: kandidat terpilih
    // (sering word-sync) bisa konsisten bergeser 150–1500 ms dari
    // konsensus baris kandidat lain — itu delay/kecepatan tetap di
    // semua kata. Geser semua timestamp baris+kata sama besar.
    // Syarat ketat supaya tidak merusak yang sudah pas: cukup pasangan,
    // mayoritas deviasi dekat median geser, dan bukan drift progresif
    // (sped-up tetap ditolak di bawah, bukan "dikoreksi").
    if (picked.consensusShiftMs === undefined &&
        picked.shift !== undefined && picked.shift !== null &&
        Math.abs(picked.shift) >= 150 && Math.abs(picked.shift) <= 1500 &&
        picked.shiftConsistent) {
      const delta = -Math.round(picked.shift);
      picked = {
        ...picked,
        lines: picked.lines.map(l => ({
          ...l,
          startMs: l.startMs + delta,
          endMs: l.endMs !== null && l.endMs !== undefined ? l.endMs + delta : null,
          words: l.words ? l.words.map(w => ({ ...w, startMs: w.startMs + delta })) : null,
        })),
        consensusShiftMs: delta,
      };
    }
    const version = opts.version || null;
    if ((version === 'sped-up' || version === 'slowed') &&
        picked.duration && durationMs &&
        !/sped|slowed/i.test(picked.trackName || '')) {
      const factor = durationMs / (picked.duration * 1000);
      if (Math.abs(1 - factor) > 0.03 && factor > 0.65 && factor < 1.5) {
        return { ...picked, lines: scaleLines(picked.lines, factor), scaled: factor };
      }
    }
    return picked;
  };
  if (pool.length === 1) return finish(pool[0]);

  // Referensi konsensus dibangun dari kandidat yang metadata durasinya
  // cocok (±2 dtk) bila ada — mereka hampir pasti versi yang benar.
  // Bila tidak ada, pakai semua kandidat (median tetap tahan outlier).
  const trusted = durationSec
    ? pool.filter(p => !p.duration || Math.abs(p.duration - durationSec) <= 2)
    : pool;
  const referencePool = trusted.length ? trusted : pool;

  // Median timestamp per teks baris (kemunculan ke-n dicocokkan ke-n),
  // supaya baris ekstra/hilang tidak menggeser pencocokan.
  const refStarts = new Map();
  for (const p of referencePool) {
    const seen = new Map();
    for (const l of p.textLines) {
      const key = normText(l.text);
      const n = seen.get(key) || 0;
      seen.set(key, n + 1);
      const mapKey = `${key}#${n}`;
      if (!refStarts.has(mapKey)) refStarts.set(mapKey, []);
      refStarts.get(mapKey).push(l.startMs);
    }
  }
  // key teks -> daftar median timestamp tiap kemunculannya
  const reference = new Map();
  for (const [k, v] of refStarts) {
    const key = k.slice(0, k.lastIndexOf('#'));
    if (!reference.has(key)) reference.set(key, []);
    reference.get(key).push(median(v));
  }

  let best = null;
  for (const p of pool) {
    const pairs = []; // { ref, dev } dev bertanda: kandidat - konsensus
    for (const l of p.textLines) {
      const occ = reference.get(normText(l.text));
      if (!occ) continue;
      // Baris chorus berulang / baris ekstra: cocokkan ke kemunculan
      // dengan timestamp terdekat, bukan urutan kemunculan.
      let ref = occ[0];
      for (const o of occ) {
        if (Math.abs(l.startMs - o) < Math.abs(l.startMs - ref)) ref = o;
      }
      pairs.push({ ref, dev: l.startMs - ref });
    }
    if (!pairs.length) continue;
    pairs.sort((a, b) => a.ref - b.ref);
    const deviation = median(pairs.map(x => Math.abs(x.dev)));
    const shift = median(pairs.map(x => x.dev));
    // Penyimpangan progresif: deviasi akhir lagu vs awal lagu, hanya dari
    // pasangan yang selaras (baris ekstra/chorus salah pasang bukan drift).
    let drift = 0;
    const aligned = pairs.filter(x => Math.abs(x.dev) <= 2000);
    if (aligned.length >= 6 && aligned.length >= pairs.length / 2) {
      const third = Math.floor(aligned.length / 3);
      drift = median(aligned.slice(-third).map(x => x.dev)) -
        median(aligned.slice(0, third).map(x => x.dev));
    }
    // Versi beda nyata: geser sistematis besar atau skala waktu menyimpang.
    if (Math.abs(shift) > 1500 || Math.abs(drift) > 1500) continue;

    const durationDiff = durationSec && p.duration
      ? Math.abs(p.duration - durationSec)
      : 0;
    const durationPenalty = Math.min(800, Math.max(0, durationDiff - 2) * 40);
    // Timestamp kata asli layak menang atas kandidat baris yang sedikit
    // lebih dekat konsensus; penalti durasi metadata tidak boleh membatalkannya.
    const wordSyncBonus = p.wordSync ? 900 : 0;
    p.deviation = deviation;
    p.shift = shift;
    p.drift = drift;
    // Geser dianggap sistematis bila cukup pasangan dan mayoritas
    // deviasi berkumpul di dekat median geser, tanpa drift progresif.
    p.shiftConsistent = pairs.length >= 5 && Math.abs(drift) <= 500 &&
      pairs.filter(x => Math.abs(x.dev - shift) <= 250).length >= pairs.length * 0.6;
    p.score = deviation + durationPenalty - wordSyncBonus;
    if (!best || p.score < best.score) best = p;
  }
  // Semua tertolak (mis. konsensusnya sendiri yang aneh): jangan tampilkan
  // kosong — ambil kandidat berdurasi terdekat, utamakan word-sync.
  if (!best) {
    best = [...pool].sort((a, b) => {
      const da = durationSec && a.duration ? Math.abs(a.duration - durationSec) : 0;
      const db = durationSec && b.duration ? Math.abs(b.duration - durationSec) : 0;
      return (da - (a.wordSync ? 2 : 0)) - (db - (b.wordSync ? 2 : 0));
    })[0];
  }
  return finish(best);
}

// Hasil gagal/kosong tidak boleh di-cache: lagu yang sama harus dicoba
// lagi (jaringan putus sesaat tidak boleh membuat lirik hilang selamanya).
export function shouldCacheLyrics(result) {
  return !!(result && result.lines && result.lines.some(l => l.text));
}

// Jeda coba-ulang pencarian lirik yang gagal: cepat dulu, lalu melambat.
export function lyricsRetryDelayMs(attempt) {
  return [6000, 15000, 30000, 60000][Math.min(attempt, 3)];
}

// Satu request LRCLIB tidak boleh menggantung selamanya: tanpa timeout,
// fetch yang macet membuat lirik lagu baru tidak pernah tampil (terasa
// seperti lirik lagu sebelumnya tidak terganti).
export const LRCLIB_TIMEOUT_MS = 6000;
async function fetchJsonWithTimeout(fetchFn, url, headers) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), LRCLIB_TIMEOUT_MS) : null;
  try {
    const res = await fetchFn(url, { headers, signal: ctrl ? ctrl.signal : undefined });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchLyrics(track, fetchFn = fetch) {
  const headers = { 'User-Agent': 'VictorXSpotify/1.0 (open-source lyric visualizer)' };
  const candidates = [];
  const seen = new Set();
  const add = (c) => {
    if (!c) return;
    if (c.id !== undefined && c.id !== null) {
      if (seen.has(c.id)) return;
      seen.add(c.id);
    }
    candidates.push(c);
  };
  const version = detectVersion(track.name);
  const dur = Math.round((track.durationMs || 0) / 1000);
  // Coba tiap varian (judul persis, lalu judul bersih + artis utama)
  // sampai dapat kandidat sinkron; pool digabung untuk konsensus.
  for (const variant of searchVariants(track)) {
    const params = new URLSearchParams({
      artist_name: variant.artist,
      track_name: variant.title,
    });
    // get + search varian ini paralel: lagu tanpa word-sync (mis. Dinda)
    // tidak lagi menunggu dua request berurutan per varian.
    const [got, found] = await Promise.all([
      fetchJsonWithTimeout(fetchFn, `${LRCLIB}/get?${params}&duration=${dur}`, headers),
      fetchJsonWithTimeout(fetchFn, `${LRCLIB}/search?${params}`, headers),
    ]);
    add(got);
    if (Array.isArray(found)) for (const c of found) add(c);
    const picked = selectCandidate(candidates, track.durationMs, { version });
    // Word-sync sinkron sudah cukup; lirik polos/per-baris masih boleh
    // ditingkatkan varian berikutnya, jadi lanjut mencari.
    if (picked && picked.wordSync) return picked;
  }
  return selectCandidate(candidates, track.durationMs, { version });
}

// ---------- suara kedua / backing vocal ----------
// Di banyak lagu ada dua suara: vokal utama + backing vocal yang di
// lirik ditulis dalam kurung, mis. Back In Black "Well, I'm back
// (I'm back)". Pemilik memilih (2026-12-25) suara kedua tampil
// sebagai stempel pop miring brutalist saat backing mulai
// dinyanyikan (menggantikan versi kecil-redup) — bukan dihapus,
// bukan sama besar berebut highlight. Jadi bagian dalam kurung
// dipisahkan dari baris utama: kata backing tidak ikut
// timing/highlight utama, scene menampilkannya sebagai stempel.
// Kurung yang BUKAN suara dinyanyikan tidak dipisahkan: anotasi versi/
// kredit seperti "(feat. X)", "(Remastered 2011)", "(Live)", penanda
// pengulangan "(x2)", dan kurung tak seimbang dibiarkan apa adanya.
const NON_VOCAL_PAREN = /^(feat\.?|ft\.?|with|remaster(ed)?|live|acoustic|instrumental|demo|version|edit|mix|remix|sped up|slowed|official|audio|video|lyrics?|guitar|piano|intro|outro|chorus|verse|bridge|repeat|x\s*\d+|\d+\s*x|\d{4})\b/i;

function cleanLyricText(t) {
  return String(t)
    .replace(/\s+([,.;:!?…])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[,;]\s*/, '')
    .replace(/\s*[,;]$/, '');
}

// Pisahkan teks baris menjadi { main, backing, backingOnly }.
// backing = gabungan isi kurung yang dinyanyikan (tanpa kurungnya),
// atau null bila tidak ada. Baris yang seluruhnya dalam kurung:
// main kosong, backingOnly true — scene menampilkannya sebagai
// stempel backing saja.
export function splitBackingVocals(text) {
  const raw = String(text ?? '');
  const groups = [];
  let main = '';
  let depth = 0;
  let current = '';
  let balanced = true;
  for (const ch of raw) {
    if (ch === '(') {
      if (depth === 0) current = '';
      else current += ch;
      depth++;
    } else if (ch === ')') {
      if (depth === 0) { balanced = false; break; }
      depth--;
      if (depth === 0) groups.push(current);
      else current += ch;
    } else if (depth > 0) current += ch;
    else main += ch;
  }
  if (!balanced || depth !== 0 || !groups.length) {
    return { main: cleanLyricText(raw), backing: null, backingOnly: false };
  }
  const vocal = groups.map(g => cleanLyricText(g))
    .filter(g => g && /[a-zà-ÿ]/i.test(g) && !NON_VOCAL_PAREN.test(g));
  if (!vocal.length) {
    return { main: cleanLyricText(raw), backing: null, backingOnly: false };
  }
  const mainClean = cleanLyricText(main);
  return {
    main: mainClean,
    backing: vocal.join(' · '),
    backingOnly: !mainClean,
  };
}

// Kata word-sync mana yang termasuk backing: token yang membuka kurung
// sampai token yang menutupnya. Hanya dipakai bila splitBackingVocals
// memang menemukan backing, jadi anotasi kurung tidak ikut terbuang.
function partitionWordSyncWords(words) {
  const main = [];
  const backing = [];
  let depth = 0;
  for (const w of words) {
    const opens = (w.text.match(/\(/g) || []).length;
    const closes = (w.text.match(/\)/g) || []).length;
    const inBacking = depth > 0 || opens > 0;
    (inBacking ? backing : main).push(w);
    depth = Math.max(0, depth + opens - closes);
  }
  return { main, backing };
}

// ---------- timing kata fallback (sadar frasa) ----------

export function countSyllables(word) {
  let w = String(word).toLowerCase().replace(/[^a-zà-ÿ']/g, '');
  if (!w) return 1;
  // Diftong Indonesia/Melayu dihitung satu suku kata: sentiasa=3, siapa=2,
  // purnama=3, jauh=1.
  w = w.replace(/ai|au|oi|ei|ia|ua/g, 'a');
  const groups = w.match(/[aeiouà-ÿ]+/g);
  return Math.max(1, groups ? groups.length : 1);
}

// Kata bervokal panjang cenderung ditahan penyanyi ("you", "too", "free",
// "night"): beri alokasi durasi lebih besar dalam estimasi fallback supaya
// highlight tidak meninggalkannya selagi suaranya masih terdengar.
const LONG_VOWEL_WORDS = new Set([
  'you', 'too', 'to', 'me', 'be', 'we', 'he', 'she', 'free', 'see', 'go',
  'no', 'so', 'oh', 'yeah', 'way', 'stay', 'say', 'day', 'night', 'light',
  'love', 'home', 'alone', 'again', 'away', 'ku', 'mu', 'dia', 'cinta',
]);
export function isLongVowelWord(token) {
  const w = String(token).toLowerCase().replace(/[^a-zà-ÿ']/g, '');
  if (!w) return false;
  if (LONG_VOWEL_WORDS.has(w)) return true;
  return /(oo|ee|ea|ou|ow|ay|ey|oy|ie|ue|oe|igh|augh|eigh|aa|ii|uu)$/.test(w);
}

// Faktor kelambatan tempo lagu 0..1 dari laju nyanyi median lagu itu
// sendiri (ms per suku kata): 220 = sangat cepat, 650 = sangat lambat.
export function tempoSlowness(msPerSyllable) {
  if (!Number.isFinite(msPerSyllable)) return 0.5;
  return Math.max(0, Math.min(1, (msPerSyllable - 220) / (650 - 220)));
}

// Laju nyanyi LOKAL per baris (ms/suku kata) dari jendela baris
// tetangga +-5, bukan median global lagu: satu lagu bisa punya bagian
// sangat lambat dan chorus cepat (Like a Prayer: intro ~450-1080
// ms/suku kata, chorus ~300-390). Median global mengaburkan bedanya,
// jadi distribusi fallback/margin/interlude memakai laju bagian ini.
// Sampel per baris: rentang nyanyi sebenarnya (word-sync endMs) bila
// ada, selain itu jeda ke baris berikutnya. Median berbobot jarak
// (baris dekat lebih berpengaruh) supaya transisi bagian terasa di
// tempat yang benar, bukan lima baris terlambat.
export const LOCAL_TEMPO_WINDOW = 5;
function lineRateSample(line, nextLine) {
  const mainText = splitBackingVocals(line.text).main || line.text;
  const syl = mainText.split(/\s+/).filter(Boolean)
    .reduce((a, w) => a + countSyllables(w), 0);
  if (!syl) return null;
  let span = null;
  if (Number.isFinite(line.endMs) && line.endMs > line.startMs) {
    span = line.endMs - line.startMs;
  } else if (nextLine) {
    const gap = nextLine.startMs - line.startMs;
    if (gap > 800 && gap <= 8000) span = gap;
  }
  if (!span) return null;
  const rate = span / syl;
  return rate >= 120 && rate <= 1500 ? rate : null;
}
export function localSingingRates(rawLines) {
  const lines = (rawLines || []).filter(l => l.text);
  const samples = lines.map((l, i) => lineRateSample(l, lines[i + 1] || null));
  const valid = samples.filter(r => r !== null);
  const global = valid.length ? median(valid) : 380;
  const medians = lines.map((_, i) => {
    const windowed = [];
    for (let j = Math.max(0, i - LOCAL_TEMPO_WINDOW);
         j <= Math.min(lines.length - 1, i + LOCAL_TEMPO_WINDOW); j++) {
      if (samples[j] === null) continue;
      windowed.push({ rate: samples[j], weight: LOCAL_TEMPO_WINDOW + 1 - Math.abs(j - i) });
    }
    if (!windowed.length) return Math.max(180, Math.min(900, global));
    windowed.sort((a, b) => a.rate - b.rate);
    const half = windowed.reduce((a, x) => a + x.weight, 0) / 2;
    let acc = 0;
    for (const x of windowed) {
      acc += x.weight;
      if (acc >= half) return Math.max(180, Math.min(900, x.rate));
    }
    return Math.max(180, Math.min(900, windowed[windowed.length - 1].rate));
  });
  // Haluskan antarbaris: median jendela melompat kasar di perbatasan
  // bagian (684 -> 456); rata-rata tetangga membuatnya gradual.
  return medians.map((r, i) => {
    const prev = medians[i - 1] ?? r;
    const next = medians[i + 1] ?? r;
    return (prev + 2 * r + next) / 4;
  });
}

// Distribusikan kata dalam durasi nyanyi, adaptif tempo lagu:
// - Lagu lambat: awal frasa bergerak cepat (attack), kata akhir frasa /
//   vokal panjang / kata terakhir ditahan lama — highlight tidak ngebut
//   meninggalkan penyanyi yang masih menahan kata.
// - Lagu cepat: bobot lebih rata — attack tidak terlalu curam dan kata
//   terakhir tidak ditahan berlebihan, jadi highlight tidak balapan di
//   awal baris lalu membeku tertinggal di akhir.
// opts.msPerSyllable = laju median lagu (dari prepareLines).
export function distributeWords(text, sungDurMs, opts = {}) {
  const tokens = String(text).split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const slow = tempoSlowness(opts.msPerSyllable);
  const attack = 0.85 - 0.25 * slow;       // cepat 0.85, lambat 0.60
  const longVowel = 1.25 + 0.55 * slow;    // cepat 1.25, lambat 1.80
  const phraseEnd = 1.35 + 0.65 * slow;    // cepat 1.35, lambat 2.00
  const lastWord = 1.7 + 0.9 * slow;       // cepat 1.70, lambat 2.60
  const weights = tokens.map((tok, i) => {
    let w = countSyllables(tok);
    const prev = tokens[i - 1] || '';
    if (i === 0 || /[,;:!?…—-]$/.test(prev)) w *= attack; // attack awal frasa
    if (isLongVowelWord(tok)) w *= longVowel; // vokal panjang ditahan
    if (/[,;:!?…]$/.test(tok) && i < tokens.length - 1) w = w * phraseEnd + 0.6 * slow; // akhir frasa
    if (i === tokens.length - 1) w *= lastWord; // kata terakhir ditahan
    return w;
  });
  const total = weights.reduce((a, b) => a + b, 0);
  const words = [];
  let acc = 0;
  tokens.forEach((tok, i) => {
    words.push({ text: tok, startOffsetMs: Math.round((acc / total) * sungDurMs) });
    acc += weights[i];
  });
  return words;
}

// Siapkan baris final: sungEndMs + timing kata absolut.
// - Word-sync: pakai timestamp kata asli.
// - Fallback jeda <=8 dtk: nyanyi mengisi 82-95% jeda mengikuti tempo
//   LOKAL bagian itu (jendela +-5 baris)
//   lagu (lambat mengisi lebih penuh supaya highlight tidak selesai jauh
//   sebelum penyanyinya; cepat menyisakan napas supaya tidak tertinggal
//   mengejar baris berikutnya).
// - Jeda instrumental panjang: durasi dari laju nyanyi lagu itu sendiri.
export function prepareLines(rawLines) {
  // Pertahanan kedua: baris word-sync degenerat yang lolos dari
  // pemilihan kandidat tetap dibuang timestamp katanya di sini.
  const { lines: sanitized } = sanitizeWordLines(rawLines);
  const lines = sanitized.filter(l => l.text);
  const endMarkers = sanitized.filter(l => !l.text).map(l => l.startMs);

  // Laju nyanyi median (ms per suku kata) dari baris normal. Suku kata
  // backing tidak dihitung: ia suara kedua, bukan yang diikuti highlight.
  const rates = [];
  lines.forEach((l, i) => {
    const next = lines[i + 1];
    if (!next || l.words) return;
    const gap = next.startMs - l.startMs;
    if (gap > 800 && gap <= 8000) {
      const mainText = splitBackingVocals(l.text).main || l.text;
      const syl = mainText.split(/\s+/).reduce((a, w) => a + countSyllables(w), 0);
      if (syl > 0) rates.push(gap / syl);
    }
  });
  const rate = Math.max(220, Math.min(650, rates.length ? median(rates) : 380));
  // Tempo per bagian: laju lokal jendela +-5 baris. Bagian lambat
  // (intro Like a Prayer) dan chorus cepat dalam lagu yang sama
  // diperlakukan beda; median global hanya cadangan.
  const localRates = localSingingRates(lines);

  return lines.map((l, i) => {
    const localRate = localRates[i] ?? rate;
    const slow = tempoSlowness(localRate);
    const nextStart = lines[i + 1] ? lines[i + 1].startMs : null;
    const gap = nextStart !== null ? nextStart - l.startMs : 4000;
    // Suara kedua dipisahkan: timing/highlight hanya vokal utama.
    // Baris backing-saja: kata-katanya tetap disiapkan, ditandai
    // backingOnly; scene menampilkannya sebagai stempel saja.
    const split = splitBackingVocals(l.text);
    const mainText = split.backingOnly ? split.backing : split.main;
    let sungEndMs;
    let mainEndMs = null; // akhir vokal utama (highlight berhenti di sini)
    let words;
    let backingStartMs = split.backingOnly ? l.startMs : null;
    if (l.words && l.words.length) {
      let pool = l.words;
      if (split.backing && !split.backingOnly) {
        const part = partitionWordSyncWords(l.words);
        if (part.main.length && part.backing.length) {
          pool = part.main;
          backingStartMs = part.backing[0].startMs;
        }
      }
      words = pool.map(w => ({
        text: split.backingOnly ? w.text.replace(/[()]/g, '') : w.text,
        startMs: w.startMs,
      })).filter(w => w.text);
      sungEndMs = l.endMs !== null && l.endMs !== undefined
        ? l.endMs
        : Math.min(l.startMs + gap, words[words.length - 1].startMs + 600);
      // Kata utama terakhir selesai saat backing mulai, bukan
      // direntangkan menelan durasi suara kedua; tapi barisnya tetap
      // aktif sampai backing selesai supaya stempel pop-nya terlihat
      // selama sahutan berbunyi.
      mainEndMs = sungEndMs;
      if (backingStartMs !== null && !split.backingOnly &&
          backingStartMs > words[words.length - 1].startMs) {
        mainEndMs = Math.min(sungEndMs, backingStartMs);
        sungEndMs = Math.max(sungEndMs, backingStartMs + 400);
        if (nextStart !== null) sungEndMs = Math.min(sungEndMs, nextStart);
      }
    } else {
      let sungDur;
      if (l.endMs !== null && l.endMs !== undefined && l.endMs > l.startMs) {
        // Rentang nyanyi sebenarnya diketahui (mis. baris degenerat yang
        // timestamp katanya dibuang): distribusikan kata mengikuti
        // start..end itu, bukan tebakan jeda.
        sungDur = Math.min(l.endMs - l.startMs, nextStart !== null ? gap : Infinity);
      } else if (gap <= 8000) sungDur = gap * (0.82 + 0.13 * slow);
      else {
        const syl = mainText.split(/\s+/).reduce((a, w) => a + countSyllables(w), 0);
        sungDur = Math.min(gap, syl * localRate);
      }
      // Baris kosong di LRC = penanda akhir vokal yang sebenarnya.
      const marker = endMarkers.find(m => m > l.startMs && (nextStart === null || m < nextStart));
      if (marker) sungDur = Math.min(sungDur, marker - l.startMs);
      sungDur = Math.round(sungDur);
      sungEndMs = l.startMs + sungDur;
      // Rentang nyanyi dibagi vokal utama vs sahutan backing menurut
      // suku kata: stempel pop muncul saat backing mulai (akhir
      // vokal utama), baris aktif sampai sahutan selesai.
      let mainDur = sungDur;
      if (split.backing && !split.backingOnly) {
        const sylOf = t => t.split(/\s+/).reduce((a, w) => a + countSyllables(w), 0);
        const mainSyl = Math.max(1, sylOf(split.main));
        const backSyl = Math.max(1, sylOf(split.backing));
        const share = Math.max(0.45, Math.min(0.85, mainSyl / (mainSyl + backSyl)));
        mainDur = Math.round(sungDur * share);
        backingStartMs = l.startMs + mainDur;
      }
      mainEndMs = l.startMs + mainDur;
      // Estimasi fallback cenderung memajukan kata berikutnya sebelum
      // vokal benar-benar pindah (kata ditahan terpotong). Start kata
      // selain kata pertama digeser mundur tipis di dalam rentang
      // nyanyi yang sama: kata yang ditahan dapat waktu ekstra,
      // transisi tidak pernah lebih awal dari estimasi frasanya.
      // Gesernya diskalakan tempo: lagu cepat geser kecil (30 ms maks)
      // supaya highlight tidak tertinggal, lagu lambat sampai 90 ms.
      // Hanya kata vokal utama yang didistribusikan; backing tidak
      // ikut merebut durasi/highlight.
      const rawWords = distributeWords(mainText, mainDur, { msPerSyllable: localRate });
      const maxShift = 25 + 75 * slow;
      const shiftFrac = 0.12 + 0.13 * slow;
      words = rawWords.map((w, wi) => {
        if (wi === 0) return { text: w.text, startMs: l.startMs + w.startOffsetMs };
        const nextOffset = wi + 1 < rawWords.length
          ? rawWords[wi + 1].startOffsetMs : mainDur;
        const shift = Math.min(maxShift, Math.max(0, (nextOffset - w.startOffsetMs) * shiftFrac));
        return { text: w.text, startMs: Math.round(l.startMs + w.startOffsetMs + shift) };
      });
    }
    // Tiap kata tahu kapan ia benar-benar selesai: start kata berikutnya,
    // atau akhir nyanyi baris untuk kata terakhir. Kata yang durasinya
    // panjang ditandai "held" — highlight menetap di sana selama vokal
    // menahannya, tidak loncat duluan ke kata berikutnya.
    words = words.map((w, wi) => {
      const endMs = wi + 1 < words.length ? words[wi + 1].startMs : (mainEndMs ?? sungEndMs);
      const durationMs = Math.max(0, endMs - w.startMs);
      const phraseEnd = /[,;:!?…]$/.test(w.text) || wi === words.length - 1;
      return {
        ...w,
        endMs,
        durationMs,
        localMsPerSyllable: Math.round(localRate),
        localSlowness: slow,
        // Di bagian lambat ambang held lebih rendah: kata 450 ms di
        // tengah intro lambat memang ditahan; di bagian cepat kata
        // yang sama cuma kata biasa.
        held: durationMs > HELD_WORD_MS - 200 * slow ||
          (phraseEnd && durationMs > 450 - 100 * slow),
      };
    });
    return {
      startMs: l.startMs,
      sungEndMs,
      // text = vokal utama (konteks/preview/dinding kata tidak
      // mengulang backing); backingText ditampilkan scene sebagai
      // stempel pop mulai backingStartMs. Baris backing-saja:
      // text = backing, stempelnya yang tampil.
      text: mainText,
      mainText: split.backingOnly ? '' : split.main,
      backingText: split.backing,
      backingOnly: split.backingOnly,
      backingStartMs: split.backing ? backingStartMs : null,
      words,
      nextStartMs: nextStart,
      localMsPerSyllable: Math.round(localRate),
      localSlowness: slow,
    };
  });
}

// Keadaan tampilan pada posisi tertentu.
export function lineState(lines, posMs) {
  if (!lines || !lines.length) return { phase: 'empty', index: -1 };
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (posMs >= lines[i].startMs) idx = i;
    else break;
  }
  if (idx === -1) {
    const first = lines[0];
    if (first.startMs - posMs <= 2000) return { phase: 'preview', index: 0 };
    return { phase: 'interlude', index: -1, nextIndex: 0 };
  }
  const line = lines[idx];
  const next = lines[idx + 1] || null;
  if (posMs <= line.sungEndMs) return { phase: 'active', index: idx };
  if (next) {
    const untilNext = next.startMs - posMs;
    if (untilNext <= 2000) return { phase: 'preview', index: idx + 1, prevIndex: idx };
    // Bagian lambat tidak dipotong interlude: sesudah baris lambat
    // selesai (mis. "home" Like a Prayer ditahan ~2,9 dtk lalu jeda
    // ~6,2 dtk) barisnya tetap menunggu lebih lama; interlude hanya
    // untuk jeda yang benar-benar instrumental panjang.
    const slow = Number.isFinite(line.localSlowness) ? line.localSlowness : 0;
    if (untilNext > 6000 + 4000 * slow) return { phase: 'interlude', index: idx, nextIndex: idx + 1 };
  }
  return { phase: 'waiting', index: idx };
}

// Kata ditahan: durasi nyanyinya melewati ambang ini.
export const HELD_WORD_MS = 600;
// Transisi menyilang antar kata aktif ~240 ms (bukan potong tiba-tiba,
// bukan steps kasar): kata lama memudar keluar, kata baru masuk easing.
export const WORD_CROSSFADE_MS = 240;
// Margin tahan transisi kata: highlight pindah ke kata berikutnya pada
// start-nya + margin, bukan tepat di start. Timestamp kata dan jam lagu
// punya ketidakpastian puluhan ms; tanpa margin, ketidakpastian yang
// mengarah maju membuat highlight loncat dari kata yang masih ditahan
// ("youuu" -> "too") sebelum suaranya pindah. Margin DISKALAKAN durasi
// kata berikutnya: min(70 ms, 25% durasinya). Di lagu tempo cepat kata
// pendek (100-200 ms) margin tetap 70 ms memakan sepertiga kata dan
// terasa delay tertinggal; di kata panjang/lambat margin penuh 70 ms
// menutup ketidakpastian tanpa terasa telat. Kata pertama baris tidak
// kena margin.
export const WORD_HOLD_MARGIN_MS = 70;
// Lead tampilan lirik DIHAPUS atas pilihan pemilik (2026-12-25):
// daripada lirik dipercepat konstan, bila tertinggal/kepagian >600 ms
// jam lagu langsung LOMPAT (snap, lihat SyncClock di sync.js) ke baris/
// kata yang sedang dinyanyikan. Konstanta dipertahankan = 0 supaya
// pemanggil lama tetap valid; posisi lirik = posisi mentah + kalibrasi
// per lagu saja. Margin tahan kata berlaku penuh (pindah pada
// start + margin), countdown dan deteksi lagu habis posisi mentah.
export const LYRIC_LEAD_MS = 0;
export function lyricPositionMs(rawPositionMs, calibrationOffsetMs = 0) {
  return rawPositionMs + LYRIC_LEAD_MS + calibrationOffsetMs;
}
export function wordHoldMarginMs(word) {
  if (!word) return WORD_HOLD_MARGIN_MS;
  const dur = Number.isFinite(word.durationMs)
    ? word.durationMs
    : (Number.isFinite(word.endMs) ? word.endMs - word.startMs : NaN);
  if (!Number.isFinite(dur) || dur <= 0) return 0;
  // Bagian lambat (localSlowness tinggi): margin penuh 70 ms walau
  // kata berikutnya agak pendek — vokal lambat tidak boleh ditinggal
  // highlight. Bagian cepat: 25% durasi seperti sebelumnya.
  const slow = Number.isFinite(word.localSlowness) ? word.localSlowness : 0;
  return Math.min(WORD_HOLD_MARGIN_MS, dur * (0.25 + 0.35 * slow));
}

// Kata aktif pindah pada start kata berikutnya + margin diskalakan —
// Tanpa lead tampilan (LYRIC_LEAD_MS = 0). Selama vokal
// masih menahan kata ini, indeks tetap di sini.
export function activeWordIndex(line, posMs) {
  if (!line || !line.words) return -1;
  let idx = -1;
  for (let i = 0; i < line.words.length; i++) {
    const effectiveStart = line.words[i].startMs +
      (i > 0 ? wordHoldMarginMs(line.words[i]) : 0);
    if (posMs >= effectiveStart) idx = i;
    else break;
  }
  return idx;
}

// Keadaan kata aktif pada posisi tertentu: progres isian mengikuti durasi
// tahan sebenarnya dan tidak pernah selesai sebelum kata berikutnya mulai.
export function wordState(line, posMs) {
  const index = activeWordIndex(line, posMs);
  if (index < 0) return { index: -1, progress: 0, held: false, durationMs: 0 };
  const word = line.words[index];
  const endMs = word.endMs !== undefined && word.endMs !== null
    ? word.endMs
    : (line.words[index + 1] ? line.words[index + 1].startMs
      : Math.max(line.sungEndMs ?? word.startMs, word.startMs));
  const durationMs = Math.max(1, endMs - word.startMs);
  // Waktu pindah sebenarnya = start kata berikutnya + margin diskalakan;
  // cache render memakai endMs ini supaya tidak menghitung ulang tiap
  // frame selama margin, dan isian tidak selesai sebelum pindah.
  const nextWord = line.words[index + 1] || null;
  const switchMs = nextWord ? nextWord.startMs + wordHoldMarginMs(nextWord) : endMs;
  const raw = (posMs - word.startMs) / durationMs;
  // Isian bergerak sepanjang durasi tahan; dibatasi <100% sampai kata
  // berikutnya benar-benar mulai, supaya tidak terasa "sudah selesai"
  // selagi suara kata ini masih terdengar.
  // Selama kata berikutnya belum aktif (termasuk margin tahan), isian
  // tidak pernah 100%: kata ini masih yang terdengar.
  const isLast = index >= line.words.length - 1;
  const progress = posMs >= endMs && isLast
    ? 1
    : Math.max(0, Math.min(0.985, raw));
  return {
    index,
    progress,
    localSlowness: Number.isFinite(word.localSlowness) ? word.localSlowness : 0,
    held: word.held !== undefined ? word.held : durationMs > HELD_WORD_MS,
    durationMs,
    startMs: word.startMs,
    endMs: switchMs,
  };
}
