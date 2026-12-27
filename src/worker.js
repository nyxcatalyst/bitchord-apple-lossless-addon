import { AppleCatalogClient } from './catalog.js';
import { classifyAudio, formatBitChordStreamQuality } from './format.js';
import { findMatchingRenditions, searchLocalLibrary } from './matcher.js';
import { normalizeIsrc, normalizeText } from './normalize.js';
import { renderStatusPage } from './ui.js';

const PACKAGE_VERSION = '1.0.0';
const INDEX_OBJECT_KEY = 'library-index.json';
const INDEX_CACHE_TTL_MS = 60 * 1000;

let cachedIndex = null;
let cachedIndexAt = 0;

function safeEqual(a, b) {
  const sa = String(a);
  const sb = String(b);
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range, If-Range, X-BitChord-Token, X-BitChord-Proof',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag',
  };
}

function jsonResponse(payload, status = 200, cacheControl = 'no-store') {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders(),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
    },
  });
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

/**
 * Wraps the R2-backed library index with the same interface as Node's LibraryIndex.
 */
function buildLibraryView(rawIndex) {
  const rawTracks = Array.isArray(rawIndex?.tracks) ? rawIndex.tracks : [];
  const rejected = Array.isArray(rawIndex?.rejected) ? [...rawIndex.rejected] : [];
  const tracks = [];
  const byId = new Map();
  const byIsrc = new Map();

  for (const t of rawTracks) {
    // Re-validate format strictly on the Worker side so lossy tracks can never slip through.
    const checked = classifyAudio({
      filePath: t.r2Key || t.relPath || `${t.id}.${t.container || t.format || ''}`,
      codec: t.codec || t.format || '',
      codecProfile: t.isAtmos ? 'Dolby Atmos' : '',
      container: t.container || '',
      sampleRate: t.sampleRate || 0,
      bitDepth: t.bitDepth || 0,
      channels: t.channels || 0,
      losslessFlag: t.isLossless,
    });
    if (!checked.allowed) {
      rejected.push({ relPath: t.r2Key || t.relPath || t.id, reason: checked.reason });
      continue;
    }

    const normalized = {
      ...t,
      ...checked,
      normTitle: t.normTitle || normalizeText(t.title),
      normArtist: t.normArtist || normalizeText(t.artist || t.albumArtist),
      normAlbum: t.normAlbum || normalizeText(t.album),
    };
    tracks.push(normalized);
    byId.set(normalized.id, normalized);
    const isrc = normalizeIsrc(normalized.isrc);
    if (isrc) {
      normalized.isrc = isrc;
      if (!byIsrc.has(isrc)) byIsrc.set(isrc, []);
      byIsrc.get(isrc).push(normalized);
    }
  }

  let atmos = 0;
  let hiRes = 0;
  let lossless = 0;
  for (const t of tracks) {
    if (t.tier === 'DOLBY_ATMOS') atmos++;
    else if (t.tier === 'HI_RES') hiRes++;
    else if (t.tier === 'LOSSLESS') lossless++;
  }

  return {
    tracks,
    byId,
    byIsrc,
    rejected,
    getById: (id) => byId.get(id) || null,
    getByIsrc: (isrc) => byIsrc.get(normalizeIsrc(isrc)) || [],
    stats: () => ({
      libraryDir: 'Cloudflare R2 (MUSIC_BUCKET)',
      libraryExists: true,
      ffprobeAvailable: false,
      totalPlayable: tracks.length,
      tiers: {
        dolbyAtmos: atmos,
        hiResLossless: hiRes,
        lossless,
      },
      rejectedLossyCount: rejected.length,
      lastScanAt: rawIndex?.generatedAt || null,
      scanDurationMs: 0,
    }),
  };
}

async function loadLibraryFromR2(env, { forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedIndex && now - cachedIndexAt < INDEX_CACHE_TTL_MS) {
    return cachedIndex;
  }

  if (!env.MUSIC_BUCKET) {
    const empty = buildLibraryView({ tracks: [], rejected: [], generatedAt: null });
    cachedIndex = empty;
    cachedIndexAt = now;
    return empty;
  }

  const obj = await env.MUSIC_BUCKET.get(INDEX_OBJECT_KEY);
  if (!obj) {
    const empty = buildLibraryView({ tracks: [], rejected: [], generatedAt: null });
    cachedIndex = empty;
    cachedIndexAt = now;
    return empty;
  }

  const parsed = await obj.json();
  const view = buildLibraryView(parsed);
  cachedIndex = view;
  cachedIndexAt = now;
  return view;
}

