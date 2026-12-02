import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;

const root = process.cwd();
const publicSoundsDir = path.join(root, 'public', 'assets', 'sounds');
const rawSoundsDir = path.join(root, 'raw-assets', 'sounds');
fs.mkdirSync(publicSoundsDir, { recursive: true });
fs.mkdirSync(rawSoundsDir, { recursive: true });

const SAMPLE_RATE = 44100;

const RAW_MP3_FILES = [
  'engine_sound.mp3',
  'tire_dirt.mp3',
  'tire_mud.mp3',
  'water_wade.mp3',
  'transfer_clunk.mp3',
  'suspension_creak.mp3',
  'countryside_ambience.mp3',
];

// Move raw MP3s out of public/assets/sounds into raw-assets/sounds so Vite never ships unused multi-MB MP3s
for (const file of RAW_MP3_FILES) {
  const pubPath = path.join(publicSoundsDir, file);
  const rawPath = path.join(rawSoundsDir, file);
  if (fs.existsSync(pubPath)) {
    if (!fs.existsSync(rawPath)) {
      fs.renameSync(pubPath, rawPath);
      console.log(`Moved raw source: public/assets/sounds/${file} -> raw-assets/sounds/${file}`);
    } else {
      fs.unlinkSync(pubPath);
    }
  }
}

/**
 * Decodes an audio file into interleaved stereo (or mono) Float32 PCM via FFmpeg.
 */
function decodePcm(filePath, channels = 1, sr = SAMPLE_RATE) {
  const res = spawnSync(
    ffmpegPath,
    ['-v', 'error', '-i', filePath, '-ac', String(channels), '-ar', String(sr), '-f', 'f32le', 'pipe:1'],
    { maxBuffer: 512 * 1024 * 1024 }
  );
  if (res.status !== 0) {
    throw new Error(`FFmpeg decode failed for ${filePath}: ${res.stderr.toString()}`);
  }
  const buf = res.stdout;
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

/**
 * Encodes Float32 PCM (interleaved) to Ogg Vorbis (.ogg) via FFmpeg.
 */
function encodeOgg(pcmFloat32, outPath, channels = 1, sr = SAMPLE_RATE, quality = 5) {
  const inputBuf = Buffer.from(pcmFloat32.buffer, pcmFloat32.byteOffset, pcmFloat32.byteLength);
  const res = spawnSync(
    ffmpegPath,
    [
      '-v', 'error',
      '-y',
      '-f', 'f32le',
      '-ar', String(sr),
      '-ac', String(channels),
      '-i', 'pipe:0',
      '-c:a', 'libvorbis',
      '-q:a', String(quality),
      outPath,
    ],
    { input: inputBuf, maxBuffer: 64 * 1024 * 1024 }
  );
  if (res.status !== 0) {
    throw new Error(`FFmpeg Ogg encode failed for ${outPath}: ${res.stderr.toString()}`);
  }
}

function rmsDb(samples, start = 0, end = samples.length) {
  let sq = 0;
  const len = Math.max(1, end - start);
  for (let i = start; i < end; i++) sq += samples[i] * samples[i];
  return 20 * Math.log10(Math.sqrt(sq / len) + 1e-9);
}

/**
 * Normalizes PCM buffer to target RMS dB with transparent soft-clip peak protection (<= 0.92).
 */
function normalizeRms(samples, targetDb = -16.0, maxPeak = 0.92) {
  const curDb = rmsDb(samples);
  const gain = Math.pow(10, (targetDb - curDb) / 20);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let v = samples[i] * gain;
    if (Math.abs(v) > maxPeak) {
      // Smooth tanh soft-limiter only above threshold so dynamic transients stay punchy without clipping
      const excess = (Math.abs(v) - maxPeak) / (1 - maxPeak);
      v = Math.sign(v) * (maxPeak + (1 - maxPeak) * Math.tanh(excess) * 0.6);
    }
    out[i] = v;
  }
  return out;
}

/**
 * Finds the nearest upward zero-crossing near `idx` (on channel 0) within `searchRadius` frames.
 */
function snapZeroCrossing(samples, frameIdx, channels, searchRadius = 600) {
  const totalFrames = Math.floor(samples.length / channels);
  const lo = Math.max(1, frameIdx - searchRadius);
  const hi = Math.min(totalFrames - 2, frameIdx + searchRadius);
  let best = frameIdx;
  let bestScore = Infinity;

  for (let f = lo; f <= hi; f++) {
    const a = samples[(f - 1) * channels];
    const b = samples[f * channels];
    if (a <= 0 && b >= 0) {
      const distPenalty = Math.abs(f - frameIdx) * 0.0001;
      const amp = Math.abs(a) + Math.abs(b) + distPenalty;
      if (amp < bestScore) {
        bestScore = amp;
        best = f;
      }
    }
  }
  return best;
}

