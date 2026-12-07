// npm run art:process   (--tint-only: just rebuild tint masks from the processed images) — turns raw AI images in art/raw/ into game-ready layers in public/art/c/.
//   light-background pieces: AI background removal → trim → resize → webp with transparency
//   black-background glow pieces (runes, auras): black becomes transparency (brightness → alpha)
//   bodies: also a tint mask (grey areas take the creature's random color; beaks, claws, eyes keep theirs)
// It also measures each piece and guesses its attachment point (pivot) into src/art/rig.json —
// only for pieces that don't have one yet, so anything you set in the rig editor is never overwritten.
//   flags: --force (re-process everything)  --only <id>
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { allAssets, type AssetDef } from "../src/art/assets.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const RAW = `${ROOT}art/raw`, OUT = `${ROOT}public/art/c`, RIG = `${ROOT}src/art/rig.json`, MANIFEST = `${ROOT}src/art/manifest.json`;
mkdirSync(RAW, { recursive: true });
mkdirSync(OUT, { recursive: true });
const args = process.argv.slice(2);
const force = args.includes("--force");
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;

const MAX: Record<string, number> = { body: 1100, wings: 800, tail: 800, horns: 520, eyes: 320, runes: 520, aura: 1000 };
type Manifest = Record<string, { w: number; h: number; tint?: boolean; v: number }>;
const manifest: Manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, "utf8")) : {};
const rig = existsSync(RIG) ? JSON.parse(readFileSync(RIG, "utf8")) : { parts: {}, bodies: {} };
rig.parts ??= {};
rig.bodies ??= {};

let removeBackground: ((input: Blob, cfg?: object) => Promise<Blob>) | null = null;
async function cutout(file: string): Promise<Buffer> {
  removeBackground ??= (await import("@imgly/background-removal-node")).removeBackground as never;
  const png = await sharp(file).png().toBuffer();
  const blob = await removeBackground!(new Blob([new Uint8Array(png)], { type: "image/png" }), { model: "medium", output: { format: "image/png" } });
  return Buffer.from(await blob.arrayBuffer());
}

/** Glow art on black: alpha = brightest channel, color un-premultiplied, so it works on any background. */
async function blackToAlpha(file: string): Promise<Buffer> {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const out = Buffer.alloc(info.width * info.height * 4);
  for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
    const m = Math.max(data[i], data[i + 1], data[i + 2]);
    const a = m < 12 ? 0 : Math.min(255, Math.round(((m - 12) / 243) * 255 * 1.15));
    const k = m > 0 ? 255 / m : 0;
    out[j] = Math.min(255, data[i] * k);
    out[j + 1] = Math.min(255, data[i + 1] * k);
    out[j + 2] = Math.min(255, data[i + 2] * k);
    out[j + 3] = a;
  }
  return sharp(out, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
}

/** Tint mask: opaque where the body is grey (to be recolored), clear where it is saturated (beak, talons, eyes). */
async function tintMask(rgba: Buffer, w: number, h: number): Promise<Buffer> {
  const out = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) {
    const r = rgba[i] / 255, g = rgba[i + 1] / 255, b = rgba[i + 2] / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const sat = mx === 0 ? 0 : (mx - mn) / mx;
    const keep = 1 - Math.min(1, Math.max(0, (sat - 0.14) / 0.18)); // grey → 1, colorful → 0
    const dark = mx < 0.06 ? 0 : 1; // leave pure black line art alone
    out[i] = out[i + 1] = out[i + 2] = 255;
    out[i + 3] = Math.round(rgba[i + 3] * keep * dark);
  }
  return sharp(out, { raw: { width: w, height: h, channels: 4 } }).webp({ quality: 80, alphaQuality: 80 }).toBuffer();
}

/** Guess where a part attaches (fractions of its width/height). */
function guessPivot(kind: string, rgba: Buffer, w: number, h: number): [number, number] {
  const A = (x: number, y: number) => rgba[(y * w + x) * 4 + 3];
  if (kind === "wings" || kind === "horns") {
    let best = -1, bx = w - 1, by = h - 1;
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) if (A(x, y) > 128 && x / w + y / h > best) { best = x / w + y / h; bx = x; by = y; }
    return [Math.max(0, bx / w - 0.06), Math.max(0, by / h - 0.06)];
  }
  if (kind === "tail") {
    for (let x = w - 1; x > 0; x--) {
      let sy = 0, n = 0;
      for (let y = 0; y < h; y++) if (A(x, y) > 128) { sy += y; n++; }
      if (n > 3) return [Math.max(0, x / w - 0.03), sy / n / h];
    }
  }
  return [0.5, 0.5];
}

const assets = allAssets();
if (args.includes("--tint-only")) {
  for (const a of assets.filter((x) => (x.kind === "body" || x.kind === "tail") && manifest[x.id])) {
    const { data, info } = await sharp(`${OUT}/${a.id}.webp`).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    writeFileSync(`${OUT}/${a.id}-tint.webp`, await tintMask(data, info.width, info.height));
    manifest[a.id] = { ...manifest[a.id], tint: true, v: Date.now() };
  }
  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1) + "\n");
  console.log("tint masks rebuilt");
  process.exit(0);
}
const files = new Map(readdirSync(RAW).map((f) => [f.replace(/\.(png|jpe?g|webp)$/i, ""), `${RAW}/${f}`]));
let done = 0, skipped = 0;
const failed: string[] = [];
for (const a of assets as AssetDef[]) {
  const file = files.get(a.id);
  if (!file || (only && a.id !== only)) continue;
  const outFile = `${OUT}/${a.id}.webp`;
  if (!force && existsSync(outFile) && statSync(outFile).mtimeMs > statSync(file).mtimeMs) { skipped++; continue; }
  try {
    process.stdout.write(`${a.id} … `);
    const cut = a.background === "black" ? await blackToAlpha(file) : await cutout(file);
    const trimmed = await sharp(cut).trim({ threshold: 4 }).toBuffer();
    const m = MAX[a.kind];
    const img = sharp(trimmed).resize({ width: m, height: m, fit: "inside", withoutEnlargement: true });
    const { data, info } = await img.clone().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    writeFileSync(outFile, await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).webp({ quality: 88, alphaQuality: 90 }).toBuffer());
    const entry: Manifest[string] = { w: info.width, h: info.height, v: Date.now() };
    if (a.kind === "body" || a.kind === "tail") {
      // pale fur/scales take the creature's random color; themed details (flames, fins, smoke) keep theirs
      writeFileSync(`${OUT}/${a.id}-tint.webp`, await tintMask(data, info.width, info.height));
      entry.tint = true;
    }
    if (a.kind !== "body" && !rig.parts[a.id]) {
      rig.parts[a.id] = { pivot: guessPivot(a.kind, data, info.width, info.height).map((v) => +v.toFixed(3)) };
    }
    manifest[a.id] = entry;
    done++;
    console.log(`ok ${info.width}×${info.height}`);
  } catch (e) {
    failed.push(a.id);
    console.log(`FAILED: ${(e as Error).message}`);
  }
}
writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1) + "\n");
writeFileSync(RIG, JSON.stringify(rig, null, 1) + "\n");
const have = assets.filter((a) => manifest[a.id]).length;
console.log(`\nprocessed ${done}, up to date ${skipped}${failed.length ? `, FAILED ${failed.join(", ")}` : ""}. Game-ready: ${have}/${assets.length}. Missing pieces fall back to placeholder art.`);
