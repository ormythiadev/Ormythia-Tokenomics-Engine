// /?rig — fit the illustrated parts onto each body. Drag to move where a trait attaches on this body,
// switch to "pivot" and click a part to choose which point of the part sits on that spot, then tune
// size and angle. "Check all 25" shows every design of the slot on this body to confirm they all fit.
// Save writes src/art/rig.json through the dev server (npm run dev).
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { BODIES, RARITIES, SLOTS, THEMES, type BodyId, type RarityIndex, type SlotId, type ThemeIndex } from "../game/catalog.ts";
import { composeOrmythian, previewOrmythian, type Ormythian } from "../game/roll.ts";
import { allAssets, assetId } from "../art/assets.ts";
import { bodyBox, bodyRig, DEFAULT_BODY_RIG, manifest, partBox, rigFile, STAGE, type BodyRig, type RigFile } from "../art/rig.ts";
import { IllustratedCreature } from "../render/Illustrated.tsx";

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

export function RigEditor() {
  const [rig, setRig] = useState<RigFile>(() => clone(rigFile));
  const [dirty, setDirty] = useState(false);
  const [msg, setMsg] = useState("");
  const [base, setBase] = useState<Ormythian | null>(null);
  const [body, setBody] = useState<BodyId>("griffin");
  const [slot, setSlot] = useState<SlotId>("wings");
  const [theme, setTheme] = useState<ThemeIndex>(0);
  const [rarity, setRarity] = useState<RarityIndex>(4);
  const [mode, setMode] = useState<"anchor" | "pivot">("anchor");
  const [gallery, setGallery] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  useEffect(() => { previewOrmythian("rig").then(setBase); }, []);
  if (!base) return null;

  const have = allAssets().filter((a) => manifest[a.id]).length;
  const o = composeOrmythian(base, { body, aura: null, traits: SLOTS.map(() => ({ theme, rarity })) });
  const br: BodyRig = bodyRig(rig, body);
  const a = br.anchors[slot];
  const partId = assetId.part(slot, theme, rarity);
  const bodyId = assetId.body(body);

  const update = (f: (r: RigFile, b: BodyRig) => void) => {
    const next = clone(rig);
    const b = clone(bodyRig(next, body));
    f(next, b);
    next.bodies[body] = b;
    setRig(next);
    setDirty(true);
  };
  const toUnits = (e: PointerEvent) => {
    const r = stageRef.current!.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * STAGE, ((e.clientY - r.top) / r.height) * STAGE] as const;
  };
  const onPointer = (e: PointerEvent, kind: "down" | "move" | "up") => {
    if (kind === "up") { dragging.current = false; return; }
    if (kind === "down") { dragging.current = true; (e.target as Element).setPointerCapture?.(e.pointerId); }
    if (!dragging.current) return;
    const [ux, uy] = toUnits(e);
    const bb = bodyBox(manifest, bodyId);
    if (mode === "anchor") {
      update((_, b) => { b.anchors[slot] = { ...b.anchors[slot], x: +((ux - bb.left) / bb.w).toFixed(4), y: +((uy - bb.top) / bb.h).toFixed(4) }; });
    } else if (kind === "down" && manifest[partId]) {
      const box = slot === "runes" ? partBox(manifest, rig, partId, slot, { left: bb.left, top: bb.top, w: bb.w, h: bb.h }, a) : partBox(manifest, rig, partId, slot, bb, a);
      const px = (ux - box.left) / box.w, py = (uy - box.top) / box.h;
      if (px < -0.2 || px > 1.2 || py < -0.2 || py > 1.2) { setMsg("Click on the highlighted part to set its pivot."); return; }
      update((r) => { r.parts[partId] = { pivot: [+px.toFixed(3), +py.toFixed(3)] }; });
      setMsg(`Pivot of ${partId} set — that point now sits on the anchor.`);
    }
  };
  const save = async () => {
    const r = await fetch("/__rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rig, null, 1) });
    setMsg(r.ok ? "Saved to src/art/rig.json" : `Save failed (${r.status}) — run the dev server (npm run dev)`);
    if (r.ok) setDirty(false);
  };
  const bb = bodyBox(manifest, bodyId);
  const anchorPt = [bb.left + a.x * bb.w, bb.top + a.y * bb.h];

  return (
    <div className="rig">
      <aside className="rig-side">
        <h2>Rig editor</h2>
        <p className="small muted">Art ready: {have}/{allAssets().length}. {!manifest[bodyId] && <b>No art for this body yet.</b>} {!manifest[partId] && <b> No art for {partId} yet.</b>}</p>
        <label>Body<select value={body} onChange={(e) => setBody(e.target.value as BodyId)}>{BODIES.map((b) => <option key={b.id} value={b.id}>{b.name}{manifest[assetId.body(b.id)] ? "" : " (no art)"}</option>)}</select></label>
        <label>Slot<select value={slot} onChange={(e) => setSlot(e.target.value as SlotId)}>{SLOTS.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <label>Design<select value={theme} onChange={(e) => setTheme(Number(e.target.value) as ThemeIndex)}>{THEMES.map((t, i) => <option key={t.id} value={i}>{t.name}</option>)}</select>
          <select value={rarity} onChange={(e) => setRarity(Number(e.target.value) as RarityIndex)}>{RARITIES.map((r, i) => <option key={r.id} value={i}>{r.name}</option>)}</select></label>
        <div className="rig-modes">
          <button className={mode === "anchor" ? "" : "ghost"} onClick={() => setMode("anchor")}>Move attach point</button>
          <button className={mode === "pivot" ? "" : "ghost"} onClick={() => setMode("pivot")}>Set part pivot</button>
        </div>
        <p className="small muted">{mode === "anchor" ? `Drag on the creature: where ${slot} attach on the ${body} (applies to all 25 ${slot} designs).` : `Click the point of THIS ${slot} design that should sit on the attach point (e.g. the wing root).`}</p>
        <label>Size<input type="range" min={0.02} max={1.6} step={0.005} value={a.s} onChange={(e) => update((_, b) => { b.anchors[slot].s = +e.target.value; })} /><span>{a.s.toFixed(3)}</span></label>
        <label>Angle<input type="range" min={-90} max={90} step={0.5} value={a.r} onChange={(e) => update((_, b) => { b.anchors[slot].r = +e.target.value; })} /><span>{a.r}°</span></label>
        {(slot === "wings" || slot === "horns") && (() => {
          const k = slot === "wings" ? "farWing" : "farHorn";
          const f = br[k];
          return (
            <fieldset>
              <legend>Far {slot === "wings" ? "wing" : "horn"} (behind the body)</legend>
              <label>Left/right<input type="range" min={-0.3} max={0.3} step={0.002} value={f.dx} onChange={(e) => update((_, b) => { b[k].dx = +e.target.value; })} /></label>
              <label>Up/down<input type="range" min={-0.3} max={0.3} step={0.002} value={f.dy} onChange={(e) => update((_, b) => { b[k].dy = +e.target.value; })} /></label>
              <label>Size<input type="range" min={0.5} max={1.2} step={0.01} value={f.s} onChange={(e) => update((_, b) => { b[k].s = +e.target.value; })} /></label>
            </fieldset>
          );
        })()}
        <div className="rig-modes">
          <button onClick={save} disabled={!dirty}>{dirty ? "Save rig" : "Saved"}</button>
          <button className="ghost" onClick={() => setGallery(!gallery)}>{gallery ? "Back" : `Check all 25 ${slot}`}</button>
          <button className="ghost" onClick={() => update((_, b) => { b.anchors[slot] = { ...DEFAULT_BODY_RIG.anchors[slot] }; })}>Reset slot</button>
        </div>
        {msg && <p className="small">{msg}</p>}
      </aside>
      <section className="rig-main">
        {gallery ? (
          <div className="rig-gallery">
            {THEMES.map((_, ti) => RARITIES.map((_, ri) => (
              <div key={`${ti}${ri}`} onClick={() => { setTheme(ti as ThemeIndex); setRarity(ri as RarityIndex); setGallery(false); }}>
                <IllustratedCreature o={composeOrmythian(base, { body, aura: null, traits: SLOTS.map((s) => (s.id === slot ? { theme: ti as ThemeIndex, rarity: ri as RarityIndex } : { theme, rarity })) })} rig={rig} />
                <span className="small">{assetId.part(slot, ti as ThemeIndex, ri as RarityIndex)}{manifest[assetId.part(slot, ti as ThemeIndex, ri as RarityIndex)] ? "" : " (missing)"}</span>
              </div>
            )))}
          </div>
        ) : (
          <div ref={stageRef} className="rig-stage" onPointerDown={(e) => onPointer(e, "down")} onPointerMove={(e) => onPointer(e, "move")} onPointerUp={(e) => onPointer(e, "up")}>
            <IllustratedCreature o={o} rig={rig} highlight={slot}>
              <div className="rig-cross" style={{ left: `${(anchorPt[0] / STAGE) * 100}%`, top: `${(anchorPt[1] / STAGE) * 100}%` }} />
            </IllustratedCreature>
          </div>
        )}
      </section>
    </div>
  );
}
