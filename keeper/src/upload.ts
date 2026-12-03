// Publishes a distribution's full data file so anyone (and the watchdog) can rebuild its root.
// Needed by the hourly job, which runs unattended.
//   PINATA_JWT                          → pinned on IPFS via Pinata, uri = ipfs://<cid>
//   DATA_PUBLISH_DIR + DATA_PUBLIC_URL  → copied to a web-served folder, uri = <url>/<name>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export async function uploadJson(name: string, body: unknown): Promise<string> {
  const jwt = process.env.PINATA_JWT;
  if (jwt) {
    const r = await fetch("https://api.pinata.cloud/pinning/pinJSONToIPFS", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ pinataContent: body, pinataMetadata: { name } }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!r.ok) throw new Error(`Pinata upload failed: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    const { IpfsHash } = (await r.json()) as { IpfsHash: string };
    return `ipfs://${IpfsHash}`;
  }
  const dir = process.env.DATA_PUBLISH_DIR;
  const url = process.env.DATA_PUBLIC_URL;
  if (dir && url) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), JSON.stringify(body));
    return `${url.replace(/\/$/, "")}/${name}`;
  }
  throw new Error("no upload target: set PINATA_JWT (IPFS) or DATA_PUBLISH_DIR + DATA_PUBLIC_URL");
}
