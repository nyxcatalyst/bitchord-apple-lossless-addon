import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseFile } from 'music-metadata';
import { loadConfig } from './config.js';
import { LibraryIndex } from './scanner.js';

const execFileAsync = promisify(execFile);

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const bucketArg = process.argv.find((a) => a.startsWith('--bucket='));
const bucketName = bucketArg ? bucketArg.split('=')[1] : process.env.R2_BUCKET || 'bitchord-music';
const indexOnly = args.has('--index-only');

async function putObject(bucket, key, filePath, contentType) {
  await execFileAsync(
    'npx',
    [
      'wrangler',
      'r2',
      'object',
      'put',
      `${bucket}/${key}`,
      '--file',
      filePath,
      '--content-type',
      contentType,
      '--remote',
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );
}

async function main() {
  const config = loadConfig();
  const library = new LibraryIndex(config);
  console.log(`Scanning ${config.libraryDir} for verified Lossless FLAC/ALAC, Hi-Res, and Dolby Atmos files…`);
  const stats = await library.scan();
  console.log(
    `Found ${stats.totalPlayable} playable (${stats.tiers.dolbyAtmos} Dolby Atmos, ` +
      `${stats.tiers.hiResLossless} Hi-Res, ${stats.tiers.lossless} Lossless) — ` +
      `${stats.rejectedLossyCount} lossy files skipped.`
  );

  const indexTracks = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitchord-r2-'));

  try {
    for (const track of library.tracks) {
      const r2Key = `audio/${track.relPath}`;
      let artworkKey = null;

      if (!dryRun && !indexOnly) {
        const absPath = library.resolveTrackPath(track.id);
        if (!absPath) continue;
        console.log(`Uploading [${track.tier}] ${r2Key}`);
        await putObject(bucketName, r2Key, absPath, track.mimeType);

        if (track.hasEmbeddedArt) {
          try {
            const meta = await parseFile(absPath, { duration: false });
            const pic = meta?.common?.picture?.[0];
            if (pic?.data?.length) {
              const ext = pic.format?.includes('png') ? 'png' : 'jpg';
              const artFile = path.join(tmpDir, `${track.id}.${ext}`);
              fs.writeFileSync(artFile, pic.data);
              artworkKey = `artwork/${track.id}.${ext}`;
              await putObject(bucketName, artworkKey, artFile, pic.format || 'image/jpeg');
            }
          } catch {
            // Optional artwork extraction error should not abort audio upload.
          }
        }
      }

      indexTracks.push({
        id: track.id,
        relPath: track.relPath,
        r2Key,
        artworkKey,
        size: track.size,
        mimeType: track.mimeType,
        title: track.title,
        artist: track.artist,
        albumArtist: track.albumArtist,
        album: track.album,
        year: track.year,
        duration: track.duration,
        isrc: track.isrc,
        bitrate: track.bitrate,
        sampleRate: track.sampleRate,
        bitDepth: track.bitDepth,
        channels: track.channels,
        codec: track.codec,
        format: track.format,
        container: track.container,
        tier: track.tier,
        isAtmos: track.isAtmos,
        isLossless: track.isLossless,
        isHiRes: track.isHiRes,
        normTitle: track.normTitle,
        normArtist: track.normArtist,
        normAlbum: track.normAlbum,
      });
    }

    const indexPayload = {
      version: 1,
      generatedAt: new Date().toISOString(),
      tracks: indexTracks,
      rejected: library.rejected,
    };

    const indexPath = path.join(tmpDir, 'library-index.json');
    fs.writeFileSync(indexPath, JSON.stringify(indexPayload, null, 2));

    if (dryRun) {
      console.log('\n[dry-run] Would upload library-index.json with:');
      console.log(JSON.stringify({ totalPlayable: indexTracks.length, rejectedCount: library.rejected.length, bucketName }, null, 2));
      return;
    }

    console.log(`Uploading library-index.json to bucket "${bucketName}"…`);
    await putObject(bucketName, 'library-index.json', indexPath, 'application/json; charset=utf-8');
    console.log('R2 sync complete! Call POST /{ADDON_SECRET}/rescan on your Worker URL to refresh immediately.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('R2 sync failed:', err.message);
  process.exit(1);
});
