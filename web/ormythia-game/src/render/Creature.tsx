// Renders one Ormythian: layered SVG (aura → far wing → tail → body → near wing → head, horns, eyes
// → aura particles) with idle animations, plus a 2.5D tilt/parallax stage that follows the pointer.
import { useId, useRef, useState, type PointerEvent } from "react";
import { THEMES } from "../game/catalog.ts";
import type { Ormythian } from "../game/roll.ts";
import { Aura } from "./auras.tsx";
import { bodyLayers } from "./bodies.tsx";
import { bodyPalette } from "./palette.ts";
import { Eyes, Horns, Runes, Tail, Wing } from "./parts.tsx";
import { hasIllustration, IllustratedCreature } from "./Illustrated.tsx";

function Defs({ uid, p }: { uid: string; p: ReturnType<typeof bodyPalette> }) {
  return (
    <defs>
      <linearGradient id={`${uid}-body`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor={p.light} />
        <stop offset="0.45" stopColor={p.main} />
        <stop offset="1" stopColor={p.dark} />
      </linearGradient>
      <linearGradient id={`${uid}-head`} x1="0" y1="0" x2="0.3" y2="1">
        <stop offset="0" stopColor={p.light} />
        <stop offset="0.55" stopColor={p.main} />
        <stop offset="1" stopColor={p.dark} />
      </linearGradient>
      <linearGradient id={`${uid}-leg`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor={p.main} />
        <stop offset="1" stopColor={p.deep} />
      </linearGradient>
      <pattern id={`${uid}-tex`} width="14" height="12" patternUnits="userSpaceOnUse" patternTransform="rotate(-18)">
        <path d="M2 3 q3 -2 6 0 M8 9 q3 -2 6 0" stroke={p.deep} strokeWidth="0.9" fill="none" opacity="0.5" />
      </pattern>
      <filter id={`${uid}-paint`} x="-5%" y="-5%" width="110%" height="110%">
        <feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed="3" result="n" />
        <feDisplacementMap in="SourceGraphic" in2="n" scale="2.2" />
      </filter>
      <filter id={`${uid}-glow-soft`} x="-40%" y="-40%" width="180%" height="180%">
        <feGaussianBlur stdDeviation="2.4" result="b" />
        <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
      </filter>
      <filter id={`${uid}-glow-strong`} x="-50%" y="-50%" width="200%" height="200%">
        <feGaussianBlur stdDeviation="4.5" result="b" />
        <feMerge><feMergeNode in="b" /><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
      </filter>
      {THEMES.map((t, i) => (
        <g key={t.id}>
          <linearGradient id={`${uid}-th-${i}`} x1="1" y1="1" x2="0" y2="0">
            <stop offset="0" stopColor={t.dark} />
            <stop offset="0.45" stopColor={t.main} />
            <stop offset="1" stopColor={t.light} />
          </linearGradient>
          <radialGradient id={`${uid}-gl-${i}`}>
            <stop offset="0" stopColor={t.glow} stopOpacity="0.75" />
            <stop offset="1" stopColor={t.glow} stopOpacity="0" />
          </radialGradient>
          <radialGradient id={`${uid}-iris-${i}`} cx="0.4" cy="0.35">
            <stop offset="0" stopColor={t.light} />
            <stop offset="0.55" stopColor={t.main} />
            <stop offset="1" stopColor={t.dark} />
          </radialGradient>
        </g>
      ))}
      {[
        ["sun", "#ffe9a8", "#ffb347"],
        ["halo", "#fff6d6", "#ffd86b"],
        ["fire", "#ffb347", "#ff4d1a"],
        ["tide", "#c4fbff", "#22b8cf"],
        ["storm", "#eef4ff", "#5b7cff"],
        ["void", "#d39bff", "#1b0b3a"],
      ].map(([id, a, b]) => (
        <radialGradient key={id} id={`${uid}-aura-${id}`}>
          <stop offset="0" stopColor={a} stopOpacity="0.55" />
          <stop offset="0.6" stopColor={b} stopOpacity="0.22" />
          <stop offset="1" stopColor={b} stopOpacity="0" />
        </radialGradient>
      ))}
      <radialGradient id={`${uid}-shadow`}>
        <stop offset="0" stopColor="#000" stopOpacity="0.45" />
        <stop offset="1" stopColor="#000" stopOpacity="0" />
      </radialGradient>
    </defs>
  );
}

export function CreatureSvg({ o, animate = true }: { o: Ormythian; animate?: boolean }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const p = bodyPalette(o.color);
  const f = { body: `url(#${uid}-body)`, head: `url(#${uid}-head)`, leg: `url(#${uid}-leg)`, tex: `url(#${uid}-tex)`, paint: `url(#${uid}-paint)` };
  const L = bodyLayers(o.body, p, f);
  const a = L.anchors;
  const t = Object.fromEntries(o.traits.map((x) => [x.slot, x])) as Record<string, (typeof o.traits)[number]>;
  const part = (slot: string) => ({ theme: t[slot].theme, rarity: t[slot].rarity, a, p, uid });
  return (
    <svg viewBox="-10 -50 420 430" className={`orm-creature ${animate ? "" : "orm-still"}`} role="img" aria-label={`${o.body} Ormythian`}>
      <Defs uid={uid} p={p} />
      <g className="orm-layer-back">{o.aura !== null && <Aura id={o.aura} a={a} uid={uid} />}</g>
      <ellipse cx={200} cy={320} rx={150} ry={20} fill={`url(#${uid}-shadow)`} />
      <g className="orm-layer-mid">
        <g transform={`translate(${a.shoulder[0] - 16} ${a.shoulder[1] - 8})`}>
          <g className="orm-flap orm-flap-far" style={{ transformOrigin: "0px 0px" }}><Wing {...part("wings")} far /></g>
        </g>
        <Tail {...part("tail")} />
        {L.far}
        <g className="orm-breathe" style={{ transformOrigin: "190px 300px" }}>
          {L.torso}
          <Runes {...part("runes")} />
        </g>
        {L.near}
        <g transform={`translate(${a.shoulder[0]} ${a.shoulder[1]})`}>
          <g className="orm-flap" style={{ transformOrigin: "0px 0px" }}><Wing {...part("wings")} /></g>
        </g>
        <g className="orm-bob" style={{ transformOrigin: `${a.neckPivot[0]}px ${a.neckPivot[1]}px` }}>
          <Horns {...part("horns")} far />
          {L.head}
          <Horns {...part("horns")} />
          <Eyes {...part("eyes")} />
        </g>
      </g>
      <g className="orm-layer-front">{o.aura !== null && <Aura id={o.aura} a={a} uid={uid} front />}</g>
    </svg>
  );
}

/** 2.5D stage: tilts toward the pointer and moves the back / creature / front layers at different depths. */
export function Creature({ o, interactive = true, animate = true, className = "" }: { o: Ormythian; interactive?: boolean; animate?: boolean; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [tilt, setTilt] = useState({ x: 0, y: 0 });
  const move = (e: PointerEvent) => {
    if (!interactive || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    setTilt({ x: ((e.clientX - r.left) / r.width) * 2 - 1, y: ((e.clientY - r.top) / r.height) * 2 - 1 });
  };
  return (
    <div
      ref={ref}
      className={`orm-stage ${className}`}
      onPointerMove={move}
      onPointerLeave={() => setTilt({ x: 0, y: 0 })}
      style={{ ["--tx" as string]: tilt.x.toFixed(3), ["--ty" as string]: tilt.y.toFixed(3) }}
    >
      <div className={`orm-tilt ${animate ? "" : "orm-still"}`}>
        {hasIllustration(o) ? <IllustratedCreature o={o} /> : <CreatureSvg o={o} animate={animate} />}
      </div>
    </div>
  );
}
