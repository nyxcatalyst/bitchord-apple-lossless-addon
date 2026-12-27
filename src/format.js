function getExt(filePath = '') {
  const name = getBaseName(filePath);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

function getBaseName(filePath = '') {
  const s = String(filePath);
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return idx >= 0 ? s.slice(idx + 1) : s;
}

/**
 * File extensions we inspect. Lossy stereo extensions (.mp3, .aac, .ogg, .opus, .wma)
 * are deliberately excluded from playback and counted as rejected if present.
 */
export const CANDIDATE_EXTENSIONS = new Set([
  '.flac',
  '.alac',
  '.m4a',
  '.mp4',
  '.wav',
  '.aif',
  '.aiff',
  '.wv',
  '.ec3',
  '.eac3',
  '.mkv',
  '.mka',
  '.m4b',
  '.mp3',
  '.aac',
  '.ogg',
  '.opus',
  '.wma',
]);

export const MIME_BY_EXT = {
  '.flac': 'audio/flac',
  '.alac': 'audio/mp4',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.wv': 'audio/wavpack',
  '.ec3': 'audio/eac3',
  '.eac3': 'audio/eac3',
  '.mkv': 'audio/x-matroska',
  '.mka': 'audio/x-matroska',
};

const LOSSLESS_CODEC_PATTERNS = [
  /\bflac\b/i,
  /\balac\b/i,
  /\bpcm\b/i,
  /\bwavpack\b/i,
  /\bmonkey/i,
  /\bape\b/i,
  /\baiff?\b/i,
  /\btruehd\b/i,
  /\bmlp\b/i,
  /\bdts[\s-]*hd[\s-]*ma\b/i,
];

const ATMOS_CODEC_PATTERNS = [
  /ec\+3/i,
  /eac3[\s_-]*joc/i,
  /joc/i,
  /dolby[\s_-]*atmos/i,
  /ac-?4/i,
  /truehd.*atmos/i,
  /atmos/i,
];

const EAC3_EXTENSIONS = new Set(['.ec3', '.eac3']);

/**
 * Classifies a probed audio file strictly into one of:
 *   - DOLBY_ATMOS  (E-AC-3 JOC, AC-4, TrueHD Atmos, or explicit Atmos profile)
 *   - HI_RES       (lossless PCM/FLAC/ALAC/WAV/AIFF with bitDepth > 16 OR sampleRate > 48000)
 *   - LOSSLESS     (lossless PCM/FLAC/ALAC/WAV/AIFF at 16-bit / <=48kHz)
 *   - null         (REJECTED — lossy stereo or unsupported)
 *
 * Never promotes lossy stereo (MP3, AAC, OGG, Opus, WMA) to lossless.
 */
export function classifyAudio({ filePath, codec = '', codecProfile = '', container = '', sampleRate = 0, bitDepth = 0, channels = 0, losslessFlag = undefined, ffprobeStream = null }) {
  const ext = getExt(filePath);
  const baseName = getBaseName(filePath);
  const probeCodec = String(ffprobeStream?.codec_name || '').toLowerCase();
  const probeTag = String(ffprobeStream?.codec_tag_string || '').toLowerCase();
  const probeProfile = String(ffprobeStream?.profile || '').toLowerCase();
  const probeSideData = JSON.stringify(ffprobeStream?.side_data_list || []).toLowerCase();
  const probeChannels = Number(ffprobeStream?.channels || 0);

  const combinedCodec = `${codec} ${codecProfile} ${probeCodec} ${probeTag} ${probeProfile}`.trim();
  const effectiveChannels = probeChannels || channels || 0;
  const effectiveSampleRate = Number(ffprobeStream?.sample_rate || sampleRate || 0);
  const effectiveBitDepth = Number(ffprobeStream?.bits_per_raw_sample || ffprobeStream?.bits_per_sample || bitDepth || 0);

  // 1. Reject explicitly lossy stereo extensions outright (unless misnamed Atmos? No, strict policy).
  if (['.mp3', '.ogg', '.opus', '.wma', '.aac'].includes(ext)) {
    return { allowed: false, reason: `lossy extension (${ext})` };
  }

  // 2. Detect Dolby Atmos strictly (codec/profile/side_data/container signal).
  const hasJocSideData = probeSideData.includes('dolby') || probeSideData.includes('atmos') || probeSideData.includes('joc');
  const hasAtmosCodecSignal =
    ATMOS_CODEC_PATTERNS.some((re) => re.test(combinedCodec)) ||
    hasJocSideData ||
    (probeCodec === 'eac3' && (probeProfile.includes('atmos') || probeProfile.includes('joc') || /atmos|joc/i.test(baseName))) ||
    (EAC3_EXTENSIONS.has(ext) && (effectiveChannels >= 6 || /atmos|joc/i.test(baseName))) ||
    (probeCodec === 'ac4' && effectiveChannels >= 6);

  if (hasAtmosCodecSignal) {
    const isTrueHd = /truehd|mlp/i.test(combinedCodec);
    const formatCodec = isTrueHd ? 'truehd-atmos' : (probeCodec === 'ac4' || /ac-?4/i.test(combinedCodec) ? 'ac4' : 'eac3-joc');
    const outContainer = EAC3_EXTENSIONS.has(ext) ? 'eac3' : (ext === '.mkv' || ext === '.mka' ? 'mkv' : 'mp4');
    return {
      allowed: true,
      tier: 'DOLBY_ATMOS',
      isAtmos: true,
      isLossless: isTrueHd,
      isHiRes: isTrueHd && (effectiveBitDepth > 16 || effectiveSampleRate > 48000),
      codec: formatCodec,
      format: formatCodec,
      container: outContainer,
      audioMode: 'DOLBY_ATMOS',
      audioQuality: 'DOLBY_ATMOS',
      label: isTrueHd ? 'Dolby TrueHD Atmos' : 'Dolby Atmos',
      sampleRate: effectiveSampleRate || 48000,
      bitDepth: isTrueHd ? (effectiveBitDepth || 24) : (effectiveBitDepth || 0),
      channels: effectiveChannels || 6,
    };
  }

  // 3. Detect true lossless codecs.
  const isLosslessCodec =
    losslessFlag === true ||
    ext === '.flac' ||
    ext === '.alac' ||
    ext === '.wav' ||
    ext === '.aif' ||
    ext === '.aiff' ||
    ext === '.wv' ||
    LOSSLESS_CODEC_PATTERNS.some((re) => re.test(combinedCodec));

  if (!isLosslessCodec || losslessFlag === false) {
    return {
      allowed: false,
      reason: `not lossless or Dolby Atmos (codec=${combinedCodec || 'unknown'}, ext=${ext})`,
    };
  }

  // Normalize codec and container labels cleanly.
  let outCodec = 'flac';
  let outContainer = 'flac';
  if (/alac/i.test(combinedCodec) || ext === '.alac') {
    outCodec = 'alac';
    outContainer = 'mp4';
  } else if (/flac/i.test(combinedCodec) || ext === '.flac') {
    outCodec = 'flac';
    outContainer = 'flac';
  } else if (ext === '.wav' || /pcm/i.test(combinedCodec)) {
    outCodec = 'wav';
    outContainer = ext === '.aif' || ext === '.aiff' ? 'aiff' : 'wav';
  } else if (ext === '.aif' || ext === '.aiff') {
    outCodec = 'aiff';
    outContainer = 'aiff';
  } else if (ext === '.wv' || /wavpack/i.test(combinedCodec)) {
    outCodec = 'wavpack';
    outContainer = 'wavpack';
  } else if (/truehd|mlp/i.test(combinedCodec)) {
    outCodec = 'truehd';
    outContainer = ext === '.mkv' || ext === '.mka' ? 'mkv' : 'mp4';
  }

  // Hi-Res Lossless definition (Apple / standard industry): >16-bit OR >48kHz.
  const isHiRes = effectiveBitDepth > 16 || effectiveSampleRate > 48000;
  const tier = isHiRes ? 'HI_RES' : 'LOSSLESS';

  const rateKhz = effectiveSampleRate > 0 ? `${Number((effectiveSampleRate / 1000).toFixed(1))}kHz` : '';
  const depthStr = effectiveBitDepth > 0 ? `${effectiveBitDepth}-bit` : '';
  const detail = [depthStr, rateKhz].filter(Boolean).join('/');
  const label = isHiRes
    ? `Hi-Res Lossless (${outCodec.toUpperCase()}${detail ? ` ${detail}` : ''})`
    : `Lossless (${outCodec.toUpperCase()}${detail ? ` ${detail}` : ''})`;

  return {
    allowed: true,
    tier,
    isAtmos: false,
    isLossless: true,
    isHiRes,
    codec: outCodec,
    format: outCodec,
    container: outContainer,
    audioMode: 'STEREO',
    audioQuality: isHiRes ? 'HI_RES_LOSSLESS' : 'LOSSLESS',
    label,
    sampleRate: effectiveSampleRate || 44100,
    bitDepth: effectiveBitDepth || 16,
    channels: effectiveChannels || 2,
  };
}

export function tierRankForPreference(track, preference = 'atmos') {
  const pref = String(preference || 'atmos').toLowerCase();
  if (pref === 'lossless') {
    if (track.tier === 'LOSSLESS') return 300;
    if (track.tier === 'HI_RES') return 200;
    if (track.tier === 'DOLBY_ATMOS') return 100;
  } else if (pref === 'hires') {
    if (track.tier === 'HI_RES') return 300;
    if (track.tier === 'LOSSLESS') return 200;
    if (track.tier === 'DOLBY_ATMOS') return 100;
  } else {
    // default 'atmos': prefer Dolby Atmos > Hi-Res > Lossless
    if (track.tier === 'DOLBY_ATMOS') return 300;
    if (track.tier === 'HI_RES') return 200;
    if (track.tier === 'LOSSLESS') return 100;
  }
  return 0;
}

export function formatBitChordStreamQuality(track) {
  if (track.isAtmos) return track.label || 'Dolby Atmos';
  const parts = [track.isHiRes ? 'hi-res lossless' : 'lossless'];
  if (track.bitDepth > 0) parts.push(`${track.bitDepth}-bit`);
  if (track.sampleRate > 0) parts.push(`${Number((track.sampleRate / 1000).toFixed(1))}kHz`);
  return parts.join(' ');
}
