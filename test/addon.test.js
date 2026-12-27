import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AppleCatalogClient } from '../src/catalog.js';
import { classifyAudio, tierRankForPreference } from '../src/format.js';
import { findMatchingRenditions, scoreMatch } from '../src/matcher.js';
import { LibraryIndex } from '../src/scanner.js';
import { createAddonServer } from '../src/server.js';

/**
 * Creates a valid uncompressed PCM WAV file with exact sample rate, bit depth, and duration.
 */
function writeSyntheticWav(filePath, { sampleRate = 44100, bitDepth = 16, channels = 2, durationSec = 1 } = {}) {
  const numSamples = Math.floor(sampleRate * durationSec);
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = numSamples * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitDepth, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  fs.writeFileSync(filePath, buf);
}

describe('strict audio classification', () => {
  it('accepts CD-quality lossless FLAC', () => {
    const res = classifyAudio({
      filePath: '/music/track.flac',
      codec: 'FLAC',
      sampleRate: 44100,
      bitDepth: 16,
      channels: 2,
      losslessFlag: true,
    });
    assert.equal(res.allowed, true);
    assert.equal(res.tier, 'LOSSLESS');
    assert.equal(res.audioQuality, 'LOSSLESS');
    assert.equal(res.audioMode, 'STEREO');
  });

  it('accepts 24-bit/96kHz FLAC as HI_RES', () => {
    const res = classifyAudio({
      filePath: '/music/track.flac',
      codec: 'FLAC',
      sampleRate: 96000,
      bitDepth: 24,
      channels: 2,
      losslessFlag: true,
    });
    assert.equal(res.allowed, true);
    assert.equal(res.tier, 'HI_RES');
    assert.equal(res.isHiRes, true);
    assert.equal(res.audioQuality, 'HI_RES_LOSSLESS');
  });

  it('accepts 24-bit/48kHz ALAC as HI_RES', () => {
    const res = classifyAudio({
      filePath: '/music/song.m4a',
      codec: 'ALAC',
      sampleRate: 48000,
      bitDepth: 24,
      channels: 2,
      losslessFlag: true,
    });
    assert.equal(res.allowed, true);
    assert.equal(res.tier, 'HI_RES');
    assert.equal(res.codec, 'alac');
    assert.equal(res.container, 'mp4');
  });

  it('accepts Dolby Atmos E-AC-3 JOC streams', () => {
    const res = classifyAudio({
      filePath: '/music/song.m4a',
      codec: 'E-AC-3',
      codecProfile: 'Dolby Digital Plus + Dolby Atmos',
      sampleRate: 48000,
      channels: 6,
      losslessFlag: false,
    });
    assert.equal(res.allowed, true);
    assert.equal(res.tier, 'DOLBY_ATMOS');
    assert.equal(res.isAtmos, true);
    assert.equal(res.codec, 'eac3-joc');
    assert.equal(res.audioMode, 'DOLBY_ATMOS');
  });

  it('rejects lossy stereo extensions and lossy AAC-in-M4A', () => {
    for (const ext of ['.mp3', '.aac', '.ogg', '.opus', '.wma']) {
      const r = classifyAudio({ filePath: `/music/song${ext}`, codec: 'AAC', sampleRate: 44100, channels: 2 });
      assert.equal(r.allowed, false, `Expected ${ext} to be rejected`);
    }
    const aacM4a = classifyAudio({
      filePath: '/music/song.m4a',
      codec: 'AAC LC',
      sampleRate: 44100,
      channels: 2,
      losslessFlag: false,
    });
    assert.equal(aacM4a.allowed, false);
  });
});

describe('catalog matcher', () => {
  it('matches by exact ISRC and rejects 30s previews when duration differs', () => {
    const isrcMatch = scoreMatch(
      { title: 'Different Name', artist: 'Someone', isrc: 'us-qx9-13-00108', duration: 369 },
      { title: 'Get Lucky', artist: 'Daft Punk', isrc: 'USQX91300108', duration: 369 }
    );
    assert.equal(isrcMatch.matchType, 'isrc');
    assert.equal(isrcMatch.score, 1);

    const badDuration = scoreMatch(
      { title: 'Get Lucky (Preview)', artist: 'Daft Punk', duration: 30 },
      { title: 'Get Lucky', artist: 'Daft Punk', duration: 369 }
    );
    assert.equal(badDuration.score, 0);
  });

  it('ranks Atmos / Hi-Res / Lossless according to quality preference', () => {
    const atmos = { tier: 'DOLBY_ATMOS' };
    const hiRes = { tier: 'HI_RES' };
    const lossless = { tier: 'LOSSLESS' };

    assert.ok(tierRankForPreference(atmos, 'atmos') > tierRankForPreference(hiRes, 'atmos'));
    assert.ok(tierRankForPreference(hiRes, 'hires') > tierRankForPreference(lossless, 'hires'));
    assert.ok(tierRankForPreference(lossless, 'lossless') > tierRankForPreference(hiRes, 'lossless'));
  });
});

