// Spotify Web API via Authorization Code + PKCE, murni di browser.
// Tanpa client secret: pengguna memasukkan Client ID dari aplikasi
// Spotify Developer miliknya sendiri (disimpan di localStorage perangkat ini).

const SCOPES = 'user-read-currently-playing user-read-playback-state user-modify-playback-state';
const LS = {
  clientId: 'vxs-client-id',
  tokens: 'vxs-tokens-v1',
  verifier: 'vxs-pkce-verifier',
  state: 'vxs-pkce-state',
};

export function redirectUri() {
  return location.origin + location.pathname;
}
export function getClientId() { return localStorage.getItem(LS.clientId) || ''; }
export function setClientId(id) { localStorage.setItem(LS.clientId, id.trim()); }

function randomString(len) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, b => chars[b % chars.length]).join('');
}

async function sha256Base64Url(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function beginLogin() {
  const clientId = getClientId();
  if (!clientId) throw new Error('Client ID belum diisi.');
  const verifier = randomString(64);
  const state = randomString(24);
  localStorage.setItem(LS.verifier, verifier);
  localStorage.setItem(LS.state, state);
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    scope: SCOPES,
    code_challenge_method: 'S256',
    code_challenge: await sha256Base64Url(verifier),
    state,
  });
  location.href = 'https://accounts.spotify.com/authorize?' + params;
}

function storeTokens(data) {
  const prev = readTokens() || {};
  localStorage.setItem(LS.tokens, JSON.stringify({
    accessToken: data.access_token,
    refreshToken: data.refresh_token || prev.refreshToken || null,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
  }));
}
function readTokens() {
  try { return JSON.parse(localStorage.getItem(LS.tokens) || 'null'); }
  catch { return null; }
}
export function isConnected() { return !!(readTokens() && readTokens().refreshToken); }
export function disconnect() { localStorage.removeItem(LS.tokens); }

