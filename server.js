import express from 'express';
import compression from 'compression';
import cors from 'cors';
import { Innertube } from 'youtubei.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 8080);
const APP_VERSION = '1.0.23';
const APP_VERSION_CODE = 30;
const MIN_WEB_VERSION = process.env.MIN_WEB_VERSION || '1.0.23';
const BYPASS_AUTH = String(process.env.BYPASS_AUTH || 'false').toLowerCase() === 'true';
const CLIENT_REGISTER_URL = (
  process.env.HY_CLIENT_REGISTER_URL ||
  'https://script.google.com/macros/s/AKfycbwsg9iwcY5q5q-lvjugLCXHw-NCHBTu4RvrQiV3xp2tzZaNBDel0PXeKntrKRrmEFOX/exec'
).trim();

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '2mb' }));
// Never gzip audio streams (breaks iOS Safari Range requests)
app.use(compression({
  filter: (req, res) => {
    if (req.path.startsWith('/api/stream/')) return false;
    return compression.filter(req, res);
  }
}));

// ---------- InnerTube (Zero YouTube API Key) ----------
let ytPromise = null;
async function getYT() {
  if (!ytPromise) {
    ytPromise = Innertube.create({
      lang: 'en',
      location: 'IN',
      retrieve_player: true,
      generate_session_locally: true
    }).catch((err) => {
      ytPromise = null;
      throw err;
    });
  }
  return ytPromise;
}

// ---------- In-Memory Stream URL Cache (TTL 45 min) ----------
const STREAM_TTL_MS = 45 * 60 * 1000;
const streamCache = new Map();

function getCachedStream(videoId, quality) {
  const key = `${videoId}:${quality}`;
  const entry = streamCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > STREAM_TTL_MS) {
    streamCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCachedStream(videoId, quality, data) {
  const key = `${videoId}:${quality}`;
  if (streamCache.size > 200) {
    const firstKey = streamCache.keys().next().value;
    streamCache.delete(firstKey);
  }
  streamCache.set(key, { data, cachedAt: Date.now() });
}

function invalidateStream(videoId) {
  for (const k of streamCache.keys()) {
    if (k.startsWith(`${videoId}:`)) streamCache.delete(k);
  }
}

// ---------- TrackQualityFilter (Ported from TrackQualityAndVibe.kt) ----------
const COMPILATION_RE = /\b(top\s+\d+|top\s+(haryanvi|punjabi|hindi|bollywood|indian|songs?|hits?|tracks?|latest|new)|non[\s-]?stop|jukebox|audio\s+jukebox|video\s+jukebox|mashup|megamix|mega\s+mix|playlist|best\s+of|all\s+songs?|back\s+to\s+back|full\s+album|continuous\s+mix|mixtape|1\s*hour|2\s*hours?|status\s+video|whatsapp\s+status|ringtone|teaser|trailer|reaction|making\s+of|behind\s+the\s+scenes|interview|podcast|live\s+concert)\b/i;

function isValidSingleSong(item, strict = true) {
  if (!item || !item.id || !item.title) return false;
  if (strict && COMPILATION_RE.test(item.title)) return false;
  const sec = Number(item.durationSec || 0);
  if (sec > 0 && (sec < 65 || sec > 600)) return false; // 1m05s to 10m
  return true;
}

function extractVideoId(input) {
  const raw = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (host.includes('youtu.be')) {
      const seg = u.pathname.replace(/^\/+/, '').split('/')[0];
      if (/^[A-Za-z0-9_-]{11}$/.test(seg)) return seg;
    }
    if (host.includes('youtube.com')) {
      const v = u.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      const idx = parts.findIndex((p) => p === 'shorts' || p === 'embed' || p === 'live');
      if (idx >= 0 && /^[A-Za-z0-9_-]{11}$/.test(parts[idx + 1] || '')) {
        return parts[idx + 1];
      }
    }
  } catch {}
  return null;
}

