import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseFile } from 'music-metadata';
import { CANDIDATE_EXTENSIONS, MIME_BY_EXT, classifyAudio } from './format.js';
import { extractIsrc, normalizeText } from './normalize.js';

const execFileAsync = promisify(execFile);

let cachedFfprobeAvailable = null;

async function hasFfprobe(mode = 'auto') {
  if (mode === 'never' || mode === 'false' || mode === '0') return false;
  if (cachedFfprobeAvailable !== null) return cachedFfprobeAvailable;
  try {
    await execFileAsync('ffprobe', ['-version'], { timeout: 3000 });
    cachedFfprobeAvailable = true;
  } catch {
    cachedFfprobeAvailable = false;
  }
  return cachedFfprobeAvailable;
}

async function probeWithFfprobe(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        '-select_streams', 'a:0',
        filePath,
      ],
      { timeout: 8000, maxBuffer: 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout);
    const stream = parsed?.streams?.[0] || null;
    const format = parsed?.format || null;
    return { stream, format };
  } catch {
    return null;
  }
}

/**
 * Generates a deterministic opaque ID from a relative path inside LIBRARY_DIR.
 */
export function makeTrackId(relPath) {
  return crypto.createHash('sha256').update(relPath.replace(/\\/g, '/')).digest('base64url').slice(0, 18);
}

/**
 * Parses a fallback "Artist - Title" from filename when embedded tags are missing.
 */
function fallbackMetadataFromPath(relPath) {
  const base = path.basename(relPath, path.extname(relPath));
  const clean = base.replace(/^\d{1,3}[\s._-]+/, '').trim();
  const parts = clean.split(/\s+-\s+/);
  if (parts.length >= 2) {
    return {
      artist: parts[0].trim(),
      title: parts.slice(1).join(' - ').trim(),
      album: path.basename(path.dirname(relPath)) === '.' ? '' : path.basename(path.dirname(relPath)),
    };
  }
  return {
    artist: '',
    title: clean || base,
    album: path.basename(path.dirname(relPath)) === '.' ? '' : path.basename(path.dirname(relPath)),
  };
}

function walkFiles(rootDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;
  const stack = [rootDir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (CANDIDATE_EXTENSIONS.has(ext)) {
          results.push(full);
        }
      }
    }
  }
  results.sort();
  return results;
}

/**
 * Parses and verifies one audio file strictly for Lossless / Hi-Res / Dolby Atmos.
 */
