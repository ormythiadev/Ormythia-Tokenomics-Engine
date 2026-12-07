// Every illustrated asset the game needs, with the prompt used to generate it.
// Shared by the prompt-pack generator, the processing script and the renderer.
import { AURAS, BODIES, RARITIES, SLOTS, THEMES, type RarityIndex, type SlotId, type ThemeIndex } from "../game/catalog.ts";

export type AssetKind = "body" | SlotId | "aura";
export interface AssetDef {
  id: string; // file name without extension, e.g. "wings-ember-3"
  kind: AssetKind;
  title: string;
  background: "light" | "black"; // light = cut out automatically; black = glow art, drawn with a screen blend
  prompt: string;
}

export const assetId = {
  body: (b: string) => `body-${b}`,
  part: (slot: SlotId, theme: ThemeIndex, rarity: RarityIndex) => `${slot}-${THEMES[theme].id}-${rarity}`,
  aura: (i: number) => `aura-${AURAS[i].id}`,
};

export const STYLE =
  "hand-painted anime film illustration in the style of classic 1990s Japanese hand-drawn animated fantasy films: " +
  "soft watercolor and gouache textures, gentle clean ink linework, warm natural muted palette with luminous highlights, " +
  "simple soft cel shading, whimsical gentle expressive character design, cozy storybook charm, " +
  "flat 2D hand-painted look — NOT photorealistic, NOT a 3D render, NOT digital airbrush";
const ISOLATED = "isolated on a plain flat light-grey background, no ground, no cast shadow, no text, no border, no frame, whole subject visible with empty margin around it";
const ON_BLACK = "on a pure black background, glowing light effect only, no creature, no text, no border";

const BODY_POSE =
  "full body, standing calmly on all four legs, three-quarter side view facing RIGHT, head raised looking forward, mouth closed, " +
  "NO wings, NO horns, NO tail (rump smooth, tail removed), the coat / scales / feathers are a soft PALE CREAM-WHITE (it will be recolored in-game) " +
  "painted with full warm watercolor shading and soft blue-violet shadows, big gentle expressive anime eyes, an endearing companion-creature charm";

const BODY_ANATOMY: Record<string, string> = {
  griffin:
    "a griffin, a mythical creature: eagle head with a hooked golden beak and feathered crest, feathered neck and chest, FRONT LEGS are scaled eagle legs with golden talons, " +
    "HIND LEGS and hindquarters are a lion's with paws; feathers blend smoothly into fur at mid-body",
  dragon:
    "a young dragon, a mythical creature with friendly anime proportions: a sturdy rounded body, a MEDIUM-length neck in proportion (not snake-like), " +
    "a cute dragon head with a short rounded snout, small fins at the cheeks, smooth belly plates, four sturdy legs with claws, a row of small soft back ridges",
  fenrir:
    "Fenrir, a giant mythical spirit wolf: large powerful wolf body, thick flowing mane-like neck ruff, broad noble wolf head with a long muzzle and upright ears, " +
    "four strong legs with large paws, a few faint ancient markings in the fur",
  kitsune:
    "a kitsune, a mythical Japanese fox spirit: slender elegant fox body, delicate fox face with large ears and fluffy cheek fur, " +
    "four slim legs with dainty paws, a faint spirit glow at the ear tips",
  qilin:
    "a qilin, a mythical Chinese chimera: graceful deer-like body with hooves, scales over the back and flanks, a flowing mane, " +
    "a gentle dragon-like face with a short snout and small whiskers, four slender legs with cloven hooves",
};

const RARITY_LOOK = [
  "COMMON tier: simple and modest form, natural materials, muted colors, minimal ornament, small size",
  "UNCOMMON tier: refined shape, richer color, a subtle inner pattern, slightly larger",
  "RARE tier: larger and more elaborate, embedded glowing gemstones, a soft magical glow",
  "EPIC tier: grand and dramatic, intricate layered detail, bright magical energy, a few floating sparkles",
  "LEGENDARY tier: majestic and awe-inspiring, the most elaborate and largest version, ornate gold filigree accents, radiant intense glow, swirling magical particles",
];

const SLOT_FRAMING: Record<SlotId, string> = {
  wings: "a SINGLE wing seen from the side, its ROOT (where it joins the shoulder) at the BOTTOM-RIGHT, the wing spreading UPWARD and BACK toward the LEFT, fully spread",
  horns: "a SINGLE horn seen from the side, its BASE at the BOTTOM-RIGHT, sweeping UPWARD and BACK toward the LEFT",
  eyes: "a SINGLE large anime creature eye seen from the side in three-quarter view, almond shape, very detailed iris with highlights, only the eye (no face, no fur), centered",
  tail: "a SINGLE creature tail seen from the side, its BASE (where it joins the body) at the RIGHT edge, extending toward the LEFT in a graceful S-curve and lifting at the end",
  runes: "a set of glowing magical rune markings arranged in a loose arc, like luminous tattoo lines, flat (no 3D object)",
};