function parseDurationText(text) {
  if (!text) return 0;
  const parts = String(text).trim().split(':').map(Number);
  if (parts.some(Number.isNaN)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function mapVideoNode(v) {
  const id = v.id || v.video_id;
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const title = (v.title?.toString?.() || v.title?.text || '').trim();
  if (!title) return null;
  const artist = (
    v.author?.name ||
    v.channel?.name ||
    v.short_byline?.toString?.() ||
    'Unknown Artist'
  ).replace(/\s*-\s*Topic$/i, '').trim();
  const durationSec = Number(v.duration?.seconds || 0) || parseDurationText(v.duration?.text || v.length_text?.text);
  const thumbs = v.thumbnails || v.best_thumbnail ? [v.best_thumbnail, ...(v.thumbnails || [])].filter(Boolean) : [];
  const art = thumbs[0]?.url || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  return {
    id: `yt_${id}`,
    videoId: id,
    title,
    artist,
    artworkUrl: art,
    durationMs: durationSec > 0 ? durationSec * 1000 : 0,
    durationSec,
    source: 'YOUTUBE_METADATA',
    sourceUrl: `https://www.youtube.com/watch?v=${id}`
  };
}

// ---------- Stream Resolution (InnerTube -> yt-dlp fallback, M4A preferred for iOS) ----------
async function resolveViaInnerTube(videoId, quality = 'best') {
  const yt = await getYT();
  const maxBitrate = quality === 'data_saver' ? 96000 : quality === 'balanced' ? 160000 : Infinity;

  // Try IOS client first (returns clean M4A/AAC progressive streams without cipher issues), then ANDROID, then default
  const clients = ['IOS', 'ANDROID', 'TV_EMBEDDED'];
  let lastErr = null;

  for (const clientName of clients) {
    try {
      const info = await yt.getBasicInfo(videoId, { client: clientName });
      const sd = info?.streaming_data;
      const allFormats = [...(sd?.adaptive_formats || []), ...(sd?.formats || [])];
      const audioOnly = allFormats.filter((f) => {
        const mime = String(f.mime_type || '').toLowerCase();
        return mime.startsWith('audio/') && (f.url || f.signature_cipher || f.cipher);
      });

      if (!audioOnly.length) continue;

      // Prefer audio/mp4 (M4A/AAC) for 100% iOS Safari compatibility
      const mp4s = audioOnly.filter((f) => String(f.mime_type || '').toLowerCase().includes('audio/mp4'));
      const pool = mp4s.length ? mp4s : audioOnly;

      const withinCap = pool.filter((f) => (f.bitrate || 0) <= maxBitrate);
      const candidates = withinCap.length ? withinCap : pool;
      candidates.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

      const chosen = candidates[0];
      const directUrl = chosen.decipher ? chosen.decipher(yt.session.player) : chosen.url;
      if (!directUrl) continue;

      const mime = String(chosen.mime_type || 'audio/mp4').split(';')[0].trim();
      const details = info.basic_info || {};
      return {
        videoId,
        url: directUrl,
        mime,
        bitrate: chosen.bitrate || 128000,
        contentLength: Number(chosen.content_length || 0) || null,
        title: details.title || videoId,
        artist: (details.author || 'Unknown Artist').replace(/\s*-\s*Topic$/i, '').trim(),
        durationMs: (Number(details.duration || 0) || 0) * 1000,
        artworkUrl: details.thumbnail?.[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        engine: `innertube:${clientName}`
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('InnerTube could not resolve audio stream');
}

async function resolveViaYtDlp(videoId, quality = 'best') {
  const cap = quality === 'data_saver' ? '[abr<=96]' : quality === 'balanced' ? '[abr<=160]' : '';
  const fmt = `bestaudio${cap}[ext=m4a]/bestaudio[ext=m4a]/bestaudio${cap}/bestaudio`;
  const url = `https://www.youtube.com/watch?v=${videoId}`;

  const { stdout } = await execFileAsync('yt-dlp', [
    '--no-playlist',
    '--no-warnings',
    '-f', fmt,
    '-j',
    url
  ], { timeout: 22000, maxBuffer: 4 * 1024 * 1024 });

  const meta = JSON.parse(stdout.trim().split('\n')[0]);
  if (!meta.url) throw new Error('yt-dlp did not return a direct URL');

  const ext = String(meta.ext || 'm4a').toLowerCase();
  const mime = ext === 'm4a' || ext === 'mp4' ? 'audio/mp4' : ext === 'webm' ? 'audio/webm' : 'audio/mpeg';
  return {
    videoId,
    url: meta.url,
    mime,
    bitrate: Number(meta.abr || 128) * 1000,
    contentLength: Number(meta.filesize || meta.filesize_approx || 0) || null,
    title: meta.title || videoId,
    artist: (meta.artist || meta.uploader || 'Unknown Artist').replace(/\s*-\s*Topic$/i, '').trim(),
    durationMs: (Number(meta.duration || 0) || 0) * 1000,
    artworkUrl: meta.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    engine: 'yt-dlp'
  };
}

async function resolveAudioStream(videoId, quality = 'best', forceRefresh = false) {
  if (!forceRefresh) {
    const hit = getCachedStream(videoId, quality);
    if (hit) return hit;
  } else {
    invalidateStream(videoId);
  }

  let resolved;
  try {
    resolved = await resolveViaInnerTube(videoId, quality);
  } catch (innerErr) {
    try {
      resolved = await resolveViaYtDlp(videoId, quality);
    } catch (ytErr) {
      throw new Error(`Stream resolution failed: ${innerErr.message} | ${ytErr.message}`);
    }
  }
  setCachedStream(videoId, quality, resolved);
  return resolved;
}

// ---------- API Routes ----------

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    version: APP_VERSION,
    versionCode: APP_VERSION_CODE,
    minWebVersion: MIN_WEB_VERSION,
    authRequired: !BYPASS_AUTH && CLIENT_REGISTER_URL.startsWith('https://')
  });
});

// 1. Online Search (Zero YouTube API Key)
app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const strict = req.query.strict !== 'false';
  const latest = req.query.latest === 'true';
  const limit = Math.min(Number(req.query.limit || 20), 30);

  if (!q) return res.json({ tracks: [] });

  try {
    // Direct YouTube URL / Video ID pasted
    const directId = extractVideoId(q);
    if (directId) {
      const info = await resolveAudioStream(directId, 'best');
      return res.json({
        tracks: [{
          id: `yt_${directId}`,
          videoId: directId,
          title: info.title,
          artist: info.artist,
          artworkUrl: info.artworkUrl,
          durationMs: info.durationMs,
          source: 'YOUTUBE_METADATA',
          sourceUrl: `https://www.youtube.com/watch?v=${directId}`
        }]
      });
    }

    const yt = await getYT();
    const search = await yt.search(q, {
      type: 'video',
      sort_by: latest ? 'upload_date' : 'relevance'
    });

    const rawVideos = (search.videos || []).map(mapVideoNode).filter(Boolean);
    const seen = new Set();
    const filtered = [];
    for (const track of rawVideos) {
      if (seen.has(track.videoId)) continue;
      if (!isValidSingleSong(track, strict)) continue;
      seen.add(track.videoId);
      filtered.push(track);
      if (filtered.length >= limit) break;
    }

    // Fallback if strict filter dropped everything
    const finalTracks = filtered.length ? filtered : rawVideos.slice(0, limit);
    res.json({ tracks: finalTracks });
  } catch (err) {
    console.error('[search error]', err.message);
    res.status(502).json({ error: 'Search temporarily busy. Tap retry.', tracks: [] });
  }
});

