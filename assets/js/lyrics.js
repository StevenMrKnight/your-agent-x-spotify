// Lirik dari LRCLIB: utamakan kandidat dengan timestamp per kata asli
// (hasWordSync + lyricsfile), durasi harus cocok dengan lagu yang diputar,
// dan di antara kandidat sejenis pilih yang terdekat ke konsensus timestamp
// (satu outlier bisa meleset ~0,5 dtk dari semua kandidat lain).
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

function candidateLines(c) {
  if (c.hasWordSync && c.lyricsfile) {
    const parsed = parseLyricsFile(c.lyricsfile);
    if (parsed && parsed.some(l => l.words)) return { lines: parsed, wordSync: true };
  }
  const lrc = parseLrc(c.syncedLyrics || '');
  return lrc.length ? { lines: lrc, wordSync: false } : null;
}

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// candidates: hasil LRCLIB mentah. durationMs: durasi lagu Spotify.
// Mengembalikan { lines, wordSync } atau null.
export function selectCandidate(candidates, durationMs) {
  const durationSec = durationMs ? durationMs / 1000 : null;
  const pool = [];
  for (const c of candidates || []) {
    if (!c || (!c.syncedLyrics && !c.lyricsfile)) continue;
    // Versi lain (sped up/akustik/live) dengan word-sync tetap lirik yang salah.
    if (durationSec && c.duration && Math.abs(c.duration - durationSec) > 2) continue;
    const got = candidateLines(c);
    if (!got) continue;
    pool.push({ ...got, starts: got.lines.filter(l => l.text).map(l => l.startMs) });
  }
  if (!pool.length) return null;

  const wordPool = pool.filter(p => p.wordSync);
  const contenders = wordPool.length ? wordPool : pool;
  if (contenders.length === 1) return contenders[0];

  // Konsensus: median timestamp per indeks baris di antara semua kandidat
  // sejenis, lalu pilih yang deviasi mediannya terkecil.
  const maxIdx = Math.min(...contenders.map(p => p.starts.length));
  const reference = [];
  for (let i = 0; i < maxIdx; i++) reference.push(median(contenders.map(p => p.starts[i])));
  let best = null;
  for (const p of contenders) {
    const devs = [];
    for (let i = 0; i < maxIdx; i++) devs.push(Math.abs(p.starts[i] - reference[i]));
    p.deviation = median(devs);
    if (!best || p.deviation < best.deviation) best = p;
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

// Distribusikan kata dalam durasi nyanyi: awal frasa bergerak cepat (attack),
// napas kecil setelah koma, kata terakhir ditahan lebih lama.
export function distributeWords(text, sungDurMs) {
  const tokens = String(text).split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const weights = tokens.map((tok, i) => {
    let w = countSyllables(tok);
    const prev = tokens[i - 1] || '';
    if (i === 0 || /[,;:!?…—-]$/.test(prev)) w *= 0.7; // attack awal frasa
    if (/[,;:]$/.test(tok)) w += 0.6; // napas setelah koma
    if (i === tokens.length - 1) w *= 2.2; // kata terakhir ditahan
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

export function activeWordIndex(line, posMs) {
  if (!line || !line.words) return -1;
  let idx = -1;
  for (let i = 0; i < line.words.length; i++) {
    if (posMs >= line.words[i].startMs) idx = i;
    else break;
  }
  return idx;
}
