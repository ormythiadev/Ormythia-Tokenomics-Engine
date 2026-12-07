// /?poster — composes the event posters: AI artwork (art/posters/*.jpg, no text) + crisp branded type.
// "Save PNGs" writes art/posters/poster-<key>.png through the dev server.
import { useEffect, useRef, useState } from "react";

const W = 1080, H = 1350;
const GOLD = "#e2b34a", CREAM = "#f6e2a8", ICE = "#d5e4f7";
const ART = "/@fs/home/scottwink1157/buyback_splitter/web/ormythia-game/art/posters/";
const img = (src: string) => new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });

function cover(ctx: CanvasRenderingContext2D, im: HTMLImageElement, dy = 0) {
  const s = Math.max(W / im.width, H / im.height);
  ctx.drawImage(im, (W - im.width * s) / 2, (H - im.height * s) / 2 + dy, im.width * s, im.height * s);
}
function text(ctx: CanvasRenderingContext2D, t: string, x: number, y: number, font: string, fill: string, o: { glow?: string; blur?: number; align?: CanvasTextAlign; stroke?: string; spacing?: number } = {}) {
  ctx.save();
  ctx.font = font;
  ctx.textAlign = o.align ?? "center";
  ctx.textBaseline = "alphabetic";
  if (o.spacing) (ctx as any).letterSpacing = `${o.spacing}px`;
  if (o.glow) { ctx.shadowColor = o.glow; ctx.shadowBlur = o.blur ?? 24; }
  if (o.stroke) { ctx.lineWidth = 6; ctx.strokeStyle = o.stroke; ctx.lineJoin = "round"; ctx.strokeText(t, x, y); }
  ctx.fillStyle = fill;
  ctx.fillText(t, x, y);
  ctx.restore();
}
function goldGrad(ctx: CanvasRenderingContext2D, y0: number, y1: number) {
  const g = ctx.createLinearGradient(0, y0, 0, y1);
  g.addColorStop(0, "#fff3c4"); g.addColorStop(0.45, "#f0c869"); g.addColorStop(1, "#b8841f");
  return g;
}
function frame(ctx: CanvasRenderingContext2D, color = GOLD) {
  ctx.strokeStyle = color; ctx.lineWidth = 6; ctx.strokeRect(22, 22, W - 44, H - 44);
  ctx.globalAlpha = 0.45; ctx.lineWidth = 2; ctx.strokeRect(38, 38, W - 76, H - 76); ctx.globalAlpha = 1;
}
function fade(ctx: CanvasRenderingContext2D, y0: number, y1: number, a0: number, a1: number, rgb = "7,17,31") {
  const g = ctx.createLinearGradient(0, y0, 0, y1);
  g.addColorStop(0, `rgba(${rgb},${a0})`); g.addColorStop(1, `rgba(${rgb},${a1})`);
  ctx.fillStyle = g; ctx.fillRect(0, y0, W, y1 - y0);
}

async function recruit(ctx: CanvasRenderingContext2D) {
  const [bg, coin] = await Promise.all([img(`${ART}recruit-2.jpg`), img(`${ART}coin.png`)]);
  cover(ctx, bg, -40);
  fade(ctx, 0, 330, 0.75, 0);
  fade(ctx, 820, H, 0, 0.96);
  frame(ctx);
  ctx.drawImage(coin, 70, 62, 92, 92);
  ctx.drawImage(coin, W - 162, 62, 92, 92);
  text(ctx, "ORMYTHIA", W / 2, 96, "600 30px Cinzel", GOLD, { spacing: 10 });
  text(ctx, "RECRUITMENT", W / 2, 196, "700 104px Cinzel", goldGrad(ctx, 110, 200) as any, { glow: "rgba(255,200,90,0.8)", blur: 30, stroke: "rgba(40,20,0,0.55)" });
  text(ctx, "EVENT", W / 2, 278, "700 78px Cinzel", goldGrad(ctx, 210, 280) as any, { glow: "rgba(255,200,90,0.7)", blur: 24, stroke: "rgba(40,20,0,0.5)", spacing: 18 });
  text(ctx, "Grow the realm. Gather your allies.", W / 2, 326, "500 32px Outfit", CREAM, { glow: "rgba(0,0,0,0.9)", blur: 10 });
  // prize block
  text(ctx, "TOP 10 DISCORD INVITERS WIN", W / 2, 960, "700 38px Cinzel", CREAM, { spacing: 3, glow: "rgba(0,0,0,0.9)", blur: 8 });
  text(ctx, "200,000 $ORM", W / 2, 1058, "700 98px Cinzel", goldGrad(ctx, 980, 1060) as any, { glow: "rgba(255,190,70,0.9)", blur: 34, stroke: "rgba(40,20,0,0.6)" });
  text(ctx, "EACH", W / 2, 1104, "700 34px Cinzel", GOLD, { spacing: 14 });
  text(ctx, "Enough for a pair of eggs to begin your breeding journey", W / 2, 1150, "500 29px Outfit", ICE);
  // date ribbon
  ctx.save();
  ctx.fillStyle = "rgba(10,24,46,0.88)"; ctx.strokeStyle = GOLD; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.roundRect(150, 1182, W - 300, 74, 37); ctx.fill(); ctx.stroke(); ctx.restore();
  text(ctx, "NOW  →  DEC 18 · 00:00 UTC", W / 2, 1231, "700 34px Cinzel", CREAM, { spacing: 2 });
  text(ctx, "Invite with your own link · real members only · ormythia.fun", W / 2, 1296, "500 22px Outfit", "rgba(213,228,247,0.85)");
}

