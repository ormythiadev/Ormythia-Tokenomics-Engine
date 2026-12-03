// MAINNET-FORK check of the launch multisig shape against the real Squads v4 program:
// 2-of-3 with the deploy wallet as one voter (the same createMultisig() launch.ts uses).
//   * one approval (deploy wallet alone) can NOT execute a vault transaction
//   * deploy + a second member can
//   * a non-deploy member can propose and execute on its own (no dependency on the deploy key)
//   RPC_URL=http://127.0.0.1:18899 KEYPAIR=<deploy keypair> node scripts/dev/fork-multisig.ts
// The fork needs Squads: --clone-upgradeable-program SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf
//   --maybe-clone BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr (program config) --maybe-clone 5DH2e3cJmFpyi6mk65EGFediunm4ui6BiKNUNrhWtD1b (its treasury)
import { Keypair, LAMPORTS_PER_SOL, SystemProgram } from "@solana/web3.js";
import { connect } from "../../src/chain.ts";
import * as sq from "../../src/squads.ts";

const { connection, signer: deploy } = connect();
if (!/127\.0\.0\.1|localhost/.test(connection.rpcEndpoint)) throw new Error("fork/localnet only");
let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const [dev, third, dest] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
for (const k of [dev, third]) {
  await sq.sendV0(connection, deploy, [SystemProgram.transfer({ fromPubkey: deploy.publicKey, toPubkey: k.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })]);
}
const { multisigPda, vault } = await sq.createMultisig(connection, deploy, deploy.publicKey, [deploy.publicKey, dev.publicKey, third.publicKey], 2, 0);
await sq.sendV0(connection, deploy, [SystemProgram.transfer({ fromPubkey: deploy.publicKey, toPubkey: vault, lamports: 0.1 * LAMPORTS_PER_SOL })]);
const info = await sq.inspect(connection, multisigPda);
check(
  "multisig is 2-of-3, every member can initiate + vote + execute, no config authority",
  info.threshold === 2 && info.members.length === 3 && info.members.every((m) => m.vote && m.initiate && m.execute) && info.configAuthority === "11111111111111111111111111111111",
  `threshold ${info.threshold}, ${info.members.length} members`,
);

const pay = (lamports: number) => [SystemProgram.transfer({ fromPubkey: vault, toPubkey: dest.publicKey, lamports })];
const tryExec = async (who: Keypair, idx: bigint) => sq.execute(connection, who, multisigPda, idx).then(() => "", (e) => String(e?.message ?? e));

// 1) deploy proposes + approves alone → must not execute
const i1 = await sq.proposeVaultTx(connection, deploy, multisigPda, pay(0.01 * LAMPORTS_PER_SOL), { memo: "2-of-3 check" });
await sq.approve(connection, deploy, multisigPda, i1);
const e1 = await tryExec(deploy, i1);
check("one approval (deploy wallet alone) cannot execute", e1 !== "" && (await connection.getBalance(dest.publicKey)) === 0, e1.match(/Error Code: \w+|InvalidProposalStatus|custom program error: \w+/)?.[0] ?? e1.slice(0, 80));

// 2) second member approves → executes
await sq.approve(connection, dev, multisigPda, i1);
const e2 = await tryExec(deploy, i1);
check("deploy + second member execute", e2 === "" && (await connection.getBalance(dest.publicKey)) === 0.01 * LAMPORTS_PER_SOL, e2.slice(0, 120));

// 3) the two non-deploy members run the multisig without the deploy key
const i2 = await sq.proposeVaultTx(connection, dev, multisigPda, pay(0.01 * LAMPORTS_PER_SOL), { memo: "no deploy key" });
await sq.approve(connection, dev, multisigPda, i2);
await sq.approve(connection, third, multisigPda, i2);
const e3 = await tryExec(third, i2);
check("dev + third member propose, approve and execute without the deploy key", e3 === "" && (await connection.getBalance(dest.publicKey)) === 0.02 * LAMPORTS_PER_SOL, e3.slice(0, 120));

console.log(ok ? "ALL MULTISIG CHECKS PASSED" : "MULTISIG CHECKS FAILED");
process.exit(ok ? 0 : 1);
