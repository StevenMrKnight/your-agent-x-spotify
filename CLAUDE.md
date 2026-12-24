# CLAUDE.md — brief untuk Claude (dan agen/manusia lain) yang menyempurnakan project ini

Halo Claude. Project ini **Your agent x Spotify**: visualizer lirik kinetic-typography layar penuh yang tersinkron dengan lagu Spotify yang sedang diputar pemiliknya. Versi aslinya hidup sebagai Space di Muse dan tidak bisa diekspor; repo ini adalah versi mandirinya (HTML/CSS/JS vanilla, tanpa build step) supaya kamu bisa mengakses, membaca, dan menyempurnakannya. Pemiliknya akan menguji hasil kerjamu di lagu sungguhan dan mengirim video/screenshot kalau masih meleset — percayai bukti itu di atas test suite yang hijau.

## Batasan keras pemilik (jangan dilanggar)

1. **Tanpa mikrofon/listening sama sekali.** Pernah dibuatkan mode auto-align yang mendengarkan lagu lewat mikrofon laptop; pemilik menolaknya langsung ("jangan pakai cara itu") dan mode itu dihapus total. Jangan usulkan lagi, jangan tambahkan `getUserMedia`, izin mikrofon, atau sensing baru apa pun tanpa dia yang meminta.
2. **UI hanya lirik fullscreen + satu tombol play/pause kecil** yang memudar saat idle (spacebar juga toggle). Pemilik pernah meminta semua komponen kontrol dihapus — tidak ada tab mode, judul lagu, progress bar, tombol offset, panel diagnostik, atau kontrol scene. Layar setup Client ID hanya boleh muncul sebelum terhubung. Kalibrasi harus tanpa komponen UI baru (sekarang double-tap).
3. **Teks tidak boleh tumpang tindih atau terpotong**, termasuk baris panjang (>8 kata, sampai 15 kata) di semua scene, desktop dan mobile. Spasi antar kata struktural, auto-fit dengan padding aman, kata aktif tidak membesar menimpa tetangga.
4. **Jangan janjikan "tanpa delay" mutlak.** Timestamp lirik bisa meleset dari sumbernya dan posisi Spotify adalah snapshot, bukan suara itu sendiri. Katakan apa yang berubah dan batasnya; pemilik sudah beberapa kali mendengar klaim selaras yang ternyata belum.
5. Equalizer di latar itu **prosedural**, bukan analisis audio. Jangan klaim audio-reactive.
6. **Kata ditahan tidak boleh ditinggalkan duluan.** Pemilik: "kalau suara musik masih terdengar you, jangan tiba tiba loncat ke tooo" — highlight menetap di kata yang sedang ditahan vokal sampai kata berikutnya benar-benar mulai. Tidak ada display-lead yang memajukan kata berikutnya; isian underline mengikuti durasi tahan sebenarnya dan tidak selesai lebih awal; transisi antar kata menyilang halus ~200 ms, bukan potong tiba-tiba.

## Arsitektur

```
index.html            halaman + layar setup (hanya sebelum login)
assets/js/app.js      orkestrasi: polling 1 dtk, render loop rAF, ganti lagu, kalibrasi
assets/js/spotify.js  Auth Authorization Code + PKCE di browser (tanpa client secret),
                      currently-playing, play/pause. Client ID milik pengguna, localStorage.
assets/js/sync.js     SyncClock (jam epoch) + CalibrationStore. Murni, tanpa DOM.
assets/js/lyrics.js   LRCLIB: parse LRC & lyricsfile, pilih kandidat, timing kata,
                      keadaan baris (active/waiting/interlude/preview). Murni + fetch.
assets/js/scenes.js   Enam scene + interlude + pesan keadaan. DOM dibangun per baris,
                      highlight kata diupdate per frame tanpa rebuild.
tests/run-tests.mjs   node tests/run-tests.mjs — 14 uji logika, tanpa jaringan.
```

Tema: Doom — hitam, putih tulang, aksen hijau (`--accent: #7ac74f`). Enam scene bergantian per baris: Spotlight Karaoke, Poster Swiss, Orbit, Equalizer, Marquee, Kartu Bertumpuk.

## Keputusan sinkronisasi dan alasannya (hasil iterasi dari laporan pemilik)

Urutan masalah yang pernah terjadi, supaya kamu tidak mengulanginya:

