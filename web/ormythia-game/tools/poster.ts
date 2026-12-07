// npm run art:poster -- --only recruit|teaser — paints poster ARTWORK (no text) with xAI, using the
// promo creatures and the egg as references so it matches the game. Text is set separately (/?poster).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import sharp from "sharp";

const ROOT = new URL("../", import.meta.url).pathname;
const OUT = `${ROOT}art/posters/`;
mkdirSync(OUT, { recursive: true });
const key = readFileSync(`${homedir()}/.config/ormythia/xai-key`, "utf8").trim();
const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;
const dataUrl = async (f: string) => `data:image/jpeg;base64,${(await sharp(f).resize(1024, 1024, { fit: "inside" }).jpeg({ quality: 85 }).toBuffer()).toString("base64")}`;

const STYLE =
  "hand-painted anime fantasy illustration in the warm style of classic 1990s Japanese animated films, soft volumetric light, painterly watercolor textures, " +
  "rich blue-and-gold palette, cinematic composition";

const POSTERS: Record<string, { refs: string[]; prompt: string }> = {
  recruit: {
    refs: ["art/promo/hero-griffin.jpg", "art/promo/hero-dragon.jpg", "art/promo/hero-kitsune.jpg", "public/egg.webp"],
    prompt:
      `A triumphant celebration poster artwork (portrait 4:5): the griffin from <IMAGE_0>, the dragon from <IMAGE_1> and the kitsune from <IMAGE_2> gathered together on a glowing hill, ` +
      `rallying toward the viewer as if calling others to join them, in front of them a PAIR of the ornate crystal eggs from <IMAGE_3> resting on a pile of glowing golden coins, ` +
      `golden sunburst rays and drifting sparkles behind them, banners and light beams, the fantasy glade with blue crystals and a spired castle in the background. ` +
      `Leave the TOP 25% as open glowing sky and the BOTTOM 30% as a darker, simpler area for headline text. ${STYLE}. ABSOLUTELY NO TEXT, no letters, no numbers, no logos, no watermark.`,
  },
  teaser: {
    refs: ["art/promo/hero-griffin.jpg", "public/egg.webp"],
    prompt:
      `A mysterious, ominous teaser poster artwork (portrait 4:5): almost total darkness and deep shadow, a single huge ornate egg like <IMAGE_1> standing in the center, cracked open just slightly, ` +
      `with an intense golden light spilling out of the crack; behind it, enormous shadowy silhouettes of unknown mythical creatures with only glowing eyes visible; ` +
      `faint floating glowing question-mark-shaped wisps of smoke drifting in the dark, thin god-rays, mist, ancient runes faintly glowing on the floor, ` +
      `colors: near-black navy, deep violet shadows, gold highlights only. Keep the same hand-painted art style as <IMAGE_0>. ` +
      `Leave the TOP 20% and BOTTOM 40% very dark and simple for text. ${STYLE}, but dark and suspenseful. ABSOLUTELY NO TEXT, no letters, no numbers, no logos, no watermark.`,
  },
};

for (const [k, p] of Object.entries(POSTERS)) {
  if (only && only !== k) continue;
  const images = await Promise.all(p.refs.map(async (f) => ({ url: await dataUrl(`${ROOT}${f}`), type: "image_url" })));
  const r = await fetch("https://api.x.ai/v1/images/edits", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "grok-imagine-image-2.0", prompt: p.prompt, images, n: 2, aspect_ratio: "3:4", resolution: "2k", response_format: "b64_json" }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!r.ok) { console.log(`ERR ${k}: ${r.status} ${(await r.text()).slice(0, 300)}`); continue; }
  const j: any = await r.json();
  j.data.forEach((d: any, i: number) => writeFileSync(`${OUT}${k}-${i + 1}.jpg`, Buffer.from(d.b64_json, "base64")));
  console.log(`${k}: ${j.data.length} options ($${((j.usage?.cost_in_usd_ticks ?? 0) / 1e10).toFixed(2)})`);
}
if (!existsSync(OUT)) process.exit(1);
