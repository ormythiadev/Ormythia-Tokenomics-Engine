// /?promo — three animated promotional character cards (1080 × 1350, 4:5), each a full Legendary set.
// The creature is drawn on a canvas from the same illustrated layers and rig as the game, so each card can be
// recorded to a looping video clip ("Record clip" → .mp4 or .webm download, open in a normal browser).
import { useEffect, useRef, useState } from "react";
import { BODIES, RARITIES, SLOTS, STATS, THEMES, type BodyId, type RarityIndex, type SlotId, type ThemeIndex } from "../game/catalog.ts";
import { statsFor } from "../game/roll.ts";
import randomRoll from "../art/promo-random.json";
import { assetId } from "../art/assets.ts";
import { bodyBox, bodyRig, manifest, partBox, rigFile, type BodyRig } from "../art/rig.ts";

type Motion = "rear" | "float" | "dodge";
interface CardDef { key: string; name: string; body: BodyId; theme: ThemeIndex; hue: number; sat: number; light: number; motion: Motion; tagline: string; traits?: Partial<Record<SlotId, { theme: ThemeIndex; rarity: RarityIndex }>>; roll?: typeof randomRoll }

export const CARDS: CardDef[] = [
  { key: "griffin", name: "Solareth", body: "griffin", theme: 0, hue: 38, sat: 55, light: 62, motion: "rear", tagline: "Rises on wings of living flame" },
  { key: "dragon", name: "Maelys", body: "dragon", theme: 1, hue: 192, sat: 48, light: 60, motion: "float", tagline: "Drifts where the deep tides dream" },
  { key: "kitsune", name: "Raikyo", body: "kitsune", theme: 3, hue: 262, sat: 38, light: 66, motion: "dodge", tagline: "Too quick for the thunder to catch" },
  {
    key: "random", name: randomRoll.name, body: randomRoll.body as BodyId, theme: randomRoll.traits[0].theme as ThemeIndex,
    hue: randomRoll.color.hue, sat: randomRoll.color.sat, light: randomRoll.color.light, motion: "float", tagline: "A wild hatch, straight from the roll",
    traits: Object.fromEntries(randomRoll.traits.map((t) => [t.slot, { theme: t.theme as ThemeIndex, rarity: t.rarity as RarityIndex }])), roll: randomRoll,
  },
];

const W = 1080, H = 1350, LOOP = 3.2; // seconds per loop
const STAGE_PX = 1000 / 1000; // stage units → px inside the creature area (1000 px)
const CREATURE = { x: 40, y: 200, size: 1000 };

const imgCache = new Map<string, Promise<HTMLImageElement>>();
function load(id: string): Promise<HTMLImageElement> {
  if (!imgCache.has(id))
    imgCache.set(id, new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = `/art/c/${id}.webp?v=${manifest[id.replace(/-tint$/, "")]?.v ?? 0}`;
    }));
  return imgCache.get(id)!;
}

const ease = (t: number) => 0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, Math.min(1, t)));

