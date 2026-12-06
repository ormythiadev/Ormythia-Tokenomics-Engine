// Encrypted vault for your keys and secrets (see src/vault.ts for the crypto).
// Secrets are typed into hidden prompts here — never pasted into chats, files or shell history.
//
//   node scripts/vault.ts init                    create the vault (choose a passphrase, ≥ 12 chars)
//   node scripts/vault.ts setup                   guided: Helius keys, watchdog RPC, alert webhook
//   node scripts/vault.ts set <NAME>              add/replace one secret (hidden prompt)
//   node scripts/vault.ts unset <NAME>
//   node scripts/vault.ts import-keypair <NAME> <file.json>   store a Solana keypair (e.g. DEPLOY)
//   node scripts/vault.ts new-keypair <NAME>      generate a keypair INSIDE the vault (never on disk)
//   node scripts/vault.ts bootstrap               one unlock: import the deploy wallet (~/.config/solana/id.json)
//                                                 as DEPLOY + create KEEPER and PUBLISHER bot keypairs
//   node scripts/vault.ts export-keypair <NAME>   write a keypair to stdout for piping to a server (refuses a screen)
//   node scripts/vault.ts list                    names + masked values
//   node scripts/vault.ts check                   test every Helius key / RPC / webhook format live
//   node scripts/vault.ts run [--role keeper|publisher|launch|watchdog] [--keypair NAME] -- <cmd…>
//        runs a command with RPC_URL etc. from the vault in its environment (memory only);
//        --keypair writes that keypair to a private tmpfs file for the command and deletes it after
//   node scripts/vault.ts launch <step> [args…]   = launch.ts <step> --config launch.config.json, signed
//        by the vault's DEPLOY key over the Helius launch key (e.g. vault.ts launch preflight)
//   node scripts/vault.ts solana <args…>         run the Solana CLI signed by the vault's DEPLOY key
//        (e.g. `solana program deploy …`): the key exists only in a RAM temp file for that command
//   node scripts/vault.ts server-push <role> <ssh-host> [--set KEY=VALUE …]
//        send that role's keypair + filled-in env file (and alert.env) straight to the server over
//        SSH — nothing written locally or shown on screen. Then re-run the installer there.
//   node scripts/vault.ts server-env <keeper|publisher|watchdog> [--show]   print /etc/tokenomics/<role>.env
//   node scripts/vault.ts passwd                  change the passphrase
//
// File: $VAULT_FILE or ~/.config/ormythia/vault.enc (0600). Back up the file AND remember the
// passphrase; neither alone is enough, and nobody can recover a lost passphrase.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { mask, open, redact, seal, type Secrets, type VaultFile } from "../src/vault.ts";

const FILE = process.env.VAULT_FILE ?? join(process.env.HOME ?? ".", ".config/ormythia/vault.enc");
const HELIUS = (key: string) => `https://mainnet.helius-rpc.com/?api-key=${key}`;
const STANDARD: [string, string][] = [
  ["HELIUS_KEEPER_API_KEY", "Helius API key for the KEEPER bot (dashboard → API Keys)"],
  ["HELIUS_PUBLISHER_API_KEY", "Helius API key for the PUBLISHER bot"],
  ["HELIUS_LAUNCH_API_KEY", "optional: Helius key for launch commands from THIS computer (leave empty to use the keeper key until you IP-lock it)"],
  ["WATCHDOG_RPC_URL", "optional: full RPC URL from a DIFFERENT provider for the watchdog"],
  ["ALERT_WEBHOOK_URL", "optional: Discord/Slack webhook URL for alerts"],
];

