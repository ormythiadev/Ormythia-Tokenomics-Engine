// The Ormythian trait catalog: bodies, the five trait slots, rarities, themes (sets), auras and stats.
// Everything a roll can produce is listed here, so the odds are fixed by this file.

export const RARITIES = [
  { id: "common", name: "Common", weight: 500, color: "#c9d3df", stat: 2 },
  { id: "uncommon", name: "Uncommon", weight: 300, color: "#5fd07a", stat: 4 },
  { id: "rare", name: "Rare", weight: 150, color: "#4aa8ff", stat: 7 },
  { id: "epic", name: "Epic", weight: 40, color: "#b46bff", stat: 11 },
  { id: "legendary", name: "Legendary", weight: 10, color: "#ffc341", stat: 16 },
] as const; // weights out of 1000 → 50 / 30 / 15 / 4 / 1 %
export type RarityIndex = 0 | 1 | 2 | 3 | 4;

/** Five mythical body models, equal odds (the ORDER is part of the roll — never reorder). Base stats: STR / AGI / VIT / ARC / SPI. */
export const BODIES = [
  { id: "griffin", name: "Griffin", base: { str: 12, agi: 16, vit: 11, arc: 10, spi: 13 } },
  { id: "dragon", name: "Dragon", base: { str: 15, agi: 11, vit: 13, arc: 15, spi: 8 } },
  { id: "fenrir", name: "Fenrir", base: { str: 16, agi: 13, vit: 15, arc: 8, spi: 10 } },
  { id: "kitsune", name: "Kitsune", base: { str: 9, agi: 17, vit: 10, arc: 15, spi: 13 } },
  { id: "qilin", name: "Qilin", base: { str: 11, agi: 12, vit: 14, arc: 12, spi: 17 } },
] as const;
export type BodyId = (typeof BODIES)[number]["id"];

/** The five trait slots (the order is part of the roll — never reorder). */
export const SLOTS = [
  { id: "wings", name: "Wings", stat: "agi" },
  { id: "horns", name: "Horns", stat: "str" },
  { id: "eyes", name: "Eyes", stat: "arc" },
  { id: "tail", name: "Tail", stat: "vit" },
  { id: "runes", name: "Runes", stat: "spi" },
] as const;
export type SlotId = (typeof SLOTS)[number]["id"];
export type StatId = "str" | "agi" | "vit" | "arc" | "spi";
export const STATS: { id: StatId; name: string; short: string }[] = [
  { id: "str", name: "Strength", short: "STR" },
  { id: "agi", name: "Agility", short: "AGI" },
  { id: "vit", name: "Vitality", short: "VIT" },
  { id: "arc", name: "Arcana", short: "ARC" },
  { id: "spi", name: "Spirit", short: "SPI" },
];

/** Five themes. Every rarity tier has one design per theme for every slot → 5 options per rarity per slot.
 *  All five traits from one theme (any rarity) = a FULL SET: +20% to every attribute. */
export const THEMES = [
  {
    id: "ember", name: "Ember", set: "Phoenix Set",
    main: "#ff7a2f", light: "#ffd36b", dark: "#8a1f0c", glow: "#ffb347",
    tiers: ["Cinder", "Ashen", "Flamecrest", "Inferno", "Phoenix"],
  },
  {
    id: "tide", name: "Tide", set: "Leviathan Set",
    main: "#22b8cf", light: "#c4fbff", dark: "#0b4a63", glow: "#7ef0ff",
    tiers: ["Brook", "Current", "Coral", "Maelstrom", "Leviathan"],
  },
  {
    id: "grove", name: "Grove", set: "Worldtree Set",
    main: "#4fae4a", light: "#d6f59a", dark: "#1e4d23", glow: "#a8f06a",
    tiers: ["Sprout", "Bramble", "Thornwood", "Elderbark", "Worldtree"],
  },
  {
    id: "storm", name: "Storm", set: "Tempest Set",
    main: "#5b7cff", light: "#eef4ff", dark: "#1d2a7a", glow: "#a9c3ff",
    tiers: ["Gust", "Squall", "Thunder", "Tempest", "Stormcrown"],
  },
  {
    id: "void", name: "Void", set: "Starborn Set",
    main: "#8a4dff", light: "#f0d4ff", dark: "#1b0b3a", glow: "#d39bff",
    tiers: ["Dusk", "Shade", "Eclipse", "Abyssal", "Starborn"],
  },
] as const;
export type ThemeIndex = 0 | 1 | 2 | 3 | 4;

const SLOT_NOUN: Record<SlotId, string> = { wings: "Wings", horns: "Horns", eyes: "Eyes", tail: "Tail", runes: "Runes" };
export const traitName = (slot: SlotId, theme: ThemeIndex, rarity: RarityIndex) => `${THEMES[theme].tiers[rarity]} ${SLOT_NOUN[slot]}`;

/** Rare sixth trait: 0.1% (1 in 1000) per hatch. Ten animated auras. */
export const AURA_CHANCE_PER_MILLE = 1;
export const AURAS = [
  { id: "sunburst", name: "Golden Sunburst" },
  { id: "halo", name: "Celestial Halo" },
  { id: "crystal", name: "Crystal Spire" },
  { id: "phoenix", name: "Phoenix Flare" },
  { id: "tidal", name: "Tidal Bloom" },
  { id: "verdant", name: "Verdant Spiral" },
  { id: "storm", name: "Storm Crown" },
  { id: "rift", name: "Void Rift" },
  { id: "aurora", name: "Aurora Veil" },
  { id: "wisps", name: "Spirit Wisps" },
] as const;
export const AURA_STAT_BONUS = 10; // flat to every attribute, before the set multiplier

export const SET_BONUS = 0.2;