/** Per-frame pose: whole-creature offset/rotation (about a pivot, stage units) + wing/tail angles. */
function pose(m: Motion, t: number, body: { left: number; top: number; w: number; h: number }) {
  const ph = (t / LOOP) % 1;
  if (m === "rear") {
    // rise onto the hind legs, two big synchronized wingbeats at the top, settle back down
    const up = ph < 0.35 ? ease(ph / 0.35) : ph < 0.7 ? 1 : 1 - ease((ph - 0.7) / 0.3);
    const beat = Math.sin(ph * Math.PI * 2 * 3);
    return { dx: 0, dy: -10 * up, rot: -17 * up, pivot: [body.left + body.w * 0.18, body.top + body.h * 0.97] as [number, number], wing: -14 + beat * (12 + 18 * up), tail: 6 * Math.sin(ph * Math.PI * 4), shadow: 1, trail: [] as { dx: number; dy: number; rot: number }[] };
  }
  if (m === "float") {
    const bob = Math.sin(ph * Math.PI * 2);
    return { dx: 0, dy: -60 + bob * 24, rot: bob * 2.5, pivot: [body.left + body.w / 2, body.top + body.h / 2] as [number, number], wing: Math.sin(ph * Math.PI * 2 - 0.6) * 16 - 4, tail: Math.sin(ph * Math.PI * 2 + 1) * 9, shadow: 0.72 - bob * 0.08, trail: [] };
  }
  // dodge: dash left-up, right-down, left, back to center with holds between; afterimages while moving
  const keys: [number, number, number][] = [[0, 0, 0], [0.12, -150, -40], [0.3, -150, -40], [0.42, 150, 25], [0.6, 150, 25], [0.7, -70, -15], [0.82, -70, -15], [0.94, 0, 0], [1, 0, 0]];
  const at = (p: number) => {
    let i = 0;
    while (i < keys.length - 2 && keys[i + 1][0] <= p) i++;
    const [p0, x0, y0] = keys[i], [p1, x1, y1] = keys[i + 1];
    const k = ease((p - p0) / (p1 - p0 || 1));
    return { dx: x0 + (x1 - x0) * k, dy: y0 + (y1 - y0) * k, v: x1 - x0 };
  };
  const cur = at(ph);
  const moving = Math.abs(at(Math.min(1, ph + 0.01)).dx - cur.dx) > 0.5;
  const lean = Math.max(-12, Math.min(12, (at(Math.min(1, ph + 0.01)).dx - cur.dx) * 1.2));
  const trail = moving ? [0.03, 0.06, 0.09].map((d) => { const a = at(Math.max(0, ph - d)); return { dx: a.dx, dy: a.dy, rot: lean }; }) : [];
  return { dx: cur.dx, dy: cur.dy + (moving ? -12 : 0), rot: lean, pivot: [body.left + body.w / 2, body.top + body.h] as [number, number], wing: moving ? -18 : Math.sin(ph * Math.PI * 6) * 5, tail: moving ? -12 : Math.sin(ph * Math.PI * 4) * 8, shadow: 1, trail };
}

interface Layers { body: HTMLImageElement; tint: HTMLImageElement | null; parts: Partial<Record<SlotId, HTMLImageElement>>; masks?: Partial<Record<SlotId, HTMLImageElement | null>> }

