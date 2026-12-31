import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import * as rootApi from '../src/index.mjs';
import {
  AUDIO_MIX_TRACK_ID,
  DEFAULT_DUCK_UNDER_SPEECH_DB,
  DEFAULT_LYRIA_MODEL,
  DEFAULT_MUSIC_LUFS,
  DEFAULT_RUIDO_STEM_GAIN,
  DEFAULT_SPEECH_MUSIC_LUFS,
  RUIDO_CUES,
  RUIDO_EMPHASES,
  RUIDO_TIMBRES,
  buildDuckingVolumeExpression,
  collectUiSfxEvents,
  computeMusicCacheKey,
  generateMusicBed,
  generateUiSfx,
  measureSegmentRmsDb,
  mixTimelineAudio,
  muxAudioIntoVideo,
  prepareMusicBed,
  renderRuidoCuesToWav,
  renderTimelineSoundtrack,
  resolveSpeechWindows,
} from '../src/audio-mix.mjs';
import {
  DEFAULT_LOUDNESS_BOUNDS,
  encodePcm16Wav,
  measureLoudness,
  probeAudio,
  reviewNarration,
} from '../src/narration.mjs';
import { extractPcm16SamplesStereo, probeVideo } from '../src/internal/media.mjs';
import { renderTimeline } from '../src/render-timeline.mjs';
import { reviewVideo } from '../src/review-video.mjs';
import { compileTimeline, validateTimeline } from '../src/timeline.mjs';

const exec = promisify(execFile);

async function runFfmpeg(args) {
  await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    timeout: 60000,
    maxBuffer: 10e6,
  });
}

function makeStereoSinePcm16({ duration = 1.5, sampleRate = 48000, freqL = 220, freqR = 330, amplitude = 0.22 } = {}) {
  const frames = Math.round(duration * sampleRate);
  const pcm = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i += 1) {
    const l = Math.sin((2 * Math.PI * freqL * i) / sampleRate) * amplitude;
    const r = Math.sin((2 * Math.PI * freqR * i) / sampleRate) * amplitude;
    pcm.writeInt16LE(Math.round(l * 32767), i * 4);
    pcm.writeInt16LE(Math.round(r * 32767), i * 4 + 2);
  }
  return pcm;
}

function makeInteractiveTimeline({ video = 'demo.mp4', duration = 5.0, fps = 30 } = {}) {
  const eventTrack = {
    version: 1,
    captureMode: 'headless',
    viewport: { width: 320, height: 180, deviceScaleFactor: 1 },
    video: { file: video, width: 320, height: 180, fps, duration, frames: Math.round(duration * fps) },
    events: [
      { t: 0.0, type: 'pointermove', x: 80, y: 60 },
      { t: 0.6, type: 'pointerdown', x: 120, y: 80, button: 'left' },
      { t: 0.7, type: 'pointerup', x: 120, y: 80, button: 'left' },
      { t: 2.1, type: 'key', key: 'k', modifiers: ['Meta'], action: 'press', duration: 0.4 },
      { t: 3.6, type: 'pointerdown', x: 220, y: 120, button: 'right' },
      { t: 3.7, type: 'pointerup', x: 220, y: 120, button: 'right' },
    ],
  };

  return compileTimeline({
    take: { video, eventTrack: 'event-track.json' },
    eventTrack,
    recipe: {
      stage: {
        width: 400,
        height: 240,
        padding: 30,
        background: { type: 'solid', color: '#0f172a' },
      },
      window: { frame: 'none', width: 320, height: 180 },
      camera: { outputWidth: 320, outputHeight: 180 },
      outputs: ['web-loop'],
    },
  });
}

test('audio-mix exports cleanly from subpath ./audio-mix and root src/index.mjs', async () => {
  const subpath = await import('screen-kit/audio-mix');
  assert.equal(subpath.generateUiSfx, generateUiSfx);
  assert.equal(subpath.generateMusicBed, generateMusicBed);
  assert.equal(subpath.mixTimelineAudio, mixTimelineAudio);
  assert.equal(rootApi.generateUiSfx, generateUiSfx);
  assert.equal(rootApi.generateMusicBed, generateMusicBed);
  assert.equal(rootApi.mixTimelineAudio, mixTimelineAudio);
  assert.equal(rootApi.prepareMusicBed, prepareMusicBed);
  assert.equal(rootApi.muxAudioIntoVideo, muxAudioIntoVideo);
  assert.equal(DEFAULT_MUSIC_LUFS, -18);
  assert.equal(DEFAULT_SPEECH_MUSIC_LUFS, -30);
  assert.equal(DEFAULT_DUCK_UNDER_SPEECH_DB, -10);
});

