import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight .env loader (no external dotenv dependency needed).
 * Existing process.env values always win over .env values.
 */
export function loadDotEnv(envPath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key || Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

export function loadConfig(overrides = {}) {
  loadDotEnv();
  const env = { ...process.env, ...overrides };
  const port = Number.parseInt(env.PORT || '8787', 10);
  const rescanIntervalMin = Number.parseFloat(env.RESCAN_INTERVAL_MIN ?? '30');
  const durationToleranceSec = Number.parseFloat(env.DURATION_TOLERANCE_SEC ?? '3');
  const minMatchScore = Number.parseFloat(env.MIN_MATCH_SCORE ?? '0.68');
  const libraryDir = path.resolve(env.LIBRARY_DIR || './music');
  const publicUrl = (env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const addonSecret = (env.ADDON_SECRET || '').trim().replace(/^\/+|\/+$/g, '');
  const appleDeveloperToken = (env.APPLE_DEVELOPER_TOKEN || '').trim();
  const appleStorefront = (env.APPLE_STOREFRONT || 'us').trim().toLowerCase() || 'us';
  const useFfprobe = (env.USE_FFPROBE || 'auto').trim().toLowerCase();

  return {
    port: Number.isFinite(port) && port > 0 ? port : 8787,
    host: env.HOST || '0.0.0.0',
    publicUrl,
    addonSecret,
    libraryDir,
    rescanIntervalMin: Number.isFinite(rescanIntervalMin) && rescanIntervalMin >= 0 ? rescanIntervalMin : 30,
    appleDeveloperToken,
    appleStorefront,
    durationToleranceSec: Number.isFinite(durationToleranceSec) && durationToleranceSec >= 0 ? durationToleranceSec : 3,
    minMatchScore: Number.isFinite(minMatchScore) ? Math.min(1, Math.max(0.1, minMatchScore)) : 0.68,
    useFfprobe,
  };
}
