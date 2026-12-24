// Enam scene kinetic-typography yang bergantian otomatis per baris.
// Aturan keras: spasi antar kata struktural, teks auto-fit dengan padding
// aman, kata aktif tidak membesar sampai menimpa tetangga atau terpotong
// di tepi — termasuk baris panjang (>8 kata) di desktop dan mobile.

import { wordState, WORD_CROSSFADE_MS } from './lyrics.js';

export const SCENE_NAMES = [
  'spotlight', // Spotlight Karaoke
  'poster',    // Poster Swiss
  'orbit',     // Orbit
  'equalizer', // Equalizer
  'marquee',   // Marquee
  'kartu',     // Kartu Bertumpuk
];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Ukuran font (vmin) dari jumlah kata + kata terpanjang, supaya baris
// panjang mengecil dan membungkus rapi, bukan tumpang tindih.
export function fitVmin(words, base = 11) {
  const count = Math.max(1, words.length);
  const longest = Math.max(...words.map(w => w.text.length), 1);
  let size = base / Math.sqrt(count / 3);
  if (longest > 10) size *= 10 / longest;
  if (count > 8) size *= 0.82;
  return Math.max(3.2, Math.min(base, size));
}

function wordSpans(line, className = 'word') {
  const frag = document.createDocumentFragment();
  const spans = line.words.map((w, i) => {
    const s = el('span', className, w.text);
    s.dataset.i = i;
    frag.appendChild(s);
    frag.appendChild(document.createTextNode(' '));
    return s;
  });
  return { frag, spans };
}

