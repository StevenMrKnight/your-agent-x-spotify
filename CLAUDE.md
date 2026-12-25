# CLAUDE.md — brief untuk Claude (dan agen/manusia lain) yang menyempurnakan project ini

Halo Claude. Project ini **Your agent x Spotify**: visualizer lirik kinetic-typography layar penuh yang tersinkron dengan lagu Spotify yang sedang diputar pemiliknya. Versi aslinya hidup sebagai Space di Muse dan tidak bisa diekspor; repo ini adalah versi mandirinya (HTML/CSS/JS vanilla, tanpa build step) supaya kamu bisa mengakses, membaca, dan menyempurnakannya. Pemiliknya akan menguji hasil kerjamu di lagu sungguhan dan mengirim video/screenshot kalau masih meleset — percayai bukti itu di atas test suite yang hijau.

## Batasan keras pemilik (jangan dilanggar)

1. **Tanpa mikrofon/listening sama sekali.** Pernah dibuatkan mode auto-align yang mendengarkan lagu lewat mikrofon laptop; pemilik menolaknya langsung ("jangan pakai cara itu") dan mode itu dihapus total. Jangan usulkan lagi, jangan tambahkan `getUserMedia`, izin mikrofon, atau sensing baru apa pun tanpa dia yang meminta.
2. **UI hanya lirik fullscreen + satu tombol play/pause kecil** yang memudar saat idle (spacebar juga toggle). Pemilik pernah meminta semua komponen kontrol dihapus — tidak ada tab mode, judul lagu, progress bar, tombol offset, panel diagnostik, atau kontrol scene. Layar setup Client ID hanya boleh muncul sebelum terhubung. Kalibrasi harus tanpa komponen UI baru (sekarang double-tap).
3. **Teks tidak boleh tumpang tindih atau terpotong**, termasuk baris panjang (>8 kata, sampai 15 kata) di semua scene, desktop dan mobile. Spasi antar kata struktural, auto-fit dengan padding aman, kata aktif tidak membesar menimpa tetangga.
4. **Jangan janjikan "tanpa delay" mutlak.** Timestamp lirik bisa meleset dari sumbernya dan posisi Spotify adalah snapshot, bukan suara itu sendiri. Katakan apa yang berubah dan batasnya; pemilik sudah beberapa kali mendengar klaim selaras yang ternyata belum.
5. Equalizer di latar itu **prosedural**, bukan analisis audio. Jangan klaim audio-reactive.
6. **Kata ditahan tidak boleh ditinggalkan duluan.** Pemilik: "kalau suara musik masih terdengar you, jangan tiba tiba loncat ke tooo" — highlight menetap di kata yang sedang ditahan vokal sampai kata berikutnya benar-benar mulai, warnanya bertahan, dan huruf terakhirnya memanjang mengikuti durasi tahan. Tidak ada display-lead yang memajukan kata berikutnya; isian underline mengikuti durasi tahan sebenarnya dan tidak selesai lebih awal.
7. **Gaya visual: brutalism berwarna gaya video referensi kinetic-typography.** Pemilik meminta UI lebih berwarna dengan warna yang berubah pada timing yang pas, lalu menunjukkan video referensi: delapan scene warna bertabrakan memenuhi layar (Kata Tunggal, Dinding Koran ber-stabilo, Karaoke Putih, Huruf Awal raksasa, Terowongan persegi konsentris, Dinding Kata, Gradien Jatuh, Tumpuk bertingkat), pasangan biru elektrik/kuning neon, magenta, merah, hijau asam, putih; border tebal, bayangan keras, sudut siku, tombol play/pause kotak. Warna/scene berganti tepat pada timing kata & baris dengan perpindahan menyilang halus (kata ~240 ms, latar ~280 ms, scene ~300 ms; pemilik mengeluh pergantian kata kasar/tidak smooth) — bukan potong mendadak, bukan langkah kasar, bukan strobo. `prefers-reduced-motion` mematikan animasi/transisi. Kontras kata aktif/non-aktif wajib terbaca di semua pasangan warna.
8. **Lagu di luar playlist harus tetap terbaca liriknya.** Pencarian LRCLIB mencoba judul bersih + artis utama untuk lagu berversi (sped-up/live/remaster); versi sped-up memakai timing versi asli yang diskalakan ke durasi sped-up bila itu yang ditemukan; hasil gagal/tidak ditemukan tidak di-cache dan dicoba ulang otomatis; lirik polos (plainLyrics) tetap ditampilkan mengikuti durasi; intro/interlude panjang menampilkan layar hidup (judul, countdown, preview), bukan baris redup berkepanjangan.
9. **`hasWordSync` tidak selalu berarti timestamp katanya valid.** Ada record LRCLIB degenerat (kasus asli "Lay All Your Love On Me" — ABBA, id 7546066): semua kata baris runtuh di ratusan milidetik pertama, kata terakhir lalu "ditahan" berdetik-detik sementara penyanyi masih di tengah baris — pemilik melaporkannya sebagai delay parah. Baris seperti itu (≥4 kata, rentang >1,5 dtk, kata terakhir mulai <~35% rentang baris atau median jarak kata jauh di bawah laju suku kata baris) wajib dibuang timestamp katanya dan didistribusikan ulang sadar frasa mengikuti rentang start..end baris sebenarnya; baris sehat tetap timestamp asli (kata ditahan asli seperti "watch" di T.N.T. tidak boleh ikut terbuang). Kandidat yang mayoritas barisnya degenerat setara kandidat per-baris dalam pemilihan — jangan unggul hanya karena mengaku word-sync.