/**
 * Builds a truly seamless equal-power crossfaded loop from `[startSec, startSec + loopSec + fadeSec]`.
 * Blends the tail `fadeSec` onto the head `fadeSec` with `cos`/`sin` equal-power curves at zero-crossings!
 */
function makeSeamlessLoop(samples, channels, sr, startSec, loopSec, fadeSec = 0.22) {
  const totalFrames = Math.floor(samples.length / channels);
  const fadeFrames = Math.min(Math.floor(fadeSec * sr), Math.floor(loopSec * sr * 0.35));
  const rawStart = Math.max(0, Math.min(totalFrames - 100, Math.floor(startSec * sr)));
  const startFrame = snapZeroCrossing(samples, rawStart, channels, Math.floor(0.02 * sr));

  const desiredLoopFrames = Math.floor(loopSec * sr);
  const maxAvailLoop = Math.max(fadeFrames * 2, totalFrames - startFrame - fadeFrames - 2);
  const rawEnd = startFrame + Math.min(desiredLoopFrames, maxAvailLoop);
  const loopEndFrame = snapZeroCrossing(samples, rawEnd, channels, Math.floor(0.02 * sr));
  const loopFrames = loopEndFrame - startFrame;

  const out = new Float32Array(loopFrames * channels);

  // Copy main body [startFrame .. startFrame + loopFrames)
  out.set(samples.subarray(startFrame * channels, (startFrame + loopFrames) * channels));

  // Equal-power crossfade tail [loopEndFrame .. loopEndFrame + fadeFrames) into head [0 .. fadeFrames)
  for (let f = 0; f < fadeFrames; f++) {
    const t = f / fadeFrames;
    const headGain = Math.sin(t * Math.PI * 0.5);
    const tailGain = Math.cos(t * Math.PI * 0.5);
    const tailFrame = loopEndFrame + f;
    if (tailFrame >= totalFrames) break;
    for (let c = 0; c < channels; c++) {
      out[f * channels + c] =
        out[f * channels + c] * headGain + samples[tailFrame * channels + c] * tailGain;
    }
  }

  return out;
}

/**
 * Trims leading & trailing silence below `threshold` with tiny click-free fades.
 */
function trimSilence(samples, channels, sr, threshold = 0.008, fadeInMs = 5, fadeOutMs = 20) {
  const totalFrames = Math.floor(samples.length / channels);
  let first = 0;
  let last = totalFrames - 1;

  for (let f = 0; f < totalFrames; f++) {
    let m = 0;
    for (let c = 0; c < channels; c++) m = Math.max(m, Math.abs(samples[f * channels + c]));
    if (m >= threshold) {
      first = Math.max(0, f - Math.floor(0.005 * sr));
      break;
    }
  }
  for (let f = totalFrames - 1; f >= first; f--) {
    let m = 0;
    for (let c = 0; c < channels; c++) m = Math.max(m, Math.abs(samples[f * channels + c]));
    if (m >= threshold) {
      last = Math.min(totalFrames - 1, f + Math.floor(0.015 * sr));
      break;
    }
  }

  const len = Math.max(1, last - first + 1);
  const out = samples.slice(first * channels, (last + 1) * channels);
  const inF = Math.min(len >> 2, Math.floor((fadeInMs / 1000) * sr));
  const outF = Math.min(len >> 2, Math.floor((fadeOutMs / 1000) * sr));

  for (let f = 0; f < inF; f++) {
    const g = f / Math.max(1, inF);
    for (let c = 0; c < channels; c++) out[f * channels + c] *= g;
  }
  for (let f = 0; f < outF; f++) {
    const g = 1 - f / Math.max(1, outF);
    const idx = len - outF + f;
    for (let c = 0; c < channels; c++) out[idx * channels + c] *= g;
  }
  return out;
}

// ============================================================================
// PART 1: Analyze & Slice engine_sound.mp3 into Startup + 3 Steady RPM Loops
// ============================================================================
console.log('\n=== Analyzing raw-assets/sounds/engine_sound.mp3 ===');
const enginePcm = decodePcm(path.join(rawSoundsDir, 'engine_sound.mp3'), 1, SAMPLE_RATE);
const totalSec = enginePcm.length / SAMPLE_RATE;

// Compute 0.5s sliding RMS windows across the whole recording
const winSec = 0.5;
const winFrames = Math.floor(winSec * SAMPLE_RATE);
const numWins = Math.floor(enginePcm.length / winFrames);
const winDb = new Float32Array(numWins);
for (let w = 0; w < numWins; w++) {
  winDb[w] = rmsDb(enginePcm, w * winFrames, (w + 1) * winFrames);
}