// ── prompts (hidden when interactive; plain lines when piped, for scripted tests) ──
const lines: string[] = [];
let piped: Promise<void> | undefined;
async function ask(question: string, hidden = true): Promise<string> {
  process.stderr.write(question);
  if (!process.stdin.isTTY) {
    piped ??= new Promise((res) => {
      const rl = createInterface({ input: process.stdin });
      rl.on("line", (l) => lines.push(l));
      rl.on("close", () => res());
    });
    await piped;
    process.stderr.write("\n");
    return lines.shift() ?? "";
  }
  return new Promise((res) => {
    const stdin = process.stdin;
    let value = "";
    let esc = ""; // pending terminal escape sequence (arrows, Delete, Home/End, bracketed paste…)
    const erase = (n: number) => { if (n > 0) process.stderr.write("\b \b".repeat(n)); };
    const finish = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      res(value);
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (esc) {
          // ESC [ params… final (0x40–0x7E), or ESC + one char. Ignored — except paste markers,
          // which are dropped too, so pasted text arrives clean.
          esc += c;
          if (esc.length === 2 && c !== "[" && c !== "O") esc = "";
          else if (esc.length > 2 && c >= "@" && c <= "~") esc = "";
          continue;
        }
        if (c === "\u001b") { esc = c; continue; }
        if (c === "\r" || c === "\n") return finish();
        if (c === "\u0003") { stdin.setRawMode(false); process.stderr.write("\n"); process.exit(130); }
        if (c === "\u007f" || c === "\b") {
          if (value) { value = value.slice(0, -1); erase(1); }
          continue;
        }
        if (c === "\u0015") { erase(value.length); value = ""; continue; } // Ctrl-U: clear the line
        if (c < " ") continue; // other control keys
        value += c;
        process.stderr.write(hidden ? "•" : c);
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
  });
}

