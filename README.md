# BitChord Apple Catalog Lossless Addon

A self-hosted personal [BitChord](https://github.com/kushagrasinghx/BitChord) addon backed by the **Apple Music / iTunes catalog** for metadata, ISRCs, and high-res artwork, streaming **strictly verified Lossless FLAC/ALAC, Hi-Res Lossless, and Dolby Atmos** files from your own personal music library.

> **Important note on DRM:** Apple Music's full-length streams are protected by FairPlay DRM. This addon does **not** decrypt or bypass FairPlay DRM and does **not** fall back to lossy 30-second previews or lossy stereo MP3/AAC/OGG/Opus files. Only your own verified Lossless / Hi-Res / Dolby Atmos files in `LIBRARY_DIR` are indexed and streamed.

## What It Supports

- **Catalog Metadata**:
  - **Zero-auth default**: Public **iTunes Search & Lookup API** (track title, artist, album, duration, high-res `600x600bb` artwork).
  - **Optional Official Apple Music API**: Set `APPLE_DEVELOPER_TOKEN` (your ES256 developer JWT) to unlock exact catalog `isrc` lookup and `audioVariants` (`dolby-atmos`, `hi-res-lossless`, `lossless`).
- **Strict Format Enforcement**:
  - **Accepted**:
    - `DOLBY_ATMOS`: E-AC-3 JOC (`ec+3` / `eac3`), AC-4, Dolby TrueHD Atmos (`.m4a`, `.mp4`, `.ec3`, `.eac3`, `.mkv`, `.mka`)
    - `HI_RES`: Lossless FLAC / ALAC / WAV / AIFF / WavPack with `>16-bit` or `>48kHz`
    - `LOSSLESS`: Lossless FLAC / ALAC / WAV / AIFF / WavPack at `16-bit / <=48kHz`
  - **Rejected** (counted on the status UI, never served):
    - `.mp3`, `.aac`, `.ogg`, `.opus`, `.wma`, and lossy `.m4a` (AAC-LC/HE-AAC)
- **BitChord Endpoints** (under `/{ADDON_SECRET}/` when `ADDON_SECRET` is set):
  - `GET /manifest.json` — Addon metadata, `resources: ["search", "stream", "isrc"]`, quality selector (`atmos`, `hires`, `lossless`)
  - `GET /search?q=...&quality=...` — Searches Apple/iTunes catalog and returns only matched verified Lossless/Hi-Res/Atmos tracks (falls back to local index when offline)
  - `GET /catalog/search?q=...&quality=...` — Inspector showing all catalog hits and whether each is matched or missing from `LIBRARY_DIR`
  - `GET /resolve-isrc?isrc=...` (and `/isrc/:code`) — Exact ISRC lookup against your library
  - `GET /stream/:id?quality=...` — Returns BitChord stream descriptor with `format`, `codec`, `container`, `audioMode`, `audioQuality`, `sampleRate`, `bitDepth`, and `bitrate` (in bps)
  - `GET|HEAD /audio/:id` — Streams original unmodified bytes with `Accept-Ranges: bytes`, `Range`, `If-Range`, `206 Partial Content`, `416`, `ETag`, and strict path-traversal containment
  - `GET /artwork/:id` — Embedded cover art fallback
  - `GET /healthz` — Readiness and library tier counts
  - `POST /rescan` — Trigger a library rescan on demand
  - `GET /` — Built-in dark status dashboard and live Apple/iTunes catalog match tester

## Quick Start (Node.js 20+)

```bash
npm install
cp .env.example .env
npm run secret   # paste output into ADDON_SECRET in .env
# set LIBRARY_DIR in .env to your FLAC/ALAC/Dolby Atmos folder
npm start
```

Inspect your scanned library and any rejected lossy files from the CLI:

```bash
npm run scan
```

## Quick Start (Docker)

The Docker image bundles `ffmpeg`/`ffprobe` so MP4/M4A/MKV Dolby Atmos streams (`ec+3` JOC, AC-4, TrueHD) are inspected deeply.

```bash
cp .env.example .env
# Set ADDON_SECRET and LOCAL_MUSIC_DIR in .env
docker compose up -d --build
```

## Exposing Over HTTPS (Cloudflare Tunnel)

BitChord requires HTTPS for remote addons. To expose your local server safely using a quick Cloudflare Tunnel (same style as `trycloudflare.com`):

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

Copy the generated `https://....trycloudflare.com` URL and add your secret + `/manifest.json`:

```text
https://<your-tunnel>.trycloudflare.com/<ADDON_SECRET>/manifest.json
```

In BitChord: **Settings → Sources → Add an addon**, paste the manifest URL, and choose your preferred quality (`Dolby Atmos / Best Available`, `Hi-Res Lossless`, or `Lossless`).

For a permanent URL, use a named Cloudflare Tunnel, Caddy, Traefik, or nginx and set `PUBLIC_URL=https://music.yourdomain.com` in `.env`.

## Run Tests

```bash
npm test
```
