// The five body models, drawn facing right in a 3/4 view on a 400×380 canvas.
// Each body is split into layers so the trait parts can sit between them (far wing behind the
// torso, near legs in front, horns and eyes on the head), and exposes anchor points for the parts.
import type { ReactNode } from "react";
import type { BodyId } from "../game/catalog.ts";
import type { BodyPalette } from "./palette.ts";

export interface Anchors {
  shoulder: [number, number]; // wing root
  headTop: [number, number]; // horn base
  eye: [number, number];
  eyeSize: number;
  tailRoot: [number, number];
  flank: [number, number]; // rune center
  flankR: number;
  neckPivot: [number, number]; // head bob origin
  headScale: number;
}

export interface BodyLayers {
  far: ReactNode; // far legs
  torso: ReactNode;
  near: ReactNode; // near legs, chest
  head: ReactNode; // neck + head (eyes and horns are added on top)
  anchors: Anchors;
}

interface Fills {
  body: string; // gradient url
  head: string;
  leg: string;
  tex: string; // texture pattern url
  paint: string; // filter url
}

const Paw = ({ x, y, p, w = 15 }: { x: number; y: number; p: BodyPalette; w?: number }) => (
  <g>
    <ellipse cx={x} cy={y} rx={w} ry={6} fill={p.dark} stroke={p.line} strokeWidth={1.5} />
    {[-0.55, 0, 0.55].map((k) => (
      <path key={k} d={`M${x + k * w} ${y - 3} l0 5`} stroke={p.line} strokeWidth={1.2} opacity={0.7} />
    ))}
  </g>
);

const Talon = ({ x, y }: { x: number; y: number }) => (
  <g fill="#f3e6c8" stroke="#5b4a2a" strokeWidth={1}>
    {[-12, -2, 8].map((dx) => (
      <path key={dx} d={`M${x + dx} ${y - 4} q4 6 1 11 q-1 -5 -5 -9 z`} />
    ))}
    <ellipse cx={x - 2} cy={y - 4} rx={13} ry={5} fill="#d9a441" stroke="#6b4b16" />
  </g>
);

function furStrokes(d: [number, number, number][], color: string) {
  return d.map(([x, y, r], i) => (
    <path key={i} d={`M${x} ${y} q${r} ${-r * 0.6} ${r * 1.6} ${r * 0.2}`} stroke={color} strokeWidth={1.4} fill="none" opacity={0.55} strokeLinecap="round" />
  ));
}

function scales(cx: number, cy: number, cols: number, rows: number, color: string) {
  const out: ReactNode[] = [];
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const x = cx + c * 16 + (r % 2) * 8;
      const y = cy + r * 11;
      out.push(<path key={`${r}-${c}`} d={`M${x} ${y} q8 9 16 0`} stroke={color} strokeWidth={1.2} fill="none" opacity={0.45} />);
    }
  return out;
}

// ---------- shared quadruped pieces ----------
const torsoPath = (k = 1, dy = 0) =>
  `M${118} ${206 + dy} C${116} ${176 + dy - 8 * k} ${150} ${160 + dy - 10 * (k - 1)} ${196} ${162 + dy - 14 * (k - 1)} C${236} ${162 + dy - 14 * (k - 1)} ${262 + 10 * (k - 1)} ${170 + dy - 8 * (k - 1)} ${272 + 14 * (k - 1)} ${196 + dy} C${280 + 14 * (k - 1)} ${226 + dy + 6 * (k - 1)} ${262} ${252 + dy + 10 * (k - 1)} ${222} ${256 + dy + 12 * (k - 1)} C${184} ${260 + dy + 12 * (k - 1)} ${146} ${256 + dy + 10 * (k - 1)} ${130} ${240 + dy + 6 * (k - 1)} C${121} ${231 + dy} ${119} ${219 + dy} ${118} ${206 + dy} Z`;

function Torso({ f, p, k = 1, belly = true, tex = true }: { f: Fills; p: BodyPalette; k?: number; belly?: boolean; tex?: boolean }) {
  const d = torsoPath(k);
  return (
    <g filter={f.paint}>
      <path d={d} fill={f.body} stroke={p.line} strokeWidth={2.2} />
      {tex && <path d={d} fill={f.tex} opacity={0.5} />}
      {belly && <path d="M142 238 C172 254 222 254 258 236 C246 252 224 258 204 259 C178 260 154 254 142 238 Z" fill={p.belly} opacity={0.55} />}
      {/* rim light along the back */}
      <path d={`M138 ${186 - 6 * (k - 1)} C160 ${168 - 10 * (k - 1)} 220 ${162 - 12 * (k - 1)} 258 ${176 - 6 * (k - 1)}`} stroke={p.light} strokeWidth={3} fill="none" opacity={0.55} strokeLinecap="round" />
    </g>
  );
}