async function teaser(ctx: CanvasRenderingContext2D) {
  const [bg, coin] = await Promise.all([img(`${ART}teaser-2.jpg`), img(`${ART}coin.png`)]);
  ctx.fillStyle = "#05070f"; ctx.fillRect(0, 0, W, H);
  cover(ctx, bg, -70);
  fade(ctx, 0, 300, 1, 0, "5,7,15");
  fade(ctx, 760, H, 0, 1, "5,7,15");
  frame(ctx, "rgba(226,179,74,0.75)");
  // drifting question marks
  for (const [x, y, s, a] of [[120, 300, 90, 0.18], [930, 360, 120, 0.15], [210, 640, 60, 0.22], [880, 700, 70, 0.2], [540, 250, 50, 0.12]] as const)
    text(ctx, "?", x, y, `700 ${s}px Cinzel`, `rgba(226,179,74,${a})`, { glow: "rgba(226,179,74,0.6)", blur: 30 });
  ctx.globalAlpha = 0.85; ctx.drawImage(coin, W / 2 - 34, 52, 68, 68); ctx.globalAlpha = 1;
  text(ctx, "SOMETHING IS HATCHING", W / 2, 172, "600 34px Cinzel", "rgba(246,226,168,0.8)", { spacing: 9 });
  text(ctx, "THE ALPHA EVENT ?", W / 2, 258, "700 80px Cinzel", goldGrad(ctx, 190, 260) as any, { glow: "rgba(255,190,70,0.75)", blur: 36 });
  // milestone ladder
  const rows: [string, string, string][] = [
    ["$100K", "MARKET CAP", "First Alpha info deck"],
    ["$500K", "MARKET CAP", "Full Alpha event details revealed"],
    ["$50M", "MARKET CAP", "The Alpha rewards target  ???"],
  ];
  const x0 = 150, y0 = 900;
  ctx.save();
  ctx.strokeStyle = "rgba(226,179,74,0.6)"; ctx.lineWidth = 3; ctx.setLineDash([6, 10]);
  ctx.beginPath(); ctx.moveTo(x0, y0 + 20); ctx.lineTo(x0, y0 + 20 + 2 * 120); ctx.stroke(); ctx.restore();
  rows.forEach(([mc, label, what], i) => {
    const y = y0 + 20 + i * 120;
    const last = i === rows.length - 1;
    ctx.save();
    ctx.beginPath(); ctx.arc(x0, y, last ? 20 : 14, 0, Math.PI * 2);
    ctx.fillStyle = last ? GOLD : "#0a1226"; ctx.shadowColor = GOLD; ctx.shadowBlur = last ? 30 : 12; ctx.fill();
    ctx.strokeStyle = GOLD; ctx.lineWidth = 3; ctx.stroke(); ctx.restore();
    text(ctx, mc, x0 + 44, y + 16, `700 ${last ? 66 : 54}px Cinzel`, last ? (goldGrad(ctx, y - 40, y + 16) as any) : CREAM, { align: "left", glow: last ? "rgba(255,190,70,0.9)" : undefined, blur: 30 });
    const mw = last ? 236 : 196;
    text(ctx, label, x0 + 44 + mw, y - 6, "600 18px Outfit", GOLD, { align: "left", spacing: 4 });
    text(ctx, what, x0 + 44 + mw, y + 22, `500 ${last ? 28 : 26}px Outfit`, last ? CREAM : ICE, { align: "left" });
  });
  text(ctx, "Why aim so high?  All will be revealed…", W / 2, 1268, "italic 500 28px Outfit", "rgba(246,226,168,0.9)", { glow: "rgba(226,179,74,0.6)", blur: 14 });
  text(ctx, "$ORM · ormythia.fun", W / 2, 1306, "500 20px Outfit", "rgba(213,228,247,0.6)", { spacing: 3 });
}

const POSTERS = { recruitment: recruit, "alpha-teaser": teaser } as const;

export function Posters() {
  const refs = useRef<Record<string, HTMLCanvasElement | null>>({});
  const [msg, setMsg] = useState("");
  useEffect(() => {
    document.fonts?.load("700 40px Cinzel").then(() => document.fonts.load("500 20px Outfit")).then(async () => {
      for (const [k, draw] of Object.entries(POSTERS)) { const c = refs.current[k]; if (c) await draw(c.getContext("2d")!); }
    }).catch((e) => setMsg(String(e)));
  }, []);
  const save = async () => {
    for (const k of Object.keys(POSTERS)) {
      const b = await new Promise<Blob>((r) => refs.current[k]!.toBlob((x) => r(x!), "image/png"));
      await fetch(`/__snap?name=poster-${k}.png`, { method: "POST", body: b });
    }
    setMsg("saved to art/promo/");
  };
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 16, padding: 16 }}>
      {Object.keys(POSTERS).map((k) => <canvas key={k} ref={(el) => { refs.current[k] = el; }} width={W} height={H} style={{ width: "100%", borderRadius: 8 }} />)}
      <div><button onClick={save}>Save PNGs</button> <span style={{ color: "#fff" }}>{msg}</span></div>
    </div>
  );
}
