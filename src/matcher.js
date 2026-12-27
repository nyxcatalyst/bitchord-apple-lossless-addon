import { tierRankForPreference } from './format.js';
import { artistSimilarity, normalizeIsrc, normalizeText, titleSimilarity, tokenSimilarity } from './normalize.js';

/**
 * Scores a local library track against a catalog song entry.
 * Returns { score: 0..1, matchType: 'isrc' | 'metadata' | 'none' }.
 */
export function scoreMatch(catalogSong, localTrack, durationToleranceSec = 3) {
  const catIsrc = normalizeIsrc(catalogSong.isrc);
  const locIsrc = normalizeIsrc(localTrack.isrc);

  if (catIsrc && locIsrc && catIsrc === locIsrc) {
    return { score: 1.0, matchType: 'isrc' };
  }

  const tSim = titleSimilarity(catalogSong.title, localTrack.title);
  if (tSim < 0.55) return { score: 0, matchType: 'none' };

  const aSim = localTrack.artist || localTrack.albumArtist
    ? Math.max(
        artistSimilarity(catalogSong.artist, localTrack.artist),
        artistSimilarity(catalogSong.artist, localTrack.albumArtist)
      )
    : 0.5;

  if (aSim < 0.4) return { score: 0, matchType: 'none' };

  const albSim = catalogSong.album && localTrack.album
    ? tokenSimilarity(catalogSong.album, localTrack.album)
    : 0.5;

  let durationScore = 0.7;
  if (catalogSong.duration > 0 && localTrack.duration > 0) {
    const diff = Math.abs(catalogSong.duration - localTrack.duration);
    if (diff <= durationToleranceSec) {
      durationScore = 1.0;
    } else if (diff <= durationToleranceSec * 2.5) {
      durationScore = 0.7;
    } else {
      // Penalize mismatched edits (radio vs extended vs 30s snippet) heavily.
      durationScore = 0.0;
    }
  }

  const score = Number((0.45 * tSim + 0.30 * aSim + 0.15 * durationScore + 0.10 * albSim).toFixed(4));
  if (durationScore === 0 && tSim < 0.95) {
    return { score: 0, matchType: 'none' };
  }
  return { score, matchType: 'metadata' };
}

/**
 * Finds all matching local renditions (Atmos / Hi-Res / Lossless) for a catalog song,
 * sorted with the user's preferred quality tier first.
 */
export function findMatchingRenditions(catalogSong, libraryIndex, { preference = 'atmos', durationToleranceSec = 3, minMatchScore = 0.68 } = {}) {
  const candidates = [];

  // Fast path: exact ISRC lookup first.
  const catIsrc = normalizeIsrc(catalogSong.isrc);
  if (catIsrc) {
    for (const track of libraryIndex.getByIsrc(catIsrc)) {
      candidates.push({ track, score: 1.0, matchType: 'isrc' });
    }
  }

  // Metadata matching for additional renditions (e.g., Atmos copy missing ISRC tag) or iTunes catalog songs.
  const seenIds = new Set(candidates.map((c) => c.track.id));
  for (const track of libraryIndex.tracks) {
    if (seenIds.has(track.id)) continue;
    const { score, matchType } = scoreMatch(catalogSong, track, durationToleranceSec);
    if (score >= minMatchScore) {
      candidates.push({ track, score, matchType });
    }
  }

  candidates.sort((a, b) => {
    const rankDiff = tierRankForPreference(b.track, preference) - tierRankForPreference(a.track, preference);
    if (rankDiff !== 0) return rankDiff;
    if (b.score !== a.score) return b.score - a.score;
    // Tie-break by sample rate / bit depth / bitrate.
    const rateDiff = (b.track.sampleRate || 0) - (a.track.sampleRate || 0);
    if (rateDiff !== 0) return rateDiff;
    const depthDiff = (b.track.bitDepth || 0) - (a.track.bitDepth || 0);
    if (depthDiff !== 0) return depthDiff;
    return (b.track.bitrate || 0) - (a.track.bitrate || 0);
  });

  return candidates;
}

/**
 * Direct local search used as an offline fallback when Apple/iTunes API is unavailable
 * or returns no matches for a track that IS in the user's local library.
 */
export function searchLocalLibrary(query, libraryIndex, { preference = 'atmos', limit = 20 } = {}) {
  const qNorm = normalizeText(query);
  if (!qNorm) return [];
  const qTokens = qNorm.split(/\s+/).filter(Boolean);

  const scored = [];
  for (const track of libraryIndex.tracks) {
    const haystack = `${track.normTitle} ${track.normArtist} ${track.normAlbum}`;
    let hits = 0;
    for (const tok of qTokens) {
      if (haystack.includes(tok)) hits++;
    }
    if (hits === 0) continue;
    const coverage = hits / qTokens.length;
    const titleExact = track.normTitle === qNorm ? 0.5 : 0;
    const score = coverage + titleExact;
    scored.push({ track, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return tierRankForPreference(b.track, preference) - tierRankForPreference(a.track, preference);
  });

  // Group identical song renditions (title + artist + rounded duration or ISRC).
  const groups = new Map();
  for (const item of scored) {
    const key = item.track.isrc || `${item.track.normTitle}|${item.track.normArtist}|${Math.round(item.track.duration / 3)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  const results = [];
  for (const items of groups.values()) {
    items.sort((a, b) => {
      const rankDiff = tierRankForPreference(b.track, preference) - tierRankForPreference(a.track, preference);
      if (rankDiff !== 0) return rankDiff;
      return (b.track.sampleRate || 0) - (a.track.sampleRate || 0);
    });
    const best = items[0].track;
    const audioModes = [...new Set(items.map((i) => i.track.audioMode))];
    results.push({
      best,
      renditions: items.map((i) => i.track),
      audioModes,
      catalogSong: null,
      score: items[0].score,
      matchType: 'local',
    });
    if (results.length >= limit) break;
  }
  return results;
}