10. **Offset jam harus bersih dari latensi, drift kecil harus dikoreksi.** Pemilik melaporkan masih delay + pergantian kata kasar. Akar delay: offset jam yang ikut menghitung setengah latensi jalur Spotify (terukur 400–851 ms) membuat lirik 200–425 ms mendahului vokal; dan drift kecil <400 ms dulu diabaikan selamanya sehingga lirik menetap meleset. Aturannya: offset client↔server dari sampel latensi terendah dengan formula titik tengah kirim–terima (`ClockOffsetEstimator`), latensi tidak pernah ditambahkan ke posisi, tanpa display-lead (batasan 6 tetap); drift kecil (≤1,5 dtk) dikoreksi smoothstep selesai ~1 dtk dan monoton tidak mundur; seek besar tetap dua poll sepakat, outlier tunggal dibuang. Render ringan: interpolasi posisi tiap frame rAF dari jam dinding, DOM hanya diperbarui saat kata/baris/scene berubah atau bucket progres isian berganti — jangan hitung ulang timing/style penuh tiap frame.

11. **Tidak ada jalur yang boleh memajukan highlight; ganti lagu wajib mengganti lirik (2026-12-25).** Pemilik melaporkan lagi: highlight loncat dari "youuu" ke "too" selagi suara masih "you", dan Back In Black diganti Dinda tapi lirik tetap Back In Black. Aturan hasil perbaikan: transisi kata ditahan sampai start kata berikutnya + margin 70 ms (`WORD_HOLD_MARGIN_MS`); bias kalibrasi global tidak pernah positif untuk lagu belum terkalibrasi; estimasi offset jam di 62% perjalanan request dan perubahannya dibatasi 150 ms/sampel; koreksi drift yang memajukan posisi dibatasi laju 1,15×; start kata fallback selain kata pertama digeser mundur tipis. Pergantian lagu: identitas dicek URI snapshot vs URI tampil (termasuk saat pause dan sesudah snapshot kosong, yang mereset identitas), poll tidak pernah paralel (respons tidak bisa datang terbalik), semua fetch Spotify/LRCLIB punya timeout, tab yang kembali terlihat langsung poll. Jangan longgarkan ini tanpa bukti dari telinga pemilik.

12. **Lagu habis punya screen penutup khusus (2026-12-25).** Pemilik meminta screen khusus saat lagu habis. Aturannya: posisi mencapai durasi selagi playing, playback berhenti di ujung (pause dalam 1 dtk terakhir, termasuk progress direset Spotify ke 0 sesudah antrean selesai), atau snapshot kosong sesudah posisi terakhir terlihat playing dalam 2,5 dtk terakhir → screen penutup brutalism (judul + artis raksasa, stempel "SELESAI", equalizer mereda), bukan lirik lama membeku dan bukan pesan "putar lagu". Pause di tengah bukan lagu habis; intro/interlude tetap layar hidup yang ada. Lagu berikutnya yang mulai langsung menggantikannya (pergantian URI biasa); seek mundur/replay lagu yang sama kembali ke lirik, dengan histeresis 1,5 dtk supaya koreksi drift di ujung tidak membuat screen berkedip. Logikanya di `TrackController` (`endedTrack`, `notePlayback`, `isTrackEnded` di track-controller.js), rendernya `renderEnded` di scenes.js; posisi untuk deteksi akhir memakai jam lagu mentah tanpa offset kalibrasi.

## Arsitektur

