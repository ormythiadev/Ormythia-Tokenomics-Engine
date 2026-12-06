// The ten animated auras (0.1% sixth trait). Each has a back layer (behind the creature) and an
// optional front layer (particles in front), centered on the creature.
import type { ReactNode } from "react";
import type { Anchors } from "./bodies.tsx";

const C: [number, number] = [200, 215];

/** Items moving around an ellipse around the creature (SVG motion path). The back copy is drawn behind
 * the creature; the front copy is clipped to the lower half so items pass in front of it. */
function Orbit({ uid, front, n, rx, ry, dur, item }: { uid: string; front: boolean; n: number; rx: number; ry: number; dur: number; item: (i: number) => ReactNode }) {
  const [cx, cy] = C;
  const path = `M${cx + rx} ${cy} A${rx} ${ry} 0 1 1 ${cx - rx} ${cy} A${rx} ${ry} 0 1 1 ${cx + rx} ${cy}`;
  const clip = `${uid}-orbit-front`;
  return (
    <g clipPath={front ? `url(#${clip})` : undefined}>
      {front && <defs><clipPath id={clip}><rect x={0} y={cy} width={400} height={400} /></clipPath></defs>}
      {Array.from({ length: n }, (_, i) => (
        <g key={i}>
          <animateMotion dur={`${dur}s`} repeatCount="indefinite" begin={`-${((i * dur) / n).toFixed(2)}s`} path={path} />
          {item(i)}
        </g>
      ))}
    </g>
  );
}

function ring(n: number, f: (i: number, ang: number) => ReactNode) {
  return Array.from({ length: n }, (_, i) => f(i, (i / n) * Math.PI * 2));
}

