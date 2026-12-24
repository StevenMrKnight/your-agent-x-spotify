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

  // Pasangkan baris secara monoton berdasarkan kemiripan teks.
  const pairs = new Map(); // indeks wordText -> indeks lrcText
  let cursor = 0;
  wordText.forEach((wl, wi) => {
    let bestIdx = -1;
    let bestSim = 0.5;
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

function candidateLines(c) {
  const lrc = parseLrc(c.syncedLyrics || '');
  if (c.hasWordSync && c.lyricsfile) {
    const parsed = parseLyricsFile(c.lyricsfile);
    if (parsed && parsed.some(l => l.words)) {
      return { lines: lrc.length ? reanchorWordLines(parsed, lrc) : parsed, wordSync: true };
    }
  }
  return lrc.length ? { lines: lrc, wordSync: false } : null;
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
export function selectCandidate(candidates, durationMs) {
  const durationSec = durationMs ? durationMs / 1000 : null;
  const pool = [];
  for (const c of candidates || []) {
    if (!c || (!c.syncedLyrics && !c.lyricsfile)) continue;
    const got = candidateLines(c);
    if (!got) continue;
    const textLines = got.lines.filter(l => l.text);
    if (!textLines.length) continue;
    pool.push({
      ...got,
      duration: c.duration || null,
      textLines,
    });
  }
  if (!pool.length) return null;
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
  if (pool.length === 1) return pool[0];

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
  return best;
}

export async function fetchLyrics(track, fetchFn = fetch) {
  const params = new URLSearchParams({
    artist_name: track.artist || '',
    track_name: track.name || '',
  });
  const headers = { 'User-Agent': 'VictorXSpotify/1.0 (open-source lyric visualizer)' };
  const candidates = [];
  const seen = new Set();
  const add = (c) => {
    if (c && c.id !== undefined && !seen.has(c.id)) { seen.add(c.id); candidates.push(c); }
    else if (c && c.id === undefined) candidates.push(c);
  };
  try {
    const dur = Math.round((track.durationMs || 0) / 1000);
    const res = await fetchFn(`${LRCLIB}/get?${params}&duration=${dur}`, { headers });
    if (res.ok) add(await res.json());
  } catch { /* lanjut ke search */ }
  try {
    const res = await fetchFn(`${LRCLIB}/search?${params}`, { headers });
    if (res.ok) for (const c of await res.json()) add(c);
  } catch { /* pakai yang sudah ada */ }
  return selectCandidate(candidates, track.durationMs);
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

// Distribusikan kata dalam durasi nyanyi: awal frasa bergerak cepat (attack),
// napas kecil setelah koma, kata akhir frasa dan kata bervokal panjang
// ditahan lebih lama, kata terakhir baris paling lama.
export function distributeWords(text, sungDurMs) {
  const tokens = String(text).split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const weights = tokens.map((tok, i) => {
    let w = countSyllables(tok);
    const prev = tokens[i - 1] || '';
    if (i === 0 || /[,;:!?…—-]$/.test(prev)) w *= 0.7; // attack awal frasa
    if (isLongVowelWord(tok)) w *= 1.6; // vokal panjang ditahan
    if (/[,;:!?…]$/.test(tok) && i < tokens.length - 1) w = w * 1.8 + 0.6; // akhir frasa
    if (i === tokens.length - 1) w *= 2.4; // kata terakhir ditahan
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
// - Fallback jeda <=8 dtk: nyanyi mengisi ~88% jeda (lagu lambat tidak
//   selesai highlight jauh sebelum penyanyinya).
// - Jeda instrumental panjang: durasi dari laju nyanyi lagu itu sendiri.
export function prepareLines(rawLines) {
  const lines = rawLines.filter(l => l.text);
  const endMarkers = rawLines.filter(l => !l.text).map(l => l.startMs);

  // Laju nyanyi median (ms per suku kata) dari baris normal.
  const rates = [];
  lines.forEach((l, i) => {
    const next = lines[i + 1];
    if (!next || l.words) return;
    const gap = next.startMs - l.startMs;
    if (gap > 800 && gap <= 8000) {
      const syl = l.text.split(/\s+/).reduce((a, w) => a + countSyllables(w), 0);
      if (syl > 0) rates.push(gap / syl);
    }
  });
  const rate = Math.max(220, Math.min(650, rates.length ? median(rates) : 380));

  return lines.map((l, i) => {
    const nextStart = lines[i + 1] ? lines[i + 1].startMs : null;
    const gap = nextStart !== null ? nextStart - l.startMs : 4000;
    let sungEndMs;
    let words;
    if (l.words && l.words.length) {
      words = l.words.map(w => ({ text: w.text, startMs: w.startMs }));
      sungEndMs = l.endMs !== null && l.endMs !== undefined
        ? l.endMs
        : Math.min(l.startMs + gap, words[words.length - 1].startMs + 600);
    } else {
      let sungDur;
      if (gap <= 8000) sungDur = gap * 0.88;
      else {
        const syl = l.text.split(/\s+/).reduce((a, w) => a + countSyllables(w), 0);
        sungDur = Math.min(gap, syl * rate);
      }
      // Baris kosong di LRC = penanda akhir vokal yang sebenarnya.
      const marker = endMarkers.find(m => m > l.startMs && (nextStart === null || m < nextStart));
      if (marker) sungDur = Math.min(sungDur, marker - l.startMs);
      sungEndMs = l.startMs + sungDur;
      words = distributeWords(l.text, sungDur).map(w => ({
        text: w.text,
        startMs: l.startMs + w.startOffsetMs,
      }));
    }
    // Tiap kata tahu kapan ia benar-benar selesai: start kata berikutnya,
    // atau akhir nyanyi baris untuk kata terakhir. Kata yang durasinya
    // panjang ditandai "held" — highlight menetap di sana selama vokal
    // menahannya, tidak loncat duluan ke kata berikutnya.
    words = words.map((w, wi) => {
      const endMs = wi + 1 < words.length ? words[wi + 1].startMs : sungEndMs;
      const durationMs = Math.max(0, endMs - w.startMs);
      const phraseEnd = /[,;:!?…]$/.test(w.text) || wi === words.length - 1;
      return {
        ...w,
        endMs,
        durationMs,
        held: durationMs > HELD_WORD_MS || (phraseEnd && durationMs > 450),
      };
    });
    return { startMs: l.startMs, sungEndMs, text: l.text, words, nextStartMs: nextStart };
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
    if (untilNext > 6000) return { phase: 'interlude', index: idx, nextIndex: idx + 1 };
  }
  return { phase: 'waiting', index: idx };
}

// Kata ditahan: durasi nyanyinya melewati ambang ini.
export const HELD_WORD_MS = 600;
// Transisi menyilang antar kata aktif (bukan potong tiba-tiba).
export const WORD_CROSSFADE_MS = 200;

// Kata aktif pindah tepat pada start kata berikutnya — tidak antisipatif,
// tidak ada lead yang memajukannya. Selama vokal masih menahan kata ini,
// indeks tetap di sini.
export function activeWordIndex(line, posMs) {
  if (!line || !line.words) return -1;
  let idx = -1;
  for (let i = 0; i < line.words.length; i++) {
    if (posMs >= line.words[i].startMs) idx = i;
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
  const raw = (posMs - word.startMs) / durationMs;
  // Isian bergerak sepanjang durasi tahan; dibatasi <100% sampai kata
  // berikutnya benar-benar mulai, supaya tidak terasa "sudah selesai"
  // selagi suara kata ini masih terdengar.
  const progress = posMs >= endMs ? 1 : Math.max(0, Math.min(0.985, raw));
  return {
    index,
    progress,
    held: word.held !== undefined ? word.held : durationMs > HELD_WORD_MS,
    durationMs,
    startMs: word.startMs,
    endMs,
  };
}
