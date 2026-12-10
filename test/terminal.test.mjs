import { spawn } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { captureTerminalRecipe, keyInput, renderTerminalTake, stepInput, terminalTheme, terminalThemes } from '../src/terminal.mjs';
import { captureRun } from '../src/run.mjs';
import { reviewRun } from '../src/review.mjs';

const application = String.raw`import os,sys,tty
from pathlib import Path
tty.setraw(sys.stdin.fileno())
Path('child.pid').write_text(str(os.getpid()))
sys.stdout.write('\x1b[2J\x1b[Hselected: alpha');sys.stdout.flush()
while True:
 key=sys.stdin.read(1)
 if key=='j':
  sys.stdout.write('\x1b[Hselected: beta ');sys.stdout.flush()
 if key=='k':
  sys.stdout.write('\x1b[Hselected: alpha');sys.stdout.flush()
`;

// Starts slowly, then echoes every byte it receives as hex: what each declarative action really typed
const echo = String.raw`import os,sys,time,tty
from pathlib import Path
tty.setraw(sys.stdin.fileno())
with open('launches','a') as f: f.write('x')
time.sleep(0.6)
sys.stdout.write('\x1b[?25l\x1b[2J\x1b[H\x1b[38;2;255;0;0mready\x1b[0m');sys.stdout.flush()
seen=b''
while True:
 seen+=os.read(0,64)
 sys.stdout.write('\x1b[2;1H\x1b[2Kgot:'+seen.hex());sys.stdout.flush()
`;

async function inTemporary(run) {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-terminal-'));
  try { return await run(cwd); } finally { await rm(cwd, { recursive: true, force: true }); }
}

