// Trait art. Each slot × theme has its own shape; rarity (0–4) scales the drama:
//   common: the shape, mostly in the creature's own color
//   uncommon: theme color takes over + inner detail lines
//   rare: gems / glowing accents + soft glow
//   epic: more segments, animated shimmer, sparkles
//   legendary: biggest form, gold filigree, strong glow, dense sparkles
import type { ReactNode } from "react";
import { THEMES, type RarityIndex, type ThemeIndex } from "../game/catalog.ts";
import type { Anchors } from "./bodies.tsx";
import { GOLD, type BodyPalette } from "./palette.ts";

export interface PartProps {
  theme: ThemeIndex;
  rarity: RarityIndex;
  a: Anchors;
  p: BodyPalette;
  uid: string;
}

type Pt = [number, number];
const add = (a: Pt, b: Pt): Pt => [a[0] + b[0], a[1] + b[1]];
const mul = (a: Pt, k: number): Pt => [a[0] * k, a[1] * k];
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const dirOf = (deg: number): Pt => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
const perp = (d: Pt): Pt => [-d[1], d[0]];
const P = (pt: Pt) => `${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`;
const TINT = [0.35, 0.65, 0.85, 1, 1]; // how much theme color covers the creature color, per rarity

export const glowFilter = (uid: string, r: RarityIndex) => (r >= 4 ? `url(#${uid}-glow-strong)` : r >= 2 ? `url(#${uid}-glow-soft)` : undefined);
const themeFill = (uid: string, t: ThemeIndex) => `url(#${uid}-th-${t})`;

/** Cubic bezier point. */
function bez(p0: Pt, p1: Pt, p2: Pt, p3: Pt, t: number): Pt {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ];
}

/** A shape around a centerline whose width tapers from w0 to w1. */
function tapered(center: Pt[], w0: number, w1: number): string {
  const left: Pt[] = [], right: Pt[] = [];
  center.forEach((c, i) => {
    const nb = center[Math.min(i + 1, center.length - 1)], pb = center[Math.max(i - 1, 0)];
    const d: Pt = [nb[0] - pb[0], nb[1] - pb[1]];
    const len = Math.hypot(d[0], d[1]) || 1;
    const n = perp([d[0] / len, d[1] / len]);
    const w = lerp(w0, w1, i / (center.length - 1)) / 2;
    left.push(add(c, mul(n, w)));
    right.push(add(c, mul(n, -w)));
  });
  return `M${left.map(P).join(" L")} L${right.reverse().map(P).join(" L")} Z`;
}

/** Twinkling particles in a box (deterministic positions). */
export function Sparkles({ x, y, w, h, n, color, seed = 1 }: { x: number; y: number; w: number; h: number; n: number; color: string; seed?: number }) {
  const out: ReactNode[] = [];
  for (let i = 0; i < n; i++) {
    const fx = ((i * 0.618034 + seed * 0.37) % 1 + 1) % 1, fy = ((i * 0.414214 + seed * 0.71) % 1 + 1) % 1;
    const s = 1.6 + ((i * 7 + seed) % 3);
    out.push(
      <g key={i} className="orm-twinkle" style={{ animationDelay: `${(i * 0.37) % 2.4}s`, transformOrigin: `${x + fx * w}px ${y + fy * h}px` }}>
        <path d={`M${x + fx * w} ${y + fy * h - s * 2} L${x + fx * w + s * 0.5} ${y + fy * h} L${x + fx * w} ${y + fy * h + s * 2} L${x + fx * w - s * 0.5} ${y + fy * h} Z M${x + fx * w - s * 2} ${y + fy * h} L${x + fx * w} ${y + fy * h - s * 0.5} L${x + fx * w + s * 2} ${y + fy * h} L${x + fx * w} ${y + fy * h + s * 0.5} Z`} fill={color} />
      </g>,
    );
  }
  return <g>{out}</g>;
}