test('procedural UI SFX synthesis and strict timestamp placement at overlays.ripples and overlays.keystrokes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-sfx-'));
  try {
    const sfx = await generateUiSfx({ outDir: join(dir, 'sfx') });
    await access(sfx.clickFile);
    await access(sfx.secondaryClickFile);
    await access(sfx.keystrokeFile);

    const clickProbe = await probeAudio(sfx.clickFile);
    const keyProbe = await probeAudio(sfx.keystrokeFile);
    assert.equal(clickProbe.hasAudio, true);
    assert.equal(clickProbe.channels, 2);
    assert.equal(clickProbe.sampleRate, 48000);
    assert.ok(clickProbe.duration >= 0.03 && clickProbe.duration <= 0.08);
    assert.equal(keyProbe.hasAudio, true);
    assert.ok(keyProbe.duration >= 0.03 && keyProbe.duration <= 0.08);

    const timeline = makeInteractiveTimeline({ duration: 5.0 });
    // Ripples at 0.6s (left) & 3.6s (right); keystroke at 2.1s (⌘K)
    const events = collectUiSfxEvents(timeline);
    assert.deepEqual(
      events.map((e) => ({ kind: e.kind, variant: e.variant, t: e.t })),
      [
        { kind: 'click', variant: 'click', t: 0.6 },
        { kind: 'keystroke', variant: 'keystroke', t: 2.1 },
        { kind: 'click', variant: 'secondaryClick', t: 3.6 },
      ]
    );

    const sfxMixFile = join(dir, 'sfx-only.wav');
    const mixResult = await mixTimelineAudio({
      timeline,
      sfx: true,
      outFile: sfxMixFile,
    });

    assert.equal(mixResult.ok, true, JSON.stringify(mixResult.loudnessIssues));
    assert.equal(mixResult.sfx.count, 3);
    assert.equal(mixResult.sfx.clicks, 2);
    assert.equal(mixResult.sfx.keystrokes, 1);
    assert.ok(mixResult.loudness.truePeakDbfs <= DEFAULT_LOUDNESS_BOUNDS.maxTruePeakDbfs);
    assert.equal(validateTimeline(mixResult.timeline).ok, true);

    // Verify acoustic energy exists strictly at ripple/keystroke timestamps and silence elsewhere
    const rmsSilentBefore = await measureSegmentRmsDb(sfxMixFile, 0.05, 0.45);
    const rmsClick1 = await measureSegmentRmsDb(sfxMixFile, 0.58, 0.68);
    const rmsSilentMid = await measureSegmentRmsDb(sfxMixFile, 1.0, 1.8);
    const rmsKeystroke = await measureSegmentRmsDb(sfxMixFile, 2.08, 2.18);
    const rmsSilentLate = await measureSegmentRmsDb(sfxMixFile, 2.5, 3.3);
    const rmsClick2 = await measureSegmentRmsDb(sfxMixFile, 3.58, 3.68);

    assert.equal(rmsSilentBefore, -Infinity);
    assert.equal(rmsSilentMid, -Infinity);
    assert.equal(rmsSilentLate, -Infinity);
    assert.ok(rmsClick1 > -40 && rmsClick1 < -10, `expected subtle click transient, got ${rmsClick1} dBFS`);
    assert.ok(rmsKeystroke > -42 && rmsKeystroke < -10, `expected subtle keystroke transient, got ${rmsKeystroke} dBFS`);
    assert.ok(rmsClick2 > -42 && rmsClick2 < -10, `expected subtle right-click transient, got ${rmsClick2} dBFS`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('prepareMusicBed loops short music, trims long music, calibrates loudness, and applies smooth fade-in/fade-out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-music-loop-'));
  try {
    const shortLoopSrc = join(dir, 'short-0.8s.wav');
    const longSrc = join(dir, 'long-7s.wav');

    await Promise.all([
      runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.8:sample_rate=48000',
        '-af', 'volume=-6dB',
        '-c:a', 'pcm_s16le',
        shortLoopSrc,
      ]),
      runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=260:duration=7.0:sample_rate=48000',
        '-af', 'volume=-3dB',
        '-c:a', 'pcm_s16le',
        longSrc,
      ]),
    ]);

    // 1. Short 0.8s bed seamlessly looped to 4.0s with 0.5s fade-in and 0.7s fade-out
    const loopedOut = join(dir, 'looped-4s.wav');
    const looped = await prepareMusicBed({
      src: shortLoopSrc,
      outputFile: loopedOut,
      duration: 4.0,
      fadeIn: 0.5,
      fadeOut: 0.7,
      targetLufs: -18,
    });
    assert.equal(looped.looped, true);
    assert.equal(looped.trimmed, false);
    assert.ok(Math.abs(looped.duration - 4.0) < 0.05);

    const startFadeRms = await measureSegmentRmsDb(loopedOut, 0.0, 0.15);
    const steadyMidRms = await measureSegmentRmsDb(loopedOut, 1.2, 2.8);
    const endFadeRms = await measureSegmentRmsDb(loopedOut, 3.82, 4.0);
    assert.ok(startFadeRms < steadyMidRms - 8, `expected fade-in start (${startFadeRms}) < steady (${steadyMidRms})`);
    assert.ok(endFadeRms < steadyMidRms - 8, `expected fade-out end (${endFadeRms}) < steady (${steadyMidRms})`);

    const loopedLoudness = await measureLoudness(loopedOut);
    assert.ok(
      loopedLoudness.integratedLufs >= -21 && loopedLoudness.integratedLufs <= -16,
      `expected ~-18 LUFS bed, got ${loopedLoudness.integratedLufs}`
    );

    // 2. Long 7.0s bed trimmed cleanly to 2.5s
    const trimmedOut = join(dir, 'trimmed-2.5s.wav');
    const trimmed = await prepareMusicBed({
      src: longSrc,
      outputFile: trimmedOut,
      duration: 2.5,
      fadeIn: 0.3,
      fadeOut: 0.4,
    });
    assert.equal(trimmed.looped, false);
    assert.equal(trimmed.trimmed, true);
    assert.ok(Math.abs(trimmed.duration - 2.5) < 0.05);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('automatic voice ducking (envelope and sidechain) attenuates music under speech, recovers in silent gaps, and passes ebur128 + reviewVideo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-ducking-'));
  try {
    const musicSrc = join(dir, 'music-bed.wav');
    const speechStep0 = join(dir, 'speech-0.wav');
    const speechStep1 = join(dir, 'speech-1.wav');
    const demoVideo = join(dir, 'clean-video.mp4');

    // Music at 180 Hz, voice clips at 520 Hz (+6 dB ~ -15.7 LUFS)
    await Promise.all([
      runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=180:duration=2.0:sample_rate=48000',
        '-c:a', 'pcm_s16le',
        musicSrc,
      ]),
      runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1.2:sample_rate=24000',
        '-af', 'volume=+6dB',
        '-c:a', 'pcm_s16le',
        speechStep0,
      ]),
      runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1.1:sample_rate=24000',
        '-af', 'volume=+6dB',
        '-c:a', 'pcm_s16le',
        speechStep1,
      ]),
      runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=6.0',
        '-pix_fmt', 'yuv420p', '-c:v', 'libx264',
        demoVideo,
      ]),
    ]);

    // Timeline 6.0s:
    // - [0.0..1.0): silent gap (music unducked ~ -18 LUFS)
    // - [1.0..2.2]: speech 0 (music ducked by -10 dB)
    // - [2.2..4.2]: 2.0s silent gap (music smoothly recovers to ~ -18 LUFS!)
    // - [4.2..5.3]: speech 1 (music ducked by -10 dB again)
    const timeline = makeInteractiveTimeline({ video: demoVideo, duration: 6.0 });
    timeline.steps = [
      { t: 0.8, index: 0, label: 'Explain palette' },
      { t: 4.0, index: 1, label: 'Trigger shortcut' },
    ];
    timeline.audio.tracks = [
      { id: 'narr-0', kind: 'narration', src: speechStep0, start: 1.0, volume: 1 },
      { id: 'narr-1', kind: 'narration', src: speechStep1, start: 4.2, volume: 1 },
    ];
    timeline.overlays.captions = {
      enabled: true,
      tracks: [
        {
          language: 'en',
          cues: [
            { start: 1.0, end: 2.2, text: 'Inspect the node.' },
            { start: 4.2, end: 5.3, text: 'Open quick actions.' },
          ],
        },
      ],
    };

    const windows = await resolveSpeechWindows({ timeline, totalDuration: 6.0 });
    assert.deepEqual(windows, [
      { start: 1.0, end: 2.2, duration: 1.2 },
      { start: 4.2, end: 5.3, duration: 1.1 },
    ]);
    const expr = buildDuckingVolumeExpression(windows, { duckDb: -10, attack: 0.18, release: 0.4 });
    assert.match(expr, /pow\(10,\(-10\*/);

    // 1. Envelope ducking + UI SFX + mux into MP4
    const envOutDir = join(dir, 'mix-envelope');
    const muxedMp4 = join(dir, 'demo-mixed.mp4');
    const envMix = await mixTimelineAudio({
      timeline,
      music: { src: musicSrc, fadeIn: 0.25, fadeOut: 0.35, targetLufs: -18 },
      sfx: true,
      outDir: envOutDir,
      duckUnderSpeechDb: -10,
      duckAttack: 0.18,
      duckRelease: 0.4,
      duckingMode: 'envelope',
      keepStems: true,
      videoFile: demoVideo,
      muxOutFile: muxedMp4,
    });

    assert.equal(envMix.ok, true, JSON.stringify(envMix.loudnessIssues));
    assert.equal(envMix.ducking.applied, true);
    assert.equal(envMix.ducking.mode, 'envelope');

    // Measure music stem RMS strictly during speech [1.15..2.05] vs silent gap [2.8..3.8]
    const musicStem = envMix.music.stemFile;
    const speechMusicRms = await measureSegmentRmsDb(musicStem, 1.15, 2.05);
    const gapMusicRms = await measureSegmentRmsDb(musicStem, 2.8, 3.8);
    const secondSpeechMusicRms = await measureSegmentRmsDb(musicStem, 4.35, 5.15);

    assert.ok(
      gapMusicRms - speechMusicRms >= 8.5 && gapMusicRms - speechMusicRms <= 11.5,
      `expected ~10 dB ducking attenuation in speech 0, got gap=${gapMusicRms} dB vs speech=${speechMusicRms} dB`
    );
    assert.ok(
      gapMusicRms - secondSpeechMusicRms >= 8.5,
      `expected ~10 dB ducking attenuation in speech 1, got gap=${gapMusicRms} dB vs speech=${secondSpeechMusicRms} dB`
    );

    // Verify ebur128 loudness bounds on mixed audio & updated timeline via reviewNarration + reviewVideo
    assert.equal(envMix.loudness.isSilent, false);
    assert.ok(
      envMix.loudness.integratedLufs >= DEFAULT_LOUDNESS_BOUNDS.minLufs &&
        envMix.loudness.integratedLufs <= DEFAULT_LOUDNESS_BOUNDS.maxLufs,
      `mixed LUFS out of bounds: ${envMix.loudness.integratedLufs}`
    );
    assert.ok(
      envMix.loudness.truePeakDbfs <= DEFAULT_LOUDNESS_BOUNDS.maxTruePeakDbfs,
      `true peak exceeded ceiling: ${envMix.loudness.truePeakDbfs}`
    );

    const narrCheck = await reviewNarration({ timeline: envMix.timeline });
    assert.equal(narrCheck.ok, true, JSON.stringify(narrCheck.findings, null, 2));

    const videoCheck = await reviewVideo({
      video: muxedMp4,
      timeline: envMix.timeline,
    });
    assert.equal(videoCheck.ok, true, JSON.stringify(videoCheck.findings, null, 2));
    assert.equal(videoCheck.metrics.audio, true);
    assert.equal(videoCheck.checks.find((c) => c.name === 'audio-loudness')?.ok, true);

    // 2. Sidechain compressor ducking mode (`sidechaincompress`) also attenuates music under speech
    const scOutDir = join(dir, 'mix-sidechain');
    const scMix = await mixTimelineAudio({
      timeline,
      music: { src: musicSrc, fadeIn: 0.2, fadeOut: 0.3, targetLufs: -18 },
      sfx: false,
      outDir: scOutDir,
      duckingMode: 'sidechain',
      duckAttack: 0.02,
      duckRelease: 0.3,
      keepStems: true,
    });
    assert.equal(scMix.ok, true, JSON.stringify(scMix.loudnessIssues));
    assert.equal(scMix.ducking.applied, true);
    assert.equal(scMix.ducking.mode, 'sidechain');

    const scSpeechRms = await measureSegmentRmsDb(scMix.music.stemFile, 1.2, 2.1);
    const scGapRms = await measureSegmentRmsDb(scMix.music.stemFile, 2.8, 3.8);
    assert.ok(
      scGapRms - scSpeechRms >= 5.0,
      `expected sidechaincompress to duck music during speech, got gap=${scGapRms} dB vs speech=${scSpeechRms} dB`
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Google Lyria opt-in music bed generation enforces x-goog-api-key header, prompt-hash cache, missing-key rejection, and never runs implicitly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-lyria-'));
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevGoogle = process.env.GOOGLE_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;

  try {
    const cacheDir = join(dir, 'lyria-cache');

    // 1. Missing API key rejects cleanly with zero network calls
    let unauthenticatedFetchCalled = false;
    await assert.rejects(
      () =>
        generateMusicBed({
          prompt: 'Minimal warm electronic ambient pulse',
          cacheDir,
          fetchImpl: async () => {
            unauthenticatedFetchCalled = true;
            throw Error('fetch should not run without credentials');
          },
        }),
      /GEMINI_API_KEY/i
    );
    assert.equal(unauthenticatedFetchCalled, false);

    // 2. Passing prompt without explicit provider='lyria' in mixTimelineAudio rejects (never implicit)
    const timeline = makeInteractiveTimeline({ duration: 2.0 });
    await assert.rejects(
      () =>
        mixTimelineAudio({
          timeline,
          music: { prompt: 'Accidental cloud call' },
          outFile: join(dir, 'blocked.wav'),
        }),
      /opt-in/i
    );

    // 3. Mocked Lyria API call verifies x-goog-api-key header, no key in URL, PCM decoding, and cache reuse
    const pcmStereo = makeStereoSinePcm16({ duration: 2.5, sampleRate: 48000, amplitude: 0.2 });
    let fetchCalls = 0;
    let lastUrl = '';
    let lastHeaders = null;
    let lastBody = null;

    const mockFetch = async (url, init) => {
      fetchCalls += 1;
      lastUrl = url;
      lastHeaders = init.headers;
      lastBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'audio/L16;codec=pcm;rate=48000;channels=2',
                      data: pcmStereo.toString('base64'),
                    },
                  },
                ],
              },
            },
          ],
        }),
      };
    };

    const firstGen = await generateMusicBed({
      prompt: 'Soft modern ambient marimba and synth pad',
      bpm: 96,
      duration: 2.5,
      cacheDir,
      outputFile: join(dir, 'bed-first.wav'),
      apiKey: 'lyria-secret-test-key',
      fetchImpl: mockFetch,
    });

    assert.equal(fetchCalls, 1);
    assert.equal(firstGen.cached, false);
    assert.equal(firstGen.provider, 'lyria');
    assert.equal(firstGen.model, DEFAULT_LYRIA_MODEL);
    assert.doesNotMatch(lastUrl, /key=/i);
    assert.doesNotMatch(lastUrl, /lyria-secret-test-key/);
    assert.equal(lastHeaders['x-goog-api-key'], 'lyria-secret-test-key');
    assert.match(lastBody.contents[0].parts[0].text, /96 BPM/);
    assert.equal(
      firstGen.cacheKey,
      computeMusicCacheKey({
        prompt: 'Soft modern ambient marimba and synth pad',
        bpm: 96,
        duration: 2.5,
      })
    );

    const firstProbed = await probeAudio(firstGen.file);
    assert.equal(firstProbed.hasAudio, true);
    assert.equal(firstProbed.sampleRate, 48000);
    assert.equal(firstProbed.channels, 2);
    assert.ok(Math.abs(firstProbed.duration - 2.5) < 0.05);

    // Second call with identical prompt + params hits cache (`cached: true`), zero additional fetch calls!
    const secondGen = await generateMusicBed({
      prompt: '  Soft modern ambient marimba and synth pad  ',
      bpm: 96,
      duration: 2.5,
      cacheDir,
      outputFile: join(dir, 'bed-second.wav'),
      fetchImpl: async () => {
        throw Error('should have served from cache without calling fetchImpl');
      },
    });
    assert.equal(secondGen.cached, true);
    assert.equal(secondGen.cacheKey, firstGen.cacheKey);
    assert.equal(fetchCalls, 1);

    // Also works seamlessly inside mixTimelineAudio when provider: 'lyria' is explicitly passed
    const wavPayload = encodePcm16Wav(pcmStereo, { sampleRate: 48000, channels: 2 });
    const lyriaMix = await mixTimelineAudio({
      timeline,
      music: {
        provider: 'lyria',
        prompt: 'Bright clean plucked synth loop',
        cacheDir,
        apiKey: 'lyria-secret-test-key',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            output_audio: { mimeType: 'audio/wav', data: wavPayload.toString('base64') },
          }),
        }),
      },
      sfx: true,
      outFile: join(dir, 'lyria-mixed.wav'),
    });

    assert.equal(lyriaMix.ok, true, JSON.stringify(lyriaMix.loudnessIssues));
    assert.equal(lyriaMix.music.provider, 'lyria');
    assert.equal(lyriaMix.music.cached, false);
  } finally {
    if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
    if (prevGoogle !== undefined) process.env.GOOGLE_API_KEY = prevGoogle;
    await rm(dir, { recursive: true, force: true });
  }
});