function drawCreature(ctx: CanvasRenderingContext2D, def: CardDef, L: Layers, t: number, ghost = 0) {
  const theme = THEMES[def.theme];
  const bId = assetId.body(def.body);
  const body = bodyBox(manifest, bId);
  const br: BodyRig = bodyRig(rigFile, def.body);
  const P = pose(def.motion, t, body);
  const S = (v: number) => v * STAGE_PX;
  const tr = (slot: SlotId) => def.traits?.[slot] ?? { theme: def.theme, rarity: 4 as RarityIndex };
  const partId = (slot: SlotId) => assetId.part(slot, tr(slot).theme, tr(slot).rarity);
  const color = `hsl(${def.hue} ${def.sat}% ${def.light}%)`;

  const tinted = (img: HTMLImageElement, mask: HTMLImageElement | null | undefined, w: number, h: number) => {
    const off = document.createElement("canvas");
    off.width = Math.max(1, Math.round(w)); off.height = Math.max(1, Math.round(h));
    const o = off.getContext("2d")!;
    o.drawImage(img, 0, 0, off.width, off.height);
    if (mask) {
      const m = document.createElement("canvas");
      m.width = off.width; m.height = off.height;
      const mc = m.getContext("2d")!;
      mc.drawImage(mask, 0, 0, m.width, m.height);
      mc.globalCompositeOperation = "source-in";
      mc.fillStyle = color;
      mc.fillRect(0, 0, m.width, m.height);
      o.globalCompositeOperation = "color";
      o.drawImage(m, 0, 0);
    }
    return off;
  };
  const drawPart = (slot: SlotId, angle: number, extra?: { dx: number; dy: number; s: number }, dim = false, at = br.anchors[slot]) => {
    const img = L.parts[slot];
    if (!img) return;
    const b = partBox(manifest, rigFile, partId(slot), slot, body, at, extra);
    const pv = [(b.anchor[0] - b.left) / b.w, (b.anchor[1] - b.top) / b.h];
    ctx.save();
    ctx.translate(S(b.anchor[0]), S(b.anchor[1]));
    ctx.rotate(((br.anchors[slot].r + angle) * Math.PI) / 180);
    const rr = tr(slot).rarity;
    if (!ghost && rr >= 2) { ctx.shadowColor = THEMES[tr(slot).theme].glow; ctx.shadowBlur = (slot === "eyes" ? 6 : 12) * (rr - 1); }
    if (dim) ctx.filter = "brightness(0.7) saturate(0.9)";
    const mask = L.masks?.[slot];
    let src: CanvasImageSource = mask ? tinted(img, mask, S(b.w), S(b.h)) : img;
    if (slot === "eyes") {
      // iris only: a soft elliptical window onto the eye art, over the body's own painted eye
      const e = document.createElement("canvas");
      e.width = Math.max(1, Math.round(S(b.w))); e.height = Math.max(1, Math.round(S(b.h)));
      const ec = e.getContext("2d")!;
      ec.drawImage(img, 0, 0, e.width, e.height);
      ec.globalCompositeOperation = "destination-in";
      ec.translate(e.width / 2, e.height / 2);
      ec.scale(0.21 * e.width, 0.3 * e.height);
      const g = ec.createRadialGradient(0, 0, 0, 0, 0, 1);
      g.addColorStop(0.62, "rgba(0,0,0,0.94)");
      g.addColorStop(1, "rgba(0,0,0,0)");
      ec.fillStyle = g;
      ec.fillRect(-1, -1, 2, 2);
      src = e;
    }
    ctx.drawImage(src, -pv[0] * S(b.w), -pv[1] * S(b.h), S(b.w), S(b.h));
    ctx.restore();
  };

  ctx.save();
  ctx.translate(CREATURE.x, CREATURE.y);
  // shadow on the ground
  if (!ghost) {
    ctx.save();
    ctx.globalAlpha = 0.45 * P.shadow;
    const g = ctx.createRadialGradient(S(520 + P.dx), S(900), 10, S(520 + P.dx), S(900), S(body.w * 0.55 * P.shadow));
    g.addColorStop(0, "rgba(0,0,0,0.8)");
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(S(520 + P.dx), S(900), S(body.w * 0.55 * P.shadow), S(26 * P.shadow), 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.translate(S(P.dx), S(P.dy));
  ctx.translate(S(P.pivot[0]), S(P.pivot[1]));
  ctx.rotate((P.rot * Math.PI) / 180);
  ctx.translate(-S(P.pivot[0]), -S(P.pivot[1]));

  // every attached part grows from BEHIND the body, so the body's painted outline hides each seam
  drawPart("wings", P.wing, br.farWing, true);
  drawPart("tail", P.tail);
  drawPart("wings", P.wing);
  drawPart("horns", 0, br.farHorn, true);
  drawPart("horns", 0);
  // body + random-color tint (color blend through the tint mask) + runes masked to the body
  const off = document.createElement("canvas");
  off.width = Math.round(S(body.w));
  off.height = Math.round(S(body.h));
  const o = off.getContext("2d")!;
  o.drawImage(L.body, 0, 0, off.width, off.height);
  if (L.tint) {
    const m = document.createElement("canvas");
    m.width = off.width;
    m.height = off.height;
    const mc = m.getContext("2d")!;
    mc.drawImage(L.tint, 0, 0, m.width, m.height);
    mc.globalCompositeOperation = "source-in";
    mc.fillStyle = color;
    mc.fillRect(0, 0, m.width, m.height);
    o.globalCompositeOperation = "color";
    o.drawImage(m, 0, 0);
  }
  if (L.parts.runes) {
    const rb = partBox(manifest, rigFile, partId("runes"), "runes", { left: 0, top: 0, w: body.w, h: body.h }, br.anchors.runes);
    const r = document.createElement("canvas");
    r.width = off.width;
    r.height = off.height;
    const rc = r.getContext("2d")!;
    rc.globalAlpha = 0.75 + 0.25 * Math.sin((t / LOOP) * Math.PI * 4);
    rc.drawImage(L.parts.runes, S(rb.left), S(rb.top), S(rb.w), S(rb.h));
    rc.globalCompositeOperation = "destination-in";
    rc.globalAlpha = 1;
    rc.drawImage(L.body, 0, 0, r.width, r.height);
    o.globalCompositeOperation = "screen";
    o.drawImage(r, 0, 0);
  }
  ctx.drawImage(off, S(body.left), S(body.top));
  drawPart("eyes", 0);
  if (br.eye2) drawPart("eyes", 0, undefined, false, { ...br.eye2, r: br.anchors.eyes.r });
  ctx.restore();
  return P;
}

function drawCard(ctx: CanvasRenderingContext2D, def: CardDef, L: Layers, bg: HTMLImageElement | null, t: number, hero?: HTMLVideoElement | null) {
  const theme = THEMES[def.theme];
  const traits = SLOTS.map((s) => ({ slot: s.id, rarity: 4 as const, theme: def.theme, name: `${theme.tiers[4]} ${s.name}` }));
  const st = def.roll ? { stats: def.roll.stats as Record<string, number>, power: def.roll.power, fullSet: null } as ReturnType<typeof statsFor> : statsFor({ body: def.body, traits, aura: null });
  if (hero && hero.readyState >= 2) {
    // the harmonized, animated hero clip fills the card; dark fades top and bottom keep the text readable
    const s = Math.max(W / hero.videoWidth, H / hero.videoHeight);
    ctx.drawImage(hero, (W - hero.videoWidth * s) / 2, (H - hero.videoHeight * s) / 2 - 60, hero.videoWidth * s, hero.videoHeight * s);
    const top = ctx.createLinearGradient(0, 0, 0, 300);
    top.addColorStop(0, "rgba(7,17,31,0.78)");
    top.addColorStop(1, "rgba(7,17,31,0)");
    ctx.fillStyle = top;
    ctx.fillRect(0, 0, W, 300);
    const bot = ctx.createLinearGradient(0, 900, 0, H);
    bot.addColorStop(0, "rgba(7,17,31,0)");
    bot.addColorStop(1, "rgba(7,17,31,0.9)");
    ctx.fillStyle = bot;
    ctx.fillRect(0, 900, W, H - 900);
    drawOverlay(ctx, def, theme, st);
    return;
  }
  // background: the glade art, darkened, with a theme-colored glow
  ctx.fillStyle = "#07111f";
  ctx.fillRect(0, 0, W, H);
  if (bg) {
    const s = Math.max(W / bg.width, H / bg.height);
    ctx.globalAlpha = 0.55;
    ctx.drawImage(bg, (W - bg.width * s) / 2, (H - bg.height * s) / 2, bg.width * s, bg.height * s);
    ctx.globalAlpha = 1;
  }
  const v = ctx.createLinearGradient(0, 0, 0, H);
  v.addColorStop(0, "rgba(7,17,31,0.35)");
  v.addColorStop(0.55, "rgba(7,17,31,0.15)");
  v.addColorStop(1, "rgba(7,17,31,0.95)");
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W / 2, 640, 40, W / 2, 640, 560);
  glow.addColorStop(0, theme.glow + "88");
  glow.addColorStop(1, theme.glow + "00");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // afterimages (dodge) then the creature
  const P = pose(def.motion, t, bodyBox(manifest, assetId.body(def.body)));
  P.trail.forEach((tr, i) => {
    ctx.save();
    ctx.globalAlpha = 0.18 - i * 0.05;
    ctx.filter = `drop-shadow(0 0 0 ${theme.light}) brightness(1.6) saturate(0.4)`;
    drawCreature(ctx, def, L, t - (i + 1) * 0.03 * LOOP, 1);
    ctx.restore();
  });
  drawCreature(ctx, def, L, t);

  // legendary sparkles
  for (let i = 0; i < 26; i++) {
    const fx = (i * 0.618034) % 1, fy = (i * 0.414214) % 1;
    const tw = 0.5 + 0.5 * Math.sin((t / LOOP) * Math.PI * 2 * 2 + i * 1.7);
    const x = 80 + fx * (W - 160), y = 170 + fy * 760 - ((t / LOOP) * 60 + i * 13) % 60;
    ctx.save();
    ctx.globalAlpha = tw * 0.9;
    ctx.fillStyle = i % 3 ? "#ffd86b" : theme.light;
    ctx.translate(x, y);
    const s = 3 + (i % 3) * 2;
    ctx.beginPath();
    ctx.moveTo(0, -s * 2); ctx.lineTo(s * 0.45, 0); ctx.lineTo(0, s * 2); ctx.lineTo(-s * 0.45, 0); ctx.closePath();
    ctx.moveTo(-s * 2, 0); ctx.lineTo(0, -s * 0.45); ctx.lineTo(s * 2, 0); ctx.lineTo(0, s * 0.45); ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  drawOverlay(ctx, def, theme, st);
}

function drawOverlay(ctx: CanvasRenderingContext2D, def: CardDef, theme: (typeof THEMES)[number], st: ReturnType<typeof statsFor>) {
  // frame
  ctx.strokeStyle = "#e2b34a";
  ctx.lineWidth = 6;
  ctx.strokeRect(24, 24, W - 48, H - 48);
  ctx.strokeStyle = "rgba(226,179,74,0.45)";
  ctx.lineWidth = 2;
  ctx.strokeRect(40, 40, W - 80, H - 80);

  // header
  ctx.textAlign = "center";
  ctx.fillStyle = "#e2b34a";
  ctx.font = "600 30px Cinzel, serif";
  ctx.fillText("ORMYTHIA", W / 2, 92);
  ctx.fillStyle = "#f6e2a8";
  ctx.font = "700 76px Cinzel, serif";
  ctx.fillText(def.name, W / 2, 168);
  ctx.font = "500 30px Outfit, sans-serif";
  ctx.fillStyle = "#d5e4f7";
  ctx.fillText(`${BODIES.find((b) => b.id === def.body)!.name} · ${def.tagline}`, W / 2, 210);

  // footer panel (compact, so the creature stays visible)
  const fy = 1098;
  const top = def.roll ? Math.max(...def.roll.traits.map((t) => t.rarity)) : 4;
  ctx.fillStyle = "rgba(10,24,46,0.8)";
  ctx.beginPath();
  ctx.roundRect(70, fy, W - 140, 196, 24);
  ctx.fill();
  ctx.strokeStyle = RARITIES[top].color;
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = RARITIES[top].color;
  ctx.font = "700 30px Cinzel, serif";
  ctx.fillText(def.roll ? `${RARITIES[top].name.toUpperCase()} HATCH · RANDOM ROLL` : `★ FULL LEGENDARY ${theme.set.toUpperCase()} ★`, W / 2, fy + 42);
  ctx.font = "500 21px Outfit, sans-serif";
  ctx.fillStyle = "#f6e2a8";
  ctx.fillText(def.roll ? def.roll.traits.map((t) => t.name).join(" · ") : `${theme.tiers[4]} Wings · Horns · Eyes · Tail · Runes · +20% set bonus`, W / 2, fy + 76);
  [...STATS.map((x) => ({ label: x.short, value: st.stats[x.id] })), { label: "POWER", value: st.power }].forEach((c, i) => {
    const x = 130 + i * 164;
    ctx.textAlign = "center";
    ctx.fillStyle = i === 5 ? RARITIES[top].color : "#e2b34a";
    ctx.font = "600 20px Outfit, sans-serif";
    ctx.fillText(c.label, x, fy + 126);
    ctx.fillStyle = "#f6e2a8";
    ctx.font = "700 38px Cinzel, serif";
    ctx.fillText(String(c.value), x, fy + 170);
  });
  ctx.textAlign = "center";
  ctx.fillStyle = "rgba(213,228,247,0.7)";
  ctx.font = "500 20px Outfit, sans-serif";
  ctx.fillText("ormythia.fun · $ORM", W / 2, H - 52);
}

function Card({ def }: { def: CardDef }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState("");
  const [ready, setReady] = useState(false);
  const heroRef = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    let stop = false;
    let L: Layers | null = null;
    let bg: HTMLImageElement | null = null;
    const ids = SLOTS.map((s) => { const t = def.traits?.[s.id] ?? { theme: def.theme, rarity: 4 }; return assetId.part(s.id, t.theme as ThemeIndex, t.rarity as RarityIndex); });
    Promise.all([
      load(assetId.body(def.body)),
      load(`${assetId.body(def.body)}-tint`).catch(() => null),
      ...ids.map((id) => load(id).catch(() => null)),
      new Promise<HTMLImageElement>((res) => { const i = new Image(); i.onload = () => res(i); i.src = "/art/glade.jpg"; }),
      document.fonts?.ready,
    ]).then(([b, tint, ...rest]) => {
      const parts: Layers["parts"] = {};
      SLOTS.forEach((s, i) => { if (rest[i]) parts[s.id] = rest[i] as HTMLImageElement; });
      bg = rest[SLOTS.length] as HTMLImageElement;
      L = { body: b as HTMLImageElement, tint: tint as HTMLImageElement | null, parts };
      const tailId = ids[SLOTS.findIndex((x) => x.id === "tail")];
      load(`${tailId}-tint`).then((mk) => { if (L) L.masks = { tail: mk }; }).catch(() => {});
      setReady(true);
    }).catch((e) => setStatus(`Missing art: ${e?.target?.src ?? e}`));
    const hero = document.createElement("video");
    hero.src = `/promo/hero-${def.key}-orbit.mp4`;
    hero.muted = true; hero.loop = true; hero.playsInline = true; hero.crossOrigin = "anonymous";
    hero.play().catch(() => {});
    heroRef.current = hero;
    let heroSeen = false;
    const t0 = performance.now();
    const frame = () => {
      if (stop) return;
      const c = ref.current;
      // once the hero clip has played, never fall back to the layered art (hold the last frame while it seeks)
      if (hero.readyState >= 2) heroSeen = true;
      if (c && L && (!heroSeen || hero.readyState >= 2)) drawCard(c.getContext("2d")!, def, L, bg, (performance.now() - t0) / 1000, hero);
      requestAnimationFrame(frame);
    };
    frame();
    return () => { stop = true; hero.pause(); };
  }, [def]);

  const record = async () => {
    const c = ref.current!;
    const type = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm"].find((x) => MediaRecorder.isTypeSupported(x))!;
    const rec = new MediaRecorder(c.captureStream(60), { mimeType: type, videoBitsPerSecond: 12_000_000 });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.onstop = async () => {
      const blob = new Blob(chunks, { type });
      const name = `card-${def.key}.${type.startsWith("video/mp4") ? "mp4" : "webm"}`;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `ormythia-${name}`;
      a.click();
      // also keep a copy in the project (dev server), since some browsers block downloads
      const r = await fetch(`/__snap?name=${name}`, { method: "POST", body: blob }).catch(() => null);
      setStatus(`Saved ${a.download}${r?.ok ? " (and art/promo/" + name + ")" : ""}`);
    };
    const hero = heroRef.current;
    const loopSecs = hero && hero.duration > 0 ? hero.duration : LOOP;
    if (hero) {
      // start exactly at the top of the loop, only once the first frame is ready
      hero.pause();
      hero.currentTime = 0;
      await new Promise((r) => hero.addEventListener("seeked", r, { once: true }));
      await hero.play();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    setStatus("Recording 2 loops…");
    rec.start();
    setTimeout(() => rec.stop(), loopSecs * 2 * 1000);
  };

  return (
    <div className="promo-card">
      <canvas ref={ref} width={W} height={H} />
      <div className="promo-actions">
        <button onClick={record} disabled={!ready}>Record clip</button>
        <span className="small">{status}</span>
      </div>
    </div>
  );
}

/** One card at a time: many devices can only decode one video stream smoothly. */
export function Promo() {
  const [k, setK] = useState(CARDS[0].key);
  return (
    <div className="promo-one">
      <div className="promo-tabs">
        {CARDS.map((c) => <button key={c.key} className={k === c.key ? "" : "ghost"} onClick={() => setK(c.key)}>{c.name}</button>)}
      </div>
      <Card key={k} def={CARDS.find((c) => c.key === k)!} />
    </div>
  );
}

/** /?snap — saves stills of random rolls (art/promo/sample-N.jpg) through the dev server, for art review. */
export function SampleSnaps() {
  const [msg, setMsg] = useState("rendering…");
  useEffect(() => {
    (async () => {
      const { previewOrmythian } = await import("../game/roll.ts");
      const out: string[] = [];
      for (let i = 0; i < 9; i++) {
        const o = await previewOrmythian(`sample-${i}-${location.hash}`);
        const def: CardDef = { key: `s${i}`, name: "", body: o.body, theme: o.traits[0].theme, hue: o.color.hue, sat: o.color.sat, light: o.color.light, motion: "float", tagline: "",
          traits: Object.fromEntries(o.traits.map((t) => [t.slot, { theme: t.theme, rarity: t.rarity }])) };
        const ids = [assetId.body(o.body), ...o.traits.map((t) => assetId.part(t.slot, t.theme, t.rarity))];
        const [b, tint, ...parts] = await Promise.all([load(ids[0]), load(`${ids[0]}-tint`).catch(() => null), ...ids.slice(1).map((id) => load(id))]);
        const tailId = assetId.part("tail", def.traits!.tail!.theme, def.traits!.tail!.rarity);
        const L: Layers = { body: b as HTMLImageElement, tint: tint as HTMLImageElement | null, parts: Object.fromEntries(SLOTS.map((s, k) => [s.id, parts[k]])), masks: { tail: await load(`${tailId}-tint`).catch(() => null) } };
        const c = document.createElement("canvas");
        c.width = 1080; c.height = 1200;
        const ctx = c.getContext("2d")!;
        ctx.fillStyle = "#132a4d"; ctx.fillRect(0, 0, c.width, c.height);
        drawCreature(ctx, def, L, LOOP * 0.25);
        ctx.fillStyle = "#f6e2a8"; ctx.font = "600 34px Outfit, sans-serif"; ctx.textAlign = "center";
        ctx.fillText(`${BODIES.find((x) => x.id === o.body)!.name} — ${o.traits.map((t) => `${t.name} (${RARITIES[t.rarity].name})`).join(", ")}`.slice(0, 120), 540, 1170);
        const blob = await new Promise<Blob>((r) => c.toBlob((x) => r(x!), "image/jpeg", 0.85));
        await fetch(`/__snap?name=sample-${i}.jpg`, { method: "POST", body: blob });
        out.push(`${i}`);
        setMsg(`saved ${out.length}/9`);
      }
    })().catch((e) => setMsg(String(e)));
  }, []);
  return <p style={{ color: "#fff" }}>{msg}</p>;
}

/** /?compose — saves each promo creature at rest on a soft backdrop (art/promo/compose-<key>.png) for the harmonize pass. */
export function ComposeSnaps() {
  const [msg, setMsg] = useState("rendering…");
  useEffect(() => {
    (async () => {
      for (const def of CARDS) {
        const ids = SLOTS.map((s) => { const t = def.traits?.[s.id] ?? { theme: def.theme, rarity: 4 }; return assetId.part(s.id, t.theme as ThemeIndex, t.rarity as RarityIndex); });
        const [b, tint, ...parts] = await Promise.all([load(assetId.body(def.body)), load(`${assetId.body(def.body)}-tint`).catch(() => null), ...ids.map((id) => load(id))]);
        const L: Layers = { body: b as HTMLImageElement, tint: tint as HTMLImageElement | null, parts: Object.fromEntries(SLOTS.map((s, k) => [s.id, parts[k]])), masks: { tail: await load(`${ids[3]}-tint`).catch(() => null) } };
        const c = document.createElement("canvas");
        c.width = 1080; c.height = 1080;
        const ctx = c.getContext("2d")!;
        ctx.fillStyle = "#cfd8e6"; ctx.fillRect(0, 0, c.width, c.height);
        ctx.translate(0, -60);
        drawCreature(ctx, { ...def, motion: "rear" }, L, 0);
        const blob = await new Promise<Blob>((r) => c.toBlob((x) => r(x!), "image/png"));
        await fetch(`/__snap?name=compose-${def.key}.png`, { method: "POST", body: blob });
        setMsg(`saved ${def.key}`);
      }
      setMsg("done");
    })().catch((e) => setMsg(String(e)));
  }, []);
  return <p style={{ color: "#fff" }}>{msg}</p>;
}

/** /?export — frame-exact card export: steps through every source frame (24 fps), draws the card on it,
 *  encodes a constant-rate H.264 MP4 with WebCodecs (no live capture, so no dropped frames), 2 seamless loops.
 *  The source clips' last frame repeats the first (loop), so frames 0…n-2 are used. Saves art/promo/card-<key>.mp4. */
export function ExportCards() {
  const [msg, setMsg] = useState("starting…");
  useEffect(() => {
    (async () => {
      const { Muxer, ArrayBufferTarget } = await import("mp4-muxer");
      const FPS = 24, LOOPS = 2;
      const only = new URLSearchParams(location.search).get("only");
      for (const def of CARDS.filter((c) => !only || c.key === only)) {
        const v = document.createElement("video");
        v.muted = true;
        v.preload = "auto";
        v.src = `/promo/hero-${def.key}-orbit.mp4?${Date.now()}`;
        await new Promise((r, j) => { v.onloadeddata = r; v.onerror = j; });
        const frames = Math.round(v.duration * FPS) - 1; // drop the duplicate closing frame
        const c = document.createElement("canvas");
        c.width = W; c.height = H;
        const ctx = c.getContext("2d")!;
        await document.fonts?.ready;
        const target = new ArrayBufferTarget();
        const muxer = new Muxer({ target, video: { codec: "avc", width: W, height: H, frameRate: FPS }, fastStart: "in-memory" });
        // encode ONE loop (keyframe at its start); the second loop re-uses the same encoded frames with
        // shifted timestamps, so it is bit-identical and only half the frames need seeking
        const chunks: { data: Uint8Array; type: EncodedVideoChunkType; ts: number; dur: number; meta?: EncodedVideoChunkMetadata }[] = [];
        const enc = new VideoEncoder({
          output: (chunk, meta) => { const d = new Uint8Array(chunk.byteLength); chunk.copyTo(d); chunks.push({ data: d, type: chunk.type, ts: chunk.timestamp, dur: chunk.duration ?? Math.round(1e6 / FPS), meta }); },
          error: (e) => setMsg(`encoder error: ${e}`),
        });
        enc.configure({ codec: "avc1.640028", width: W, height: H, bitrate: 14_000_000, framerate: FPS });
        const L: Layers = { body: new Image(), tint: null, parts: {} }; // unused when the hero clip is drawn
        for (let f = 0; f < frames; f++) {
          v.currentTime = (f + 0.5) / FPS;
          await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
          drawCard(ctx, def, L, null, 0, v);
          const vf = new VideoFrame(c, { timestamp: Math.round((f * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
          enc.encode(vf, { keyFrame: f % (FPS * 2) === 0 });
          vf.close();
          if (enc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 20));
          if (f % 12 === 0) setMsg(`${def.key}: frame ${f}/${frames}`);
        }
        await enc.flush();
        const loopUs = Math.round((frames * 1e6) / FPS);
        for (let loop = 0; loop < LOOPS; loop++)
          for (const [k, ch] of chunks.entries())
            muxer.addVideoChunkRaw(ch.data, ch.type, ch.ts + loop * loopUs, ch.dur, loop === 0 && k === 0 ? ch.meta : undefined);
        muxer.finalize();
        const r = await fetch(`/__snap?name=card-${def.key}.mp4`, { method: "POST", body: new Blob([target.buffer], { type: "video/mp4" }) });
        setMsg(`${def.key} saved (${r.status}), ${(target.buffer.byteLength / 1e6).toFixed(1)} MB`);
      }
      setMsg("ALL DONE");
    })().catch((e) => setMsg(`failed: ${e?.message ?? e}`));
  }, []);
  return <p style={{ color: "#fff", fontFamily: "monospace", padding: 20 }}>{msg}</p>;
}