const Gem = ({ at, r, color }: { at: Pt; r: number; color: string }) => (
  <g>
    <circle cx={at[0]} cy={at[1]} r={r * 1.9} fill={color} opacity={0.35} />
    <path d={`M${at[0]} ${at[1] - r} L${at[0] + r * 0.8} ${at[1]} L${at[0]} ${at[1] + r} L${at[0] - r * 0.8} ${at[1]} Z`} fill={color} stroke="#fff" strokeWidth={0.8} />
    <circle cx={at[0] - r * 0.25} cy={at[1] - r * 0.35} r={r * 0.25} fill="#fff" />
  </g>
);

// ───────────────────────────── WINGS ─────────────────────────────
function wingShapes(theme: ThemeIndex, r: RarityIndex, scale: number) {
  const n = 3 + r; // feathers / fingers
  const ribs = Array.from({ length: n }, (_, i) => {
    const t = n === 1 ? 0 : i / (n - 1);
    const d = dirOf(lerp(-98, -172, t));
    const L = lerp(130, 80, t) * scale * (1 + 0.07 * r);
    return { d, L, tip: mul(d, L) as Pt, n: perp(d) };
  });
  const th = THEMES[theme];
  const feathers: { d: string; mid: string }[] = [];
  let membrane: string | null = null;
  const bones: string[] = [];
  const tips = ribs.map((rb) => rb.tip);

  if (theme === 1 || theme === 4) {
    // membrane wings: tide = fin with outward scallops, void = bat wing with inward scallops
    const elbow = mul(ribs[0].d, ribs[0].L * 0.45);
    let d = `M0 0 L${P(elbow)} L${P(tips[0])}`;
    for (let i = 1; i < tips.length; i++) {
      const a = tips[i - 1], b = tips[i];
      const m: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const toRoot = mul(m, theme === 4 ? 0.72 : 1.12);
      d += ` Q${P(toRoot)} ${P(b)}`;
    }
    d += " Z";
    membrane = d;
    bones.push(`M0 0 L${P(elbow)} L${P(tips[0])}`);
    for (let i = 1; i < tips.length; i++) bones.push(`M${P(elbow)} L${P(tips[i])}`);
  } else {
    for (let i = ribs.length - 1; i >= 0; i--) {
      const { tip, n: nn, L, d: dd } = ribs[i];
      const base = mul(dd, L * 0.22);
      const w = (10 + 2 * r) * scale;
      const mid = mul(dd, L * 0.6);
      let path: string;
      if (theme === 0) {
        // ember: flame tongues with a curl
        const c1 = add(add(base, mul(nn, w)), mul(dd, L * 0.2));
        const c2 = add(add(tip, mul(dd, -L * 0.3)), mul(nn, w * 0.7));
        const c3 = add(add(tip, mul(dd, -L * 0.45)), mul(nn, -w * 0.25));
        const c4 = add(base, mul(nn, -w * 0.7));
        path = `M${P(base)} C${P(c1)} ${P(c2)} ${P(add(tip, mul(nn, w * 0.35)))} C${P(c3)} ${P(c4)} ${P(base)} Z`;
      } else if (theme === 2) {
        // grove: leaf feathers
        path = `M${P(base)} Q${P(add(mid, mul(nn, w)))} ${P(tip)} Q${P(add(mid, mul(nn, -w)))} ${P(base)} Z`;
      } else {
        // storm: jagged blade feathers
        const a = add(add(base, mul(dd, L * 0.3)), mul(nn, w));
        const b = add(add(base, mul(dd, L * 0.45)), mul(nn, w * 0.25));
        const c = add(add(base, mul(dd, L * 0.5)), mul(nn, -w * 0.9));
        const e = add(add(base, mul(dd, L * 0.3)), mul(nn, -w * 0.3));
        path = `M${P(base)} L${P(a)} L${P(b)} L${P(tip)} L${P(c)} L${P(e)} Z`;
      }
      feathers.push({ d: path, mid: `M${P(base)} L${P(mul(dd, L * 0.92))}` });
    }
  }
  return { feathers, membrane, bones, tips, th };
}

