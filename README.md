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

## Permanent Hosting on Cloudflare Workers + R2 (Recommended)

Store your own verified Lossless FLAC/ALAC, Hi-Res, and Dolby Atmos files permanently in **Cloudflare R2** (10 GB free storage, zero egress fees) and stream them worldwide via a **Cloudflare Worker** (`src/worker.js`):

```bash
# 1. Authenticate Wrangler with your Cloudflare account
npx wrangler login

# 2. Create the permanent R2 bucket (matches wrangler.toml)
npx wrangler r2 bucket create bitchord-music

# 3. Set your addon secret (treat it like a password)
npm run secret
npx wrangler secret put ADDON_SECRET

# Optional: enable official Apple Music API for exact ISRCs and audioVariants
npx wrangler secret put APPLE_DEVELOPER_TOKEN

# 4. Deploy the Worker
npx wrangler deploy

# 5. Preview and upload your verified Lossless / Hi-Res / Dolby Atmos library to R2
LIBRARY_DIR=/path/to/your/flac-and-atmos npm run r2:dry-run
LIBRARY_DIR=/path/to/your/flac-and-atmos npm run r2:sync
```

Then paste your permanent HTTPS manifest URL into **BitChord → Settings → Sources → Add an addon**:

```text
https://bitchord-apple-lossless.<your-subdomain>.workers.dev/<ADDON_SECRET>/manifest.json
```

### Automatic GitHub CI & Deploy

- `.github/workflows/ci.yml` runs syntax checks and `npm test` on every push and PR, and opens a GitHub Issue (`ci-failure`) if `main` fails.
- `.github/workflows/deploy-cloudflare.yml` automatically tests and deploys your Worker on pushes to `main` once you add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to **GitHub → Settings → Secrets and variables → Actions** (and files a `deploy-failure` issue if deployment fails).
- Note: GitHub Actions detects, reports, and blocks bad deployments automatically, but actual bug fixes still require committing code / reviewing a PR.

## Self-Hosting Over HTTPS (Cloudflare Tunnel)

If you prefer keeping your files on your own PC/NAS instead of R2, expose your local Node/Docker server with a Cloudflare Tunnel:

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

Copy the generated `https://....trycloudflare.com` URL and add your secret + `/manifest.json`:

```text
https://<your-tunnel>.trycloudflare.com/<ADDON_SECRET>/manifest.json
```

In BitChord: **Settings → Sources → Add an addon**, paste the manifest URL, and choose your preferred quality (`Dolby Atmos / Best Available`, `Hi-Res Lossless`, or `Lossless`).

For a permanent tunnel URL, use a named Cloudflare Tunnel, Caddy, Traefik, or nginx and set `PUBLIC_URL=https://music.yourdomain.com` in `.env`.

## Run Tests

```bash
npm test
```