function getBaseUrl(request, reqUrl, env) {
  const secret = String(env.ADDON_SECRET || '').trim().replace(/^\/+|\/+$/g, '');
  const suffix = secret ? `/${secret}` : '';
  const publicUrl = String(env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (publicUrl) return `${publicUrl}${suffix}`;
  return `${reqUrl.origin}${suffix}`;
}

function toBitChordTrack(baseUrl, best, { catalogSong = null, audioModes = null } = {}) {
  const artURL = catalogSong?.artworkURL || (best.artworkKey ? `${baseUrl}/artwork/${best.id}` : undefined);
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
    description: `${track.label} (Cloudflare R2 permanent library)`,
  };
}

function pickPreferredTrack(tracks, preference = 'atmos') {
  if (!tracks.length) return null;
  const pref = String(preference || 'atmos').toLowerCase();
  const score = (t) => {
    let s = 0;
    if (pref === 'lossless') s = t.tier === 'LOSSLESS' ? 300 : t.tier === 'HI_RES' ? 200 : 100;
    else if (pref === 'hires') s = t.tier === 'HI_RES' ? 300 : t.tier === 'LOSSLESS' ? 200 : 100;
    else s = t.tier === 'DOLBY_ATMOS' ? 300 : t.tier === 'HI_RES' ? 200 : 100;
    return s * 1e7 + (t.sampleRate || 0) + (t.bitDepth || 0) * 100;
  };
  return [...tracks].sort((a, b) => score(b) - score(a))[0];
}

export function resetWorkerCache() {
  cachedIndex = null;
  cachedIndexAt = 0;
}