export function Wing({ theme, rarity: r, p, uid, far = false }: PartProps & { far?: boolean }) {
  const { feathers, membrane, bones, tips, th } = wingShapes(theme, r, far ? 0.86 : 1);
  const tint = TINT[r];
  const stroke = r >= 4 ? GOLD : th.dark;
  const body = (
    <g opacity={far ? 0.82 : 1}>
      {membrane && (
        <>
          <path d={membrane} fill={themeFill(uid, theme)} stroke={stroke} strokeWidth={r >= 4 ? 2.2 : 1.6} />
          <path d={membrane} fill={p.main} opacity={(1 - tint) * 0.85} />
          {theme === 4 && <Sparkles x={-120} y={-130} w={100} h={90} n={4 + r * 3} color={th.light} seed={far ? 2 : 1} />}
          {theme === 1 && r >= 1 && bones.slice(1).map((b, i) => <path key={i} d={b} stroke={th.light} strokeWidth={0.8} opacity={0.5} transform="translate(3 2)" />)}
          {bones.map((b, i) => <path key={`b${i}`} d={b} stroke={far ? p.deep : p.dark} strokeWidth={i === 0 ? 5 : 2.4} fill="none" strokeLinecap="round" />)}
        </>
      )}
      {feathers.map((f, i) => (
        <g key={i}>
          <path d={f.d} fill={themeFill(uid, theme)} stroke={stroke} strokeWidth={r >= 4 ? 1.8 : 1.3} />
          <path d={f.d} fill={p.main} opacity={(1 - tint) * 0.85} />
          {r >= 1 && <path d={f.mid} stroke={th.light} strokeWidth={1.1} opacity={0.75} />}
        </g>
      ))}
      {!membrane && <path d="M0 0 C-6 -16 -10 -26 -18 -34" stroke={far ? p.deep : p.dark} strokeWidth={8} fill="none" strokeLinecap="round" />}
      {r >= 2 && tips.map((t, i) => <Gem key={i} at={t} r={2.6 + r * 0.5} color={th.glow} />)}
    </g>
  );
  return (
    <g filter={glowFilter(uid, r)}>
      {body}
      {r >= 3 && !far && <Sparkles x={-150} y={-160} w={140} h={130} n={r === 4 ? 12 : 6} color={r >= 4 ? GOLD : th.light} seed={3} />}
    </g>
  );
}

// ───────────────────────────── HORNS ─────────────────────────────
function hornShape(theme: ThemeIndex, r: RarityIndex, L: number): { shape: ReactNode[]; tip: Pt } {
  const th = THEMES[theme];
  const out: ReactNode[] = [];
  if (theme === 0) {
    // ember: curling ram horn
    // spiral around a center up-and-behind the base: up over the top, back, then curling down
    const c: Pt = [-L * 0.4, -L * 0.25];
    const a0 = (Math.atan2(L * 0.25, L * 0.4) * 180) / Math.PI;
    const rad0 = Math.hypot(L * 0.4, L * 0.25);
    const turns = 0.72 + r * 0.06;
    const pts: Pt[] = Array.from({ length: 22 }, (_, i) => {
      const t = i / 21;
      return add(c, mul(dirOf(a0 - t * 360 * turns), lerp(rad0, rad0 * 0.35, t)));
    });
    out.push(<path key="h" d={tapered(pts, 11 + r * 1.5, 2)} />);
    return { shape: out, tip: pts[pts.length - 1] };
  }
  if (theme === 3) {
    // storm: zigzag lightning horn
    const segs = 3 + r;
    const pts: Pt[] = [[0, 0]];
    for (let i = 1; i <= segs; i++) pts.push([(i % 2 ? 7 : -7) - i * (L / segs) * 0.35, -i * (L / segs)]);
    out.push(<path key="h" d={tapered(pts, 9 + r, 1.5)} />);
    return { shape: out, tip: pts[pts.length - 1] };
  }
  if (theme === 4) {
    // void: long swept crescent
    const pts = Array.from({ length: 16 }, (_, i) => bez([0, 0], [-L * 0.05, -L * 0.8], [-L * 0.55, -L * 1.05], [-L * (0.95 + r * 0.05), -L * (0.85 + r * 0.04)], i / 15));
    out.push(<path key="h" d={tapered(pts, 9 + r, 1)} />);
    return { shape: out, tip: pts[pts.length - 1] };
  }
  // tide (coral) and grove (antler): branching
  const main = Array.from({ length: 12 }, (_, i) => bez([0, 0], [-L * 0.1, -L * 0.5], [-L * 0.25, -L * 0.8], [-L * 0.45, -L * 1.05], i / 11));
  out.push(<path key="m" d={tapered(main, 8 + r, 2.5)} />);
  const branches = 1 + r;
  for (let b = 0; b < branches; b++) {
    const t = 0.3 + (b / Math.max(1, branches)) * 0.6;
    const at = bez([0, 0], [-L * 0.1, -L * 0.5], [-L * 0.25, -L * 0.8], [-L * 0.45, -L * 1.05], t);
    const side = b % 2 ? -1 : 1;
    const end = add(at, [side * L * 0.28 - L * 0.06, -L * 0.24]);
    out.push(<path key={`b${b}`} d={tapered([at, add(at, mul(add(end, mul(at, -1)), 0.5)), end], 5, 1.5)} />);
    if (theme === 2) out.push(<ellipse key={`l${b}`} cx={end[0]} cy={end[1]} rx={4 + r} ry={2 + r * 0.5} transform={`rotate(${side * 35} ${end[0]} ${end[1]})`} fill={th.main} stroke={th.dark} strokeWidth={0.8} />);
    if (theme === 1) out.push(<circle key={`c${b}`} cx={end[0]} cy={end[1]} r={2.2 + r * 0.4} fill={th.light} />);
  }
  return { shape: out, tip: main[main.length - 1] };
}

