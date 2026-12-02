// Always-on scheduler for container hosts (Railway): one process per bot role, running that
// role's jobs on a fixed clock — what the systemd timers do on a VPS. Railway's own cron can't
// run more often than every 5 minutes, and the keeper needs every minute.
//
//   ROLE=keeper     pipeline.ts every minute (at :05 s)
//   ROLE=publisher  snapshot.ts hourly (at :05:00); stays up so you can `railway ssh` in for the
//                   weekly/daily roots (they need the snapshot data on this service's volume)
//   ROLE=watchdog   watchdog.ts every 5 minutes
//
// Jobs run as child processes with the working directory on the persistent volume
// (STATE_DIR, default /data → relative "data/…" paths land in /data/data, DATA_DIR=/data/data),
// never overlap, are killed after a timeout, and post an alert to ALERT_WEBHOOK_URL when they
// crash or time out (at most one alert per job per 30 min). SIGTERM (redeploy) lets a running
// job finish first.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Job = { name: string; script: string; args: string[]; timeoutMs: number; due: (d: Date) => boolean };
const STATE = process.env.STATE_DIR ?? "/data";
const DATA = process.env.DATA_DIR ?? `${STATE}/data`;
const role = process.env.ROLE;

const everyMinute = (d: Date) => d.getUTCSeconds() === 5;
const jobs: Record<string, Job[]> = {
  keeper: [{ name: "pipeline", script: "pipeline.ts", args: [], timeoutMs: 240_000, due: everyMinute }],
  publisher: [{ name: "snapshot", script: "snapshot.ts", args: [], timeoutMs: 900_000, due: (d) => d.getUTCMinutes() === 5 && d.getUTCSeconds() === 0 }],
  watchdog: [{ name: "watchdog", script: "watchdog.ts", args: ["--state", `${DATA}/watchdog.json`], timeoutMs: 240_000, due: (d) => d.getUTCMinutes() % 5 === 0 && d.getUTCSeconds() === 30 }],
};
if (!role || !jobs[role]) {
  console.error(`set ROLE to one of: ${Object.keys(jobs).join(", ")}`);
  process.exit(1);
}
mkdirSync(DATA, { recursive: true });
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const log = (m: string) => console.log(`${new Date().toISOString()} [${role}] ${m}`);

const running = new Map<string, ChildProcess>();
const lastAlert = new Map<string, number>();
let stopping = false;

async function alert(text: string) {
  const url = process.env.ALERT_WEBHOOK_URL;
  log(`ALERT ${text}`);
  if (!url) return;
  const key = text.split(":")[0];
  if (Date.now() - (lastAlert.get(key) ?? 0) < 30 * 60_000) return;
  lastAlert.set(key, Date.now());
  try {
    await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: `🚨 ${text}`, text: `🚨 ${text}` }), signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    log(`alert delivery failed: ${(e as Error).message}`);
  }
}

function run(job: Job) {
  if (running.has(job.name)) {
    log(`${job.name}: previous run still active — skipping this slot`);
    return;
  }
  const child = spawn(process.execPath, [here(`./${job.script}`), ...job.args], {
    cwd: STATE,
    env: { ...process.env, DATA_DIR: DATA },
    stdio: ["ignore", "inherit", "inherit"],
  });
  running.set(job.name, child);
  const timer = setTimeout(() => {
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    void alert(`${role}/${job.name}: timed out after ${job.timeoutMs / 1000}s — check the service logs`);
  }, job.timeoutMs);
  child.on("exit", (code, signal) => {
    clearTimeout(timer);
    running.delete(job.name);
    if (code !== 0 && !stopping) void alert(`${role}/${job.name}: exited with ${signal ?? `code ${code}`} — check the service logs`);
  });
}

log(`scheduler up: ${jobs[role].map((j) => j.name).join(", ")} (state ${STATE})`);
if (process.env.RUN_ON_START === "1") for (const job of jobs[role]!) run(job); // e.g. right after a deploy
let last = -1;
const tick = setInterval(() => {
  if (stopping) return;
  const d = new Date();
  const second = Math.floor(d.getTime() / 1000);
  if (second === last) return;
  last = second;
  for (const job of jobs[role]!) if (job.due(d)) run(job);
}, 250);

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    clearInterval(tick);
    log(`${sig}: no new jobs; waiting for ${running.size} running job(s)`);
    const done = () => (running.size === 0 ? process.exit(0) : setTimeout(done, 500));
    setTimeout(() => process.exit(0), 60_000).unref();
    done();
  });
}
