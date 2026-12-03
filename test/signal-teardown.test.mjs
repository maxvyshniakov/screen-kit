import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  collectOwnedTargets,
  createProcessSupervisor,
  parsePsLine,
  readProcessTable,
  reapProcessTree,
  shouldEnableSpawnfatherAdoption,
  signalExitCode,
} from '../src/internal/process-tree.mjs';

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli.mjs');

const BROWSER_CMD_RE = /(?:chrom(?:e|ium)|headless_shell)/i;
const COMPOSITOR_FFMPEG_RE = /\bffmpeg\b/i;

function waitForExit(child, timeoutMs = 15000) {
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

  const exitPromise = waitForExit(cli, 15000);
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

  while (Date.now() < pollDeadline) {
    if (cli.exitCode !== null || cli.signalCode !== null) {
      throw Error(`CLI exited before render browser+ffmpeg went live (code=${cli.exitCode}, signal=${cli.signalCode}): ${stderr}`);
    }
    const table = await readProcessTable();
    const { targets } = collectOwnedTargets(table, cli.pid);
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
    `expected both Remotion browser and compositor ffmpeg descendants of CLI ${cli.pid} within timeout, stderr: ${stderr}`
  );

  const exitPromise = waitForExit(cli, 15000);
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
