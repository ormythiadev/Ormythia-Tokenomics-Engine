// Crash-safe local state for the publisher: atomic writes, one shared run lock, and
// "pending" data files that only become real once their root is confirmed on-chain.
import { closeSync, existsSync, fsyncSync, linkSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import type { BalanceEvent } from "./scoring.ts";

/** Write via a temp file + rename, so a crash never leaves a half-written file behind. */
export function atomicWrite(path: string, data: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd); // on disk before it replaces the old file (power loss can't leave it empty)
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/**
 * One lock shared by every publisher job (snapshot, hourly, daily, weekly, push-claims, tk-run):
 * they all touch the same state and the same on-chain epoch counters. A lock whose process is
 * gone is taken over; a live one is waited for up to `waitSecs`, then this run exits quietly.
 */
export async function acquireLock(dir: string, name = "publisher.lock", waitSecs = 0): Promise<(() => void) | null> {
  const deadline = Date.now() + waitSecs * 1000;
  for (;;) {
    const got = tryLock(`${dir}/${name}`);
    if (got || Date.now() >= deadline) return got;
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

const bootId = () => {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "unknown";
  }
};

/** A process's start time (clock ticks since boot, /proc/<pid>/stat field 22): pid + start time
 * identifies one process even if the pid is reused later. */
const startTime = (pid: number): string => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "unknown";
  } catch {
    return "unknown";
  }
};

function tryLock(path: string): (() => void) | null {
  // The lock's content (pid + boot id) is complete before the lock exists: written to a private
  // temp file, then hard-linked into place (link fails if the lock already exists).
  const me = `${process.pid} ${bootId()} ${startTime(process.pid)}`;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, me);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(tmp, path);
        const release = () => {
          try {
            if (readFileSync(path, "utf8") === me) rmSync(path, { force: true });
          } catch {
            /* already gone */
          }
        };
        process.on("exit", release);
        return release;
      } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
        let holder = "";
        try {
          holder = readFileSync(path, "utf8");
        } catch {
          continue; // released meanwhile — try again
        }
        const [pidStr, boot, started] = holder.split(" ");
        const pid = Number(pidStr);
        let alive = false;
        // same boot, and the pid still belongs to the SAME process (its start time matches)
        if (pid > 0 && boot === bootId() && (started === "unknown" || startTime(pid) === started)) {
          try {
            process.kill(pid, 0);
            alive = true;
          } catch (err: any) {
            alive = err?.code === "EPERM"; // exists, just not ours to signal
          }
        }
        if (alive) return null;
        rmSync(path, { force: true }); // left by a crashed run or a previous boot
      }
    }
    return null;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * A data file is first saved as `<name>.pending` (before upload + publish) and renamed to `<name>`
 * only once its root is on-chain. On the next run, a leftover pending file is promoted if the
 * chain has that exact root (the publish landed but the process died), otherwise deleted — so a
 * failed upload / publish can never make a later run think that epoch or that day was done.
 */
export async function settlePending(
  outDir: string,
  rootOnChain: (epoch: bigint) => Promise<string | null>,
  log: (m: string) => void = console.log,
  graceSecs = 10 * 60,
): Promise<number> {
  let inFlight = 0;
  if (!existsSync(outDir)) return 0;
  for (const f of readdirSync(outDir).filter((f) => f.endsWith(".json.pending"))) {
    const path = `${outDir}/${f}`;
    let d: any;
    try {
      d = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      rmSync(path, { force: true });
      continue;
    }
    const chainRoot = await rootOnChain(BigInt(d.epoch));
    if (chainRoot && chainRoot === String(d.root).toLowerCase()) {
      renameSync(path, path.slice(0, -".pending".length));
      log(`recovered ${f.slice(0, -".pending".length)}: its root is on-chain`);
    } else if (graceSecs > 0 && Date.now() - statSync(path).mtimeMs < graceSecs * 1000) {
      // graceSecs <= 0 means decide now. A filesystem mtime can sit a moment ahead of
      // Date.now(), and that negative age must not keep the file inside a zero grace window.
      inFlight++; // written moments ago: its publish may still be landing — decide next run
      log(`${f}: publish may still be landing — not publishing again this run`);
    } else {
      rmSync(path, { force: true });
      log(`discarded ${f}: never published`);
    }
  }
  return inFlight;
}

/** Reads events.jsonl, skipping a torn or malformed line instead of failing every later run. */
export function readEvents(path: string, log: (m: string) => void = console.warn): BalanceEvent[] {
  if (!existsSync(path)) return [];
  const out: BalanceEvent[] = [];
  let bad = 0;
  for (const l of readFileSync(path, "utf8").split("\n")) {
    if (!l) continue;
    try {
      const e = JSON.parse(l);
      if (typeof e.wallet !== "string" || !Number.isFinite(e.ts)) throw new Error("bad event");
      out.push({ wallet: e.wallet, ts: e.ts, balance: BigInt(e.balance) });
    } catch {
      bad++;
    }
  }
  if (bad) log(`events.jsonl: skipped ${bad} malformed line(s)`);
  return out;
}