// 1a. Detect Ignition Startup near beginning (where RMS jumps > -28 dB, settling down to idle)
let crankStartSec = 0.5;
for (let w = 0; w < Math.min(20, numWins); w++) {
  if (winDb[w] > -34.0) {
    crankStartSec = Math.max(0, w * winSec - 0.08);
    break;
  }
}
const crankDurSec = 2.45;
const startSliceRaw = enginePcm.slice(
  Math.floor(crankStartSec * SAMPLE_RATE),
  Math.floor((crankStartSec + crankDurSec) * SAMPLE_RATE)
);
// Gentle 12ms fade-in + 260ms fade-out so startup crossfades cleanly into engine_idle
const startNorm = normalizeRms(startSliceRaw, -15.5);
const sIn = Math.floor(0.012 * SAMPLE_RATE);
const sOut = Math.floor(0.26 * SAMPLE_RATE);
for (let i = 0; i < sIn; i++) startNorm[i] *= i / sIn;
for (let i = 0; i < sOut; i++) startNorm[startNorm.length - sOut + i] *= 1 - i / sOut;
encodeOgg(startNorm, path.join(publicSoundsDir, 'engine_start.ogg'), 1, SAMPLE_RATE, 5);
console.log(
  `  [engine_start.ogg]  ${crankStartSec.toFixed(2)}s .. ${(crankStartSec + crankDurSec).toFixed(2)}s (${crankDurSec.toFixed(2)}s) | rawRMS=${rmsDb(startSliceRaw).toFixed(1)} dB`
);

/**
 * Finds the most stable steady plateau window of `durSec` inside a given `[minDb, maxDb]` RMS band
 * and time search range `[minSec, maxSec]` by minimizing RMS standard deviation!
 */
function findBestSteadyPlateau(minDb, maxDb, minSec, maxSec, durSec = 4.2) {
  const spanWins = Math.ceil(durSec / winSec);
  const wMin = Math.max(0, Math.floor(minSec / winSec));
  const wMax = Math.min(numWins - spanWins - 1, Math.floor(maxSec / winSec));

  let bestStartW = wMin;
  let bestStd = Infinity;
  let bestMean = 0;

  for (let w = wMin; w <= wMax; w++) {
    let sum = 0;
    let valid = true;
    for (let k = 0; k < spanWins; k++) {
      const db = winDb[w + k];
      if (db < minDb || db > maxDb) {
        valid = false;
        break;
      }
      sum += db;
    }
    if (!valid) continue;
    const mean = sum / spanWins;
    let varSum = 0;
    for (let k = 0; k < spanWins; k++) {
      const d = winDb[w + k] - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / spanWins);
    if (std < bestStd) {
      bestStd = std;
      bestStartW = w;
      bestMean = mean;
    }
  }

  return {
    startSec: bestStartW * winSec,
    durSec,
    meanDb: bestMean,
    stdDb: bestStd,
  };
}

const plateauSpecs = [
  { name: 'engine_idle', minDb: -35.5, maxDb: -31.5, minSec: 16, maxSec: 56, loopSec: 4.0 },
  { name: 'engine_mid', minDb: -24.5, maxDb: -21.0, minSec: 64, maxSec: 128, loopSec: 4.0 },
  { name: 'engine_high', minDb: -16.0, maxDb: -13.0, minSec: 136, maxSec: 171, loopSec: 4.0 },
];

for (const p of plateauSpecs) {
  const found = findBestSteadyPlateau(p.minDb, p.maxDb, p.minSec, p.maxSec, p.loopSec + 0.35);
  const looped = makeSeamlessLoop(enginePcm, 1, SAMPLE_RATE, found.startSec, p.loopSec, 0.22);
  const normalized = normalizeRms(looped, -16.0);
  const outPath = path.join(publicSoundsDir, `${p.name}.ogg`);
  encodeOgg(normalized, outPath, 1, SAMPLE_RATE, 5);
  const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(
    `  [${p.name}.ogg]   ${found.startSec.toFixed(2)}s .. ${(found.startSec + p.loopSec).toFixed(2)}s (${p.loopSec.toFixed(1)}s loop) | rawRMS=${found.meanDb.toFixed(1)} dB (std=${found.stdDb.toFixed(2)} dB) -> norm=-16.0 dB (${kb} KB)`
  );
}

// ============================================================================
// PART 2: Trim & Build Seamless Crossfaded Loops / One-Shots for Terrain & Mechanical SFX
// ============================================================================
console.log('\n=== Preparing Terrain, Water, Mechanical & Ambience Loops ===');

