// npm run art:promo — turns the three promo creatures (art/promo/compose-<key>.png, made by /?compose)
// into seamless 3D-anime hero art, then into looping image-to-video clips, via the xAI API.
//   --step hero   only the harmonized stills (art/promo/hero-<key>.jpg)
//   --step video  only the clips from existing heroes (art/promo/hero-<key>.mp4)
//   --only <key>  griffin | dragon | kitsune
//   --orbit       360° turntable clip instead of the action motion (8 s)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";

const DIR = new URL("../art/promo/", import.meta.url).pathname;
const ROOT = new URL("../", import.meta.url).pathname;
const args = process.argv.slice(2);
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const step = opt("--step");
const only = opt("--only");
const keyFile = `${homedir()}/.config/ormythia/xai-key`;
const key = process.env.XAI_API_KEY || (existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "");
if (!key) throw new Error(`no API key (${keyFile})`);
const H = { "content-type": "application/json", authorization: `Bearer ${key}` };
const dataUrl = (f: string) => `data:image/${f.endsWith(".png") ? "png" : "jpeg"};base64,${readFileSync(f).toString("base64")}`;

const STYLE =
  "a high-quality 3D-rendered anime character with soft subsurface shading, smooth stylized forms and gentle volumetric light, " +
  "in the warm hand-painted look of classic 1990s Japanese animated fantasy films: painterly watercolor backgrounds, soft natural palette, luminous golden-hour light";

const CARDS: Record<string, { what: string; motion: string; pose?: string }> = {
  griffin: {
    what: "a legendary griffin with blazing phoenix-flame wings, a curled obsidian ram horn with ember cracks, fiery amber eyes, a flame-plumed tail and glowing flame runes",
    motion: "The griffin rears up onto its hind legs and beats both flaming wings together in two powerful synchronized flaps, feathers and embers rippling, then settles smoothly back down into exactly its starting pose. Static camera, seamless loop.",
  },
  dragon: {
    what: "a legendary young dragon with translucent coral-ribbed fin wings, branching coral antlers, deep aquamarine eyes, a broad fish-fluke tail and glowing wave runes",
    pose: "hovering high in mid-air in an UPRIGHT, VERTICAL flying pose (body angled upright, chest toward the viewer, hind legs and tail hanging below), BOTH wings spread wide to the left and right, clearly airborne above the water",
    motion: "The dragon hovers in mid-air, upright, beating both wide wings in slow powerful strokes that lift it gently up and down, tail fin swaying below, sparkling water drifting from its fins, staying in place and returning to exactly its starting pose. Static camera, seamless loop.",
  },
  kitsune: {
    what: "a legendary kitsune fox spirit with sleek lightning-edged feathered wings, a matching PAIR of crackling zigzag crystal horns (one above each eye, NOT a single central horn), glowing electric-blue eyes, a lightning-bolt tail tip and glowing lightning runes",
    motion: "The kitsune dodges with lightning speed in a zig-zag: darts to the left, then sharply to the right, then left again, leaving brief crackling blue afterimages, and lands back in exactly its starting pose. Static camera, seamless loop.",
  },
};

// the random-roll card: describe its rolled traits from the catalog motifs
const rr = JSON.parse(readFileSync(new URL("../src/art/promo-random.json", import.meta.url), "utf8"));
const MOTIF: Record<string, string[]> = {
  wings: ["flame-feathered wings", "translucent coral-ribbed fin wings", "leafy fern wings", "lightning-edged feathered wings", "starry bat-like membrane wings"],
  horns: ["curled obsidian ram horns with ember cracks", "branching coral antlers", "wooden antlers with leaves", "zigzag crystal lightning horns", "black-violet crescent horns flecked with starlight"],
  eyes: ["fiery amber slit-pupil eyes", "aquamarine rippling eyes", "emerald leaf-pupil eyes", "electric-blue spark eyes", "galaxy eyes"],
  tail: ["a tail ending in a flame plume", "a tail ending in a fish-fluke fin", "a vine-wrapped tail with a leaf tuft", "a tail with a lightning-bolt tip", "a tail dissolving into violet smoke and stars"],
  runes: ["flame-pattern markings", "wave-pattern markings", "leaf-and-vine markings", "lightning markings", "moon-and-star markings"],
};
const RAR = ["simple, modest", "refined", "ornate glowing", "grand dramatic glowing", "majestic radiant gold-trimmed"];
CARDS.random = {
  what: `a ${rr.body} with ${rr.traits.map((t: any) => `${RAR[t.rarity]} ${MOTIF[t.slot][t.theme]}`).join(", ")}`,
  motion: "",
};