// Panggil saat halaman dibuka: selesaikan callback ?code=... bila ada.
export async function handleCallback() {
  const url = new URL(location.href);
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  if (error) {
    history.replaceState({}, '', redirectUri());
    throw new Error('Login Spotify dibatalkan/ditolak: ' + error);
  }
  if (!code) return false;
  const state = url.searchParams.get('state');
  if (state !== localStorage.getItem(LS.state)) {
    history.replaceState({}, '', redirectUri());
    throw new Error('State login tidak cocok, coba hubungkan lagi.');
  }
  const body = new URLSearchParams({
    client_id: getClientId(),
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(),
    code_verifier: localStorage.getItem(LS.verifier) || '',
  });
  const res = await fetchWithTimeout('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  history.replaceState({}, '', redirectUri());
  if (!res.ok) throw new Error('Tukar kode login gagal (' + res.status + '). Periksa Client ID dan Redirect URI.');
  storeTokens(await res.json());
  localStorage.removeItem(LS.verifier);
  localStorage.removeItem(LS.state);
  return true;
}

async function refreshAccessToken() {
  const tokens = readTokens();
  if (!tokens || !tokens.refreshToken) return null;
  const body = new URLSearchParams({
    client_id: getClientId(),
    grant_type: 'refresh_token',
    refresh_token: tokens.refreshToken,
  });
  const res = await fetchWithTimeout('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) { disconnect(); return null; }
  storeTokens(await res.json());
  return readTokens().accessToken;
}

async function accessToken() {
  const tokens = readTokens();
  if (!tokens) return null;
  if (Date.now() < tokens.expiresAt - 30000) return tokens.accessToken;
  return refreshAccessToken();
}

// meta (opsional) diisi { sentMs, receivedMs } jam client di sekitar
// fetch terakhir — dipakai mengestimasi offset jam server secara bersih
// dari latensi (lihat ClockOffsetEstimator di sync.js). Refresh token
// tidak ikut terhitung: sentMs dicatat tepat sebelum fetch sungguhan.
// Fetch tanpa timeout bisa menggantung selamanya dan menghentikan
// deteksi ganti lagu (lirik lagu lama tidak terganti). Semua request
// Spotify dibatasi waktu; yang macet dibatalkan dan poll berikutnya jalan.
export const SPOTIFY_TIMEOUT_MS = 8000;
async function fetchWithTimeout(url, options = {}) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), SPOTIFY_TIMEOUT_MS) : null;
  try {
    return await fetch(url, { ...options, signal: ctrl ? ctrl.signal : undefined });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function api(path, options = {}, meta = null) {
  let token = await accessToken();
  if (!token) throw new Error('Belum terhubung ke Spotify.');
  const doFetch = async () => {
    if (meta) meta.sentMs = Date.now();
    const res = await fetchWithTimeout('https://api.spotify.com/v1' + path, {
      ...options,
      headers: { Authorization: 'Bearer ' + token, ...(options.headers || {}) },
    });
    if (meta) {
      meta.receivedMs = Date.now();
      // Waktu server saat respons dibuat (header Date, presisi detik):
      // sumber offset jam bila timestamp snapshot beku/lama sehingga
      // tidak layak jadi sampel (lihat offsetSampleServerMs).
      const dateHeader = res.headers && res.headers.get
        ? res.headers.get('date') : null;
      const serverNow = dateHeader ? Date.parse(dateHeader) : NaN;
      if (Number.isFinite(serverNow)) meta.serverNowMs = serverNow;
    }
    return res;
  };
  let res = await doFetch();
  if (res.status === 401) {
    token = await refreshAccessToken();
    if (token) res = await doFetch();
  }
  return res;
}

// Snapshot lagu yang sedang diputar, atau null bila tidak ada.
// Bentuknya sengaja sama dengan yang dimakan SyncClock.ingest().
export async function currentlyPlaying() {
  const meta = {};
  const res = await api('/me/player/currently-playing', {}, meta);
  if (res.status === 204) return null;
  if (!res.ok) throw new Error('Spotify currently-playing gagal (' + res.status + ').');
  const data = await res.json();
  if (!data) return null;
  // Iklan / episode / item non-musik: tandai, jangan perlakukan sebagai
  // lagu — lirik lagu sebelumnya/berikutnya tidak boleh terhapus atau
  // tertimpa iklan. Pemanggil poll lebih rapat sampai lagu mulai.
  const playingType = data.currently_playing_type || (data.item && data.item.type) || 'track';
  if (!data.item || playingType !== 'track') {
    return {
      uri: null,
      isAd: playingType === 'ad',
      nonMusic: true,
      playingType,
      isPlaying: !!data.is_playing,
      progressMs: data.progress_ms ?? 0,
      timestampMs: data.timestamp ?? Date.now(),
      sentAtMs: meta.sentMs,
      receivedAtMs: meta.receivedMs,
      serverNowMs: meta.serverNowMs,
    };
  }
  return {
    uri: data.item.uri,
    name: data.item.name,
    artist: (data.item.artists || []).map(a => a.name).join(', '),
    durationMs: data.item.duration_ms,
    progressMs: data.progress_ms ?? 0,
    // timestamp = waktu server saat data diambil; berpasangan dengan
    // sentAtMs/receivedAtMs (jam client) untuk offset jam bersih.
    timestampMs: data.timestamp ?? Date.now(),
    sentAtMs: meta.sentMs,
    receivedAtMs: meta.receivedMs,
    serverNowMs: meta.serverNowMs,
    isPlaying: !!data.is_playing,
  };
}

// true bila berhasil; melempar Error dengan pesan jujur bila gagal
// (mis. tidak ada device aktif — Spotify membalas 404 NO_ACTIVE_DEVICE).
export async function setPlaying(play) {
  const res = await api(play ? '/me/player/play' : '/me/player/pause', { method: 'PUT' });
  if (res.ok || res.status === 204) return true;
  let reason = '';
  try {
    const data = await res.json();
    reason = (data && data.error && (data.error.reason || data.error.message)) || '';
  } catch { /* abaikan */ }
  if (res.status === 404 || reason === 'NO_ACTIVE_DEVICE') {
    throw new Error('Tidak ada device Spotify aktif. Putar lagu sebentar di Spotify, lalu coba lagi.');
  }
  if (res.status === 403) {
    throw new Error('Spotify menolak perintah ini (403). Kontrol playback butuh akun Premium.');
  }
  throw new Error('Perintah playback gagal (' + res.status + (reason ? ' ' + reason : '') + ').');
}