1. **Snapshot Spotify bisa beku.** `progress_ms` pernah terbaca 0 terus sementara `timestamp` menua 75 detik dan status PLAYING. Kalau posisi diambil dari progress mentah, lirik tertinggal sejauh itu. → Posisi diturunkan dari **epoch tunggal = timestamp − progress** sekali per perubahan state, jam berjalan tepat **1.00×** (`SyncClock` di sync.js).
2. **Membengkokkan laju jam terasa lebih buruk daripada offset stabil.** Kompensasi latency per poll + koreksi drift 0.85–1.15× membuat lirik terasa bergantian terlalu cepat dan lambat. → Polling hanya mendeteksi ganti lagu/pause/resume/seek. Poll tunggal yang menyimpang >400 ms diabaikan; seek diterima setelah **dua poll sepakat**; pause membekukan di progress; resume membuat epoch baru (tidak melompat sejauh lama pause). Display lead konstan kecil 80 ms.
3. **Highlight kata yang direntangkan ke jeda instrumental terasa "delay".** Baris "TNT, watch me explode!" pernah highlight-nya berjalan ~12 detik mengikuti jeda ke baris berikutnya. → Durasi nyanyi baris diestimasi (lihat fallback di bawah); setelah selesai baris meredup, dan jeda >6 detik menampilkan **interlude animasi** + preview baris berikutnya 2 detik sebelumnya, bukan baris membeku. Baris kosong di LRC adalah penanda akhir vokal yang sebenarnya — hormati itu.
4. **Satu kandidat LRCLIB bisa outlier ~0,5 dtk** dari semua kandidat lain. → Ambil `/api/get` + `/api/search`, saring durasi cocok ±2 dtk, pilih yang **terdekat ke konsensus** (deviasi median timestamp per indeks baris terkecil). Metadata durasi kandidat sering salah; selalu cocokkan ke durasi Spotify. Versi lain (sped-up/akustik/live/music-video) dengan timing bagus tetap lirik yang salah — contoh nyata: "Dinda" (MASDO) hanya versi Sped Up-nya yang punya word-sync, dan itu tidak boleh dipakai untuk versi asli.
5. **LRCLIB punya timestamp per kata asli** untuk banyak lagu: field `hasWordSync` + `lyricsfile` (YAML-ish: `lines[]` dengan `text/start_ms/end_ms`, `words[]` dengan `text/start_ms`). Ini penemuan terpenting project ini. → Utamakan kandidat word-sync berdurasi cocok; highlight mengikuti `words[].start_ms` persis (termasuk kata ditahan, mis. "watch" di T.N.T. ditahan 1656 ms). Parser defensif di `parseLyricsFile`; gagal parse → fallback LRC per baris.
6. **Tanpa word-sync, pembagian kata rata terasa meleset dua arah:** lagu lambat ("Dinda", "I Will Survive" Demi Lovato) highlight-nya selesai jauh sebelum penyanyi, atau kata terakhir datang terlambat. → Fallback **sadar frasa**: jeda ≤8 dtk diisi ~88% oleh nyanyian; bobot suku kata (penghitung Indonesia/Melayu: diftong ai/au/oi/ia/ua satu suku kata — sentiasa=3, siapa=2, jauh=1); awal frasa ×0.7 (attack), napas setelah koma, kata terakhir ×2.2 (ditahan). Jeda >8 dtk: durasi dari laju nyanyi median lagu itu sendiri (clamp 220–650 ms/suku kata), lalu interlude.
7. **Identitas lagu = URI Spotify**, bukan judul. Ganti URI → lirik lama hilang seketika, fetch baru dengan token urutan (respons terlambat untuk lagu yang sudah dilewati dibuang), cache per URI, lagu tanpa lirik sinkron menampilkan keadaan kosong jujur — tidak pernah lirik lagu sebelumnya.
8. **Kalibrasi double-tap** tepat saat baris mulai: offset disimpan per URI + bias global (median 5 kalibrasi terakhir) untuk lagu yang belum dikalibrasi; tap >3 dtk dari awal baris mana pun diabaikan; clamp ±5 dtk. Ini jalan keluar manual untuk timestamp yang meleset dari sumbernya — pertahankan.

## Masalah terbuka

- **Akurasi akhir bergantung pada data.** Spotify Web API memberi snapshot state, bukan posisi suara; LRCLIB word-sync tidak ada untuk semua lagu, dan timestamp per baris pun bisa meleset dari sumbernya. Pemilik masih sesekali merasa meleset di lagu tertentu. Perbaikan yang jujur: kandidat lirik yang lebih baik, fallback frasa yang lebih mirip phrasing asli, kalibrasi yang lebih gampang — bukan klaim nol delay.
- Belum terverifikasi di perangkat pemilik untuk versi mandiri ini: alur PKCE dengan Client ID-nya, redirect URI GitHub Pages vs `127.0.0.1`, dan rasa sinkronisasi dari Spotify Web API langsung (snapshot-nya mungkin berperilaku beda dari konektor yang dipakai versi Space).
- Scene Orbit untuk baris sangat panjang: kata cincin jadi kecil; belum ada perlakuan khusus selain font mengecil.

## Cara verifikasi sebelum bilang selesai

1. `node tests/run-tests.mjs` — semua uji harus lulus; tambahkan uji untuk logika baru di sync.js/lyrics.js (keduanya murni dan memang dirancang untuk itu).
2. `node --check` tiap file JS.
3. Render scene dengan baris panjang asli (mis. 15 kata) di ukuran desktop fullscreen dan mobile, kata aktif di tengah baris; periksa tidak ada overlap/clipping di keenam scene. Screenshot contoh ada di `docs/screenshots/`.
4. Grep: nol `getUserMedia`/mikrofon, nol secret/token/Client ID asli di repo.
5. Uji di lagu sungguhan bersama pemilik: lagu cepat dengan word-sync, lagu lambat tanpa word-sync, lagu dengan jeda instrumental panjang, ganti lagu cepat berturut-turut, pause lama lalu resume, seek. Simulasi yang lulus membuktikan matematika jamnya, bukan rasa selaras di telinga pemilik.

## Konvensi

- Bahasa Indonesia santai untuk README dan teks UI; komentar kode juga Indonesia.
- Tanpa build step, tanpa dependensi. Kalau merasa butuh framework, bicarakan dulu dengan pemilik — kesederhanaan ini disengaja supaya gampang dibuka di mana saja (termasuk GitHub Pages).
- Jangan aktifkan GitHub Pages atau ubah pengaturan repo tanpa diminta pemilik.
- Jangan masukkan data pribadi pemilik ke repo selain yang sudah publik di akun GitHub-nya.