function save(secrets: Secrets, passphrase: string) {
  mkdirSync(dirname(FILE), { recursive: true, mode: 0o700 });
  const tmp = `${FILE}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(seal(secrets, passphrase)), { mode: 0o600 });
  renameSync(tmp, FILE);
  chmodSync(FILE, 0o600);
}

async function unlock(): Promise<{ secrets: Secrets; passphrase: string }> {
  if (!existsSync(FILE)) throw new Error(`no vault at ${FILE} — run: node scripts/vault.ts init`);
  const file: VaultFile = JSON.parse(readFileSync(FILE, "utf8"));
  const passphrase = await ask("Vault passphrase: ");
  return { secrets: open(file, passphrase), passphrase };
}

async function newPassphrase(): Promise<string> {
  for (;;) {
    const a = await ask("New passphrase (≥ 12 chars; a few random words is good; Backspace / Ctrl-U to fix): ");
    if (a.length < 12) { console.error("too short"); continue; }
    if ((await ask("Repeat passphrase: ")) !== a) { console.error("didn't match, try again"); continue; }
    return a;
  }
}

function keypairOf(v: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(v)));
}

function roleEnv(s: Secrets, role: string): Record<string, string> {
  const e: Record<string, string> = {};
  const key = { keeper: s.HELIUS_KEEPER_API_KEY, publisher: s.HELIUS_PUBLISHER_API_KEY, launch: s.HELIUS_LAUNCH_API_KEY || s.HELIUS_KEEPER_API_KEY }[role];
  if (role === "watchdog") { if (s.WATCHDOG_RPC_URL) e.RPC_URL = s.WATCHDOG_RPC_URL; }
  else if (key) e.RPC_URL = HELIUS(key);
  // only the watchdog (and local launch runs) post alerts; the bots' own failures go through
  // alert.env (root-only), so a compromised bot can't spam or hijack the alert channel
  if (s.ALERT_WEBHOOK_URL && (role === "watchdog" || role === "launch")) e.ALERT_WEBHOOK_URL = s.ALERT_WEBHOOK_URL;
  // launch preflight checks launch.config.json's bot addresses against the keys the vault pushes
  if (role === "launch") {
    if (s.KEYPAIR_KEEPER) e.VAULT_KEEPER_PUBKEY = keypairOf(s.KEYPAIR_KEEPER).publicKey.toBase58();
    if (s.KEYPAIR_PUBLISHER) e.VAULT_PUBLISHER_PUBKEY = keypairOf(s.KEYPAIR_PUBLISHER).publicKey.toBase58();
    if (s.HELIUS_LAUNCH_API_KEY) e.HELIUS_LAUNCH_API_KEY_SET = "1";
  }
  // ENV_FOO → FOO on every server; ENV_PUBLISHER_FOO → FOO on the publisher only (same for the
  // other roles) — use the role-scoped form for secrets one server needs, e.g. ENV_PUBLISHER_PINATA_JWT
  const ROLES = ["KEEPER", "PUBLISHER", "WATCHDOG", "LAUNCH"];
  for (const [k, v] of Object.entries(s)) {
    if (!k.startsWith("ENV_")) continue;
    const rest = k.slice(4);
    const scoped = ROLES.find((r) => rest.startsWith(`${r}_`));
    if (!scoped) e[rest] = v;
    else if (scoped === role.toUpperCase()) e[rest.slice(scoped.length + 1)] = v;
  }
  return e;
}

/** /etc/tokenomics/<role>.env: the server template with vault secrets and any --set KEY=VALUE filled in. */
function renderEnv(s: Secrets, role: string, args: string[]): string {
  const tpl = readFileSync(new URL(`../ops/server/${role}.env.example`, import.meta.url), "utf8");
  const e = roleEnv(s, role);
  // public launch addresses come from the launch state, so a push never resets them to <placeholders>
  const statePath = new URL("../launch-state.mainnet-beta.json", import.meta.url);
  if (existsSync(statePath)) {
    const st = JSON.parse(readFileSync(statePath, "utf8"));
    const pub: Record<string, string | undefined> = {
      TOKEN_MINT: st.mint,
      SQUADS_VAULT: st.vault,
      EXPECTED_MULTISIG: st.vault,
      MULTISIG: st.multisig,
      GUARDIAN_MULTISIG: st.guardianMultisig,
      EXPECTED_GUARDIAN: st.guardian,
    };
    for (const [k, v] of Object.entries(pub)) if (typeof v === "string" && v && e[k] === undefined && new RegExp(`^${k}=`, "m").test(tpl)) e[k] = v;
  }
  args.forEach((a, i) => {
    if (args[i - 1] === "--set") {
      const m = a.match(/^([A-Z_]+)=(.*)$/);
      if (!m) throw new Error(`--set expects KEY=VALUE, got ${a}`);
      e[m[1]] = m[2];
    }
  });
  // blank = alerts go to the server log only — allowed for the bots' own env, NOT for the watchdog:
  // its timer stays off until a webhook is set (an unheard watchdog protects nothing)
  const OPTIONAL = new Set(role === "watchdog" ? [] : ["ALERT_WEBHOOK_URL"]);
  const lines = tpl.split("\n").map((l) => {
    const m = l.match(/^([A-Z_]+)=/);
    if (m && e[m[1]] !== undefined) return `${m[1]}=${e[m[1]]}`;
    if (m && OPTIONAL.has(m[1])) return `${m[1]}=`;
    return l;
  });
  const present = new Set(lines.map((l) => l.match(/^([A-Z_]+)=/)?.[1]).filter(Boolean));
  // keys not in the template (vault ENV_* entries, --set extras) are appended
  for (const [k, v] of Object.entries(e)) if (!present.has(k)) lines.push(`${k}=${v}`);
  return lines.join("\n").replace(/\n*$/, "\n");
}

/** Writes a keypair to a private file in RAM (XDG_RUNTIME_DIR or /dev/shm) for one command. */
function ramKeyFile(name: string, v: string): { tmpDir: string; path: string } {
  const base = process.env.XDG_RUNTIME_DIR && existsSync(process.env.XDG_RUNTIME_DIR) ? process.env.XDG_RUNTIME_DIR : existsSync("/dev/shm") ? "/dev/shm" : undefined;
  if (!base) throw new Error("no RAM-backed temp dir (XDG_RUNTIME_DIR or /dev/shm) for the keypair");
  const tmpDir = mkdtempSync(join(base, "ormythia-"));
  chmodSync(tmpDir, 0o700);
  const path = join(tmpDir, `${name}.json`);
  writeFileSync(path, v, { mode: 0o600 });
  return { tmpDir, path };
}

async function rpc(url: string, method: string, params: unknown[] = []): Promise<{ ok: boolean; ms: number; result?: any; error?: string; status: number }> {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
    const ms = Date.now() - t0;
    const text = await r.text();
    let j: any;
    try { j = JSON.parse(text); } catch { return { ok: false, ms, status: r.status, error: text.slice(0, 120) }; }
    return j.error ? { ok: false, ms, status: r.status, error: j.error.message ?? JSON.stringify(j.error) } : { ok: r.ok, ms, status: r.status, result: j.result };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, status: 0, error: (e as Error).message };
  }
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  switch (cmd) {
    case "init": {
      if (existsSync(FILE)) throw new Error(`${FILE} already exists (use setup/set, or passwd to change the passphrase)`);
      const pass = await newPassphrase();
      // exclusive create: a prompt left waiting in an old tab must never overwrite a vault made since
      mkdirSync(dirname(FILE), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(FILE, JSON.stringify(seal({}, pass)), { mode: 0o600, flag: "wx" });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${FILE} was created while this prompt was waiting — NOT overwritten. Use the existing vault.`);
        throw e;
      }
      console.log(`created ${FILE} (0600). Next: node scripts/vault.ts setup`);
      break;
    }
    case "setup": {
      const { secrets, passphrase } = await unlock();
      console.error("Press Enter to keep the current value / skip. Input is hidden.\n");
      for (const [name, help] of STANDARD) {
        const cur = secrets[name] ? ` [current ${mask(secrets[name])}]` : "";
        const v = (await ask(`${name} — ${help}${cur}:\n> `)).trim();
        if (v) secrets[name] = v;
      }
      save(secrets, passphrase);
      console.log(`saved ${Object.keys(secrets).length} secret(s). Next: node scripts/vault.ts check`);
      break;
    }
    case "set": {
      const name = rest[0];
      if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error("usage: vault.ts set NAME   (UPPER_SNAKE_CASE)");
      // --from-file <path>: take the value from a file (e.g. a generated token) so it's never typed or shown
      const fi = rest.indexOf("--from-file");
      const fromFile = fi >= 0 ? rest[fi + 1] : undefined;
      if (fi >= 0 && !fromFile) throw new Error("usage: vault.ts set NAME --from-file <path>");
      const { secrets, passphrase } = await unlock();
      const v = (fromFile ? readFileSync(fromFile, "utf8") : await ask(`${name} (hidden): `)).trim();
      if (!v) throw new Error("empty value — nothing changed");
      secrets[name] = v;
      save(secrets, passphrase);
      console.log(`set ${name} = ${mask(v)}`);
      break;
    }
    case "unset": {
      const { secrets, passphrase } = await unlock();
      if (!(rest[0] in secrets)) throw new Error(`${rest[0]} not in vault`);
      delete secrets[rest[0]];
      save(secrets, passphrase);
      console.log(`removed ${rest[0]}`);
      break;
    }
    case "import-keypair": {
      const [name, path] = rest;
      if (!name || !path) throw new Error("usage: vault.ts import-keypair NAME <keypair.json>");
      const raw = readFileSync(path.replace(/^~/, process.env.HOME ?? "~"), "utf8").trim();
      const kp = keypairOf(raw); // validates
      const { secrets, passphrase } = await unlock();
      secrets[`KEYPAIR_${name}`] = JSON.stringify([...kp.secretKey]);
      save(secrets, passphrase);
      console.log(`stored KEYPAIR_${name} → ${kp.publicKey.toBase58()}. The original file is untouched: once you have an offline backup, you may delete it and use --keypair ${name}.`);
      break;
    }
    case "new-keypair": {
      const name = rest[0];
      if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error("usage: vault.ts new-keypair NAME");
      const { secrets, passphrase } = await unlock();
      if (secrets[`KEYPAIR_${name}`]) throw new Error(`KEYPAIR_${name} already exists (${keypairOf(secrets[`KEYPAIR_${name}`]).publicKey.toBase58()}) — not overwriting`);
      const kp = Keypair.generate();
      secrets[`KEYPAIR_${name}`] = JSON.stringify([...kp.secretKey]);
      save(secrets, passphrase);
      console.log(`KEYPAIR_${name} → ${kp.publicKey.toBase58()}`);
      break;
    }
    case "bootstrap": {
      const deployPath = (rest[0] ?? "~/.config/solana/id.json").replace(/^~/, process.env.HOME ?? "~");
      const { secrets, passphrase } = await unlock();
      if (!secrets.KEYPAIR_DEPLOY) {
        if (!existsSync(deployPath)) throw new Error(`deploy keypair not found at ${deployPath}`);
        const kp = keypairOf(readFileSync(deployPath, "utf8").trim());
        if (kp.publicKey.toBase58() !== "Evic8yyVQCDixxzezQ95UGrGmUYYPPxsxyJ5iNFRZb9D")
          console.error(`WARNING: ${deployPath} is ${kp.publicKey.toBase58()}, not the launch wallet Evic8y… (the treasury lock address depends on Evic8y)`);
        secrets.KEYPAIR_DEPLOY = JSON.stringify([...kp.secretKey]);
      }
      for (const n of ["KEEPER", "PUBLISHER"]) if (!secrets[`KEYPAIR_${n}`]) secrets[`KEYPAIR_${n}`] = JSON.stringify([...Keypair.generate().secretKey]);
      save(secrets, passphrase);
      for (const n of ["DEPLOY", "KEEPER", "PUBLISHER"]) console.log(`KEYPAIR_${n.padEnd(10)} ${keypairOf(secrets[`KEYPAIR_${n}`]).publicKey.toBase58()}`);
      console.log("saved. The original deploy file is untouched — back it up offline before ever deleting it.");
      break;
    }
    case "export-keypair": {
      const name = rest[0];
      if (process.stdout.isTTY) throw new Error("refusing to print a private key to the screen — pipe it, e.g. | ssh <server> 'sudo tee /etc/tokenomics/keys/keeper.json >/dev/null'");
      const { secrets } = await unlock();
      const v = secrets[`KEYPAIR_${name}`];
      if (!v) throw new Error(`KEYPAIR_${name} not in vault`);
      process.stdout.write(v);
      break;
    }
    case "list": {
      const { secrets } = await unlock();
      for (const [k, v] of Object.entries(secrets).sort()) console.log(`${k.padEnd(28)} ${k.startsWith("KEYPAIR_") ? keypairOf(v).publicKey.toBase58() : mask(v)}`);
      if (!Object.keys(secrets).length) console.log("(empty)");
      break;
    }
    case "check": {
      const { secrets } = await unlock();
      let bad = 0;
      const ok = (m: string) => console.log(`OK    ${m}`);
      const fail = (m: string) => (bad++, console.log(`FAIL  ${m}`));
      const warn = (m: string) => console.log(`WARN  ${m}`);
      const keys = (["KEEPER", "PUBLISHER", "LAUNCH"] as const).map((r) => [r, secrets[`HELIUS_${r}_API_KEY`]] as const).filter(([, k]) => k);
      if (!secrets.HELIUS_KEEPER_API_KEY) fail("HELIUS_KEEPER_API_KEY missing");
      if (!secrets.HELIUS_PUBLISHER_API_KEY) fail("HELIUS_PUBLISHER_API_KEY missing");
      const seen = new Map<string, string>();
      for (const [role, key] of keys) {
        if (seen.has(key)) fail(`${role} uses the same Helius key as ${seen.get(key)} — use separate keys so one can be revoked alone`);
        seen.set(key, role);
        if (!/^[0-9a-f-]{30,}$/i.test(key)) warn(`${role} key doesn't look like a Helius API key (expected a UUID) — did you paste the whole URL? Store only the key.`);
        const url = HELIUS(key);
        const g = await rpc(url, "getGenesisHash");
        if (!g.ok) {
          const rejected = g.status === 401 || g.status === 403;
          fail(`${role}: ${g.status} ${redact(g.error ?? "", secrets)}${rejected ? " — Helius rejected the key: either it's mistyped/revoked, or it's already IP-locked to a server (then run this check ON that server: tk-run …rpc-check.ts)" : ""}`);
          continue;
        }
        if (g.result !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") fail(`${role}: not mainnet (genesis ${g.result})`);
        else ok(`${role}: Helius mainnet reachable, ${g.ms} ms`);
        const slot = await rpc(url, "getSlot", [{ commitment: "confirmed" }]);
        const bt = slot.ok ? await rpc(url, "getBlockTime", [slot.result]) : undefined;
        const lag = bt?.ok ? Math.round(Date.now() / 1000 - bt.result) : NaN;
        (lag < 30 ? ok : warn)(`${role}: node in sync (confirmed slot ${slot.result}, ${lag}s old)`);
        const pf = await rpc(url, "getPriorityFeeEstimate", [{ accountKeys: ["pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"], options: { priorityLevel: "High" } }]);
        (pf.ok ? ok : fail)(`${role}: priority-fee API ${pf.ok ? `→ ${pf.result?.priorityFeeEstimate} µlamports/CU (High, PumpSwap)` : redact(pf.error ?? "", secrets)}`);
        if (role === "KEEPER") {
          const r = await rpc(`${url}&rebate-address=11111111111111111111111111111111`, "getHealth");
          (r.ok ? ok : warn)(`KEEPER: URL with rebate-address accepted (${r.ok ? r.result : redact(r.error ?? "", secrets)})`);
        }
      }
      if (secrets.WATCHDOG_RPC_URL) {
        const w = await rpc(secrets.WATCHDOG_RPC_URL, "getGenesisHash");
        if (!w.ok) fail(`WATCHDOG RPC: ${redact(w.error ?? "", secrets)}`);
        else (w.result === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" ? ok : fail)(`WATCHDOG RPC ${/helius-rpc/.test(secrets.WATCHDOG_RPC_URL) ? "(is Helius — use a DIFFERENT provider for independence)" : "(independent provider)"}: mainnet, ${w.ms} ms`);
        if (/helius-rpc/.test(secrets.WATCHDOG_RPC_URL)) warn("watchdog shares Helius with the bots — a Helius problem could hide a problem");
      } else warn("WATCHDOG_RPC_URL not set (needed before the watchdog runs)");
      if (secrets.ALERT_WEBHOOK_URL) {
        (/^https:\/\/(discord(app)?\.com\/api\/webhooks\/|hooks\.slack\.com\/)/.test(secrets.ALERT_WEBHOOK_URL) ? ok : warn)("ALERT_WEBHOOK_URL looks like a Discord/Slack webhook (not sent — use `vault.ts run -- node scripts/watchdog.ts` to see a real alert)");
      } else warn("ALERT_WEBHOOK_URL not set (alerts would only go to the logs)");
      for (const [k, v] of Object.entries(secrets)) if (k.startsWith("KEYPAIR_")) ok(`${k}: ${keypairOf(v).publicKey.toBase58()}`);
      console.log(bad ? `\n${bad} problem(s)` : "\nall checks passed");
      process.exitCode = bad ? 1 : 0;
      break;
    }
    case "launch": {
      if (!rest.length) throw new Error("usage: vault.ts launch <step> [args…]   e.g. vault.ts launch preflight");
      const { secrets } = await unlock();
      const v = secrets.KEYPAIR_DEPLOY;
      if (!v) throw new Error("KEYPAIR_DEPLOY not in vault (vault.ts bootstrap)");
      const { tmpDir, path } = ramKeyFile("DEPLOY", v);
      const env = { ...process.env, ...roleEnv(secrets, "launch"), KEYPAIR: path };
      const cfg = rest.includes("--config") ? [] : ["--config", "launch.config.json"];
      const child = spawn(process.execPath, [fileURLToPath(new URL("./launch.ts", import.meta.url)), ...rest, ...cfg], { env, stdio: "inherit" });
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
      const cleanup = () => rmSync(tmpDir, { recursive: true, force: true });
      child.on("exit", (code, signal) => { cleanup(); process.exit(code ?? (signal ? 1 : 0)); });
      child.on("error", (e) => { cleanup(); console.error(e.message); process.exit(127); });
      break;
    }
    case "solana": {
      if (!rest.length) throw new Error("usage: vault.ts solana <solana CLI args…>   e.g. vault.ts solana address");
      if (rest.some((a) => a === "-k" || a === "--keypair")) throw new Error("don't pass -k/--keypair: the DEPLOY key from the vault is used");
      const { secrets } = await unlock();
      const v = secrets.KEYPAIR_DEPLOY;
      if (!v) throw new Error("KEYPAIR_DEPLOY not in vault (vault.ts bootstrap)");
      const { tmpDir, path } = ramKeyFile("DEPLOY", v);
      const env = { ...process.env, ...roleEnv(secrets, "launch") };
      const urlArgs = rest.some((a) => a === "-u" || a === "--url") || !env.RPC_URL ? [] : ["--url", env.RPC_URL];
      const child = spawn("solana", [...rest, "--keypair", path, ...urlArgs], { env, stdio: "inherit" });
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
      const cleanup = () => rmSync(tmpDir, { recursive: true, force: true });
      child.on("exit", (code, signal) => { cleanup(); process.exit(code ?? (signal ? 1 : 0)); });
      child.on("error", (e) => { cleanup(); console.error(e.message); process.exit(127); });
      break;
    }
    case "run": {
      const dd = rest.indexOf("--");
      if (dd < 0 || dd === rest.length - 1) throw new Error("usage: vault.ts run [--role keeper] [--keypair NAME] -- <command…>");
      const opts = rest.slice(0, dd);
      const ri = opts.indexOf("--role");
      const role = ri >= 0 ? opts[ri + 1] : "launch";
      if (!["keeper", "publisher", "launch", "watchdog"].includes(role)) throw new Error(`unknown role ${role}`);
      const kpName = opts.includes("--keypair") ? opts[opts.indexOf("--keypair") + 1] : undefined;
      const { secrets } = await unlock();
      const env: Record<string, string | undefined> = { ...process.env, ...roleEnv(secrets, role) };
      let tmpDir: string | undefined;
      if (kpName) {
        const v = secrets[`KEYPAIR_${kpName}`];
        if (!v) throw new Error(`KEYPAIR_${kpName} not in vault (import-keypair first)`);
        const f = ramKeyFile(kpName, v);
        tmpDir = f.tmpDir;
        env.KEYPAIR = f.path;
      }
      const cleanup = () => { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }); };
      const child = spawn(rest[dd + 1], rest.slice(dd + 2), { env, stdio: "inherit" });
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
      child.on("exit", (code, signal) => { cleanup(); process.exit(code ?? (signal ? 1 : 0)); });
      child.on("error", (e) => { cleanup(); console.error(e.message); process.exit(127); });
      break;
    }
    case "server-push": {
      const [role, host] = rest;
      if (!["keeper", "publisher", "watchdog"].includes(role) || !host) throw new Error("usage: vault.ts server-push keeper|publisher|watchdog <ssh-host> [--set KEY=VALUE …]");
      if (!/^[A-Za-z0-9_.@-]+$/.test(host) || host.startsWith("-")) throw new Error(`invalid ssh host "${host}"`);
      const { secrets } = await unlock();
      const sh = (remote: string, input: string, what: string) =>
        new Promise<void>((res, rej) => {
          const c = spawn("ssh", ["--", host, remote], { stdio: ["pipe", "inherit", "inherit"] });
          c.stdin!.end(input);
          c.on("error", (e) => rej(new Error(`ssh failed: ${e.message}`)));
          c.on("exit", (code) => (code === 0 ? (console.log(`sent  ${what} → ${host}`), res()) : rej(new Error(`ssh ${host}: ${what} failed (exit ${code})`))));
        });
      const put = (path: string, mode: string, owner: string) =>
        // umask 077 so the file is never readable by anyone else, not even before the chmod; then the
        // owner the bot needs (skipped if that role's user doesn't exist on this server yet)
        `sudo install -d -m 0755 /etc/tokenomics /etc/tokenomics/keys && sudo sh -c 'umask 077 && cat > ${path}' && sudo chmod ${mode} ${path} && { sudo chown ${owner} ${path} 2>/dev/null || true; }`;
      const user = `tk-${role}`;
      if (role !== "watchdog") {
        const kp = secrets[`KEYPAIR_${role.toUpperCase()}`];
        if (!kp) throw new Error(`KEYPAIR_${role.toUpperCase()} not in vault (run: vault.ts bootstrap)`);
        await sh(put(`/etc/tokenomics/keys/${role}.json`, "0400", `${user}:${user}`), kp, `${role} keypair (${keypairOf(kp).publicKey.toBase58()})`);
      }
      await sh(put(`/etc/tokenomics/${role}.env`, "0640", `root:${user}`), renderEnv(secrets, role, rest), `${role}.env`);
      if (secrets.ALERT_WEBHOOK_URL) await sh(put("/etc/tokenomics/alert.env", "0600", "root:root"), `ALERT_WEBHOOK_URL=${secrets.ALERT_WEBHOOK_URL}\n`, "alert.env");
      const left = renderEnv(secrets, role, rest).split("\n").filter((l) => !/^\s*#/.test(l)).join("\n").match(/<[^>]+>/g);
      console.log(`\nNext on ${host}: sudo bash install.sh ${role}   (fixes ownership; enables the timer once no <placeholders> remain)`);
      if (left) console.log(`still placeholders: ${[...new Set(left)].join(", ")} — re-run with --set KEY=VALUE (e.g. --set TOKEN_MINT=<mint>) when you have them`);
      break;
    }
    case "server-env": {
      const role = rest[0];
      if (!["keeper", "publisher", "watchdog"].includes(role)) throw new Error("usage: vault.ts server-env keeper|publisher|watchdog [--show]");
      if (process.stdout.isTTY && !rest.includes("--show")) throw new Error("this prints secrets — pipe it, use server-push, or add --show");
      const { secrets } = await unlock();
      const out = renderEnv(secrets, role, rest);
      console.error(`# Paste into /etc/tokenomics/${role}.env on the ${role} server (sudo nano …); it contains secrets — don't save this output anywhere else.`);
      process.stdout.write(out);
      const left = out.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n").match(/<[^>]+>/g);
      if (left) console.error(`# still to fill in: ${[...new Set(left)].join(", ")}`);
      break;
    }
    case "passwd": {
      const { secrets } = await unlock();
      save(secrets, await newPassphrase());
      console.log("passphrase changed");
      break;
    }
    default:
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).slice(0, 20).map((l) => l.slice(3)).join("\n"));
  }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}