// 2. Match Spotify-imported track to best YouTube videoId
app.get('/api/match', async (req, res) => {
  const title = String(req.query.title || '').trim();
  const artist = String(req.query.artist || '').split(',')[0].trim();
  const durationSec = Math.round(Number(req.query.durationMs || 0) / 1000);
  if (!title) return res.status(400).json({ error: 'Missing title' });

  try {
    const yt = await getYT();
    const query = `${title} ${artist} official audio`.trim();
    const search = await yt.search(query, { type: 'video' });
    const candidates = (search.videos || []).map(mapVideoNode).filter(Boolean).slice(0, 6);
    if (!candidates.length) {
      return res.status(404).json({ error: `Could not find '${title}' online.` });
    }
    let best = candidates[0];
    if (durationSec > 10) {
      best = candidates.reduce((prev, curr) => {
        const dp = Math.abs((prev.durationSec || durationSec) - durationSec);
        const dc = Math.abs((curr.durationSec || durationSec) - durationSec);
        return dc < dp ? curr : prev;
      }, candidates[0]);
    }
    res.json({
      videoId: best.videoId,
      artworkUrl: best.artworkUrl,
      durationMs: best.durationMs
    });
  } catch (err) {
    console.error('[match error]', err.message);
    res.status(502).json({ error: 'Could not match song right now.' });
  }
});

// 3. Up-Next Autoplay Suggestions
app.get('/api/suggestions/:videoId', async (req, res) => {
  const videoId = extractVideoId(req.params.videoId);
  if (!videoId) return res.status(400).json({ tracks: [] });

  try {
    const yt = await getYT();
    const info = await yt.getInfo(videoId);
    const feed = (info.watch_next_feed || [])
      .map(mapVideoNode)
      .filter((t) => t && t.videoId !== videoId && isValidSingleSong(t, true))
      .slice(0, 10);
    res.json({ tracks: feed });
  } catch (err) {
    console.error('[suggestions error]', err.message);
    res.json({ tracks: [] });
  }
});

