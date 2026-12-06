import { execFile } from 'node:child_process';
import { constants as osConstants } from 'node:os';

const sleep = (ms) => new Promise((done) => setTimeout(done, Math.max(0, ms)));

const PS_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*(.*)$/;

export const HANDLED_SIGNALS = Object.freeze(['SIGTERM', 'SIGINT', 'SIGHUP']);
export const DEFAULT_PS_TIMEOUT_MS = 15000;
const DEFAULT_PS_TIMEOUT_RETRIES = 1;

function isPsTimeoutError(error) {
  return Boolean(error && typeof error === 'object' && (error.killed === true || error.code === 'ETIMEDOUT'));
}

/** Return POSIX `128 + signalNumber` exit code (`SIGHUP` -> 129, `SIGINT` -> 130, `SIGTERM` -> 143). */
export function signalExitCode(sig) {
  const num = typeof sig === 'number' ? sig : osConstants.signals?.[sig];
  if (Number.isInteger(num) && num > 0) {
    return 128 + num;
  }
  return 1;
}

/** Whether optional Spawnfather adoption should be enabled for this process environment. */
export function shouldEnableSpawnfatherAdoption(env = process.env) {
  if (env.SCREEN_KIT_SPAWNFATHER === '0') return false;
  if (env.SCREEN_KIT_SPAWNFATHER === '1') return true;
  return !env.NODE_TEST_CONTEXT;
}

/** Parse one line of `LC_ALL=C TZ=UTC ps -axww -o pid=,ppid=,pgid=,stat=,lstart=,command=`. */
export function parsePsLine(line) {
  if (typeof line !== 'string' || !line.trim()) return null;
  const match = PS_LINE_RE.exec(line);
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  const ppid = Number.parseInt(match[2], 10);
  const pgid = Number.parseInt(match[3], 10);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || !Number.isInteger(pgid)) {
    return null;
  }
  return {
    pid,
    ppid,
    pgid,
    stat: match[4],
    lstart: match[5].replace(/\s+/g, ' ').trim(),
    command: match[6].trim(),
  };
}

function defaultExec(file, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        rejectPromise(error);
        return;
      }
      resolvePromise({ stdout, stderr, pid: child.pid });
    });
  });
}

/**
 * Read the OS process table via `ps`, excluding the `ps` helper itself and zombie (`Z*`) entries.
 * Retries once on timeout so transient spikes on a loaded machine do not break teardown or polls.
 */
export async function readProcessTable({
  runExec = defaultExec,
  timeoutMs = DEFAULT_PS_TIMEOUT_MS,
  retries = DEFAULT_PS_TIMEOUT_RETRIES,
} = {}) {
  const psEnv = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
  delete psEnv.COLUMNS;
  const maxAttempts = Math.max(1, 1 + Math.max(0, retries));
  let result;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      result = await runExec(
        'ps',
        ['-axww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='],
        {
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
          timeout: timeoutMs,
          env: psEnv,
        }
      );
      break;
    } catch (error) {
      if (attempt < maxAttempts && isPsTimeoutError(error)) continue;
      throw error;
    }
  }
  const stdout = typeof result === 'string' ? result : result?.stdout ?? '';
  const psPid = typeof result === 'object' && Number.isInteger(result?.pid) ? result.pid : null;
  const rows = [];
  for (const line of stdout.split(/\r?\n/)) {
    const parsed = parsePsLine(line);
    if (!parsed) continue;
    if (psPid !== null && parsed.pid === psPid) continue;
    if (parsed.stat.startsWith('Z')) continue;
    rows.push(parsed);
  }
  return rows;
}

function collectAncestors(byPid, rootPid) {
  const excluded = new Set([0, 1, rootPid]);
  let cursor = byPid.get(rootPid);
  while (cursor && cursor.ppid > 1 && !excluded.has(cursor.ppid)) {
    excluded.add(cursor.ppid);
    cursor = byPid.get(cursor.ppid);
  }
  return excluded;
}

