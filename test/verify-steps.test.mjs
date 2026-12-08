// The gate's shape (.lanefather.toml): every test file runs in exactly one step, every TEST_GROUPS entry has a
// matching [[checks.steps]] entry with up-to-date reachableInputs, every tracked file is owned or inert, and scoped
// lane checks select only the steps a change can break.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_GROUPS, testFile } from '../scripts/test-groups.mjs';
import { reachableInputs, repositoryRoot } from '../scripts/step-inputs.mjs';
import {
  buildSlotfatherArgs,
  buildSteps,
  FAST_TIMEOUT_SEC,
  formatFailureLine,
  HEAVY_TIMEOUT_SEC,
  parseArgs,
  runStep,
  shouldSelfLease,
} from '../scripts/verify.mjs';

const ROOT = repositoryRoot();
const FULL_RUN_INPUTS = ['package.json', 'bun.lock', 'scripts/run-tests.mjs'];

function stripComment(line) {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlValue(raw) {
  const text = raw.trim();
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text.startsWith('"') && text.endsWith('"')) return JSON.parse(text);
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let current = '';
    let inString = false;
    let escaped = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (inString) {
        current += ch;
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
        current += ch;
      } else if (ch === ',') {
        if (current.trim()) items.push(parseTomlValue(current));
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) items.push(parseTomlValue(current));
    return items;
  }
  throw new Error(`unsupported TOML value: ${text}`);
}

function parseKey(raw) {
  const trimmed = raw.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? JSON.parse(trimmed) : trimmed;
}

function parseLanefatherToml(text) {
  const root = {};
  let target = root;
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const line = stripComment(lines[i]).trim();
    if (!line) continue;

    if (line.startsWith('[[') && line.endsWith(']]')) {
      const parts = line.slice(2, -2).trim().split('.').map(parseKey);
      let cur = root;
      for (let p = 0; p < parts.length - 1; p += 1) {
        cur[parts[p]] ??= {};
        cur = cur[parts[p]];
      }
      const last = parts.at(-1);
      cur[last] ??= [];
      const entry = {};
      cur[last].push(entry);
      target = entry;
      continue;
    }

    if (line.startsWith('[') && line.endsWith(']')) {
      const parts = line.slice(1, -1).trim().split('.').map(parseKey);
      let cur = root;
      for (const part of parts) {
        cur[part] ??= {};
        cur = cur[part];
      }
      target = cur;
      continue;
    }

    const eq = line.indexOf('=');
    if (eq === -1) throw new Error(`unexpected TOML line: ${line}`);
    const key = parseKey(line.slice(0, eq));
    let valText = line.slice(eq + 1).trim();

    if (valText.startsWith('[') && !valText.endsWith(']')) {
      while (i + 1 < lines.length) {
        i += 1;
        const next = stripComment(lines[i]).trim();
        if (!next) continue;
        valText += ` ${next}`;
        if (next.endsWith(']')) break;
      }
    }

    target[key] = parseTomlValue(valText);
  }
  return root;
}

function normalizeRelpath(raw, convertBackslash = false) {
  let text = convertBackslash ? raw.replaceAll('\\', '/') : raw;
  while (text.startsWith('./')) text = text.slice(2);
  return text.replace(/^\/+/, '');
}

