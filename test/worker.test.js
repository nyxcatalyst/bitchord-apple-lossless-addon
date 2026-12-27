import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import worker, { resetWorkerCache } from '../src/worker.js';

function createMockR2Bucket(objects = {}) {
  const store = new Map();
  for (const [key, entry] of Object.entries(objects)) {
    const bytes = entry.body instanceof Uint8Array ? entry.body : Buffer.from(entry.body);
    store.set(key, {
      bytes,
      contentType: entry.contentType || 'application/octet-stream',
      etag: entry.etag || 'mock-etag-1',
      uploaded: entry.uploaded || new Date('2026-12-26T00:00:00Z'),
    });
  }

  return {
    async head(key) {
      const obj = store.get(key);
      if (!obj) return null;
      return {
        key,
        size: obj.bytes.byteLength,
        etag: obj.etag,
        httpEtag: `"${obj.etag}"`,
        uploaded: obj.uploaded,
        httpMetadata: { contentType: obj.contentType },
      };
    },
    async get(key, options = {}) {
      const obj = store.get(key);
      if (!obj) return null;
      let slice = obj.bytes;
      if (options.range && typeof options.range.offset === 'number') {
        const start = options.range.offset;
        const length = options.range.length ?? obj.bytes.byteLength - start;
        slice = obj.bytes.subarray(start, start + length);
      }
      return {
        key,
        size: obj.bytes.byteLength,
        etag: obj.etag,
        httpEtag: `"${obj.etag}"`,
        uploaded: obj.uploaded,
        httpMetadata: { contentType: obj.contentType },
        body: slice,
        async json() {
          return JSON.parse(Buffer.from(slice).toString('utf8'));
        },
        async text() {
          return Buffer.from(slice).toString('utf8');
        },
      };
    },
  };
}