// Render satu scene untuk satu baris. Mengembalikan update(posMs) yang
// menggerakkan highlight kata tanpa membangun ulang DOM tiap frame.
export function renderScene(container, sceneName, ctx) {
  const { line, prevLine, nextLine } = ctx;
  container.innerHTML = '';
  const root = el('div', 'scene scene-' + sceneName);
  let spans = [];
  let centerWord = null;

  if (sceneName === 'spotlight') {
    if (prevLine) root.appendChild(el('div', 'context-line prev', prevLine.text));
    const main = el('div', 'main-line');
    main.style.fontSize = fitVmin(line.words, 10.5) + 'vmin';
    const got = wordSpans(line);
    main.appendChild(got.frag);
    spans = got.spans;
    root.appendChild(main);
    if (nextLine) root.appendChild(el('div', 'context-line next', nextLine.text));
  } else if (sceneName === 'poster') {
    const first = line.words[0];
    const rest = { ...line, words: line.words.slice(1) };
    const head = el('div', 'poster-head');
    head.style.fontSize = fitVmin([first], 17) + 'vmin';
    const headSpan = el('span', 'word', first.text);
    headSpan.dataset.i = 0;
    head.appendChild(headSpan);
    root.appendChild(head);
    spans = [headSpan];
    if (rest.words.length) {
      const body = el('div', 'poster-body');
      body.style.fontSize = fitVmin(rest.words, 7.5) + 'vmin';
      const got = wordSpans(rest);
      got.spans.forEach((s, i) => { s.dataset.i = i + 1; });
      body.appendChild(got.frag);
      spans = spans.concat(got.spans);
      root.appendChild(body);
    }
    root.appendChild(el('div', 'poster-block'));
  } else if (sceneName === 'orbit') {
    const ring = el('div', 'orbit-ring');
    const n = line.words.length;
    const ringFont = Math.max(2.4, Math.min(5, 26 / Math.max(4, n)));
    spans = line.words.map((w, i) => {
      const s = el('span', 'word orbit-word', w.text);
      const angle = (i / n) * 360;
      s.style.fontSize = ringFont + 'vmin';
      s.style.transform =
        `rotate(${angle}deg) translateY(-36vmin) rotate(${-angle}deg) translate(-50%, -50%)`;
      s.dataset.i = i;
      ring.appendChild(s);
      return s;
    });
    root.appendChild(ring);
    centerWord = el('div', 'orbit-center');
    root.appendChild(centerWord);
  } else if (sceneName === 'equalizer') {
    const bars = el('div', 'eq-bars');
    for (let i = 0; i < 28; i++) {
      const bar = el('span', 'eq-bar');
      bar.style.animationDelay = (i * 0.09) + 's';
      bar.style.animationDuration = (0.7 + ((i * 37) % 10) / 14) + 's';
      bars.appendChild(bar);
    }
    root.appendChild(bars);
    const main = el('div', 'main-line eq-line');
    main.style.fontSize = fitVmin(line.words, 10) + 'vmin';
    const got = wordSpans(line, 'word eq-word');
    got.spans.forEach((s, i) => { s.style.animationDelay = (i * 0.07) + 's'; });
    main.appendChild(got.frag);
    spans = got.spans;
    root.appendChild(main);
  } else if (sceneName === 'marquee') {
    const ribbonText = (line.text + '  •  ').repeat(4);
    const top = el('div', 'marquee-ribbon top');
    top.appendChild(el('span', 'marquee-track', ribbonText));
    const bottom = el('div', 'marquee-ribbon bottom');
    bottom.appendChild(el('span', 'marquee-track reverse', ribbonText));
    root.appendChild(top);
    root.appendChild(bottom);
    const main = el('div', 'main-line');
    main.style.fontSize = fitVmin(line.words, 11) + 'vmin';
    const got = wordSpans(line, 'word pill-word');
    main.appendChild(got.frag);
    spans = got.spans;
    root.appendChild(main);
  } else { // kartu
    const stack = el('div', 'card-stack');
    if (prevLine) stack.appendChild(el('div', 'card card-prev', prevLine.text));
    const card = el('div', 'card card-active');
    card.style.fontSize = fitVmin(line.words, 8.5) + 'vmin';
    const got = wordSpans(line);
    card.appendChild(got.frag);
    spans = got.spans;
    stack.appendChild(card);
    if (nextLine) stack.appendChild(el('div', 'card card-next', nextLine.text));
    root.appendChild(stack);
  }

  container.appendChild(root);

  let lastActive = -2;
  let leavingUntil = -Infinity;
  let leavingIndex = -1;
  return function update(posMs) {
    const state = wordState(line, posMs);
    const active = state.index;
    if (active !== lastActive) {
      // Kata sebelumnya menyilang keluar ~200ms, bukan potong tiba-tiba;
      // kata baru menyilang masuk. Pindah hanya tepat pada start kata
      // berikutnya — selama vokal menahan kata lama, active tetap di sana.
      if (lastActive >= 0 && active > lastActive) {
        leavingIndex = lastActive;
        leavingUntil = posMs + WORD_CROSSFADE_MS;
      }
      lastActive = active;
      spans.forEach((s, i) => {
        s.classList.toggle('sung', i < active);
        s.classList.toggle('active', i === active);
        s.classList.toggle('held', i === active && state.held);
        s.classList.toggle('leaving', i === leavingIndex && posMs < leavingUntil);
      });
      if (centerWord) {
        centerWord.textContent = active >= 0 ? line.words[active].text : '';
        centerWord.style.fontSize = active >= 0
          ? fitVmin([line.words[active]], 13) + 'vmin' : '0';
        centerWord.classList.toggle('held', active >= 0 && state.held);
        // Restart animasi menyilang tiap ganti kata.
        centerWord.classList.remove('word-swap');
        void centerWord.offsetWidth;
        if (active >= 0) centerWord.classList.add('word-swap');
      }
    }
    if (leavingIndex >= 0 && posMs >= leavingUntil) {
      if (spans[leavingIndex]) spans[leavingIndex].classList.remove('leaving');
      leavingIndex = -1;
    }
    // Sapuan underline mengikuti durasi tahan sebenarnya dan tidak selesai
    // sebelum kata berikutnya mulai (wordState membatasinya <100%).
    if (active >= 0 && spans[active]) {
      spans[active].style.setProperty('--wp', (state.progress * 100).toFixed(1) + '%');
    }
  };
}

// Interlude instrumental: equalizer + cincin berputar, tanpa teks membeku.
export function renderInterlude(container) {
  container.innerHTML = '';
  const root = el('div', 'scene scene-interlude');
  const ring = el('div', 'interlude-ring');
  root.appendChild(ring);
  const bars = el('div', 'eq-bars interlude-bars');
  for (let i = 0; i < 18; i++) {
    const bar = el('span', 'eq-bar');
    bar.style.animationDelay = (i * 0.11) + 's';
    bar.style.animationDuration = (0.8 + ((i * 29) % 10) / 12) + 's';
    bars.appendChild(bar);
  }
  root.appendChild(bars);
  container.appendChild(root);
  return () => {};
}

// Teks keadaan minimal (memuat / tidak ada lirik / preview baris berikutnya).
export function renderMessage(container, text, className = '') {
  container.innerHTML = '';
  const root = el('div', 'scene scene-message ' + className);
  root.appendChild(el('div', 'message-text', text));
  container.appendChild(root);
  return () => {};
}
