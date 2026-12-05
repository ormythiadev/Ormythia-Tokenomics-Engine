// Crash-safe local state for the publisher: atomic writes, one shared run lock, and
// "pending" data files that only become real once their root is confirmed on-chain.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import type { BalanceEvent } from "./scoring.ts";

/** Write via a temp file + rename, so a crash never leaves a half-written file behind. */
export function atomicWrite(path: string, data: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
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

function tryLock(path: string): (() => void) | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      const release = () => rmSync(path, { force: true });
      process.on("exit", release);
      return release;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      const pid = Number(readFileSync(path, "utf8"));
      let alive = false;
      try {
        if (pid > 0) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch {
        alive = false;
      }
      if (alive) return null;
      rmSync(path, { force: true }); // stale lock from a crashed run
    }
  }
  return null;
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
): Promise<void> {
  if (!existsSync(outDir)) return;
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
    } else {
      rmSync(path, { force: true });
      log(`discarded ${f}: never published`);
    }
  }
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