async function hero(k: string) {
  const c = CARDS[k];
  const body = {
    model: "grok-imagine-image-2.0",
    prompt:
      `Repaint <IMAGE_0> as ONE seamless, cohesive character illustration: the same creature — ${c.what} — keeping exactly the same body shape, ${c.pose ? `but now ${c.pose}` : "pose facing right"}, body color, ` +
      `and the same designs and colors of its wings, horns, eyes, tail and glowing markings, but now every part naturally attached and fully integrated with one consistent light source, ` +
      `anatomically correct as a 3D creature: the HORNS grow from the FRONT of the head — the forehead, just above the eyes and brow — clearly in front of the ears, a matching pair visible on both sides; ` +
      `the WINGS grow from both shoulder blades as a matching left and right pair; ` +
      `the creature has EXACTLY ONE TAIL — the tail described above, growing from the base of the spine — and NO other tail: no natural fur tail, no fluffy tail stub, no second tail, the rump is smooth where the tail trait begins` +
      `${k === "random" || /fenrir|kitsune/.test(c.what) ? " — the hindquarters, rump and back of the thighs have SHORT, SMOOTH, close-lying fur with NO long shaggy fur, tufts or feathering hanging behind the hind legs" : ""}; ` +
      `the RUNES are NOT a stamped symbol — they are woven into the creature's own fur, feathers or scales as natural glowing bioluminescent markings that flow along the body's muscles and contours (shoulders, flanks, legs, along the spine), like living tattoos in the coat, in the rune theme's color; ` +
      `rendered as ${STYLE}. Set it in a lush fantasy glade with glowing blue crystals, still water and a golden cloud-swept sky with distant spires, inspired by <IMAGE_1>. ` +
      `Full body visible, ${c.pose ? "creature in the middle of the frame" : "creature in the lower two-thirds of the frame"} with open sky above it, ${k === "random" ? "soft natural light, no special glow (an ordinary hatch)" : "magical legendary glow"}, no text, no border.`,
    images: [{ url: dataUrl(`${DIR}compose-${k}.png`), type: "image_url" }, { url: dataUrl(`${ROOT}public/art/glade.jpg`), type: "image_url" }],
    n: 1, aspect_ratio: "3:4", resolution: "2k", response_format: "b64_json",
  };
  const r = await fetch("https://api.x.ai/v1/images/edits", { method: "POST", headers: H, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000) });
  if (!r.ok) throw new Error(`${k} hero: ${r.status} ${(await r.text()).slice(0, 300)}`);
  const j: any = await r.json();
  writeFileSync(`${DIR}hero-${k}.jpg`, Buffer.from(j.data[0].b64_json, "base64"));
  console.log(`hero-${k}.jpg ($${((j.usage?.cost_in_usd_ticks ?? 0) / 1e10).toFixed(2)})`);
}

const ORBIT = (k: string) =>
  `A smooth 360-degree turntable: the camera orbits slowly all the way around the ${k} at a constant speed and constant distance, ` +
  `showing it from the front, the side, the back and the other side, then returning exactly to the starting view. ` +
  `The creature stays in place in the same pose (${k === "dragon" ? "hovering upright with slow, gentle wingbeats" : "standing calmly, wings gently stirring"}), ` +
  `fully consistent as a solid 3D character from every angle — both wings attached at the shoulders, the pair of horns on the forehead, the glowing markings wrapping around its body. ` +
  `The background glade rotates with the camera. Seamless loop.`;

async function video(k: string) {
  const img = dataUrl(`${DIR}hero-${k}.jpg`);
  const orbit = args.includes("--orbit");
  const r = await fetch("https://api.x.ai/v1/videos/generations", {
    method: "POST", headers: H,
    body: JSON.stringify({ model: "grok-imagine-video-1.5", prompt: orbit ? ORBIT(k) : CARDS[k].motion, image: { url: img }, last_frame: { url: img }, duration: orbit ? 8 : 5, resolution: "720p", generate_audio: false }),
  });
  if (!r.ok) throw new Error(`${k} video: ${r.status} ${(await r.text()).slice(0, 300)}`);
  const { request_id } = (await r.json()) as { request_id: string };
  for (let i = 0; i < 120; i++) {
    await new Promise((s) => setTimeout(s, 10_000));
    const p: any = await (await fetch(`https://api.x.ai/v1/videos/${request_id}`, { headers: H })).json();
    if (p.status === "failed") throw new Error(`${k} video failed: ${JSON.stringify(p.error)}`);
    if (p.status === "done") {
      if (!p.video?.url) throw new Error(`${k} video withheld by moderation`);
      writeFileSync(`${DIR}hero-${k}${orbit ? "-orbit" : ""}.mp4`, Buffer.from(await (await fetch(p.video.url)).arrayBuffer()));
      console.log(`hero-${k}${orbit ? "-orbit" : ""}.mp4 (${p.video.duration}s, $${((p.usage?.cost_in_usd_ticks ?? 0) / 1e10).toFixed(2)})`);
      return;
    }
  }
  throw new Error(`${k} video: timed out`);
}

const keys = only ? [only] : Object.keys(CARDS);
await Promise.all(keys.map(async (k) => {
  try {
    if (step !== "video") await hero(k);
    if (step !== "hero") await video(k);
  } catch (e) {
    console.log(`ERR ${(e as Error).message}`);
  }
}));
