# HY Music — iPhone & Web PWA (v1.0.23, Zero YouTube API Key)

Exact Liquid Glass AMOLED Black UI and features from `HY-Music-Native v1.0.23`, built for **iPhone (Safari Add to Home Screen)** and Web without needing any YouTube Data API key.

## Features Included
- **Zero YouTube API Key:** Uses `youtubei.js` (InnerTube) with automatic `yt-dlp` fallback inside Docker.
- **iPhone-Ready Audio Proxy:** Serves `M4A/AAC` with full **HTTP 206 Range Requests** (`Accept-Ranges: bytes`) + single-element synchronous track switching so Lock Screen, Control Center, Dynamic Island, and Bluetooth work smoothly.
- **Same UI & Assets:** Exact AMOLED Black (`#030407`) + Liquid Glass theme, 4-tab floating bottom dock, floating mini-player with 3-bar equalizer, full-screen Now Playing sheet with swipe-artwork-to-skip, sleep timer, and your exact playlist banners (`Favourite`, `Gym`, `Sad Haryanvi + Punjabi`, `Liked Songs`, `Downloads`).
- **Same Activation Gate & Kill-Switch:** Connected to your existing `HY_Music_Clients` Google Apps Script webhook (`HY_CLIENT_REGISTER_URL`), so you can approve/revoke iPhone/Web users from the same Google Sheet.
- **Offline Downloads (IndexedDB):** Download single tracks or entire playlists for offline listening.
- **Starter & Custom Spotify CSV Playlists:** Auto-loads your bundled CSV playlists on first open + lets users import Exportify CSVs or `"Song - Artist"` lists.

---

## Option A: Free Deploy on Render (Easiest, 3 Minutes)
1. Push this folder to a private GitHub repository.
2. Go to [render.com](https://render.com) → **New +** → **Web Service** → select your repo.
3. Choose **Docker** runtime (Render auto-detects `Dockerfile` & `render.yaml`, which also installs `yt-dlp` automatically).
4. Keep environment variables:
   - `HY_CLIENT_REGISTER_URL`: your Google Apps Script `/exec` URL (already pre-filled in `render.yaml`)
   - `BYPASS_AUTH`: `false` (set to `true` only if you want to skip key activation while testing)
5. Deploy → open the HTTPS URL in **Safari on iPhone** → tap **Share (↑)** → **Add to Home Screen**.

## Option B: Deploy on Google Cloud Run
```bash
gcloud run deploy hy-music-pwa \
  --source . \
  --region asia-south1 \
  --allow-unauthenticated \
  --set-env-vars HY_CLIENT_REGISTER_URL="https://script.google.com/macros/s/AKfycbwsg9iwcY5q5q-lvjugLCXHw-NCHBTu4RvrQiV3xp2tzZaNBDel0PXeKntrKRrmEFOX/exec"
```

## Option C: Run Locally
```bash
npm install
npm start
# Open http://localhost:8080
```
