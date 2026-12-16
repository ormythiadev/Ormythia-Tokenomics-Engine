import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Program } from "@anchor-lang/core";
import { Connection, Keypair } from "@solana/web3.js";
const root = new URL("../../idls/", import.meta.url).pathname;
test("the crank and watchdog decode the account fields they rely on", () => {
for (const [idlName, acct, fields] of [
  ["buyback_splitter", "config", ["graduated", "pool", "poolQuoteVault", "treasury", "devUnlocked", "devMonthIdx", "devPending", "devBeneficiary", "lastEpoch"]],
  ["buyback_splitter", "distribution", ["kind", "epoch", "claimDeadline", "rentPayer"]],
  ["pump_amm", "pool", ["creatorFees"]],
] as const) {
  const idl = JSON.parse(readFileSync(`${root}${idlName}.json`, "utf8"));
  if (idlName === "pump_amm") idl.address = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
  // the same coder the scripts use: Program camel-cases the IDL (account "Config" → "config")
  const coder = new Program(idl, { connection: new Connection("http://127.0.0.1:8899"), publicKey: Keypair.generate().publicKey } as any).coder.accounts;
  const def = idl.accounts.find((a: any) => a.name.toLowerCase() === acct);
  const buf = Buffer.concat([Buffer.from(def.discriminator), Buffer.alloc(4096)]);
  const d = coder.decode(acct, buf);
  const missing = fields.filter((f) => !(f in d));
  assert.deepEqual(missing, [], `${idlName}.${acct}`);
}
});