const MOTIF: Record<SlotId, string[]> = {
  wings: [
    "feathered wing whose long flight feathers turn into flickering flame tongues, crimson to orange to gold",
    "translucent fin-like membrane wing with coral-like ribs and scalloped edges, teal, aqua and pearl",
    "wing made of overlapping leaves and fern fronds bound by fine vines, fresh spring greens",
    "sleek angular feathered wing with jagged lightning-edged feathers, electric blue and white",
    "bat-like membrane wing whose membrane shows a starry night sky, deep violet and black",
  ],
  horns: [
    "curling ram horn of dark obsidian with glowing ember cracks",
    "branching coral antler, teal and pearl with tiny bubbles",
    "wooden antler sprouting fresh leaves and small blossoms",
    "zigzag crystalline horn crackling with lightning",
    "long crescent horn of black-violet crystal flecked with starlight",
  ],
  eyes: [
    "fiery amber-orange iris with a vertical slit pupil and ember flecks",
    "deep aquamarine iris with rippling concentric rings like water",
    "emerald-green iris with a leaf-shaped pupil and gold flecks",
    "glowing electric-blue iris with a star-shaped spark pupil",
    "dark iris containing a tiny swirling galaxy and stars",
  ],
  tail: [
    "tail ending in a blazing plume of flame",
    "tail ending in a broad translucent fish fluke fin",
    "tail wrapped in vines with a tuft of leaves at the tip",
    "tail ending in a jagged lightning-bolt tip throwing sparks",
    "tail that dissolves into wispy violet smoke and tiny stars",
  ],
  runes: [
    "flame-shaped glyphs glowing orange and gold",
    "flowing wave glyphs glowing aqua",
    "leaf and vine glyphs glowing green",
    "lightning-bolt glyphs glowing electric blue",
    "crescent-moon and star glyphs glowing violet",
  ],
};
const RUNE_COUNT = ["one small glyph", "two glyphs", "three glyphs joined by a thin line", "four glyphs inside a partial circle", "five glyphs inside a complete ornate circular sigil with gold accents"];

const AURA_PROMPT: Record<string, string> = {
  sunburst: "a radiant golden sunburst: soft rays of warm light fanning out from the center",
  halo: "a soft circular golden-white glow with a thin bright halo ring at the top",
  crystal: "a ring of floating glowing blue crystal shards around an empty center, faint blue mist",
  phoenix: "a ring of rising orange and gold flames around an empty center, embers drifting upward",
  tidal: "concentric rings of glowing aqua water ripples around an empty center, droplets",
  verdant: "a spiral of glowing green leaves and petals swirling around an empty center",
  storm: "a crown of crackling blue-white lightning arcs around an empty center",
  rift: "a swirling violet void vortex with stars, glowing edge, around an empty center",
  aurora: "flowing ribbons of aurora light in green, teal and violet across the frame",
  wisps: "several small glowing white-blue spirit wisps floating around an empty center",
};

export function allAssets(): AssetDef[] {
  const out: AssetDef[] = [];
  for (const b of BODIES)
    out.push({ id: assetId.body(b.id), kind: "body", title: b.name, background: "light", prompt: `${BODY_ANATOMY[b.id]}. ${BODY_POSE}. ${STYLE}. ${ISOLATED}.` });
  for (const s of SLOTS)
    THEMES.forEach((th, ti) =>
      RARITIES.forEach((rar, ri) => {
        const glow = s.id === "runes";
        const what = glow ? `${RUNE_COUNT[ri]}: ${MOTIF.runes[ti]}` : MOTIF[s.id][ti];
        out.push({
          id: assetId.part(s.id, ti as ThemeIndex, ri as RarityIndex),
          kind: s.id,
          title: `${th.tiers[ri]} ${s.name} (${rar.name}, ${th.name})`,
          background: glow ? "black" : "light",
          prompt: `${SLOT_FRAMING[s.id]}: ${what}. ${RARITY_LOOK[ri]}. ${STYLE}. ${glow ? ON_BLACK : ISOLATED}.`,
        });
      }),
    );
  AURAS.forEach((a, i) =>
    out.push({ id: assetId.aura(i), kind: "aura", title: a.name, background: "black", prompt: `${AURA_PROMPT[a.id]}, centered, square composition, animated-game magic effect. ${STYLE}. ${ON_BLACK}.` }),
  );
  return out;
}