async function inspectFile(absPath, rootDir, useFfprobe) {
  const relPath = path.relative(rootDir, absPath).replace(/\\/g, '/');
  const ext = path.extname(absPath).toLowerCase();
  const stat = fs.statSync(absPath);

  // Quick reject for explicitly lossy stereo extensions.
  if (['.mp3', '.ogg', '.opus', '.wma', '.aac'].includes(ext)) {
    return {
      accepted: false,
      relPath,
      reason: `lossy extension (${ext})`,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  let meta = null;
  try {
    meta = await parseFile(absPath, { duration: true, skipCovers: true });
  } catch {
    meta = null;
  }

  const fmt = meta?.format || {};
  const common = meta?.common || {};

  // Use ffprobe optionally on ambiguous containers (.m4a, .mp4, .mkv, .mka, .ec3, .eac3) or failed parses.
  let probeData = null;
  const needsFfprobe =
    useFfprobe &&
    (!meta || ['.m4a', '.mp4', '.mkv', '.mka', '.ec3', '.eac3'].includes(ext) || !fmt.codec);
  if (needsFfprobe) {
    probeData = await probeWithFfprobe(absPath);
  }

  const classification = classifyAudio({
    filePath: absPath,
    codec: fmt.codec || '',
    codecProfile: fmt.codecProfile || '',
    container: fmt.container || '',
    sampleRate: fmt.sampleRate || 0,
    bitDepth: fmt.bitsPerSample || 0,
    channels: fmt.numberOfChannels || 0,
    losslessFlag: fmt.lossless,
    ffprobeStream: probeData?.stream || null,
  });

  if (!classification.allowed) {
    return {
      accepted: false,
      relPath,
      reason: classification.reason,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  const fb = fallbackMetadataFromPath(relPath);
  const title = (common.title || probeData?.format?.tags?.title || fb.title || '').trim();
  const artist = (common.artist || (Array.isArray(common.artists) ? common.artists.join(', ') : '') || probeData?.format?.tags?.artist || fb.artist || '').trim();
  const albumArtist = (common.albumartist || probeData?.format?.tags?.album_artist || '').trim();
  const album = (common.album || probeData?.format?.tags?.album || fb.album || '').trim();
  const durationSec = Number(fmt.duration || probeData?.format?.duration || 0);
  const rawBitrateBps = Number(fmt.bitrate || probeData?.stream?.bit_rate || probeData?.format?.bit_rate || 0);
  const computedBitrateBps =
    rawBitrateBps > 0
      ? Math.round(rawBitrateBps)
      : durationSec > 0
        ? Math.round((stat.size * 8) / durationSec)
        : 0;

  const isrc =
    extractIsrc(common) ||
    extractIsrc({ isrc: probeData?.format?.tags?.ISRC || probeData?.format?.tags?.isrc });

  const id = makeTrackId(relPath);
  const hasEmbeddedArt =
    Array.isArray(meta?.common?.picture)
      ? meta.common.picture.length > 0
      : ['.flac', '.m4a', '.mp4', '.alac', '.wv'].includes(ext);

  return {
    accepted: true,
    track: {
      id,
      relPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      mimeType: MIME_BY_EXT[ext] || 'application/octet-stream',
      title,
      artist,
      albumArtist,
      album,
      year: common.year || null,
      duration: Number(durationSec.toFixed(3)),
      isrc,
      hasEmbeddedArt,
      bitrate: computedBitrateBps, // always bits per second (BitChord rule)
      normTitle: normalizeText(title),
      normArtist: normalizeText(artist || albumArtist),
      normAlbum: normalizeText(album),
      ...classification,
    },
  };
}

/**
 * In-memory library index for strictly verified Lossless / Hi-Res / Dolby Atmos tracks.
 */
export class LibraryIndex {
  constructor(config) {
    this.libraryDir = config.libraryDir;
    this.useFfprobeMode = config.useFfprobe;
    this.tracks = [];
    this.byId = new Map();
    this.byIsrc = new Map();
    this.rejected = [];
    this.fileCache = new Map(); // relPath -> { size, mtimeMs, result }
    this.lastScanAt = null;
    this.scanDurationMs = 0;
    this.ffprobeAvailable = false;
    this.scanning = null;
  }

  async scan() {
    if (this.scanning) return this.scanning;
    this.scanning = this._performScan().finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  async _performScan() {
    const started = Date.now();
    this.ffprobeAvailable = await hasFfprobe(this.useFfprobeMode);
    if (!fs.existsSync(this.libraryDir)) {
      this.tracks = [];
      this.byId = new Map();
      this.byIsrc = new Map();
      this.rejected = [];
      this.lastScanAt = new Date().toISOString();
      this.scanDurationMs = Date.now() - started;
      return this.stats();
    }

    const rootReal = fs.realpathSync(this.libraryDir);
    const files = walkFiles(rootReal);
    const nextCache = new Map();
    const acceptedTracks = [];
    const rejectedFiles = [];

    for (const absPath of files) {
      const relPath = path.relative(rootReal, absPath).replace(/\\/g, '/');
      let stat;
      try {
        stat = fs.statSync(absPath);
      } catch {
        continue;
      }

      const cached = this.fileCache.get(relPath);
      let result;
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        result = cached.result;
      } else {
        result = await inspectFile(absPath, rootReal, this.ffprobeAvailable);
      }
      nextCache.set(relPath, { size: stat.size, mtimeMs: stat.mtimeMs, result });
      if (result.accepted) {
        acceptedTracks.push(result.track);
      } else {
        rejectedFiles.push({ relPath: result.relPath, reason: result.reason });
      }
    }

    const nextById = new Map();
    const nextByIsrc = new Map();
    for (const track of acceptedTracks) {
      nextById.set(track.id, track);
      if (track.isrc) {
        if (!nextByIsrc.has(track.isrc)) nextByIsrc.set(track.isrc, []);
        nextByIsrc.get(track.isrc).push(track);
      }
    }

    this.fileCache = nextCache;
    this.tracks = acceptedTracks;
    this.byId = nextById;
    this.byIsrc = nextByIsrc;
    this.rejected = rejectedFiles;
    this.lastScanAt = new Date().toISOString();
    this.scanDurationMs = Date.now() - started;
    return this.stats();
  }

  getById(id) {
    return this.byId.get(id) || null;
  }

  getByIsrc(isrc) {
    return this.byIsrc.get(String(isrc || '').toUpperCase()) || [];
  }

  /**
   * Resolves a track ID safely to an absolute file path strictly inside LIBRARY_DIR.
   * Prevents path traversal and symlink escapes.
   */
  resolveTrackPath(id) {
    const track = this.byId.get(id);
    if (!track) return null;
    if (!fs.existsSync(this.libraryDir)) return null;
    const rootReal = fs.realpathSync(this.libraryDir);
    const candidate = path.resolve(rootReal, track.relPath);
    if (!fs.existsSync(candidate)) return null;
    const real = fs.realpathSync(candidate);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      return null;
    }
    return real;
  }

  stats() {
    let atmos = 0;
    let hiRes = 0;
    let lossless = 0;
    for (const t of this.tracks) {
      if (t.tier === 'DOLBY_ATMOS') atmos++;
      else if (t.tier === 'HI_RES') hiRes++;
      else if (t.tier === 'LOSSLESS') lossless++;
    }
    return {
      libraryDir: this.libraryDir,
      libraryExists: fs.existsSync(this.libraryDir),
      ffprobeAvailable: this.ffprobeAvailable,
      totalPlayable: this.tracks.length,
      tiers: {
        dolbyAtmos: atmos,
        hiResLossless: hiRes,
        lossless,
      },
      rejectedLossyCount: this.rejected.length,
      lastScanAt: this.lastScanAt,
      scanDurationMs: this.scanDurationMs,
    };
  }
}