export function Horns({ theme, rarity: r, a, uid, far = false }: PartProps & { far?: boolean }) {
  const th = THEMES[theme];
  const L = (34 + r * 9) * a.headScale;
  const { shape, tip } = hornShape(theme, r, L);
  const bone = theme === 2 ? "#7a5230" : theme === 4 ? "#2a1450" : "#efe3c4";
  const [x, y] = a.headTop;
  const tx = far ? x - 16 : x;
  const ty = far ? y + 3 : y;
  return (
    <g transform={`translate(${tx} ${ty}) scale(${far ? 0.86 : 1})`} filter={glowFilter(uid, r)} opacity={far ? 0.85 : 1}>
      <g fill={bone} stroke={r >= 4 ? GOLD : th.dark} strokeWidth={r >= 4 ? 1.8 : 1.4}>{shape}</g>
      <g fill={themeFill(uid, theme)} opacity={TINT[r]}>{shape}</g>
      {r >= 1 && [0.3, 0.55, 0.78].slice(0, r).map((k) => <circle key={k} cx={tip[0] * k} cy={tip[1] * k} r={1.4} fill={th.light} opacity={0.8} />)}
      {theme === 0 && r >= 2 && (
        <path className="orm-flicker" style={{ transformOrigin: `${tip[0]}px ${tip[1]}px` }} d={`M${tip[0]} ${tip[1] + 2} c-5 -6 -2 -12 2 -16 c0 6 6 8 4 14 c-1 3 -4 4 -6 2 z`} fill={th.glow} />
      )}
      {theme === 4 && r >= 2 && <Sparkles x={tip[0] - 8} y={tip[1] - 8} w={16} h={16} n={2 + r} color={th.light} seed={5} />}
      {r >= 2 && <Gem at={[tip[0] * 0.25, tip[1] * 0.25]} r={2 + r * 0.4} color={th.glow} />}
      {r >= 3 && !far && <Sparkles x={tip[0] - 14} y={tip[1] - 14} w={28} h={28} n={r === 4 ? 6 : 3} color={r === 4 ? GOLD : th.light} seed={7} />}
    </g>
  );
}

