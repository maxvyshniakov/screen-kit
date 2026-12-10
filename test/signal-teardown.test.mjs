import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { createBrowserCapture } from '../src/browser.mjs';
import {
  collectOwnedTargets,
  createProcessSupervisor,
  parsePsLine,
  readProcessTable,
  reapProcessTree,
  shouldEnableSpawnfatherAdoption,
  signalExitCode,
} from '../src/internal/process-tree.mjs';
import { reviewRun } from '../src/review.mjs';
import { reviewVideo, verifyRenderedCursorPixels } from '../src/review-video.mjs';
import { renderVideo } from '../src/video.mjs';

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli.mjs');

const BROWSER_CMD_RE = /(?:chrom(?:e|ium)|headless_shell)/i;
const COMPOSITOR_FFMPEG_RE = /\bffmpeg\b/i;

function waitForExit(child, timeoutMs = 40000) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      rejectPromise(Error(`Process ${child.pid} did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal });
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
  });
}

async function assertNoneSurvive(recordedRows, rootPid) {
  const afterTable = await readProcessTable();
  const survivors = recordedRows.filter((row) =>
    afterTable.some((live) => live.pid === row.pid && live.lstart === row.lstart)
  );
  assert.deepEqual(
    survivors.map((r) => ({ pid: r.pid, command: r.command })),
    [],
    'no recorded child processes may survive signal teardown'
  );
  const { targets: leftoverDescendants } = collectOwnedTargets(afterTable, rootPid);
  assert.deepEqual(
    leftoverDescendants.map((r) => ({ pid: r.pid, command: r.command })),
    [],
    'no descendants of CLI process may survive signal teardown'
  );
}

async function runCaptureSignalScenario(t, sig, expectedCode, { envOverrides = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), `screen-kit-sig-cap-${sig.toLowerCase()}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let resolveLive = null;
  const captureLive = new Promise((done) => {
    resolveLive = done;
  });

  const server = createServer((req, res) => {
    if (req.url === '/__capture_live') {
      resolveLive?.();
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><main id="app">capture signal test</main></body></html>');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(() => done())));

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;
  const configPath = join(dir, 'screen-kit.config.mjs');
  const outDir = join(dir, 'out');

  await writeFile(
    configPath,
    `export default {
  recipes: {
    demo: {
      source: 'browser',
      url: ${JSON.stringify(baseUrl)},
      captureMode: 'headless',
      viewport: [640, 360],
      fps: 30,
      steps: [
        { eval: 'await fetch("/__capture_live")' },
        { type: 'pause', duration: 30 },
      ],
    },
  },
};
`,
    'utf8'
  );

  const cli = spawn(process.execPath, [CLI_PATH, 'run', '--config', configPath, '--out', outDir], {
    cwd: dir,
    env: { ...process.env, SCREEN_KIT_SPAWNFATHER: '0', ...envOverrides },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  cli.stderr?.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  t.after(async () => {
    if (cli.exitCode === null && cli.signalCode === null) {
      try { process.kill(cli.pid, 'SIGKILL'); } catch {}
    }
    await reapProcessTree({ rootPid: cli.pid, forceKillOnly: true, killWaitMs: 300 }).catch(() => {});
  });

  let earlyExit = null;
  const earlyExitPromise = new Promise((_, reject) => {
    cli.once('exit', (code, signal) => {
      earlyExit = { code, signal };
      reject(Error(`CLI exited before capture went live (code=${code}, signal=${signal}): ${stderr}`));
    });
    cli.once('error', (error) => {
      reject(error);
    });
  });

  await Promise.race([
    captureLive,
    earlyExitPromise,
    new Promise((_, reject) =>
      setTimeout(() => reject(Error(`Timed out waiting for /__capture_live: ${stderr}`)), 45000)
    ),
  ]);
  // Prevent unhandled rejection if cli exits after captureLive resolved.
  earlyExitPromise.catch(() => {});
  assert.equal(earlyExit, null);

  const liveTable = await readProcessTable();
  const { targets: ownedBefore } = collectOwnedTargets(liveTable, cli.pid);
  const browserRows = ownedBefore.filter((r) => BROWSER_CMD_RE.test(r.command));
  assert.ok(
    browserRows.length > 0,
    `expected at least one live Chromium descendant of CLI ${cli.pid}, saw: ${JSON.stringify(ownedBefore.map((r) => r.command))}`
  );

  const exitPromise = waitForExit(cli, 40000);
  process.kill(cli.pid, sig);
  const { code, signal } = await exitPromise;
  assert.equal(signal, null, `CLI should handle ${sig} and exit cleanly with code ${expectedCode}, stderr: ${stderr}`);
  assert.equal(code, expectedCode, `CLI exit code for ${sig} should be ${expectedCode}, stderr: ${stderr}`);

  await assertNoneSurvive(ownedBefore, cli.pid);
  return { cliPid: cli.pid, browserRows };
}

async function stageReusableRenderFixture(dir) {
  const outDir = join(dir, 'out');
  const takeDir = join(outDir, 'takes', 'demo');
  await mkdir(takeDir, { recursive: true });
  const videoFile = join(takeDir, 'take.mp4');

  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'testsrc2=size=1280x720:rate=60:duration=6',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p',
    '-g', '1',
    '-bf', '0',
    videoFile,
  ], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 });

  const eventTrack = {
    version: 1,
    captureMode: 'headless',
    captureBackend: 'screencast',
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
    video: {
      file: 'take.mp4',
      width: 1280,
      height: 720,
      fps: 60,
      duration: 6,
      frames: 360,
    },
    startedAt: new Date().toISOString(),
    events: [
      { t: 0, type: 'step', index: 0, label: 'Start' },
      { t: 3, type: 'step', index: 1, label: 'Mid' },
    ],
  };
  await writeFile(join(takeDir, 'event-track.json'), JSON.stringify(eventTrack, null, 2) + '\n', 'utf8');

  const configPath = join(dir, 'screen-kit.config.mjs');
  await writeFile(
    configPath,
    `export default {
  recipes: {
    demo: {
      source: 'browser',
      url: 'http://127.0.0.1:1/',
      captureMode: 'headless',
      viewport: [1280, 720],
      fps: 60,
      presentation: {
        stage: { width: 1280, height: 720, padding: 32 },
        camera: { outputWidth: 1280, outputHeight: 720 },
        outputs: [
          { id: 'web-loop', format: 'webm', codec: 'vp9', width: 1280, height: 720, fps: 60 },
        ],
      },
    },
  },
};
`,
    'utf8'
  );

  return { configPath, outDir };
}

async function runRenderSignalScenario(t, sig, expectedCode) {
  const dir = await mkdtemp(join(tmpdir(), `screen-kit-sig-ren-${sig.toLowerCase()}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { configPath, outDir } = await stageReusableRenderFixture(dir);

  const cli = spawn(
    process.execPath,
    [CLI_PATH, 'run', '--config', configPath, '--out', outDir, '--reuse-take', '--profiles', 'web-loop'],
    {
      cwd: dir,
      env: { ...process.env, SCREEN_KIT_SPAWNFATHER: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let stderr = '';
  cli.stderr?.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  t.after(async () => {
    if (cli.exitCode === null && cli.signalCode === null) {
      try { process.kill(cli.pid, 'SIGKILL'); } catch {}
    }
    await reapProcessTree({ rootPid: cli.pid, forceKillOnly: true, killWaitMs: 300 }).catch(() => {});
  });

  let ownedBefore = [];
  const pollDeadline = Date.now() + 60000;
  let sawBoth = false;
  const seenCommands = new Set();

  while (Date.now() < pollDeadline) {
    if (cli.exitCode !== null || cli.signalCode !== null) {
      throw Error(`CLI exited before render browser+ffmpeg went live (code=${cli.exitCode}, signal=${cli.signalCode}): ${stderr}`);
    }
    const table = await readProcessTable();
    const { targets } = collectOwnedTargets(table, cli.pid);
    for (const r of targets) seenCommands.add(r.command.split(' ')[0].split('/').slice(-3).join('/'));
    const hasBrowser = targets.some((r) => BROWSER_CMD_RE.test(r.command));
    const hasFfmpeg = targets.some((r) => COMPOSITOR_FFMPEG_RE.test(r.command));
    if (hasBrowser && hasFfmpeg) {
      ownedBefore = targets;
      sawBoth = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }

  assert.ok(
    sawBoth,
    `expected both Remotion browser and compositor ffmpeg descendants of CLI ${cli.pid} within timeout; descendants seen: ${[...seenCommands].join(', ') || 'none'}; stderr: ${stderr}`
  );

  const exitPromise = waitForExit(cli, 40000);
  process.kill(cli.pid, sig);
  const { code, signal } = await exitPromise;
  assert.equal(signal, null, `CLI should handle ${sig} and exit cleanly with code ${expectedCode}, stderr: ${stderr}`);
  assert.equal(code, expectedCode, `CLI exit code for ${sig} should be ${expectedCode}, stderr: ${stderr}`);

  await assertNoneSurvive(ownedBefore, cli.pid);
}

test('signalExitCode maps POSIX signals to 128 + signal number', () => {
  assert.equal(signalExitCode('SIGHUP'), 129);
  assert.equal(signalExitCode('SIGINT'), 130);
  assert.equal(signalExitCode('SIGTERM'), 143);
  assert.equal(signalExitCode('UNKNOWN_SIGNAL'), 1);
  assert.ok(CLI_PATH.endsWith('cli.mjs'));
});

test('shouldEnableSpawnfatherAdoption respects env overrides and test context', () => {
  assert.equal(shouldEnableSpawnfatherAdoption({}), true);
  assert.equal(shouldEnableSpawnfatherAdoption({ SCREEN_KIT_SPAWNFATHER: '0' }), false);
  assert.equal(shouldEnableSpawnfatherAdoption({ NODE_TEST_CONTEXT: 'child-v8' }), false);
  assert.equal(
    shouldEnableSpawnfatherAdoption({ NODE_TEST_CONTEXT: 'child-v8', SCREEN_KIT_SPAWNFATHER: '1' }),
    true
  );
  assert.equal(
    shouldEnableSpawnfatherAdoption({ NODE_TEST_CONTEXT: 'child-v8', SCREEN_KIT_SPAWNFATHER: '0' }),
    false
  );
});

test('parsePsLine reads macOS ps rows: padded days, application paths with spaces, a defunct process', () => {
  // `LC_ALL=C TZ=UTC ps -axww` on macOS pads lstart with trailing spaces before the command
  const helper = '/Applications/Google Chrome for Testing.app/Contents/Frameworks/Google Chrome for Testing Helper (Renderer).app/Contents/MacOS/Google Chrome for Testing Helper (Renderer) --type=renderer';
  assert.deepEqual(parsePsLine(` 6081  6057  6057 S    Wed Dec  9 19:51:17 2026     ${helper}`),
    { pid: 6081, ppid: 6057, pgid: 6057, stat: 'S', lstart: 'Wed Dec 9 19:51:17 2026', command: helper });
  assert.deepEqual(parsePsLine('73120 73119 73119 Z+   Thu Dec 10 08:01:02 2026     <defunct>'),
    { pid: 73120, ppid: 73119, pgid: 73119, stat: 'Z+', lstart: 'Thu Dec 10 08:01:02 2026', command: '<defunct>' });
});

test('collectOwnedTargets excludes ancestors, zombies, and PID-reused entries while including child groups', () => {
  const table = [
    parsePsLine('    1     0     1 Ss   Thu Dec  3 10:00:00 2026 /sbin/launchd'),
    parsePsLine('  100     1   100 S    Thu Dec  3 10:00:01 2026 parent-shell'),
    parsePsLine('  200   100   100 S    Thu Dec  3 10:00:02 2026 screen-kit-root'),
    parsePsLine('  201   200   201 S    Thu Dec  3 10:00:03 2026 child-group-leader'),
    parsePsLine('  202   201   201 S    Thu Dec  3 10:00:04 2026 grandchild-in-group'),
    parsePsLine('  203     1   201 S    Thu Dec  3 10:00:05 2026 reparented-group-member'),
    parsePsLine('  204   200   100 Z+   Thu Dec  3 10:00:06 2026 zombie-child'),
    parsePsLine('  300     1   300 S    Thu Dec  3 10:00:07 2026 tracked-detached'),
    parsePsLine('  301   300   300 S    Thu Dec  3 10:00:08 2026 tracked-detached-child'),
    parsePsLine('  400     1   400 S    Thu Dec  3 10:05:00 2026 reused-pid-unrelated'),
    parsePsLine('  500   100   100 S    Thu Dec  3 10:00:09 2026 sibling-unrelated'),
  ];

  const tracked = new Map([
    [300, 'Thu Dec 3 10:00:07 2026'],
    [400, 'Thu Dec 3 09:00:00 2026'], // mismatched lstart -> PID reused, must be ignored
  ]);

  const { targets, groupLeaders } = collectOwnedTargets(table, 200, tracked);
  const pids = targets.map((r) => r.pid).sort((a, b) => a - b);
  assert.deepEqual(pids, [201, 202, 203, 300, 301]);
  assert.deepEqual(
    groupLeaders.map((r) => r.pgid).sort((a, b) => a - b),
    [201, 300]
  );
});

test('reapProcessTree escalates SIGTERM to SIGKILL for a child and detached grandchild ignoring SIGTERM', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-reap-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pidFile = join(dir, 'pids.json');
  const script = `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    process.on('SIGTERM', () => {});
    const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
      detached: true,
      stdio: 'ignore',
    });
    writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }));
    setInterval(() => {}, 1000);
  `;

  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  t.after(() => {
    try { process.kill(child.pid, 'SIGKILL'); } catch {}
  });

  // Wait for child + detached grandchild to start and report PIDs.
  let pids = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      pids = JSON.parse(await readFile(pidFile, 'utf8'));
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  assert.ok(pids?.childPid && pids?.grandchildPid, 'child and detached grandchild must report their PIDs');
  t.after(() => {
    try { process.kill(-pids.grandchildPid, 'SIGKILL'); } catch {}
    try { process.kill(pids.grandchildPid, 'SIGKILL'); } catch {}
  });

  const beforeTable = await readProcessTable();
  const childRow = beforeTable.find((r) => r.pid === pids.childPid);
  const grandchildRow = beforeTable.find((r) => r.pid === pids.grandchildPid);
  assert.ok(childRow, 'child must be visible in ps');
  assert.ok(grandchildRow, 'detached grandchild must be visible in ps');

  const tracked = new Map([
    [childRow.pid, childRow.lstart],
    [grandchildRow.pid, grandchildRow.lstart],
  ]);

  const result = await reapProcessTree({
    rootPid: process.pid,
    tracked,
    graceMs: 100,
    killWaitMs: 1000,
  });

  assert.ok(result.signaled >= 2, `expected >= 2 signaled, got ${result.signaled}`);
  assert.ok(result.killed >= 2, `expected >= 2 killed after grace, got ${result.killed}`);
  assert.deepEqual(result.remaining, []);

  const afterTable = await readProcessTable();
  assert.equal(
    afterTable.find((r) => r.pid === childRow.pid && r.lstart === childRow.lstart),
    undefined,
    'child must not survive reapProcessTree'
  );
  assert.equal(
    afterTable.find((r) => r.pid === grandchildRow.pid && r.lstart === grandchildRow.lstart),
    undefined,
    'detached grandchild must not survive reapProcessTree'
  );
});

test('createProcessSupervisor adopts new children via Spawnfather when present and no-ops when absent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-sf-stub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const logFile = join(dir, 'adopt.log');
  const stubBin = join(dir, 'spawnfather-stub');
  await writeFile(
    stubBin,
    `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  console.log(JSON.stringify({ tool: 'spawnfather', v: 1 }));
} else if (args[0] === 'list') {
  console.log(JSON.stringify({
    entries: [
      { id: 'caller-1', state: 'running', pid: 100, pgid: 100, keep: 'owner', lane: 'signal-teardown', ttl_left: 600 },
    ],
  }));
} else if (args[0] === 'adopt') {
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
  console.log(JSON.stringify({ ok: true }));
} else {
  process.exit(2);
}
`,
    'utf8'
  );
  await chmod(stubBin, 0o755);

  const fakeTable = [
    parsePsLine('  100     1   100 S    Thu Dec  3 10:00:01 2026 caller-parent'),
    parsePsLine('  200   100   100 S    Thu Dec  3 10:00:02 2026 screen-kit-root'),
    parsePsLine('  201   200   201 S    Thu Dec  3 10:00:03 2026 chromium-main'),
    parsePsLine('  202   201   201 S    Thu Dec  3 10:00:04 2026 chromium-renderer'),
  ];

  const supervisor = createProcessSupervisor({
    rootPid: 200,
    adopt: true,
    spawnfatherBin: stubBin,
    env: { ...process.env, SCREEN_KIT_SPAWNFATHER: '1' },
    readTable: async () => fakeTable,
  });

  const newlyTracked = await supervisor.trackNewChildren({ adoptLabel: 'screen-kit browser' });
  assert.deepEqual(newlyTracked.map((r) => r.pid), [201, 202]);

  const lines = (await readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1, 'should adopt the browser subtree root once without redundant helper adoptions');
  assert.deepEqual(lines[0], [
    'adopt',
    '201',
    '--keep-for',
    'owner',
    '--lane',
    'signal-teardown',
    '--ttl',
    '600s',
    '--label',
    'screen-kit browser',
  ]);

  // Second call is idempotent.
  await supervisor.trackNewChildren({ adoptLabel: 'screen-kit browser' });
  const linesAfter = (await readFile(logFile, 'utf8')).trim().split('\n');
  assert.equal(linesAfter.length, 1);

  // Absent binary or disabled env must be a silent no-op.
  const missingSupervisor = createProcessSupervisor({
    rootPid: 200,
    adopt: true,
    spawnfatherBin: join(dir, 'nonexistent-spawnfather'),
    env: { ...process.env, SCREEN_KIT_SPAWNFATHER: '1' },
    readTable: async () => fakeTable,
  });
  const trackedWithoutSf = await missingSupervisor.trackNewChildren({ adoptLabel: 'screen-kit browser' });
  assert.deepEqual(trackedWithoutSf.map((r) => r.pid), [201, 202]);
});

test('CLI SIGTERM mid-capture tears down Chromium and exits 143', async (t) => {
  await runCaptureSignalScenario(t, 'SIGTERM', 143);
});

test('CLI SIGINT mid-capture tears down Chromium and exits 130', async (t) => {
  await runCaptureSignalScenario(t, 'SIGINT', 130);
});

test('CLI SIGTERM mid-render tears down Remotion browser and compositor ffmpeg and exits 143', async (t) => {
  await runRenderSignalScenario(t, 'SIGTERM', 143);
});

test('CLI SIGINT mid-render tears down Remotion browser and compositor ffmpeg and exits 130', async (t) => {
  await runRenderSignalScenario(t, 'SIGINT', 130);
});

test('CLI adopts browser PID via Spawnfather when installed and enabled', async (t) => {
  const stubDir = await mkdtemp(join(tmpdir(), 'screen-kit-sf-e2e-'));
  t.after(() => rm(stubDir, { recursive: true, force: true }));

  const logFile = join(stubDir, 'adopt.log');
  const stubBin = join(stubDir, 'spawnfather');
  await writeFile(
    stubBin,
    `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  console.log(JSON.stringify({ tool: 'spawnfather', v: 1 }));
} else if (args[0] === 'list') {
  console.log(JSON.stringify({
    entries: [
      { id: 'test-caller', state: 'running', pid: ${process.pid}, pgid: ${process.pid}, keep: 'owner', lane: 'signal-teardown', ttl_left: 600 },
    ],
  }));
} else if (args[0] === 'adopt') {
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
  console.log(JSON.stringify({ ok: true }));
} else {
  process.exit(2);
}
`,
    'utf8'
  );
  await chmod(stubBin, 0o755);

  const { browserRows } = await runCaptureSignalScenario(t, 'SIGTERM', 143, {
    envOverrides: {
      SCREEN_KIT_SPAWNFATHER: '1',
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
    },
  });

  const adoptedCalls = (await readFile(logFile, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(adoptedCalls.length >= 1, 'expected at least one spawnfather adopt call');
  const browserPids = new Set(browserRows.map((r) => String(r.pid)));
  const adoptedBrowser = adoptedCalls.find(
    (argv) => argv[0] === 'adopt' && browserPids.has(argv[1]) && argv.includes('--label') && argv.includes('screen-kit browser')
  );
  assert.ok(
    adoptedBrowser,
    `expected spawnfather adopt for a live Chromium PID (${[...browserPids].join(', ')}), got: ${JSON.stringify(adoptedCalls)}`
  );
});

test('readProcessTable passes -axww and strips COLUMNS from ps env (F6)', async () => {
  const originalColumns = process.env.COLUMNS;
  process.env.COLUMNS = '40';
  try {
    let seenCall = null;
    const rows = await readProcessTable({
      runExec: async (file, args, options) => {
        seenCall = { file, args, options };
        return {
          pid: 999,
          stdout: '  201   200   201 S    Thu Dec  3 10:00:03 2026 /very/long/path/to/node_modules/@remotion/compositor-linux-x64-gnu/ffmpeg\n',
        };
      },
    });
    assert.equal(seenCall.file, 'ps');
    assert.equal(seenCall.args[0], '-axww');
    assert.equal(Object.hasOwn(seenCall.options.env, 'COLUMNS'), false, 'COLUMNS must be omitted from ps env');
    assert.equal(rows.length, 1);
    assert.match(rows[0].command, /ffmpeg$/);
  } finally {
    if (originalColumns === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = originalColumns;
  }
});

test('collectOwnedTargets retains surviving group members after a tracked child group leader exits (F2)', () => {
  const table = [
    parsePsLine('    1     0     1 Ss   Thu Dec  3 10:00:00 2026 /sbin/launchd'),
    parsePsLine('  100     1   100 S    Thu Dec  3 10:00:01 2026 parent-shell'),
    parsePsLine('  200   100   100 S    Thu Dec  3 10:00:02 2026 screen-kit-root'),
    // Leader 300 already exited; reparented worker 301 still holds pgid 300.
    parsePsLine('  301     1   300 S    Thu Dec  3 10:00:08 2026 reparented-group-survivor'),
    // PID 400 was reused with a different lstart; must NOT be claimed.
    parsePsLine('  400     1   400 S    Thu Dec  3 10:05:00 2026 reused-pid-unrelated'),
    parsePsLine('  401   400   400 S    Thu Dec  3 10:05:01 2026 reused-pid-child'),
  ];

  const tracked = new Map([
    [300, { lstart: 'Thu Dec 3 10:00:07 2026', groupLeader: true }],
    [400, { lstart: 'Thu Dec 3 09:00:00 2026', groupLeader: true }],
  ]);

  const { targets, groupLeaders } = collectOwnedTargets(table, 200, tracked);
  assert.deepEqual(targets.map((r) => r.pid), [301]);
  assert.deepEqual(groupLeaders.map((r) => r.pgid), [300]);
});

test('createProcessSupervisor adopts via Spawnfather with resource-only/empty list and tolerates refusals (F5)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-sf-resource-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const logFile = join(dir, 'adopt.log');
  const stubBin = join(dir, 'spawnfather-stub');
  await writeFile(
    stubBin,
    `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'capabilities') {
  console.log(JSON.stringify({ tool: 'spawnfather', v: 1 }));
} else if (args[0] === 'list') {
  console.log(JSON.stringify({
    entries: [
      { id: 'lane-1', mode: 'resource', state: 'running', pid: null, pgid: null, lane: 'signal-teardown' },
    ],
  }));
} else if (args[0] === 'adopt') {
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
  if (process.env.STUB_REFUSE === '1') process.exit(3);
  console.log(JSON.stringify({ ok: true }));
} else {
  process.exit(2);
}
`,
    'utf8'
  );
  await chmod(stubBin, 0o755);

  const fakeTable = [
    parsePsLine('  100     1   100 S    Thu Dec  3 10:00:01 2026 caller-parent'),
    parsePsLine('  200   100   100 S    Thu Dec  3 10:00:02 2026 screen-kit-root'),
    parsePsLine('  201   200   201 S    Thu Dec  3 10:00:03 2026 chromium-main'),
  ];

  // 1. Resource-only lane entry + LANEFATHER_LANE env enriches --lane.
  const supervisorWithLane = createProcessSupervisor({
    rootPid: 200,
    adopt: true,
    spawnfatherBin: stubBin,
    env: { ...process.env, SCREEN_KIT_SPAWNFATHER: '1', LANEFATHER_LANE: 'signal-teardown' },
    readTable: async () => fakeTable,
  });
  await supervisorWithLane.trackNewChildren({ adoptLabel: 'screen-kit browser' });

  // 2. Resource-only list with no matching env still invokes spawnfather adopt (caller === null).
  const envNoLane = { ...process.env, SCREEN_KIT_SPAWNFATHER: '1' };
  delete envNoLane.LANEFATHER_LANE;
  delete envNoLane.LANE;
  const supervisorNoLane = createProcessSupervisor({
    rootPid: 200,
    adopt: true,
    spawnfatherBin: stubBin,
    env: envNoLane,
    readTable: async () => fakeTable,
  });
  await supervisorNoLane.trackNewChildren({ adoptLabel: 'screen-kit browser' });

  // 3. Refusal (exit 3) is a silent no-op.
  const supervisorRefused = createProcessSupervisor({
    rootPid: 200,
    adopt: true,
    spawnfatherBin: stubBin,
    env: { ...envNoLane, STUB_REFUSE: '1' },
    readTable: async () => fakeTable,
  });
  await assert.doesNotReject(() => supervisorRefused.trackNewChildren({ adoptLabel: 'screen-kit browser' }));

  const calls = (await readFile(logFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], ['adopt', '201', '--lane', 'signal-teardown', '--label', 'screen-kit browser']);
  assert.deepEqual(calls[1], ['adopt', '201', '--label', 'screen-kit browser']);
  assert.deepEqual(calls[2], ['adopt', '201', '--label', 'screen-kit browser']);
});

test('reviewRun, reviewVideo, and verifyRenderedCursorPixels honor signal and forward supervisor (F3)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-review-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const manifestPath = join(dir, 'run.json');
  await writeFile(manifestPath, JSON.stringify({ version: 1, status: 'complete', recipes: {} }), 'utf8');

  const supervisor = createProcessSupervisor({ adopt: false });

  await assert.rejects(
    () => reviewRun({ manifest: manifestPath, signal: AbortSignal.abort(), supervisor }),
    (err) => err?.name === 'AbortError'
  );

  let renderStillsCalled = false;
  await assert.rejects(
    () =>
      reviewVideo({
        video: join(dir, 'nonexistent.mp4'),
        timeline: { version: 1, take: { video: 'take.mp4', fps: 30, duration: 1 }, overlays: { cursor: { enabled: true, samples: [{ t: 0, x: 10, y: 10 }] } } },
        verifyCursor: {
          renderStills: async () => {
            renderStillsCalled = true;
            return { stills: [], width: 100, height: 100, fps: 30 };
          },
        },
        signal: AbortSignal.abort(),
        supervisor,
      }),
    (err) => err?.name === 'AbortError'
  );
  assert.equal(renderStillsCalled, false, 'renderStills must not be called when signal is already aborted');

  // Verify active signal + supervisor forwarding into renderStills and temp-dir cleanup on abort.
  const controller = new AbortController();
  let receivedArgs = null;
  await assert.rejects(
    () =>
      verifyRenderedCursorPixels({
        timeline: {
          version: 1,
          take: { video: 'take.mp4', width: 320, height: 180, fps: 30, duration: 1 },
          stage: { width: 320, height: 180 },
          camera: { outputWidth: 320, outputHeight: 180, keyframes: [] },
          overlays: {
            cursor: {
              enabled: true,
              samples: [{ t: 0.1, x: 50, y: 50 }],
            },
          },
        },
        sampleTimes: [0.1],
        signal: controller.signal,
        supervisor,
        renderStills: async (opts) => {
          receivedArgs = opts;
          controller.abort(new DOMException('aborted mid-stills', 'AbortError'));
          opts.signal.throwIfAborted();
        },
      }),
    (err) => err?.name === 'AbortError'
  );
  assert.equal(receivedArgs?.signal, controller.signal);
  assert.equal(receivedArgs?.supervisor, supervisor);
  // Ephemeral dir passed as outDir should have been removed by verifyRenderedCursorPixels's finally block.
  const outDirExists = await readdir(receivedArgs.outDir).then(() => true, () => false);
  assert.equal(outDirExists, false, 'ephemeral verify-cursor temp dir must be cleaned up on abort');
});

test('renderVideo rejects immediately with AbortError and leaves no output or temp files (F4)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-render-video-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const inputPng = join(dir, 'frame.png');
  const outputMp4 = join(dir, 'out.mp4');
  await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png()
    .toFile(inputPng);

  await assert.rejects(
    () => renderVideo({ input: inputPng, output: outputMp4, signal: AbortSignal.abort() }),
    (err) => err?.name === 'AbortError'
  );

  const entries = await readdir(dir);
  assert.deepEqual(entries, ['frame.png'], 'aborted renderVideo must not write output or leave hidden temp files');
});

test('createBrowserCapture captureVideo aborts sleep immediately without encoding post-abort (F7)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-browser-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tinyJpegBase64 = (
    await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .jpeg()
      .toBuffer()
  ).toString('base64');

  const fakePlaywright = {
    chromium: {
      launch: async () => ({
        newContext: async () => ({
          newPage: async () => ({
            goto: async () => {},
            evaluate: async () => {},
            mouse: { move: async () => {} },
          }),
          newCDPSession: async () => ({
            on: () => {},
            send: async (method) => {
              if (method === 'Page.captureScreenshot') return { data: tinyJpegBase64 };
              return {};
            },
            detach: async () => {},
          }),
          close: async () => {},
        }),
        close: async () => {},
      }),
    },
  };

  const controller = new AbortController();
  const browserCapture = await createBrowserCapture({
    cwd: dir,
    out: dir,
    playwright: fakePlaywright,
    signal: controller.signal,
  });
  t.after(() => browserCapture.close());

  const abortTimer = setTimeout(() => controller.abort(new DOMException('SIGTERM', 'AbortError')), 80);
  t.after(() => clearTimeout(abortTimer));

  const startedAt = Date.now();
  await assert.rejects(
    () =>
      browserCapture.capture(
        'demo',
        { url: 'http://127.0.0.1:1/', format: 'mp4', duration: 3, fps: 10 },
        'http://127.0.0.1:1/'
      ),
    (err) => err?.name === 'AbortError'
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1000, `captureVideo should abort promptly instead of sleeping 3s (took ${elapsedMs}ms)`);

  const entries = await readdir(dir);
  assert.deepEqual(entries, [], 'aborted captureVideo must not write demo.mp4 or leak .browser-video-* dirs');
});

test('reapProcessTree forceKillOnly sends SIGKILL immediately without SIGTERM (F8)', async (t) => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
    stdio: 'ignore',
  });
  t.after(() => {
    try { process.kill(child.pid, 'SIGKILL'); } catch {}
  });

  // Wait until child is visible in ps.
  let childRow = null;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const table = await readProcessTable();
    childRow = table.find((r) => r.pid === child.pid);
    if (childRow) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(childRow, 'child must appear in ps');

  const result = await reapProcessTree({
    rootPid: process.pid,
    tracked: new Map([[childRow.pid, childRow.lstart]]),
    forceKillOnly: true,
    killWaitMs: 1000,
  });
  assert.equal(result.signaled, 0, 'forceKillOnly must not send SIGTERM');
  assert.ok(result.killed >= 1, 'forceKillOnly must send SIGKILL');
  assert.deepEqual(result.remaining, []);
});

test('CLI SIGTERM with unrefd handle after abort still reaps detached child and exits 143 (F1) and double-signal escalates immediately (F8)', async (t) => {
  const runHangingCli = async (sendSecondSignal) => {
    const dir = await mkdtemp(join(tmpdir(), 'screen-kit-cli-unref-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const pidFile = join(dir, 'child.pid');
    const configPath = join(dir, 'screen-kit.config.mjs');
    await writeFile(
      configPath,
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
  detached: true,
  stdio: 'ignore',
});
child.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
const keepAlive = setInterval(() => {}, 60000);
process.once('SIGTERM', () => {
  clearInterval(keepAlive);
});
await new Promise(() => {});
export default { recipes: {} };
`,
      'utf8'
    );

    const cli = spawn(process.execPath, [CLI_PATH, 'run', '--config', configPath, '--out', join(dir, 'out')], {
      cwd: dir,
      env: { ...process.env, SCREEN_KIT_SPAWNFATHER: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    cli.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

    let childPid = null;
    t.after(async () => {
      if (cli.exitCode === null && cli.signalCode === null) {
        try { process.kill(cli.pid, 'SIGKILL'); } catch {}
      }
      if (childPid) {
        try { process.kill(-childPid, 'SIGKILL'); } catch {}
        try { process.kill(childPid, 'SIGKILL'); } catch {}
      }
      await reapProcessTree({ rootPid: cli.pid, forceKillOnly: true, killWaitMs: 300 }).catch(() => {});
    });

    const readyDeadline = Date.now() + 5000;
    while (Date.now() < readyDeadline) {
      try {
        childPid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
        if (Number.isInteger(childPid) && childPid > 0) break;
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    assert.ok(Number.isInteger(childPid) && childPid > 0, `detached child did not start: ${stderr}`);

    const beforeTable = await readProcessTable();
    const childRow = beforeTable.find((r) => r.pid === childPid);
    assert.ok(childRow, 'detached child must be visible in ps');

    const exitPromise = waitForExit(cli, 40000);
    const t0 = Date.now();
    process.kill(cli.pid, 'SIGTERM');
    if (sendSecondSignal) {
      await new Promise((r) => setTimeout(r, 100));
      process.kill(cli.pid, 'SIGTERM');
    }
    const { code, signal } = await exitPromise;
    const elapsedMs = Date.now() - t0;

    assert.equal(signal, null, `CLI should exit via process.exit(143), stderr: ${stderr}`);
    assert.equal(code, 143, `CLI must exit 143 (not 0 on drained event loop), stderr: ${stderr}`);
    await assertNoneSurvive([childRow], cli.pid);
    return { elapsedMs };
  };

  // F1: Single SIGTERM must NOT drain and exit 0; it waits for settle, reaps detached child, exits 143.
  const { elapsedMs: singleElapsedMs } = await runHangingCli(false);

  // F8: Double SIGTERM must cancel the 1500ms settle wait and SIGKILL immediately (faster than single SIGTERM).
  const { elapsedMs: doubleElapsedMs } = await runHangingCli(true);
  assert.ok(
    doubleElapsedMs < singleElapsedMs,
    `double SIGTERM should escalate to immediate SIGKILL faster than single SIGTERM (${doubleElapsedMs}ms vs ${singleElapsedMs}ms)`
  );
});

test('CLI SIGHUP mid-capture tears down Chromium and exits 129 (F8)', async (t) => {
  await runCaptureSignalScenario(t, 'SIGHUP', 129);
});

test('readProcessTable uses a loaded-machine timeout and retries once on timeout (#31)', async () => {
  // 1. Slow ps that times out once (killed: true) is retried and succeeds on attempt 2.
  const calls = [];
  const rows = await readProcessTable({
    runExec: async (file, args, options) => {
      calls.push({ file, args, options });
      if (calls.length === 1) {
        throw Object.assign(Error('Command failed: ps -axww -o ...'), {
          killed: true,
          signal: 'SIGTERM',
        });
      }
      return {
        pid: 999,
        stdout: '  201   200   201 S    Thu Dec  3 10:00:03 2026 /usr/bin/node worker.mjs\n',
      };
    },
  });
  assert.equal(calls.length, 2, 'should retry once after a ps timeout');
  assert.ok(
    calls[0].options.timeout >= 15000,
    `ps timeout should tolerate a loaded machine (>= 15000ms), got ${calls[0].options.timeout}`
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pid, 201);

  // 2. Repeated timeouts fail after the single retry (2 attempts total).
  let timeoutAttempts = 0;
  await assert.rejects(
    () =>
      readProcessTable({
        runExec: async () => {
          timeoutAttempts += 1;
          throw Object.assign(Error('Command failed: ps timed out'), {
            killed: true,
            signal: 'SIGTERM',
          });
        },
      }),
    /ps timed out/
  );
  assert.equal(timeoutAttempts, 2);

  // 3. Non-timeout errors are not retried.
  let enoentAttempts = 0;
  await assert.rejects(
    () =>
      readProcessTable({
        runExec: async () => {
          enoentAttempts += 1;
          throw Object.assign(Error('spawn ps ENOENT'), { code: 'ENOENT' });
        },
      }),
    /ENOENT/
  );
  assert.equal(enoentAttempts, 1);
});

test('reapProcessTree reports tableReadError instead of failing silently when ps cannot be read (#31)', async () => {
  // 1. Initial read failure reports tableReadError and calls onReadError.
  const reportedErrors = [];
  const initialFail = await reapProcessTree({
    rootPid: 200,
    readTable: async () => {
      throw Object.assign(Error('Command failed: ps timed out'), { killed: true, signal: 'SIGTERM' });
    },
    onReadError: (err) => reportedErrors.push(err.message),
    killFn: () => {},
  });
  assert.match(initialFail.tableReadError ?? '', /ps timed out/);
  assert.equal(reportedErrors.length, 1);

  // 2. Transient read failure during grace poll does not falsely exit early; SIGKILL still runs.
  const aliveTable = [
    parsePsLine('  200   100   100 S    Thu Dec  3 10:00:02 2026 screen-kit-root'),
    parsePsLine('  201   200   201 S    Thu Dec  3 10:00:03 2026 stubborn-child'),
  ];
  const emptyTable = [
    parsePsLine('  200   100   100 S    Thu Dec  3 10:00:02 2026 screen-kit-root'),
  ];
  const signalsSent = [];
  let readCount = 0;
  const transientResult = await reapProcessTree({
    rootPid: 200,
    graceMs: 40,
    killWaitMs: 60,
    pollMs: 10,
    readTable: async () => {
      readCount += 1;
      if (readCount === 1) return aliveTable; // initial snapshot -> SIGTERM
      if (readCount === 2) throw Object.assign(Error('transient ps timeout'), { killed: true });
      if (signalsSent.some((s) => s.sig === 'SIGKILL')) return emptyTable;
      return aliveTable;
    },
    killFn: (pid, sig) => {
      signalsSent.push({ pid, sig });
    },
  });
  assert.ok(
    signalsSent.some((s) => s.pid === 201 && s.sig === 'SIGKILL'),
    `transient ps failure during grace poll must not skip SIGKILL: ${JSON.stringify(signalsSent)}`
  );
  assert.deepEqual(transientResult.remaining, []);
  assert.equal(transientResult.tableReadError, undefined);

  // 3. Final verification read failure reports tableReadError.
  let finalReadCount = 0;
  const finalFail = await reapProcessTree({
    rootPid: 200,
    forceKillOnly: true,
    killWaitMs: 20,
    pollMs: 10,
    readTable: async () => {
      finalReadCount += 1;
      if (finalReadCount === 1) return aliveTable;
      throw Object.assign(Error('final ps timeout'), { killed: true });
    },
    killFn: () => {},
  });
  assert.equal(finalFail.killed, 1);
  assert.match(finalFail.tableReadError ?? '', /final ps timeout/);

  // 4. Pre-kill read failure must NOT fall through to unverified SIGKILL on stale initialRead targets (F1).
  const preKillSignals = [];
  let preKillReadCount = 0;
  const preKillFail = await reapProcessTree({
    rootPid: 200,
    graceMs: 10,
    killWaitMs: 10,
    pollMs: 10,
    readTable: async () => {
      preKillReadCount += 1;
      if (preKillReadCount === 1) return aliveTable;
      throw Object.assign(Error('pre-kill ps timeout'), { killed: true });
    },
    killFn: (pid, sig) => {
      preKillSignals.push({ pid, sig });
    },
  });
  assert.equal(
    preKillSignals.some((s) => s.sig === 'SIGKILL'),
    false,
    `must never send SIGKILL without a fresh verified ps read: ${JSON.stringify(preKillSignals)}`
  );
  assert.equal(preKillFail.killed, 0);
  assert.match(preKillFail.tableReadError ?? '', /pre-kill ps timeout/);

  // 5. ESRCH on SIGKILL must not inflate result.killed (F1).
  let esrchReadCount = 0;
  const esrchResult = await reapProcessTree({
    rootPid: 200,
    forceKillOnly: true,
    killWaitMs: 20,
    pollMs: 10,
    readTable: async () => {
      esrchReadCount += 1;
      return esrchReadCount === 1 ? aliveTable : emptyTable;
    },
    killFn: () => {
      throw Object.assign(Error('ESRCH'), { code: 'ESRCH' });
    },
  });
  assert.equal(esrchResult.killed, 0);
  assert.deepEqual(esrchResult.remaining, []);
});
