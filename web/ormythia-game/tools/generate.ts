// npm run art:generate — generates the art with xAI's image API (the Grok Imagine model) into art/raw/.
//
//   Bodies are generated from their prompts. Every other piece is generated as an *edit* that takes the
//   style-reference images (your chosen bodies) as input, so all 140 pieces share one look.
//
//   API key: XAI_API_KEY in the environment, or the file ~/.config/ormythia/xai-key (one line, chmod 600).
//   Flags:
//     --only <kind|id>   e.g. --only body, --only wings, --only wings-ember-3
//     --variants <n>     extra candidates per piece into art/candidates/ (default 1 = just the piece)
//     --force            regenerate even if art/raw/<id>.* exists
//     --dry-run          list what would be generated and the estimated cost, call nothing
//     --ref <file,...>   style reference images (default: the body images already in art/raw/, up to 3)
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { allAssets, type AssetDef } from "../src/art/assets.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const RAW = `${ROOT}art/raw`, CAND = `${ROOT}art/candidates`;
mkdirSync(RAW, { recursive: true });
mkdirSync(CAND, { recursive: true });
const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const only = opt("--only");
const variants = Math.max(1, Math.min(4, Number(opt("--variants") ?? 1)));
const MODEL = "grok-imagine-image-2.0";
const PRICE = 0.04; // USD per output image (and per input image on edits)

const keyFile = `${homedir()}/.config/ormythia/xai-key`;
const key = process.env.XAI_API_KEY || (existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "");

const rawFile = (id: string) => readdirSync(RAW).find((f) => f.replace(/\.(png|jpe?g|webp)$/i, "") === id);
const todo = allAssets().filter((a) => (!only || a.kind === only || a.id === only) && (flag("--force") || !rawFile(a.id)));

const refFiles = (opt("--ref")?.split(",") ?? readdirSync(RAW).filter((f) => f.startsWith("body-")).map((f) => `${RAW}/${f}`)).slice(0, 3);
const refs = refFiles.map((f) => `data:image/${f.endsWith(".png") ? "png" : f.endsWith(".webp") ? "webp" : "jpeg"};base64,${readFileSync(f).toString("base64")}`);

const needsRef = todo.filter((a) => a.kind !== "body");
const est = todo.length * variants * PRICE + needsRef.length * variants * refs.length * PRICE;
console.log(`${todo.length} piece(s) to generate × ${variants} candidate(s), ${needsRef.length ? `style refs: ${refFiles.map((f) => f.split("/").pop()).join(", ") || "NONE"}` : "no refs needed"} — estimated ≤ $${est.toFixed(2)}`);
if (flag("--dry-run")) {
  for (const a of todo) console.log(`  ${a.id}`);
  process.exit(0);
}
if (!key) {
  console.error(`No API key. Put it in ${keyFile} (see art/README.md) or set XAI_API_KEY.`);
  process.exit(1);
}
if (needsRef.length && refs.length === 0) {
  console.error("Generate (and pick) the bodies first: npm run art:generate -- --only body. They are the style reference for every other piece.");
  process.exit(1);
}

async function call(a: AssetDef): Promise<{ images: Buffer[]; cost: number }> {
  const body = a.kind === "body"
    ? { model: MODEL, prompt: a.prompt, n: variants, aspect_ratio: "1:1", resolution: "2k", response_format: "b64_json" }
    : {
        model: MODEL,
        prompt: `Using ${refs.map((_, i) => `<IMAGE_${i}>`).join(" and ")} only as the reference for ART STYLE (linework, shading, color treatment, rendering quality) — do NOT copy the creature itself — draw: ${a.prompt}`,
        images: refs.map((url) => ({ url, type: "image_url" })),
        n: variants, aspect_ratio: "1:1", resolution: "1k", response_format: "b64_json",
      };
  const url = `https://api.x.ai/v1/images/${a.kind === "body" ? "generations" : "edits"}`;
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(240_000) });
    if (r.ok) {
      const j: any = await r.json();
      return { images: j.data.map((d: any) => Buffer.from(d.b64_json, "base64")), cost: (j.usage?.cost_in_usd_ticks ?? 0) / 1e10 };
    }
    const text = (await r.text()).slice(0, 300);
    if ((r.status === 429 || r.status >= 500) && attempt < 5) {
      await new Promise((s) => setTimeout(s, 4000 * attempt));
      continue;
    }
    throw new Error(`${r.status} ${text}`);
  }
}

let spent = 0, ok = 0;
const failed: string[] = [];
const queue = [...todo];
async function worker() {
  for (let a = queue.shift(); a; a = queue.shift()) {
    try {
      const { images, cost } = await call(a);
      spent += cost;
      images.forEach((img, i) => writeFileSync(i === 0 ? `${RAW}/${a.id}.jpg` : `${CAND}/${a.id}-${i + 1}.jpg`, img));
      ok++;
      console.log(`ok  ${a.id}${images.length > 1 ? ` (+${images.length - 1} in art/candidates)` : ""}`);
    } catch (e) {
      failed.push(a.id);
      console.log(`ERR ${a.id}: ${(e as Error).message}`);
    }
  }
}
await Promise.all([worker(), worker(), worker()]);
console.log(`\ngenerated ${ok}/${todo.length}${failed.length ? `, failed: ${failed.join(", ")} (re-run to retry)` : ""}. Cost reported by the API: $${spent.toFixed(2)}.\nNext: npm run art:process`);
