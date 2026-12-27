import { loadConfig } from './config.js';
import { LibraryIndex } from './scanner.js';

const config = loadConfig();
const library = new LibraryIndex(config);
const stats = await library.scan();

console.log(JSON.stringify({ stats, sampleTracks: library.tracks.slice(0, 10), rejected: library.rejected.slice(0, 20) }, null, 2));