// ───────────────────────────── EYES ─────────────────────────────
export function Eyes({ theme, rarity: r, a, p, uid }: PartProps) {
  const th = THEMES[theme];
  const [x, y] = a.eye;
  const s = a.eyeSize * (1 + 0.12 * r);
  const sclera = theme === 4 ? "#120726" : "#fbf6e8";
  let pupil: ReactNode;
  if (theme === 0) pupil = <ellipse cx={x} cy={y} rx={s * 0.16} ry={s * 0.62} fill="#1a0500" />;
  else if (theme === 1) pupil = <g><circle cx={x} cy={y} r={s * 0.34} fill="#032430" /><circle cx={x} cy={y} r={s * 0.52} fill="none" stroke={th.light} strokeWidth={0.7} opacity={0.8} /></g>;
  else if (theme === 2) pupil = <ellipse cx={x} cy={y} rx={s * 0.2} ry={s * 0.5} transform={`rotate(35 ${x} ${y})`} fill="#0d2610" />;
  else if (theme === 3) pupil = <path d={`M${x} ${y - s * 0.55} L${x + s * 0.14} ${y - s * 0.14} L${x + s * 0.55} ${y} L${x + s * 0.14} ${y + s * 0.14} L${x} ${y + s * 0.55} L${x - s * 0.14} ${y + s * 0.14} L${x - s * 0.55} ${y} L${x - s * 0.14} ${y - s * 0.14} Z`} fill="#0b1240" />;
  else pupil = <g><circle cx={x} cy={y} r={s * 0.22} fill="#fff" />{[0, 1, 2].map((i) => <circle key={i} cx={x + Math.cos(i * 2.1) * s * 0.45} cy={y + Math.sin(i * 2.1) * s * 0.45} r={0.7} fill="#fff" />)}</g>;
  return (
    <g>
      {r >= 2 && <circle cx={x} cy={y} r={s * (1.8 + r * 0.25)} fill={`url(#${uid}-gl-${theme})`} className={r >= 3 ? "orm-pulse" : undefined} style={{ transformOrigin: `${x}px ${y}px` }} />}
      {r >= 3 && <path d={`M${x - s} ${y} q-${10 + r * 4} -2 -${22 + r * 8} ${4}`} stroke={th.glow} strokeWidth={s * 0.5} strokeLinecap="round" fill="none" opacity={0.5} className="orm-pulse" style={{ transformOrigin: `${x}px ${y}px` }} />}
      <ellipse cx={x} cy={y} rx={s * 1.05} ry={s * 0.9} fill={sclera} stroke={p.line} strokeWidth={1.4} />
      <circle cx={x + s * 0.1} cy={y} r={s * 0.78} fill={`url(#${uid}-iris-${theme})`} />
      {pupil}
      {r >= 4 && <circle cx={x + s * 0.1} cy={y} r={s * 0.86} fill="none" stroke={GOLD} strokeWidth={1.1} />}
      <circle cx={x - s * 0.25} cy={y - s * 0.3} r={s * 0.2} fill="#fff" opacity={0.95} />
      {r >= 1 && <circle cx={x + s * 0.35} cy={y + s * 0.3} r={s * 0.1} fill="#fff" opacity={0.7} />}
      {/* eyelid for blinking */}
      <ellipse className="orm-blink" style={{ transformOrigin: `${x}px ${y - s}px` }} cx={x} cy={y} rx={s * 1.15} ry={s * 1.0} fill={p.main} />
      <path d={`M${x - s * 1.1} ${y - s * 0.6} Q${x} ${y - s * 1.25} ${x + s * 1.15} ${y - s * 0.5}`} stroke={p.line} strokeWidth={1.6} fill="none" />
      {r >= 4 && <Sparkles x={x - s * 2} y={y - s * 2} w={s * 4} h={s * 4} n={3} color={GOLD} seed={9} />}
    </g>
  );
}