```
index.html            halaman + layar setup (hanya sebelum login)
assets/js/app.js      orkestrasi: polling 1 dtk, render loop rAF, kalibrasi
assets/js/track-controller.js  identitas lagu per URI, cache/anti-race/retry lirik,
                      penjadwal poll anti tumpang-tindih, deteksi lagu habis
                      (screen penutup). Murni, bisa dites.
assets/js/spotify.js  Auth Authorization Code + PKCE di browser (tanpa client secret),
                      currently-playing, play/pause. Client ID milik pengguna, localStorage.
assets/js/sync.js     SyncClock (jam epoch + koreksi drift halus) + ClockOffsetEstimator
                      (offset jam bersih latensi) + CalibrationStore. Murni, tanpa DOM.
assets/js/lyrics.js   LRCLIB: parse LRC & lyricsfile, pilih kandidat, timing kata,
                      keadaan baris (active/waiting/interlude/preview). Murni + fetch.
assets/js/scenes.js   Delapan scene brutalism + interlude hidup + screen penutup
                      lagu habis + pesan keadaan. DOM per baris,
                      highlight kata diupdate per frame tanpa rebuild.
tests/run-tests.mjs   node tests/run-tests.mjs — uji logika, tanpa jaringan.
```

Tema: brutalism berwarna gaya video referensi. Delapan scene bergantian per baris: Kata Tunggal, Dinding Koran ber-stabilo, Karaoke Putih, Huruf Awal raksasa, Terowongan, Dinding Kata, Gradien Jatuh, Tumpuk bertingkat; palet warna bertabrakan berganti pada timing kata & baris dengan crossfade halus (kata 240 ms, latar 280 ms, scene 300 ms).

## Keputusan sinkronisasi dan alasannya (hasil iterasi dari laporan pemilik)

Urutan masalah yang pernah terjadi, supaya kamu tidak mengulanginya:

1. **Snapshot Spotify bisa beku.** `progress_ms` pernah terbaca 0 terus sementara `timestamp` menua 75 detik dan status PLAYING. Kalau posisi diambil dari progress mentah, lirik tertinggal sejauh itu. → Posisi diturunkan dari **epoch tunggal = timestamp − progress** sekali per perubahan state, jam berjalan tepat **1.00×** (`SyncClock` di sync.js).
2. **Membengkokkan laju jam terasa lebih buruk daripada offset stabil — tapi offset harus bersih dan drift kecil jangan diabaikan.** Kompensasi latency per poll + koreksi drift 0.85–1.15× membuat lirik terasa bergantian terlalu cepat dan lambat; sebaliknya offset yang memasukkan setengah latensi request membuat lirik mendahului vokal, dan drift <400 ms yang diabaikan selamanya membuat lirik menetap meleset. → Offset jam dari sampel latensi terendah, titik tengah kirim–terima, latensi tidak masuk posisi. Polling mendeteksi ganti lagu/pause/resume/seek; drift kecil ≤1,5 dtk dikoreksi smoothstep ~1 dtk monoton; lompatan besar butuh **dua poll sepakat** (outlier tunggal dibuang); pause membekukan di progress; resume membuat epoch baru (tidak melompat sejauh lama pause). Tidak ada display lead: kata berikutnya tidak pernah dimajukan.
3. **Highlight kata yang direntangkan ke jeda instrumental terasa "delay".** Baris "TNT, watch me explode!" pernah highlight-nya berjalan ~12 detik mengikuti jeda ke baris berikutnya. → Durasi nyanyi baris diestimasi (lihat fallback di bawah); setelah selesai baris meredup, dan jeda >6 detik menampilkan **interlude animasi** + preview baris berikutnya 2 detik sebelumnya, bukan baris membeku. Baris kosong di LRC adalah penanda akhir vokal yang sebenarnya — hormati itu.
4. **Satu kandidat LRCLIB bisa outlier ~0,5 dtk** dari semua kandidat lain. → Ambil `/api/get` + `/api/search`, saring durasi cocok ±2 dtk, pilih yang **terdekat ke konsensus** (deviasi median timestamp per indeks baris terkecil). Metadata durasi kandidat sering salah; selalu cocokkan ke durasi Spotify. Versi lain (sped-up/akustik/live/music-video) dengan timing bagus tetap lirik yang salah — contoh nyata: "Dinda" (MASDO) hanya versi Sped Up-nya yang punya word-sync, dan itu tidak boleh dipakai untuk versi asli.
5. **LRCLIB punya timestamp per kata asli** untuk banyak lagu: field `hasWordSync` + `lyricsfile` (YAML-ish: `lines[]` dengan `text/start_ms/end_ms`, `words[]` dengan `text/start_ms`). Ini penemuan terpenting project ini. → Utamakan kandidat word-sync berdurasi cocok; highlight mengikuti `words[].start_ms` persis (termasuk kata ditahan, mis. "watch" di T.N.T. ditahan 1656 ms). Parser defensif di `parseLyricsFile`; gagal parse → fallback LRC per baris.
6. **Tanpa word-sync, pembagian kata rata terasa meleset dua arah:** lagu lambat ("Dinda", "I Will Survive" Demi Lovato) highlight-nya selesai jauh sebelum penyanyi, atau kata terakhir datang terlambat. → Fallback **sadar frasa**: jeda ≤8 dtk diisi ~88% oleh nyanyian; bobot suku kata (penghitung Indonesia/Melayu: diftong ai/au/oi/ia/ua satu suku kata — sentiasa=3, siapa=2, jauh=1); awal frasa ×0.7 (attack), napas setelah koma, kata terakhir ×2.2 (ditahan). Jeda >8 dtk: durasi dari laju nyanyi median lagu itu sendiri (clamp 220–650 ms/suku kata), lalu interlude.
7. **Identitas lagu = URI Spotify**, bukan judul. Ganti URI → lirik lama hilang seketika, fetch baru dengan token urutan (respons terlambat untuk lagu yang sudah dilewati dibuang), cache per URI, lagu tanpa lirik sinkron menampilkan keadaan kosong jujur — tidak pernah lirik lagu sebelumnya.
8. **Kalibrasi double-tap** tepat saat baris mulai: offset disimpan per URI + bias global (median 5 kalibrasi terakhir) untuk lagu yang belum dikalibrasi; tap >3 dtk dari awal baris mana pun diabaikan; clamp ±5 dtk. Ini jalan keluar manual untuk timestamp yang meleset dari sumbernya — pertahankan.
9. **Re-anchor hanya untuk pasangan teks kuat + offset sistematis.** Record campur versi (lyricsfile album, syncedLyrics single — Out of Touch) dijangkarkan ulang per baris, tapi ambang kemiripan longgar memasangkan baris gabungan lyricsfile ke sub-baris pecahan syncedLyrics (Washing Machine Heart: baris 7580 terpasang ke 9470, semua kata bergeser ~1,9 dtk). → Kemiripan >0,75, ≥5 pasangan, mayoritas delta searah & >750 ms. Kandidat terpilih yang konsisten bergeser 150–1500 ms dari median konsensus digeser balik sama besar (baris+kata); drift progresif (sped-up) tetap ditolak, bukan dikoreksi.

