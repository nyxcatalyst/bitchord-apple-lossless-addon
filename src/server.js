import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseFile } from 'music-metadata';
import { AppleCatalogClient } from './catalog.js';
import { loadConfig } from './config.js';
import { formatBitChordStreamQuality } from './format.js';
import { findMatchingRenditions, searchLocalLibrary } from './matcher.js';
import { normalizeIsrc } from './normalize.js';
import { LibraryIndex } from './scanner.js';
import { renderStatusPage } from './ui.js';

const PACKAGE_VERSION = '1.0.0';

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, If-Range, X-BitChord-Token, X-BitChord-Proof');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag');
}

function sendJson(res, status, payload, cacheControl = 'no-store') {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function getBaseUrl(req, config) {
  const secretSuffix = config.addonSecret ? `/${config.addonSecret}` : '';
  if (config.publicUrl) return `${config.publicUrl}${secretSuffix}`;
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${config.port}`).split(',')[0].trim();
  const proto = protoHeader || 'http';
  return `${proto}://${hostHeader}${secretSuffix}`;
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { invalid: true };

  let start;
  let end;
  if (!rawStart) {
    // Suffix byte range: bytes=-500
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    end = rawEnd ? Number.parseInt(rawEnd, 10) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
      return { invalid: true };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end, length: end - start + 1 };
}

function toBitChordTrack(baseUrl, best, { catalogSong = null, audioModes = null } = {}) {
  const artURL = catalogSong?.artworkURL || (best.hasEmbeddedArt ? `${baseUrl}/artwork/${best.id}` : undefined);
  const modes = audioModes && audioModes.length ? audioModes : [best.audioMode];
  const primaryMode = modes.includes('DOLBY_ATMOS') ? 'DOLBY_ATMOS' : best.audioMode;

  const track = {
    id: catalogSong?.catalogId ? `cat-${catalogSong.catalogId}` : best.id,
    title: catalogSong?.title || best.title,
    artist: catalogSong?.artist || best.artist,
    album: catalogSong?.album || best.album,
    duration: catalogSong?.duration || best.duration,
    format: best.format,
    audioQuality: best.audioQuality,
    audioMode: primaryMode,
    audioModes: modes,
  };
  const isrc = catalogSong?.isrc || best.isrc;
  if (isrc) track.isrc = isrc;
  if (artURL) {
    track.artworkURL = artURL;
    track.albumArtworkURL = artURL;
  }
  if (best.sampleRate) track.sampleRate = best.sampleRate;
  if (best.bitDepth) track.bitDepth = best.bitDepth;
  return track;
}

function toBitChordStream(baseUrl, track) {
  return {
    url: `${baseUrl}/audio/${track.id}`,
    format: track.format,
    codec: track.codec,
    container: track.container,
    manifest: 'none',
    encrypted: false,
    audioMode: track.audioMode,
    audioQuality: track.audioQuality,
    quality: formatBitChordStreamQuality(track),
    tier: track.tier,
    streamQuality: track.label,
    sampleRate: track.sampleRate || 44100,
    bitDepth: track.bitDepth || undefined,
    bitrate: track.bitrate || undefined, // always bits per second
    channels: track.channels || undefined,
    description: `${track.label} (verified local file)`,
  };
}

export function createAddonServer(configOverrides = {}, { catalogClient = null, libraryIndex = null } = {}) {
  const config = loadConfig(configOverrides);
  const library = libraryIndex || new LibraryIndex(config);
  const catalog = catalogClient || new AppleCatalogClient(config);

  // Maps catalog track IDs returned in /search back to the matched local track renditions
  // so /stream/cat-<catalogId> resolves deterministically.
  const catalogRenditionCache = new Map();

  function rememberCatalogMatch(catalogId, renditions) {
    if (!catalogId || !renditions.length) return;
    if (catalogRenditionCache.size > 1000) {
      const oldest = catalogRenditionCache.keys().next().value;
      if (oldest !== undefined) catalogRenditionCache.delete(oldest);
    }
    catalogRenditionCache.set(String(catalogId), renditions.map((r) => (r.track ? r.track.id : r.id)));
  }

  function pickPreferredTrack(localIds, preference = 'atmos') {
    const tracks = localIds.map((id) => library.getById(id)).filter(Boolean);
    if (!tracks.length) return null;
    const pref = String(preference || 'atmos').toLowerCase();
    const score = (t) => {
      let s = 0;
      if (pref === 'lossless') s = t.tier === 'LOSSLESS' ? 300 : t.tier === 'HI_RES' ? 200 : 100;
      else if (pref === 'hires') s = t.tier === 'HI_RES' ? 300 : t.tier === 'LOSSLESS' ? 200 : 100;
      else s = t.tier === 'DOLBY_ATMOS' ? 300 : t.tier === 'HI_RES' ? 200 : 100;
      return s * 1e7 + (t.sampleRate || 0) + (t.bitDepth || 0) * 100;
    };
    tracks.sort((a, b) => score(b) - score(a));
    return tracks[0];
  }

  async function resolveStreamTarget(rawId, qualityPref) {
    // Direct local track ID
    const direct = library.getById(rawId);
    if (direct) return direct;

    // Catalog-matched ID (cat-<appleId>)
    if (rawId.startsWith('cat-')) {
      const catalogId = rawId.slice(4);
      const cachedIds = catalogRenditionCache.get(catalogId);
      if (cachedIds?.length) {
        const picked = pickPreferredTrack(cachedIds, qualityPref);
        if (picked) return picked;
      }
      // Cache miss (e.g. after server restart): look up song in Apple/iTunes catalog and rematch.
      try {
        const song = await catalog.lookupById(catalogId);
        if (song) {
          const matches = findMatchingRenditions(song, library, {
            preference: qualityPref,
            durationToleranceSec: config.durationToleranceSec,
            minMatchScore: config.minMatchScore,
          });
          if (matches.length) {
            rememberCatalogMatch(catalogId, matches);
            return matches[0].track;
          }
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    let routePath = decodeURIComponent(reqUrl.pathname);

    // Health check can also be probed at /healthz without secret for Docker/load balancers.
    if (routePath === '/healthz' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        catalogMode: catalog.mode,
        storefront: config.appleStorefront,
        ...library.stats(),
      });
    }

    // Secret prefix enforcement when ADDON_SECRET is configured.
    if (config.addonSecret) {
      const prefix = `/${config.addonSecret}`;
      const segments = routePath.split('/');
      const candidateSecret = segments[1] || '';
      if (!safeEqual(candidateSecret, config.addonSecret)) {
        return sendJson(res, 404, { error: 'not_found' });
      }
      routePath = routePath === prefix ? '/' : routePath.slice(prefix.length) || '/';
    }

    const baseUrl = getBaseUrl(req, config);
    const qualityPref = reqUrl.searchParams.get('quality') || 'atmos';

    try {
      // Status UI
      if ((routePath === '/' || routePath === '/setup') && req.method === 'GET') {
        const html = renderStatusPage({
          manifestUrl: `${baseUrl}/manifest.json`,
          stats: library.stats(),
          catalogMode: catalog.mode,
          storefront: config.appleStorefront,
          rejectedPreview: library.rejected,
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(html);
      }

      // Manifest
      if (routePath === '/manifest.json' && req.method === 'GET') {
        const stats = library.stats();
        return sendJson(
          res,
          200,
          {
            id: 'personal.apple-catalog-lossless',
            name: 'Apple Catalog Lossless',
            version: PACKAGE_VERSION,
            description:
              'Apple Music / iTunes catalog matched strictly to verified Lossless FLAC/ALAC, Hi-Res, and Dolby Atmos audio files.',
            author: 'personal',
            resources: ['search', 'stream', 'isrc'],
            types: ['track'],
            contentType: 'music',
            canServeLossless: true,
            canServeDolbyAtmos: stats.tiers.dolbyAtmos > 0,
            settings: [
              {
                key: 'quality',
                type: 'select',
                label: 'Preferred audio quality',
                default: 'atmos',
                options: [
                  { value: 'atmos', label: 'Dolby Atmos / Best Available' },
                  { value: 'hires', label: 'Hi-Res Lossless (24-bit / >48kHz)' },
                  { value: 'lossless', label: 'Lossless (16-bit / 44.1-48kHz)' },
                ],
              },
            ],
            allowDownloads: 1,
            checkValidLossless: 1,
            bitchordAuth: false,
          },
          'public, max-age=600'
        );
      }

      // Manual rescan
      if (routePath === '/rescan' && req.method === 'POST') {
        const stats = await library.scan();
        return sendJson(res, 200, stats);
      }

      // Healthz under secret prefix too
      if (routePath === '/healthz' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          catalogMode: catalog.mode,
          storefront: config.appleStorefront,
          ...library.stats(),
        });
      }

      // BitChord /search endpoint (only returns verified Lossless / Hi-Res / Dolby Atmos matches!)
      if (routePath === '/search' && req.method === 'GET') {
        const q = (reqUrl.searchParams.get('q') || reqUrl.searchParams.get('query') || '').trim();
        const limit = Math.min(25, Math.max(1, Number.parseInt(reqUrl.searchParams.get('limit') || '20', 10) || 20));
        if (!q) {
          return sendJson(res, 200, { tracks: [], albums: [], artists: [], playlists: [] });
        }

        const outTracks = [];
        const seenLocalIds = new Set();

        try {
          const catalogSongs = await catalog.searchSongs(q, { limit });
          for (const song of catalogSongs) {
            const matches = findMatchingRenditions(song, library, {
              preference: qualityPref,
              durationToleranceSec: config.durationToleranceSec,
              minMatchScore: config.minMatchScore,
            });
            if (!matches.length) continue;
            const best = matches[0].track;
            const audioModes = [...new Set(matches.map((m) => m.track.audioMode))];
            rememberCatalogMatch(song.catalogId, matches);
            seenLocalIds.add(best.id);
            outTracks.push(toBitChordTrack(baseUrl, best, { catalogSong: song, audioModes }));
            if (outTracks.length >= limit) break;
          }
        } catch (err) {
          console.warn(`[search] Catalog API unavailable (${err.message}); falling back to local lossless index.`);
        }

        // Supplement / fallback with direct local index matches so offline libraries still work.
        if (outTracks.length < limit) {
          const localMatches = searchLocalLibrary(q, library, { preference: qualityPref, limit });
          for (const m of localMatches) {
            if (seenLocalIds.has(m.best.id)) continue;
            seenLocalIds.add(m.best.id);
            outTracks.push(toBitChordTrack(baseUrl, m.best, { audioModes: m.audioModes }));
            if (outTracks.length >= limit) break;
          }
        }

        return sendJson(
          res,
          200,
          { tracks: outTracks, albums: [], artists: [], playlists: [] },
          'public, max-age=300'
        );
      }

      // Inspector endpoint: shows raw Apple / iTunes catalog hits with matched/missing status
      if (routePath === '/catalog/search' && req.method === 'GET') {
        const q = (reqUrl.searchParams.get('q') || '').trim();
        const limit = Math.min(25, Math.max(1, Number.parseInt(reqUrl.searchParams.get('limit') || '10', 10) || 10));
        if (!q) return sendJson(res, 200, { mode: catalog.mode, results: [] });
        const catalogSongs = await catalog.searchSongs(q, { limit });
        const results = catalogSongs.map((song) => {
          const matches = findMatchingRenditions(song, library, {
            preference: qualityPref,
            durationToleranceSec: config.durationToleranceSec,
            minMatchScore: config.minMatchScore,
          });
          if (!matches.length) {
            return { ...song, matched: false, match: null };
          }
          const best = matches[0].track;
          return {
            ...song,
            matched: true,
            match: {
              id: `cat-${song.catalogId}`,
              localId: best.id,
              score: matches[0].score,
              matchType: matches[0].matchType,
              tier: best.tier,
              tierLabel: best.label,
              availableTiers: [...new Set(matches.map((m) => m.track.tier))],
            },
          };
        });
        return sendJson(res, 200, { mode: catalog.mode, results });
      }

      // ISRC resolution endpoint (/resolve-isrc?isrc=... or /isrc/:code)
      if ((routePath === '/resolve-isrc' || routePath.startsWith('/isrc/')) && req.method === 'GET') {
        const rawCode = routePath.startsWith('/isrc/')
          ? routePath.slice('/isrc/'.length).replace(/\.json$/i, '')
          : reqUrl.searchParams.get('isrc') || reqUrl.searchParams.get('code') || '';
        const isrc = normalizeIsrc(rawCode);
        if (!isrc) {
          return sendJson(res, 400, { error: 'valid ISRC required', trackId: null });
        }

        let matches = library.getByIsrc(isrc).map((track) => ({ track, matchType: 'isrc', score: 1 }));
        if (!matches.length && catalog.developerToken) {
          try {
            const catSongs = await catalog.lookupByIsrc(isrc);
            for (const song of catSongs) {
              const found = findMatchingRenditions(song, library, {
                preference: qualityPref,
                durationToleranceSec: config.durationToleranceSec,
                minMatchScore: config.minMatchScore,
              });
              if (found.length) {
                matches = found;
                break;
              }
            }
          } catch {
            // Fall through to 404
          }
        }

        if (!matches.length) {
          return sendJson(res, 404, { error: 'not_found', trackId: null });
        }

        const best = pickPreferredTrack(
          matches.map((m) => m.track.id),
          qualityPref
        );
        return sendJson(
          res,
          200,
          {
            trackId: best.id,
            id: best.id,
            isrc,
            audioQuality: best.audioQuality,
            audioMode: best.audioMode,
            format: best.format,
            tier: best.tier,
            matchedBy: matches[0].matchType,
          },
          'public, max-age=300'
        );
      }

      // Stream metadata endpoint
      if (routePath.startsWith('/stream/') && req.method === 'GET') {
        const rawId = routePath.slice('/stream/'.length).replace(/\.json$/i, '');
        const track = await resolveStreamTarget(rawId, qualityPref);
        if (!track) {
          return sendJson(res, 404, {
            error: 'No verified Lossless, Hi-Res, or Dolby Atmos local copy available for this track.',
          });
        }
        return sendJson(res, 200, toBitChordStream(baseUrl, track), 'public, max-age=300');
      }

      // Original file audio streaming with full Range / If-Range / HEAD support
      if ((routePath.startsWith('/audio/') || routePath.startsWith('/file/')) && (req.method === 'GET' || req.method === 'HEAD')) {
        const id = routePath.replace(/^\/(audio|file)\//, '');
        const track = library.getById(id);
        const filePath = library.resolveTrackPath(id);
        if (!track || !filePath) {
          return sendJson(res, 404, { error: 'not_found' });
        }

        const stat = fs.statSync(filePath);
        const totalSize = stat.size;
        const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
        const lastModified = stat.mtime.toUTCString();

        res.setHeader('Content-Type', track.mimeType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('ETag', etag);
        res.setHeader('Last-Modified', lastModified);
        res.setHeader('Cache-Control', 'private, max-age=3600');

        let rangeHeader = req.headers.range;
        const ifRange = req.headers['if-range'];
        if (rangeHeader && ifRange && ifRange !== etag && ifRange !== lastModified) {
          rangeHeader = undefined;
        }

        if (rangeHeader) {
          const parsed = parseByteRange(rangeHeader, totalSize);
          if (parsed?.invalid) {
            res.statusCode = 416;
            res.setHeader('Content-Range', `bytes */${totalSize}`);
            return res.end();
          }
          res.statusCode = 206;
          res.setHeader('Content-Range', `bytes ${parsed.start}-${parsed.end}/${totalSize}`);
          res.setHeader('Content-Length', parsed.length);
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(filePath, { start: parsed.start, end: parsed.end }).pipe(res);
        }

        res.statusCode = 200;
        res.setHeader('Content-Length', totalSize);
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(filePath).pipe(res);
      }

      // Embedded artwork endpoint
      if ((routePath.startsWith('/artwork/') || routePath.startsWith('/art/')) && req.method === 'GET') {
        const id = routePath.replace(/^\/(artwork|art)\//, '');
        const filePath = library.resolveTrackPath(id);
        if (!filePath) return sendJson(res, 404, { error: 'not_found' });
        const meta = await parseFile(filePath, { duration: false });
        const pic = meta?.common?.picture?.[0];
        if (!pic || !pic.data?.length) return sendJson(res, 404, { error: 'no_artwork' });
        res.statusCode = 200;
        res.setHeader('Content-Type', pic.format || 'image/jpeg');
        res.setHeader('Content-Length', pic.data.length);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.end(pic.data);
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      console.error('[server] Request error:', err);
      return sendJson(res, 500, { error: 'internal_error', message: err.message });
    }
  });

  return { server, config, library, catalog };
}

async function main() {
  const { server, config, library, catalog } = createAddonServer();
  console.log(`Scanning library directory: ${config.libraryDir}`);
  const stats = await library.scan();
  console.log(
    `Scan complete in ${stats.scanDurationMs}ms — ` +
      `Dolby Atmos: ${stats.tiers.dolbyAtmos}, Hi-Res: ${stats.tiers.hiResLossless}, ` +
      `Lossless: ${stats.tiers.lossless}, Rejected lossy: ${stats.rejectedLossyCount}`
  );
  console.log(`Catalog backend: ${catalog.mode} (storefront: ${config.appleStorefront})`);
  if (!config.addonSecret) {
    console.warn('Warning: ADDON_SECRET is empty. Set one (npm run secret) before exposing via HTTPS/Cloudflare Tunnel.');
  }

  let rescanTimer = null;
  if (config.rescanIntervalMin > 0) {
    rescanTimer = setInterval(() => {
      library.scan().catch((err) => console.error('Scheduled rescan failed:', err));
    }, config.rescanIntervalMin * 60 * 1000);
    rescanTimer.unref();
  }

  server.listen(config.port, config.host, () => {
    const suffix = config.addonSecret ? `/${config.addonSecret}` : '';
    const base = config.publicUrl ? `${config.publicUrl}${suffix}` : `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}${suffix}`;
    console.log(`Listening on http://${config.host}:${config.port}`);
    console.log(`Status UI:        ${base}/`);
    console.log(`BitChord Manifest: ${base}/manifest.json`);
  });

  const shutdown = () => {
    if (rescanTimer) clearInterval(rescanTimer);
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