// ───────────────────────────── TAIL ─────────────────────────────
export function Tail({ theme, rarity: r, a, p, uid }: PartProps) {
  const th = THEMES[theme];
  const k = 1 + 0.07 * r;
  const [x, y] = a.tailRoot;
  const P0: Pt = [0, 0], P1: Pt = [-44 * k, 32 * k], P2: Pt = [-84 * k, 18 * k], P3: Pt = [-98 * k, -34 * k];
  const center = Array.from({ length: 20 }, (_, i) => bez(P0, P1, P2, P3, i / 19));
  const tip = center[19];
  const tdir = (() => { const a2 = center[18]; const d: Pt = [tip[0] - a2[0], tip[1] - a2[1]]; const l = Math.hypot(...d); return [d[0] / l, d[1] / l] as Pt; })();
  const tn = perp(tdir);
  const w0 = 17, w1 = theme === 4 ? 2 : 6;
  const tail = tapered(center, w0, w1);
  const ornaments: ReactNode[] = [];
  if (theme === 0) {
    const tongues = 2 + r;
    for (let i = 0; i < tongues; i++) {
      const off = (i - (tongues - 1) / 2) * 6;
      const base = add(tip, mul(tn, off));
      const L = 18 + r * 6 - Math.abs(off) * 0.8;
      const end = add(base, add(mul(tdir, L), mul(tn, off * 0.5)));
      ornaments.push(
        <path key={i} className="orm-flicker" style={{ transformOrigin: `${base[0]}px ${base[1]}px`, animationDelay: `${i * 0.13}s` }}
          d={`M${P(add(base, mul(tn, -5)))} Q${P(add(add(base, mul(tdir, L * 0.6)), mul(tn, -7)))} ${P(end)} Q${P(add(add(base, mul(tdir, L * 0.5)), mul(tn, 7)))} ${P(add(base, mul(tn, 5)))} Z`}
          fill={i % 2 ? th.light : th.main} stroke={th.dark} strokeWidth={0.6} />,
      );
    }
  } else if (theme === 1) {
    const s = 14 + r * 5;
    ornaments.push(<path key="f" d={`M${P(tip)} Q${P(add(add(tip, mul(tdir, s)), mul(tn, -s * 1.3)))} ${P(add(add(tip, mul(tdir, s * 0.4)), mul(tn, -s * 1.6)))} Q${P(add(tip, mul(tdir, s * 0.9)))} ${P(add(add(tip, mul(tdir, s * 0.4)), mul(tn, s * 1.6)))} Q${P(add(add(tip, mul(tdir, s)), mul(tn, s * 1.3)))} ${P(tip)} Z`} fill={themeFill(uid, theme)} stroke={r >= 4 ? GOLD : th.dark} strokeWidth={1.2} />);
    if (r >= 1) ornaments.push(<path key="fl" d={`M${P(tip)} L${P(add(add(tip, mul(tdir, s * 0.5)), mul(tn, -s)))} M${P(tip)} L${P(add(add(tip, mul(tdir, s * 0.5)), mul(tn, s)))}`} stroke={th.light} strokeWidth={0.8} />);
  } else if (theme === 2) {
    const leaves = 2 + r;
    for (let i = 0; i < leaves; i++) {
      const c = center[Math.round(4 + (i / leaves) * 15)];
      const side = i % 2 ? 1 : -1;
      ornaments.push(<ellipse key={i} cx={c[0]} cy={c[1] + side * 9} rx={6 + r} ry={3 + r * 0.5} transform={`rotate(${side * 30 - 20} ${c[0]} ${c[1] + side * 9})`} fill={th.main} stroke={th.dark} strokeWidth={0.8} />);
    }
    ornaments.push(<path key="tuft" d={`M${P(tip)} q-8 -14 2 -22 q2 10 10 12 q-6 6 -12 10 z`} fill={th.light} stroke={th.dark} strokeWidth={0.8} />);
  } else if (theme === 3) {
    const s = 12 + r * 4;
    ornaments.push(<path key="bolt" d={`M${P(tip)} l${-s * 0.4} ${-s * 0.9} l${s * 0.5} ${s * 0.1} l${-s * 0.3} ${-s * 0.9} l${s * 0.8} ${s * 1.2} l${-s * 0.5} ${-s * 0.1} l${s * 0.3} ${s * 0.8} z`} fill={th.light} stroke={r >= 4 ? GOLD : th.dark} strokeWidth={1.2} className={r >= 3 ? "orm-flicker" : undefined} style={{ transformOrigin: `${tip[0]}px ${tip[1]}px` }} />);
  } else {
    ornaments.push(<Sparkles key="st" x={tip[0] - 24} y={tip[1] - 34} w={34} h={40} n={4 + r * 3} color={th.light} seed={11} />);
    ornaments.push(<circle key="orb" cx={tip[0]} cy={tip[1]} r={3 + r} fill={th.glow} opacity={0.8} />);
  }
  return (
    <g transform={`translate(${x} ${y})`}>
      <g className="orm-sway" style={{ transformOrigin: "0px 0px" }} filter={glowFilter(uid, r)}>
        <path d={tail} fill={p.main} stroke={p.line} strokeWidth={1.8} />
        <path d={tail} fill={themeFill(uid, theme)} opacity={TINT[r] * (theme === 4 ? 1 : 0.8)} />
        {r >= 1 && [0.35, 0.55, 0.75].map((t) => { const c = center[Math.round(t * 19)]; return <circle key={t} cx={c[0]} cy={c[1]} r={1.8} fill={th.light} opacity={0.7} />; })}
        {r >= 4 && <path d={tail} fill="none" stroke={GOLD} strokeWidth={1.2} />}
        {ornaments}
        {r >= 2 && <Gem at={center[3]} r={2.5 + r * 0.5} color={th.glow} />}
        {r >= 3 && <Sparkles x={tip[0] - 30} y={tip[1] - 30} w={60} h={60} n={r === 4 ? 8 : 4} color={r === 4 ? GOLD : th.light} seed={13} />}
      </g>
    </g>
  );
}