test('records real PTY input in order, checks each waitFor and cleans up the child', () => inTemporary(async cwd => {
  const result = await captureTerminalRecipe({ name: 'navigation', cwd, out: join(cwd, 'out'), recipe: {
    command: ['python3', '-c', application], columns: 30, rows: 6, format: 'cast',
    steps: [{ waitFor: 'selected: alpha' }, { key: 'j', label: 'down' }, { waitFor: 'selected: beta' }, { hold: 0.2 }],
  } });
  assert.ok(result.take.endsWith('.cast'));
  const lines = (await readFile(result.take, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(lines.some(row => row[1] === 'o' && row[2].includes('selected: beta')));
  assert.deepEqual(result.checkpoints.map(check => [check.expect, check.passed]), [[['selected: alpha'], true], [['selected: beta'], true]]);
  assert.deepEqual(result.events.map(event => [event.input, event.kind, event.label]), [['j', 'key', 'down']]);
  assert.ok(result.duration >= 0.2, 'the take lasts until the last hold ends');
  assert.equal(lines.at(-1)[1], 'm');
  const pid = Number(await readFile(join(cwd, 'child.pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}));

test('a waitFor that never appears fails after its timeout, with the screen, and cleans up', () => inTemporary(async cwd => {
  const started = Date.now();
  await assert.rejects(captureTerminalRecipe({ name: 'missing', cwd, out: join(cwd, 'out'), recipe: {
    command: ['python3', '-c', application], columns: 30, rows: 6, format: 'cast',
    steps: [{ waitFor: 'selected: alpha' }, { key: 'j' }, { waitFor: 'selected: nonexistent', timeout: 0.8 }],
  } }), /waitFor timed out after 0\.8s: selected: nonexistent[\s\S]*selected: /);
  assert.ok(Date.now() - started < 6000);
  const pid = Number(await readFile(join(cwd, 'child.pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}));

test('replay re-checks each waitFor at the moment it was met, not at the end of the take', () => inTemporary(async cwd => {
  const result = await captureTerminalRecipe({ name: 'moment', cwd, out: join(cwd, 'out'), recipe: {
    command: ['python3', '-c', application], columns: 30, rows: 6, format: 'cast',
    steps: [{ waitFor: 'selected: alpha' }, { key: 'j' }, { waitFor: 'selected: beta' }, { key: 'k' }, { waitFor: 'selected: alpha' }, { hold: 0.1 }],
  } });
  assert.deepEqual(result.checkpoints.map(check => check.expect[0]), ['selected: alpha', 'selected: beta', 'selected: alpha']);
  assert.ok(result.checkpoints.every(check => check.passed));
  assert.match(result.checkpoints[1].screen, /selected: beta/, 'the beta screen was seen at its own moment');
}));

test('cleans a TERM-ignoring grandchild after its direct parent exits', () => inTemporary(async cwd => {
  let pid;
  const child = "import signal,time,os;from pathlib import Path;signal.signal(signal.SIGTERM,signal.SIG_IGN);Path('grandchild.pid').write_text(str(os.getpid()));time.sleep(60)";
  const app = `import subprocess,sys,time\nsubprocess.Popen([sys.executable,'-c',${JSON.stringify(child)}])\nprint('ready',flush=True)\ntime.sleep(60)`;
  try {
    await captureTerminalRecipe({ name: 'descendants', cwd, out: join(cwd, 'out'), recipe: {
      command: ['python3', '-c', app], columns: 30, rows: 6, format: 'cast', steps: [{ waitFor: 'ready' }, { hold: 0.3 }],
    } });
    pid = Number(await readFile(join(cwd, 'grandchild.pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    if (!pid) try { pid = Number(await readFile(join(cwd, 'grandchild.pid'), 'utf8')); } catch {}
    if (pid) try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}));

test('startCapture starts the animation the moment its waitFor is met; declarative keys, wheel and click type SGR bytes', () => inTemporary(async cwd => {
  const result = await captureTerminalRecipe({ name: 'scenario', cwd, out: join(cwd, 'out'), recipe: {
    command: ['python3', '-c', echo], columns: 40, rows: 4, theme: 'seti', format: 'webp', fps: 4,
    steps: [
      { waitFor: 'ready', startCapture: true, timeout: 10 },
      { key: 'Down' }, { key: 'Shift+Tab' }, { key: ['Ctrl+C', 'Enter'] },
      { wheel: { col: 3, row: 2, down: 2 } }, { wheel: { col: 3, row: 2, up: 1 } },
      { click: { col: 4, row: 1, button: 'right' } },
      { hold: 0.5 },
    ],
  } });
  const cast = (await readFile(result.take, 'utf8')).trim().split('\n').map(JSON.parse);
  const ready = cast.find(row => row[1] === 'o' && row[2].includes('ready'));
  assert.equal(result.captureStart, ready[0], 'the capture starts at the very output event that showed "ready"');
  assert.ok(result.captureStart >= 0.5, 'the app took its time to start; nothing guessed it');
  const typed = '\x1b[B' + '\x1b[Z' + '\x03\r' + '\x1b[<65;3;2M'.repeat(2) + '\x1b[<64;3;2M' + '\x1b[<2;4;1M\x1b[<2;4;1m';
  assert.equal(result.events.map(event => event.input).join(''), typed);
  assert.deepEqual(result.events.map(event => event.kind), ['key', 'key', 'key', 'wheel', 'wheel', 'click']);
  assert.ok(cast.some(row => row[1] === 'o' && row[2].includes('got:' + Buffer.from(typed).toString('hex'))), 'the app received every byte');
  // The animation opens on the "ready" screen, never on the blank start-up before it
  const { data, info } = await sharp(result.file, { animated: true }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let red = 0;
  for (let i = 0; i < info.width * result.height * 3; i += 3) if (data[i] > 200 && data[i + 1] < 60 && data[i + 2] < 60) red++;
  assert.ok(red > 20, 'first frame shows "ready"');
  assert.deepEqual([data[0], data[1], data[2]], [0x11, 0x12, 0x13], 'the seti preset paints the background');
  assert.ok(Math.abs(result.duration - (result.takeDuration - result.captureStart)) <= 0.25, 'the animation runs from capture start to the end');
}));

test('one PTY take renders several outputs, recorded and reviewed in the manifest', () => inTemporary(async cwd => {
  const out = join(cwd, 'out');
  const config = { recipes: { overview: {
    source: 'terminal', command: ['python3', '-c', echo], columns: 40, rows: 4, theme: 'prolight', fps: 2,
    steps: [{ waitFor: 'ready', startCapture: true }, { hold: 1.1 }, { key: 'x' }, { waitFor: 'got:78' }, { hold: 0.6 }],
    outputs: [{ suffix: '-still', format: 'png', at: 0.2 }, { format: 'webp' }, { name: 'overview-clip', format: 'mp4', fps: 4 }],
  } } };
  const report = await captureRun({ config, cwd, out });
  assert.equal(await readFile(join(cwd, 'launches'), 'utf8'), 'x', 'the application ran once');
  const entry = report.recipes.overview;
  assert.equal(entry.file, 'overview-still.png');
  assert.deepEqual(entry.outputs.map(output => output.file), ['overview-still.png', 'overview.webp', 'overview-clip.mp4']);
  assert.deepEqual((await readdir(join(out, 'takes'))).filter(name => name.endsWith('.cast')), ['overview.cast']);
  const still = await sharp(join(out, 'overview-still.png')).removeAlpha().raw().toBuffer();
  assert.deepEqual([...still.subarray(0, 3)], [255, 255, 255], 'the prolight preset paints the background');
  assert.ok(entry.outputs[1].frames >= 2, 'the WebP shows the screen before and after the key');
  assert.equal(entry.outputs[2].frames, Math.round(entry.outputs[2].duration * 4));
  assert.equal((await reviewRun({ manifest: join(out, 'run.json') })).ok, true);
  // A secondary video gets the same checks as a primary one: a wrong frame count fails review
  const manifest = JSON.parse(await readFile(join(out, 'run.json'), 'utf8'));
  manifest.recipes.overview.outputs[2].frames += 1;
  await writeFile(join(out, 'run.json'), JSON.stringify(manifest));
  const review = await reviewRun({ manifest: join(out, 'run.json') });
  assert.equal(review.ok, false);
  assert.ok(review.checks.some(check => !check.ok && /overview-clip\.mp4 frames/.test(check.message)), JSON.stringify(review.checks.filter(check => !check.ok)));
}));

test('an output named like another recipe is refused before anything is captured', () => inTemporary(async cwd => {
  const terminal = { source: 'terminal', command: ['python3', '-c', echo], columns: 20, rows: 3, steps: [{ waitFor: 'ready' }] };
  const config = { recipes: { dashboard: terminal, overview: { ...terminal, outputs: [{ name: 'dashboard', format: 'png' }] } } };
  await assert.rejects(captureRun({ config, cwd, out: join(cwd, 'out'), only: 'overview' }), /recipes dashboard and overview both write dashboard\.\*/);
  await assert.rejects(readFile(join(cwd, 'launches')), { code: 'ENOENT' }, 'nothing was launched');
  // An unfinished recipe the run does not select blocks nothing
  const unfinished = { recipes: { overview: terminal, draft: { source: 'terminal', format: 'png', outputs: [] } } };
  const report = await captureRun({ config: unfinished, cwd, out: join(cwd, 'out'), only: 'overview' });
  assert.equal(report.recipes.overview.status, 'complete');
}));

test('a command that prints and exits is captured; an input after its exit, or a failing exit, is refused', () => inTemporary(async cwd => {
  const recipe = { command: ['python3', '-c', 'print("ready")'], columns: 20, rows: 3, steps: [{ waitFor: 'ready' }] };
  const still = await captureTerminalRecipe({ name: 'short', cwd, out: join(cwd, 'out'), recipe });
  assert.deepEqual(still.checkpoints.map(check => check.passed), [true]);
  assert.equal(still.frames, 1);
  await assert.rejects(captureTerminalRecipe({ name: 'late-key', cwd, out: join(cwd, 'out'), recipe: { ...recipe, steps: [{ waitFor: 'ready' }, { hold: 0.3 }, { key: 'x' }] } }),
    /exited \(exit 0\) before an input step/);
  await assert.rejects(captureTerminalRecipe({ name: 'failing', cwd, out: join(cwd, 'out'), recipe: { ...recipe, command: ['python3', '-c', 'import sys; print("ready"); sys.exit(3)'] } }),
    /failed \(exit 3\)/);
  // A command that fails before its screen appears fails the capture at once, not at the waitFor's timeout
  const started = Date.now();
  await assert.rejects(captureTerminalRecipe({ name: 'crash', cwd, out: join(cwd, 'out'), recipe: { ...recipe, command: ['python3', '-c', 'import sys; print("oops"); sys.exit(2)'], steps: [{ waitFor: 'ready', timeout: 10 }] } }),
    /failed \(exit 2\)/);
  assert.ok(Date.now() - started < 5000, `failed after ${Date.now() - started} ms`);
}));

// The driver on a loaded machine: it first looks at the terminal a second after the command has exited. macOS has by
// then discarded the output of a terminal nobody holds; the shim does the same, so Linux fails alike.
const starvedPython = String.raw`#!/usr/bin/env python3
import os, pty, runpy, select, subprocess, sys, time
openpty, popen, wait = pty.openpty, subprocess.Popen, select.select
terminal, child = [], []
def open_terminal():
    terminal.extend(openpty())
    return tuple(terminal)
class Command(popen):
    def __init__(self, *args, **options):
        super().__init__(*args, **options)
        child.append(self)
def late(*args):
    select.select = wait
    child[0].wait()
    time.sleep(1)
    try:
        os.fstat(terminal[1])
    except OSError:
        if wait([terminal[0]], [], [], 0)[0]:
            try:
                os.read(terminal[0], 65536)
            except OSError:
                pass
    return wait(*args)
pty.openpty, subprocess.Popen, select.select = open_terminal, Command, late
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
`;

test('the output of a command that exits is captured however late the driver reads it', () => inTemporary(async cwd => {
  const python = join(cwd, 'starved-python');
  await writeFile(python, starvedPython, { mode: 0o755 });
  const result = await captureTerminalRecipe({ name: 'starved', cwd, out: join(cwd, 'out'), recipe: {
    command: ['python3', '-c', 'print("ready")'], python, columns: 20, rows: 3, format: 'cast', steps: [{ waitFor: 'ready', timeout: 3 }],
  } });
  assert.deepEqual(result.checkpoints.map(check => check.passed), [true]);
}));

test('an input after the command closed its terminal is refused, though the command still runs', () => inTemporary(async cwd => {
  const command = ['python3', '-c', 'import os,time; print("ready", flush=True); [os.close(fd) for fd in (0, 1, 2)]; time.sleep(60)'];
  await assert.rejects(captureTerminalRecipe({ name: 'closed', cwd, out: join(cwd, 'out'), recipe: {
    command, columns: 20, rows: 3, format: 'cast', steps: [{ waitFor: 'ready' }, { hold: 0.3 }, { key: 'x' }],
  } }), /closed its terminal before an input step/);
}));

// Runs the driver with a Python that first executes `patch`. The orders arrive with the configuration; with `until`,
// the capture ends (by `finish`) once the output has that text, or after five seconds without it
async function driver(cwd, { patch = '', command, orders = [], until, finish = child => child.stdin.write('{"end":true}\n'), ...options }) {
  const python = `import runpy, sys\nsys.argv = sys.argv[1:]\n${patch}\nrunpy.run_path(sys.argv[0], run_name='__main__')`;
  const child = spawn('python3', ['-c', python, fileURLToPath(new URL('../src/terminal-record.py', import.meta.url))], { cwd });
  let output = '', errors = '';
  let finished = false;
  const end = () => { if (!finished) finish(child); finished = true; };
  const giveUp = until && setTimeout(end, 5000);
  child.stdout.on('data', chunk => { output += chunk; if (until && output.includes(until)) end(); });
  child.stderr.on('data', chunk => { errors += chunk; });
  const config = { command: ['python3', '-c', command], columns: 20, rows: 3, cwd, duration: 10, cast: join(cwd, 'take.cast'), actions: join(cwd, 'take.json'), ...options };
  child.stdin.on('error', () => {});
  child.stdin.write([config, ...orders].map(order => JSON.stringify(order) + '\n').join(''));
  const code = await new Promise(done => child.on('close', done));
  clearTimeout(giveUp);
  return { code, output, errors };
}

test('the last output of a process that outlives the command is captured', () => inTemporary(async cwd => {
  // Reopening a terminal takes long here, and what was written to it meanwhile is gone, as on macOS
  const patch = String.raw`
import os, pty, select, time
openpty, reopen, master = pty.openpty, os.open, []
def open_terminal():
    pair = openpty()
    master.append(pair[0])
    return pair
def late_open(path, *args, **options):
    if str(path).startswith('/dev/') and master:
        time.sleep(.5)
        if select.select(master, [], [], 0)[0]:
            try:
                os.read(master[0], 65536)
            except OSError:
                pass
    return reopen(path, *args, **options)
pty.openpty, os.open = open_terminal, late_open`;
  const { code, output, errors } = await driver(cwd, { patch, until: 'gc-final',
    command: 'import subprocess; print("ready", flush=True); subprocess.Popen(["sh", "-c", "sleep 0.3; echo gc-final"])' });
  assert.equal(code, 0, errors);
  assert.match(output, /gc-final/);
}));

test('the exit is reported after the output the command left, not before it', () => inTemporary(async cwd => {
  // The command prints and exits right after the driver has looked for output and found none
  const patch = String.raw`
import select, subprocess
wait, child = select.select, []
class Command(subprocess.Popen):
    def __init__(self, *args, **options):
        super().__init__(*args, **options)
        child.append(self)
def look(r, w, x, timeout):
    found = wait(r, w, x, timeout)
    if timeout and not found[0]:
        child[0].wait()
    return found
subprocess.Popen, select.select = Command, look`;
  const { output } = await driver(cwd, { patch, until: '"exit"', command: 'import time; time.sleep(.3); print("ready")' });
  assert.match(output, /ready[\s\S]*"exit": 0/);
}));

test('cleanup signals no group once the pid of the exited command belongs to another process', () => inTemporary(async cwd => {
  // Reports each signal to a group; `taken` makes the lookup of the reaped command's pid find a process
  const patch = taken => String.raw`
import os, sys
signal_group, look = os.killpg, os.kill
def killpg(group, number):
    sys.stderr.write('killpg %d\n' % number)
    return signal_group(group, number)
os.killpg = killpg
if ${taken ? 'True' : 'False'}:
    os.kill = lambda pid, number: None if number == 0 else look(pid, number)`;
  // The descendant outlives the command in its group
  const command = 'import subprocess; from pathlib import Path; Path("child.pid").write_text(str(subprocess.Popen(["sleep", "60"]).pid)); print("ready")';
  const childPid = async () => Number(await readFile(join(cwd, 'child.pid'), 'utf8'));
  const reused = await driver(cwd, { patch: patch(true), command, until: '"exit"' });
  process.kill(await childPid(), 'SIGKILL');
  assert.equal(reused.code, 0, reused.errors);
  assert.doesNotMatch(reused.errors, /killpg/);
  const own = await driver(cwd, { patch: patch(false), command, until: '"exit"' });
  assert.match(own.errors, /killpg 15/);
  const pid = await childPid();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'a descendant of the exited command is still cleaned up');
}));

test('a second SIGTERM does not cut the cleanup short', () => inTemporary(async cwd => {
  const command = 'import os,signal,time; from pathlib import Path; signal.signal(signal.SIGTERM, signal.SIG_IGN); Path("child.pid").write_text(str(os.getpid())); print("ready", flush=True); time.sleep(60)';
  const { code } = await driver(cwd, { command, until: 'ready', finish: child => {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGTERM'), 50);
  } });
  const pid = Number(await readFile(join(cwd, 'child.pid'), 'utf8'));
  try {
    assert.equal(code, 143);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally { try { process.kill(pid, 'SIGKILL'); } catch {} }
}));

test('an input is refused when the command closed its terminal and its last output is still unread', () => inTemporary(async cwd => {
  const patch = String.raw`
import os, subprocess, time
class Command(subprocess.Popen):
    def __init__(self, *args, **options):
        super().__init__(*args, **options)
        while not os.path.exists('closed'):
            time.sleep(.01)
subprocess.Popen = Command`;
  const { code, errors } = await driver(cwd, { patch, orders: [{ input: 'x' }, { end: true }],
    command: 'import os,time; print("ready", flush=True); [os.close(fd) for fd in (0, 1, 2)]; open("closed", "w").close(); time.sleep(60)' });
  assert.equal(code, 1);
  assert.match(errors, /closed its terminal before an input step/);
}));

test('an input reaches a command that prints without pause', () => inTemporary(async cwd => {
  // The driver never finds the terminal quiet: it waits for the output that is always coming
  const patch = String.raw`
import select
wait = select.select
select.select = lambda r, w, x, timeout: wait(r, w, x, timeout or None)`;
  const { code, errors } = await driver(cwd, { patch, maxBytes: 4 * 1024 * 1024, orders: [{ input: 'x' }, { end: true }],
    command: 'while True: print("x" * 500)' });
  assert.equal(code, 0, errors);
  assert.equal(JSON.parse(await readFile(join(cwd, 'take.json'), 'utf8')).actions[0].input, 'x');
}));

test('a startCapture of its own marks the moment it is reached', () => inTemporary(async cwd => {
  const result = await captureTerminalRecipe({ name: 'later', cwd, out: join(cwd, 'out'), recipe: {
    command: ['python3', '-c', echo], columns: 20, rows: 3, format: 'webp', fps: 4,
    steps: [{ waitFor: 'ready' }, { hold: 0.8 }, { startCapture: true }, { hold: 0.5 }],
  } });
  const ready = result.checkpoints[0].at;
  assert.ok(result.captureStart >= ready + 0.75, `capture starts after the hold: ${result.captureStart} vs ${ready}`);
  assert.ok(Math.abs(result.duration - (result.takeDuration - result.captureStart)) <= 0.25);
}));

test('theme presets resolve by name; unknown names and leftover timed steps are refused', async () => {
  assert.equal(terminalTheme('seti').bg, '#111213');
  assert.equal(terminalTheme('prolight').bg, '#ffffff');
  assert.equal(terminalTheme('ghostty'), terminalThemes.ghostty);
  assert.throws(() => terminalTheme('dracula'), /Unknown terminal theme "dracula"/);
  const recipe = { command: ['true'], columns: 20, rows: 4 };
  await assert.rejects(captureTerminalRecipe({ name: 'old', out: tmpdir(), recipe: { ...recipe, steps: [{ at: 1, input: 'j' }] } }), /unknown "at" \(steps run in order/);
  await assert.rejects(captureTerminalRecipe({ name: 'old', out: tmpdir(), recipe: { ...recipe, duration: 2 } }), /take no duration/);
  await assert.rejects(captureTerminalRecipe({ name: 'two', out: tmpdir(), recipe: { ...recipe, steps: [{ key: 'j', input: 'k' }] } }), /one of input, key, wheel, click/);
  await assert.rejects(captureTerminalRecipe({ name: 'off', out: tmpdir(), recipe: { ...recipe, steps: [{ wheel: { col: 21, row: 1, down: 1 } }] } }), /col \(1–20\)/);
  await assert.rejects(captureTerminalRecipe({ name: 'both', out: tmpdir(), recipe: { ...recipe, format: 'png', outputs: [{ format: 'webp' }] } }), /outputs and format/);
  await assert.rejects(captureTerminalRecipe({ name: 'same', out: tmpdir(), recipe: { ...recipe, outputs: [{ format: 'png', at: 0 }, { format: 'png', at: 1 }] } }), /Two terminal outputs write same\.png/);
});

test('keys follow the terminal: arrows in application cursor mode, control and alt chords', () => {
  assert.equal(keyInput('Up'), '\x1b[A');
  assert.equal(keyInput('Up', true), '\x1bOA');
  assert.equal(keyInput('Ctrl+C'), '\x03');
  assert.equal(keyInput('Alt+x'), '\x1bx');
  assert.equal(keyInput('PageDown'), '\x1b[6~');
  assert.equal(keyInput('Space'), ' ');
  assert.equal(keyInput('2'), '2');
  assert.throws(() => keyInput('Hyper'), /Unknown terminal key/);
  assert.equal(stepInput({ click: { col: 1, row: 1 } }), '\x1b[<0;1;1M\x1b[<0;1;1m');
  assert.equal(stepInput({ hold: 1 }), undefined);
});

test('a re-render of a take accepts a theme preset by name', () => inTemporary(async cwd => {
  const take = await captureTerminalRecipe({ name: 'plain', cwd, out: join(cwd, 'out'), recipe: {
    command: ['python3', '-c', application], columns: 30, rows: 6, format: 'cast', steps: [{ waitFor: 'selected: alpha' }, { hold: 0.1 }],
  } });
  const result = await renderTerminalTake({ cast: take.take, name: 'light', out: join(cwd, 'out'), recipe: { format: 'png', theme: 'prolight' } });
  const pixels = await sharp(result.file).removeAlpha().raw().toBuffer();
  assert.deepEqual([...pixels.subarray(0, 3)], [255, 255, 255]);
}));
