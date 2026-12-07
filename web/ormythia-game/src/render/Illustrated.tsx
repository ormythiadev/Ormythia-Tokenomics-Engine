// Renders an Ormythian from the illustrated layers in public/art/c/ (see tools/process.ts):
// aura → far wing → tail → body (+ random color tint) → runes (masked to the body) → near wing →
// far horn → eye → near horn, each part placed by src/art/rig.json, with idle animation, rarity glow
// and the same 2.5D tilt as the stage.
import type { CSSProperties, ReactNode } from "react";
import { THEMES, type SlotId } from "../game/catalog.ts";
import type { Ormythian } from "../game/roll.ts";
import { assetId } from "../art/assets.ts";
import { bodyBox, bodyRig, BODY_CX, GROUND_Y, manifest as defaultManifest, partBox, pct, rigFile as defaultRig, STAGE, type Manifest, type RigFile } from "../art/rig.ts";

const src = (m: Manifest, id: string, suffix = "") => `/art/c/${id}${suffix}.webp?v=${m[id]?.v ?? 0}`;
const NEEDED: SlotId[] = ["wings", "horns", "eyes", "tail", "runes"];

/** True when the body and every trait of this Ormythian have illustrated art. */
export function hasIllustration(o: Ormythian, m: Manifest = defaultManifest) {
  return !!m[assetId.body(o.body)] && o.traits.every((t) => m[assetId.part(t.slot, t.theme, t.rarity)]) && (o.aura === null || !!m[assetId.aura(o.aura)]);
}

const GLOW = ["none", "none", "drop-shadow(0 0 6px var(--g))", "drop-shadow(0 0 10px var(--g)) drop-shadow(0 0 3px var(--g))", "drop-shadow(0 0 14px var(--g)) drop-shadow(0 0 4px #ffd86b)"];

function Sparkles({ box, n, color }: { box: { left: number; top: number; w: number; h: number }; n: number; color: string }) {
  return (
    <>
      {Array.from({ length: n }, (_, i) => {
        const fx = (i * 0.618 + 0.13) % 1, fy = (i * 0.414 + 0.29) % 1;
        return <span key={i} className="ill-spark" style={{ left: pct(box.left + fx * box.w), top: pct(box.top + fy * box.h), background: color, animationDelay: `${(i * 0.41) % 2.4}s` }} />;
      })}
    </>
  );
}