// ───────────────────────────── RUNES ─────────────────────────────
const GLYPHS = [
  "M0 -8 C5 -3 6 2 0 8 C-6 2 -5 -3 0 -8 Z M0 -1 C2 2 2 4 0 6 C-2 4 -2 2 0 -1",
  "M-8 0 Q-4 -7 0 0 T8 0 M-6 5 Q-3 1 0 5 T6 5",
  "M0 -8 Q8 0 0 8 Q-8 0 0 -8 Z M0 -8 L0 8 M0 -2 L4 -5 M0 2 L-4 -1",
  "M2 -9 L-5 1 L0 1 L-2 9 L6 -2 L1 -2 Z",
  "M3 -8 A8 8 0 1 0 3 8 A6 6 0 1 1 3 -8 Z M7 -4 l1 2 l2 0 l-1.6 1.4 l0.6 2 l-2 -1.2 l-2 1.2 l0.6 -2 l-1.6 -1.4 l2 0 z",
];
export function Runes({ theme, rarity: r, a, p, uid }: PartProps) {
  const th = THEMES[theme];
  const [cx, cy] = a.flank;
  const R = a.flankR * 0.62;
  const n = r + 1;
  const glyphs = Array.from({ length: n }, (_, i) => {
    if (n === 1) return [cx, cy] as Pt;
    const ang = -150 + (i / (n - 1)) * 120;
    return add([cx, cy + R * 0.35], mul(dirOf(ang), R)) as Pt;
  });
  const color = r === 0 ? p.light : th.light;
  return (
    <g filter={glowFilter(uid, r)} className={r >= 3 ? "orm-rune-pulse" : undefined}>
      {r >= 3 && <circle cx={cx} cy={cy + 2} r={a.flankR * 0.95} fill="none" stroke={r >= 4 ? GOLD : th.light} strokeWidth={1.1} strokeDasharray="3 5" opacity={0.85} className="orm-spin" style={{ transformOrigin: `${cx}px ${cy + 2}px` }} />}
      {r >= 4 && <circle cx={cx} cy={cy + 2} r={a.flankR * 0.75} fill="none" stroke={th.light} strokeWidth={0.8} opacity={0.7} />}
      {r >= 2 && n > 1 && <path d={`M${glyphs.map(P).join(" L")}`} stroke={th.light} strokeWidth={0.8} opacity={0.5} fill="none" />}
      {glyphs.map((g, i) => (
        <path key={i} d={GLYPHS[theme]} transform={`translate(${g[0]} ${g[1]}) scale(${(r === 0 ? 1.15 : 1) + r * 0.08})`}
          fill={theme === 3 || theme === 4 || theme === 0 ? color : "none"} fillOpacity={r === 0 ? 0.5 : 0.85}
          stroke={r >= 4 ? GOLD : color} strokeWidth={1.3} opacity={r === 0 ? 0.6 : 0.95} />
      ))}
      {r >= 4 && <Sparkles x={cx - a.flankR} y={cy - a.flankR} w={a.flankR * 2} h={a.flankR * 2} n={6} color={GOLD} seed={17} />}
    </g>
  );
}