describe('Cloudflare Worker + R2 backend', () => {
  const secret = 'workers-secret-99';
  const flacBytes = Buffer.from('fLaC0123456789abcdefghijklmnopqrstuvwxyz');
  const atmosBytes = Buffer.from('ATMOS-JOC-0123456789abcdef');
  const mp3Bytes = Buffer.from('ID3-fake-mp3');

  const indexJson = {
    version: 1,
    generatedAt: '2026-12-26T00:00:00Z',
    tracks: [
      {
        id: 'trk-flac',
        r2Key: 'audio/Daft Punk - Get Lucky.flac',
        artworkKey: 'artwork/trk-flac.jpg',
        mimeType: 'audio/flac',
        title: 'Get Lucky',
        artist: 'Daft Punk',
        album: 'Random Access Memories',
        duration: 369.6,
        isrc: 'USQX91300108',
        codec: 'flac',
        format: 'flac',
        container: 'flac',
        sampleRate: 96000,
        bitDepth: 24,
        bitrate: 2950000,
        channels: 2,
        isLossless: true,
        isAtmos: false,
      },
      {
        id: 'trk-atmos',
        r2Key: 'audio/The Weeknd - Blinding Lights (Dolby Atmos).m4a',
        mimeType: 'audio/mp4',
        title: 'Blinding Lights',
        artist: 'The Weeknd',
        album: 'After Hours',
        duration: 200,
        isrc: 'USUG11904206',
        codec: 'eac3-joc',
        format: 'eac3-joc',
        container: 'mp4',
        sampleRate: 48000,
        channels: 6,
        bitrate: 768000,
        isLossless: false,
        isAtmos: true,
      },
      {
        // Must be rejected strictly by Worker even if someone manually inserts it into library-index.json
        id: 'trk-mp3',
        r2Key: 'audio/Bad - Lossy.mp3',
        mimeType: 'audio/mpeg',
        title: 'Lossy',
        artist: 'Bad',
        album: 'MP3',
        duration: 180,
        codec: 'mp3',
        format: 'mp3',
        isLossless: false,
        isAtmos: false,
      },
    ],
    rejected: [],
  };

  let env;

  beforeEach(() => {
    resetWorkerCache();
    env = {
      ADDON_SECRET: secret,
      APPLE_STOREFRONT: 'us',
      MUSIC_BUCKET: createMockR2Bucket({
        'library-index.json': { body: JSON.stringify(indexJson), contentType: 'application/json' },
        'audio/Daft Punk - Get Lucky.flac': { body: flacBytes, contentType: 'audio/flac', etag: 'flac-1' },
        'audio/The Weeknd - Blinding Lights (Dolby Atmos).m4a': { body: atmosBytes, contentType: 'audio/mp4', etag: 'atmos-1' },
        'audio/Bad - Lossy.mp3': { body: mp3Bytes, contentType: 'audio/mpeg', etag: 'mp3-1' },
        'artwork/trk-flac.jpg': { body: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), contentType: 'image/jpeg' },
      }),
      __FETCH__: async (url) => {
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
                  artistName: 'Daft Punk, Pharrell Williams & Nile Rodgers',
                  collectionName: 'Random Access Memories',
                  trackTimeMillis: 369629,
                  artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/test/100x100bb.jpg',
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
                  artistName: 'Daft Punk, Pharrell Williams & Nile Rodgers',
                  collectionName: 'Random Access Memories',
                  trackTimeMillis: 369629,
                  artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/test/100x100bb.jpg',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 404 });
      },
    };
  });

  it('rejects missing secret while keeping /healthz public and stripping lossy tracks', async () => {
    const unauth = await worker.fetch(new Request('https://addon.example.com/manifest.json'), env);
    assert.equal(unauth.status, 404);

    const healthRes = await worker.fetch(new Request('https://addon.example.com/healthz'), env);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.runtime, 'cloudflare-worker');
    assert.equal(health.r2Bound, true);
    assert.equal(health.tiers.hiResLossless, 1);
    assert.equal(health.tiers.dolbyAtmos, 1);
    assert.equal(health.rejectedLossyCount, 1); // MP3 stripped by Worker!
  });

  it('serves manifest, search, and ISRC resolution for R2 library', async () => {
    const mRes = await worker.fetch(new Request(`https://addon.example.com/${secret}/manifest.json`), env);
    assert.equal(mRes.status, 200);
    const manifest = await mRes.json();
    assert.equal(manifest.canServeLossless, true);
    assert.equal(manifest.canServeDolbyAtmos, true);

    const sRes = await worker.fetch(new Request(`https://addon.example.com/${secret}/search?q=daft+punk`), env);
    assert.equal(sRes.status, 200);
    const search = await sRes.json();
    assert.equal(search.tracks.length, 1);
    assert.equal(search.tracks[0].audioQuality, 'HI_RES_LOSSLESS');
    assert.equal(search.tracks[0].artworkURL, 'https://is1-ssl.mzstatic.com/image/thumb/test/600x600bb.jpg');

    const iRes = await worker.fetch(new Request(`https://addon.example.com/${secret}/resolve-isrc?isrc=USUG11904206`), env);
    assert.equal(iRes.status, 200);
    const isrc = await iRes.json();
    assert.equal(isrc.trackId, 'trk-atmos');
    assert.equal(isrc.audioMode, 'DOLBY_ATMOS');

    const blocked = await worker.fetch(new Request(`https://addon.example.com/${secret}/stream/trk-mp3`), env);
    assert.equal(blocked.status, 404);
  });

  it('streams R2 FLAC bytes with HEAD, Range 206, and invalid Range 416', async () => {
    const streamRes = await worker.fetch(new Request(`https://addon.example.com/${secret}/stream/cat-617154366`), env);
    assert.equal(streamRes.status, 200);
    const stream = await streamRes.json();
    assert.equal(stream.encrypted, false);
    assert.equal(stream.manifest, 'none');
    assert.equal(stream.bitrate, 2950000);

    const headRes = await worker.fetch(new Request(stream.url, { method: 'HEAD' }), env);
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(Number(headRes.headers.get('content-length')), flacBytes.byteLength);

    const rangeRes = await worker.fetch(new Request(stream.url, { headers: { Range: 'bytes=0-3' } }), env);
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-3/${flacBytes.byteLength}`);
    assert.equal(await rangeRes.text(), 'fLaC');

    const badRange = await worker.fetch(new Request(stream.url, { headers: { Range: 'bytes=999-1000' } }), env);
    assert.equal(badRange.status, 416);

    const artRes = await worker.fetch(new Request(`https://addon.example.com/${secret}/artwork/trk-flac`), env);
    assert.equal(artRes.status, 200);
    assert.equal(artRes.headers.get('content-type'), 'image/jpeg');
  });

  it('serves Dolby Atmos streams directly from R2', async () => {
    const sRes = await worker.fetch(new Request(`https://addon.example.com/${secret}/stream/trk-atmos?quality=atmos`), env);
    assert.equal(sRes.status, 200);
    const stream = await sRes.json();
    assert.equal(stream.audioMode, 'DOLBY_ATMOS');
    assert.equal(stream.codec, 'eac3-joc');

    const audioRes = await worker.fetch(new Request(stream.url), env);
    assert.equal(audioRes.status, 200);
    assert.equal(await audioRes.text(), 'ATMOS-JOC-0123456789abcdef');
  });
});
