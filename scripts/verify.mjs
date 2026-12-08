#!/usr/bin/env node
// Full verification gate for CI (`ci.yml`, `release-npm.yml`), `package-kit release-gate`, and local `bun run verify`.
// Runs cheap checks first, then every test group in `scripts/test-groups.mjs`, with per-step process-group timeouts
// and automatic Slotfather two-slot self-leasing on local hosts.
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { TEST_GROUPS } from './test-groups.mjs';

const SIGNALS = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGTERM: 15,
};
export const FAST_TIMEOUT_SEC = 300;
export const HEAVY_TIMEOUT_SEC = 600;
export const KILL_GRACE_MS = 5000;
const DRAIN_POLL_MS = 50;
const SLOTFATHER_WAIT_EXPIRED = 75;

export function parseArgs(argv) {
  let release = false;
  let keepGoing = false;
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--release') {
      release = true;
      continue;
    }
    if (arg === '--keep-going') {
      keepGoing = true;
      continue;
    }
    console.error(`verify: unknown argument "${arg}" (supported: --release, --keep-going)`);
    process.exit(2);
  }
  return { release, keepGoing };
}

export function buildSteps({ release = false } = {}) {
  const cheapSteps = [
    {
      name: 'changelogs',
      command: ['bun', 'run', 'check:changelogs', ...(release ? ['--', '--release'] : [])],
      timeoutSec: FAST_TIMEOUT_SEC,
    },
    { name: 'kit', command: ['bun', 'run', 'check:kit'], timeoutSec: FAST_TIMEOUT_SEC },
    { name: 'lint', command: ['bun', 'run', 'lint'], timeoutSec: FAST_TIMEOUT_SEC },
  ];
  const heavySteps = [];

  for (const [name, group] of Object.entries(TEST_GROUPS)) {
    const step = {
      name,
      command: ['node', 'scripts/run-tests.mjs', name],
      timeoutSec: group.heavy ? HEAVY_TIMEOUT_SEC : FAST_TIMEOUT_SEC,
    };
    if (group.cheap) cheapSteps.push(step);
    else heavySteps.push(step);
  }

  return [...cheapSteps, ...heavySteps];
}

export function hasSlotfather(env = process.env) {
  if (process.platform === 'win32') return false;
  return spawnSync('sh', ['-c', 'command -v slotfather'], { env, stdio: 'ignore' }).status === 0;
}

export function shouldSelfLease(env = process.env, slotfatherAvailable = hasSlotfather(env)) {
  if (env.SLOTFATHER_LEASE) return false;
  if (env.GITHUB_ACTIONS) return false;
  return slotfatherAvailable;
}

export function buildSlotfatherArgs(scriptArgv, env = process.env) {
  const args = ['run', '-n', '2', '--label', 'screen-kit verify'];
  const wait = Number.parseInt(env.PACKAGE_KIT_SLOT_WAIT ?? '', 10);
  if (wait > 0) {
    args.push('--wait', String(wait));
  }
  const priority = env.PACKAGE_KIT_SLOT_PRIORITY?.trim();
  if (priority) {
    args.push('--priority', priority);
  }
  args.push('--', ...scriptArgv);
  return args;
}

function runUnderSlotfather(scriptArgv, env = process.env) {
  const args = buildSlotfatherArgs(scriptArgv, env);
  const wait = Number.parseInt(env.PACKAGE_KIT_SLOT_WAIT ?? '', 10);
  return new Promise((resolve) => {
    const child = spawn('slotfather', args, { env, stdio: 'inherit' });
    const forward = (signal) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    };
    const ignore = () => {};
    process.on('SIGTERM', forward);
    process.on('SIGHUP', forward);
    process.on('SIGINT', ignore);
    const release = () => {
      process.off('SIGTERM', forward);
      process.off('SIGHUP', forward);
      process.off('SIGINT', ignore);
    };

    child.once('error', (error) => {
      release();
      console.error(`verify: failed to start slotfather: ${error.message}`);
      resolve(127);
    });
    child.once('close', (code, signal) => {
      release();
      if (code === SLOTFATHER_WAIT_EXPIRED && wait > 0) {
        console.error(`verify: gave up waiting for 2 slots after ${wait}s (slotfather status shows the queue)`);
      }
      resolve(code ?? 128 + (SIGNALS[signal] ?? 1));
    });
  });
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatFailureReason(result) {
  if (result.timedOut) return `timed out after ${result.timeoutSec}s`;
  if (result.signal) return `signal ${result.signal}`;
  return `exit ${result.code ?? 1}`;
}

export function formatFailureLine(result) {
  const seconds = (result.durationMs / 1000).toFixed(1);
  return `verify: FAIL ${result.name} (${seconds}s, ${formatFailureReason(result)})`;
}