export default {
  async fetch(request, env = {}) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const reqUrl = new URL(request.url);
    let routePath = decodeURIComponent(reqUrl.pathname);

    const storefront = String(env.APPLE_STOREFRONT || 'us').trim().toLowerCase() || 'us';
    const durationToleranceSec = Number.parseFloat(env.DURATION_TOLERANCE_SEC ?? '3') || 3;
    const minMatchScore = Number.parseFloat(env.MIN_MATCH_SCORE ?? '0.68') || 0.68;
    const catalog = new AppleCatalogClient(
      {
        appleDeveloperToken: String(env.APPLE_DEVELOPER_TOKEN || '').trim(),
        appleStorefront: storefront,
      },
      env.__FETCH__ || globalThis.fetch
    );

    try {
      // Public readiness endpoint (does not expose library contents or secrets).
      if (routePath === '/healthz' && request.method === 'GET') {
        const library = await loadLibraryFromR2(env);
        return jsonResponse({
          ok: true,
          runtime: 'cloudflare-worker',
          r2Bound: Boolean(env.MUSIC_BUCKET),
          catalogMode: catalog.mode,
          storefront,
          ...library.stats(),
        });
      }

      // Secret URL prefix enforcement when ADDON_SECRET is set.
      const secret = String(env.ADDON_SECRET || '').trim().replace(/^\/+|\/+$/g, '');
      if (secret) {
        const prefix = `/${secret}`;
        const candidate = routePath.split('/')[1] || '';
        if (!safeEqual(candidate, secret)) {
          return jsonResponse({ error: 'not_found' }, 404);
        }
        routePath = routePath === prefix ? '/' : routePath.slice(prefix.length) || '/';
      }

      const baseUrl = getBaseUrl(request, reqUrl, env);
      const qualityPref = reqUrl.searchParams.get('quality') || 'atmos';
      const library = await loadLibraryFromR2(env);

      // Status dashboard UI
      if ((routePath === '/' || routePath === '/setup') && request.method === 'GET') {
        const html = renderStatusPage({
          manifestUrl: `${baseUrl}/manifest.json`,
          stats: library.stats(),
          catalogMode: catalog.mode,
          storefront,
          rejectedPreview: library.rejected,
        });
        return new Response(html, {
          status: 200,
          headers: {
            ...corsHeaders(),
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }

      // Manifest
      if (routePath === '/manifest.json' && request.method === 'GET') {
        const stats = library.stats();
        return jsonResponse(
          {
            id: 'personal.apple-catalog-lossless-r2',
            name: 'Apple Catalog Lossless',
            version: PACKAGE_VERSION,
            description:
              'Apple Music / iTunes catalog matched strictly to permanent Cloudflare R2 Lossless FLAC/ALAC, Hi-Res, and Dolby Atmos files.',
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
          200,
          'public, max-age=600'
        );
      }

      // Force reload library-index.json from R2
      if (routePath === '/rescan' && request.method === 'POST') {
        const refreshed = await loadLibraryFromR2(env, { forceRefresh: true });
        return jsonResponse(refreshed.stats());
      }

      // Healthz under secret prefix
      if (routePath === '/healthz' && request.method === 'GET') {
        return jsonResponse({
          ok: true,
          runtime: 'cloudflare-worker',
          r2Bound: Boolean(env.MUSIC_BUCKET),
          catalogMode: catalog.mode,
          storefront,
          ...library.stats(),
        });
      }

      // Search endpoint
      if (routePath === '/search' && request.method === 'GET') {
        const q = (reqUrl.searchParams.get('q') || reqUrl.searchParams.get('query') || '').trim();
        const limit = Math.min(25, Math.max(1, Number.parseInt(reqUrl.searchParams.get('limit') || '20', 10) || 20));
        if (!q) {
          return jsonResponse({ tracks: [], albums: [], artists: [], playlists: [] });
        }

        const outTracks = [];
        const seenLocalIds = new Set();

        try {
          const catalogSongs = await catalog.searchSongs(q, { limit });
          for (const song of catalogSongs) {
            const matches = findMatchingRenditions(song, library, {
              preference: qualityPref,
              durationToleranceSec,
              minMatchScore,
            });
            if (!matches.length) continue;
            const best = matches[0].track;
            const audioModes = [...new Set(matches.map((m) => m.track.audioMode))];
            seenLocalIds.add(best.id);
            outTracks.push(toBitChordTrack(baseUrl, best, { catalogSong: song, audioModes }));
            if (outTracks.length >= limit) break;
          }
        } catch (err) {
          console.warn(JSON.stringify({ level: 'warn', route: '/search', message: err.message }));
        }

        if (outTracks.length < limit) {
          const localMatches = searchLocalLibrary(q, library, { preference: qualityPref, limit });
          for (const m of localMatches) {
            if (seenLocalIds.has(m.best.id)) continue;
            seenLocalIds.add(m.best.id);
            outTracks.push(toBitChordTrack(baseUrl, m.best, { audioModes: m.audioModes }));
            if (outTracks.length >= limit) break;
          }
        }

        return jsonResponse({ tracks: outTracks, albums: [], artists: [], playlists: [] }, 200, 'public, max-age=300');
      }

      // Catalog match inspector
      if (routePath === '/catalog/search' && request.method === 'GET') {
        const q = (reqUrl.searchParams.get('q') || '').trim();
        const limit = Math.min(25, Math.max(1, Number.parseInt(reqUrl.searchParams.get('limit') || '10', 10) || 10));
        if (!q) return jsonResponse({ mode: catalog.mode, results: [] });
        const catalogSongs = await catalog.searchSongs(q, { limit });
        const results = catalogSongs.map((song) => {
          const matches = findMatchingRenditions(song, library, {
            preference: qualityPref,
            durationToleranceSec,
            minMatchScore,
          });
          if (!matches.length) return { ...song, matched: false, match: null };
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
        return jsonResponse({ mode: catalog.mode, results });
      }

      // ISRC lookup
      if ((routePath === '/resolve-isrc' || routePath.startsWith('/isrc/')) && request.method === 'GET') {
        const rawCode = routePath.startsWith('/isrc/')
          ? routePath.slice('/isrc/'.length).replace(/\.json$/i, '')
          : reqUrl.searchParams.get('isrc') || reqUrl.searchParams.get('code') || '';
        const isrc = normalizeIsrc(rawCode);
        if (!isrc) return jsonResponse({ error: 'valid ISRC required', trackId: null }, 400);

        let matchedTracks = library.getByIsrc(isrc);
        let matchedBy = 'isrc';
        if (!matchedTracks.length && catalog.developerToken) {
          try {
            const songs = await catalog.lookupByIsrc(isrc);
            for (const song of songs) {
              const found = findMatchingRenditions(song, library, {
                preference: qualityPref,
                durationToleranceSec,
                minMatchScore,
              });
              if (found.length) {
                matchedTracks = found.map((f) => f.track);
                matchedBy = found[0].matchType;
                break;
              }
            }
          } catch {
            // fall through to 404
          }
        }
        if (!matchedTracks.length) return jsonResponse({ error: 'not_found', trackId: null }, 404);
        const best = pickPreferredTrack(matchedTracks, qualityPref);
        return jsonResponse(
          {
            trackId: best.id,
            id: best.id,
            isrc,
            audioQuality: best.audioQuality,
            audioMode: best.audioMode,
            format: best.format,
            tier: best.tier,
            matchedBy,
          },
          200,
          'public, max-age=300'
        );
      }

      // Stream descriptor endpoint
      if (routePath.startsWith('/stream/') && request.method === 'GET') {
        const rawId = routePath.slice('/stream/'.length).replace(/\.json$/i, '');
        let track = library.getById(rawId);

        if (!track && rawId.startsWith('cat-')) {
          const catalogId = rawId.slice(4);
          const song = await catalog.lookupById(catalogId);
          if (song) {
            const matches = findMatchingRenditions(song, library, {
              preference: qualityPref,
              durationToleranceSec,
              minMatchScore,
            });
            if (matches.length) track = matches[0].track;
          }
        }

        if (!track) {
          return jsonResponse(
            { error: 'No verified Lossless, Hi-Res, or Dolby Atmos file available in R2 for this track.' },
            404
          );
        }
        return jsonResponse(toBitChordStream(baseUrl, track), 200, 'public, max-age=300');
      }

      // Permanent R2 audio streaming with HTTP Range / If-Range / 206 / 416 / HEAD support
      if ((routePath.startsWith('/audio/') || routePath.startsWith('/file/')) && (request.method === 'GET' || request.method === 'HEAD')) {
        const id = routePath.replace(/^\/(audio|file)\//, '');
        const track = library.getById(id);
        if (!track || !track.r2Key || !env.MUSIC_BUCKET) {
          return jsonResponse({ error: 'not_found' }, 404);
        }

        const head = await env.MUSIC_BUCKET.head(track.r2Key);
        if (!head) {
          return jsonResponse({ error: 'not_found' }, 404);
        }

        const totalSize = head.size;
        const etag = head.httpEtag || `"${head.etag}"`;
        const lastModified = head.uploaded ? new Date(head.uploaded).toUTCString() : undefined;

        const baseHeaders = {
          ...corsHeaders(),
          'Content-Type': track.mimeType || head.httpMetadata?.contentType || 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          ETag: etag,
          'Cache-Control': 'private, max-age=86400',
          ...(lastModified ? { 'Last-Modified': lastModified } : {}),
        };

        let rangeHeader = request.headers.get('Range');
        const ifRange = request.headers.get('If-Range');
        if (rangeHeader && ifRange && ifRange !== etag && ifRange !== lastModified) {
          rangeHeader = null;
        }

        if (rangeHeader) {
          const parsed = parseByteRange(rangeHeader, totalSize);
          if (parsed?.invalid) {
            return new Response(null, {
              status: 416,
              headers: { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` },
            });
          }
          const rangeHeaders = {
            ...baseHeaders,
            'Content-Range': `bytes ${parsed.start}-${parsed.end}/${totalSize}`,
            'Content-Length': String(parsed.length),
          };
          if (request.method === 'HEAD') {
            return new Response(null, { status: 206, headers: rangeHeaders });
          }
          const obj = await env.MUSIC_BUCKET.get(track.r2Key, {
            range: { offset: parsed.start, length: parsed.length },
          });
          if (!obj) return jsonResponse({ error: 'not_found' }, 404);
          return new Response(obj.body, { status: 206, headers: rangeHeaders });
        }

        const fullHeaders = {
          ...baseHeaders,
          'Content-Length': String(totalSize),
        };
        if (request.method === 'HEAD') {
          return new Response(null, { status: 200, headers: fullHeaders });
        }
        const obj = await env.MUSIC_BUCKET.get(track.r2Key);
        if (!obj) return jsonResponse({ error: 'not_found' }, 404);
        return new Response(obj.body, { status: 200, headers: fullHeaders });
      }

      // Sidecar artwork endpoint from R2
      if ((routePath.startsWith('/artwork/') || routePath.startsWith('/art/')) && request.method === 'GET') {
        const id = routePath.replace(/^\/(artwork|art)\//, '');
        const track = library.getById(id);
        if (!track?.artworkKey || !env.MUSIC_BUCKET) {
          return jsonResponse({ error: 'no_artwork' }, 404);
        }
        const obj = await env.MUSIC_BUCKET.get(track.artworkKey);
        if (!obj) return jsonResponse({ error: 'no_artwork' }, 404);
        return new Response(obj.body, {
          status: 200,
          headers: {
            ...corsHeaders(),
            'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg',
            'Cache-Control': 'public, max-age=86400',
          },
        });
      }

      return jsonResponse({ error: 'not_found' }, 404);
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', method: request.method, path: routePath, message: err.message }));
      return jsonResponse({ error: 'internal_error', message: err.message }, 500);
    }
  },
};
