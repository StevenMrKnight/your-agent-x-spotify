# Your agent x Spotify

Visualizer lirik layar penuh yang mengikuti lagu Spotify yang sedang kamu putar — tipografi kinetik besar, kata yang sedang dinyanyikan menyala mengikuti vokal, enam scene bergantian otomatis, dan tampilannya cuma lirik plus satu tombol play/pause. Tanpa mikrofon, tanpa server, tanpa build step.

![Scene Spotlight Karaoke](docs/screenshots/spotlight.svg)

| Poster Swiss | Orbit |
| --- | --- |
| ![Scene Poster Swiss](docs/screenshots/poster.svg) | ![Scene Orbit](docs/screenshots/orbit.svg) |

> Gambar di atas adalah ilustrasi SVG dari scene aslinya. Screenshot PNG hasil render app-nya ada di folder yang sama (`docs/screenshots/*.png`) di salinan lokal project ini.

## Scene

Enam scene bergantian otomatis tiap baris lirik:

1. **Spotlight Karaoke** — baris aktif di tengah, kata yang dinyanyikan terisi warna aksen dengan sapuan garis bawah; baris sebelum/sesudah samar.
2. **Poster Swiss** — kata pertama raksasa rata kiri, sisanya bertumpuk rapi ala poster editorial.
3. **Orbit** — kata-kata mengelilingi lingkaran yang berputar pelan, kata aktif membesar di tengah.
4. **Equalizer** — bar ritme prosedural di latar (bukan analisis audio asli), baris masuk bertahap per kata.
5. **Marquee** — pita teks kecil bergerak berlawanan arah di tepi atas/bawah, baris utama besar di tengah dengan highlight pil.
6. **Kartu Bertumpuk** — baris sebelum/aktif/sesudah sebagai kartu miring bertumpuk.

Saat jeda instrumental panjang (>6 detik), lirik tidak membeku: tampil interlude animasi, lalu baris berikutnya muncul sebagai preview 2 detik sebelum dinyanyikan.

## Cara pakai

Kamu butuh aplikasi Spotify Developer milikmu sendiri (gratis) supaya halaman ini boleh membaca lagu yang sedang diputar di akunmu. Sekali setup, setelah itu tinggal buka halamannya.

1. Buka [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard), login, lalu **Create app**. Nama dan deskripsi bebas.
2. Di pengaturan aplikasi, tambahkan **Redirect URI** yang persis sama dengan alamat halaman ini:
   - Jalan lokal: `http://127.0.0.1:5500/` (sesuaikan port server lokalmu; Spotify hanya mengizinkan `127.0.0.1` untuk HTTP, bukan `localhost`)
   - GitHub Pages: `https://<username>.github.io/your-agent-x-spotify/`
3. Salin **Client ID** aplikasinya.
4. Buka halaman visualizer, tempel Client ID, klik **Hubungkan ke Spotify**, setujui izinnya.
5. Putar lagu di Spotify (device mana pun di akunmu). Lirik muncul mengikuti lagu; ganti lagu, lirik lama langsung diganti lirik lagu baru.

Catatan:

- Membaca lagu yang diputar bisa dengan akun Spotify gratis. Tombol play/pause mengontrol playback sungguhan dan butuh **Spotify Premium** serta device yang aktif — kalau tidak ada device aktif, halaman akan bilang apa adanya.
- Client ID dan token hanya disimpan di `localStorage` browser perangkatmu. Tidak ada server, tidak ada data yang diunggah, dan tidak ada mikrofon/listening sama sekali.
- Kalau lirik terasa bergeser di lagu tertentu, **double-tap / double-click layar tepat saat sebuah baris mulai dinyanyikan**. Koreksinya disimpan untuk lagu itu dan ikut membantu lagu lain. Tanpa tombol tambahan.

## Menjalankan lokal

Tidak ada build step. Sajikan folder ini dengan server statis apa pun:

```bash
# Python
python3 -m http.server 5500 --bind 127.0.0.1
# lalu buka http://127.0.0.1:5500/
```

atau ekstensi Live Server di VS Code (pastikan alamatnya `127.0.0.1`, bukan `localhost`, dan Redirect URI di aplikasi Spotify-mu sama persis termasuk port dan garis miring di akhir).

Untuk GitHub Pages: aktifkan Pages dari branch `main` di pengaturan repo, lalu daftarkan URL Pages-nya sebagai Redirect URI tambahan di aplikasi Spotify-mu.

## Cara kerja sinkronisasi (singkat)

- Halaman membaca `currently-playing` dari Spotify Web API tiap ~1 detik, tapi jam liriknya tidak dihitung ulang tiap poll. Posisi diturunkan sekali per perubahan state dari **epoch = timestamp − progress**, lalu berjalan tepat 1.00×. Poll tunggal yang menyimpang diabaikan; seek diterima setelah dua poll sepakat; pause membekukan jam.
- Lirik dari [LRCLIB](https://lrclib.net). Kandidat harus berdurasi cocok dengan lagu (±2 detik) — versi sped-up/akustik dengan timing presisi tetap lirik yang salah. Di antara kandidat sejenis dipilih yang terdekat ke konsensus timestamp.
- Kalau LRCLIB punya **timestamp per kata asli** (`hasWordSync`), highlight kata mengikuti itu persis, termasuk kata yang ditahan lama. Kalau hanya per baris, gerakan kata di dalam baris adalah estimasi sadar frasa (awal frasa cepat, napas setelah koma, kata terakhir ditahan) — awal baris bisa tepat sementara kata di dalamnya perkiraan. Itu batas datanya, bukan janji nol delay.
- Identitas lagu adalah URI Spotify: ganti lagu membersihkan lirik lama seketika, respons lirik yang datang terlambat untuk lagu yang sudah dilewati dibuang, dan lagu tanpa lirik sinkron menampilkan keadaan kosong yang jujur, bukan lirik lagu sebelumnya.

Detail keputusan dan alasannya ada di [CLAUDE.md](CLAUDE.md) — file itu juga brief untuk siapa pun (termasuk Claude) yang mau menyempurnakan project ini.

## Struktur

```
index.html                  halaman + layar setup awal
assets/css/style.css        tema Doom (hitam/putih/aksen hijau), enam scene
assets/js/app.js            orkestrasi: polling, render loop, kalibrasi
assets/js/spotify.js        auth PKCE + Spotify Web API
assets/js/sync.js           jam epoch + kalibrasi (murni, teruji)
assets/js/lyrics.js         LRCLIB: parse, pilih kandidat, timing kata
assets/js/scenes.js         render enam scene + interlude
tests/run-tests.mjs         uji logika: node tests/run-tests.mjs
docs/screenshots/           ilustrasi scene untuk README
```

## Uji

```bash
node tests/run-tests.mjs
```

Menguji jam epoch (snapshot beku, outlier, seek, pause/resume), parsing word-sync, pemilihan kandidat, distribusi frasa, interlude, dan kalibrasi — tanpa browser dan tanpa jaringan.

## Lisensi

MIT. Lirik disediakan LRCLIB dan tetap milik pemilik haknya masing-masing; project ini hanya menampilkannya.