function normalizeTrackedMeta(pid, entry) {
  if (typeof entry === 'string') {
    return { lstart: entry, pgid: null, isGroupLeader: false };
  }
  if (entry && typeof entry === 'object' && typeof entry.lstart === 'string') {
    const isGroupLeader = Boolean(entry.isGroupLeader || entry.groupLeader);
    const pgid = Number.isInteger(entry.pgid) && entry.pgid > 1
      ? entry.pgid
      : isGroupLeader ? pid : null;
    return { lstart: entry.lstart, pgid, isGroupLeader };
  }
  return null;
}

/**
 * Collect all live processes owned by `rootPid`:
 * - live `ppid` descendants of `rootPid`
 * - verified `(pid, lstart)` entries in `tracked` (and their descendants)
 * - live members of any verified child-led process group (`pgid === pid && pgid !== rootPgid`)
 * Never includes `{ 0, 1, rootPid, ...ancestors(rootPid) }`.
 */
export function collectOwnedTargets(table, rootPid = process.pid, tracked = new Map()) {
  const byPid = new Map();
  const childrenByPpid = new Map();
  const membersByPgid = new Map();

  for (const row of table) {
    if (!row || row.stat?.startsWith('Z')) continue;
    byPid.set(row.pid, row);
    if (!childrenByPpid.has(row.ppid)) childrenByPpid.set(row.ppid, []);
    childrenByPpid.get(row.ppid).push(row);
    if (row.pgid > 1) {
      if (!membersByPgid.has(row.pgid)) membersByPgid.set(row.pgid, []);
      membersByPgid.get(row.pgid).push(row);
    }
  }

  const excluded = collectAncestors(byPid, rootPid);
  const rootRow = byPid.get(rootPid) ?? null;
  const rootPgid = rootRow?.pgid ?? null;

  const owned = new Map();
  const groupLeaders = new Map();
  const queue = [];

  const enqueue = (row) => {
    if (!row || excluded.has(row.pid) || owned.has(row.pid)) return;
    owned.set(row.pid, row);
    queue.push(row);
  };

  for (const child of childrenByPpid.get(rootPid) ?? []) {
    enqueue(child);
  }

  if (tracked instanceof Map) {
    for (const [pid, rawMeta] of tracked.entries()) {
      const meta = normalizeTrackedMeta(pid, rawMeta);
      if (!meta) continue;
      const row = byPid.get(pid);
      if (row) {
        if (row.lstart !== meta.lstart) continue;
        enqueue(row);
      } else if (meta.isGroupLeader) {
        // POSIX guarantees an exited group leader's PID cannot be reused while any process holds pgid === pid.
        const leaderPgid = meta.pgid ?? pid;
        if (leaderPgid > 1 && leaderPgid !== rootPgid && !excluded.has(leaderPgid)) {
          const members = (membersByPgid.get(leaderPgid) ?? []).filter((m) => !excluded.has(m.pid));
          if (members.length > 0) {
            if (!groupLeaders.has(leaderPgid)) {
              groupLeaders.set(leaderPgid, { pid, pgid: leaderPgid, lstart: meta.lstart, exited: true });
            }
            for (const member of members) {
              enqueue(member);
            }
          }
        }
      }
    }
  }

  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of childrenByPpid.get(current.pid) ?? []) {
      enqueue(child);
    }
    if (current.pgid === current.pid && current.pgid > 1 && current.pgid !== rootPgid) {
      if (!groupLeaders.has(current.pgid)) {
        groupLeaders.set(current.pgid, current);
        for (const member of membersByPgid.get(current.pgid) ?? []) {
          enqueue(member);
        }
      }
    }
  }

  return {
    targets: [...owned.values()],
    groupLeaders: [...groupLeaders.values()],
    rootPgid,
  };
}