function findRichestWindow(samples, channels, sr, durSec) {
  const totalSecLocal = samples.length / channels / sr;
  if (totalSecLocal <= durSec + 0.6) return 0.05;
  const stepFrames = Math.floor(0.5 * sr);
  const winLenFrames = Math.floor(durSec * sr);
  let bestStart = 0;
  let bestScore = -Infinity;

  for (let f = Math.floor(0.2 * sr); f + winLenFrames + Math.floor(0.3 * sr) < samples.length / channels; f += stepFrames) {
    // Prefer steady continuous energy (high median/mean minus spikes)
    let sumSq = 0;
    const subBins = 8;
    const binLen = Math.floor(winLenFrames / subBins);
    let minBinRms = Infinity;
    for (let b = 0; b < subBins; b++) {
      let bSq = 0;
      const bs = (f + b * binLen) * channels;
      for (let i = 0; i < binLen * channels; i++) bSq += samples[bs + i] * samples[bs + i];
      const bRms = Math.sqrt(bSq / (binLen * channels));
      if (bRms < minBinRms) minBinRms = bRms;
      sumSq += bSq;
    }
    const avgRms = Math.sqrt(sumSq / (winLenFrames * channels));
    // High minimum bin RMS ensures no silent gaps inside the loop!
    const score = minBinRms * 0.7 + avgRms * 0.3;
    if (score > bestScore) {
      bestScore = score;
      bestStart = f;
    }
  }
  return bestStart / sr;
}

// Seamless loops: tire_dirt, tire_mud, water_wade, countryside_ambience
const loopFiles = [
  { inFile: 'tire_dirt.mp3', outFile: 'tire_dirt.ogg', channels: 1, loopSec: 5.2, fadeSec: 0.25, targetDb: -16.5 },
  { inFile: 'tire_mud.mp3', outFile: 'tire_mud.ogg', channels: 1, loopSec: 5.5, fadeSec: 0.25, targetDb: -16.5 },
  { inFile: 'water_wade.mp3', outFile: 'water_wade.ogg', channels: 1, loopSec: 0.74, fadeSec: 0.16, targetDb: -16.0 },
  { inFile: 'countryside_ambience.mp3', outFile: 'countryside_ambience.ogg', channels: 2, loopSec: 18.0, fadeSec: 0.65, targetDb: -24.0 },
];

for (const lf of loopFiles) {
  const pcm = decodePcm(path.join(rawSoundsDir, lf.inFile), lf.channels, SAMPLE_RATE);
  const bestStart = findRichestWindow(pcm, lf.channels, SAMPLE_RATE, lf.loopSec + lf.fadeSec);
  const looped = makeSeamlessLoop(pcm, lf.channels, SAMPLE_RATE, bestStart, lf.loopSec, lf.fadeSec);
  const norm = normalizeRms(looped, lf.targetDb);
  const outPath = path.join(publicSoundsDir, lf.outFile);
  encodeOgg(norm, outPath, lf.channels, SAMPLE_RATE, 5);
  const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(
    `  [${lf.outFile.padEnd(24)}] start=${bestStart.toFixed(2)}s, dur=${lf.loopSec.toFixed(2)}s, ch=${lf.channels} -> norm=${lf.targetDb} dB (${kb} KB)`
  );
}

// One-shots: transfer_clunk, suspension_creak (trimmed of MP3 padding + normalized)
const oneShots = [
  { inFile: 'transfer_clunk.mp3', outFile: 'transfer_clunk.ogg', targetDb: -14.0, maxDurSec: 0.4 },
  { inFile: 'suspension_creak.mp3', outFile: 'suspension_creak.ogg', targetDb: -18.0, maxDurSec: 1.6 },
];

for (const os of oneShots) {
  const pcm = decodePcm(path.join(rawSoundsDir, os.inFile), 1, SAMPLE_RATE);
  let trimmed = trimSilence(pcm, 1, SAMPLE_RATE, 0.008, 4, 25);
  const maxSamples = Math.floor(os.maxDurSec * SAMPLE_RATE);
  if (trimmed.length > maxSamples) {
    trimmed = trimmed.slice(0, maxSamples);
    const fadeOut = Math.floor(0.08 * SAMPLE_RATE);
    for (let i = 0; i < fadeOut; i++) trimmed[trimmed.length - fadeOut + i] *= 1 - i / fadeOut;
  }
  const norm = normalizeRms(trimmed, os.targetDb);
  const outPath = path.join(publicSoundsDir, os.outFile);
  encodeOgg(norm, outPath, 1, SAMPLE_RATE, 5);
  const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(
    `  [${os.outFile.padEnd(24)}] one-shot dur=${(trimmed.length / SAMPLE_RATE).toFixed(2)}s -> norm=${os.targetDb} dB (${kb} KB)`
  );
}

console.log('\nAudio preparation complete! Total duration analyzed:', totalSec.toFixed(1) + 's');