test('mixTimelineAudio defaults music bed to quiet -30 LUFS under narration while keeping music-only videos at -18 LUFS', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-speech-music-lufs-'));
  try {
    const musicSrc = join(dir, 'bed.wav');
    const speechSrc = join(dir, 'speech.wav');
    await Promise.all([
      runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=200:duration=4.0:sample_rate=48000',
        '-c:a', 'pcm_s16le', musicSrc,
      ]),
      runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1.2:sample_rate=24000',
        '-af', 'volume=+6dB',
        '-c:a', 'pcm_s16le', speechSrc,
      ]),
    ]);

    // 1. Music-only timeline uses DEFAULT_MUSIC_LUFS (-18 LUFS)
    const silentVisualTimeline = makeInteractiveTimeline({ duration: 4.0 });
    const musicOnlyMix = await mixTimelineAudio({
      timeline: silentVisualTimeline,
      music: musicSrc,
      outDir: join(dir, 'music-only'),
      keepStems: true,
    });
    assert.equal(musicOnlyMix.ok, true);

    // 2. Narrated timeline uses DEFAULT_SPEECH_MUSIC_LUFS (-30 LUFS) when targetLufs/musicLufs is omitted
    const narratedTimeline = makeInteractiveTimeline({ duration: 4.0 });
    narratedTimeline.audio.tracks = [
      { id: 'narr-0', kind: 'narration', src: speechSrc, start: 0.4, volume: 1 },
    ];
    const narratedMix = await mixTimelineAudio({
      timeline: narratedTimeline,
      music: musicSrc,
      outDir: join(dir, 'narrated'),
      keepStems: true,
    });
    assert.equal(narratedMix.ok, true);

    // Compare unducked tail segment [2.4..3.3s] of the music stem: narrated music stem is ~12 dB quieter (-30 vs -18 LUFS)!
    const musicOnlyGapRms = await measureSegmentRmsDb(musicOnlyMix.music.stemFile, 2.4, 3.3);
    const narratedGapRms = await measureSegmentRmsDb(narratedMix.music.stemFile, 2.4, 3.3);
    assert.ok(
      musicOnlyGapRms - narratedGapRms >= 10.5 && musicOnlyGapRms - narratedGapRms <= 13.5,
      `expected ~12 dB quieter default music bed with speech (-30 vs -18 LUFS), got musicOnly=${musicOnlyGapRms} dB vs narrated=${narratedGapRms} dB`
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('mixTimelineAudio emits kind="master" with preserved narrationSegments metadata understood by reviewNarration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-master-track-'));
  try {
    const musicSrc = join(dir, 'music.wav');
    const speechSrc = join(dir, 'speech.wav');
    await Promise.all([
      runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=220:duration=4.0:sample_rate=48000',
        '-c:a', 'pcm_s16le', musicSrc,
      ]),
      runFfmpeg([
        '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1.2:sample_rate=24000',
        '-af', 'volume=+6dB',
        '-c:a', 'pcm_s16le', speechSrc,
      ]),
    ]);

    const timeline = makeInteractiveTimeline({ duration: 4.0 });
    timeline.steps = [
      { t: 0.0, index: 0, label: 'Intro', end: 2.0 },
      { t: 2.0, index: 1, label: 'Outro', end: 4.0 },
    ];
    timeline.audio.tracks = [
      { id: 'narration-en-000', kind: 'narration', src: speechSrc, start: 0.2, volume: 1, language: 'en', stepIndex: 0 },
    ];

    const mixed = await mixTimelineAudio({
      timeline,
      music: musicSrc,
      outFile: join(dir, 'master.wav'),
    });

    assert.equal(mixed.ok, true, JSON.stringify(mixed.loudnessIssues));
    assert.equal(validateTimeline(mixed.timeline).ok, true);
    assert.equal(mixed.timeline.audio.tracks.length, 1);

    const [masterTrack] = mixed.timeline.audio.tracks;
    assert.equal(masterTrack.kind, 'master');
    assert.equal(masterTrack.narrationSegments.length, 1);
    assert.equal(masterTrack.narrationSegments[0].id, 'narration-en-000');
    assert.equal(masterTrack.narrationSegments[0].stepIndex, 0);
    assert.equal(masterTrack.narrationSegments[0].language, 'en');
    assert.equal(masterTrack.narrationSegments[0].start, 0.2);
    assert.ok(Math.abs(masterTrack.narrationSegments[0].duration - 1.2) < 0.05);

    // reviewNarration validates master loudness and step-speech-fit using preserved narrationSegments
    const okReview = await reviewNarration({ timeline: mixed.timeline });
    assert.equal(okReview.ok, true, JSON.stringify(okReview.findings, null, 2));
    assert.equal(okReview.checks.find((c) => c.name === 'audio-loudness')?.ok, true);
    assert.equal(okReview.checks.find((c) => c.name === 'step-speech-fit')?.ok, true);
    assert.equal(okReview.metrics.stepFit.checked, true);
    assert.equal(okReview.metrics.stepFit.segmentsChecked, 1);

    // Preserved narrationSegments also catch step-overflow regressions without raw narration tracks
    const overflowTimeline = structuredClone(mixed.timeline);
    overflowTimeline.audio.tracks[0].narrationSegments[0].end = 2.8;
    overflowTimeline.audio.tracks[0].narrationSegments[0].duration = 2.6;
    const failReview = await reviewNarration({ timeline: overflowTimeline });
    assert.equal(failReview.ok, false);
    assert.equal(failReview.checks.find((c) => c.name === 'step-speech-fit')?.ok, false);

    // resolveSpeechWindows can recover speech windows from kind='master' metadata
    const recoveredWindows = await resolveSpeechWindows({ timeline: mixed.timeline, totalDuration: 4.0 });
    assert.equal(recoveredWindows.length, 1);
    assert.equal(recoveredWindows[0].start, 0.2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Stands in for Chromium: each cue is a 10 ms block at a level of its own, so every sample can be predicted. */
const FAKE_LEVELS = { tap: 0.1, success: 0.9, wood: 1, glass: 0.5, synth: 0.25 };
function fakeCueRenderer({ cues, timbre, sampleRate }) {
  return cues.map(({ cue, volume = 1 }) => {
    const level = (FAKE_LEVELS[cue] ?? 0.2) * FAKE_LEVELS[timbre] * volume;
    const frames = Math.round(0.01 * sampleRate);
    return { left: new Float32Array(frames).fill(level), right: new Float32Array(frames).fill(level / 2) };
  });
}

async function readPcm(file) {
  return extractPcm16SamplesStereo(await readFile(file));
}

/** First sample at or after `from` seconds where either channel passes `threshold`, in frames. */
function onsetFrame(pcm, from, threshold = 0.01) {
  for (let f = Math.round(from * pcm.sampleRate); f < pcm.frameCount; f += 1) {
    if (Math.max(Math.abs(pcm.stereo[f * 2]), Math.abs(pcm.stereo[f * 2 + 1])) > threshold) return f;
  }
  return -1;
}

const near = (actual, expected, tolerance = 1e-3) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected} ± ${tolerance}, got ${actual}`);

test('ruido cues land on their exact sample at a fixed gain that no louder cue changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-ruido-'));
  try {
    const render = (name, cues, options = {}) =>
      renderRuidoCuesToWav({
        cues, duration: 1, gain: 1, outputFile: join(dir, name), cueRenderer: fakeCueRenderer, ...options,
      });

    const quiet = await render('quiet.wav', [{ t: 0.12345, cue: 'tap' }]);
    const both = await render('both.wav', [
      { t: 0.7, cue: 'success', emphasis: 'normal' },
      { t: 0.12345, cue: 'tap' },
      { t: 1, cue: 'tap' },
    ]);
    const quietPcm = await readPcm(quiet.file);
    const bothPcm = await readPcm(both.file);
    assert.equal(bothPcm.frameCount, 48000);
    assert.equal(onsetFrame(bothPcm, 0), Math.round(0.12345 * 48000));
    assert.equal(onsetFrame(bothPcm, 0.5), Math.round(0.7 * 48000));
    const at = Math.round(0.125 * 48000) * 2;
    near(quietPcm.stereo[at], 0.1);
    assert.equal(bothPcm.stereo[at], quietPcm.stereo[at]);
    near(bothPcm.stereo[at + 1], 0.05);

    // The cue at the very end of the film is left out; the report follows time order.
    assert.equal(both.cueCount, 2);
    assert.deepEqual(both.cuesReport, [
      { t: 0.12345, cue: 'tap', emphasis: 'subtle', seconds: 0.01, onsetMs: 0, peakDb: -20 },
      { t: 0.7, cue: 'success', emphasis: 'normal', seconds: 0.01, onsetMs: 0, peakDb: -0.92 },
    ]);
    assert.deepEqual(
      { ...both, file: null, cuesReport: null },
      { file: null, duration: 1, sampleRate: 48000, channels: 2, timbre: 'wood', cueCount: 2, cuesReport: null, peakDb: -0.92 }
    );

    // Overlapping loud cues are held at the ceiling instead of wrapping around.
    const loud = await render('loud.wav', [{ t: 0.5, cue: 'success' }, { t: 0.5, cue: 'success' }]);
    near((await readPcm(loud.file)).stereo[24000 * 2], 0.98);

    // No cues: silence of the right length, and no renderer started.
    const silent = await render('silent.wav', [], { cueRenderer: () => assert.fail('must not render') });
    assert.equal(silent.cueCount, 0);
    assert.equal((await readPcm(silent.file)).frameCount, 48000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collectUiSfxEvents leaves out cues that are malformed or outside the film', () => {
  const cues = [null, { t: -0.1, cue: 'tap' }, { t: Number.NaN, cue: 'tap' }, { cue: 'tap' }, { t: 5, cue: 'tap' }, { t: 0, cue: 'open' }];
  assert.deepEqual(collectUiSfxEvents({ take: { duration: 5 } }, { cues }), [{ t: 0, cue: 'open', kind: 'cue', variant: 'open' }]);
});

test('a cue that rounds past the last sample is left out, and a cut cue reports only what is heard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-ruido-end-'));
  try {
    const render = (cues, cueRenderer) =>
      renderRuidoCuesToWav({ cues, duration: 1, gain: 1, outputFile: join(dir, 'end.wav'), cueRenderer });
    const past = await render([{ t: 0.999995, cue: 'tap' }], fakeCueRenderer);
    assert.deepEqual([past.cueCount, past.cuesReport, past.peakDb], [0, [], -180]);

    // Quiet for 5 ms, then loud: with 5 ms left in the film the loud part is never written.
    const late = ({ sampleRate }) => {
      const pcm = new Float32Array(0.01 * sampleRate).fill(0.9, 0.005 * sampleRate).fill(0.1, 0, 0.005 * sampleRate);
      return [{ left: pcm, right: pcm }];
    };
    const cut = await render([{ t: 0.995, cue: 'tap' }], late);
    assert.deepEqual([cut.cuesReport[0].peakDb, cut.peakDb], [-20, -20]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('renderRuidoCuesToWav names the bad field instead of rendering a wrong sound', async () => {
  const base = { cues: [{ t: 0, cue: 'tap' }], duration: 1, outputFile: '/nonexistent/x.wav', cueRenderer: fakeCueRenderer };
  const rejects = (change, message) => assert.rejects(renderRuidoCuesToWav({ ...base, ...change }), message);
  await rejects({ timbre: 'brass' }, /timbre must be one of wood, glass, synth/);
  await rejects({ cues: [{ t: 0, cue: 'hover' }] }, /cues\[0\]\.cue must be one of/);
  await rejects({ cues: [{ t: -1, cue: 'tap' }] }, /cues\[0\]\.t must be/);
  await rejects({ cues: [{ t: 0, cue: 'tap', emphasis: 'loud' }] }, /cues\[0\]\.emphasis must be/);
  await rejects({ cues: [{ t: 0, cue: 'tap', pan: Number.NaN }] }, /cues\[0\]\.pan must be/);
  await rejects({ cueRenderer: () => [] }, /returned 0 buffers for 1 cues/);
});

test('mixTimelineAudio uses audio.cues over procedural SFX, under narration, and keeps them for review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-ruido-mix-'));
  try {
    const timeline = makeInteractiveTimeline({ duration: 3 });
    timeline.audio.cues = [{ t: 0.4, cue: 'tap' }, { t: 2.5, cue: 'success' }];
    timeline.audio.timbre = 'glass';
    assert.deepEqual(
      collectUiSfxEvents(timeline).map(({ kind, variant, t }) => ({ kind, variant, t })),
      [{ kind: 'cue', variant: 'tap', t: 0.4 }, { kind: 'cue', variant: 'success', t: 2.5 }]
    );

    const mixed = await mixTimelineAudio({ timeline, outFile: join(dir, 'cues.wav'), cueRenderer: fakeCueRenderer });
    assert.equal(mixed.sfx.count, 2);
    assert.equal(mixed.sfx.clicks, 0);
    assert.equal(mixed.sfx.timbre, 'glass');
    const pcm = await readPcm(mixed.file);
    // The master limiter must not move a cue off its time.
    near(onsetFrame(pcm, 0), 0.4 * 48000, 2);
    near(pcm.stereo[Math.round(0.405 * 48000) * 2], 0.1 * 0.5 * DEFAULT_RUIDO_STEM_GAIN, 0.005);
    assert.deepEqual(mixed.timeline.audio.cues, timeline.audio.cues);
    assert.equal(mixed.timeline.audio.timbre, 'glass');
    assert.equal(mixed.timeline.audio.tracks[0].kind, 'sfx');

    // The finished mix is not given its cues a second time, and cannot change timbre any more.
    const again = { timeline: mixed.timeline, outputFile: join(dir, 'again.wav'), cueRenderer: () => assert.fail('cues rendered twice') };
    const replayed = await readPcm((await renderTimelineSoundtrack(again)).file);
    near(replayed.stereo[Math.round(0.405 * 48000) * 2], 0.05 * DEFAULT_RUIDO_STEM_GAIN, 0.005);
    for (const change of [{ timbre: 'wood' }, { cues: [] }, { gain: 1 }, { seed: 7 }]) {
      await assert.rejects(renderTimelineSoundtrack({ ...again, ...change }), new RegExp(`finished mix \\(track "${AUDIO_MIX_TRACK_ID}"\\)`));
    }

    // Options win over the timeline; an empty list brings the procedural clicks back.
    const other = await mixTimelineAudio({
      timeline, cues: [{ t: 1, cue: 'open' }], timbre: 'synth', outFile: join(dir, 'other.wav'), cueRenderer: fakeCueRenderer,
    });
    assert.deepEqual([other.sfx.count, other.sfx.timbre], [1, 'synth']);
    const legacy = await mixTimelineAudio({ timeline, cues: [], sfx: true, outFile: join(dir, 'legacy.wav') });
    assert.deepEqual([legacy.sfx.clicks, legacy.sfx.keystrokes, legacy.timeline.audio.cues], [1, 1, undefined]);

    // With narration: one master track with both the speech and the cue in it.
    const speech = join(dir, 'speech.wav');
    await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=520:duration=1:sample_rate=24000', '-c:a', 'pcm_s16le', speech]);
    timeline.audio.tracks = [{ id: 'n', kind: 'narration', src: speech, start: 1, volume: 1 }];
    const master = await mixTimelineAudio({ timeline, outFile: join(dir, 'master.wav'), cueRenderer: fakeCueRenderer });
    assert.equal(master.timeline.audio.tracks[0].kind, 'master');
    const masterPcm = await readPcm(master.file);
    near(onsetFrame(masterPcm, 0), 0.4 * 48000, 2);
    near(onsetFrame(masterPcm, 0.6), 1 * 48000, 50);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** MD5 of every encoded video packet: equal hashes mean the picture was copied, not encoded again. */
async function pictureHash(file) {
  const { stdout } = await exec('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'streamhash', '-']);
  return stdout.trim();
}

test('rescore swaps the soundtrack of a silent picture without touching its frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-rescore-'));
  try {
    const silent = join(dir, 'film.silent.mp4');
    // Longer than the timeline: the sound is padded, the picture is never cut.
    await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=2.1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', silent]);
    const track = join(dir, 'music.wav');
    await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=300:duration=0.5:sample_rate=48000', '-c:a', 'pcm_s16le', track]);
    const timeline = makeInteractiveTimeline({ duration: 2 });
    timeline.audio.cues = [{ t: 0.5, cue: 'success' }];
    timeline.audio.tracks = [{ id: 'bed', kind: 'music', src: track, start: 1.2, volume: 1 }];

    const peaks = {};
    for (const timbre of ['wood', 'synth']) {
      const out = join(dir, `film-${timbre}.mp4`);
      const result = await renderTimeline({ timeline, rescore: { video: silent, out, timbre }, cueRenderer: fakeCueRenderer });
      assert.equal(result.timbre, timbre);
      const [record] = result.outputs;
      assert.deepEqual([record.file, record.audio, record.frames, record.codec], [out, true, 63, 'h264']);
      assert.equal(await pictureHash(out), await pictureHash(silent));
      peaks[timbre] = await measureSegmentRmsDb(out, 0.48, 0.53);
      assert.ok((await measureSegmentRmsDb(out, 1.3, 1.6)) > -30, 'the music track is in the mix');
      assert.ok((await measureSegmentRmsDb(out, 0.7, 1.1)) < -60, 'silence between cue and track');
    }
    assert.ok(peaks.wood - peaks.synth > 3, JSON.stringify(peaks));
    assert.equal((await probeVideo(silent)).audio, false);

    const rescore = { video: silent, out: silent };
    await assert.rejects(renderTimeline({ timeline, rescore }), /must differ/);

    // Refused before any sound is made: a codec the container cannot hold, and an aborted run.
    const cueRenderer = () => assert.fail('must not synthesize');
    await assert.rejects(
      renderTimeline({ timeline, rescore: { video: silent, out: join(dir, 'x.webm') }, cueRenderer }),
      /h264.*\.webm/
    );
    const signal = AbortSignal.abort(Error('stopped by the caller'));
    await assert.rejects(renderTimeline({ timeline, rescore, cueRenderer, signal }), /stopped by the caller/);

    // The browser the caller chose also renders the cues.
    let chosen;
    await renderTimeline({
      timeline,
      rescore: { video: silent, out: join(dir, 'chosen.mp4') },
      browserExecutable: '/chosen/chromium',
      cueRenderer: (input) => {
        chosen = input.executablePath;
        return fakeCueRenderer(input);
      },
    });
    assert.equal(chosen, '/chosen/chromium');
    timeline.audio = { tracks: [] };
    await assert.rejects(renderTimeline({ timeline, rescore: { video: silent, out: join(dir, 'x.mp4') } }), /Nothing to rescore/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const browserTests = process.env.SCREEN_KIT_BROWSER_TESTS === '1';

test('real ruido in headless Chromium: every cue sounds in every timbre, on time and repeatably', { skip: !browserTests }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-ruido-real-'));
  try {
    const cues = RUIDO_EMPHASES.flatMap((emphasis) => RUIDO_CUES.map((cue) => ({ cue, emphasis })))
      .map((cue, i) => ({ t: 0.25 + i * 4, ...cue, pan: i % 2 ? 0.3 : 0 }));
    const files = await Promise.all(RUIDO_TIMBRES.map(async (timbre) => {
      const run = (name, options) =>
        renderRuidoCuesToWav({ cues, duration: cues.length * 4 + 1, timbre, outputFile: join(dir, `${timbre}-${name}.wav`), ...options });
      const first = await run('a');
      const second = await run('b');
      const bytes = await readFile(first.file);
      assert.ok(bytes.equals(await readFile(second.file)), `${timbre} must repeat exactly`);
      const reseeded = await run('c', { seed: 7 });
      assert.ok(!bytes.equals(await readFile(reseeded.file)), `${timbre} must vary with the seed`);

      const pcm = await readPcm(first.file);
      for (const [i, entry] of first.cuesReport.entries()) {
        assert.ok(entry.peakDb > -32 && entry.peakDb <= -0.5, `${timbre} ${entry.cue} ${entry.emphasis} peaks at ${entry.peakDb} dBFS`);
        assert.ok(entry.onsetMs >= 0 && entry.onsetMs < 20, `${timbre} ${entry.cue} starts ${entry.onsetMs} ms late`);
        const from = cues[i].t - 0.05;
        const heard = onsetFrame(pcm, from, 0.0005 * DEFAULT_RUIDO_STEM_GAIN) / pcm.sampleRate;
        near(heard, cues[i].t + entry.onsetMs / 1000, 0.001);
      }
      return bytes;
    }));
    assert.ok(!files[0].equals(files[1]) && !files[1].equals(files[2]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('renderTimeline muxes cues onto a silent Remotion picture and keeps that picture on request', { skip: !browserTests }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-ruido-render-'));
  try {
    const take = join(dir, 'take.mp4');
    await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', take]);
    const timeline = makeInteractiveTimeline({ video: take, duration: 1 });
    timeline.audio.cues = [{ t: 0.5, cue: 'success' }];

    const outDir = join(dir, 'out');
    const result = await renderTimeline({ timeline, outDir, keepSilent: true });
    const videos = result.outputs.filter((output) => output.role !== 'poster');
    assert.deepEqual(videos.map(({ format, audio, frames }) => ({ format, audio, frames })), [
      { format: 'webm', audio: true, frames: 30 },
      { format: 'mp4', audio: true, frames: 30 },
    ]);
    for (const video of videos) {
      assert.equal(video.silentFile, join(outDir, `web-loop.silent.${video.format}`));
      const silent = await probeVideo(video.silentFile);
      assert.deepEqual([silent.audio, silent.frames], [false, 30]);
      for (const key of ['colorSpace', 'colorPrimaries', 'colorTransfer', 'colorRange']) assert.equal(video[key], silent[key], key);
      assert.equal(await pictureHash(video.file), await pictureHash(video.silentFile));
      assert.ok((await measureSegmentRmsDb(video.file, 0.05, 0.45)) < -60);
      assert.ok((await measureSegmentRmsDb(video.file, 0.5, 0.7)) > -40);
    }

    const out = join(dir, 'glass.mp4');
    const rescored = await renderTimeline({ timeline, rescore: { video: videos[1].silentFile, out, timbre: 'glass' } });
    assert.equal(rescored.outputs[0].frames, 30);
    assert.equal(await pictureHash(out), await pictureHash(videos[1].silentFile));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