function escapeRegex(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Mirrors lanefather/builtin_verify.py `_compile_glob` POSIX glob semantics.
function compileGlob(pattern) {
  const norm = normalizeRelpath(pattern, true);
  if (norm === '**') return /^.*$/;
  const out = ['^'];
  let i = 0;
  const n = norm.length;
  while (i < n) {
    if (norm.startsWith('**/', i)) {
      out.push('(?:.+/)?');
      i += 3;
      continue;
    }
    if (norm.startsWith('/**', i) && i + 3 === n) {
      out.push('(?:/.*)?');
      i += 3;
      continue;
    }
    if (norm.startsWith('**', i)) {
      out.push('.*');
      i += 2;
      continue;
    }
    const ch = norm[i];
    if (ch === '*') {
      out.push('[^/]*');
      i += 1;
    } else if (ch === '?') {
      out.push('[^/]');
      i += 1;
    } else if (ch === '[') {
      let j = i + 1;
      if (j < n && (norm[j] === '!' || norm[j] === '^')) j += 1;
      if (j < n && norm[j] === ']') j += 1;
      while (j < n && norm[j] !== ']') j += 1;
      if (j >= n) {
        out.push(escapeRegex(ch));
        i += 1;
      } else {
        let body = norm.slice(i + 1, j);
        if (body.startsWith('!')) body = `^${body.slice(1)}`;
        body = body.replaceAll('\\', '\\\\');
        out.push(`(?!/)[${body}]`);
        i = j + 1;
      }
    } else {
      out.push(escapeRegex(ch));
      i += 1;
    }
  }
  out.push('$');
  return new RegExp(out.join(''));
}

function matchesAny(patterns, filePath) {
  const normalized = normalizeRelpath(filePath);
  return patterns.some((pattern) => compileGlob(pattern).test(normalized));
}

const config = parseLanefatherToml(readFileSync(join(ROOT, '.lanefather.toml'), 'utf8'));
const checks = config.checks ?? {};
const steps = checks.steps ?? [];
const runnerGlobs = [...new Set(['.lanefather.toml', '.githooks/pre-push', ...(checks.runner ?? [])])];
const inertGlobs = checks.inert ?? [];

function plan(paths) {
  const runnerHit = paths.some((filePath) => matchesAny(runnerGlobs, filePath));
  const stepPaths = new Map(steps.map((step) => [step.name, []]));
  const unowned = [];

  for (const filePath of paths) {
    let matchedStep = false;
    for (const step of steps) {
      if (step.inputs?.length && matchesAny(step.inputs, filePath)) {
        stepPaths.get(step.name).push(filePath);
        matchedStep = true;
      }
    }
    if (!runnerHit && !matchedStep && !matchesAny(inertGlobs, filePath)) {
      unowned.push(filePath);
    }
  }

  const full = runnerHit || unowned.length > 0;
  const selected = full
    ? steps.map((step) => step.name)
    : steps.filter((step) => stepPaths.get(step.name).length > 0).map((step) => step.name);
  return { full, unowned, selected: selected.sort() };
}

test('every test file runs in exactly one step', () => {
  const files = readdirSync(`${ROOT}/test`).filter((name) => name.endsWith('.test.mjs')).map((name) => `test/${name}`).sort();
  const grouped = Object.values(TEST_GROUPS).flatMap((group) => group.files.map(testFile)).sort();
  assert.deepEqual(grouped, files);
});

test('every TEST_GROUPS entry matches [[checks.steps]] in .lanefather.toml with up-to-date reachableInputs', () => {
  const stepsByName = new Map(steps.map((step) => [step.name, step]));

  for (const [name, group] of Object.entries(TEST_GROUPS)) {
    const step = stepsByName.get(name);
    assert.ok(step, `.lanefather.toml is missing [[checks.steps]] for TEST_GROUPS entry "${name}"`);
    assert.deepEqual(step.command, ['node', 'scripts/run-tests.mjs', name]);
    assert.equal(step.memory, group.memory);
    assert.equal(Boolean(step.cheap), Boolean(group.cheap));
    assert.equal(step.timeout, group.heavy ? HEAVY_TIMEOUT_SEC : FAST_TIMEOUT_SEC);

    const expectedInputs = [...new Set([...reachableInputs(ROOT, group.files.map(testFile)), ...FULL_RUN_INPUTS])].sort();
    const actualInputs = [...new Set(step.inputs ?? [])].sort();
    assert.deepEqual(
      actualInputs,
      expectedInputs,
      `stale [[checks.steps]] inputs for "${name}" in .lanefather.toml`,
    );
  }

  for (const step of steps) {
    const expectedTimeout = TEST_GROUPS[step.name]?.heavy ? HEAVY_TIMEOUT_SEC : FAST_TIMEOUT_SEC;
    assert.equal(step.timeout, expectedTimeout, `step "${step.name}" timeout mismatch in .lanefather.toml`);
  }

  assert.equal(
    inertGlobs.includes('.lanefather.toml'),
    false,
    '.lanefather.toml must not be listed in [checks] inert',
  );

  for (const name of checks.canary ?? []) {
    assert.ok(stepsByName.has(name), `[checks] canary references unknown step "${name}"`);
  }
  for (const name of Object.keys(checks.min_slots ?? {})) {
    assert.ok(stepsByName.has(name), `[checks.min_slots] references unknown step "${name}"`);
  }
});

test('every tracked file is some step\'s input, the gate\'s own, or inert', () => {
  const tracked = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const unowned = tracked.filter((file) => plan([file]).unowned.length > 0);
  assert.deepEqual(unowned, [], 'name these in a step\'s inputs, runner, or inert in .lanefather.toml');
});

test('a lane check runs what a change can break, not the whole gate', () => {
  assert.deepEqual(plan(['test/terminal-render.test.mjs']).selected, ['lint', 'terminal-tests']);
  assert.deepEqual(plan(['test/render-timeline.test.mjs']).selected, ['lint', 'render-tests']);
  assert.deepEqual(plan(['docs/agents/checks.md', 'README.md']), { full: false, unowned: [], selected: [] });
  assert.deepEqual(plan(['src/catalog.mjs']).selected, ['lint', 'pipeline-tests']);
  assert.deepEqual(plan(['test/fixtures/benchmarks/recipes.mjs']).selected, ['lint', 'pipeline-tests']);
  assert.deepEqual(plan(['.github/workflows/ci.yml']).selected, ['kit', 'pipeline-tests', 'render-tests']);
  assert.deepEqual(plan(['bun.lock']).selected, steps.map((step) => step.name).sort());
  assert.equal(plan(['scripts/test-groups.mjs']).full, true);
  assert.equal(plan(['.lanefather.toml']).full, true);
});

test('scripts/verify.mjs flags, timeouts, Slotfather leasing, and release-gate failure lines', () => {
  assert.deepEqual(parseArgs([]), { release: false, keepGoing: false });
  assert.deepEqual(parseArgs(['--', '--release', '--keep-going']), { release: true, keepGoing: true });

  const bogus = spawnSync(process.execPath, [join(ROOT, 'scripts', 'verify.mjs'), '--bogus'], { encoding: 'utf8' });
  assert.equal(bogus.status, 2);
  assert.match(bogus.stderr, /unknown argument "--bogus"/);

  const verifySteps = buildSteps({ release: true });
  assert.deepEqual(
    verifySteps.map((step) => [step.name, step.timeoutSec]),
    steps.map((step) => [step.name, step.timeout]),
  );

  assert.equal(shouldSelfLease({}, true), true);
  assert.equal(shouldSelfLease({ SLOTFATHER_LEASE: 'lease-1' }, true), false);
  assert.equal(shouldSelfLease({ GITHUB_ACTIONS: 'true' }, true), false);
  assert.equal(shouldSelfLease({}, false), false);

  assert.deepEqual(
    buildSlotfatherArgs(['node', 'scripts/verify.mjs', '--release'], {}),
    ['run', '-n', '2', '--label', 'screen-kit verify', '--', 'node', 'scripts/verify.mjs', '--release'],
  );
  assert.deepEqual(
    buildSlotfatherArgs(['node', 'scripts/verify.mjs'], {
      PACKAGE_KIT_SLOT_WAIT: '120',
      PACKAGE_KIT_SLOT_PRIORITY: 'batch',
    }),
    ['run', '-n', '2', '--label', 'screen-kit verify', '--wait', '120', '--priority', 'batch', '--', 'node', 'scripts/verify.mjs'],
  );
  assert.deepEqual(
    buildSlotfatherArgs(['node', 'scripts/verify.mjs'], { PACKAGE_KIT_SLOT_WAIT: '0' }),
    ['run', '-n', '2', '--label', 'screen-kit verify', '--', 'node', 'scripts/verify.mjs'],
  );

  // Matches package-kit release-gate's parseFailedSteps regex: /^verify:\s+FAIL\s+(.+?)\s+\([^)]+\)\s*$/
  const releaseGatePattern = /^verify:\s+FAIL\s+(.+?)\s+\([^)]+\)\s*$/;
  for (const sample of [
    { name: 'lint', code: 1, signal: null, timedOut: false, timeoutSec: 300, durationMs: 1250 },
    { name: 'render-tests', code: 0, signal: null, timedOut: true, timeoutSec: 600, durationMs: 600000 },
    { name: 'terminal-tests', code: null, signal: 'SIGTERM', timedOut: false, timeoutSec: 300, durationMs: 2100 },
  ]) {
    const line = formatFailureLine(sample);
    const match = releaseGatePattern.exec(line);
    assert.ok(match, `expected release-gate pattern to match "${line}"`);
    assert.equal(match[1], sample.name);
  }
});

test('scripts/verify.mjs runStep kills surviving grandchildren on timeout and fails even if leader exits 0', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'screen-kit-verify-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pidFile = join(dir, 'grandchild.pid');
  const script = join(dir, 'leader.mjs');
  writeFileSync(
    script,
    `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const grandchild = spawn(
  process.execPath,
  ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
  { stdio: 'ignore' },
);
writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
process.on('SIGTERM', () => {
  process.exit(0);
});
setInterval(() => {}, 1000);
`,
  );

  const result = await runStep(
    { name: 'timeout-probe', command: [process.execPath, script], timeoutSec: 0.25 },
    { killGraceMs: 200, pollMs: 25, stdio: 'ignore' },
  );

  assert.equal(result.timedOut, true);
  assert.equal(result.code, 0);
  assert.equal(result.ok, false);

  const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  let alive = true;
  try {
    process.kill(grandchildPid, 0);
  } catch (error) {
    alive = error?.code === 'EPERM';
  }
  assert.equal(alive, false, `surviving grandchild PID ${grandchildPid} must be killed by SIGKILL escalation`);
});