// ---------- the five bodies ----------
const PLACEHOLDER: Record<BodyId, string> = { griffin: "griffin", dragon: "dragon", fenrir: "wolf", kitsune: "lynx", qilin: "bear" };

/** Placeholder art only — the illustrated layers replace it. */
export function bodyLayers(id: BodyId, p: BodyPalette, f: Fills): BodyLayers {
  switch (PLACEHOLDER[id]) {
    case "wolf":
      return {
        far: (
          <g fill={p.deep} stroke={p.line} strokeWidth={1.8}>
            <path d="M238 230 L234 312 L252 314 L256 236 Z" />
            <path d="M138 228 C128 262 130 290 136 312 L152 314 C150 290 156 262 160 236 Z" />
          </g>
        ),
        torso: (
          <g>
            <Torso f={f} p={p} />
            {furStrokes([[150, 190, 8], [175, 182, 9], [205, 180, 8], [230, 186, 8], [165, 222, 7], [200, 226, 7]], p.dark)}
          </g>
        ),
        near: (
          <g>
            <path d="M252 226 C258 260 262 290 262 312 L284 314 C282 290 276 258 272 222 Z" fill={f.leg} stroke={p.line} strokeWidth={2} />
            <path d="M150 210 C126 222 124 262 150 286 C154 296 152 306 150 312 L172 313 C172 296 176 280 186 262 C196 240 184 210 150 210 Z" fill={f.leg} stroke={p.line} strokeWidth={2} />
            <Paw x={274} y={315} p={p} />
            <Paw x={161} y={315} p={p} />
          </g>
        ),
        head: (
          <g>
            <path d="M234 178 C246 150 262 132 280 124 L300 150 C288 166 272 182 262 198 Z" fill={f.body} stroke={p.line} strokeWidth={2} />
            <path d="M258 146 C276 170 272 192 250 204 C262 188 262 170 258 146 Z" fill={p.belly} opacity={0.8} />
            <path d="M276 118 L272 84 L295 110 Z" fill={p.deep} stroke={p.line} strokeWidth={1.8} />
            <path d="M268 128 C276 108 304 102 322 114 L354 130 C362 134 360 146 350 148 L320 154 C306 164 282 164 270 154 C260 147 262 136 268 128 Z" fill={f.head} stroke={p.line} strokeWidth={2.2} />
            <path d="M318 140 L352 136 C356 142 352 147 346 148 L320 152 Z" fill={p.belly} opacity={0.7} />
            <path d="M290 112 L302 80 L311 116 Z" fill={f.head} stroke={p.line} strokeWidth={1.8} />
            <path d="M296 108 L302 90 L306 112 Z" fill={p.belly} opacity={0.6} />
            <circle cx={356} cy={137} r={4.5} fill={p.line} />
            <path d="M330 150 Q342 152 350 147" stroke={p.line} strokeWidth={1.6} fill="none" />
          </g>
        ),
        anchors: { shoulder: [226, 170], headTop: [298, 106], eye: [310, 127], eyeSize: 6, tailRoot: [121, 204], flank: [186, 214], flankR: 34, neckPivot: [250, 190], headScale: 1 },
      };

    case "lynx":
      return {
        far: (
          <g fill={p.deep} stroke={p.line} strokeWidth={1.8}>
            <path d="M240 232 L238 312 L254 314 L257 236 Z" />
            <path d="M142 230 C134 262 136 290 140 312 L155 314 C154 290 158 262 162 238 Z" />
          </g>
        ),
        torso: (
          <g>
            <Torso f={f} p={p} k={0.96} />
            {[150, 172, 194, 216, 238].map((x, i) => (
              <path key={x} d={`M${x} ${176 + (i % 2) * 4} q5 14 0 26`} stroke={p.deep} strokeWidth={4} fill="none" opacity={0.35} strokeLinecap="round" />
            ))}
          </g>
        ),
        near: (
          <g>
            <path d="M254 226 C258 262 262 292 262 312 L282 314 C280 290 276 258 272 222 Z" fill={f.leg} stroke={p.line} strokeWidth={2} />
            <path d="M154 212 C130 224 128 262 152 286 C156 296 154 306 152 312 L172 313 C172 296 176 280 186 262 C196 240 186 212 154 212 Z" fill={f.leg} stroke={p.line} strokeWidth={2} />
            <Paw x={272} y={315} p={p} w={13} />
            <Paw x={162} y={315} p={p} w={13} />
          </g>
        ),
        head: (
          <g>
            <path d="M236 180 C248 156 262 140 278 132 L296 156 C284 170 272 184 262 198 Z" fill={f.body} stroke={p.line} strokeWidth={2} />
            <path d="M278 112 L282 80 L298 106 Z" fill={p.deep} stroke={p.line} strokeWidth={1.8} />
            <path d="M282 80 L279 64" stroke={p.line} strokeWidth={2.5} strokeLinecap="round" />
            <path d="M270 122 C276 102 306 96 324 110 C336 120 340 134 332 146 C322 158 298 162 282 155 C268 149 262 134 270 122 Z" fill={f.head} stroke={p.line} strokeWidth={2.2} />
            <path d="M266 140 C262 152 270 166 286 168 C276 160 272 150 272 140 Z" fill={p.belly} stroke={p.line} strokeWidth={1.2} />
            <path d="M298 104 L310 74 L319 108 Z" fill={f.head} stroke={p.line} strokeWidth={1.8} />
            <path d="M310 74 L314 60" stroke={p.line} strokeWidth={2.5} strokeLinecap="round" />
            <path d="M304 102 L310 86 L314 106 Z" fill={p.belly} opacity={0.6} />
            <path d="M318 136 C324 142 334 142 338 134 L330 130 Z" fill={p.belly} opacity={0.8} />
            <path d="M332 128 l6 2 l-4 4 z" fill={p.line} />
            {[[322, 140, 352, 134], [322, 143, 352, 146], [320, 146, 346, 156]].map(([a, b, c, d], i) => (
              <path key={i} d={`M${a} ${b} L${c} ${d}`} stroke={p.light} strokeWidth={0.9} opacity={0.8} />
            ))}
          </g>
        ),
        anchors: { shoulder: [228, 176], headTop: [302, 100], eye: [314, 122], eyeSize: 6.5, tailRoot: [126, 206], flank: [188, 214], flankR: 32, neckPivot: [252, 192], headScale: 0.95 },
      };

    case "bear":
      return {
        far: (
          <g fill={p.deep} stroke={p.line} strokeWidth={1.8}>
            <path d="M236 240 C238 270 238 294 236 314 L262 316 C262 292 262 268 258 242 Z" />
            <path d="M128 236 C122 268 124 292 128 314 L152 316 C150 292 152 268 156 244 Z" />
          </g>
        ),
        torso: (
          <g>
            <g filter={f.paint}>
              <path d="M106 214 C102 172 144 146 200 146 C250 146 284 164 292 198 C300 236 274 266 228 270 C182 274 136 268 118 250 C110 240 107 228 106 214 Z" fill={f.body} stroke={p.line} strokeWidth={2.4} />
              <path d="M106 214 C102 172 144 146 200 146 C250 146 284 164 292 198 C300 236 274 266 228 270 C182 274 136 268 118 250 C110 240 107 228 106 214 Z" fill={f.tex} opacity={0.5} />
              <path d="M130 248 C170 266 232 266 276 242 C262 262 238 270 214 271 C180 273 150 266 130 248 Z" fill={p.belly} opacity={0.5} />
              <path d="M128 176 C156 154 222 146 270 168" stroke={p.light} strokeWidth={3.5} fill="none" opacity={0.5} strokeLinecap="round" />
            </g>
            {furStrokes([[140, 182, 10], [170, 168, 11], [205, 164, 10], [240, 172, 10], [160, 226, 9], [200, 232, 9], [240, 220, 8]], p.dark)}
          </g>
        ),
        near: (
          <g>
            <path d="M248 232 C252 266 252 296 250 314 L288 315 C288 292 290 262 286 228 Z" fill={f.leg} stroke={p.line} strokeWidth={2.2} />
            <path d="M144 212 C112 226 110 272 138 296 L138 314 L176 315 C176 298 182 282 192 266 C206 238 186 212 144 212 Z" fill={f.leg} stroke={p.line} strokeWidth={2.2} />
            <Paw x={269} y={316} p={p} w={20} />
            <Paw x={157} y={316} p={p} w={20} />
          </g>
        ),
        head: (
          <g>
            <path d="M258 176 C270 160 286 152 300 152 L306 198 C290 204 272 204 258 198 Z" fill={f.body} stroke={p.line} strokeWidth={2} />
            <circle cx={290} cy={124} r={11} fill={p.deep} stroke={p.line} strokeWidth={1.8} />
            <path d="M276 150 C278 126 304 116 326 122 C344 128 350 140 352 152 L360 160 C364 168 358 176 348 176 L330 178 C316 188 292 188 282 178 C272 170 274 160 276 150 Z" fill={f.head} stroke={p.line} strokeWidth={2.4} />
            <circle cx={316} cy={117} r={11} fill={f.head} stroke={p.line} strokeWidth={1.8} />
            <circle cx={316} cy={118} r={5.5} fill={p.belly} opacity={0.7} />
            <path d="M330 156 C342 152 356 156 360 162 C360 170 352 176 340 176 C332 174 326 166 330 156 Z" fill={p.belly} opacity={0.85} />
            <ellipse cx={358} cy={161} rx={5.5} ry={4.5} fill={p.line} />
            <path d="M336 172 Q346 176 354 172" stroke={p.line} strokeWidth={1.6} fill="none" />
          </g>
        ),
        anchors: { shoulder: [232, 156], headTop: [308, 120], eye: [324, 146], eyeSize: 5.5, tailRoot: [108, 214], flank: [190, 212], flankR: 38, neckPivot: [270, 196], headScale: 1.05 },
      };

    case "griffin":
      return {
        far: (
          <g>
            <path d="M240 232 L238 306 L252 308 L256 236 Z" fill="#d9a441" stroke="#6b4b16" strokeWidth={1.6} />
            <Talon x={246} y={312} />
            <path d="M138 228 C128 262 130 290 136 312 L152 314 C150 290 156 262 160 236 Z" fill={p.deep} stroke={p.line} strokeWidth={1.8} />
          </g>
        ),
        torso: (
          <g>
            <Torso f={f} p={p} k={1.03} />
            {/* feathered chest */}
            {[[246, 180], [256, 194], [244, 202], [258, 210], [246, 220], [262, 224]].map(([x, y], i) => (
              <path key={i} d={`M${x} ${y} q10 4 8 14 q-8 -2 -12 -10 z`} fill={p.belly} stroke={p.line} strokeWidth={1} opacity={0.9} />
            ))}
          </g>
        ),
        near: (
          <g>
            <path d="M254 226 C258 256 260 284 260 304 L276 306 C276 284 274 256 272 222 Z" fill="#e3b14e" stroke="#6b4b16" strokeWidth={2} />
            {[0, 1, 2, 3, 4].map((i) => <path key={i} d={`M256 ${248 + i * 11} l18 -2`} stroke="#8a6420" strokeWidth={1} opacity={0.6} />)}
            <Talon x={268} y={312} />
            <path d="M150 210 C126 222 124 262 150 286 C154 296 152 306 150 312 L172 313 C172 296 176 280 186 262 C196 240 184 210 150 210 Z" fill={f.leg} stroke={p.line} strokeWidth={2} />
            <Paw x={161} y={315} p={p} />
          </g>
        ),
        head: (
          <g>
            <path d="M234 180 C246 150 262 132 280 124 L300 150 C288 166 272 182 262 198 Z" fill={p.belly} stroke={p.line} strokeWidth={2} />
            <path d="M270 122 L246 106 L266 132 L240 128 L264 142 L242 150 L268 150 Z" fill={p.light} stroke={p.line} strokeWidth={1.5} />
            <path d="M266 132 C268 108 296 96 318 104 C334 110 342 122 344 132 C346 142 340 152 330 158 C314 164 292 164 280 158 C268 152 264 144 266 132 Z" fill={p.belly} stroke={p.line} strokeWidth={2.2} />
            <path d="M280 108 C292 100 312 100 322 108 C312 106 296 108 286 116 Z" fill={p.main} opacity={0.6} />
            <path d="M336 118 C354 118 368 132 366 152 C360 146 352 144 344 148 C344 140 342 130 336 118 Z" fill="#f2c24f" stroke="#6b4b16" strokeWidth={1.8} />
            <path d="M344 148 C352 146 360 148 366 152 C360 156 352 158 344 156 Z" fill="#c99428" stroke="#6b4b16" strokeWidth={1.4} />
            <path d="M342 128 C350 126 358 130 362 138" stroke="#fff3c4" strokeWidth={1.5} fill="none" opacity={0.8} />
          </g>
        ),
        anchors: { shoulder: [224, 168], headTop: [300, 102], eye: [318, 122], eyeSize: 5.5, tailRoot: [120, 206], flank: [184, 214], flankR: 33, neckPivot: [250, 192], headScale: 1 },
      };

    case "dragon":
      return {
        far: (
          <g fill={p.deep} stroke={p.line} strokeWidth={1.8}>
            <path d="M236 234 L232 310 L250 312 L256 238 Z" />
            <path d="M136 230 C126 262 128 290 134 310 L150 312 C148 290 154 262 158 238 Z" />
          </g>
        ),
        torso: (
          <g>
            <Torso f={f} p={p} tex={false} />
            {scales(140, 176, 7, 5, p.deep)}
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <path key={i} d={`M${150 + i * 18} ${246 + Math.sin(i) * 2} q9 4 18 0`} stroke={p.belly} strokeWidth={3} fill="none" opacity={0.7} />
            ))}
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <path key={`s${i}`} d={`M${136 + i * 22} ${180 - Math.sin((i + 1) / 2) * 12} l8 -16 l8 14 z`} fill={p.accent} stroke={p.line} strokeWidth={1.2} />
            ))}
          </g>
        ),
        near: (
          <g>
            <path d="M252 226 C258 260 262 290 262 310 L284 312 C282 290 276 258 272 222 Z" fill={f.leg} stroke={p.line} strokeWidth={2} />
            <path d="M150 210 C126 222 124 262 150 286 C154 296 152 304 150 310 L172 311 C172 296 176 280 186 262 C196 240 184 210 150 210 Z" fill={f.leg} stroke={p.line} strokeWidth={2} />
            {[[262, 312], [162, 312]].map(([x, y]) => (
              <g key={x} fill="#efe4cf" stroke={p.line} strokeWidth={1}>
                {[0, 8, 16].map((d) => <path key={d} d={`M${x + d} ${y} l4 7 l2 -7 z`} />)}
              </g>
            ))}
          </g>
        ),
        head: (
          <g>
            <path d="M232 178 C244 140 256 108 280 92 L300 116 C282 128 272 158 262 198 Z" fill={f.body} stroke={p.line} strokeWidth={2} />
            {[0, 1, 2, 3].map((i) => <path key={i} d={`M${246 + i * 9} ${146 - i * 14} l-10 -6 l12 -4 z`} fill={p.accent} stroke={p.line} strokeWidth={1} />)}
            <path d="M268 154 C262 132 270 112 282 104" stroke={p.belly} strokeWidth={7} fill="none" opacity={0.6} strokeLinecap="round" />
            <path d="M276 92 C284 74 310 70 328 80 L362 94 C370 98 370 108 362 112 L336 118 C322 124 296 124 284 116 C274 110 272 100 276 92 Z" fill={f.head} stroke={p.line} strokeWidth={2.2} />
            <path d="M318 106 L362 104 C364 110 358 112 350 114 L330 118 Z" fill={p.belly} opacity={0.75} />
            <path d="M282 112 C300 116 322 114 340 108" stroke={p.line} strokeWidth={1.4} fill="none" />
            <ellipse cx={358} cy={96} rx={3.5} ry={2.2} fill={p.line} />
            {[0, 1, 2].map((i) => <path key={i} d={`M${340 + i * 7} ${110} l2 5 l2 -5`} fill="#fff" stroke={p.line} strokeWidth={0.6} />)}
            {scales(288, 82, 3, 2, p.deep)}
          </g>
        ),
        anchors: { shoulder: [224, 172], headTop: [298, 76], eye: [314, 90], eyeSize: 5.5, tailRoot: [117, 210], flank: [182, 214], flankR: 33, neckPivot: [250, 196], headScale: 0.95 },
      };
  }
  throw new Error(`no placeholder for ${id}`);
}