export function IllustratedCreature({ o, m = defaultManifest, rig = defaultRig, highlight, children }: { o: Ormythian; m?: Manifest; rig?: RigFile; highlight?: SlotId; children?: ReactNode }) {
  const bodyId = assetId.body(o.body);
  const body = bodyBox(m, bodyId);
  const br = bodyRig(rig, o.body);
  const trait = Object.fromEntries(o.traits.map((t) => [t.slot, t])) as Record<SlotId, (typeof o.traits)[number]>;
  const color = `hsl(${o.color.hue} ${o.color.sat}% ${Math.min(62, o.color.light + 6)}%)`;

  const part = (slot: SlotId, cls: string, extra?: { dx: number; dy: number; s: number }, key: string = slot, z?: number) => {
    const t = trait[slot];
    const id = assetId.part(slot, t.theme, t.rarity);
    if (!m[id]) return null;
    const b = partBox(m, rig, id, slot, body, br.anchors[slot], extra);
    const style: CSSProperties = {
      left: pct(b.left), top: pct(b.top), width: pct(b.w), height: pct(b.h),
      transformOrigin: b.origin, rotate: `${br.anchors[slot].r}deg`,
      filter: GLOW[t.rarity], ["--g" as string]: THEMES[t.theme].glow, zIndex: z,
    };
    return (
      <div key={key} className={`ill-part ${cls} ${highlight === slot ? "ill-hl" : ""}`} style={{ ...style, isolation: m[id].tint ? "isolate" : undefined }}>
        <img src={src(m, id)} alt="" draggable={false} style={extra && extra.s < 1 ? { filter: "brightness(0.72) saturate(0.9)" } : undefined} />
        {m[id].tint && <div className="ill-tint" style={{ background: color, WebkitMaskImage: `url(${src(m, id, "-tint")})`, maskImage: `url(${src(m, id, "-tint")})` }} />}
      </div>
    );
  };

  const runes = (() => {
    const t = trait.runes;
    const id = assetId.part("runes", t.theme, t.rarity);
    if (!m[id] || !m[bodyId]) return null;
    const b = partBox(m, rig, id, "runes", { left: 0, top: 0, w: body.w, h: body.h }, br.anchors.runes);
    // a wrapper exactly over the body, masked by the body's silhouette, so markings stay on the creature
    return (
      <div className="ill-part ill-runes" style={{ left: pct(body.left), top: pct(body.top), width: pct(body.w), height: pct(body.h), WebkitMaskImage: `url(${src(m, bodyId)})`, maskImage: `url(${src(m, bodyId)})` }}>
        <img src={src(m, id)} alt="" draggable={false} className={t.rarity >= 3 ? "ill-pulse" : undefined}
          style={{ position: "absolute", left: `${(b.left / body.w) * 100}%`, top: `${(b.top / body.h) * 100}%`, width: `${(b.w / body.w) * 100}%`, transformOrigin: b.origin, rotate: `${br.anchors.runes.r}deg`, filter: GLOW[t.rarity], ["--g" as string]: THEMES[t.theme].glow } as CSSProperties} />
      </div>
    );
  })();

  const auraEl = o.aura !== null && m[assetId.aura(o.aura)] ? (
    <img className="ill-aura" src={src(m, assetId.aura(o.aura))} alt="" draggable={false}
      style={{ left: pct(BODY_CX - body.h * 0.8), top: pct(body.top + body.h / 2 - body.h * 0.8), width: pct(body.h * 1.6), height: pct(body.h * 1.6) }} />
  ) : null;

  const top = o.traits.reduce((a, t) => (t.rarity > a.rarity ? t : a), o.traits[0]);
  return (
    <div className="ill-stage" style={{ aspectRatio: "1 / 1" }}>
      <div className="ill-back">{auraEl}</div>
      <div className="ill-shadow" style={{ left: pct(BODY_CX - body.w * 0.5), top: pct(GROUND_Y - 22), width: pct(body.w), height: pct(44) }} />
      <div className="ill-mid">
        {/* every attached part grows from BEHIND the body, so the body's painted outline hides each seam */}
        {part("wings", "ill-flap ill-far", br.farWing, "wing-far")}
        {part("tail", "ill-sway")}
        {part("wings", "ill-flap", undefined, "wing-near")}
        <div className="ill-breathe" style={{ transformOrigin: `${(BODY_CX / STAGE) * 100}% ${(GROUND_Y / STAGE) * 100}%` }}>
          {part("horns", "ill-far", br.farHorn, "horn-far")}
          {part("horns", "", undefined, "horn-near")}
          <div className="ill-part" style={{ left: pct(body.left), top: pct(body.top), width: pct(body.w), height: pct(body.h), isolation: "isolate" }}>
            <img src={src(m, bodyId)} alt="" draggable={false} />
            {m[bodyId]?.tint && (
              <div className="ill-tint" style={{ background: color, WebkitMaskImage: `url(${src(m, bodyId, "-tint")})`, maskImage: `url(${src(m, bodyId, "-tint")})` }} />
            )}
          </div>
          {runes}
          {part("eyes", `ill-iris ${o.traits.find((t) => t.slot === "eyes")!.rarity >= 2 ? "ill-pulse-soft" : ""}`)}
          {br.eye2 && (() => {
            const t = trait.eyes, id = assetId.part("eyes", t.theme, t.rarity);
            if (!m[id]) return null;
            const b = partBox(m, rig, id, "eyes", body, { ...br.eye2, r: br.anchors.eyes.r });
            return <div className="ill-part ill-iris" style={{ left: pct(b.left), top: pct(b.top), width: pct(b.w), height: pct(b.h), filter: GLOW[t.rarity], ["--g" as string]: THEMES[t.theme].glow } as CSSProperties}><img src={src(m, id)} alt="" draggable={false} /></div>;
          })()}
        </div>
      </div>
      <div className="ill-front">
        {top.rarity >= 3 && <Sparkles box={{ left: body.left - 60, top: body.top - 160, w: body.w + 120, h: body.h + 120 }} n={top.rarity === 4 ? 14 : 7} color={top.rarity === 4 ? "#ffd86b" : THEMES[top.theme].light} />}
      </div>
      {children}
    </div>
  );
}