// 4. Pre-warm / Inspect Resolved Metadata
app.get('/api/resolve/:videoId', async (req, res) => {
  const videoId = extractVideoId(req.params.videoId);
  const quality = String(req.query.quality || 'best');
  const refresh = req.query.refresh === '1';
  if (!videoId) return res.status(400).json({ error: 'Invalid video ID' });

  try {
    const info = await resolveAudioStream(videoId, quality, refresh);
    res.json({
      videoId: info.videoId,
      title: info.title,
      artist: info.artist,
      artworkUrl: info.artworkUrl,
      durationMs: info.durationMs,
      mime: info.mime,
      streamUrl: `/api/stream/${videoId}?quality=${encodeURIComponent(quality)}`
    });
  } catch (err) {
    console.error('[resolve error]', err.message);
    res.status(502).json({ error: "Couldn't load this song. Tap Retry." });
  }
});

// 5. iOS Safari-Compatible Range 206 Audio Proxy (Streaming + Offline Download)
app.get('/api/stream/:videoId', async (req, res) => {
  const videoId = extractVideoId(req.params.videoId);
  const quality = String(req.query.quality || 'best');
  const isDownload = req.query.download === '1';
  const forceRefresh = req.query.refresh === '1';

  if (!videoId) return res.status(400).end();

  const fetchUpstream = async (streamInfo) => {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      'Accept': '*/*'
    };
    if (req.headers.range && !isDownload) {
      headers['Range'] = req.headers.range;
    }
    return fetch(streamInfo.url, { headers, redirect: 'follow' });
  };

  try {
    let info = await resolveAudioStream(videoId, quality, forceRefresh);
    let upstream = await fetchUpstream(info);

    // If cached stream URL expired (403/410), auto-refresh once via InnerTube/yt-dlp
    if (upstream.status === 403 || upstream.status === 410) {
      info = await resolveAudioStream(videoId, quality, true);
      upstream = await fetchUpstream(info);
    }

    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).json({ error: `Upstream HTTP ${upstream.status}` });
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || info.mime || 'audio/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', isDownload ? 'private, max-age=3600' : 'no-store');

    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (!upstream.body) return res.end();

    const reader = upstream.body.getReader();
    req.on('close', () => {
      reader.cancel().catch(() => {});
    });

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once('drain', resolve));
      }
    }
    res.end();
  } catch (err) {
    console.error('[stream proxy error]', videoId, err.message);
    if (!res.headersSent) {
      res.status(502).json({ error: "Couldn't stream this song. Tap Retry." });
    } else {
      res.end();
    }
  }
});

// 6. Google Apps Script Activation & Kill-Switch Proxy (Same HY_Music_Clients Sheet)
async function forwardToAppsScript(payload) {
  if (BYPASS_AUTH || !CLIENT_REGISTER_URL.startsWith('https://')) {
    return { status: 'APPROVED', token: 'local-dev-token', keyUsed: payload.key || 'dev' };
  }
  const r = await fetch(CLIENT_REGISTER_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Accept': 'application/json'
    },
    body: JSON.stringify(payload),
    redirect: 'follow'
  });
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    return { status: 'NETWORK_ERROR', message: 'Invalid approval server response.' };
  }
}

app.post('/api/auth/:action', async (req, res) => {
  const action = String(req.params.action || '').trim();
  if (!['request', 'status', 'profile'].includes(action)) {
    return res.status(400).json({ status: 'ERROR', message: 'Invalid action' });
  }
  try {
    const body = req.body || {};
    const payload = {
      action,
      deviceId: String(body.deviceId || '').trim(),
      key: String(body.key || '').trim(),
      name: String(body.name || '').trim(),
      email: String(body.email || '').trim().toLowerCase(),
      event: body.event || 'PROFILE_SAVED',
      device: String(body.device || 'iPhone / Web PWA').slice(0, 80),
      androidVersion: String(body.osVersion || 'iOS / Web').slice(0, 40),
      appVersion: `${APP_VERSION}-web (${APP_VERSION_CODE})`,
      timestamp: Date.now()
    };
    const result = await forwardToAppsScript(payload);
    res.json({ ...result, minWebVersion: MIN_WEB_VERSION, currentWebVersion: APP_VERSION });
  } catch (err) {
    console.error('[auth proxy error]', err.message);
    res.status(502).json({
      status: 'NETWORK_ERROR',
      message: 'Could not reach approval server. Check your internet.'
    });
  }
});

// Static PWA Frontend
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`HY Music Web PWA v${APP_VERSION} running on http://0.0.0.0:${PORT}`);
});