## Masalah terbuka

- **Akurasi akhir bergantung pada data.** Spotify Web API memberi snapshot state, bukan posisi suara; LRCLIB word-sync tidak ada untuk semua lagu, dan timestamp per baris pun bisa meleset dari sumbernya. Pemilik masih sesekali merasa meleset di lagu tertentu. Perbaikan yang jujur: kandidat lirik yang lebih baik, fallback frasa yang lebih mirip phrasing asli, kalibrasi yang lebih gampang — bukan klaim nol delay.
- Belum terverifikasi di perangkat pemilik untuk versi mandiri ini: alur PKCE dengan Client ID-nya, redirect URI GitHub Pages vs `127.0.0.1`, dan rasa sinkronisasi dari Spotify Web API langsung (snapshot-nya mungkin berperilaku beda dari konektor yang dipakai versi Space).
- Scene Kata Tunggal/Inisial untuk kata sangat panjang: font mengecil mengikuti kata; belum ada perlakuan khusus selain itu.

## Cara verifikasi sebelum bilang selesai

1. `node tests/run-tests.mjs` — semua uji harus lulus; tambahkan uji untuk logika baru di sync.js/lyrics.js (keduanya murni dan memang dirancang untuk itu).
2. `node --check` tiap file JS.
3. Render scene dengan baris panjang asli (mis. 15 kata) di ukuran desktop fullscreen dan mobile, kata aktif di tengah baris; periksa tidak ada overlap/clipping di kedelapan scene. Screenshot contoh ada di `docs/screenshots/`.
4. Grep: nol `getUserMedia`/mikrofon, nol secret/token/Client ID asli di repo.
5. Uji di lagu sungguhan bersama pemilik: lagu cepat dengan word-sync, lagu lambat tanpa word-sync, lagu dengan jeda instrumental panjang, ganti lagu cepat berturut-turut, pause lama lalu resume, seek. Simulasi yang lulus membuktikan matematika jamnya, bukan rasa selaras di telinga pemilik.

## Konvensi

- Bahasa Indonesia santai untuk README dan teks UI; komentar kode juga Indonesia.
- Tanpa build step, tanpa dependensi. Kalau merasa butuh framework, bicarakan dulu dengan pemilik — kesederhanaan ini disengaja supaya gampang dibuka di mana saja (termasuk GitHub Pages).
- Jangan aktifkan GitHub Pages atau ubah pengaturan repo tanpa diminta pemilik.
- Jangan masukkan data pribadi pemilik ke repo selain yang sudah publik di akun GitHub-nya.

