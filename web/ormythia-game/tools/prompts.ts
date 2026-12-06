// npm run art:prompts — writes art/PROMPTS.md (every prompt, grouped, with a checkbox per piece that
// is ticked when its raw image exists) and art/prompts.csv (for batch tools / spreadsheets).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { allAssets, STYLE } from "../src/art/assets.ts";

const ART = new URL("../art/", import.meta.url).pathname;
mkdirSync(`${ART}raw`, { recursive: true });
const raw = new Set(readdirSync(`${ART}raw`).map((f) => f.replace(/\.(png|jpe?g|webp)$/i, "")));
const assets = allAssets();
const done = assets.filter((a) => raw.has(a.id)).length;

const groups: Record<string, typeof assets> = {};
for (const a of assets) (groups[a.kind] ??= []).push(a);
const order = ["body", "wings", "horns", "eyes", "tail", "runes", "aura"];
const heading: Record<string, string> = { body: "Bodies (do these first)", wings: "Wings", horns: "Horns", eyes: "Eyes", tail: "Tails", runes: "Runes (glow art)", aura: "Auras (glow art)" };

let md = `# Ormythia art prompt pack

${done} / ${assets.length} pieces generated. Save each image as \`art/raw/<file name>.png\` (or .jpg/.webp), then run \`npm run art:process\`.

**How to keep everything in one style**
1. Generate the 5 bodies first. Pick your favorite body and use it (plus the glade painting) as the **style/character reference image** for every other prompt.
2. Square images (1:1), highest quality setting. If a piece comes out with a busy background, re-roll it.
3. Bodies must stay grey — the game colors them randomly. Wings, horns, eyes, tails, runes and auras keep their own colors.
4. Glow pieces (runes, auras) go on pure black: the processor turns the black into transparency.

Shared style text (already inside every prompt): _${STYLE}_

`;
for (const k of order) {
  md += `\n## ${heading[k]}\n\n`;
  for (const a of groups[k]) md += `- [${raw.has(a.id) ? "x" : " "}] **\`${a.id}\`** — ${a.title}\n\n  \`\`\`\n  ${a.prompt}\n  \`\`\`\n`;
}
writeFileSync(`${ART}PROMPTS.md`, md);
writeFileSync(`${ART}prompts.csv`, "file,title,background,prompt\n" + assets.map((a) => [a.id, a.title, a.background, a.prompt].map((v) => `"${v.replace(/"/g, '""')}"`).join(",")).join("\n") + "\n");
console.log(`art/PROMPTS.md + art/prompts.csv: ${assets.length} pieces, ${done} already in art/raw/`);