function safeKill(killFn, pid, sig) {
  try {
    killFn(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reap all owned descendants and verified tracked processes:
 * 1. Snapshot owned targets and send `SIGTERM` (to verified child group leaders `-pgid` and each target `pid`).
 * 2. Poll `ps` through `graceMs`, picking up any processes forked during grace.
 * 3. Re-verify `(pid, lstart)` identity and send `SIGKILL` to survivors, waiting up to `killWaitMs`.
 * With `forceKillOnly: true`, skip `SIGTERM` and grace wait and send `SIGKILL` immediately.
 */
export async function reapProcessTree({
  rootPid = process.pid,
  tracked = new Map(),
  graceMs = 500,
  killWaitMs = 500,
  pollMs = 25,
  forceKillOnly = false,
  readTable = readProcessTable,
  killFn = process.kill,
  onReadError,
} = {}) {
  const known = new Map();
  if (tracked instanceof Map) {
    for (const [pid, rawMeta] of tracked.entries()) {
      const meta = normalizeTrackedMeta(pid, rawMeta);
      if (meta) known.set(pid, meta);
    }
  }

  const recordKnown = (row, rootPgid) => {
    const isGroupLeader = row.pgid === row.pid && row.pgid > 1 && row.pgid !== rootPgid;
    const existing = known.get(row.pid);
    if (!existing || existing.lstart !== row.lstart) {
      known.set(row.pid, { lstart: row.lstart, pgid: row.pgid, isGroupLeader });
    } else if (isGroupLeader && !existing.isGroupLeader) {
      existing.isGroupLeader = true;
      existing.pgid = row.pgid;
    }
  };

  const formatReadError = (error) =>
    error instanceof Error ? error.message : String(error ?? 'unknown error');

  const readSafe = async () => {
    try {
      return { ok: true, table: await readTable() };
    } catch (error) {
      onReadError?.(error);
      return { ok: false, error };
    }
  };

  const initialRead = await readSafe();
  if (!initialRead.ok) {
    return {
      signaled: 0,
      killed: 0,
      remaining: [],
      tableReadError: formatReadError(initialRead.error),
    };
  }
  let owned = collectOwnedTargets(initialRead.table, rootPid, known);
  for (const row of owned.targets) {
    recordKnown(row, owned.rootPgid);
  }

  if (owned.targets.length === 0) {
    return { signaled: 0, killed: 0, remaining: [] };
  }

  const signaledPids = new Set();
  const signaledGroups = new Set();
  const killedPids = new Set();

  const signalOwned = (snapshot, sig, onlyNew = false) => {
    const deliveredGroups = new Set();
    for (const leader of snapshot.groupLeaders) {
      if (known.get(leader.pid)?.lstart !== leader.lstart) continue;
      if (onlyNew && signaledGroups.has(leader.pgid)) continue;
      if (safeKill(killFn, -leader.pgid, sig)) {
        deliveredGroups.add(leader.pgid);
        if (sig === 'SIGTERM') signaledGroups.add(leader.pgid);
      }
    }
    for (const target of snapshot.targets) {
      if (known.get(target.pid)?.lstart !== target.lstart) continue;
      if (onlyNew && signaledPids.has(target.pid)) continue;
      const delivered = safeKill(killFn, target.pid, sig) || deliveredGroups.has(target.pgid);
      if (!delivered) continue;
      if (sig === 'SIGTERM') signaledPids.add(target.pid);
      if (sig === 'SIGKILL') killedPids.add(target.pid);
    }
  };

  if (!forceKillOnly) {
    signalOwned(owned, 'SIGTERM', false);

    const termDeadline = Date.now() + Math.max(0, graceMs);
    while (Date.now() < termDeadline) {
      await sleep(Math.min(pollMs, Math.max(1, termDeadline - Date.now())));
      const next = await readSafe();
      if (!next.ok) continue;
      owned = collectOwnedTargets(next.table, rootPid, known);
      if (owned.targets.length === 0) {
        return { signaled: signaledPids.size, killed: 0, remaining: [] };
      }
      for (const row of owned.targets) {
        recordKnown(row, owned.rootPgid);
      }
      signalOwned(owned, 'SIGTERM', true);
    }

    const preKill = await readSafe();
    if (!preKill.ok) {
      return {
        signaled: signaledPids.size,
        killed: 0,
        remaining: owned.targets.map((row) => row.pid),
        tableReadError: formatReadError(preKill.error),
      };
    }
    owned = collectOwnedTargets(preKill.table, rootPid, known);
    for (const row of owned.targets) {
      recordKnown(row, owned.rootPgid);
    }
    if (owned.targets.length === 0) {
      return { signaled: signaledPids.size, killed: 0, remaining: [] };
    }
  }

  signalOwned(owned, 'SIGKILL', false);

  const killDeadline = Date.now() + Math.max(0, killWaitMs);
  while (Date.now() < killDeadline) {
    await sleep(Math.min(pollMs, Math.max(1, killDeadline - Date.now())));
    const next = await readSafe();
    if (!next.ok) continue;
    owned = collectOwnedTargets(next.table, rootPid, known);
    if (owned.targets.length === 0) {
      return { signaled: signaledPids.size, killed: killedPids.size, remaining: [] };
    }
    for (const row of owned.targets) {
      recordKnown(row, owned.rootPgid);
    }
    signalOwned(owned, 'SIGKILL', false);
  }

  const finalRead = await readSafe();
  if (!finalRead.ok) {
    return {
      signaled: signaledPids.size,
      killed: killedPids.size,
      remaining: owned.targets.map((row) => row.pid),
      tableReadError: formatReadError(finalRead.error),
    };
  }
  owned = collectOwnedTargets(finalRead.table, rootPid, known);
  return {
    signaled: signaledPids.size,
    killed: killedPids.size,
    remaining: owned.targets.map((row) => row.pid),
  };
}

function findCallerSpawnfatherEntry(entries, table, rootPid, env = process.env) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const rootRow = byPid.get(rootPid) ?? null;
  const rootPgid = rootRow?.pgid ?? null;

  // Ordered from closest (rootPid) to furthest ancestor so we prefer the tightest caller entry.
  const ancestorChain = [];
  const seen = new Set();
  let cursorPid = rootPid;
  while (Number.isInteger(cursorPid) && cursorPid > 1 && !seen.has(cursorPid)) {
    seen.add(cursorPid);
    ancestorChain.push(cursorPid);
    cursorPid = byPid.get(cursorPid)?.ppid ?? 0;
  }

  const running = entries.filter((entry) => entry && entry.state === 'running');
  for (const ancestorPid of ancestorChain) {
    const byAncestor = running.find((entry) => entry.pid === ancestorPid);
    if (byAncestor) return byAncestor;
  }
  if (rootPgid && rootPgid > 1) {
    const byPgid = running.find((entry) => entry.pgid === rootPgid);
    if (byPgid) return byPgid;
  }
  const envLane = env?.LANEFATHER_LANE || env?.LANE || null;
  if (typeof envLane === 'string' && envLane.length > 0) {
    const byLane = running.find((entry) => entry.lane === envLane);
    if (byLane) return byLane;
  }
  return null;
}

/**
 * Create a per-run process supervisor that owns an `AbortController`, tracks `(pid, lstart)`
 * of spawned children for PID-reuse-safe reaping, and optionally adopts browser/compositor
 * children under the caller's Spawnfather entry when Spawnfather is installed.
 */
export function createProcessSupervisor({
  rootPid = process.pid,
  adopt = false,
  spawnfatherBin = 'spawnfather',
  env = process.env,
  readTable = readProcessTable,
  runExec = defaultExec,
  killFn = process.kill,
} = {}) {
  const controller = new AbortController();
  const tracked = new Map();
  const adoptedKeys = new Set();
  const adoptedPids = new Set();
  const adoptEnabled = Boolean(adopt) && env.SCREEN_KIT_SPAWNFATHER !== '0';

  let spawnfatherProbePromise = null;

  const probeSpawnfather = async (table) => {
    if (!adoptEnabled) return { available: false, caller: null };
    if (!spawnfatherProbePromise) {
      spawnfatherProbePromise = (async () => {
        try {
          const cap = await runExec(spawnfatherBin, ['capabilities', '--json'], {
            encoding: 'utf8',
            timeout: 2000,
            maxBuffer: 1024 * 1024,
            env,
          });
          const capText = typeof cap === 'string' ? cap : cap?.stdout ?? '';
          const parsedCap = JSON.parse(capText);
          if (parsedCap?.tool !== 'spawnfather') {
            return { available: false, caller: null };
          }
          let caller = null;
          try {
            const list = await runExec(spawnfatherBin, ['list', '--json'], {
              encoding: 'utf8',
              timeout: 2000,
              maxBuffer: 4 * 1024 * 1024,
              env,
            });
            const listText = typeof list === 'string' ? list : list?.stdout ?? '';
            const parsedList = JSON.parse(listText);
            const entries = Array.isArray(parsedList?.entries)
              ? parsedList.entries
              : Array.isArray(parsedList)
                ? parsedList
                : [];
            const currentTable = table ?? (await readTable().catch(() => []));
            caller = findCallerSpawnfatherEntry(entries, currentTable, rootPid, env);
          } catch {
            // `list --json` is optional enrichment; `adopt` can still discover the calling session/lane.
          }
          return { available: true, caller };
        } catch {
          return { available: false, caller: null };
        }
      })();
    }
    return spawnfatherProbePromise;
  };

  const adoptPid = async (pid, caller, adoptLabel) => {
    const args = ['adopt', String(pid)];
    if (caller?.keep === 'owner' || caller?.keep === 'session') {
      args.push('--keep-for', caller.keep);
    }
    const lane =
      typeof caller?.lane === 'string' && caller.lane.length > 0
        ? caller.lane
        : typeof env.LANEFATHER_LANE === 'string' && env.LANEFATHER_LANE.length > 0
          ? env.LANEFATHER_LANE
          : null;
    if (lane) {
      args.push('--lane', lane);
    }
    if (
      caller &&
      !caller.no_ttl &&
      typeof caller.ttl_left === 'number' &&
      Number.isFinite(caller.ttl_left) &&
      caller.ttl_left > 0
    ) {
      args.push('--ttl', `${Math.max(60, Math.ceil(caller.ttl_left))}s`);
    }
    if (typeof adoptLabel === 'string' && adoptLabel.length > 0) {
      args.push('--label', adoptLabel);
    }
    try {
      await runExec(spawnfatherBin, args, {
        encoding: 'utf8',
        timeout: 2000,
        maxBuffer: 256 * 1024,
        env,
      });
    } catch {
      // Refusals (tty, already exited, missing session, etc.) are silent no-ops.
    }
  };

  async function trackNewChildren({ adoptLabel } = {}) {
    let table;
    try {
      table = await readTable();
    } catch {
      return [];
    }
    const { targets, rootPgid } = collectOwnedTargets(table, rootPid, tracked);
    const newlyTracked = [];
    for (const row of targets) {
      const isGroupLeader = row.pgid === row.pid && row.pgid > 1 && row.pgid !== rootPgid;
      const existing = normalizeTrackedMeta(row.pid, tracked.get(row.pid));
      if (!existing || existing.lstart !== row.lstart) {
        tracked.set(row.pid, { lstart: row.lstart, pgid: row.pgid, isGroupLeader });
        newlyTracked.push(row);
      } else if (isGroupLeader && !existing.isGroupLeader) {
        tracked.set(row.pid, { lstart: row.lstart, pgid: row.pgid, isGroupLeader: true });
      }
    }

    if (adoptEnabled && newlyTracked.length > 0 && !controller.signal.aborted) {
      const sf = await probeSpawnfather(table);
      if (sf.available) {
        const newlyTrackedPids = new Set(newlyTracked.map((row) => row.pid));
        const toAdopt = newlyTracked.filter((row) => {
          const key = `${row.pid}:${row.lstart}`;
          if (adoptedKeys.has(key)) return false;
          // Adopt direct children, new child group leaders, or roots of newly discovered subtrees.
          const isDirectChild = row.ppid === rootPid;
          const isGroupLeader = row.pgid === row.pid && row.pgid > 1 && row.pgid !== rootPgid;
          const parentAlreadyCovered = adoptedPids.has(row.ppid) || newlyTrackedPids.has(row.ppid);
          return isDirectChild || isGroupLeader || !parentAlreadyCovered;
        });

        for (const row of toAdopt) {
          if (controller.signal.aborted) break;
          const key = `${row.pid}:${row.lstart}`;
          adoptedKeys.add(key);
          adoptedPids.add(row.pid);
          await adoptPid(row.pid, sf.caller, adoptLabel);
        }
      }
    }

    return newlyTracked;
  }

  function abort(reason) {
    if (!controller.signal.aborted) {
      controller.abort(reason);
    }
  }

  function reap(options = {}) {
    return reapProcessTree({
      rootPid,
      tracked,
      readTable,
      killFn,
      ...options,
    });
  }

  return {
    rootPid,
    controller,
    signal: controller.signal,
    tracked,
    adoptedKeys,
    abort,
    trackNewChildren,
    reap,
  };
}
