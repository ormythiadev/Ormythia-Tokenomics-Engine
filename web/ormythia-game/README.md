# Ormythia — Hatchery (browser game)

Vite + React app: connect the wallet you bought eggs with, hatch them with an animated reveal, and view your
Ormythians as animated 2.5D creatures with traits, rarity, stats and set bonuses.

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # roll odds + determinism (200,000 simulated hatches)
npm run build      # static site in dist/ (deploy to Vercel like the airdrop site)
```

Optional: `VITE_SOLANA_RPC_URL` (a domain-restricted Helius/Alchemy key; the public RPC rate-limits).

## How an egg rolls (`src/game/roll.ts`)

`seed = sha256("ormythia/egg/v1" ‖ wallet ‖ egg number ‖ blockhash of the block the purchase landed in)`.
The blockhash didn't exist when the buyer signed, so nobody — buyer or team — can pick or re-roll a result,
and anyone can recompute it. The seed drives a PRNG in a fixed order:

| Roll | Odds |
|---|---|
| Body: Griffin, Dragon, Dire Wolf, Moon Lynx, Elder Bear | 20% each |
| Color | any hue, saturation 30–85%, lightness 34–63% |
| Wings, Horns, Eyes, Tail, Runes — rarity, each on its own | Common 50 · Uncommon 30 · Rare 15 · Epic 4 · Legendary 1 % |
| …then the design: one of 5 themes (Ember, Tide, Grove, Storm, Void) | 20% each → 5 designs per rarity per trait |
| Sixth trait: animated aura (10 designs) | 0.1% |

**Full set:** all five traits from one theme (any rarity) → **+20% to every attribute** (≈ 1 in 625 hatches).
Attributes (STR / AGI / VIT / ARC / SPI) = body base + trait rarity bonuses + small variation (+10 each with an aura).

Never change the draw order or the tables after launch: every existing egg's result would change.

## Art (`src/render/`)

All art is code (layered SVG) so every combination renders crisply at any size: `bodies.tsx` (5 bodies with
anchor points), `parts.tsx` (5 slots × 5 themes, rarity adds color, glow, gems, sparkles and gold filigree),
`auras.tsx` (10 animated auras), `Creature.tsx` (layering, idle animation, pointer-tilt parallax).
Art review sheet: `/?sheet=<theme 0–4>&aura=<0–9>` shows every body × rarity.
