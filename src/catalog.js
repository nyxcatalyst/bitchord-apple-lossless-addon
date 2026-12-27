import { normalizeIsrc } from './normalize.js';

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

function upgradeItunesArtwork(url, size = 600) {
  if (!url) return '';
  return String(url).replace(/\/\d+x\d+bb\.(jpg|png|webp)$/i, `/${size}x${size}bb.$1`);
}

function formatAppleArtwork(artworkObj, size = 600) {
  if (!artworkObj?.url) return '';
  return String(artworkObj.url)
    .replace('{w}', String(size))
    .replace('{h}', String(size));
}

function normalizeAppleMusicSong(item) {
  const attrs = item?.attributes || {};
  const audioVariants = Array.isArray(attrs.audioVariants) ? attrs.audioVariants : [];
  return {
    catalogId: String(item.id || ''),
    source: 'apple-music-api',
    title: String(attrs.name || '').trim(),
    artist: String(attrs.artistName || '').trim(),
    album: String(attrs.albumName || '').trim(),
    duration: attrs.durationInMillis ? Number((attrs.durationInMillis / 1000).toFixed(3)) : 0,
    isrc: normalizeIsrc(attrs.isrc),
    artworkURL: formatAppleArtwork(attrs.artwork, 600),
    albumArtworkURL: formatAppleArtwork(attrs.artwork, 600),
    releaseDate: attrs.releaseDate || '',
    audioVariants,
    supportsAtmos: audioVariants.includes('dolby-atmos'),
    supportsHiRes: audioVariants.includes('hi-res-lossless'),
    supportsLossless: audioVariants.includes('lossless'),
  };
}

function normalizeItunesSong(item) {
  return {
    catalogId: String(item.trackId || ''),
    source: 'itunes-search-api',
    title: String(item.trackName || '').trim(),
    artist: String(item.artistName || '').trim(),
    album: String(item.collectionName || '').trim(),
    duration: item.trackTimeMillis ? Number((item.trackTimeMillis / 1000).toFixed(3)) : 0,
    isrc: '', // Public iTunes Search API does not return ISRC
    artworkURL: upgradeItunesArtwork(item.artworkUrl100, 600),
    albumArtworkURL: upgradeItunesArtwork(item.artworkUrl100, 600),
    releaseDate: item.releaseDate || '',
    audioVariants: [],
    supportsAtmos: false,
    supportsHiRes: false,
    supportsLossless: false,
  };
}

export class AppleCatalogClient {
  constructor(config, fetchImpl = globalThis.fetch) {
    this.developerToken = config.appleDeveloperToken || '';
    this.storefront = config.appleStorefront || 'us';
    this.fetchImpl = fetchImpl;
    this.cache = new Map();
  }

  get mode() {
    return this.developerToken ? 'apple-music-api' : 'itunes-search-api';
  }

  _getCached(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  _setCached(key, value) {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  async searchSongs(query, { limit = 20 } = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    const safeLimit = Math.min(25, Math.max(1, Number(limit) || 20));
    const cacheKey = `search:${this.mode}:${this.storefront}:${safeLimit}:${q.toLowerCase()}`;
    const cached = this._getCached(cacheKey);
    if (cached) return cached;

    const results = this.developerToken
      ? await this._searchAppleMusicApi(q, safeLimit)
      : await this._searchItunesApi(q, safeLimit);

    this._setCached(cacheKey, results);
    return results;
  }

  async lookupByIsrc(isrc) {
    const clean = normalizeIsrc(isrc);
    if (!clean || !this.developerToken) return [];
    const cacheKey = `isrc:${this.storefront}:${clean}`;
    const cached = this._getCached(cacheKey);
    if (cached) return cached;

    const url = new URL(`https://api.music.apple.com/v1/catalog/${encodeURIComponent(this.storefront)}/songs`);
    url.searchParams.set('filter[isrc]', clean);
    url.searchParams.set('extend', 'audioVariants');

    const res = await this.fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${this.developerToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const json = await res.json();
    const items = Array.isArray(json?.data) ? json.data.map(normalizeAppleMusicSong) : [];
    this._setCached(cacheKey, items);
    return items;
  }

  async lookupById(catalogId) {
    const id = String(catalogId || '').trim();
    if (!id) return null;
    const cacheKey = `id:${this.mode}:${this.storefront}:${id}`;
    const cached = this._getCached(cacheKey);
    if (cached) return cached;

    let item = null;
    if (this.developerToken) {
      const url = new URL(`https://api.music.apple.com/v1/catalog/${encodeURIComponent(this.storefront)}/songs/${encodeURIComponent(id)}`);
      url.searchParams.set('extend', 'audioVariants');
      const res = await this.fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${this.developerToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const json = await res.json();
        const first = json?.data?.[0];
        if (first) item = normalizeAppleMusicSong(first);
      }
    } else {
      const url = new URL('https://itunes.apple.com/lookup');
      url.searchParams.set('id', id);
      url.searchParams.set('country', this.storefront);
      url.searchParams.set('entity', 'song');
      const res = await this.fetchImpl(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const json = await res.json();
        const first = json?.results?.find((r) => r.wrapperType === 'track' && r.kind === 'song');
        if (first) item = normalizeItunesSong(first);
      }
    }
    if (item) this._setCached(cacheKey, item);
    return item;
  }

  async _searchAppleMusicApi(query, limit) {
    const url = new URL(`https://api.music.apple.com/v1/catalog/${encodeURIComponent(this.storefront)}/search`);
    url.searchParams.set('term', query);
    url.searchParams.set('types', 'songs');
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('extend', 'audioVariants');

    const res = await this.fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${this.developerToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`Apple Music API error: HTTP ${res.status}`);
    }
    const json = await res.json();
    const data = json?.results?.songs?.data;
    return Array.isArray(data) ? data.map(normalizeAppleMusicSong) : [];
  }

  async _searchItunesApi(query, limit) {
    const url = new URL('https://itunes.apple.com/search');
    url.searchParams.set('term', query);
    url.searchParams.set('entity', 'song');
    url.searchParams.set('media', 'music');
    url.searchParams.set('country', this.storefront);
    url.searchParams.set('limit', String(limit));

    const res = await this.fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`iTunes Search API error: HTTP ${res.status}`);
    }
    const json = await res.json();
    const results = Array.isArray(json?.results) ? json.results : [];
    return results
      .filter((r) => r.wrapperType === 'track' && (!r.kind || r.kind === 'song'))
      .map(normalizeItunesSong);
  }
}