function signalProcessGroup(pgid, child, signal) {
  try {
    if (pgid) {
      process.kill(-pgid, signal);
    } else if (child && child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  } catch {
    // Process or process group may already have exited (ESRCH).
  }
}

function isProcessGroupAlive(pgid) {
  if (!pgid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

let activeStop = null;
let interruptedSignal = null;

function installSignalHandlers() {
  for (const signal of Object.keys(SIGNALS)) {
    process.on(signal, () => {
      if (!interruptedSignal) interruptedSignal = signal;
      if (activeStop) {
        activeStop(signal);
      } else {
        process.exit(128 + (SIGNALS[signal] ?? 1));
      }
    });
  }
}

export function runStep(step, { killGraceMs = KILL_GRACE_MS, pollMs = DRAIN_POLL_MS, stdio = 'inherit' } = {}) {
  const [cmd, ...args] = step.command;
  const timeoutSec = step.timeoutSec ?? FAST_TIMEOUT_SEC;
  const timeoutMs = timeoutSec * 1000;
  const started = performance.now();
  console.log(`\n==> [${step.name}] ${step.command.join(' ')}`);

  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio,
      detached: process.platform !== 'win32',
    });
    const pgid = process.platform !== 'win32' && child.pid ? child.pid : null;

    let timedOut = false;
    let escalated = false;
    let sigkillSent = false;
    let leaderExited = false;
    let exitCode = null;
    let exitSignal = null;
    let settled = false;
    let timeoutTimer = null;
    let sigkillTimer = null;
    let postKillTimer = null;
    let drainPollTimer = null;

    const settle = () => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (postKillTimer) clearTimeout(postKillTimer);
      if (drainPollTimer) clearInterval(drainPollTimer);
      activeStop = null;
      resolve({
        name: step.name,
        code: exitCode,
        signal: exitSignal,
        timedOut,
        timeoutSec,
        ok: !timedOut && !interruptedSignal && exitCode === 0 && exitSignal === null,
        durationMs: performance.now() - started,
      });
    };

    // Send the stop signal to the entire process group and schedule SIGKILL escalation.
    // Do NOT clear sigkillTimer when only the group leader exits, so surviving grandchildren are still killed.
    const triggerStop = (signal) => {
      signalProcessGroup(pgid, child, signal);
      if (!escalated) {
        escalated = true;
        sigkillTimer = setTimeout(() => {
          sigkillSent = true;
          signalProcessGroup(pgid, child, 'SIGKILL');
          if (leaderExited) {
            if (!pgid || !isProcessGroupAlive(pgid)) {
              settle();
            } else {
              postKillTimer = setTimeout(() => settle(), 500);
            }
          }
        }, killGraceMs);
      }
    };

    activeStop = triggerStop;

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        console.error(`verify: step "${step.name}" timed out after ${timeoutSec}s; sending SIGTERM`);
        triggerStop('SIGTERM');
      }, timeoutMs);
    }

    const onLeaderDone = (code, signal) => {
      if (leaderExited) return;
      leaderExited = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      exitCode = code;
      exitSignal = signal;

      if (!escalated || !pgid || sigkillSent || !isProcessGroupAlive(pgid)) {
        settle();
        return;
      }

      // Leader exited after SIGTERM, but grandchildren in the process group are still alive:
      // keep sigkillTimer armed and poll until either the group drains or SIGKILL fires.
      drainPollTimer = setInterval(() => {
        if (!isProcessGroupAlive(pgid)) {
          settle();
        }
      }, pollMs);
    };

    child.once('error', (error) => {
      console.error(`verify: failed to start "${step.name}": ${error.message}`);
      onLeaderDone(1, null);
    });
    child.once('exit', (code, signal) => {
      onLeaderDone(code ?? (signal ? null : 1), signal);
    });
  });
}

function printSummary(results, totalMs) {
  console.log('\n=== verify summary ===');
  for (const result of results) {
    const status = result.ok
      ? 'PASS'
      : result.timedOut
        ? 'TIMEOUT'
        : result.signal
          ? `SIGNAL(${result.signal})`
          : `FAIL(${result.code})`;
    console.log(`  ${status.padEnd(12)} ${result.name.padEnd(18)} ${formatSeconds(result.durationMs)}`);
  }
  console.log(`  Total: ${formatSeconds(totalMs)}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (shouldSelfLease()) {
    const code = await runUnderSlotfather([process.execPath, ...process.argv.slice(1)]);
    process.exit(code);
  }

  installSignalHandlers();

  const steps = buildSteps(options);
  const started = performance.now();
  const results = [];

  for (const step of steps) {
    if (interruptedSignal) break;
    const result = await runStep(step);
    results.push(result);
    if (!result.ok) {
      console.error(formatFailureLine(result));
      if (!options.keepGoing || interruptedSignal) {
        printSummary(results, performance.now() - started);
        if (interruptedSignal) {
          process.exit(128 + (SIGNALS[interruptedSignal] ?? 1));
        }
        process.exit(result.timedOut ? 1 : (result.code || 1));
      }
    }
  }

  printSummary(results, performance.now() - started);
  if (interruptedSignal) {
    process.exit(128 + (SIGNALS[interruptedSignal] ?? 1));
  }
  const firstFailure = results.find((result) => !result.ok);
  if (firstFailure) {
    process.exit(firstFailure.timedOut ? 1 : (firstFailure.code || 1));
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  await main();
}