describe('end-to-end BitChord addon server', () => {
  let tmpDir;
  let server;
  let baseUrl;
  let library;
  const secret = 'testsecret123456';

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitchord-addon-test-'));

    // Synthetic Lossless (16-bit / 44.1kHz) WAV
    writeSyntheticWav(path.join(tmpDir, 'Daft Punk - Get Lucky.wav'), {
      sampleRate: 44100,
      bitDepth: 16,
      channels: 2,
      durationSec: 1,
    });

    // Synthetic Hi-Res Lossless (24-bit / 96kHz) WAV of a different track
    writeSyntheticWav(path.join(tmpDir, 'Fleetwood Mac - Dreams.wav'), {
      sampleRate: 96000,
      bitDepth: 24,
      channels: 2,
      durationSec: 1,
    });

    // Synthetic Dolby Atmos .ec3 file (explicit Atmos filename marker)
    fs.writeFileSync(path.join(tmpDir, 'The Weeknd - Blinding Lights (Dolby Atmos).ec3'), Buffer.alloc(4096, 0x0b));

    // Rejected lossy MP3 file (must NOT appear in index or search!)
    fs.writeFileSync(path.join(tmpDir, 'Lossy Artist - Bad Copy.mp3'), Buffer.alloc(1024, 0xff));

    // Mock Apple/iTunes catalog client so unit tests stay deterministic & offline
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('itunes.apple.com/search')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                wrapperType: 'track',
                kind: 'song',
                trackId: 617154366,
                trackName: 'Get Lucky',
                artistName: 'Daft Punk',
                collectionName: 'Random Access Memories',
                trackTimeMillis: 1000,
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/test/100x100bb.jpg',
              },
              {
                wrapperType: 'track',
                kind: 'song',
                trackId: 999999,
                trackName: 'Song Not In Library',
                artistName: 'Missing Artist',
                collectionName: 'Ghost Album',
                trackTimeMillis: 200000,
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/missing/100x100bb.jpg',
              },
              {
                wrapperType: 'track',
                kind: 'song',
                trackId: 888888,
                trackName: 'Bad Copy',
                artistName: 'Lossy Artist',
                collectionName: 'MP3 Album',
                trackTimeMillis: 1000,
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/bad/100x100bb.jpg',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('itunes.apple.com/lookup')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                wrapperType: 'track',
                kind: 'song',
                trackId: 617154366,
                trackName: 'Get Lucky',
                artistName: 'Daft Punk',
                collectionName: 'Random Access Memories',
                trackTimeMillis: 1000,
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/test/100x100bb.jpg',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    };

    const config = {
      LIBRARY_DIR: tmpDir,
      ADDON_SECRET: secret,
      USE_FFPROBE: 'never',
      DURATION_TOLERANCE_SEC: '3',
    };
    const instance = createAddonServer(config, {
      catalogClient: new AppleCatalogClient({ appleStorefront: 'us' }, mockFetch),
    });
    server = instance.server;
    library = instance.library;
    await library.scan();

    // Attach an ISRC directly to one indexed track to verify /resolve-isrc
    const dreams = library.tracks.find((t) => t.title === 'Dreams');
    assert.ok(dreams, 'Expected Dreams hi-res track to be indexed');
    dreams.isrc = 'USWB10002407';
    library.byIsrc.set('USWB10002407', [dreams]);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('indexes strictly lossless, hi-res, and Dolby Atmos and rejects MP3', () => {
    const stats = library.stats();
    assert.equal(stats.tiers.lossless, 1);
    assert.equal(stats.tiers.hiResLossless, 1);
    assert.equal(stats.tiers.dolbyAtmos, 1);
    assert.equal(stats.rejectedLossyCount, 1);
  });

  it('enforces ADDON_SECRET on addon routes while allowing /healthz', async () => {
    const unauth = await fetch(`${baseUrl}/manifest.json`);
    assert.equal(unauth.status, 404);

    const wrong = await fetch(`${baseUrl}/wrongsecret/manifest.json`);
    assert.equal(wrong.status, 404);

    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.totalPlayable, 3);
    assert.equal(healthJson.rejectedLossyCount, 1);
  });

  it('serves BitChord manifest.json with quality settings', async () => {
    const res = await fetch(`${baseUrl}/${secret}/manifest.json`);
    assert.equal(res.status, 200);
    const manifest = await res.json();
    assert.equal(manifest.id, 'personal.apple-catalog-lossless');
    assert.deepEqual(manifest.resources, ['search', 'stream', 'isrc']);
    assert.equal(manifest.canServeLossless, true);
    assert.equal(manifest.canServeDolbyAtmos, true);
    assert.equal(manifest.settings[0].key, 'quality');
  });

  it('serves matched Apple/iTunes catalog tracks in /search and excludes lossy/missing', async () => {
    const res = await fetch(`${baseUrl}/${secret}/search?q=daft+punk`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.tracks.length, 1);
    assert.equal(data.tracks[0].id, 'cat-617154366');
    assert.equal(data.tracks[0].artworkURL, 'https://is1-ssl.mzstatic.com/image/thumb/test/600x600bb.jpg');
    assert.equal(data.tracks[0].audioQuality, 'LOSSLESS');

    const inspector = await fetch(`${baseUrl}/${secret}/catalog/search?q=daft+punk`);
    assert.equal(inspector.status, 200);
    const inspData = await inspector.json();
    assert.equal(inspData.results.length, 3);
    assert.equal(inspData.results[0].matched, true);
    assert.equal(inspData.results[1].matched, false);
    assert.equal(inspData.results[2].matched, false); // MP3 was rejected!
  });

  it('resolves exact ISRC lookups', async () => {
    const ok = await fetch(`${baseUrl}/${secret}/resolve-isrc?isrc=US-WB1-0002407`);
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.audioQuality, 'HI_RES_LOSSLESS');
    assert.equal(data.matchedBy, 'isrc');

    const miss = await fetch(`${baseUrl}/${secret}/resolve-isrc?isrc=US0000000000`);
    assert.equal(miss.status, 404);
  });

  it('returns valid /stream descriptor and streams bytes with Range/206/416/HEAD', async () => {
    const streamRes = await fetch(`${baseUrl}/${secret}/stream/cat-617154366?quality=lossless`);
    assert.equal(streamRes.status, 200);
    const stream = await streamRes.json();
    assert.equal(stream.manifest, 'none');
    assert.equal(stream.encrypted, false);
    assert.equal(stream.audioQuality, 'LOSSLESS');
    assert.ok(stream.bitrate > 3000, 'Bitrate must be reported in bits per second');
    assert.ok(stream.url.includes(`/${secret}/audio/`));

    const headRes = await fetch(stream.url, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    const totalLen = Number(headRes.headers.get('content-length'));
    assert.ok(totalLen > 44);

    const rangeRes = await fetch(stream.url, { headers: { Range: 'bytes=0-43' } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-43/${totalLen}`);
    const chunk = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(chunk.toString('ascii', 0, 4), 'RIFF');
    assert.equal(chunk.toString('ascii', 8, 12), 'WAVE');

    const badRange = await fetch(stream.url, { headers: { Range: `bytes=${totalLen + 10}-${totalLen + 20}` } });
    assert.equal(badRange.status, 416);
  });

  it('renders the status UI HTML page', async () => {
    const res = await fetch(`${baseUrl}/${secret}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Apple Catalog Lossless Addon/);
    assert.match(html, /Dolby Atmos/);
    assert.match(html, /Lossy Rejected/);
  });

  it('finds Atmos renditions using findMatchingRenditions', () => {
    const matches = findMatchingRenditions(
      { title: 'Blinding Lights', artist: 'The Weeknd', duration: 0 },
      library,
      { preference: 'atmos', minMatchScore: 0.65 }
    );
    assert.ok(matches.length >= 1);
    assert.equal(matches[0].track.tier, 'DOLBY_ATMOS');
    assert.equal(matches[0].track.audioMode, 'DOLBY_ATMOS');
  });
});
