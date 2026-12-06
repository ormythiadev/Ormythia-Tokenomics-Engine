import type { Ormythian } from "../game/roll.ts";

export interface BodyPalette {
  main: string;
  light: string;
  dark: string;
  deep: string;
  belly: string;
  accent: string;
  line: string;
}

const hsl = (h: number, s: number, l: number) => `hsl(${Math.round(((h % 360) + 360) % 360)} ${Math.max(0, Math.min(100, s))}% ${Math.max(0, Math.min(100, l))}%)`;

export function bodyPalette(c: Ormythian["color"]): BodyPalette {
  return {
    main: hsl(c.hue, c.sat, c.light),
    light: hsl(c.hue + 8, c.sat - 6, c.light + 20),
    dark: hsl(c.hue - 6, c.sat + 4, c.light - 16),
    deep: hsl(c.hue - 10, c.sat + 6, Math.max(10, c.light - 27)),
    belly: hsl(c.hue + 18, c.sat - 18, c.light + 28),
    accent: hsl(c.accentHue, 72, 58),
    line: hsl(c.hue - 12, c.sat + 10, Math.max(8, c.light - 32)),
  };
}

/** Mix two hex colors (t = 0 → a, 1 → b). */
export function mix(a: string, b: string, t: number): string {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return "#" + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("");
}

export const GOLD = "#ffd86b";
export const GOLD_DEEP = "#b8841f";