export function Aura({ id, a, uid, front = false }: { id: number; a: Anchors; uid: string; front?: boolean }) {
  const [cx, cy] = C;
  switch (id) {
    case 0: // Golden Sunburst
      return front ? null : (
        <g opacity={0.85}>
          <circle cx={cx} cy={cy - 20} r={150} fill={`url(#${uid}-aura-sun)`} />
          <g className="orm-spin-slow" style={{ transformOrigin: `${cx}px ${cy - 20}px` }}>
            {ring(18, (i, ang) => (
              <path key={i} d={`M${cx} ${cy - 20} L${cx + Math.cos(ang - 0.06) * 190} ${cy - 20 + Math.sin(ang - 0.06) * 190} L${cx + Math.cos(ang + 0.06) * 190} ${cy - 20 + Math.sin(ang + 0.06) * 190} Z`} fill="#ffd86b" opacity={i % 2 ? 0.18 : 0.32} />
            ))}
          </g>
        </g>
      );
    case 1: // Celestial Halo
      return front ? (
        <g className="orm-bob" style={{ transformOrigin: `${a.headTop[0]}px ${a.headTop[1] - 34}px` }}>
          <ellipse cx={a.headTop[0] - 4} cy={a.headTop[1] - 34} rx={30} ry={8} fill="none" stroke="#fff3c4" strokeWidth={4} filter={`url(#${uid}-glow-strong)`} />
          <ellipse cx={a.headTop[0] - 4} cy={a.headTop[1] - 34} rx={30} ry={8} fill="none" stroke="#ffd86b" strokeWidth={2} />
        </g>
      ) : (
        <circle cx={cx} cy={cy - 30} r={160} fill={`url(#${uid}-aura-halo)`} className="orm-pulse" style={{ transformOrigin: `${cx}px ${cy - 30}px` }} />
      );
    case 2: // Crystal Spire (the glade's blue crystals) — orbiting; the front half passes in front of the creature
      return (
        <Orbit uid={uid} front={front} n={7} rx={175} ry={60} dur={14} item={(i) => {
          const s = 10 + (i % 3) * 5;
          return (
            <g filter={`url(#${uid}-glow-soft)`}>
              <path d={`M0 ${-s * 2.2} L${s * 0.6} ${-s * 0.4} L${s * 0.35} ${s * 0.6} L${-s * 0.35} ${s * 0.6} L${-s * 0.6} ${-s * 0.4} Z`} fill="#4f8dff" stroke="#c8e0ff" strokeWidth={1} />
              <path d={`M0 ${-s * 2.2} L${s * 0.15} ${s * 0.6}`} stroke="#e8f3ff" strokeWidth={0.8} opacity={0.8} />
            </g>
          );
        }} />
      );
    case 3: // Phoenix Flare
      return front ? (
        <g>{ring(14, (i, ang) => {
          const x = cx + Math.cos(ang) * 150, y = 322 + Math.sin(ang) * 22;
          if (Math.sin(ang) < 0) return null;
          return <path key={i} className="orm-rise" style={{ animationDelay: `${(i * 0.21) % 1.6}s`, transformOrigin: `${x}px ${y}px` }} d={`M${x - 7} ${y} Q${x - 4} ${y - 26} ${x} ${y - 38} Q${x + 4} ${y - 26} ${x + 7} ${y} Z`} fill={i % 2 ? "#ffd36b" : "#ff7a2f"} opacity={0.9} />;
        })}</g>
      ) : (
        <g>
          <ellipse cx={cx} cy={310} rx={170} ry={60} fill={`url(#${uid}-aura-fire)`} className="orm-pulse" style={{ transformOrigin: `${cx}px 310px` }} />
          {ring(14, (i, ang) => {
            const x = cx + Math.cos(ang) * 150, y = 322 + Math.sin(ang) * 22;
            if (Math.sin(ang) >= 0) return null;
            return <path key={i} className="orm-rise" style={{ animationDelay: `${(i * 0.21) % 1.6}s`, transformOrigin: `${x}px ${y}px` }} d={`M${x - 6} ${y} Q${x - 3} ${y - 22} ${x} ${y - 34} Q${x + 3} ${y - 22} ${x + 6} ${y} Z`} fill="#ff9a3c" opacity={0.75} />;
          })}
        </g>
      );
    case 4: // Tidal Bloom
      return front ? null : (
        <g>
          {[0, 1, 2].map((i) => (
            <ellipse key={i} className="orm-ripple" style={{ animationDelay: `${i * 1}s`, transformOrigin: `${cx}px 322px` }} cx={cx} cy={322} rx={150} ry={30} fill="none" stroke="#7ef0ff" strokeWidth={3} />
          ))}
          <circle cx={cx} cy={cy} r={150} fill={`url(#${uid}-aura-tide)`} />
        </g>
      );
    case 5: // Verdant Spiral — orbiting leaves
      return (
        <Orbit uid={uid} front={front} n={12} rx={165} ry={70} dur={9} item={(i) => (
          <ellipse cx={0} cy={0} rx={9} ry={4} transform={`rotate(${i * 30 + 40})`} fill={i % 3 ? "#7bd65a" : "#d6f59a"} stroke="#1e4d23" strokeWidth={0.8} />
        )} />
      );
    case 6: // Storm Crown
      return front ? (
        <g className="orm-crackle">
          {ring(6, (i, ang) => {
            const x = cx + Math.cos(ang) * 160, y = cy - 10 + Math.sin(ang) * 120;
            return <path key={i} d={`M${x} ${y} l8 -14 l-6 2 l8 -16`} stroke="#eef4ff" strokeWidth={2} fill="none" filter={`url(#${uid}-glow-soft)`} style={{ animationDelay: `${i * 0.17}s` }} />;
          })}
        </g>
      ) : (
        <circle cx={cx} cy={cy - 10} r={165} fill={`url(#${uid}-aura-storm)`} className="orm-crackle" />
      );
    case 7: // Void Rift
      return front ? null : (
        <g>
          <circle cx={cx} cy={cy - 10} r={170} fill={`url(#${uid}-aura-void)`} />
          <g className="orm-spin" style={{ transformOrigin: `${cx}px ${cy - 10}px` }}>
            {ring(5, (i, ang) => (
              <path key={i} d={`M${cx} ${cy - 10} q${Math.cos(ang) * 90} ${Math.sin(ang) * 90} ${Math.cos(ang + 1.2) * 165} ${Math.sin(ang + 1.2) * 165}`} stroke="#d39bff" strokeWidth={3} fill="none" opacity={0.45} />
            ))}
          </g>
        </g>
      );
    case 8: // Aurora Veil
      return front ? null : (
        <g opacity={0.7} filter={`url(#${uid}-glow-soft)`}>
          {["#5dffb0", "#58d6ff", "#c18bff"].map((col, i) => (
            <path key={col} className="orm-wave" style={{ animationDelay: `${i * 0.8}s` }} d={`M20 ${80 + i * 26} C100 ${40 + i * 30} 160 ${130 + i * 20} 220 ${80 + i * 26} S340 ${40 + i * 24} 390 ${90 + i * 22}`} stroke={col} strokeWidth={14 - i * 3} fill="none" strokeLinecap="round" />
          ))}
        </g>
      );
    case 9: // Spirit Wisps
      return (
        <g>
          {ring(9, (i, ang) => {
            if ((i % 2 === 0) !== front) return null;
            const x = cx + Math.cos(ang) * 160, y = cy + 40 + Math.sin(ang) * 50;
            return (
              <g key={i} className="orm-float" style={{ animationDelay: `${(i * 0.43) % 3}s`, transformOrigin: `${x}px ${y}px` }}>
                <circle cx={x} cy={y} r={9} fill="#bfefff" opacity={0.35} />
                <circle cx={x} cy={y} r={4} fill="#ffffff" />
              </g>
            );
          })}
        </g>
      );
    default:
      return null;
  }
}
