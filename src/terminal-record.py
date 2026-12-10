#!/usr/bin/env python3
"""Record a trusted command in an isolated PTY; JSON config arrives on stdin's first line.

The caller runs the recipe's steps: every recorded output event is also written to stdout as a JSON line {"t", "o"},
and stdin carries JSON-line commands: {"input", "label", "narration", "kind"} types now; {"check"} and {"start"} are
noted in the actions file ({"start": null} at the moment it arrives); {"end": true, "at": seconds | null} stops the
capture then (or at once). `duration` is the most a capture may last. A command may exit before the steps end: its
output is drained, stdout gets {"exit": status}, and the steps go on against its last screen, but an input step
after the exit, or an exit with a nonzero status, fails the capture.
"""
import codecs
import ctypes
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time


def read_config():
    """The first stdin line as JSON, and whatever arrived after it (live commands)."""
    data = b''
    while b'\n' not in data:
        chunk = os.read(0, 65536)
        if not chunk:
            break
        data += chunk
    line, _, rest = data.partition(b'\n')
    return json.loads(line), rest


DRAIN_BYTES = 256 * 1024


def terminal_name(master):
    """The slave's path, from the master. Not os.ttyname: on macOS it scans /dev and fails while other terminals come and go."""
    ptsname = ctypes.CDLL(None, use_errno=True).ptsname
    ptsname.restype = ctypes.c_char_p
    name = ptsname(master)
    if name is None:
        raise OSError(ctypes.get_errno(), 'ptsname failed')
    return os.fsdecode(name)


