import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureRun, runPipeline, selectedRecipes, stableSerialize, statusRun, hash, VERSION } from '../src/run.mjs';
import { reviewRun } from '../src/review.mjs';

test('invalid sources fail before creating a misleading output directory', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-core-'));
  try {
    await assert.rejects(captureRun({ config: { recipes: { sample: { source: 'imaginary' } } }, cwd, out: join(cwd, 'out') }), /unsupported source/);
    assert.deepEqual(await readdir(cwd), []);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('a real PTY run records input checkpoints and verifiable output provenance', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-core-pty-'));
  try {
    const config = { recipes: { navigation: {
      source: 'terminal', format: 'png', columns: 40, rows: 8,
      command: ['python3', '-u', '-c', 'import os,tty,time; tty.setraw(0); print("\\x1b[2J\\x1b[Hselected alpha",flush=True); os.read(0,3); print("\\r\\nselected beta",flush=True); time.sleep(5)'],
      steps: [{ waitFor: 'selected alpha' }, { key: 'Down' }, { waitFor: 'selected beta' }, { hold: 0.2 }],
    } } };
    const out = join(cwd, 'out');
    const report = await captureRun({ config, cwd, out });
    assert.equal(report.status, 'complete');
    assert.equal(report.recipes.navigation.status, 'complete');
    assert.equal(report.recipes.navigation.checkpoints[0].passed, true);
    assert.equal(report.recipes.navigation.sha256, hash(await readFile(join(out, report.recipes.navigation.file))));
    assert.equal((await reviewRun({ manifest: join(out, 'run.json') })).ok, true);
    assert.equal((await statusRun({ config, cwd, manifest: join(out, 'run.json') })).recipes.navigation.recipeChanged, false);
    config.recipes.navigation.columns = 50;
    assert.equal((await statusRun({ config, cwd, manifest: join(out, 'run.json') })).recipes.navigation.recipeChanged, true);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('failed capture retains a failed manifest instead of a successful artifact entry', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-core-failure-'));
  try {
    const out = join(cwd, 'out');
    await assert.rejects(captureRun({ cwd, out, config: { recipes: { missing: {
      source: 'terminal', command: ['/this/command/does/not/exist'], steps: [{ hold: 0.2 }],
    } } } }), /failed|No such file/i);
    const report = JSON.parse(await readFile(join(out, 'run.json'), 'utf8'));
    assert.equal(report.status, 'failed');
    assert.equal(report.recipes.missing.status, 'failed');
    assert.equal((await reviewRun({ manifest: join(out, 'run.json') })).ok, false);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('raw asciicast captures pass review and reject out-of-order events even when their hash matches', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-core-cast-'));
  try {
    const out = join(cwd, 'out');
    const report = await captureRun({ cwd, out, config: { recipes: { terminal: {
      source: 'terminal', format: 'cast', columns: 30, rows: 6,
      command: ['python3', '-u', '-c', 'import time; print("real terminal output",flush=True); time.sleep(5)'],
      steps: [{ waitFor: 'real terminal output' }, { hold: 0.3 }],
    } } } });
    const manifest = join(out, 'run.json');
    assert.equal((await reviewRun({ manifest })).ok, true);
    const file = join(out, report.recipes.terminal.file);
    const records = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
    records[1][0] = 5;
    const invalid = records.map(record => JSON.stringify(record)).join('\n') + '\n';
    await writeFile(file, invalid);
    report.recipes.terminal.sha256 = hash(invalid);
    await writeFile(manifest, JSON.stringify(report));
    const review = await reviewRun({ manifest });
    assert.equal(review.ok, false);
    assert.ok(review.checks.some(check => !check.ok && /ordered/i.test(check.message)));
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('VERSION matches package.json version', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
});

test('selectedRecipes and captureRun reject removed driver: "agent-browser"', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-core-agent-browser-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const config = {
    recipes: {
      legacy: { source: 'browser', driver: 'agent-browser', url: 'http://127.0.0.1:9999' },
    },
  };
  assert.throws(() => selectedRecipes(config), /agent-browser.*playwright-core/i);
  await assert.rejects(
    captureRun({ config, cwd, out: join(cwd, 'out') }),
    /agent-browser.*playwright-core/i
  );
});

test('statusRun treats missing manifest (ENOENT) as empty and throws on malformed JSON', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-status-enoent-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const config = {
    recipes: {
      hero: { source: 'browser', url: 'http://127.0.0.1:9999/hero' },
      cli: { source: 'terminal', command: ['echo', 'hi'], steps: [{ hold: 0.1 }] },
    },
  };

  const missingStatus = await statusRun({ config, cwd, manifest: join(cwd, 'does-not-exist', 'run.json') });
  assert.equal(missingStatus.recipes.hero.captured, false);
  assert.equal(missingStatus.recipes.hero.recipeChanged, false);
  assert.equal(missingStatus.recipes.cli.captured, false);

  const badManifest = join(cwd, 'bad-run.json');
  await writeFile(badManifest, '{ not valid json');
  await assert.rejects(statusRun({ config, cwd, manifest: badManifest }), SyntaxError);
});

test('capture --changed and run --changed enforce exact mode matching and run option hashing', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-changed-mode-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const out = join(cwd, 'out');
  await mkdir(out, { recursive: true });
  const artifactBytes = Buffer.from('fake-artifact-bytes');
  await writeFile(join(out, 'demo.mp4'), artifactBytes);

  const recipe = { source: 'browser', url: 'http://127.0.0.1:9999', format: 'mp4' };
  const config = { recipes: { demo: recipe } };
  const recipeHash = hash(JSON.stringify(recipe));
  const sentinelPlaywright = {
    chromium: {
      launch: async () => {
        throw Error('SENTINEL_EXECUTED');
      },
    },
  };

  // 1. A runPipeline ("full") manifest entry must NOT be skipped by captureRun --changed
  await writeFile(
    join(out, 'run.json'),
    JSON.stringify({
      version: 1,
      status: 'complete',
      source: { revision: null, dirty: null },
      recipes: {
        demo: {
          status: 'complete',
          mode: 'full',
          recipeHash,
          file: 'demo.mp4',
          sha256: hash(artifactBytes),
        },
      },
    })
  );
  // captureRun will attempt real capture (and fail on missing server/browser) rather than skipping.
  // Use a terminal recipe with a nonexistent command to assert captureRun does not skip on a "full" or missing-mode entry.
  const termRecipe = { source: 'terminal', command: ['/nonexistent/bin'], steps: [{ hold: 0.1 }] };
  const termConfig = { recipes: { term: termRecipe } };
  const termBytes = Buffer.from('fake-term-png');
  await writeFile(join(out, 'term.png'), termBytes);

  for (const prevMode of ['full', 'preview', undefined]) {
    await writeFile(
      join(out, 'run.json'),
      JSON.stringify({
        version: 1,
        status: 'complete',
        source: { revision: null, dirty: null },
        recipes: {
          term: {
            status: 'complete',
            ...(prevMode !== undefined ? { mode: prevMode } : {}),
            recipeHash: hash(JSON.stringify(termRecipe)),
            file: 'term.png',
            sha256: hash(termBytes),
          },
        },
      })
    );
    await assert.rejects(
      captureRun({ config: termConfig, cwd, out, changedOnly: true }),
      /failed|No such file/i,
      `captureRun --changed must not skip on mode=${String(prevMode)}`
    );
  }

  // With mode: 'capture', captureRun --changed DOES skip cleanly.
  await writeFile(
    join(out, 'run.json'),
    JSON.stringify({
      version: 1,
      status: 'complete',
      source: { revision: null, dirty: null },
      recipes: {
        term: {
          status: 'complete',
          mode: 'capture',
          recipeHash: hash(JSON.stringify(termRecipe)),
          file: 'term.png',
          sha256: hash(termBytes),
        },
      },
    })
  );
  const skippedCapture = await captureRun({ config: termConfig, cwd, out, changedOnly: true });
  assert.equal(skippedCapture.recipes.term.skipped, true);
  assert.equal(skippedCapture.recipes.term.mode, 'capture');
  // Other capture options than the entry was made with capture again, in both directions.
  await assert.rejects(
    captureRun({ config: termConfig, cwd, out, changedOnly: true, captureOptions: { windowless: false } }),
    /failed|No such file/i
  );
  const entry = { ...skippedCapture.recipes.term, runOptionsHash: hash('other options') };
  await writeFile(join(out, 'run.json'), JSON.stringify({ ...skippedCapture, status: 'complete', recipes: { term: entry } }));
  await assert.rejects(captureRun({ config: termConfig, cwd, out, changedOnly: true }), /failed|No such file/i);

  // 2. A captureRun ("capture") entry must NOT be skipped by runPipeline --changed
  await writeFile(
    join(out, 'run.json'),
    JSON.stringify({
      version: 1,
      status: 'complete',
      source: { revision: null, dirty: null },
      recipes: {
        demo: {
          status: 'complete',
          mode: 'capture',
          recipeHash,
          file: 'demo.mp4',
          sha256: hash(artifactBytes),
        },
      },
    })
  );
  await assert.rejects(
    runPipeline({
      config,
      cwd,
      out,
      changedOnly: true,
      captureOptions: { playwright: sentinelPlaywright },
    }),
    /SENTINEL_EXECUTED/
  );

  // 3. runPipeline --changed skips only when mode AND runOptionsHash match; changing any run option forces re-run
  const baseOptions = {
    config,
    cwd,
    out,
    changedOnly: true,
    profiles: ['web-loop'],
    colorSpace: 'srgb',
    captureOptions: { playwright: sentinelPlaywright, captureMode: 'headless' },
  };
  // Compute matching runOptionsHash via a first run? Better: stamp an entry with the exact runOptionsHash by
  // checking a mismatch first, then verifying each option change invalidates a seeded runOptionsHash.
  // Seed a manifest entry with a known mismatched runOptionsHash -> must NOT skip.
  await writeFile(
    join(out, 'run.json'),
    JSON.stringify({
      version: 1,
      status: 'complete',
      source: { revision: null, dirty: null },
      recipes: {
        demo: {
          status: 'complete',
          mode: 'full',
          recipeHash,
          runOptionsHash: 'stale-options-hash',
          file: 'demo.mp4',
          sha256: hash(artifactBytes),
        },
      },
    })
  );
  await assert.rejects(runPipeline(baseOptions), /SENTINEL_EXECUTED/);

  // Seed matching runOptionsHash and verify changing profiles, colorSpace, narration, burnCaptions, captureOptions, reviewOptions callbacks, or reuseTake forces re-run.
  const exactOptionsHash = hash(
    stableSerialize({
      mode: 'full',
      reuseTake: false,
      profiles: ['web-loop'],
      colorSpace: 'srgb',
      narration: null,
      captureOptions: { playwright: sentinelPlaywright, captureMode: 'headless' },
      renderOptions: {},
      reviewOptions: {},
    })
  );

  const writeFullManifest = async (optionsHash = exactOptionsHash) => {
    await writeFile(
      join(out, 'run.json'),
      JSON.stringify({
        version: 1,
        status: 'complete',
        source: { revision: null, dirty: null },
        recipes: {
          demo: {
            status: 'complete',
            mode: 'full',
            recipeHash,
            runOptionsHash: optionsHash,
            file: 'demo.mp4',
            sha256: hash(artifactBytes),
          },
        },
      })
    );
  };

  await writeFullManifest();
  const skippedRun = await runPipeline(baseOptions);
  assert.equal(skippedRun.ok, true);
  assert.equal(skippedRun.skipped, true);

  const sentinelPlaywrightB = {
    chromium: {
      async launch() {
        throw Error('SENTINEL_EXECUTED_B');
      },
    },
  };

  for (const [label, override, expectedErr] of [
    ['profiles', { profiles: ['shorts'] }, /SENTINEL_EXECUTED/],
    ['colorSpace', { colorSpace: 'p3' }, /SENTINEL_EXECUTED/],
    ['narration', { narration: 'en' }, /SENTINEL_EXECUTED/],
    ['captureOptions', { captureOptions: { playwright: sentinelPlaywright, captureMode: 'quality' } }, /SENTINEL_EXECUTED/],
    ['captureOptions callback', { captureOptions: { playwright: sentinelPlaywrightB, captureMode: 'headless' } }, /SENTINEL_EXECUTED_B/],
    ['reviewOptions callback', { reviewOptions: { cursorDetection: { locateFn: () => ({ x: 1, y: 2 }) } } }, /SENTINEL_EXECUTED/],
    ['reuseTake', { reuseTake: true }, /SENTINEL_EXECUTED/],
  ]) {
    await writeFullManifest();
    await assert.rejects(
      runPipeline({ ...baseOptions, ...override }),
      expectedErr,
      `runPipeline --changed must not skip when ${label} changes`
    );
  }

  // Verify changing a reviewOptions callback from fnA to fnB invalidates cache.
  const reviewFnA = () => ({ x: 10, y: 20 });
  const reviewFnB = () => ({ x: 99, y: 42 });
  const reviewFnAHash = hash(
    stableSerialize({
      mode: 'full',
      reuseTake: false,
      profiles: ['web-loop'],
      colorSpace: 'srgb',
      narration: null,
      captureOptions: { playwright: sentinelPlaywright, captureMode: 'headless' },
      renderOptions: {},
      reviewOptions: { cursorDetection: { locateFn: reviewFnA } },
    })
  );
  await writeFullManifest(reviewFnAHash);
  const skippedReviewFnA = await runPipeline({
    ...baseOptions,
    reviewOptions: { cursorDetection: { locateFn: reviewFnA } },
  });
  assert.equal(skippedReviewFnA.skipped, true);
  await assert.rejects(
    runPipeline({
      ...baseOptions,
      reviewOptions: { cursorDetection: { locateFn: reviewFnB } },
    }),
    /SENTINEL_EXECUTED/,
    'runPipeline --changed must not skip when reviewOptions callback changes'
  );

  // Verify burnCaptions independently with narration: "en" held constant.
  const narrationNoBurnHash = hash(
    stableSerialize({
      mode: 'full',
      reuseTake: false,
      profiles: ['web-loop'],
      colorSpace: 'srgb',
      narration: { language: 'en', burnInCaptions: false },
      captureOptions: { playwright: sentinelPlaywright, captureMode: 'headless' },
      renderOptions: {},
      reviewOptions: {},
    })
  );
  await writeFullManifest(narrationNoBurnHash);
  const skippedNarration = await runPipeline({
    ...baseOptions,
    narration: 'en',
    burnCaptions: false,
  });
  assert.equal(skippedNarration.skipped, true);
  await assert.rejects(
    runPipeline({
      ...baseOptions,
      narration: 'en',
      burnCaptions: true,
    }),
    /SENTINEL_EXECUTED/,
    'runPipeline --changed must not skip when burnCaptions changes while narration stays constant'
  );
});

test('stableSerialize distinguishes functions, URL, Date, RegExp, Set, and Map values', () => {
  assert.notEqual(
    stableSerialize(() => 1),
    stableSerialize(() => 2)
  );
  assert.notEqual(
    stableSerialize(new URL('https://example.test/a')),
    stableSerialize(new URL('https://example.test/b'))
  );
  assert.notEqual(
    stableSerialize(new Date('2026-01-01T00:00:00.000Z')),
    stableSerialize(new Date('2026-01-02T00:00:00.000Z'))
  );
  assert.equal(stableSerialize(new Date(NaN)), '"[Date:Invalid Date]"');
  assert.notEqual(stableSerialize(/foo/i), stableSerialize(/bar/i));
  assert.notEqual(stableSerialize(/foo/i), stableSerialize('/foo/i'));
  assert.notEqual(stableSerialize(new Set(['a', 'b'])), stableSerialize(new Set(['a', 'c'])));
  assert.equal(stableSerialize(new Set(['b', 'a'])), stableSerialize(new Set(['a', 'b'])));
  assert.notEqual(
    stableSerialize(new Map([['k', 1]])),
    stableSerialize(new Map([['k', 2]]))
  );
  assert.equal(
    stableSerialize(new Map([['b', 2], ['a', 1]])),
    stableSerialize(new Map([['a', 1], ['b', 2]]))
  );
});

test('selectedRecipes merges review.gaps from config defaults and recipe, validates bounds, and updates recipeHash', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-review-gaps-cfg-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const config = {
    defaults: {
      source: 'browser',
      url: 'http://127.0.0.1:9999',
      review: {
        gaps: { maxDroppedFrames: 2, maxGapMs: 80 },
      },
    },
    recipes: {
      inherited: {},
      overridden: {
        review: {
          gaps: { maxDroppedFrames: 3, maxRawGaps: 1 },
        },
      },
      undefKey: {
        review: {
          gaps: { maxDroppedFrames: undefined },
        },
      },
    },
  };

  const entries = Object.fromEntries(selectedRecipes(config));
  assert.deepEqual(entries.inherited.review, { gaps: { maxDroppedFrames: 2, maxGapMs: 80 } });
  assert.deepEqual(entries.overridden.review, { gaps: { maxDroppedFrames: 3, maxGapMs: 80, maxRawGaps: 1 } });
  assert.deepEqual(entries.undefKey.review, { gaps: { maxDroppedFrames: 2, maxGapMs: 80 } });

  // Changing defaults.review.gaps or recipe.review.gaps changes recipeHash so --changed and statusRun notice it.
  const out = join(cwd, 'out');
  await mkdir(out, { recursive: true });
  const artifactBytes = Buffer.from('fake-video-bytes');
  await writeFile(join(out, 'inherited.mp4'), artifactBytes);
  const initialHash = hash(JSON.stringify(entries.inherited));
  const manifestPath = join(out, 'run.json');
  await writeFile(
    manifestPath,
    JSON.stringify({
      version: 1,
      status: 'complete',
      source: { revision: null, dirty: null },
      recipes: {
        inherited: {
          status: 'complete',
          mode: 'full',
          recipeHash: initialHash,
          runOptionsHash: hash(
            stableSerialize({
              mode: 'full',
              reuseTake: false,
              profiles: null,
              colorSpace: null,
              narration: null,
              captureOptions: {},
              renderOptions: {},
              reviewOptions: {},
            })
          ),
          file: 'inherited.mp4',
          sha256: hash(artifactBytes),
        },
      },
    })
  );

  const unchangedStatus = await statusRun({ config, cwd, manifest: manifestPath, only: 'inherited' });
  assert.equal(unchangedStatus.recipes.inherited.recipeChanged, false);

  const bumpedConfig = {
    ...config,
    defaults: {
      ...config.defaults,
      review: { gaps: { maxDroppedFrames: 4, maxGapMs: 80 } },
    },
  };
  const changedStatus = await statusRun({ config: bumpedConfig, cwd, manifest: manifestPath, only: 'inherited' });
  assert.equal(changedStatus.recipes.inherited.recipeChanged, true);

  // Invalid review / review.gaps shapes and bounds are rejected up front.
  assert.throws(
    () => selectedRecipes({ defaults: { source: 'browser', review: 'bad' }, recipes: { a: {} } }),
    /defaults\.review must be an object/
  );
  assert.throws(
    () => selectedRecipes({ recipes: { a: { source: 'browser', review: [] } } }),
    /a: review must be an object/
  );
  assert.throws(
    () => selectedRecipes({ recipes: { a: { source: 'browser', review: { gaps: null } } } }),
    /a: review\.gaps must be an object/
  );
  assert.throws(
    () => selectedRecipes({ recipes: { a: { source: 'browser', review: { gaps: { maxDroppedFrames: -1 } } } } }),
    /maxDroppedFrames/
  );
  assert.throws(
    () => selectedRecipes({ recipes: { a: { source: 'browser', review: { gaps: { maxGapMs: 0 } } } } }),
    /maxGapMs/
  );
  assert.throws(
    () => selectedRecipes({ recipes: { a: { source: 'browser', review: { gaps: { maxRawGaps: -2 } } } } }),
    /maxRawGaps/
  );

  // Unknown keys on review or review.gaps are rejected instead of silently ignored (F3).
  assert.throws(
    () => selectedRecipes({ recipes: { a: { source: 'browser', review: { maxDroppedFrames: 3 } } } }),
    /a: unknown review option "maxDroppedFrames"/
  );
  assert.throws(
    () => selectedRecipes({ defaults: { source: 'browser', review: { extra: true } }, recipes: { a: {} } }),
    /defaults: unknown review option "extra"/
  );
  assert.throws(
    () => selectedRecipes({ recipes: { a: { source: 'browser', review: { gaps: { maxDroppedFrame: 3 } } } } }),
    /a: unknown review\.gaps option "maxDroppedFrame"/
  );

  // Non-plain built-in objects (Date, RegExp, Map, Set) are rejected instead of collapsed to {} (F4).
  for (const nonPlain of [new Date(), /abc/, new Map(), new Set()]) {
    assert.throws(
      () => selectedRecipes({ recipes: { a: { source: 'browser', review: nonPlain } } }),
      /a: review must be an object/
    );
    assert.throws(
      () => selectedRecipes({ recipes: { a: { source: 'browser', review: { gaps: nonPlain } } } }),
      /a: review\.gaps must be an object/
    );
  }
});