def process_exists(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def signal_group(process, number):
    """Signal the command's process group; False when there is none of ours to signal.

    The command may have been reaped minutes ago and its pid given to someone else. Neither macOS nor Linux gives out a
    pid while a group with that id exists, so a process with a reaped command's pid means the group is not ours."""
    if process.returncode is not None and process_exists(process.pid):
        return False
    try:
        os.killpg(process.pid, number)
    except (ProcessLookupError, PermissionError):
        return False
    return True


def stop(*_):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    sys.exit(143)


def record(config, leftover=b''):
    master, slave = pty.openpty()
    # The driver keeps the slave open too, to the end of the capture: macOS discards unread output once the last holder
    # has closed it, so a driver that a loaded machine kept waiting would read nothing
    slave_name = terminal_name(master)
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', config['rows'], config['columns'], 0, 0))
    environment = dict(os.environ, TERM='xterm-256color', COLORTERM='truecolor')
    environment.update(config.get('env', {}))
    process = None
    started = time.monotonic()
    events, actions, checks = [], [], []
    pending = b''
    pending_since = started
    # Decoded across reads, so a character split between two reads is never replaced
    decoder = codecs.getincrementaldecoder('utf-8')(errors='replace')
    limit = config['duration']
    end_at = None
    commands = leftover
    capture_start = None
    byte_count = 0
    # Until the master ends, which it can only do while the driver does not hold the slave, or when macOS revokes it
    terminal_open = True
    exit_reported = False

    def flush():
        nonlocal pending
        text = decoder.decode(pending)
        pending = b''
        if not text:
            return
        event = [round(time.monotonic() - started, 3), 'o', text]
        events.append(event)
        sys.stdout.write(json.dumps(dict(t=event[0], o=text), ensure_ascii=False) + '\n')
        sys.stdout.flush()

    def read_output():
        nonlocal pending, pending_since, byte_count, terminal_open
        try:
            chunk = os.read(master, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            chunk = b''
        if not chunk:
            terminal_open = False
            return
        if not pending:
            pending_since = time.monotonic()
        pending += chunk
        byte_count += len(chunk)
        if byte_count > config.get('maxBytes', 32 * 1024 * 1024):
            raise RuntimeError('terminal output exceeded maxBytes')

    def drain():
        """Read the output there is: True once none is waiting (or the terminal ended), False for a command that keeps
        printing. DRAIN_BYTES is more than a terminal holds, so a command that has closed it never gets that far."""
        stop = byte_count + DRAIN_BYTES
        while terminal_open and select.select([master], [], [], 0)[0]:
            if byte_count >= stop:
                return False
            read_output()
        return True

    def probe_terminal():
        """Before an input: let go of the slave for a moment, so the master ends if the command has closed its terminal.

        Only then. A process that writes and goes while nobody holds the slave can lose its output on macOS; here that
        ends the master too, and the capture fails with the reason. After the command's exit the slave stays held."""
        nonlocal slave
        if not drain() or not terminal_open:
            return
        held, slave = slave, None  # cleared first: a SIGTERM in between must not close it twice
        os.close(held)
        drain()
        if terminal_open:
            slave = os.open(slave_name, os.O_RDWR | os.O_NOCTTY)

    def act(step, elapsed):
        if step.get('input'):
            if process.poll() is None:
                probe_terminal()
            if process.poll() is not None:
                raise RuntimeError(f'terminal command exited (exit {process.returncode}) before an input step')
            if not terminal_open:
                raise RuntimeError('terminal command closed its terminal before an input step')
            os.write(master, step['input'].encode())
        action_entry = dict(at=round(elapsed, 3), input=step.get('input', ''))
        for key in ('label', 'narration', 'kind'):
            if key in step:
                action_entry[key] = step[key]
        actions.append(action_entry)

    def command(line, elapsed):
        nonlocal end_at, capture_start
        order = json.loads(line)
        if 'input' in order:
            act(order, elapsed)
        if 'check' in order:
            checks.append(order['check'])
        if 'start' in order:
            capture_start = round(elapsed, 3) if order['start'] is None else order['start']
        if order.get('end'):
            at = order.get('at')
            if at is not None and at < elapsed - .05:
                raise RuntimeError(f'terminal steps outlasted the duration ({elapsed:.2f}s > {at}s)')
            end_at = elapsed if at is None else at

    try:
        process = subprocess.Popen(config['command'], cwd=config['cwd'], env=environment,
                                   stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        while True:
            elapsed = time.monotonic() - started
            if end_at is not None and elapsed >= end_at:
                break
            if elapsed >= limit:
                raise RuntimeError(f'terminal capture reached its {limit}s limit before its steps ended')
            while b'\n' in commands:
                line, _, commands = commands.partition(b'\n')
                if line.strip():
                    command(line, elapsed)
            if end_at is not None and elapsed >= end_at:
                break
            readable, _, _ = select.select([master, 0] if terminal_open else [0], [], [], .02)
            if 0 in readable:
                data = os.read(0, 65536)
                if not data:
                    raise RuntimeError('terminal capture controller went away')
                commands += data
            if master in readable:
                read_output()
            if pending and (master not in readable or time.monotonic() - pending_since > .1):
                flush()
            if not exit_reported and process.poll() is not None:
                # The controller learns of the exit now, not at a waitFor's timeout, and after the output the command
                # left: it may have printed since the read above. A descendant may go on printing
                drain()
                if pending:
                    flush()
                sys.stdout.write(json.dumps(dict(exit=process.returncode)) + '\n')
                sys.stdout.flush()
                exit_reported = True
        if pending:
            flush()
        if process.poll() is not None and process.returncode != 0:
            raise RuntimeError(f'terminal command failed (exit {process.returncode})')
        duration = round(max(end_at, events[-1][0] if events else 0), 3)
        if not events:
            raise RuntimeError('terminal command produced no output')
        header = dict(version=2, width=config['columns'], height=config['rows'], timestamp=0)
        if config.get('theme'):
            header['theme'] = config['theme']
        # An end marker preserves intentional reading pauses after the last output.
        events.append([duration, 'm', 'end'])
        Path(config['cast']).write_text('\n'.join(json.dumps(row, ensure_ascii=False) for row in [header] + events) + '\n')
        summary = dict(actions=actions, checks=checks, duration=duration)
        if capture_start is not None:
            summary['start'] = capture_start
        Path(config['actions']).write_text(json.dumps(summary, indent=2) + '\n')
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)  # a second one must not cut the cleanup short
        if process is not None:
            signal_group(process, signal.SIGTERM)
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                signal_group(process, signal.SIGKILL)
                process.wait()
            # The group can outlive its leader: a descendant may ignore TERM even
            # when wait() above succeeds. This is our own newly-created session.
            signal_group(process, signal.SIGKILL)
            deadline = time.monotonic() + 1
            while time.monotonic() < deadline and signal_group(process, 0):
                time.sleep(.01)
        os.close(master)
        if slave is not None:
            os.close(slave)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, stop)
    record(*read_config())
